import "server-only";

import { Buffer } from "node:buffer";

import type { DailyAgenda } from "./service";
import { renderCustomerCalendar } from "./customer-calendar-template";

function escapeIcsText(value: string): string {
  return value
    .replaceAll("\\", "\\\\")
    .replace(/\r\n|\r|\n/gu, "\\n")
    .replaceAll(";", "\\;")
    .replaceAll(",", "\\,");
}

function foldIcsLine(line: string): string {
  const folded: string[] = [];
  let current = "";
  let limit = 75;
  for (const character of line) {
    if (
      current.length > 0 &&
      Buffer.byteLength(current + character, "utf8") > limit
    ) {
      folded.push(current);
      current = character;
      limit = 74;
    } else {
      current += character;
    }
  }
  folded.push(current);
  return folded.join("\r\n ");
}

function compactDate(value: string): string {
  return value.replaceAll("-", "");
}

function dateAtNoonUtc(value: string): Date {
  const [year, month, day] = value.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day, 12));
}

function nextDate(value: string): string | null {
  if (value === "9999-12-31") return null;
  const date = dateAtNoonUtc(value);
  date.setUTCDate(date.getUTCDate() + 1);
  return date.toISOString().slice(0, 10);
}

function compactUtcDateTime(value: Date): string {
  return value.toISOString().slice(0, 19).replace(/[-:]/gu, "") + "Z";
}

function customerNameForAgenda(
  agenda: DailyAgenda,
  customerId: string,
): string {
  if (agenda.items.some((item) => item.customerId !== customerId)) {
    throw new Error("Calendar customer scope is invalid.");
  }
  return (
    agenda.items[0]?.customerName ??
    agenda.customers.find((customer) => customer.id === customerId)?.name ??
    "Seçili müşteri"
  );
}

export function scopeDailyAgendaForCustomerExport(
  agenda: DailyAgenda,
  customerId: string,
  locationLabel?: string,
): DailyAgenda {
  customerNameForAgenda(agenda, customerId);
  return {
    ...agenda,
    items:
      locationLabel === undefined
        ? agenda.items
        : agenda.items.filter((item) => item.locationLabel === locationLabel),
    tasks: [],
  };
}

function shareableVisits(agenda: DailyAgenda): readonly DailyAgenda["items"][number][] {
  return agenda.items.filter(
    (visit) =>
      visit.resolutionStatus === "planned" ||
      visit.resolutionStatus === "makeup_pending",
  );
}

function shareableVisitStatus(
  status: DailyAgenda["items"][number]["resolutionStatus"],
): string {
  return status === "makeup_pending" ? "Telafi ziyareti" : "Planlanan müşteri ziyareti";
}

export function buildDailyAgendaIcs(
  agenda: DailyAgenda,
  customerId: string,
  generatedAt = new Date(),
): string {
  const customerName = customerNameForAgenda(agenda, customerId);
  const stamp = compactUtcDateTime(generatedAt);
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Portal Pusula//Musteri Takvimi//TR",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    `X-WR-CALNAME:${escapeIcsText(`${customerName} · Portal Pusula`)}`,
  ];

  for (const visit of shareableVisits(agenda)) {
    lines.push("BEGIN:VEVENT", `UID:visit-${visit.visitId}@portal-pusula`, `DTSTAMP:${stamp}`);
    lines.push(`DTSTART;VALUE=DATE:${compactDate(visit.committedOn)}`);
    const exclusiveEnd = nextDate(visit.committedOn);
    if (exclusiveEnd !== null) {
      lines.push(`DTEND;VALUE=DATE:${compactDate(exclusiveEnd)}`);
    }
    lines.push(
      `SUMMARY:${escapeIcsText(`${visit.customerName} ziyareti`)}`,
      `DESCRIPTION:${escapeIcsText(shareableVisitStatus(visit.resolutionStatus))}`,
    );
    if (visit.locationLabel !== null) {
      lines.push(`LOCATION:${escapeIcsText(visit.locationLabel)}`);
    }
    lines.push("END:VEVENT");
  }

  lines.push("END:VCALENDAR");
  return `${lines.map(foldIcsLine).join("\r\n")}\r\n`;
}

export function buildDailyAgendaPrintHtml(
  agenda: DailyAgenda,
  customerId: string,
): string {
  const customerName = customerNameForAgenda(agenda, customerId);
  return renderCustomerCalendar({
    customerName,
    range: agenda.range,
    view: agenda.view,
    visits: shareableVisits(agenda).map((visit) => ({
      date: visit.committedOn,
      location: visit.locationLabel,
      status: shareableVisitStatus(visit.resolutionStatus),
      id: visit.visitId,
    })),
  });
}
