# Adopting GitHub deploy roles

This app is `bin/github-deploy-access.ts`. It synthesizes one stack per live
role, plus `github-oidc-provider-stack`. Documents are the sanitized read in
`live/`. Every role and the provider has `DeletionPolicy` and
`UpdateReplacePolicy` `Retain`. Every stack output `AdoptionGate` is
`blocked`. `ready.json` is empty, so `deployment/deploy_github_access.py`
does not call `cdk deploy` and does not create anything. The assembly checker
also requires these values; changing `ready.json` alone cannot open a gate.

Do not open a gate in this change. Account `664759038511`, region `us-east-1`.

`GitHubActionsHomeWebProdDeploy` and `GitHubActionsPersonalWebProdDeploy` were
imported into `home-web-entry-stack` and `personal-web-entry-stack` on
2026-11-15 UTC. Both stacks retain their roles and have termination protection.
Their gates remain blocked. The old `github-oidc-stack` and
`personal-web-github-oidc-stack` contained only metadata and unexported role
ARN outputs; both placeholders were removed. The main app keeps the existing
CloudFront distribution exports.

On 2026-11-22, the two retired Mailcow/OpenCloud MCP publishing statements were
removed from the live HomeWeb deployment role. The prior policy was backed up,
and all other statements were verified unchanged. On the same day the
`home-web-entry-stack` template was reconciled with the live role using a
change set that modified only its inline policies without replacement.
Both entry stacks passed fresh drift detection, and the roles kept their IDs.
The backup is sensitive operational material; compare the current live policy
before restoring it so a rollback does not overwrite subsequent changes.

Later on 2026-11-22, `home-web-entry-stack`, `personal-web-entry-stack`, and
`github-oidc-provider-stack` were reconciled with the synthesized templates.
Their reviewed change sets added CDK metadata and outputs and reordered the
two roles' tags; they did not change trust or permissions. Both role IDs and
the provider identity were unchanged, and all three passed drift detection.
The `bible-verse-cdk-deploy-stack` also had a stale inline-policy template.
Its live policy matched the committed snapshot. A separate reviewed change
set updated the template to that existing policy without replacing the role;
the role ID was unchanged and drift returned to `IN_SYNC`.
The other imported access stacks were then reconciled one at a time using
metadata and tag-order-only change sets. Each retained its existing role or
provider identity, and passed drift detection after the update.

The snapshots contain concrete CloudFront distribution ARNs. If either
distribution is intentionally replaced, update the corresponding live
publishing permission and snapshot through a separately reviewed migration.
The preserved exports alone do not update a snapshot's ARN.

## Imported on 2026-11-14

Around 9:30 PM America/Chicago, every role was imported live into its own
stack with CloudFormation `IMPORT` change sets. At the time all 13 stacks were
`IMPORT_COMPLETE`, termination protection is on, drift is `IN_SYNC`, and
every role kept its `RoleId`. The adoption gates stay `blocked`. `ready.json`
stays empty. Enabling automated role updates requires a separately reviewed
change to the CDK outputs, assembly checker, deployment safeguards, and tests.
The HomeWeb deploy role can assume the shared CDK bootstrap deployment role,
which can pass a CloudFormation execution role with `AdministratorAccess`;
automatic IAM updates must not be enabled without reviewing that authority
and the effect on every repository using these roles.

The import templates used logical ids `Role`, `BibleVerseProviderReadGuard`,
and `GithubOidcProvider`. They left out `CDKMetadata` and the `AdoptionGate`
output; all 13 access stacks have since been reconciled. Review every future
change set before applying it; do not assume it contains only metadata.

`live/FaithHomeCfnExecution.json` lists each of the six Faith function ARNs
and the same ARN with the `:$LATEST` suffix. `MaintainSixExistingFunctions`
puts those twelve ARNs on `Resource`. `DenyForeignMaintainSixExistingFunctions`
puts the same twelve on `NotResource`, bare ARNs first, then the qualified
ones. CloudFormation calls `lambda:UpdateFunctionCode` on the `:$LATEST`
ARN, so the synthesized policy keeps both forms.

| Stack | Holds | Logical ids |
| --- | --- | --- |
| `home-web-entry-stack` | `GitHubActionsHomeWebProdDeploy` | `Role` |
| `personal-web-entry-stack` | `GitHubActionsPersonalWebProdDeploy` | `Role` |
| `atlas-bedrock-invoke-stack` | `GitHubActionsAtlasBedrockInvoke` | `Role` |
| `github-oidc-provider-stack` | GitHub OIDC provider `token.actions.githubusercontent.com` | `GithubOidcProvider` |
| `faith-home-entry-stack` | `GitHubActionsFaithHomeWebProdDeploy` | `Role` |
| `faith-home-cdk-deploy-stack` | `FaithHomeCdkDeploy` | `Role` |
| `faith-home-file-publisher-stack` | `FaithHomeCdkFilePublisher` | `Role` |
| `faith-home-cfn-execution-stack` | `FaithHomeCfnExecution` | `Role` |
| `bible-verse-entry-stack` | `GitHubActionsBibleVerseProdDeploy` | `Role` |
| `bible-verse-cdk-deploy-stack` | `BibleVerseCdkDeploy` | `Role` |
| `bible-verse-file-publisher-stack` | `BibleVerseCdkFilePublisher` | `Role` |
| `bible-verse-cfn-execution-stack` | `BibleVerseCfnExecution` and customer managed policy `BibleVerseProviderReadGuard` | `Role`, `BibleVerseProviderReadGuard` |
| `legacy-nursery-entry-stack` | `GitHubActionsLegacyNurseryDeploy` | `Role` |

