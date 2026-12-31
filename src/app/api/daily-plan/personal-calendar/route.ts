import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

import { buildPersonalCalendarIcs } from "@/features/daily-plan/personal-calendar";
import { getPersonalCalendarVisits, personalCalendarQuerySchema } from "@/features/daily-plan/personal-calendar-service";
import { authenticateAdminRequest } from "@/platform/auth/server-auth";
import { correlationIdFromHeaders } from "@/platform/http/correlation-id";
import { requestLogger } from "@/platform/logging/logger";
import { primaryWorkspace } from "@/platform/workspaces/identity";
import { getWorkspaceDatabasePool } from "@/platform/workspaces/registry";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request: NextRequest): Promise<NextResponse> {
  const correlationId = correlationIdFromHeaders(request.headers);
  const headers = new Headers({
    "Cache-Control": "private, no-store, max-age=0, must-revalidate",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "X-Correlation-ID": correlationId,
  });
  const json = (status: string, code: number) => NextResponse.json({ status }, { status: code, headers });
  const principal = await authenticateAdminRequest(request);
  if (!principal) return json("unauthorized", 401);
  if (principal.role !== "owner") return json("forbidden", 403);
  try {
    const entries = [...request.nextUrl.searchParams.entries()];
    if (new Set(entries.map(([key]) => key)).size !== entries.length) return json("validation_error", 400);
    const input = personalCalendarQuerySchema.parse(Object.fromEntries(entries));
    const visits = await getPersonalCalendarVisits(await getWorkspaceDatabasePool(principal), input);
    const body = buildPersonalCalendarIcs(visits, principal.workspace ?? primaryWorkspace);
    headers.set("Content-Type", "text/calendar; charset=utf-8");
    headers.set("Content-Disposition", 'attachment; filename="portal-pusula-kisisel-hatirlatmalar.ics"');
    return new NextResponse(body, { status: 200, headers });
  } catch (error) {
    if (error instanceof z.ZodError) return json("validation_error", 400);
    requestLogger(correlationId).error({
      event: "daily_plan.personal_calendar_failed", pathname: "/api/daily-plan/personal-calendar",
    }, "Personal calendar export failed.");
    return json("service_unavailable", 503);
  }
}
