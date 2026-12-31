import { notFound } from "next/navigation";
import { authenticateCurrentPrincipal } from "@/platform/auth/server-auth";
import { isPrimaryWorkspace } from "@/platform/workspaces/identity";
import { workspacesEnabled } from "@/platform/workspaces/registry";
import { WorkspacesWorkspace } from "@/components/home/workspaces-workspace";

export const metadata = { title: "İşletmeler · Portal Pusula" };
export default async function WorkspacesPage() {
  const principal = await authenticateCurrentPrincipal();
  if (!workspacesEnabled() || principal?.kind !== "account" || principal.role !== "owner" || !isPrimaryWorkspace(principal)) notFound();
  return <WorkspacesWorkspace />;
}
