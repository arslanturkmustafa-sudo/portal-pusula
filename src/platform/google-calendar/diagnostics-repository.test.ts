// @vitest-environment node
import type { Pool } from "mysql2/promise";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const mocks = vi.hoisted(() => ({ execute: vi.fn(), read: vi.fn() }));
vi.mock("@/platform/jobs/mysql-transaction", () => ({
  withUtcConsistentRead: mocks.read,
}));

import { getGoogleCalendarDiagnosticsHistory } from "./diagnostics-repository";

const configuration = "a".repeat(64);
const source = "b".repeat(64);
const pool = {} as Pool;
const latest = {
  status: "retry", attempt_count: 2, max_attempts: 5,
  created_at_utc: "2026-11-29 09:00:00.000000", updated_at_utc: "2026-11-29 09:05:00.000000",
  delivered_at_utc: null, last_error_code: "delivery_failed", matches_current_source: 0,
  id: "never-return-this-id", payload: { privateKey: "never-return-this-key" },
};

beforeEach(() => {
  vi.resetAllMocks();
  mocks.read.mockImplementation(async (_pool, operation) => operation({ execute: mocks.execute }));
  mocks.execute.mockResolvedValueOnce([[latest], []])
    .mockResolvedValueOnce([[{ last_successful_at_utc: "2026-11-28 09:00:00.000000" }], []]);
});

describe("read-only Google Calendar diagnostic history", () => {
  it("keeps the current-configuration latest attempt separate from its historical last success", async () => {
    const result = await getGoogleCalendarDiagnosticsHistory(pool, configuration, source);
    expect(result).toEqual({
      latest: { status: "retry", attemptCount: 2, maxAttempts: 5,
        createdAtUtc: "2026-11-29T09:00:00.000Z", updatedAtUtc: "2026-11-29T09:05:00.000Z",
        deliveredAtUtc: null, lastErrorCode: "delivery_failed", matchesCurrentSource: false },
      lastSuccessfulAtUtc: "2026-11-28T09:00:00.000Z",
    });
    expect(mocks.read).toHaveBeenCalledWith(pool, expect.any(Function));
    const [latestSql, latestParameters] = mocks.execute.mock.calls[0] as [string, unknown[]];
    expect(latestSql).toContain("ORDER BY created_at_utc DESC, id DESC LIMIT 1");
    expect(latestParameters).toEqual([source, "google_calendar.sync", configuration]);
    const [successSql, successParameters] = mocks.execute.mock.calls[1] as [string, unknown[]];
    expect(successSql).toContain("MAX(delivered_at_utc)");
    expect(successSql).not.toContain("$.sourceHash");
    expect(successParameters).toEqual(["google_calendar.sync", configuration]);
    for (const [sql] of mocks.execute.mock.calls) expect(sql).not.toMatch(/\b(?:INSERT|UPDATE|DELETE|REPLACE|ALTER|CREATE)\b/iu);
    expect(JSON.stringify(result)).not.toContain("never-return");
  });

  it("returns explicit null history when no configuration attempt or real success exists", async () => {
    mocks.execute.mockReset().mockResolvedValueOnce([[], []])
      .mockResolvedValueOnce([[{ last_successful_at_utc: null }], []]);
    expect(await getGoogleCalendarDiagnosticsHistory(pool, configuration, source)).toEqual({ latest: null, lastSuccessfulAtUtc: null });
  });

  it("normalizes an unrecognized stored error without exposing arbitrary persisted strings", async () => {
    mocks.execute.mockReset().mockResolvedValueOnce([[{ ...latest, last_error_code: "secret-provider-response", matches_current_source: 1 }], []])
      .mockResolvedValueOnce([[{ last_successful_at_utc: null }], []]);
    const result = await getGoogleCalendarDiagnosticsHistory(pool, configuration, source);
    expect(result.latest?.lastErrorCode).toBe("unexpected_error");
    expect(result.latest?.matchesCurrentSource).toBe(true);
    expect(JSON.stringify(result)).not.toContain("secret-provider-response");
  });

  it("rejects invalid context before any query and invalid persisted attempt metadata", async () => {
    await expect(getGoogleCalendarDiagnosticsHistory(pool, "not-a-configuration", source)).rejects.toThrow();
    expect(mocks.read).not.toHaveBeenCalled();
    mocks.execute.mockReset().mockResolvedValueOnce([[{ ...latest, attempt_count: 6 }], []])
      .mockResolvedValueOnce([[{ last_successful_at_utc: null }], []]);
    await expect(getGoogleCalendarDiagnosticsHistory(pool, configuration, source)).rejects.toThrow();
  });
});
