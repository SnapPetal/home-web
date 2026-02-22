import { Duration, Stack, StackProps } from "aws-cdk-lib";
import { Construct } from "constructs";
import * as events from "aws-cdk-lib/aws-events";
import * as targets from "aws-cdk-lib/aws-events-targets";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as nodejs from "aws-cdk-lib/aws-lambda-nodejs";
import * as sns from "aws-cdk-lib/aws-sns";
import * as subscriptions from "aws-cdk-lib/aws-sns-subscriptions";
import * as path from "path";

export class NextcloudMonitoringStack extends Stack {
  public readonly alertTopic: sns.Topic;

  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props);

    const instanceName = "nextcloud-prod";
    const alertEmail = "thon.becker@gmail.com";

    this.alertTopic = new sns.Topic(this, "NextcloudRecoveryTopic", {
      displayName: "Nextcloud Auto-Recovery Notifications",
    });
    this.alertTopic.addSubscription(
      new subscriptions.EmailSubscription(alertEmail),
    );

    const monitorFn = new nodejs.NodejsFunction(this, "NextcloudMonitorFn", {
      entry: path.join(
        __dirname,
        "..",
        "functions",
        "nextcloud-monitor",
        "index.ts",
      ),
      handler: "handler",
      runtime: lambda.Runtime.NODEJS_22_X,
      timeout: Duration.seconds(120),
      memorySize: 128,
      environment: {
        INSTANCE_NAME: instanceName,
        SNS_TOPIC_ARN: this.alertTopic.topicArn,
        REGION: "us-east-1",
        KUMA_STATUS_URL:
          "https://status.thonbecker.biz/api/status-page/heartbeat/nextcloud",
      },
    });

    monitorFn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: [
          "lightsail:GetInstanceMetricData",
          "lightsail:StopInstance",
          "lightsail:StartInstance",
          "lightsail:GetInstanceState",
        ],
        resources: ["*"],
      }),
    );

    this.alertTopic.grantPublish(monitorFn);

    new events.Rule(this, "NextcloudMonitorSchedule", {
      schedule: events.Schedule.rate(Duration.minutes(5)),
      targets: [new targets.LambdaFunction(monitorFn)],
    });
  }
}
