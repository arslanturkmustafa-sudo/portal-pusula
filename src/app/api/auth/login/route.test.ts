// @vitest-environment node

import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  authenticateAccountLogin: vi.fn(),
  getAuthEnvironment: vi.fn(),
  getAuthStorageMode: vi.fn(),
  getDatabaseProbeEnvironment: vi.fn(),
  getPlatformDatabasePool: vi.fn(),
  requestLogger: vi.fn(),
  runLoginAttemptWithThrottle: vi.fn(),
  verifyAdminCredentials: vi.fn(),
  reconcilePushDeviceForLogin: vi.fn(),
  warn: vi.fn(),
}));

vi.mock("@/features/account", () => ({
  authenticateAccountLogin: mocks.authenticateAccountLogin,
}));
vi.mock("@/platform/config/auth-env", () => ({
  getAuthEnvironment: mocks.getAuthEnvironment,
}));
vi.mock("@/platform/config/auth-storage-mode", () => ({
  getAuthStorageMode: mocks.getAuthStorageMode,
}));
vi.mock("@/platform/auth/password", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform/auth/password")>()),
  verifyAdminCredentials: mocks.verifyAdminCredentials,
}));
vi.mock("@/platform/config/readiness-env", () => ({
  getDatabaseProbeEnvironment: mocks.getDatabaseProbeEnvironment,
}));
vi.mock("@/platform/database/mysql-platform", () => ({
  getPlatformDatabasePool: mocks.getPlatformDatabasePool,
}));
vi.mock("@/platform/auth/login-throttle", () => ({
  runLoginAttemptWithThrottle: mocks.runLoginAttemptWithThrottle,
}));
vi.mock("@/platform/logging/logger", () => ({
  requestLogger: mocks.requestLogger,
}));
vi.mock("@/platform/push/subscription-service", () => ({ reconcilePushDeviceForLogin: mocks.reconcilePushDeviceForLogin }));

import { POST } from "@/app/api/auth/login/route";
import { PasswordVerificationRuntimeError } from "@/platform/auth/password";
import {
  REMEMBERED_SESSION_TTL_SECONDS,
  SESSION_TTL_SECONDS,
  sessionCookieName,
  verifySessionToken,
} from "@/platform/auth/session";

const correlationId = "11111111-1111-4111-8111-111111111111";
const environment = {
  ADMIN_EMAIL: "yonetici@example.com",
  ADMIN_PASSWORD_HASH:
    "scrypt:32768:8:1:AAAAAAAAAAAAAAAAAAAAAA:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
  SESSION_SECRET: "AbcdEFgh12345678",
};

function loginRequest(remember?: string): NextRequest {
  const body = new URLSearchParams({
    email: "yonetici@example.com",
    password: "password-input-sentinel",
  });
  if (remember !== undefined) body.set("remember", remember);
  return new NextRequest("https://portal.example.test/api/auth/login", {
    body,
    headers: {
      origin: "https://portal.example.test",
      "x-correlation-id": correlationId,
    },
    method: "POST",
  });
}

async function expectFailedLogin(
  category:
    | "auth_database_unavailable"
    | "auth_env_invalid"
    | "auth_scrypt_runtime_error"
    | "credentials_rejected"
    | "login_throttled"
    | "request_body_rejected"
    | "request_content_type_rejected"
    | "request_origin_rejected",
) {
  const response = await POST(loginRequest());

  expect(response.status).toBe(303);
  expect(response.headers.get("location")).toBe("/giris?hata=1");
  expect(response.headers.get("set-cookie")).toBeNull();
  expect(mocks.requestLogger).toHaveBeenCalledWith(correlationId);
  expect(mocks.warn).toHaveBeenCalledWith(
    { category, event: "auth.login.failed" },
    `Administrator login failed: ${category}`,
  );
  expect(JSON.stringify(mocks.warn.mock.calls)).not.toContain(
    "password-input-sentinel",
  );
}

