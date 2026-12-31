import { NextRequest, NextResponse } from "next/server";

import { authenticatePrincipalRequest } from "@/platform/auth/server-auth";
import { getGoogleCalendarEnvironment } from "@/platform/config/google-calendar-env";
import { getGoogleCalendarSyncStatus } from "@/platform/google-calendar/sync-service";
import { isPrimaryWorkspace } from "@/platform/workspaces/identity";
import { getWorkspaceDatabasePool } from "@/platform/workspaces/registry";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

function json(body: unknown, status = 200): NextResponse {
  return NextResponse.json(body, {
    status,
    headers: {
      "Cache-Control": "private, no-store, max-age=0, must-revalidate",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    },
  });
}

export async function GET(request: NextRequest): Promise<NextResponse> {
  try {
    const principal = await authenticatePrincipalRequest(request);
    if (!principal) return json({ status: "unauthorized" }, 401);
    if (principal.role !== "owner") return json({ status: "forbidden" }, 403);
    if (principal.kind !== "account") return json({ status: "account_setup_required" }, 409);
    if (!isPrimaryWorkspace(principal)) return json({ status: "forbidden" }, 403);
    if (request.nextUrl.search !== "") return json({ status: "validation_error" }, 400);

    let environment: ReturnType<typeof getGoogleCalendarEnvironment>;
    try {
      environment = getGoogleCalendarEnvironment();
    } catch {
      return json({ status: "setup_required", lastSyncedAtUtc: null });
    }
    if (!environment.enabled) return json({ status: "disabled", lastSyncedAtUtc: null });

    const view = await getGoogleCalendarSyncStatus(
      await getWorkspaceDatabasePool(principal),
      environment.configurationId,
    );
    if (!["pending", "synced", "retrying", "attention"].includes(view.status) ||
      !(view.lastSyncedAtUtc === null || (typeof view.lastSyncedAtUtc === "string" &&
        /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/u.test(view.lastSyncedAtUtc) &&
        Number.isFinite(Date.parse(view.lastSyncedAtUtc))))) {
      throw new Error("Calendar status is invalid.");
    }
    // Return only health metadata; calendar/provider identities stay on the server.
    return json({ status: view.status, lastSyncedAtUtc: view.lastSyncedAtUtc });
  } catch {
    return json({ status: "service_unavailable" }, 503);
  }
}
