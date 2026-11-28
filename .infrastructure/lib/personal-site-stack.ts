import {
  Duration,
  Fn,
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
  personalWebApplyInstallCommand,
  personalWebApplySource,
  renderPersonalWebApplyScript,
} from "./personal-web-apply";
import {
  browserSshOnlyInstancePorts,
  cloudflareProxiedInstancePorts,
  enforceInstancePublicPorts,
} from "./lightsail-public-ports";
import {
  assertLightsailUserDataFits,
  gzipBashForLightsail,
} from "./lightsail-user-data";
import {
  assertSsmUserData,
  ssmInstanceReaderStatements,
  ssmRegisterOuterLines,
} from "./ssm-hybrid";

interface PersonalSiteStackProps extends StackProps {
  /**
   * IAM user behind PERSONAL_AWS_ACCESS_KEY_ID. The jar reads
   * opencloud/calendar-app-tokens with that key. Created in iam-stack.
   */
  servicesUser: iam.IUser;
}

/**
 * Personal site. Static files and the Godot web export are on S3 and
 * CloudFront. The Spring Boot jar runs under systemd on a Lightsail
 * instance, Temurin 25, no container.
 *
 * The database stays `dbmaster` on the existing Lightsail Postgres
 * `personal-database`. Public mode stays off. TLS for app and booking is a
 * Cloudflare Origin CA certificate. The apex and www names use ACM on
 * CloudFront. Those two names stay on CloudFront. `e.thonbecker.biz` is not
 * in this stack.
 *
 * app and booking are published by a remotely managed Cloudflare Tunnel.
 * cloudflared runs on this instance and dials out. The token is
 * `personal-web/cloudflare-tunnel`. `personal-web/tunnel-serving`
 * stays `no` until those names answer through the tunnel. Pass
 * `-c personalWebTunnelServing=true` only after that.
 * That context drops the static IP and leaves SSH as the only public port.
 * `search.thonbecker.biz` is the SearXNG tunnel. Remove that hostname from
 * this tunnel after `searxng/tunnel-serving` is `yes`.
 * `-c preparePersonalWebStaticIpRelease=true` keeps the IP and sets its
 * deletion policy to Delete so the following update can release it.
 * The deploy workflow passes those contexts. Do not pass both at once.
 *
 * User data runs only on first boot. A timer reads `personal-web/runtime`
 * and starts the jar once `cutoverReady` is `yes`. The timer keeps the
 * previous jar on disk. It does not roll back automatically.
 * Lightsail caps user data at 16 KB, so the bash script is gzip-encoded.
 * A later user-data change does not re-run and does not replace the instance.
 * The running host needs `.infrastructure/personal-site/install-cloudflared.sh`
 * once.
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
      lifecycleRules: [
        {
          id: "abort-incomplete-uploads",
          enabled: true,
          abortIncompleteMultipartUploadAfter: Duration.days(1),
        },
      ],
    });

    const releaseBucket = new s3.Bucket(this, "ReleaseBucket", {
      bucketName: CONFIG.personalSite.releaseBucketName,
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
        "Match the apex nginx try_files, and send /tankgame to its index",
      code: cloudfront.FunctionCode.fromInline(
        [
          "function handler(event) {",
          "  var request = event.request;",
          "  var uri = request.uri;",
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

    this.distribution = new cloudfront.Distribution(this, "WebDistribution", {
      defaultBehavior: {
        origin: origins.S3BucketOrigin.withOriginAccessControl(webBucket),
        allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD_OPTIONS,
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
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
    });

    const prepareStaticIpRelease =
      this.node.tryGetContext("preparePersonalWebStaticIpRelease") === "true";
    const tunnelServing =
      this.node.tryGetContext("personalWebTunnelServing") === "true";
    if (prepareStaticIpRelease && tunnelServing) {
      throw new Error(
        "personal-site-stack accepts only one of preparePersonalWebStaticIpRelease and personalWebTunnelServing",
      );
    }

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
    // and the jar. It does not read the serving flag.
    // Spring Boot calls Secrets Manager with the services user's key.
    const calendarTokenRead = new iam.Policy(
      this,
      "OpencloudCalendarAppTokenRead",
      {
        policyName: "personal-web-opencloud-calendar-app-token",
        statements: [
          new iam.PolicyStatement({
            sid: "ReadOpencloudCalendarAppTokens",
            actions: ["secretsmanager:GetSecretValue"],
            resources: [
              `arn:aws:secretsmanager:${CONFIG.region}:${CONFIG.account}:secret:opencloud/calendar-app-tokens-*`,
            ],
          }),
        ],
      },
    );
    calendarTokenRead.attachToUser(props.servicesUser);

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

    // The deploy role reads this and does not read the tunnel token.
    // `serving` stays "no" until the tunnel hostnames answer. The workflow
    // then releases personal-web-ip and closes public 80/443.
    const tunnelServingSecret = new secretsmanager.Secret(
      this,
      "CloudflareTunnelServing",
      {
        secretName: CONFIG.personalSite.tunnelServingSecretName,
        description:
          "Set serving to yes only after app and booking answer through the personal-web tunnel. The deploy workflow reads this before it releases personal-web-ip.",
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

    const cloudflaredInstall = fs
      .readFileSync(
        path.join(__dirname, "../personal-site/install-cloudflared.sh"),
        "utf8",
      )
      .replace(/\s+$/, "");
    if (
      !cloudflaredInstall.includes(CONFIG.personalSite.tunnelSecretName) ||
      !cloudflaredInstall.includes(CONFIG.region)
    ) {
      throw new Error(
        "install-cloudflared.sh must reference the tunnel secret name and the stack region",
      );
    }

    assertPersonalWebApplyDeployWiring();
    const launchScript = [
      // Inserted before the other replacements so its placeholders are filled
      // by the same pass. The file has no trailing newline; the line break
      // after the token closes the script.
      ["__PERSONAL_WEB_APPLY_SCRIPT__", personalWebApplySource()],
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
    const registerOnBoot = ssmRegisterOuterLines(
      CONFIG.personalSite.instanceName,
    );
    const bootstrap = gzipBashForLightsail(
      launchScript.endsWith("\n") ? launchScript : `${launchScript}\n`,
      "/tmp/personal-web-user-data.sh",
    );
    // Resolved reader keys are about 20 and 40 characters. The check includes
    // the outer shell wrapper Lightsail actually receives.
    const userData = [
      "cat > /root/personal-web-launch.sh <<'PERSONAL_LAUNCH_EOF'\n",
      bootstrap,
      `printf '%s' '${"A".repeat(20)}' > /etc/personal-web/reader-access-key-id\n`,
      `printf '%s' '${"B".repeat(40)}' > /etc/personal-web/reader-secret-access-key\n`,
      "chmod 600 /etc/personal-web/reader-access-key-id /etc/personal-web/reader-secret-access-key\n",
      "systemctl start personal-web-apply.service || true\n",
      "systemctl start personal-web-apply.timer\n",
      "systemctl start personal-web-cloudflared-apply.service || true\n",
      "systemctl start personal-web-cloudflared-apply.timer\n",
      `${registerOnBoot}\n`,
      "PERSONAL_LAUNCH_EOF\n",
      "chmod 700 /root/personal-web-launch.sh\n",
      "bash /root/personal-web-launch.sh\n",
      "rc=$?\n",
      "shred -u /root/personal-web-launch.sh\n",
      "rm -f /tmp/personal-web-user-data.sh\n",
      "exit $rc\n",
    ].join("");
    assertSsmUserData(
      "personal-web",
      userData,
      CONFIG.personalSite.instanceName,
    );
    assertLightsailUserDataFits("personal-web", userData);

    const ports = tunnelServing
      ? browserSshOnlyInstancePorts()
      : cloudflareProxiedInstancePorts();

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
      userData: Fn.join("", [
        "cat > /root/personal-web-launch.sh <<'PERSONAL_LAUNCH_EOF'\n",
        bootstrap,
        Fn.sub(
          [
            "printf '%s' '${ReaderAccessKeyId}' > /etc/personal-web/reader-access-key-id",
            "printf '%s' '${ReaderSecretAccessKey}' > /etc/personal-web/reader-secret-access-key",
            "chmod 600 /etc/personal-web/reader-access-key-id /etc/personal-web/reader-secret-access-key",
            "systemctl start personal-web-apply.service || true",
            "systemctl start personal-web-apply.timer",
            "systemctl start personal-web-cloudflared-apply.service || true",
            "systemctl start personal-web-cloudflared-apply.timer",
            registerOnBoot,
            "",
          ].join("\n"),
          {
            ReaderAccessKeyId: accessKey.ref,
            ReaderSecretAccessKey: accessKey.attrSecretAccessKey,
          },
        ),
        "PERSONAL_LAUNCH_EOF\n",
        "chmod 700 /root/personal-web-launch.sh\n",
        "bash /root/personal-web-launch.sh\n",
        "rc=$?\n",
        "shred -u /root/personal-web-launch.sh\n",
        "rm -f /tmp/personal-web-user-data.sh\n",
        "exit $rc\n",
      ]),
    });
    instance.applyRemovalPolicy(RemovalPolicy.RETAIN);
    enforceInstancePublicPorts(instance, ports);
    instance.node.addDependency(runtimeSecret);
    instance.node.addDependency(tunnelSecret);
    instance.node.addDependency(tunnelServingSecret);

    // The deployed StaticIp has DeletionPolicy Retain, and the stack policy
    // denies Update:Delete on logical ID StaticIp. CloudFormation uses the
    // previous template's deletion policy when the resource leaves the
    // template, so dropping it in one update would keep personal-web-ip.
    // The workflow drops that deny and deploys once with
    // preparePersonalWebStaticIpRelease, which keeps logical ID StaticIp and
    // sets DeletionPolicy to Delete. The next deploy passes
    // personalWebTunnelServing and omits the resource. That update releases
    // the address and closes public 80/443. The name and attachment have to
    // match the live resource. The workflow does this only when
    // personal-web/tunnel-serving says serving=yes.
    let staticIp: lightsail.CfnStaticIp | undefined;
    if (!tunnelServing) {
      staticIp = new lightsail.CfnStaticIp(this, "StaticIp", {
        staticIpName: CONFIG.personalSite.staticIpName,
        attachedTo: instance.ref,
      });
      staticIp.applyRemovalPolicy(
        prepareStaticIpRelease ? RemovalPolicy.DESTROY : RemovalPolicy.RETAIN,
      );
    }

    new CfnOutput(this, "InstanceName", {
      value: CONFIG.personalSite.instanceName,
    });
    if (staticIp) {
      new CfnOutput(this, "StaticIpAddress", {
        value: staticIp.attrIpAddress,
        description:
          "Still attached. app and booking move to the tunnel CNAME before this address is released.",
      });
      new CfnOutput(this, "StaticIpName", {
        value: CONFIG.personalSite.staticIpName,
      });
    }
    new CfnOutput(this, "TunnelSecretName", {
      value: tunnelSecret.secretName,
    });
    new CfnOutput(this, "TunnelServingSecretName", {
      value: tunnelServingSecret.secretName,
      description:
        "Set serving to yes after app and booking answer. The next deploy then releases personal-web-ip.",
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
        "Cloudflare CNAME target for thonbecker.biz and www. Hostname only, proxied, after the ACM certificate is issued.",
    });
    new CfnOutput(this, "RuntimeSecretName", {
      value: runtimeSecret.secretName,
    });

    // User data does not re-run. Deploy sends this document to the registered
    // personal-web hybrid node, which replaces /usr/local/sbin/personal-web-apply.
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
            "Install personal-web-apply from this repository and run it once. Does not open Session Manager.",
          mainSteps: [
            {
              action: "aws:runShellScript",
              name: "InstallPersonalWebApply",
              inputs: {
                timeoutSeconds: 300,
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
        "SSM command the deploy workflow sends to the personal-web hybrid node.",
    });
  }
}
