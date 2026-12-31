import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import path from "node:path";

import Decimal from "decimal.js";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/mysql2";
import mysqlCallback, { type Pool as CallbackPool } from "mysql2";
import mysqlPromise, {
  type Pool,
  type PoolConnection,
  type RowDataPacket,
} from "mysql2/promise";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { applyMySqlSessionPolicy } from "../../scripts/mysql-session-policy.mjs";
import * as schema from "../../src/platform/db/schema";

const disposableMariaDbEnabled =
  process.env.PORTAL_PUSULA_DISPOSABLE_MARIADB === "1";
const verificationTable = "_platform_migration_verification";
const migrationTable = "__drizzle_migrations";
const cronDispatchGateTable = "cron_dispatch_gate";
const consultingContractTable = "consulting_contract";
const customerTable = "customer";
const monthlyVisitCommitmentTable = "monthly_visit_commitment";
const receivableTable = "receivable";
const receivableCollectionTable = "receivable_collection";
const userAccountTable = "user_account";
const userNotificationSettingTable = "user_notification_setting";
const userPermissionTable = "user_permission";
const userProjectAccessTable = "user_project_access";
const workTaskTable = "work_task";
const projectTable = "project";
const workTaskProjectTable = "work_task_project";
const creditCardTable = "credit_card";
const expenseTable = "expense";
const expenseCategoryTable = "expense_category";
const creditCardInstallmentTable = "credit_card_installment";
const creditCardInstallmentPaymentTable = "credit_card_installment_payment";
const customerProjectTable = "customer_project";
const partnershipCommissionTable = "partnership_commission";
const partnershipContributionTable = "partnership_contribution";
const partnershipContributionReceiptTable =
  "partnership_contribution_receipt";
const loginAttemptThrottleTable = "login_attempt_throttle";
const financeAccountTable = "finance_account";
const financeLedgerEntryTable = "finance_ledger_entry";
const financeTransactionTable = "finance_transaction";
const workTaskVisitTable = "work_task_visit";
const taxObligationTable = "tax_obligation";
const recurringExpenseTable = "recurring_expense";
const bypusulaAnalysisTable = "bypusula_analysis";
const bypusulaTaskLinkTable = "bypusula_task_link";
const platformTables = [
  "audit_event",
  "job_run",
  "outbox_event",
  "scheduled_job",
] as const;
const allMigratedPlatformTables = [
  ...platformTables,
  cronDispatchGateTable,
  consultingContractTable,
  customerTable,
  monthlyVisitCommitmentTable,
  receivableTable,
  receivableCollectionTable,
  userAccountTable,
  userNotificationSettingTable,
  userPermissionTable,
  userProjectAccessTable,
  "workspace_registry",
  workTaskTable,
  projectTable,
  workTaskProjectTable,
  creditCardTable,
  expenseCategoryTable,
  expenseTable,
  creditCardInstallmentTable,
  creditCardInstallmentPaymentTable,
  customerProjectTable,
  partnershipCommissionTable,
  partnershipContributionTable,
  partnershipContributionReceiptTable,
  loginAttemptThrottleTable,
  financeAccountTable,
  financeLedgerEntryTable,
  financeTransactionTable,
  workTaskVisitTable,
  taxObligationTable,
  recurringExpenseTable,
  bypusulaAnalysisTable,
  bypusulaTaskLinkTable,
  "user_customer_access",
  "customer_billable_expense",
  "customer_reconciliation",
  "sales_taxonomy",
  "sales_firm_profile",
  "sales_contact",
  "sales_opportunity",
  "sales_interaction",
  "sales_template",
  "sales_offer",
  "sales_offer_revision",
  "sales_offer_event",
  "web_push_subscription",
  "finance_statement_row",
] as const;
const repositoryRoot = process.cwd();
const expectedMigrationCount = 38;
const migrationLockWaitTimeoutMs = 5_000;
const migrationLockPollIntervalMs = 25;

const safeEnvironmentKeys = [
  "APPDATA",
  "CI",
  "CommonProgramFiles",
  "FORCE_COLOR",
  "HOME",
  "LOCALAPPDATA",
  "NO_COLOR",
  "PATH",
  "Path",
  "PATHEXT",
  "ProgramData",
  "ProgramFiles",
  "ProgramW6432",
  "SYSTEMROOT",
  "SystemRoot",
  "TEMP",
  "TMP",
  "TMPDIR",
  "USERPROFILE",
  "WINDIR",
] as const;

interface CountRow extends RowDataPacket {
  row_count: number;
}

interface AdvisoryLockRow extends RowDataPacket {
  lock_result: number | null;
}

interface MigrationRow extends RowDataPacket {
  id: number;
  hash: string;
  created_at: number;
}

interface SqlModeRow extends RowDataPacket {
  global_sql_mode: string;
  session_sql_mode: string;
}

interface TableCountRow extends RowDataPacket {
  table_count: number;
}

interface ShowCreateTableRow extends RowDataPacket {
  "Create Table": string;
}

interface VerificationSnapshotRow extends RowDataPacket {
  decimal_round_trip_value: string;
  idempotency_key: string;
  observed_at_utc: string;
}

interface TableStatusRow extends RowDataPacket {
  Engine: string;
  Collation: string;
  Comment: string;
}

interface ColumnMetadataRow extends RowDataPacket {
  COLUMN_NAME: string;
  COLUMN_TYPE: string;
  COLLATION_NAME: string | null;
}

interface IndexMetadataRow extends RowDataPacket {
  INDEX_NAME: string;
  NON_UNIQUE: number;
}

interface PlatformTableStatusRow extends RowDataPacket {
  TABLE_COLLATION: string;
  TABLE_NAME: string;
  ENGINE: string;
}

interface PlatformColumnMetadataRow extends RowDataPacket {
  COLLATION_NAME: string | null;
  COLUMN_NAME: string;
  COLUMN_TYPE: string;
  IS_NULLABLE: "NO" | "YES";
  TABLE_NAME: string;
}

interface PlatformIndexMetadataRow extends RowDataPacket {
  COLUMN_NAME: string;
  INDEX_NAME: string;
  NON_UNIQUE: number;
  SEQ_IN_INDEX: number;
  TABLE_NAME: string;
}

interface PlatformForeignKeyMetadataRow extends RowDataPacket {
  COLUMN_NAME: string;
  CONSTRAINT_NAME: string;
  DELETE_RULE: string;
  REFERENCED_COLUMN_NAME: string;
  REFERENCED_TABLE_NAME: string;
  TABLE_NAME: string;
  UPDATE_RULE: string;
}

interface CheckConstraintMetadataRow extends RowDataPacket {
  CHECK_CLAUSE: string;
  CONSTRAINT_NAME: string;
  TABLE_NAME: string;
}

interface MigrationRun {
  completion: Promise<void>;
  hasSettled: () => boolean;
}

function requiredTestEnvironment(name: string): string {
  const value = process.env[name];
  if (!disposableMariaDbEnabled || typeof value !== "string" || value === "") {
    throw new Error("Disposable MariaDB test environment is incomplete.");
  }

  return value;
}

function migrationEnvironment(): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = { NODE_ENV: "test" };
  for (const key of safeEnvironmentKeys) {
    if (process.env[key] !== undefined) {
      environment[key] = process.env[key];
    }
  }

  for (const key of [
    "DB_HOST",
    "DB_PORT",
    "DB_NAME",
    "DB_USER",
    "DB_PASSWORD",
  ] as const) {
    environment[key] = requiredTestEnvironment(key);
  }

  return environment;
}

function migrationLockName(): string {
  const databaseDigest = createHash("sha256")
    .update(requiredTestEnvironment("DB_NAME"), "utf8")
    .digest("hex")
    .slice(0, 48);

  return `pp:migrate:${databaseDigest}`;
}

function startMigration(): MigrationRun {
  let settled = false;
  const completion = new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, [path.join("scripts", "migrate.mjs")], {
      cwd: repositoryRoot,
      env: migrationEnvironment(),
      stdio: "ignore",
      windowsHide: true,
    });

    child.once("error", () => {
      reject(new Error("Migration runner could not be started."));
    });
    child.once("exit", (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error("Migration runner failed."));
      }
    });
  });

  void completion.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );

  return {
    completion,
    hasSettled: () => settled,
  };
}

function runMigration(): Promise<void> {
  return startMigration().completion;
}

async function expectDatabaseWriteRejected(
  operation: Promise<unknown>,
): Promise<void> {
  let rejection: unknown;
  try {
    await operation;
  } catch (error) {
    rejection = error;
  }

  expect(rejection).toBeDefined();
}

async function expectDuplicateRejected(operation: Promise<unknown>): Promise<void> {
  let rejection: unknown;
  try {
    await operation;
  } catch (error) {
    rejection = error;
  }

  expect(rejection).toMatchObject({ code: "ER_DUP_ENTRY", errno: 1062 });
}

async function tableExists(
  connection: Pool | PoolConnection,
  tableName: string,
): Promise<boolean> {
  const [rows] = await connection.execute<TableCountRow[]>(
    `SELECT COUNT(*) AS table_count
     FROM information_schema.TABLES
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`,
    [tableName],
  );

  return rows[0]?.table_count === 1;
}

async function waitForBlockedMigrationRunners(
  connection: PoolConnection,
  expectedCount: number,
): Promise<void> {
  const deadline = Date.now() + migrationLockWaitTimeoutMs;

  while (Date.now() < deadline) {
    const [rows] = await connection.query<CountRow[]>(
      `SELECT COUNT(*) AS row_count
       FROM information_schema.PROCESSLIST
       WHERE ID <> CONNECTION_ID()
         AND DB = DATABASE()
         AND COMMAND = 'Query'
         AND STATE = 'User lock'
         AND INFO LIKE 'SELECT GET_LOCK(%'`,
    );

    if (Number(rows[0]?.row_count) === expectedCount) {
      return;
    }

    await new Promise<void>((resolve) => {
      setTimeout(resolve, migrationLockPollIntervalMs);
    });
  }

  throw new Error("Migration runners did not reach the advisory lock.");
}

