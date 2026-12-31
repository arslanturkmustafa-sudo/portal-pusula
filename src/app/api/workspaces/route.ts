import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { authenticatePrincipalRequest } from "@/platform/auth/server-auth";
import { isPrimaryWorkspace } from "@/platform/workspaces/identity";
import { workspacesEnabled } from "@/platform/workspaces/registry";
import { createWorkspace, listWorkspaces, updateWorkspace, WorkspaceSetupError } from "@/platform/workspaces/management";
import { isJsonWriteRequest, isSameOriginWriteRequest, readJsonWriteBody } from "@/platform/http/write-request";
import { correlationIdFromHeaders } from "@/platform/http/correlation-id";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
const json = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: { "Cache-Control": "private, no-store" } });
async function authorize(request: NextRequest) {
  const principal = await authenticatePrincipalRequest(request);
  return workspacesEnabled() && principal?.kind === "account" && principal.role === "owner" && isPrimaryWorkspace(principal) ? principal : null;
}
export async function GET(request: NextRequest) {
  if (!await authorize(request)) return json({ status: "forbidden" }, 403);
  try { return json({ workspaces: await listWorkspaces() }); }
  catch { return json({ status: "service_unavailable" }, 503); }
}
async function write(request: NextRequest, create: boolean) {
  const principal = await authorize(request);
  if (!principal || !isSameOriginWriteRequest(request)) return json({ status: "forbidden" }, 403);
  if (!isJsonWriteRequest(request)) return json({ status: "unsupported_media_type" }, 415);
  try {
    const input = await readJsonWriteBody(request, 8192);
    const correlationId = correlationIdFromHeaders(request.headers);
    if (create) return json({ workspace: await createWorkspace(input, principal.accountId, correlationId) }, 201);
    await updateWorkspace(input, principal.accountId, correlationId);
    return json({ status: "ok" });
  } catch (error) {
    if (error instanceof z.ZodError || error instanceof SyntaxError) return json({ status: "validation_error" }, 400);
    if (error instanceof WorkspaceSetupError) return json({ status: error.code }, 409);
    return json({ status: "setup_unavailable" }, 503);
  }
}
export async function POST(request: NextRequest) { return write(request, true); }
export async function PATCH(request: NextRequest) { return write(request, false); }
