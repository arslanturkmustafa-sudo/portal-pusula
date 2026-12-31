import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import {
  AccountSessionInvalidError, ManagedUserNotFoundError,
  ManagedUserOwnerProtectedError, ManagedUserVersionConflictError,
  resetManagedUserPassword,
} from "@/features/account/service";
import { resetManagedUserPasswordInputSchema } from "@/features/account/user-management-validation";
import { authenticatePrincipalRequest } from "@/platform/auth/server-auth";
import { getAuthEnvironment } from "@/platform/config/auth-env";
import { correlationIdFromHeaders } from "@/platform/http/correlation-id";
import { isJsonWriteRequest, isSameOriginWriteRequest, readJsonWriteBody } from "@/platform/http/write-request";
import { PlatformInputError } from "@/platform/validation/canonical-identifiers";
import { getWorkspaceDatabasePool } from "@/platform/workspaces/registry";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

function json(status: string, code = 200) {
  return NextResponse.json({ status }, { status: code, headers: {
    "Cache-Control": "private, no-store, max-age=0, must-revalidate",
    "X-Content-Type-Options": "nosniff",
  } });
}

export async function POST(request: NextRequest, context: Readonly<{ params: Promise<{ id: string }> }>) {
  const principal = await authenticatePrincipalRequest(request);
  if (!principal) return json("unauthorized", 401);
  if (principal.kind !== "account" || principal.role !== "owner") return json("forbidden", 403);
  if (!isSameOriginWriteRequest(request)) return json("forbidden", 403);
  if (!isJsonWriteRequest(request)) return json("unsupported_media_type", 415);
  try {
    const { id } = await context.params;
    const input = resetManagedUserPasswordInputSchema.parse(await readJsonWriteBody(request, 4_096));
    await resetManagedUserPassword(await getWorkspaceDatabasePool(principal), id, input, {
      actorId: principal.accountId, actorCredentialVersion: principal.credentialVersion,
      correlationId: correlationIdFromHeaders(request.headers),
      sessionSecret: getAuthEnvironment().SESSION_SECRET,
    });
    return json("password_reset");
  } catch (error) {
    if (error instanceof z.ZodError || error instanceof SyntaxError || error instanceof PlatformInputError) return json("validation_error", 400);
    if (error instanceof AccountSessionInvalidError) return json("unauthorized", 401);
    if (error instanceof ManagedUserNotFoundError) return json("not_found", 404);
    if (error instanceof ManagedUserOwnerProtectedError) return json("owner_protected", 409);
    if (error instanceof ManagedUserVersionConflictError) return json("version_conflict", 409);
    return json("service_unavailable", 503);
  }
}
