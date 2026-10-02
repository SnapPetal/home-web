import { Fn, RemovalPolicy, Stack, StackProps, CfnOutput } from "aws-cdk-lib";
import { Construct } from "constructs";
import * as fs from "fs";
import * as path from "path";
import * as zlib from "zlib";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lightsail from "aws-cdk-lib/aws-lightsail";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";
import { CONFIG } from "./config";

/**
 * Cloudflare ranges published at https://www.cloudflare.com/ips-v4 and
 * https://www.cloudflare.com/ips-v6 on 2026-10-02. A later stack update can
 * refresh the firewall without replacing the instance.
 */
const CLOUDFLARE_IPV4 = [
  "173.245.48.0/20",
  "103.21.244.0/22",
  "103.22.200.0/22",
  "103.31.4.0/22",
  "141.101.64.0/18",
  "108.162.192.0/18",
  "190.93.240.0/20",
  "188.114.96.0/20",
  "197.234.240.0/22",
  "198.41.128.0/17",
  "162.158.0.0/15",
  "104.16.0.0/13",
  "104.24.0.0/14",
  "172.64.0.0/13",
  "131.0.72.0/22",
];

const CLOUDFLARE_IPV6 = [
  "2400:cb00::/32",
  "2606:4700::/32",
  "2803:f800::/32",
  "2405:b500::/32",
  "2405:8100::/32",
  "2a06:98c0::/29",
  "2c0f:f248::/32",
];

/**
 * Nextcloud on a Lightsail instance, official images, local disk.
 *
 * The database stays on the existing Lightsail Postgres `personal-database`.
 * User files, config.php, custom apps, and themes stay on this instance's
 * disk (`/nc`), covered by automatic snapshots. Valkey and ClamAV run here.
 * There is no Collabora, OnlyOffice, or imaginary service on the old host.
 *
 * User data runs only on first boot. `.infrastructure/nextcloud/user-data.sh`
 * installs Docker and nginx. Lightsail caps user data at 16 KB and runs it
 * with /bin/sh, so the stack gzip-encodes the bash script, writes it to
 * disk, and runs it with bash. A timer reads `nextcloud/runtime` and starts
 * the containers once `cutoverReady` is `yes` and the rsync is in place.
 * TLS is a Cloudflare Origin CA certificate. Cloudflare proxies the hostname
 * in Full (strict).
 */
