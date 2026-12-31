// @vitest-environment node

import { Buffer } from "node:buffer";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { buildPersonalCalendarIcs, type PersonalCalendarVisit } from "./personal-calendar";

const workspace = { code: "default", displayName: "Mühendis Kafası" };
const generatedAt = new Date("2026-11-14T05:00:00.000Z");
const visit: PersonalCalendarVisit = {
  createdAtUtc: "2026-11-01 10:00:00.000000",
  customerName: "Atlas Makina",
  durationMinutes: 45,
  locationLabel: "Merkez, Kat 2",
  resolutionStatus: "planned",
  startsAtUtc: "2026-11-14 07:30:00.000000",
  updatedAtUtc: "2026-11-13 12:00:00.000000",
  visitId: "30000000-0000-4000-8000-000000000001",
};

describe("personal visit calendar", () => {
  it("exports the stored 10:30 Istanbul visit as UTC with two advance display alarms", () => {
    const output = buildPersonalCalendarIcs([visit], workspace, generatedAt);
    expect(output).toContain("DTSTART:20261114T073000Z\r\n");
    expect(output).toContain("DTEND:20261114T081500Z\r\n");
    expect(output).toContain("DTSTAMP:20261114T050000Z\r\n");
    expect(output).toContain("LAST-MODIFIED:20261113T120000Z\r\n");
    expect(output).toContain("TRIGGER:-PT60M\r\nACTION:DISPLAY\r\n");
    expect(output).toContain("TRIGGER:-PT15M\r\nACTION:DISPLAY\r\n");
    expect(output.match(/BEGIN:VALARM/gu)).toHaveLength(2);
    expect(output).toContain("CLASS:PRIVATE\r\n");
    expect(output).not.toContain("VALUE=DATE");
  });

  it("omits unknown times and visits which are completed or cancelled", () => {
    const output = buildPersonalCalendarIcs([
      { ...visit, startsAtUtc: null }, { ...visit, durationMinutes: null },
      { ...visit, resolutionStatus: "completed" },
      { ...visit, resolutionStatus: "cancelled_by_agreement" },
      { ...visit, resolutionStatus: "makeup_pending" },
    ], workspace, generatedAt);
    expect(output.match(/BEGIN:VEVENT/gu)).toHaveLength(1);
  });

  it("keeps visit identity stable within one workspace and revisions increase after a change", () => {
    const original = buildPersonalCalendarIcs([visit], workspace, generatedAt);
    const changed = buildPersonalCalendarIcs([
      { ...visit, startsAtUtc: "2026-11-14T08:30:00Z", updatedAtUtc: "2026-11-14T04:00:00Z" },
    ], workspace, generatedAt);
    const other = buildPersonalCalendarIcs([visit], { ...workspace, code: "other" }, generatedAt);
    const unfold = (text: string) => text.replaceAll("\r\n ", "");
    expect(unfold(original).match(/^UID:(.+)$/mu)?.[1]).toBe(unfold(changed).match(/^UID:(.+)$/mu)?.[1]);
    expect(unfold(original).match(/^UID:(.+)$/mu)?.[1]).not.toBe(unfold(other).match(/^UID:(.+)$/mu)?.[1]);
    expect(Number(changed.match(/SEQUENCE:(\d+)/u)?.[1])).toBeGreaterThan(Number(original.match(/SEQUENCE:(\d+)/u)?.[1]));
  });

  it("escapes line injection and folds UTF-8 calendar lines at the protocol limit", () => {
    const output = buildPersonalCalendarIcs([
      { ...visit, customerName: `Öncü, Üretim; ${"Şirket ".repeat(25)}\r\nBEGIN:VEVENT`, locationLabel: "Kat; 2\\Ofis" },
    ], workspace, generatedAt);
    expect(output.match(/\r\nBEGIN:VEVENT\r\n/gu)).toHaveLength(1);
    expect(output).toContain("LOCATION:Kat\\; 2\\\\Ofis");
    expect(output.replaceAll("\r\n ", "")).toContain("\\nBEGIN:VEVENT ziyareti");
    for (const line of output.split("\r\n").filter(Boolean)) {
      expect(Buffer.byteLength(line, "utf8")).toBeLessThanOrEqual(75);
    }
  });

  it("fails closed on invalid persisted dates and invalid workspace identities", () => {
    expect(() => buildPersonalCalendarIcs([{ ...visit, startsAtUtc: "2026-02-30 07:30:00" }], workspace)).toThrow();
    expect(() => buildPersonalCalendarIcs([{ ...visit, startsAtUtc: "2026-11-14T07:30:00" }], workspace)).toThrow();
    expect(() => buildPersonalCalendarIcs([visit], { ...workspace, code: "bad\r\nUID:injected" })).toThrow();
  });
});
