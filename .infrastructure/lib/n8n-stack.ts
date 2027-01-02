import {
  CfnOutput,
  Duration,
  RemovalPolicy,
  SecretValue,
  Stack,
  StackProps,
} from "aws-cdk-lib";
import { Construct } from "constructs";
import * as fs from "fs";
import * as path from "path";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lightsail from "aws-cdk-lib/aws-lightsail";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";
import * as ssm from "aws-cdk-lib/aws-ssm";
import { CONFIG } from "./config";
import {
  browserSshOnlyInstancePorts,
  enforceInstancePublicPorts,
} from "./lightsail-public-ports";
import { buildLightsailLaunchUserData } from "./lightsail-user-data";
import { ssmInstanceReaderStatements } from "./ssm-hybrid";

const GITHUB_OIDC_PROVIDER_ARN = `arn:aws:iam::${CONFIG.account}:oidc-provider/token.actions.githubusercontent.com`;

function bedrockClaudeAndNovaInvokeResources(): string[] {
  return [
    `arn:aws:bedrock:${CONFIG.region}:${CONFIG.account}:inference-profile/us.anthropic.claude-*`,
    "arn:aws:bedrock:*::foundation-model/anthropic.claude-*",
    `arn:aws:bedrock:${CONFIG.region}:${CONFIG.account}:inference-profile/us.amazon.nova-*`,
    "arn:aws:bedrock:*::foundation-model/amazon.nova-*",
  ];
}

/**
 * Self-hosted n8n on a Lightsail instance, reached only through a remotely
 * managed Cloudflare Tunnel (`n8n.thonbecker.biz`).
 *
 * There is no static IP and no public HTTP port. SSH is the Lightsail browser
 * client only. SQLite stays on `/n8n-data` (covered by daily snapshots) so
 * n8n remains independent of `personal-database` and can still monitor and
 * open GitHub incidents if Postgres goes down.
 *
 * IAM credentials and OIDC roles are strictly separated by lane and blast radius:
 * - `n8n-instance`: reads only n8n's own Secrets Manager secrets and registers SSM.
 * - `n8n-ops-bedrock`: Amazon Bedrock invocation only for the Server Ops Diagnostics
 *   Agent in `server-monitor.json` (analyzes scrubbed host/container logs).
 * - `n8n-recovery`: deterministic Lightsail state read, reboot, container log read,
 *   and read-only SSM `Homeweb-CollectDiagnostics` (never attached to AI nodes).
 * - `n8n-triage-bedrock`: Amazon Bedrock invocation only for the Repo Work Triage
 *   and 1M PR Review agents in `github-issue-triage.json` and
 *   `pr-lifecycle-review.json` (all SnapPetal repos except `status`).
 * - `n8n-ses-privacy`: Amazon SES send-only identity scoped strictly to
 *   `privacy@thonbecker.biz` on `identity/thonbecker.biz` for the Data Broker
 *   Opt-Out workflows (`data-broker-optout-sender.json` and
 *   `data-broker-reply-watcher.json`).
 * - `GitHubActionsCodingAgentBedrock`: GitHub OIDC role for `.github/workflows/agent-code.yml`
 *   (Bedrock invoke only, PR branch write only).
 */
