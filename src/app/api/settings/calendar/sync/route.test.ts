// @vitest-environment node
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
const mocks = vi.hoisted(() => ({ authenticate: vi.fn(), queue: vi.fn(), getPool: vi.fn(), pool: {} }));
vi.mock("@/platform/auth/server-auth", () => ({ authenticatePrincipalRequest: mocks.authenticate }));
vi.mock("@/platform/workspaces/registry", () => ({ getWorkspaceDatabasePool: mocks.getPool }));
vi.mock("@/platform/google-calendar/manual-sync", () => ({ requestManualGoogleCalendarSync: mocks.queue,
  ManualCalendarSyncError: class extends Error { constructor(readonly code: string) { super("Safe failure"); } } }));
import { ManualCalendarSyncError } from "@/platform/google-calendar/manual-sync";
import { POST } from "./route";
const principal = { accountId: "10000000-0000-4000-8000-000000000001", credentialVersion: 2,
  displayName: "Sahip", kind: "account", role: "owner", permissions: [] };
function request(body = "{}", headers: Record<string, string> = {}, query = "") {
  return new NextRequest(`https://portal.example.test/api/settings/calendar/sync${query}`, { method: "POST", body,
    headers: { origin: "https://portal.example.test", "content-type": "application/json", ...headers } });
}
beforeEach(() => {
  vi.resetAllMocks(); mocks.authenticate.mockResolvedValue(principal); mocks.getPool.mockResolvedValue(mocks.pool);
  mocks.queue.mockResolvedValue({ status: "queued", retryAfterSeconds: 60 });
});
describe("manual calendar synchronization boundary", () => {
  it.each([[null, 401], [{ ...principal, role: "member" }, 403], [{ ...principal, kind: "legacy" }, 409],
    [{ ...principal, workspace: { code: "other", displayName: "Diğer" } }, 403]])("requires the primary account owner", async (value, status) => {
    mocks.authenticate.mockResolvedValue(value); expect((await POST(request())).status).toBe(status);
    expect(mocks.queue).not.toHaveBeenCalled(); expect(mocks.getPool).not.toHaveBeenCalled();
  });
  it.each([
    ["{}", { origin: "https://other.example.test" }, "", 403],
    ["{}", { "content-type": "text/plain" }, "", 415],
    ['{"cancelAll":true}', {}, "", 400], ["{", {}, "", 400], [" ".repeat(257), {}, "", 400],
    ["{}", {}, "?configurationId=other", 400],
  ] as const)("rejects cross-site, malformed or caller-selected operations", async (body, headers, query, status) => {
    expect((await POST(request(body, headers, query))).status).toBe(status);
    expect(mocks.queue).not.toHaveBeenCalled();
  });
  it("acknowledges durable queueing without claiming Google synchronization or returning internal fields", async () => {
    const response = await POST(request()); const result = await response.json();
    expect(response.status).toBe(202); expect(result.status).toBe("queued");
    expect(result.requestedAtUtc).toMatch(/^\d{4}-\d{2}-\d{2}T/u);
    expect(Object.keys(result).sort()).toEqual(["requestedAtUtc", "status"]);
    expect(mocks.queue).toHaveBeenCalledWith(mocks.pool, expect.any(Date));
    expect(response.headers.get("cache-control")).toContain("private, no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  });
  it("returns the durable cooldown without adding another request", async () => {
    mocks.queue.mockResolvedValue({ status: "cooldown", retryAfterSeconds: 59 });
    const response = await POST(request());
    expect(response.status).toBe(429); expect(response.headers.get("retry-after")).toBe("59");
    expect(await response.json()).toEqual({ status: "rate_limited" });
  });
  it.each([new ManualCalendarSyncError("disabled"), new ManualCalendarSyncError("unavailable"), new Error("private provider detail")])
    ("reports a safe failure without exposing provider details", async error => {
      mocks.queue.mockRejectedValue(error); const response = await POST(request());
      expect(response.status).toBe(error instanceof ManualCalendarSyncError && error.code === "disabled" ? 409 : 503);
      expect(JSON.stringify(await response.json())).not.toContain("private");
    });
});
