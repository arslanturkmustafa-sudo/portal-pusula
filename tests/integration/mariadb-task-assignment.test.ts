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
import { createTask, listTasks, updateTask, TaskAssigneeNotFoundError, TaskVersionConflictError } from "@/features/tasks/service";
import { registerMySqlPoolDatabase } from "@/platform/database/mysql-session-contract";

const enabled = process.env.PORTAL_PUSULA_DISPOSABLE_MARIADB === "1";
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
describe.skipIf(!enabled)("task assignment additive migration and persistence", () => {
  let pool: Pool;
  const userId = randomUUID(); const oldTaskId = randomUUID();
  const context = { actorId: userId, correlationId: "task-assignment-fixture", now: new Date("2026-09-23T10:00:00Z") };
  beforeAll(async () => {
    const port = Number(process.env.DB_PORT);
    if (process.env.DB_HOST !== "127.0.0.1" || process.env.DB_NAME !== "portal_pusula_migration_test" || process.env.DB_USER !== "portal_pusula_test" || process.env.DB_PASSWORD !== "portal-pusula-local-test-only" || !Number.isInteger(port) || port < 1024 || port === 3306) throw new Error("Disposable MariaDB required");
    pool = mysql.createPool({ host: "127.0.0.1", port, database: process.env.DB_NAME, user: process.env.DB_USER, password: process.env.DB_PASSWORD, connectionLimit: 1, multipleStatements: true, dateStrings: true });
    registerMySqlPoolDatabase(pool, "portal_pusula_migration_test");
    await pool.query("SET NAMES utf8mb4 COLLATE utf8mb4_unicode_ci");
    await pool.query("SET time_zone = '+00:00'");
    await pool.query("CREATE TABLE __drizzle_migrations (id SERIAL PRIMARY KEY, hash TEXT NOT NULL, created_at BIGINT)");
    const migrations = await readExpectedMigrations(path.join(process.cwd(), "drizzle"));
    for (const migration of migrations.slice(0, 30)) {
      const sql = await readFile(path.join(process.cwd(), "drizzle", migration.sqlFileName), "utf8");
      for (const statement of sql.split(/--> statement-breakpoint\s*/u).filter((item: string) => item.trim())) await pool.query(statement);
      await pool.execute("INSERT INTO __drizzle_migrations (hash,created_at) VALUES (?,?)", [migration.hash, migration.createdAt]);
    }
    await pool.execute("INSERT INTO user_account (id,email,display_name,password_hash,password_changed_at_utc,created_at_utc,updated_at_utc) VALUES (?,?,?,?,'2026-09-01','2026-09-01','2026-09-01')", [userId, "owner@example.invalid", "Test Kullanıcısı", `scrypt:32768:8:1:${"A".repeat(22)}:${"A".repeat(86)}`]);
    await pool.execute("INSERT INTO work_task (id,title,assignee_user_account_id,created_at_utc,updated_at_utc) VALUES (?,?,?,'2026-09-01','2026-09-01')", [oldTaskId, "Mevcut görev", userId]);
    const [identity] = await pool.query<RowDataPacket[]>("SELECT DATABASE() AS db, VERSION() AS version");
    const outputDirectory = path.join(process.cwd(), "outputs/task-assignment-check"); await mkdir(outputDirectory, { recursive: true });
    const bundle = await buildPhpMyAdminIncrementalMigrationBundle({ migrationTag: "0030_task_assignee_name", projectRoot: process.cwd(), outputDirectory, targetDatabaseSha256: hash(identity[0].db), serverVersionSha256: hash(identity[0].version) });
    const [result] = await pool.query(await readFile(bundle.sqlPath, "utf8"));
    expect(JSON.stringify(result)).toContain("PORTAL_PUSULA_INCREMENTAL_MIGRATION_OK");
  }, 60_000);
  afterAll(async () => { if (pool) await pool.end(); });

  it("preserves the old task, persists assignment switches and inherits names on recurrence", async () => {
    expect((await listTasks(pool)).find(task => task.id === oldTaskId)).toMatchObject({ title: "Mevcut görev", assigneeUserAccountId: userId, assigneeName: null, version: 1 });
    let task = await createTask(pool, { title: "Sentetik görev", assigneeName: "Deniz Kaya", dueOn: "2026-09-24", recurrenceFrequency: "weekly" }, context);
    expect(task).toMatchObject({ assigneeName: "Deniz Kaya", assigneeUserAccountId: null });
    task = await updateTask(pool, task.id, { version: task.version, status: "done" }, context);
    const next = (await listTasks(pool)).find(candidate => candidate.recurrenceGeneratedFromTaskId === task.id)!;
    expect(next).toMatchObject({ assigneeName: "Deniz Kaya", assigneeUserAccountId: null, dueOn: "2026-10-01" });
    task = await updateTask(pool, next.id, { version: next.version, assigneeUserAccountId: userId }, context);
    expect(task).toMatchObject({ assigneeName: null, assigneeDisplayName: "Test Kullanıcısı", assigneeUserAccountId: userId });
    await expect(updateTask(pool, task.id, { version: 1, assigneeName: "Eski form" }, context)).rejects.toBeInstanceOf(TaskVersionConflictError);
    task = await updateTask(pool, task.id, { version: task.version, assigneeName: null, assigneeUserAccountId: null }, context);
    expect(task).toMatchObject({ assigneeName: null, assigneeUserAccountId: null });
    await expect(pool.execute("UPDATE work_task SET assignee_name = 'İki sorumlu' WHERE id = ?", [oldTaskId])).rejects.toMatchObject({ errno: 4025 });
    await pool.execute("UPDATE user_account SET status = 'disabled' WHERE id = ?", [userId]);
    await expect(updateTask(pool, task.id, { version: task.version, assigneeUserAccountId: userId }, context)).rejects.toBeInstanceOf(TaskAssigneeNotFoundError);
  });
});
