import { createHash, randomUUID } from "node:crypto";
import { readFile, mkdir } from "node:fs/promises";
import path from "node:path";
import mysql, { type Pool, type RowDataPacket } from "mysql2/promise";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
// @ts-expect-error Deployment builders are plain Node ESM.
import { buildPhpMyAdminIncrementalMigrationBundle } from "../../scripts/build-phpmyadmin-incremental-migration.mjs";
// @ts-expect-error Migration integrity is plain Node ESM.
import { readExpectedMigrations } from "../../scripts/migration-integrity.mjs";
import { createTask, listTasks, updateTask } from "@/features/tasks/service";
import { registerMySqlPoolDatabase } from "@/platform/database/mysql-session-contract";

import { authenticateAccountLogin, createManagedUser, resetManagedUserPassword, updateManagedUser, validateAccountPrincipalSession } from "@/features/account/service";
import { runLoginAttemptWithThrottle } from "@/platform/auth/login-throttle";
import { createProject, listProjects } from "@/features/projects/service";
import { createCustomer, listCustomers } from "@/features/customers/service";
import { changeTaskLifecycle } from "@/features/tasks/lifecycle-service";
import { getCustomerTaskReport } from "@/features/task-reports/service";
import { getTodayOverview } from "@/features/today/service";

const enabled = process.env.PORTAL_PUSULA_DISPOSABLE_MARIADB === "1";
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
describe.skipIf(!enabled)("firm and project access on disposable MariaDB", () => {
  let pool: Pool;
  const ownerId = randomUUID(), memberId = randomUUID();
  const context = { actorId: ownerId, correlationId: "firm-access-fixture" };
  let projectA: string, projectB: string, firmA: string, firmB: string;
  let allowedTask: string, hiddenTask: string;
  beforeAll(async () => {
    const port = Number(process.env.DB_PORT);
    if (process.env.DB_HOST !== "127.0.0.1" || process.env.DB_NAME !== "portal_pusula_migration_test" || process.env.DB_USER !== "portal_pusula_test" || process.env.DB_PASSWORD !== "portal-pusula-local-test-only" || !Number.isInteger(port) || port < 1024 || port === 3306) throw new Error("Disposable MariaDB required");
    pool = mysql.createPool({ host: "127.0.0.1", port, database: process.env.DB_NAME, user: process.env.DB_USER, password: process.env.DB_PASSWORD, connectionLimit: 1, multipleStatements: true, dateStrings: true });
    registerMySqlPoolDatabase(pool, "portal_pusula_migration_test");
    await pool.query("SET NAMES utf8mb4 COLLATE utf8mb4_unicode_ci");
    await pool.query("SET time_zone = '+00:00'");
    await pool.query("CREATE TABLE __drizzle_migrations (id SERIAL PRIMARY KEY, hash TEXT NOT NULL, created_at BIGINT)");
    const migrations = await readExpectedMigrations(path.join(process.cwd(), "drizzle"));
    for (const migration of migrations.slice(0, 31)) {
      const sql = await readFile(path.join(process.cwd(), "drizzle", migration.sqlFileName), "utf8");
      for (const statement of sql.split(/--> statement-breakpoint\s*/u).filter((item: string) => item.trim())) await pool.query(statement);
      await pool.execute("INSERT INTO __drizzle_migrations (hash,created_at) VALUES (?,?)", [migration.hash, migration.createdAt]);
    }
    for (const [id,role] of [[ownerId,"owner"], [memberId,"member"]]) await pool.execute("INSERT INTO user_account (id,email,display_name,role,password_hash,password_changed_at_utc,created_at_utc,updated_at_utc) VALUES (?,?,?,?,?,'2026-09-01','2026-09-01','2026-09-01')", [id, `${role}@example.invalid`, "Synthetic member", role, `scrypt:32768:8:1:${"A".repeat(22)}:${"A".repeat(86)}`]);
    const [identity] = await pool.query<RowDataPacket[]>("SELECT DATABASE() AS db, VERSION() AS version");
    const outputDirectory = path.join(process.cwd(), "outputs/customer-access-check"); await mkdir(outputDirectory, { recursive: true });
    const bundle = await buildPhpMyAdminIncrementalMigrationBundle({ migrationTag: "0031_user_customer_access", projectRoot: process.cwd(), outputDirectory, targetDatabaseSha256: hash(identity[0].db), serverVersionSha256: hash(identity[0].version) });
    const [result] = await pool.query(await readFile(bundle.sqlPath, "utf8"));
    expect(JSON.stringify(result)).toContain("PORTAL_PUSULA_INCREMENTAL_MIGRATION_OK");
    expect(await validateAccountPrincipalSession(pool, memberId, 1)).toMatchObject({ projectIds: null, customerIds: null });
    projectA = (await createProject(pool, { displayName: "Shared project", shortCode: "SHARED", projectType: "product" }, context)).id;
    projectB = (await createProject(pool, { displayName: "Hidden project", shortCode: "HIDDEN", projectType: "product" }, context)).id;
    firmA = (await createCustomer(pool, { displayName: "Allowed firm", shortCode: "FIRM_A", projectIds: [projectA,projectB], status: "active", contactNote: null, email: null, phone: null }, context)).id;
    firmB = (await createCustomer(pool, { displayName: "Hidden firm", shortCode: "FIRM_B", projectIds: [projectA], status: "active", contactNote: null, email: null, phone: null }, context)).id;
    allowedTask = (await createTask(pool, { title: "Allowed task", customerId: firmA, projectId: projectA, dueOn: "2026-09-23" }, context)).id;
    hiddenTask = (await createTask(pool, { title: "Hidden firm task", customerId: firmB, projectId: projectA, dueOn: "2026-09-23" }, context)).id;
    await createTask(pool, { title: "Hidden project task", customerId: firmA, projectId: projectB, dueOn: "2026-09-23" }, context);
    await createTask(pool, { title: "No firm task", projectId: projectA, dueOn: "2026-09-23" }, context);
  }, 60_000);
  afterAll(async () => { if (pool) await pool.end(); });

  it("intersects firms and projects for lists, daily summary, reports and direct writes", async () => {
    const projects = [projectA], firms = [firmA];
    const memberContext = { ...context, actorId: memberId, projectIds: projects, customerIds: firms };
    await updateManagedUser(pool, memberId, { permissions: ["tasks.read"], status: "active", projectIds: projects, customerIds: firms }, context);
    expect(await validateAccountPrincipalSession(pool, memberId, 1)).toBeNull();
    expect(await validateAccountPrincipalSession(pool, memberId, 2)).toMatchObject({ projectIds: projects, customerIds: firms });
    expect((await listTasks(pool, projects, firms)).map(t => t.id)).toEqual([allowedTask]);
    expect((await listCustomers(pool, { projectIds: projects, customerIds: firms })).map(c => c.id)).toEqual([firmA]);
    expect((await listProjects(pool, projects, firms)).map(p => p.id)).toEqual([projectA]);
    expect(await listTasks(pool, projects, [])).toEqual([]);
    expect(await listCustomers(pool, { customerIds: [] })).toEqual([]);
    expect(await listProjects(pool, null, [])).toEqual([]);
    expect((await listProjects(pool, null, [firmB])).map(p => p.id)).toEqual([projectA]);
    const today = await getTodayOverview(pool, "2026-09-23", { projectIds: projects, customerIds: firms, canReadTasks: true, canReadVisits: true, canReadFinance: true });
    expect(today.tasks.map(t => t.id)).toEqual([allowedTask]);
    expect(today.visits).toEqual([]); expect(today.financeItems).toBeUndefined();
    const report = await getCustomerTaskReport(pool, { customerId: firmA, status: "all" }, undefined, projects, firms);
    expect(report.tasks.map(t => t.id)).toEqual([allowedTask]);
    await expect(getCustomerTaskReport(pool, { customerId: firmB, status: "all" }, undefined, projects, firms)).rejects.toThrow("customer was not found");
    await expect(updateTask(pool, hiddenTask, { version: 1, title: "Forbidden" }, memberContext)).rejects.toThrow("Customer access denied");
    await expect(updateTask(pool, allowedTask, { version: 1, customerId: firmB }, memberContext)).rejects.toThrow("Customer access denied");
    await expect(createTask(pool, { title: "Forbidden", customerId: firmB, projectId: projectA }, memberContext)).rejects.toThrow("Customer access denied");
    await expect(createTask(pool, { title: "No firm", projectId: projectA }, memberContext)).rejects.toThrow("Customer access denied");
    await expect(changeTaskLifecycle(pool, hiddenTask, { action: "archive", version: 1, reason: "Forbidden" }, memberContext)).rejects.toThrow("Customer access denied");
    await updateTask(pool, allowedTask, { version: 1, title: "Permitted change" }, memberContext);
    expect((await listTasks(pool)).find(t => t.id === hiddenTask)).toMatchObject({ title: "Hidden firm task", version: 1 });
    expect(await listTasks(pool)).toHaveLength(4);
  });
  it("rolls back invalid grants and removes the last firm with session revocation", async () => {
    await expect(updateManagedUser(pool, memberId, { permissions: ["tasks.read"], status: "active", customerIds: [randomUUID()] }, context)).rejects.toThrow();
    expect(await validateAccountPrincipalSession(pool, memberId, 2)).toMatchObject({ customerIds: [firmA] });
    await updateManagedUser(pool, memberId, { permissions: ["tasks.read"], status: "active", customerIds: [] }, context);
    expect(await validateAccountPrincipalSession(pool, memberId, 2)).toBeNull();
    expect(await validateAccountPrincipalSession(pool, memberId, 3)).toMatchObject({ customerIds: [], projectIds: [projectA] });
    const user = await createManagedUser(pool, { displayName: "New member", email: "new@example.invalid", password: "portal-pusula-local-test-only", confirmation: "portal-pusula-local-test-only", permissions: ["tasks.read"] }, context);
    expect(user).toMatchObject({ customerIds: [], projectIds: [] });
    await expect(pool.execute("INSERT INTO user_customer_access VALUES (?, '[]')", [randomUUID()])).rejects.toMatchObject({ code: "ER_NO_REFERENCED_ROW_2" });
  });
  it("recovers a blocked member login while preserving grants, other limits and owner protection", async () => {
    const password = "portal-pusula-local-test-only";
    const newPassword = `${password}-İğ+ &`;
    const user = await createManagedUser(pool, { displayName: "Recovery fixture", email: "recovery@example.invalid", password, confirmation: password, permissions: ["tasks.read"], projectIds: [projectA], customerIds: [firmA] }, context);
    const environment = { ADMIN_EMAIL: "owner@example.invalid", ADMIN_PASSWORD_HASH: "unused", SESSION_SECRET: "AbcdEFgh12345678" };
    const verify = (candidate: string) => authenticateAccountLogin(pool, user.email, candidate, environment, context);
    const attempt = (candidate: string) => runLoginAttemptWithThrottle(pool, { email: user.email, sessionSecret: environment.SESSION_SECRET, verify: () => verify(candidate) });
    expect(await verify(password)).toMatchObject({ id: user.id });
    for (let n = 0; n < 5; n++) expect(await attempt(`${password}-wrong`)).toMatchObject({ status: "rejected" });
    expect(await attempt(password)).toMatchObject({ status: "blocked" });
    const input = { newPassword, confirmation: newPassword };
    const resetContext = { ...context, actorCredentialVersion: 1, sessionSecret: environment.SESSION_SECRET };
    await expect(resetManagedUserPassword(pool, user.id, input, { ...resetContext, actorId: user.id })).rejects.toThrow("session is no longer valid");
    await expect(resetManagedUserPassword(pool, ownerId, input, resetContext)).rejects.toThrow("Owner access");
    await expect(resetManagedUserPassword(pool, user.id, input, { ...resetContext, actorCredentialVersion: 9 })).rejects.toThrow("session is no longer valid");
    await resetManagedUserPassword(pool, user.id, input, resetContext);
    expect(await verify(password)).toBeNull();
    expect(await attempt(newPassword)).toMatchObject({ status: "authenticated", value: { id: user.id, credentialVersion: 2 } });
    expect(await validateAccountPrincipalSession(pool, user.id, 1)).toBeNull();
    expect(await validateAccountPrincipalSession(pool, user.id, 2)).toMatchObject({ projectIds: [projectA], customerIds: [firmA], permissions: ["tasks.read"] });
    const [limits] = await pool.query<RowDataPacket[]>("SELECT bucket_type, failure_count FROM login_attempt_throttle");
    expect(limits).toEqual([expect.objectContaining({ bucket_type: "global", failure_count: 5 })]);
    const [audit] = await pool.execute<RowDataPacket[]>("SELECT * FROM audit_event WHERE entity_id = ? AND action = 'account.member_password_reset'", [user.id]);
    expect(audit).toHaveLength(1);
    expect(JSON.stringify(audit)).not.toContain(password);
    expect(JSON.stringify(audit)).not.toContain("scrypt:");
  });
});
