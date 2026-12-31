import assert from "node:assert/strict";
import { generateKeyPairSync, createPublicKey } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import test from "node:test";

import { prepareServiceAccountEnvironment, serviceAccountEnvironmentText, ServiceAccountPreparationError } from "./prepare-service-account.mjs";

// Synthetic test-only key; no real service-account document is loaded.
const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
const privateKey = String(pair.privateKey.export({ type: "pkcs8", format: "pem" }));
const account = { type: "service_account", client_email: "test-sync@test-project.iam.gserviceaccount.com",
  private_key: privateKey, private_key_id: "a".repeat(40), token_uri: "https://oauth2.googleapis.com/token" };
const calendarId = "test-calendar@group.calendar.google.com";

test("prepares one-line quoted JSON with the same private key and disabled flag", () => {
  const text = serviceAccountEnvironmentText(JSON.stringify({ ...account, unexpected: "ignored'\nINJECTED=true" }), calendarId);
  assert.ok(text.includes("GOOGLE_CALENDAR_SYNC_ENABLED=false\n"));
  const line = text.split("\n").find((value) => value.startsWith("GOOGLE_CALENDAR_SERVICE_ACCOUNT_JSON="));
  const rawValue = line.slice("GOOGLE_CALENDAR_SERVICE_ACCOUNT_JSON=".length);
  assert.equal(rawValue[0], "'"); assert.equal(rawValue.at(-1), "'");
  const prepared = JSON.parse(rawValue.slice(1, -1));
  assert.deepEqual(createPublicKey(prepared.private_key).export({ type: "spki", format: "der" }),
    pair.publicKey.export({ type: "spki", format: "der" }));
  assert.equal(prepared.unexpected, undefined); assert.ok(!text.includes("INJECTED"));
});

test("rejects wrong account destinations and unsafe documents without echoing values", () => {
  for (const input of [
    { ...account, token_uri: "https://attacker.test/private-token" },
    { ...account, universe_domain: "attacker.test" },
    { ...account, client_email: "personal@example.test" },
    { ...account, private_key: "private-key-sentinel" },
    { ...account, private_key_id: "not-canonical" },
  ]) {
    assert.throws(() => serviceAccountEnvironmentText(JSON.stringify(input), calendarId), (error) => {
      assert.ok(error instanceof ServiceAccountPreparationError);
      assert.ok(!String(error).includes("sentinel")); assert.ok(!String(error).includes("attacker.test")); return true;
    });
  }
  assert.throws(() => serviceAccountEnvironmentText(JSON.stringify(account), "primary"), ServiceAccountPreparationError);
  assert.throws(() => serviceAccountEnvironmentText("x".repeat(16_385), calendarId), ServiceAccountPreparationError);
});

test("writes exclusively and preserves an existing local file", async () => {
  const directory = await mkdtemp(join(tmpdir(), "portal-calendar-helper-test-"));
  try {
    const keyPath = join(directory, "synthetic.json");
    const destination = join(directory, ".env.google-calendar.local");
    await writeFile(keyPath, JSON.stringify(account));
    await prepareServiceAccountEnvironment({ keyPath, calendarId, destination });
    const first = await readFile(destination, "utf8");
    await assert.rejects(prepareServiceAccountEnvironment({ keyPath, calendarId, destination }), /zaten var/u);
    assert.equal(await readFile(destination, "utf8"), first);
  } finally {
    assert.equal(dirname(resolve(directory)), resolve(tmpdir()));
    assert.ok(basename(directory).startsWith("portal-calendar-helper-test-"));
    await rm(directory, { recursive: true, force: true });
  }
});
