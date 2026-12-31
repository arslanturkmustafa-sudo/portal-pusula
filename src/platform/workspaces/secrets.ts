import "server-only";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

function encryptionKey(value = process.env.WORKSPACE_ENCRYPTION_KEY): Buffer {
  if (!value || !/^[A-Za-z0-9_-]{43}$/u.test(value)) throw new Error("Workspace encryption key is unavailable.");
  const key = Buffer.from(value, "base64url");
  if (key.length !== 32 || key.toString("base64url") !== value) throw new Error("Workspace encryption key is invalid.");
  return key;
}

export function encryptWorkspaceCredentials(code: string, value: string, key?: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(key), iv);
  cipher.setAAD(Buffer.from(`portal-workspace:${code}`, "utf8"));
  const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), ciphertext.toString("base64url")].join(".");
}

export function decryptWorkspaceCredentials(code: string, value: string, key?: string): string {
  try {
    const [version, nonce, tag, ciphertext, extra] = value.split(".");
    if (version !== "v1" || extra !== undefined || !nonce || !tag || !ciphertext) throw new Error();
    const iv = Buffer.from(nonce, "base64url");
    const authTag = Buffer.from(tag, "base64url");
    if (iv.length !== 12 || authTag.length !== 16) throw new Error();
    const decipher = createDecipheriv("aes-256-gcm", encryptionKey(key), iv);
    decipher.setAAD(Buffer.from(`portal-workspace:${code}`, "utf8"));
    decipher.setAuthTag(authTag);
    return Buffer.concat([decipher.update(Buffer.from(ciphertext, "base64url")), decipher.final()]).toString("utf8");
  } catch {
    throw new Error("Workspace credentials are unavailable.");
  }
}
