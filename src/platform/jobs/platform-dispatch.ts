import "server-only";

import { randomUUID } from "node:crypto";

import type { Pool } from "mysql2/promise";

import { enqueueDailyDigestEmailsIfDue } from "@/features/notifications/daily-digest";
import { enqueueVisitRemindersIfDue } from "@/features/notifications/visit-reminders";
import { PUSH_OUTBOX_EVENT_TYPE } from "@/platform/push/outbox-push";
import { prepareGoogleCalendarSync } from "@/platform/google-calendar/sync-service";
import { GOOGLE_CALENDAR_SYNC_EVENT_TYPE } from "@/platform/google-calendar/sync-outbox";
import { monitorGoogleCalendarHealth } from "@/platform/google-calendar/health-monitor";
import {
  dispatchOutboxBatch,
  productionOutboxAdaptersForPool,
  type OutboxAdapterRegistry,
  type OutboxDispatchSummary,
} from "@/platform/outbox";

import {
  defaultBackoffPolicy,
  type BackoffPolicy,
} from "./backoff";
import { dispatchJobBatch, type JobDispatchSummary } from "./dispatcher";
import { productionJobRegistry } from "./registry";
import { systemClock, type Clock } from "./time";
import type { JobRegistry } from "./types";

const DEFAULT_LEASE_DURATION_MS = 30_000;
const MAX_OUTBOX_DELIVERIES_PER_DISPATCH = 10;

export type PlatformWorkDispatchSummary = Readonly<{
  jobs: JobDispatchSummary;
  outbox: OutboxDispatchSummary;
}>;

/**
 * Single bounded entry point for the cron boundary. Daily notification
 * messages are seeded idempotently before the regular job and outbox batches.
 */
export async function dispatchPlatformWork(
  pool: Pool,
  request: Readonly<{
    batchLimit: number;
    correlationId: string;
    signal: AbortSignal;
    workspaceCode?: string;
  }>,
  dependencies: Readonly<{
    adapters?: OutboxAdapterRegistry;
    backoffPolicy?: BackoffPolicy;
    clock?: Clock;
    jobRegistry?: JobRegistry;
    leaseDurationMs?: number;
    leaseOwner?: string;
    prepareDailyDigest?: (pool: Pool, now: Date) => Promise<unknown>;
    prepareVisitReminders?: (pool: Pool, now: Date, workspaceCode: string) => Promise<unknown>;
    prepareCalendarSync?: (pool: Pool, now: Date, workspaceCode: string) => Promise<boolean>;
    monitorCalendarHealth?: (pool: Pool, now: Date) => Promise<unknown>;
  }> = {},
): Promise<PlatformWorkDispatchSummary> {
  const clock = dependencies.clock ?? systemClock;
  const backoffPolicy = dependencies.backoffPolicy ?? defaultBackoffPolicy;
  const leaseDurationMs =
    dependencies.leaseDurationMs ?? DEFAULT_LEASE_DURATION_MS;
  const leaseOwner = dependencies.leaseOwner ?? `cron:${randomUUID()}`;

  if (request.signal.aborted) {
    return {
      jobs: {
        claimed: 0,
        deadLettered: 0,
        retried: 0,
        stale: 0,
        succeeded: 0,
      },
      outbox: {
        claimed: 0,
        deadLettered: 0,
        delivered: 0,
        retried: 0,
        stale: 0,
      },
    };
  }

  // Observe before source preparation or Google requests can fail or consume
  // the shared deadline. A monitor error must not stop timed phone reminders.
  if ((request.workspaceCode ?? "default") === "default") {
    try { await (dependencies.monitorCalendarHealth ?? monitorGoogleCalendarHealth)(pool, clock.now()); }
    catch { console.warn("google_calendar_health_monitor_failed"); }
  }
  let preparationFailed = false;
  let preparationError: unknown;
  let jobs: JobDispatchSummary = { claimed: 0, deadLettered: 0, retried: 0, stale: 0, succeeded: 0 };
  try {
    // Timed phone reminders enter the queue before the morning mail.
    await (dependencies.prepareVisitReminders ?? enqueueVisitRemindersIfDue)(pool, clock.now(), request.workspaceCode ?? "default");
    await (dependencies.prepareDailyDigest ?? enqueueDailyDigestEmailsIfDue)(pool, clock.now());
    jobs = await dispatchJobBatch(pool, {
      backoffPolicy,
      batchSize: request.batchLimit,
      clock,
      correlationId: request.correlationId,
      leaseDurationMs,
      leaseOwner,
      registry: dependencies.jobRegistry ?? productionJobRegistry,
      signal: request.signal,
    });
  } catch (error) {
    preparationFailed = true;
    preparationError = error;
  }
  const outbox = request.signal.aborted
    ? {
        claimed: 0,
        deadLettered: 0,
        delivered: 0,
        retried: 0,
        stale: 0,
      }
    : await dispatchOutboxBatch(pool, {
        adapters: dependencies.adapters ?? productionOutboxAdaptersForPool(pool),
        backoffPolicy,
        batchSize: Math.min(
          request.batchLimit,
          MAX_OUTBOX_DELIVERIES_PER_DISPATCH,
        ),
        clock,
        leaseDurationMs,
        leaseOwner,
        signal: request.signal,
        priorityEventType: PUSH_OUTBOX_EVENT_TYPE,
      });

  // Already queued warnings can still leave when the source preparation that
  // caused the incident is broken. Preserve the original cron error afterward.
  if (preparationFailed) throw preparationError;

  // Calendar work is last and shares this request's existing absolute deadline.
  // A busy phone queue can consume the budget; calendar retries remain durable.
  if (!request.signal.aborted && (request.workspaceCode ?? "default") === "default"
    && await (dependencies.prepareCalendarSync ?? prepareGoogleCalendarSync)(pool, clock.now(), "default")
    && !request.signal.aborted) {
    const calendar = await dispatchOutboxBatch(pool, {
      adapters: dependencies.adapters ?? productionOutboxAdaptersForPool(pool), backoffPolicy,
      batchSize: 1, clock, leaseDurationMs, leaseOwner, signal: request.signal,
      eventTypes: [GOOGLE_CALENDAR_SYNC_EVENT_TYPE],
      priorityIdempotencyKeyPrefix: "gcal-manual:",
    });
    return { jobs, outbox: {
      claimed: outbox.claimed + calendar.claimed, deadLettered: outbox.deadLettered + calendar.deadLettered,
      delivered: outbox.delivered + calendar.delivered, retried: outbox.retried + calendar.retried, stale: outbox.stale + calendar.stale,
    } };
  }
  return { jobs, outbox };
}
