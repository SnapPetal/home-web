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
} as const;
