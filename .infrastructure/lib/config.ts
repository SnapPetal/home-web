/**
 * Shared configuration constants for HomeWeb CDK stacks.
 * Centralized to avoid duplication and make updates easier.
 */
import * as path from "path";
import { readPinnedImage } from "./image-pin";

const account = "664759038511";
const imageDir = path.join(__dirname, "../images");
const mediaConvertRoleName = "homeweb-skatetricks-mediaconvert-role";

export const CONFIG = {
  /** AWS account ID for deployment */
  account,

  /** Primary AWS region */
  region: "us-east-1" as const,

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
    hosts: [
      "personal-web",
      "opencloud",
      "onlyoffice",
      "vaultwarden",
      "mailcow",
      "homeassistant",
    ],
    /**
     * Sunday security patch. The window opens at 04:15 America/Chicago,
     * after the nightly unattended-upgrades reboot slot (mailcow at 04:00),
     * so that shutdown cannot cut apt off. Tasks run one host at a time in
     * `order`. The patch script reboots only when /var/run/reboot-required
     * exists, one minute after the command exits.
     * Maintenance windows have no charge. One hybrid Run Command per host
     * is $0.002 (since 2026-09-30). Six hosts are about $0.05 a month.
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
      order: [
        "homeassistant",
        "onlyoffice",
        "vaultwarden",
        "opencloud",
        "personal-web",
        "mailcow",
      ],
    },
  },

  /**
   * Server Bot member account in organization o-u1lpjbo1c7.
   * organization-stack creates it in this management account.
   */
  serverBot: {
    accountName: "Server Bot",
    email: "thon.becker+serverbot@gmail.com",
    /** Default role Organizations preconfigures in the member account. */
    crossAccountRoleName: "OrganizationAccountAccessRole",
    readonlyRoleName: "server-bot-readonly",
    operatorRoleName: "server-bot-operator",
    /**
     * Customer managed policies on the operator role. Split so each
     * document stays under IAM's 6,144 character managed-policy limit.
     */
    operatorPolicyNames: [
      "server-bot-operator-lightsail",
      "server-bot-operator-data",
      "server-bot-operator-monitor",
      "server-bot-operator-deploy",
      "server-bot-operator-edge",
      "server-bot-operator-guardrails",
      "server-bot-operator-ssm",
    ],
    organizationId: "o-u1lpjbo1c7",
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
   * OpenCloud on its own Lightsail instance. File contents use decomposeds3.
   * Metadata stays on the instance disk.
   */
  opencloud: {
    domainName: "files.thonbecker.biz",
    instanceName: "opencloud",
    staticIpName: "opencloud-ip",
    blueprintId: "ubuntu_24_04",
    bundleId: "small_3_0",
    availabilityZone: "us-east-1a",
    bucketName: "opencloud-files-thonbecker",
    s3UserName: "opencloud-s3",
    s3SecretName: "opencloud/s3",
    runtimeSecretName: "opencloud/runtime",
    readerUserName: "opencloud-instance",
    image: readPinnedImage(path.join(imageDir, "opencloud/Dockerfile")),
    radicaleImage: readPinnedImage(
      path.join(imageDir, "opencloud-radicale/Dockerfile"),
    ),
    imageSecretName: "opencloud/images",
    dataDir: "/oc/data",
  },

  /**
   * Euro Office document server for OpenCloud. Own Lightsail instance.
   * Does not change the OpenCloud bundle or replace that instance.
   * `jwtSecret` in the runtime secret is shared with OpenCloud collaboration.
   */
  onlyoffice: {
    domainName: "office.thonbecker.biz",
    instanceName: "onlyoffice",
    staticIpName: "onlyoffice-ip",
    blueprintId: "ubuntu_24_04",
    bundleId: "small_3_0",
    availabilityZone: "us-east-1a",
    runtimeSecretName: "onlyoffice/runtime",
    readerUserName: "onlyoffice-instance",
    /** FROM line in `.infrastructure/images/onlyoffice/Dockerfile`. */
    image: readPinnedImage(path.join(imageDir, "onlyoffice/Dockerfile")),
    imageSecretName: "onlyoffice/images",
    /** App name registered with OpenCloud. Matches COLLABORATION_APP_NAME. */
    appName: "Euro-Office",
    appProduct: "OnlyOffice",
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
     * .github/workflows/mailcow-update-check.yml opens a PR when this is not
     * the latest release. That PR does not run update.sh.
     */
    gitRef: "2026-09a",
    mailboxes: ["thon@thonbecker.biz", "wendy@thonbecker.biz"],
    /**
     * MCP server on the same instance. mcp-mail is proxied. mail stays
     * DNS-only. The app password secret is not rotated.
     */
    mcpHostname: "mcp-mail.thonbecker.biz",
    mcpMailbox: "thon@thonbecker.biz",
    mcpRepositoryName: "mailcow-mcp",
    mcpImageSecretName: "mailcow/mcp-image",
    mcpTokenSecretName: "mailcow/mcp-token",
    mcpAppPasswordSecretName: "mailcow/mcp-app-password",
    mcpOriginSecretName: "mailcow/mcp-origin",
    mcpAwsSecretName: "mailcow/mcp-aws",
    mcpReaderUserName: "mailcow-mcp",
    /**
     * Policy mailcow serves at https://mta-sts.thonbecker.biz/.well-known/mta-sts.txt.
     * testing logs TLS failures and does not reject mail. The runtime filler
     * copies these into mailcow/runtime on every update. Bump mtaStsId when
     * mode or the MX host changes, and publish that same id on _mta-sts.
     */
    mtaStsMode: "testing",
    mtaStsId: "20261022000100",
    mtaStsMaxAge: "86400",
    /** Local part aliased to thon@ by mailcow-hardening. TLS-RPT reports land there. */
    tlsRptLocalPart: "tlsrpt",
  },

  /**
   * Personal site, phase 2. Static files and the Godot export are on S3 and
   * CloudFront. The Spring Boot jar runs on a Lightsail instance. Bucket
   * names match the personal-web CI jobs.
   */
  personalSite: {
    apexDomainName: "thonbecker.biz",
    wwwDomainName: "www.thonbecker.biz",
    appDomainName: "app.thonbecker.biz",
    bookingDomainName: "booking.thonbecker.biz",
    instanceName: "personal-web",
    staticIpName: "personal-web-ip",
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
    /**
     * `serving` stays `no` until app and booking answer through the tunnel.
     * The deploy workflow reads this secret and nothing else in it.
     * The tunnel token is not in this secret. The name is not a prefix of
     * `tunnelSecretName`, so the instance reader's `cloudflare-tunnel-*`
     * grant does not cover it. `.github/workflows/deploy.yml` hardcodes it.
     * search.thonbecker.biz is the SearXNG tunnel, not this one.
     */
    tunnelServingSecretName: "personal-web/tunnel-serving",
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
     * SSM command that copies personal-web-apply.sh onto the running host.
     * User data does not re-run. The deploy workflow and
     * `.infrastructure/personal-site/push-apply.sh` hardcode this name.
     */
    applyDocumentName: "Homeweb-PersonalWebApply",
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
    /** Long-lived access token for later bots. The instance cannot read it. */
    botTokenSecretName: "homeassistant/bot-token",
    readerUserName: "homeassistant-instance",
    /** FROM line in `.infrastructure/images/homeassistant/Dockerfile`. */
    image: readPinnedImage(path.join(imageDir, "homeassistant/Dockerfile")),
    imageSecretName: "homeassistant/images",
    configDir: "/ha/config",
    httpPort: 8123,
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
} as const;
