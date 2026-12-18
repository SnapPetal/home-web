/**
 * Shared configuration constants for HomeWeb CDK stacks.
 * Centralized to avoid duplication and make updates easier.
 */
import * as path from "path";
import { readPinnedImage, readPinnedImageTag } from "./image-pin";

const account = "664759038511";
const imageDir = path.join(__dirname, "../images");
const cloudflaredDockerfile = path.join(
  __dirname,
  "../searxng/cloudflared/Dockerfile",
);
const mediaConvertRoleName = "homeweb-skatetricks-mediaconvert-role";

export const CONFIG = {
  /** AWS account ID for deployment */
  account,

  /** Primary AWS region */
  region: "us-east-1" as const,

  /** Pinned cloudflared version from searxng/cloudflared/Dockerfile. */
  cloudflaredVersion: readPinnedImageTag(cloudflaredDockerfile),

  /**
   * Direct AWS Budgets email. budget-stack subscribes Personal Budget's
   * ACTUAL alerts to this address. `.infrastructure/budgets/retire_monitoring_stack.py`
   * hardcodes the same address for every other budget still on the retired
   * monitoring topic. It is not an SNS subscription.
   */
  budgetAlertEmail: "thon.becker@gmail.com",

  /**
   * Standard-tier SSM hybrid nodes. Lightsail is not EC2, so these hosts
   * register with an activation. Do not enable the advanced tier or
   * Session Manager.
   * Activation codes are written by `.infrastructure/ssm/create-activations.sh`
   * into `ssm/activation/<instance>`. They are not in git.
   */
  ssm: {
    roleName: "homeweb-ssm-hybrid",
    activationSecretPrefix: "ssm/activation/",
    /**
     * The registration script, not an activation code. User data copies it
     * onto a new host. Inlining it exceeds Lightsail's 16 KB user-data cap
     * on mailcow.
     */
    registerScriptSecretName: "ssm/register-script",
    /** IAM condition key ssm:resourceTag/Name. Value is the instance name. */
    nameTagKey: "Name",
    markerTagKey: "HomewebSsmHost",
    markerTagValue: "yes",
    /** Slots per host so a rebuild can register again before the code expires. */
    registrationLimit: 4,
    /** Snap store channel. candidate tracks newer builds; stable does not. */
    snapChannel: "stable",
    hosts: ["personal-web", "vaultwarden", "mailcow", "homeassistant", "n8n"],
    /**
     * Sunday security patch. The window opens at 04:15 America/Chicago,
     * after the nightly unattended-upgrades reboot slot (mailcow at 04:00),
     * so that shutdown cannot cut apt off. Tasks run one host at a time in
     * `order`. The patch script reboots only when /var/run/reboot-required
     * exists, one minute after the command exits.
     * Maintenance windows have no charge. One hybrid Run Command per host
     * is $0.002 (since 2026-09-30). Four hosts are about $0.03 a month.
     * No Session Manager, Automation, OpsCenter, or CloudWatch Logs.
     */
    weeklyPatch: {
      windowName: "homeweb-weekly-ubuntu-2404",
      documentName: "Homeweb-Ubuntu2404SecurityPatch",
      roleName: "homeweb-ssm-patch-window",
      logBucketName: "homeweb-ssm-patch-logs-thonbecker",
      schedule: "cron(15 4 ? * SUN *)",
      scheduleTimezone: "America/Chicago",
      durationHours: 4,
      cutoffHours: 0,
      logRetentionDays: 14,
      commandTimeoutSeconds: 2400,
      order: ["n8n", "homeassistant", "vaultwarden", "personal-web", "mailcow"],
    },
  },

  /** Primary domain for services */
  domain: "thonbecker.com",

  /** CDN subdomain */
  cdnDomain: "cdn.thonbecker.com",

  /**
   * SearXNG on a Lightsail container service. There is no SearXNG instance.
   * `search.thonbecker.biz` moves to this service's own remotely managed
   * tunnel. Until `tunnelServingSecretName` is `yes`, the public endpoint
   * stays and the hostname can remain on the personal-web tunnel.
   * Names are shared by the stack outputs and `.infrastructure/searxng/deploy.sh`.
   */
  searxng: {
    /** Public hostname. The Cloudflare Access app "search" stays in front of it. */
    domainName: "search.thonbecker.biz",
    serviceName: "searxng",
    certificateName: "search-thonbecker-biz",
    secretName: "searxng/secret",
    /**
     * Remotely managed tunnel token. `.infrastructure/searxng/create_tunnel.py`
     * writes it. The deploy script injects it as TUNNEL_TOKEN. Do not change
     * the generate template once the token is filled.
     */
    tunnelSecretName: "searxng/cloudflare-tunnel",
    /**
     * `serving` stays `no` until search answers through this tunnel. The
     * deploy script reads this and then omits the public endpoint. The token
     * is not in this secret. The name is not a prefix of `tunnelSecretName`.
     */
    tunnelServingSecretName: "searxng/tunnel-serving",
    repositoryName: "searxng",
    containerPort: 8080,
    healthCheckPath: "/healthz",
  },

  /**
   * Ente Photos. Museum runs on a Lightsail container service. The web app is
   * the static photos export on a separate S3 bucket and CloudFront.
   * Names are shared with `.infrastructure/ente/deploy.sh`.
   */
  ente: {
    apiDomainName: "photos-api.thonbecker.biz",
    webDomainName: "photos.thonbecker.biz",
    serviceName: "ente",
    certificateName: "photos-api-thonbecker-biz",
    repositoryName: "ente-museum",
    runtimeSecretName: "ente/runtime",
    /**
     * Remotely managed tunnel token. `.infrastructure/ente/create_tunnel.py`
     * writes it. The deploy script injects it as TUNNEL_TOKEN. Do not change
     * the generate template once the token is filled.
     */
    tunnelSecretName: "ente/cloudflare-tunnel",
    /**
     * `serving` stays `no` until photos-api answers through this tunnel. The
     * deploy script reads this and then omits the public endpoint. The token
     * is not in this secret. The name is not a prefix of `tunnelSecretName`.
     */
    tunnelServingSecretName: "ente/tunnel-serving",
    s3SecretName: "ente-s3-user-secret-key",
    photosBucketName: "ente-photos-thonbecker",
    webBucketName: "ente-photos-web-thonbecker",
    containerPort: 8080,
    healthCheckPath: "/ping",
    /** Existing Lightsail managed Postgres. This stack does not create it. */
    databaseName: "personal-database",
    databaseDbName: "ente_db",
    adminUserId: "1580559962386438",
  },

  /**
   * Vaultwarden on a Lightsail instance. The official image is pulled by
   * `.infrastructure/vaultwarden/user-data.sh`. Files stay on the instance disk.
   */
  vaultwarden: {
    domainName: "vault.thonbecker.biz",
    instanceName: "vaultwarden",
    staticIpName: "vaultwarden-ip",
    blueprintId: "ubuntu_24_04",
    bundleId: "micro_3_0",
    availabilityZone: "us-east-1a",
    runtimeSecretName: "vaultwarden/runtime",
    readerUserName: "vaultwarden-instance",
    /** FROM line in `.infrastructure/images/vaultwarden/Dockerfile`. */
    image: readPinnedImage(path.join(imageDir, "vaultwarden/Dockerfile")),
    imageSecretName: "vaultwarden/images",
    /** Existing Lightsail managed Postgres. This stack does not create it. */
    databaseName: "personal-database",
    databaseDbName: "vaultwarden",
    dataDir: "/vw-data",
  },

  /**
   * mailcow-dockerized on its own Lightsail instance for thonbecker.biz.
   * DNS records are documented in `.infrastructure/mailcow/README.md` and are
   * not created here.
   */
  mailcow: {
    domainName: "thonbecker.biz",
    /**
     * SMTP hostname for the Lightsail host. Booking mail is
     * bookings@thonbecker.biz, an alias of thon@. The SES identity
     * mail.thonbecker.biz is a different object and is left alone.
     */
    hostname: "mail.thonbecker.biz",
    mailFromDomain: "bounce.thonbecker.biz",
    instanceName: "mailcow",
    staticIpName: "mailcow-ip",
    blueprintId: "ubuntu_24_04",
    bundleId: "large_3_0",
    availabilityZone: "us-east-1a",
    runtimeSecretName: "mailcow/runtime",
    readerUserName: "mailcow-instance",
    sesUserName: "mailcow-ses-smtp",
    sesSmtpSecretName: "mailcow/ses-smtp",
    sesSmtpHost: "email-smtp.us-east-1.amazonaws.com",
    /**
     * Pinned mailcow-dockerized release tag, including any revision letter.
     * The `mailcow-update-check` job in `.github/workflows/deploy.yml` opens a
     * PR when this is not the latest release. That PR does not run update.sh.
     */
    gitRef: "2026-11b",
    mailboxes: ["thon@thonbecker.biz", "wendy@thonbecker.biz"],
    /**
     * Policy mailcow serves at https://mta-sts.thonbecker.biz/.well-known/mta-sts.txt.
     * testing logs TLS failures and does not reject mail. The runtime filler
     * copies these into mailcow/runtime on every update. Bump mtaStsId when
     * mode or the MX host changes, and publish that same id on _mta-sts.
     */
    mtaStsMode: "enforce",
    mtaStsId: "20261127203411",
    mtaStsMaxAge: "604800",
    /** Local part aliased to thon@ by mailcow-hardening. TLS-RPT reports land there. */
    tlsRptLocalPart: "tlsrpt",
    /** Existing SNS topic name for Mailcow DANE monitor alarms and renewal alerts. */
    alertTopicName: "personal-server-alerts",
    /** Active and recovery DANE 3 1 1 SPKI SHA-256 digests monitored on _25._tcp.mail.thonbecker.biz. */
    daneExpectedTlsaKeys: [
      "f23533ccad8d7f5ce5b8014a81b32bbed5a0f2d190c505520c71bb0d922d42b8",
      "8a8bc91ddbbfb4b7b765578515179d88dab87ea45a36261fd5a0f5ab3635a8af",
    ] as const,
  },

  /**
   * Personal site. Static files and the Godot export are on S3 and CloudFront.
   * The Spring Boot jar runs under systemd on a Lightsail instance reached only
   * through a remotely managed Cloudflare Tunnel. Bucket names match the
   * personal-web CI jobs.
   */
  personalSite: {
    apexDomainName: "thonbecker.biz",
    wwwDomainName: "www.thonbecker.biz",
    appDomainName: "app.thonbecker.biz",
    bookingDomainName: "booking.thonbecker.biz",
    instanceName: "personal-web",
    blueprintId: "ubuntu_24_04",
    bundleId: "small_3_0",
    availabilityZone: "us-east-1a",
    runtimeSecretName: "personal-web/runtime",
    /**
     * Remotely managed tunnel token. `install-cloudflared.sh` hardcodes this
     * name and the region. Do not change the generate template once the
     * token is filled. That replaces the live JSON.
     */
    tunnelSecretName: "personal-web/cloudflare-tunnel",
    readerUserName: "personal-web-instance",
    webBucketName: "personal-site-thonbecker",
    releaseBucketName: "personal-site-releases-thonbecker",
    /**
     * The app has no default for this. Skateboard video jobs fail without it.
     * The role itself is created in iam-stack.
     */
    mediaConvertRoleName,
    mediaConvertRoleArn: `arn:aws:iam::${account}:role/${mediaConvertRoleName}`,
    /**
     * SSM command that reconciles personal-web host packages/config, cloudflared,
     * and personal-web-apply.sh onto the running host. User data does not re-run.
     * The deploy workflow and `.infrastructure/personal-site/push-apply.sh`
     * hardcode this name.
     */
    applyDocumentName: "Homeweb-PersonalWebApply",
    /**
     * Lightweight SSM command triggered by SnapPetal/personal-web CI after
     * uploading a new release jar to run personal-web-apply synchronously and
     * report startup/rollback status back to CI.
     */
    deployDocumentName: "Homeweb-PersonalWebDeploy",
    /** Existing Lightsail managed Postgres. This stack does not create it. */
    databaseName: "personal-database",
    databaseDbName: "dbmaster",
  },

  /**
   * Home Assistant Container on its own Lightsail instance.
   * `ha.thonbecker.biz` is a remotely managed Cloudflare Tunnel. There is
   * no static IP and no public HTTP port. DNS is not created here.
   */
  homeassistant: {
    domainName: "ha.thonbecker.biz",
    instanceName: "homeassistant",
    blueprintId: "ubuntu_24_04",
    /**
     * 2 vCPU, 2 GB RAM, 60 GB SSD, $12/month. The $5 nano bundle is 512 MB
     * and the $7 micro bundle is 1 GB. Home Assistant Container, plus the
     * OS, Docker, cloudflared, and the SSM agent, needs the 2 GB working
     * set. No static IP, so this does not use a static-IP slot.
     */
    bundleId: "small_3_0",
    availabilityZone: "us-east-1a",
    /**
     * Remotely managed tunnel token. `install-cloudflared.sh` and
     * `create_tunnel.py` hardcode this name and the region. Do not change
     * the generate template once the token is filled.
     */
    tunnelSecretName: "homeassistant/cloudflare-tunnel",
    readerUserName: "homeassistant-instance",
    /** FROM line in `.infrastructure/images/homeassistant/Dockerfile`. */
    image: readPinnedImage(path.join(imageDir, "homeassistant/Dockerfile")),
    imageSecretName: "homeassistant/images",
    configDir: "/ha/config",
    httpPort: 8123,
  },

  /**
   * Self-hosted n8n on its own Lightsail instance.
   * `n8n.thonbecker.biz` is a remotely managed Cloudflare Tunnel. There is no
   * static IP and no public HTTP port. SQLite stays on `/n8n-data` so n8n
   * stays independent of `personal-database`. DNS is not created here.
   */
  n8n: {
    domainName: "n8n.thonbecker.biz",
    instanceName: "n8n",
    blueprintId: "ubuntu_24_04",
    /** 2 vCPU, 2 GB RAM, 60 GB SSD, $12/month. Matches homeassistant/personal-web. */
    bundleId: "small_3_0",
    availabilityZone: "us-east-1a",
    tunnelSecretName: "n8n/cloudflare-tunnel",
    runtimeSecretName: "n8n/runtime",
    readerUserName: "n8n-instance",
    triageBedrockUserName: "n8n-triage-bedrock",
    triageBedrockSecretName: "n8n/triage-bedrock-credentials",
    opsBedrockUserName: "n8n-ops-bedrock",
    opsBedrockSecretName: "n8n/ops-bedrock-credentials",
    recoveryUserName: "n8n-recovery",
    recoverySecretName: "n8n/recovery-credentials",
    diagnosticsDocumentName: "Homeweb-CollectDiagnostics",
    monitoredVmInstances: [
      "personal-web",
      "vaultwarden",
      "mailcow",
      "homeassistant",
    ] as const,
    codingAgentRoleName: "GitHubActionsCodingAgentBedrock",
    reviewAgentRoleName: "GitHubActionsReviewAgentBedrock",
    /** FROM line in `.infrastructure/images/n8n/Dockerfile`. */
    image: readPinnedImage(path.join(imageDir, "n8n/Dockerfile")),
    imageSecretName: "n8n/images",
    dataDir: "/n8n-data",
    httpPort: 5678,
  },

  /**
   * Existing Lightsail Postgres in us-east-1. PersonalDatabaseStack imports
   * this database. Vaultwarden, Ente, and the personal site open
   * their own databases on it. Values match the live database; several of
   * them are immutable and a mismatch replaces it.
   */
  personalDatabase: {
    relationalDatabaseName: "personal-database",
    blueprintId: "postgres_18",
    bundleId: "micro_2_0",
    availabilityZone: "us-east-1a",
    masterUsername: "dbmasteruser",
    masterDatabaseName: "dbmaster",
    publiclyAccessible: false,
    /** Automated backups on. Lightsail calls this backupRetentionEnabled. */
    backupRetention: true,
    preferredBackupWindow: "03:42-04:12",
    preferredMaintenanceWindow: "thu:08:59-thu:09:29",
  },

  /**
   * Human and CLI IAM identities in account 664759038511.
   * Console passwords, MFA devices, and CLI access keys are created out-of-band
   * in the AWS Console so no credentials are stored in CloudFormation or git.
   */
  userAccess: {
    adminUserName: "thonbecker",
    adminGroupName: "homeweb-admins",
    serverOperatorUserName: "jadenbecker",
    serverOperatorGroupName: "homeweb-server-operators",
    cliReadOnlyUserName: "homeweb-cli-readonly",
    agentRoleName: "homeweb-agent-operator",
    enforceMfaPolicyName: "homeweb-enforce-mfa-policy",
    serverOperatorPolicyName: "homeweb-server-operator-policy",
    cliAssumeAgentRolePolicyName: "homeweb-cli-assume-agent-role-policy",
  },
} as const;
