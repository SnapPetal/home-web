import { SecretValue, Stack, StackProps, CfnOutput } from "aws-cdk-lib";
import { Construct } from "constructs";
import * as iam from "aws-cdk-lib/aws-iam";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";
import * as sns from "aws-cdk-lib/aws-sns";

/**
 * IAM user for Netdata monitoring service running on Lightsail.
 * Grants SNS publish permissions for health alerts via health_alarm_notify.conf.
 * Credentials stored in Secrets Manager under "netdata-user-secret-key".
 */
export class NetdataStack extends Stack {
  constructor(
    scope: Construct,
    id: string,
    props?: StackProps & { snsTopic: sns.ITopic },
  ) {
    super(scope, id, props);

    // Service account for Netdata
    const netdataUser = new iam.User(this, "NetdataUser", {
      userName: "netdata-sns-user",
    });

    // Grant SNS publish permissions
    if (props?.snsTopic) {
      props.snsTopic.grantPublish(netdataUser);
    } else {
      // Fallback: grant permission to publish to any topic (less secure)
      netdataUser.addToPolicy(
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: ["sns:Publish"],
          resources: ["*"],
        }),
      );
    }

    const accessKey = new iam.CfnAccessKey(this, "NetdataUserAccessKey", {
      userName: netdataUser.userName,
    });

    new secretsmanager.Secret(this, "NetdataUserSecretKey", {
      secretName: "netdata-user-secret-key",
      secretObjectValue: {
        service: SecretValue.unsafePlainText("netdata-sns"),
        accessKeyId: SecretValue.resourceAttribute(accessKey.ref),
        secretAccessKey: SecretValue.resourceAttribute(
          accessKey.attrSecretAccessKey,
        ),
        region: SecretValue.unsafePlainText("us-east-1"),
        topicArn: props?.snsTopic
          ? SecretValue.unsafePlainText(props.snsTopic.topicArn)
          : SecretValue.unsafePlainText(""),
      },
    });

    new CfnOutput(this, "AccessKeyId", {
      value: accessKey.ref,
      description: "Access Key ID for the Netdata IAM user",
    });

    new CfnOutput(this, "SecretKeySecretName", {
      value: "netdata-user-secret-key",
      description: "Secrets Manager secret holding the IAM secret access key",
    });

    new CfnOutput(this, "UserName", {
      value: netdataUser.userName,
      description: "IAM user name for Netdata",
    });
  }
}
