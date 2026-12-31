import {
  MAX_STATEMENT_FILE_BYTES,
  MAX_STATEMENT_SOURCE_COLUMNS,
  MAX_STATEMENT_SOURCE_ROWS,
  suggestStatementColumns,
  type StatementTable,
} from "./statement-file";

const MAX_PDF_PAGES = 32;
const MAX_PDF_TEXT_ITEMS = 60_000;
const MAX_PDF_TEXT_LENGTH = 500_000;
const PDF_TIMEOUT_MS = 25_000;
const LINE_VARIATION = 2;
const CELL_GAP = 7;
const unsupportedLayout = "PDF dosyasındaki hareket tablosu güvenle okunamadı. Varsa bankanın XLSX veya CSV dosyasını seçin.";
const dateStart = /^(?:\d{1,2}([./-])\d{1,2}\1\d{2,4}|\d{4}-\d{1,2}-\d{1,2})(?=\s|$)/u;
const amountText = /^(?=.*\d)(?:[A-Z]{2,3}\s+)?[\d\s+−().,\-₺€$£]+(?:\s*[A-Z]{2,3})?$/u;
const currencyLabel = /^\(?\s*(?:TL|TRY|USD|EUR|GBP|CHF|JPY|CAD|AUD)\s*\)?$/iu;
const summaryLabel = /^(?:(?:ara |genel )?toplam(?:\s|$)|(?:önceki |geçen |bir önceki )?dönem (?:borcu|bakiyesi)(?:\s|$)|(?:açılış|kapanış|devreden) bakiyesi(?:\s|$))/iu;

export type PdfStatementText = { text: string; left: number; right: number; baseline: number };

class StatementPdfError extends Error {}

function pdfLines(page: PdfStatementText[]) {
  const lines: PdfStatementText[][] = [];
  const ordered = [...page].sort((a, b) => b.baseline - a.baseline || a.left - b.left);
  for (const part of ordered) {
    const line = lines.at(-1);
    if (line && Math.abs(line[0].baseline - part.baseline) <= LINE_VARIATION) line.push(part);
    else lines.push([part]);
  }
  return lines.map((line) => line.sort((a, b) => a.left - b.left));
}

function pdfCells(line: PdfStatementText[]) {
  const cells: PdfStatementText[] = [];
  for (const part of line) {
    const previous = cells.at(-1);
    const gap = previous ? part.left - previous.right : Infinity;
    if (previous && gap <= CELL_GAP) {
      previous.text += (gap > 1 ? " " : "") + part.text;
      previous.right = Math.max(previous.right, part.right);
    } else {
      cells.push({ ...part });
    }
  }
  return cells.map((cell) => ({ ...cell, text: cell.text.trim() }));
}

function pdfHeader(line: PdfStatementText[], next: PdfStatementText[] | undefined) {
  const cells = pdfCells(line);
  if (cells.length > MAX_STATEMENT_SOURCE_COLUMNS) throw new StatementPdfError(unsupportedLayout);
  const positions = cells.map((cell) => cell.left);
  const labels = cells.map((cell) => {
    const suffix = next?.find((part) => Math.abs(part.left - cell.left) <= CELL_GAP
      && cell.baseline - part.baseline <= 16 && currencyLabel.test(part.text.trim()));
    const currency = suffix?.text.trim();
    return currency && !cell.text.includes(currency) ? `${cell.text} ${currency}` : cell.text;
  });
  const mapping = suggestStatementColumns({ name: "PDF", rows: [labels] });
  const { date, description, amount, debit, credit } = mapping;
  if (date === null || description === null || (amount === null && debit === null && credit === null)) return null;
  return { labels, positions, date, description, amounts: [amount, debit, credit].filter((column) => column !== null) };
}

function pdfRow(line: PdfStatementText[], positions: number[]) {
  const cells: (string | null)[] = positions.map(() => null);
  const starts = positions.map((position, index) => index === 0
    ? position - 15
    : position - Math.min(12, (position - positions[index - 1]) / 3));
  for (const part of pdfCells(line)) {
    // Amounts often align with the right edge while descriptions and dates start at the left edge.
    const position = amountText.test(part.text) && !dateStart.test(part.text) ? part.right : part.left;
    const column = starts.findLastIndex((start) => position >= start);
    if (column >= 0) cells[column] = cells[column] ? cells[column] + " " + part.text : part.text;
  }
  return cells;
}

