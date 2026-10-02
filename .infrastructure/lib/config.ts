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
} as const;
