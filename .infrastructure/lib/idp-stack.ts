import { Stack, StackProps } from "aws-cdk-lib";
import { Construct } from "constructs";
import * as cognito from "aws-cdk-lib/aws-cognito";

export class IdpStack extends Stack {
  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props);

    const personalUserPool = new cognito.UserPool(this, "personalUserpool", {
      userPoolName: "personalUserpool",
      selfSignUpEnabled: true,
      autoVerify: { email: false },
      signInAliases: { email: true },
      standardAttributes: {
        fullname: {
          required: true,
          mutable: true,
        },
      },
    });

    // Add Resource Server for foosball API
    const foosballAccessScope = new cognito.ResourceServerScope({
      scopeName: "access",
      scopeDescription: "Access to foosball API",
    });

    const foosballResourceServer = personalUserPool.addResourceServer(
      "FoosballResourceServer",
      {
        identifier: "foosball.thonbecker.biz",
        scopes: [foosballAccessScope],
      },
    );

    // Add machine-to-machine client for thonbecker.biz
    personalUserPool.addClient("thonbecker-biz-machine-client", {
      generateSecret: true,
      oAuth: {
        flows: {
          clientCredentials: true,
        },
        scopes: [
          cognito.OAuthScope.resourceServer(
            foosballResourceServer,
            foosballAccessScope,
          ),
        ],
      },
      supportedIdentityProviders: [
        cognito.UserPoolClientIdentityProvider.COGNITO,
      ],
    });
  }
}
