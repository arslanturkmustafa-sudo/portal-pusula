import { NextRequest, NextResponse } from "next/server";

import { authenticatePrincipalRequest } from "@/platform/auth/server-auth";
import { getGoogleCalendarEnvironment } from "@/platform/config/google-calendar-env";
import { createGoogleCalendarClient, GoogleCalendarRequestError, type GoogleCalendarReadDiagnostics } from "@/platform/google-calendar/client";
import { calendarDiagnosticsHistorySchema, getGoogleCalendarDiagnosticsHistory,
  type CalendarDiagnosticsHistory } from "@/platform/google-calendar/diagnostics-repository";
import { GOOGLE_CALENDAR_SYNC_ERROR_CODES, GoogleCalendarSyncError, planGoogleCalendarSync } from "@/platform/google-calendar/sync-adapter";
import { getCalendarSourceSnapshot } from "@/platform/google-calendar/sync-repository";
import { isGoogleCalendarPrimaryPool } from "@/platform/google-calendar/sync-service";
import { PRIMARY_WORKSPACE_CODE, isPrimaryWorkspace } from "@/platform/workspaces/identity";
import { getWorkspaceDatabasePool } from "@/platform/workspaces/registry";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Phase = "configuration" | "source" | "calendar_read" | "planning";
const providerCodes = new Set(["access_denied", "conflict", "not_found", "rate_limited", "timeout",
  "unavailable", "invalid_response", "invalid_request"]);
const planningCodes = new Set<string>(GOOGLE_CALENDAR_SYNC_ERROR_CODES);
const DEADLINE_MS = 10_000;

class DiagnosticAbortError extends Error {}

