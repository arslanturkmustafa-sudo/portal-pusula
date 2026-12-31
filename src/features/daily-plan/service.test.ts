// @vitest-environment node

import type { Pool } from "mysql2/promise";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const mocks = vi.hoisted(() => ({
  listDailyAgendaItems: vi.fn(),
  listDailyPlanCustomerOptions: vi.fn(),
  listDailyPlanTasks: vi.fn(),
  withUtcTransaction: vi.fn(),
}));

vi.mock("@/features/daily-plan/repository", () => ({
  listDailyAgendaItems: mocks.listDailyAgendaItems,
  listDailyPlanCustomerOptions: mocks.listDailyPlanCustomerOptions,
  listDailyPlanTasks: mocks.listDailyPlanTasks,
}));

vi.mock("@/platform/jobs/mysql-transaction", () => ({
  withUtcTransaction: mocks.withUtcTransaction,
}));

import {
  dailyAgendaRange,
  getDailyAgenda,
  MAX_DAILY_PLAN_RANGE_DAYS,
} from "@/features/daily-plan/service";

const item = {
  committedOn: "2026-09-02",
  contractId: "20000000-0000-4000-8000-000000000001",
  customerCode: "ONCU",
  customerId: "10000000-0000-4000-8000-000000000001",
  customerName: "Öncü Üretim",
  internalDurationMinutes: 120,
  internalPlannedAtUtc: "2026-09-02 06:00:00.000000",
  locationLabel: "Merkez ofis",
  resolutionStatus: "planned" as const,
  visitId: "30000000-0000-4000-8000-000000000001",
};

const task = {
  calendarOn: "2026-09-02",
  calendarSource: "visit" as const,
  customerId: "10000000-0000-4000-8000-000000000001",
  customerName: "Öncü Üretim",
  dueOn: "2026-09-05",
  id: "40000000-0000-4000-8000-000000000001",
  linkedVisitId: "30000000-0000-4000-8000-000000000001",
  locationLabel: "Merkez ofis",
  projectName: "Dönüşüm Programı",
  status: "todo" as const,
  title: "Saha gözlemlerini hazırla",
};

const customer = {
  code: "ONCU",
  hasActiveContract: true,
  id: "10000000-0000-4000-8000-000000000001",
  name: "Öncü Üretim",
};

describe("daily agenda service", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.withUtcTransaction.mockImplementation(
      async (_pool: unknown, operation: (connection: object) => unknown) =>
        operation({}),
    );
    mocks.listDailyAgendaItems.mockResolvedValue([item]);
    mocks.listDailyPlanCustomerOptions.mockResolvedValue([customer]);
    mocks.listDailyPlanTasks.mockResolvedValue([task]);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("loads the viewed range and current Istanbul contract date in one UTC transaction", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-28T21:30:00Z"));
    const pool = {} as Pool;

    await expect(getDailyAgenda(pool, "2026-09-02", "day", true)).resolves.toEqual({
      customers: [customer],
      date: "2026-09-02",
      items: [item],
      range: { endDate: "2026-09-02", startDate: "2026-09-02" },
      tasks: [task],
      view: "day",
    });
    expect(mocks.withUtcTransaction).toHaveBeenCalledWith(
      pool,
      expect.any(Function),
    );
    expect(mocks.listDailyAgendaItems).toHaveBeenCalledWith(
      expect.anything(),
      "2026-09-02",
      "2026-09-02",
      null,
    );
    expect(mocks.listDailyPlanCustomerOptions).toHaveBeenCalledWith(
      expect.anything(),
      "2026-11-29",
    );
    expect(mocks.listDailyPlanTasks).toHaveBeenCalledWith(
      expect.anything(),
      "2026-09-02",
      "2026-09-02",
      null,
    );
  });

  it("uses Monday through Sunday for a weekly view", async () => {
    await expect(
      getDailyAgenda({} as Pool, "2026-09-02", "week", true),
    ).resolves.toMatchObject({
      range: { endDate: "2026-09-06", startDate: "2026-08-31" },
      view: "week",
    });
    expect(mocks.listDailyAgendaItems).toHaveBeenCalledWith(
      expect.anything(),
      "2026-08-31",
      "2026-09-06",
      null,
    );
    expect(mocks.listDailyPlanTasks).toHaveBeenCalledWith(
      expect.anything(),
      "2026-08-31",
      "2026-09-06",
      null,
    );
  });

  it("does not query or disclose tasks when task access is excluded", async () => {
    await expect(
      getDailyAgenda({} as Pool, "2026-09-02", "day", false),
    ).resolves.toMatchObject({ tasks: [] });
    expect(mocks.listDailyAgendaItems).toHaveBeenCalledOnce();
    expect(mocks.listDailyPlanTasks).not.toHaveBeenCalled();
  });

  it("passes a validated customer scope to both repositories", async () => {
    const customerId = "10000000-0000-4000-8000-000000000001";

    await getDailyAgenda({} as Pool, "2026-09-02", "day", true, customerId);

    expect(mocks.listDailyAgendaItems).toHaveBeenCalledWith(
      expect.anything(),
      "2026-09-02",
      "2026-09-02",
      customerId,
    );
    expect(mocks.listDailyPlanTasks).toHaveBeenCalledWith(
      expect.anything(),
      "2026-09-02",
      "2026-09-02",
      customerId,
    );
  });

  it("rejects an invalid customer scope before opening a transaction", async () => {
    await expect(
      getDailyAgenda({} as Pool, "2026-09-02", "day", true, "customer-1"),
    ).rejects.toMatchObject({ name: "ZodError" });
    expect(mocks.withUtcTransaction).not.toHaveBeenCalled();
  });

  it("uses the full calendar month within the maximum query range", () => {
    expect(dailyAgendaRange("2028-02-29", "month")).toEqual({
      date: "2028-02-29",
      range: { endDate: "2028-02-29", startDate: "2028-02-01" },
      view: "month",
    });
    expect(MAX_DAILY_PLAN_RANGE_DAYS).toBe(31);
  });

  it("keeps boundary weeks inside supported ISO dates", () => {
    expect(dailyAgendaRange("1000-01-01", "week").range.startDate).toBe(
      "1000-01-01",
    );
    expect(dailyAgendaRange("9999-12-31", "week").range.endDate).toBe(
      "9999-12-31",
    );
  });

  it("rejects an impossible date before opening a database transaction", async () => {
    await expect(
      getDailyAgenda({} as Pool, "2026-02-30", "day", true),
    ).rejects.toMatchObject({
      name: "ZodError",
    });
    expect(mocks.withUtcTransaction).not.toHaveBeenCalled();
    expect(mocks.listDailyAgendaItems).not.toHaveBeenCalled();
    expect(mocks.listDailyPlanCustomerOptions).not.toHaveBeenCalled();
    expect(mocks.listDailyPlanTasks).not.toHaveBeenCalled();
  });

  it("rejects an unsupported view before opening a database transaction", async () => {
    await expect(
      getDailyAgenda({} as Pool, "2026-09-02", "quarter", true),
    ).rejects.toMatchObject({ name: "ZodError" });
    expect(mocks.withUtcTransaction).not.toHaveBeenCalled();
    expect(mocks.listDailyPlanTasks).not.toHaveBeenCalled();
  });
});
