// @vitest-environment node
import { randomBytes } from "node:crypto";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
const state = vi.hoisted(() => ({ rows: new Map<string, unknown>(), poolCalls: [] as string[] }));
vi.mock("@/platform/jobs/mysql-transaction", () => ({
  withUtcConsistentRead: async (pool: unknown, operation: (pool: unknown) => unknown) => operation(pool),
}));
vi.mock("mysql2/promise", () => ({ createPool: (config: { database: string }) => ({
  name: config.database,
  execute: async (_sql: string, values: string[]) => [state.rows.has(values[0]) ? [state.rows.get(values[0])] : []],
}) }));
vi.mock("@/platform/config/auth-env", () => ({ getAuthEnvironment: () => ({
  ADMIN_EMAIL: "primary@example.invalid", ADMIN_PASSWORD_HASH: "unused", SESSION_SECRET: "AbcdEFgh12345678",
}) }));
vi.mock("@/features/account", () => ({
  canUseLegacySession: async () => true,
  validateAccountPrincipalSession: async (pool: { name: string }, accountId: string) => {
    state.poolCalls.push(pool.name);
    return { account: { id: accountId, role: "owner", displayName: pool.name, email: `${pool.name}@example.invalid`, credentialVersion: 1 }, permissions: [] };
  },
}));
import { createAccountSessionToken, parseSessionToken, sessionCookieName } from "@/platform/auth/session";
import { authenticatePrincipalRequest } from "@/platform/auth/server-auth";
import { getWorkspaceDatabasePool, resolveWorkspace } from "./registry";
import { encryptWorkspaceCredentials, decryptWorkspaceCredentials } from "./secrets";

const accountId = "11111111-1111-4111-8111-111111111111";
const secret = "AbcdEFgh12345678";
function request(token: string, query = "") {
  return new NextRequest(`https://portal.example.invalid/api/customers${query}`, { headers: { cookie: `${sessionCookieName()}=${token}`, "x-workspace-code": "default" } });
}
beforeEach(() => {
  vi.stubEnv("PORTAL_WORKSPACES_ENABLED", "true"); vi.stubEnv("PORTAL_PUSULA_AUTH_STORAGE_MODE", "database");
  vi.stubEnv("DB_HOST", "localhost"); vi.stubEnv("DB_NAME", "primary"); vi.stubEnv("DB_USER", "fixture"); vi.stubEnv("DB_PASSWORD", "fixture");
  vi.stubEnv("WORKSPACE_ENCRYPTION_KEY", randomBytes(32).toString("base64url"));
  state.rows.clear(); state.poolCalls.length = 0;
  for (const code of ["alpha", "bravo"]) state.rows.set(code, {
    code, display_name: code, database_name: code,
    credentials: encryptWorkspaceCredentials(code, JSON.stringify({ user: "fixture", password: "fixture", adminEmail: `${code}@example.invalid`, adminPasswordHash: "unused" })),
  });
});
afterEach(() => vi.unstubAllEnvs());

describe("workspace isolation", () => {
  it("binds equal account IDs to their signed workspace during concurrent requests", async () => {
    const [a, b] = await Promise.all(["alpha", "bravo"].map(async (code) => {
      const principal = await authenticatePrincipalRequest(request(createAccountSessionToken(secret, accountId, 1, Date.now(), code), "?workspace=default"));
      expect(principal?.workspace?.code).toBe(code);
      return getWorkspaceDatabasePool(principal!);
    }));
    expect(a).not.toBe(b);
    expect(a).toMatchObject({ name: "alpha" }); expect(b).toMatchObject({ name: "bravo" });
    expect(state.poolCalls.sort()).toEqual(["alpha", "bravo"]);
  });
  it("rejects tenant claim tampering and never falls back to primary for an unavailable tenant", async () => {
    const token = createAccountSessionToken(secret, accountId, 1, Date.now(), "alpha");
    expect(parseSessionToken(token.replace(".alpha.", ".bravo."), secret)).toBeNull();
    state.rows.delete("alpha");
    expect(await authenticatePrincipalRequest(request(token))).toBeNull();
    expect(state.poolCalls).toEqual([]);
    await expect(getWorkspaceDatabasePool({ workspace: { code: "alpha", displayName: "A" } })).rejects.toThrow();
  });
  it("keeps existing v2 sessions bound to the primary database", async () => {
    const principal = await authenticatePrincipalRequest(request(createAccountSessionToken(secret, accountId, 1)));
    expect(principal).not.toBeNull();
    expect(await getWorkspaceDatabasePool(principal!)).toMatchObject({ name: "primary" });
    expect(state.poolCalls).toEqual(["primary"]);
  });
  it("rejects disabled mode, invalid codes and a registry entry pointing at primary", async () => {
    vi.stubEnv("PORTAL_WORKSPACES_ENABLED", "false");
    await expect(resolveWorkspace("alpha")).rejects.toThrow();
    vi.stubEnv("PORTAL_WORKSPACES_ENABLED", "true");
    await expect(resolveWorkspace("../primary")).rejects.toThrow();
    const row = state.rows.get("alpha") as Record<string, unknown>; row.database_name = "PRIMARY";
    await expect(resolveWorkspace("alpha")).rejects.toThrow();
  });
  it("encrypts credentials with tenant binding and rejects copied or damaged ciphertext", () => {
    const ciphertext = encryptWorkspaceCredentials("alpha", "private fixture");
    expect(ciphertext).not.toContain("private fixture");
    expect(decryptWorkspaceCredentials("alpha", ciphertext)).toBe("private fixture");
    expect(() => decryptWorkspaceCredentials("bravo", ciphertext)).toThrow();
    const parts = ciphertext.split("."); parts[3] = Buffer.from("damaged").toString("base64url");
    expect(() => decryptWorkspaceCredentials("alpha", parts.join("."))).toThrow();
  });
});
