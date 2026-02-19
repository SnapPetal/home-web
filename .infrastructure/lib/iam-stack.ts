import { Stack, StackProps, CfnOutput, SecretValue } from "aws-cdk-lib";
import { Construct } from "constructs";
import * as iam from "aws-cdk-lib/aws-iam";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";

interface IamStackProps extends StackProps {
  processedMediaBucketArn: string;
}

export class IamStack extends Stack {
  public readonly role: iam.Role;
  public readonly user: iam.User;

  constructor(scope: Construct, id: string, props: IamStackProps) {
    super(scope, id, props);

    // Create IAM Policy with the specified permissions
    const policyDocument = new iam.PolicyDocument({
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

    // Create IAM Role
    this.role = new iam.Role(this, "BedrockPollyS3Role", {
      assumedBy: new iam.AccountPrincipal(this.account),
      description: "Role for Bedrock, Polly, and S3 access",
      inlinePolicies: {
        BedrockPollyS3Policy: policyDocument,
      },
    });

    // Create IAM User
    this.user = new iam.User(this, "BedrockPollyS3User", {
      userName: "bedrock-polly-s3-user",
    });

    // Attach the same policy to the user
    this.user.attachInlinePolicy(
      new iam.Policy(this, "BedrockPollyS3UserPolicy", {
        document: policyDocument,
      }),
    );

    // Create access key for the user
    const accessKey = new iam.CfnAccessKey(this, "UserAccessKey", {
      userName: this.user.userName,
    });

    // Output the role ARN, user ARN, and access credentials
    new CfnOutput(this, "RoleArn", {
      value: this.role.roleArn,
      description: "ARN of the IAM role",
    });

    new CfnOutput(this, "UserArn", {
      value: this.user.userArn,
      description: "ARN of the IAM user",
    });

    new CfnOutput(this, "AccessKeyId", {
      value: accessKey.ref,
      description: "Access Key ID for the IAM user",
    });

    new secretsmanager.Secret(this, "UserSecretAccessKey", {
      secretName: "bedrock-polly-s3-user-secret-key",
      secretStringValue: SecretValue.resourceAttribute(
        accessKey.attrSecretAccessKey,
      ),
    });
  }
}
