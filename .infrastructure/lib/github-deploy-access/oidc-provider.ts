import * as cdk from "aws-cdk-lib";
import * as iam from "aws-cdk-lib/aws-iam";
import { PROVIDER_ACCOUNT } from "./repo-deploy-access";

export interface GithubOidcProviderProps {
  readonly url: string;
  readonly clientIds: readonly string[];
  readonly thumbprints: readonly string[];
}

/**
 * The account's one GitHub OIDC provider. Synthesized only after
 * `provider.json` records the live thumbprints.
 */
export class GithubOidcProviderStack extends cdk.Stack {
  constructor(
    scope: cdk.App,
    id: string,
    props: cdk.StackProps & GithubOidcProviderProps,
  ) {
    super(scope, id, props);
    if (props.thumbprints.length === 0) {
      throw new Error("GitHub OIDC provider thumbprints are empty");
    }
    if (!props.url.startsWith("https://token.actions.githubusercontent.com")) {
      throw new Error(`Refusing OIDC provider URL ${props.url}`);
    }
    const provider = new iam.CfnOIDCProvider(this, "GithubOidcProvider", {
      url: props.url,
      clientIdList: [...props.clientIds],
      thumbprintList: [...props.thumbprints],
    });
    provider.cfnOptions.deletionPolicy = cdk.CfnDeletionPolicy.RETAIN;
    provider.cfnOptions.updateReplacePolicy = cdk.CfnDeletionPolicy.RETAIN;
    new cdk.CfnOutput(this, "ProviderArn", {
      value: `arn:aws:iam::${PROVIDER_ACCOUNT}:oidc-provider/token.actions.githubusercontent.com`,
    });
  }
}
