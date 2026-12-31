import "server-only";

import { randomUUID } from "node:crypto";
import type { Pool } from "mysql2/promise";

import { after } from "next/server";

import { getEmailEnvironment } from "@/platform/config/email-env";
import { defaultBackoffPolicy } from "@/platform/jobs/backoff";
import { systemClock } from "@/platform/jobs/time";
import { requestLogger } from "@/platform/logging/logger";
import {
  dispatchOutboxBatch,
  productionOutboxAdaptersForPool,
} from "@/platform/outbox";

export function scheduleEmailOutboxDispatch(correlationId: string, pool: Pool): void {
  after(async () => {
    try {
      if (!getEmailEnvironment().enabled) return;
      await dispatchOutboxBatch(
        pool,
        {
          adapters: productionOutboxAdaptersForPool(pool),
          backoffPolicy: defaultBackoffPolicy,
          batchSize: 1,
          clock: systemClock,
          leaseDurationMs: 30_000,
          leaseOwner: `email:${randomUUID()}`,
        },
      );
    } catch {
      requestLogger(correlationId).warn(
        { event: "email.outbox.dispatch_failed" },
        "Email outbox dispatch failed safely.",
      );
    }
  });
}
