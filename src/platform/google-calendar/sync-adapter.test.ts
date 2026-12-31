// @vitest-environment node
import type { Pool } from "mysql2/promise";
import { describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { createGoogleCalendarSyncOutboxAdapter, deterministicCalendarEventId, GOOGLE_CALENDAR_MANAGED_MARKER,
  GoogleCalendarSyncError, planGoogleCalendarSync, portalCalendarVisitUid } from "./sync-adapter";
import { GOOGLE_CALENDAR_SYNC_EVENT_TYPE, type GoogleCalendarSyncPayload } from "./sync-outbox";
import { calendarSourceSnapshot, type CalendarSourceSnapshot, type CalendarSourceVisit } from "./sync-repository";
import type { GoogleCalendarClient, GoogleCalendarEnvironment, GoogleCalendarEvent } from "./types";

const visitId = "10000000-0000-4000-8000-000000000001";
const otherId = "20000000-0000-4000-8000-000000000002";
const configurationId = "a".repeat(64);
const environment = { enabled: true, configurationId, calendarId: "synthetic@group.calendar.google.com",
  serviceAccountEmail: "synthetic@fixture.iam.gserviceaccount.com", privateKey: "synthetic-fixture-not-a-key" } as const satisfies GoogleCalendarEnvironment;
const visit: CalendarSourceVisit = { visitId, customerName: "Synthetic customer", locationLabel: "Synthetic office",
  startsAtUtc: "2026-11-19T07:00:00.000Z", durationMinutes: 60, resolutionStatus: "planned", sourceActive: true, revision: "revision-1" };

function payload(snapshot: CalendarSourceSnapshot): GoogleCalendarSyncPayload {
  return { workspaceCode: "default", configurationId, sourceHash: snapshot.sourceHash, sourceCount: snapshot.visits.length, hourBucket: 498000 };
}
function legacy(id = "manual1", sourceId = visitId): GoogleCalendarEvent {
  return { id, etag: `etag-${id}`, iCalUID: portalCalendarVisitUid(sourceId), status: "confirmed",
    summary: "Original imported title", start: { dateTime: "2026-11-19T10:00:00+03:00" }, end: { dateTime: "2026-11-19T11:00:00+03:00" } };
}
function managed(source: CalendarSourceVisit = visit, id = "managed1"): GoogleCalendarEvent {
  return { ...legacy(id, source.visitId), extendedProperties: { private: {
    portalPusulaManaged: GOOGLE_CALENDAR_MANAGED_MARKER, portalWorkspace: "default", portalVisitId: source.visitId,
    portalVisitUid: portalCalendarVisitUid(source.visitId), portalConfigurationId: "old-key-fingerprint", preservedPrivateField: "keep" } } };
}
function harness(initial: CalendarSourceSnapshot, events: readonly GoogleCalendarEvent[] = []) {
  let snapshot = initial;
  const stored = new Map(events.map((event) => [event.id, event]));
  const tombstones = new Set<string>();
  const client: GoogleCalendarClient = {
    listEvents: vi.fn(async () => [...stored.values()]),
    insertEvent: vi.fn(async (id, body) => {
      if (stored.has(id) || tombstones.has(id)) throw new Error("conflict");
      const result = { ...body, id, etag: `etag-${id}-1`, iCalUID: `${id}@google.com` }; stored.set(id, result); return result;
    }),
    updateEvent: vi.fn(async (id, body, etag) => {
      if (stored.get(id)?.etag !== etag) throw new Error("precondition");
      const result = { ...stored.get(id)!, ...body, etag: `${etag}-next` }; stored.set(id, result); return result;
    }),
    deleteEvent: vi.fn(async (id, etag) => {
      if (stored.get(id)?.etag !== etag) throw new Error("precondition");
      stored.delete(id); tombstones.add(id);
    }),
  };
  const readSnapshot = vi.fn(async () => snapshot);
  const recordVerified = vi.fn(async () => undefined);
  const adapter = createGoogleCalendarSyncOutboxAdapter({ pool: {} as Pool, getEnvironment: () => environment,
    primaryPoolMatches: () => true, readSnapshot, createClient: () => client, recordVerified });
  const deliver = (p = payload(snapshot), signal?: AbortSignal) => adapter.deliver({ eventType: GOOGLE_CALENDAR_SYNC_EVENT_TYPE,
    schemaVersion: 1, idempotencyKey: "synthetic-sync", payload: p }, signal);
  return { client, stored, tombstones, readSnapshot, recordVerified, deliver, adapter, setSnapshot: (next: CalendarSourceSnapshot) => { snapshot = next; } };
}

describe("Google Calendar source reconciliation", () => {
  it("identifies duplicate and recurring managed-event guards with safe diagnostic codes", () => {
    const source = calendarSourceSnapshot([visit]);
    expect(() => planGoogleCalendarSync(source, [legacy("same"), legacy("same")], payload(source)))
      .toThrowError(expect.objectContaining({ code: "duplicate_event" }));
    expect(() => planGoogleCalendarSync(source, [legacy("first"), legacy("second")], payload(source)))
      .toThrowError(expect.objectContaining({ code: "duplicate_visit" }));
    expect(() => planGoogleCalendarSync(source, [{ ...managed(), recurringEventId: "private-recurring-id" }], payload(source)))
      .toThrowError(expect.objectContaining({ code: "managed_event_recurring" }));
    expect(new GoogleCalendarSyncError("duplicate_visit").message).toBe("Google Calendar synchronization failed safely.");
  });

  it("adopts the exact legacy iCalUID without inserting a duplicate and preserves unrelated private metadata", async () => {
    const test = harness(calendarSourceSnapshot([visit]), [{ ...legacy(), extendedProperties: { private: { userField: "keep" } } }]);
    await test.deliver();
    expect(test.client.insertEvent).not.toHaveBeenCalled(); expect(test.client.updateEvent).toHaveBeenCalledOnce();
    const event = test.stored.get("manual1")!;
    expect(event.extendedProperties?.private).toMatchObject({ portalPusulaManaged: GOOGLE_CALENDAR_MANAGED_MARKER,
      portalVisitUid: portalCalendarVisitUid(visitId), userField: "keep" });
    expect(event.reminders).toEqual({ useDefault: false, overrides: [{ method: "popup", minutes: 60 }, { method: "popup", minutes: 15 }] });
    // Event reminders are the authenticated service account's API context;
    // this engine neither writes nor proves the owner's CalendarList defaults.
    expect(Object.keys(test.client).sort()).toEqual(["deleteEvent", "insertEvent", "listEvents", "updateEvent"]);
    await test.deliver(); expect(test.client.updateEvent).toHaveBeenCalledOnce();
  });
  it("creates a retry-stable hexadecimal ID without also submitting iCalUID", async () => {
    const source = calendarSourceSnapshot([visit]); const test = harness(source);
    await test.deliver();
    const [id, body] = vi.mocked(test.client.insertEvent).mock.calls[0];
    expect(id).toMatch(/^[0-9a-f]{64}$/u); expect(id).toBe(deterministicCalendarEventId(payload(source), visitId));
    expect(body).not.toHaveProperty("iCalUID"); expect(body.extendedProperties.private.portalVisitUid).toBe(portalCalendarVisitUid(visitId));
    expect(body).toMatchObject({ visibility: "private", status: "confirmed", transparency: "opaque" });
  });
  it.each(["status", "transparency", "both"] as const)("does not patch an unchanged event when Google omits default %s", omitted => {
    const source = calendarSourceSnapshot([visit]);
    const initial = planGoogleCalendarSync(source, [], payload(source))[0];
    if (initial.kind !== "insert") throw new Error("Expected synthetic insertion plan.");
    const event = { ...initial.body, id: initial.id, etag: "synthetic-etag" } as GoogleCalendarEvent;
    const compact = { ...event };
    if (omitted !== "transparency") delete compact.status;
    if (omitted !== "status") delete compact.transparency;
    expect(planGoogleCalendarSync(source, [compact], payload(source))).toEqual([]);
  });
  it("keeps private visibility, explicit non-default values and reminder mode strict", () => {
    const source = calendarSourceSnapshot([visit]);
    const initial = planGoogleCalendarSync(source, [], payload(source))[0];
    if (initial.kind !== "insert") throw new Error("Expected synthetic insertion plan.");
    const matching = { ...initial.body, id: initial.id, etag: "synthetic-etag" };
    const missingVisibility = { ...matching } as GoogleCalendarEvent;
    const compactVisibility = { ...missingVisibility }; delete compactVisibility.visibility;
    for (const event of [compactVisibility, { ...matching, visibility: "public" }, { ...matching, status: "tentative" },
      { ...matching, transparency: "transparent" }, { ...matching, reminders: { ...matching.reminders, useDefault: true } },
      { ...matching, reminders: { overrides: matching.reminders.overrides } }]) {
      expect(planGoogleCalendarSync(source, [event], payload(source))).toMatchObject([{ kind: "update" }]);
    }
  });
  it("continues past an already updated prefix after a deadline and reaches cancellation with omitted defaults", async () => {
    const thirdId = "30000000-0000-4000-8000-000000000003";
    const cancelledId = "40000000-0000-4000-8000-000000000004";
    const second = { ...visit, visitId: otherId };
    const third = { ...visit, visitId: thirdId };
    const cancelled = { ...visit, visitId: cancelledId, resolutionStatus: "cancelled_by_agreement" as const };
    const source = calendarSourceSnapshot([visit, second, third, cancelled]);
    const test = harness(source, [managed(visit, "first1"), managed(second, "second1"), managed(third, "third1"), managed(cancelled, "cancelled1")]);
    vi.mocked(test.client.listEvents).mockImplementation(async () => [...test.stored.values()].map(event => {
      const compact = { ...event }; delete compact.status; delete compact.transparency; return compact;
    }));
    const controller = new AbortController();
    const update = vi.mocked(test.client.updateEvent).getMockImplementation()!;
    vi.mocked(test.client.updateEvent).mockImplementationOnce(async (id, body, etag, signal) => {
      const result = await update(id, body, etag, signal); controller.abort(); return result;
    });
    await expect(test.deliver(payload(source), controller.signal)).rejects.toThrow("failed safely");
    expect(test.client.updateEvent).toHaveBeenCalledOnce();
    expect(test.client.deleteEvent).not.toHaveBeenCalled();
    await test.deliver();
    expect(vi.mocked(test.client.updateEvent).mock.calls.map(([id]) => id)).toEqual(["first1", "second1", "third1"]);
    expect(test.client.deleteEvent).toHaveBeenCalledExactlyOnceWith("cancelled1", "etag-cancelled1", undefined);
    expect(test.client.insertEvent).not.toHaveBeenCalled();
    await test.deliver();
    expect(test.client.updateEvent).toHaveBeenCalledTimes(3);
    expect(test.client.deleteEvent).toHaveBeenCalledOnce();
  });
  it("recovers after a lost insertion response without duplicating the remote event", async () => {
    const test = harness(calendarSourceSnapshot([visit]));
    vi.mocked(test.client.insertEvent).mockImplementation(async (id, body) => {
      test.stored.set(id, { ...body, id, etag: "after-lost-response", iCalUID: `${id}@google.com` }); throw new Error("response lost");
    });
    await expect(test.deliver()).rejects.toThrow("failed safely");
    await test.deliver();
    expect(test.stored.size).toBe(1); expect(test.client.insertEvent).toHaveBeenCalledOnce();
  });
  it("reschedules the existing managed event without changing its ID, including service-account key rotation", async () => {
    const moved = { ...visit, startsAtUtc: "2026-11-19T08:30:00.000Z", revision: "revision-2" };
    const test = harness(calendarSourceSnapshot([moved]), [managed()]);
    await test.deliver();
    expect(test.client.insertEvent).not.toHaveBeenCalled(); expect(test.stored.get("managed1")?.start?.dateTime).toBe(moved.startsAtUtc);
    expect(test.stored.get("managed1")?.extendedProperties?.private?.preservedPrivateField).toBe("keep");
  });
  it.each([
    { resolutionStatus: "cancelled_by_agreement" as const },
    { startsAtUtc: null, durationMinutes: null },
    { sourceActive: false },
  ])("deletes a provably managed cancelled, unscheduled or archived visit", async (change) => {
    const test = harness(calendarSourceSnapshot([{ ...visit, ...change }]), [managed()]);
    await test.deliver(); expect(test.client.deleteEvent).toHaveBeenCalledWith("managed1", "etag-managed1", undefined);
  });
  it("adopts a legacy cancellation before deletion and recovers if the delete response fails", async () => {
    const cancelled = { ...visit, resolutionStatus: "cancelled_by_agreement" as const, revision: "cancelled" };
    const test = harness(calendarSourceSnapshot([cancelled]), [legacy()]);
    vi.mocked(test.client.deleteEvent).mockRejectedValueOnce(new Error("transient failure"));
    await expect(test.deliver()).rejects.toThrow("failed safely");
    expect(test.stored.get("manual1")?.extendedProperties?.private?.portalPusulaManaged).toBe(GOOGLE_CALENDAR_MANAGED_MARKER);
    await test.deliver(); expect(test.stored.size).toBe(0); expect(test.client.updateEvent).toHaveBeenCalledOnce();
  });
  it("retains completed history even when its parent is archived and original planning fields are null", async () => {
    const completed = { ...visit, resolutionStatus: "completed" as const, sourceActive: false, startsAtUtc: null, durationMinutes: null };
    const test = harness(calendarSourceSnapshot([completed]), [managed()]);
    await test.deliver(); expect(test.client.deleteEvent).not.toHaveBeenCalled(); expect(test.client.updateEvent).not.toHaveBeenCalled();
  });
  it("deletes an absent managed source but leaves personal events and unknown legacy UUIDs untouched", async () => {
    const test = harness(calendarSourceSnapshot([]), [managed(), legacy("unknown1", otherId), { id: "personal1", etag: "personal-etag", summary: "Personal" }]);
    await test.deliver(); expect([...test.stored.keys()].sort()).toEqual(["personal1", "unknown1"]);
  });
  it("uses a new generation ID after cancel/delete and reopening the same source UUID", async () => {
    const test = harness(calendarSourceSnapshot([visit]));
    await test.deliver(); const firstId = [...test.stored.keys()][0];
    test.setSnapshot(calendarSourceSnapshot([{ ...visit, resolutionStatus: "cancelled_by_agreement", revision: "cancelled" }]));
    await test.deliver(); expect(test.stored.size).toBe(0);
    test.setSnapshot(calendarSourceSnapshot([{ ...visit, revision: "reopened" }]));
    await test.deliver(); expect(test.stored.size).toBe(1); expect([...test.stored.keys()][0]).not.toBe(firstId);
  });
  it.each([
    { events: [legacy(), legacy("manual2")] },
    { events: [{ ...managed(), recurrence: ["RRULE:FREQ=WEEKLY"] }] },
    { events: [{ ...managed(), recurringEventId: "series1" }] },
  ])("fails closed on ambiguous or recurring Portal identities before any writes", async ({ events }) => {
    const test = harness(calendarSourceSnapshot([visit]), events);
    await expect(test.deliver()).rejects.toThrow("failed safely");
    expect(test.client.updateEvent).not.toHaveBeenCalled(); expect(test.client.insertEvent).not.toHaveBeenCalled(); expect(test.client.deleteEvent).not.toHaveBeenCalled();
  });
  it("never mutates from an incomplete Google listing or invalid source snapshot", async () => {
    const test = harness(calendarSourceSnapshot([visit]), [managed()]);
    vi.mocked(test.client.listEvents).mockRejectedValueOnce(new Error("pagination incomplete"));
    await expect(test.deliver()).rejects.toThrow("failed safely"); expect(test.client.updateEvent).not.toHaveBeenCalled(); expect(test.client.deleteEvent).not.toHaveBeenCalled();
    test.readSnapshot.mockResolvedValueOnce({ complete: false, visits: [], sourceHash: "b".repeat(64) } as unknown as CalendarSourceSnapshot);
    await expect(test.deliver()).rejects.toThrow("failed safely"); expect(test.client.insertEvent).not.toHaveBeenCalled();
  });
  it("re-reads the source after listing and before each mutation", async () => {
    const source = calendarSourceSnapshot([visit, { ...visit, visitId: otherId }]);
    const test = harness(source);
    const insert = vi.mocked(test.client.insertEvent).getMockImplementation()!;
    vi.mocked(test.client.insertEvent).mockImplementation(async (id, body, signal) => {
      const result = await insert(id, body, signal);
      test.setSnapshot(calendarSourceSnapshot([{ ...visit, revision: "concurrent-edit" }, { ...visit, visitId: otherId }]));
      return result;
    });
    await expect(test.deliver()).rejects.toThrow("failed safely"); expect(test.client.insertEvent).toHaveBeenCalledOnce();
  });
  it("does not touch Google for a stale queued generation or different configuration", async () => {
    const source = calendarSourceSnapshot([visit]); const test = harness(source);
    await test.deliver({ ...payload(source), sourceHash: "b".repeat(64) });
    await test.deliver({ ...payload(source), configurationId: "b".repeat(64) });
    expect(test.client.listEvents).not.toHaveBeenCalled();
    expect(test.recordVerified).not.toHaveBeenCalled();
  });
  it("records verified health only after complete reconciliation and retries a missing receipt", async () => {
    const source = calendarSourceSnapshot([visit]); const test = harness(source);
    await test.deliver();
    expect(test.recordVerified).toHaveBeenCalledWith({ configurationId, sourceHash: source.sourceHash }, expect.any(Date));
    expect(test.recordVerified.mock.invocationCallOrder[0]).toBeGreaterThan(vi.mocked(test.client.insertEvent).mock.invocationCallOrder[0]);
    test.recordVerified.mockRejectedValueOnce(new Error("receipt unavailable"));
    await expect(test.deliver()).rejects.toThrow("failed safely");
    // The completed Google mutation is recognized, so receipt retry is safe.
    expect(test.client.insertEvent).toHaveBeenCalledOnce();
  });
  it("never overwrites an unrelated event that collides with the deterministic insertion ID", async () => {
    const source = calendarSourceSnapshot([visit]);
    const id = deterministicCalendarEventId(payload(source), visitId);
    const test = harness(source, [{ id, etag: "personal-collision", summary: "Unrelated personal appointment" }]);
    await expect(test.deliver()).rejects.toThrow("failed safely");
    expect(test.client.insertEvent).not.toHaveBeenCalled(); expect(test.client.updateEvent).not.toHaveBeenCalled(); expect(test.client.deleteEvent).not.toHaveBeenCalled();
  });
  it("refuses a tenant database even for an otherwise valid primary payload", async () => {
    const source = calendarSourceSnapshot([visit]); const readSnapshot = vi.fn(async () => source); const createClient = vi.fn();
    const adapter = createGoogleCalendarSyncOutboxAdapter({ pool: {} as Pool, getEnvironment: () => environment,
      primaryPoolMatches: () => false, readSnapshot, createClient });
    await expect(adapter.deliver({ eventType: GOOGLE_CALENDAR_SYNC_EVENT_TYPE, schemaVersion: 1,
      idempotencyKey: "wrong-database", payload: payload(source) })).rejects.toThrow("failed safely");
    expect(readSnapshot).not.toHaveBeenCalled(); expect(createClient).not.toHaveBeenCalled();
  });
  it("retries aborted and disabled work rather than falsely acknowledging synchronization", async () => {
    const source = calendarSourceSnapshot([visit]); const test = harness(source); const controller = new AbortController(); controller.abort();
    await expect(test.deliver(payload(source), controller.signal)).rejects.toThrow("failed safely"); expect(test.client.listEvents).not.toHaveBeenCalled();
    const disabled = createGoogleCalendarSyncOutboxAdapter({ pool: {} as Pool, getEnvironment: () => ({ enabled: false }) });
    await expect(disabled.deliver({ eventType: GOOGLE_CALENDAR_SYNC_EVENT_TYPE, schemaVersion: 1, idempotencyKey: "disabled", payload: payload(source) })).rejects.toThrow("failed safely");
  });
});
