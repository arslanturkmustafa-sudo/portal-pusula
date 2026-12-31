import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { authenticatePrincipalRequest } from "@/platform/auth/server-auth";
import { ManualCalendarSyncError, requestManualGoogleCalendarSync } from "@/platform/google-calendar/manual-sync";
import { isJsonWriteRequest, isSameOriginWriteRequest, readJsonWriteBody } from "@/platform/http/write-request";
import { isPrimaryWorkspace } from "@/platform/workspaces/identity";
import { getWorkspaceDatabasePool } from "@/platform/workspaces/registry";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
const emptyBody = z.object({}).strict();
function json(body: unknown, status: number, retryAfter?: number): NextResponse {
  return NextResponse.json(body, { status, headers: {
    "Cache-Control": "private, no-store, max-age=0, must-revalidate",
    "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer",
    ...(retryAfter === undefined ? {} : { "Retry-After": String(retryAfter) }),
  } });
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  try {
    const principal = await authenticatePrincipalRequest(request);
    if (!principal) return json({ status: "unauthorized" }, 401);
    if (principal.role !== "owner") return json({ status: "forbidden" }, 403);
    if (principal.kind !== "account") return json({ status: "account_setup_required" }, 409);
    if (!isPrimaryWorkspace(principal)) return json({ status: "forbidden" }, 403);
    if (request.nextUrl.search !== "") return json({ status: "validation_error" }, 400);
    if (!isSameOriginWriteRequest(request)) return json({ status: "forbidden" }, 403);
    if (!isJsonWriteRequest(request)) return json({ status: "unsupported_media_type" }, 415);
    emptyBody.parse(await readJsonWriteBody(request, 256));
    const pool = await getWorkspaceDatabasePool(principal);
    const now = new Date();
    const result = await requestManualGoogleCalendarSync(pool, now);
    if (result.status === "cooldown") return json({ status: "rate_limited" }, 429, result.retryAfterSeconds);
    return json({ status: "queued", requestedAtUtc: now.toISOString() }, 202);
  } catch (error) {
    if (error instanceof z.ZodError || error instanceof SyntaxError) return json({ status: "validation_error" }, 400);
    if (error instanceof ManualCalendarSyncError && error.code === "disabled") return json({ status: "disabled" }, 409);
    return json({ status: "service_unavailable" }, 503);
  }
}
