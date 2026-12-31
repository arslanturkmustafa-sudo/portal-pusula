import Decimal from "decimal.js";

import {
  MAX_STATEMENT_DESCRIPTION,
  MAX_STATEMENT_REFERENCE,
  MAX_STATEMENT_SOURCE_ROWS,
  type StatementImportRow,
} from "./statement-import-types";

export const MAX_STATEMENT_FILE_BYTES = 5 * 1024 * 1024;
export { MAX_STATEMENT_SOURCE_ROWS } from "./statement-import-types";
export const MAX_STATEMENT_SOURCE_COLUMNS = 80;

export type StatementCell = string | number | boolean | Date | { decimal: string } | null;

export type StatementTable = {
  name: string;
  rows: StatementCell[][];
};

export type StatementColumnMapping = {
  headerRow: number;
  date: number | null;
  description: number | null;
  amount: number | null;
  debit: number | null;
  credit: number | null;
  direction: number | null;
  currency: number | null;
  reference: number | null;
};

export type ParsedStatementRow = Omit<StatementImportRow, "occurrence"> & { line: number };
export type StatementRowIssue = { line: number; message: string };
export type StatementNumberFormat = "auto" | "tr" | "en";
export type StatementParseOptions = {
  defaultCurrency: string;
  reverseSign?: boolean;
  numberFormat?: StatementNumberFormat;
};

const headerAliases = {
  date: [
    "tarih", "islem tarihi", "hareket tarihi", "tarih saat", "islem tarih saat", "islem tarihi saat", "islem zamani",
    "transaction date", "posting date", "transaction time", "date",
  ],
  description: [
    "aciklama", "islem aciklamasi", "hareket aciklamasi", "islem detayi",
    "islem adi", "uye isyeri", "uye isyeri adi", "isyeri", "isyeri adi",
    "harcama aciklamasi", "harcama yeri", "description", "transaction description",
    "merchant", "merchant name", "details",
  ],
  amount: [
    "tutar", "islem tutari", "hareket tutari", "harcama tutari", "net tutar",
    "toplam tutar", "ekstre tutari", "yansiyan tutar", "ekstreye yansiyan tutar",
    "doviz tutari", "tutar doviz", "yabanci para tutari", "tutar yabanci para",
    "amount", "transaction amount", "billed amount", "foreign currency amount",
  ],
  debit: [
    "borc", "borc tutari", "cikis", "cikan", "cikis tutari", "cikan tutar",
    "giden", "giden tutar", "odenen", "debit", "debit amount", "withdrawal", "outflow",
  ],
  credit: [
    "alacak", "alacak tutari", "giris", "giren", "giris tutari", "giren tutar",
    "gelen", "gelen tutar", "credit", "credit amount", "deposit", "inflow",
  ],
  direction: [
    "yon", "islem yonu", "hareket yonu", "borc alacak", "b a", "debit credit",
    "direction", "transaction direction", "credit debit", "dr cr",
  ],
  currency: [
    "para birimi", "doviz", "doviz cinsi", "doviz kodu", "doviz birimi",
    "islem dovizi", "tutar para birimi", "currency", "currency code",
  ],
  reference: [
    "referans", "referans no", "referans numarasi", "islem no", "islem numarasi",
    "banka referansi", "banka islem no", "hareket no", "reference", "reference no",
    "transaction reference", "transaction id",
  ],
} satisfies Record<Exclude<keyof StatementColumnMapping, "headerRow">, string[]>;

type Column = keyof typeof headerAliases;
const columnNames = Object.keys(headerAliases) as Column[];
const outgoingDirections = new Set(["-", "b", "borc", "cikis", "debit", "dr", "giden", "gider", "out", "outflow", "harcama"]);
const incomingDirections = new Set(["+", "a", "alacak", "giris", "credit", "cr", "gelen", "gelir", "in", "inflow", "iade"]);

export function formatStatementCell(value: StatementCell | undefined): string {
  if (value == null) return "";
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString().slice(0, 10) : "";
  if (typeof value === "object") return value.decimal;
  return String(value);
}

function normalizedWord(value: string): string {
  return value
    .toLocaleLowerCase("tr")
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/ı/gu, "i")
    .replace(/[^a-z0-9]+/gu, " ")
    .trim();
}

function emptyMapping(headerRow: number): StatementColumnMapping {
  return { headerRow, date: null, description: null, amount: null, debit: null, credit: null, direction: null, currency: null, reference: null };
}

