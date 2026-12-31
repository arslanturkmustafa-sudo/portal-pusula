// @vitest-environment node
import { createHash, generateKeyPairSync, verify } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { createGoogleCalendarClient, GoogleCalendarRequestError, type GoogleCalendarReadDiagnostics } from "./client";
import type { GoogleCalendarEnvironment, GoogleCalendarEventBody } from "./types";

const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const now = Date.UTC(2026, 10, 14, 12);
let fixtureNumber = 0;
function setup(observeList?: (summary: GoogleCalendarReadDiagnostics) => void) {
  const environment: Extract<GoogleCalendarEnvironment, { enabled: true }> = {
    enabled: true, calendarId: "portal-test@group.calendar.google.com", serviceAccountEmail: "sync@test-project.iam.gserviceaccount.com",
    privateKey: keys.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    configurationId: createHash("sha256").update(String(++fixtureNumber)).digest("hex"),
  };
  const fetcher = vi.fn<typeof fetch>();
  const client = createGoogleCalendarClient({ environment, fetch: fetcher, now: () => now, ...(observeList ? { observeList } : {}) });
  return { environment, fetcher, client };
}
const tokenResponse = () => Response.json({ access_token: "fake-calendar-access-token", token_type: "Bearer", expires_in: 3600 });
const event = (id = "abc123") => ({ id, etag: '"revision-1"', iCalUID: "visit-default-fixture@portal.muhendiskafasi.com.tr" });
function body(): GoogleCalendarEventBody {
  return { summary: "Ziyaret", description: "Portal Pusula ziyareti", location: "Ofis",
    start: { dateTime: "2026-11-19T07:00:00Z", timeZone: "Europe/Istanbul" },
    end: { dateTime: "2026-11-19T08:00:00Z", timeZone: "Europe/Istanbul" },
    status: "confirmed", visibility: "private", transparency: "opaque",
    reminders: { useDefault: false, overrides: [{ method: "popup", minutes: 60 }, { method: "popup", minutes: 15 }] },
    extendedProperties: { private: { portalVisitId: "fixture" } } };
}

