import { Stack, StackProps } from "aws-cdk-lib";
import { Construct } from "constructs";
import * as cognito from "aws-cdk-lib/aws-cognito";
import * as acm from "aws-cdk-lib/aws-certificatemanager";
import * as route53 from "aws-cdk-lib/aws-route53";
import * as route53Targets from "aws-cdk-lib/aws-route53-targets";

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

    const zone = route53.HostedZone.fromLookup(this, "Zone", {
      domainName: "thonbecker.com",
    });

    const cert = new acm.Certificate(this, "Certificate", {
      domainName: "id.thonbecker.com",
      validation: acm.CertificateValidation.fromDns(zone),
    });
    const personalUserPoolDomain = personalUserPool.addDomain("CustomDomain", {
      customDomain: {
        domainName: "id.thonbecker.com",
        certificate: cert,
      },
    });

    new route53.ARecord(this, "AliasRecord", {
      zone: zone,
      recordName: "id.thonbecker.com",
      target: route53.RecordTarget.fromAlias(
        new route53Targets.CloudFrontTarget(personalUserPoolDomain.cloudFrontDistribution),
      ),
    });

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
