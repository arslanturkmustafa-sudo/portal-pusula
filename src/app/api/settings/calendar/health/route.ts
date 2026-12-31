import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { authenticatePrincipalRequest } from "@/platform/auth/server-auth";
import { getGoogleCalendarEnvironment } from "@/platform/config/google-calendar-env";
import { getCalendarHealthMonitorStatus } from "@/platform/google-calendar/health-monitor";
import { isPrimaryWorkspace } from "@/platform/workspaces/identity";
import { getWorkspaceDatabasePool } from "@/platform/workspaces/registry";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const instant = z.string().datetime({ offset: false });
const viewSchema = z.object({
  state: z.enum(["healthy", "warning", "starting"]),
  lastCheckedAtUtc: instant.nullable(), lastVerifiedAtUtc: instant.nullable(),
  eligibleDeviceCount: z.number().int().min(0).max(100),
  warningQueued: z.number().int().nonnegative(), recoveryQueued: z.number().int().nonnegative(),
});

function json(body: unknown, status = 200): NextResponse {
  return NextResponse.json(body, { status, headers: {
    "Cache-Control": "private, no-store, max-age=0, must-revalidate",
    "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer",
  } });
}

/** Read-only owner view. No provider calls, queue writes or device addresses. */
export async function GET(request: NextRequest): Promise<NextResponse> {
  try {
    const principal = await authenticatePrincipalRequest(request);
    if (!principal) return json({ status: "unauthorized" }, 401);
    if (principal.role !== "owner") return json({ status: "forbidden" }, 403);
    if (principal.kind !== "account") return json({ status: "account_setup_required" }, 409);
    if (!isPrimaryWorkspace(principal)) return json({ status: "forbidden" }, 403);
    if (request.nextUrl.search !== "") return json({ status: "validation_error" }, 400);
    let environment: ReturnType<typeof getGoogleCalendarEnvironment>;
    try { environment = getGoogleCalendarEnvironment(); }
    catch { return json({ status: "setup_required" }, 409); }
    if (!environment.enabled) return json({ status: "disabled" }, 409);
    const view = viewSchema.parse(await getCalendarHealthMonitorStatus(
      await getWorkspaceDatabasePool(principal), environment.configurationId,
      { userAccountId: principal.accountId, credentialVersion: principal.credentialVersion },
    ));
    return json({ status: "ready", ...view });
  } catch { return json({ status: "service_unavailable" }, 503); }
}
