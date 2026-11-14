import * as cdk from "aws-cdk-lib";
import * as iam from "aws-cdk-lib/aws-iam";
import { roleSnapshot, type RoleSnapshot } from "./catalog";

export interface LiveRoleStackProps extends cdk.StackProps {
  readonly snapshotFile: string;
}

/**
 * One existing role, imported later. The template copies the live trust,
 * inline policies, attached customer managed policies, and tags. The
 * adoption gate stays blocked, so the deploy workflow does not create it.
 */
export class LiveRoleStack extends cdk.Stack {
  public readonly role: iam.CfnRole;

  constructor(scope: cdk.App, id: string, props: LiveRoleStackProps) {
    super(scope, id, props);
    const snapshot = roleSnapshot(props.snapshotFile);
    this.role = new iam.CfnRole(this, "Role", {
      roleName: snapshot.RoleName,
      path: snapshot.Path,
      maxSessionDuration: snapshot.MaxSessionDuration,
      description: snapshot.Description || undefined,
      assumeRolePolicyDocument: snapshot.AssumeRolePolicyDocument,
      policies: Object.entries(snapshot.InlinePolicies).map(
        ([policyName, policyDocument]) => ({ policyName, policyDocument }),
      ),
      tags:
        snapshot.Tags.length === 0
          ? undefined
          : snapshot.Tags.map((tag) => ({ key: tag.Key, value: tag.Value })),
    });
    retain(this.role);
    for (const attached of snapshot.AttachedManagedPolicies) {
      addManagedPolicy(this, this.role, attached);
    }
    new cdk.CfnOutput(this, "AdoptionGate", { value: "blocked" });
  }
}

function addManagedPolicy(
  stack: cdk.Stack,
  role: iam.CfnRole,
  policy: RoleSnapshot["AttachedManagedPolicies"][number],
): void {
  const managed = new iam.CfnManagedPolicy(stack, policy.PolicyName, {
    managedPolicyName: policy.PolicyName,
    path: policy.PolicyPath,
    description: policy.PolicyDescription || undefined,
    policyDocument: policy.PolicyDocument,
    roles: [role.ref],
  });
  retain(managed);
}

function retain(resource: cdk.CfnResource): void {
  resource.cfnOptions.deletionPolicy = cdk.CfnDeletionPolicy.RETAIN;
  resource.cfnOptions.updateReplacePolicy = cdk.CfnDeletionPolicy.RETAIN;
}
