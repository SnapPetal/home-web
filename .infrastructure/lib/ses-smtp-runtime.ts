import { CustomResource, Duration, RemovalPolicy, Stack } from "aws-cdk-lib";
import { Construct } from "constructs";
import * as path from "path";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as nodejs from "aws-cdk-lib/aws-lambda-nodejs";
import * as logs from "aws-cdk-lib/aws-logs";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";
import * as cr from "aws-cdk-lib/custom-resources";

/** Separate SMTP credentials for one app, restricted to its From address. */
export class SesSmtpRuntime extends Construct {
  constructor(
    scope: Construct,
    id: string,
    props: { appName: string; from: string; runtime: secretsmanager.ISecret },
  ) {
    super(scope, id);
    const stack = Stack.of(this);
    const user = new iam.User(this, "User", {
      userName: `${props.appName}-ses-smtp`,
    });
    user.addToPolicy(
      new iam.PolicyStatement({
        actions: ["ses:SendRawEmail"],
        resources: [
          `arn:${stack.partition}:ses:${stack.region}:${stack.account}:identity/thonbecker.biz`,
        ],
        conditions: { StringEquals: { "ses:FromAddress": props.from } },
      }),
    );
    user.applyRemovalPolicy(RemovalPolicy.RETAIN);
    const key = new iam.CfnAccessKey(this, "AccessKey", {
      userName: user.userName,
    });
    key.applyRemovalPolicy(RemovalPolicy.RETAIN);
    const fnLog = new logs.LogGroup(this, "RuntimeWriterLog", {
      retention: logs.RetentionDays.TWO_WEEKS,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const fn = new nodejs.NodejsFunction(this, "RuntimeWriter", {
      entry: path.join(__dirname, "../functions/ses-smtp-runtime/index.ts"),
      handler: "handler",
      runtime: lambda.Runtime.NODEJS_26_X,
      architecture: lambda.Architecture.X86_64,
      bundling: {
        // Node.js 26 Lambda does not include the AWS SDK.
        bundleAwsSDK: true,
      },
      timeout: Duration.seconds(60),
      logGroup: fnLog,
      description: `Update only ${props.appName} SMTP fields; preserve database and encryption settings.`,
    });
    props.runtime.grantRead(fn);
    props.runtime.grantWrite(fn);
    const providerLog = new logs.LogGroup(this, "ProviderLog", {
      retention: logs.RetentionDays.TWO_WEEKS,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const provider = new cr.Provider(this, "Provider", {
      onEventHandler: fn,
      logGroup: providerLog,
    });
    // Provider framework logging is disabled by default. Never enable event
    // logging: the IAM key is passed privately to derive the SMTP password.
    const fill = new CustomResource(this, "Configure", {
      serviceToken: provider.serviceToken,
      properties: {
        SecretId: props.runtime.secretArn,
        AccessKeyId: key.ref,
        SecretAccessKey: key.attrSecretAccessKey,
        Region: stack.region,
        From: props.from,
      },
    });
    fill.node.addDependency(props.runtime);
    fill.node.addDependency(user);
  }
}
