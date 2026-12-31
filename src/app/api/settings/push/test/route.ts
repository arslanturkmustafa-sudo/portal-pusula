import { NextRequest } from "next/server";
import { readJsonWriteBody } from "@/platform/http/write-request";
import { authorizePushOwner, pushApiError, pushJson, pushWriteRejection } from "@/platform/push/api";
import { pushDeviceCookieName } from "@/platform/push/device-cookie";
import { schedulePushOutboxDispatch } from "@/platform/push/immediate-dispatch";
import { queuePushTest } from "@/platform/push/subscription-service";
import { emptyPushWriteSchema } from "@/platform/push/subscription-validation";
import { getWorkspaceDatabasePool } from "@/platform/workspaces/registry";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(request: NextRequest) {
  try {
    const authorization = await authorizePushOwner(request);
    if (authorization.response) return authorization.response;
    const rejection = pushWriteRejection(request);
    if (rejection) return rejection;
    emptyPushWriteSchema.parse(await readJsonWriteBody(request, 256));
    const pool = await getWorkspaceDatabasePool(authorization.principal);
    await queuePushTest(pool, authorization.owner, request.cookies.get(pushDeviceCookieName())?.value);
    schedulePushOutboxDispatch(pool);
    return pushJson({ status: "accepted" }, 202);
  } catch (error) { return pushApiError(error); }
}
