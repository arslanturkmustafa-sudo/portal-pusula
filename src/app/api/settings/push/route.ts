import { NextRequest } from "next/server";
import { readJsonWriteBody } from "@/platform/http/write-request";
import { authorizePushOwner, pushApiError, pushJson, pushWriteRejection } from "@/platform/push/api";
import { pushDeviceCookieName, pushDeviceCookieOptions } from "@/platform/push/device-cookie";
import { enrollPushDevice, getPushSettings, revokeCurrentPushDevice } from "@/platform/push/subscription-service";
import { emptyPushWriteSchema, enrollPushSubscriptionSchema } from "@/platform/push/subscription-validation";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request: NextRequest) {
  try {
    const authorization = await authorizePushOwner(request);
    if (authorization.response) return authorization.response;
    return pushJson(await getPushSettings(authorization.owner, request.cookies.get(pushDeviceCookieName())?.value));
  } catch (error) { return pushApiError(error); }
}

export async function POST(request: NextRequest) {
  try {
    const authorization = await authorizePushOwner(request);
    if (authorization.response) return authorization.response;
    const rejection = pushWriteRejection(request);
    if (rejection) return rejection;
    const input = enrollPushSubscriptionSchema.parse(await readJsonWriteBody(request, 8_192));
    const settings = await enrollPushDevice(authorization.owner, input, request.cookies.get(pushDeviceCookieName())?.value);
    const response = pushJson(settings);
    response.cookies.set(pushDeviceCookieName(), settings.device.id, pushDeviceCookieOptions());
    return response;
  } catch (error) { return pushApiError(error); }
}

export async function DELETE(request: NextRequest) {
  try {
    const authorization = await authorizePushOwner(request);
    if (authorization.response) return authorization.response;
    const rejection = pushWriteRejection(request);
    if (rejection) return rejection;
    emptyPushWriteSchema.parse(await readJsonWriteBody(request, 256));
    await revokeCurrentPushDevice(authorization.owner, request.cookies.get(pushDeviceCookieName())?.value);
    const response = pushJson({ status: "revoked" });
    response.cookies.set(pushDeviceCookieName(), "", { ...pushDeviceCookieOptions(), expires: new Date(0), maxAge: 0 });
    return response;
  } catch (error) { return pushApiError(error); }
}
