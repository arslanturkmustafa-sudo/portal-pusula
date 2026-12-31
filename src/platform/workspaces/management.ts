import "server-only";
import { createHash } from "node:crypto";
import { createPool, type RowDataPacket, type ResultSetHeader } from "mysql2/promise";
import { z } from "zod";
import { hashPassword } from "@/platform/auth/password";
import { getDatabaseProbeEnvironment } from "@/platform/config/readiness-env";
import { registerMySqlPoolDatabase } from "@/platform/database/mysql-session-contract";
import { withUtcConsistentRead, withUtcTransaction } from "@/platform/jobs/mysql-transaction";
import { appendAuditEvent } from "@/platform/audit/repository";
import { toUtcDateTime6 } from "@/platform/jobs/time";
import { PRIMARY_WORKSPACE_CODE, WORKSPACE_CODE_PATTERN } from "./identity";
import { getRegistryPool, workspacesEnabled } from "./registry";
import { encryptWorkspaceCredentials } from "./secrets";

const identifier = z.string().regex(/^[A-Za-z0-9_]{1,64}$/u);
export const createWorkspaceSchema = z.object({
  code: z.string().regex(WORKSPACE_CODE_PATTERN).refine((value) => value !== PRIMARY_WORKSPACE_CODE),
  displayName: z.string().trim().min(1).max(191),
  databaseName: identifier,
  databaseUser: identifier,
  databasePassword: z.string().min(1).max(1024),
  adminEmail: z.string().trim().toLowerCase().email().max(254),
  adminPassword: z.string().min(12).max(128),
}).strict();
export const updateWorkspaceSchema = z.object({
  code: z.string().regex(WORKSPACE_CODE_PATTERN),
  status: z.enum(["active", "disabled"]),
  version: z.number().int().positive(),
}).strict();

export class WorkspaceSetupError extends Error {
  constructor(readonly code: "database_not_empty" | "schema_mismatch" | "workspace_conflict" | "workspace_capacity" | "primary_database") {
    super(code);
  }
}

function workspaceAuditId(code: string): string {
  const hex = createHash("sha256").update(`portal-workspace:${code}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export async function listWorkspaces() {
  if (!workspacesEnabled()) return [];
  return withUtcConsistentRead(getRegistryPool(), async (connection) => {
    const [rows] = await connection.execute<RowDataPacket[]>(
      "SELECT code, display_name, status, version FROM workspace_registry ORDER BY code",
    );
    return rows.map((row) => ({ code: String(row.code), displayName: String(row.display_name), status: String(row.status), version: Number(row.version) }));
  });
}

export async function createWorkspace(rawInput: unknown, actorId: string, correlationId: string) {
  if (!workspacesEnabled()) throw new Error("Workspace management is disabled.");
  const input = createWorkspaceSchema.parse(rawInput);
  const primary = getDatabaseProbeEnvironment();
  if (input.databaseName.toLowerCase() === primary.DB_NAME.toLowerCase()) throw new WorkspaceSetupError("primary_database");
  // Validate encryption before making any persistent change.
  const encrypted = encryptWorkspaceCredentials(input.code, JSON.stringify({
    user: input.databaseUser, password: input.databasePassword,
    adminEmail: input.adminEmail, adminPasswordHash: await hashPassword(input.adminPassword),
  }));
  const registry = getRegistryPool();
  const reference = await withUtcConsistentRead(registry, async (connection) => {
    const [journal] = await connection.execute<RowDataPacket[]>("SELECT hash, created_at FROM __drizzle_migrations ORDER BY created_at");
    const [tables] = await connection.execute<RowDataPacket[]>("SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE' ORDER BY TABLE_NAME");
    return { journal: JSON.stringify(journal), tables: tables.map((row) => String(row.name)) };
  });
  // This temporary pool is closed even when credentials are invalid, avoiding
  // pool exhaustion caused by repeated setup attempts. Hosts are never user input.
  const candidate = createPool({ host: primary.DB_HOST, port: primary.DB_PORT,
    database: input.databaseName, user: input.databaseUser, password: input.databasePassword,
    charset: "utf8mb4", timezone: "Z", connectionLimit: 1, connectTimeout: 2000,
    multipleStatements: false,
  });
  registerMySqlPoolDatabase(candidate, input.databaseName);
  try {
    await withUtcConsistentRead(candidate, async (connection) => {
      const [journal] = await connection.execute<RowDataPacket[]>("SELECT hash, created_at FROM __drizzle_migrations ORDER BY created_at");
      const [tables] = await connection.execute<RowDataPacket[]>("SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE' ORDER BY TABLE_NAME");
      if (JSON.stringify(journal) !== reference.journal || JSON.stringify(tables.map((row) => String(row.name))) !== JSON.stringify(reference.tables)) {
        throw new WorkspaceSetupError("schema_mismatch");
      }
      for (const table of reference.tables) {
        if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/u.test(table)) throw new WorkspaceSetupError("schema_mismatch");
        if (table === "__drizzle_migrations") continue;
        const condition = table === "expense_category" ? " WHERE is_system <> 1" : "";
        const [rows] = await connection.query<RowDataPacket[]>(`SELECT 1 FROM \`${table}\`${condition} LIMIT 1`);
        if (rows.length) throw new WorkspaceSetupError("database_not_empty");
      }
    });
  } finally {
    await candidate.end();
  }
  try {
    await withUtcTransaction(registry, async (connection) => {
      // Serialize setup through the existing owner row; the unique database
      // constraint also protects simultaneous registrations of the same target.
      await connection.execute("SELECT id FROM user_account WHERE role = 'owner' ORDER BY id FOR UPDATE");
      const [counts] = await connection.execute<RowDataPacket[]>("SELECT COUNT(*) AS total FROM workspace_registry");
      if (Number(counts[0]?.total) >= 10) throw new WorkspaceSetupError("workspace_capacity");
      await connection.execute("INSERT INTO workspace_registry (code, display_name, database_name, credentials, status) VALUES (?, ?, ?, ?, 'active')",
        [input.code, input.displayName, input.databaseName, encrypted]);
      await appendAuditEvent(connection, { action: "workspace.created", actorId, actorType: "user",
        entityId: workspaceAuditId(input.code), entityType: "workspace", correlationId, occurredAtUtc: toUtcDateTime6(new Date()),
        afterSummary: { code: input.code, displayName: input.displayName, status: "active" },
      });
    });
  } catch (error) {
    if (typeof error === "object" && error && "code" in error && error.code === "ER_DUP_ENTRY") throw new WorkspaceSetupError("workspace_conflict");
    throw error;
  }
  return { code: input.code, displayName: input.displayName, status: "active", version: 1 };
}

export async function updateWorkspace(rawInput: unknown, actorId: string, correlationId: string) {
  if (!workspacesEnabled()) throw new Error("Workspace management is disabled.");
  const input = updateWorkspaceSchema.parse(rawInput);
  await withUtcTransaction(getRegistryPool(), async (connection) => {
    const [result] = await connection.execute<ResultSetHeader>(
      "UPDATE workspace_registry SET status = ?, version = version + 1 WHERE code = ? AND version = ? AND status IN ('active', 'disabled')",
      [input.status, input.code, input.version]);
    if (result.affectedRows !== 1) throw new WorkspaceSetupError("workspace_conflict");
    await appendAuditEvent(connection, { action: "workspace.status_changed", actorId, actorType: "user",
      entityId: workspaceAuditId(input.code), entityType: "workspace", correlationId, occurredAtUtc: toUtcDateTime6(new Date()),
      afterSummary: { code: input.code, status: input.status },
    });
  });
}
