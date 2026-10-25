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
  browserSshOnlyInstancePorts,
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
 * Home Assistant Container on a Lightsail instance, reached only through a
 * remotely managed Cloudflare Tunnel.
 *
 * There is no static IP and no public HTTP port. SSH is the Lightsail
 * browser client. The container uses host networking and listens on
 * localhost. cloudflared on the host stays stopped until
 * `homeassistant/cloudflare-tunnel` holds a real token. Creating that
 * tunnel does not change DNS.
 *
 * User data runs only on first boot. A later user-data change does not
 * re-run and does not replace the instance. The image pin is
 * `homeassistant/images`. The apply timer reads it. The same timer runs
 * `homeassistant-http-proxy.py`, which removes a top-level http block
 * from configuration.yaml and writes the reverse-proxy settings into
 * the stable `.storage/http` slot. Home Assistant 2026.10 ignores that
 * YAML block and 2027.2.0 will stop loading it. The host that is already
 * running does not pick that up from user data. Paste
 * `.infrastructure/homeassistant/ensure-http-proxy.sh` once.
 * Lightsail caps user data at 16 KB, so the bash script is gzip-encoded.
 */
export class HomeassistantStack extends Stack {
  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props);

    const reader = new iam.User(this, "InstanceReader", {
      userName: CONFIG.homeassistant.readerUserName,
    });
    reader.addToPolicy(
      new iam.PolicyStatement({
        sid: "ReadHomeassistantTunnel",
        actions: ["secretsmanager:GetSecretValue"],
        resources: [
          `arn:aws:secretsmanager:${CONFIG.region}:${CONFIG.account}:secret:${CONFIG.homeassistant.tunnelSecretName}-*`,
        ],
      }),
    );
    reader.addToPolicy(
      new iam.PolicyStatement({
        sid: "ReadHomeassistantImage",
        actions: ["secretsmanager:GetSecretValue"],
        resources: [
          `arn:aws:secretsmanager:${CONFIG.region}:${CONFIG.account}:secret:${CONFIG.homeassistant.imageSecretName}-*`,
        ],
      }),
    );
    for (const statement of ssmInstanceReaderStatements(
      CONFIG.homeassistant.instanceName,
    )) {
      reader.addToPolicy(statement);
    }
    reader.applyRemovalPolicy(RemovalPolicy.RETAIN);

    const accessKey = new iam.CfnAccessKey(this, "InstanceReaderAccessKey", {
      userName: reader.userName,
    });
    accessKey.applyRemovalPolicy(RemovalPolicy.RETAIN);

    // Applied only when the secret is created. create_tunnel.py fills
    // `token`. Do not change this template after that: a new secret version
    // would replace the live token.
    const tunnelSecret = new secretsmanager.Secret(this, "CloudflareTunnel", {
      secretName: CONFIG.homeassistant.tunnelSecretName,
      description:
        "Remotely managed Cloudflare Tunnel token for Home Assistant. Read by cloudflared on the instance. Not stored in git.",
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

    // Placeholder for a long-lived Home Assistant access token. The instance
    // does not read it. Bots are not wired in this stack.
    const botTokenSecret = new secretsmanager.Secret(this, "BotToken", {
      secretName: CONFIG.homeassistant.botTokenSecretName,
      description:
        "Long-lived Home Assistant access token for later bots. Placeholder until created in the UI. The instance cannot read it.",
      generateSecretString: {
        secretStringTemplate: JSON.stringify({
          token: "REPLACE_ME",
        }),
        generateStringKey: "generatedUnused",
        excludePunctuation: true,
        passwordLength: 32,
      },
      removalPolicy: RemovalPolicy.RETAIN,
    });

    // Image pin is not a credential. Updating it does not replace the instance.
    const imageSecret = new secretsmanager.Secret(this, "ImagePin", {
      secretName: CONFIG.homeassistant.imageSecretName,
      description:
        "Home Assistant image pin. Read by homeassistant-apply. Not a credential.",
      secretStringValue: SecretValue.unsafePlainText(
        JSON.stringify({ homeassistant: CONFIG.homeassistant.image }),
      ),
      removalPolicy: RemovalPolicy.RETAIN,
    });

    const haConfig = fs
      .readFileSync(
        path.join(__dirname, "../homeassistant/configuration.yaml"),
        "utf8",
      )
      .replace(/\s+$/, "");
    const haHttpLine = haConfig
      .split("\n")
      .some(
        (line) => line.trim() === "http:" || line.trim().startsWith("http:#"),
      );
    if (
      haHttpLine ||
      haConfig.includes("use_x_forwarded_for:") ||
      haConfig.includes("trusted_proxies:") ||
      !haConfig.includes("default_config:")
    ) {
      throw new Error(
        "homeassistant configuration.yaml must not contain an http block; proxy settings belong in .storage/http",
      );
    }
    const httpProxy = fs
      .readFileSync(
        path.join(__dirname, "../homeassistant/http_proxy.py"),
        "utf8",
      )
      .replace(/\s+$/, "");
    if (
      !httpProxy.includes("use_x_forwarded_for") ||
      !httpProxy.includes("172.17.0.0/16") ||
      !httpProxy.includes("::ffff:127.0.0.1") ||
      !httpProxy.includes("yaml_migration_done") ||
      !httpProxy.includes("def ensure_storage") ||
      !httpProxy.includes("def ensure_yaml") ||
      !httpProxy.includes("def patch_apply_script") ||
      !httpProxy.includes("/var/lib/homeassistant-http-yaml-cleared") ||
      !httpProxy.includes("127.0.0.1") ||
      !httpProxy.includes("::1") ||
      httpProxy.includes("HTTP_BLOCK") ||
      httpProxy.includes("\nHTTP_PROXY_PY_EOF\n")
    ) {
      throw new Error(
        "homeassistant-http-proxy.py must set the stable proxy list and must not seed an http block",
      );
    }
    const proxyPaste = fs.readFileSync(
      path.join(__dirname, "../homeassistant/ensure-http-proxy.sh"),
      "utf8",
    );
    if (
      !proxyPaste.includes(httpProxy) ||
      !proxyPaste.includes("docker stop") ||
      !proxyPaste.includes("/usr/local/sbin/homeassistant-apply") ||
      !proxyPaste.includes("homeassistant-http-proxy.py") ||
      !proxyPaste.includes("patch_apply_script") ||
      !proxyPaste.includes("/var/lib/homeassistant-http-yaml-cleared")
    ) {
      throw new Error(
        "ensure-http-proxy.sh must update the running apply timer and carry the proxy script",
      );
    }
    const applyScript = fs
      .readFileSync(path.join(__dirname, "../homeassistant/apply.sh"), "utf8")
      .replace(/\s+$/, "")
      .split("__HA_CONFIG__")
      .join(haConfig);
    const applyHttpLine = applyScript
      .split("\n")
      .some(
        (line) => line.trim() === "http:" || line.trim().startsWith("http:#"),
      );
    if (
      applyScript.includes("__HA_CONFIG__") ||
      applyHttpLine ||
      applyScript.includes("/var/lib/homeassistant-http-proxy.restarted") ||
      !applyScript.includes("default_config:") ||
      !applyScript.includes("homeassistant-http-proxy.py") ||
      !applyScript.includes("/var/lib/homeassistant-http-yaml-cleared") ||
      !applyScript.includes(CONFIG.homeassistant.imageSecretName)
    ) {
      throw new Error("homeassistant apply.sh did not receive its config");
    }

    const cloudflaredInstall = fs
      .readFileSync(
        path.join(__dirname, "../homeassistant/install-cloudflared.sh"),
        "utf8",
      )
      .replace(/\s+$/, "");
    if (
      !cloudflaredInstall.includes(CONFIG.homeassistant.tunnelSecretName) ||
      !cloudflaredInstall.includes(CONFIG.region) ||
      !cloudflaredInstall.includes("--no-autoupdate")
    ) {
      throw new Error(
        "install-cloudflared.sh must reference the tunnel secret, the region, and --no-autoupdate",
      );
    }

    const launchScript = [
      ["__HTTP_PROXY_PY__", httpProxy],
      ["__APPLY_SCRIPT__", applyScript],
      ["__CLOUDFLARED_SCRIPT__", cloudflaredInstall],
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
        path.join(__dirname, "../homeassistant/user-data.sh"),
        "utf8",
      ),
    );
    if (
      launchScript.includes("__APPLY_SCRIPT__") ||
      launchScript.includes("__HTTP_PROXY_PY__") ||
      launchScript.includes("__CLOUDFLARED_SCRIPT__") ||
      launchScript.includes("__OS_UPDATES_SCRIPT__") ||
      launchScript.includes("__HA_CONFIG__") ||
      !launchScript.includes("yaml_migration_done")
    ) {
      throw new Error("homeassistant user data still contains a placeholder");
    }
    const registerOnBoot = ssmRegisterOuterLines(
      CONFIG.homeassistant.instanceName,
    );
    const bootstrap = gzipBashForLightsail(
      launchScript.endsWith("\n") ? launchScript : `${launchScript}\n`,
      "/tmp/homeassistant-user-data.sh",
    );
    const userData = [
      "cat > /root/homeassistant-launch.sh <<'HOMEASSISTANT_LAUNCH_EOF'\n",
      bootstrap,
      `printf '%s' '${"A".repeat(20)}' > /etc/homeassistant/reader-access-key-id\n`,
      `printf '%s' '${"B".repeat(40)}' > /etc/homeassistant/reader-secret-access-key\n`,
      "chmod 600 /etc/homeassistant/reader-access-key-id /etc/homeassistant/reader-secret-access-key\n",
      "systemctl start homeassistant-apply.service || true\n",
      "systemctl start homeassistant-apply.timer\n",
      "systemctl start homeassistant-cloudflared-apply.service || true\n",
      "systemctl start homeassistant-cloudflared-apply.timer\n",
      `${registerOnBoot}\n`,
      "systemctl start homeassistant-ssm-register.timer\n",
      "HOMEASSISTANT_LAUNCH_EOF\n",
      "chmod 700 /root/homeassistant-launch.sh\n",
      "bash /root/homeassistant-launch.sh\n",
      "rc=$?\n",
      "shred -u /root/homeassistant-launch.sh\n",
      "rm -f /tmp/homeassistant-user-data.sh\n",
      "exit $rc\n",
    ].join("");
    assertSsmUserData(
      "homeassistant",
      userData,
      CONFIG.homeassistant.instanceName,
    );
    assertLightsailUserDataFits("homeassistant", userData);

    const createTunnel = fs.readFileSync(
      path.join(__dirname, "../homeassistant/create_tunnel.py"),
      "utf8",
    );
    for (const needle of [
      CONFIG.homeassistant.tunnelSecretName,
      CONFIG.homeassistant.domainName,
      `http://localhost:${CONFIG.homeassistant.httpPort}`,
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

    const ports = browserSshOnlyInstancePorts();
    if (ports.some((port) => port.fromPort !== 22 || port.toPort !== 22)) {
      throw new Error("homeassistant public ports must be SSH only");
    }

    // small_3_0 is 2 vCPU, 2 GB RAM, 60 GB SSD, $12/month. No static IP.
    const instance = new lightsail.CfnInstance(this, "Instance", {
      instanceName: CONFIG.homeassistant.instanceName,
      blueprintId: CONFIG.homeassistant.blueprintId,
      bundleId: CONFIG.homeassistant.bundleId,
      availabilityZone: CONFIG.homeassistant.availabilityZone,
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
        "cat > /root/homeassistant-launch.sh <<'HOMEASSISTANT_LAUNCH_EOF'\n",
        bootstrap,
        Fn.sub(
          [
            "printf '%s' '${ReaderAccessKeyId}' > /etc/homeassistant/reader-access-key-id",
            "printf '%s' '${ReaderSecretAccessKey}' > /etc/homeassistant/reader-secret-access-key",
            "chmod 600 /etc/homeassistant/reader-access-key-id /etc/homeassistant/reader-secret-access-key",
            "systemctl start homeassistant-apply.service || true",
            "systemctl start homeassistant-apply.timer",
            "systemctl start homeassistant-cloudflared-apply.service || true",
            "systemctl start homeassistant-cloudflared-apply.timer",
            registerOnBoot,
            "systemctl start homeassistant-ssm-register.timer",
            "",
          ].join("\n"),
          {
            ReaderAccessKeyId: accessKey.ref,
            ReaderSecretAccessKey: accessKey.attrSecretAccessKey,
          },
        ),
        "HOMEASSISTANT_LAUNCH_EOF\n",
        "chmod 700 /root/homeassistant-launch.sh\n",
        "bash /root/homeassistant-launch.sh\n",
        "rc=$?\n",
        "shred -u /root/homeassistant-launch.sh\n",
        "rm -f /tmp/homeassistant-user-data.sh\n",
        "exit $rc\n",
      ]),
    });
    instance.applyRemovalPolicy(RemovalPolicy.RETAIN);
    enforceInstancePublicPorts(instance, ports);
    instance.node.addDependency(tunnelSecret);
    instance.node.addDependency(imageSecret);
    instance.node.addDependency(botTokenSecret);

    new CfnOutput(this, "InstanceName", {
      value: CONFIG.homeassistant.instanceName,
    });
    new CfnOutput(this, "DomainName", {
      value: CONFIG.homeassistant.domainName,
      description:
        "Proxied CNAME to <tunnel-id>.cfargotunnel.com after the connector is up. DNS is not created here.",
    });
    new CfnOutput(this, "TunnelSecretName", {
      value: tunnelSecret.secretName,
    });
    new CfnOutput(this, "BotTokenSecretName", {
      value: botTokenSecret.secretName,
      description:
        "Placeholder. Put a long-lived access token here after onboarding. The instance cannot read it.",
    });
    new CfnOutput(this, "Image", {
      value: CONFIG.homeassistant.image,
    });
    new CfnOutput(this, "ConfigDirectory", {
      value: CONFIG.homeassistant.configDir,
      description:
        "Home Assistant config. Covered by the automatic snapshots at 08:00 UTC.",
    });
    new CfnOutput(this, "SshUserName", {
      value: instance.attrUserName,
    });
  }
}
