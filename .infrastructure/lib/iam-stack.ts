import {
  Stack,
  StackProps,
  CfnOutput,
  RemovalPolicy,
  SecretValue,
  Duration,
} from "aws-cdk-lib";
import { Construct } from "constructs";
import * as iam from "aws-cdk-lib/aws-iam";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";
import * as ses from "aws-cdk-lib/aws-ses";
import { CONFIG } from "./config";

interface IamStackProps extends StackProps {
  processedMediaBucketArn: string;
}

export class IamStack extends Stack {
  public readonly user: iam.User;
  public readonly mediaConvertRole: iam.Role;

  constructor(scope: Construct, id: string, props: IamStackProps) {
    super(scope, id, props);

    this.mediaConvertRole = new iam.Role(this, "SkateTricksMediaConvertRole", {
      roleName: CONFIG.personalSite.mediaConvertRoleName,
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

    // Managed policy for PersonalWeb AWS service integrations.
    const policy = new iam.ManagedPolicy(this, "PersonalWebServicesPolicy", {
      managedPolicyName: "homeweb-personalweb-services-policy",
      statements: [
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: [
            "bedrock:InvokeModel",
            "bedrock:InvokeModelWithResponseStream",
            "bedrock:ListFoundationModels",
            "bedrock:GetFoundationModel",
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
        // Policy document only. Description, managedPolicyName, and path
        // replace this named policy. The SES identity mail.thonbecker.biz
        // is not this resource and is left alone.
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: ["ses:SendEmail", "ses:SendRawEmail"],
          resources: [
            `arn:aws:ses:${CONFIG.region}:${CONFIG.account}:identity/${CONFIG.mailcow.domainName}`,
          ],
          conditions: {
            StringLike: {
              "ses:FromAddress": `*@${CONFIG.mailcow.domainName}`,
            },
          },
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
    this.user.applyRemovalPolicy(RemovalPolicy.RETAIN);

    // Create access key for the user
    const accessKey = new iam.CfnAccessKey(this, "UserAccessKey", {
      userName: this.user.userName,
    });
    accessKey.applyRemovalPolicy(RemovalPolicy.RETAIN);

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
        region: SecretValue.unsafePlainText(CONFIG.region),
      },
      removalPolicy: RemovalPolicy.RETAIN,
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

    const museUser = new iam.User(this, "MuseReadonlyUser", {
      userName: "muse-readonly",
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName("ReadOnlyAccess"),
      ],
    });
    museUser.applyRemovalPolicy(RemovalPolicy.RETAIN);

    const museAdmin = new iam.Role(this, "MuseOpsAdminRole", {
      roleName: "muse-ops-admin",
      description: "Account administrator assumable only by muse-readonly",
      assumedBy: new iam.ArnPrincipal(museUser.userArn),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName("AdministratorAccess"),
      ],
      maxSessionDuration: Duration.hours(1),
    });
    const museAdminResource = museAdmin.node.defaultChild as iam.CfnRole;
    museAdminResource.assumeRolePolicyDocument = {
      Version: "2012-10-17",
      Statement: [
        {
          Effect: "Allow",
          Principal: { AWS: museUser.userArn },
          Action: ["sts:AssumeRole", "sts:SetSourceIdentity"],
        },
      ],
    };
    museUser.addToPolicy(
      new iam.PolicyStatement({
        actions: ["sts:AssumeRole", "sts:SetSourceIdentity"],
        resources: [museAdmin.roleArn],
      }),
    );
    new CfnOutput(this, "MuseOpsAdminRoleArn", {
      value: museAdmin.roleArn,
      description: "Administrator role assumable only by muse-readonly",
    });
  }
}
