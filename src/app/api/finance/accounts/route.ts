import { getWorkspaceDatabasePool } from "@/platform/workspaces/registry";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

import {
  createFinanceAccount,
  createFinanceAccountInputSchema,
  FinanceAccountIdempotencyConflictError,
  listFinanceAccountsOverview,
} from "@/features/finance";
import {
  isJsonRequest,
  isSameOrigin,
  readSpendingBody,
  spendingActorId,
  spendingJson,
} from "@/features/finance/spending-route-support";
import { hasPermission } from "@/platform/auth/permissions";
import { authenticateAdminRequest } from "@/platform/auth/server-auth";
import { correlationIdFromHeaders } from "@/platform/http/correlation-id";
import { requestLogger } from "@/platform/logging/logger";
import { safeMySqlErrorCode } from "@/platform/logging/mysql-error-code";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request: NextRequest): Promise<NextResponse> {
  const principal = await authenticateAdminRequest(request, "finance.accounts.read");
  if (!principal) {
    return spendingJson({ status: "unauthorized" }, 401);
  }
  const correlationId = correlationIdFromHeaders(request.headers);
  try {
    return spendingJson(await listFinanceAccountsOverview(await getWorkspaceDatabasePool(principal)));
  } catch (error) {
    const mysqlErrorCode = safeMySqlErrorCode(error);
    requestLogger(correlationId).error(
      { event: "finance_account.api.list_failed", mysqlErrorCode },
      `Finance account list failed: ${mysqlErrorCode}`,
    );
    return spendingJson({ status: "service_unavailable" }, 503);
  }
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  const principal = await authenticateAdminRequest(request, "finance.accounts.write");
  if (!principal) return spendingJson({ status: "unauthorized" }, 401);
  if (!hasPermission(principal, "finance.accounts.read")) {
    return spendingJson({ status: "forbidden" }, 403);
  }
  if (!isSameOrigin(request)) return spendingJson({ status: "forbidden" }, 403);
  if (!isJsonRequest(request)) {
    return spendingJson({ status: "unsupported_media_type" }, 415);
  }
  const correlationId = correlationIdFromHeaders(request.headers);
  try {
    const input = createFinanceAccountInputSchema.parse(
      await readSpendingBody(request),
    );
    const result = await createFinanceAccount(await getWorkspaceDatabasePool(principal), input, {
      actorId: spendingActorId(principal),
      correlationId,
    });
    return spendingJson(result, result.created ? 201 : 200);
  } catch (error) {
    if (
      error instanceof z.ZodError ||
      error instanceof SyntaxError ||
      error instanceof RangeError
    ) {
      return spendingJson({ status: "validation_error" }, 400);
    }
    if (error instanceof FinanceAccountIdempotencyConflictError) {
      return spendingJson({ status: "idempotency_conflict" }, 409);
    }
    const mysqlErrorCode = safeMySqlErrorCode(error);
    requestLogger(correlationId).error(
      { event: "finance_account.api.create_failed", mysqlErrorCode },
      `Finance account create failed: ${mysqlErrorCode}`,
    );
    return spendingJson({ status: "service_unavailable" }, 503);
  }
}
