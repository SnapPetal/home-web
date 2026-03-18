import { Stack, StackProps, CfnOutput, RemovalPolicy } from "aws-cdk-lib";
import { Construct } from "constructs";
import * as cognito from "aws-cdk-lib/aws-cognito";

export class CognitoStack extends Stack {
  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props);

    const userPool = new cognito.UserPool(this, "ThonbeckerBizUserPool", {
      userPoolName: "thonbecker-biz-users",
      selfSignUpEnabled: true,
      signInAliases: {
        email: true,
      },
      autoVerify: {
        email: true,
      },
      standardAttributes: {
        email: {
          required: true,
          mutable: true,
        },
      },
      passwordPolicy: {
        minLength: 8,
        requireLowercase: true,
        requireUppercase: true,
        requireDigits: true,
        requireSymbols: false,
      },
      accountRecovery: cognito.AccountRecovery.EMAIL_ONLY,
      removalPolicy: RemovalPolicy.RETAIN,
    });

    const userPoolClient = new cognito.UserPoolClient(
      this,
      "ThonbeckerBizUserPoolClient",
      {
        userPool,
        userPoolClientName: "thonbecker-biz-client",
        authFlows: {
          userPassword: true,
          userSrp: true,
        },
        oAuth: {
          flows: {
            authorizationCodeGrant: true,
          },
          scopes: [
            cognito.OAuthScope.EMAIL,
            cognito.OAuthScope.OPENID,
            cognito.OAuthScope.PROFILE,
          ],
          callbackUrls: [
            "https://thonbecker.biz/login/oauth2/code/cognito",
            "http://localhost:8080/login/oauth2/code/cognito",
          ],
          logoutUrls: ["https://thonbecker.biz/", "http://localhost:8080/"],
        },
        generateSecret: false,
      },
    );

    const userPoolDomain = new cognito.UserPoolDomain(
      this,
      "ThonbeckerBizUserPoolDomain",
      {
        userPool,
        cognitoDomain: {
          domainPrefix: "thonbecker-biz",
        },
      },
    );

    new CfnOutput(this, "UserPoolId", {
      value: userPool.userPoolId,
      description: "Cognito User Pool ID",
    });

    new CfnOutput(this, "UserPoolClientId", {
      value: userPoolClient.userPoolClientId,
      description: "Cognito User Pool Client ID",
    });

    new CfnOutput(this, "UserPoolDomain", {
      value: userPoolDomain.domainName,
      description: "Cognito Hosted UI domain prefix",
    });

    new CfnOutput(this, "HostedUIUrl", {
      value: `https://${userPoolDomain.domainName}.auth.${this.region}.amazoncognito.com`,
      description: "Cognito Hosted UI base URL",
    });
  }
}
