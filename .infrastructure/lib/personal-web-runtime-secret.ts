import * as fs from "fs";
import * as path from "path";

const stackPath = path.join(__dirname, "personal-site-stack.ts");

let checked = false;

/**
 * Synth fails if a deploy would let CloudFormation republish
 * personal-web/runtime.
 */
export function assertPersonalWebRuntimeSecretStays(): void {
  if (checked) {
    return;
  }
  const stack = fs.readFileSync(stackPath, "utf8");
  for (const line of [
    'dbHost: "REPLACE_ME"',
    'dbPort: "5432"',
    'dbName: "dbmaster"',
    'dbUser: "REPLACE_ME"',
    'dbPassword: "REPLACE_ME"',
    'awsAccessKeyId: "REPLACE_ME"',
    'awsSecretAccessKey: "REPLACE_ME"',
    "awsRegion: CONFIG.region",
    'nextcloudUsername: "REPLACE_ME"',
    'nextcloudAppPassword: "REPLACE_ME"',
    'cfAccessIssuer: "REPLACE_ME"',
    'cfAccessAudience: "REPLACE_ME"',
    'cfAccessAdminEmail: "thon.becker@gmail.com"',
    'perenualApiKey: "REPLACE_ME"',
    'posthogEnabled: "false"',
    'posthogApiKey: ""',
    'posthogProjectToken: ""',
    'originCert: "REPLACE_ME"',
    'originKey: "REPLACE_ME"',
    'cutoverReady: "no"',
    'generateStringKey: "generatedUnused"',
    "excludePunctuation: true",
    "passwordLength: 32",
  ]) {
    if (!stack.includes(line)) {
      throw new Error(
        `personal-web/runtime SecretStringTemplate must stay unchanged (${line}). A change publishes a new secret version.`,
      );
    }
  }
  checked = true;
}
