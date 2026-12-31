// @vitest-environment node
import { NextRequest } from "next/server";
import { beforeEach, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ revoke: vi.fn() }));
vi.mock("@/platform/push/subscription-service", () => ({ revokePushDeviceForLogout: mocks.revoke }));
import { POST } from "./route";

function request(origin = "https://portal.example") {
  return new NextRequest("https://portal.example/api/auth/logout", {
    method: "POST", headers: { origin, cookie: "portal-push-device=123e4567-e89b-42d3-a456-426614174000" },
  });
}
beforeEach(() => vi.resetAllMocks());
it("revokes this phone and clears its binding when logging out", async () => {
  const response = await POST(request());
  expect(response.status).toBe(303);
  expect(mocks.revoke).toHaveBeenCalledWith("123e4567-e89b-42d3-a456-426614174000");
  expect(response.cookies.get("portal-push-device")?.value).toBe("");
  expect(response.headers.get("cache-control")).toContain("no-store");
});
it("rejects cross-origin revocation and fails closed if this phone could not be revoked", async () => {
  expect((await POST(request("https://other.example"))).status).toBe(403);
  expect(mocks.revoke).not.toHaveBeenCalled();
  mocks.revoke.mockRejectedValueOnce(new Error("database-private-sentinel"));
  const response = await POST(request());
  expect(response.status).toBe(503);
  expect(response.headers.get("set-cookie")).toBeNull();
  expect(await response.text()).not.toContain("sentinel");
});
