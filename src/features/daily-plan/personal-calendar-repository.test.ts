// @vitest-environment node

import type { PoolConnection } from "mysql2/promise";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { listPersonalCalendarVisits } from "./personal-calendar-repository";

describe("personal calendar selection", () => {
  it("requires open timed visits and active non-archived contracts/customers within a bounded period", async () => {
    const execute = vi.fn().mockResolvedValue([[], []]);
    await listPersonalCalendarVisits({ execute } as unknown as PoolConnection,
      { startDate: "2026-11-01", endDate: "2026-11-30" }, "customer-id", "Merkez");
    const [sql, parameters] = execute.mock.calls[0] as [string, string[]];
    expect(sql).toContain("visit.internal_planned_at_utc IS NOT NULL");
    expect(sql).toContain("BINARY 'planned', BINARY 'makeup_pending'");
    expect(sql).toContain("contract.archived_at_utc IS NULL AND BINARY contract.status = BINARY 'active'");
    expect(sql).toContain("customer.archived_at_utc IS NULL AND BINARY customer.status = BINARY 'active'");
    expect(sql).toContain("LIMIT 1001");
    expect(parameters).toEqual(["2026-11-01", "2026-11-30", "customer-id", "Merkez"]);
    expect(sql).not.toContain("customer-id");
  });
});
