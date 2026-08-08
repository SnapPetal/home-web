import { Stack, StackProps, CfnOutput, SecretValue } from "aws-cdk-lib";
import { Construct } from "constructs";
import * as iam from "aws-cdk-lib/aws-iam";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";
import * as ses from "aws-cdk-lib/aws-ses";

interface IamStackProps extends StackProps {
  processedMediaBucketArn: string;
}

export class IamStack extends Stack {
  public readonly user: iam.User;
  public readonly mediaConvertRole: iam.Role;

  constructor(scope: Construct, id: string, props: IamStackProps) {
    super(scope, id, props);

    this.mediaConvertRole = new iam.Role(this, "SkateTricksMediaConvertRole", {
      roleName: "homeweb-skatetricks-mediaconvert-role",
      assumedBy: new iam.ServicePrincipal("mediaconvert.amazonaws.com"),
      description:
        "MediaConvert execution role for PersonalWeb Skatetricks transcoding",
      inlinePolicies: {
        SkateTricksMediaAccess: new iam.PolicyDocument({
          statements: [
            new iam.PolicyStatement({
              effect: iam.Effect.ALLOW,
              actions: ["s3:GetObject", "s3:GetObjectVersion"],
              resources: [
                `${props.processedMediaBucketArn}/skatetricks/input/*`,
              ],
            }),
            new iam.PolicyStatement({
              effect: iam.Effect.ALLOW,
              actions: ["s3:PutObject"],
              resources: [
                `${props.processedMediaBucketArn}/skatetricks/output/*`,
              ],
            }),
            new iam.PolicyStatement({
              effect: iam.Effect.ALLOW,
              actions: ["s3:ListBucket"],
              resources: [props.processedMediaBucketArn],
              conditions: {
                StringLike: {
                  "s3:prefix": ["skatetricks/input/*", "skatetricks/output/*"],
                },
              },
            }),
          ],
        }),
      },
    });

    const githubActionsDeployRole = new iam.Role(
      this,
      "GitHubActionsDeployRole",
      {
        roleName: "GitHubActionsHomeWebDeploy",
        description:
          "OIDC role assumed by GitHub Actions for HomeWeb CDK deployments",
        assumedBy: new iam.OpenIdConnectPrincipal(
          iam.OpenIdConnectProvider.fromOpenIdConnectProviderArn(
            this,
            "GitHubOidcProvider",
            `arn:aws:iam::${Stack.of(this).account}:oidc-provider/token.actions.githubusercontent.com`,
          ),
        ).withConditions({
          StringEquals: {
            "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
          },
          StringLike: {
            // Keep the immutable owner/repository ID subject so renaming or
            // transferring the repository does not invalidate this role. The
            // named subject remains temporarily for migration compatibility.
            "token.actions.githubusercontent.com:sub": [
              "repo:SnapPetal@6395602/home-web@323208810:ref:refs/heads/main",
              "repo:SnapPetal/home-web:ref:refs/heads/main",
            ],
          },
        }),
        managedPolicies: [
          iam.ManagedPolicy.fromAwsManagedPolicyName("AdministratorAccess"),
        ],
      },
    );

    const openAiApiKeySecret = new secretsmanager.Secret(
      this,
      "PersonalWebOpenAiApiKey",
      {
        secretName: "personalweb/openai-api-key",
        description:
          "OpenAI API key for the PersonalWeb Spring AI runtime. Update this secret value after deployment.",
      },
    );

    const personalWebAdminCredentials = new secretsmanager.Secret(
      this,
      "PersonalWebAdminCredentials",
      {
        secretName: "personalweb/admin-credentials",
        description:
          "HTTP Basic credentials for PersonalWeb booking administration.",
        generateSecretString: {
          secretStringTemplate: JSON.stringify({ username: "admin" }),
          generateStringKey: "password",
          passwordLength: 32,
          excludePunctuation: true,
        },
      },
    );

    // Managed policy for PersonalWeb AWS service integrations.
    const policy = new iam.ManagedPolicy(this, "PersonalWebServicesPolicy", {
      managedPolicyName: "homeweb-personalweb-services-policy",
      statements: [
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: ["secretsmanager:GetSecretValue"],
          resources: [
            openAiApiKeySecret.secretArn,
            personalWebAdminCredentials.secretArn,
          ],
        }),
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: ["polly:SynthesizeSpeech"],
          resources: ["*"],
        }),
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: ["s3:PutObject", "s3:GetObject", "s3:DeleteObject"],
          resources: [`${props.processedMediaBucketArn}/*`],
        }),
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: ["s3:ListBucket"],
          resources: [props.processedMediaBucketArn],
        }),
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: [
            "mediaconvert:DescribeEndpoints",
            "mediaconvert:CreateJob",
            "mediaconvert:GetJob",
          ],
          resources: ["*"],
        }),
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: ["iam:PassRole"],
          resources: [this.mediaConvertRole.roleArn],
        }),
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: ["ses:SendEmail", "ses:SendRawEmail"],
          resources: ["*"],
        }),
      ],
    });

    // Create IAM User for website service integrations.
    this.user = new iam.User(this, "PersonalWebServicesUser", {
      userName: "homeweb-services-user",
      managedPolicies: [policy],
    });
    const userResource = this.user.node.defaultChild as iam.CfnUser;
    userResource.overrideLogicalId("BedrockPollyS3UserEEBCB033");

    // Create access key for the user
    const accessKey = new iam.CfnAccessKey(this, "UserAccessKey", {
      userName: this.user.userName,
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
      secretObjectValue: {
        service: SecretValue.unsafePlainText("homeweb-services"),
        accessKeyId: SecretValue.resourceAttribute(accessKey.ref),
        secretAccessKey: SecretValue.resourceAttribute(
          accessKey.attrSecretAccessKey,
        ),
        region: SecretValue.unsafePlainText("us-east-1"),
      },
    });

    // Create SES email identity for verified sender
    const emailIdentity = new ses.EmailIdentity(this, "SenderEmailIdentity", {
      identity: ses.Identity.email("thon.becker@gmail.com"),
    });

    new CfnOutput(this, "SESEmailIdentity", {
      value: emailIdentity.emailIdentityName,
      description: "SES verified email identity",
    });

    new CfnOutput(this, "MediaConvertRoleArn", {
      value: this.mediaConvertRole.roleArn,
      description:
        "MediaConvert execution role ARN for Skatetricks transcoding",
    });

    new CfnOutput(this, "PersonalWebOpenAiApiKeySecretArn", {
      value: openAiApiKeySecret.secretArn,
      description: "Secrets Manager ARN for the PersonalWeb OpenAI API key",
    });

    new CfnOutput(this, "PersonalWebAdminCredentialsSecretArn", {
      value: personalWebAdminCredentials.secretArn,
      description:
        "Secrets Manager ARN for the PersonalWeb booking administrator credentials",
    });

    new CfnOutput(this, "GitHubActionsDeployRoleArn", {
      value: githubActionsDeployRole.roleArn,
      description: "IAM role ARN assumed by GitHub Actions via OIDC",
    });
  }
}
