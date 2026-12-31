import "server-only";
import { parsePushEnvironment, type PushEnvironment } from "./push-env.schema";

export function getPushEnvironment(): PushEnvironment {
  return parsePushEnvironment({
    PUSH_NOTIFICATIONS_ENABLED: process.env.PUSH_NOTIFICATIONS_ENABLED,
    VAPID_PUBLIC_KEY: process.env.VAPID_PUBLIC_KEY,
    VAPID_PRIVATE_KEY: process.env.VAPID_PRIVATE_KEY,
    VAPID_SUBJECT: process.env.VAPID_SUBJECT,
  });
}

export function pushNotificationsEnabled(): boolean {
  try { return getPushEnvironment().enabled; } catch { return false; }
}
