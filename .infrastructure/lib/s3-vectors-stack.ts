import {
  RemovalPolicy,
  Stack,
  StackProps,
  CfnOutput,
  CfnDeletionPolicy,
  Fn,
} from "aws-cdk-lib";
import { Construct } from "constructs";
import * as iam from "aws-cdk-lib/aws-iam";
import * as s3vectors from "aws-cdk-lib/aws-s3vectors";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";

interface S3VectorsStackProps extends StackProps {
  /** Personal IAM user to grant s3vectors access (homeweb-services-user) */
  user: iam.IUser;
}

/**
 * Amazon S3 Vectors bucket for storing and querying vector embeddings.
 *
 * Grants the PersonalWeb service user access to manage the Skatetricks
 * vector index and read/write/query vectors.
 *
 * Encryption defaults to AES-256 (SSE-S3) at the bucket level.
 * RemovalPolicy is RETAIN — the bucket must be emptied before it can be
 * deleted by CloudFormation.
 */
export class S3VectorsStack extends Stack {
  public readonly vectorBucketArn: string;

  constructor(scope: Construct, id: string, props: S3VectorsStackProps) {
    super(scope, id, props);

    const vectorBucketName = "thonbecker-vectors";
    const vectorBucket = new s3vectors.CfnVectorBucket(this, "VectorBucket", {
      vectorBucketName,
      encryptionConfiguration: {
        sseType: "AES256",
      },
    });

    vectorBucket.applyRemovalPolicy(RemovalPolicy.RETAIN);

    const bucketArn = vectorBucket.attrVectorBucketArn;
    this.vectorBucketArn = bucketArn;

    // Dedicated external-service identity for the read/query/delete Cloudflare UI.
    // This must not reuse homeweb-services-user, which has unrelated application access.
    const cloudflareExplorerUser = new iam.User(
      this,
      "CloudflareExplorerUser",
      {
        userName: "cloudflare-s3v-explorer",
      },
    );
    cloudflareExplorerUser.applyRemovalPolicy(RemovalPolicy.RETAIN);

    // IAM policy granting PersonalWeb vector store operations on this bucket.
    const vectorsPolicy = new iam.ManagedPolicy(this, "VectorsAccessPolicy", {
      managedPolicyName: "homeweb-personalweb-s3vectors-policy",
      description:
        "S3 Vectors access for the PersonalWeb Skatetricks vector store",
      statements: [
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: [
            "s3vectors:GetVectorBucket",
            "s3vectors:CreateIndex",
            "s3vectors:GetIndex",
            "s3vectors:ListIndexes",
            "s3vectors:DeleteIndex",
            "s3vectors:PutVectors",
            "s3vectors:GetVectors",
            "s3vectors:QueryVectors",
            "s3vectors:DeleteVectors",
            "s3vectors:ListVectors",
          ],
          // Bucket-level and index-level resources
          resources: [bucketArn, `${bucketArn}/index/*`],
        }),
      ],
    });

    vectorsPolicy.attachToUser(props.user);

    const explorerPolicy = new iam.ManagedPolicy(
      this,
      "CloudflareExplorerPolicy",
      {
        managedPolicyName: "cloudflare-s3v-explorer-policy",
        description:
          "Read, query, and delete-vector access for the Cloudflare S3V Explorer",
        statements: [
          new iam.PolicyStatement({
            effect: iam.Effect.ALLOW,
            actions: [
              "s3vectors:GetVectorBucket",
              "s3vectors:ListIndexes",
              "s3vectors:ListVectors",
              "s3vectors:GetVectors",
              "s3vectors:QueryVectors",
              "s3vectors:DeleteVectors",
            ],
            resources: [bucketArn, `${bucketArn}/index/*`],
          }),
        ],
      },
    );
    explorerPolicy.attachToUser(cloudflareExplorerUser);

    const explorerAccessKey = new iam.CfnAccessKey(
      this,
      "CloudflareExplorerAccessKey",
      {
        userName: cloudflareExplorerUser.userName,
      },
    );
    explorerAccessKey.applyRemovalPolicy(RemovalPolicy.RETAIN);

    // CloudFormation assembles the generated key values into Secrets Manager;
    // no key value is written to source control or emitted as an output.
    const explorerCredentials = new secretsmanager.CfnSecret(
      this,
      "CloudflareExplorerCredentials",
      {
        name: "cloudflare/s3v-explorer/credentials",
        description:
          "Generated AWS credentials for the private Cloudflare S3V Explorer",
        secretString: Fn.sub(
          `{"accessKeyId":"\${AccessKeyId}","secretAccessKey":"\${SecretAccessKey}","region":"\${AWS::Region}","vectorBucket":"${vectorBucketName}"}`,
          {
            AccessKeyId: explorerAccessKey.ref,
            SecretAccessKey: explorerAccessKey.attrSecretAccessKey,
          },
        ),
      },
    );
    explorerCredentials.cfnOptions.deletionPolicy = CfnDeletionPolicy.RETAIN;
    explorerCredentials.cfnOptions.updateReplacePolicy =
      CfnDeletionPolicy.RETAIN;

    new CfnOutput(this, "VectorBucketArn", {
      value: bucketArn,
      description: "S3 Vectors bucket ARN",
    });

    new CfnOutput(this, "VectorBucketName", {
      value: vectorBucketName,
      description: "S3 Vectors bucket name",
    });

    new CfnOutput(this, "AccessPolicyArn", {
      value: vectorsPolicy.managedPolicyArn,
      description: "ARN of the IAM managed policy granting s3vectors access",
    });

    new CfnOutput(this, "CloudflareExplorerCredentialsSecretName", {
      value: "cloudflare/s3v-explorer/credentials",
      description:
        "Secrets Manager secret to copy into the Cloudflare Worker secrets",
    });
  }
}
