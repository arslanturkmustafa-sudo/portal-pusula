// @vitest-environment node
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
const mocks = vi.hoisted(() => ({ auth: vi.fn(), create: vi.fn(), list: vi.fn(), update: vi.fn() }));
vi.mock("@/platform/auth/server-auth", () => ({ authenticatePrincipalRequest: mocks.auth }));
vi.mock("@/platform/workspaces/registry", () => ({ workspacesEnabled: () => true }));
vi.mock("@/platform/workspaces/management", () => ({
  createWorkspace: mocks.create, listWorkspaces: mocks.list, updateWorkspace: mocks.update, WorkspaceSetupError: class extends Error {},
}));
import { GET, POST, PATCH } from "./route";
const origin = "https://portal.example.invalid";
const owner = { kind: "account", accountId: "11111111-1111-4111-8111-111111111111", role: "owner" };
const request = (method: string, suppliedOrigin = origin) => new NextRequest(`${origin}/api/workspaces`, { method, headers: { origin: suppliedOrigin, "content-type": "application/json" }, ...(method === "GET" ? {} : { body: "{}" }) });
beforeEach(() => { vi.clearAllMocks(); mocks.auth.mockResolvedValue(owner); mocks.list.mockResolvedValue([]); });
describe("workspace administration boundary", () => {
  it.each([null, { ...owner, role: "member" }, { ...owner, kind: "legacy" }, { ...owner, workspace: { code: "alpha", displayName: "A" } }])("rejects accounts outside primary ownership", async (principal) => {
    mocks.auth.mockResolvedValue(principal);
    expect((await GET(request("GET"))).status).toBe(403);
    expect((await POST(request("POST"))).status).toBe(403);
    expect((await PATCH(request("PATCH"))).status).toBe(403);
    expect(mocks.list).not.toHaveBeenCalled(); expect(mocks.create).not.toHaveBeenCalled(); expect(mocks.update).not.toHaveBeenCalled();
  });
  it("allows the existing primary owner and checks write origin", async () => {
    expect((await GET(request("GET"))).status).toBe(200);
    expect((await POST(request("POST", "https://other.example.invalid"))).status).toBe(403);
    expect(mocks.create).not.toHaveBeenCalled();
    expect((await POST(request("POST"))).status).toBe(201);
  });
});
