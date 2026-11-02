import {
  CfnOutput,
  RemovalPolicy,
  SecretValue,
  Stack,
  StackProps,
} from "aws-cdk-lib";
import * as ecr from "aws-cdk-lib/aws-ecr";
import * as iam from "aws-cdk-lib/aws-iam";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";
import { Construct } from "constructs";
import { CONFIG } from "./config";

/** Independent MCP resources; never replaces the OpenCloud instance or its data. */
export class OpencloudMcpStack extends Stack {
  constructor(scope: Construct, id: string, props: StackProps) {
    super(scope, id, props);
    const token = secretsmanager.Secret.fromSecretNameV2(
      this,
      "AppToken",
      "opencloud/mcp-app-token",
    );
    const user = new iam.User(this, "Reader", { userName: "opencloud-mcp" });
    user.applyRemovalPolicy(RemovalPolicy.RETAIN);
    token.grantRead(user);
    const key = new iam.CfnAccessKey(this, "ReaderKey", {
      userName: user.userName,
    });
    key.applyRemovalPolicy(RemovalPolicy.RETAIN);
    const credentials = new secretsmanager.Secret(this, "AwsCredentials", {
      secretName: "opencloud/mcp-aws",
      description:
        "Dedicated OpenCloud MCP AWS credentials; only reads opencloud/mcp-app-token.",
      secretStringValue: SecretValue.unsafePlainText(
        Stack.of(this).toJsonString({
          accessKeyId: key.ref,
          secretAccessKey: key.attrSecretAccessKey,
        }),
      ),
      removalPolicy: RemovalPolicy.RETAIN,
    });
    const image = new secretsmanager.Secret(this, "Image", {
      secretName: "opencloud/mcp-image",
      description:
        "OpenCloud MCP ECR image digest. Configuration, not a credential.",
      secretStringValue: SecretValue.unsafePlainText('{"image":""}'),
      removalPolicy: RemovalPolicy.RETAIN,
    });
    const repository = new ecr.Repository(this, "Repository", {
      repositoryName: "opencloud-mcp",
      imageScanOnPush: true,
      removalPolicy: RemovalPolicy.RETAIN,
      lifecycleRules: [{ maxImageCount: 10 }],
    });
    // A separate policy attaches to the existing host reader without changing its key.
    new iam.Policy(this, "HostRead", {
      users: [
        iam.User.fromUserName(this, "Host", CONFIG.opencloud.readerUserName),
      ],
      statements: [
        new iam.PolicyStatement({
          actions: ["secretsmanager:GetSecretValue"],
          resources: [credentials.secretArn, image.secretArn],
        }),
        new iam.PolicyStatement({
          actions: ["ecr:GetAuthorizationToken"],
          resources: ["*"],
        }),
        new iam.PolicyStatement({
          actions: [
            "ecr:BatchCheckLayerAvailability",
            "ecr:BatchGetImage",
            "ecr:GetDownloadUrlForLayer",
          ],
          resources: [repository.repositoryArn],
        }),
      ],
    });
    new CfnOutput(this, "McpRepositoryUri", {
      value: repository.repositoryUri,
    });
    new CfnOutput(this, "McpImageSecretName", { value: image.secretName });
  }
}