async function resetKnownMigrationArtifacts(pool: Pool): Promise<void> {
  // These identifiers are compile-time constants and this suite is enabled only
  // for the disposable MariaDB provisioned by scripts/test-mariadb.mjs.
  for (const table of [
    "finance_statement_row",
    "web_push_subscription",
    "sales_offer_event", "sales_offer_revision", "sales_offer", "sales_interaction",
    "sales_opportunity", "sales_contact", "sales_firm_profile", "sales_taxonomy",
    "sales_template", "customer_billable_expense", "customer_reconciliation",
    "user_customer_access", userProjectAccessTable,
  ] as const) {
    await pool.query(`DROP TABLE IF EXISTS \`${table}\``);
  }
  await pool.query(`DROP TABLE IF EXISTS \`${bypusulaTaskLinkTable}\``);
  await pool.query(`DROP TABLE IF EXISTS \`${bypusulaAnalysisTable}\``);
  await pool.query(`DROP TABLE IF EXISTS \`${recurringExpenseTable}\``);
  await pool.query(`DROP TABLE IF EXISTS \`${taxObligationTable}\``);
  await pool.query(`DROP TABLE IF EXISTS \`${workTaskVisitTable}\``);
  await pool.query(`DROP TABLE IF EXISTS \`${financeLedgerEntryTable}\``);
  await pool.query(
    `DROP TABLE IF EXISTS \`${creditCardInstallmentPaymentTable}\``,
  );
  await pool.query(`DROP TABLE IF EXISTS \`${creditCardInstallmentTable}\``);
  await pool.query("DROP TABLE IF EXISTS `receivable_collection`");
  await pool.query(`DROP TABLE IF EXISTS \`${expenseTable}\``);
  await pool.query(`DROP TABLE IF EXISTS \`${loginAttemptThrottleTable}\``);
  await pool.query(
    `DROP TABLE IF EXISTS \`${partnershipContributionReceiptTable}\``,
  );
  await pool.query(`DROP TABLE IF EXISTS \`${partnershipContributionTable}\``);
  await pool.query(`DROP TABLE IF EXISTS \`${partnershipCommissionTable}\``);
  await pool.query(`DROP TABLE IF EXISTS \`${financeTransactionTable}\``);
  await pool.query(`DROP TABLE IF EXISTS \`${financeAccountTable}\``);
  await pool.query(`DROP TABLE IF EXISTS \`${expenseCategoryTable}\``);
  await pool.query(`DROP TABLE IF EXISTS \`${creditCardTable}\``);
  await pool.query(`DROP TABLE IF EXISTS \`${workTaskProjectTable}\``);
  await pool.query(`DROP TABLE IF EXISTS \`${workTaskTable}\``);
  await pool.query("DROP TABLE IF EXISTS `receivable`");
  await pool.query("DROP TABLE IF EXISTS `monthly_visit_commitment`");
  await pool.query("DROP TABLE IF EXISTS `consulting_contract`");
  await pool.query(`DROP TABLE IF EXISTS \`${customerProjectTable}\``);
  await pool.query(`DROP TABLE IF EXISTS \`${projectTable}\``);
  await pool.query("DROP TABLE IF EXISTS `customer`");
  await pool.query(`DROP TABLE IF EXISTS \`${userPermissionTable}\``);
  await pool.query("DROP TABLE IF EXISTS workspace_registry");
  await pool.query(`DROP TABLE IF EXISTS \`${userNotificationSettingTable}\``);
  await pool.query(`DROP TABLE IF EXISTS \`${userAccountTable}\``);
  await pool.query("DROP TABLE IF EXISTS `cron_dispatch_gate`");
  await pool.query("DROP TABLE IF EXISTS `job_run`");
  await pool.query("DROP TABLE IF EXISTS `scheduled_job`");
  await pool.query("DROP TABLE IF EXISTS `outbox_event`");
  await pool.query("DROP TABLE IF EXISTS `audit_event`");
  await pool.query(`DROP TABLE IF EXISTS \`${verificationTable}\``);
  await pool.query(`DROP TABLE IF EXISTS \`${migrationTable}\``);
}

