import { createHash, createPrivateKey, createPublicKey } from "node:crypto";

import type { GoogleCalendarEnvironment } from "@/platform/google-calendar/types";

export class GoogleCalendarEnvironmentError extends Error {
  constructor() {
    super("Google Calendar configuration is invalid.");
    this.name = "GoogleCalendarEnvironmentError";
  }
}

export function parseGoogleCalendarEnvironment(input: Record<string, string | undefined>): GoogleCalendarEnvironment {
  const flag = input.GOOGLE_CALENDAR_SYNC_ENABLED;
  if (flag === undefined || flag === "" || flag === "false") return { enabled: false };
  if (flag !== "true") throw new GoogleCalendarEnvironmentError();
  try {
    const calendarId = input.GOOGLE_CALENDAR_ID;
    if (!calendarId || calendarId.length > 254 ||
      !/^[a-z0-9._+-]+@group\.calendar\.google\.com$/u.test(calendarId)) {
      throw new GoogleCalendarEnvironmentError();
    }
    const raw = input.GOOGLE_CALENDAR_SERVICE_ACCOUNT_JSON;
    if (!raw || Buffer.byteLength(raw, "utf8") > 16_384) throw new GoogleCalendarEnvironmentError();
    const serviceAccount: unknown = JSON.parse(raw);
    if (serviceAccount === null || typeof serviceAccount !== "object" || Array.isArray(serviceAccount)) {
      throw new GoogleCalendarEnvironmentError();
    }
    const record = serviceAccount as Record<string, unknown>;
    if (record.type !== "service_account" || typeof record.client_email !== "string" ||
      !/^[a-z0-9][a-z0-9._-]*@[a-z0-9][a-z0-9-]*\.iam\.gserviceaccount\.com$/u.test(record.client_email) ||
      record.client_email.length > 254 || typeof record.private_key !== "string" ||
      (record.token_uri !== undefined && record.token_uri !== "https://oauth2.googleapis.com/token") ||
      (record.universe_domain !== undefined && record.universe_domain !== "googleapis.com") ||
      (record.private_key_id !== undefined && (typeof record.private_key_id !== "string" ||
        !/^[a-f0-9]{40}$/u.test(record.private_key_id)))) throw new GoogleCalendarEnvironmentError();
    const key = createPrivateKey(record.private_key);
    if (key.asymmetricKeyType !== "rsa" || (key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048 ||
      (key.asymmetricKeyDetails?.modulusLength ?? 0) > 8192) throw new GoogleCalendarEnvironmentError();
    const publicKey = createPublicKey(key).export({ type: "spki", format: "der" });
    const configurationId = createHash("sha256").update(calendarId).update("\0")
      .update(record.client_email).update("\0").update(publicKey).digest("hex");
    return {
      enabled: true, calendarId, serviceAccountEmail: record.client_email, privateKey: record.private_key,
      ...(typeof record.private_key_id === "string" ? { privateKeyId: record.private_key_id } : {}),
      configurationId,
    };
  } catch {
    throw new GoogleCalendarEnvironmentError();
  }
}
