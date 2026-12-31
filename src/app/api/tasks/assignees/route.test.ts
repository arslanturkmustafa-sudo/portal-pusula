// @vitest-environment node
import { NextRequest } from "next/server";
import { beforeEach, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
const mocks = vi.hoisted(() => ({ auth: vi.fn(), pool: vi.fn(), execute: vi.fn() }));
vi.mock("@/platform/auth/server-auth", () => ({ authenticatePrincipalRequest: mocks.auth }));
vi.mock("@/platform/workspaces/registry", () => ({ getWorkspaceDatabasePool: mocks.pool }));
vi.mock("@/platform/jobs/mysql-transaction", () => ({ withUtcConsistentRead: async (connection: object, read: (connection: object) => unknown) => read(connection) }));
import { GET } from "./route";
const principal = { kind: "account", role: "member", permissions: ["tasks.write", "tasks.assign"], workspaceId: "isolated-workspace" };
const request = () => new NextRequest("https://portal.example.test/api/tasks/assignees");
beforeEach(() => {
  vi.clearAllMocks(); mocks.auth.mockResolvedValue(principal);
  mocks.pool.mockResolvedValue({ execute: mocks.execute });
  mocks.execute.mockResolvedValue([[{ id: "user-1", displayName: "Ayşe", email: "ayse@example.invalid", password_hash: "must-not-return" }]]);
});
it("returns only assignment labels from the authenticated workspace", async () => {
  const result = await GET(request());
  expect(result.status).toBe(200);
  expect(await result.json()).toEqual({ users: [{ id: "user-1", displayName: "Ayşe", email: "ayse@example.invalid" }] });
  expect(mocks.pool).toHaveBeenCalledWith(principal);
  expect(mocks.execute).toHaveBeenCalledWith(expect.stringContaining("WHERE status = 'active'"));
  expect(result.headers.get("cache-control")).toContain("no-store");
});
it("denies anonymous, unprivileged and project-scoped requests before querying", async () => {
  for (const [user, status] of [[null, 401], [{ ...principal, permissions: ["tasks.write"] }, 403], [{ ...principal, projectIds: [] }, 403]] as const) {
    mocks.auth.mockResolvedValue(user);
    expect((await GET(request())).status).toBe(status);
  }
  expect(mocks.pool).not.toHaveBeenCalled();
});
