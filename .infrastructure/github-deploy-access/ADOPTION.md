# Adopting GitHub deploy roles

This app is `bin/github-deploy-access.ts`. It synthesizes one stack per live
role, plus `github-oidc-provider-stack`. Documents are the sanitized read in
`live/`. Every role and the provider has `DeletionPolicy` and
`UpdateReplacePolicy` `Retain`. Every stack output `AdoptionGate` is
`blocked`. `ready.json` is empty, so `deployment/deploy_github_access.py`
does not call `cdk deploy` and does not create anything.

Do not run `cdk deploy` on a stack in this app that does not already exist.
Import it. Account `664759038511`, region `us-east-1`.

`GitHubActionsHomeWebProdDeploy` and `GitHubActionsPersonalWebProdDeploy`
stay in `github-oidc-stack` and `personal-web-github-oidc-stack`. Their
policies import CloudFront distribution ARNs. They are not in this app.

## What the live read showed

Snapshots drop `RoleId`, `CreateDate`, `PolicyId`, and `UpdateDate`. Policy
documents, trusts, names, descriptions, paths, session length, and tags stay.

| Role | Ownership | This stack |
| --- | --- | --- |
| `GitHubActionsBibleVerseProdDeploy` | `bible-verse-github-oidc-stack`, logical id `GithubDeployRoleB0CF66A5`. Managed policy resource `GithubDeployRoleDefaultPolicyE8F540D1`, physical name `bible-Githu-IssBQ7VDyD1X`. | `bible-verse-entry-stack`. Release the old stack first. |
| `GitHubActionsLegacyNurseryDeploy` | `LegacyNurseryGithubOidc`, logical id `GithubDeployRoleB0CF66A5`. Managed policy resource `GithubDeployRoleDefaultPolicyE8F540D1`, physical name `Legac-Githu-AiZym0AXxYe7`. | `legacy-nursery-entry-stack`. Release the old stack first. Legacy Nursery is beta. Do not tighten this role in the same change as Faith or Bible. |
| `GitHubActionsFaithHomeWebProdDeploy` | Unconfirmed. Tags include `ManagedBy=CDK`. The read had no `aws:cloudformation` tags, and the role is not in the two stacks above. A faith OIDC stack was not identified. | `faith-home-entry-stack`. Treat it as hand-made unless a later tag read names a stack. |
| `FaithHomeCdkDeploy`, `FaithHomeCdkFilePublisher`, `FaithHomeCfnExecution` | Hand-made. No CloudFormation tags. | One stack each. |
| `BibleVerseCdkDeploy`, `BibleVerseCdkFilePublisher`, `BibleVerseCfnExecution` | Hand-made. `BibleVerseCfnExecution` also has customer managed policy `BibleVerseProviderReadGuard` default version `v3`. | One stack each. The execution stack includes that managed policy. |
| `GitHubActionsAtlasBedrockInvoke` | Hand-made. | `atlas-bedrock-invoke-stack`. |
| OIDC provider `token.actions.githubusercontent.com` | Hand-made. Client id `sts.amazonaws.com`. Thumbprint `9514f4ed3c841c96c43def0f0acbf177405ded12`. | `github-oidc-provider-stack`. CloudFormation requires the `https://` URL form. |

The Bible and Legacy entry roles also have an inline policy named
`GithubDeployRoleDefaultPolicyE8F540D1`. `list-attached-role-policies` on
those entry roles was empty, so the CloudFormation managed policy in the old
stack is retained and not imported here. Do not delete `bible-Githu-IssBQ7VDyD1X`
or `Legac-Githu-AiZym0AXxYe7` as part of the release.

## Re-read before you import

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

## Release Bible from `bible-verse-github-oidc-stack`

Pause Bible deploys. The stack must be `UPDATE_COMPLETE` before you start.
This removes the role from that stack and leaves the role in the account.
Logical ids, from the live stack:

