"use client";
import { createContext, useContext } from "react";
import { primaryWorkspace, type WorkspaceIdentity } from "@/platform/workspaces/identity";

const WorkspaceContext = createContext<WorkspaceIdentity>(primaryWorkspace);
export const useWorkspace = () => useContext(WorkspaceContext);
export function WorkspaceProvider({ workspace, children }: Readonly<{ workspace: WorkspaceIdentity; children: React.ReactNode }>) {
  return <WorkspaceContext value={workspace}>{children}</WorkspaceContext>;
}
