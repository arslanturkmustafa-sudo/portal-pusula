import readXlsxFile from "read-excel-file/browser";

import {
  MAX_STATEMENT_SOURCE_COLUMNS,
  MAX_STATEMENT_SOURCE_ROWS,
  type StatementTable,
} from "./statement-file";

const ZIP_END = 0x06054b50;
const ZIP_ENTRY = 0x02014b50;
const ZIP_LOCAL_ENTRY = 0x04034b50;
const MAX_ARCHIVE_ENTRIES = 200;
const MAX_WORKBOOK_XML_BYTES = 16 * 1024 * 1024;
const invalidWorkbook = "XLSX dosyası okunamadı. Dosyayı yeniden indirin veya CSV olarak kaydedin.";
const oversizedWorkbook = "XLSX çok büyük. Daha kısa bir tarih aralığı seçin veya dosyayı CSV olarak kaydedin.";

function findArchiveEnd(zip: DataView): number {
  for (let index = zip.byteLength - 22; index >= Math.max(0, zip.byteLength - 65_557); index -= 1) {
    if (zip.getUint32(index, true) === ZIP_END && index + 22 + zip.getUint16(index + 20, true) === zip.byteLength) {
      return index;
    }
  }
  throw new Error(invalidWorkbook);
}

async function checkSheetDimensions(bytes: ArrayBuffer, compression: number, declaredSize: number) {
  if (compression === 8 && typeof DecompressionStream === "undefined") {
    throw new Error("Tarayıcı XLSX biçimini okuyamıyor. Ekstreyi CSV olarak kaydedin.");
  }
  const compressed = new Blob([bytes]).stream();
  const contents = compression === 8 ? compressed.pipeThrough(new DecompressionStream("deflate-raw")) : compressed;
  const reader = contents.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let xml = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > declaredSize) {
        await reader.cancel();
        throw new Error(oversizedWorkbook);
      }
      xml += decoder.decode(value, { stream: true });
    }
    xml += decoder.decode();
  } finally {
    reader.releaseLock();
  }
  if (size !== declaredSize) throw new Error(invalidWorkbook);
  for (const match of xml.matchAll(/<(?:[\w.-]+:)?c(?=\s)[^>]*?\s+r\s*=\s*["']([A-Z]{1,3})([1-9]\d*)["'][^>]*>/gu)) {
    if (match[0].endsWith("/>")) continue;
    let column = 0;
    for (const letter of match[1]) column = column * 26 + letter.charCodeAt(0) - 64;
    if (column > MAX_STATEMENT_SOURCE_COLUMNS || Number(match[2]) > MAX_STATEMENT_SOURCE_ROWS) {
      throw new Error(oversizedWorkbook);
    }
  }
}

async function checkWorkbookArchive(bytes: ArrayBuffer) {
  const zip = new DataView(bytes);
  const end = findArchiveEnd(zip);
  const entries = zip.getUint16(end + 10, true);
  const directory = zip.getUint32(end + 16, true);
  if (entries > MAX_ARCHIVE_ENTRIES) throw new Error(oversizedWorkbook);
  if (zip.getUint32(end + 4, true) !== 0 || zip.getUint16(end + 8, true) !== entries || directory + zip.getUint32(end + 12, true) !== end) {
    throw new Error(invalidWorkbook);
  }

  const decoder = new TextDecoder();
  const names = new Set<string>();
  let expandedSize = 0;
  let offset = directory;
  for (let index = 0; index < entries; index += 1) {
    if (offset + 46 > end || zip.getUint32(offset, true) !== ZIP_ENTRY) throw new Error(invalidWorkbook);
    const flags = zip.getUint16(offset + 8, true);
    const compression = zip.getUint16(offset + 10, true);
    const packedSize = zip.getUint32(offset + 20, true);
    const fileSize = zip.getUint32(offset + 24, true);
    const nameLength = zip.getUint16(offset + 28, true);
    const local = zip.getUint32(offset + 42, true);
    const next = offset + 46 + nameLength + zip.getUint16(offset + 30, true) + zip.getUint16(offset + 32, true);
    if (next > end || (flags & 1) || (compression !== 0 && compression !== 8)
      || local + 30 > directory || zip.getUint32(local, true) !== ZIP_LOCAL_ENTRY
      || zip.getUint16(local + 8, true) !== compression) {
      throw new Error(invalidWorkbook);
    }
    const data = local + 30 + zip.getUint16(local + 26, true) + zip.getUint16(local + 28, true);
    if (data + packedSize > directory || (compression === 0 && packedSize !== fileSize)) throw new Error(invalidWorkbook);
    const name = decoder.decode(new Uint8Array(bytes, offset + 46, nameLength));
    if (names.has(name)) throw new Error(invalidWorkbook);
    names.add(name);
    expandedSize += fileSize;
    if (expandedSize > MAX_WORKBOOK_XML_BYTES) throw new Error(oversizedWorkbook);
    if (name.startsWith("xl/worksheets/") && name.endsWith(".xml")) {
      await checkSheetDimensions(bytes.slice(data, data + packedSize), compression, fileSize);
    }
    offset = next;
  }
  if (offset !== end || !names.has("xl/workbook.xml")) throw new Error(invalidWorkbook);
}

export async function readStatementWorkbook(bytes: ArrayBuffer): Promise<StatementTable[]> {
  await checkWorkbookArchive(bytes);
  let sheets;
  try {
    sheets = await readXlsxFile(bytes, { parseNumber: (value) => ({ decimal: value }) });
  } catch {
    throw new Error(invalidWorkbook);
  }
  if (sheets.some(({ data }) => data.length > MAX_STATEMENT_SOURCE_ROWS
    || data.some((row) => row.length > MAX_STATEMENT_SOURCE_COLUMNS))) {
    throw new Error(oversizedWorkbook);
  }
  return sheets.map(({ sheet, data }) => ({ name: sheet, rows: data }));
}
