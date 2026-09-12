import {
  Duration,
  RemovalPolicy,
  SecretValue,
  Stack,
  StackProps,
  CfnOutput,
} from "aws-cdk-lib";
import { Construct } from "constructs";
import * as iam from "aws-cdk-lib/aws-iam";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";

/**
 * S3 bucket for automated MariaDB (Nextcloud) and PostgreSQL (Ente) database
 * backups, with a 7-day object expiration lifecycle.
 *
 * Also provisions a dedicated IAM user and access key so the Lightsail server
 * can upload backups via the backup-to-s3.sh script.  The secret access key is
 * stored in AWS Secrets Manager under "nextcloud-db-backup-user-secret-key".
 */
export class DbBackupStack extends Stack {
  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props);

    const bucket = new s3.Bucket(this, "DbBackupBucket", {
      bucketName: "nextcloud-db-backups-thonbecker",
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      removalPolicy: RemovalPolicy.RETAIN,
      versioned: true,
      lifecycleRules: [
        {
          id: "db-backup-7day-expiry",
          enabled: true,
          expiration: Duration.days(7),
          noncurrentVersionExpiration: Duration.days(7),
          abortIncompleteMultipartUploadAfter: Duration.days(1),
        },
      ],
    });

    // Service account for the Lightsail server
    const backupUser = new iam.User(this, "DbBackupUser", {
      userName: "nextcloud-db-backup-user",
    });

    // Upload access to all objects
    bucket.grantReadWrite(backupUser);

    // Bucket-level actions needed by aws s3 cp / aws s3 ls
    backupUser.addToPolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["s3:ListBucket", "s3:GetBucketLocation"],
        resources: [bucket.bucketArn],
      }),
    );

    const accessKey = new iam.CfnAccessKey(this, "DbBackupUserAccessKey", {
      userName: backupUser.userName,
    });

    new secretsmanager.Secret(this, "DbBackupUserSecretKey", {
      secretName: "nextcloud-db-backup-user-secret-key",
      secretObjectValue: {
        service: SecretValue.unsafePlainText("nextcloud-db-backup"),
        accessKeyId: SecretValue.resourceAttribute(accessKey.ref),
        secretAccessKey: SecretValue.resourceAttribute(
          accessKey.attrSecretAccessKey,
        ),
        region: SecretValue.unsafePlainText("us-east-1"),
        bucket: SecretValue.unsafePlainText("nextcloud-db-backups-thonbecker"),
      },
    });

    new CfnOutput(this, "BucketName", {
      value: bucket.bucketName,
      description: "DB backup S3 bucket name",
    });

    new CfnOutput(this, "BucketArn", {
      value: bucket.bucketArn,
      description: "DB backup S3 bucket ARN",
    });

    new CfnOutput(this, "AccessKeyId", {
      value: accessKey.ref,
      description: "Access Key ID for the DB backup IAM user",
    });

    new CfnOutput(this, "SecretKeySecretName", {
      value: "nextcloud-db-backup-user-secret-key",
      description: "Secrets Manager secret holding the IAM secret access key",
    });
  }
}
