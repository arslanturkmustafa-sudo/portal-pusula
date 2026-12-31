import { NextRequest, NextResponse } from "next/server";

import { sessionCookieName, sessionCookieOptions } from "@/platform/auth/session";
import { revokePushDeviceForLogout } from "@/platform/push/subscription-service";
import { pushDeviceCookieName, pushDeviceCookieOptions } from "@/platform/push/device-cookie";
import { isSameOriginWriteRequest } from "@/platform/http/write-request";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(request: NextRequest): Promise<NextResponse> {
  if (!isSameOriginWriteRequest(request)) {
    return NextResponse.json({ status: "forbidden" }, { status: 403, headers: { "Cache-Control": "private, no-store, max-age=0" } });
  }
  const production = process.env.NODE_ENV === "production";
  try {
    await revokePushDeviceForLogout(request.cookies.get(pushDeviceCookieName(production))?.value);
  } catch {
    return NextResponse.json({ status: "service_unavailable" }, {
      status: 503, headers: { "Cache-Control": "private, no-store, max-age=0" },
    });
  }
  const response = new NextResponse(null, {
    headers: { Location: "/giris" },
    status: 303,
  });
  response.cookies.set({
    name: sessionCookieName(production),
    value: "",
    ...sessionCookieOptions(production),
    expires: new Date(0),
    maxAge: 0,
  });
  response.cookies.set({
    name: pushDeviceCookieName(production), value: "", ...pushDeviceCookieOptions(production),
    expires: new Date(0), maxAge: 0,
  });
  response.headers.set(
    "Cache-Control",
    "private, no-store, max-age=0, must-revalidate",
  );
  return response;
}
