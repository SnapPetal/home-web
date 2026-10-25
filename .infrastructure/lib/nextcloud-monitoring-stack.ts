import {
  CfnOutput,
  Duration,
  RemovalPolicy,
  Stack,
  StackProps,
} from "aws-cdk-lib";
import { Construct } from "constructs";
import * as events from "aws-cdk-lib/aws-events";
import * as targets from "aws-cdk-lib/aws-events-targets";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as nodejs from "aws-cdk-lib/aws-lambda-nodejs";
import * as logs from "aws-cdk-lib/aws-logs";
import * as sns from "aws-cdk-lib/aws-sns";
import * as subscriptions from "aws-cdk-lib/aws-sns-subscriptions";
import * as path from "path";
import { CONFIG } from "./config";

/**
 * Hourly Lightsail status-check recovery. status.thonbecker.biz (Upptime)
 * checks public URLs and is not configured in this repo. This function is
 * the restart path for CONFIG.monitoredInstanceNames: vaultwarden,
 * personal-web, and homeassistant. The stack id stays
 * nextcloud-monitoring-stack, and the construct ids still say Nextcloud,
 * so CloudFormation updates the topic and the function in place.
 */
export class NextcloudMonitoringStack extends Stack {
  public readonly alertTopic: sns.Topic;
  public readonly monitorFunction: lambda.Function;
  public readonly monitorLogGroup: logs.LogGroup;

  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props);

    this.alertTopic = new sns.Topic(this, "NextcloudRecoveryTopic", {
      displayName: "Operations Alerts",
    });
    this.alertTopic.addSubscription(
      new subscriptions.EmailSubscription(CONFIG.alertEmail),
    );
    this.alertTopic.addToResourcePolicy(
      new iam.PolicyStatement({
        actions: ["sns:Publish"],
        principals: [new iam.ServicePrincipal("budgets.amazonaws.com")],
        resources: [this.alertTopic.topicArn],
        conditions: {
          StringEquals: {
            "aws:SourceAccount": this.account,
          },
        },
      }),
    );

    new CfnOutput(this, "OperationsAlertsTopicArn", {
      value: this.alertTopic.topicArn,
      description: "Shared operations alert SNS topic ARN",
      exportName: "homeweb:OperationsAlertsTopicArn",
    });

    this.monitorLogGroup = new logs.LogGroup(this, "NextcloudMonitorLogs", {
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: RemovalPolicy.DESTROY,
    });

    const monitorFn = new nodejs.NodejsFunction(this, "NextcloudMonitorFn", {
      entry: path.join(
        __dirname,
        "..",
        "functions",
        "nextcloud-monitor",
        "index.ts",
      ),
      handler: "handler",
      runtime: lambda.Runtime.NODEJS_24_X,
      // Use the hosted runner's native Docker architecture so CDK's
      // esbuild image can execute during deployment without emulation.
      architecture: lambda.Architecture.X86_64,
      bundling: {
        // CDK invokes esbuild inside its pinned Docker bundling image. This
        // avoids package-manager-specific native binary shims in CI.
        forceDockerBundling: true,
        esbuildVersion: "0.28",
      },
      // One recovery waits up to 90 s each for stop and start.
      timeout: Duration.seconds(600),
      memorySize: 128,
      logGroup: this.monitorLogGroup,
      environment: {
        INSTANCE_NAMES: CONFIG.monitoredInstanceNames.join(","),
        SNS_TOPIC_ARN: this.alertTopic.topicArn,
        REGION: CONFIG.region,
      },
    });

    monitorFn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["lightsail:GetInstanceMetricData"],
        resources: ["*"],
      }),
    );

    // Lightsail authorizes these on the instance UUID
    // (Instance/<uuid>). Instance/<name> never matches, so naming
    // vaultwarden, personal-web, or homeassistant here would not let the
    // function restart them. The handler only restarts
    // CONFIG.monitoredInstanceNames.
    monitorFn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: [
          "lightsail:StopInstance",
          "lightsail:StartInstance",
          "lightsail:GetInstanceState",
        ],
        resources: [
          `arn:aws:lightsail:${CONFIG.region}:${this.account}:Instance/*`,
        ],
      }),
    );

    this.alertTopic.grantPublish(monitorFn);
    this.monitorFunction = monitorFn;

    new events.Rule(this, "NextcloudMonitorSchedule", {
      schedule: events.Schedule.rate(Duration.hours(1)),
      targets: [new targets.LambdaFunction(monitorFn)],
    });
  }
}
