import * as cdk from "aws-cdk-lib";
import * as iam from "aws-cdk-lib/aws-iam";
import { Construct } from "constructs";
import {
  ACCOUNT,
  OIDC_HOST,
  PROVIDER_ARN,
  type RepoRecord,
  entryPolicyDocument,
} from "./catalog";

export interface RepoDeployAccessStackProps extends cdk.StackProps {
  readonly repo: RepoRecord;
}

/**
 * One stack for one repository's GitHub entry role. Chained roles are
 * included only when their committed document is the full live policy.
 */
export class RepoDeployAccessStack extends cdk.Stack {
  public readonly entryRole: iam.CfnRole;

  constructor(scope: Construct, id: string, props: RepoDeployAccessStackProps) {
    super(scope, id, props);
    const repo = props.repo;
    if (!repo.synthesize || !repo.entryPolicyName || !repo.entryPolicyFile) {
      throw new Error(`${repo.id} is not a synthesized entry role`);
    }
    if (repo.subjects.length === 0) {
      throw new Error(`${repo.id} has no OIDC subjects`);
    }

    this.entryRole = new iam.CfnRole(this, "EntryRole", {
      roleName: repo.entryRoleName,
      description: `GitHub Actions deploy role for ${repo.repository} (${repo.environment ?? "ref"})`,
      maxSessionDuration: 3600,
      assumeRolePolicyDocument: trustPolicy(repo.subjects),
      policies: [
        {
          policyName: repo.entryPolicyName,
          policyDocument: entryPolicyDocument(repo),
        },
      ],
    });
    retain(this.entryRole);

    for (const chained of repo.chained) {
      if (chained.complete) {
        throw new Error(
          `${chained.roleName} is marked complete but this app has no trust document for it`,
        );
      }
    }

    new cdk.CfnOutput(this, "AdoptionGate", {
      value: repo.verified ? "open" : "blocked",
    });
    new cdk.CfnOutput(this, "EntryRoleArn", {
      value: this.entryRole.attrArn,
    });
  }
}

function trustPolicy(subjects: readonly string[]): Record<string, unknown> {
  return {
    Version: "2012-10-17",
    Statement: [
      {
        Effect: "Allow",
        Principal: { Federated: PROVIDER_ARN },
        Action: "sts:AssumeRoleWithWebIdentity",
        Condition: {
          StringEquals: {
            [`${OIDC_HOST}:aud`]: "sts.amazonaws.com",
            [`${OIDC_HOST}:sub`]:
              subjects.length === 1 ? subjects[0] : [...subjects],
          },
        },
      },
    ],
  };
}

function retain(resource: cdk.CfnResource): void {
  resource.cfnOptions.deletionPolicy = cdk.CfnDeletionPolicy.RETAIN;
  resource.cfnOptions.updateReplacePolicy = cdk.CfnDeletionPolicy.RETAIN;
}

/** Used by the provider stack. Kept here so the account id has one definition. */
export const PROVIDER_ACCOUNT = ACCOUNT;
