import { ProjectAccessDeniedError, type ProjectScope } from "./project-access";
import type { PermissionCode } from "./permissions";

/** null grants all firms, [] grants none. Project and firm limits intersect. */
export type CustomerScope = ProjectScope;

// Shared project records cannot safely be modified by a firm-limited account.
export const CUSTOMER_SCOPED_PERMISSIONS: readonly PermissionCode[] = [
  "projects.read", "customers.read", "customers.contact.read",
  "tasks.read", "tasks.write", "tasks.lifecycle", "tasks.reports.export",
];

export function customerScope(principal: { role: string; customerIds?: CustomerScope }): CustomerScope {
  return principal.role === "owner" ? null : principal.customerIds ?? null;
}

export class CustomerAccessDeniedError extends ProjectAccessDeniedError {
  constructor() {
    super();
    this.message = "Customer access denied.";
    this.name = "CustomerAccessDeniedError";
  }
}

export function requireCustomerAccess(scope: CustomerScope | undefined, id: string | null): void {
  if (scope != null && (id === null || !scope.includes(id))) throw new CustomerAccessDeniedError();
}
