import { createECDH, createHash } from "node:crypto";

export type PushEnvironment = Readonly<{ enabled: false }> | Readonly<{
  enabled: true;
  publicKey: string;
  privateKey: string;
  subject: string;
  keyId: string;
}>;

export class PushEnvironmentError extends Error {
  constructor() {
    super("Push environment configuration is invalid.");
    this.name = "PushEnvironmentError";
  }
}

function keyBytes(value: string | undefined, length: number): Buffer {
  if (!value || !/^[A-Za-z0-9_-]+$/u.test(value)) throw new PushEnvironmentError();
  const bytes = Buffer.from(value, "base64url");
  if (bytes.length !== length || bytes.toString("base64url") !== value) throw new PushEnvironmentError();
  return bytes;
}

export function parsePushEnvironment(input: Record<string, string | undefined>): PushEnvironment {
  const enabled = input.PUSH_NOTIFICATIONS_ENABLED;
  if (enabled === undefined || enabled === "" || enabled === "false") return { enabled: false };
  if (enabled !== "true") throw new PushEnvironmentError();
  try {
    const publicBytes = keyBytes(input.VAPID_PUBLIC_KEY, 65);
    const privateBytes = keyBytes(input.VAPID_PRIVATE_KEY, 32);
    const curve = createECDH("prime256v1");
    curve.setPrivateKey(privateBytes);
    if (publicBytes[0] !== 4 || !curve.getPublicKey().equals(publicBytes)) throw new PushEnvironmentError();
    const subject = input.VAPID_SUBJECT;
    if (!subject || subject.length > 254 || /[\s\r\n]/u.test(subject)) throw new PushEnvironmentError();
    const uri = new URL(subject);
    if (uri.protocol === "mailto:") {
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/u.test(uri.pathname) || uri.search || uri.hash) throw new PushEnvironmentError();
    } else if (uri.protocol !== "https:" || !uri.hostname.includes(".") || uri.username || uri.password || uri.port || uri.hash) {
      throw new PushEnvironmentError();
    }
    return { enabled: true, publicKey: publicBytes.toString("base64url"), privateKey: privateBytes.toString("base64url"),
      subject, keyId: createHash("sha256").update(publicBytes).digest("hex").slice(0, 16) };
  } catch {
    throw new PushEnvironmentError();
  }
}
