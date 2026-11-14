import * as fs from "fs";
import * as path from "path";

/** Account that owns every GitHub deploy role in this app. */
export const ACCOUNT = "664759038511";
export const REGION = "us-east-1";
export const OIDC_HOST = "token.actions.githubusercontent.com";
export const PROVIDER_ARN = `arn:aws:iam::${ACCOUNT}:oidc-provider/${OIDC_HOST}`;

const ROOT = path.join(__dirname, "../../github-deploy-access");

export interface ChainedRoleRecord {
  /** Live role name. Not synthesized while `complete` is false. */
  readonly roleName: string;
  readonly policyName?: string;
  /** Path under github-deploy-access/, relative to that directory. */
  readonly documentFile?: string;
  /**
   * True only when the committed file is the entire live identity policy
   * and the trust policy, not a statement patch.
   */
  readonly complete: boolean;
  readonly management: "handmade" | "cloudformation-foreign" | "unknown";
  readonly notes: string;
}

export interface RepoRecord {
  readonly id: string;
  readonly stackName: string;
  readonly repository: string;
  readonly ownerId: string;
  readonly repoId: string;
  /** Omitted when the role trusts a branch ref instead of an environment. */
  readonly environment?: string;
  /** Exact `token.actions.githubusercontent.com:sub` values, in trust order. */
  readonly subjects: readonly string[];
  readonly entryRoleName: string;
  readonly entryPolicyFile?: string;
  /**
   * Inline policy name on the entry role. Unverified names must stay
   * `verified: false` until `aws iam list-role-policies` matches.
   */
  readonly entryPolicyName?: string;
  /** When false, this repo is recorded but this app does not create a stack. */
  readonly synthesize: boolean;
  /** Open the deploy gate only after the adoption runbook's diff is empty. */
  readonly verified: boolean;
  readonly management:
    | "cloudformation-homeweb"
    | "cloudformation-foreign"
    | "handmade"
    | "unknown";
  readonly existingStackNames: readonly string[];
  readonly chained: readonly ChainedRoleRecord[];
  readonly notes: string;
}

function environmentSubjects(
  repository: string,
  ownerId: string,
  repoId: string,
  environment: string,
  immutableFirst: boolean,
): string[] {
  const [owner, repo] = repository.split("/");
  const immutable = `repo:${owner}@${ownerId}/${repo}@${repoId}:environment:${environment}`;
  const name = `repo:${repository}:environment:${environment}`;
  return immutableFirst ? [immutable, name] : [name, immutable];
}

/**
 * One object per repository. Adding a repo is another object in this list.
 * A synthesized repo publishes an entry role. Chained roles are synthesized
 * only when their own `complete` flag is true.
 */
