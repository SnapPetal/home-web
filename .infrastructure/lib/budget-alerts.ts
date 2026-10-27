import * as fs from "fs";
import * as path from "path";
import { CONFIG } from "./config";

const scriptPath = path.join(
  __dirname,
  "../budgets/retire_monitoring_stack.py",
);
const deployWorkflowPath = path.join(
  __dirname,
  "../../.github/workflows/deploy.yml",
);
const githubRolePath = path.join(__dirname, "../bin/homeweb.ts");

let checked = false;

/**
 * Synth fails if the deploy job stops deleting the retired monitoring stack
 * or stops sending budget mail straight to the configured address.
 */
export function assertRetiredMonitoringScript(): void {
  if (checked) {
    return;
  }
  const script = fs.readFileSync(scriptPath, "utf8");
  const deploy = fs.readFileSync(deployWorkflowPath, "utf8");
  const githubRole = fs.readFileSync(githubRolePath, "utf8");
  for (const needle of [
    CONFIG.account,
    CONFIG.region,
    CONFIG.budgetAlertEmail,
    "nextcloud-monitoring-stack",
    "NextcloudRecoveryTopic",
    "homeweb:OperationsAlertsTopicArn",
  ]) {
    if (!script.includes(needle)) {
      throw new Error(`retire_monitoring_stack.py must mention ${needle}`);
    }
  }
  if (!deploy.includes("budgets/retire_monitoring_stack.py")) {
    throw new Error(
      "deploy.yml must run budgets/retire_monitoring_stack.py after the stack deploy",
    );
  }
  const fullDeploy = "pnpm cdk deploy --require-approval never";
  const deployAt = deploy.indexOf(fullDeploy);
  const organizationAt = deploy.indexOf(
    "\n            organization-stack",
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
    organizationAt < 0 ||
    retireAt < organizationAt ||
    oidcAt < 0 ||
    oidcAt > retireAt ||
    !waitLine.includes("nextcloud-monitoring-stack") ||
    waitLoop > deployAt
  ) {
    throw new Error(
      "the monitoring stack is deleted only after cdk deploy updates organization-stack",
    );
  }
  for (const needle of [
    "budgets:ViewBudget",
    "budgets:ModifyBudget",
    "arn:aws:budgets::${CONFIG.account}:budget/*",
  ]) {
    if (!githubRole.includes(needle)) {
      throw new Error(
        `GitHubActionsHomeWebProdDeploy must allow ${needle} before the retire step`,
      );
    }
  }
  checked = true;
}
