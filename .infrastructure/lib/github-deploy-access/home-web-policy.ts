import { roleSnapshot } from "./catalog";

export function homeWebStatement(sid: string): Record<string, unknown> {
  const snapshot = roleSnapshot("GitHubActionsHomeWebProdDeploy.json");
  if (snapshot.RoleName !== "GitHubActionsHomeWebProdDeploy") {
    throw new Error("Unexpected HomeWeb deploy role snapshot");
  }
  const policy = snapshot.InlinePolicies.GithubDeployRoleDefaultPolicyE8F540D1;
  const statements = policy?.Statement;
  if (!Array.isArray(statements)) {
    throw new Error("HomeWeb deploy role default policy has no statements");
  }
  const matches: Record<string, unknown>[] = statements.filter(
    (item: unknown): item is Record<string, unknown> =>
      typeof item === "object" &&
      item !== null &&
      !Array.isArray(item) &&
      "Sid" in item &&
      item.Sid === sid,
  );
  if (matches.length !== 1) {
    throw new Error(
      `HomeWeb deploy role must have exactly one ${sid} statement`,
    );
  }
  return matches[0];
}

export function assertHomeWebStatement(
  sid: string,
  actions: string[],
  resource: string,
): void {
  const statement = homeWebStatement(sid);
  const actualActions = Array.isArray(statement.Action)
    ? statement.Action
    : [statement.Action];
  if (
    statement.Effect !== "Allow" ||
    Object.keys(statement).some(
      (key) => !["Sid", "Effect", "Action", "Resource"].includes(key),
    ) ||
    actualActions.length !== actions.length ||
    !actions.every((action) => actualActions.includes(action)) ||
    statement.Resource !== resource
  ) {
    throw new Error(`Unexpected HomeWeb deploy role statement: ${sid}`);
  }
}
