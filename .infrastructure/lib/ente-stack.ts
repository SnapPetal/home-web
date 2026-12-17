import * as fs from "fs";
import * as path from "path";
import {
  Duration,
  Stack,
  StackProps,
  CfnOutput,
  SecretValue,
  RemovalPolicy,
} from "aws-cdk-lib";
import { Construct } from "constructs";
import * as acm from "aws-cdk-lib/aws-certificatemanager";
import * as cloudfront from "aws-cdk-lib/aws-cloudfront";
import * as origins from "aws-cdk-lib/aws-cloudfront-origins";
import * as ecr from "aws-cdk-lib/aws-ecr";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lightsail from "aws-cdk-lib/aws-lightsail";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";
import { CONFIG } from "./config";
import { SesSmtpRuntime } from "./ses-smtp-runtime";

/**
 * Ente Photos.
 *
 * The object bucket `ente-photos-thonbecker` (logical ID EntePhotosBucket),
 * the IAM user, and `ente-s3-user-secret-key` already exist. Do not rename
 * them. Photo bytes stay in that bucket; this stack does not recreate it.
 *
 * Museum (`photos-api.thonbecker.biz`) is a Lightsail container service
 * (Micro, one node). `CfnContainer` creates the service, the Lightsail
 * certificate, and the private ECR repository. It does not set
 * `containerServiceDeployment` or `publicDomainNames`. `.infrastructure/ente/deploy.sh`
 * pushes the image and injects `museum.yaml` at deploy time. Crypto keys are
 * not generated here: a new JWT, encryption key, or hash key makes existing
 * libraries undecryptable.
 *
 * The photos web app is the static export from `ghcr.io/ente/web` (`output:
 * export`, nginx `try_files` on `/out/photos`). It is published to its own
 * bucket and CloudFront distribution. The photos object bucket is not a
 * website origin.
 *
 * Museum reaches the existing Lightsail Postgres `personal-database` by the
 * endpoint stored in `ente/runtime`. AWS's container-to-database guide uses
 * that endpoint in the same Region and does not enable public mode.
 * `sslmode` stays `require`.
 */
