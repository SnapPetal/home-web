import * as cdk from "aws-cdk-lib";
import * as iam from "aws-cdk-lib/aws-iam";
import { ACCOUNT, providerSnapshot } from "./catalog";

/**
 * The account's existing GitHub OIDC provider. Thumbprints come from the
 * live read. The gate stays blocked so this stack is import-only.
 */
export class GithubOidcProviderStack extends cdk.Stack {
  constructor(scope: cdk.App, id: string, props: cdk.StackProps) {
    super(scope, id, props);
    const snapshot = providerSnapshot();
    const url = snapshot.Url.startsWith("https://")
      ? snapshot.Url
      : `https://${snapshot.Url}`;
    if (url !== "https://token.actions.githubusercontent.com") {
      throw new Error(`Refusing OIDC provider URL ${snapshot.Url}`);
    }
    if (snapshot.ThumbprintList.length === 0) {
      throw new Error("GitHub OIDC provider thumbprints are empty");
    }
    const provider = new iam.CfnOIDCProvider(this, "GithubOidcProvider", {
      url,
      clientIdList: [...snapshot.ClientIDList],
      thumbprintList: [...snapshot.ThumbprintList],
    });
    provider.cfnOptions.deletionPolicy = cdk.CfnDeletionPolicy.RETAIN;
    provider.cfnOptions.updateReplacePolicy = cdk.CfnDeletionPolicy.RETAIN;
    new cdk.CfnOutput(this, "ProviderArn", {
      value: `arn:aws:iam::${ACCOUNT}:oidc-provider/token.actions.githubusercontent.com`,
    });
    new cdk.CfnOutput(this, "AdoptionGate", { value: "blocked" });
  }
}
