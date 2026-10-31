import {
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
import * as ssm from "aws-cdk-lib/aws-ssm";
import {
  VAULTWARDEN_APPLY_DOCUMENT,
  vaultwardenApplyInstallCommand,
} from "./vaultwarden-apply";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";
import { CONFIG } from "./config";
import { SesSmtpRuntime } from "./ses-smtp-runtime";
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
 * Vaultwarden on a Lightsail instance, official image, local disk.
 *
 * Lightsail container services have no persistent disk. This instance does.
 * The database is a new database on the existing Lightsail Postgres
 * `personal-database`. Attachments, Sends, the icon cache, and the RSA key
 * stay on `/vw-data`, covered by automatic snapshots.
 *
 * The published `vaultwarden/server` image already includes PostgreSQL.
 * There is no custom build and no S3 data store.
 *
 * User data runs only on first boot. It installs Docker and nginx, then a
 * timer reads `vaultwarden/runtime` and starts the container once
 * `cutoverReady` is `yes`. TLS is a Cloudflare Origin CA certificate
 * terminated by nginx. Cloudflare proxies the hostname in Full (strict).
 * Lightsail caps user data at 16 KB, so the bash script is gzip-encoded.
 * A later user-data change does not re-run and does not replace the instance.
 */
export class VaultwardenStack extends Stack {
  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props);

    const reader = new iam.User(this, "InstanceReader", {
      userName: CONFIG.vaultwarden.readerUserName,
    });
    reader.addToPolicy(
      new iam.PolicyStatement({
        sid: "ReadVaultwardenRuntime",
        actions: ["secretsmanager:GetSecretValue"],
        resources: [
          `arn:aws:secretsmanager:${CONFIG.region}:${CONFIG.account}:secret:${CONFIG.vaultwarden.runtimeSecretName}-*`,
          `arn:aws:secretsmanager:${CONFIG.region}:${CONFIG.account}:secret:${CONFIG.vaultwarden.imageSecretName}-*`,
        ],
      }),
    );
    for (const statement of ssmInstanceReaderStatements(
      CONFIG.vaultwarden.instanceName,
    )) {
      reader.addToPolicy(statement);
    }
    reader.applyRemovalPolicy(RemovalPolicy.RETAIN);

    const accessKey = new iam.CfnAccessKey(this, "InstanceReaderAccessKey", {
      userName: reader.userName,
    });
    accessKey.applyRemovalPolicy(RemovalPolicy.RETAIN);

    // Applied only when the secret is created. Leave cutoverReady as "no"
    // on a rebuilt instance until the database, Origin CA material, and
    // /vw-data/rsa_key.pem are in place.
    const runtimeSecret = new secretsmanager.Secret(
      this,
      "VaultwardenRuntimeSecret",
      {
        secretName: CONFIG.vaultwarden.runtimeSecretName,
        description:
          "Vaultwarden Postgres, admin token, SMTP, and Cloudflare Origin CA certificate. Read by the instance at boot. Not stored in git.",
        generateSecretString: {
          secretStringTemplate: JSON.stringify({
            dbHost: "REPLACE_ME",
            dbPort: "5432",
            dbUser: "REPLACE_ME",
            dbPassword: "REPLACE_ME",
            adminToken: "REPLACE_ME",
            smtpFrom: "REPLACE_ME",
            smtpUsername: "REPLACE_ME",
            smtpPassword: "REPLACE_ME",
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

    new SesSmtpRuntime(this, "SesSmtp", {
      appName: "vaultwarden",
      from: "vault@thonbecker.biz",
      runtime: runtimeSecret,
    });

    // Image pin is not a credential. The apply timer on the instance reads
    // this secret. Updating it does not replace the instance.
    const imageSecret = new secretsmanager.Secret(this, "VaultwardenImagePin", {
      secretName: CONFIG.vaultwarden.imageSecretName,
      description:
        "Vaultwarden image pin. Read by vaultwarden-image-apply. Not a credential.",
      secretStringValue: SecretValue.unsafePlainText(
        JSON.stringify({ vaultwarden: CONFIG.vaultwarden.image }),
      ),
      removalPolicy: RemovalPolicy.RETAIN,
    });

    new ssm.CfnDocument(this, "VaultwardenApplyDocument", {
      name: VAULTWARDEN_APPLY_DOCUMENT,
      documentType: "Command",
      documentFormat: "JSON",
      updateMethod: "NewVersion",
      content: {
        schemaVersion: "2.2",
        description:
          "Install the Vaultwarden apply script and apply SMTP settings without replacing the host.",
        mainSteps: [
          {
            action: "aws:runShellScript",
            name: "InstallVaultwardenApply",
            inputs: {
              timeoutSeconds: 300,
              runCommand: [vaultwardenApplyInstallCommand()],
            },
          },
        ],
      },
    });

    const imageApply = fs.readFileSync(
      path.join(__dirname, "../vaultwarden/image-apply.sh"),
      "utf8",
    );
    const launchScript = [
      ["__VAULTWARDEN_IMAGE_APPLY_SCRIPT__", imageApply.replace(/\s+$/, "")],
      ["__DOMAIN__", CONFIG.vaultwarden.domainName],
      ["__VAULTWARDEN_IMAGE__", CONFIG.vaultwarden.image],
      ["__RUNTIME_SECRET_ID__", CONFIG.vaultwarden.runtimeSecretName],
      ["__IMAGE_SECRET_ID__", CONFIG.vaultwarden.imageSecretName],
      ["__AWS_REGION__", CONFIG.region],
      ["__DB_NAME__", CONFIG.vaultwarden.databaseDbName],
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
    ].reduce(
      (script, [token, value]) => script.split(token).join(value),
      fs.readFileSync(
        path.join(__dirname, "../vaultwarden/user-data.sh"),
        "utf8",
      ),
    );
    const registerOnBoot = ssmRegisterOuterLines(
      CONFIG.vaultwarden.instanceName,
    );
    const bootstrap = gzipBashForLightsail(
      launchScript.endsWith("\n") ? launchScript : `${launchScript}\n`,
      "/tmp/vaultwarden-user-data.sh",
    );
    // Resolved reader keys are about 20 and 40 characters. The check includes
    // the outer shell wrapper Lightsail actually receives.
    const userData = [
      "cat > /root/vaultwarden-launch.sh <<'VAULTWARDEN_LAUNCH_EOF'\n",
      bootstrap,
      `printf '%s' '${"A".repeat(20)}' > /etc/vaultwarden/reader-access-key-id\n`,
      `printf '%s' '${"B".repeat(40)}' > /etc/vaultwarden/reader-secret-access-key\n`,
      "chmod 600 /etc/vaultwarden/reader-access-key-id /etc/vaultwarden/reader-secret-access-key\n",
      "systemctl start vaultwarden-apply.service || true\n",
      "systemctl start vaultwarden-apply.timer\n",
      "systemctl start vaultwarden-image-apply.service || true\n",
      "systemctl start vaultwarden-image-apply.timer\n",
      `${registerOnBoot}\n`,
      "VAULTWARDEN_LAUNCH_EOF\n",
      "chmod 700 /root/vaultwarden-launch.sh\n",
      "bash /root/vaultwarden-launch.sh\n",
      "rc=$?\n",
      "shred -u /root/vaultwarden-launch.sh\n",
      "rm -f /tmp/vaultwarden-user-data.sh\n",
      "exit $rc\n",
    ].join("");
    assertSsmUserData("vaultwarden", userData, CONFIG.vaultwarden.instanceName);
    assertLightsailUserDataFits("vaultwarden", userData);

    const ports = cloudflareProxiedInstancePorts();

    // micro_3_0 is 2 vCPU, 1 GB RAM, 40 GB SSD, $7/month.
    const instance = new lightsail.CfnInstance(this, "Instance", {
      instanceName: CONFIG.vaultwarden.instanceName,
      blueprintId: CONFIG.vaultwarden.blueprintId,
      bundleId: CONFIG.vaultwarden.bundleId,
      availabilityZone: CONFIG.vaultwarden.availabilityZone,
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
        "cat > /root/vaultwarden-launch.sh <<'VAULTWARDEN_LAUNCH_EOF'\n",
        bootstrap,
        Fn.sub(
          [
            "printf '%s' '${ReaderAccessKeyId}' > /etc/vaultwarden/reader-access-key-id",
            "printf '%s' '${ReaderSecretAccessKey}' > /etc/vaultwarden/reader-secret-access-key",
            "chmod 600 /etc/vaultwarden/reader-access-key-id /etc/vaultwarden/reader-secret-access-key",
            "systemctl start vaultwarden-apply.service || true",
            "systemctl start vaultwarden-apply.timer",
            "systemctl start vaultwarden-image-apply.service || true",
            "systemctl start vaultwarden-image-apply.timer",
            registerOnBoot,
            "",
          ].join("\n"),
          {
            ReaderAccessKeyId: accessKey.ref,
            ReaderSecretAccessKey: accessKey.attrSecretAccessKey,
          },
        ),
        "VAULTWARDEN_LAUNCH_EOF\n",
        "chmod 700 /root/vaultwarden-launch.sh\n",
        "bash /root/vaultwarden-launch.sh\n",
        "rc=$?\n",
        "shred -u /root/vaultwarden-launch.sh\n",
        "rm -f /tmp/vaultwarden-user-data.sh\n",
        "exit $rc\n",
      ]),
    });
    instance.applyRemovalPolicy(RemovalPolicy.RETAIN);
    enforceInstancePublicPorts(instance, ports);
    instance.node.addDependency(runtimeSecret);
    instance.node.addDependency(imageSecret);

    const staticIp = new lightsail.CfnStaticIp(this, "StaticIp", {
      staticIpName: CONFIG.vaultwarden.staticIpName,
      attachedTo: instance.ref,
    });
    staticIp.applyRemovalPolicy(RemovalPolicy.RETAIN);

    new CfnOutput(this, "InstanceName", {
      value: CONFIG.vaultwarden.instanceName,
    });
    new CfnOutput(this, "StaticIpAddress", {
      value: staticIp.attrIpAddress,
      description:
        "Cloudflare proxied A record target for vault.thonbecker.biz. The Lightsail firewall accepts 80 and 443 only from Cloudflare.",
    });
    new CfnOutput(this, "StaticIpName", {
      value: CONFIG.vaultwarden.staticIpName,
    });
    new CfnOutput(this, "DomainName", {
      value: CONFIG.vaultwarden.domainName,
    });
    new CfnOutput(this, "RuntimeSecretName", {
      value: runtimeSecret.secretName,
    });
    new CfnOutput(this, "Image", {
      value: CONFIG.vaultwarden.image,
    });
    new CfnOutput(this, "DataDirectory", {
      value: CONFIG.vaultwarden.dataDir,
    });
    new CfnOutput(this, "SshUserName", {
      value: instance.attrUserName,
    });
  }
}
