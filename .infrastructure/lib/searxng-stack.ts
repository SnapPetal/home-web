import { CfnOutput, RemovalPolicy, Stack, StackProps } from "aws-cdk-lib";
import { Construct } from "constructs";
import * as ecr from "aws-cdk-lib/aws-ecr";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lightsail from "aws-cdk-lib/aws-lightsail";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";
import { CONFIG } from "./config";

/**
 * SearXNG on a Lightsail container service (Nano, one node).
 *
 * `CfnContainer` creates the service, the Lightsail certificate, the private
 * ECR repository, and the ECR image-puller role. It does not set
 * `containerServiceDeployment` or `publicDomainNames`:
 *
 * - The image has to be pushed before a deployment can reference it, and the
 *   repository policy has to exist before Lightsail can pull. `.github/workflows/deploy.yml`
 *   runs `.infrastructure/searxng/deploy.sh` after `cdk deploy` to build the
 *   linux/amd64 image, push it, and call `create-container-service-deployment`.
 * - `SEARXNG_SECRET` is read from Secrets Manager in that script. Putting it
 *   on `CfnContainer` would copy the value into the CloudFormation template
 *   and the Lightsail deployment. The API stores container environment
 *   variables in plaintext either way; keeping the injection in the script
 *   at least keeps the value out of the template and out of git.
 * - The certificate cannot be attached until DNS validation succeeds, which
 *   cannot happen until this stack has created the certificate. The script
 *   attaches `search.thonbecker.biz` with `update-container-service` once the
 *   certificate is ISSUED, and repeats that if a later stack update drops it.
 */
export class SearxngStack extends Stack {
  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props);

    const secret = new secretsmanager.Secret(this, "SearxngSecret", {
      secretName: CONFIG.searxng.secretName,
      description:
        "SearXNG server.secret_key. Injected into the Lightsail container deployment at deploy time. Lightsail stores container environment variables in plaintext.",
      generateSecretString: {
        excludePunctuation: true,
        passwordLength: 64,
      },
      removalPolicy: RemovalPolicy.RETAIN,
    });

    const certificate = new lightsail.CfnCertificate(this, "Certificate", {
      certificateName: CONFIG.searxng.certificateName,
      domainName: CONFIG.searxng.domainName,
    });

    // Nano is 0.25 vCPU, 512 MB RAM, $7/month at scale 1.
    const service = new lightsail.CfnContainer(this, "Service", {
      serviceName: CONFIG.searxng.serviceName,
      power: "nano",
      scale: 1,
      privateRegistryAccess: {
        ecrImagePullerRole: { isActive: true },
      },
    });

    const repository = new ecr.Repository(this, "Repository", {
      repositoryName: CONFIG.searxng.repositoryName,
      imageScanOnPush: true,
      imageTagMutability: ecr.TagMutability.MUTABLE,
      removalPolicy: RemovalPolicy.RETAIN,
      lifecycleRules: [
        {
          description: "Keep the last 10 SearXNG images",
          maxImageCount: 10,
        },
      ],
    });
    repository.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: "AllowLightsailPull",
        principals: [
          new iam.ArnPrincipal(
            service.attrPrivateRegistryAccessEcrImagePullerRolePrincipalArn,
          ),
        ],
        actions: ["ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer"],
      }),
    );

    new CfnOutput(this, "ServiceName", {
      value: CONFIG.searxng.serviceName,
    });
    new CfnOutput(this, "ServiceUrl", {
      value: service.attrUrl,
      description:
        "Default Lightsail URL. The personal-web tunnel uses this hostname as the origin for search.thonbecker.biz.",
    });
    new CfnOutput(this, "RepositoryUri", {
      value: repository.repositoryUri,
    });
    new CfnOutput(this, "CertificateName", {
      value: certificate.certificateName,
    });
    new CfnOutput(this, "DomainName", {
      value: CONFIG.searxng.domainName,
    });
    new CfnOutput(this, "SecretName", {
      value: secret.secretName,
    });
    new CfnOutput(this, "ImagePullerRoleArn", {
      value: service.attrPrivateRegistryAccessEcrImagePullerRolePrincipalArn,
      description: "Principal allowed to pull the searxng ECR repository",
    });
  }
}
