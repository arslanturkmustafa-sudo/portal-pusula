// @vitest-environment node
import { expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { customerScope, requireCustomerAccess } from "./customer-access";
import { hasPermission, PERMISSION_CODES } from "./permissions";
import { canTransfer } from "@/features/bypusula/access";
import { managedCustomerIdsSchema } from "@/features/account/user-management-validation";
import { readUserCustomerScope } from "@/features/account/customer-access-repository";
import type { PoolConnection } from "mysql2/promise";
const a = "10000000-0000-4000-8000-000000000001";
const b = "10000000-0000-4000-8000-000000000002";
it("denies hidden/missing firms and global modules even with stale broad permissions", () => {
  expect(() => requireCustomerAccess([a], a)).not.toThrow();
  for (const id of [b, null]) expect(() => requireCustomerAccess([a], id)).toThrow("Customer access denied");
  expect(() => requireCustomerAccess([], a)).toThrow();
  expect(customerScope({ role: "owner", customerIds: [] })).toBeNull();
  const principal = { kind: "account" as const, role: "member" as const, projectIds: null, customerIds: [a], permissions: PERMISSION_CODES, accountId: a, credentialVersion: 1, displayName: "Member", email: "member@example.invalid", passwordChangedAtUtc: "2026-09-23 00:00:00" };
  expect(hasPermission(principal, "tasks.write")).toBe(true);
  for (const code of ["accounts.manage", "customers.write", "projects.write", "projects.lifecycle", "finance.reports.read", "daily-plan.read", "contracts.read", "visits.read", "audit.read", "tasks.assign"] as const) expect(hasPermission(principal, code)).toBe(false);
  expect(canTransfer(principal)).toBe(false);
});
it("rejects malformed and duplicate firm scopes and fails closed on corrupt persisted data", async () => {
  for (const value of [[a,a], ["invalid"], Array(201).fill(a)]) expect(() => managedCustomerIdsSchema.parse(value)).toThrow();
  const execute = vi.fn().mockResolvedValue([[{ customer_ids: "invalid" }]]);
  await expect(readUserCustomerScope({ execute } as unknown as PoolConnection, a)).rejects.toThrow();
});
