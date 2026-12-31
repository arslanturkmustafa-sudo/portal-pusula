// @vitest-environment node
import { NextRequest } from "next/server";
import { beforeEach, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
const mocks = vi.hoisted(() => ({ auth: vi.fn(), reset: vi.fn(), pool: vi.fn() }));
vi.mock("@/platform/auth/server-auth", () => ({ authenticatePrincipalRequest: mocks.auth }));
vi.mock("@/platform/workspaces/registry", () => ({ getWorkspaceDatabasePool: mocks.pool }));
vi.mock("@/platform/config/auth-env", () => ({ getAuthEnvironment: () => ({ SESSION_SECRET: "AbcdEFgh12345678" }) }));
vi.mock("@/features/account/service", async importOriginal => ({ ...await importOriginal<object>(), resetManagedUserPassword: mocks.reset }));
import { POST } from "./route";
const id = "10000000-0000-4000-8000-000000000001";
const owner = { kind: "account", role: "owner", accountId: "20000000-0000-4000-8000-000000000001", credentialVersion: 2 };
const password = "portal-pusula-local-test-only";
const context = { params: Promise.resolve({ id }) };
function request(origin = "https://portal.example.test", body = { newPassword: password, confirmation: password }) {
  return new NextRequest(`https://portal.example.test/api/users/${id}/password`, { method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify(body) });
}
beforeEach(() => { vi.clearAllMocks(); mocks.auth.mockResolvedValue(owner); mocks.pool.mockResolvedValue({}); });
it("rejects anonymous, member and cross-origin resets before any write", async () => {
  mocks.auth.mockResolvedValueOnce(null);
  expect((await POST(request(), context)).status).toBe(401);
  mocks.auth.mockResolvedValueOnce({ ...owner, role: "member" });
  expect((await POST(request(), context)).status).toBe(403);
  expect((await POST(request("https://foreign.example.test"), context)).status).toBe(403);
  expect(mocks.reset).not.toHaveBeenCalled();
});
it("validates confirmation and returns no credential material on success", async () => {
  expect((await POST(request(undefined, { newPassword: password, confirmation: `${password}-different` }), context)).status).toBe(400);
  expect(mocks.reset).not.toHaveBeenCalled();
  const response = await POST(request(), context);
  expect(await response.json()).toEqual({ status: "password_reset" });
  expect(response.headers.get("cache-control")).toContain("no-store");
  expect(mocks.reset).toHaveBeenCalledWith({}, id, { newPassword: password, confirmation: password }, expect.objectContaining({ actorId: owner.accountId, actorCredentialVersion: 2 }));
});
