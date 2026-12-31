// @vitest-environment node
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
const mocks = vi.hoisted(() => ({ authenticate: vi.fn(), pool: vi.fn(), list: vi.fn(), mutate: vi.fn() }));
vi.mock("@/platform/auth/server-auth", () => ({ authenticatePrincipalRequest: mocks.authenticate }));
vi.mock("@/platform/workspaces/registry", () => ({ getWorkspaceDatabasePool: mocks.pool }));
vi.mock("@/features/sales/service", () => ({ listSales: mocks.list, mutateSales: mocks.mutate, SalesError: class extends Error {} }));
vi.mock("@/platform/logging/logger", () => ({ requestLogger: () => ({ error: vi.fn() }) }));
import { GET, POST } from "./route";
import { salesDataFixture, salesFixtureIds as ids } from "../../../../tests/fixtures/sales";

const principal = { kind: "account", role: "owner", permissions: [], accountId: ids.other, workspace: { code: "example-business", displayName: "Örnek İşletme" } };
beforeEach(() => { vi.clearAllMocks(); mocks.authenticate.mockResolvedValue(principal); mocks.pool.mockResolvedValue({ business: "example-business" }); mocks.list.mockResolvedValue(salesDataFixture()); mocks.mutate.mockResolvedValue({ id: ids.firm }); });
describe("sales request boundary", () => {
  it("rejects anonymous and contact-restricted requests before database access", async () => {
    mocks.authenticate.mockResolvedValue(null); expect((await GET(new NextRequest("http://localhost/api/sales"))).status).toBe(401);
    mocks.authenticate.mockResolvedValue({ ...principal, role: "member", permissions: ["customers.read"] });
    expect((await GET(new NextRequest("http://localhost/api/sales"))).status).toBe(403); expect(mocks.pool).not.toHaveBeenCalled();
  });
  it("rejects cross-origin writes and oversized bodies", async () => {
    const cross = new NextRequest("http://localhost/api/sales", { method: "POST", headers: { origin: "https://elsewhere.example", "content-type": "application/json" }, body: "{}" });
    expect((await POST(cross)).status).toBe(403);
    const big = new NextRequest("http://localhost/api/sales", { method: "POST", headers: { origin: "http://localhost", "content-type": "application/json" }, body: JSON.stringify({ x: "a".repeat(70_000) }) });
    expect((await POST(big)).status).toBe(400); expect(mocks.mutate).not.toHaveBeenCalled();
  });
  it("resolves the workspace pool from the authenticated principal and sends the actor to the transaction", async () => {
    const request = new NextRequest("http://localhost/api/sales", { method: "POST", headers: { origin: "http://localhost", "content-type": "application/json" }, body: '{"action":"profile"}' });
    expect((await POST(request)).status).toBe(201);
    expect(mocks.pool).toHaveBeenCalledWith(principal);
    expect(mocks.mutate).toHaveBeenCalledWith({ business: "example-business" }, { action: "profile" }, expect.objectContaining({ actorId: ids.other, principal }));
  });
  it("requires billing access for exports and rejects duplicate query parameters", async () => {
    mocks.authenticate.mockResolvedValue({ ...principal, role: "member", permissions: ["customers.read", "customers.contact.read"] });
    expect((await GET(new NextRequest(`http://localhost/api/sales?offerId=${ids.offer}&revision=1&format=print`))).status).toBe(403);
    expect(mocks.pool).not.toHaveBeenCalled();
    expect((await GET(new NextRequest("http://localhost/api/sales?format=print&format=docx"))).status).toBe(400);
  });
  it("exports only the requested firm snapshot with no internal notes and private caching", async () => {
    const result = await GET(new NextRequest(`http://localhost/api/sales?offerId=${ids.offer}&revision=1&format=print`));
    expect(result.status).toBe(200); expect(result.headers.get("Cache-Control")).toBe("private, no-store");
    const html = await result.text(); expect(html).toContain("Örnek Perakende AŞ"); expect(html).not.toContain("Yalnızca test için iç not"); expect(html).not.toContain("<script");
    expect((await GET(new NextRequest(`http://localhost/api/sales?offerId=${ids.other}&revision=1&format=print`))).status).toBe(404);
  });
});