function mapHeader(row: StatementCell[], headerRow: number) {
  const mapping = emptyMapping(headerRow);
  for (const column of columnNames) {
    const matches = row.flatMap((cell, index) => {
      const label = normalizedWord(formatStatementCell(cell));
      const withoutCurrency = label.replace(/ (?:tl|try|usd|eur|gbp|chf|jpy|cad|aud)$/u, "");
      return headerAliases[column].includes(label) || headerAliases[column].includes(withoutCurrency) ? [index] : [];
    });
    if (matches.length === 1) mapping[column] = matches[0];
    if (matches.length > 1) {
      const exact = matches.filter((index) => headerAliases[column].includes(normalizedWord(formatStatementCell(row[index]))));
      if (exact.length === 1) mapping[column] = exact[0];
    }
  }
  if (mapping.debit !== null && mapping.credit !== null && mapping.direction === null) mapping.amount = null;
  return mapping;
}

function headerScore(mapping: StatementColumnMapping): number {
  return Number(mapping.date !== null) * 3
    + Number(mapping.description !== null) * 3
    + Number(mapping.amount !== null || mapping.debit !== null || mapping.credit !== null) * 3
    + Number(mapping.currency !== null) + Number(mapping.reference !== null) + Number(mapping.direction !== null);
}

export function suggestStatementColumns(table: StatementTable): StatementColumnMapping {
  const firstPopulated = table.rows.findIndex((row) => row.some((cell) => formatStatementCell(cell).trim()));
  let best = emptyMapping(firstPopulated);
  let score = 0;
  for (const [index, row] of table.rows.slice(0, 35).entries()) {
    const suggestion = mapHeader(row, index);
    const suggestionScore = headerScore(suggestion);
    if (suggestionScore <= score) continue;
    best = suggestion;
    score = suggestionScore;
  }
  return best;
}

function readDelimited(text: string, delimiter: string, maxRows: number, preview = false): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  let closedQuote = false;

  const endCell = () => {
    if (row.length >= MAX_STATEMENT_SOURCE_COLUMNS) throw new Error("Dosyada desteklenenden fazla sütun var.");
    row.push(cell);
    cell = "";
    closedQuote = false;
  };
  const endRow = () => {
    endCell();
    rows.push(row);
    row = [];
  };

  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quoted) {
      if (char !== '"') {
        cell += char;
        continue;
      }
      if (text[index + 1] === '"') {
        cell += '"';
        index += 1;
        continue;
      }
      quoted = false;
      closedQuote = true;
      continue;
    }
    if (char === delimiter) {
      endCell();
    } else if (char === "\n" || char === "\r") {
      if (char === "\r" && text[index + 1] === "\n") index += 1;
      endRow();
      if (rows.length === maxRows && preview) return rows;
    } else if (closedQuote) {
      if (char !== " ") throw new Error("CSV dosyasındaki tırnaklar okunamadı.");
    } else if (char === '"' && !cell.trim()) {
      cell = "";
      quoted = true;
    } else {
      cell += char;
    }
    if (rows.length > maxRows) throw new Error("Dosyada desteklenenden fazla satır var. Daha kısa bir tarih aralığı seçin.");
  }
  if (quoted) throw new Error("CSV dosyasında kapanmamış bir tırnak var.");
  if (row.length > 0 || cell.length > 0 || closedQuote) endRow();
  if (rows.length > maxRows) throw new Error("Dosyada desteklenenden fazla satır var. Daha kısa bir tarih aralığı seçin.");
  return rows;
}

function readCsv(bytes: ArrayBuffer): StatementTable {
  const leading = new Uint8Array(bytes, 0, Math.min(2, bytes.byteLength));
  let text: string;
  if (leading[0] === 0xff && leading[1] === 0xfe) {
    text = new TextDecoder("utf-16le", { fatal: true }).decode(bytes);
  } else if (leading[0] === 0xfe && leading[1] === 0xff) {
    text = new TextDecoder("utf-16be", { fatal: true }).decode(bytes);
  } else {
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      text = new TextDecoder("windows-1254").decode(bytes);
    }
  }
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(text)) throw new Error("CSV dosyasında okunamayan karakterler var.");
  const separatorDirective = /^sep=([;,\t|])(?:\r\n|\r|\n)/iu.exec(text);
  let delimiter = separatorDirective?.[1];
  if (separatorDirective) text = text.slice(separatorDirective[0].length);
  if (!delimiter) {
    let bestScore = 0;
    for (const candidate of [";", "\t", ",", "|"]) {
      try {
        const rows = readDelimited(text, candidate, 45, true);
        const table = { name: "Ekstre", rows };
        const widths = new Map<number, number>();
        for (const row of rows) {
          if (row.length > 1) widths.set(row.length, (widths.get(row.length) ?? 0) + 1);
        }
        if (widths.size === 0) continue;
        const repetitions = Math.max(0, ...widths.values());
        const score = headerScore(suggestStatementColumns(table)) * 100 + repetitions * 2;
        if (score > bestScore) {
          delimiter = candidate;
          bestScore = score;
        }
      } catch {
        // Invalid quoting can be caused by reading with the wrong delimiter.
      }
    }
  }
  if (!delimiter) throw new Error("CSV dosyasında ayrılmış sütunlar bulunamadı.");
  return { name: "Ekstre", rows: readDelimited(text, delimiter, MAX_STATEMENT_SOURCE_ROWS) };
}

