import * as path from "path";
import {
  CfnCondition,
  CfnOutput,
  CfnParameter,
  Duration,
  Fn,
  RemovalPolicy,
  Stack,
  StackProps,
} from "aws-cdk-lib";
import { Construct } from "constructs";
import * as cloudwatch from "aws-cdk-lib/aws-cloudwatch";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as logs from "aws-cdk-lib/aws-logs";
import * as scheduler from "aws-cdk-lib/aws-scheduler";
import * as sns from "aws-cdk-lib/aws-sns";
import { CONFIG } from "./config";

/** CloudFormation stack name matching the live PersonalAwsDailyHealth stack. */
export const DAILY_HEALTH_STACK_NAME = CONFIG.dailyHealth.stackName;

/**
 * Isolated read-only daily infrastructure health check for HomeWeb personal
 * servers (Lightsail VMs, container services, managed Postgres, and SSM
 * hybrid heartbeats).
 *
 * Logical IDs match the existing PersonalAwsDailyHealth stack so CDK updates
 * it cleanly in place without replacing the SNS topic, confirmed email
 * subscription, log group, or IAM roles.
 */
export class DailyHealthStack extends Stack {
  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, {
      ...props,
      description:
        "Personal servers only; isolated read-only infrastructure checker. Faith owns no monitored servers.",
    });

    const cfg = CONFIG.dailyHealth;

    const enableSchedule = new CfnParameter(this, "EnableSchedule", {
      type: "String",
      default: "true",
      allowedValues: ["false", "true"],
      description:
        "Enable only after owner confirms the personal email subscription and a test succeeds.",
    });
    const enableAlarmActions = new CfnParameter(this, "EnableAlarmActions", {
      type: "String",
      default: "true",
      allowedValues: ["false", "true"],
      description:
        "Enable only after the deployment test seeds the invocation metric.",
    });

    const scheduleEnabled = new CfnCondition(this, "ScheduleEnabled", {
      expression: Fn.conditionEquals(enableSchedule.valueAsString, "true"),
    });
    const alarmActionsEnabled = new CfnCondition(this, "AlarmActionsEnabled", {
      expression: Fn.conditionEquals(enableAlarmActions.valueAsString, "true"),
    });

    const topic = new sns.Topic(this, "PersonalAlerts", {
      topicName: cfg.topicName,
      displayName: "Personal Server Alerts",
    });
    (topic.node.defaultChild as sns.CfnTopic).overrideLogicalId(
      "PersonalAlertsF96588C4",
    );

    const ownerEmail = new sns.CfnSubscription(this, "OwnerEmail", {
      endpoint: CONFIG.budgetAlertEmail,
      protocol: "email",
      topicArn: topic.topicArn,
    });
    ownerEmail.overrideLogicalId("OwnerEmail");

    const topicPolicy = new sns.CfnTopicPolicy(this, "PersonalAlertsPolicy", {
      topics: [topic.topicArn],
      policyDocument: {
        Version: "2012-10-17",
        Statement: [
          {
            Sid: "AllowOnlyPersonalCheckerAlarms",
            Effect: "Allow",
            Principal: { Service: "cloudwatch.amazonaws.com" },
            Action: "sns:Publish",
            Resource: topic.topicArn,
            Condition: {
              StringEquals: { "aws:SourceAccount": CONFIG.account },
              ArnEquals: {
                "aws:SourceArn": [
                  `arn:aws:cloudwatch:${CONFIG.region}:${CONFIG.account}:alarm:${cfg.errorsAlarmName}`,
                  `arn:aws:cloudwatch:${CONFIG.region}:${CONFIG.account}:alarm:${cfg.missingAlarmName}`,
                ],
              },
            },
          },
        ],
      },
    });
    topicPolicy.overrideLogicalId("PersonalAlertsPolicy");

    const logGroup = new logs.LogGroup(this, "Logs", {
      logGroupName: `/aws/lambda/${cfg.functionName}`,
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: RemovalPolicy.RETAIN,
    });
    (logGroup.node.defaultChild as logs.CfnLogGroup).overrideLogicalId(
      "Logs6819BB44",
    );

    const checkerRole = new iam.Role(this, "CheckerRole", {
      roleName: cfg.checkerRoleName,
      assumedBy: new iam.ServicePrincipal("lambda.amazonaws.com"),
      inlinePolicies: {
        Checker: new iam.PolicyDocument({
          statements: [
            new iam.PolicyStatement({
              effect: iam.Effect.ALLOW,
              actions: [
                "lightsail:GetInstanceState",
                "lightsail:GetContainerServices",
                "lightsail:GetRelationalDatabase",
                "ssm:DescribeInstanceInformation",
              ],
              resources: ["*"],
              conditions: {
                StringEquals: { "aws:RequestedRegion": CONFIG.region },
              },
            }),
            new iam.PolicyStatement({
              effect: iam.Effect.ALLOW,
              actions: ["logs:CreateLogStream", "logs:PutLogEvents"],
              resources: [
                `arn:aws:logs:${CONFIG.region}:${CONFIG.account}:log-group:/aws/lambda/${cfg.functionName}:log-stream:*`,
              ],
            }),
            new iam.PolicyStatement({
              effect: iam.Effect.ALLOW,
              actions: ["sns:Publish"],
              resources: [topic.topicArn],
            }),
          ],
        }),
      },
    });
    (checkerRole.node.defaultChild as iam.CfnRole).overrideLogicalId(
      "CheckerRoleA2A87E9C",
    );

    const checker = new lambda.Function(this, "Checker", {
      functionName: cfg.functionName,
      runtime: lambda.Runtime.PYTHON_3_13,
      handler: "index.handler",
      code: lambda.Code.fromAsset(
        path.join(__dirname, "../functions/daily-health"),
        {
          exclude: ["*_test.py", "__pycache__", "*.pyc"],
        },
      ),
      timeout: Duration.seconds(60),
      memorySize: 256,
      retryAttempts: 0,
      role: checkerRole,
      logGroup,
      environment: {
        TOPIC_ARN: topic.topicArn,
        HOSTS_JSON: JSON.stringify(cfg.hosts),
        CONTAINERS_JSON: JSON.stringify(cfg.containers),
        DATABASE_NAME: cfg.databaseName,
      },
    });
    (checker.node.defaultChild as lambda.CfnFunction).overrideLogicalId(
      "Checker1D892424",
    );
    const invokeConfig = checker.node.findChild("EventInvokeConfig").node
      .defaultChild as lambda.CfnEventInvokeConfig;
    invokeConfig.overrideLogicalId("CheckerEventInvokeConfigC0FCD6A3");

    const scheduleGroup = new scheduler.CfnScheduleGroup(
      this,
      "ScheduleGroup",
      {
        name: cfg.scheduleGroupName,
      },
    );
    scheduleGroup.overrideLogicalId("ScheduleGroup");

    const schedulerRole = new iam.Role(this, "SchedulerRole", {
      roleName: cfg.schedulerRoleName,
      assumedBy: new iam.ServicePrincipal("scheduler.amazonaws.com", {
        conditions: {
          StringEquals: { "aws:SourceAccount": CONFIG.account },
          ArnEquals: { "aws:SourceArn": scheduleGroup.attrArn },
        },
      }),
      inlinePolicies: {
        InvokeChecker: new iam.PolicyDocument({
          statements: [
            new iam.PolicyStatement({
              effect: iam.Effect.ALLOW,
              actions: ["lambda:InvokeFunction"],
              resources: [checker.functionArn],
            }),
          ],
        }),
      },
    });
    (schedulerRole.node.defaultChild as iam.CfnRole).overrideLogicalId(
      "SchedulerRole59E73443",
    );

    const dailySchedule = new scheduler.CfnSchedule(this, "DailySchedule", {
      name: cfg.scheduleName,
      groupName: scheduleGroup.ref,
      flexibleTimeWindow: { mode: "OFF" },
      scheduleExpression: cfg.scheduleExpression,
      scheduleExpressionTimezone: cfg.scheduleTimezone,
      state: Fn.conditionIf(
        scheduleEnabled.logicalId,
        "ENABLED",
        "DISABLED",
      ).toString(),
      target: {
        arn: checker.functionArn,
        roleArn: schedulerRole.roleArn,
        input: "{}",
        retryPolicy: {
          maximumEventAgeInSeconds: 3600,
          maximumRetryAttempts: 2,
        },
      },
    });
    dailySchedule.overrideLogicalId("DailySchedule");

    const errorsAlarm = new cloudwatch.CfnAlarm(this, "CheckerErrors", {
      alarmName: cfg.errorsAlarmName,
      alarmDescription: "Daily infrastructure checker execution failed.",
      actionsEnabled: Fn.conditionIf(
        alarmActionsEnabled.logicalId,
        true,
        false,
      ) as unknown as boolean,
      alarmActions: [topic.topicArn],
      comparisonOperator: "GreaterThanOrEqualToThreshold",
      dimensions: [{ name: "FunctionName", value: checker.functionName }],
      evaluationPeriods: 1,
      metricName: "Errors",
      namespace: "AWS/Lambda",
      period: 300,
      statistic: "Sum",
      threshold: 1,
      treatMissingData: "notBreaching",
    });
    errorsAlarm.overrideLogicalId("CheckerErrorsDA7A012C");

    const missingAlarm = new cloudwatch.CfnAlarm(this, "CheckerMissing", {
      alarmName: cfg.missingAlarmName,
      alarmDescription:
        "Missing checker invocations across daily periods (conservative detection may exceed two days); review schedule and permissions.",
      actionsEnabled: Fn.conditionIf(
        alarmActionsEnabled.logicalId,
        true,
        false,
      ) as unknown as boolean,
      alarmActions: [topic.topicArn],
      comparisonOperator: "LessThanThreshold",
      datapointsToAlarm: 2,
      dimensions: [{ name: "FunctionName", value: checker.functionName }],
      evaluationPeriods: 2,
      metricName: "Invocations",
      namespace: "AWS/Lambda",
      period: 86400,
      statistic: "Sum",
      threshold: 1,
      treatMissingData: "breaching",
    });
    missingAlarm.overrideLogicalId("CheckerMissing69EC1AE7");

    new CfnOutput(this, "FunctionName", { value: checker.functionName });
    new CfnOutput(this, "AlertTopicArn", { value: topic.topicArn });
    new CfnOutput(this, "ScheduleGroupName", { value: scheduleGroup.ref });
  }
}
