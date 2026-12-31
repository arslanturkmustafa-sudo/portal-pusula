import "server-only";

import { getCronEnvironment } from "@/platform/config/cron-env";
import { getDatabaseProbeEnvironment } from "@/platform/config/readiness-env";
import { createConfiguredCronDispatchHandler } from "@/platform/cron/configured-cron-dispatch-core";
import { acquireCronDispatchPermit } from "@/platform/cron/cron-dispatch-gate-repository";
import { getPlatformDatabasePool } from "@/platform/database/mysql-platform";
import { dispatchPlatformWork } from "@/platform/jobs";
import { activeWorkspaceCodes, resolveWorkspace, workspacesEnabled } from "@/platform/workspaces/registry";
import { PRIMARY_WORKSPACE_CODE } from "@/platform/workspaces/identity";

const primaryCronDispatchHandler =
  createConfiguredCronDispatchHandler({
    acquirePermit: acquireCronDispatchPermit,
    dispatch: dispatchPlatformWork,
    getDatabaseEnvironment: getDatabaseProbeEnvironment,
    getEnvironment: getCronEnvironment,
    getPool: getPlatformDatabasePool,
  });

export async function configuredCronDispatchHandler(request: Request): Promise<Response> {
  // Authenticate the exact machine request before reading any tenant registry.
  const primaryResponse = await primaryCronDispatchHandler(request);
  if (primaryResponse.status !== 202 || !workspacesEnabled()) return primaryResponse;
  try {
    const codes = (await activeWorkspaceCodes()).filter((code) => code !== PRIMARY_WORKSPACE_CODE);
    let failed = false;
    // At most two tenant dispatches run concurrently. Each retains its own
    // durable gate, advisory lock, four-second deadline and isolated outbox.
    for (let index = 0; index < codes.length; index += 2) {
      const results = await Promise.allSettled(codes.slice(index, index + 2).map(async (code) => {
        const workspace = await resolveWorkspace(code);
        return createConfiguredCronDispatchHandler({
          acquirePermit: acquireCronDispatchPermit,
          dispatch: (pool, dispatchRequest) => dispatchPlatformWork(pool, { ...dispatchRequest, workspaceCode: code }),
          getDatabaseEnvironment: () => workspace.database, getEnvironment: getCronEnvironment,
          getPool: getPlatformDatabasePool,
        })(request);
      }));
      if (results.some((result) => result.status === "rejected" || result.value.status !== 202)) failed = true;
    }
    if (!failed) return primaryResponse;
  } catch { /* Surface a retryable failure without exposing tenant details. */ }
  return new Response(JSON.stringify({ status: "unavailable" }), { status: 503, headers: primaryResponse.headers });
}
