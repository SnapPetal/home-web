import * as fs from "fs";
import * as path from "path";
import { CfnOutput, Duration, RemovalPolicy, Stack } from "aws-cdk-lib";
import * as iam from "aws-cdk-lib/aws-iam";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as ssm from "aws-cdk-lib/aws-ssm";
import { CONFIG } from "./config";

const patchScriptPath = path.join(__dirname, "../ssm/weekly-security-patch.sh");

const TASK_LOGICAL_IDS: Record<string, string> = {
  homeassistant: "PatchTaskHomeassistant",
  onlyoffice: "PatchTaskOnlyoffice",
  vaultwarden: "PatchTaskVaultwarden",
  opencloud: "PatchTaskOpencloud",
  "personal-web": "PatchTaskPersonalWeb",
  mailcow: "PatchTaskMailcow",
};

const TARGET_LOGICAL_IDS: Record<string, string> = {
  homeassistant: "PatchTargetHomeassistant",
  onlyoffice: "PatchTargetOnlyoffice",
  vaultwarden: "PatchTargetVaultwarden",
  opencloud: "PatchTargetOpencloud",
  "personal-web": "PatchTargetPersonalWeb",
  mailcow: "PatchTargetMailcow",
};

/**
 * The patch script is embedded in the SSM document. Synth fails if it
 * drifts into a release upgrade or an unconditional reboot.
 */
function weeklyPatchScript(): string {
  const script = fs.readFileSync(patchScriptPath, "utf8");
  if (
    !script.includes('VERSION_ID:-}" != "24.04"') ||
    !script.includes('VERSION_CODENAME:-}" != "noble"')
  ) {
    throw new Error(
      "weekly-security-patch.sh must refuse every release except Ubuntu 24.04 LTS (noble)",
    );
  }
  if (
    script.includes("do-release-upgrade") ||
    script.includes("dist-upgrade") ||
    script.includes("full-upgrade") ||
    script.includes("26.04") ||
    script.includes("ubuntu_26")
  ) {
    throw new Error(
      "weekly-security-patch.sh must not upgrade the Ubuntu release",
    );
  }
  if (!script.includes("unattended-upgrade")) {
    throw new Error(
      "weekly-security-patch.sh must install updates with unattended-upgrade",
    );
  }
  if (
    !script.includes("/var/run/reboot-required") ||
    !script.includes("shutdown -r +1")
  ) {
    throw new Error(
      "weekly-security-patch.sh must reboot only when reboot-required is set",
    );
  }
  if (script.includes("ufw") || script.includes("iptables")) {
    throw new Error("weekly-security-patch.sh must not change the firewall");
  }
  if (
    script.includes("docker compose down") ||
    script.includes("docker stop")
  ) {
    throw new Error(
      "weekly-security-patch.sh must not stop containers before reboot",
    );
  }
  return script.endsWith("\n") ? script : `${script}\n`;
}

function assertWeeklyPatchConfig(): void {
  const patch = CONFIG.ssm.weeklyPatch;
  const hosts = new Set<string>(CONFIG.ssm.hosts);
  if (patch.order.length !== hosts.size) {
    throw new Error("weekly patch order must list each SSM host once");
  }
  const seen = new Set<string>();
  for (const host of patch.order) {
    if (!hosts.has(host) || seen.has(host)) {
      throw new Error(`weekly patch order has a bad host: ${host}`);
    }
    if (!TASK_LOGICAL_IDS[host] || !TARGET_LOGICAL_IDS[host]) {
      throw new Error(`weekly patch logical ID is missing for ${host}`);
    }
    seen.add(host);
  }
  if (patch.scheduleTimezone !== "America/Chicago") {
    throw new Error("weekly patch schedule must use America/Chicago");
  }
  if (!patch.schedule.startsWith("cron(") || !patch.schedule.includes("SUN")) {
    throw new Error("weekly patch schedule must be a Sunday cron");
  }
  if (patch.cutoffHours < 0 || patch.cutoffHours >= patch.durationHours) {
    throw new Error("maintenance window cutoff must be less than the duration");
  }
  if (patch.logRetentionDays < 1 || patch.logRetentionDays > 14) {
    throw new Error("patch log retention must be 1-14 days");
  }
}

