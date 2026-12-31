import "server-only";
import type { RowDataPacket } from "mysql2/promise";
import { getDatabaseProbeEnvironment } from "@/platform/config/readiness-env";
import { parseDatabaseProbeEnvironment, type DatabaseProbeEnvironment } from "@/platform/config/readiness-env.schema";
import { getPlatformDatabasePool } from "@/platform/database/mysql-platform";
import { withUtcConsistentRead } from "@/platform/jobs/mysql-transaction";
import { decryptWorkspaceCredentials } from "./secrets";
import { PRIMARY_WORKSPACE_CODE, WORKSPACE_CODE_PATTERN, primaryWorkspace, type WorkspaceIdentity } from "./identity";

export function workspacesEnabled(): boolean {
  return process.env.PORTAL_WORKSPACES_ENABLED === "true";
}

export class WorkspaceUnavailableError extends Error {
  constructor() { super("Workspace unavailable."); }
}

export type WorkspaceConfiguration = WorkspaceIdentity & {
  database: DatabaseProbeEnvironment;
  bootstrap?: { ADMIN_EMAIL: string; ADMIN_PASSWORD_HASH: string };
};

export function getRegistryPool() {
  return getPlatformDatabasePool(getDatabaseProbeEnvironment());
}

export async function resolveWorkspace(code: string): Promise<WorkspaceConfiguration> {
  if (!WORKSPACE_CODE_PATTERN.test(code)) throw new WorkspaceUnavailableError();
  const primaryDatabase = getDatabaseProbeEnvironment();
  if (code === PRIMARY_WORKSPACE_CODE) return { ...primaryWorkspace, database: primaryDatabase };
  if (!workspacesEnabled()) throw new WorkspaceUnavailableError();
  const rows = await withUtcConsistentRead(getRegistryPool(), async (connection) => {
    const [rows] = await connection.execute<RowDataPacket[]>(
      "SELECT code, display_name, database_name, credentials FROM workspace_registry WHERE code = ? AND status = 'active'", [code],
    );
    return rows;
  });
  const row = rows[0];
  if (!row) throw new WorkspaceUnavailableError();
  const credentials = JSON.parse(decryptWorkspaceCredentials(code, row.credentials));
  const database = parseDatabaseProbeEnvironment({
    DB_HOST: primaryDatabase.DB_HOST, DB_PORT: String(primaryDatabase.DB_PORT),
    DB_NAME: row.database_name, DB_USER: credentials.user, DB_PASSWORD: credentials.password,
  });
  if (database.DB_NAME.toLowerCase() === primaryDatabase.DB_NAME.toLowerCase()) throw new WorkspaceUnavailableError();
  return { code, displayName: row.display_name, database,
    bootstrap: { ADMIN_EMAIL: credentials.adminEmail, ADMIN_PASSWORD_HASH: credentials.adminPasswordHash } };
}

// Business routes must supply the authenticated principal, never a query,
// header, form value or an unsigned workspace cookie.
export async function getWorkspaceDatabasePool(principal: { workspace?: WorkspaceIdentity }) {
  const workspace = await resolveWorkspace(principal.workspace?.code ?? PRIMARY_WORKSPACE_CODE);
  return getPlatformDatabasePool(workspace.database);
}

export async function activeWorkspaceCodes(): Promise<string[]> {
  if (!workspacesEnabled()) return [PRIMARY_WORKSPACE_CODE];
  return withUtcConsistentRead(getRegistryPool(), async (connection) => {
    const [rows] = await connection.execute<RowDataPacket[]>("SELECT code FROM workspace_registry WHERE status = 'active' ORDER BY code");
    return [PRIMARY_WORKSPACE_CODE, ...rows.map((row) => String(row.code))];
  });
}
