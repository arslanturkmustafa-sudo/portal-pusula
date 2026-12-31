import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { authenticatePrincipalRequest } from "@/platform/auth/server-auth";
import { getWorkspaceDatabasePool } from "@/platform/workspaces/registry";
import { isPrimaryWorkspace } from "@/platform/workspaces/identity";
import { PermissionDeniedError } from "@/platform/auth/permissions";
import { ProjectAccessDeniedError } from "@/platform/auth/project-access";
import { correlationIdFromHeaders } from "@/platform/http/correlation-id";
import { isSameOriginWriteRequest, isJsonWriteRequest, readJsonWriteBody } from "@/platform/http/write-request";
import { requestLogger } from "@/platform/logging/logger";
import { canReadSales, salesCapabilities } from "@/features/sales/access";
import { listSales, mutateSales, SalesError } from "@/features/sales/service";
import { salesId } from "@/features/sales/validation";
import { buildSalesOfferDocx, renderSalesOffer } from "@/features/sales/documents";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
const json = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: { "Cache-Control": "private, no-store, max-age=0, must-revalidate" } });
function failure(error: unknown, request: NextRequest) {
  if (error instanceof PermissionDeniedError || error instanceof ProjectAccessDeniedError) return json({ status: "forbidden" }, 403);
  if (error instanceof z.ZodError || error instanceof SyntaxError) return json({ status: "validation_error" }, 400);
  if (error instanceof SalesError) return json({ status: error.code }, error.code === "not_found" ? 404 : 409);
  requestLogger(correlationIdFromHeaders(request.headers)).error({ event: "sales.failed" }, "Sales operation failed.");
  return json({ status: "service_unavailable" }, 503);
}
export async function GET(request: NextRequest) {
  const principal = await authenticatePrincipalRequest(request);
  if (!principal) return json({ status: "unauthorized" }, 401);
  if (!canReadSales(principal)) return json({ status: "forbidden" }, 403);
  try {
    const query: Record<string, string> = {};
    for (const [key, value] of request.nextUrl.searchParams) {
      if (key in query) throw new SyntaxError(); query[key] = value;
    }
    if (!Object.keys(query).length) return json(await listSales(await getWorkspaceDatabasePool(principal), principal));
    const input = z.object({ offerId: salesId, revision: z.coerce.number().int().positive(), format: z.enum(["print", "docx"]) }).strict().parse(query);
    if (!salesCapabilities(principal).canReadOffers) return json({ status: "forbidden" }, 403);
    const data = await listSales(await getWorkspaceDatabasePool(principal), principal);
    const offer = data.offers.find((o) => o.id === input.offerId);
    const revision = offer?.revisions.find((r) => r.revision === input.revision);
    if (!offer || !revision) return json({ status: "not_found" }, 404);
    const status = offer.events.find((e) => e.revision === revision.revision)?.status ?? "draft";
    const logo = isPrimaryWorkspace(principal) ? await readFile(join(process.cwd(), "public", "brand", "muhendis-kafasi-logo.png")) : null;
    const headers = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer" };
    if (input.format === "docx") return new NextResponse(new Uint8Array(buildSalesOfferDocx(revision.snapshot, status, logo)), { headers: { ...headers,
      "Content-Type": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      "Content-Disposition": `attachment; filename="teklif-${offer.offerNumber.replace(/[^A-Za-z0-9_-]/gu, "-")}-v${revision.revision}.docx"` } });
    return new NextResponse(renderSalesOffer(revision.snapshot, status, logo ? `data:image/png;base64,${logo.toString("base64")}` : null), { headers: { ...headers,
      "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": "default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'" } });
  } catch (error) { return failure(error, request); }
}
export async function POST(request: NextRequest) {
  const principal = await authenticatePrincipalRequest(request);
  if (!principal) return json({ status: "unauthorized" }, 401);
  if (!salesCapabilities(principal).canWrite) return json({ status: "forbidden" }, 403);
  if (!isSameOriginWriteRequest(request)) return json({ status: "forbidden" }, 403);
  if (!isJsonWriteRequest(request)) return json({ status: "unsupported_media_type" }, 415);
  try {
    const input = await readJsonWriteBody(request, 65_536);
    const result = await mutateSales(await getWorkspaceDatabasePool(principal), input, { principal,
      actorId: principal.kind === "account" ? principal.accountId : undefined, correlationId: correlationIdFromHeaders(request.headers) });
    return json(result, 201);
  } catch (error) { return failure(error, request); }
}
