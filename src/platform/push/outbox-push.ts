import "server-only";
import type { PoolConnection } from "mysql2/promise";
import { z } from "zod";
import { enqueueOutboxEvent } from "@/platform/outbox/repository";
import { WORKSPACE_CODE_PATTERN } from "@/platform/workspaces/identity";
import { isSafePushPath, pushUtcInstantSchema } from "./subscription-validation";

export const PUSH_OUTBOX_EVENT_TYPE = "push.send.v1";
export const PUSH_OUTBOX_SCHEMA_VERSION = 1;

export const calendarHealthPushMetadataSchema = z.object({
  configurationId: z.string().regex(/^[0-9a-f]{64}$/u),
  incidentId: z.uuid(),
  phase: z.enum(["warning", "recovery"]),
}).strict();
export type CalendarHealthPushMetadata = z.infer<typeof calendarHealthPushMetadataSchema>;

export const pushOutboxPayloadSchema = z.object({
  subscriptionId: z.uuid(),
  recipientAccountId: z.uuid(),
  workspaceCode: z.string().regex(WORKSPACE_CODE_PATTERN),
  credentialVersion: z.number().int().positive(),
  notification: z.object({
    title: z.string().trim().min(1).max(80),
    body: z.string().trim().min(1).max(180),
    url: z.string().max(500).refine(isSafePushPath),
    tag: z.string().regex(/^[A-Za-z0-9:_-]{1,64}$/u),
    expiresAtUtc: pushUtcInstantSchema,
  }).strict(),
  visit: z.object({
    id: z.uuid(), startsAtUtc: pushUtcInstantSchema, leadMinutes: z.number().int().min(1).max(1440),
  }).strict().optional(),
  calendarHealth: calendarHealthPushMetadataSchema.optional(),
}).strict().refine((payload) => payload.visit === undefined || payload.calendarHealth === undefined, {
  message: "A push delivery cannot contain both visit and calendar health metadata.", path: ["calendarHealth"],
});

export type PushOutboxPayload = z.infer<typeof pushOutboxPayloadSchema>;

export async function enqueuePushDelivery(connection: PoolConnection, input: Readonly<{
  availableAtUtc: string; idempotencyKey: string; payload: PushOutboxPayload;
}>) {
  return enqueueOutboxEvent(connection, {
    availableAtUtc: input.availableAtUtc, idempotencyKey: input.idempotencyKey,
    eventType: PUSH_OUTBOX_EVENT_TYPE, schemaVersion: PUSH_OUTBOX_SCHEMA_VERSION,
    maxAttempts: 5, payload: pushOutboxPayloadSchema.parse(input.payload),
  });
}
