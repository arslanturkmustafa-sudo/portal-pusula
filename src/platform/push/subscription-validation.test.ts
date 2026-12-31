// @vitest-environment node
import { createECDH } from "node:crypto";
import { describe, expect, it } from "vitest";
import { isAllowedPushEndpoint, isSafePushPath, pushSubscriptionSchema, utcInstantMilliseconds } from "./subscription-validation";

describe("push destination boundary", () => {
  it.each(["https://fcm.googleapis.com/wp/test", "https://updates.push.services.mozilla.com/wpush/v2/test", "https://web.push.apple.com/Q/test"])("accepts browser service %s", (endpoint) => {
    expect(isAllowedPushEndpoint(endpoint)).toBe(true);
  });
  it.each(["http://fcm.googleapis.com/wp/test", "https://127.0.0.1/x", "https://localhost/x", "https://fcm.googleapis.com.attacker.test/x",
    "https://fcm.googleapis.com@attacker.test/x", "https://attacker.test@fcm.googleapis.com/x", "https://fcm.googleapis.com:8443/x",
    "https://web.push.apple.com/x#token", "https://fcm.googleapis.com\\@attacker.test/x", " https://fcm.googleapis.com/x"])("rejects server-side request destination %s", (endpoint) => {
    expect(isAllowedPushEndpoint(endpoint)).toBe(false);
  });
  it("rejects encryption keys with wrong length, alternate encodings or invalid curve points", () => {
    const curve = createECDH("prime256v1"); curve.setPrivateKey(Buffer.alloc(32, 9));
    const subscription = { endpoint: "https://fcm.googleapis.com/wp/test", expirationTime: null,
      keys: { p256dh: curve.getPublicKey().toString("base64url"), auth: Buffer.alloc(16, 1).toString("base64url") } };
    expect(pushSubscriptionSchema.safeParse(subscription).success).toBe(true);
    expect(pushSubscriptionSchema.safeParse({ ...subscription, keys: { ...subscription.keys, auth: `${subscription.keys.auth}==` } }).success).toBe(false);
    expect(pushSubscriptionSchema.safeParse({ ...subscription, keys: { ...subscription.keys, p256dh: Buffer.alloc(65, 4).toString("base64url") } }).success).toBe(false);
  });
  it("accepts UTC SQL and ISO instants but rejects impossible or local dates", () => {
    expect(utcInstantMilliseconds("2026-11-14 07:30:00.000000")).toBe(Date.parse("2026-11-14T07:30:00Z"));
    expect(utcInstantMilliseconds("2026-11-14T07:30:00.000Z")).toBe(Date.parse("2026-11-14T07:30:00Z"));
    expect(utcInstantMilliseconds("2026-02-30T07:30:00Z")).toBeNaN();
    expect(utcInstantMilliseconds("2026-11-14T10:30:00+03:00")).toBeNaN();
  });
  it("allows only same-origin notification navigation", () => {
    expect(isSafePushPath("/gunum?date=2026-11-14")).toBe(true);
    for (const path of ["//evil.test", "/\\evil.test", "https://evil.test", "/\n/evil.test"]) expect(isSafePushPath(path)).toBe(false);
  });
});
