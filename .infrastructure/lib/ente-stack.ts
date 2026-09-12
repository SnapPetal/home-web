import {
  Duration,
  Stack,
  StackProps,
  CfnOutput,
  SecretValue,
  RemovalPolicy,
} from "aws-cdk-lib";
import { Construct } from "constructs";
import * as iam from "aws-cdk-lib/aws-iam";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";

export class EnteStack extends Stack {
  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props);

    const bucket = new s3.Bucket(this, "EntePhotosBucket", {
      bucketName: "ente-photos-thonbecker",
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      removalPolicy: RemovalPolicy.RETAIN,
      versioned: true,
      lifecycleRules: [
        {
          id: "abort-incomplete-uploads",
          enabled: true,
          abortIncompleteMultipartUploadAfter: Duration.days(1),
        },
      ],
      cors: [
        {
          allowedHeaders: ["*"],
          allowedMethods: [
            s3.HttpMethods.GET,
            s3.HttpMethods.PUT,
            s3.HttpMethods.POST,
            s3.HttpMethods.DELETE,
          ],
          allowedOrigins: ["https://photos.thonbecker.biz"],
          exposedHeaders: ["ETag"],
          maxAge: 3600,
        },
      ],
    });

    const user = new iam.User(this, "EnteS3User", {
      userName: "ente-s3-user",
    });

    bucket.grantReadWrite(user);
    bucket.grantPutAcl(user);

    user.addToPolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          "s3:ListBucket",
          "s3:GetBucketLocation",
          "s3:ListBucketMultipartUploads",
        ],
        resources: [bucket.bucketArn],
      }),
    );

    user.addToPolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["s3:AbortMultipartUpload", "s3:ListMultipartUploadParts"],
        resources: [`${bucket.bucketArn}/*`],
      }),
    );

    const accessKey = new iam.CfnAccessKey(this, "EnteUserAccessKey", {
      userName: user.userName,
    });

    new CfnOutput(this, "BucketName", {
      value: bucket.bucketName,
      description: "Ente Photos S3 bucket name",
    });

    new CfnOutput(this, "AccessKeyId", {
      value: accessKey.ref,
      description: "Access Key ID for the Ente IAM user",
    });

    new secretsmanager.Secret(this, "EnteUserSecretKey", {
      secretName: "ente-s3-user-secret-key",
      secretObjectValue: {
        service: SecretValue.unsafePlainText("ente-s3"),
        accessKeyId: SecretValue.resourceAttribute(accessKey.ref),
        secretAccessKey: SecretValue.resourceAttribute(
          accessKey.attrSecretAccessKey,
        ),
        region: SecretValue.unsafePlainText("us-east-1"),
        bucket: SecretValue.unsafePlainText("ente-photos-thonbecker"),
      },
    });
  }
}
