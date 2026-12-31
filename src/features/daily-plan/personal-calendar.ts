import "server-only";

import { Buffer } from "node:buffer";

import { WORKSPACE_CODE_PATTERN, type WorkspaceIdentity } from "@/platform/workspaces/identity";

export type PersonalCalendarVisit = Readonly<{
  createdAtUtc: string;
  customerName: string;
  durationMinutes: number | null;
  locationLabel: string | null;
  resolutionStatus: "planned" | "makeup_pending" | "completed" | "cancelled_by_agreement";
  startsAtUtc: string | null;
  updatedAtUtc: string;
  visitId: string;
}>;

function escapeText(value: string): string {
  return value.replaceAll("\\", "\\\\").replace(/\r\n|\r|\n/gu, "\\n")
    .replaceAll(";", "\\;").replaceAll(",", "\\,");
}

function foldLine(line: string): string {
  const result: string[] = [];
  let current = "";
  let limit = 75;
  for (const character of line) {
    if (Buffer.byteLength(current + character, "utf8") > limit) {
      result.push(current);
      current = character;
      limit = 74;
    } else current += character;
  }
  result.push(current);
  return result.join("\r\n ");
}

function utcInstant(value: string): Date {
  const match = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?(Z)?$/u.exec(value);
  if (!match || (value.includes("T") && !match[8])) throw new Error("Invalid personal calendar time.");
  const [, year, month, day, hour, minute, second, fraction] = match;
  const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day),
    Number(hour), Number(minute), Number(second), Number((fraction ?? "").padEnd(3, "0").slice(0, 3))));
  if (Number(year) < 1000 || date.getUTCFullYear() !== Number(year) ||
    date.getUTCMonth() !== Number(month) - 1 || date.getUTCDate() !== Number(day) ||
    date.getUTCHours() !== Number(hour) || date.getUTCMinutes() !== Number(minute) ||
    date.getUTCSeconds() !== Number(second)) throw new Error("Invalid personal calendar time.");
  return date;
}

function compactUtc(value: Date): string {
  if (!Number.isFinite(value.getTime()) || value.getUTCFullYear() < 1000 || value.getUTCFullYear() > 9999) {
    throw new Error("Invalid personal calendar time.");
  }
  return value.toISOString().slice(0, 19).replace(/[-:]/gu, "") + "Z";
}

export function buildPersonalCalendarIcs(
  visits: readonly PersonalCalendarVisit[],
  workspace: WorkspaceIdentity,
  generatedAt = new Date(),
): string {
  if (!WORKSPACE_CODE_PATTERN.test(workspace.code)) throw new Error("Invalid personal calendar workspace.");
  const stamp = compactUtc(generatedAt);
  const lines = [
    "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Portal Pusula//Kisisel Hatirlatmalar//TR",
    "CALSCALE:GREGORIAN", "METHOD:PUBLISH",
    `X-WR-CALNAME:${escapeText(`${workspace.displayName} · Kişisel ziyaretler`)}`,
    "X-WR-TIMEZONE:Europe/Istanbul",
  ];
  for (const visit of visits) {
    if ((visit.resolutionStatus !== "planned" && visit.resolutionStatus !== "makeup_pending") ||
      visit.startsAtUtc === null || visit.durationMinutes === null) continue;
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(visit.visitId) || !Number.isInteger(visit.durationMinutes) ||
      visit.durationMinutes < 15 || visit.durationMinutes > 720) throw new Error("Invalid personal calendar visit.");
    const start = utcInstant(visit.startsAtUtc);
    const created = utcInstant(visit.createdAtUtc);
    const modified = utcInstant(visit.updatedAtUtc);
    if (modified < created) throw new Error("Invalid personal calendar revision.");
    // Persisted update seconds provide a stable, increasing revision without a schema change.
    const sequence = Math.max(0, Math.min(2_147_483_647,
      Math.floor((modified.getTime() - Date.UTC(2020, 0, 1)) / 1000)));
    const title = `${visit.customerName} ziyareti`;
    lines.push(
      "BEGIN:VEVENT",
      `UID:visit-${workspace.code}-${visit.visitId}@portal.muhendiskafasi.com.tr`,
      `DTSTAMP:${stamp}`, `CREATED:${compactUtc(created)}`, `LAST-MODIFIED:${compactUtc(modified)}`,
      `SEQUENCE:${sequence}`, `DTSTART:${compactUtc(start)}`,
      `DTEND:${compactUtc(new Date(start.getTime() + visit.durationMinutes * 60_000))}`,
      `SUMMARY:${escapeText(title)}`, "CLASS:PRIVATE", "STATUS:CONFIRMED", "TRANSP:OPAQUE",
      `DESCRIPTION:${escapeText("Kişisel ziyaret hatırlatması. Program değişirse telefon takvimindeki kaydı güncelleyin.")}`,
    );
    if (visit.locationLabel !== null) lines.push(`LOCATION:${escapeText(visit.locationLabel)}`);
    for (const leadMinutes of [60, 15]) {
      lines.push("BEGIN:VALARM", `TRIGGER:-PT${leadMinutes}M`, "ACTION:DISPLAY",
        `DESCRIPTION:${escapeText(title)}`, "END:VALARM");
    }
    lines.push("END:VEVENT");
  }
  lines.push("END:VCALENDAR");
  return `${lines.map(foldLine).join("\r\n")}\r\n`;
}
