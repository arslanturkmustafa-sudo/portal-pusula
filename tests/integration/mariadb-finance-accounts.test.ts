import { spawn } from "node:child_process";
import path from "node:path";

import mysql, { type Pool } from "mysql2/promise";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { FinanceLedgerIntegrityError } from "../../src/features/finance/account-repository";
import { listFinanceAccountsOverview } from "../../src/features/finance/account-service";
import { getCashFlowReport } from "../../src/features/finance/cash-flow-service";
import {
  listStatementRows,
  saveStatementRows,
  StatementCursorNotFoundError,
  StatementTargetInactiveError,
  StatementTargetNotFoundError,
} from "../../src/features/finance/statement-import-repository";
import { registerMySqlPoolDatabase } from "../../src/platform/database/mysql-session-contract";

const enabled = process.env.PORTAL_PUSULA_DISPOSABLE_MARIADB === "1";
const repositoryRoot = process.cwd();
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

function requiredEnvironment(name: string): string {
  const value = process.env[name];
  if (!enabled || typeof value !== "string" || value === "") {
    throw new Error("Disposable MariaDB test environment is incomplete.");
  }
  return value;
}

function migrationEnvironment(): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = { NODE_ENV: "test" };
  for (const key of safeEnvironmentKeys) {
    if (process.env[key] !== undefined) environment[key] = process.env[key];
  }
  for (const key of ["DB_HOST", "DB_PORT", "DB_NAME", "DB_USER", "DB_PASSWORD"] as const) {
    environment[key] = requiredEnvironment(key);
  }
  return environment;
}

function runMigration(): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join("scripts", "migrate.mjs")], {
      cwd: repositoryRoot,
      env: migrationEnvironment(),
      stdio: "ignore",
      windowsHide: true,
    });
    child.once("error", () => reject(new Error("Migration runner did not start.")));
    child.once("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error("Migration runner failed."));
    });
  });
}

function createPool(): Pool {
  const database = requiredEnvironment("DB_NAME");
  const pool = mysql.createPool({
    charset: "utf8mb4",
    connectionLimit: 2,
    database,
    dateStrings: true,
    decimalNumbers: false,
    host: requiredEnvironment("DB_HOST"),
    multipleStatements: false,
    password: requiredEnvironment("DB_PASSWORD"),
    port: Number(requiredEnvironment("DB_PORT")),
    timezone: "Z",
    user: requiredEnvironment("DB_USER"),
  });
  registerMySqlPoolDatabase(pool, database);
  return pool;
}

const bankId = "10000000-0000-4000-8000-000000000001";
const cashId = "10000000-0000-4000-8000-000000000002";

