import { Duration, RemovalPolicy, Stack, StackProps } from "aws-cdk-lib";
import { Construct } from "constructs";
import * as path from "path";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as logs from "aws-cdk-lib/aws-logs";
import * as scheduler from "aws-cdk-lib/aws-scheduler";
import * as sqs from "aws-cdk-lib/aws-sqs";

export class OpencloudArchiveStack extends Stack {
  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props);

    const bucket = "opencloud-files-thonbecker";
    const queue = new sqs.Queue(this, "FailureQueue", {
      retentionPeriod: Duration.days(14),
    });
    const cleanupLog = new logs.LogGroup(this, "SetExpiryLog", {
      retention: logs.RetentionDays.TWO_WEEKS,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const cleanup = new lambda.Function(this, "SetExpiry", {
      runtime: lambda.Runtime.PYTHON_3_13,
      handler: "index.handler",
      timeout: Duration.minutes(1),
      deadLetterQueue: queue,
      retryAttempts: 2,
      logGroup: cleanupLog,
      code: lambda.Code.fromAsset(
        path.join(__dirname, "../functions/opencloud-archive"),
        { exclude: ["*_test.py", "__pycache__"] },
      ),
    });
    cleanup.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["s3:PutLifecycleConfiguration"],
        resources: [`arn:${this.partition}:s3:::${bucket}`],
      }),
    );
    const role = new iam.Role(this, "ScheduleRole", {
      assumedBy: new iam.ServicePrincipal("scheduler.amazonaws.com"),
    });
    cleanup.grantInvoke(role);
    queue.grantSendMessages(role);
    new scheduler.CfnSchedule(this, "ExpireAfterRetention", {
      flexibleTimeWindow: { mode: "OFF" },
      scheduleExpression: "at(2027-02-26T00:00:00)",
      scheduleExpressionTimezone: "UTC",
      target: {
        arn: cleanup.functionArn,
        roleArn: role.roleArn,
        deadLetterConfig: { arn: queue.queueArn },
        retryPolicy: {
          maximumEventAgeInSeconds: 86400,
          maximumRetryAttempts: 185,
        },
      },
    });
  }
}
