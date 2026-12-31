import "server-only";

import { sign } from "node:crypto";

import type { GoogleCalendarClient, GoogleCalendarEnvironment, GoogleCalendarEvent, GoogleCalendarEventBody } from "./types";

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const CALENDAR_URL = "https://www.googleapis.com/calendar/v3/calendars/";
const SCOPE = "https://www.googleapis.com/auth/calendar.events";
const REQUEST_TIMEOUT_MS = 2_500;
const MAX_RESPONSE_BYTES = 2_000_000;
const MAX_LIST_PAGES = 10;
const MAX_LIST_EVENTS = 10_000;
const EVENT_FIELDS = "id,etag,iCalUID,status,summary,description,location,visibility,transparency,start,end,reminders,extendedProperties,recurrence,recurringEventId";
const tokens = new Map<string, Readonly<{ value: string; expiresAt: number }>>();

export type GoogleCalendarErrorCode = "access_denied" | "conflict" | "not_found" | "rate_limited" | "timeout" | "unavailable" | "invalid_response" | "invalid_request";

export type GoogleCalendarReadDiagnostics = Readonly<{
  pagesRead: number;
  receivedEvents: number;
  activeEvents: number;
  cancelledEvents: number;
  cancelledWithoutEtagEvents: number;
}>;

export class GoogleCalendarRequestError extends Error {
  constructor(readonly code: GoogleCalendarErrorCode, readonly status?: number) {
    super(`Google Calendar request failed: ${code}.`);
    this.name = "GoogleCalendarRequestError";
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function eventId(id: string): string {
  // Recurrence exceptions returned by Google may contain an underscore and an uppercase date suffix.
  if (!/^[0-9A-Za-z_-]{5,1024}$/u.test(id)) throw new GoogleCalendarRequestError("invalid_request");
  return encodeURIComponent(id);
}

function etagHeader(etag: string): string {
  if (typeof etag !== "string" || !/^"[\x21\x23-\x7e]{1,200}"$/u.test(etag)) {
    throw new GoogleCalendarRequestError("invalid_request");
  }
  return etag;
}

function providerError(status: number): GoogleCalendarRequestError {
  return new GoogleCalendarRequestError(
    status === 401 || status === 403 ? "access_denied" :
      status === 409 || status === 412 ? "conflict" :
        status === 404 || status === 410 ? "not_found" : status === 429 ? "rate_limited" : "unavailable",
    status,
  );
}

async function boundedJson(response: Response): Promise<unknown> {
  const declaredLength = response.headers.get("content-length");
  if (declaredLength !== null && (!/^\d+$/u.test(declaredLength) || Number(declaredLength) > MAX_RESPONSE_BYTES)) {
    await response.body?.cancel();
    throw new GoogleCalendarRequestError("invalid_response");
  }
  if (!response.body) throw new GoogleCalendarRequestError("invalid_response");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        throw new GoogleCalendarRequestError("invalid_response");
      }
      chunks.push(next.value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch (error) {
    if (error instanceof GoogleCalendarRequestError) throw error;
    throw new GoogleCalendarRequestError("invalid_response");
  } finally { reader.releaseLock(); }
}

function parseEvent(value: unknown): GoogleCalendarEvent {
  if (!record(value) || typeof value.id !== "string" || typeof value.etag !== "string") {
    throw new GoogleCalendarRequestError("invalid_response");
  }
  try { eventId(value.id); etagHeader(value.etag); }
  catch { throw new GoogleCalendarRequestError("invalid_response"); }
  for (const key of ["iCalUID", "status", "summary", "description", "location", "visibility", "transparency", "recurringEventId"] as const) {
    if (value[key] !== undefined && typeof value[key] !== "string") throw new GoogleCalendarRequestError("invalid_response");
  }
  for (const key of ["start", "end", "reminders", "extendedProperties"] as const) {
    if (value[key] !== undefined && !record(value[key])) throw new GoogleCalendarRequestError("invalid_response");
  }
  for (const key of ["start", "end"] as const) {
    const instant = value[key];
    if (record(instant) && ["dateTime", "date", "timeZone"].some(field => instant[field] !== undefined && typeof instant[field] !== "string")) {
      throw new GoogleCalendarRequestError("invalid_response");
    }
  }
  if (record(value.reminders) && ((value.reminders.useDefault !== undefined && typeof value.reminders.useDefault !== "boolean") ||
    (value.reminders.overrides !== undefined && (!Array.isArray(value.reminders.overrides) || value.reminders.overrides.some(reminder =>
      !record(reminder) || typeof reminder.method !== "string" || typeof reminder.minutes !== "number" || !Number.isInteger(reminder.minutes)))))) {
    throw new GoogleCalendarRequestError("invalid_response");
  }
  if (value.recurrence !== undefined && (!Array.isArray(value.recurrence) || value.recurrence.some(v => typeof v !== "string"))) {
    throw new GoogleCalendarRequestError("invalid_response");
  }
  if (record(value.extendedProperties) && value.extendedProperties.private !== undefined &&
    (!record(value.extendedProperties.private) || Object.values(value.extendedProperties.private).some(v => typeof v !== "string"))) {
    throw new GoogleCalendarRequestError("invalid_response");
  }
  return value as unknown as GoogleCalendarEvent;
}

function parseListedEvent(value: unknown): GoogleCalendarEvent | null {
  if (record(value) && value.status === "cancelled") {
    // Cancelled recurring exceptions can appear with showDeleted=false and
    // singleEvents=false. Their id is guaranteed; their etag/details are not.
    if (typeof value.id !== "string") throw new GoogleCalendarRequestError("invalid_response");
    try { eventId(value.id); }
    catch { throw new GoogleCalendarRequestError("invalid_response"); }
    return null;
  }
  return parseEvent(value);
}

function safeBody(body: GoogleCalendarEventBody): GoogleCalendarEventBody {
  const start = Date.parse(body.start?.dateTime);
  const end = Date.parse(body.end?.dateTime);
  if (typeof body.summary !== "string" || body.summary.length < 1 || body.summary.length > 1_000 ||
    typeof body.description !== "string" || body.description.length > 4_000 ||
    typeof body.location !== "string" || body.location.length > 1_000 ||
    !Number.isFinite(start) || !Number.isFinite(end) || end <= start || end - start > 720 * 60_000 ||
    body.start?.timeZone !== "Europe/Istanbul" || body.end?.timeZone !== "Europe/Istanbul" ||
    body.visibility !== "private" || body.status !== "confirmed" || body.transparency !== "opaque" ||
    body.reminders?.useDefault !== false || body.reminders.overrides?.length !== 2 ||
    body.reminders.overrides.some(r => r.method !== "popup") ||
    body.reminders.overrides.map(r => r.minutes).sort((a, b) => a - b).join(",") !== "15,60" ||
    !record(body.extendedProperties?.private) || Object.entries(body.extendedProperties.private).some(([k, v]) =>
      !/^[A-Za-z][A-Za-z0-9_]{0,43}$/u.test(k) || typeof v !== "string" || v.length > 1_024)) {
    throw new GoogleCalendarRequestError("invalid_request");
  }
  // Construct only supported fields; caller-provided guests, invitations and conferencing never propagate.
  return { summary: body.summary, description: body.description, location: body.location,
    start: { dateTime: body.start.dateTime, timeZone: "Europe/Istanbul" },
    end: { dateTime: body.end.dateTime, timeZone: "Europe/Istanbul" },
    status: "confirmed", visibility: "private", transparency: "opaque",
    reminders: { useDefault: false, overrides: [{ method: "popup", minutes: 60 }, { method: "popup", minutes: 15 }] },
    extendedProperties: { private: { ...body.extendedProperties.private } } };
}

export function createGoogleCalendarClient({ environment, fetch: fetcher = globalThis.fetch, now = Date.now, observeList }: Readonly<{
  environment: Extract<GoogleCalendarEnvironment, { enabled: true }>;
  fetch?: typeof fetch;
  now?: () => number;
  observeList?: (summary: GoogleCalendarReadDiagnostics) => void;
}>): GoogleCalendarClient {
  const base = `${CALENDAR_URL}${encodeURIComponent(environment.calendarId)}/events`;

  async function request(url: string, init: RequestInit, signal?: AbortSignal): Promise<Response> {
    try {
      const response = await fetcher(url, { ...init, redirect: "error", cache: "no-store",
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]) : AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
      if (!response.ok) {
        await response.body?.cancel();
        throw providerError(response.status);
      }
      return response;
    } catch (error) {
      if (error instanceof GoogleCalendarRequestError) throw error;
      throw new GoogleCalendarRequestError(signal?.aborted || (error instanceof Error && /^(?:AbortError|TimeoutError)$/u.test(error.name)) ? "timeout" : "unavailable");
    }
  }

  async function accessToken(signal?: AbortSignal): Promise<string> {
    const cached = tokens.get(environment.configurationId);
    if (cached && cached.expiresAt > now() + 60_000) return cached.value;
    const issued = Math.floor(now() / 1_000) - 30;
    const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT",
      ...(environment.privateKeyId ? { kid: environment.privateKeyId } : {}) })).toString("base64url");
    const claims = Buffer.from(JSON.stringify({ iss: environment.serviceAccountEmail, scope: SCOPE,
      aud: TOKEN_URL, iat: issued, exp: issued + 3_300 })).toString("base64url");
    const signingInput = `${header}.${claims}`;
    let assertion: string;
    try { assertion = `${signingInput}.${sign("RSA-SHA256", Buffer.from(signingInput), environment.privateKey).toString("base64url")}`; }
    catch { throw new GoogleCalendarRequestError("invalid_request"); }
    const response = await request(TOKEN_URL, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }).toString() }, signal);
    const token = await boundedJson(response);
    if (!record(token) || token.token_type !== "Bearer" || typeof token.access_token !== "string" ||
      !/^[A-Za-z0-9._~+\/-]{16,4096}={0,2}$/u.test(token.access_token) ||
      typeof token.expires_in !== "number" || !Number.isInteger(token.expires_in) || token.expires_in < 120 || token.expires_in > 7_200) {
      throw new GoogleCalendarRequestError("invalid_response");
    }
    if (tokens.size >= 4) tokens.delete(tokens.keys().next().value as string);
    tokens.set(environment.configurationId, { value: token.access_token, expiresAt: now() + token.expires_in * 1_000 });
    return token.access_token;
  }

  async function calendarRequest(url: string, init: RequestInit, signal?: AbortSignal): Promise<Response> {
    const token = await accessToken(signal);
    try { return await request(url, { ...init, headers: { ...init.headers, Authorization: `Bearer ${token}` } }, signal); }
    catch (error) {
      if (error instanceof GoogleCalendarRequestError && error.status === 401) tokens.delete(environment.configurationId);
      throw error;
    }
  }

  return {
    async listEvents(signal) {
      const events: GoogleCalendarEvent[] = [];
      const seenPages = new Set<string>();
      const diagnostics = { pagesRead: 0, receivedEvents: 0, activeEvents: 0, cancelledEvents: 0, cancelledWithoutEtagEvents: 0 };
      let pageToken: string | undefined;
      for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
        const url = new URL(base);
        url.searchParams.set("maxResults", "2500");
        url.searchParams.set("showDeleted", "false");
        url.searchParams.set("singleEvents", "false");
        url.searchParams.set("fields", `items(${EVENT_FIELDS}),nextPageToken,accessRole`);
        if (pageToken !== undefined) url.searchParams.set("pageToken", pageToken);
        const data = await boundedJson(await calendarRequest(url.href, { method: "GET" }, signal));
        if (!record(data) || (data.items !== undefined && !Array.isArray(data.items))) throw new GoogleCalendarRequestError("invalid_response");
        if (typeof data.accessRole !== "string") throw new GoogleCalendarRequestError("invalid_response");
        // This integration uses a user-owned secondary calendar shared only as Writer.
        // A narrower role can conceal private events; an owner role points at a different setup.
        if (data.accessRole !== "writer") throw new GoogleCalendarRequestError("access_denied");
        const items = (data.items ?? []) as unknown[];
        diagnostics.pagesRead += 1;
        diagnostics.receivedEvents += items.length;
        for (const item of items) {
          if (record(item) && item.status === "cancelled") {
            diagnostics.cancelledEvents += 1;
            if (typeof item.etag !== "string") diagnostics.cancelledWithoutEtagEvents += 1;
          } else diagnostics.activeEvents += 1;
        }
        // Counts describe received entries, including a malformed active entry;
        // no provider identity or content reaches the diagnostic observer.
        observeList?.({ ...diagnostics });
        if (diagnostics.receivedEvents > MAX_LIST_EVENTS) throw new GoogleCalendarRequestError("invalid_response");
        for (const item of items) {
          const event = parseListedEvent(item);
          if (event !== null) events.push(event);
        }
        if (data.nextPageToken === undefined) return events;
        if (typeof data.nextPageToken !== "string" || data.nextPageToken.length < 1 || data.nextPageToken.length > 4_096 || seenPages.has(data.nextPageToken)) {
          throw new GoogleCalendarRequestError("invalid_response");
        }
        pageToken = data.nextPageToken;
        seenPages.add(pageToken);
      }
      throw new GoogleCalendarRequestError("invalid_response");
    },
    async insertEvent(id, body, signal) {
      const url = new URL(base);
      url.searchParams.set("sendUpdates", "none");
      url.searchParams.set("fields", EVENT_FIELDS);
      if (!/^[0-9a-v]{5,1024}$/u.test(id)) throw new GoogleCalendarRequestError("invalid_request");
      const result = parseEvent(await boundedJson(await calendarRequest(url.href, { method: "POST",
        headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...safeBody(body), id }) }, signal)));
      if (result.id !== id) throw new GoogleCalendarRequestError("invalid_response");
      return result;
    },
    async updateEvent(id, body, etag, signal) {
      const url = new URL(`${base}/${eventId(id)}`);
      url.searchParams.set("sendUpdates", "none");
      url.searchParams.set("fields", EVENT_FIELDS);
      const result = parseEvent(await boundedJson(await calendarRequest(url.href, { method: "PATCH",
        headers: { "Content-Type": "application/json", "If-Match": etagHeader(etag) }, body: JSON.stringify(safeBody(body)) }, signal)));
      if (result.id !== id) throw new GoogleCalendarRequestError("invalid_response");
      return result;
    },
    async deleteEvent(id, etag, signal) {
      const url = new URL(`${base}/${eventId(id)}`);
      url.searchParams.set("sendUpdates", "none");
      try {
        const response = await calendarRequest(url.href, { method: "DELETE", headers: { "If-Match": etagHeader(etag) } }, signal);
        await response.body?.cancel();
      } catch (error) {
        if (!(error instanceof GoogleCalendarRequestError) || error.code !== "not_found") throw error;
      }
    },
  };
}
