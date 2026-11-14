/** Source-only workflow guard. No CDK resources or AWS calls. */
export function assertBudgetDeploymentWorkflow(
  deploy: string,
  routine: unknown,
): void {
  const BUDGET_STACK_NAME = "budget-stack";
  const routineDeploy =
    'pnpm cdk deploy --app cdk.out --require-approval never "${routine_stacks[@]}"';
  if (deploy.includes(routineDeploy)) {
    // Isolation deliberately leaves budget/admin reconciliation out of routine runs.
    // Fail closed on malformed membership, missing coverage, or mixed full deploys.
    const loader = `mapfile -t routine_stacks < <(python3 -c 'import json; print("\\n".join(json.load(open("deployment/routine-stacks.json"))))')`;
    const coverage =
      'python3 deployment/check_coverage.py cdk.out/manifest.json "${routine_stacks[@]}"';
    const accessSynth =
      'pnpm cdk synth --app "npx ts-node --prefer-ts-exts bin/github-deploy-access.ts" --output cdk.out.github-deploy-access';
    const accessDeploy =
      "python3 deployment/deploy_github_access.py cdk.out.github-deploy-access";
    const deploymentCommands = deploy
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.startsWith("pnpm cdk deploy"));
    const allowedCommands = new Set([
      routineDeploy,
      "pnpm cdk deploy --app cdk.out personal-site-stack --exclusively --require-approval never",
    ]);
    if (
      !Array.isArray(routine) ||
      routine.length === 0 ||
      routine.some(
        (name) => typeof name !== "string" || !/^[a-z0-9-]+-stack$/.test(name),
      ) ||
      new Set(routine).size !== routine.length ||
      [
        BUDGET_STACK_NAME,
        "organization-stack",
        "github-oidc-stack",
        "nextcloud-monitoring-stack",
      ].some((name) => routine.includes(name)) ||
      !deploy.includes(loader) ||
      !deploy.includes(coverage) ||
      deploy.indexOf(loader) > deploy.indexOf(coverage) ||
      deploy.indexOf(coverage) > deploy.indexOf(routineDeploy) ||
      !deploy.includes(accessSynth) ||
      !deploy.includes(accessDeploy) ||
      deploy.indexOf(accessSynth) > deploy.indexOf(accessDeploy) ||
      deploy.indexOf(accessDeploy) > deploy.indexOf("pnpm cdk deploy") ||
      deploymentCommands.some((command) => !allowedCommands.has(command)) ||
      deploy.includes("budgets/retire_monitoring_stack.py")
    ) {
      throw new Error(
        "routine deployment must validate an explicit allowlist excluding budget/admin stacks and retirement cleanup",
      );
    }
    return;
  }
  // Legacy/full deployment retains every existing retirement ordering check.
  if (!deploy.includes("budgets/retire_monitoring_stack.py")) {
    throw new Error(
      "deploy.yml must run budgets/retire_monitoring_stack.py after the stack deploy",
    );
  }
  const fullDeploy = "pnpm cdk deploy --require-approval never";
  const deployAt = deploy.indexOf(fullDeploy);
  const budgetAt = deploy.indexOf(
    `\n            ${BUDGET_STACK_NAME}`,
    deployAt,
  );
  const retireAt = deploy.indexOf("budgets/retire_monitoring_stack.py");
  const waitLoop = deploy.indexOf("for stack in ");
  const waitLine = deploy.slice(waitLoop, deploy.indexOf("\n", waitLoop));
  const oidcDeploy =
    "pnpm cdk deploy github-oidc-stack --exclusively --require-approval never";
  const oidcAt = deploy.indexOf(oidcDeploy);
  if (
    deployAt < 0 ||
    budgetAt < 0 ||
    retireAt < budgetAt ||
    oidcAt < 0 ||
    oidcAt > retireAt ||
    !waitLine.includes("nextcloud-monitoring-stack") ||
    !waitLine.includes(BUDGET_STACK_NAME) ||
    waitLoop > deployAt
  ) {
    throw new Error(
      "the monitoring retirement check must run after the service and budget deployment",
    );
  }
  const deployList = deploy.slice(deployAt, retireAt);
  if (!deployList.includes(BUDGET_STACK_NAME)) {
    throw new Error(
      "deploy.yml must deploy budget-stack with the other stacks",
    );
  }
}

/** Runtime-key cleanup belongs to the administrative/full deployment only. */
export function assertPersonalWebCleanupWorkflow(
  deploy: string,
  routine: unknown,
): void {
  if (
    deploy.includes(
      'pnpm cdk deploy --app cdk.out --require-approval never "${routine_stacks[@]}"',
    )
  ) {
    // Reuse the strict routine membership, coverage, and command checks.
    assertBudgetDeploymentWorkflow(deploy, routine);
    if (deploy.includes("personal-site/drop_runtime_nextcloud_keys.py")) {
      throw new Error(
        "routine deployment must not perform administrative runtime-key cleanup",
      );
    }
    return;
  }
  // Keep the existing legacy/full cleanup ordering requirement unchanged.
  const scriptName = "personal-site/drop_runtime_nextcloud_keys.py";
  const scriptAt = deploy.indexOf(scriptName);
  const oidcAt = deploy.indexOf(
    "pnpm cdk deploy github-oidc-stack --exclusively --require-approval never",
  );
  if (scriptAt < 0 || oidcAt < 0 || scriptAt < oidcAt) {
    throw new Error(
      "deploy.yml must drop the live Nextcloud keys after github-oidc-stack deploys",
    );
  }
}
