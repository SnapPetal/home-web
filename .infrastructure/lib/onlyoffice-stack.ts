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
 * Euro Office document server for OpenCloud, on its own Lightsail instance.
 *
 * The image is the OnlyOffice fork `ghcr.io/euro-office/documentserver` used
 * by opencloud-compose `weboffice/euro-office.yml`. nginx terminates a
 * Cloudflare Origin CA certificate and proxies to the container, including
 * WebSocket upgrades. Cloudflare proxies `office.thonbecker.biz` in Full
 * (strict).
 *
 * `jwtSecret` is generated once. OpenCloud's collaboration service reads the
 * same secret. User data runs only on first boot. A later user-data change
 * does not re-run and does not replace the instance.
 */
export class OnlyofficeStack extends Stack {
  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props);

    const reader = new iam.User(this, "InstanceReader", {
      userName: CONFIG.onlyoffice.readerUserName,
    });
    reader.addToPolicy(
      new iam.PolicyStatement({
        sid: "ReadOnlyofficeRuntime",
        actions: ["secretsmanager:GetSecretValue"],
        resources: [
          `arn:aws:secretsmanager:${CONFIG.region}:${CONFIG.account}:secret:${CONFIG.onlyoffice.runtimeSecretName}-*`,
          `arn:aws:secretsmanager:${CONFIG.region}:${CONFIG.account}:secret:${CONFIG.onlyoffice.imageSecretName}-*`,
        ],
      }),
    );
    for (const statement of ssmInstanceReaderStatements(
      CONFIG.onlyoffice.instanceName,
    )) {
      reader.addToPolicy(statement);
    }
    reader.applyRemovalPolicy(RemovalPolicy.RETAIN);

    const accessKey = new iam.CfnAccessKey(this, "InstanceReaderAccessKey", {
      userName: reader.userName,
    });
    accessKey.applyRemovalPolicy(RemovalPolicy.RETAIN);

    // Applied only when the secret is created. jwtSecret stays. Filling the
    // Origin CA fields later does not rotate it.
    const runtimeSecret = new secretsmanager.Secret(this, "OnlyofficeRuntime", {
      secretName: CONFIG.onlyoffice.runtimeSecretName,
      description:
        "Euro Office JWT secret and Cloudflare Origin CA certificate. Read by this instance and by OpenCloud. Not stored in git.",
      generateSecretString: {
        secretStringTemplate: JSON.stringify({
          originCert: "REPLACE_ME",
          originKey: "REPLACE_ME",
          cutoverReady: "no",
        }),
        generateStringKey: "jwtSecret",
        excludeCharacters: " \"'\\`$",
        requireEachIncludedType: true,
        passwordLength: 32,
      },
      removalPolicy: RemovalPolicy.RETAIN,
    });

    const imageSecret = new secretsmanager.Secret(this, "OnlyofficeImagePin", {
      secretName: CONFIG.onlyoffice.imageSecretName,
      description:
        "Euro Office image pin. Read by onlyoffice-image-apply. Not a credential.",
      secretStringValue: SecretValue.unsafePlainText(
        JSON.stringify({ onlyoffice: CONFIG.onlyoffice.image }),
      ),
      removalPolicy: RemovalPolicy.RETAIN,
    });

    const imageApply = fs.readFileSync(
      path.join(__dirname, "../onlyoffice/image-apply.sh"),
      "utf8",
    );
    const launchScript = [
      ["__ONLYOFFICE_IMAGE_APPLY_SCRIPT__", imageApply.replace(/\s+$/, "")],
      [
        "__ONLYOFFICE_IMAGE_APPLY_PYTHON__",
        fs
          .readFileSync(
            path.join(__dirname, "../onlyoffice/image_apply.py"),
            "utf8",
          )
          .trimEnd(),
      ],
      [
        "__ONLYOFFICE_RUNTIME_APPLY_SCRIPT__",
        fs
          .readFileSync(
            path.join(__dirname, "../onlyoffice/runtime-apply.sh"),
            "utf8",
          )
          .trimEnd(),
      ],
      ["__DOMAIN__", CONFIG.onlyoffice.domainName],
      ["__ONLYOFFICE_IMAGE__", CONFIG.onlyoffice.image],
      ["__RUNTIME_SECRET_ID__", CONFIG.onlyoffice.runtimeSecretName],
      ["__IMAGE_SECRET_ID__", CONFIG.onlyoffice.imageSecretName],
      ["__AWS_REGION__", CONFIG.region],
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
        path.join(__dirname, "../onlyoffice/user-data.sh"),
        "utf8",
      ),
    );
    const registerOnBoot = ssmRegisterOuterLines(
      CONFIG.onlyoffice.instanceName,
    );
    const bootstrap = gzipBashForLightsail(
      launchScript.endsWith("\n") ? launchScript : `${launchScript}\n`,
      "/tmp/onlyoffice-user-data.sh",
    );
    const userData = [
      "cat > /root/onlyoffice-launch.sh <<'ONLYOFFICE_LAUNCH_EOF'\n",
      bootstrap,
      `printf '%s' '${"A".repeat(20)}' > /etc/onlyoffice/reader-access-key-id\n`,
      `printf '%s' '${"B".repeat(40)}' > /etc/onlyoffice/reader-secret-access-key\n`,
      "chmod 600 /etc/onlyoffice/reader-access-key-id /etc/onlyoffice/reader-secret-access-key\n",
      "systemctl start onlyoffice-apply.service || true\n",
      "systemctl start onlyoffice-apply.timer\n",
      "systemctl start onlyoffice-image-apply.service || true\n",
      "systemctl start onlyoffice-image-apply.timer\n",
      `${registerOnBoot}\n`,
      "ONLYOFFICE_LAUNCH_EOF\n",
      "chmod 700 /root/onlyoffice-launch.sh\n",
      "bash /root/onlyoffice-launch.sh\n",
      "rc=$?\n",
      "shred -u /root/onlyoffice-launch.sh\n",
      "rm -f /tmp/onlyoffice-user-data.sh\n",
      "exit $rc\n",
    ].join("");
    assertSsmUserData("onlyoffice", userData, CONFIG.onlyoffice.instanceName);
    assertLightsailUserDataFits("onlyoffice", userData);

    const ports = cloudflareProxiedInstancePorts();

    // small_3_0 is 2 vCPU, 2 GB RAM, 60 GB SSD, $12/month.
    const instance = new lightsail.CfnInstance(this, "Instance", {
      instanceName: CONFIG.onlyoffice.instanceName,
      blueprintId: CONFIG.onlyoffice.blueprintId,
      bundleId: CONFIG.onlyoffice.bundleId,
      availabilityZone: CONFIG.onlyoffice.availabilityZone,
      addOns: [
        {
          addOnType: "AutoSnapshot",
          status: "Enabled",
          autoSnapshotAddOnRequest: { snapshotTimeOfDay: "08:00" },
        },
      ],
      networking: { ports },
      userData: Fn.join("", [
        "cat > /root/onlyoffice-launch.sh <<'ONLYOFFICE_LAUNCH_EOF'\n",
        bootstrap,
        Fn.sub(
          [
            "printf '%s' '${ReaderAccessKeyId}' > /etc/onlyoffice/reader-access-key-id",
            "printf '%s' '${ReaderSecretAccessKey}' > /etc/onlyoffice/reader-secret-access-key",
            "chmod 600 /etc/onlyoffice/reader-access-key-id /etc/onlyoffice/reader-secret-access-key",
            "systemctl start onlyoffice-apply.service || true",
            "systemctl start onlyoffice-apply.timer",
            "systemctl start onlyoffice-image-apply.service || true",
            "systemctl start onlyoffice-image-apply.timer",
            registerOnBoot,
            "",
          ].join("\n"),
          {
            ReaderAccessKeyId: accessKey.ref,
            ReaderSecretAccessKey: accessKey.attrSecretAccessKey,
          },
        ),
        "ONLYOFFICE_LAUNCH_EOF\n",
        "chmod 700 /root/onlyoffice-launch.sh\n",
        "bash /root/onlyoffice-launch.sh\n",
        "rc=$?\n",
        "shred -u /root/onlyoffice-launch.sh\n",
        "rm -f /tmp/onlyoffice-user-data.sh\n",
        "exit $rc\n",
      ]),
    });
    instance.applyRemovalPolicy(RemovalPolicy.RETAIN);
    enforceInstancePublicPorts(instance, ports);
    instance.node.addDependency(runtimeSecret);
    instance.node.addDependency(imageSecret);

    const staticIp = new lightsail.CfnStaticIp(this, "StaticIp", {
      staticIpName: CONFIG.onlyoffice.staticIpName,
      attachedTo: instance.ref,
    });
    staticIp.applyRemovalPolicy(RemovalPolicy.RETAIN);

    new CfnOutput(this, "InstanceName", {
      value: CONFIG.onlyoffice.instanceName,
    });
    new CfnOutput(this, "StaticIpAddress", {
      value: staticIp.attrIpAddress,
      description:
        "Cloudflare proxied A record target for office.thonbecker.biz. The Lightsail firewall accepts 80 and 443 only from Cloudflare.",
    });
    new CfnOutput(this, "StaticIpName", {
      value: CONFIG.onlyoffice.staticIpName,
    });
    new CfnOutput(this, "DomainName", {
      value: CONFIG.onlyoffice.domainName,
    });
    new CfnOutput(this, "RuntimeSecretName", {
      value: runtimeSecret.secretName,
    });
    new CfnOutput(this, "Image", {
      value: CONFIG.onlyoffice.image,
    });
    new CfnOutput(this, "SshUserName", {
      value: instance.attrUserName,
    });
  }
}
