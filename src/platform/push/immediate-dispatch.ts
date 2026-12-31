import "server-only";
import { randomUUID } from "node:crypto";
import type { Pool } from "mysql2/promise";
import { after } from "next/server";
import { getPushEnvironment } from "@/platform/config/push-env";
import { defaultBackoffPolicy } from "@/platform/jobs/backoff";
import { systemClock } from "@/platform/jobs/time";
import { dispatchOutboxBatch, productionOutboxAdaptersForPool } from "@/platform/outbox";
import { PUSH_OUTBOX_EVENT_TYPE } from "./outbox-push";

export function schedulePushOutboxDispatch(pool: Pool): void {
  after(async () => {
    try {
      if (!getPushEnvironment().enabled) return;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8_000);
      try {
        await dispatchOutboxBatch(pool, { adapters: productionOutboxAdaptersForPool(pool),
          backoffPolicy: defaultBackoffPolicy, batchSize: 2, clock: systemClock,
          leaseDurationMs: 30_000, leaseOwner: `push:${randomUUID()}`, signal: controller.signal,
          priorityEventType: PUSH_OUTBOX_EVENT_TYPE });
      } finally { clearTimeout(timer); }
    } catch { /* The durable test remains available for the next cron retry. */ }
  });
}