describe.skipIf(!disposableMariaDbEnabled).sequential(
  "real MariaDB migration correctness",
  () => {
    let drizzlePool: CallbackPool;
    let pool: Pool;

    beforeAll(async () => {
      const connectionOptions = {
        host: requiredTestEnvironment("DB_HOST"),
        port: Number(requiredTestEnvironment("DB_PORT")),
        database: requiredTestEnvironment("DB_NAME"),
        user: requiredTestEnvironment("DB_USER"),
        password: requiredTestEnvironment("DB_PASSWORD"),
        charset: "utf8mb4",
        timezone: "Z",
        dateStrings: true,
        decimalNumbers: false,
        connectionLimit: 1,
        maxIdle: 1,
        waitForConnections: false,
        connectTimeout: 5_000,
        multipleStatements: false,
      } as const;

      pool = mysqlPromise.createPool(connectionOptions);
      drizzlePool = mysqlCallback.createPool(connectionOptions);

      await pool.query("SET SESSION time_zone = '+00:00'");
    });

    afterAll(async () => {
      await pool?.end();
      await drizzlePool?.promise().end();
    });

    beforeEach(async () => {
      const connection = await pool.getConnection();
      let reusable = false;
      try {
        await applyMySqlSessionPolicy(
          connection,
          requiredTestEnvironment("DB_NAME"),
        );
        reusable = true;
      } finally {
        if (reusable) connection.release();
        else connection.destroy();
      }
    });

    it("rejects journal coercion after inheriting a non-strict provider default", async () => {
      const providerConnection = await mysqlPromise.createConnection({
        host: requiredTestEnvironment("DB_HOST"),
        port: Number(requiredTestEnvironment("DB_PORT")),
        database: requiredTestEnvironment("DB_NAME"),
        user: requiredTestEnvironment("DB_USER"),
        password: requiredTestEnvironment("DB_PASSWORD"),
        charset: "utf8mb4",
        connectTimeout: 5_000,
        multipleStatements: false,
      });
      try {
        const [modeRows] = await providerConnection.query<SqlModeRow[]>(
          `SELECT
             @@GLOBAL.sql_mode AS global_sql_mode,
             @@SESSION.sql_mode AS session_sql_mode`,
        );
        expect(modeRows[0]?.global_sql_mode).not.toMatch(
          /STRICT_(?:ALL|TRANS)_TABLES/u,
        );
        expect(modeRows[0]?.session_sql_mode).not.toMatch(
          /STRICT_(?:ALL|TRANS)_TABLES/u,
        );
      } finally {
        await providerConnection.end();
      }

      await pool.query(
        `CREATE TABLE \`${migrationTable}\` (
           id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
           hash VARCHAR(1) NOT NULL,
           created_at BIGINT
         ) ENGINE=InnoDB DEFAULT CHARACTER SET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
      );

      try {
        await expect(runMigration()).rejects.toThrow("Migration runner failed.");

        // The first migration DDL auto-commits before Drizzle records its
        // journal row. A strict runner reaches that insert and rejects the
        // 64-character hash instead of silently truncating it to VARCHAR(1).
        expect(await tableExists(pool, verificationTable)).toBe(true);
        const [journalRows] = await pool.query<CountRow[]>(
          `SELECT COUNT(*) AS row_count FROM \`${migrationTable}\``,
        );
        expect(Number(journalRows[0]?.row_count)).toBe(0);
        for (const tableName of allMigratedPlatformTables) {
          expect(await tableExists(pool, tableName)).toBe(false);
        }
      } finally {
        await resetKnownMigrationArtifacts(pool);
      }
    });

    it("fails closed when an incompatible table pre-exists without a migration journal", async () => {
      const [tablesBefore] = await pool.query<RowDataPacket[]>("SHOW TABLES");
      expect(tablesBefore).toHaveLength(0);

      await pool.query(
        `CREATE TABLE \`${verificationTable}\` (
          \`probe_id\` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
          PRIMARY KEY (\`probe_id\`)
        ) ENGINE=InnoDB DEFAULT CHARACTER SET=utf8mb4`,
      );

      try {
        await expect(runMigration()).rejects.toThrow(
          "Migration runner failed.",
        );

        const [columns] = await pool.execute<ColumnMetadataRow[]>(
          `SELECT COLUMN_NAME, COLUMN_TYPE, COLLATION_NAME
           FROM information_schema.COLUMNS
           WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?
           ORDER BY ORDINAL_POSITION`,
          [verificationTable],
        );
        expect(columns.map((column) => column.COLUMN_NAME)).toEqual([
          "probe_id",
        ]);

        if (await tableExists(pool, migrationTable)) {
          const [journalRows] = await pool.query<CountRow[]>(
            `SELECT COUNT(*) AS row_count FROM \`${migrationTable}\``,
          );
          expect(journalRows[0]?.row_count).toBe(0);
        }
      } finally {
        await resetKnownMigrationArtifacts(pool);
      }
    });

    it("migrates a clean database with the intended storage contract", async () => {
      const [tablesBefore] = await pool.query<RowDataPacket[]>("SHOW TABLES");
      expect(tablesBefore).toHaveLength(0);

      await runMigration();

      const [statusRows] = await pool.execute<TableStatusRow[]>(
        `SELECT ENGINE AS Engine,
                TABLE_COLLATION AS Collation,
                TABLE_COMMENT AS Comment
         FROM information_schema.TABLES
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`,
        [verificationTable],
      );
      expect(statusRows).toHaveLength(1);
      expect(statusRows[0]).toMatchObject({
        Engine: "InnoDB",
        Collation: "utf8mb4_unicode_ci",
        Comment: "Platform verification only; not customer or finance data",
      });

      const [columns] = await pool.execute<ColumnMetadataRow[]>(
        `SELECT COLUMN_NAME, COLUMN_TYPE, COLLATION_NAME
         FROM information_schema.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`,
        [verificationTable],
      );
      const columnMetadata = Object.fromEntries(
        columns.map((column) => [
          column.COLUMN_NAME,
          {
            type: column.COLUMN_TYPE,
            collation: column.COLLATION_NAME,
          },
        ]),
      );
      expect(columnMetadata).toMatchObject({
        decimal_round_trip_value: { type: "decimal(19,4)" },
        idempotency_key: {
          type: "varchar(128)",
          collation: "utf8mb4_bin",
        },
        observed_at_utc: { type: "timestamp(6)" },
      });

      const [indexes] = await pool.execute<IndexMetadataRow[]>(
        `SELECT INDEX_NAME, NON_UNIQUE
         FROM information_schema.STATISTICS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`,
        [verificationTable],
      );
      expect(indexes).toContainEqual(
        expect.objectContaining({
          INDEX_NAME: "uq_platform_migration_verification_idempotency",
          NON_UNIQUE: 0,
        }),
      );
    }, 15_000);

    it("creates the complete schema and preserves the core platform metadata contracts", async () => {
      const [tableRows] = await pool.query<RowDataPacket[]>("SHOW TABLES");
      // The list excludes both the Drizzle journal and the intentionally
      // isolated platform verification table.
      expect(tableRows).toHaveLength(allMigratedPlatformTables.length + 2);

      const [statusRows] = await pool.execute<PlatformTableStatusRow[]>(
        `SELECT TABLE_NAME, ENGINE, TABLE_COLLATION
         FROM information_schema.TABLES
         WHERE TABLE_SCHEMA = DATABASE()
           AND TABLE_NAME IN ('audit_event', 'job_run', 'login_attempt_throttle', 'outbox_event', 'scheduled_job')
         ORDER BY TABLE_NAME`,
      );
      expect(statusRows).toHaveLength(platformTables.length + 1);
      for (const row of statusRows) {
        expect(row.ENGINE, row.TABLE_NAME).toBe("InnoDB");
        expect(row.TABLE_COLLATION, row.TABLE_NAME).toBe(
          "utf8mb4_unicode_ci",
        );
      }

      const [columnRows] = await pool.execute<PlatformColumnMetadataRow[]>(
        `SELECT TABLE_NAME, COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLLATION_NAME
         FROM information_schema.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE()
           AND TABLE_NAME IN ('audit_event', 'job_run', 'login_attempt_throttle', 'outbox_event', 'scheduled_job')
         ORDER BY TABLE_NAME, ORDINAL_POSITION`,
      );
      const columnNamesByTable = Object.groupBy(
        columnRows,
        (row) => row.TABLE_NAME,
      );
      expect(
        columnNamesByTable.audit_event?.map((row) => row.COLUMN_NAME),
      ).toEqual([
        "id",
        "actor_type",
        "actor_id",
        "action",
        "entity_type",
        "entity_id",
        "before_summary",
        "after_summary",
        "correlation_id",
        "occurred_at_utc",
      ]);
      expect(columnNamesByTable.job_run?.map((row) => row.COLUMN_NAME)).toEqual(
        [
          "id",
          "job_id",
          "attempt_no",
          "lease_token",
          "lease_owner",
          "started_at_utc",
          "completed_at_utc",
          "outcome",
          "correlation_id",
          "error_code",
        ],
      );
      expect(
        columnNamesByTable.outbox_event?.map((row) => row.COLUMN_NAME),
      ).toEqual([
        "id",
        "event_type",
        "schema_version",
        "payload",
        "idempotency_key",
        "available_at_utc",
        "status",
        "attempt_count",
        "max_attempts",
        "lease_owner",
        "lease_token",
        "lease_expires_at_utc",
        "delivered_at_utc",
        "last_error_code",
        "created_at_utc",
        "updated_at_utc",
      ]);
      expect(
        columnNamesByTable.scheduled_job?.map((row) => row.COLUMN_NAME),
      ).toEqual([
        "id",
        "job_type",
        "payload_schema_version",
        "payload",
        "scheduled_at_utc",
        "available_at_utc",
        "status",
        "attempt_count",
        "max_attempts",
        "lease_owner",
        "lease_token",
        "lease_expires_at_utc",
        "idempotency_key",
        "last_error_code",
        "created_at_utc",
        "updated_at_utc",
      ]);

      const columnByQualifiedName = new Map(
        columnRows.map((row) => [`${row.TABLE_NAME}.${row.COLUMN_NAME}`, row]),
      );
      const asciiBinaryColumns = [
        "audit_event.id",
        "audit_event.actor_type",
        "audit_event.actor_id",
        "audit_event.action",
        "audit_event.entity_type",
        "audit_event.entity_id",
        "audit_event.correlation_id",
        "job_run.id",
        "job_run.job_id",
        "job_run.lease_token",
        "job_run.lease_owner",
        "job_run.outcome",
        "job_run.correlation_id",
        "job_run.error_code",
        "login_attempt_throttle.bucket_key",
        "login_attempt_throttle.bucket_type",
        "outbox_event.id",
        "outbox_event.event_type",
        "outbox_event.idempotency_key",
        "outbox_event.status",
        "outbox_event.lease_owner",
        "outbox_event.lease_token",
        "outbox_event.last_error_code",
        "scheduled_job.id",
        "scheduled_job.job_type",
        "scheduled_job.status",
        "scheduled_job.lease_owner",
        "scheduled_job.lease_token",
        "scheduled_job.idempotency_key",
        "scheduled_job.last_error_code",
      ];
      for (const qualifiedName of asciiBinaryColumns) {
        expect(
          columnByQualifiedName.get(qualifiedName)?.COLLATION_NAME,
          qualifiedName,
        ).toBe("ascii_bin");
      }

      const utcDateTimeColumns = columnRows.filter((row) =>
        row.COLUMN_NAME.endsWith("_at_utc"),
      );
      expect(utcDateTimeColumns).toHaveLength(15);
      for (const column of utcDateTimeColumns) {
        expect(
          column.COLUMN_TYPE,
          `${column.TABLE_NAME}.${column.COLUMN_NAME}`,
        ).toBe("datetime(6)");
      }

      expect(
        columnByQualifiedName.get("scheduled_job.payload_schema_version"),
      ).toMatchObject({
        COLUMN_TYPE: expect.stringMatching(/^int(?:\(10\))? unsigned$/u),
        IS_NULLABLE: "NO",
      });
      expect(
        columnByQualifiedName.get("outbox_event.schema_version"),
      ).toMatchObject({
        COLUMN_TYPE: expect.stringMatching(/^int(?:\(10\))? unsigned$/u),
        IS_NULLABLE: "NO",
      });
      for (const qualifiedName of [
        "scheduled_job.attempt_count",
        "scheduled_job.max_attempts",
        "job_run.attempt_no",
        "outbox_event.attempt_count",
        "outbox_event.max_attempts",
      ]) {
        expect(
          columnByQualifiedName.get(qualifiedName)?.COLUMN_TYPE,
          qualifiedName,
        ).toMatch(/^smallint(?:\(5\))? unsigned$/u);
      }

      const [indexRows] = await pool.execute<PlatformIndexMetadataRow[]>(
        `SELECT TABLE_NAME, INDEX_NAME, NON_UNIQUE, SEQ_IN_INDEX, COLUMN_NAME
         FROM information_schema.STATISTICS
         WHERE TABLE_SCHEMA = DATABASE()
           AND TABLE_NAME IN ('audit_event', 'job_run', 'outbox_event', 'scheduled_job')
         ORDER BY TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX`,
      );
      const indexes = new Map<
        string,
        { columns: string[]; unique: boolean }
      >();
      for (const row of indexRows) {
        const key = `${row.TABLE_NAME}.${row.INDEX_NAME}`;
        const current = indexes.get(key) ?? {
          columns: [],
          unique: row.NON_UNIQUE === 0,
        };
        current.columns.push(row.COLUMN_NAME);
        indexes.set(key, current);
      }

      expect(Object.fromEntries(indexes)).toEqual({
        "audit_event.PRIMARY": { columns: ["id"], unique: true },
        "audit_event.idx_audit_event_correlation_occurred": {
          columns: ["correlation_id", "occurred_at_utc"],
          unique: false,
        },
        "audit_event.idx_audit_event_entity_occurred": {
          columns: ["entity_type", "entity_id", "occurred_at_utc"],
          unique: false,
        },
        "job_run.PRIMARY": { columns: ["id"], unique: true },
        "job_run.idx_job_run_correlation_started": {
          columns: ["correlation_id", "started_at_utc"],
          unique: false,
        },
        "job_run.idx_job_run_job_started": {
          columns: ["job_id", "started_at_utc"],
          unique: false,
        },
        "job_run.uq_job_run_job_attempt": {
          columns: ["job_id", "attempt_no"],
          unique: true,
        },
        "outbox_event.PRIMARY": { columns: ["id"], unique: true },
        "outbox_event.idx_outbox_event_claim_expired": {
          columns: ["status", "lease_expires_at_utc", "id"],
          unique: false,
        },
        "outbox_event.idx_outbox_event_claim_ready": {
          columns: ["status", "available_at_utc", "id"],
          unique: false,
        },
        "outbox_event.uq_outbox_event_idempotency": {
          columns: ["idempotency_key"],
          unique: true,
        },
        "outbox_event.uq_outbox_event_lease_token": {
          columns: ["lease_token"],
          unique: true,
        },
        "scheduled_job.PRIMARY": { columns: ["id"], unique: true },
        "scheduled_job.idx_scheduled_job_claim_expired": {
          columns: ["status", "lease_expires_at_utc", "id"],
          unique: false,
        },
        "scheduled_job.idx_scheduled_job_claim_ready": {
          columns: ["status", "available_at_utc", "id"],
          unique: false,
        },
        "scheduled_job.uq_scheduled_job_lease_token": {
          columns: ["lease_token"],
          unique: true,
        },
        "scheduled_job.uq_scheduled_job_type_idempotency": {
          columns: ["job_type", "idempotency_key"],
          unique: true,
        },
      });

      const [foreignKeyRows] =
        await pool.execute<PlatformForeignKeyMetadataRow[]>(
          `SELECT kcu.TABLE_NAME,
                  kcu.CONSTRAINT_NAME,
                  kcu.COLUMN_NAME,
                  kcu.REFERENCED_TABLE_NAME,
                  kcu.REFERENCED_COLUMN_NAME,
                  rc.DELETE_RULE,
                  rc.UPDATE_RULE
           FROM information_schema.KEY_COLUMN_USAGE AS kcu
           INNER JOIN information_schema.REFERENTIAL_CONSTRAINTS AS rc
             ON rc.CONSTRAINT_SCHEMA = kcu.CONSTRAINT_SCHEMA
            AND rc.TABLE_NAME = kcu.TABLE_NAME
            AND rc.CONSTRAINT_NAME = kcu.CONSTRAINT_NAME
           WHERE kcu.TABLE_SCHEMA = DATABASE()
             AND kcu.TABLE_NAME IN ('audit_event', 'job_run', 'outbox_event', 'scheduled_job')
             AND kcu.REFERENCED_TABLE_NAME IS NOT NULL`,
        );
      expect(foreignKeyRows).toEqual([
        expect.objectContaining({
          COLUMN_NAME: "job_id",
          CONSTRAINT_NAME: "fk_job_run_scheduled_job",
          DELETE_RULE: "RESTRICT",
          REFERENCED_COLUMN_NAME: "id",
          REFERENCED_TABLE_NAME: "scheduled_job",
          TABLE_NAME: "job_run",
          UPDATE_RULE: "RESTRICT",
        }),
      ]);

      for (const [tableName, jsonColumns] of [
        ["audit_event", ["before_summary", "after_summary"]],
        ["outbox_event", ["payload"]],
        ["scheduled_job", ["payload"]],
      ] as const) {
        const [createRows] = await pool.query<ShowCreateTableRow[]>(
          `SHOW CREATE TABLE \`${tableName}\``,
        );
        const createSql = createRows[0]?.["Create Table"] ?? "";
        for (const columnName of jsonColumns) {
          expect(createSql, `${tableName}.${columnName}`).toMatch(
            new RegExp(
              `\`${columnName}\`[\\s\\S]*?json_valid\\(\`${columnName}\`\\)`,
              "iu",
            ),
          );
        }
      }
    });

    it("creates the 0018 expense category and visit location storage contracts", async () => {
      const [statusRows] = await pool.execute<PlatformTableStatusRow[]>(
        `SELECT TABLE_NAME, ENGINE, TABLE_COLLATION
         FROM information_schema.TABLES
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`,
        [expenseCategoryTable],
      );
      expect(statusRows).toEqual([
        {
          ENGINE: "InnoDB",
          TABLE_COLLATION: "utf8mb4_unicode_ci",
          TABLE_NAME: expenseCategoryTable,
        },
      ]);

      const [columnRows] = await pool.execute<PlatformColumnMetadataRow[]>(
        `SELECT TABLE_NAME, COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLLATION_NAME
         FROM information_schema.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE()
           AND (
             TABLE_NAME = ?
             OR (TABLE_NAME = ? AND COLUMN_NAME = 'category')
             OR (TABLE_NAME = ? AND COLUMN_NAME = 'location_label')
           )
         ORDER BY TABLE_NAME, ORDINAL_POSITION`,
        [expenseCategoryTable, expenseTable, monthlyVisitCommitmentTable],
      );
      const categoryColumns = columnRows.filter(
        (row) => row.TABLE_NAME === expenseCategoryTable,
      );
      expect(categoryColumns.map((row) => row.COLUMN_NAME)).toEqual([
        "id",
        "code",
        "client_operation_key",
        "display_name",
        "is_system",
        "status",
        "version",
        "created_at_utc",
        "updated_at_utc",
      ]);
      const columns = new Map(
        columnRows.map((row) => [`${row.TABLE_NAME}.${row.COLUMN_NAME}`, row]),
      );
      expect(columns.get("expense_category.id")).toMatchObject({
        COLLATION_NAME: "ascii_bin",
        COLUMN_TYPE: "char(36)",
        IS_NULLABLE: "NO",
      });
      expect(columns.get("expense_category.client_operation_key")).toMatchObject({
        COLLATION_NAME: "ascii_bin",
        COLUMN_TYPE: "char(36)",
        IS_NULLABLE: "NO",
      });
      expect(columns.get("expense_category.code")).toMatchObject({
        COLLATION_NAME: "ascii_bin",
        COLUMN_TYPE: "varchar(32)",
        IS_NULLABLE: "NO",
      });
      expect(columns.get("expense_category.display_name")).toMatchObject({
        COLLATION_NAME: "utf8mb4_unicode_ci",
        COLUMN_TYPE: "varchar(191)",
        IS_NULLABLE: "NO",
      });
      expect(columns.get("expense.category")).toMatchObject({
        COLLATION_NAME: "ascii_bin",
        COLUMN_TYPE: "varchar(32)",
        IS_NULLABLE: "NO",
      });
      expect(
        columns.get("monthly_visit_commitment.location_label"),
      ).toMatchObject({
        COLLATION_NAME: "utf8mb4_unicode_ci",
        COLUMN_TYPE: "varchar(191)",
        IS_NULLABLE: "YES",
      });

      const [indexRows] = await pool.execute<PlatformIndexMetadataRow[]>(
        `SELECT TABLE_NAME, INDEX_NAME, NON_UNIQUE, SEQ_IN_INDEX, COLUMN_NAME
         FROM information_schema.STATISTICS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?
         ORDER BY INDEX_NAME, SEQ_IN_INDEX`,
        [expenseCategoryTable],
      );
      const indexes = new Map<
        string,
        { columns: string[]; unique: boolean }
      >();
      for (const row of indexRows) {
        const current = indexes.get(row.INDEX_NAME) ?? {
          columns: [],
          unique: row.NON_UNIQUE === 0,
        };
        current.columns.push(row.COLUMN_NAME);
        indexes.set(row.INDEX_NAME, current);
      }
      expect(Object.fromEntries(indexes)).toEqual({
        PRIMARY: { columns: ["id"], unique: true },
        idx_expense_category_status_name: {
          columns: ["status", "display_name"],
          unique: false,
        },
        uq_expense_category_client_operation: {
          columns: ["client_operation_key"],
          unique: true,
        },
        uq_expense_category_code: { columns: ["code"], unique: true },
        uq_expense_category_display_name: {
          columns: ["display_name"],
          unique: true,
        },
      });

      const [checkRows] = await pool.execute<CheckConstraintMetadataRow[]>(
        `SELECT tc.TABLE_NAME, cc.CONSTRAINT_NAME, cc.CHECK_CLAUSE
         FROM information_schema.TABLE_CONSTRAINTS AS tc
         INNER JOIN information_schema.CHECK_CONSTRAINTS AS cc
           ON cc.CONSTRAINT_SCHEMA = tc.CONSTRAINT_SCHEMA
          AND cc.CONSTRAINT_NAME = tc.CONSTRAINT_NAME
         WHERE tc.TABLE_SCHEMA = DATABASE()
           AND tc.TABLE_NAME = ?
           AND tc.CONSTRAINT_TYPE = 'CHECK'
         ORDER BY cc.CONSTRAINT_NAME`,
        [expenseCategoryTable],
      );
      expect(checkRows.map((row) => row.CONSTRAINT_NAME)).toEqual([
        "chk_expense_category_code",
        "chk_expense_category_display_name",
        "chk_expense_category_flags",
        "chk_expense_category_identity",
        "chk_expense_category_timeline",
        "chk_expense_category_version",
      ]);

      const [foreignKeyRows] =
        await pool.execute<PlatformForeignKeyMetadataRow[]>(
          `SELECT kcu.TABLE_NAME,
                  kcu.CONSTRAINT_NAME,
                  kcu.COLUMN_NAME,
                  kcu.REFERENCED_TABLE_NAME,
                  kcu.REFERENCED_COLUMN_NAME,
                  rc.DELETE_RULE,
                  rc.UPDATE_RULE
           FROM information_schema.KEY_COLUMN_USAGE AS kcu
           INNER JOIN information_schema.REFERENTIAL_CONSTRAINTS AS rc
             ON rc.CONSTRAINT_SCHEMA = kcu.CONSTRAINT_SCHEMA
            AND rc.TABLE_NAME = kcu.TABLE_NAME
            AND rc.CONSTRAINT_NAME = kcu.CONSTRAINT_NAME
           WHERE kcu.TABLE_SCHEMA = DATABASE()
             AND kcu.TABLE_NAME = ?
             AND kcu.CONSTRAINT_NAME = 'fk_expense_category'`,
          [expenseTable],
        );
      expect(foreignKeyRows).toEqual([
        {
          COLUMN_NAME: "category",
          CONSTRAINT_NAME: "fk_expense_category",
          DELETE_RULE: "RESTRICT",
          REFERENCED_COLUMN_NAME: "code",
          REFERENCED_TABLE_NAME: expenseCategoryTable,
          TABLE_NAME: expenseTable,
          UPDATE_RULE: "RESTRICT",
        },
      ]);

      const [seedRows] = await pool.query<
        (RowDataPacket & {
          code: string;
          display_name: string;
          is_system: number;
          status: string;
        })[]
      >(
        `SELECT code, display_name, is_system, status
         FROM \`${expenseCategoryTable}\`
         ORDER BY code`,
      );
      expect(seedRows).toEqual([
        {
          code: "external_service",
          display_name: "Dış hizmet",
          is_system: 1,
          status: "active",
        },
        {
          code: "marketing",
          display_name: "Pazarlama",
          is_system: 1,
          status: "active",
        },
        {
          code: "meals_hospitality",
          display_name: "Yemek / ağırlama",
          is_system: 1,
          status: "active",
        },
        {
          code: "office",
          display_name: "Ofis",
          is_system: 1,
          status: "active",
        },
        {
          code: "other",
          display_name: "Diğer",
          is_system: 1,
          status: "active",
        },
        {
          code: "rent",
          display_name: "Kira",
          is_system: 1,
          status: "active",
        },
        {
          code: "software_subscription",
          display_name: "Yazılım / abonelik",
          is_system: 1,
          status: "active",
        },
        {
          code: "tax_fee",
          display_name: "Vergi / harç",
          is_system: 1,
          status: "active",
        },
        {
          code: "transportation",
          display_name: "Ulaşım",
          is_system: 1,
          status: "active",
        },
      ]);
    });

    it("creates the durable cron gate with its exact storage and check contracts", async () => {
      const [statusRows] = await pool.execute<PlatformTableStatusRow[]>(
        `SELECT TABLE_NAME, ENGINE, TABLE_COLLATION
           FROM information_schema.TABLES
          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`,
        [cronDispatchGateTable],
      );
      expect(statusRows).toEqual([
        expect.objectContaining({
          ENGINE: "InnoDB",
          TABLE_COLLATION: "utf8mb4_unicode_ci",
          TABLE_NAME: cronDispatchGateTable,
        }),
      ]);

      const [columnRows] = await pool.execute<PlatformColumnMetadataRow[]>(
        `SELECT TABLE_NAME, COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLLATION_NAME
           FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?
          ORDER BY ORDINAL_POSITION`,
        [cronDispatchGateTable],
      );
      expect(columnRows.map((row) => row.COLUMN_NAME)).toEqual([
        "gate_key",
        "state",
        "last_permitted_at_utc",
        "created_at_utc",
        "updated_at_utc",
      ]);
      expect(columnRows[0]?.COLLATION_NAME).toBe("ascii_bin");
      expect(columnRows[1]?.COLLATION_NAME).toBe("ascii_bin");
      for (const row of columnRows.slice(2)) {
        expect(row.COLUMN_TYPE, row.COLUMN_NAME).toBe("datetime(6)");
        expect(row.IS_NULLABLE, row.COLUMN_NAME).toBe("NO");
      }

      const [indexRows] = await pool.execute<PlatformIndexMetadataRow[]>(
        `SELECT TABLE_NAME, INDEX_NAME, NON_UNIQUE, SEQ_IN_INDEX, COLUMN_NAME
           FROM information_schema.STATISTICS
          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?
          ORDER BY INDEX_NAME, SEQ_IN_INDEX`,
        [cronDispatchGateTable],
      );
      expect(indexRows).toEqual([
        expect.objectContaining({
          COLUMN_NAME: "gate_key",
          INDEX_NAME: "PRIMARY",
          NON_UNIQUE: 0,
        }),
      ]);

      const [checkRows] = await pool.execute<CheckConstraintMetadataRow[]>(
        `SELECT tc.TABLE_NAME, cc.CONSTRAINT_NAME, cc.CHECK_CLAUSE
           FROM information_schema.TABLE_CONSTRAINTS AS tc
           INNER JOIN information_schema.CHECK_CONSTRAINTS AS cc
             ON cc.CONSTRAINT_SCHEMA = tc.CONSTRAINT_SCHEMA
            AND cc.CONSTRAINT_NAME = tc.CONSTRAINT_NAME
          WHERE tc.TABLE_SCHEMA = DATABASE()
            AND tc.TABLE_NAME = ?
            AND tc.CONSTRAINT_TYPE = 'CHECK'
          ORDER BY cc.CONSTRAINT_NAME`,
        [cronDispatchGateTable],
      );
      expect(checkRows.map((row) => row.CONSTRAINT_NAME)).toEqual([
        "chk_cron_dispatch_gate_key_format",
        "chk_cron_dispatch_gate_state",
        "chk_cron_dispatch_gate_timeline",
      ]);
    });

    it("records the immutable 0000 through 0037 migration hash chain", async () => {
      const [rows] = await pool.query<MigrationRow[]>(
        `SELECT id, hash, created_at FROM \`${migrationTable}\` ORDER BY id`,
      );
      expect(rows).toEqual([
        {
          created_at: 1788107612321,
          hash: "3fdcdcd582fc0c2002948f6f3d5b1993b117bccc5fb2581714e932c0575a65a8",
          id: 1,
        },
        {
          created_at: 1788112845060,
          hash: "a113ac3d3d40cb4017d7a8a9406f4cc4d568e274f22d2d4e5577e11fd4635cce",
          id: 2,
        },
        {
          created_at: 1788116023820,
          hash: "b2a4f6a5c53f9e48b300467045c03f9e602f58a0ab33572dc315fff173b2952c",
          id: 3,
        },
        {
          created_at: 1788117573101,
          hash: "42b92645038c4f436b0ea88c544f0859ef016f8e04e4c10f3b547ec0cf6e51bd",
          id: 4,
        },
        {
          created_at: 1788262397356,
          hash: "8027aef0d0c48a6c29d806a45c7e074a50ea7cf890dc1a40786c0f3b63bf0dc5",
          id: 5,
        },
        {
          created_at: 1788265670001,
          hash: "33b7926be1645c3367dd5c8a7db79ee7aea78391331d457dc694624e68264a4b",
          id: 6,
        },
        {
          created_at: 1788282029501,
          hash: "5e559147a2b664853f48dcac08e520c5d976eadc3f6ee98b383bbc397a9dfb91",
          id: 7,
        },
        {
          created_at: 1788288108173,
          hash: "4ec9220ec18d7766ccb52535586082a6a6bcb69f9b0ceed1aa4d8f3344adb380",
          id: 8,
        },
        {
          created_at: 1788352666114,
          hash: "9835a13facbd1a0485bcc4cb6e6776e0f2d64b9b1d1c59aa0798fa97dbb21aa3",
          id: 9,
        },
        {
          created_at: 1788423447345,
          hash: "86e1b6730d77d1e5d70ed011a0073926a1704b14940fa22c12bce94ae9b3d8f2",
          id: 10,
        },
        {
          created_at: 1788428596372,
          hash: "1a2d0d64e14138d940fa2d6f4e56561b16ad06c7a63b1be6e63d6073c0c0c629",
          id: 11,
        },
        {
          created_at: 1788435178955,
          hash: "b3abd1340be3a5f4c96c1a63348d44c134bdc907fc5a24e1b978093ad6708c81",
          id: 12,
        },
        {
          created_at: 1788457473182,
          hash: "31e4ab2e12ae6596a042c912c32ea3e90e96f8160e670530ae00adca3d0c7872",
          id: 13,
        },
        {
          created_at: 1788504772177,
          hash: "587449c0221adfc447216d95c3ee453d32a19457a93ae3f71e0d7f91b73f3d67",
          id: 14,
        },
        {
          created_at: 1788512254928,
          hash: "616db5f1f8c62efce707f98febdf5a2d325f8fa8791811429aa20b374f96aba4",
          id: 15,
        },
        {
          created_at: 1788512602613,
          hash: "cce0b24f60ec8a30ec99b985aa079c2de2e1d5dbcd60b1c1507f0794f3ec71be",
          id: 16,
        },
        {
          created_at: 1788765657335,
          hash: "5b92bb29683ae3e6981938cd79ceb5e48addb3d85e7b32a4e56dafd124890153",
          id: 17,
        },
        {
          created_at: 1788765868726,
          hash: "bb1241676016ea62f65944607393f09d76bef6f0c53630bfa9d61c203818d7e8",
          id: 18,
        },
        {
          created_at: 1788799557949,
          hash: "48286e594051f082b85891e043f9578dfa2105fb50aef98b878e8d476cdbba6f",
          id: 19,
        },
        {
          created_at: 1788832085941,
          hash: "9c200e015a6565f6cdc681fab1dfebefc5015759fa75ef1f9862d7e7a1a01abe",
          id: 20,
        },
        {
          created_at: 1788938626518,
          hash: "a95bed1c3e8f65d71a5063423ceefbfc676678c03699e2d89d098f1b31811226",
          id: 21,
        },
        {
          created_at: 1788995986876,
          hash: "435b28ee71f0ab1a267d012c040569cefe8610935bdaf8586f6ddfb1367c6ef7",
          id: 22,
        },
        {
          created_at: 1789060097371,
          hash: "9aca25ba6a18ee00a0cedb32f8e5a6ea22b2dfdb813302b9a87bffc3f03cbf5f",
          id: 23,
        },
        {
          created_at: 1789195799696,
          hash: "e4a5e27b1b6113baa0bafcc52b29c7d1e8a78a293ee326daf5eb086b48bed5e3",
          id: 24,
        },
        {
          created_at: 1789383073515,
          hash: "e9dd804de1525319cc1da6fed05d4d4c69afa776dde4cda99457cfcdab6d1bf5",
          id: 25,
        },
        {
          created_at: 1789627118684,
          hash: "2cf03ae65abab3cf3e252f9a35c7c621be792ef303cf9e40e05884612e906b26",
          id: 26,
        },
        {
          created_at: 1789630919032,
          hash: "2394c412b8ec299ba00b08dd24e6c1f22783e97335de9293eecb2c5bd25ec732",
          id: 27,
        },
        {
          created_at: 1789660459291,
          hash: "0dca41b69fa1663065e4068e83a22897ff41cb98bfc84f93abd3225d7d1786ce",
          id: 28,
        },
        { created_at: 1789992516089, hash: "4f00a6971af0f9c62f60ae94ba850abaed1fd00ff909064711417c8e3a993385", id: 29 },
        {"created_at":1790079957812,"hash":"8c4a6f79496fb34e1d9e5a734a315a18d611cc0bb0bb1723dbf1f2fbb4c155f4","id":30},
        {"created_at":1790146297399,"hash":"3c01da82e03f0ff10c2dd1724da34fadb414470c3463ed80a0d10c5fc94ad663","id":31},
        {"created_at":1790150245794,"hash":"172af6c60259bf3539a7f9090b448cf95ddfdf6d70046109c58d14e5f3140052","id":32},
        { created_at: 1791202700598, hash: "b72ddcdc6a34289e7b6adadbb9d334d34bbcb2368883142ebef3de573f0790b4", id: 33 },
        { created_at: 1791454522004, hash: "b7a2a68f7f5200b81f256e6411e85f4d1c6ee8fa06ef772298b7d9ba566c4eb4", id: 34 },
        { created_at: 1792071507462, hash: "132161c612f63dc0475a963487c2a13b04fd9db0d80b98c337a55b71021e75a7", id: 35 },
        { created_at: 1792077754108, hash: "2791f0471052cfbdef502c2e3620eb4aa8db956031928c8b1ce33a8595fde115", id: 36 },
        { created_at: 1794636088680, hash: "98b97c011a5420b4eafe1c2c49a20727022c9226ace62b204c2f436eda438f45", id: 37 },
        { created_at: 1796127351231, hash: "428804555aed36535853b2a6c8614fe78abdd0a9c8c8043d8ae7fdfd6bc814df", id: 38 },
      ]);
    });

    it("enforces lifecycle and immutable financial reversal invariants", async () => {
      const connection = await pool.getConnection();
      const customerId = "91000000-0000-4000-8000-000000000001";
      const receivableId = "92000000-0000-4000-8000-000000000002";
      const collectionId = "93000000-0000-4000-8000-000000000003";
      const collectionReversalId = "94000000-0000-4000-8000-000000000004";
      const projectId = "95000000-0000-4000-8000-000000000005";
      const contributionId = "96000000-0000-4000-8000-000000000006";
      const receiptId = "97000000-0000-4000-8000-000000000007";
      const receiptReversalId = "98000000-0000-4000-8000-000000000008";

      try {
        await connection.beginTransaction();
        await expectDatabaseWriteRejected(
          connection.execute(
            `INSERT INTO customer
               (id, display_name, short_code, status, archive_reason)
             VALUES (?, 'Eksik arşiv şekli', 'BAD_ARCHIVE', 'inactive',
                     'Zaman ve aktör yok')`,
            [customerId],
          ),
        );
        await connection.execute(
          `INSERT INTO customer (id, display_name, short_code)
           VALUES (?, 'Yaşam döngüsü testi', 'LIFECYCLE_TEST')`,
          [customerId],
        );
        await connection.execute(
          `INSERT INTO receivable
             (id, client_operation_key, customer_id, source_type, due_on,
              description, net_amount, vat_amount, total_amount)
           VALUES (?, 'a1000000-0000-4000-8000-000000000001', ?,
                   'opening_balance', '2026-09-10', 'Açılış alacağı',
                   100.0000, 20.0000, 120.0000)`,
          [receivableId, customerId],
        );
        await connection.execute(
          `INSERT INTO receivable_collection
             (id, client_operation_key, receivable_id, amount, collected_on)
           VALUES (?, 'a2000000-0000-4000-8000-000000000002', ?,
                   50.0000, '2026-09-04')`,
          [collectionId, receivableId],
        );
        await expectDatabaseWriteRejected(
          connection.execute(
            `INSERT INTO receivable_collection
               (id, client_operation_key, receivable_id, amount, collected_on,
                entry_type, reversal_of_id)
             VALUES ('a3000000-0000-4000-8000-000000000003',
                     'a4000000-0000-4000-8000-000000000004', ?, 50.0000,
                     '2026-09-05', 'reversal', ?)`,
            [receivableId, collectionId],
          ),
        );
        await connection.execute(
          `INSERT INTO receivable_collection
             (id, client_operation_key, receivable_id, amount, collected_on,
              entry_type, reversal_of_id, reversal_reason)
           VALUES (?, 'a5000000-0000-4000-8000-000000000005', ?, 50.0000,
                   '2026-09-05', 'reversal', ?, 'Mükerrer tahsilat')`,
          [collectionReversalId, receivableId, collectionId],
        );
        await expectDuplicateRejected(
          connection.execute(
            `INSERT INTO receivable_collection
               (id, client_operation_key, receivable_id, amount, collected_on,
                entry_type, reversal_of_id, reversal_reason)
             VALUES ('a6000000-0000-4000-8000-000000000006',
                     'a7000000-0000-4000-8000-000000000007', ?, 50.0000,
                     '2026-09-05', 'reversal', ?, 'İkinci ters kayıt')`,
            [receivableId, collectionId],
          ),
        );
        await expectDatabaseWriteRejected(
          connection.execute(
            "DELETE FROM receivable_collection WHERE id = ?",
            [collectionId],
          ),
        );
        await connection.execute(
          `UPDATE receivable
              SET record_state = 'voided', void_reason = 'Hatalı alacak',
                  voided_at_utc = UTC_TIMESTAMP(6),
                  updated_at_utc = UTC_TIMESTAMP(6), version = version + 1
            WHERE id = ?`,
          [receivableId],
        );
        await expectDatabaseWriteRejected(
          connection.execute(
            "UPDATE receivable SET record_state = 'active' WHERE id = ?",
            [receivableId],
          ),
        );

        await connection.execute(
          `INSERT INTO project
             (id, display_name, short_code, project_type, status)
           VALUES (?, 'Ortaklık ters kayıt testi', 'REVERSAL_TEST',
                   'partnership', 'active')`,
          [projectId],
        );
        await connection.execute(
          `INSERT INTO partnership_contribution
             (id, client_operation_key, project_id, contribution_month,
              description, expected_amount, due_on)
           VALUES (?, 'b1000000-0000-4000-8000-000000000001', ?,
                   '2026-09-01', 'Aylık katkı', 1000.0000, '2026-09-10')`,
          [contributionId, projectId],
        );
        await connection.execute(
          `INSERT INTO partnership_contribution_receipt
             (id, client_operation_key, contribution_id, amount, received_on)
           VALUES (?, 'b2000000-0000-4000-8000-000000000002', ?,
                   250.0000, '2026-09-04')`,
          [receiptId, contributionId],
        );
        await connection.execute(
          `INSERT INTO partnership_contribution_receipt
             (id, client_operation_key, contribution_id, amount, received_on,
              entry_type, reversal_of_id, reversal_reason)
           VALUES (?, 'b3000000-0000-4000-8000-000000000003', ?,
                   250.0000, '2026-09-05', 'reversal', ?, 'Yanlış tahsilat')`,
          [receiptReversalId, contributionId, receiptId],
        );
        await expectDuplicateRejected(
          connection.execute(
            `INSERT INTO partnership_contribution_receipt
               (id, client_operation_key, contribution_id, amount, received_on,
                entry_type, reversal_of_id, reversal_reason)
             VALUES ('b4000000-0000-4000-8000-000000000004',
                     'b5000000-0000-4000-8000-000000000005', ?, 250.0000,
                     '2026-09-05', 'reversal', ?, 'İkinci ters kayıt')`,
            [contributionId, receiptId],
          ),
        );
      } finally {
        await connection.rollback();
        connection.release();
      }
    });

    it("enforces expense and materialized card-plan storage invariants", async () => {
      const connection = await pool.getConnection();
      const projectId = "10000000-0000-4000-8000-000000000001";
      const cardId = "20000000-0000-4000-8000-000000000002";
      const cardOperationKey = "30000000-0000-4000-8000-000000000003";
      const expenseId = "40000000-0000-4000-8000-000000000004";
      const expenseOperationKey = "50000000-0000-4000-8000-000000000005";

      try {
        await connection.beginTransaction();
        await connection.execute(
          `INSERT INTO project
             (id, display_name, short_code, project_type, status)
           VALUES (?, 'Finans migration testi', 'FINANCE_TEST', 'internal', 'active')`,
          [projectId],
        );
        await connection.execute(
          `INSERT INTO credit_card
             (id, client_operation_key, display_name, bank_name, last_four,
              statement_closing_day, payment_due_day, credit_limit_amount)
           VALUES (?, ?, 'İş kartı', 'Test Bankası', '1234', 20, 5, ?)`,
          [cardId, cardOperationKey, "123456.7890"],
        );
        await connection.execute(
          `INSERT INTO expense
             (id, client_operation_key, project_id, credit_card_id, incurred_on,
              category, description, vendor_name, document_type,
              document_number, payment_method, net_amount, vat_amount,
              total_amount, currency, installment_count)
           VALUES (?, ?, ?, ?, '2026-09-03', 'rent', 'Ofis gideri',
                   'Örnek işletme', 'invoice', 'FAT-1', 'credit_card',
                   ?, ?, ?, 'TRY', 2)`,
          [
            expenseId,
            expenseOperationKey,
            projectId,
            cardId,
            "100.1234",
            "20.0246",
            "120.1480",
          ],
        );
        await connection.execute(
          `INSERT INTO credit_card_installment
             (id, expense_id, installment_number, installment_count,
              statement_month, due_on, amount, status)
           VALUES ('60000000-0000-4000-8000-000000000006', ?, 1, 2,
                   '2026-09-01', '2026-10-05', ?, 'planned')`,
          [expenseId, "60.0740"],
        );

        await expectDuplicateRejected(
          connection.execute(
            `INSERT INTO credit_card
               (id, client_operation_key, display_name,
                statement_closing_day, payment_due_day)
             VALUES ('70000000-0000-4000-8000-000000000007', ?,
                     'Tekrar kart', 20, 5)`,
            [cardOperationKey],
          ),
        );
        await expectDatabaseWriteRejected(
          connection.execute(
            `INSERT INTO credit_card_installment
               (id, expense_id, installment_number, installment_count,
                statement_month, due_on, amount, status)
             VALUES ('80000000-0000-4000-8000-000000000008', ?, 3, 2,
                     '2026-10-01', '2026-11-05', 60.0740, 'planned')`,
            [expenseId],
          ),
        );
        await expectDatabaseWriteRejected(
          connection.execute(
            `UPDATE expense
                SET status = 'voided', void_reason = ' ',
                    voided_at_utc = updated_at_utc
              WHERE id = ?`,
            [expenseId],
          ),
        );
        await expectDatabaseWriteRejected(
          connection.execute(
            `UPDATE expense
                SET document_type = NULL, document_number = 'ORPHAN-1'
              WHERE id = ?`,
            [expenseId],
          ),
        );
        await expectDatabaseWriteRejected(
          connection.execute("DELETE FROM credit_card WHERE id = ?", [cardId]),
        );

        const [moneyRows] = await connection.execute<RowDataPacket[]>(
          `SELECT CAST(total_amount AS CHAR) AS total_amount
             FROM expense
            WHERE id = ?`,
          [expenseId],
        );
        expect(moneyRows[0]?.total_amount).toBe("120.1480");
      } finally {
        await connection.rollback();
        connection.release();
      }
    });

    it("registers the complete enforced CHECK constraint set", async () => {
      const [rows] = await pool.execute<CheckConstraintMetadataRow[]>(
        `SELECT tc.TABLE_NAME, cc.CONSTRAINT_NAME, cc.CHECK_CLAUSE
         FROM information_schema.TABLE_CONSTRAINTS AS tc
         INNER JOIN information_schema.CHECK_CONSTRAINTS AS cc
           ON cc.CONSTRAINT_SCHEMA = tc.CONSTRAINT_SCHEMA
          AND cc.CONSTRAINT_NAME = tc.CONSTRAINT_NAME
         WHERE tc.TABLE_SCHEMA = DATABASE()
           AND tc.TABLE_NAME IN ('audit_event', 'job_run', 'outbox_event', 'scheduled_job')
           AND tc.CONSTRAINT_TYPE = 'CHECK'
           AND tc.CONSTRAINT_NAME LIKE 'chk%'
         ORDER BY tc.TABLE_NAME, cc.CONSTRAINT_NAME`,
      );

      expect(rows.map((row) => `${row.TABLE_NAME}.${row.CONSTRAINT_NAME}`)).toEqual(
        [
          "audit_event.chk_audit_event_actor_type",
          "audit_event.chk_audit_event_identity_format",
          "job_run.chk_job_run_identity_format",
          "job_run.chk_job_run_outcome_state",
          "outbox_event.chk_outbox_event_attempt_bounds",
          "outbox_event.chk_outbox_event_identity_format",
          "outbox_event.chk_outbox_event_lease_shape",
          "outbox_event.chk_outbox_event_status",
          "scheduled_job.chk_scheduled_job_attempt_bounds",
          "scheduled_job.chk_scheduled_job_identity_format",
          "scheduled_job.chk_scheduled_job_lease_shape",
          "scheduled_job.chk_scheduled_job_status",
        ],
      );
      expect(rows).toHaveLength(12);
      for (const row of rows) {
        expect(row.CHECK_CLAUSE.length, row.CONSTRAINT_NAME).toBeGreaterThan(5);
      }
    });

    it("accepts canonical direct SQL and rejects invalid state and identity writes", async () => {
      const scheduledId = "a0000000-b000-4c00-8d00-000000000001";
      const outboxId = "b0000000-c000-4d00-8e00-000000000002";
      const runId = "c0000000-d000-4e00-8f00-000000000003";
      const leaseToken = "d0000000-e000-4f00-8a00-000000000004";
      const auditId = "e0000000-f000-4a00-8b00-000000000005";
      const entityId = "f0000000-a000-4b00-8c00-000000000006";
      const actorId = "a1111111-b111-4c11-8d11-111111111111";
      const instant = "2026-08-30 10:00:00.000000";

      await pool.execute(
        `INSERT INTO scheduled_job
           (id, job_type, payload_schema_version, payload, scheduled_at_utc,
            available_at_utc, status, attempt_count, max_attempts,
            idempotency_key, created_at_utc, updated_at_utc)
         VALUES (?, 'platform.verification.v1', 1, '{}', ?, ?, 'pending', 0, 2,
                 'direct-job-key', ?, ?)`,
        [scheduledId, instant, instant, instant, instant],
      );
      await pool.execute(
        `INSERT INTO outbox_event
           (id, event_type, schema_version, payload, idempotency_key,
            available_at_utc, status, attempt_count, max_attempts,
            created_at_utc, updated_at_utc)
         VALUES (?, 'platform.verification.completed.v1', 1, '{}',
                 'direct-outbox-key', ?, 'pending', 0, 2, ?, ?)`,
        [outboxId, instant, instant, instant],
      );
      await pool.execute(
        `INSERT INTO audit_event
           (id, actor_type, actor_id, action, entity_type, entity_id,
            before_summary, after_summary, correlation_id, occurred_at_utc)
         VALUES (?, 'system', NULL, 'platform.verification.completed',
                 'platform_job', ?, NULL, '{}', 'correlation-direct', ?)`,
        [auditId, entityId, instant],
      );

      await expectDuplicateRejected(
        pool.execute(
          `INSERT INTO scheduled_job
             (id, job_type, payload_schema_version, payload, scheduled_at_utc,
              available_at_utc, status, attempt_count, max_attempts,
              idempotency_key, created_at_utc, updated_at_utc)
           VALUES ('a2222222-b222-4c22-8d22-222222222222',
                   'platform.verification.v1', 1, '{}', ?, ?, 'pending', 0, 2,
                   'direct-job-key', ?, ?)`,
          [instant, instant, instant, instant],
        ),
      );
      await expectDuplicateRejected(
        pool.execute(
          `INSERT INTO outbox_event
             (id, event_type, schema_version, payload, idempotency_key,
              available_at_utc, status, attempt_count, max_attempts,
              created_at_utc, updated_at_utc)
           VALUES ('b2222222-c222-4d22-8e22-222222222222',
                   'platform.verification.completed.v1', 1, '{}',
                   'direct-outbox-key', ?, 'pending', 0, 2, ?, ?)`,
          [instant, instant, instant],
        ),
      );

      await expectDatabaseWriteRejected(
        pool.execute("UPDATE scheduled_job SET max_attempts = 0 WHERE id = ?", [
          scheduledId,
        ]),
      );
      await expectDatabaseWriteRejected(
        pool.execute(
          "UPDATE scheduled_job SET attempt_count = 3 WHERE id = ?",
          [scheduledId],
        ),
      );
      await expectDatabaseWriteRejected(
        pool.execute("UPDATE scheduled_job SET status = 'unknown' WHERE id = ?", [
          scheduledId,
        ]),
      );
      await expectDatabaseWriteRejected(
        pool.execute("UPDATE scheduled_job SET status = 'leased' WHERE id = ?", [
          scheduledId,
        ]),
      );
      await expectDatabaseWriteRejected(
        pool.execute(
          `UPDATE scheduled_job
           SET lease_owner = 'worker', lease_token = ?, lease_expires_at_utc = ?
           WHERE id = ?`,
          [leaseToken, instant, scheduledId],
        ),
      );
      await expectDatabaseWriteRejected(
        pool.execute("UPDATE scheduled_job SET id = ? WHERE id = ?", [
          scheduledId.toUpperCase(),
          scheduledId,
        ]),
      );
      await expectDatabaseWriteRejected(
        pool.execute("UPDATE scheduled_job SET id = ? WHERE id = ?", [
          `${scheduledId.slice(0, -1)} `,
          scheduledId,
        ]),
      );
      await expectDatabaseWriteRejected(
        pool.execute("UPDATE scheduled_job SET id = ? WHERE id = ?", [
          `ğ${scheduledId.slice(1)}`,
          scheduledId,
        ]),
      );
      await expectDatabaseWriteRejected(
        pool.execute("UPDATE scheduled_job SET id = ? WHERE id = ?", [
          scheduledId.replace("-4c00-", "-0c00-"),
          scheduledId,
        ]),
      );
      await expectDatabaseWriteRejected(
        pool.execute("UPDATE scheduled_job SET id = ? WHERE id = ?", [
          scheduledId.replace("-8d00-", "-0d00-"),
          scheduledId,
        ]),
      );
      for (const invalidKey of ["bad key", "bad-key ", "anahtar-ğ"]) {
        await expectDatabaseWriteRejected(
          pool.execute(
            "UPDATE scheduled_job SET idempotency_key = ? WHERE id = ?",
            [invalidKey, scheduledId],
          ),
        );
      }

      await expectDatabaseWriteRejected(
        pool.execute("UPDATE outbox_event SET max_attempts = 0 WHERE id = ?", [
          outboxId,
        ]),
      );
      await expectDatabaseWriteRejected(
        pool.execute("UPDATE outbox_event SET attempt_count = 3 WHERE id = ?", [
          outboxId,
        ]),
      );
      await expectDatabaseWriteRejected(
        pool.execute("UPDATE outbox_event SET status = 'unknown' WHERE id = ?", [
          outboxId,
        ]),
      );
      await expectDatabaseWriteRejected(
        pool.execute("UPDATE outbox_event SET status = 'leased' WHERE id = ?", [
          outboxId,
        ]),
      );
      await expectDatabaseWriteRejected(
        pool.execute(
          `UPDATE outbox_event
           SET lease_owner = 'worker', lease_token = ?, lease_expires_at_utc = ?
           WHERE id = ?`,
          [leaseToken, instant, outboxId],
        ),
      );
      await expectDatabaseWriteRejected(
        pool.execute(
          "UPDATE outbox_event SET idempotency_key = 'bad key' WHERE id = ?",
          [outboxId],
        ),
      );
      await expectDatabaseWriteRejected(
        pool.execute("UPDATE outbox_event SET id = ? WHERE id = ?", [
          outboxId.toUpperCase(),
          outboxId,
        ]),
      );

      await pool.execute(
        `INSERT INTO job_run
           (id, job_id, attempt_no, lease_token, lease_owner, started_at_utc,
            completed_at_utc, outcome, correlation_id, error_code)
         VALUES (?, ?, 1, ?, 'worker-direct', ?, NULL, 'running',
                 'correlation-direct', NULL)`,
        [runId, scheduledId, leaseToken, instant],
      );

      await expectDatabaseWriteRejected(
        pool.execute("UPDATE job_run SET outcome = 'unknown' WHERE id = ?", [
          runId,
        ]),
      );
      await expectDatabaseWriteRejected(
        pool.execute("UPDATE job_run SET outcome = 'succeeded' WHERE id = ?", [
          runId,
        ]),
      );
      await expectDatabaseWriteRejected(
        pool.execute("UPDATE job_run SET completed_at_utc = ? WHERE id = ?", [
          instant,
          runId,
        ]),
      );
      await expectDatabaseWriteRejected(
        pool.execute("UPDATE job_run SET lease_token = ? WHERE id = ?", [
          `${leaseToken.slice(0, -1)} `,
          runId,
        ]),
      );
      await expectDatabaseWriteRejected(
        pool.execute("UPDATE job_run SET id = ? WHERE id = ?", [
          runId.toUpperCase(),
          runId,
        ]),
      );
      await expectDatabaseWriteRejected(
        pool.execute(
          "UPDATE job_run SET correlation_id = 'bad correlation' WHERE id = ?",
          [runId],
        ),
      );

      await expectDatabaseWriteRejected(
        pool.execute("UPDATE audit_event SET actor_type = 'service' WHERE id = ?", [
          auditId,
        ]),
      );
      await expectDatabaseWriteRejected(
        pool.execute("UPDATE audit_event SET id = ? WHERE id = ?", [
          auditId.toUpperCase(),
          auditId,
        ]),
      );
      await expectDatabaseWriteRejected(
        pool.execute("UPDATE audit_event SET actor_id = ? WHERE id = ?", [
          `${actorId.slice(0, -1)} `,
          auditId,
        ]),
      );
      await expectDatabaseWriteRejected(
        pool.execute("UPDATE audit_event SET entity_id = ? WHERE id = ?", [
          `ğ${entityId.slice(1)}`,
          auditId,
        ]),
      );
      await expectDatabaseWriteRejected(
        pool.execute("UPDATE audit_event SET action = 'bad action' WHERE id = ?", [
          auditId,
        ]),
      );

      expect(await tableExists(pool, "scheduled_job")).toBe(true);
      const [validCounts] = await pool.query<CountRow[]>(
        `SELECT
           (SELECT COUNT(*) FROM scheduled_job) +
           (SELECT COUNT(*) FROM job_run) +
           (SELECT COUNT(*) FROM outbox_event) +
           (SELECT COUNT(*) FROM audit_event) AS row_count`,
      );
      expect(Number(validCounts[0]?.row_count)).toBe(4);
    });

    it("is a no-op when the migration runner is invoked a second time", async () => {
      const [before] = await pool.query<MigrationRow[]>(
        `SELECT id, hash, created_at FROM \`${migrationTable}\` ORDER BY id`,
      );
      expect(before).toHaveLength(expectedMigrationCount);

      await runMigration();

      const [after] = await pool.query<MigrationRow[]>(
        `SELECT id, hash, created_at FROM \`${migrationTable}\` ORDER BY id`,
      );
      expect(after).toEqual(before);
    });

    it("rejects an applied migration hash mismatch without changing schema or data", async () => {
      const [migrationRows] = await pool.query<MigrationRow[]>(
        `SELECT id, hash, created_at FROM \`${migrationTable}\` ORDER BY id`,
      );
      expect(migrationRows).toHaveLength(expectedMigrationCount);
      const migration = migrationRows[3];
      if (migration === undefined) {
        throw new Error("Expected the fourth applied migration journal row.");
      }

      await pool.execute(
        `INSERT INTO \`${verificationTable}\`
           (idempotency_key, decimal_round_trip_value, observed_at_utc)
         VALUES (?, ?, ?)`,
        ["hash-integrity-proof", "404.1250", "2026-08-30 10:00:00.000000"],
      );

      const [createBeforeRows] = await pool.query<ShowCreateTableRow[]>(
        `SHOW CREATE TABLE \`${verificationTable}\``,
      );
      const [dataBefore] = await pool.execute<VerificationSnapshotRow[]>(
        `SELECT idempotency_key,
                CAST(decimal_round_trip_value AS CHAR) AS decimal_round_trip_value,
                DATE_FORMAT(observed_at_utc, '%Y-%m-%d %H:%i:%s.%f') AS observed_at_utc
         FROM \`${verificationTable}\`
         WHERE idempotency_key = ?`,
        ["hash-integrity-proof"],
      );
      const tamperedHash = "0".repeat(64);

      try {
        await pool.execute(
          `UPDATE \`${migrationTable}\` SET hash = ? WHERE id = ?`,
          [tamperedHash, migration.id],
        );

        await expect(runMigration()).rejects.toThrow(
          "Migration runner failed.",
        );

        const [createAfterRows] = await pool.query<ShowCreateTableRow[]>(
          `SHOW CREATE TABLE \`${verificationTable}\``,
        );
        const [dataAfter] = await pool.execute<VerificationSnapshotRow[]>(
          `SELECT idempotency_key,
                  CAST(decimal_round_trip_value AS CHAR) AS decimal_round_trip_value,
                  DATE_FORMAT(observed_at_utc, '%Y-%m-%d %H:%i:%s.%f') AS observed_at_utc
           FROM \`${verificationTable}\`
           WHERE idempotency_key = ?`,
          ["hash-integrity-proof"],
        );
        const [journalAfter] = await pool.query<MigrationRow[]>(
          `SELECT id, hash, created_at FROM \`${migrationTable}\` ORDER BY id`,
        );

        expect(createAfterRows).toEqual(createBeforeRows);
        expect(dataAfter).toEqual(dataBefore);
        expect(journalAfter).toEqual(
          migrationRows.map((row) =>
            row.id === migration.id ? { ...row, hash: tamperedHash } : row,
          ),
        );
      } finally {
        await pool.execute(
          `UPDATE \`${migrationTable}\` SET hash = ? WHERE id = ?`,
          [migration.hash, migration.id],
        );
        await pool.execute(
          `DELETE FROM \`${verificationTable}\` WHERE idempotency_key = ?`,
          ["hash-integrity-proof"],
        );
      }
    });

    it(
      "serializes two concurrent runners and records the migration exactly once",
      async () => {
        await resetKnownMigrationArtifacts(pool);
        const lockName = migrationLockName();
        const lockConnection = await pool.getConnection();
        const migrations: MigrationRun[] = [];
        let lockHeld = false;
        let assertionsCompleted = false;

        try {
          expect(lockName.length).toBeLessThanOrEqual(64);

          const [lockRows] = await lockConnection.execute<AdvisoryLockRow[]>(
            "SELECT GET_LOCK(?, 0) AS lock_result",
            [lockName],
          );
          expect(Number(lockRows[0]?.lock_result)).toBe(1);
          lockHeld = true;

          migrations.push(startMigration(), startMigration());
          await waitForBlockedMigrationRunners(lockConnection, migrations.length);

          expect(migrations.every((migration) => !migration.hasSettled())).toBe(
            true,
          );
          expect(await tableExists(lockConnection, migrationTable)).toBe(false);
          expect(await tableExists(lockConnection, verificationTable)).toBe(
            false,
          );
          for (const tableName of allMigratedPlatformTables) {
            expect(await tableExists(lockConnection, tableName)).toBe(false);
          }

          const [releaseRows] =
            await lockConnection.execute<AdvisoryLockRow[]>(
              "SELECT RELEASE_LOCK(?) AS lock_result",
              [lockName],
            );
          expect(Number(releaseRows[0]?.lock_result)).toBe(1);
          lockHeld = false;

          await Promise.all(
            migrations.map((migration) => migration.completion),
          );

          const [journalRows] = await lockConnection.query<MigrationRow[]>(
            `SELECT id, hash, created_at FROM \`${migrationTable}\` ORDER BY id`,
          );
          expect(journalRows).toHaveLength(expectedMigrationCount);
          expect(await tableExists(lockConnection, verificationTable)).toBe(
            true,
          );
          for (const tableName of allMigratedPlatformTables) {
            expect(await tableExists(lockConnection, tableName)).toBe(true);
          }

          const [verificationTableCount] =
            await lockConnection.execute<TableCountRow[]>(
              `SELECT COUNT(*) AS table_count
               FROM information_schema.TABLES
               WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`,
              [verificationTable],
            );
          expect(verificationTableCount[0]?.table_count).toBe(1);
          assertionsCompleted = true;
        } finally {
          let releaseConnection = true;

          if (lockHeld) {
            try {
              const [releaseRows] =
                await lockConnection.execute<AdvisoryLockRow[]>(
                  "SELECT RELEASE_LOCK(?) AS lock_result",
                  [lockName],
                );
              releaseConnection = Number(releaseRows[0]?.lock_result) === 1;
            } catch {
              releaseConnection = false;
            }
          }

          if (releaseConnection) {
            lockConnection.release();
          } else {
            // Closing the physical session is the fail-safe for a failed
            // RELEASE_LOCK call because MariaDB drops its advisory locks.
            lockConnection.destroy();
          }

          await Promise.allSettled(
            migrations.map((migration) => migration.completion),
          );

          if (!assertionsCompleted) {
            await resetKnownMigrationArtifacts(pool);
          }
        }
      },
      20_000,
    );

    it("persists a transaction only after commit", async () => {
      const connection = await pool.getConnection();
      try {
        await connection.beginTransaction();
        await connection.execute(
          `INSERT INTO \`${verificationTable}\`
             (idempotency_key, decimal_round_trip_value, observed_at_utc)
           VALUES (?, ?, ?)`,
          ["commit-proof", "101.2500", "2026-08-30 10:00:00.000000"],
        );
        await connection.commit();
      } finally {
        connection.release();
      }

      const [rows] = await pool.execute<CountRow[]>(
        `SELECT COUNT(*) AS row_count FROM \`${verificationTable}\`
         WHERE idempotency_key = ?`,
        ["commit-proof"],
      );
      expect(rows[0]?.row_count).toBe(1);
    });

    it("leaves no row after transaction rollback", async () => {
      const connection = await pool.getConnection();
      try {
        await connection.beginTransaction();
        await connection.execute(
          `INSERT INTO \`${verificationTable}\`
             (idempotency_key, decimal_round_trip_value, observed_at_utc)
           VALUES (?, ?, ?)`,
          ["rollback-proof", "202.5000", "2026-08-30 10:00:00.000000"],
        );
        await connection.rollback();
      } finally {
        connection.release();
      }

      const [rows] = await pool.execute<CountRow[]>(
        `SELECT COUNT(*) AS row_count FROM \`${verificationTable}\`
         WHERE idempotency_key = ?`,
        ["rollback-proof"],
      );
      expect(rows[0]?.row_count).toBe(0);
    });

    it("round-trips DECIMAL(19,4) without converting through JS number", async () => {
      const exactValue = "900719925474099.1234";
      const database = drizzle<typeof schema>(drizzlePool, {
        logger: false,
        mode: "default",
        schema,
      });

      await database.insert(schema.platformMigrationVerification).values({
        idempotencyKey: "decimal-proof",
        decimalRoundTripValue: exactValue,
        observedAtUtc: "2026-08-30 10:00:00.000000",
      });

      const rows = await database
        .select({ value: schema.platformMigrationVerification.decimalRoundTripValue })
        .from(schema.platformMigrationVerification)
        .where(
          eq(schema.platformMigrationVerification.idempotencyKey, "decimal-proof"),
        );
      const returnedValue = rows[0]?.value;

      if (typeof returnedValue !== "string") {
        throw new Error("MariaDB did not return DECIMAL as a string.");
      }

      expect(returnedValue).toBe(exactValue);
      expect(new Decimal(returnedValue).equals(new Decimal(exactValue))).toBe(
        true,
      );
    });

    it("lets the database unique constraint reject a duplicate idempotency key", async () => {
      const duplicateInsert = `INSERT INTO \`${verificationTable}\`
        (idempotency_key, decimal_round_trip_value, observed_at_utc)
        VALUES (?, ?, ?)`;
      await pool.execute(duplicateInsert, [
        "unique-proof",
        "1.0000",
        "2026-08-30 10:00:00.000000",
      ]);

      await expect(
        pool.execute(duplicateInsert, [
          "unique-proof",
          "2.0000",
          "2026-08-30 10:00:00.000000",
        ]),
      ).rejects.toMatchObject({
        code: "ER_DUP_ENTRY",
        errno: 1062,
      });
    });

    it("normalizes TIMESTAMP(6) writes and reads as UTC", async () => {
      const connection = await pool.getConnection();
      try {
        await connection.query("SET SESSION time_zone = '+03:00'");
        await connection.execute(
          `INSERT INTO \`${verificationTable}\`
             (idempotency_key, decimal_round_trip_value, observed_at_utc)
           VALUES (?, ?, ?)`,
          ["utc-proof", "3.0000", "2026-08-30 15:34:56.123456"],
        );

        await connection.query("SET SESSION time_zone = '+00:00'");
        const [rows] = await connection.execute<
          (RowDataPacket & { observed_at_utc: string })[]
        >(
          `SELECT DATE_FORMAT(observed_at_utc, '%Y-%m-%d %H:%i:%s.%f') AS observed_at_utc
           FROM \`${verificationTable}\`
           WHERE idempotency_key = ?`,
          ["utc-proof"],
        );

        expect(rows[0]?.observed_at_utc).toBe(
          "2026-08-30 12:34:56.123456",
        );
      } finally {
        await connection.query("SET SESSION time_zone = '+00:00'");
        connection.release();
      }
    });
  },
);