export class N8nStack extends Stack {
  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props);

    const reader = new iam.User(this, "InstanceReader", {
      userName: CONFIG.n8n.readerUserName,
    });
    reader.addToPolicy(
      new iam.PolicyStatement({
        sid: "ReadN8nTunnel",
        actions: ["secretsmanager:GetSecretValue"],
        resources: [
          `arn:aws:secretsmanager:${CONFIG.region}:${CONFIG.account}:secret:${CONFIG.n8n.tunnelSecretName}-*`,
        ],
      }),
    );
    reader.addToPolicy(
      new iam.PolicyStatement({
        sid: "ReadN8nImage",
        actions: ["secretsmanager:GetSecretValue"],
        resources: [
          `arn:aws:secretsmanager:${CONFIG.region}:${CONFIG.account}:secret:${CONFIG.n8n.imageSecretName}-*`,
        ],
      }),
    );
    reader.addToPolicy(
      new iam.PolicyStatement({
        sid: "ReadN8nRuntime",
        actions: ["secretsmanager:GetSecretValue"],
        resources: [
          `arn:aws:secretsmanager:${CONFIG.region}:${CONFIG.account}:secret:${CONFIG.n8n.runtimeSecretName}-*`,
        ],
      }),
    );
    for (const statement of ssmInstanceReaderStatements(
      CONFIG.n8n.instanceName,
    )) {
      reader.addToPolicy(statement);
    }
    reader.applyRemovalPolicy(RemovalPolicy.RETAIN);

    const accessKey = new iam.CfnAccessKey(this, "InstanceReaderAccessKey", {
      userName: reader.userName,
    });
    accessKey.applyRemovalPolicy(RemovalPolicy.RETAIN);

    // Applied only when the secret is created. create_tunnel.py fills `token`.
    // Do not change this template after that: a new secret version would
    // replace the live token.
    const tunnelSecret = new secretsmanager.Secret(this, "CloudflareTunnel", {
      secretName: CONFIG.n8n.tunnelSecretName,
      description:
        "Remotely managed Cloudflare Tunnel token for n8n. Read by cloudflared on the instance. Not stored in git.",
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

    // Holds the persistent N8N_ENCRYPTION_KEY used to encrypt credentials in
    // SQLite. Do not change this template after creation: regenerating the key
    // breaks decryption of every stored n8n credential.
    const runtimeSecret = new secretsmanager.Secret(this, "RuntimeSecret", {
      secretName: CONFIG.n8n.runtimeSecretName,
      description:
        "Persistent n8n runtime encryption key. Do not regenerate after first boot.",
      generateSecretString: {
        secretStringTemplate: JSON.stringify({ service: "n8n" }),
        generateStringKey: "encryptionKey",
        excludePunctuation: true,
        passwordLength: 48,
      },
      removalPolicy: RemovalPolicy.RETAIN,
    });

    // Image pin is not a credential. Updating it does not replace the instance.
    const imageSecret = new secretsmanager.Secret(this, "ImagePin", {
      secretName: CONFIG.n8n.imageSecretName,
      description: "n8n image pin. Read by n8n-apply. Not a credential.",
      secretStringValue: SecretValue.unsafePlainText(
        JSON.stringify({ n8n: CONFIG.n8n.image }),
      ),
      removalPolicy: RemovalPolicy.RETAIN,
    });

    // Dedicated Bedrock-only IAM user for the Repo Work Triage Agent
    // (github-issue-triage.json, all SnapPetal repos except status).
    const triageBedrockUser = new iam.User(this, "TriageBedrockUser", {
      userName: CONFIG.n8n.triageBedrockUserName,
    });
    triageBedrockUser.addToPolicy(
      new iam.PolicyStatement({
        sid: "InvokeBedrockModelsForWorkTriage",
        actions: [
          "bedrock:InvokeModel",
          "bedrock:InvokeModelWithResponseStream",
        ],
        resources: bedrockClaudeAndNovaInvokeResources(),
      }),
    );
    triageBedrockUser.addToPolicy(
      new iam.PolicyStatement({
        sid: "ListBedrockModelsForWorkTriage",
        actions: [
          "bedrock:ListFoundationModels",
          "bedrock:GetFoundationModel",
          "bedrock:ListInferenceProfiles",
        ],
        resources: ["*"],
      }),
    );
    triageBedrockUser.applyRemovalPolicy(RemovalPolicy.RETAIN);

    const triageBedrockAccessKey = new iam.CfnAccessKey(
      this,
      "TriageBedrockUserKey",
      {
        userName: triageBedrockUser.userName,
      },
    );
    triageBedrockAccessKey.applyRemovalPolicy(RemovalPolicy.RETAIN);

    const triageBedrockCredentialsSecret = new secretsmanager.Secret(
      this,
      "TriageBedrockCredentialsSecret",
      {
        secretName: CONFIG.n8n.triageBedrockSecretName,
        description:
          "Scoped Amazon Bedrock IAM credentials for the Repo Work Triage Agent (github-issue-triage.json).",
        secretObjectValue: {
          service: SecretValue.unsafePlainText("n8n-triage-bedrock"),
          accessKeyId: SecretValue.resourceAttribute(
            triageBedrockAccessKey.ref,
          ),
          secretAccessKey: SecretValue.resourceAttribute(
            triageBedrockAccessKey.attrSecretAccessKey,
          ),
          region: SecretValue.unsafePlainText(CONFIG.region),
        },
        removalPolicy: RemovalPolicy.RETAIN,
      },
    );

    // Separate Bedrock-only IAM user for the Server Ops Diagnostics Agent
    // (server-monitor.json, SnapPetal/status outages & post-reboot log analysis).
    const opsBedrockUser = new iam.User(this, "OpsBedrockUser", {
      userName: CONFIG.n8n.opsBedrockUserName,
    });
    opsBedrockUser.addToPolicy(
      new iam.PolicyStatement({
        sid: "InvokeBedrockModelsForOpsDiagnostics",
        actions: [
          "bedrock:InvokeModel",
          "bedrock:InvokeModelWithResponseStream",
        ],
        resources: bedrockClaudeAndNovaInvokeResources(),
      }),
    );
    opsBedrockUser.addToPolicy(
      new iam.PolicyStatement({
        sid: "ListBedrockModelsForOpsDiagnostics",
        actions: [
          "bedrock:ListFoundationModels",
          "bedrock:GetFoundationModel",
          "bedrock:ListInferenceProfiles",
        ],
        resources: ["*"],
      }),
    );
    opsBedrockUser.applyRemovalPolicy(RemovalPolicy.RETAIN);

    const opsBedrockAccessKey = new iam.CfnAccessKey(
      this,
      "OpsBedrockUserKey",
      {
        userName: opsBedrockUser.userName,
      },
    );
    opsBedrockAccessKey.applyRemovalPolicy(RemovalPolicy.RETAIN);

    const opsBedrockCredentialsSecret = new secretsmanager.Secret(
      this,
      "OpsBedrockCredentialsSecret",
      {
        secretName: CONFIG.n8n.opsBedrockSecretName,
        description:
          "Scoped Amazon Bedrock IAM credentials for the Server Ops Diagnostics Agent (server-monitor.json).",
        secretObjectValue: {
          service: SecretValue.unsafePlainText("n8n-ops-bedrock"),
          accessKeyId: SecretValue.resourceAttribute(opsBedrockAccessKey.ref),
          secretAccessKey: SecretValue.resourceAttribute(
            opsBedrockAccessKey.attrSecretAccessKey,
          ),
          region: SecretValue.unsafePlainText(CONFIG.region),
        },
        removalPolicy: RemovalPolicy.RETAIN,
      },
    );

    // Read-only SSM Command document used by n8n-recovery when a VM stays down
    // after auto-reboot. No parameters are accepted so arbitrary commands cannot run.
    const diagnosticsScript = fs
      .readFileSync(
        path.join(__dirname, "../n8n/collect-diagnostics.sh"),
        "utf8",
      )
      .replace(/\s+$/, "");
    for (const forbidden of [
      "systemctl restart",
      "systemctl stop",
      "docker rm",
      "docker restart",
      "rm -rf",
      "secretsmanager",
      "/etc/n8n",
      "/vw-data",
    ]) {
      if (diagnosticsScript.includes(forbidden)) {
        throw new Error(
          `collect-diagnostics.sh must stay strictly read-only (found ${forbidden})`,
        );
      }
    }
    const diagnosticsDocument = new ssm.CfnDocument(
      this,
      "DiagnosticsDocument",
      {
        name: CONFIG.n8n.diagnosticsDocumentName,
        documentType: "Command",
        documentFormat: "JSON",
        updateMethod: "NewVersion",
        content: {
          schemaVersion: "2.2",
          description:
            "Read-only host diagnostics (disk, memory, service/container logs) for post-reboot incident escalation. No Session Manager.",
          mainSteps: [
            {
              action: "aws:runShellScript",
              name: "CollectDiagnostics",
              inputs: {
                timeoutSeconds: 60,
                runCommand: [diagnosticsScript],
              },
            },
          ],
        },
      },
    );
    const diagnosticsDocArn = this.formatArn({
      service: "ssm",
      resource: "document",
      resourceName: CONFIG.n8n.diagnosticsDocumentName,
    });
    const managedInstanceArn = this.formatArn({
      service: "ssm",
      resource: "managed-instance",
      resourceName: "*",
    });

    // Strictly separate recovery-only IAM user for deterministic Lightsail
    // health checks, reboots, and read-only post-reboot diagnostics.
    // Never attach to AI Agent nodes.
    const recoveryUser = new iam.User(this, "RecoveryUser", {
      userName: CONFIG.n8n.recoveryUserName,
    });
    recoveryUser.addToPolicy(
      new iam.PolicyStatement({
        sid: "ReadLightsailHealthAndContainerLogs",
        actions: [
          "lightsail:GetInstance",
          "lightsail:GetInstanceState",
          "lightsail:GetContainerServices",
          "lightsail:GetContainerLog",
          "lightsail:GetRelationalDatabase",
        ],
        resources: ["*"],
        conditions: {
          StringEquals: {
            "aws:RequestedRegion": CONFIG.region,
          },
        },
      }),
    );
    recoveryUser.addToPolicy(
      new iam.PolicyStatement({
        sid: "RebootLightsailInstances",
        actions: ["lightsail:RebootInstance", "lightsail:StartInstance"],
        resources: [
          `arn:aws:lightsail:${CONFIG.region}:${CONFIG.account}:Instance/*`,
        ],
        conditions: {
          StringEquals: {
            "aws:RequestedRegion": CONFIG.region,
          },
        },
      }),
    );
    recoveryUser.addToPolicy(
      new iam.PolicyStatement({
        sid: "SendReadOnlyDiagnosticsDocument",
        actions: ["ssm:SendCommand"],
        resources: [diagnosticsDocArn],
      }),
    );
    recoveryUser.addToPolicy(
      new iam.PolicyStatement({
        sid: "SendDiagnosticsToMonitoredVms",
        actions: ["ssm:SendCommand"],
        resources: [managedInstanceArn],
        conditions: {
          StringEquals: {
            [`ssm:resourceTag/${CONFIG.ssm.nameTagKey}`]: [
              ...CONFIG.n8n.monitoredVmInstances,
            ],
            [`ssm:resourceTag/${CONFIG.ssm.markerTagKey}`]:
              CONFIG.ssm.markerTagValue,
          },
        },
      }),
    );
    recoveryUser.addToPolicy(
      new iam.PolicyStatement({
        sid: "ReadDiagnosticsInvocation",
        actions: [
          "ssm:DescribeInstanceInformation",
          "ssm:GetCommandInvocation",
        ],
        resources: ["*"],
      }),
    );
    recoveryUser.addToPolicy(
      new iam.PolicyStatement({
        sid: "DenyDestructiveAndEscalationActions",
        effect: iam.Effect.DENY,
        actions: [
          "lightsail:Delete*",
          "lightsail:Release*",
          "lightsail:StopInstance",
          "lightsail:PutInstancePublicPorts",
          "lightsail:OpenInstancePublicPorts",
          "lightsail:CloseInstancePublicPorts",
          "ssm:StartSession",
          "ssm:ResumeSession",
          "ssm:TerminateSession",
          "ssm:UpdateServiceSetting",
          "ssm:CreateDocument",
          "ssm:UpdateDocument",
          "ssm:DeleteDocument",
          "iam:*",
          "secretsmanager:*",
          "bedrock:*",
        ],
        resources: ["*"],
      }),
    );
    recoveryUser.node.addDependency(diagnosticsDocument);
    recoveryUser.applyRemovalPolicy(RemovalPolicy.RETAIN);

    const recoveryAccessKey = new iam.CfnAccessKey(this, "RecoveryUserKey", {
      userName: recoveryUser.userName,
    });
    recoveryAccessKey.applyRemovalPolicy(RemovalPolicy.RETAIN);

    const recoveryCredentialsSecret = new secretsmanager.Secret(
      this,
      "RecoveryCredentialsSecret",
      {
        secretName: CONFIG.n8n.recoverySecretName,
        description:
          "Scoped Lightsail read/reboot IAM credentials for deterministic n8n recovery workflow only.",
        secretObjectValue: {
          service: SecretValue.unsafePlainText("n8n-recovery"),
          accessKeyId: SecretValue.resourceAttribute(recoveryAccessKey.ref),
          secretAccessKey: SecretValue.resourceAttribute(
            recoveryAccessKey.attrSecretAccessKey,
          ),
          region: SecretValue.unsafePlainText(CONFIG.region),
        },
        removalPolicy: RemovalPolicy.RETAIN,
      },
    );

    // Scoped SES-only IAM user for Data Broker Opt-Out workflows
    // (data-broker-optout-sender.json and data-broker-reply-watcher.json).
    // Restricted strictly to sending from `privacy@thonbecker.biz` on the
    // verified `thonbecker.biz` SES domain identity.
    const sesPrivacyUser = new iam.User(this, "SesPrivacyUser", {
      userName: CONFIG.n8n.sesPrivacyUserName,
    });
    sesPrivacyUser.addToPolicy(
      new iam.PolicyStatement({
        sid: "SendPrivacyOptOutEmailsViaSes",
        actions: ["ses:SendEmail", "ses:SendRawEmail"],
        resources: [
          `arn:aws:ses:${CONFIG.region}:${CONFIG.account}:identity/${CONFIG.personalSite.apexDomainName}`,
        ],
        conditions: {
          StringEquals: {
            "ses:FromAddress": CONFIG.n8n.sesPrivacyFromAddress,
          },
        },
      }),
    );
    sesPrivacyUser.applyRemovalPolicy(RemovalPolicy.RETAIN);

    const sesPrivacyAccessKey = new iam.CfnAccessKey(
      this,
      "SesPrivacyUserKey",
      {
        userName: sesPrivacyUser.userName,
      },
    );
    sesPrivacyAccessKey.applyRemovalPolicy(RemovalPolicy.RETAIN);

    const sesPrivacyCredentialsSecret = new secretsmanager.Secret(
      this,
      "SesPrivacyCredentialsSecret",
      {
        secretName: CONFIG.n8n.sesPrivacySecretName,
        description:
          "Scoped Amazon SES send-only IAM credentials for n8n Data Broker Opt-Out workflows (privacy@thonbecker.biz only).",
        secretObjectValue: {
          service: SecretValue.unsafePlainText("n8n-ses-privacy"),
          accessKeyId: SecretValue.resourceAttribute(sesPrivacyAccessKey.ref),
          secretAccessKey: SecretValue.resourceAttribute(
            sesPrivacyAccessKey.attrSecretAccessKey,
          ),
          region: SecretValue.unsafePlainText(CONFIG.region),
          fromAddress: SecretValue.unsafePlainText(
            CONFIG.n8n.sesPrivacyFromAddress,
          ),
        },
        removalPolicy: RemovalPolicy.RETAIN,
      },
    );

    // GitHub OIDC role for `.github/workflows/agent-code.yml` across SnapPetal
    // repositories (excluding SnapPetal/status). Bedrock invocation only; no
    // deploy, Lightsail, SSM, or Secrets Manager access.
    const codingAgentRole = new iam.Role(this, "CodingAgentBedrockRole", {
      roleName: CONFIG.n8n.codingAgentRoleName,
      description:
        "GitHub Actions OIDC role for agent-code.yml on Amazon Bedrock across SnapPetal repos except status (invoke-only, no deploy permissions).",
      maxSessionDuration: Duration.hours(1),
      assumedBy: new iam.FederatedPrincipal(
        GITHUB_OIDC_PROVIDER_ARN,
        {
          StringEquals: {
            "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
          },
          StringLike: {
            "token.actions.githubusercontent.com:sub": [
              "repo:SnapPetal@6395602/*:ref:refs/heads/main",
              "repo:SnapPetal@6395602/*:environment:*",
              "repo:SnapPetal/*:ref:refs/heads/main",
              "repo:SnapPetal/*:environment:*",
            ],
          },
          StringNotLike: {
            "token.actions.githubusercontent.com:sub": [
              "repo:SnapPetal@6395602/status@*:*",
              "repo:SnapPetal@6395602/status@1402575337:*",
              "repo:SnapPetal/status:*",
            ],
          },
        },
        "sts:AssumeRoleWithWebIdentity",
      ),
    });
    codingAgentRole.addToPolicy(
      new iam.PolicyStatement({
        sid: "InvokeBedrockClaudeModels",
        actions: [
          "bedrock:InvokeModel",
          "bedrock:InvokeModelWithResponseStream",
        ],
        resources: [
          `arn:aws:bedrock:${CONFIG.region}:${CONFIG.account}:inference-profile/us.anthropic.claude-*`,
          "arn:aws:bedrock:*::foundation-model/anthropic.claude-*",
        ],
      }),
    );
    codingAgentRole.applyRemovalPolicy(RemovalPolicy.RETAIN);

    const applyScript = fs
      .readFileSync(path.join(__dirname, "../n8n/apply.sh"), "utf8")
      .replace(/\s+$/, "");
    if (
      !applyScript.includes(CONFIG.n8n.imageSecretName) ||
      !applyScript.includes(CONFIG.n8n.runtimeSecretName) ||
      !applyScript.includes("127.0.0.1:5678:5678") ||
      !applyScript.includes("N8N_ENCRYPTION_KEY=") ||
      !applyScript.includes("DB_TYPE=sqlite")
    ) {
      throw new Error(
        "n8n apply.sh is missing required localhost/SQLite config",
      );
    }

    const cloudflaredInstall = fs
      .readFileSync(
        path.join(__dirname, "../n8n/install-cloudflared.sh"),
        "utf8",
      )
      .replace(/\s+$/, "");
    if (
      !cloudflaredInstall.includes(CONFIG.n8n.tunnelSecretName) ||
      !cloudflaredInstall.includes(CONFIG.region) ||
      !cloudflaredInstall.includes("--no-autoupdate") ||
      !cloudflaredInstall.includes(
        `cloudflared_version=${CONFIG.cloudflaredVersion}`,
      )
    ) {
      throw new Error(
        `n8n install-cloudflared.sh must reference the tunnel secret, region, --no-autoupdate, and cloudflared_version=${CONFIG.cloudflaredVersion}`,
      );
    }

    const launchScript = [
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
      fs.readFileSync(path.join(__dirname, "../n8n/user-data.sh"), "utf8"),
    );
    if (
      launchScript.includes("__APPLY_SCRIPT__") ||
      launchScript.includes("__CLOUDFLARED_SCRIPT__") ||
      launchScript.includes("__OS_UPDATES_SCRIPT__") ||
      !/bash -s -- (03:[0-5][0-9]|04:00) [0-2][0-9]:[0-5][0-9] [0-2][0-9]:[0-5][0-9] <<'OS_UPDATES_EOF'/.test(
        launchScript,
      )
    ) {
      throw new Error(
        "n8n user data has unresolved placeholders or an invalid reboot time (must be 03:00-04:00)",
      );
    }

    const userData = buildLightsailLaunchUserData({
      label: "n8n",
      instanceName: CONFIG.n8n.instanceName,
      launchScript,
      decodedPath: "/tmp/n8n-user-data.sh",
      wrapperPath: "/root/n8n-launch.sh",
      heredocDelimiter: "N8N_LAUNCH_EOF",
      keyDir: "/etc/n8n",
      accessKey,
      postKeyCommands: [
        "systemctl start n8n-cloudflared-apply.service || true",
        "systemctl start n8n-cloudflared-apply.timer",
        "systemctl start n8n-apply.service || true",
        "systemctl start n8n-apply.timer",
      ],
      postSsmCommands: ["systemctl start n8n-ssm-register.timer"],
    });

    const createTunnel = fs.readFileSync(
      path.join(__dirname, "../n8n/create_tunnel.py"),
      "utf8",
    );
    for (const needle of [
      CONFIG.n8n.tunnelSecretName,
      CONFIG.n8n.domainName,
      `http://localhost:${CONFIG.n8n.httpPort}`,
      CONFIG.region,
      '"config_src": "cloudflare"',
    ]) {
      if (!createTunnel.includes(needle)) {
        throw new Error(`n8n create_tunnel.py must include ${needle}`);
      }
    }
    if (createTunnel.includes("dns_records")) {
      throw new Error(
        "n8n create_tunnel.py must not call the Cloudflare DNS API",
      );
    }

    const ports = browserSshOnlyInstancePorts();
    if (ports.some((port) => port.fromPort !== 22 || port.toPort !== 22)) {
      throw new Error("n8n public ports must be SSH only");
    }

    // small_3_0 is 2 vCPU, 2 GB RAM, 60 GB SSD, $12/month. No static IP.
    const instance = new lightsail.CfnInstance(this, "Instance", {
      instanceName: CONFIG.n8n.instanceName,
      blueprintId: CONFIG.n8n.blueprintId,
      bundleId: CONFIG.n8n.bundleId,
      availabilityZone: CONFIG.n8n.availabilityZone,
      addOns: [
        {
          addOnType: "AutoSnapshot",
          status: "Enabled",
          autoSnapshotAddOnRequest: { snapshotTimeOfDay: "08:00" },
        },
      ],
      networking: { ports },
      userData,
    });
    instance.applyRemovalPolicy(RemovalPolicy.RETAIN);
    enforceInstancePublicPorts(instance, ports);
    instance.node.addDependency(tunnelSecret);
    instance.node.addDependency(runtimeSecret);
    instance.node.addDependency(imageSecret);

    new CfnOutput(this, "InstanceName", {
      value: CONFIG.n8n.instanceName,
    });
    new CfnOutput(this, "DomainName", {
      value: CONFIG.n8n.domainName,
      description:
        "Proxied CNAME to <tunnel-id>.cfargotunnel.com after the connector is up. DNS is not created here.",
    });
    new CfnOutput(this, "TunnelSecretName", {
      value: tunnelSecret.secretName,
    });
    new CfnOutput(this, "RuntimeSecretName", {
      value: runtimeSecret.secretName,
    });
    new CfnOutput(this, "TriageBedrockCredentialsSecretName", {
      value: triageBedrockCredentialsSecret.secretName,
    });
    new CfnOutput(this, "OpsBedrockCredentialsSecretName", {
      value: opsBedrockCredentialsSecret.secretName,
    });
    new CfnOutput(this, "RecoveryCredentialsSecretName", {
      value: recoveryCredentialsSecret.secretName,
    });
    new CfnOutput(this, "SesPrivacyCredentialsSecretName", {
      value: sesPrivacyCredentialsSecret.secretName,
    });
    new CfnOutput(this, "DiagnosticsDocumentName", {
      value: CONFIG.n8n.diagnosticsDocumentName,
    });
    new CfnOutput(this, "CodingAgentRoleArn", {
      value: codingAgentRole.roleArn,
    });
    new CfnOutput(this, "Image", {
      value: CONFIG.n8n.image,
    });
    new CfnOutput(this, "DataDirectory", {
      value: CONFIG.n8n.dataDir,
      description:
        "n8n SQLite and workflow state. Covered by automatic snapshots at 08:00 UTC.",
    });
    new CfnOutput(this, "SshUserName", {
      value: instance.attrUserName,
    });
  }
}