describe("Google Calendar bounded HTTP client", () => {
  it("signs only the fixed Google audience and calendar scope, caching the access token", async () => {
    const test = setup();
    test.fetcher.mockResolvedValueOnce(tokenResponse()).mockResolvedValueOnce(Response.json({ accessRole: "writer", items: [event()] })).mockResolvedValueOnce(Response.json({ accessRole: "writer", items: [] }));
    await test.client.listEvents(); await test.client.listEvents();
    expect(test.fetcher).toHaveBeenCalledTimes(3);
    const [url, init] = test.fetcher.mock.calls[0];
    expect(url).toBe("https://oauth2.googleapis.com/token");
    const assertion = new URLSearchParams(String(init?.body)).get("assertion")!;
    const [header, claims, signature] = assertion.split(".");
    expect(JSON.parse(Buffer.from(header, "base64url").toString())).toEqual({ alg: "RS256", typ: "JWT" });
    expect(JSON.parse(Buffer.from(claims, "base64url").toString())).toEqual({ iss: test.environment.serviceAccountEmail,
      scope: "https://www.googleapis.com/auth/calendar.events", aud: "https://oauth2.googleapis.com/token", iat: now / 1000 - 30, exp: now / 1000 - 30 + 3300 });
    expect(verify("RSA-SHA256", Buffer.from(`${header}.${claims}`), keys.publicKey, Buffer.from(signature, "base64url"))).toBe(true);
    expect(init?.redirect).toBe("error"); expect(init?.signal).toBeInstanceOf(AbortSignal);
    const resourceUrl = new URL(String(test.fetcher.mock.calls[1][0]));
    expect(resourceUrl.origin).toBe("https://www.googleapis.com");
    expect(resourceUrl.pathname).toBe("/calendar/v3/calendars/portal-test%40group.calendar.google.com/events");
    expect(test.fetcher.mock.calls[1][1]?.headers).toMatchObject({ Authorization: "Bearer fake-calendar-access-token" });
  });
  it("returns only a complete listing across every page", async () => {
    const test = setup(); test.fetcher.mockResolvedValueOnce(tokenResponse())
      .mockResolvedValueOnce(Response.json({ accessRole: "writer", items: [event()], nextPageToken: "next-token" }))
      .mockResolvedValueOnce(Response.json({ accessRole: "writer", items: [event("def456")] }));
    expect(await test.client.listEvents()).toHaveLength(2);
    expect(new URL(String(test.fetcher.mock.calls[2][0])).searchParams.get("pageToken")).toBe("next-token");
  });
  it("ignores a cancelled recurring exception whose etag and event details are absent", async () => {
    const observeList = vi.fn<(summary: GoogleCalendarReadDiagnostics) => void>();
    const test = setup(observeList);
    test.fetcher.mockResolvedValueOnce(tokenResponse()).mockResolvedValueOnce(Response.json({ accessRole: "writer", items: [
      { id: "series1_20261129T070000Z", status: "cancelled", recurringEventId: "series1" }, event(),
    ] }));
    expect(await test.client.listEvents()).toEqual([event()]);
    expect(observeList).toHaveBeenCalledExactlyOnceWith({ pagesRead: 1, receivedEvents: 2, activeEvents: 1,
      cancelledEvents: 1, cancelledWithoutEtagEvents: 1 });
  });
  it("ignores cancelled tombstones even when old Portal ownership tags remain", async () => {
    const test = setup();
    test.fetcher.mockResolvedValueOnce(tokenResponse()).mockResolvedValueOnce(Response.json({ accessRole: "writer", items: [
      { ...event("deleted1"), status: "cancelled", extendedProperties: { private: {
        portalPusulaManaged: "visit-v1", portalWorkspace: "default", portalVisitId: "synthetic-visit",
      } } }, event(),
    ] }));
    expect(await test.client.listEvents()).toEqual([event()]);
  });
  it("follows pagination after an all-cancelled page and emits cumulative counts only", async () => {
    const summaries: GoogleCalendarReadDiagnostics[] = [];
    const test = setup(summary => summaries.push(summary));
    test.fetcher.mockResolvedValueOnce(tokenResponse())
      .mockResolvedValueOnce(Response.json({ accessRole: "writer", items: [
        { id: "deleted1", status: "cancelled" },
        { ...event("deleted2"), status: "cancelled" },
      ], nextPageToken: "next-token" }))
      .mockResolvedValueOnce(Response.json({ accessRole: "writer", items: [event()] }));
    expect(await test.client.listEvents()).toEqual([event()]);
    expect(test.fetcher).toHaveBeenCalledTimes(3);
    expect(new URL(String(test.fetcher.mock.calls[2][0])).searchParams.get("pageToken")).toBe("next-token");
    expect(summaries).toEqual([
      { pagesRead: 1, receivedEvents: 2, activeEvents: 0, cancelledEvents: 2, cancelledWithoutEtagEvents: 1 },
      { pagesRead: 2, receivedEvents: 3, activeEvents: 1, cancelledEvents: 2, cancelledWithoutEtagEvents: 1 },
    ]);
  });
  it.each([undefined, "not-quoted"])("still rejects active events with an invalid etag (%s) after reporting counts", async etag => {
    const observeList = vi.fn<(summary: GoogleCalendarReadDiagnostics) => void>();
    const test = setup(observeList);
    test.fetcher.mockResolvedValueOnce(tokenResponse()).mockResolvedValueOnce(Response.json({ accessRole: "writer", items: [
      { id: "deleted1", status: "cancelled" }, { ...event(), etag },
    ] }));
    await expect(test.client.listEvents()).rejects.toMatchObject({ code: "invalid_response" });
    expect(observeList).toHaveBeenCalledExactlyOnceWith({ pagesRead: 1, receivedEvents: 2, activeEvents: 1,
      cancelledEvents: 1, cancelledWithoutEtagEvents: 1 });
  });
  it.each([undefined, "../../primary"])("rejects a cancelled tombstone with an invalid id (%s)", async id => {
    const test = setup();
    test.fetcher.mockResolvedValueOnce(tokenResponse()).mockResolvedValueOnce(Response.json({ accessRole: "writer", items: [
      { id, status: "cancelled" },
    ] }));
    await expect(test.client.listEvents()).rejects.toMatchObject({ code: "invalid_response" });
  });
  it("counts cancelled tombstones toward the existing complete-list size bound", async () => {
    const test = setup();
    test.fetcher.mockResolvedValueOnce(tokenResponse()).mockResolvedValueOnce(Response.json({ accessRole: "writer",
      items: Array.from({ length: 10_001 }, (_, index) => ({ id: `deleted${index}`, status: "cancelled" })),
    }));
    await expect(test.client.listEvents()).rejects.toMatchObject({ code: "invalid_response" });
  });
  it("rejects repeated or failed pages instead of treating partial data as authoritative", async () => {
    const test = setup(); test.fetcher.mockResolvedValueOnce(tokenResponse())
      .mockResolvedValueOnce(Response.json({ accessRole: "writer", items: [event()], nextPageToken: "same" }))
      .mockResolvedValueOnce(Response.json({ accessRole: "writer", items: [event("def456")], nextPageToken: "same" }));
    await expect(test.client.listEvents()).rejects.toMatchObject({ code: "invalid_response" });
    expect(test.fetcher).toHaveBeenCalledTimes(3);
  });
  it("uses If-Match for edits and deletion and never adds guests or email invitations", async () => {
    const test = setup(); test.fetcher.mockResolvedValueOnce(tokenResponse())
      .mockResolvedValueOnce(Response.json(event())).mockResolvedValueOnce(Response.json(event()))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const input = { ...body(), attendees: [{ email: "must-not-send@example.test" }] };
    await test.client.insertEvent("abc123", input);
    await test.client.updateEvent("abc123", input, '"revision-1"');
    await test.client.deleteEvent("abc123", '"revision-2"');
    for (const [url, init] of test.fetcher.mock.calls.slice(1)) {
      expect(new URL(String(url)).searchParams.get("sendUpdates")).toBe("none");
      expect(String(init?.body)).not.toContain("attendees");
      expect(init?.redirect).toBe("error");
    }
    expect(test.fetcher.mock.calls[2][1]?.headers).toMatchObject({ "If-Match": '"revision-1"' });
    expect(test.fetcher.mock.calls[3][1]?.headers).toMatchObject({ "If-Match": '"revision-2"' });
  });
  it.each(["reader", "freeBusyReader", "owner", "none"])("rejects calendar role %s before accepting a listing", async accessRole => {
    const test = setup(); test.fetcher.mockResolvedValueOnce(tokenResponse()).mockResolvedValueOnce(Response.json({ accessRole, items: [] }));
    await expect(test.client.listEvents()).rejects.toMatchObject({ code: "access_denied" });
    expect(test.fetcher).toHaveBeenCalledTimes(2);
  });
  it.each([409, 412])("does not overwrite a conflict (%s)", async status => {
    const test = setup(); test.fetcher.mockResolvedValueOnce(tokenResponse()).mockResolvedValueOnce(new Response("provider-secret", { status }));
    await expect(test.client.updateEvent("abc123", body(), '"revision-1"')).rejects.toMatchObject({ code: "conflict", status });
    expect(test.fetcher).toHaveBeenCalledTimes(2);
  });
  it.each([404, 410])("accepts an already absent deleted event (%s)", async status => {
    const test = setup(); test.fetcher.mockResolvedValueOnce(tokenResponse()).mockResolvedValueOnce(new Response(null, { status }));
    await expect(test.client.deleteEvent("abc123", '"revision-1"')).resolves.toBeUndefined();
  });
  it("rejects malformed provider data and oversized responses without leaking response content", async () => {
    const test = setup(); test.fetcher.mockResolvedValueOnce(tokenResponse()).mockResolvedValueOnce(Response.json({ accessRole: "writer", items: [{ ...event(), etag: "not-quoted" }] }));
    await expect(test.client.listEvents()).rejects.toBeInstanceOf(GoogleCalendarRequestError);
    const large = setup(); large.fetcher.mockResolvedValueOnce(tokenResponse()).mockResolvedValueOnce(new Response("private-content", { headers: { "content-length": "2000001" } }));
    await expect(large.client.listEvents()).rejects.toMatchObject({ code: "invalid_response" });
  });
  it("rejects unsafe IDs, etags and reminder payloads before network access", async () => {
    const test = setup();
    await expect(test.client.deleteEvent("../../primary", '"etag"')).rejects.toMatchObject({ code: "invalid_request" });
    await expect(test.client.updateEvent("abc123", body(), '"a"\r\nX: injected')).rejects.toMatchObject({ code: "invalid_request" });
    await expect(test.client.insertEvent("abc123", { ...body(), reminders: { useDefault: false, overrides: [] } })).rejects.toMatchObject({ code: "invalid_request" });
    expect(test.fetcher).not.toHaveBeenCalled();
  });
  it("honors cancellation during token exchange without exposing keys", async () => {
    const test = setup(); const controller = new AbortController();
    test.fetcher.mockImplementation((_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("private-key-must-not-appear", "AbortError")), { once: true });
    }));
    const result = test.client.listEvents(controller.signal);
    controller.abort();
    await expect(result).rejects.toMatchObject({ code: "timeout" });
    await expect(result).rejects.not.toThrow("private-key-must-not-appear");
  });
});
