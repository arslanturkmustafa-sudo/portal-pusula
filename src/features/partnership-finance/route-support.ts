import { FinanceAccountInactiveError, FinanceAccountNotFoundError, FinanceTransactionBeforeAccountOpeningError, FinanceTransactionIdempotencyConflictError } from "@/features/finance/account-service";
import { spendingJson } from "@/features/finance/spending-route-support";
import { PartnershipPaymentAccountRequiredError } from "./service";

export function partnershipPaymentErrorResponse(error: unknown) {
  if (error instanceof PartnershipPaymentAccountRequiredError) return spendingJson({ status: "payment_account_required" }, 400);
  if (error instanceof FinanceAccountNotFoundError) return spendingJson({ status: "finance_account_not_found" }, 404);
  if (error instanceof FinanceAccountInactiveError) return spendingJson({ status: "finance_account_inactive" }, 409);
  if (error instanceof FinanceTransactionBeforeAccountOpeningError) return spendingJson({ status: "finance_transaction_before_account_opening" }, 409);
  if (error instanceof FinanceTransactionIdempotencyConflictError) return spendingJson({ status: "idempotency_conflict" }, 409);
  return null;
}