export class EnteStack extends Stack {
  public readonly photosDistribution: cloudfront.Distribution;
  public readonly webCertificate: acm.Certificate;
  public readonly webRewrite: cloudfront.Function;

  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props);

    const bucket = new s3.Bucket(this, "EntePhotosBucket", {
      bucketName: CONFIG.ente.photosBucketName,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      removalPolicy: RemovalPolicy.RETAIN,
      versioned: true,
      lifecycleRules: [
        {
          id: "abort-incomplete-uploads",
          enabled: true,
          abortIncompleteMultipartUploadAfter: Duration.days(1),
        },
      ],
      cors: [
        {
          allowedHeaders: ["*"],
          allowedMethods: [
            s3.HttpMethods.GET,
            s3.HttpMethods.PUT,
            s3.HttpMethods.POST,
            s3.HttpMethods.DELETE,
          ],
          allowedOrigins: ["https://photos.thonbecker.biz"],
          exposedHeaders: ["ETag"],
          maxAge: 3600,
        },
      ],
    });

    const user = new iam.User(this, "EnteS3User", {
      userName: "ente-s3-user",
    });
    user.applyRemovalPolicy(RemovalPolicy.RETAIN);

    // ACLs are disabled (BucketOwnerEnforced) and Object Lock is off, so the
    // ACL, legal hold, and retention actions from grantReadWrite are omitted.
    // List*, GetBucket*, and Abort* already cover the multipart actions, so
    // they are not repeated.
    user.addToPolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          "s3:GetObject*",
          "s3:GetBucket*",
          "s3:List*",
          "s3:DeleteObject*",
          "s3:PutObject",
          "s3:PutObjectTagging",
          "s3:PutObjectVersionTagging",
          "s3:Abort*",
        ],
        resources: [bucket.bucketArn, bucket.arnForObjects("*")],
      }),
    );

    const accessKey = new iam.CfnAccessKey(this, "EnteUserAccessKey", {
      userName: user.userName,
    });
    accessKey.applyRemovalPolicy(RemovalPolicy.RETAIN);

    new CfnOutput(this, "BucketName", {
      value: bucket.bucketName,
      description: "Ente Photos S3 bucket name",
    });

    new CfnOutput(this, "AccessKeyId", {
      value: accessKey.ref,
      description: "Access Key ID for the Ente IAM user",
    });

    new secretsmanager.Secret(this, "EnteUserSecretKey", {
      secretName: "ente-s3-user-secret-key",
      secretObjectValue: {
        service: SecretValue.unsafePlainText("ente-s3"),
        accessKeyId: SecretValue.resourceAttribute(accessKey.ref),
        secretAccessKey: SecretValue.resourceAttribute(
          accessKey.attrSecretAccessKey,
        ),
        region: SecretValue.unsafePlainText(CONFIG.region),
        bucket: SecretValue.unsafePlainText(CONFIG.ente.photosBucketName),
      },
      removalPolicy: RemovalPolicy.RETAIN,
    });

    // Applied only when the secret is created. Later edits in Secrets Manager
    // are kept. Changing this template does not rewrite a secret that already
    // exists. Do not generate jwt, encryption, or hash values here.
    const runtimeSecret = new secretsmanager.Secret(this, "EnteRuntimeSecret", {
      secretName: CONFIG.ente.runtimeSecretName,
      description:
        "Ente museum DB, JWT, key, and SMTP settings. Fill from the existing server .env before the container deploy. Lightsail stores the rendered museum.yaml in plaintext.",
      generateSecretString: {
        secretStringTemplate: JSON.stringify({
          dbHost: "REPLACE_ME",
          dbPort: "5432",
          dbUser: "REPLACE_ME",
          dbPassword: "REPLACE_ME",
          jwtSecret: "REPLACE_ME",
          keyEncryption: "REPLACE_ME",
          keyHash: "REPLACE_ME",
          smtpUsername: "REPLACE_ME",
          smtpPassword: "REPLACE_ME",
        }),
        generateStringKey: "generatedUnused",
        excludePunctuation: true,
        passwordLength: 32,
      },
      removalPolicy: RemovalPolicy.RETAIN,
    });

    new SesSmtpRuntime(this, "SesSmtp", {
      appName: "ente",
      from: "photos@thonbecker.biz",
      runtime: runtimeSecret,
    });

    const deployRolePrincipal = new iam.ArnPrincipal(
      `arn:aws:iam::${CONFIG.account}:role/GitHubActionsHomeWebProdDeploy`,
    );

    // Applied only when the secret is created. create_tunnel.py fills `token`
    // from the Cloudflare tunnel. Do not change this template after that:
    // a new secret version would replace the live token.
    const tunnelSecret = new secretsmanager.Secret(this, "CloudflareTunnel", {
      secretName: CONFIG.ente.tunnelSecretName,
      description:
        "Remotely managed Cloudflare Tunnel token for ente. The deploy script injects it as TUNNEL_TOKEN. Not stored in git. Lightsail stores container environment variables in plaintext.",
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
    tunnelSecret.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: "AllowGitHubDeployTunnelToken",
        principals: [deployRolePrincipal],
        actions: [
          "secretsmanager:DescribeSecret",
          "secretsmanager:GetSecretValue",
          "secretsmanager:PutSecretValue",
        ],
        resources: ["*"],
      }),
    );

    // The deploy role reads this and does not write it. `serving` stays "no"
    // until photos-api.thonbecker.biz answers through this tunnel. The next
    // container deploy then omits the public endpoint.
    const tunnelServingSecret = new secretsmanager.Secret(
      this,
      "CloudflareTunnelServing",
      {
        secretName: CONFIG.ente.tunnelServingSecretName,
        description:
          "Set serving to yes only after photos-api.thonbecker.biz answers through the ente tunnel. The deploy script then omits the Lightsail public endpoint.",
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
    tunnelServingSecret.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: "AllowGitHubDeployReadTunnelServing",
        principals: [deployRolePrincipal],
        actions: ["secretsmanager:GetSecretValue"],
        resources: ["*"],
      }),
    );

    const apiCertificate = new lightsail.CfnCertificate(
      this,
      "ApiCertificate",
      {
        certificateName: CONFIG.ente.certificateName,
        domainName: CONFIG.ente.apiDomainName,
      },
    );

    // Micro is 0.25 vCPU, 1 GB RAM, $10/month at scale 1.
    // Museum stores ciphertext and metadata. It does not transcode media.
    const service = new lightsail.CfnContainer(this, "MuseumService", {
      serviceName: CONFIG.ente.serviceName,
      power: "micro",
      scale: 1,
      privateRegistryAccess: {
        ecrImagePullerRole: { isActive: true },
      },
    });

    const repository = new ecr.Repository(this, "MuseumRepository", {
      repositoryName: CONFIG.ente.repositoryName,
      imageScanOnPush: true,
      imageTagMutability: ecr.TagMutability.MUTABLE,
      removalPolicy: RemovalPolicy.RETAIN,
      lifecycleRules: [
        {
          // Preserve tagged museum and cloudflared sidecar images across builds.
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

    const webBucket = new s3.Bucket(this, "EntePhotosWebBucket", {
      bucketName: CONFIG.ente.webBucketName,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      removalPolicy: RemovalPolicy.RETAIN,
      lifecycleRules: [
        {
          id: "abort-incomplete-uploads",
          enabled: true,
          abortIncompleteMultipartUploadAfter: Duration.days(1),
        },
      ],
    });

    // photos.thonbecker.biz is on Cloudflare, not the Route53 zone for
    // thonbecker.com. CloudFormation stays on this certificate until the
    // DNS-only validation CNAME is added in Cloudflare.
    const webCertificate = new acm.Certificate(this, "PhotosWebCertificate", {
      domainName: CONFIG.ente.webDomainName,
      validation: acm.CertificateValidation.fromDns(),
    });

    const webRewrite = new cloudfront.Function(this, "PhotosWebRewrite", {
      comment:
        "Match the photos nginx try_files: directory to index.html, extensionless path to .html",
      code: cloudfront.FunctionCode.fromInline(
        [
          "function handler(event) {",
          "  var request = event.request;",
          "  var uri = request.uri;",
          "  if (uri.endsWith('/')) {",
          "    request.uri += 'index.html';",
          "  } else if (uri.indexOf('.') === -1) {",
          "    request.uri += '.html';",
          "  }",
          "  return request;",
          "}",
        ].join("\n"),
      ),
    });
    this.webCertificate = webCertificate;
    this.webRewrite = webRewrite;

    const photosBucketOrigin = `https://${CONFIG.ente.photosBucketName}.s3.${CONFIG.region}.amazonaws.com`;
    const webResponseHeaders = new cloudfront.ResponseHeadersPolicy(
      this,
      "PhotosWebResponseHeaders",
      {
        comment:
          "Security headers for photos.thonbecker.biz (HSTS preload, X-Frame-Options DENY, CSP Report-Only)",
        securityHeadersBehavior: {
          strictTransportSecurity: {
            accessControlMaxAge: Duration.days(365),
            includeSubdomains: true,
            preload: true,
            override: true,
          },
          contentTypeOptions: { override: true },
          frameOptions: {
            frameOption: cloudfront.HeadersFrameOption.DENY,
            override: true,
          },
          referrerPolicy: {
            referrerPolicy:
              cloudfront.HeadersReferrerPolicy.STRICT_ORIGIN_WHEN_CROSS_ORIGIN,
            override: true,
          },
          xssProtection: {
            protection: true,
            modeBlock: true,
            override: true,
          },
        },
        customHeadersBehavior: {
          customHeaders: [
            {
              header: "Content-Security-Policy-Report-Only",
              value: [
                "default-src 'self'",
                "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' blob:",
                "style-src 'self' 'unsafe-inline'",
                `img-src 'self' data: blob: ${photosBucketOrigin}`,
                `media-src 'self' data: blob: ${photosBucketOrigin}`,
                "font-src 'self' data:",
                "worker-src 'self' blob:",
                `connect-src 'self' https://${CONFIG.ente.apiDomainName} ${photosBucketOrigin}`,
                "frame-ancestors 'none'",
                "base-uri 'self'",
                "form-action 'self'",
              ].join("; "),
              override: true,
            },
          ],
        },
      },
    );

    this.photosDistribution = new cloudfront.Distribution(
      this,
      "PhotosWebDistribution",
      {
        defaultBehavior: {
          origin: origins.S3BucketOrigin.withOriginAccessControl(webBucket),
          allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD_OPTIONS,
          viewerProtocolPolicy:
            cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
          cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
          responseHeadersPolicy: webResponseHeaders,
          compress: true,
          functionAssociations: [
            {
              function: webRewrite,
              eventType: cloudfront.FunctionEventType.VIEWER_REQUEST,
            },
          ],
        },
        defaultRootObject: "index.html",
        domainNames: [CONFIG.ente.webDomainName],
        certificate: webCertificate,
        minimumProtocolVersion: cloudfront.SecurityPolicyProtocol.TLS_V1_2_2021,
        httpVersion: cloudfront.HttpVersion.HTTP3,
        priceClass: cloudfront.PriceClass.PRICE_CLASS_100,
        errorResponses: [
          {
            httpStatus: 403,
            responseHttpStatus: 200,
            responsePagePath: "/index.html",
            ttl: Duration.seconds(0),
          },
          {
            httpStatus: 404,
            responseHttpStatus: 200,
            responsePagePath: "/index.html",
            ttl: Duration.seconds(0),
          },
        ],
      },
    );

    new CfnOutput(this, "MuseumServiceName", {
      value: CONFIG.ente.serviceName,
    });
    new CfnOutput(this, "MuseumServiceUrl", {
      value: service.attrUrl,
      description:
        "Default Lightsail URL. Use its hostname as the Cloudflare CNAME target for photos-api.",
    });
    new CfnOutput(this, "MuseumRepositoryUri", {
      value: repository.repositoryUri,
    });
    new CfnOutput(this, "MuseumCertificateName", {
      value: apiCertificate.certificateName,
    });
    new CfnOutput(this, "MuseumDomainName", {
      value: CONFIG.ente.apiDomainName,
    });
    new CfnOutput(this, "RuntimeSecretName", {
      value: runtimeSecret.secretName,
    });
    new CfnOutput(this, "TunnelSecretName", {
      value: tunnelSecret.secretName,
    });
    new CfnOutput(this, "TunnelServingSecretName", {
      value: tunnelServingSecret.secretName,
      description:
        "Set serving to yes after photos-api.thonbecker.biz answers through the ente tunnel. The next container deploy then omits the public endpoint.",
    });
    new CfnOutput(this, "S3SecretName", {
      value: CONFIG.ente.s3SecretName,
    });
    new CfnOutput(this, "WebBucketName", {
      value: webBucket.bucketName,
    });
    new CfnOutput(this, "WebDomainName", {
      value: CONFIG.ente.webDomainName,
    });
    new CfnOutput(this, "PhotosDistributionId", {
      value: this.photosDistribution.distributionId,
    });
    new CfnOutput(this, "AdminUserId", {
      value: CONFIG.ente.adminUserId,
      description: "Ente museum admin user id. Read by ente/deploy.sh.",
    });
    new CfnOutput(this, "PhotosDistributionDomain", {
      value: this.photosDistribution.distributionDomainName,
      description:
        "Cloudflare CNAME target for photos. Hostname only, proxied, after the ACM certificate is issued.",
    });

    const createTunnel = fs.readFileSync(
      path.join(__dirname, "../ente/create_tunnel.py"),
      "utf8",
    );
    for (const needle of [
      CONFIG.ente.tunnelSecretName,
      CONFIG.ente.apiDomainName,
      `http://localhost:${CONFIG.ente.containerPort}`,
      CONFIG.region,
      '"config_src": "cloudflare"',
    ]) {
      if (!createTunnel.includes(needle)) {
        throw new Error(`ente/create_tunnel.py must include ${needle}`);
      }
    }
    if (createTunnel.includes("dns_records")) {
      throw new Error(
        "ente/create_tunnel.py must not call the Cloudflare DNS API",
      );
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
  }
}
