# Adopting GitHub deploy roles

This app is `bin/github-deploy-access.ts`. The deploy workflow synthesizes it
before the routine HomeWeb stacks. `deployment/deploy_github_access.py` does
not create roles. A stack deploys only after its `verified` flag synthesizes
`AdoptionGate=open` and `github-deploy-access/ready.json` lists it, and only
if that CloudFormation stack already exists. Until then the script prints the
blocked stacks and exits 0.

Do not run `cdk deploy` on this app by hand. A create fails when the role name
already exists, and a successful create is still the wrong tool for a role
that already exists. Use an import change set.

Account `664759038511`, region `us-east-1`. Nothing in this runbook deletes or
replaces a role. Every synthesized role has `DeletionPolicy` and
`UpdateReplacePolicy` `Retain`.

## What is already CloudFormation-managed

| Role | Where it is defined | This app |
| --- | --- | --- |
| `GitHubActionsHomeWebProdDeploy` | home-web `github-oidc-stack` | Not synthesized. The policy imports the Ente and personal-site distribution ARNs. Moving the stack in one deploy would delete those exports while the role still imports them. |
| `GitHubActionsPersonalWebProdDeploy` | home-web `personal-web-github-oidc-stack` | Not synthesized, for the same distribution-ARN export. |
| `GitHubActionsBibleVerseProdDeploy` | bible-verse `bibleverse.ts` instantiates `bible-verse-github-oidc-stack` | Synthesized here under a new stack name, gate closed. Confirm whether the live role still belongs to the bible-verse stack before import. |
| `GitHubActionsLegacyNurseryDeploy` | legacy-nursery `LegacyNurseryGithubOidc`, documented as a one-time admin deploy | Synthesized here, gate closed. Confirm the live stack name. |
| `GitHubActionsFaithHomeWebProdDeploy` | faith-home `GithubOidcStack` exists and is not in `faith-home.ts` | Synthesized here, gate closed. Stack ownership is not in git. |
| `GitHubActionsAtlasBedrockInvoke` | atlas-agents `docs/bedrock-oidc.md` only. The workflow does not create the role. | Not synthesized. The invoke policy is not in git. |
| `FaithHomeCdkDeploy`, `FaithHomeCdkFilePublisher`, `FaithHomeCfnExecution` | Faith synthesizer ARNs. `FaithHomeCdkDeployPolicy` is an inline policy and is not a resource in `faith-home-app-stack`. | Not synthesized. Only the reviewed change-set statements are committed. |
| `BibleVerseCdkDeploy`, `BibleVerseCdkFilePublisher`, `BibleVerseCfnExecution` | bible-verse release policies for the deploy role and the executor. The file-publisher policy and every trust policy are not committed. | Not synthesized. |

`grok-ops-admin` stays in `iam-stack`. It is not a GitHub role. IAM users with
access keys are out of scope; see the end of this file.

The GitHub OIDC provider is not created by home-web today. `provider.json`
has `confirmed: false` and empty thumbprints, so this app does not synthesize
it.

## Read the live identity before import

These commands are read-only. Run them for every role below. Replace `ROLE`.

```bash
aws iam get-role --role-name ROLE \
  --query 'Role.{Arn:Arn,Path:Path,Description:Description,MaxSessionDuration:MaxSessionDuration,PermissionsBoundary:PermissionsBoundary.PermissionsBoundaryArn,AssumeRolePolicyDocument:AssumeRolePolicyDocument}' \
  --output json

aws iam list-role-tags --role-name ROLE --output json

aws iam list-role-policies --role-name ROLE --output json

aws iam list-attached-role-policies --role-name ROLE --output json

aws iam list-role-tags --role-name ROLE \
  --query 'Tags[?starts_with(Key, `aws:cloudformation:`)]' --output json
```

For each inline policy name from `list-role-policies`:

```bash
aws iam get-role-policy --role-name ROLE --policy-name POLICY_NAME --output json \
  > /tmp/ROLE-POLICY_NAME.json

python3 .infrastructure/deployment/diff_iam_document.py \
  /tmp/ROLE-POLICY_NAME.json \
  .infrastructure/github-deploy-access/policies/REPO/entry-policy.json
```

`diff_iam_document.py` compares the parsed document. It does not call AWS.
`cdk-deploy-change-set-statements.json` is a statement patch. The diff script
refuses to treat that file as a whole policy.

For each attached managed policy:

```bash
aws iam get-policy --policy-arn POLICY_ARN \
  --query 'Policy.{Arn:Arn,DefaultVersionId:DefaultVersionId,AttachmentCount:AttachmentCount}' \
  --output json

aws iam get-policy-version --policy-arn POLICY_ARN --version-id VERSION \
  --query PolicyVersion.Document --output json
```

Provider, once:

```bash
aws iam list-open-id-connect-providers --output json

aws iam get-open-id-connect-provider \
  --open-id-connect-provider-arn arn:aws:iam::664759038511:oidc-provider/token.actions.githubusercontent.com \
  --output json
```

Write `Url`, `ClientIDList`, and `ThumbprintList` into `provider.json` and set
`confirmed` to true only when those three fields match the template you are
about to import. Do not invent thumbprints.

Roles to read:

- `GitHubActionsHomeWebProdDeploy`
- `GitHubActionsPersonalWebProdDeploy`
- `GitHubActionsFaithHomeWebProdDeploy`
- `GitHubActionsBibleVerseProdDeploy`
- `GitHubActionsLegacyNurseryDeploy`
- `GitHubActionsAtlasBedrockInvoke`
- `FaithHomeCdkDeploy`
- `FaithHomeCdkFilePublisher`
- `FaithHomeCfnExecution`
- `BibleVerseCdkDeploy`
- `BibleVerseCdkFilePublisher`
- `BibleVerseCfnExecution`

