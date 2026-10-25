import {
  Fn,
  RemovalPolicy,
  Stack,
  StackProps,
  CfnOutput,
  CustomResource,
  Duration,
  SecretValue,
} from "aws-cdk-lib";
import { Construct } from "constructs";
import * as fs from "fs";
import * as path from "path";
import * as ecr from "aws-cdk-lib/aws-ecr";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as nodejs from "aws-cdk-lib/aws-lambda-nodejs";
import * as lightsail from "aws-cdk-lib/aws-lightsail";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";
import * as ses from "aws-cdk-lib/aws-ses";
import * as cr from "aws-cdk-lib/custom-resources";
import { CONFIG } from "./config";
import {
  enforceInstancePublicPorts,
  mailcowInstancePorts,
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
 * mailcow-dockerized on its own Lightsail instance. This stack does not change
 * Nextcloud, and it does not publish DNS records.
 *
 * Inbound mail is delivered to this host. Every outbound message is forced
 * through Amazon SES. Mailbox passwords and the SES SMTP password are
 * generated into Secrets Manager. They are not in git.
 *
 * User data runs only on first boot. Let's Encrypt on the instance obtains
 * the certificate after the DNS-only A record exists.
 *
 * The MCP server is a second container on this instance. Its bearer token
 * rotates every 30 days. The IMAP app password does not. User data does not
 * install that container; see mailcow/install-mcp.sh.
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
    // SMTP submission uses SendRawEmail. SendEmail is the SES API action.
    // ses:FromAddress is the message From header, so *@thonbecker.biz covers
    // thon@, wendy@, and the bookings@ alias.
    sesUser.addToPolicy(
      new iam.PolicyStatement({
        sid: "SendFromThonbeckerBiz",
        actions: ["ses:SendEmail", "ses:SendRawEmail"],
        resources: [identity.emailIdentityArn],
        conditions: {
          StringLike: {
            "ses:FromAddress": `*@${CONFIG.mailcow.domainName}`,
          },
        },
      }),
    );
    sesUser.applyRemovalPolicy(RemovalPolicy.RETAIN);

    const sesAccessKey = new iam.CfnAccessKey(this, "SesSmtpAccessKey", {
      userName: sesUser.userName,
    });
    sesAccessKey.applyRemovalPolicy(RemovalPolicy.RETAIN);

    const sesSmtpSecret = new secretsmanager.Secret(this, "SesSmtp", {
      secretName: CONFIG.mailcow.sesSmtpSecretName,
      description:
        "SES SMTP username and derived password for the mailcow relay. A custom resource fills this. Not stored in git.",
      secretStringValue: SecretValue.unsafePlainText(
        JSON.stringify({
          host: CONFIG.mailcow.sesSmtpHost,
          port: "587",
          username: "REPLACE_ME",
          password: "REPLACE_ME",
        }),
      ),
      removalPolicy: RemovalPolicy.RETAIN,
    });

    const runtimeSecret = new secretsmanager.Secret(this, "MailcowRuntime", {
      secretName: CONFIG.mailcow.runtimeSecretName,
      description:
        "mailcow mailbox passwords, database passwords, SES SMTP credentials, and the MTA-STS policy fields. A custom resource fills this. Not stored in git.",
      // Do not add keys here. A change to SecretStringTemplate publishes a new
      // secret version and replaces the passwords. The runtime filler writes
      // the MTA-STS fields into the existing JSON.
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
        resources: [runtimeSecret.secretArn, sesSmtpSecret.secretArn],
      }),
    );

    const provider = new cr.Provider(this, "RuntimeFillerProvider", {
      onEventHandler: filler,
    });
    // Fn::GetAtt passes the IAM secret key to the filler. The Lambda derives
    // the SMTP password, writes it to Secrets Manager, and does not return
    // or log it. The template does not contain either secret.
    const fillRuntime = new CustomResource(this, "RuntimeFill", {
      serviceToken: provider.serviceToken,
      properties: {
        // Complete ARN, including the Secrets Manager suffix.
        SecretId: runtimeSecret.secretArn,
        SmtpSecretId: sesSmtpSecret.secretArn,
        AccessKeyId: sesAccessKey.ref,
        SecretAccessKey: sesAccessKey.attrSecretAccessKey,
        Region: CONFIG.region,
        Host: CONFIG.mailcow.sesSmtpHost,
        Port: "587",
        MtaStsMode: CONFIG.mailcow.mtaStsMode,
        MtaStsId: CONFIG.mailcow.mtaStsId,
        MtaStsMaxAge: CONFIG.mailcow.mtaStsMaxAge,
        MtaStsMx: CONFIG.mailcow.hostname,
        TlsRptLocalPart: CONFIG.mailcow.tlsRptLocalPart,
      },
    });
    fillRuntime.node.addDependency(runtimeSecret);
    fillRuntime.node.addDependency(sesSmtpSecret);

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

    // Plain bearer token. Rotation moves AWSCURRENT forward and leaves the
    // previous value in AWSPREVIOUS. This is not the IMAP app password.
    const tokenSecret = new secretsmanager.Secret(this, "McpToken", {
      secretName: CONFIG.mailcow.mcpTokenSecretName,
      description:
        "Bearer token for the Mailcow MCP server. Rotates every 30 days. AWSPREVIOUS stays valid until the next rotation. Not the IMAP app password.",
      generateSecretString: {
        excludePunctuation: true,
        passwordLength: 48,
        requireEachIncludedType: true,
      },
      removalPolicy: RemovalPolicy.RETAIN,
    });
    const readonlyRoleArn = `arn:aws:iam::${CONFIG.account}:role/${CONFIG.serverBot.readonlyRoleName}`;
    const operatorRoleArn = `arn:aws:iam::${CONFIG.account}:role/${CONFIG.serverBot.operatorRoleName}`;
    tokenSecret.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: "ServerBotReadonlyReadMcpToken",
        principals: [new iam.ArnPrincipal(readonlyRoleArn)],
        actions: [
          "secretsmanager:GetSecretValue",
          "secretsmanager:DescribeSecret",
        ],
        resources: ["*"],
      }),
    );
    tokenSecret.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: "ServerBotOperatorRotateMcpToken",
        principals: [new iam.ArnPrincipal(operatorRoleArn)],
        actions: [
          "secretsmanager:GetSecretValue",
          "secretsmanager:DescribeSecret",
          "secretsmanager:RotateSecret",
        ],
        resources: ["*"],
      }),
    );

    const rotator = new nodejs.NodejsFunction(this, "McpTokenRotator", {
      entry: path.join(__dirname, "../functions/mailcow-mcp-token/index.ts"),
      handler: "handler",
      runtime: lambda.Runtime.NODEJS_24_X,
      architecture: lambda.Architecture.X86_64,
      bundling: {
        forceDockerBundling: true,
        esbuildVersion: "0.28",
        bundleAwsSDK: true,
      },
      timeout: Duration.seconds(30),
      description:
        "Rotate the Mailcow MCP bearer token. Does not rotate the IMAP app password.",
    });
    rotator.addToRolePolicy(
      new iam.PolicyStatement({
        sid: "RotateMailcowMcpToken",
        actions: [
          "secretsmanager:DescribeSecret",
          "secretsmanager:GetSecretValue",
          "secretsmanager:PutSecretValue",
          "secretsmanager:UpdateSecretVersionStage",
        ],
        resources: [tokenSecret.secretArn],
      }),
    );
    // A stack update must not rotate the token. The schedule is 30 days.
    tokenSecret.addRotationSchedule("McpTokenRotation", {
      rotationLambda: rotator,
      automaticallyAfter: Duration.days(30),
      rotateImmediatelyOnUpdate: false,
    });

    // IMAP app password. GenerateSecretString runs only on create, so a
    // password filled in later is kept. There is no rotation schedule.
    const appPasswordSecret = new secretsmanager.Secret(
      this,
      "McpAppPassword",
      {
        secretName: CONFIG.mailcow.mcpAppPasswordSecretName,
        description:
          "IMAP-only Mailcow app password for the MCP server. Do not rotate. Not the mailbox password in mailcow/runtime.",
        generateSecretString: {
          secretStringTemplate: JSON.stringify({
            username: CONFIG.mailcow.mcpMailbox,
            password: "REPLACE_ME",
          }),
          generateStringKey: "generatedUnused",
          excludePunctuation: true,
          passwordLength: 8,
        },
        removalPolicy: RemovalPolicy.RETAIN,
      },
    );
    // Put the app password. RotateSecret is not granted, and there is no
    // rotation schedule.
    appPasswordSecret.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: "ServerBotOperatorWriteMcpAppPassword",
        principals: [new iam.ArnPrincipal(operatorRoleArn)],
        actions: [
          "secretsmanager:GetSecretValue",
          "secretsmanager:DescribeSecret",
          "secretsmanager:PutSecretValue",
        ],
        resources: [appPasswordSecret.secretArn],
      }),
    );

    const originSecret = new secretsmanager.Secret(this, "McpOrigin", {
      secretName: CONFIG.mailcow.mcpOriginSecretName,
      description:
        "Cloudflare Origin CA certificate for the Mailcow MCP hostname. Read by the instance. Not stored in git.",
      generateSecretString: {
        secretStringTemplate: JSON.stringify({
          originCert: "REPLACE_ME",
          originKey: "REPLACE_ME",
          cutoverReady: "no",
        }),
        generateStringKey: "generatedUnused",
        excludePunctuation: true,
        passwordLength: 8,
      },
      removalPolicy: RemovalPolicy.RETAIN,
    });
    // Put the Origin CA material. This secret only.
    originSecret.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: "ServerBotOperatorWriteMcpOrigin",
        principals: [new iam.ArnPrincipal(operatorRoleArn)],
        actions: [
          "secretsmanager:GetSecretValue",
          "secretsmanager:DescribeSecret",
          "secretsmanager:PutSecretValue",
        ],
        resources: [originSecret.secretArn],
      }),
    );

    const imageSecret = new secretsmanager.Secret(this, "McpImage", {
      secretName: CONFIG.mailcow.mcpImageSecretName,
      description:
        "Mailcow MCP image reference. The deploy workflow writes the ECR digest. Not a credential.",
      secretStringValue: SecretValue.unsafePlainText(
        JSON.stringify({ image: "" }),
      ),
      removalPolicy: RemovalPolicy.RETAIN,
    });

    const mcpUser = new iam.User(this, "McpReader", {
      userName: CONFIG.mailcow.mcpReaderUserName,
    });
    mcpUser.addToPolicy(
      new iam.PolicyStatement({
        sid: "ReadMailcowMcpMailboxSecrets",
        actions: ["secretsmanager:GetSecretValue"],
        resources: [tokenSecret.secretArn, appPasswordSecret.secretArn],
      }),
    );
    mcpUser.applyRemovalPolicy(RemovalPolicy.RETAIN);
    const mcpAccessKey = new iam.CfnAccessKey(this, "McpReaderAccessKey", {
      userName: mcpUser.userName,
    });
    mcpAccessKey.applyRemovalPolicy(RemovalPolicy.RETAIN);

    const mcpAwsSecret = new secretsmanager.Secret(this, "McpAws", {
      secretName: CONFIG.mailcow.mcpAwsSecretName,
      description:
        "Access key for the mailcow-mcp IAM user. The instance reader copies it onto the host. Not stored in git.",
      secretStringValue: SecretValue.unsafePlainText(
        JSON.stringify({
          accessKeyId: "REPLACE_ME",
          secretAccessKey: "REPLACE_ME",
        }),
      ),
      removalPolicy: RemovalPolicy.RETAIN,
    });
    const mcpKeyFiller = new nodejs.NodejsFunction(this, "McpKeyFiller", {
      entry: path.join(
        __dirname,
        "../functions/mailcow-mcp-credentials/index.ts",
      ),
      handler: "handler",
      runtime: lambda.Runtime.NODEJS_24_X,
      architecture: lambda.Architecture.X86_64,
      bundling: {
        forceDockerBundling: true,
        esbuildVersion: "0.28",
        bundleAwsSDK: true,
      },
      timeout: Duration.seconds(60),
      description:
        "Store the mailcow-mcp access key once. A later update does not replace a filled key.",
    });
    mcpKeyFiller.addToRolePolicy(
      new iam.PolicyStatement({
        sid: "FillMailcowMcpAws",
        actions: [
          "secretsmanager:GetSecretValue",
          "secretsmanager:PutSecretValue",
        ],
        resources: [mcpAwsSecret.secretArn],
      }),
    );
    const mcpKeyProvider = new cr.Provider(this, "McpKeyFillerProvider", {
      onEventHandler: mcpKeyFiller,
    });
    const fillMcpKey = new CustomResource(this, "McpKeyFill", {
      serviceToken: mcpKeyProvider.serviceToken,
      properties: {
        SecretId: mcpAwsSecret.secretArn,
        AccessKeyId: mcpAccessKey.ref,
        SecretAccessKey: mcpAccessKey.attrSecretAccessKey,
        Region: CONFIG.region,
      },
    });
    fillMcpKey.node.addDependency(mcpAwsSecret);

    const repository = new ecr.Repository(this, "McpRepository", {
      repositoryName: CONFIG.mailcow.mcpRepositoryName,
      imageScanOnPush: true,
      imageTagMutability: ecr.TagMutability.MUTABLE,
      removalPolicy: RemovalPolicy.RETAIN,
      lifecycleRules: [
        {
          description: "Keep the last 10 Mailcow MCP images",
          maxImageCount: 10,
        },
      ],
    });
    reader.addToPolicy(
      new iam.PolicyStatement({
        sid: "ReadMailcowMcpHostSecrets",
        actions: ["secretsmanager:GetSecretValue"],
        resources: [
          imageSecret.secretArn,
          originSecret.secretArn,
          mcpAwsSecret.secretArn,
        ],
      }),
    );
    reader.addToPolicy(
      new iam.PolicyStatement({
        sid: "EcrAuthForMailcowMcp",
        actions: ["ecr:GetAuthorizationToken"],
        resources: ["*"],
      }),
    );
    reader.addToPolicy(
      new iam.PolicyStatement({
        sid: "PullMailcowMcpImage",
        actions: [
          "ecr:BatchCheckLayerAvailability",
          "ecr:BatchGetImage",
          "ecr:GetDownloadUrlForLayer",
        ],
        resources: [repository.repositoryArn],
      }),
    );
    // Read and tag only. The registration script does not change the
    // firewall or the mail ports.
    for (const statement of ssmInstanceReaderStatements(
      CONFIG.mailcow.instanceName,
    )) {
      reader.addToPolicy(statement);
    }

    const hardening = fs.readFileSync(
      path.join(__dirname, "../mailcow/install-hardening.sh"),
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
      ["__RUNTIME_SECRET_ID__", CONFIG.mailcow.runtimeSecretName],
      ["__AWS_REGION__", CONFIG.region],
      ["__MAIL_HOSTNAME__", CONFIG.mailcow.hostname],
      ["__MAIL_DOMAIN__", CONFIG.mailcow.domainName],
      ["__MAILCOW_GIT_REF__", CONFIG.mailcow.gitRef],
      ["__SES_SMTP_HOST__", CONFIG.mailcow.sesSmtpHost],
      ["__OS_UPDATES_SCRIPT__", osUpdates.replace(/\s+$/, "")],
      ["__INSTALL_HARDENING__", hardening.replace(/\s+$/, "")],
    ].reduce(
      (script, [token, value]) => script.split(token).join(value),
      fs.readFileSync(path.join(__dirname, "../mailcow/user-data.sh"), "utf8"),
    );
    const registerOnBoot = ssmRegisterOuterLines(CONFIG.mailcow.instanceName);
    const bootstrap = gzipBashForLightsail(
      launchScript.endsWith("\n") ? launchScript : `${launchScript}\n`,
      "/tmp/mailcow-user-data.sh",
    );
    const userData = [
      "cat > /root/mailcow-launch.sh <<'MAILCOW_LAUNCH_EOF'\n",
      bootstrap,
      `printf '%s' '${"A".repeat(20)}' > /etc/mailcow/reader-access-key-id\n`,
      `printf '%s' '${"B".repeat(40)}' > /etc/mailcow/reader-secret-access-key\n`,
      "chmod 600 /etc/mailcow/reader-access-key-id /etc/mailcow/reader-secret-access-key\n",
      "systemctl start mailcow-apply.service || true\n",
      "systemctl start mailcow-apply.timer\n",
      "systemctl start mailcow-hardening.service || true\n",
      "systemctl start mailcow-hardening.timer\n",
      `${registerOnBoot}\n`,
      "MAILCOW_LAUNCH_EOF\n",
      "chmod 700 /root/mailcow-launch.sh\n",
      "bash /root/mailcow-launch.sh\n",
      "rc=$?\n",
      "shred -u /root/mailcow-launch.sh\n",
      "rm -f /tmp/mailcow-user-data.sh\n",
      "exit $rc\n",
    ].join("");
    assertSsmUserData("mailcow", userData, CONFIG.mailcow.instanceName);
    assertLightsailUserDataFits("mailcow", userData);

    const ports = mailcowInstancePorts();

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
      networking: { ports },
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
            "systemctl start mailcow-hardening.service || true",
            "systemctl start mailcow-hardening.timer",
            registerOnBoot,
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
    enforceInstancePublicPorts(instance, ports);
    instance.node.addDependency(runtimeSecret);
    instance.node.addDependency(fillRuntime);

    const staticIp = new lightsail.CfnStaticIp(this, "StaticIp", {
      staticIpName: CONFIG.mailcow.staticIpName,
      attachedTo: instance.ref,
    });
    staticIp.applyRemovalPolicy(RemovalPolicy.RETAIN);
    // AWS::Lightsail::StaticIp has no reverse-DNS property, and the Lightsail
    // API cannot set a PTR. The record is the support form in mailcow/README.md.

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
    new CfnOutput(this, "SesSmtpSecretName", {
      value: sesSmtpSecret.secretName,
      description:
        "SMTP username and derived password for email-smtp.us-east-1.amazonaws.com:587. Not the IAM secret key.",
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
    new CfnOutput(this, "McpHostname", {
      value: CONFIG.mailcow.mcpHostname,
      description:
        "Proxied hostname for the MCP server. Do not proxy mail.thonbecker.biz.",
    });
    new CfnOutput(this, "McpRepositoryUri", {
      value: repository.repositoryUri,
    });
    new CfnOutput(this, "McpImageSecretName", {
      value: imageSecret.secretName,
    });
    new CfnOutput(this, "McpTokenSecretName", {
      value: tokenSecret.secretName,
      description:
        "Bearer token. Readonly can GetSecretValue and DescribeSecret. Operator can also RotateSecret. AWSCURRENT is the token to send.",
    });
    new CfnOutput(this, "McpAppPasswordSecretName", {
      value: appPasswordSecret.secretName,
      description:
        "IMAP app password. Operator can GetSecretValue and DescribeSecret. There is no rotation schedule.",
    });
    new CfnOutput(this, "McpOriginSecretName", {
      value: originSecret.secretName,
    });
  }
}
