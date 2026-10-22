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
import * as zlib from "zlib";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lightsail from "aws-cdk-lib/aws-lightsail";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";
import { CLOUDFLARE_IPV4, CLOUDFLARE_IPV6 } from "./cloudflare-cidrs";
import { CONFIG } from "./config";
import { assertLightsailUserDataFits } from "./lightsail-user-data";

/**
 * Nextcloud on a Lightsail instance, official images, local disk.
 *
 * The database stays on the existing Lightsail Postgres `personal-database`.
 * User files, config.php, custom apps, and themes stay on this instance's
 * disk (`/nc`), covered by automatic snapshots. Valkey and ClamAV run here.
 * There is no Collabora, OnlyOffice, or imaginary service.
 *
 * User data runs only on first boot. `.infrastructure/nextcloud/user-data.sh`
 * installs Docker and nginx. Lightsail caps user data at 16 KB and runs it
 * with /bin/sh, so the stack gzip-encodes the bash script, writes it to
 * disk, and runs it with bash. A timer reads `nextcloud/runtime` and starts
 * the containers once `cutoverReady` is `yes` and the rsync is in place.
 * TLS is a Cloudflare Origin CA certificate. Cloudflare proxies the hostname
 * in Full (strict).
 *
 * This stack does not allocate a Lightsail static IP. `nextcloud-ip` was
 * released so `onlyoffice-ip` can be created under the account limit of 5.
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
          `arn:aws:secretsmanager:${CONFIG.region}:${CONFIG.account}:secret:${CONFIG.nextcloud.imageSecretName}-*`,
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

    // Image pins are not credentials. The apply timer on the instance reads
    // this secret. Updating it does not replace the instance.
    const imageSecret = new secretsmanager.Secret(this, "NextcloudImagePins", {
      secretName: CONFIG.nextcloud.imageSecretName,
      description:
        "Nextcloud, Valkey, ClamAV, and Postgres image pins. Read by nextcloud-image-apply. Not a credential.",
      secretStringValue: SecretValue.unsafePlainText(
        JSON.stringify({
          nextcloud: CONFIG.nextcloud.image,
          valkey: CONFIG.nextcloud.valkeyImage,
          clamav: CONFIG.nextcloud.clamavImage,
          postgres: CONFIG.nextcloud.postgresImage,
        }),
      ),
      removalPolicy: RemovalPolicy.RETAIN,
    });

    const imageApply = fs.readFileSync(
      path.join(__dirname, "../nextcloud/image-apply.sh"),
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
      ["__NEXTCLOUD_IMAGE_APPLY_SCRIPT__", imageApply.replace(/\s+$/, "")],
      ["__DOMAIN__", CONFIG.nextcloud.domainName],
      ["__NEXTCLOUD_IMAGE__", CONFIG.nextcloud.image],
      ["__VALKEY_IMAGE__", CONFIG.nextcloud.valkeyImage],
      ["__CLAMAV_IMAGE__", CONFIG.nextcloud.clamavImage],
      ["__POSTGRES_IMAGE__", CONFIG.nextcloud.postgresImage],
      ["__RUNTIME_SECRET_ID__", CONFIG.nextcloud.runtimeSecretName],
      ["__BACKUP_SECRET_ID__", CONFIG.nextcloud.backupSecretName],
      ["__IMAGE_SECRET_ID__", CONFIG.nextcloud.imageSecretName],
      ["__AWS_REGION__", CONFIG.region],
      ["__OS_UPDATES_SCRIPT__", osUpdates.replace(/\s+$/, "")],
    ].reduce(
      (script, [token, value]) => script.split(token).join(value),
      fs.readFileSync(
        path.join(__dirname, "../nextcloud/user-data.sh"),
        "utf8",
      ),
    );
    // mtime 0 keeps the gzip bytes stable across synths. The default clock
    // timestamp would change UserData on every deploy. @types/node omits mtime.
    const payload = zlib
      .gzipSync(Buffer.from(launchScript, "utf8"), {
        mtime: 0,
      } as zlib.ZlibOptions)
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
    // Reader-key commands and the outer shell wrapper sit outside the gzip.
    // Resolved keys are about 20 and 40 characters.
    assertLightsailUserDataFits(
      "nextcloud",
      [
        "cat > /root/nextcloud-launch.sh <<'NEXTCLOUD_LAUNCH_EOF'\n",
        bootstrap,
        `printf '%s' '${"A".repeat(20)}' > /etc/nextcloud/reader-access-key-id\n`,
        `printf '%s' '${"B".repeat(40)}' > /etc/nextcloud/reader-secret-access-key\n`,
        "chmod 600 /etc/nextcloud/reader-access-key-id /etc/nextcloud/reader-secret-access-key\n",
        "systemctl start nextcloud-apply.service || true\n",
        "systemctl start nextcloud-apply.timer\n",
        "systemctl start nextcloud-image-apply.service || true\n",
        "systemctl start nextcloud-image-apply.timer\n",
        "NEXTCLOUD_LAUNCH_EOF\n",
        "chmod 700 /root/nextcloud-launch.sh\n",
        "bash /root/nextcloud-launch.sh\n",
        "rc=$?\n",
        "shred -u /root/nextcloud-launch.sh\n",
        "rm -f /tmp/nextcloud-user-data.sh\n",
        "exit $rc\n",
      ].join(""),
    );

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
            "systemctl start nextcloud-image-apply.service || true",
            "systemctl start nextcloud-image-apply.timer",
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
    instance.node.addDependency(imageSecret);

    // The deployed StaticIp resource has DeletionPolicy Retain. CloudFormation
    // applies the previous template's deletion policy when a resource is
    // removed, so dropping StaticIp in one update would leave nextcloud-ip
    // allocated. The deploy workflow first passes
    // -c prepareNextcloudStaticIpRelease=true, which keeps logical ID StaticIp
    // and sets DeletionPolicy to Delete. The next deploy omits the resource,
    // and CloudFormation releases the address. The name and attachment have
    // to match the live resource; a rename would allocate a second address
    // before the first one is freed. The steady-state template has no static IP.
    if (this.node.tryGetContext("prepareNextcloudStaticIpRelease") === "true") {
      const staticIp = new lightsail.CfnStaticIp(this, "StaticIp", {
        staticIpName: "nextcloud-ip",
        attachedTo: instance.ref,
      });
      staticIp.applyRemovalPolicy(RemovalPolicy.DESTROY);
    }

    new CfnOutput(this, "InstanceName", {
      value: CONFIG.nextcloud.instanceName,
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
