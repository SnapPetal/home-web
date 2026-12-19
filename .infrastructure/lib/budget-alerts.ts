import * as fs from "fs";
import * as path from "path";
import {
  CustomResource,
  Duration,
  RemovalPolicy,
  Stack,
  type StackProps,
} from "aws-cdk-lib";
import * as budgets from "aws-cdk-lib/aws-budgets";
import * as ce from "aws-cdk-lib/aws-ce";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as nodejs from "aws-cdk-lib/aws-lambda-nodejs";
import * as logs from "aws-cdk-lib/aws-logs";
import * as cr from "aws-cdk-lib/custom-resources";
import { Construct } from "constructs";
import { CONFIG } from "./config";
import { assertHomeWebStatement } from "./github-deploy-access/home-web-policy";

const scriptPath = path.join(
  __dirname,
  "../budgets/retire_monitoring_stack.py",
);
const appPath = path.join(__dirname, "../bin/homeweb.ts");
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
export const AI_MARKETPLACE_BUDGET_NAME = "AI Marketplace Monthly";
export const AI_MARKETPLACE_BUDGET_LIMIT_USD = 25;
export const COST_ANOMALY_THRESHOLD_USD = 5;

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
        "Personal Budget ($135/month), AI Marketplace Monthly budget ($25/month), and daily AWS Cost Anomaly Detection ($5 spike).",
    });

    const fnLog = new logs.LogGroup(this, "PersonalBudgetFnLog", {
      retention: logs.RetentionDays.TWO_WEEKS,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const fn = new nodejs.NodejsFunction(this, "PersonalBudgetFn", {
      entry: path.join(__dirname, "../functions/personal-budget/index.ts"),
      handler: "handler",
      runtime: lambda.Runtime.NODEJS_26_X,
      architecture: lambda.Architecture.X86_64,
      bundling: {
        // Node.js 26 Lambda does not include the AWS SDK.
        bundleAwsSDK: true,
      },
      timeout: Duration.minutes(2),
      memorySize: 256,
      logGroup: fnLog,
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

    const providerLog = new logs.LogGroup(this, "PersonalBudgetProviderLog", {
      retention: logs.RetentionDays.TWO_WEEKS,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const provider = new cr.Provider(this, "PersonalBudgetProvider", {
      onEventHandler: fn,
      logGroup: providerLog,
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

    // Dedicated AWS Marketplace budget ($25/month, $0/month monitoring-only)
    // covering all Marketplace-billed AI models (Anthropic Claude on Bedrock,
    // Stability AI, etc.) regardless of service name.
    const emailSubscriber = [
      {
        subscriptionType: "EMAIL",
        address: CONFIG.budgetAlertEmail,
      },
    ];
    new budgets.CfnBudget(this, "AiMarketplaceBudget", {
      budget: {
        budgetName: AI_MARKETPLACE_BUDGET_NAME,
        budgetType: "COST",
        timeUnit: "MONTHLY",
        budgetLimit: {
          amount: AI_MARKETPLACE_BUDGET_LIMIT_USD,
          unit: "USD",
        },
        metrics: ["UnblendedCost"],
        filterExpression: {
          and: [
            {
              dimensions: {
                key: "BILLING_ENTITY",
                values: ["AWS Marketplace"],
              },
            },
            {
              not: {
                dimensions: {
                  key: "RECORD_TYPE",
                  values: ["Credit", "Refund"],
                },
              },
            },
          ],
        },
      },
      notificationsWithSubscribers: [
        {
          notification: {
            notificationType: "ACTUAL",
            comparisonOperator: "GREATER_THAN",
            threshold: 50,
            thresholdType: "PERCENTAGE",
          },
          subscribers: emailSubscriber,
        },
        {
          notification: {
            notificationType: "ACTUAL",
            comparisonOperator: "GREATER_THAN",
            threshold: 80,
            thresholdType: "PERCENTAGE",
          },
          subscribers: emailSubscriber,
        },
        {
          notification: {
            notificationType: "ACTUAL",
            comparisonOperator: "GREATER_THAN",
            threshold: 100,
            thresholdType: "PERCENTAGE",
          },
          subscribers: emailSubscriber,
        },
        {
          notification: {
            notificationType: "FORECASTED",
            comparisonOperator: "GREATER_THAN",
            threshold: 100,
            thresholdType: "PERCENTAGE",
          },
          subscribers: emailSubscriber,
        },
      ],
    });

    // Free AWS Cost Anomaly Detection across every AWS & Marketplace service
    // (including Bedrock Claude editions) with a daily email alert on >= $5 spikes.
    const anomalyMonitor = new ce.CfnAnomalyMonitor(
      this,
      "AwsServicesAnomalyMonitor",
      {
        monitorName: "HomeWeb AWS Services",
        monitorType: "DIMENSIONAL",
        monitorDimension: "SERVICE",
      },
    );

    new ce.CfnAnomalySubscription(this, "AwsServicesAnomalySubscription", {
      subscriptionName: "HomeWeb Daily Cost Anomaly Alert",
      frequency: "DAILY",
      monitorArnList: [anomalyMonitor.attrMonitorArn],
      thresholdExpression: JSON.stringify({
        Dimensions: {
          Key: "ANOMALY_TOTAL_IMPACT_ABSOLUTE",
          MatchOptions: ["GREATER_THAN_OR_EQUAL"],
          Values: [String(COST_ANOMALY_THRESHOLD_USD)],
        },
      }),
      subscribers: [
        {
          type: "EMAIL",
          address: CONFIG.budgetAlertEmail,
        },
      ],
    });
  }
}

let checked = false;

/**
 * Check the retained monitoring retirement script and Personal Budget settings.
 */
export function assertRetiredMonitoringScript(): void {
  if (checked) {
    return;
  }
  const script = fs.readFileSync(scriptPath, "utf8");
  const app = fs.readFileSync(appPath, "utf8");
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
  assertHomeWebStatement(
    "SwitchBudgetAlertsToEmail",
    ["budgets:ViewBudget", "budgets:ModifyBudget"],
    `arn:aws:budgets::${CONFIG.account}:budget/*`,
  );
  if (!app.includes("new BudgetStack(")) {
    throw new Error("Personal Budget must remain in the CDK app");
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
