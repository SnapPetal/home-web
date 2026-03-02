import { Stack, StackProps, CfnOutput, SecretValue } from "aws-cdk-lib";
import { Construct } from "constructs";
import * as iam from "aws-cdk-lib/aws-iam";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";

interface IamStackProps extends StackProps {
  processedMediaBucketArn: string;
}

export class IamStack extends Stack {
  public readonly user: iam.User;
  public readonly role: iam.Role; // Temporary: will remove in stage 2

  constructor(scope: Construct, id: string, props: IamStackProps) {
    super(scope, id, props);

    // Managed policy for website service integrations
    const policy = new iam.ManagedPolicy(this, "BedrockPollyS3Policy", {
      statements: [
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: [
            "bedrock:InvokeModel",
            "bedrock:InvokeModelWithResponseStream",
            "bedrock:ListFoundationModels",
            "bedrock:GetFoundationModel",
            "aws-marketplace:Subscribe",
            "aws-marketplace:Unsubscribe",
            "aws-marketplace:ViewSubscriptions",
          ],
          resources: ["*"],
        }),
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: ["polly:SynthesizeSpeech"],
          resources: ["*"],
        }),
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: ["s3:PutObject", "s3:GetObject"],
          resources: [`${props.processedMediaBucketArn}/*`],
        }),
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: ["s3:ListBucket"],
          resources: [props.processedMediaBucketArn],
        }),
      ],
    });

    // Temporary: Keep role to avoid CloudFormation export deletion
    // Will be removed in stage 2 after S3VectorsStack no longer imports it
    this.role = new iam.Role(this, "BedrockPollyS3Role", {
      assumedBy: new iam.AccountPrincipal(this.account),
      description: "Temporary - will be removed after S3VectorsStack update",
      managedPolicies: [policy],
    });

    // Create IAM User for website service integrations
    this.user = new iam.User(this, "BedrockPollyS3User", {
      userName: "homeweb-services-user",
      managedPolicies: [policy],
    });

    // Create access key for the user
    const accessKey = new iam.CfnAccessKey(this, "UserAccessKey", {
      userName: this.user.userName,
    });

    // Output role ARN (temporary - keeping export for Stage 1)
    new CfnOutput(this, "RoleArn", {
      value: this.role.roleArn,
      description: "ARN of the IAM role (will be removed in Stage 2)",
    });

    // Output user ARN and access credentials
    new CfnOutput(this, "UserArn", {
      value: this.user.userArn,
      description: "ARN of the IAM user",
    });

    new CfnOutput(this, "AccessKeyId", {
      value: accessKey.ref,
      description: "Access Key ID for the IAM user",
    });

    new secretsmanager.Secret(this, "UserSecretAccessKey", {
      secretName: "homeweb-services-user-secret-key",
      secretStringValue: SecretValue.resourceAttribute(
        accessKey.attrSecretAccessKey,
      ),
    });
  }
}
