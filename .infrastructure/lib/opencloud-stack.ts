import {
  Duration,
  Fn,
  RemovalPolicy,
  SecretValue,
  Stack,
  StackProps,
  CfnOutput,
} from "aws-cdk-lib";
import { Construct } from "constructs";
import * as fs from "fs";
import * as path from "path";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lightsail from "aws-cdk-lib/aws-lightsail";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";
import { CONFIG } from "./config";
import {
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

/**
 * OpenCloud on its own Lightsail instance. This stack does not change Nextcloud.
 *
 * Stable image `opencloudeu/opencloud` (not the rolling channel) plus Radicale.
 * The decomposeds3 driver stores file contents in the bucket below. Metadata,
 * config, and calendar data stay on the instance disk under `/oc`.
 *
 * User data runs only on first boot. TLS is a Cloudflare Origin CA certificate
 * terminated by nginx. Cloudflare proxies the hostname in Full (strict).
 * The apply timer waits until `cutoverReady` is `yes`.
 */
export class OpencloudStack extends Stack {
  public readonly filesBucket: s3.Bucket;

  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props);

    this.filesBucket = new s3.Bucket(this, "OpencloudFilesBucket", {
      bucketName: CONFIG.opencloud.bucketName,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      versioned: true,
      removalPolicy: RemovalPolicy.RETAIN,
      lifecycleRules: [
        {
          id: "expire-noncurrent-and-abort-multipart",
          enabled: true,
          noncurrentVersionExpiration: Duration.days(30),
          abortIncompleteMultipartUploadAfter: Duration.days(7),
        },
      ],
    });

    const s3User = new iam.User(this, "S3User", {
      userName: CONFIG.opencloud.s3UserName,
    });
    s3User.addToPolicy(
      new iam.PolicyStatement({
        sid: "OpencloudBucketObjects",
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
        resources: [
          this.filesBucket.bucketArn,
          this.filesBucket.arnForObjects("*"),
        ],
      }),
    );
    s3User.applyRemovalPolicy(RemovalPolicy.RETAIN);

    const s3AccessKey = new iam.CfnAccessKey(this, "S3UserAccessKey", {
      userName: s3User.userName,
    });
    s3AccessKey.applyRemovalPolicy(RemovalPolicy.RETAIN);

    const s3Secret = new secretsmanager.CfnSecret(this, "OpencloudS3Secret", {
      name: CONFIG.opencloud.s3SecretName,
      description:
        "OpenCloud decomposeds3 credentials. Read by the instance. Not stored in git.",
      secretString: Fn.join("", [
        '{"accessKeyId":"',
        s3AccessKey.ref,
        '","secretAccessKey":"',
        s3AccessKey.attrSecretAccessKey,
        '","bucket":"',
        CONFIG.opencloud.bucketName,
        '","region":"',
        CONFIG.region,
        '","endpoint":"https://s3.',
        CONFIG.region,
        '.amazonaws.com"}',
      ]),
    });
    s3Secret.applyRemovalPolicy(RemovalPolicy.RETAIN);

    const reader = new iam.User(this, "InstanceReader", {
      userName: CONFIG.opencloud.readerUserName,
    });
    reader.addToPolicy(
      new iam.PolicyStatement({
        sid: "ReadOpencloudSecrets",
        actions: ["secretsmanager:GetSecretValue"],
        resources: [
          `arn:aws:secretsmanager:${CONFIG.region}:${CONFIG.account}:secret:${CONFIG.opencloud.runtimeSecretName}-*`,
          `arn:aws:secretsmanager:${CONFIG.region}:${CONFIG.account}:secret:${CONFIG.opencloud.s3SecretName}-*`,
          `arn:aws:secretsmanager:${CONFIG.region}:${CONFIG.account}:secret:${CONFIG.opencloud.imageSecretName}-*`,
          // Shared Euro Office JWT. GetSecretValue only. No write, no other secret.
          `arn:aws:secretsmanager:${CONFIG.region}:${CONFIG.account}:secret:${CONFIG.onlyoffice.runtimeSecretName}-*`,
        ],
      }),
    );
    for (const statement of ssmInstanceReaderStatements(
      CONFIG.opencloud.instanceName,
    )) {
      reader.addToPolicy(statement);
    }
    reader.applyRemovalPolicy(RemovalPolicy.RETAIN);

    const accessKey = new iam.CfnAccessKey(this, "InstanceReaderAccessKey", {
      userName: reader.userName,
    });
    accessKey.applyRemovalPolicy(RemovalPolicy.RETAIN);

    const runtimeSecret = new secretsmanager.Secret(this, "OpencloudRuntime", {
      secretName: CONFIG.opencloud.runtimeSecretName,
      description:
        "OpenCloud admin password and Cloudflare Origin CA certificate. Read by the instance. Not stored in git.",
      generateSecretString: {
        secretStringTemplate: JSON.stringify({
          originCert: "REPLACE_ME",
          originKey: "REPLACE_ME",
          cutoverReady: "no",
        }),
        generateStringKey: "adminPassword",
        excludeCharacters: " \"'\\`$",
        requireEachIncludedType: true,
        passwordLength: 32,
      },
      removalPolicy: RemovalPolicy.RETAIN,
    });

    const imageSecret = new secretsmanager.Secret(this, "OpencloudImagePins", {
      secretName: CONFIG.opencloud.imageSecretName,
      description:
        "OpenCloud and Radicale image pins. Read by opencloud-image-apply. Not a credential.",
      secretStringValue: SecretValue.unsafePlainText(
        JSON.stringify({
          opencloud: CONFIG.opencloud.image,
          radicale: CONFIG.opencloud.radicaleImage,
        }),
      ),
      removalPolicy: RemovalPolicy.RETAIN,
    });

    const imageApply = fs.readFileSync(
      path.join(__dirname, "../opencloud/image-apply.sh"),
      "utf8",
    );
    const osUpdates = fs.readFileSync(
      path.join(
        __dirname,
        "../os-maintenance/configure-unattended-upgrades.sh",
      ),
      "utf8",
    );
    const launchScript = [
      ["__OPENCLOUD_IMAGE_APPLY_SCRIPT__", imageApply.replace(/\s+$/, "")],
      ["__DOMAIN__", CONFIG.opencloud.domainName],
      ["__OPENCLOUD_IMAGE__", CONFIG.opencloud.image],
      ["__RADICALE_IMAGE__", CONFIG.opencloud.radicaleImage],
      ["__RUNTIME_SECRET_ID__", CONFIG.opencloud.runtimeSecretName],
      ["__S3_SECRET_ID__", CONFIG.opencloud.s3SecretName],
      ["__IMAGE_SECRET_ID__", CONFIG.opencloud.imageSecretName],
      ["__OFFICE_SECRET_ID__", CONFIG.onlyoffice.runtimeSecretName],
      ["__OFFICE_DOMAIN__", CONFIG.onlyoffice.domainName],
      ["__OFFICE_APP_NAME__", CONFIG.onlyoffice.appName],
      ["__OFFICE_APP_PRODUCT__", CONFIG.onlyoffice.appProduct],
      [
        "__APP_REGISTRY_YAML__",
        fs
          .readFileSync(
            path.join(__dirname, "../opencloud/euro-office/app-registry.yaml"),
            "utf8",
          )
          .replace(/\s+$/, ""),
      ],
      [
        "__CSP_YAML__",
        fs
          .readFileSync(
            path.join(__dirname, "../opencloud/euro-office/csp.yaml"),
            "utf8",
          )
          .replace(/__OFFICE_DOMAIN__/g, CONFIG.onlyoffice.domainName)
          .replace(/\s+$/, ""),
      ],
      ["__AWS_REGION__", CONFIG.region],
      ["__OS_UPDATES_SCRIPT__", osUpdates.replace(/\s+$/, "")],
    ].reduce(
      (script, [token, value]) => script.split(token).join(value),
      fs.readFileSync(
        path.join(__dirname, "../opencloud/user-data.sh"),
        "utf8",
      ),
    );
    const registerOnBoot = ssmRegisterOuterLines(CONFIG.opencloud.instanceName);
    const bootstrap = gzipBashForLightsail(
      launchScript.endsWith("\n") ? launchScript : `${launchScript}\n`,
      "/tmp/opencloud-user-data.sh",
    );
    const userData = [
      "cat > /root/opencloud-launch.sh <<'OPENCLOUD_LAUNCH_EOF'\n",
      bootstrap,
      `printf '%s' '${"A".repeat(20)}' > /etc/opencloud/reader-access-key-id\n`,
      `printf '%s' '${"B".repeat(40)}' > /etc/opencloud/reader-secret-access-key\n`,
      "chmod 600 /etc/opencloud/reader-access-key-id /etc/opencloud/reader-secret-access-key\n",
      "systemctl start opencloud-apply.service || true\n",
      "systemctl start opencloud-apply.timer\n",
      "systemctl start opencloud-image-apply.service || true\n",
      "systemctl start opencloud-image-apply.timer\n",
      `${registerOnBoot}\n`,
      "OPENCLOUD_LAUNCH_EOF\n",
      "chmod 700 /root/opencloud-launch.sh\n",
      "bash /root/opencloud-launch.sh\n",
      "rc=$?\n",
      "shred -u /root/opencloud-launch.sh\n",
      "rm -f /tmp/opencloud-user-data.sh\n",
      "exit $rc\n",
    ].join("");
    assertSsmUserData("opencloud", userData, CONFIG.opencloud.instanceName);
    assertLightsailUserDataFits("opencloud", userData);

    // 172.26.6.175/32 is not a source. OpenCloud is reached through Cloudflare.
    const ports = cloudflareProxiedInstancePorts();

    // small_3_0 is 2 vCPU, 2 GB RAM, 60 GB SSD, $12/month.
    const instance = new lightsail.CfnInstance(this, "Instance", {
      instanceName: CONFIG.opencloud.instanceName,
      blueprintId: CONFIG.opencloud.blueprintId,
      bundleId: CONFIG.opencloud.bundleId,
      availabilityZone: CONFIG.opencloud.availabilityZone,
      addOns: [
        {
          addOnType: "AutoSnapshot",
          status: "Enabled",
          autoSnapshotAddOnRequest: { snapshotTimeOfDay: "08:00" },
        },
      ],
      networking: { ports },
      userData: Fn.join("", [
        "cat > /root/opencloud-launch.sh <<'OPENCLOUD_LAUNCH_EOF'\n",
        bootstrap,
        Fn.sub(
          [
            "printf '%s' '${ReaderAccessKeyId}' > /etc/opencloud/reader-access-key-id",
            "printf '%s' '${ReaderSecretAccessKey}' > /etc/opencloud/reader-secret-access-key",
            "chmod 600 /etc/opencloud/reader-access-key-id /etc/opencloud/reader-secret-access-key",
            "systemctl start opencloud-apply.service || true",
            "systemctl start opencloud-apply.timer",
            "systemctl start opencloud-image-apply.service || true",
            "systemctl start opencloud-image-apply.timer",
            registerOnBoot,
            "",
          ].join("\n"),
          {
            ReaderAccessKeyId: accessKey.ref,
            ReaderSecretAccessKey: accessKey.attrSecretAccessKey,
          },
        ),
        "OPENCLOUD_LAUNCH_EOF\n",
        "chmod 700 /root/opencloud-launch.sh\n",
        "bash /root/opencloud-launch.sh\n",
        "rc=$?\n",
        "shred -u /root/opencloud-launch.sh\n",
        "rm -f /tmp/opencloud-user-data.sh\n",
        "exit $rc\n",
      ]),
    });
    instance.applyRemovalPolicy(RemovalPolicy.RETAIN);
    enforceInstancePublicPorts(instance, ports);
    instance.node.addDependency(runtimeSecret);
    instance.node.addDependency(imageSecret);
    instance.node.addDependency(s3Secret);
    instance.node.addDependency(this.filesBucket);

    const staticIp = new lightsail.CfnStaticIp(this, "StaticIp", {
      staticIpName: CONFIG.opencloud.staticIpName,
      attachedTo: instance.ref,
    });
    staticIp.applyRemovalPolicy(RemovalPolicy.RETAIN);

    new CfnOutput(this, "InstanceName", {
      value: CONFIG.opencloud.instanceName,
    });
    new CfnOutput(this, "StaticIpAddress", {
      value: staticIp.attrIpAddress,
      description:
        "Cloudflare proxied A record target for files.thonbecker.biz. Ports 80 and 443 accept Cloudflare only.",
    });
    new CfnOutput(this, "StaticIpName", {
      value: CONFIG.opencloud.staticIpName,
    });
    new CfnOutput(this, "DomainName", {
      value: CONFIG.opencloud.domainName,
    });
    new CfnOutput(this, "BucketName", {
      value: this.filesBucket.bucketName,
    });
    new CfnOutput(this, "RuntimeSecretName", {
      value: runtimeSecret.secretName,
    });
    new CfnOutput(this, "S3SecretName", {
      value: CONFIG.opencloud.s3SecretName,
    });
    new CfnOutput(this, "Image", {
      value: CONFIG.opencloud.image,
    });
    new CfnOutput(this, "RadicaleImage", {
      value: CONFIG.opencloud.radicaleImage,
    });
    new CfnOutput(this, "DataDirectory", {
      value: CONFIG.opencloud.dataDir,
    });
    new CfnOutput(this, "SshUserName", {
      value: instance.attrUserName,
    });
  }
}
