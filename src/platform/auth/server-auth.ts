import { CUSTOMER_SCOPED_PERMISSIONS, type CustomerScope } from "./customer-access";
import { PROJECT_SCOPED_PERMISSIONS, type ProjectScope } from "./project-access";
import "server-only";
import { cache } from "react";

import { cookies, headers } from "next/headers";
import type { NextRequest } from "next/server";

import {
  canUseLegacySession,
  validateAccountPrincipalSession,
} from "@/features/account";
import { developmentAuthenticationBypassAllowed } from "@/platform/auth/development-bypass";
import {
  hasPermission,
  PERMISSION_CODES,
  type PermissionCode,
} from "@/platform/auth/permissions";
import {
  parseSessionToken,
  sessionCookieName,
} from "@/platform/auth/session";
import { getAuthEnvironment } from "@/platform/config/auth-env";
import { getAuthStorageMode } from "@/platform/config/auth-storage-mode";
import { getDatabaseProbeEnvironment } from "@/platform/config/readiness-env";
import { getPlatformDatabasePool } from "@/platform/database/mysql-platform";
import { resolveWorkspace } from "@/platform/workspaces/registry";
import type { WorkspaceIdentity } from "@/platform/workspaces/identity";

type OwnerPrincipal = Readonly<{
  displayName: string;
  email: string;
  permissions: readonly PermissionCode[];
  role: "owner";
}>;

export type AuthenticatedPrincipal = { projectIds?: ProjectScope; customerIds?: CustomerScope; workspace?: WorkspaceIdentity } & (
  | (OwnerPrincipal & Readonly<{ kind: "development" }>)
  | (OwnerPrincipal & Readonly<{ kind: "legacy" }>)
  | Readonly<{
      accountId: string;
      credentialVersion: number;
      displayName: string;
      email: string;
      kind: "account";
      passwordChangedAtUtc: string;
      permissions: readonly PermissionCode[];
      role: "member" | "owner";
    }>);

/** @deprecated Use AuthenticatedPrincipal for new authorization code. */
export type AuthenticatedAdmin = AuthenticatedPrincipal;

function hostnameFromHostHeader(host: string | null): string {
  if (!host) return "";
  try {
    return new URL(`http://${host}`).hostname;
  } catch {
    return "";
  }
}

export function isDevelopmentAuthenticationBypassed(hostname: string): boolean {
  return developmentAuthenticationBypassAllowed(hostname);
}

function ownerPrincipal(
  kind: "development" | "legacy",
  email: string,
): AuthenticatedPrincipal {
  return {
    displayName: kind === "development" ? "Yerel geliştirici" : "Portal Yöneticisi",
    email,
    kind,
    permissions: PERMISSION_CODES,
    role: "owner",
  };
}

async function authenticateToken(
  token: string,
  hostname: string,
): Promise<AuthenticatedPrincipal | null> {
  if (developmentAuthenticationBypassAllowed(hostname)) {
    return ownerPrincipal("development", "development@localhost");
  }

  try {
    const environment = getAuthEnvironment();
    const storageMode = getAuthStorageMode();
    const session = parseSessionToken(token, environment.SESSION_SECRET);
    if (!session) return null;

    if (session.kind === "legacy") {
      if (storageMode === "environment") {
        return ownerPrincipal("legacy", environment.ADMIN_EMAIL);
      }
      const pool = getPlatformDatabasePool(getDatabaseProbeEnvironment());
      return (await canUseLegacySession(pool))
        ? ownerPrincipal("legacy", environment.ADMIN_EMAIL)
        : null;
    }

    if (storageMode === "environment") return null;
    const workspace = session.workspaceCode ? await resolveWorkspace(session.workspaceCode) : undefined;
    const pool = getPlatformDatabasePool(workspace?.database ?? getDatabaseProbeEnvironment());
    const access = await validateAccountPrincipalSession(
      pool,
      session.accountId,
      session.credentialVersion,
    );
    return access
      ? {
          accountId: access.account.id,
          credentialVersion: access.account.credentialVersion,
          displayName: access.account.displayName,
          email: access.account.email,
          kind: "account",
          passwordChangedAtUtc: access.account.passwordChangedAtUtc,
          projectIds: access.account.role === "owner" ? null : access.projectIds ?? null,
          customerIds: access.account.role === "owner" ? null : access.customerIds ?? null,
          permissions: access.account.role === "owner" ? access.permissions : access.permissions.filter((code) =>
            (access.projectIds == null || PROJECT_SCOPED_PERMISSIONS.includes(code)) &&
            (access.customerIds == null || CUSTOMER_SCOPED_PERMISSIONS.includes(code))),
          role: access.account.role,
          ...(workspace ? { workspace: { code: workspace.code, displayName: workspace.displayName } } : {}),
        }
      : null;
  } catch {
    return null;
  }
}

export function authenticatePrincipalRequest(
  request: NextRequest,
): Promise<AuthenticatedPrincipal | null> {
  return authenticateToken(
    request.cookies.get(sessionCookieName())?.value ?? "",
    request.nextUrl.hostname,
  );
}

export function authenticateAdminRequest(
  request: NextRequest,
): Promise<AuthenticatedAdmin | null>;
export function authenticateAdminRequest(
  request: NextRequest,
  permission: PermissionCode,
): Promise<AuthenticatedPrincipal | null>;
export async function authenticateAdminRequest(
  request: NextRequest,
  permission?: PermissionCode,
): Promise<AuthenticatedPrincipal | null> {
  const principal = await authenticatePrincipalRequest(request);
  if (permission) {
    return principal && hasPermission(principal, permission) ? principal : null;
  }
  return principal?.role === "owner" ? principal : null;
}

export async function isAdminAuthenticated(
  request: NextRequest,
  permission?: PermissionCode,
): Promise<boolean> {
  return permission
    ? (await authenticateAdminRequest(request, permission)) !== null
    : (await authenticateAdminRequest(request)) !== null;
}

// Deduplicate layout/page/gate checks only within this server render. Each new
// request still checks the database so revocations take effect immediately.
export const authenticateCurrentPrincipal = cache(async (): Promise<AuthenticatedPrincipal | null> => {
  const [cookieStore, headerStore] = await Promise.all([cookies(), headers()]);
  return authenticateToken(
    cookieStore.get(sessionCookieName())?.value ?? "",
    hostnameFromHostHeader(headerStore.get("host")),
  );
});

export async function authenticateCurrentAdmin(): Promise<AuthenticatedAdmin | null> {
  const principal = await authenticateCurrentPrincipal();
  return principal?.role === "owner" ? principal : null;
}

export async function isCurrentAdminAuthenticated(): Promise<boolean> {
  return (await authenticateCurrentAdmin()) !== null;
}
