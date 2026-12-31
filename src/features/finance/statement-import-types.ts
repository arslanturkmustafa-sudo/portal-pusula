export const MAX_STATEMENT_ROWS = 1_000;
export const MAX_STATEMENT_SOURCE_ROWS = 3_000;
export const MAX_STATEMENT_DESCRIPTION = 500;
export const MAX_STATEMENT_REFERENCE = 191;

export type StatementTargetType = "bank" | "card";

export type StatementImportRow = Readonly<{
  occurredOn: string;
  description: string;
  amount: string;
  currency: string;
  reference?: string | null;
  occurrence: number;
}>;

export type StoredStatementRow = Readonly<{
  id: string;
  occurredOn: string;
  description: string;
  amount: string;
  currency: string;
}>;

export type StatementImportHistory = Readonly<{
  rows: readonly StoredStatementRow[];
  nextCursor: string | null;
}>;

export type StatementImportResult = Readonly<{
  importedCount: number;
  duplicateCount: number;
}>;

function normalizeStatementText(value: string) {
  return value.normalize("NFKC").trim().replace(/\s+/gu, " ").toLocaleLowerCase("tr-TR");
}

export function statementRowIdentity(row: Omit<StatementImportRow, "occurrence">) {
  const [integer, fraction = ""] = row.amount.split(".");
  return JSON.stringify([
    row.occurredOn,
    `${integer}.${fraction.padEnd(4, "0")}`,
    row.currency,
    normalizeStatementText(row.description),
    normalizeStatementText(row.reference ?? ""),
  ]);
}
