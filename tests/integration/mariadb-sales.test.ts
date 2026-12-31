import { createHash } from "node:crypto";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import mysql, { type Pool, type RowDataPacket } from "mysql2/promise";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
// @ts-expect-error Migration contract is plain Node ESM.
import { readExpectedMigrations } from "../../scripts/migration-integrity.mjs";
// @ts-expect-error Migration artifact builder is plain Node ESM.
import { buildPhpMyAdminIncrementalMigrationBundle } from "../../scripts/build-phpmyadmin-incremental-migration.mjs";
import { applyMySqlSessionPolicy } from "../../scripts/mysql-session-policy.mjs";
import { registerMySqlPoolDatabase } from "@/platform/database/mysql-session-contract";
import { listSales, mutateSales } from "@/features/sales/service";
import { customerProjectLinkIsInUse } from "@/features/customers/repository";
import { createCustomer, listCustomers } from "@/features/customers/service";
import { blankOfferContent, type OfferContent } from "@/features/sales/model";
import { salesOfferFixture, salesFixtureIds as ids } from "../fixtures/sales";

const context = { principal: { role: "owner" as const, permissions: [] }, correlationId: "sales-disposable-test", now: new Date("2026-10-15T10:00:00Z") };
const profile = { relationship: "prospect", website: "https://example.com", source: "Sentetik test", rationale: "Pilot uygunluğu", sector: "Perakende", activities: ["Elektronik mağazacılığı"], tags: ["Zincir mağaza"] };
const content = { ...Object.fromEntries(Object.keys(blankOfferContent).map((key) => [key, salesOfferFixture[key as keyof OfferContent]])), need: "Elle girilen test ihtiyacı", solution: "Test çözümü", deliverables: "Test çıktısı", schedule: "Test takvimi", paymentTerms: "Elle girilen test ödeme koşulu" } as OfferContent;
describe.skipIf(process.env.PORTAL_PUSULA_DISPOSABLE_MARIADB !== "1").sequential("sales on disposable MariaDB", () => {
  let pool: Pool;
  beforeAll(async () => {
    const { DB_HOST, DB_PORT, DB_NAME, DB_USER, DB_PASSWORD } = process.env;
    if (DB_HOST !== "127.0.0.1" || DB_NAME !== "portal_pusula_migration_test" || DB_USER !== "portal_pusula_test" || DB_PASSWORD !== "portal-pusula-local-test-only" || Number(DB_PORT) === 3306) throw new Error("Disposable database required");
    pool = mysql.createPool({ host: DB_HOST, port: Number(DB_PORT), database: DB_NAME, user: DB_USER, password: DB_PASSWORD, dateStrings: true, timezone: "Z", charset: "utf8mb4", connectionLimit: 3 });
    registerMySqlPoolDatabase(pool, DB_NAME);
    const connection = await pool.getConnection();
    try {
      await applyMySqlSessionPolicy(connection, DB_NAME);
      const [tables] = await connection.query<RowDataPacket[]>("SHOW TABLES");
      if (tables.length) throw new Error("Sales test requires an empty disposable database");
      const migrations = await readExpectedMigrations(path.resolve("drizzle")) as { sqlFileName: string; hash: string; createdAt: number }[];
      const target = migrations.findIndex((m) => m.sqlFileName === "0035_sales_pipeline.sql");
      expect(target).toBe(35);
      await connection.query("CREATE TABLE __drizzle_migrations (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at bigint)");
      for (const migration of migrations.slice(0, target)) {
        const sql = await readFile(path.join("drizzle", migration.sqlFileName), "utf8");
        for (const statement of sql.split(/--> statement-breakpoint\s*/gu).map((s) => s.trim()).filter(Boolean)) await connection.query(statement);
        await connection.execute("INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)", [migration.hash, migration.createdAt]);
      }
      for (const [id, code] of [[ids.project, "SALES"], [ids.other, "OTHER"]]) await connection.execute("INSERT INTO project (id, display_name, short_code, project_type, status) VALUES (?, ?, ?, 'product', 'active')", [id, code, code]);
      const [before] = await connection.query<RowDataPacket[]>("SELECT * FROM project ORDER BY id");
      const [server] = await connection.query<RowDataPacket[]>("SELECT VERSION() AS version");
      const sha = (value: string) => createHash("sha256").update(value).digest("hex");
      const outputDirectory = await mkdtemp(path.join(tmpdir(), "portal-sales-migration-"));
      const bundle = await buildPhpMyAdminIncrementalMigrationBundle({ migrationTag: "0035_sales_pipeline", outputDirectory,
        targetDatabaseSha256: sha(DB_NAME), serverVersionSha256: sha(server[0].version) });
      expect(bundle.statementCount).toBe(23);
      const sql = await readFile(path.resolve(bundle.sqlPath), "utf8"); let success = false;
      for (const line of sql.split(/\r?\n/u).map((s) => s.trim()).filter((s) => s && !s.startsWith("--"))) {
        const [rows] = await connection.query(line);
        if (Array.isArray(rows) && rows.some((r) => (r as RowDataPacket).portal_pusula_incremental_result === "PORTAL_PUSULA_INCREMENTAL_MIGRATION_OK")) success = true;
      }
      expect(success).toBe(true);
      const [after] = await connection.query<RowDataPacket[]>("SELECT * FROM project ORDER BY id"); expect(after).toEqual(before);
    } finally { connection.release(); }
  }, 30_000);
  afterAll(async () => { if (pool) await pool.end(); });
  it("retains contact history, immutable offers and one firm identity with scoped reads and atomic followups", async () => {
    const mutate = (input: unknown) => mutateSales(pool, input, context);
    const { id: firmId } = await mutate({ action: "firm", customerId: null, displayName: "Örnek Perakende AŞ", shortCode: "EXAMPLE", projectIds: [ids.project], profile, version: 0 });
    const { id: otherFirm } = await mutate({ action: "firm", customerId: null, displayName: "Diğer Sentetik Firma", shortCode: "OTHER", projectIds: [ids.other], profile, version: 0 });
    expect(await listCustomers(pool, { relationship: "customer" })).toEqual([]);
    expect((await listCustomers(pool, { relationship: "prospect" })).map((f) => f.id).sort()).toEqual([firmId, otherFirm].sort());
    expect(await listCustomers(pool)).toHaveLength(2);
    const contact = { name: "Örnek Yetkili", role: "Lojistik", email: "first@example.com", phone: "", source: "Test", evidence: "published", active: true };
    const { id: contactId } = await mutate({ action: "contact", customerId: firmId, id: null, version: 0, contact });
    const { id: otherContact } = await mutate({ action: "contact", customerId: otherFirm, id: null, version: 0, contact });
    const { id: opportunityId } = await mutate({ action: "opportunity", customerId: firmId, id: null, version: 0, projectId: ids.project, title: "Pilot", stage: "candidate", note: "Private note" });
    const interaction = { action: "interaction", customerId: firmId, projectId: ids.project, opportunityId, contactId, parentId: null, channel: "email", direction: "outbound", occurredAtUtc: null, address: "", contactName: "", subject: "Tanıtım", summary: "Test", documentRef: "Sunum v1", status: "unknown" };
    const { id: interactionId } = await mutate(interaction);
    await mutate({ action: "contact", customerId: firmId, id: contactId, version: 1, contact: { ...contact, email: "new@example.com" } });
    await mutate({ ...interaction, parentId: interactionId, direction: "note", address: "new@example.com", status: "delivered" });
    await expect(mutate({ ...interaction, contactId: otherContact })).rejects.toThrow("reference_mismatch");
    let data = await listSales(pool, context.principal);
    expect(data.interactions.filter((i) => i.customerId === firmId).map((i) => i.address)).toEqual(["first@example.com", "first@example.com"]);
    expect(data.firms.find((f) => f.customerId === firmId)?.lastContactAtUtc).toBeNull();
    await mutate({ action: "followup", customerId: firmId, opportunityId, version: 1, title: "Pilot görüşmesi", dueOn: "2026-10-20", assigneeName: "Örnek Sorumlu", taskVersion: null });
    data = await listSales(pool, context.principal);
    const opportunity = data.opportunities.find((o) => o.id === opportunityId)!;
    await mutate({ action: "followup", customerId: firmId, opportunityId, version: opportunity.version, title: "Pilot görüşmesini teyit et", dueOn: "2026-10-21", assigneeName: "Örnek Sorumlu", taskVersion: opportunity.taskVersion });
    const [tasks] = await pool.query<RowDataPacket[]>("SELECT COUNT(*) AS n FROM work_task"); expect(Number(tasks[0].n)).toBe(1);
    const { id: templateId } = await mutate({ action: "template", id: null, name: "Pilot", content, version: 0 });
    const offerInput = { action: "offer", customerId: firmId, opportunityId, id: null, version: 0, offerNumber: "TEST-001", contactId, templateId, templateVersion: 1, issuerName: "Mühendis Kafası", content };
    const { id: offerId } = await mutate(offerInput);
    await mutate({ action: "template", id: templateId, name: "Değişmiş şablon", content: { ...content, amount: "99999" }, version: 1 });
    await mutate({ action: "offerStatus", customerId: firmId, id: offerId, version: 1, status: "sent", occurredAtUtc: null, note: "Elle kaydedildi" });
    await expect(mutate({ ...offerInput, id: offerId, version: 1, templateVersion: 2 })).rejects.toThrow("version_conflict");
    await mutate({ ...offerInput, id: offerId, version: 2, templateId: null, templateVersion: null, content: { ...content, lines: content.lines.map((line, i) => i === 0 ? { ...line, unitPrice: "11000" } : line) } });
    data = await listSales(pool, context.principal);
    const offer = data.offers.find((o) => o.id === offerId)!;
    expect(offer.revisions.map((r) => r.snapshot.lines[0].unitPrice)).toEqual(["11000", "10000.00"]);
    expect(offer.revisions[1].snapshot.templateVersion).toBe(1);
    expect(offer.events.some((e) => e.revision === 1 && e.status === "sent" && e.occurredAtUtc === null)).toBe(true);
    const scoped = await listSales(pool, { role: "member", permissions: ["customers.read", "customers.contact.read", "contracts.billing.read"], projectIds: [ids.project], customerIds: [firmId] });
    expect(scoped.firms.map((f) => f.customerId)).toEqual([firmId]); expect(scoped.contacts.map((c) => c.id)).toEqual([contactId]); expect(scoped.offers).toEqual([]);
    const current = data.opportunities.find((o) => o.id === opportunityId)!;
    await mutate({ action: "opportunity", customerId: firmId, id: opportunityId, version: current.version, projectId: ids.project, title: "Pilot", stage: "won", note: "Kabul" });
    const [counts] = await pool.query<RowDataPacket[]>("SELECT (SELECT COUNT(*) FROM customer) AS firms, (SELECT COUNT(*) FROM consulting_contract) AS contracts, (SELECT COUNT(*) FROM receivable) AS receivables");
    expect(Number(counts[0].firms)).toBe(2); expect(Number(counts[0].contracts)).toBe(0); expect(Number(counts[0].receivables)).toBe(0);
    expect((await listSales(pool, context.principal)).firms.find((f) => f.customerId === firmId)?.relationship).toBe("customer");
    expect((await listCustomers(pool, { relationship: "customer" })).map((f) => f.id)).toEqual([firmId]);
    expect((await listCustomers(pool, { relationship: "prospect" })).map((f) => f.id)).toEqual([otherFirm]);
    expect(await listCustomers(pool, { relationship: "customer", projectIds: [ids.other] })).toEqual([]);
    expect(await listCustomers(pool, { relationship: "customer", customerIds: [otherFirm] })).toEqual([]);
    const connection = await pool.getConnection();
    try { expect(await customerProjectLinkIsInUse(connection, firmId, ids.project)).toBe(true); } finally { connection.release(); }
  });
  it("keeps customers without sales profiles visible while excluding prospects", async () => {
    const legacy = await createCustomer(pool, {
      displayName: "Mevcut Hizmet Müşterisi", shortCode: "LEGACY", status: "inactive", projectIds: [ids.project],
      contactNote: null, email: null, phone: null,
    }, { correlationId: "customer-list-filter-test", now: context.now });
    const customers = await listCustomers(pool, { relationship: "customer" });
    expect(customers).toHaveLength(2);
    expect(customers).toEqual(expect.arrayContaining([expect.objectContaining({ id: legacy.id, status: "inactive" })]));
    expect(await listCustomers(pool, { relationship: "prospect", customerIds: [legacy.id] })).toEqual([]);
    expect(await listCustomers(pool)).toHaveLength(3);
  });
});
