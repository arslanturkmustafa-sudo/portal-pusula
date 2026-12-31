import { NextRequest, NextResponse } from "next/server";

import { authenticateAccountLogin } from "@/features/account";
import {
  createAccountSessionToken,
  createSessionToken,
  sessionCookieName,
  sessionCookieOptions,
} from "@/platform/auth/session";
import {
  PasswordVerificationRuntimeError,
  verifyAdminCredentials,
} from "@/platform/auth/password";
import { runLoginAttemptWithThrottle } from "@/platform/auth/login-throttle";
import { getAuthEnvironment } from "@/platform/config/auth-env";
import { getAuthStorageMode } from "@/platform/config/auth-storage-mode";
import { getDatabaseProbeEnvironment } from "@/platform/config/readiness-env";
import { getPlatformDatabasePool } from "@/platform/database/mysql-platform";
import { correlationIdFromHeaders } from "@/platform/http/correlation-id";
import {
  isSameOriginWriteRequest,
  readBoundedRequestText,
} from "@/platform/http/write-request";
import { requestLogger } from "@/platform/logging/logger";
import { safePortalReturnPath } from "@/platform/navigation/portal-return-path";
import { resolveWorkspace, workspacesEnabled } from "@/platform/workspaces/registry";
import { PRIMARY_WORKSPACE_CODE, WORKSPACE_CODE_PATTERN } from "@/platform/workspaces/identity";
import { reconcilePushDeviceForLogin } from "@/platform/push/subscription-service";
import { pushDeviceCookieName, pushDeviceCookieOptions } from "@/platform/push/device-cookie";
import type { PushDeviceOwner } from "@/platform/push/subscription-repository";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const MAX_FORM_BYTES = 4_096;

type LoginDiagnosticCategory =
  | "auth_database_unavailable"
  | "auth_env_invalid"
  | "auth_scrypt_runtime_error"
  | "credentials_rejected"
  | "login_throttled"
  | "request_body_rejected"
  | "request_content_type_rejected"
  | "request_origin_rejected";

function sameOriginRedirect(location: string): NextResponse {
  return new NextResponse(null, {
    headers: { Location: location },
    status: 303,
  });
}

