import { ECDH } from "node:crypto";
import { z } from "zod";

// These are browser-operated push services, not caller-selected destinations.
const PUSH_HOSTS = new Set(["fcm.googleapis.com", "updates.push.services.mozilla.com", "web.push.apple.com"]);

export function isAllowedPushEndpoint(value: string): boolean {
  try {
    const url = new URL(value);
    return value.length <= 2048 && value === value.trim() && !/[\s\\]/u.test(value)
      && url.protocol === "https:" && PUSH_HOSTS.has(url.hostname)
      && !url.username && !url.password && !url.port && !url.hash && url.pathname.length > 1;
  } catch { return false; }
}

function isCanonicalKey(value: string, length: number, curve = false): boolean {
  try {
    const bytes = Buffer.from(value, "base64url");
    if (!/^[A-Za-z0-9_-]+$/u.test(value) || bytes.length !== length || bytes.toString("base64url") !== value) return false;
    return !curve || (bytes[0] === 4 && Buffer.from(ECDH.convertKey(bytes, "prime256v1")).equals(bytes));
  } catch { return false; }
}

export const pushSubscriptionSchema = z.object({
  endpoint: z.string().min(1).max(2048).refine(isAllowedPushEndpoint),
  expirationTime: z.number().int().nonnegative().max(8_640_000_000_000_000).nullable().optional(),
  keys: z.object({
    p256dh: z.string().max(87).refine((value) => isCanonicalKey(value, 65, true)),
    auth: z.string().max(22).refine((value) => isCanonicalKey(value, 16)),
  }).strict(),
}).strict();

export const enrollPushSubscriptionSchema = z.object({
  subscription: pushSubscriptionSchema,
  deviceLabel: z.string().trim().min(1).max(80).refine((value) => !/[\u0000-\u001f\u007f]/u.test(value)).optional(),
}).strict();

export const emptyPushWriteSchema = z.object({}).strict();
export type BrowserPushSubscription = z.infer<typeof pushSubscriptionSchema>;
export type EnrollPushSubscriptionInput = z.infer<typeof enrollPushSubscriptionSchema>;

export function utcInstantMilliseconds(value: string): number {
  const iso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{6}$/u.test(value)
    ? `${value.replace(" ", "T")}Z` : value;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/u.test(iso)) return Number.NaN;
  const millis = Date.parse(iso);
  if (!Number.isFinite(millis) || new Date(millis).toISOString().slice(0, 19) !== iso.slice(0, 19)) return Number.NaN;
  return millis;
}

export const pushUtcInstantSchema = z.string().max(32).refine((value) => Number.isFinite(utcInstantMilliseconds(value)));

export function isSafePushPath(value: string): boolean {
  return value.startsWith("/") && !value.startsWith("//") && !/[\s\\\u0000-\u001f\u007f]/u.test(value)
    && new URL(value, "https://portal.invalid").origin === "https://portal.invalid";
}