async function withinDeadline<T>(operation: () => T | Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw new DiagnosticAbortError();
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(() => {
        if (signal.aborted) throw new DiagnosticAbortError();
        return operation();
      }),
      new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(new DiagnosticAbortError());
        signal.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

function safeReadSummary(value: GoogleCalendarReadDiagnostics): GoogleCalendarReadDiagnostics {
  const { pagesRead, receivedEvents, activeEvents, cancelledEvents, cancelledWithoutEtagEvents } = value;
  if (![pagesRead, receivedEvents, activeEvents, cancelledEvents, cancelledWithoutEtagEvents]
    .every((count) => Number.isSafeInteger(count) && count >= 0 && count <= 10_000)
    || activeEvents + cancelledEvents !== receivedEvents || cancelledWithoutEtagEvents > cancelledEvents || pagesRead < 1 || pagesRead > 10) {
    throw new GoogleCalendarRequestError("invalid_response");
  }
  return { pagesRead, receivedEvents, activeEvents, cancelledEvents, cancelledWithoutEtagEvents };
}

export async function GET(request: NextRequest): Promise<NextResponse> {
  const startedAt = Date.now();
  let phase: Phase = "configuration";
  let sourceVisits: number | null = null;
  let readSummary: GoogleCalendarReadDiagnostics | undefined;
  let googleImplicitConfirmedEvents: number | null = null;
  let googleImplicitOpaqueEvents: number | null = null;
  let history: CalendarDiagnosticsHistory | null = null;
  let readingHistory = false;
  let plannedInsert: number | null = null;
  let plannedUpdate: number | null = null;
  let plannedDelete: number | null = null;
  let timedOut = false;
  const controller = new AbortController();
  const requestAborted = () => controller.abort();
  request.signal.addEventListener("abort", requestAborted, { once: true });
  if (request.signal.aborted) controller.abort();
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, DEADLINE_MS);
  const json = (status: "ready" | "error", errorCode: string | null, httpStatus = 200, providerStatus?: number) => NextResponse.json({
    status, phase, errorCode,
    counts: {
      sourceVisits,
      googleActiveEvents: readSummary?.activeEvents ?? null,
      googleCancelledEvents: readSummary?.cancelledEvents ?? null,
      googleCancelledWithoutEtagEvents: readSummary?.cancelledWithoutEtagEvents ?? null,
      googlePages: readSummary?.pagesRead ?? null,
      googleImplicitConfirmedEvents,
      googleImplicitOpaqueEvents,
      plannedInsert, plannedUpdate, plannedDelete,
    },
    history,
    elapsedMs: Math.max(0, Math.floor(Date.now() - startedAt)),
    ...(providerStatus === undefined ? {} : { providerStatus }),
  }, { status: httpStatus, headers: {
    "Cache-Control": "private, no-store, max-age=0, must-revalidate",
    "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer",
  } });

  try {
    const principal = await withinDeadline(() => authenticatePrincipalRequest(request), controller.signal);
    if (!principal) return json("error", "unauthorized", 401);
    if (principal.role !== "owner") return json("error", "forbidden", 403);
    if (principal.kind !== "account") return json("error", "account_setup_required", 409);
    if (!isPrimaryWorkspace(principal)) return json("error", "forbidden", 403);
    if (request.nextUrl.search !== "") return json("error", "validation_error", 400);
    const environment = getGoogleCalendarEnvironment();
    if (!environment.enabled) return json("error", "configuration_disabled", 409);

    phase = "source";
    const pool = await withinDeadline(() => getWorkspaceDatabasePool(principal), controller.signal);
    if (!isGoogleCalendarPrimaryPool(pool)) return json("error", "primary_pool_mismatch", 503);
    const snapshot = await withinDeadline(() => getCalendarSourceSnapshot(pool), controller.signal);
    if (!Array.isArray(snapshot.visits) || snapshot.visits.length > 10_000) throw new Error("Source snapshot is invalid.");
    sourceVisits = snapshot.visits.length;
    readingHistory = true;
    history = calendarDiagnosticsHistorySchema.parse(await withinDeadline(
      () => getGoogleCalendarDiagnosticsHistory(pool, environment.configurationId, snapshot.sourceHash), controller.signal,
    ));
    readingHistory = false;

    phase = "calendar_read";
    const client = createGoogleCalendarClient({ environment, observeList: (summary) => { readSummary = safeReadSummary(summary); } });
    const events = await withinDeadline(() => client.listEvents(controller.signal), controller.signal);
    googleImplicitConfirmedEvents = events.filter((event) => event.status === undefined).length;
    googleImplicitOpaqueEvents = events.filter((event) => event.status !== "cancelled" && event.transparency === undefined).length;
    phase = "planning";
    const operations = await withinDeadline(() => planGoogleCalendarSync(snapshot, events, {
      workspaceCode: PRIMARY_WORKSPACE_CODE, configurationId: environment.configurationId,
      sourceCount: snapshot.visits.length, sourceHash: snapshot.sourceHash,
      hourBucket: Math.floor(Date.now() / 3_600_000),
    }), controller.signal);
    if (Date.now() - startedAt >= DEADLINE_MS) { timedOut = true; controller.abort(); throw new DiagnosticAbortError(); }
    plannedInsert = operations.filter((operation) => operation.kind === "insert").length;
    plannedUpdate = operations.filter((operation) => operation.kind === "update").length;
    plannedDelete = operations.filter((operation) => operation.kind === "delete").length;
    return json("ready", null);
  } catch (error) {
    if (controller.signal.aborted || error instanceof DiagnosticAbortError) return json("error", timedOut ? "timeout" : "request_aborted", timedOut ? 504 : 503);
    if (phase === "configuration") return json("error", "configuration_invalid", 503);
    if (phase === "source") return json("error", readingHistory ? "queue_history_unavailable" : "source_unavailable", 503);
    if (phase === "calendar_read" && error instanceof GoogleCalendarRequestError) {
      const status = Number.isInteger(error.status) && error.status! >= 400 && error.status! <= 599 ? error.status : undefined;
      return json("error", providerCodes.has(error.code) ? error.code : "calendar_read_failed", 503, status);
    }
    if (phase === "planning" && error instanceof GoogleCalendarSyncError) {
      return json("error", planningCodes.has(error.code) ? error.code : "planning_failed", 503);
    }
    return json("error", phase === "planning" ? "planning_failed" : "calendar_read_failed", 503);
  } finally {
    clearTimeout(timer);
    request.signal.removeEventListener("abort", requestAborted);
  }
}
