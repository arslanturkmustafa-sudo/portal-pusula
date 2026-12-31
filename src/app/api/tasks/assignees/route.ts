import { NextRequest, NextResponse } from "next/server";
import type { RowDataPacket } from "mysql2/promise";
import { authenticatePrincipalRequest } from "@/platform/auth/server-auth";
import { hasPermission } from "@/platform/auth/permissions";
import { getWorkspaceDatabasePool } from "@/platform/workspaces/registry";
import { withUtcConsistentRead } from "@/platform/jobs/mysql-transaction";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
const json = (body: unknown, status = 200) => NextResponse.json(body, {
  status, headers: { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" },
});

export async function GET(request: NextRequest) {
  const principal = await authenticatePrincipalRequest(request);
  if (!principal) return json({ status: "unauthorized" }, 401);
  if (!hasPermission(principal, "tasks.assign") || !hasPermission(principal, "tasks.write")) return json({ status: "forbidden" }, 403);
  if ([...request.nextUrl.searchParams].length) return json({ status: "validation_error" }, 400);
  try {
    const users = await withUtcConsistentRead(await getWorkspaceDatabasePool(principal), async connection => {
      const [rows] = await connection.execute<(RowDataPacket & { id: string; displayName: string; email: string })[]>(
        "SELECT id, display_name AS displayName, email FROM user_account WHERE status = 'active' ORDER BY display_name, id",
      );
      return rows.map(({ id, displayName, email }) => ({ id, displayName, email }));
    });
    return json({ users });
  } catch { return json({ status: "service_unavailable" }, 503); }
}
