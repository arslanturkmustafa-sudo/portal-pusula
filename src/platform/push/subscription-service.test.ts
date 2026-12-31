// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
const mocks = vi.hoisted(() => ({ getEnvironment: vi.fn(), registry: vi.fn(), transaction: vi.fn(), find: vi.fn(), revoke: vi.fn() }));
vi.mock("@/platform/config/push-env", () => ({ getPushEnvironment: mocks.getEnvironment }));
vi.mock("@/platform/workspaces/registry", () => ({ getRegistryPool: mocks.registry }));
vi.mock("@/platform/jobs/mysql-transaction", () => ({ withUtcTransaction: mocks.transaction, withUtcConsistentRead: vi.fn() }));
vi.mock("./subscription-repository", async (importOriginal) => ({
  ...await importOriginal<typeof import("./subscription-repository")>(), findPushSubscription: mocks.find, revokePushSubscription: mocks.revoke,
}));
import { reconcilePushDeviceForLogin, revokeCurrentPushDevice, revokePushDeviceForLogout } from "./subscription-service";

const deviceId = "20000000-0000-4000-8000-000000000002";
const owner = { workspaceCode: "default", userAccountId: "10000000-0000-4000-8000-000000000001", credentialVersion: 1 };
const pool = {};
const connection = {};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getEnvironment.mockReturnValue({ enabled: false });
  mocks.registry.mockReturnValue(pool);
  mocks.transaction.mockImplementation(async (_pool, operation) => operation(connection));
  mocks.find.mockResolvedValue({ id: deviceId, ...owner, status: "active" });
  mocks.revoke.mockResolvedValue(undefined);
});

describe("push device revocation independent of sender configuration", () => {
  it("revokes logout and explicit device disable while push sending is disabled", async () => {
    await revokePushDeviceForLogout(deviceId);
    await revokeCurrentPushDevice(owner, deviceId);
    expect(mocks.revoke).toHaveBeenCalledTimes(2);
    expect(mocks.revoke).toHaveBeenCalledWith(connection, deviceId, expect.any(String));
    expect(mocks.getEnvironment).not.toHaveBeenCalled();
  });
  it("does not parse malformed VAPID configuration to revoke a device", async () => {
    mocks.getEnvironment.mockImplementation(() => { throw new Error("private-configuration-sentinel"); });
    await expect(revokePushDeviceForLogout(deviceId)).resolves.toBeUndefined();
    await expect(revokeCurrentPushDevice(owner, deviceId)).resolves.toBeUndefined();
    expect(mocks.getEnvironment).not.toHaveBeenCalled();
    expect(mocks.revoke).toHaveBeenCalledTimes(2);
  });
  it.each([undefined, "", "not-a-device-id"])("never queries configuration or the database without a valid device cookie", async (cookie) => {
    await revokePushDeviceForLogout(cookie);
    await revokeCurrentPushDevice(owner, cookie);
    expect(mocks.registry).not.toHaveBeenCalled(); expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.getEnvironment).not.toHaveBeenCalled();
  });
  it("keeps explicit revocation scoped to the signed owner and workspace", async () => {
    mocks.find.mockResolvedValue({ id: deviceId, ...owner, workspaceCode: "another" });
    await revokeCurrentPushDevice(owner, deviceId);
    expect(mocks.revoke).not.toHaveBeenCalled();
  });
  it("propagates registry failure so callers cannot clear a live device binding silently", async () => {
    mocks.transaction.mockRejectedValue(new Error("registry unavailable"));
    await expect(revokePushDeviceForLogout(deviceId)).rejects.toThrow("registry unavailable");
    await expect(revokeCurrentPushDevice(owner, deviceId)).rejects.toThrow("registry unavailable");
  });
});

describe("push device binding during login", () => {
  it("preserves an active device for the same account, workspace and credential version", async () => {
    expect(await reconcilePushDeviceForLogin(deviceId, owner)).toBe(true);
    expect(mocks.revoke).not.toHaveBeenCalled(); expect(mocks.getEnvironment).not.toHaveBeenCalled();
  });
  it.each([
    { ...owner, workspaceCode: "another" },
    { ...owner, userAccountId: "30000000-0000-4000-8000-000000000003" },
    { ...owner, credentialVersion: 2 },
    null,
  ])("revokes and clears a device when its login identity changes", async (nextOwner) => {
    expect(await reconcilePushDeviceForLogin(deviceId, nextOwner)).toBe(false);
    expect(mocks.revoke).toHaveBeenCalledWith(connection, deviceId, expect.any(String));
    expect(mocks.getEnvironment).not.toHaveBeenCalled();
  });
  it("clears missing or inactive bindings instead of preserving stale cookies", async () => {
    mocks.find.mockResolvedValueOnce(null);
    expect(await reconcilePushDeviceForLogin(deviceId, owner)).toBe(false);
    expect(mocks.revoke).not.toHaveBeenCalled();
    mocks.find.mockResolvedValueOnce({ id: deviceId, ...owner, status: "expired" });
    expect(await reconcilePushDeviceForLogin(deviceId, owner)).toBe(false);
    expect(mocks.revoke).toHaveBeenCalledTimes(1);
  });
  it("does not parse sender configuration, including malformed VAPID values", async () => {
    mocks.getEnvironment.mockImplementation(() => { throw new Error("invalid push configuration"); });
    expect(await reconcilePushDeviceForLogin(deviceId, owner)).toBe(true);
    expect(mocks.getEnvironment).not.toHaveBeenCalled();
  });
  it("does not access the database without a valid device cookie", async () => {
    expect(await reconcilePushDeviceForLogin(undefined, owner)).toBe(false);
    expect(await reconcilePushDeviceForLogin("invalid", null)).toBe(false);
    expect(mocks.registry).not.toHaveBeenCalled(); expect(mocks.getEnvironment).not.toHaveBeenCalled();
  });
  it("propagates registry errors before replacing the login session", async () => {
    mocks.transaction.mockRejectedValue(new Error("registry unavailable"));
    await expect(reconcilePushDeviceForLogin(deviceId, owner)).rejects.toThrow("registry unavailable");
  });
});
