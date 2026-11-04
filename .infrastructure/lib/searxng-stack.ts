import * as fs from "fs";
import * as path from "path";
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
 * - `SEARXNG_SECRET` and, once the tunnel token is real, `TUNNEL_TOKEN` are
 *   read from Secrets Manager in that script. Putting them on `CfnContainer`
 *   would copy the values into the CloudFormation template. The API stores
 *   container environment variables in plaintext either way; keeping the
 *   injection in the script at least keeps the values out of the template
 *   and out of git.
 * - cloudflared is a second container in that deployment. Its image is the
 *   official `cloudflare/cloudflared` pin under `.infrastructure/searxng/cloudflared/`,
 *   rebuilt `linux/amd64` and pushed to this repository. Nano stays 512 MB.
 *   cloudflared's steady RSS is about 30–50 MB on top of SearXNG.
 * - While `searxng/tunnel-serving` is not `yes`, the script keeps the public
 *   endpoint and attaches `search.thonbecker.biz` once the certificate is
 *   ISSUED. When `serving` is `yes`, the deployment has no public endpoint.
 *   The script refuses that until the tunnel token is set.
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

    // Applied only when the secret is created. create_tunnel.py fills `token`
    // from the Cloudflare tunnel. Do not change this template after that:
    // a new secret version would replace the live token.
    const tunnelSecret = new secretsmanager.Secret(this, "CloudflareTunnel", {
      secretName: CONFIG.searxng.tunnelSecretName,
      description:
        "Remotely managed Cloudflare Tunnel token for searxng. The deploy script injects it as TUNNEL_TOKEN. Not stored in git. Lightsail stores container environment variables in plaintext.",
      generateSecretString: {
        secretStringTemplate: JSON.stringify({
          token: "REPLACE_ME",
          tunnelId: "REPLACE_ME",
        }),
        generateStringKey: "generatedUnused",
        excludePunctuation: true,
        passwordLength: 32,
      },
      removalPolicy: RemovalPolicy.RETAIN,
    });

    // The deploy role reads this and does not write it. `serving` stays "no"
    // until search.thonbecker.biz answers through this tunnel. The next
    // container deploy then omits the public endpoint.
    const tunnelServingSecret = new secretsmanager.Secret(
      this,
      "CloudflareTunnelServing",
      {
        secretName: CONFIG.searxng.tunnelServingSecretName,
        description:
          "Set serving to yes only after search.thonbecker.biz answers through the searxng tunnel. The deploy script then omits the Lightsail public endpoint.",
        generateSecretString: {
          secretStringTemplate: JSON.stringify({
            serving: "no",
          }),
          generateStringKey: "generatedUnused",
          excludePunctuation: true,
          passwordLength: 32,
        },
        removalPolicy: RemovalPolicy.RETAIN,
      },
    );

    const certificate = new lightsail.CfnCertificate(this, "Certificate", {
      certificateName: CONFIG.searxng.certificateName,
      domainName: CONFIG.searxng.domainName,
    });

    // Nano is 0.25 vCPU, 512 MB RAM, $7/month at scale 1. SearXNG and
    // cloudflared share that memory. Stay on Nano unless the node is
    // OOM-killed; Micro is 1 GB at $10/month.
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
          // Preserve tagged runtime and rollback images across unrelated builds.
          // Build tags must never be reused or removed from referenced digests.
          description: "Keep tagged runtime images; retain 10 untagged images",
          tagStatus: ecr.TagStatus.UNTAGGED,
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
        "Default Lightsail URL. It stays up until searxng/tunnel-serving is yes. The searxng tunnel origin is http://localhost:8080.",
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
    new CfnOutput(this, "TunnelSecretName", {
      value: tunnelSecret.secretName,
    });
    new CfnOutput(this, "TunnelServingSecretName", {
      value: tunnelServingSecret.secretName,
      description:
        "Set serving to yes after search.thonbecker.biz answers through the searxng tunnel. The next container deploy then omits the public endpoint.",
    });

    const createTunnel = fs.readFileSync(
      path.join(__dirname, "../searxng/create_tunnel.py"),
      "utf8",
    );
    for (const needle of [
      CONFIG.searxng.tunnelSecretName,
      CONFIG.searxng.domainName,
      `http://localhost:${CONFIG.searxng.containerPort}`,
      CONFIG.region,
      '"config_src": "cloudflare"',
    ]) {
      if (!createTunnel.includes(needle)) {
        throw new Error(`create_tunnel.py must include ${needle}`);
      }
    }
    if (createTunnel.includes("dns_records")) {
      throw new Error("create_tunnel.py must not call the Cloudflare DNS API");
    }
    const cloudflaredDockerfile = fs.readFileSync(
      path.join(__dirname, "../searxng/cloudflared/Dockerfile"),
      "utf8",
    );
    if (
      !cloudflaredDockerfile.includes("cloudflare/cloudflared:") ||
      !cloudflaredDockerfile.includes("@sha256:")
    ) {
      throw new Error(
        "cloudflared Dockerfile must pin cloudflare/cloudflared by digest",
      );
    }
    // Runtime rollout is separate from resource management. Validate the
    // reviewed manual route without adding resources or resolving credentials.
    const rolloutWorkflow = fs.readFileSync(
      path.join(__dirname, "../../.github/workflows/searxng-limiter-rollout.yml"),
      "utf8",
    );
    for (const needle of [
      "workflow_dispatch:",
      "group: homeweb-production-deploy",
      "cancel-in-progress: false",
      "rollout/launch.py",
    ]) {
      if (!rolloutWorkflow.includes(needle)) {
        throw new Error(`SearXNG manual workflow must include ${needle}`);
      }
    }
    const launcher = fs.readFileSync(path.join(__dirname, "../searxng/rollout/launch.py"), "utf8");
    for (const needle of ["subprocess.DEVNULL", "{{resolve:secretsmanager:searxng/secret:SecretString::AWSCURRENT}}", "{{resolve:secretsmanager:searxng/cloudflare-tunnel:SecretString:token:AWSCURRENT}}", "scoped_rollout.py", "submit"]) {
      if (!launcher.includes(needle)) throw new Error("SearXNG launcher must retain secure resolution and stderr suppression");
    }
    const rolloutScript = fs.readFileSync(
      path.join(__dirname, "../searxng/rollout/scoped_rollout.py"),
      "utf8",
    );
    for (const needle of [
      "validate_evidence(evidence, expected)",
      "bind_evidence(evidence, current)",
      "validate_service(fresh, expected)",
      "dep.get('publicEndpoint') is not None",
      "validated_domains(service)",
      "create-container-service-deployment",
    ]) {
      if (!rolloutScript.includes(needle)) {
        throw new Error(`SearXNG scoped rollout must include ${needle}`);
      }
    }
    if (
      rolloutScript.includes("get-secret-value") ||
      rolloutScript.includes("update-container-service")
    ) {
      throw new Error("SearXNG scoped rollout must not read raw secrets or change service settings");
    }
    new CfnOutput(this, "ImagePullerRoleArn", {
      value: service.attrPrivateRegistryAccessEcrImagePullerRolePrincipalArn,
      description: "Principal allowed to pull the searxng ECR repository",
    });
  }
}