export function tableFromPdfText(pages: PdfStatementText[][]): StatementTable {
  const table: StatementTable = { name: "PDF Ekstresi", rows: [] };
  for (const page of pages) {
    if (page.length === 0) {
      throw new StatementPdfError("PDF sayfalarından birinde seçilebilir metin yok. Varsa bankanın XLSX veya CSV dosyasını seçin.");
    }
    const lines = pdfLines(page);
    let header: ReturnType<typeof pdfHeader> = null;
    for (const [index, line] of lines.entries()) {
      const candidate = pdfHeader(line, lines[index + 1]);
      if (candidate) {
        if (table.rows.length === 0) table.rows.push(candidate.labels);
        if (candidate.labels.length !== table.rows[0].length
          || !candidate.labels.every((label, column) => label === table.rows[0][column])) {
          throw new StatementPdfError(unsupportedLayout);
        }
        header = candidate;
        continue;
      }
      if (!header) {
        const cells = pdfCells(line);
        if (cells.length >= 3 && dateStart.test(cells[0].text) && cells.slice(1).some((cell) => amountText.test(cell.text))) {
          throw new StatementPdfError(unsupportedLayout);
        }
        continue;
      }

      const cells = pdfRow(line, header.positions);
      const date = cells[header.date] ?? "";
      const description = cells[header.description] ?? "";
      const hasAmount = header.amounts.some((column) => amountText.test(cells[column] ?? ""));
      if (dateStart.test(date) || (description && hasAmount && !summaryLabel.test(date || description))) {
        if (table.rows.length >= MAX_STATEMENT_SOURCE_ROWS) {
          throw new StatementPdfError("PDF dosyasında desteklenenden fazla satır var. Daha kısa bir tarih aralığı seçin.");
        }
        table.rows.push(cells);
      }
    }
  }
  if (table.rows.length <= 1) throw new StatementPdfError(unsupportedLayout);
  return table;
}

async function documentTable(loadingTask: import("pdfjs-dist").PDFDocumentLoadingTask) {
  const document = await loadingTask.promise;
  if (document.numPages > MAX_PDF_PAGES) {
    throw new StatementPdfError(`PDF ekstresi en fazla ${MAX_PDF_PAGES} sayfa olabilir. Daha kısa bir tarih aralığı seçin.`);
  }
  const pages: PdfStatementText[][] = [];
  let itemCount = 0;
  let textLength = 0;
  for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber += 1) {
    const page = await document.getPage(pageNumber);
    const reader = page.streamTextContent().getReader();
    const items: PdfStatementText[] = [];
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        for (const item of value.items) {
          itemCount += 1;
          if ("str" in item) {
            textLength += item.str.length;
            const [, , , , left, baseline] = item.transform;
            if (item.str.trim() && Number.isFinite(left) && Number.isFinite(baseline) && Number.isFinite(item.width)) {
              items.push({ text: item.str, left, right: left + item.width, baseline });
            }
          }
          if (itemCount > MAX_PDF_TEXT_ITEMS || textLength > MAX_PDF_TEXT_LENGTH) {
            throw new StatementPdfError("PDF dosyasındaki metin sınırı aşıldı. Daha kısa bir tarih aralığı seçin.");
          }
        }
      }
    } finally {
      reader.releaseLock();
    }
    pages.push(items);
  }
  return tableFromPdfText(pages);
}

export async function readStatementPdf(bytes: ArrayBuffer): Promise<StatementTable[]> {
  if (bytes.byteLength > MAX_STATEMENT_FILE_BYTES) {
    throw new StatementPdfError("Ekstre dosyası en fazla 5 MB olabilir.");
  }
  const signature = new TextDecoder().decode(bytes.slice(0, 8));
  if (!/^%PDF-\d\.\d/u.test(signature)) throw new StatementPdfError("Geçerli bir PDF dosyası seçin.");

  let port: Worker | undefined;
  let worker: import("pdfjs-dist").PDFWorker | undefined;
  let loadingTask: import("pdfjs-dist").PDFDocumentLoadingTask | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const pdf = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const workerUrl = new URL("pdfjs-dist/legacy/build/pdf.worker.min.mjs", import.meta.url);
    port = new Worker(workerUrl, { type: "module" });
    const workerFailure = new Promise<never>((_, reject) => {
      port?.addEventListener("error", () => reject(new StatementPdfError("Tarayıcıda PDF okuyucu başlatılamadı.")), { once: true });
      timeout = setTimeout(
        () => reject(new StatementPdfError("PDF dosyasını okuma süresi aşıldı. Daha kısa bir tarih aralığı seçin.")),
        PDF_TIMEOUT_MS,
      );
    });
    worker = pdf.PDFWorker.create({ port, verbosity: 0 });
    loadingTask = pdf.getDocument({
      data: new Uint8Array(bytes),
      worker,
      verbosity: 0,
      useWorkerFetch: false,
      useWasm: false,
      disableFontFace: true,
      disableWorkerRendering: true,
      stopAtErrors: true,
    });
    return [await Promise.race([documentTable(loadingTask), workerFailure])];
  } catch (error) {
    if (error instanceof StatementPdfError) throw error;
    if (error instanceof Error && error.name === "PasswordException") {
      throw new StatementPdfError("Şifreli PDF okunamadı. Varsa bankanın şifresiz dosyasını seçin.");
    }
    throw new StatementPdfError("PDF dosyası okunamadı. Bankadan yeniden indirmeyi veya XLSX ya da CSV yüklemeyi deneyin.");
  } finally {
    clearTimeout(timeout);
    void loadingTask?.destroy().catch(() => {});
    worker?.destroy();
    port?.terminate();
  }
}
