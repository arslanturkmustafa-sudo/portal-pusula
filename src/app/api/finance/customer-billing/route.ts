import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { authenticateAdminRequest } from "@/platform/auth/server-auth";
import { hasPermission } from "@/platform/auth/permissions";
import { getWorkspaceDatabasePool } from "@/platform/workspaces/registry";
import { correlationIdFromHeaders } from "@/platform/http/correlation-id";
import { requestLogger } from "@/platform/logging/logger";
import { billingId, billingMutationSchema, billingQuerySchema } from "@/features/finance/customer-billing-validation";
import { CustomerBillingError, getCustomerReconciliation, listCustomerBilling, mutateCustomerBilling } from "@/features/finance/customer-billing-service";
import { renderCustomerReconciliation } from "@/features/finance/customer-billing-print";
import { isJsonRequest, isSameOrigin, readSpendingBody, spendingActorId, spendingJson, uniqueQuery } from "@/features/finance/spending-route-support";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
function failure(error: unknown, request: NextRequest) {
  if (error instanceof z.ZodError || error instanceof SyntaxError || error instanceof RangeError) return spendingJson({ status: "validation_error" }, 400);
  if (error instanceof CustomerBillingError) return spendingJson({ status: error.code }, error.code === "not_found" ? 404 : 409);
  requestLogger(correlationIdFromHeaders(request.headers)).error({ event: "customer_billing.failed" }, "Customer billing operation failed.");
  return spendingJson({ status: "service_unavailable" }, 503);
}
export async function GET(request: NextRequest) {
  const principal = await authenticateAdminRequest(request, "finance.receivables.read");
  if (!principal) return spendingJson({ status: "unauthorized" }, 401);
  try {
    const query = uniqueQuery(request, new Set(["customerId", "month", "id", "format"]));
    const pool = await getWorkspaceDatabasePool(principal);
    if (query.format !== undefined || query.id !== undefined) {
      const input = z.object({ customerId: billingId, id: billingId, format: z.literal("print") }).strict().parse(query);
      const form = await getCustomerReconciliation(pool, input.customerId, input.id);
      return new NextResponse(renderCustomerReconciliation(form), { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'" } });
    }
    const input = billingQuerySchema.parse(query);
    return spendingJson({ ...await listCustomerBilling(pool, input.customerId, input.month), canWrite: hasPermission(principal, "finance.receivables.write"), canReadCalendar: hasPermission(principal, "daily-plan.read") });
  } catch (error) { return failure(error, request); }
}
export async function POST(request: NextRequest) {
  const principal = await authenticateAdminRequest(request, "finance.receivables.write");
  if (!principal) return spendingJson({ status: "unauthorized" }, 401);
  if (!isSameOrigin(request)) return spendingJson({ status: "forbidden" }, 403);
  if (!isJsonRequest(request)) return spendingJson({ status: "unsupported_media_type" }, 415);
  try {
    const input = billingMutationSchema.parse(await readSpendingBody(request));
    await mutateCustomerBilling(await getWorkspaceDatabasePool(principal), input, spendingActorId(principal), correlationIdFromHeaders(request.headers));
    return spendingJson({ status: "ok" });
  } catch (error) { return failure(error, request); }
}
