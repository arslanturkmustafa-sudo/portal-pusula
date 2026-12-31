// The user runs this locally with a key already downloaded from Google Cloud.
// This helper does not create keys, sign tokens, call Google or print secrets.
import { createPrivateKey } from "node:crypto";
import { readFile, stat, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const MAX_DOCUMENT_BYTES = 16_384;
const defaultDestination = fileURLToPath(new URL("../../.env.google-calendar.local", import.meta.url));

export class ServiceAccountPreparationError extends Error {
  constructor(code = "invalid") {
    super(code === "exists"
      ? "Yerel Google Takvim dosyası zaten var; mevcut dosya değiştirilmedi."
      : "Google Takvim yapılandırması hazırlanamadı. Dosya ve takvim kimliğini kendi güvenli oturumunuzda kontrol edin.");
    this.name = "ServiceAccountPreparationError";
  }
}

export function serviceAccountEnvironmentText(rawDocument, calendarId) {
  try {
    if (typeof rawDocument !== "string" || Buffer.byteLength(rawDocument, "utf8") > MAX_DOCUMENT_BYTES ||
      typeof calendarId !== "string" || calendarId.length > 254 ||
      !/^[a-z0-9._+-]+@group\.calendar\.google\.com$/u.test(calendarId)) throw new Error();
    const record = JSON.parse(rawDocument);
    if (!record || typeof record !== "object" || Array.isArray(record) || record.type !== "service_account" ||
      typeof record.client_email !== "string" || record.client_email.length > 254 ||
      !/^[a-z0-9][a-z0-9._-]*@[a-z0-9][a-z0-9-]*\.iam\.gserviceaccount\.com$/u.test(record.client_email) ||
      typeof record.private_key !== "string" ||
      (record.token_uri !== undefined && record.token_uri !== "https://oauth2.googleapis.com/token") ||
      (record.universe_domain !== undefined && record.universe_domain !== "googleapis.com") ||
      (record.private_key_id !== undefined && (typeof record.private_key_id !== "string" ||
        !/^[a-f0-9]{40}$/u.test(record.private_key_id)))) throw new Error();
    const key = createPrivateKey(record.private_key);
    const bits = key.asymmetricKeyDetails?.modulusLength ?? 0;
    if (key.asymmetricKeyType !== "rsa" || bits < 2048 || bits > 8192) throw new Error();
    // Re-export the same key as canonical PEM, dropping ignored source fields
    // and any leading text that could otherwise escape .env quoting.
    const account = {
      type: "service_account",
      client_email: record.client_email,
      private_key: String(key.export({ type: "pkcs8", format: "pem" })),
      ...(typeof record.private_key_id === "string" ? { private_key_id: record.private_key_id } : {}),
      token_uri: "https://oauth2.googleapis.com/token",
      universe_domain: "googleapis.com",
    };
    const compactJson = JSON.stringify(account);
    if (compactJson.includes("'") || /[\r\n]/u.test(compactJson)) throw new Error();
    return [
      "# User-prepared local credentials. Do not commit, upload or share this file.",
      "GOOGLE_CALENDAR_SYNC_ENABLED=false",
      `GOOGLE_CALENDAR_ID=${calendarId}`,
      `GOOGLE_CALENDAR_SERVICE_ACCOUNT_JSON='${compactJson}'`,
      "",
    ].join("\n");
  } catch {
    throw new ServiceAccountPreparationError();
  }
}

export async function prepareServiceAccountEnvironment({ keyPath, calendarId, destination = defaultDestination }) {
  try {
    const metadata = await stat(keyPath);
    if (!metadata.isFile() || metadata.size < 1 || metadata.size > MAX_DOCUMENT_BYTES) throw new Error();
    const document = await readFile(keyPath, "utf8");
    const content = serviceAccountEnvironmentText(document, calendarId);
    await writeFile(destination, content, { encoding: "utf8", flag: "wx", mode: 0o600 });
  } catch (error) {
    throw new ServiceAccountPreparationError(error?.code === "EEXIST" ? "exists" : "invalid");
  }
}

async function main() {
  if (process.argv.length !== 3) {
    console.error("Kullanım: node ops/google-calendar-sync/prepare-service-account.mjs <indirilen-json-dosyasının-yolu>");
    process.exitCode = 1;
    return;
  }
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const calendarId = await prompt.question("Mevcut özel Portal Pusula takviminin Takvim Kimliği: ");
    await prepareServiceAccountEnvironment({ keyPath: process.argv[2], calendarId: calendarId.trim() });
    console.log("Hazır: .env.google-calendar.local. Eşitleme bayrağı kapalı bırakıldı.");
    console.log("Dosyayı kendi güvenli oturumunuzda açıp değerleri Hostinger alanlarına girin. JSON değerinin dış tek tırnaklarını panel alanına almayın. Dosyayı sohbete göndermeyin.");
  } catch (error) {
    console.error(error instanceof ServiceAccountPreparationError ? error.message : "Google Takvim yapılandırması hazırlanamadı.");
    process.exitCode = 1;
  } finally {
    prompt.close();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
