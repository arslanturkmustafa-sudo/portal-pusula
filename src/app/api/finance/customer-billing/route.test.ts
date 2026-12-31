// @vitest-environment node
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
const mocks = vi.hoisted(() => ({ auth: vi.fn(), list: vi.fn(), get: vi.fn(), mutate: vi.fn(), pool: vi.fn() }));
vi.mock("@/platform/auth/server-auth", () => ({ authenticateAdminRequest: mocks.auth }));
vi.mock("@/platform/workspaces/registry", () => ({ getWorkspaceDatabasePool: mocks.pool }));
vi.mock("@/platform/auth/permissions", () => ({ hasPermission: () => false }));
vi.mock("@/features/finance/customer-billing-service", () => ({ listCustomerBilling: mocks.list, getCustomerReconciliation: mocks.get, mutateCustomerBilling: mocks.mutate, CustomerBillingError: class extends Error {} }));
import { GET, POST } from "./route";
const id = "10000000-0000-4000-8000-000000000001";
const base = "https://portal.example/api/finance/customer-billing";
describe("customer billing API boundary", () => {
  beforeEach(() => { vi.clearAllMocks(); mocks.auth.mockResolvedValue({ kind: "account", accountId: id }); mocks.pool.mockResolvedValue({ workspace: "selected" }); mocks.list.mockResolvedValue({ expenses: [], reconciliations: [], preview: {} }); });
  it("blocks unauthenticated reads and writes", async () => {
    mocks.auth.mockResolvedValue(null);
    expect((await GET(new NextRequest(`${base}?customerId=${id}&month=2026-10`))).status).toBe(401);
    expect((await POST(new NextRequest(base, { method: "POST" }))).status).toBe(401);
    expect(mocks.pool).not.toHaveBeenCalled();
  });
  it("scopes reads to the selected workspace, firm and month without write capability", async () => {
    const response = await GET(new NextRequest(`${base}?customerId=${id}&month=2026-10`));
    expect(mocks.list).toHaveBeenCalledWith({ workspace: "selected" }, id, "2026-10");
    expect(await response.json()).toMatchObject({ canWrite: false, canReadCalendar: false });
    expect((await GET(new NextRequest(`${base}?customerId=${id}&month=2026-10&month=2026-11`))).status).toBe(400);
  });
  it("rejects foreign origins and invalid writes before persistence", async () => {
    const body = JSON.stringify({ action: "expense", customerId: id, id, description: "Travel", incurredOn: "2026-10-05", netAmount: "100", vatAmount: "20" });
    expect((await POST(new NextRequest(base, { method: "POST", headers: { origin: "https://other.example", "content-type": "application/json" }, body }))).status).toBe(403);
    expect((await POST(new NextRequest(base, { method: "POST", headers: { origin: "https://portal.example", "content-type": "application/json" }, body: body.replace("2026-10-05", "2026-02-30") }))).status).toBe(400);
    expect(mocks.mutate).not.toHaveBeenCalled();
  });
});
