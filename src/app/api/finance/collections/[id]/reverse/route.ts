import { getWorkspaceDatabasePool } from "@/platform/workspaces/registry";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

import {
  CollectionAccountPermissionError,
  CollectionAlreadyReversedError,
  CollectionNotReversibleError,
  FinanceAccountNotFoundError,
  FinanceIdempotencyConflictError,
  FinanceResourceNotFoundError,
  FinanceTransactionAlreadyReversedError,
  FinanceTransactionIdempotencyConflictError,
  FinanceTransactionNotFoundError,
  FinanceTransactionReversalNotAllowedError,
  ReceivableAlreadyVoidedError,
  reverseCollectionInputSchema,
  reverseReceivableCollection,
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
import { PlatformInputError } from "@/platform/validation/canonical-identifiers";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Context = Readonly<{ params: Promise<{ id: string }> }>;

export async function POST(
  request: NextRequest,
  context: Context,
): Promise<NextResponse> {
  const principal = await authenticateAdminRequest(
    request,
    "finance.receivables.reverse",
  );
  if (!principal) return spendingJson({ status: "unauthorized" }, 401);
  if (!isSameOrigin(request)) return spendingJson({ status: "forbidden" }, 403);
  if (!isJsonRequest(request)) {
    return spendingJson({ status: "unsupported_media_type" }, 415);
  }
  const correlationId = correlationIdFromHeaders(request.headers);
  try {
    const { id } = await context.params;
    const input = reverseCollectionInputSchema.parse(
      await readSpendingBody(request),
    );
    const canReadAccounts = hasPermission(principal, "finance.accounts.read");
    const canMutateAccountLedger =
      canReadAccounts && hasPermission(principal, "finance.accounts.write");
    const result = await reverseReceivableCollection(
      await getWorkspaceDatabasePool(principal),
      id,
      input,
      {
        actorId: spendingActorId(principal),
        canMutateAccountLedger,
        correlationId,
      },
    );
    return spendingJson(
      canReadAccounts
        ? result
        : {
            ...result,
            reversal: {
              ...result.reversal,
              financeTransactionId: null,
              targetAccountId: null,
              targetAccountName: null,
            },
          },
      result.created ? 201 : 200,
    );
  } catch (error) {
    if (
      error instanceof z.ZodError ||
      error instanceof SyntaxError ||
      error instanceof RangeError ||
      error instanceof PlatformInputError
    ) {
      return spendingJson({ status: "validation_error" }, 400);
    }
    if (error instanceof FinanceResourceNotFoundError) {
      return spendingJson({ status: "resource_not_found" }, 404);
    }
    if (error instanceof CollectionNotReversibleError) {
      return spendingJson({ status: "collection_not_reversible" }, 409);
    }
    if (error instanceof CollectionAlreadyReversedError) {
      return spendingJson({ status: "collection_already_reversed" }, 409);
    }
    if (error instanceof ReceivableAlreadyVoidedError) {
      return spendingJson({ status: "receivable_voided" }, 409);
    }
    if (error instanceof CollectionAccountPermissionError) {
      return spendingJson({ status: "forbidden" }, 403);
    }
    if (
      error instanceof FinanceTransactionNotFoundError ||
      error instanceof FinanceAccountNotFoundError
    ) {
      return spendingJson({ status: "finance_account_movement_not_found" }, 404);
    }
    if (
      error instanceof FinanceTransactionAlreadyReversedError ||
      error instanceof FinanceTransactionReversalNotAllowedError
    ) {
      return spendingJson({ status: "finance_account_movement_not_reversible" }, 409);
    }
    if (error instanceof FinanceTransactionIdempotencyConflictError) {
      return spendingJson({ status: "idempotency_conflict" }, 409);
    }
    if (error instanceof FinanceIdempotencyConflictError) {
      return spendingJson({ status: "idempotency_conflict" }, 409);
    }
    const mysqlErrorCode = safeMySqlErrorCode(error);
    requestLogger(correlationId).error(
      { event: "receivable.collection_reverse.api.database_failed", mysqlErrorCode },
      `Receivable collection reversal API failed: ${mysqlErrorCode}`,
    );
    return spendingJson({ status: "service_unavailable" }, 503);
  }
}
