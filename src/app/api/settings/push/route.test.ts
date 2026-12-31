// @vitest-environment node
import { createECDH } from "node:crypto";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
const mocks = vi.hoisted(() => ({ authenticate: vi.fn(), get: vi.fn(), enroll: vi.fn(), revoke: vi.fn(), test: vi.fn(), immediate: vi.fn(), pool: {} }));
vi.mock("@/platform/auth/server-auth", () => ({ authenticatePrincipalRequest: mocks.authenticate }));
vi.mock("@/platform/workspaces/registry", () => ({ getWorkspaceDatabasePool: async () => mocks.pool, getRegistryPool: () => ({}) }));
vi.mock("@/platform/push/subscription-service", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/platform/push/subscription-service")>(),
  getPushSettings: mocks.get, enrollPushDevice: mocks.enroll, revokeCurrentPushDevice: mocks.revoke, queuePushTest: mocks.test,
}));
vi.mock("@/platform/push/immediate-dispatch", () => ({ schedulePushOutboxDispatch: mocks.immediate }));
import { PushSettingsError } from "@/platform/push/subscription-service";
import { pushDeviceCookieName } from "@/platform/push/device-cookie";
import { DELETE, GET, POST } from "./route";
import { POST as TEST } from "./test/route";

const accountId = "10000000-0000-4000-8000-000000000001";
const deviceId = "20000000-0000-4000-8000-000000000002";
const principal = { accountId, credentialVersion: 2, displayName: "Sahip", email: "owner@example.test", kind: "account", role: "owner",
  permissions: [], passwordChangedAtUtc: "2026-11-14 07:00:00.000000", workspace: { code: "second", displayName: "İkinci işletme" } };
const owner = { workspaceCode: "second", userAccountId: accountId, credentialVersion: 2 };
const state = { enabled: true, publicKey: "public-only", device: { id: deviceId, label: "Telefon", lastAcceptedAtUtc: null, lastErrorCode: null } };
const curve = createECDH("prime256v1"); curve.setPrivateKey(Buffer.alloc(32, 6));
const enrollment = { subscription: { endpoint: "https://fcm.googleapis.com/wp/test", expirationTime: null,
  keys: { p256dh: curve.getPublicKey().toString("base64url"), auth: Buffer.alloc(16, 1).toString("base64url") } }, deviceLabel: "Telefon" };

function request(method = "GET", body?: unknown, origin = "https://portal.example.test", path = "/api/settings/push") {
  return new NextRequest(`https://portal.example.test${path}`, { method,
    headers: { cookie: `${pushDeviceCookieName()}=${deviceId}`, origin, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}
beforeEach(() => {
  vi.clearAllMocks(); mocks.authenticate.mockResolvedValue(principal); mocks.get.mockResolvedValue(state);
  mocks.enroll.mockResolvedValue(state); mocks.revoke.mockResolvedValue(undefined); mocks.test.mockResolvedValue(undefined);
});

describe("device push API boundaries", () => {
  it("requires a database owner on every device action", async () => {
    for (const [value, status] of [[null, 401], [{ ...principal, role: "member" }, 403], [{ ...principal, kind: "legacy" }, 409]] as const) {
      mocks.authenticate.mockResolvedValue(value);
      expect((await GET(request())).status).toBe(status);
      expect((await POST(request("POST", enrollment))).status).toBe(status);
      expect((await DELETE(request("DELETE", {}))).status).toBe(status);
      expect((await TEST(request("POST", {}, undefined, "/api/settings/push/test"))).status).toBe(status);
    }
    expect(mocks.enroll).not.toHaveBeenCalled(); expect(mocks.revoke).not.toHaveBeenCalled(); expect(mocks.test).not.toHaveBeenCalled();
  });
  it("returns no-store status limited to the signed account and current cookie", async () => {
    const response = await GET(request());
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(mocks.get).toHaveBeenCalledWith(owner, deviceId);
    expect(await response.json()).toEqual(state);
  });
  it("enrolls only same-origin JSON and sets the HttpOnly device cookie", async () => {
    expect((await POST(request("POST", enrollment, "https://attacker.test"))).status).toBe(403);
    expect((await POST(request("POST"))).status).toBe(415);
    expect(mocks.enroll).not.toHaveBeenCalled();
    const response = await POST(request("POST", enrollment));
    expect(response.status).toBe(200); expect(mocks.enroll).toHaveBeenCalledWith(owner, enrollment, deviceId);
    expect(response.headers.get("set-cookie")).toContain("HttpOnly"); expect(response.headers.get("set-cookie")).toContain("SameSite=lax");
  });
  it("rejects caller-selected ownership, SSRF destinations and oversized JSON before mutation", async () => {
    expect((await POST(request("POST", { ...enrollment, workspaceCode: "default" }))).status).toBe(400);
    expect((await POST(request("POST", { ...enrollment, subscription: { ...enrollment.subscription, endpoint: "https://127.0.0.1/secret" } }))).status).toBe(400);
    expect((await POST(request("POST", { ...enrollment, deviceLabel: "x".repeat(9000) }))).status).toBe(400);
    expect((await GET(request("GET", undefined, undefined, "/api/settings/push?workspace=default"))).status).toBe(400);
    expect(mocks.enroll).not.toHaveBeenCalled();
  });
  it("revokes the current account cookie before clearing it", async () => {
    const response = await DELETE(request("DELETE", {}));
    expect(response.status).toBe(200); expect(mocks.revoke).toHaveBeenCalledWith(owner, deviceId);
    expect(response.headers.get("set-cookie")).toContain("Max-Age=0");
  });
  it("queues a bounded test and reports acceptance rather than confirmed arrival", async () => {
    const response = await TEST(request("POST", {}, undefined, "/api/settings/push/test"));
    expect(response.status).toBe(202); expect(await response.json()).toEqual({ status: "accepted" });
    expect(mocks.test).toHaveBeenCalledWith(mocks.pool, owner, deviceId); expect(mocks.immediate).toHaveBeenCalledWith(mocks.pool);
  });
  it("surfaces rate limiting without retrying or scheduling another test", async () => {
    mocks.test.mockRejectedValue(new PushSettingsError("rate_limited"));
    const response = await TEST(request("POST", {}, undefined, "/api/settings/push/test"));
    expect(response.status).toBe(429); expect(response.headers.get("retry-after")).toBe("60"); expect(mocks.immediate).not.toHaveBeenCalled();
  });
  it("does not expose database/provider or subscription secrets on failure", async () => {
    mocks.get.mockRejectedValue(new Error("endpoint-auth-secret"));
    const response = await GET(request());
    expect(response.status).toBe(503); expect(await response.text()).toBe('{"status":"service_unavailable"}');
  });
});
