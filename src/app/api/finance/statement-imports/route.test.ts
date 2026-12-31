// @vitest-environment node

import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { PermissionCode } from "@/platform/auth/permissions";

vi.mock("server-only", () => ({}));

const mocked = vi.hoisted(() => ({ auth: vi.fn(), pool: vi.fn(), list: vi.fn(), save: vi.fn() }));
vi.mock("@/platform/auth/server-auth", () => ({ authenticatePrincipalRequest: mocked.auth }));
vi.mock("@/platform/workspaces/registry", () => ({ getWorkspaceDatabasePool: mocked.pool }));
vi.mock("@/features/finance/statement-import-repository", () => ({
  listStatementRows: mocked.list,
  saveStatementRows: mocked.save,
  StatementCursorNotFoundError: class extends Error {},
  StatementTargetInactiveError: class extends Error {},
  StatementTargetNotFoundError: class extends Error {},
}));

import { GET, POST } from "./route";

const url = "https://portal.example/api/finance/statement-imports";
const id = "10000000-0000-4000-8000-000000000001";
const accountId = "20000000-0000-4000-8000-000000000001";
const database = { workspace: "synthetic" };
const movement = { occurredOn: "2026-11-13", amount: "-10.15", currency: "TRY", description: "Örnek harcama", occurrence: 1 };
const bankImport = { targetType: "bank", targetId: id, rows: [movement] };

function authenticate(...permissions: PermissionCode[]) {
  const principal = { accountId, permissions, role: "member", kind: "account", workspace: { code: "synthetic" } };
  mocked.auth.mockResolvedValue(principal);
  return principal;
}

function post(content: unknown, headers: Record<string, string> = {}) {
  return new NextRequest(url, {
    method: "POST",
    headers: { origin: "https://portal.example", "content-type": "application/json", ...headers },
    body: JSON.stringify(content),
  });
}

describe("finance statement import access and input boundary", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocked.pool.mockResolvedValue(database);
    mocked.list.mockResolvedValue({ rows: [], nextCursor: null });
    mocked.save.mockResolvedValue({ importedCount: 1, duplicateCount: 0 });
  });

  it("enforces the selected target's read and write grants before accessing a workspace database", async () => {
    mocked.auth.mockResolvedValue(null);
    expect((await GET(new NextRequest(url))).status).toBe(401);
    authenticate("finance.accounts.read");
    expect((await GET(new NextRequest(`${url}?targetType=card&targetId=${id}`))).status).toBe(403);
    expect((await POST(post(bankImport))).status).toBe(403);
    authenticate("finance.cards.read", "finance.cards.write");
    expect((await POST(post(bankImport))).status).toBe(403);
    expect(mocked.pool).not.toHaveBeenCalled();
  });

  it("rejects an unrelated origin, raw upload, oversized body and invalid normalized rows", async () => {
    authenticate("finance.accounts.read", "finance.accounts.write");
    expect((await POST(post(bankImport, { origin: "https://other.example" }))).status).toBe(403);
    expect((await POST(post(bankImport, { "content-type": "text/csv" }))).status).toBe(415);
    expect((await POST(post(bankImport, { "content-length": "1048577" }))).status).toBe(413);
    expect((await POST(post({ ...bankImport, raw: "x".repeat(1_048_576) }))).status).toBe(413);
    for (const invalid of [{ occurredOn: "2026-02-30" }, { amount: "-0.0000" }, { occurrence: 0 }, { currency: "try" }, { fileName: "fake.csv" }]) {
      expect((await POST(post({ ...bankImport, rows: [{ ...movement, ...invalid }] }))).status).toBe(400);
    }
    expect(mocked.pool).not.toHaveBeenCalled();
  });

  it("stores confirmed rows through the authenticated workspace and prevents history caching", async () => {
    const principal = authenticate("finance.accounts.read", "finance.accounts.write");
    const saved = await POST(post(bankImport));
    expect(saved.status).toBe(201);
    expect(await saved.json()).toEqual({ importedCount: 1, duplicateCount: 0 });
    expect(mocked.pool).toHaveBeenCalledWith(principal);
    expect(mocked.save).toHaveBeenCalledWith(database, bankImport, expect.objectContaining({ actorId: accountId }));
    const history = await GET(new NextRequest(`${url}?targetType=bank&targetId=${id}`));
    expect(history.status).toBe(200);
    expect(history.headers.get("cache-control")).toContain("private, no-store");
    expect(mocked.list).toHaveBeenCalledWith(database, { targetType: "bank", targetId: id });
  });
});