- `GithubDeployRoleB0CF66A5`, the role `GitHubActionsBibleVerseProdDeploy`
- `GithubDeployRoleDefaultPolicyE8F540D1`, the managed policy whose name is `bible-Githu-IssBQ7VDyD1X`

In the bible-verse CDK app, set `DeletionPolicy` and `UpdateReplacePolicy` to
`Retain` on both resources. Deploy that change and wait for `UPDATE_COMPLETE`.

Then remove both resources from the bible-verse template. Deploy again and
wait for `UPDATE_COMPLETE`. CloudFormation drops them from the stack. Retain
keeps the role and the managed policy.

```bash
aws cloudformation describe-stack-resource \
  --stack-name bible-verse-github-oidc-stack \
  --logical-resource-id GithubDeployRoleB0CF66A5
aws iam get-role --role-name GitHubActionsBibleVerseProdDeploy \
  --query Role.RoleName --output text
```

The describe call must say the logical id does not exist. The get-role call
must still return the name. Only then import `bible-verse-entry-stack`.

## Release Legacy Nursery from `LegacyNurseryGithubOidc`

Same sequence, while Legacy Nursery deploys are idle. Logical ids:

- `GithubDeployRoleB0CF66A5`, the role `GitHubActionsLegacyNurseryDeploy`
- `GithubDeployRoleDefaultPolicyE8F540D1`, the managed policy whose name is `Legac-Githu-AiZym0AXxYe7`

Retain both, deploy, remove both, deploy, then confirm the role still exists
and the logical id is gone. Import `legacy-nursery-entry-stack` after that.
Do not change the Legacy Nursery policy in that import. It is beta, and any
tightening waits until Faith and Bible are done.

## Import

From `.infrastructure`:

```bash
pnpm cdk synth --app "npx ts-node --prefer-ts-exts bin/github-deploy-access.ts" \
  --output cdk.out.github-deploy-access
pnpm cdk import --app cdk.out.github-deploy-access STACK \
  --record-resource-mapping /tmp/STACK-mapping.json
```

Fill the mapping. `Role` imports by role name. `BibleVerseProviderReadGuard`
imports by policy ARN
`arn:aws:iam::664759038511:policy/BibleVerseProviderReadGuard`.
`GithubOidcProvider` imports by provider ARN
`arn:aws:iam::664759038511:oidc-provider/token.actions.githubusercontent.com`.

```bash
pnpm cdk import --app cdk.out.github-deploy-access STACK \
  --resource-mapping /tmp/STACK-mapping.json
aws cloudformation describe-change-set --change-set-name CHANGE_SET \
  --stack-name STACK \
  --query 'Changes[].{Action:ResourceChange.Action,Logical:ResourceChange.LogicalResourceId,Replacement:ResourceChange.Replacement}'
```

The change set type must be `IMPORT`. It must not create, replace, or delete
the role. After `IMPORT_COMPLETE`, leave `AdoptionGate` blocked and leave the
stack out of `ready.json` until a second read matches `live/`. Opening the
gate is a separate reviewed change.

Hand-made stacks, importable without a release:

- `faith-home-entry-stack` only if a tag read still shows no owning stack
- `faith-home-cdk-deploy-stack`
- `faith-home-file-publisher-stack`
- `faith-home-cfn-execution-stack`
- `bible-verse-cdk-deploy-stack`
- `bible-verse-file-publisher-stack`
- `bible-verse-cfn-execution-stack`
- `atlas-bedrock-invoke-stack`
- `github-oidc-provider-stack`

## Follow-up: IAM users

Do not migrate these here. `tbecker` stays out.

`cloudflare-s3v-explorer`, `ente-s3-user`, `ente-ses-smtp`, `grok-mcp-readonly`,
`homeassistant-instance`, `homeweb-services-user`, `mailcow-instance`,
`mailcow-mcp`, `mailcow-ses-smtp`, `onlyoffice-instance`, `opencloud-instance`,
`opencloud-mcp`, `opencloud-s3`, `personal-web-instance`, `vaultwarden-instance`,
`vaultwarden-ses-smtp`.
