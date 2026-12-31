// @vitest-environment node
import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { GoogleCalendarEnvironmentError, parseGoogleCalendarEnvironment } from "./google-calendar-env.schema";

const key = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
function configuration() {
  return { GOOGLE_CALENDAR_SYNC_ENABLED: "true", GOOGLE_CALENDAR_ID: "portal-test@group.calendar.google.com",
    GOOGLE_CALENDAR_SERVICE_ACCOUNT_JSON: JSON.stringify({ type: "service_account", client_email: "sync@test-project.iam.gserviceaccount.com",
      private_key: key, token_uri: "https://oauth2.googleapis.com/token", universe_domain: "googleapis.com" }) };
}

describe("Google Calendar server configuration", () => {
  it("ignores unused keys while disabled", () => {
    expect(parseGoogleCalendarEnvironment({ GOOGLE_CALENDAR_SERVICE_ACCOUNT_JSON: "unparsed" })).toEqual({ enabled: false });
    expect(parseGoogleCalendarEnvironment({ GOOGLE_CALENDAR_SYNC_ENABLED: "false", GOOGLE_CALENDAR_SERVICE_ACCOUNT_JSON: "unparsed" })).toEqual({ enabled: false });
  });
  it("binds the fingerprint to both the secondary calendar and the signing identity", () => {
    const first = parseGoogleCalendarEnvironment(configuration());
    const changed = parseGoogleCalendarEnvironment({ ...configuration(), GOOGLE_CALENDAR_ID: "other@group.calendar.google.com" });
    if (!first.enabled || !changed.enabled) throw Error("Fixture must be enabled");
    expect(first.configurationId).toMatch(/^[a-f0-9]{64}$/u);
    expect(first.configurationId).not.toBe(changed.configurationId);
    expect(first.serviceAccountEmail).toBe("sync@test-project.iam.gserviceaccount.com");
  });
  it.each(["primary", "owner@gmail.com", "https://evil.example/", "calendar@group.calendar.google.com\r\nAuthorization: injected"])("rejects nonsecondary calendar target %s", (id) => {
    expect(() => parseGoogleCalendarEnvironment({ ...configuration(), GOOGLE_CALENDAR_ID: id })).toThrow(GoogleCalendarEnvironmentError);
  });
  it.each([
    { token_uri: "https://attacker.example/token" }, { universe_domain: "attacker.example" },
    { type: "authorized_user" }, { client_email: "someone@gmail.com" }, { private_key: "private-secret-invalid" },
  ])("fails closed with a generic, credential-free error", (change) => {
    const input = configuration();
    input.GOOGLE_CALENDAR_SERVICE_ACCOUNT_JSON = JSON.stringify({ ...JSON.parse(input.GOOGLE_CALENDAR_SERVICE_ACCOUNT_JSON), ...change });
    try { parseGoogleCalendarEnvironment(input); expect.unreachable(); }
    catch (error) { expect(String(error)).toBe("GoogleCalendarEnvironmentError: Google Calendar configuration is invalid."); }
  });
  it("rejects non-RSA and weak signing keys", () => {
    for (const invalid of [generateKeyPairSync("ed25519").privateKey, generateKeyPairSync("rsa", { modulusLength: 1024 }).privateKey]) {
      const input = configuration();
      input.GOOGLE_CALENDAR_SERVICE_ACCOUNT_JSON = JSON.stringify({ ...JSON.parse(input.GOOGLE_CALENDAR_SERVICE_ACCOUNT_JSON),
        private_key: invalid.export({ type: "pkcs8", format: "pem" }).toString() });
      expect(() => parseGoogleCalendarEnvironment(input)).toThrow(GoogleCalendarEnvironmentError);
    }
  });
});