## Where the roles came from

Snapshots drop `RoleId`, `CreateDate`, `PolicyId`, and `UpdateDate`. Policy
documents, trusts, names, descriptions, paths, session length, and tags stay.
`live/ownership.json` records the same prior stacks.

| Role | Prior owner | This stack |
| --- | --- | --- |
| `GitHubActionsHomeWebProdDeploy` | `github-oidc-stack`; retained and released. | `home-web-entry-stack`. Imported 2026-11-14 local time. Gate blocked. |
| `GitHubActionsPersonalWebProdDeploy` | `personal-web-github-oidc-stack`; retained and released. | `personal-web-entry-stack`. Imported 2026-11-14 local time. Gate blocked. |
| `GitHubActionsFaithHomeWebProdDeploy` | `faith-home-github-oidc-stack`, logical id `GithubDeployRoleB0CF66A5`. Inline policy `GithubDeployRoleDefaultPolicyE8F540D1` is an `AWS::IAM::Policy` on the role, not a managed policy. Retain was set, then the role was released. The stack was not deleted. It now holds only `CDKMetadata`. | `faith-home-entry-stack`. Imported 2026-11-14. Gate blocked. |
| `GitHubActionsBibleVerseProdDeploy` | `bible-verse-github-oidc-stack`, logical id `GithubDeployRoleB0CF66A5`. Inline policy `GithubDeployRoleDefaultPolicyE8F540D1` is an `AWS::IAM::Policy` on the role, not a managed policy. Physical name `bible-Githu-IssBQ7VDyD1X`. Retain was set, then the role was released. The stack was not deleted. It now holds only `CDKMetadata`. | `bible-verse-entry-stack`. Imported 2026-11-14. Gate blocked. |
| `GitHubActionsLegacyNurseryDeploy` | `LegacyNurseryGithubOidc`, logical id `GithubDeployRoleB0CF66A5`. Inline policy `GithubDeployRoleDefaultPolicyE8F540D1` is an `AWS::IAM::Policy` on the role, not a managed policy. Physical name `Legac-Githu-AiZym0AXxYe7`. Retain was set, then the role was released. The stack was not deleted. It now holds only `CDKMetadata`. Legacy Nursery is beta. Do not tighten this role in the same change as Faith or Bible. | `legacy-nursery-entry-stack`. Imported 2026-11-14. Gate blocked. |
| `FaithHomeCdkDeploy`, `FaithHomeCdkFilePublisher`, `FaithHomeCfnExecution` | `faith-home-isolation-foundation`. That stack had Retain. The roles were removed from it. It still holds its buckets and boundary policies. | One stack each. Imported 2026-11-14. Gates blocked. |
| `BibleVerseCdkDeploy`, `BibleVerseCdkFilePublisher`, `BibleVerseCfnExecution`, `BibleVerseProviderReadGuard` | `bible-verse-isolation-foundation`. That stack had Retain. The roles and `BibleVerseProviderReadGuard` were removed from it. It still holds its buckets and boundary policies. The managed policy default version is `v3`. | One stack each. The execution stack includes that managed policy. Imported 2026-11-14. Gates blocked. |
| `GitHubActionsAtlasBedrockInvoke` | Hand-made. No prior CloudFormation stack. | `atlas-bedrock-invoke-stack`. Imported 2026-11-14. Gate blocked. |
| OIDC provider `token.actions.githubusercontent.com` | Hand-made. Client id `sts.amazonaws.com`. Thumbprint `9514f4ed3c841c96c43def0f0acbf177405ded12`. | `github-oidc-provider-stack`. CloudFormation requires the `https://` URL form. Imported 2026-11-14. Gate blocked. |

On each entry role, `GithubDeployRoleDefaultPolicyE8F540D1` is the logical id
of an `AWS::IAM::Policy`. That resource is an inline policy on the role. It
is not a customer managed policy. `list-attached-role-policies` on the entry
roles was empty. `bible-Githu-IssBQ7VDyD1X` and `Legac-Githu-AiZym0AXxYe7` are
the physical names of those inline policies, not managed policies to delete.

