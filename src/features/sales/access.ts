import { hasPermission, type PermissionPrincipal } from "@/platform/auth/permissions";
import type { SalesCapabilities } from "./model";

export function canReadSales(principal: PermissionPrincipal): boolean {
  return hasPermission(principal, "customers.read") && hasPermission(principal, "customers.contact.read");
}
export function salesCapabilities(principal: PermissionPrincipal): SalesCapabilities {
  const read = canReadSales(principal);
  const canWrite = read && hasPermission(principal, "customers.write");
  return { canWrite,
    canReadOffers: read && hasPermission(principal, "contracts.billing.read"),
    canWriteOffers: canWrite && hasPermission(principal, "contracts.billing.read") && hasPermission(principal, "contracts.billing.write"),
    canPlan: canWrite && hasPermission(principal, "tasks.read") && hasPermission(principal, "tasks.write"),
    canAssign: canWrite && hasPermission(principal, "tasks.assign"),
  };
}