describe("administrator login diagnostics", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.reconcilePushDeviceForLogin.mockReset().mockResolvedValue(false);
    mocks.authenticateAccountLogin.mockResolvedValue(null);
    mocks.getAuthEnvironment.mockReturnValue(environment);
    mocks.getAuthStorageMode.mockReturnValue("database");
    mocks.getDatabaseProbeEnvironment.mockReturnValue({});
    mocks.getPlatformDatabasePool.mockReturnValue({});
    mocks.requestLogger.mockReturnValue({ warn: mocks.warn });
    mocks.runLoginAttemptWithThrottle.mockImplementation(
      async (_pool, input: { verify: () => Promise<unknown> }) => {
        const value = await input.verify();
        return value === null
          ? { status: "rejected" }
          : { status: "authenticated", value };
      },
    );
  });

  it("logs an invalid runtime auth environment without exposing credentials", async () => {
    mocks.getAuthEnvironment.mockImplementationOnce(() => {
      throw new Error("environment-value-sentinel");
    });
    await expectFailedLogin("auth_env_invalid");
    expect(JSON.stringify(mocks.warn.mock.calls)).not.toContain(
      "environment-value-sentinel",
    );
  });

  it("distinguishes an scrypt runtime failure from rejected credentials", async () => {
    mocks.authenticateAccountLogin.mockRejectedValueOnce(
      new PasswordVerificationRuntimeError(),
    );
    await expectFailedLogin("auth_scrypt_runtime_error");
  });

  it("logs rejected credentials without changing the external redirect", async () => {
    await expectFailedLogin("credentials_rejected");
  });

  it("rejects a durably throttled account before password verification", async () => {
    mocks.runLoginAttemptWithThrottle.mockResolvedValueOnce({
      status: "blocked",
    });

    await expectFailedLogin("login_throttled");

    expect(mocks.authenticateAccountLogin).not.toHaveBeenCalled();
  });

  it("uses explicit environment mode without resolving the database", async () => {
    mocks.getAuthStorageMode.mockReturnValue("environment");
    mocks.verifyAdminCredentials.mockResolvedValue(true);

    const response = await POST(loginRequest());

    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/");
    expect(response.headers.get("set-cookie")).toContain("v1.");
    expect(mocks.authenticateAccountLogin).not.toHaveBeenCalled();
    expect(mocks.getDatabaseProbeEnvironment).not.toHaveBeenCalled();
  });

  it("keeps database failures generic externally", async () => {
    mocks.authenticateAccountLogin.mockRejectedValueOnce(
      new Error("database-error-sentinel"),
    );
    await expectFailedLogin("auth_database_unavailable");
    expect(mocks.verifyAdminCredentials).not.toHaveBeenCalled();
    expect(JSON.stringify(mocks.warn.mock.calls)).not.toContain(
      "database-error-sentinel",
    );
  });

  it("revokes the former device binding before replacing an account session", async () => {
    mocks.getAuthStorageMode.mockReturnValue("environment");
    mocks.verifyAdminCredentials.mockResolvedValue(true);
    const request = loginRequest();
    request.cookies.set("portal-push-device", "123e4567-e89b-42d3-a456-426614174000");
    const response = await POST(request);
    expect(response.status).toBe(303);
    expect(mocks.reconcilePushDeviceForLogin).toHaveBeenCalledWith("123e4567-e89b-42d3-a456-426614174000", null);
    expect(response.cookies.get("portal-push-device")?.value).toBe("");
    mocks.reconcilePushDeviceForLogin.mockRejectedValueOnce(new Error("revocation-failed-sentinel"));
    const nextRequest = loginRequest();
    nextRequest.cookies.set("portal-push-device", "123e4567-e89b-42d3-a456-426614174000");
    const failed = await POST(nextRequest);
    expect(failed.headers.get("location")).toBe("/giris?hata=1");
    expect(failed.headers.get("set-cookie")).toBeNull();
  });

  it("preserves phone reminders when the same database owner signs in again", async () => {
    const account = { id: "123e4567-e89b-42d3-a456-426614174000", credentialVersion: 2 };
    mocks.authenticateAccountLogin.mockResolvedValueOnce(account);
    mocks.reconcilePushDeviceForLogin.mockResolvedValueOnce(true);
    const request = loginRequest();
    request.cookies.set("portal-push-device", "123e4567-e89b-42d3-a456-426614174001");
    const response = await POST(request);
    expect(response.headers.get("location")).toBe("/");
    expect(mocks.reconcilePushDeviceForLogin).toHaveBeenCalledWith("123e4567-e89b-42d3-a456-426614174001", {
      workspaceCode: "default", userAccountId: account.id, credentialVersion: 2,
    });
    expect(response.cookies.get("portal-push-device")).toBeUndefined();
  });

  it.each([
    { role: "owner", remember: "1", maxAge: REMEMBERED_SESSION_TTL_SECONDS },
    { role: "owner", remember: undefined, maxAge: SESSION_TTL_SECONDS },
    { role: "member", remember: "1", maxAge: SESSION_TTL_SECONDS },
  ])("sets the session lifetime for $role with remember=$remember", async ({ role, remember, maxAge }) => {
    mocks.authenticateAccountLogin.mockResolvedValueOnce({
      id: correlationId,
      credentialVersion: 2,
      role,
    });
    const response = await POST(loginRequest(remember));
    const session = response.cookies.get(sessionCookieName());

    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/");
    expect(session?.maxAge).toBe(maxAge);
    expect(verifySessionToken(session?.value ?? "", environment.SESSION_SECRET, Date.now() + 86_400_000))
      .toBe(maxAge === REMEMBERED_SESSION_TTL_SECONDS);
  });

  it("fails closed when the durable throttle store is unavailable", async () => {
    mocks.runLoginAttemptWithThrottle.mockRejectedValueOnce(
      new Error("throttle-store-sentinel"),
    );

    await expectFailedLogin("auth_database_unavailable");

    expect(mocks.authenticateAccountLogin).not.toHaveBeenCalled();
    expect(JSON.stringify(mocks.warn.mock.calls)).not.toContain(
      "throttle-store-sentinel",
    );
  });

  it("preserves an allowlisted module return path", async () => {
    mocks.getAuthStorageMode.mockReturnValue("environment");
    mocks.verifyAdminCredentials.mockResolvedValue(true);
    const response = await POST(
      new NextRequest("https://portal.example.test/api/auth/login", {
        body: new URLSearchParams({
          email: "yonetici@example.com",
          next: "/finans/nakit-akisi?month=2026-09",
          password: "password-input-sentinel",
        }),
        headers: { origin: "https://portal.example.test" },
        method: "POST",
      }),
    );

    expect(response.headers.get("location")).toBe(
      "/finans/nakit-akisi?month=2026-09",
    );
  });

  it("rejects a cross-origin form before credential verification", async () => {
    const request = loginRequest();
    request.headers.set("origin", "https://attacker.example");
    const response = await POST(request);

    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/giris?hata=1");
    expect(mocks.authenticateAccountLogin).not.toHaveBeenCalled();
    expect(mocks.warn).toHaveBeenCalledWith(
      { category: "request_origin_rejected", event: "auth.login.failed" },
      "Administrator login failed: request_origin_rejected",
    );
  });

  it("rejects a chunked body after measuring its actual bytes", async () => {
    const response = await POST(
      new NextRequest("https://portal.example.test/api/auth/login", {
        body: new URLSearchParams({
          email: "yonetici@example.com",
          password: "x".repeat(5_000),
        }),
        headers: { origin: "https://portal.example.test" },
        method: "POST",
      }),
    );

    expect(response.status).toBe(303);
    expect(mocks.authenticateAccountLogin).not.toHaveBeenCalled();
    expect(mocks.warn).toHaveBeenCalledWith(
      { category: "request_body_rejected", event: "auth.login.failed" },
      "Administrator login failed: request_body_rejected",
    );
  });
});

vi.mock("server-only", () => ({}));