export class NextcloudStack extends Stack {
  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props);

    const reader = new iam.User(this, "InstanceReader", {
      userName: CONFIG.nextcloud.readerUserName,
    });
    reader.addToPolicy(
      new iam.PolicyStatement({
        sid: "ReadNextcloudRuntime",
        actions: ["secretsmanager:GetSecretValue"],
        resources: [
          `arn:aws:secretsmanager:${CONFIG.region}:${CONFIG.account}:secret:${CONFIG.nextcloud.runtimeSecretName}-*`,
          `arn:aws:secretsmanager:${CONFIG.region}:${CONFIG.account}:secret:${CONFIG.nextcloud.backupSecretName}-*`,
        ],
      }),
    );
    reader.applyRemovalPolicy(RemovalPolicy.RETAIN);

    const accessKey = new iam.CfnAccessKey(this, "InstanceReaderAccessKey", {
      userName: reader.userName,
    });
    accessKey.applyRemovalPolicy(RemovalPolicy.RETAIN);

    // Applied only when the secret is created. Fill it during the
    // maintenance window. Leave cutoverReady as "no" until the rsync
    // has finished. Nextcloud itself keeps using the copied config.php.
    const runtimeSecret = new secretsmanager.Secret(this, "NextcloudRuntime", {
      secretName: CONFIG.nextcloud.runtimeSecretName,
      description:
        "Nextcloud Postgres, Ente and Vaultwarden dump credentials, and the Cloudflare Origin CA certificate. Read by the instance at boot. Not stored in git.",
      generateSecretString: {
        secretStringTemplate: JSON.stringify({
          dbHost: "REPLACE_ME",
          dbPort: "5432",
          dbUser: "REPLACE_ME",
          dbPassword: "REPLACE_ME",
          dbName: "nextcloud",
          enteDbHost: "REPLACE_ME",
          enteDbPort: "5432",
          enteDbUser: "REPLACE_ME",
          enteDbPassword: "REPLACE_ME",
          enteDbName: "ente_db",
          vaultwardenDbHost: "REPLACE_ME",
          vaultwardenDbPort: "5432",
          vaultwardenDbUser: "REPLACE_ME",
          vaultwardenDbPassword: "REPLACE_ME",
          vaultwardenDbName: "vaultwarden",
          originCert: "REPLACE_ME",
          originKey: "REPLACE_ME",
          cutoverReady: "no",
        }),
        generateStringKey: "generatedUnused",
        excludePunctuation: true,
        passwordLength: 32,
      },
      removalPolicy: RemovalPolicy.RETAIN,
    });

    const launchScript = [
      ["__DOMAIN__", CONFIG.nextcloud.domainName],
      ["__NEXTCLOUD_IMAGE__", CONFIG.nextcloud.image],
      ["__VALKEY_IMAGE__", CONFIG.nextcloud.valkeyImage],
      ["__CLAMAV_IMAGE__", CONFIG.nextcloud.clamavImage],
      ["__POSTGRES_IMAGE__", CONFIG.nextcloud.postgresImage],
      ["__RUNTIME_SECRET_ID__", CONFIG.nextcloud.runtimeSecretName],
      ["__BACKUP_SECRET_ID__", CONFIG.nextcloud.backupSecretName],
      ["__AWS_REGION__", CONFIG.region],
    ].reduce(
      (script, [token, value]) => script.split(token).join(value),
      fs.readFileSync(
        path.join(__dirname, "../nextcloud/user-data.sh"),
        "utf8",
      ),
    );
    const payload = zlib
      .gzipSync(Buffer.from(launchScript, "utf8"))
      .toString("base64")
      .match(/.{1,76}/g)
      ?.join("\n");
    if (!payload) {
      throw new Error("Nextcloud user-data gzip payload is empty");
    }
    // The reader key is appended after the script runs, so it is not inside
    // the gzip payload and is still absent from git.
    const bootstrap = [
      "#!/bin/bash",
      "set -euo pipefail",
      "base64 -d <<'B64' | gzip -d > /tmp/nextcloud-user-data.sh",
      payload,
      "B64",
      "bash /tmp/nextcloud-user-data.sh",
      "",
    ].join("\n");

    const webPort = (port: number): lightsail.CfnInstance.PortProperty => ({
      fromPort: port,
      toPort: port,
      protocol: "tcp",
      cidrs: CLOUDFLARE_IPV4,
      ipv6Cidrs: CLOUDFLARE_IPV6,
    });

    // medium_3_0 is 2 vCPU, 4 GB RAM, 80 GB SSD, $24/month.
    const instance = new lightsail.CfnInstance(this, "Instance", {
      instanceName: CONFIG.nextcloud.instanceName,
      blueprintId: CONFIG.nextcloud.blueprintId,
      bundleId: CONFIG.nextcloud.bundleId,
      availabilityZone: CONFIG.nextcloud.availabilityZone,
      addOns: [
        {
          addOnType: "AutoSnapshot",
          status: "Enabled",
          autoSnapshotAddOnRequest: { snapshotTimeOfDay: "08:00" },
        },
      ],
      networking: {
        ports: [
          webPort(80),
          webPort(443),
          {
            fromPort: 22,
            toPort: 22,
            protocol: "tcp",
            cidrListAliases: ["lightsail-connect"],
          },
        ],
      },
      // Lightsail prepends its own commands and runs user data with /bin/sh.
      // Write the bash script to disk and run it with bash, then remove it
      // because it contains the reader access key.
      userData: Fn.join("", [
        "cat > /root/nextcloud-launch.sh <<'NEXTCLOUD_LAUNCH_EOF'\n",
        bootstrap,
        Fn.sub(
          [
            "printf '%s' '${ReaderAccessKeyId}' > /etc/nextcloud/reader-access-key-id",
            "printf '%s' '${ReaderSecretAccessKey}' > /etc/nextcloud/reader-secret-access-key",
            "chmod 600 /etc/nextcloud/reader-access-key-id /etc/nextcloud/reader-secret-access-key",
            "systemctl start nextcloud-apply.service || true",
            "systemctl start nextcloud-apply.timer",
            "",
          ].join("\n"),
          {
            ReaderAccessKeyId: accessKey.ref,
            ReaderSecretAccessKey: accessKey.attrSecretAccessKey,
          },
        ),
        "NEXTCLOUD_LAUNCH_EOF\n",
        "chmod 700 /root/nextcloud-launch.sh\n",
        "bash /root/nextcloud-launch.sh\n",
        "rc=$?\n",
        "shred -u /root/nextcloud-launch.sh\n",
        "rm -f /tmp/nextcloud-user-data.sh\n",
        "exit $rc\n",
      ]),
    });
    instance.applyRemovalPolicy(RemovalPolicy.RETAIN);
    instance.node.addDependency(runtimeSecret);

    const staticIp = new lightsail.CfnStaticIp(this, "StaticIp", {
      staticIpName: CONFIG.nextcloud.staticIpName,
      attachedTo: instance.ref,
    });
    staticIp.applyRemovalPolicy(RemovalPolicy.RETAIN);

    new CfnOutput(this, "InstanceName", {
      value: CONFIG.nextcloud.instanceName,
    });
    new CfnOutput(this, "StaticIpAddress", {
      value: staticIp.attrIpAddress,
      description:
        "Cloudflare proxied A record target for cloud.thonbecker.biz. Ports 80 and 443 accept Cloudflare only.",
    });
    new CfnOutput(this, "StaticIpName", {
      value: CONFIG.nextcloud.staticIpName,
    });
    new CfnOutput(this, "DomainName", {
      value: CONFIG.nextcloud.domainName,
    });
    new CfnOutput(this, "RuntimeSecretName", {
      value: runtimeSecret.secretName,
    });
    new CfnOutput(this, "Image", {
      value: CONFIG.nextcloud.image,
    });
    new CfnOutput(this, "DataDirectory", {
      value: CONFIG.nextcloud.dataDir,
    });
    new CfnOutput(this, "SshUserName", {
      value: instance.attrUserName,
    });
  }
}
