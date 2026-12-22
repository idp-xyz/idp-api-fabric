// What the caller may do with the assets of one workspace, from the answer of
// getCallerInProduct. Nothing is offered that the roles do not allow.
export function permissions(caller, workspaceId = "") {
  const product = caller?.roles || [];
  const workspace = caller?.workspaces?.find(item => item.workspace_id === workspaceId)?.roles || [];
  return {
    owner: product.includes("product_owner"),
    securityAdmin: product.includes("security_admin"),
    securityReviewer: product.includes("security_reviewer"),
    auditor: product.includes("internal_auditor"),
    author: workspace.includes("internal_author"),
    publisher: workspace.includes("internal_publisher"),
    maintainer: workspace.includes("workspace_maintainer"),
    workspace,
  };
}

// A product is on the board for whoever owns it or is in a workspace of it.
export const readsProduct = caller => Boolean(caller?.roles.includes("product_owner") || caller?.workspaces.length);
