import type { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

import {
  listStatementRows,
  saveStatementRows,
  StatementCursorNotFoundError,
  StatementTargetInactiveError,
  StatementTargetNotFoundError,
} from "@/features/finance/statement-import-repository";
import {
  MAX_STATEMENT_DESCRIPTION,
  MAX_STATEMENT_REFERENCE,
  MAX_STATEMENT_ROWS,
  MAX_STATEMENT_SOURCE_ROWS,
} from "@/features/finance/statement-import-types";
import {
  isJsonRequest,
  isSameOrigin,
  spendingActorId,
  spendingJson,
  uniqueQuery,
} from "@/features/finance/spending-route-support";
import { hasPermission } from "@/platform/auth/permissions";
import { authenticatePrincipalRequest, type AuthenticatedPrincipal } from "@/platform/auth/server-auth";
import { correlationIdFromHeaders } from "@/platform/http/correlation-id";
import { requestLogger } from "@/platform/logging/logger";
import { safeMySqlErrorCode } from "@/platform/logging/mysql-error-code";
import { getWorkspaceDatabasePool } from "@/platform/workspaces/registry";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const MAX_BODY_BYTES = 1_048_576;
const QUERY_KEYS = new Set(["targetType", "targetId", "before"]);
const PERMISSIONS = {
  bank: { read: "finance.accounts.read", write: "finance.accounts.write" },
  card: { read: "finance.cards.read", write: "finance.cards.write" },
} as const;

const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
const statementTarget = {
  targetType: z.enum(["bank", "card"]),
  targetId: uuid,
};
const statementQuery = z.object({ ...statementTarget, before: uuid.optional() }).strict();
const statementImport = z.object({
  ...statementTarget,
  rows: z.array(z.object({
    occurredOn: z.iso.date().refine((value) => value >= "1000-01-01"),
    description: z.string().trim().min(1).max(MAX_STATEMENT_DESCRIPTION),
    amount: z.string().regex(/^-?(?:0|[1-9]\d{0,14})(?:\.\d{1,4})?$/u)
      .refine((value) => !/^-?0(?:\.0+)?$/u.test(value)),
    currency: z.string().regex(/^[A-Z]{3}$/u),
    reference: z.string().trim().max(MAX_STATEMENT_REFERENCE).nullable().optional(),
    occurrence: z.number().int().min(1).max(MAX_STATEMENT_SOURCE_ROWS),
  }).strict()).min(1).max(MAX_STATEMENT_ROWS),
}).strict();

class StatementBodyTooLargeError extends Error {}

async function readStatementBody(request: NextRequest): Promise<unknown> {
  const contentLength = request.headers.get("content-length");
  if (contentLength !== null && (!/^\d+$/u.test(contentLength) || Number(contentLength) > MAX_BODY_BYTES)) {
    throw new StatementBodyTooLargeError();
  }
  if (!request.body) throw new SyntaxError();
  const stream = request.body.getReader();
  const bytes = new Uint8Array(MAX_BODY_BYTES);
  let offset = 0;
  try {
    while (true) {
      const { done, value } = await stream.read();
      if (done) break;
      if (offset + value.byteLength > bytes.byteLength) {
        await stream.cancel().catch(() => undefined);
        throw new StatementBodyTooLargeError();
      }
      bytes.set(value, offset);
      offset += value.byteLength;
    }
  } finally {
    stream.releaseLock();
  }
  let body: string;
  try {
    body = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, offset));
  } catch {
    throw new SyntaxError("The statement body must use UTF-8.");
  }
  return JSON.parse(body) as unknown;
}

function mayImport(
  principal: AuthenticatedPrincipal,
  permissions: (typeof PERMISSIONS)[keyof typeof PERMISSIONS],
): boolean {
  return hasPermission(principal, permissions.read) && hasPermission(principal, permissions.write);
}

function statementFailure(error: unknown, request: NextRequest): NextResponse {
  if (error instanceof StatementBodyTooLargeError) return spendingJson({ status: "payload_too_large" }, 413);
  if (error instanceof z.ZodError || error instanceof SyntaxError || error instanceof StatementCursorNotFoundError) {
    return spendingJson({ status: "validation_error" }, 400);
  }
  if (error instanceof StatementTargetNotFoundError) return spendingJson({ status: "resource_not_found" }, 404);
  if (error instanceof StatementTargetInactiveError) return spendingJson({ status: "target_inactive" }, 409);
  requestLogger(correlationIdFromHeaders(request.headers)).error({
    event: "finance_statement_import.api.failed",
    mysqlErrorCode: safeMySqlErrorCode(error),
  }, "Statement import operation failed.");
  return spendingJson({ status: "service_unavailable" }, 503);
}

export async function GET(request: NextRequest): Promise<NextResponse> {
  const principal = await authenticatePrincipalRequest(request);
  if (!principal) return spendingJson({ status: "unauthorized" }, 401);
  if (!Object.values(PERMISSIONS).some(({ read }) => hasPermission(principal, read))) {
    return spendingJson({ status: "forbidden" }, 403);
  }
  try {
    const input = statementQuery.parse(uniqueQuery(request, QUERY_KEYS));
    if (!hasPermission(principal, PERMISSIONS[input.targetType].read)) {
      return spendingJson({ status: "forbidden" }, 403);
    }
    return spendingJson(await listStatementRows(await getWorkspaceDatabasePool(principal), input));
  } catch (error) {
    return statementFailure(error, request);
  }
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  const principal = await authenticatePrincipalRequest(request);
  if (!principal) return spendingJson({ status: "unauthorized" }, 401);
  if (!Object.values(PERMISSIONS).some((permissions) => mayImport(principal, permissions)) || !isSameOrigin(request)) {
    return spendingJson({ status: "forbidden" }, 403);
  }
  if (!isJsonRequest(request)) return spendingJson({ status: "unsupported_media_type" }, 415);
  try {
    const input = statementImport.parse(await readStatementBody(request));
    if (!mayImport(principal, PERMISSIONS[input.targetType])) return spendingJson({ status: "forbidden" }, 403);
    const result = await saveStatementRows(await getWorkspaceDatabasePool(principal), input, {
      actorId: spendingActorId(principal),
      correlationId: correlationIdFromHeaders(request.headers),
    });
    return spendingJson(result, result.importedCount > 0 ? 201 : 200);
  } catch (error) {
    return statementFailure(error, request);
  }
}