HomeWeb and PersonalWeb are checks only. Do not import them into this app.

## Faith DescribeChangeSet

`FaithHomeCdkDeployPolicy` allows `cloudformation:DescribeChangeSet` only on:

`arn:aws:cloudformation:us-east-1:664759038511:stack/faith-home-app-stack/eaf99790-c276-11ef-89db-0affd5b25ccf`

`ExecuteChangeSet` and `DeleteChangeSet` stay on `cloudformation:ChangeSetName`
for `faith-isolated-update-*`. DescribeChangeSet does not send that key, so it
is not in those two statements. The reviewed statements are
`policies/faith-home/cdk-deploy-change-set-statements.json`. Do not upload that
file as the inline policy. After `get-role-policy`, the live document must
contain those four statements unchanged and must still contain every other
statement. This app does not synthesize `FaithHomeCdkDeploy` until that whole
document, and its trust policy, are committed and `complete` is set true.

## Import a handmade role

Stop if `list-role-tags` shows `aws:cloudformation:stack-name`. That role
belongs to a stack. Follow the foreign-stack section instead.

1. Pause deploys of that repository.
2. Diff the trust policy, description, max session (3600), path (`/`),
   permissions boundary (none in this template), inline policy name, and
   inline document against the synthesized template.
3. The entry inline policy names in this app (`faith-entry-policy`,
   `bible-entry-policy`, `legacy-entry-policy`) are not verified. Change
   `entryPolicyName` to the live name before import. A mismatch fails the
   import; it does not rewrite the live policy.
4. From `.infrastructure`, with admin credentials:

```bash
pnpm cdk synth --app "npx ts-node --prefer-ts-exts bin/github-deploy-access.ts" \
  --output cdk.out.github-deploy-access

pnpm cdk import --app cdk.out.github-deploy-access STACK \
  --record-resource-mapping /tmp/STACK-mapping.json
```

Fill the generated mapping. `AWS::IAM::Role` imports by role name. Do not add
resources that are not in the mapping.

```bash
pnpm cdk import --app cdk.out.github-deploy-access STACK \
  --resource-mapping /tmp/STACK-mapping.json
```

5. Read the import change set before execute. It must be type `IMPORT`. It
   must not create, replace, or delete the role.

```bash
aws cloudformation describe-change-set --change-set-name CHANGE_SET \
  --stack-name STACK \
  --query 'Changes[].{Action:ResourceChange.Action,Logical:ResourceChange.LogicalResourceId,Replacement:ResourceChange.Replacement}' \
  --output json
```

6. After the import is `IMPORT_COMPLETE`, set that repo's `verified` to true
   only if a second `get-role` and `get-role-policy` still match the template.
   Add the stack name to `ready.json`. The next HomeWeb deploy updates that
   one stack. Leave it out of `ready.json` and the workflow keeps skipping it.

Stacks this app can import today:

- `faith-home-github-deploy-access-stack`
- `bible-verse-github-deploy-access-stack`
- `legacy-nursery-github-deploy-access-stack`

## A role that already belongs to a stack

Importing a role that CloudFormation already manages fails, and it must fail.
Release it first:

1. In the owning repository, set `DeletionPolicy` and `UpdateReplacePolicy` to
   `Retain` on that role and its policy resources.
2. Deploy that retain change and wait until the stack is `UPDATE_COMPLETE`.
3. Remove the role from that template and deploy again. CloudFormation drops
   it from the stack and leaves the role in the account.
4. Import it with the commands above.

Do this only while that repository's deploy is idle. bible-verse's candidate
stack name is `bible-verse-github-oidc-stack`. legacy-nursery's candidate is
`LegacyNurseryGithubOidc`. Faith has no stack name in the routine app; the
tags from `list-role-tags` are the source of truth.

HomeWeb's two stacks stay where they are. Do not retain-and-release them as
part of this adoption.

## OIDC provider

After `get-open-id-connect-provider` matches `provider.json` and `confirmed`
is true, synth again. The provider stack is `github-oidc-provider-stack`.
Import `AWS::IAM::OIDCProvider` by its ARN. Do not create a second provider
for `token.actions.githubusercontent.com`. An account holds one provider per
URL.

## What this environment could not read

There is no AWS credential in this workspace, and `aws` is not installed
here. These live values are not verified:

- Thumbprints and client IDs on the provider.
- Which stack, if any, currently owns each role (`aws:cloudformation` tags).
- Inline policy names versus managed policy ARNs.
- Trust policies, descriptions, paths, boundaries, and tags.
- The rest of `FaithHomeCdkDeployPolicy` beyond the four reviewed statements.
- `FaithHomeCdkFilePublisher` and `FaithHomeCfnExecution` documents and trusts.
- `BibleVerseCdkFilePublisher` and the trust policies for `BibleVerseCdkDeploy`
  and `BibleVerseCfnExecution`.
- The Atlas invoke policy. The committed subject is only the one branch ref in
  `docs/bedrock-oidc.md`. Do not add an environment subject.

## Follow-up: IAM users

Do not migrate these in this change. Each was described as a hand-made user
with one access key. `tbecker` is the human user and stays out.

`cloudflare-s3v-explorer`, `ente-s3-user`, `ente-ses-smtp`, `grok-mcp-readonly`,
`homeassistant-instance`, `homeweb-services-user`, `mailcow-instance`,
`mailcow-mcp`, `mailcow-ses-smtp`, `onlyoffice-instance`, `opencloud-instance`,
`opencloud-mcp`, `opencloud-s3`, `personal-web-instance`, `vaultwarden-instance`,
`vaultwarden-ses-smtp`.
