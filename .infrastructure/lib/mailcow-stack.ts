import {
  Fn,
  RemovalPolicy,
  Stack,
  StackProps,
  CfnOutput,
  CustomResource,
  Duration,
} from "aws-cdk-lib";
import { Construct } from "constructs";
import * as fs from "fs";
import * as path from "path";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as nodejs from "aws-cdk-lib/aws-lambda-nodejs";
import * as lightsail from "aws-cdk-lib/aws-lightsail";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";
import * as ses from "aws-cdk-lib/aws-ses";
import * as cr from "aws-cdk-lib/custom-resources";
import { CONFIG } from "./config";
import {
  assertLightsailUserDataFits,
  gzipBashForLightsail,
} from "./lightsail-user-data";

/**
 * mailcow-dockerized on its own Lightsail instance. This stack does not change
 * Nextcloud, and it does not publish DNS records.
 *
 * Inbound mail is delivered to this host. Every outbound message is forced
 * through Amazon SES. Mailbox passwords and the SES SMTP password are
 * generated into Secrets Manager. They are not in git.
 *
 * User data runs only on first boot. Let's Encrypt on the instance obtains
 * the certificate after the DNS-only A record exists.
 */
export class MailcowStack extends Stack {
  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props);

    // Domain identity thonbecker.biz. This does not import, replace, or
    // delete the existing SES identity mail.thonbecker.biz.
    const identity = new ses.EmailIdentity(this, "DomainIdentity", {
      identity: ses.Identity.domain(CONFIG.mailcow.domainName),
      mailFromDomain: CONFIG.mailcow.mailFromDomain,
    });
    identity.applyRemovalPolicy(RemovalPolicy.RETAIN);

    const sesUser = new iam.User(this, "SesSmtpUser", {
      userName: CONFIG.mailcow.sesUserName,
    });
    sesUser.addToPolicy(
      new iam.PolicyStatement({
        sid: "SendRawEmailFromDomain",
        actions: ["ses:SendRawEmail"],
        resources: [identity.emailIdentityArn],
      }),
    );
    sesUser.applyRemovalPolicy(RemovalPolicy.RETAIN);

    const sesAccessKey = new iam.CfnAccessKey(this, "SesSmtpAccessKey", {
      userName: sesUser.userName,
    });
    sesAccessKey.applyRemovalPolicy(RemovalPolicy.RETAIN);

    const runtimeSecret = new secretsmanager.Secret(this, "MailcowRuntime", {
      secretName: CONFIG.mailcow.runtimeSecretName,
      description:
        "mailcow mailbox passwords, database passwords, and SES SMTP credentials. A custom resource fills this on create. Not stored in git.",
      generateSecretString: {
        secretStringTemplate: JSON.stringify({
          adminPassword: "REPLACE_ME",
          apiKey: "REPLACE_ME",
          thonPassword: "REPLACE_ME",
          wendyPassword: "REPLACE_ME",
          dbPass: "REPLACE_ME",
          dbRoot: "REPLACE_ME",
          redisPass: "REPLACE_ME",
          sogoKey: "REPLACE_ME",
          sesHost: CONFIG.mailcow.sesSmtpHost,
          sesPort: "587",
          sesUsername: "REPLACE_ME",
          sesPassword: "REPLACE_ME",
        }),
        generateStringKey: "generatedUnused",
        excludePunctuation: true,
        passwordLength: 32,
      },
      removalPolicy: RemovalPolicy.RETAIN,
    });

    const filler = new nodejs.NodejsFunction(this, "RuntimeFiller", {
      entry: path.join(__dirname, "../functions/mailcow-runtime/index.ts"),
      handler: "handler",
      runtime: lambda.Runtime.NODEJS_24_X,
      architecture: lambda.Architecture.X86_64,
      bundling: {
        forceDockerBundling: true,
        esbuildVersion: "0.28",
        // Node.js 24 Lambda does not include the AWS SDK.
        bundleAwsSDK: true,
      },
      timeout: Duration.seconds(60),
      description:
        "Generate mailcow passwords once and store the derived SES SMTP password.",
    });
    filler.addToRolePolicy(
      new iam.PolicyStatement({
        sid: "FillMailcowRuntime",
        actions: [
          "secretsmanager:GetSecretValue",
          "secretsmanager:PutSecretValue",
        ],
        resources: [runtimeSecret.secretArn],
      }),
    );

    const provider = new cr.Provider(this, "RuntimeFillerProvider", {
      onEventHandler: filler,
    });
    // The IAM secret key is a CloudFormation dynamic reference. The Lambda
    // writes the derived SMTP password into Secrets Manager and does not
    // return it. The template does not contain the password.
    const fillRuntime = new CustomResource(this, "RuntimeFill", {
      serviceToken: provider.serviceToken,
      properties: {
        // Complete ARN, including the Secrets Manager suffix.
        SecretId: runtimeSecret.secretArn,
        AccessKeyId: sesAccessKey.ref,
        SecretAccessKey: sesAccessKey.attrSecretAccessKey,
        Region: CONFIG.region,
        Host: CONFIG.mailcow.sesSmtpHost,
        Port: "587",
      },
    });
    fillRuntime.node.addDependency(runtimeSecret);

    const reader = new iam.User(this, "InstanceReader", {
      userName: CONFIG.mailcow.readerUserName,
    });
    reader.addToPolicy(
      new iam.PolicyStatement({
        sid: "ReadMailcowRuntime",
        actions: ["secretsmanager:GetSecretValue"],
        resources: [
          `arn:aws:secretsmanager:${CONFIG.region}:${CONFIG.account}:secret:${CONFIG.mailcow.runtimeSecretName}-*`,
        ],
      }),
    );
    reader.applyRemovalPolicy(RemovalPolicy.RETAIN);

    const accessKey = new iam.CfnAccessKey(this, "InstanceReaderAccessKey", {
      userName: reader.userName,
    });
    accessKey.applyRemovalPolicy(RemovalPolicy.RETAIN);

    const osUpdates = fs.readFileSync(
      path.join(
        __dirname,
        "../os-maintenance/configure-unattended-upgrades.sh",
      ),
      "utf8",
    );
    const launchScript = [
      ["__RUNTIME_SECRET_ID__", CONFIG.mailcow.runtimeSecretName],
      ["__AWS_REGION__", CONFIG.region],
      ["__MAIL_HOSTNAME__", CONFIG.mailcow.hostname],
      ["__MAIL_DOMAIN__", CONFIG.mailcow.domainName],
      ["__MAILCOW_GIT_REF__", CONFIG.mailcow.gitRef],
      ["__SES_SMTP_HOST__", CONFIG.mailcow.sesSmtpHost],
      ["__OS_UPDATES_SCRIPT__", osUpdates.replace(/\s+$/, "")],
    ].reduce(
      (script, [token, value]) => script.split(token).join(value),
      fs.readFileSync(path.join(__dirname, "../mailcow/user-data.sh"), "utf8"),
    );
    const bootstrap = gzipBashForLightsail(
      launchScript.endsWith("\n") ? launchScript : `${launchScript}\n`,
      "/tmp/mailcow-user-data.sh",
    );
    assertLightsailUserDataFits(
      "mailcow",
      [
        "cat > /root/mailcow-launch.sh <<'MAILCOW_LAUNCH_EOF'\n",
        bootstrap,
        `printf '%s' '${"A".repeat(20)}' > /etc/mailcow/reader-access-key-id\n`,
        `printf '%s' '${"B".repeat(40)}' > /etc/mailcow/reader-secret-access-key\n`,
        "chmod 600 /etc/mailcow/reader-access-key-id /etc/mailcow/reader-secret-access-key\n",
        "systemctl start mailcow-apply.service || true\n",
        "systemctl start mailcow-apply.timer\n",
        "MAILCOW_LAUNCH_EOF\n",
        "chmod 700 /root/mailcow-launch.sh\n",
        "bash /root/mailcow-launch.sh\n",
        "rc=$?\n",
        "shred -u /root/mailcow-launch.sh\n",
        "rm -f /tmp/mailcow-user-data.sh\n",
        "exit $rc\n",
      ].join(""),
    );

    const publicPort = (port: number): lightsail.CfnInstance.PortProperty => ({
      fromPort: port,
      toPort: port,
      protocol: "tcp",
      cidrs: ["0.0.0.0/0"],
      ipv6Cidrs: ["::/0"],
    });

    // large_3_0 is 2 vCPU, 8 GB RAM, 160 GB SSD, $44/month.
    // mailcow with ClamAV wants at least 6 GB.
    const instance = new lightsail.CfnInstance(this, "Instance", {
      instanceName: CONFIG.mailcow.instanceName,
      blueprintId: CONFIG.mailcow.blueprintId,
      bundleId: CONFIG.mailcow.bundleId,
      availabilityZone: CONFIG.mailcow.availabilityZone,
      addOns: [
        {
          addOnType: "AutoSnapshot",
          status: "Enabled",
          autoSnapshotAddOnRequest: { snapshotTimeOfDay: "08:00" },
        },
      ],
      networking: {
        ports: [
          publicPort(25),
          publicPort(465),
          publicPort(587),
          publicPort(143),
          publicPort(993),
          publicPort(4190),
          publicPort(80),
          publicPort(443),
          {
            fromPort: 22,
            toPort: 22,
            protocol: "tcp",
            cidrListAliases: ["lightsail-connect"],
          },
        ],
      },
      userData: Fn.join("", [
        "cat > /root/mailcow-launch.sh <<'MAILCOW_LAUNCH_EOF'\n",
        bootstrap,
        Fn.sub(
          [
            "printf '%s' '${ReaderAccessKeyId}' > /etc/mailcow/reader-access-key-id",
            "printf '%s' '${ReaderSecretAccessKey}' > /etc/mailcow/reader-secret-access-key",
            "chmod 600 /etc/mailcow/reader-access-key-id /etc/mailcow/reader-secret-access-key",
            "systemctl start mailcow-apply.service || true",
            "systemctl start mailcow-apply.timer",
            "",
          ].join("\n"),
          {
            ReaderAccessKeyId: accessKey.ref,
            ReaderSecretAccessKey: accessKey.attrSecretAccessKey,
          },
        ),
        "MAILCOW_LAUNCH_EOF\n",
        "chmod 700 /root/mailcow-launch.sh\n",
        "bash /root/mailcow-launch.sh\n",
        "rc=$?\n",
        "shred -u /root/mailcow-launch.sh\n",
        "rm -f /tmp/mailcow-user-data.sh\n",
        "exit $rc\n",
      ]),
    });
    instance.applyRemovalPolicy(RemovalPolicy.RETAIN);
    instance.node.addDependency(runtimeSecret);
    instance.node.addDependency(fillRuntime);

    const staticIp = new lightsail.CfnStaticIp(this, "StaticIp", {
      staticIpName: CONFIG.mailcow.staticIpName,
      attachedTo: instance.ref,
    });
    staticIp.applyRemovalPolicy(RemovalPolicy.RETAIN);

    new CfnOutput(this, "InstanceName", {
      value: CONFIG.mailcow.instanceName,
    });
    new CfnOutput(this, "StaticIpAddress", {
      value: staticIp.attrIpAddress,
      description:
        "DNS-only A record target for mail.thonbecker.biz. Do not proxy this name.",
    });
    new CfnOutput(this, "StaticIpName", {
      value: CONFIG.mailcow.staticIpName,
    });
    new CfnOutput(this, "Hostname", {
      value: CONFIG.mailcow.hostname,
    });
    new CfnOutput(this, "DomainName", {
      value: CONFIG.mailcow.domainName,
    });
    new CfnOutput(this, "RuntimeSecretName", {
      value: runtimeSecret.secretName,
    });
    new CfnOutput(this, "SesSmtpHost", {
      value: `${CONFIG.mailcow.sesSmtpHost}:587`,
    });
    new CfnOutput(this, "SesIdentityArn", {
      value: identity.emailIdentityArn,
    });
    new CfnOutput(this, "SesMailFromDomain", {
      value: CONFIG.mailcow.mailFromDomain,
    });
    new CfnOutput(this, "SesMailFromMxTarget", {
      value: `feedback-smtp.${CONFIG.region}.amazonses.com`,
      description:
        "MX target for bounce.thonbecker.biz, priority 10. DNS only.",
    });
    identity.dkimRecords.forEach((record, index) => {
      const n = index + 1;
      new CfnOutput(this, `SesDkimToken${n}Name`, {
        value: record.name,
        description: `SES Easy DKIM CNAME ${n} name. DNS only, not proxied.`,
      });
      new CfnOutput(this, `SesDkimToken${n}Value`, {
        value: record.value,
        description: `SES Easy DKIM CNAME ${n} target.`,
      });
    });
    new CfnOutput(this, "SshUserName", {
      value: instance.attrUserName,
    });
  }
}