The old OIDC stacks (`faith-home-github-oidc-stack`,
`bible-verse-github-oidc-stack`, and `LegacyNurseryGithubOidc`) were set to
Retain first, then released. They were not deleted. Each now holds only
`CDKMetadata`.

## Reviewed access changes

Routine deployments only synthesize and check these stacks. For a deliberate
role or provider change, update the appropriate snapshot, review the trust and
permissions with the affected repository owners, and synthesize the access app
from `.infrastructure/`:

```bash
pnpm cdk synth --app "npx ts-node --prefer-ts-exts bin/github-deploy-access.ts" --output cdk.out.github-deploy-access
python3 deployment/manage_github_access.py prepare STACK_NAME cdk.out.github-deploy-access
```

The prepare command prints the live-to-proposed template diff, creates an
update change set with the operator's AWS credentials, and prints its changes
and ARN. Review the complete diff and change set, including permission and
trust changes, before applying. With the same reviewed assembly:

```bash
python3 deployment/manage_github_access.py apply STACK_NAME cdk.out.github-deploy-access --change-set CHANGE_SET_ARN
```

The tool checks the account, protected stack and resource identities,
termination protection, drift, retained resources, template equality and
replacement flags. It refuses create, delete and replacement changes, then
checks drift and the role, provider or managed-policy IDs after an update.
It does not approve permission changes or protect clients from a deliberately
incorrect policy; review remains essential. It rejects a stack with an existing
CloudFormation execution role rather than silently using that role. A failed
CloudFormation update requires investigating the stack status before retrying.
Remove an abandoned change set with `aws cloudformation delete-change-set`.
The tool supports all stacks listed in `live/stacks.json`, one at a time.

For further live inspection:

```bash
aws iam get-role --role-name ROLE --output json
aws iam list-role-tags --role-name ROLE --output json
aws iam list-role-policies --role-name ROLE --output json
aws iam list-attached-role-policies --role-name ROLE --output json
aws iam get-role-policy --role-name ROLE --policy-name POLICY_NAME --output json > /tmp/role-policy.json
python3 .infrastructure/deployment/diff_iam_document.py /tmp/role-policy.json LIVE_SNAPSHOT.json
```

`diff_iam_document.py` compares one policy document. A snapshot file is the
whole role, so diff an extracted `InlinePolicies` document, not the snapshot
itself. `cdk-deploy-change-set-statements.json` is still a statement patch.
The diff script rejects it.

For `BibleVerseProviderReadGuard`:

```bash
aws iam get-policy-version \
  --policy-arn arn:aws:iam::664759038511:policy/BibleVerseProviderReadGuard \
  --version-id v3 --query PolicyVersion.Document --output json
```

The import change sets were type `IMPORT`. They did not create, replace, or
delete the role. Leave `AdoptionGate` blocked and leave every stack out of
`ready.json`. Future updates must be reviewed as CloudFormation change sets
against the current live stack, including the resource replacement flags and
IAM policy changes. The gates remain blocked for routine CI; the reviewed
operator path above is separate.

## Retired access cleanup

On 2026-11-22, the Mailcow and OpenCloud MCP containers were removed and their
apply timers disabled. Server configuration backups remain under
`/var/lib/homeweb-retired-mcp/`. On 2026-11-24, the disabled MCP units, apply
scripts, host credential files, inactive proxy configuration, and MCP-only TLS
files were removed. The OpenCloud nginx backup was converted from a symlink to
a copy before removing its target. The backups remain on both hosts.

The retired `mailcow-mcp`, `opencloud-mcp`, `grok-mcp-readonly`, and
`muse-readonly` IAM users and their keys were deleted. The retired
`opencloud-mcp-stack` was deleted after confirming it contained no server
resources, retained its user, key, secrets, and repository, and had no exports.
Its MCP-only IAM policies were removed by CloudFormation.

The seven Secrets Manager secrets named `mailcow/mcp-app-password`,
`mailcow/mcp-origin`, `mailcow/mcp-aws`, `mailcow/mcp-image`,
`opencloud/mcp-app-token`, `opencloud/mcp-aws`, and `opencloud/mcp-image` were
scheduled for deletion with a 30-day recovery window ending 2026-12-22.
Scheduling deletion does not revoke the underlying Mailcow app password or
OpenCloud app token. On 2026-11-22 the OpenCloud MCP token was matched to the
stored secret and revoked through the token-management API; the credential
subsequently returned HTTP 401. Other OpenCloud tokens were not revoked. The
secret's recovery window was restarted and ends 2026-12-22.

A read-only check on 2026-11-22 found no entries in Mailcow's `app_passwd`
table, but did not establish whether the stored credential was a mailbox
password. Its service-side status remains unverified. Do not reset a mailbox
password as a shortcut.
The retained `mailcow-mcp` and `opencloud-mcp` ECR repositories and their
images were deleted on 2026-11-24. No Mailcow, OpenCloud, or database data was
deleted.