export async function readStatementFile(file: File): Promise<StatementTable[]> {
  const extension = file.name.split(".").pop()?.toLocaleLowerCase("en-US");
  if (extension !== "csv" && extension !== "xlsx" && extension !== "pdf") {
    throw new Error("CSV, XLSX veya PDF biçiminde bir ekstre seçin.");
  }
  if (file.size === 0) throw new Error("Seçtiğiniz dosya boş.");
  if (file.size > MAX_STATEMENT_FILE_BYTES) throw new Error("Ekstre dosyası en fazla 5 MB olabilir.");
  const bytes = await file.arrayBuffer();
  let tables: StatementTable[];
  switch (extension) {
    case "pdf":
      tables = await (await import("./statement-pdf")).readStatementPdf(bytes);
      break;
    case "xlsx":
      tables = await (await import("./statement-xlsx")).readStatementWorkbook(bytes);
      break;
    default:
      tables = [readCsv(bytes)];
  }
  if (!tables.some((table) => table.rows.some((row) => row.some((cell) => formatStatementCell(cell).trim())))) {
    throw new Error("Dosyada okunabilir satır bulunamadı.");
  }
  return tables;
}

const timeSuffix = String.raw`(?:[ T](?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:[.,]\d{1,3})?)?(?:Z| ?[+-]\d{2}:?\d{2})?)?`;
const isoDate = new RegExp(String.raw`^(\d{4})-(\d{1,2})-(\d{1,2})` + timeSuffix + "$", "u");
const dayFirstDate = new RegExp(String.raw`^(\d{1,2})([./-])(\d{1,2})\2(\d{4})` + timeSuffix + "$", "u");

function normalizeDate(cell: StatementCell | undefined): string | null {
  if (typeof cell !== "string" && !(cell instanceof Date)) return null;
  const input = formatStatementCell(cell).trim();
  const iso = isoDate.exec(input);
  const local = iso ? null : dayFirstDate.exec(input);
  const [year, month, day] = iso ? iso.slice(1, 4) : local ? [local[4], local[3], local[1]] : [];
  if (!year || Number(year) < 1000) return null;
  const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  const formatted = year + "-" + month.padStart(2, "0") + "-" + day.padStart(2, "0");
  return date.toISOString().slice(0, 10) === formatted ? formatted : null;
}

function normalizeCurrency(value: string): string | null {
  const currency = value.trim().toUpperCase();
  if (["TL", "YTL", "TL.", "₺", "TÜRK LİRASI", "TURK LIRASI"].includes(currency)) return "TRY";
  if (currency === "$" || currency === "US$" || currency === "ABD DOLARI") return "USD";
  if (currency === "€" || currency === "EURO") return "EUR";
  if (currency === "£" || currency === "STERLİN" || currency === "STERLIN") return "GBP";
  return /^[A-Z]{3}$/u.test(currency) ? currency : null;
}

