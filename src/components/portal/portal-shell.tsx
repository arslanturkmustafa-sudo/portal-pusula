import Link from "next/link";

import { PortalNavigation } from "@/components/portal/portal-navigation";
import type { PermissionPrincipal } from "@/platform/auth/permissions";
import { WorkspaceProvider } from "./workspace-context";
import { primaryWorkspace, type WorkspaceIdentity } from "@/platform/workspaces/identity";

type PortalShellProps = Readonly<{
  children: React.ReactNode;
  principal: PermissionPrincipal & Readonly<{ displayName: string; email: string; workspace?: WorkspaceIdentity }>;
  manageWorkspaces?: boolean;
}>;

export function PortalShell({ children, principal, manageWorkspaces }: PortalShellProps) {
  const workspace = principal.workspace ?? primaryWorkspace;
  return (
    <WorkspaceProvider workspace={workspace}>
      <a className="skip-link" href="#ana-icerik">
        Ana içeriğe geç
      </a>

      <div className="workbench-shell">
        <aside className="ledger-rail">
          <Link
            className="ledger-brand"
            href="/"
            aria-label="Portal Pusula ana sayfası"
          >
            <span className="ledger-brand-mark" aria-hidden="true">PP</span>
            <span>
              <strong>Portal Pusula</strong>
              <small>{workspace.displayName}</small>
            </span>
          </Link>

          <div className="ledger-workspace">
            <span>Çalışma alanı</span>
            <strong>{workspace.displayName}</strong>
          </div>

          <PortalNavigation principal={principal} />
          {manageWorkspaces ? <Link className="workspace-management-link" href="/isletmeler">İşletmeler</Link> : null}

          <div className="ledger-rail-footer">
            <span className="connection-dot" aria-hidden="true" />
            <span>
              <strong>Güvenli çalışma alanı</strong>
              <small title={principal.email}>{principal.displayName}</small>
            </span>
          </div>
        </aside>

        <main className="workbench-main" id="ana-icerik" tabIndex={-1}>
          {children}
        </main>
      </div>
    </WorkspaceProvider>
  );
}
