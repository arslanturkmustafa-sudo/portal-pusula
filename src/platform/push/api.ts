import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { z } from "zod";
import { authenticatePrincipalRequest } from "@/platform/auth/server-auth";
import { isJsonWriteRequest, isSameOriginWriteRequest } from "@/platform/http/write-request";
import { PRIMARY_WORKSPACE_CODE } from "@/platform/workspaces/identity";
import { PushSettingsError, PushValidationError } from "./subscription-service";

export function pushJson(body: unknown, status = 200): NextResponse {
  const response = NextResponse.json(body, { status });
  response.headers.set("Cache-Control", "private, no-store, max-age=0, must-revalidate");
  response.headers.set("X-Content-Type-Options", "nosniff");
  return response;
}

export async function authorizePushOwner(request: NextRequest) {
  const principal = await authenticatePrincipalRequest(request);
  if (!principal) return { response: pushJson({ status: "unauthorized" }, 401) } as const;
  if (principal.role !== "owner") return { response: pushJson({ status: "forbidden" }, 403) } as const;
  if (principal.kind !== "account") return { response: pushJson({ status: "account_setup_required" }, 409) } as const;
  if (request.nextUrl.search !== "") return { response: pushJson({ status: "validation_error" }, 400) } as const;
  return { principal, owner: { workspaceCode: principal.workspace?.code ?? PRIMARY_WORKSPACE_CODE,
    userAccountId: principal.accountId, credentialVersion: principal.credentialVersion } } as const;
}

export function pushWriteRejection(request: NextRequest): NextResponse | null {
  if (!isSameOriginWriteRequest(request)) return pushJson({ status: "forbidden" }, 403);
  if (!isJsonWriteRequest(request)) return pushJson({ status: "unsupported_media_type" }, 415);
  return null;
}

export function pushApiError(error: unknown): NextResponse {
  if (error instanceof z.ZodError || error instanceof SyntaxError || error instanceof PushValidationError) {
    return pushJson({ status: "validation_error" }, 400);
  }
  if (error instanceof PushSettingsError) {
    const response = pushJson({ status: error.code }, error.code === "rate_limited" ? 429 : 409);
    if (error.code === "rate_limited") response.headers.set("Retry-After", "60");
    return response;
  }
  return pushJson({ status: "service_unavailable" }, 503);
}
