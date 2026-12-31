// @vitest-environment node

import { NextRequest } from "next/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const mocks = vi.hoisted(() => ({
  authenticate: vi.fn(), pool: {}, realize: vi.fn(),
  emailEnabled: vi.fn(() => true), scheduleEmailDispatch: vi.fn(),
}));
vi.mock("@/features/finance", async (original) => ({
  ...await original<typeof import("@/features/finance")>(),
  realizeRecurringExpensePlan: mocks.realize,
}));
vi.mock("@/platform/auth/server-auth", () => ({ authenticateAdminRequest: mocks.authenticate }));
vi.mock("@/platform/workspaces/registry", () => ({ getWorkspaceDatabasePool: async () => mocks.pool }));
vi.mock("@/platform/config/email-env", () => ({ emailNotificationsEnabled: mocks.emailEnabled }));
vi.mock("@/platform/email/immediate-dispatch", () => ({ scheduleEmailOutboxDispatch: mocks.scheduleEmailDispatch }));
vi.mock("@/platform/logging/logger", () => ({ requestLogger: () => ({ error: vi.fn() }) }));

import { POST } from "./route";

describe("recurring expense realization mail policy", () => {
  it("realizes the expense without reading email configuration or scheduling delivery", async () => {
    const actorId = "10000000-0000-4000-8000-000000000001";
    const planId = "20000000-0000-4000-8000-000000000001";
    mocks.authenticate.mockResolvedValue({ accountId: actorId, kind: "account", role: "owner" });
    mocks.realize.mockResolvedValue({ expense: { id: "expense-1" } });
    const response = await POST(new NextRequest(
      `https://portal.example/api/finance/recurring-expenses/${planId}/realize`, {
        body: JSON.stringify({ version: 1 }), method: "POST",
        headers: { "content-type": "application/json", origin: "https://portal.example" },
      },
    ), { params: Promise.resolve({ id: planId }) });
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ expense: { id: "expense-1" } });
    expect(mocks.realize).toHaveBeenCalledWith(mocks.pool, planId, { version: 1 },
      expect.objectContaining({ actorId, canMutateAccountLedger: true }));
    expect(mocks.realize.mock.calls[0]?.[3]).not.toHaveProperty("emailNotificationsEnabled");
    expect(mocks.emailEnabled).not.toHaveBeenCalled();
    expect(mocks.scheduleEmailDispatch).not.toHaveBeenCalled();
  });
});
