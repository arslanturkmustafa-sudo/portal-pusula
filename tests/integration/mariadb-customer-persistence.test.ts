// @vitest-environment node

import { randomUUID } from "node:crypto";

import mysql, { type Pool, type RowDataPacket } from "mysql2/promise";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { createCustomerContract } from "../../src/features/contracts/service";
import {
  createCustomer,
  listCustomers,
  updateCustomer,
} from "../../src/features/customers/service";
import { createProject } from "../../src/features/projects/service";
import { registerMySqlPoolDatabase } from "../../src/platform/database/mysql-session-contract";

const enabled = process.env.PORTAL_PUSULA_DISPOSABLE_MARIADB === "1";

type AuditRow = RowDataPacket & {
  action: string;
  after_summary: string | null;
  before_summary: string | null;
  entity_id: string;
};

function requiredEnvironment(name: string): string {
  const value = process.env[name];
  if (!enabled || !value) {
    throw new Error("Disposable MariaDB customer test environment is incomplete.");
  }
  return value;
}

describe.skipIf(!enabled)("MariaDB customer persistence", () => {
  let pool: Pool;

  beforeAll(() => {
    const database = requiredEnvironment("DB_NAME");
    pool = mysql.createPool({
      charset: "utf8mb4",
      connectionLimit: 2,
      database,
      host: requiredEnvironment("DB_HOST"),
      password: requiredEnvironment("DB_PASSWORD"),
      port: Number(requiredEnvironment("DB_PORT")),
      timezone: "Z",
      user: requiredEnvironment("DB_USER"),
    });
    registerMySqlPoolDatabase(pool, database);
  });

  afterAll(async () => {
    await pool?.end();
  });

  it("lists each active contract year once including both year boundaries", async () => {
    const context = { correlationId: randomUUID() };
    const project = await createProject(pool, {
      displayName: "Sözleşme yılları",
      projectType: "consulting",
      shortCode: `YIL_${randomUUID().slice(0, 8)}`,
    }, context);
    async function addCustomer(name: string) {
      return createCustomer(pool, {
        contactNote: null,
        displayName: name,
        email: null,
        phone: null,
        projectIds: [project.id],
        shortCode: `FIRMA_${randomUUID().slice(0, 8)}`,
        status: "active",
      }, context);
    }
    const previous = await addCustomer("Yalnız 2026");
    const next = await addCustomer("Yalnız 2027");
    const both = await addCustomer("Yıl geçişi");
    const none = await addCustomer("Sözleşmesiz");
    for (const [customer, status, startsOn, endsOn] of [
      [previous, "active", "2026-12-31", "2026-12-31"],
      [previous, "draft", "2027-01-01", "2027-12-31"],
      [next, "closed", "2026-01-01", "2026-12-31"],
      [next, "active", "2027-12-31", "2027-12-31"],
      [both, "active", "2026-01-01", "2026-06-30"],
      [both, "active", "2026-12-31", "2027-01-01"],
    ] as const) {
      await createCustomerContract(pool, customer.id, {
        endsOn, startsOn, status,
        internalNote: null,
        monthlyFeeAmount: "1000",
        paymentDay: 5,
        projectId: project.id,
        vatMode: "exempt",
        vatRate: "0",
      }, context);
    }

    const customers = await listCustomers(
      pool,
      {
        relationship: "customer",
        includeBilling: true,
        includeContractYears: true,
        includeVisits: true,
      },
      new Date("2026-07-01T09:00:00Z"),
    );
    for (const [customer, years] of [
      [previous, ["2026"]],
      [next, ["2027"]],
      [both, ["2026", "2027"]],
      [none, []],
    ] as const) {
      const matches = customers.filter((row) => row.id === customer.id);
      expect(matches).toHaveLength(1);
      expect(matches[0].projects).toHaveLength(1);
      expect(matches[0].overview.contractYears).toEqual(years);
    }
  });

  it("creates, reads, updates and audits a Turkish customer record", async () => {
    const correlationId = randomUUID();
    const project = await createProject(
      pool,
      {
        budgetAmount: null,
        displayName: "Müşteri Kalıcılık Projesi",
        internalNote: null,
        objective: null,
        projectType: "consulting",
        shortCode: `MCP_${randomUUID().replaceAll("-", "").slice(0, 8).toUpperCase()}`,
        startsOn: null,
        status: "active",
        targetEndsOn: null,
      },
      { correlationId: randomUUID(), now: new Date("2026-09-01T08:00:00.000Z") },
    );
    const created = await createCustomer(
      pool,
      {
        contactNote: "Üretim müdürüyle salı günü görüşülecek.",
        displayName: "Öncü Üretim Çözümleri",
        email: "yonetim@oncu.example",
        phone: "+90 532 000 00 00",
        projectIds: [project.id],
        shortCode: "oncu_uretim",
        status: "active",
      },
      { correlationId, now: new Date("2026-09-01T08:15:30.123Z") },
    );

    expect(created.shortCode).toBe("ONCU_URETIM");
    expect(created.displayName).toBe("Öncü Üretim Çözümleri");
    expect(created.projects).toEqual([
      {
        displayName: project.displayName,
        id: project.id,
        shortCode: project.shortCode,
        status: project.status,
      },
    ]);

    const listedAfterCreate = await listCustomers(pool);
    expect(listedAfterCreate).toContainEqual(created);

    const updated = await updateCustomer(
      pool,
      created.id,
      {
        displayName: "Öncü Üretim ve Dağıtım",
        status: "inactive",
        version: created.version,
      },
      { correlationId, now: new Date("2026-09-01T09:45:00.456Z") },
    );
    expect(updated.displayName).toBe("Öncü Üretim ve Dağıtım");
    expect(updated.status).toBe("inactive");

    const listedAfterUpdate = await listCustomers(pool);
    expect(listedAfterUpdate).toContainEqual(updated);

    const [auditRows] = await pool.execute<AuditRow[]>(
      `SELECT action, entity_id, before_summary, after_summary
         FROM audit_event
        WHERE correlation_id = ?
        ORDER BY occurred_at_utc ASC, id ASC`,
      [correlationId],
    );

    expect(auditRows).toHaveLength(2);
    expect(auditRows.map((row) => row.action)).toEqual([
      "customer.created",
      "customer.updated",
    ]);
    expect(auditRows.every((row) => row.entity_id === created.id)).toBe(true);

    const serializedAudit = JSON.stringify(auditRows);
    expect(serializedAudit).toContain("Öncü Üretim ve Dağıtım");
    expect(serializedAudit).not.toContain("yonetim@oncu.example");
    expect(serializedAudit).not.toContain("+90 532 000 00 00");
    expect(serializedAudit).not.toContain("Üretim müdürüyle");
  });
});
