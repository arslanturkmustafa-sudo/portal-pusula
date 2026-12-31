export const PRIMARY_WORKSPACE_CODE = "default";
export const WORKSPACE_CODE_PATTERN = /^[a-z][a-z0-9-]{2,39}$/u;

export type WorkspaceIdentity = Readonly<{
  code: string;
  displayName: string;
}>;

export const primaryWorkspace: WorkspaceIdentity = {
  code: PRIMARY_WORKSPACE_CODE,
  displayName: "Mühendis Kafası",
};

export function isPrimaryWorkspace(principal: { workspace?: WorkspaceIdentity }): boolean {
  return (principal.workspace?.code ?? PRIMARY_WORKSPACE_CODE) === PRIMARY_WORKSPACE_CODE;
}