export const REPOS: readonly RepoRecord[] = [
  {
    id: "home-web",
    stackName: "github-oidc-stack",
    repository: "SnapPetal/home-web",
    ownerId: "6395602",
    repoId: "323208810",
    environment: "production",
    subjects: environmentSubjects(
      "SnapPetal/home-web",
      "6395602",
      "323208810",
      "production",
      true,
    ),
    entryRoleName: "GitHubActionsHomeWebProdDeploy",
    synthesize: false,
    verified: true,
    management: "cloudformation-homeweb",
    existingStackNames: ["github-oidc-stack"],
    chained: [],
    notes:
      "Already the github-oidc-stack in bin/homeweb.ts. Its policy imports CloudFront distribution ARNs from ente-stack and personal-site-stack, so this app does not synthesize a second copy.",
  },
  {
    id: "personal-web",
    stackName: "personal-web-github-oidc-stack",
    repository: "SnapPetal/personal-web",
    ownerId: "6395602",
    repoId: "929186278",
    environment: "production",
    subjects: environmentSubjects(
      "SnapPetal/personal-web",
      "6395602",
      "929186278",
      "production",
      true,
    ),
    entryRoleName: "GitHubActionsPersonalWebProdDeploy",
    synthesize: false,
    verified: true,
    management: "cloudformation-homeweb",
    existingStackNames: ["personal-web-github-oidc-stack"],
    chained: [],
    notes:
      "Already personal-web-github-oidc-stack in bin/homeweb.ts. personal-web has no CDK app of its own. The policy imports the personal-site distribution ARN.",
  },
  {
    id: "faith-home",
    stackName: "faith-home-github-deploy-access-stack",
    repository: "SnapPetal/faith-home-restoration-web",
    ownerId: "6395602",
    repoId: "511735399",
    environment: "production",
    subjects: environmentSubjects(
      "SnapPetal/faith-home-restoration-web",
      "6395602",
      "511735399",
      "production",
      true,
    ),
    entryRoleName: "GitHubActionsFaithHomeWebProdDeploy",
    entryPolicyFile: "policies/faith-home/entry-policy.json",
    entryPolicyName: "faith-entry-policy",
    synthesize: true,
    verified: false,
    management: "unknown",
    existingStackNames: [],
    chained: [
      {
        roleName: "FaithHomeCdkDeploy",
        policyName: "FaithHomeCdkDeployPolicy",
        documentFile:
          "policies/faith-home/cdk-deploy-change-set-statements.json",
        complete: false,
        management: "handmade",
        notes:
          "Inline policy. The committed file replaces only the change-set statements, including DescribeChangeSet on the faith-home-app-stack ARN. The rest of the live policy is not in git.",
      },
      {
        roleName: "FaithHomeCdkFilePublisher",
        complete: false,
        management: "handmade",
        notes:
          "Referenced by the Faith synthesizer. No policy document is in git.",
      },
      {
        roleName: "FaithHomeCfnExecution",
        complete: false,
        management: "handmade",
        notes:
          "CloudFormation execution role for faith-home-app-stack. No policy document is in git.",
      },
    ],
    notes:
      "faith-home.ts does not instantiate GithubOidcStack. The entry policy JSON is the reviewed document. Whether the live role is inline, a managed policy, or already in a stack has to be read before import. The entry policy name in this app is not verified.",
  },
  {
    id: "bible-verse",
    stackName: "bible-verse-github-deploy-access-stack",
    repository: "SnapPetal/bible-verse",
    ownerId: "6395602",
    repoId: "395871434",
    environment: "production",
    subjects: environmentSubjects(
      "SnapPetal/bible-verse",
      "6395602",
      "395871434",
      "production",
      true,
    ),
    entryRoleName: "GitHubActionsBibleVerseProdDeploy",
    entryPolicyFile: "policies/bible-verse/entry-policy.json",
    entryPolicyName: "bible-entry-policy",
    synthesize: true,
    verified: false,
    management: "cloudformation-foreign",
    existingStackNames: ["bible-verse-github-oidc-stack"],
    chained: [
      {
        roleName: "BibleVerseCdkDeploy",
        complete: false,
        management: "handmade",
        notes:
          "Permission document is bible-verse .infrastructure/deployment/release-policies/BibleVerseCdkDeploy.json. Trust is not in git, so this app does not synthesize the role.",
      },
      {
        roleName: "BibleVerseCdkFilePublisher",
        complete: false,
        management: "handmade",
        notes: "No permission or trust document is committed.",
      },
      {
        roleName: "BibleVerseCfnExecution",
        policyName: "FoundationStagedPolicy",
        complete: false,
        management: "handmade",
        notes:
          "Inline FoundationStagedPolicy plus managed policy BibleVerseProviderReadGuard are in bible-verse release-policies, pinned by executor-pair.json. Trust is not in git, so this app does not synthesize the role.",
      },
    ],
    notes:
      "bibleverse.ts instantiates bible-verse-github-oidc-stack, so the entry role may already belong to that stack in the bible-verse app. Import it here only after that stack retains and releases the role. The entry policy name in this app is not verified.",
  },
  {
    id: "legacy-nursery",
    stackName: "legacy-nursery-github-deploy-access-stack",
    repository: "SnapPetal/legacy-nursery",
    ownerId: "6395602",
    repoId: "1399010420",
    environment: "production",
    subjects: environmentSubjects(
      "SnapPetal/legacy-nursery",
      "6395602",
      "1399010420",
      "production",
      false,
    ),
    entryRoleName: "GitHubActionsLegacyNurseryDeploy",
    entryPolicyFile: "policies/legacy-nursery/entry-policy.json",
    entryPolicyName: "legacy-entry-policy",
    synthesize: true,
    verified: false,
    management: "unknown",
    existingStackNames: ["LegacyNurseryGithubOidc"],
    chained: [],
    notes:
      "legacy-nursery defines LegacyNurseryGithubOidc and tells an admin to deploy it once. cdk.json passes the existing provider ARN, so that stack does not create the provider. The live role may already be in that stack. Trust order is the name subject, then the immutable subject, matching that stack.",
  },
  {
    id: "atlas-agents",
    stackName: "atlas-agents-github-deploy-access-stack",
    repository: "SnapPetal/atlas-agents",
    ownerId: "6395602",
    repoId: "1449351807",
    subjects: [
      "repo:SnapPetal@6395602/atlas-agents@1449351807:ref:refs/heads/feature/agent-foundation",
    ],
    entryRoleName: "GitHubActionsAtlasBedrockInvoke",
    synthesize: false,
    verified: false,
    management: "handmade",
    existingStackNames: [],
    chained: [],
    notes:
      "docs/bedrock-oidc.md records the role, the single branch subject, audience sts.amazonaws.com, and non-streaming invocation of us.anthropic.claude-sonnet-4-6. The repo does not contain the IAM document. This app does not synthesize the role, because a guessed invoke policy would not match live.",
  },
];

export function loadDocument(relativeFile: string): Record<string, unknown> {
  const file = path.join(ROOT, relativeFile);
  return JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
}

export function synthesizedRepos(): readonly RepoRecord[] {
  return REPOS.filter((repo) => repo.synthesize);
}

export function entryPolicyDocument(repo: RepoRecord): Record<string, unknown> {
  if (!repo.entryPolicyFile) {
    throw new Error(`${repo.id} has no entry policy file`);
  }
  return loadDocument(repo.entryPolicyFile);
}
