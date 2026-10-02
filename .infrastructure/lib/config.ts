/**
 * Shared configuration constants for HomeWeb CDK stacks.
 * Centralized to avoid duplication and make updates easier.
 */
export const CONFIG = {
  /** AWS account ID for deployment */
  account: "664759038511",

  /** Primary AWS region */
  region: "us-east-1" as const,

  /** Alert email for SNS notifications */
  alertEmail: "thon.becker@gmail.com",

  /** Primary domain for services */
  domain: "thonbecker.com",

  /** CDN subdomain */
  cdnDomain: "cdn.thonbecker.com",

  /** Lightsail instance name for monitoring */
  lightsailInstanceName: "selfhosted-stack",

  /**
   * SearXNG on a Lightsail container service.
   * Names are shared by the stack outputs and `.infrastructure/searxng/deploy.sh`.
   */
  searxng: {
    /** Public hostname. The Cloudflare Access app "search" stays in front of it. */
    domainName: "search.thonbecker.biz",
    serviceName: "searxng",
    certificateName: "search-thonbecker-biz",
    secretName: "searxng/secret",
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
   * Vaultwarden on a Lightsail container service.
   * Names are shared with `.infrastructure/vaultwarden/deploy.sh`.
   * Lightsail containers have no persistent disk, so the database is Postgres
   * and files are S3.
   */
  vaultwarden: {
    domainName: "vault.thonbecker.biz",
    serviceName: "vaultwarden",
    certificateName: "vault-thonbecker-biz",
    repositoryName: "vaultwarden",
    runtimeSecretName: "vaultwarden/runtime",
    s3SecretName: "vaultwarden-s3-user-secret-key",
    bucketName: "vaultwarden-data-thonbecker",
    containerPort: 80,
    healthCheckPath: "/alive",
    /** Existing Lightsail managed Postgres. This stack does not create it. */
    databaseName: "personal-database",
    databaseDbName: "vaultwarden",
    /** Tag compiled with the s3 feature. The published image omits that feature. */
    version: "1.37.3",
  },
} as const;
