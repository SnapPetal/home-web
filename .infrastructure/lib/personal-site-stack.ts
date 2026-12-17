import {
  Duration,
  RemovalPolicy,
  Stack,
  StackProps,
  CfnOutput,
} from "aws-cdk-lib";
import { Construct } from "constructs";
import * as fs from "fs";
import * as path from "path";
import * as acm from "aws-cdk-lib/aws-certificatemanager";
import * as cloudfront from "aws-cdk-lib/aws-cloudfront";
import * as origins from "aws-cdk-lib/aws-cloudfront-origins";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lightsail from "aws-cdk-lib/aws-lightsail";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";
import * as ssm from "aws-cdk-lib/aws-ssm";
import { CONFIG } from "./config";
import {
  assertPersonalWebApplyDeployWiring,
  cloudflaredInstallSource,
  personalWebApplyInstallCommand,
  personalWebApplySource,
  personalWebDeployCommand,
  reconcileHostSource,
  renderPersonalWebApplyScript,
  renderReconcileHostScript,
} from "./personal-web-apply";
import {
  browserSshOnlyInstancePorts,
  enforceInstancePublicPorts,
} from "./lightsail-public-ports";
import { buildLightsailLaunchUserData } from "./lightsail-user-data";
import { ssmInstanceReaderStatements } from "./ssm-hybrid";

interface PersonalSiteStackProps extends StackProps {
  /**
   * IAM user behind PERSONAL_AWS_ACCESS_KEY_ID. The jar reads the Google
   * Calendar booking secrets with that key. Created in iam-stack.
   */
  servicesUser: iam.IUser;
}

/**
 * Personal site. Static files and the Godot web export are on S3 and
 * CloudFront. The Spring Boot jar runs under systemd on a Lightsail
 * instance using Adoptium Temurin 25 JRE (no container).
 *
 * The database stays `dbmaster` on the existing Lightsail Postgres
 * `personal-database`. Public mode stays off. `app.thonbecker.biz` and
 * `booking.thonbecker.biz` are published exclusively through a remotely
 * managed Cloudflare Tunnel (`personal-web/cloudflare-tunnel`), so the
 * instance has no static IP and only Lightsail browser SSH on its firewall.
 * The apex and www names stay on CloudFront (`www` 301-redirects to apex).
 * `e.thonbecker.biz` is not in this stack.
 *
 * User data runs only on first boot. Infrastructure changes reconcile the
 * running host via SSM document `Homeweb-PersonalWebApply` (swap, Adoptium JRE,
 * nginx, systemd units/timers, pinned cloudflared, and personal-web-apply).
 * `SnapPetal/personal-web` CI triggers `Homeweb-PersonalWebDeploy` after
 * uploading a jar so deploys apply synchronously and report health/rollback
 * status back to CI; the 15-minute timer remains as a background reconciler.
 */
export class PersonalSiteStack extends Stack {
  public readonly distribution: cloudfront.Distribution;
  public readonly certificate: acm.Certificate;
  public readonly webRewrite: cloudfront.Function;

