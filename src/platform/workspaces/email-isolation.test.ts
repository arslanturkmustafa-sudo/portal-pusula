// @vitest-environment node
import type { Pool } from "mysql2/promise";
import { describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
vi.mock("@/platform/jobs/mysql-transaction", () => ({ withUtcConsistentRead: async (pool: unknown, operation: (pool: unknown) => unknown) => operation(pool) }));
vi.mock("@/features/account/repository", () => ({ findActiveOwnerEmailRecipientById: async (pool: { name: string }, id: string) => ({ id, email: `${pool.name}@example.invalid` }) }));
vi.mock("@/platform/config/readiness-env", () => ({ getDatabaseProbeEnvironment: () => ({ DB_NAME: "primary" }) }));
import { createResendEmailOutboxAdapter } from "@/platform/email/resend-adapter";
import { registerMySqlPoolDatabase } from "@/platform/database/mysql-session-contract";
import { EMAIL_OUTBOX_EVENT_TYPE, EMAIL_OUTBOX_SCHEMA_VERSION } from "@/platform/email/outbox-email";

describe("tenant email recipients", () => {
  it("looks up matching account IDs in their own pools and namespaces external idempotency", async () => {
    const fetchEmail = vi.fn(async () => new Response(null, { status: 200 }));
    const delivery = { eventType: EMAIL_OUTBOX_EVENT_TYPE, schemaVersion: EMAIL_OUTBOX_SCHEMA_VERSION, idempotencyKey: "daily-digest:same-key",
      payload: { recipientAccountId: "11111111-1111-4111-8111-111111111111", subject: "Fixture", text: "Fixture body", html: "<p>Fixture body</p>" } };
    for (const name of ["alpha", "bravo"]) {
      const pool = { name } as unknown as Pool;
      registerMySqlPoolDatabase(pool, name);
      await createResendEmailOutboxAdapter({ pool, fetchEmail,
        getEnvironment: () => ({ enabled: true, apiKey: "fixture", fromName: "Portal", fromAddress: "portal@example.invalid" }),
      }).deliver(delivery);
    }
    const calls = fetchEmail.mock.calls as unknown as [string, RequestInit][];
    expect(JSON.parse(String(calls[0][1].body)).to).toEqual(["alpha@example.invalid"]);
    expect(JSON.parse(String(calls[1][1].body)).to).toEqual(["bravo@example.invalid"]);
    expect(new Headers(calls[0][1].headers).get("Idempotency-Key")).not.toEqual(new Headers(calls[1][1].headers).get("Idempotency-Key"));
  });
});
