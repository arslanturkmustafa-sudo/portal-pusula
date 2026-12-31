import "server-only";

import { createHash, randomUUID } from "node:crypto";
import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from "mysql2/promise";

import { appendAuditEvent } from "@/platform/audit/repository";
import { withUtcConsistentRead, withUtcTransaction } from "@/platform/jobs/mysql-transaction";
import { toUtcDateTime6 } from "@/platform/jobs/time";

import {
  statementRowIdentity,
  type StatementImportHistory,
  type StatementImportResult,
  type StatementImportRow,
  type StatementTargetType,
} from "./statement-import-types";

type StatementTarget = Readonly<{ targetType: StatementTargetType; targetId: string }>;
type StatementRead = StatementTarget & Readonly<{ before?: string }>;
type StatementWrite = StatementTarget & Readonly<{ rows: readonly StatementImportRow[] }>;
type StatementWriteContext = Readonly<{ actorId?: string; correlationId: string }>;

type TargetRow = RowDataPacket & { id: string; status: string };
type FingerprintRow = RowDataPacket & { fingerprint: string };
type CursorRow = RowDataPacket & { occurred_on: string };
type StatementRow = CursorRow & { id: string; description: string; amount: string; currency: string };

const STATEMENT_HISTORY_SIZE = 100;

export class StatementTargetNotFoundError extends Error {}
export class StatementTargetInactiveError extends Error {}
export class StatementCursorNotFoundError extends Error {}

function targetColumn(targetType: StatementTargetType) {
  return targetType === "bank" ? "bank_account_id" : "credit_card_id";
}

async function requireStatementTarget(
  connection: PoolConnection,
  { targetType, targetId }: StatementTarget,
  forImport = false,
): Promise<void> {
  const targetQuery = targetType === "bank"
    ? "SELECT id, status FROM finance_account WHERE id = ? AND account_type = 'bank'"
    : "SELECT id, status FROM credit_card WHERE id = ?";
  const [rows] = await connection.execute<TargetRow[]>(
    forImport ? `${targetQuery} FOR UPDATE` : targetQuery,
    [targetId],
  );
  const existing = rows[0];
  if (!existing) throw new StatementTargetNotFoundError();
  if (forImport && existing.status !== "active") throw new StatementTargetInactiveError();
}

function statementFingerprint(row: StatementImportRow): string {
  return createHash("sha256")
    .update(JSON.stringify([1, statementRowIdentity(row), row.occurrence]))
    .digest("hex");
}

export async function saveStatementRows(
  pool: Pool,
  input: StatementWrite,
  context: StatementWriteContext,
): Promise<StatementImportResult> {
  const candidates = new Map(input.rows.map((row) => [statementFingerprint(row), row]));
  return withUtcTransaction(pool, async (connection) => {
    // The target lock serializes uploads for this same account or card.
    await requireStatementTarget(connection, input, true);
    const target = targetColumn(input.targetType);
    const fingerprints = Array.from(candidates.keys());
    const [existing] = await connection.execute<FingerprintRow[]>(
      `SELECT fingerprint FROM finance_statement_row
        WHERE ${target} = ? AND fingerprint IN (${fingerprints.map(() => "?").join(", ")})`,
      [input.targetId, ...fingerprints],
    );
    const known = new Set(existing.map((row) => row.fingerprint));
    const pending = Array.from(candidates).filter(([fingerprint]) => !known.has(fingerprint));
    const importedCount = pending.length;
    const duplicateCount = input.rows.length - importedCount;
    if (importedCount > 0) {
      const [result] = await connection.execute<ResultSetHeader>(
        `INSERT INTO finance_statement_row
            (id, ${target}, fingerprint, occurred_on, description, amount, currency)
         VALUES ${pending.map(() => "(?, ?, ?, ?, ?, ?, ?)").join(", ")}`,
        pending.flatMap(([fingerprint, row]) => [
          randomUUID(), input.targetId, fingerprint, row.occurredOn,
          row.description, row.amount, row.currency,
        ]),
      );
      if (result.affectedRows !== importedCount) throw new Error("Incomplete statement import.");
      await appendAuditEvent(connection, {
        action: "finance_statement_import.saved",
        actorId: context.actorId,
        actorType: "user",
        afterSummary: { targetType: input.targetType, importedCount, duplicateCount },
        correlationId: context.correlationId,
        entityId: input.targetId,
        entityType: "finance_statement_import",
        occurredAtUtc: toUtcDateTime6(new Date()),
      });
    }
    return { importedCount, duplicateCount };
  });
}

export async function listStatementRows(
  pool: Pool,
  input: StatementRead,
): Promise<StatementImportHistory> {
  return withUtcConsistentRead(pool, async (connection) => {
    await requireStatementTarget(connection, input);
    const target = targetColumn(input.targetType);
    let boundary = "";
    const parameters: Array<string | number> = [input.targetId];
    if (input.before) {
      const [rows] = await connection.execute<CursorRow[]>(
        `SELECT DATE_FORMAT(occurred_on, '%Y-%m-%d') AS occurred_on
           FROM finance_statement_row WHERE id = ? AND ${target} = ?`,
        [input.before, input.targetId],
      );
      if (!rows[0]) throw new StatementCursorNotFoundError();
      boundary = "AND (r.occurred_on < ? OR (r.occurred_on = ? AND r.id < ?))";
      parameters.push(rows[0].occurred_on, rows[0].occurred_on, input.before);
    }
    parameters.push(STATEMENT_HISTORY_SIZE + 1);
    const [records] = await connection.execute<StatementRow[]>(
      `SELECT r.id, DATE_FORMAT(r.occurred_on, '%Y-%m-%d') AS occurred_on,
              r.description, r.amount, r.currency
         FROM finance_statement_row r WHERE r.${target} = ? ${boundary}
        ORDER BY r.occurred_on DESC, r.id DESC LIMIT ?`,
      parameters,
    );
    const page = records.slice(0, STATEMENT_HISTORY_SIZE);
    return {
      rows: page.map((row) => ({
        id: row.id,
        occurredOn: row.occurred_on,
        description: row.description,
        amount: row.amount,
        currency: row.currency,
      })),
      nextCursor: records.length > STATEMENT_HISTORY_SIZE ? page.at(-1)?.id ?? null : null,
    };
  });
}
