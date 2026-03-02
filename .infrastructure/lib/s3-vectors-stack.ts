import { RemovalPolicy, Stack, StackProps, CfnOutput } from "aws-cdk-lib";
import { Construct } from "constructs";
import * as iam from "aws-cdk-lib/aws-iam";
import * as s3vectors from "aws-cdk-lib/aws-s3vectors";

interface S3VectorsStackProps extends StackProps {
  /** Personal IAM role (deprecated, no longer used) */
  role?: iam.IRole;
  /** Personal IAM user to grant s3vectors access (homeweb-services-user) */
  user: iam.IUser;
}

/**
 * Amazon S3 Vectors bucket for storing and querying vector embeddings.
 *
 * Grants the personal IAM user full s3vectors access so they can
 * create indexes, put/get/query/delete vectors, and manage the bucket.
 *
 * The role prop is deprecated and no longer used (will be removed in stage 2).
 *
 * Encryption defaults to AES-256 (SSE-S3) at the bucket level.
 * RemovalPolicy is RETAIN — the bucket must be emptied before it can be
 * deleted by CloudFormation.
 */
export class S3VectorsStack extends Stack {
  constructor(scope: Construct, id: string, props: S3VectorsStackProps) {
    super(scope, id, props);

    const vectorBucket = new s3vectors.CfnVectorBucket(this, "VectorBucket", {
      vectorBucketName: "thonbecker-vectors",
      encryptionConfiguration: {
        sseType: "AES256",
      },
    });

    vectorBucket.applyRemovalPolicy(RemovalPolicy.RETAIN);

    const bucketArn = vectorBucket.attrVectorBucketArn;

    // IAM policy granting full s3vectors operations on this bucket
    const vectorsPolicy = new iam.ManagedPolicy(this, "VectorsAccessPolicy", {
      managedPolicyName: "S3VectorsFullAccess-thonbecker-vectors",
      description:
        "Full s3vectors access to the thonbecker-vectors bucket and its indexes",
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
        // Allow listing all vector buckets (required by some SDK calls)
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: ["s3vectors:ListVectorBuckets"],
          resources: ["*"],
        }),
      ],
    });

    // Only attach to user (role is deprecated and not passed anymore)
    vectorsPolicy.attachToUser(props.user);

    new CfnOutput(this, "VectorBucketArn", {
      value: bucketArn,
      description: "S3 Vectors bucket ARN",
    });

    new CfnOutput(this, "VectorBucketName", {
      value: "thonbecker-vectors",
      description: "S3 Vectors bucket name",
    });

    new CfnOutput(this, "AccessPolicyArn", {
      value: vectorsPolicy.managedPolicyArn,
      description: "ARN of the IAM managed policy granting s3vectors access",
    });
  }
}