async function insertAccount(
  pool: Pool,
  id: string,
  operationId: string,
  type: "bank" | "cash",
  name: string,
  opening: string,
): Promise<void> {
  await pool.execute(
    `INSERT INTO finance_account
       (id, client_operation_key, account_type, display_name, bank_name,
        opening_balance_amount)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [id, operationId, type, name, type === "bank" ? "Örnek Banka" : null, opening],
  );
}

type FixtureTransaction = Readonly<{
  amount?: string;
  id: string;
  occurredOn?: string;
  operationId: string;
  reversalOfId?: string | null;
  reversalReason?: string | null;
  sourceAccountId?: string | null;
  targetAccountId?: string | null;
  type: "expense" | "income" | "transfer";
}>;

async function insertTransaction(
  pool: Pool,
  transaction: FixtureTransaction,
): Promise<void> {
  await pool.execute(
    `INSERT INTO finance_transaction
       (id, client_operation_key, transaction_type, occurred_on, description,
         amount, source_account_id, target_account_id, reversal_of_id,
         reversal_reason)
      VALUES (?, ?, ?, ?, 'MariaDB doğrulama fixture', ?, ?, ?, ?, ?)`,
    [
      transaction.id,
      transaction.operationId,
      transaction.type,
      transaction.occurredOn ?? "2026-09-07",
      transaction.amount ?? "10.0000",
      transaction.sourceAccountId ?? null,
      transaction.targetAccountId ?? null,
      transaction.reversalOfId ?? null,
      transaction.reversalReason ?? null,
    ],
  );
}

async function insertLedgerEntry(
  pool: Pool,
  input: Readonly<{
    accountId: string;
    amount?: string;
    id: string;
    side: "inflow" | "outflow";
    transactionId: string;
  }>,
): Promise<void> {
  await pool.execute(
    `INSERT INTO finance_ledger_entry
       (id, transaction_id, account_id, entry_side, amount)
     VALUES (?, ?, ?, ?, ?)`,
    [
      input.id,
      input.transactionId,
      input.accountId,
      input.side,
      input.amount ?? "10.0000",
    ],
  );
}

describe.skipIf(!enabled).sequential("finance account reconciliation on real MariaDB", () => {
  let pool: Pool;

  beforeAll(async () => {
    await runMigration();
    pool = createPool();
  }, 15_000);

  beforeEach(async () => {
    await pool.query("DELETE FROM finance_statement_row");
    await pool.query("DELETE FROM finance_ledger_entry");
    await pool.query(
      "UPDATE finance_transaction SET reversal_of_id = NULL, reversal_reason = NULL WHERE reversal_of_id IS NOT NULL",
    );
    await pool.query("DELETE FROM finance_transaction");
    await pool.query("DELETE FROM finance_account");
  });

  afterAll(async () => {
    await pool?.end();
  });

  it("deduplicates overlapping and concurrent statement uploads within each bank account or card", async () => {
    await insertAccount(pool, bankId, "20000000-0000-4000-8000-000000000001", "bank", "İşletme hesabı", "100.0000");
    await insertAccount(pool, cashId, "20000000-0000-4000-8000-000000000002", "cash", "Kasa", "50.0000");
    const cardId = "10000000-0000-4000-8000-000000000003";
    await pool.execute(`INSERT INTO credit_card
      (id, client_operation_key, display_name, statement_closing_day, payment_due_day)
      VALUES (?, '20000000-0000-4000-8000-000000000003', 'Test kartı', 5, 15)`, [cardId]);
    const bank = { targetType: "bank" as const, targetId: bankId };
    const card = { targetType: "card" as const, targetId: cardId };
    const context = { correlationId: "statement-import-disposable" };
    const rent = { amount: "-10.15", currency: "TRY", occurredOn: "2026-09-01", description: "KİRA  ÖDEMESİ", reference: "R123", occurrence: 1 };
    try {
      const results = await Promise.all([
        saveStatementRows(pool, { ...bank, rows: [rent, { ...rent, occurrence: 2 }] }, context),
        saveStatementRows(pool, { ...bank, rows: [{ ...rent, amount: "-10.1500", description: "kira ödemesi" }] }, context),
      ]);
      expect(results.reduce((sum, result) => sum + result.importedCount, 0)).toBe(2);
      expect(results.reduce((sum, result) => sum + result.duplicateCount, 0)).toBe(1);
      expect(await saveStatementRows(pool, { ...bank, rows: [rent, { ...rent, amount: "-12.00" }] }, context))
        .toEqual({ importedCount: 1, duplicateCount: 1 });
      expect(await saveStatementRows(pool, { ...card, rows: [rent, { ...rent, amount: "2.50", currency: "USD" }] }, context))
        .toEqual({ importedCount: 2, duplicateCount: 0 });
      await expect(saveStatementRows(pool, { ...bank, targetId: cashId, rows: [rent] }, context)).rejects.toBeInstanceOf(StatementTargetNotFoundError);

      const filler = Array.from({ length: 100 }, (_, index) => ({ ...rent, description: `Test hareketi ${index}`, occurredOn: "2026-09-08" }));
      await saveStatementRows(pool, { ...bank, rows: filler }, context);
      const page = await listStatementRows(pool, bank);
      expect(page.rows).toHaveLength(100);
      expect(new Set(page.rows.map((row) => row.occurredOn))).toEqual(new Set(["2026-09-08"]));
      const nextPage = await listStatementRows(pool, { ...bank, before: page.nextCursor! });
      expect(nextPage.nextCursor).toBeNull();
      expect(nextPage.rows.map((row) => row.amount).sort()).toEqual(["-10.1500", "-10.1500", "-12.0000"]);
      await expect(listStatementRows(pool, { ...card, before: page.nextCursor! })).rejects.toBeInstanceOf(StatementCursorNotFoundError);
      expect((await listStatementRows(pool, card)).rows.map((row) => row.currency).sort()).toEqual(["TRY", "USD"]);

      await pool.execute("UPDATE finance_account SET status = 'inactive' WHERE id = ?", [bankId]);
      await expect(saveStatementRows(pool, { ...bank, rows: [rent] }, context)).rejects.toBeInstanceOf(StatementTargetInactiveError);
      expect((await listStatementRows(pool, bank)).rows).toHaveLength(100);
      const overview = await listFinanceAccountsOverview(pool);
      expect(overview.accounts).toEqual(expect.arrayContaining([expect.objectContaining({ id: bankId, balanceAmount: "100.0000" })]));
    } finally {
      await pool.query("DELETE FROM finance_statement_row");
      await pool.execute("DELETE FROM credit_card WHERE id = ?", [cardId]);
      await pool.execute("DELETE FROM audit_event WHERE correlation_id = ?", [context.correlationId]);
    }
  });

  it("accepts a correct two-leg transfer without double-counting liquidity", async () => {
    await insertAccount(
      pool,
      bankId,
      "20000000-0000-4000-8000-000000000001",
      "bank",
      "İşletme hesabı",
      "100.0000",
    );
    await insertAccount(
      pool,
      cashId,
      "20000000-0000-4000-8000-000000000002",
      "cash",
      "Merkez kasa",
      "50.0000",
    );
    const transactionId = "30000000-0000-4000-8000-000000000001";
    await pool.execute(
      `INSERT INTO finance_transaction
         (id, client_operation_key, transaction_type, occurred_on, description,
          amount, source_account_id, target_account_id)
       VALUES (?, ?, 'transfer', '2026-09-07', 'Kasaya aktarım', '10.0000', ?, ?)`,
      [
        transactionId,
        "40000000-0000-4000-8000-000000000001",
        bankId,
        cashId,
      ],
    );
    await pool.execute(
      `INSERT INTO finance_ledger_entry
         (id, transaction_id, account_id, entry_side, amount)
       VALUES
         ('50000000-0000-4000-8000-000000000001', ?, ?, 'outflow', '10.0000'),
         ('50000000-0000-4000-8000-000000000002', ?, ?, 'inflow', '10.0000')`,
      [transactionId, bankId, transactionId, cashId],
    );

    const result = await listFinanceAccountsOverview(pool);
    expect(result.summary.totalLiquidBalance).toBe("150.0000");
    expect(result.accounts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: bankId, balanceAmount: "90.0000" }),
        expect.objectContaining({ id: cashId, balanceAmount: "60.0000" }),
      ]),
    );
  });

  it("fails closed when a direct write makes a ledger amount disagree with its header", async () => {
    await insertAccount(
      pool,
      bankId,
      "20000000-0000-4000-8000-000000000001",
      "bank",
      "İşletme hesabı",
      "100.0000",
    );
    const transactionId = "30000000-0000-4000-8000-000000000001";
    await pool.execute(
      `INSERT INTO finance_transaction
         (id, client_operation_key, transaction_type, occurred_on, description,
          amount, target_account_id)
       VALUES (?, ?, 'income', '2026-09-07', 'Doğrudan fixture', '10.0000', ?)`,
      [transactionId, "40000000-0000-4000-8000-000000000001", bankId],
    );
    await pool.execute(
      `INSERT INTO finance_ledger_entry
         (id, transaction_id, account_id, entry_side, amount)
       VALUES ('50000000-0000-4000-8000-000000000001', ?, ?, 'inflow', '11.0000')`,
      [transactionId, bankId],
    );

    await expect(listFinanceAccountsOverview(pool)).rejects.toBeInstanceOf(
      FinanceLedgerIntegrityError,
    );
  });

  it("accepts an exact immutable reversal and leaves total liquidity unchanged", async () => {
    await insertAccount(
      pool,
      bankId,
      "20000000-0000-4000-8000-000000000001",
      "bank",
      "İşletme hesabı",
      "100.0000",
    );
    const originalId = "30000000-0000-4000-8000-000000000001";
    const reversalId = "30000000-0000-4000-8000-000000000002";
    await insertTransaction(pool, {
      id: originalId,
      operationId: "40000000-0000-4000-8000-000000000001",
      targetAccountId: bankId,
      type: "income",
    });
    await insertLedgerEntry(pool, {
      accountId: bankId,
      id: "50000000-0000-4000-8000-000000000001",
      side: "inflow",
      transactionId: originalId,
    });
    await insertTransaction(pool, {
      id: reversalId,
      operationId: "40000000-0000-4000-8000-000000000002",
      reversalOfId: originalId,
      reversalReason: "Hatalı gelir kaydı",
      sourceAccountId: bankId,
      type: "expense",
    });
    await insertLedgerEntry(pool, {
      accountId: bankId,
      id: "50000000-0000-4000-8000-000000000002",
      side: "outflow",
      transactionId: reversalId,
    });

    const result = await listFinanceAccountsOverview(pool);
    expect(result.summary.totalLiquidBalance).toBe("100.0000");
    expect(result.accounts[0]).toMatchObject({
      balanceAmount: "100.0000",
      id: bankId,
    });
  });

  it("hides a reversed pair from cash-flow periods across the report boundary", async () => {
    await insertAccount(
      pool,
      bankId,
      "20000000-0000-4000-8000-000000000001",
      "bank",
      "İşletme hesabı",
      "100.0000",
    );
    await pool.execute(
      "UPDATE finance_account SET created_at_utc = '2026-09-01 00:00:00.000000' WHERE id = ?",
      [bankId],
    );

    const originalId = "30000000-0000-4000-8000-000000000001";
    const reversalId = "30000000-0000-4000-8000-000000000002";
    const controlId = "30000000-0000-4000-8000-000000000003";
    await insertTransaction(pool, {
      id: originalId,
      occurredOn: "2026-09-06",
      operationId: "40000000-0000-4000-8000-000000000001",
      targetAccountId: bankId,
      type: "income",
    });
    await insertLedgerEntry(pool, {
      accountId: bankId,
      id: "50000000-0000-4000-8000-000000000001",
      side: "inflow",
      transactionId: originalId,
    });
    await insertTransaction(pool, {
      id: reversalId,
      occurredOn: "2026-09-14",
      operationId: "40000000-0000-4000-8000-000000000002",
      reversalOfId: originalId,
      reversalReason: "Hatalı gelir kaydı",
      sourceAccountId: bankId,
      type: "expense",
    });
    await insertLedgerEntry(pool, {
      accountId: bankId,
      id: "50000000-0000-4000-8000-000000000002",
      side: "outflow",
      transactionId: reversalId,
    });
    await insertTransaction(pool, {
      amount: "25.0000",
      id: controlId,
      occurredOn: "2026-09-08",
      operationId: "40000000-0000-4000-8000-000000000003",
      targetAccountId: bankId,
      type: "income",
    });
    await insertLedgerEntry(pool, {
      accountId: bankId,
      amount: "25.0000",
      id: "50000000-0000-4000-8000-000000000003",
      side: "inflow",
      transactionId: controlId,
    });

    const report = await getCashFlowReport(
      pool,
      { from: "2026-09-07", granularity: "weekly", to: "2026-09-20" },
      new Date("2026-09-20T09:00:00.000Z"),
    );

    expect(report.actual).toEqual({
      entryCount: 1,
      inflowAmount: "25.0000",
      netAmount: "25.0000",
      outflowAmount: "0.0000",
    });
    expect(report.balance).toMatchObject({
      closingBalanceAmount: "125.0000",
      currentAssetAmount: "125.0000",
      openingBalanceAmount: "100.0000",
    });
    expect(report.periods.map((period) => period.actual)).toEqual([
      {
        entryCount: 1,
        inflowAmount: "25.0000",
        netAmount: "25.0000",
        outflowAmount: "0.0000",
      },
      {
        entryCount: 0,
        inflowAmount: "0.0000",
        netAmount: "0.0000",
        outflowAmount: "0.0000",
      },
    ]);
  });

  it("fails closed when a reversal is cross-linked to a different account", async () => {
    await insertAccount(
      pool,
      bankId,
      "20000000-0000-4000-8000-000000000001",
      "bank",
      "İşletme hesabı",
      "100.0000",
    );
    await insertAccount(
      pool,
      cashId,
      "20000000-0000-4000-8000-000000000002",
      "cash",
      "Merkez kasa",
      "50.0000",
    );
    const originalId = "30000000-0000-4000-8000-000000000001";
    const reversalId = "30000000-0000-4000-8000-000000000002";
    await insertTransaction(pool, {
      id: originalId,
      operationId: "40000000-0000-4000-8000-000000000001",
      targetAccountId: bankId,
      type: "income",
    });
    await insertLedgerEntry(pool, {
      accountId: bankId,
      id: "50000000-0000-4000-8000-000000000001",
      side: "inflow",
      transactionId: originalId,
    });
    await insertTransaction(pool, {
      id: reversalId,
      operationId: "40000000-0000-4000-8000-000000000002",
      reversalOfId: originalId,
      reversalReason: "Çapraz hesap fixture",
      sourceAccountId: cashId,
      type: "expense",
    });
    await insertLedgerEntry(pool, {
      accountId: cashId,
      id: "50000000-0000-4000-8000-000000000002",
      side: "outflow",
      transactionId: reversalId,
    });

    await expect(listFinanceAccountsOverview(pool)).rejects.toBeInstanceOf(
      FinanceLedgerIntegrityError,
    );
  });

  it("fails closed when a reversal amount differs from its original", async () => {
    await insertAccount(
      pool,
      bankId,
      "20000000-0000-4000-8000-000000000001",
      "bank",
      "İşletme hesabı",
      "100.0000",
    );
    const originalId = "30000000-0000-4000-8000-000000000001";
    const reversalId = "30000000-0000-4000-8000-000000000002";
    await insertTransaction(pool, {
      id: originalId,
      operationId: "40000000-0000-4000-8000-000000000001",
      targetAccountId: bankId,
      type: "income",
    });
    await insertLedgerEntry(pool, {
      accountId: bankId,
      id: "50000000-0000-4000-8000-000000000001",
      side: "inflow",
      transactionId: originalId,
    });
    await insertTransaction(pool, {
      amount: "11.0000",
      id: reversalId,
      operationId: "40000000-0000-4000-8000-000000000002",
      reversalOfId: originalId,
      reversalReason: "Tutarı farklı fixture",
      sourceAccountId: bankId,
      type: "expense",
    });
    await insertLedgerEntry(pool, {
      accountId: bankId,
      amount: "11.0000",
      id: "50000000-0000-4000-8000-000000000002",
      side: "outflow",
      transactionId: reversalId,
    });

    await expect(listFinanceAccountsOverview(pool)).rejects.toBeInstanceOf(
      FinanceLedgerIntegrityError,
    );
  });

  it("fails closed when a reversal uses a non-inverse transaction kind", async () => {
    await insertAccount(
      pool,
      bankId,
      "20000000-0000-4000-8000-000000000001",
      "bank",
      "İşletme hesabı",
      "100.0000",
    );
    const originalId = "30000000-0000-4000-8000-000000000001";
    const reversalId = "30000000-0000-4000-8000-000000000002";
    await insertTransaction(pool, {
      id: originalId,
      operationId: "40000000-0000-4000-8000-000000000001",
      targetAccountId: bankId,
      type: "income",
    });
    await insertLedgerEntry(pool, {
      accountId: bankId,
      id: "50000000-0000-4000-8000-000000000001",
      side: "inflow",
      transactionId: originalId,
    });
    await insertTransaction(pool, {
      id: reversalId,
      operationId: "40000000-0000-4000-8000-000000000002",
      reversalOfId: originalId,
      reversalReason: "Yanlış işlem türü fixture",
      targetAccountId: bankId,
      type: "income",
    });
    await insertLedgerEntry(pool, {
      accountId: bankId,
      id: "50000000-0000-4000-8000-000000000002",
      side: "inflow",
      transactionId: reversalId,
    });

    await expect(listFinanceAccountsOverview(pool)).rejects.toBeInstanceOf(
      FinanceLedgerIntegrityError,
    );
  });

  it("fails closed when a reversal itself is reversed into a chain", async () => {
    await insertAccount(
      pool,
      bankId,
      "20000000-0000-4000-8000-000000000001",
      "bank",
      "İşletme hesabı",
      "100.0000",
    );
    const originalId = "30000000-0000-4000-8000-000000000001";
    const firstReversalId = "30000000-0000-4000-8000-000000000002";
    const chainedReversalId = "30000000-0000-4000-8000-000000000003";
    await insertTransaction(pool, {
      id: originalId,
      operationId: "40000000-0000-4000-8000-000000000001",
      targetAccountId: bankId,
      type: "income",
    });
    await insertLedgerEntry(pool, {
      accountId: bankId,
      id: "50000000-0000-4000-8000-000000000001",
      side: "inflow",
      transactionId: originalId,
    });
    await insertTransaction(pool, {
      id: firstReversalId,
      operationId: "40000000-0000-4000-8000-000000000002",
      reversalOfId: originalId,
      reversalReason: "İlk ters kayıt",
      sourceAccountId: bankId,
      type: "expense",
    });
    await insertLedgerEntry(pool, {
      accountId: bankId,
      id: "50000000-0000-4000-8000-000000000002",
      side: "outflow",
      transactionId: firstReversalId,
    });
    await insertTransaction(pool, {
      id: chainedReversalId,
      operationId: "40000000-0000-4000-8000-000000000003",
      reversalOfId: firstReversalId,
      reversalReason: "Zincir fixture",
      targetAccountId: bankId,
      type: "income",
    });
    await insertLedgerEntry(pool, {
      accountId: bankId,
      id: "50000000-0000-4000-8000-000000000003",
      side: "inflow",
      transactionId: chainedReversalId,
    });

    await expect(listFinanceAccountsOverview(pool)).rejects.toBeInstanceOf(
      FinanceLedgerIntegrityError,
    );
  });
});
