import { RemovalPolicy, Stack, StackProps, CfnOutput } from "aws-cdk-lib";
import { Construct } from "constructs";
import * as iam from "aws-cdk-lib/aws-iam";
import * as s3vectors from "aws-cdk-lib/aws-s3vectors";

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
        // Allow listing all vector buckets (required by some SDK calls)
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: ["s3vectors:ListVectorBuckets"],
          resources: ["*"],
        }),
      ],
    });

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
