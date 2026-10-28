import * as fs from "fs";
import * as path from "path";
import { CustomResource, Duration, Stack, type StackProps } from "aws-cdk-lib";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as nodejs from "aws-cdk-lib/aws-lambda-nodejs";
import * as cr from "aws-cdk-lib/custom-resources";
import { Construct } from "constructs";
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
const handlerPath = path.join(
  __dirname,
  "../functions/personal-budget/index.ts",
);

/**
 * Personal Budget is its own stack so a reconcile does not roll back
 * organization-stack. The template, not the retire script, is the limit
 * and the two ACTUAL email notifications.
 *
 * AWS::Budgets::Budget is not used. CloudFormation replaces that resource
 * when NotificationsWithSubscribers changes, and this budget name already
 * exists. The function updates the limit in place and creates a missing
 * notification. Delete does not delete the budget.
 */
export const BUDGET_STACK_NAME = "budget-stack";
export const PERSONAL_BUDGET_NAME = "Personal Budget";
export const PERSONAL_BUDGET_LIMIT_USD = "135";

const ACTUAL_NOTIFICATIONS = [
  {
    NotificationType: "ACTUAL",
    ComparisonOperator: "GREATER_THAN",
    Threshold: 60,
    ThresholdType: "PERCENTAGE",
  },
  {
    NotificationType: "ACTUAL",
    ComparisonOperator: "GREATER_THAN",
    Threshold: 100,
    ThresholdType: "PERCENTAGE",
  },
] as const;

export class BudgetStack extends Stack {
  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, {
      ...props,
      description:
        "Personal Budget at $135 a month, with ACTUAL email alerts at 60% and 100%.",
    });

    const fn = new nodejs.NodejsFunction(this, "PersonalBudgetFn", {
      entry: path.join(__dirname, "../functions/personal-budget/index.ts"),
      handler: "handler",
      runtime: lambda.Runtime.NODEJS_24_X,
      architecture: lambda.Architecture.X86_64,
      bundling: {
        // Same bundling as the other Node.js 24 functions. That runtime has
        // no AWS SDK, so the Budgets client is bundled here.
        forceDockerBundling: true,
        esbuildVersion: "0.28",
        bundleAwsSDK: true,
      },
      timeout: Duration.minutes(2),
      memorySize: 256,
      description:
        "Set Personal Budget to $135 and ensure ACTUAL 60% and 100% email notifications.",
    });
    // Budgets ARNs have no Region. The name contains a space, so the
    // statement is the account's budgets rather than one encoded name.
    fn.addToRolePolicy(
      new iam.PolicyStatement({
        sid: "ReconcilePersonalBudget",
        actions: ["budgets:ViewBudget", "budgets:ModifyBudget"],
        resources: [`arn:aws:budgets::${CONFIG.account}:budget/*`],
      }),
    );

    const provider = new cr.Provider(this, "PersonalBudgetProvider", {
      onEventHandler: fn,
    });
    new CustomResource(this, "PersonalBudget", {
      serviceToken: provider.serviceToken,
      properties: {
        AccountId: CONFIG.account,
        BudgetName: PERSONAL_BUDGET_NAME,
        LimitAmount: PERSONAL_BUDGET_LIMIT_USD,
        LimitUnit: "USD",
        AlertEmail: CONFIG.budgetAlertEmail,
        MonitoringTopicPrefix: `arn:aws:sns:${CONFIG.region}:${CONFIG.account}:nextcloud-monitoring-stack-NextcloudRecoveryTopic`,
        Notifications: ACTUAL_NOTIFICATIONS,
      },
    });
  }
}

let checked = false;

/**
 * Synth fails if the deploy job stops deleting the retired monitoring stack,
 * stops sending other budgets' mail straight to the configured address, or
 * stops deploying Personal Budget from this stack.
 */
export function assertRetiredMonitoringScript(): void {
  if (checked) {
    return;
  }
  const script = fs.readFileSync(scriptPath, "utf8");
  const deploy = fs.readFileSync(deployWorkflowPath, "utf8");
  const githubRole = fs.readFileSync(githubRolePath, "utf8");
  const stackSource = fs.readFileSync(__filename, "utf8");
  const handler = fs.readFileSync(handlerPath, "utf8");
  for (const needle of [
    CONFIG.account,
    CONFIG.region,
    CONFIG.budgetAlertEmail,
    "nextcloud-monitoring-stack",
    "NextcloudRecoveryTopic",
    "homeweb:OperationsAlertsTopicArn",
    "managed_by_budget_stack",
  ]) {
    if (!script.includes(needle)) {
      throw new Error(`retire_monitoring_stack.py must mention ${needle}`);
    }
  }
  if (
    script.includes("update-budget") ||
    script.includes("create-notification")
  ) {
    throw new Error(
      "retire_monitoring_stack.py must not write Personal Budget; budget-stack does",
    );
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
    !waitLine.includes(BUDGET_STACK_NAME) ||
    waitLoop > deployAt
  ) {
    throw new Error(
      "the monitoring stack is deleted only after cdk deploy updates organization-stack",
    );
  }
  const deployList = deploy.slice(deployAt, organizationAt);
  if (!deployList.includes(BUDGET_STACK_NAME)) {
    throw new Error(
      "deploy.yml must deploy budget-stack with the other stacks",
    );
  }
  for (const needle of [
    "budgets:ViewBudget",
    "budgets:ModifyBudget",
    "arn:aws:budgets::${CONFIG.account}:budget/*",
    "new BudgetStack(",
  ]) {
    if (!githubRole.includes(needle)) {
      throw new Error(
        `GitHubActionsHomeWebProdDeploy must allow ${needle} before the retire step`,
      );
    }
  }
  for (const needle of [
    `PERSONAL_BUDGET_NAME = "${PERSONAL_BUDGET_NAME}"`,
    `PERSONAL_BUDGET_LIMIT_USD = "${PERSONAL_BUDGET_LIMIT_USD}"`,
    "Threshold: 60",
    "Threshold: 100",
    "CONFIG.budgetAlertEmail",
  ]) {
    if (!stackSource.includes(needle)) {
      throw new Error(`budget-alerts.ts must define ${needle}`);
    }
  }
  for (const needle of [
    "UpdateBudgetCommand",
    "CreateNotificationCommand",
    'RequestType === "Delete"',
  ]) {
    if (!handler.includes(needle)) {
      throw new Error(`personal-budget/index.ts must include ${needle}`);
    }
  }
  checked = true;
}
