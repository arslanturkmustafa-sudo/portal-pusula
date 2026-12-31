// @vitest-environment node
import { createECDH } from "node:crypto";
import { describe, expect, it } from "vitest";
import { parsePushEnvironment, PushEnvironmentError } from "./push-env.schema";

function configuration() {
  const curve = createECDH("prime256v1");
  curve.setPrivateKey(Buffer.alloc(32, 7));
  return { PUSH_NOTIFICATIONS_ENABLED: "true", VAPID_PUBLIC_KEY: curve.getPublicKey().toString("base64url"),
    VAPID_PRIVATE_KEY: curve.getPrivateKey().toString("base64url"), VAPID_SUBJECT: "mailto:notifications@example.test" };
}

describe("push configuration", () => {
  it("stays disabled without parsing or exposing unused credentials", () => {
    expect(parsePushEnvironment({ VAPID_PRIVATE_KEY: "unused-secret" })).toEqual({ enabled: false });
    expect(parsePushEnvironment({ PUSH_NOTIFICATIONS_ENABLED: "false", VAPID_PRIVATE_KEY: "unused-secret" })).toEqual({ enabled: false });
  });
  it("accepts a matching P-256 pair and derives its stable fingerprint", () => {
    const input = configuration();
    const result = parsePushEnvironment(input);
    expect(result).toMatchObject({ enabled: true, publicKey: input.VAPID_PUBLIC_KEY, subject: input.VAPID_SUBJECT });
    expect(result.enabled && result.keyId).toMatch(/^[0-9a-f]{16}$/u);
  });
  it.each([
    { PUSH_NOTIFICATIONS_ENABLED: "TRUE" }, { VAPID_PRIVATE_KEY: Buffer.alloc(32, 8).toString("base64url") },
    { VAPID_SUBJECT: "https://localhost" }, { VAPID_SUBJECT: "mailto:invalid" }, { VAPID_PUBLIC_KEY: "off-curve" },
  ])("rejects unsafe configuration without including secret values", (overrides) => {
    try { parsePushEnvironment({ ...configuration(), ...overrides }); expect.unreachable(); }
    catch (error) {
      expect(error).toBeInstanceOf(PushEnvironmentError);
      expect(String(error)).toBe("PushEnvironmentError: Push environment configuration is invalid.");
      expect(JSON.stringify(error)).not.toContain(configuration().VAPID_PRIVATE_KEY);
    }
  });
});