const ISO_MONEY = /^-?(?:0|[1-9]\d{0,14})(?:\.\d{1,4})?$/u;
const currencyPrefix = /^(₺|€|£|US\$|\$|TL|[A-Z]{3})(?=[\s+\-(\d])\s*/iu;
const currencySuffix = /\s*(₺|€|£|US\$|\$|TL|[A-Z]{3})$/iu;

function amountDigits(value: string, decimalSeparator: "," | "."): string | null {
  const parts = value.split(decimalSeparator);
  if (parts.length > 2 || (parts.length === 2 && !/^\d{1,4}$/u.test(parts[1]))) return null;
  const whole = parts[0];
  const grouping = decimalSeparator === "," ? "." : ",";
  const groupingPattern = grouping === "." ? /^\d{1,3}(?:\.\d{3})+$/u : /^\d{1,3}(?:,\d{3})+$/u;
  const hasSpaces = whole.includes(" ");
  const validWhole = /^\d+$/u.test(whole) || groupingPattern.test(whole) || (hasSpaces && /^\d{1,3}(?: \d{3})+$/u.test(whole));
  if (!validWhole) return null;
  const digits = whole.replaceAll(grouping, "").replaceAll(" ", "").replace(/^0+(?=\d)/u, "");
  return parts.length === 2 ? digits + "." + parts[1] : digits;
}

function normalizeMoney(cell: StatementCell | undefined, format: StatementNumberFormat) {
  if (typeof cell === "number" || (cell && typeof cell === "object" && "decimal" in cell)) {
    const literal = typeof cell === "number" ? String(cell) : cell.decimal;
    if (!/^[+-]?(?:\d{1,30})(?:\.\d{1,30})?(?:e[+-]?\d{1,2})?$/iu.test(literal)) return null;
    const fixed = new Decimal(literal).toFixed();
    return ISO_MONEY.test(fixed) ? { value: new Decimal(fixed).toFixed(4), currency: null } : null;
  }

  let input = formatStatementCell(cell).trim().replace(/[\u00a0\u202f]/gu, " ").replaceAll("−", "-");
  if (!input) return null;
  let sign = "";
  if (input.startsWith("(") && input.endsWith(")")) {
    sign = "-";
    input = input.slice(1, -1).trim();
  }
  if (!sign && /^[+-]/u.test(input)) {
    sign = input[0];
    input = input.slice(1).trim();
  }
  if (!sign && /[+-]$/u.test(input)) {
    sign = input.at(-1) ?? "";
    input = input.slice(0, -1).trim();
  }
  const affix = currencyPrefix.exec(input) ?? currencySuffix.exec(input);
  const currency = affix ? normalizeCurrency(affix[1]) : null;
  if (affix) input = (input.slice(0, affix.index) + input.slice(affix.index + affix[0].length)).trim();
  if (!sign && input.startsWith("(") && input.endsWith(")")) {
    sign = "-";
    input = input.slice(1, -1).trim();
  }
  if (!sign && /^[+-]/u.test(input)) {
    sign = input[0];
    input = input.slice(1).trim();
  }
  const tr = format === "en" ? null : amountDigits(input, ",");
  const en = format === "tr" ? null : amountDigits(input, ".");
  // For example 1.234 could be 1234 or 1.234. The user can select the source format.
  if (tr !== null && en !== null && tr !== en) return null;
  const amount = tr ?? en;
  if (amount === null) return null;
  const literal = (sign === "-" ? "-" : "") + amount;
  return ISO_MONEY.test(literal) ? { value: new Decimal(literal).toFixed(4), currency } : null;
}

function directionSign(value: string): number {
  const key = /^[+-]$/u.test(value) ? value : normalizedWord(value);
  if (outgoingDirections.has(key)) return -1;
  if (incomingDirections.has(key)) return 1;
  return 0;
}

function currencyFromHeader(cell: StatementCell | undefined): string | null {
  const label = formatStatementCell(cell).trim();
  const grouped = /(?:\(|\[)\s*(TL|[A-Z]{3})\s*(?:\)|\])$/iu.exec(label);
  const trailing = /(?:\s+(TRY|YTL|TL|USD|EUR|GBP|CHF|JPY|CAD|AUD)|([₺€£$]))$/iu.exec(label);
  return normalizeCurrency(grouped?.[1] ?? trailing?.[1] ?? trailing?.[2] ?? "");
}

function parseRowAmount(read: (column: Column) => StatementCell | undefined, mapping: StatementColumnMapping, format: StatementNumberFormat) {
  if (mapping.amount !== null) {
    const amount = normalizeMoney(read("amount"), format);
    if (!amount) return null;
    const direction = formatStatementCell(read("direction")).trim();
    if (!direction) return amount;
    const sign = directionSign(direction);
    const decimal = new Decimal(amount.value);
    if (!sign || (decimal.isNegative() && sign > 0)) return null;
    return { ...amount, value: decimal.abs().times(sign).toFixed(4) };
  }
  const parseSide = (column: "debit" | "credit") => {
    const cell = read(column);
    return formatStatementCell(cell).trim() ? normalizeMoney(cell, format) : { value: "0.0000", currency: null };
  };
  const debit = parseSide("debit");
  const credit = parseSide("credit");
  if (!debit || !credit) return null;
  if (!new Decimal(debit.value).isZero() && !new Decimal(credit.value).isZero()) return null;
  return {
    value: new Decimal(credit.value).abs().minus(new Decimal(debit.value).abs()).toFixed(4),
    currency: debit.currency ?? credit.currency,
  };
}

export function parseStatementRows(
  table: StatementTable,
  mapping: StatementColumnMapping,
  options: StatementParseOptions,
): { rows: ParsedStatementRow[]; issues: StatementRowIssue[] } {
  const rows: ParsedStatementRow[] = [];
  const issues: StatementRowIssue[] = [];
  if (!Number.isInteger(mapping.headerRow) || mapping.headerRow < -1 || mapping.headerRow >= table.rows.length) {
    return { rows, issues: [{ line: 0, message: "Geçerli bir başlık satırı seçin." }] };
  }
  if (mapping.date === null || mapping.description === null || (mapping.amount === null && mapping.debit === null && mapping.credit === null)) {
    return { rows, issues: [{ line: 0, message: "Tarih, açıklama ve tutar sütunlarını eşleştirin." }] };
  }
  const usedColumns = columnNames
    .filter((key) => mapping.amount !== null ? key !== "debit" && key !== "credit" : key !== "direction")
    .map((key) => mapping[key])
    .filter((index): index is number => index !== null);
  if (new Set(usedColumns).size !== usedColumns.length || usedColumns.some((index) => !Number.isInteger(index) || index < 0 || index >= MAX_STATEMENT_SOURCE_COLUMNS)) {
    return { rows, issues: [{ line: 0, message: "Her alan için farklı ve geçerli bir sütun seçin." }] };
  }
  const header = table.rows[mapping.headerRow];
  const amountColumn = mapping.amount ?? mapping.debit ?? mapping.credit;
  const amountHeader = amountColumn === null ? undefined : header?.[amountColumn];
  const headerCurrency = currencyFromHeader(amountHeader);
  const foreignAmountHeader = /\b(?:doviz|yabanci para|foreign currency)\b/u.test(normalizedWord(formatStatementCell(amountHeader)));
  const defaultCurrency = normalizeCurrency(options.defaultCurrency);
  for (let index = mapping.headerRow + 1; index < table.rows.length; index += 1) {
    const row = table.rows[index];
    if (!usedColumns.some((column) => formatStatementCell(row[column]).trim())) continue;
    const line = index + 1;
    const read = (column: Column) => {
      const columnIndex = mapping[column];
      return columnIndex === null ? undefined : row[columnIndex];
    };
    const dateText = normalizedWord(formatStatementCell(read("date")));
    const description = formatStatementCell(read("description")).trim().replace(/\s+/gu, " ");
    if (headerAliases.date.includes(dateText) && headerAliases.description.includes(normalizedWord(description))) continue;
    const occurredOn = normalizeDate(read("date"));
    if (!occurredOn) {
      issues.push({ line, message: "İşlem tarihi okunamadı." });
      continue;
    }
    if (!description || description.length > MAX_STATEMENT_DESCRIPTION) {
      issues.push({ line, message: `Açıklama boş veya ${MAX_STATEMENT_DESCRIPTION} karakterden uzun.` });
      continue;
    }
    const amount = parseRowAmount(read, mapping, options.numberFormat ?? "auto");
    if (!amount || new Decimal(amount.value).isZero()) {
      issues.push({ line, message: "Tutar veya işlem yönü okunamadı. Sayı biçimini ve sütun eşlemesini kontrol edin." });
      continue;
    }
    const rowCurrency = formatStatementCell(read("currency")).trim();
    const explicitCurrency = rowCurrency ? normalizeCurrency(rowCurrency) : null;
    const indicatedCurrencies = [explicitCurrency, amount.currency, headerCurrency].filter((value) => value !== null);
    const currency = indicatedCurrencies[0] ?? defaultCurrency;
    const usesUnspecifiedForeignCurrency = foreignAmountHeader && indicatedCurrencies.length === 0 && currency === "TRY";
    if (!currency || (rowCurrency && !explicitCurrency) || new Set(indicatedCurrencies).size > 1 || usesUnspecifiedForeignCurrency) {
      issues.push({ line, message: "Para birimi okunamadı veya tutardaki para birimiyle uyuşmuyor." });
      continue;
    }
    const reference = formatStatementCell(read("reference")).trim();
    if (reference.length > MAX_STATEMENT_REFERENCE) {
      issues.push({ line, message: `İşlem referansı ${MAX_STATEMENT_REFERENCE} karakterden uzun.` });
      continue;
    }
    rows.push({
      line,
      occurredOn,
      description,
      amount: options.reverseSign ? new Decimal(amount.value).negated().toFixed(4) : amount.value,
      currency,
      ...(reference ? { reference } : {}),
    });
  }
  return { rows, issues };
}