function failedLogin(
  request: NextRequest,
  category: LoginDiagnosticCategory,
  returnPath = "/",
): NextResponse {
  requestLogger(correlationIdFromHeaders(request.headers)).warn(
    {
      category,
      event: "auth.login.failed",
    },
    `Administrator login failed: ${category}`,
  );
  const safeReturnPath = safePortalReturnPath(returnPath);
  const search = new URLSearchParams({ hata: "1" });
  if (safeReturnPath !== "/") search.set("next", safeReturnPath);
  const response = sameOriginRedirect(`/giris?${search.toString()}`);
  response.headers.set(
    "Cache-Control",
    "private, no-store, max-age=0, must-revalidate",
  );
  return response;
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  if (!isSameOriginWriteRequest(request)) {
    return failedLogin(request, "request_origin_rejected");
  }
  if (
    request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !==
    "application/x-www-form-urlencoded"
  ) {
    return failedLogin(request, "request_content_type_rejected");
  }

  try {
    const body = await readBoundedRequestText(request, MAX_FORM_BYTES);
    const formData = new URLSearchParams(body);
    if (
      [...formData.keys()].some(
        (key) => !["email", "next", "password", "remember", "workspace"].includes(key),
      ) ||
      formData.getAll("email").length !== 1 ||
      formData.getAll("password").length !== 1 ||
      formData.getAll("next").length > 1 ||
      formData.getAll("remember").length > 1 ||
      formData.getAll("workspace").length > 1
    ) {
      return failedLogin(request, "request_body_rejected");
    }
    const email = formData.get("email");
    const password = formData.get("password");
    const returnPath = safePortalReturnPath(formData.get("next"));
    if (
      typeof email !== "string" ||
      typeof password !== "string" ||
      email.length > 254 ||
      password.length < 1 ||
      password.length > 256
    ) {
      return failedLogin(request, "credentials_rejected", returnPath);
    }

    const workspaceCode = formData.get("workspace")?.trim() || PRIMARY_WORKSPACE_CODE;
    if (!WORKSPACE_CODE_PATTERN.test(workspaceCode) || (workspaceCode !== PRIMARY_WORKSPACE_CODE && !workspacesEnabled())) {
      return failedLogin(request, "credentials_rejected", returnPath);
    }
    let environment;
    let storageMode;
    try {
      environment = getAuthEnvironment();
      storageMode = getAuthStorageMode();
    } catch {
      return failedLogin(request, "auth_env_invalid", returnPath);
    }

    let sessionToken: string;
    let rememberSession = false;
    let pushOwner: PushDeviceOwner | null = null;
    try {
      if (storageMode === "environment") {
        if (workspaceCode !== PRIMARY_WORKSPACE_CODE) return failedLogin(request, "credentials_rejected", returnPath);
        if (!(await verifyAdminCredentials(email, password, environment))) {
          return failedLogin(request, "credentials_rejected", returnPath);
        }
        sessionToken = createSessionToken(environment.SESSION_SECRET);
      } else {
        const workspace = workspaceCode === PRIMARY_WORKSPACE_CODE ? undefined : await resolveWorkspace(workspaceCode);
        const pool = getPlatformDatabasePool(workspace?.database ?? getDatabaseProbeEnvironment());
        const loginEnvironment = { ...environment, ...workspace?.bootstrap };
        const attempt = await runLoginAttemptWithThrottle(pool, {
          email,
          sessionSecret: environment.SESSION_SECRET,
          verify: () =>
            authenticateAccountLogin(pool, email, password, loginEnvironment, {
              correlationId: correlationIdFromHeaders(request.headers),
            }),
        });
        if (attempt.status === "blocked") {
          return failedLogin(request, "login_throttled", returnPath);
        }
        if (attempt.status === "rejected") {
          return failedLogin(request, "credentials_rejected", returnPath);
        }
        const account = attempt.value;
        rememberSession = account.role === "owner" && formData.get("remember") === "1";
        pushOwner = { workspaceCode, userAccountId: account.id, credentialVersion: account.credentialVersion };
        sessionToken = createAccountSessionToken(
          environment.SESSION_SECRET,
          account.id,
          account.credentialVersion,
          Date.now(),
          workspaceCode === PRIMARY_WORKSPACE_CODE ? undefined : workspaceCode,
          rememberSession,
        );
      }
    } catch (error) {
      return failedLogin(
        request,
        error instanceof PasswordVerificationRuntimeError
          ? "auth_scrypt_runtime_error"
          : "auth_database_unavailable",
        returnPath,
      );
    }
    const production = process.env.NODE_ENV === "production";
    // Preserve a normal renewed login; fence the device before a different
    // account/workspace takes control of this browser.
    let preservePushDevice: boolean;
    try {
      preservePushDevice = await reconcilePushDeviceForLogin(request.cookies.get(pushDeviceCookieName(production))?.value, pushOwner);
    } catch {
      return failedLogin(request, "auth_database_unavailable", returnPath);
    }
    const response = sameOriginRedirect(returnPath);
    response.cookies.set({
      name: sessionCookieName(production),
      value: sessionToken,
      ...sessionCookieOptions(production, rememberSession),
    });
    if (!preservePushDevice) {
      response.cookies.set({
        name: pushDeviceCookieName(production), value: "", ...pushDeviceCookieOptions(production),
        expires: new Date(0), maxAge: 0,
      });
    }
    response.headers.set(
      "Cache-Control",
      "private, no-store, max-age=0, must-revalidate",
    );
    return response;
  } catch {
    return failedLogin(request, "request_body_rejected");
  }
}
