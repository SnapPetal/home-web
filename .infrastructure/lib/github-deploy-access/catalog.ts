import * as fs from "fs";
import * as path from "path";

/** Account that owns every GitHub deploy role in this app. */
export const ACCOUNT = "664759038511";
export const REGION = "us-east-1";
export const OIDC_HOST = "token.actions.githubusercontent.com";
export const PROVIDER_ARN = `arn:aws:iam::${ACCOUNT}:oidc-provider/${OIDC_HOST}`;

const ROOT = path.join(__dirname, "../../github-deploy-access/live");

export interface AttachedManagedPolicy {
  readonly PolicyName: string;
  readonly PolicyArn: string;
  readonly PolicyPath: string;
  readonly PolicyDescription: string;
  readonly DefaultVersionId: string;
  readonly PolicyDocument: Record<string, unknown>;
}

export interface RoleSnapshot {
  readonly RoleName: string;
  readonly Path: string;
  readonly MaxSessionDuration: number;
  readonly Description: string;
  readonly AssumeRolePolicyDocument: Record<string, unknown>;
  readonly Tags: ReadonlyArray<{
    readonly Key: string;
    readonly Value: string;
  }>;
  readonly InlinePolicies: Record<string, Record<string, unknown>>;
  readonly AttachedManagedPolicies: readonly AttachedManagedPolicy[];
}

export interface ProviderSnapshot {
  readonly Url: string;
  readonly ClientIDList: readonly string[];
  readonly ThumbprintList: readonly string[];
}

export interface StackRecord {
  readonly stackName: string;
  readonly snapshot?: string;
  readonly provider?: string;
}

export function loadJson<T>(fileName: string): T {
  return JSON.parse(fs.readFileSync(path.join(ROOT, fileName), "utf8")) as T;
}

export function stackRecords(): readonly StackRecord[] {
  return loadJson<StackRecord[]>("stacks.json");
}

export function roleSnapshot(fileName: string): RoleSnapshot {
  return loadJson<RoleSnapshot>(fileName);
}

export function providerSnapshot(): ProviderSnapshot {
  const record = stackRecords().find((stack) => stack.provider);
  if (!record?.provider) {
    throw new Error("stacks.json has no OIDC provider");
  }
  return loadJson<ProviderSnapshot>(record.provider);
}
