import { z } from "zod";

export function pushDeviceCookieName(production = process.env.NODE_ENV === "production"): string {
  return production ? "__Host-portal-push-device" : "portal-push-device";
}

export function pushDeviceCookieOptions(production = process.env.NODE_ENV === "production") {
  return { httpOnly: true, secure: production, sameSite: "lax" as const, path: "/", maxAge: 31_536_000 };
}

export function parsePushDeviceCookie(value: string | undefined): string | null {
  const parsed = z.uuid().safeParse(value);
  return parsed.success && parsed.data === parsed.data.toLowerCase() ? parsed.data : null;
}
