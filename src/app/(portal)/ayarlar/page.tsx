import type { Metadata } from "next";
import Link from "next/link";
import { authenticateCurrentPrincipal } from "@/platform/auth/server-auth";
import { isPrimaryWorkspace } from "@/platform/workspaces/identity";
import { workspacesEnabled } from "@/platform/workspaces/registry";

import { NotificationSettingsWorkspace } from "@/components/home/notification-settings-workspace";
import { PortalPermissionGate } from "@/components/portal/portal-permission-gate";

export const metadata: Metadata = {
  title: "Ayarlar · Portal Pusula",
};

export default async function SettingsPage() {
  const principal = await authenticateCurrentPrincipal();
  return (
    <PortalPermissionGate anyOf={["accounts.manage"]}>
      <NotificationSettingsWorkspace />
      {workspacesEnabled() && principal?.kind === "account" && principal.role === "owner" && isPrimaryWorkspace(principal) ? <p><Link href="/isletmeler">İşletmeleri yönet</Link></p> : null}
    </PortalPermissionGate>
  );
}