  constructor(scope: Construct, id: string, props: PersonalSiteStackProps) {
    super(scope, id, props);

    const webBucket = new s3.Bucket(this, "WebBucket", {
      bucketName: CONFIG.personalSite.webBucketName,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      removalPolicy: RemovalPolicy.RETAIN,
      versioned: true,
      lifecycleRules: [
        {
          id: "abort-incomplete-uploads",
          enabled: true,
          abortIncompleteMultipartUploadAfter: Duration.days(1),
        },
        {
          id: "expire-noncurrent-versions",
          enabled: true,
          noncurrentVersionExpiration: Duration.days(30),
        },
      ],
    });

    const releaseBucket = new s3.Bucket(this, "ReleaseBucket", {
      bucketName: CONFIG.personalSite.releaseBucketName,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      removalPolicy: RemovalPolicy.RETAIN,
      versioned: true,
      lifecycleRules: [
        {
          id: "abort-incomplete-uploads",
          enabled: true,
          abortIncompleteMultipartUploadAfter: Duration.days(1),
        },
        {
          id: "expire-noncurrent-versions",
          enabled: true,
          noncurrentVersionExpiration: Duration.days(30),
        },
      ],
    });

    // thonbecker.biz is on Cloudflare, not a Route53 zone. CloudFormation
    // stays on this certificate until the DNS-only validation CNAMEs are
    // added in Cloudflare.
    const webCertificate = new acm.Certificate(this, "WebCertificate", {
      domainName: CONFIG.personalSite.apexDomainName,
      subjectAlternativeNames: [CONFIG.personalSite.wwwDomainName],
      validation: acm.CertificateValidation.fromDns(),
    });

    const webRewrite = new cloudfront.Function(this, "WebRewrite", {
      comment:
        "301 www to apex, send /tankgame to its index, and match nginx try_files",
      code: cloudfront.FunctionCode.fromInline(
        [
          "function handler(event) {",
          "  var request = event.request;",
          "  var uri = request.uri;",
          "  var hostHeader = request.headers.host;",
          `  if (hostHeader && hostHeader.value === '${CONFIG.personalSite.wwwDomainName}') {`,
          "    var qs = '';",
          "    var keys = Object.keys(request.querystring || {});",
          "    if (keys.length > 0) {",
          "      var parts = [];",
          "      for (var i = 0; i < keys.length; i++) {",
          "        var k = keys[i];",
          "        var entry = request.querystring[k];",
          "        if (entry.multiValue) {",
          "          for (var j = 0; j < entry.multiValue.length; j++) {",
          "            parts.push(k + '=' + entry.multiValue[j].value);",
          "          }",
          "        } else if (entry.value !== undefined && entry.value !== '') {",
          "          parts.push(k + '=' + entry.value);",
          "        } else {",
          "          parts.push(k);",
          "        }",
          "      }",
          "      qs = '?' + parts.join('&');",
          "    }",
          "    return {",
          "      statusCode: 301,",
          "      statusDescription: 'Moved Permanently',",
          `      headers: { location: { value: 'https://${CONFIG.personalSite.apexDomainName}' + uri + qs } }`,
          "    };",
          "  }",
          "  if (uri === '/tankgame') {",
          "    return {",
          "      statusCode: 301,",
          "      statusDescription: 'Moved Permanently',",
          "      headers: { location: { value: '/tankgame/' } }",
          "    };",
          "  }",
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
    this.certificate = webCertificate;
    this.webRewrite = webRewrite;

    const webResponseHeaders = new cloudfront.ResponseHeadersPolicy(
      this,
      "WebResponseHeaders",
      {
        comment:
          "Security headers for thonbecker.biz (HSTS preload, X-Frame-Options DENY, Permissions-Policy, enforced CSP)",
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
              header: "Permissions-Policy",
              value:
                "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
              override: true,
            },
            {
              header: "Content-Security-Policy",
              value: [
                "default-src 'self'",
                "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' blob: https://e.thonbecker.biz",
                "style-src 'self' 'unsafe-inline'",
                `img-src 'self' data: blob: https://${CONFIG.cdnDomain}`,
                `media-src 'self' data: blob: https://${CONFIG.cdnDomain}`,
                "font-src 'self' data:",
                "worker-src 'self' blob:",
                `connect-src 'self' blob: https://e.thonbecker.biz https://${CONFIG.personalSite.appDomainName} wss://${CONFIG.personalSite.appDomainName} https://${CONFIG.personalSite.bookingDomainName} https://${CONFIG.cdnDomain}`,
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

    this.distribution = new cloudfront.Distribution(this, "WebDistribution", {
      defaultBehavior: {
        origin: origins.S3BucketOrigin.withOriginAccessControl(webBucket),
        allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD_OPTIONS,
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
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
      domainNames: [
        CONFIG.personalSite.apexDomainName,
        CONFIG.personalSite.wwwDomainName,
      ],
      certificate: webCertificate,
      minimumProtocolVersion: cloudfront.SecurityPolicyProtocol.TLS_V1_2_2021,
      httpVersion: cloudfront.HttpVersion.HTTP3,
      priceClass: cloudfront.PriceClass.PRICE_CLASS_100,
      errorResponses: [
        {
          httpStatus: 403,
          responseHttpStatus: 404,
          responsePagePath: "/404.html",
          ttl: Duration.seconds(30),
        },
        {
          httpStatus: 404,
          responseHttpStatus: 404,
          responsePagePath: "/404.html",
          ttl: Duration.seconds(30),
        },
      ],
    });

    const reader = new iam.User(this, "InstanceReader", {
      userName: CONFIG.personalSite.readerUserName,
    });
    reader.addToPolicy(
      new iam.PolicyStatement({
        sid: "ReadPersonalWebRuntime",
        actions: ["secretsmanager:GetSecretValue"],
        resources: [
          `arn:aws:secretsmanager:${CONFIG.region}:${CONFIG.account}:secret:${CONFIG.personalSite.runtimeSecretName}-*`,
        ],
      }),
    );
    reader.addToPolicy(
      new iam.PolicyStatement({
        sid: "ReadPersonalWebTunnel",
        actions: ["secretsmanager:GetSecretValue"],
        resources: [
          `arn:aws:secretsmanager:${CONFIG.region}:${CONFIG.account}:secret:${CONFIG.personalSite.tunnelSecretName}-*`,
        ],
      }),
    );
    reader.addToPolicy(
      new iam.PolicyStatement({
        sid: "ReadPersonalWebRelease",
        actions: ["s3:GetObject", "s3:ListBucket"],
        resources: [releaseBucket.bucketArn, `${releaseBucket.bucketArn}/*`],
      }),
    );
    for (const statement of ssmInstanceReaderStatements(
      CONFIG.personalSite.instanceName,
    )) {
      reader.addToPolicy(statement);
    }
    reader.applyRemovalPolicy(RemovalPolicy.RETAIN);

    // The instance reader fetches personal-web/runtime, the tunnel token,
    // and the jar. Spring Boot calls Secrets Manager with the services user's key.
    const googleCalendarRead = new iam.Policy(
      this,
      "GoogleCalendarSecretRead",
      {
        statements: [
          new iam.PolicyStatement({
            sid: "ReadGoogleCalendarSecrets",
            actions: ["secretsmanager:GetSecretValue"],
            resources: [
              `arn:aws:secretsmanager:${CONFIG.region}:${CONFIG.account}:secret:personal-web/google-calendar-oauth-client-*`,
              `arn:aws:secretsmanager:${CONFIG.region}:${CONFIG.account}:secret:personal-web/google-calendar-authorization-*`,
            ],
          }),
        ],
      },
    );
    googleCalendarRead.attachToUser(props.servicesUser);

    const accessKey = new iam.CfnAccessKey(this, "InstanceReaderAccessKey", {
      userName: reader.userName,
    });
    accessKey.applyRemovalPolicy(RemovalPolicy.RETAIN);

    const googleCalendarOauthClient = new secretsmanager.CfnSecret(
      this,
      "GoogleCalendarOauthClient",
      {
        name: "personal-web/google-calendar-oauth-client",
        description:
          "Google Calendar desktop OAuth client JSON for PersonalWeb booking. Populate separately; not stored in git.",
      },
    );
    googleCalendarOauthClient.applyRemovalPolicy(RemovalPolicy.RETAIN);

    const googleCalendarAuthorization = new secretsmanager.CfnSecret(
      this,
      "GoogleCalendarAuthorization",
      {
        name: "personal-web/google-calendar-authorization",
        description:
          "Google Calendar refresh token and Booking calendar ID for PersonalWeb. Populated separately, not stored in git.",
      },
    );
    googleCalendarAuthorization.applyRemovalPolicy(RemovalPolicy.RETAIN);

    // Applied only when the secret is created. Fill it during the
    // maintenance window. Leave cutoverReady as "no" until DNS is ready.
    const runtimeSecret = new secretsmanager.Secret(
      this,
      "PersonalWebRuntime",
      {
        secretName: CONFIG.personalSite.runtimeSecretName,
        description:
          "PersonalWeb database, AWS credentials, Cloudflare Access, and Origin CA material. Read by the instance at boot. Not stored in git.",
        generateSecretString: {
          // Changing SecretStringTemplate creates a new secret version and
          // replaces the live JSON, including the database password and the
          // Origin CA key. nextcloudUsername and nextcloudAppPassword stay
          // in this template so CloudFormation does not publish that version.
          // drop_runtime_nextcloud_keys.py removes them from the live value
          // and copies every other field unchanged.
          secretStringTemplate: JSON.stringify({
            dbHost: "REPLACE_ME",
            dbPort: "5432",
            dbName: "dbmaster",
            dbUser: "REPLACE_ME",
            dbPassword: "REPLACE_ME",
            awsAccessKeyId: "REPLACE_ME",
            awsSecretAccessKey: "REPLACE_ME",
            awsRegion: CONFIG.region,
            nextcloudUsername: "REPLACE_ME",
            nextcloudAppPassword: "REPLACE_ME",
            cfAccessIssuer: "REPLACE_ME",
            cfAccessAudience: "REPLACE_ME",
            cfAccessAdminEmail: "thon.becker@gmail.com",
            perenualApiKey: "REPLACE_ME",
            posthogEnabled: "false",
            posthogApiKey: "",
            posthogProjectToken: "",
            originCert: "REPLACE_ME",
            originKey: "REPLACE_ME",
            cutoverReady: "no",
          }),
          generateStringKey: "generatedUnused",
          excludePunctuation: true,
          passwordLength: 32,
        },
        removalPolicy: RemovalPolicy.RETAIN,
      },
    );

    // Applied only when the secret is created. Fill `token` from the
    // Cloudflare tunnel wizard. Do not change this template after that:
    // a new secret version would replace the live token.
    const tunnelSecret = new secretsmanager.Secret(this, "CloudflareTunnel", {
      secretName: CONFIG.personalSite.tunnelSecretName,
      description:
        "Remotely managed Cloudflare Tunnel token for personal-web. Read by cloudflared on the instance. Not stored in git.",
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

    const cloudflaredInstall = cloudflaredInstallSource();
    assertPersonalWebApplyDeployWiring();
    const launchScript = [
      // Inserted before the other replacements so their placeholders are filled
      // by the same pass. The files have no trailing newline; the line break
      // after the token closes each script.
      ["__PERSONAL_WEB_APPLY_SCRIPT__", personalWebApplySource()],
      ["__RECONCILE_HOST_SCRIPT__", reconcileHostSource()],
      ["__APP_DOMAIN__", CONFIG.personalSite.appDomainName],
      ["__BOOKING_DOMAIN__", CONFIG.personalSite.bookingDomainName],
      ["__APEX_DOMAIN__", CONFIG.personalSite.apexDomainName],
      ["__RUNTIME_SECRET_ID__", CONFIG.personalSite.runtimeSecretName],
      ["__RELEASE_BUCKET__", CONFIG.personalSite.releaseBucketName],
      ["__AWS_REGION__", CONFIG.region],
      ["__MEDIACONVERT_ROLE_ARN__", CONFIG.personalSite.mediaConvertRoleArn],
      [
        "__OS_UPDATES_SCRIPT__",
        fs
          .readFileSync(
            path.join(
              __dirname,
              "../os-maintenance/configure-unattended-upgrades.sh",
            ),
            "utf8",
          )
          .replace(/\s+$/, ""),
      ],
      ["__CLOUDFLARED_SCRIPT__", cloudflaredInstall],
    ].reduce(
      (script, [token, value]) => script.split(token).join(value),
      fs.readFileSync(
        path.join(__dirname, "../personal-site/user-data.sh"),
        "utf8",
      ),
    );
    const renderedApply = renderPersonalWebApplyScript().replace(/\s+$/, "");
    if (!launchScript.includes(renderedApply)) {
      throw new Error(
        "personal-web user data apply script drifted from the SSM document",
      );
    }
    const renderedReconcile = renderReconcileHostScript().replace(/\s+$/, "");
    if (!launchScript.includes(renderedReconcile)) {
      throw new Error(
        "personal-web user data host reconcile script drifted from the SSM document",
      );
    }
    const userData = buildLightsailLaunchUserData({
      label: "personal-web",
      instanceName: CONFIG.personalSite.instanceName,
      launchScript,
      decodedPath: "/tmp/personal-web-user-data.sh",
      wrapperPath: "/root/personal-web-launch.sh",
      heredocDelimiter: "PERSONAL_LAUNCH_EOF",
      keyDir: "/etc/personal-web",
      accessKey,
      postKeyCommands: [
        "systemctl start personal-web-apply.service || true",
        "systemctl start personal-web-apply.timer",
        "systemctl start personal-web-cloudflared-apply.service || true",
        "systemctl start personal-web-cloudflared-apply.timer",
      ],
    });

    const ports = browserSshOnlyInstancePorts();

    // small_3_0 is 2 vCPU, 2 GB RAM, 60 GB SSD, $12/month.
    const instance = new lightsail.CfnInstance(this, "Instance", {
      instanceName: CONFIG.personalSite.instanceName,
      blueprintId: CONFIG.personalSite.blueprintId,
      bundleId: CONFIG.personalSite.bundleId,
      availabilityZone: CONFIG.personalSite.availabilityZone,
      addOns: [
        {
          addOnType: "AutoSnapshot",
          status: "Enabled",
          autoSnapshotAddOnRequest: { snapshotTimeOfDay: "08:00" },
        },
      ],
      networking: { ports },
      // Lightsail prepends its own commands and runs user data with /bin/sh.
      // Write the bash script to disk and run it with bash, then remove it
      // because it contains the reader access key.
      userData,
    });
    instance.applyRemovalPolicy(RemovalPolicy.RETAIN);
    enforceInstancePublicPorts(instance, ports);
    instance.node.addDependency(runtimeSecret);
    instance.node.addDependency(tunnelSecret);

    new CfnOutput(this, "InstanceName", {
      value: CONFIG.personalSite.instanceName,
    });
    new CfnOutput(this, "TunnelSecretName", {
      value: tunnelSecret.secretName,
    });
    new CfnOutput(this, "AppDomainName", {
      value: CONFIG.personalSite.appDomainName,
    });
    new CfnOutput(this, "BookingDomainName", {
      value: CONFIG.personalSite.bookingDomainName,
    });
    new CfnOutput(this, "WebDomainName", {
      value: CONFIG.personalSite.apexDomainName,
    });
    new CfnOutput(this, "WebBucketName", {
      value: webBucket.bucketName,
    });
    new CfnOutput(this, "ReleaseBucketName", {
      value: releaseBucket.bucketName,
    });
    new CfnOutput(this, "DistributionId", {
      value: this.distribution.distributionId,
    });
    new CfnOutput(this, "DistributionDomainName", {
      value: this.distribution.distributionDomainName,
      description:
        "Cloudflare CNAME target for thonbecker.biz and www. Hostname only, after the ACM certificate is issued.",
    });
    new CfnOutput(this, "RuntimeSecretName", {
      value: runtimeSecret.secretName,
    });

    // User data does not re-run. Deploy sends this document to the registered
    // personal-web hybrid node, which reconciles host packages/config,
    // cloudflared, and /usr/local/sbin/personal-web-apply, then runs apply.
    // Logical ID stays fixed so a rename does not leave the old document behind.
    const applyDocument = new ssm.CfnDocument(
      this,
      "PersonalWebApplyDocument",
      {
        name: CONFIG.personalSite.applyDocumentName,
        documentType: "Command",
        documentFormat: "JSON",
        updateMethod: "NewVersion",
        content: {
          schemaVersion: "2.2",
          description:
            "Reconcile personal-web host config, JRE, cloudflared, and personal-web-apply from this repository and run it once. Does not open Session Manager.",
          mainSteps: [
            {
              action: "aws:runShellScript",
              name: "InstallPersonalWebApply",
              inputs: {
                timeoutSeconds: 600,
                runCommand: [personalWebApplyInstallCommand()],
              },
            },
          ],
        },
      },
    );
    new CfnOutput(this, "PersonalWebApplyDocumentName", {
      value: applyDocument.ref,
      description:
        "SSM command the home-web deploy workflow sends to the personal-web hybrid node.",
    });

    // Lightweight deploy trigger used by SnapPetal/personal-web CI after
    // uploading a new jar so CI verifies startup and catches rollbacks.
    const deployDocument = new ssm.CfnDocument(
      this,
      "PersonalWebDeployDocument",
      {
        name: CONFIG.personalSite.deployDocumentName,
        documentType: "Command",
        documentFormat: "JSON",
        updateMethod: "NewVersion",
        content: {
          schemaVersion: "2.2",
          description:
            "Run personal-web-apply synchronously after a jar upload and fail if startup rolls back. Does not open Session Manager.",
          mainSteps: [
            {
              action: "aws:runShellScript",
              name: "DeployPersonalWebJar",
              inputs: {
                timeoutSeconds: 300,
                runCommand: [personalWebDeployCommand()],
              },
            },
          ],
        },
      },
    );
    new CfnOutput(this, "PersonalWebDeployDocumentName", {
      value: deployDocument.ref,
      description:
        "SSM command SnapPetal/personal-web CI sends after uploading a new jar.",
    });
  }
}
