# Adopting GitHub deploy roles

This app is `bin/github-deploy-access.ts`. It synthesizes one stack per live
role, plus `github-oidc-provider-stack`. Documents are the sanitized read in
`live/`. Every role and the provider has `DeletionPolicy` and
`UpdateReplacePolicy` `Retain`. Every stack output `AdoptionGate` is
`blocked`. `ready.json` is empty, so `deployment/deploy_github_access.py`
does not call `cdk deploy` and does not create anything.

Do not open a gate in this change. Account `664759038511`, region `us-east-1`.

The main app still synthesizes `GitHubActionsHomeWebProdDeploy` and
`GitHubActionsPersonalWebProdDeploy` in `github-oidc-stack` and
`personal-web-github-oidc-stack`. However, on 2026-11-22 the live stacks held
only `CDKMetadata`: their roles had been retained and released. Do not deploy
these synthesized stacks as-is: creating the existing named roles will fail.
Their policies import CloudFront distribution ARNs, so re-adoption needs a
separate reviewed migration that preserves exports and the existing roles.
The `home-web-entry-stack` and `personal-web-entry-stack` snapshots in this
app are preparation only: neither role has been imported into those stacks.
Their gates remain blocked. The main app still synthesizes the old role
definitions and the CloudFront references; do not remove those references
without preserving the live exports and checking their importers.

Before any import, re-read each live role and all its inline policies, tags,
attached policies, and permissions boundary and compare them to the snapshot.
Review an `IMPORT` change set containing only the intended existing role, with
Retain policies, and verify its role ID and drift afterwards. Never create a
new role or deploy either old OIDC stack as a substitute for import.

On 2026-11-22, the two retired Mailcow/OpenCloud MCP publishing statements were
removed from the live HomeWeb deployment role with
`deployment/retire_mcp_role_permissions.py`. That script verifies the exact
statements, checks a reviewed policy hash, saves a local backup and verifies
that all other statements remain unchanged. It does not import the role or
modify the other inline policies. The role remains outside CloudFormation.
The backup is sensitive operational material; compare the current live policy
before restoring it so a rollback does not overwrite subsequent changes.

## Imported on 2026-11-14

Around 9:30 PM America/Chicago, every role was imported live into its own
stack with CloudFormation `IMPORT` change sets. All 11 stacks are
`IMPORT_COMPLETE`, termination protection is on, drift is `IN_SYNC`, and
every role kept its `RoleId`. The adoption gates stay `blocked`. `ready.json`
stays empty. Opening a gate is a separate reviewed change.

The import templates used logical ids `Role`, `BibleVerseProviderReadGuard`,
and `GithubOidcProvider`. They left out `CDKMetadata` and the `AdoptionGate`
output. The first gated `cdk deploy` adds those two and does not touch the
roles.

`live/FaithHomeCfnExecution.json` lists each of the six Faith function ARNs
and the same ARN with the `:$LATEST` suffix. `MaintainSixExistingFunctions`
puts those twelve ARNs on `Resource`. `DenyForeignMaintainSixExistingFunctions`
puts the same twelve on `NotResource`, bare ARNs first, then the qualified
ones. CloudFormation calls `lambda:UpdateFunctionCode` on the `:$LATEST`
ARN, so the synthesized policy keeps both forms.

| Stack | Holds | Logical ids |
| --- | --- | --- |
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

## Re-read before you open a gate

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
`ready.json`. The first gated `cdk deploy` adds `CDKMetadata` and the
`AdoptionGate` output and does not touch the roles.

## Follow-up: IAM users

Do not migrate these here. `tbecker` stays out.
This is a historical list, not a verified live inventory. The retired MCP
users and their credentials are externally managed; removing CDK policies does
not delete them.

On 2026-11-22, the Mailcow and OpenCloud MCP containers were removed, their
apply timers disabled, and their user access keys deactivated. The server
configuration removed from service was backed up under
`/var/lib/homeweb-retired-mcp/` on each host. The IAM users, inactive keys and
MCP secrets still exist; the old MCP unit files and credentials on disk remain
but are not running. `grok-mcp-readonly` and its key also remain.
`muse-readonly` remains with read-only access despite its removal from the
template.

`cloudflare-s3v-explorer`, `ente-s3-user`, `ente-ses-smtp`, `grok-mcp-readonly`,
`homeassistant-instance`, `homeweb-services-user`, `mailcow-instance`,
`mailcow-mcp`, `mailcow-ses-smtp`, `onlyoffice-instance`, `opencloud-instance`,
`opencloud-mcp`, `opencloud-s3`, `personal-web-instance`, `vaultwarden-instance`,
`vaultwarden-ses-smtp`.