/**
 * Sunday maintenance window on the tagged hybrid nodes.
 *
 * AWS-RunPatchBaseline's RebootIfNeeded reboots when any package was
 * installed, including a package that does not need a reboot. This window
 * runs unattended-upgrade instead, which follows the security pocket already
 * configured on the hosts, and schedules shutdown only when
 * /var/run/reboot-required exists.
 *
 * The window opens at 04:15 America/Chicago so it starts after the nightly
 * 02:30-04:00 unattended-upgrades slot. Tasks run in CONFIG order. A lower
 * priority starts only after the higher priority reaches a final state, and
 * the reboot itself is one minute later, so the hosts do not reboot together.
 *
 * Maintenance windows are free. Each run is one hybrid Run Command per host
 * ($0.002 since 2026-09-30). Logs go to S3 with SSE-S3 and a 14-day
 * lifecycle. There is no CloudWatch log group, no KMS key, and no
 * Session Manager.
 */
export function addWeeklyUbuntuPatch(stack: Stack): void {
  assertWeeklyPatchConfig();
  const patch = CONFIG.ssm.weeklyPatch;
  const script = weeklyPatchScript();

  const logs = new s3.Bucket(stack, "PatchLogBucket", {
    bucketName: patch.logBucketName,
    encryption: s3.BucketEncryption.S3_MANAGED,
    blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
    enforceSSL: true,
    versioned: false,
    objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
    lifecycleRules: [
      {
        id: "ExpireWeeklyPatchLogs",
        enabled: true,
        prefix: "weekly/",
        expiration: Duration.days(patch.logRetentionDays),
        abortIncompleteMultipartUploadAfter: Duration.days(1),
      },
    ],
    removalPolicy: RemovalPolicy.RETAIN,
  });

  const role = new iam.Role(stack, "PatchWindowRole", {
    roleName: patch.roleName,
    description:
      "Sunday Ubuntu 24.04 security patch window. Standard hybrid Run Command. No Session Manager.",
    assumedBy: new iam.ServicePrincipal("ssm.amazonaws.com"),
  });
  const documentArn = stack.formatArn({
    service: "ssm",
    resource: "document",
    resourceName: patch.documentName,
  });
  const managedInstanceArn = stack.formatArn({
    service: "ssm",
    resource: "managed-instance",
    resourceName: "*",
  });
  role.addToPolicy(
    new iam.PolicyStatement({
      sid: "SendPatchDocument",
      actions: ["ssm:SendCommand"],
      resources: [documentArn],
    }),
  );
  role.addToPolicy(
    new iam.PolicyStatement({
      sid: "SendPatchToTaggedHosts",
      actions: ["ssm:SendCommand"],
      resources: [managedInstanceArn],
      conditions: {
        StringEquals: {
          [`ssm:resourceTag/${CONFIG.ssm.nameTagKey}`]: [...patch.order],
          [`ssm:resourceTag/${CONFIG.ssm.markerTagKey}`]:
            CONFIG.ssm.markerTagValue,
        },
      },
    }),
  );
  // Command ids are not known when the window starts. These reads are how
  // the window records success and stops a task at the cutoff. They do not
  // include Session Manager or the advanced-tier setting.
  role.addToPolicy(
    new iam.PolicyStatement({
      sid: "TrackPatchCommands",
      actions: [
        "ssm:CancelCommand",
        "ssm:DescribeInstanceInformation",
        "ssm:GetCommandInvocation",
        "ssm:ListCommandInvocations",
        "ssm:ListCommands",
      ],
      resources: ["*"],
    }),
  );
  role.addToPolicy(
    new iam.PolicyStatement({
      sid: "WritePatchLogs",
      actions: [
        "s3:AbortMultipartUpload",
        "s3:GetObject",
        "s3:ListMultipartUploadParts",
        "s3:PutObject",
      ],
      resources: [logs.arnForObjects("weekly/*")],
    }),
  );
  role.addToPolicy(
    new iam.PolicyStatement({
      sid: "LocatePatchLogBucket",
      actions: ["s3:GetBucketLocation"],
      resources: [logs.bucketArn],
    }),
  );
  role.addToPolicy(
    new iam.PolicyStatement({
      sid: "PassThisRoleToSsm",
      actions: ["iam:PassRole"],
      resources: [role.roleArn],
      conditions: {
        StringEquals: {
          "iam:PassedToService": "ssm.amazonaws.com",
        },
      },
    }),
  );

  const document = new ssm.CfnDocument(stack, "WeeklyPatchDocument", {
    name: patch.documentName,
    documentType: "Command",
    documentFormat: "JSON",
    updateMethod: "NewVersion",
    content: {
      schemaVersion: "2.2",
      description:
        "Ubuntu 24.04 LTS security updates only. Reboot only if /var/run/reboot-required exists. Does not change the release.",
      mainSteps: [
        {
          action: "aws:runShellScript",
          name: "PatchUbuntu2404",
          inputs: {
            timeoutSeconds: patch.commandTimeoutSeconds,
            runCommand: [script],
          },
        },
      ],
    },
  });

  const window = new ssm.CfnMaintenanceWindow(stack, "WeeklyPatchWindow", {
    name: patch.windowName,
    description:
      "Sunday Ubuntu 24.04 security patch for the Lightsail hybrid nodes. One host at a time. No release upgrade.",
    allowUnassociatedTargets: false,
    schedule: patch.schedule,
    scheduleTimezone: patch.scheduleTimezone,
    duration: patch.durationHours,
    cutoff: patch.cutoffHours,
  });

  patch.order.forEach((host, index) => {
    const target = new ssm.CfnMaintenanceWindowTarget(
      stack,
      TARGET_LOGICAL_IDS[host],
      {
        windowId: window.ref,
        resourceType: "INSTANCE",
        name: host,
        description: `${host} hybrid node (Name and HomewebSsmHost)`,
        targets: [
          {
            key: `tag:${CONFIG.ssm.nameTagKey}`,
            values: [host],
          },
          {
            key: `tag:${CONFIG.ssm.markerTagKey}`,
            values: [CONFIG.ssm.markerTagValue],
          },
        ],
      },
    );
    target.addResourceDependency(window);

    const task = new ssm.CfnMaintenanceWindowTask(
      stack,
      TASK_LOGICAL_IDS[host],
      {
        windowId: window.ref,
        name: `patch-${host}`,
        description: `Security patch ${host}. Reboot only if required.`,
        priority: index + 1,
        maxConcurrency: "1",
        maxErrors: "1",
        taskType: "RUN_COMMAND",
        taskArn: patch.documentName,
        serviceRoleArn: role.roleArn,
        targets: [
          {
            key: "WindowTargetIds",
            values: [target.ref],
          },
        ],
        taskInvocationParameters: {
          maintenanceWindowRunCommandParameters: {
            timeoutSeconds: patch.commandTimeoutSeconds,
            comment: "Ubuntu 24.04 security only. Reboot only if required.",
            outputS3BucketName: logs.bucketName,
            outputS3KeyPrefix: `weekly/${host}`,
          },
        },
      },
    );
    // The document name and bucket name are plain strings, so CloudFormation
    // would not otherwise wait for those resources. The role's inline policy
    // is a child of the role; depend on the construct, not only the role ARN.
    task.addResourceDependency(document);
    task.addResourceDependency(target);
    task.node.addDependency(role);
    task.node.addDependency(logs);
  });

  new CfnOutput(stack, "PatchLogBucketName", {
    value: logs.bucketName,
    description:
      "Weekly patch stdout. Objects under weekly/ expire after 14 days. SSE-S3, no CloudWatch.",
  });
  new CfnOutput(stack, "WeeklyPatchDocumentName", {
    value: patch.documentName,
  });
  new CfnOutput(stack, "WeeklyPatchWindowId", {
    value: window.ref,
    description:
      "Sunday 04:15 America/Chicago. Hosts run in order, one at a time.",
  });
}
