# Stack policies

## Server Bot account

`organization-stack` holds the Organizations member account at logical ID `ServerBotAccount`. The deploy workflow sets a stack policy on that stack after `cdk deploy`. The policy denies `Update:Replace` and `Update:Delete` on `ServerBotAccount` and allows every other update. The stack also has termination protection, set in `OrganizationStack`.

The account resource sets `DeletionPolicy` and `UpdateReplacePolicy` to `Retain`. A stack update cannot replace or delete the account while the stack policy is in place. Stack policies are not enforced when the stack itself is deleted. Termination protection blocks that deletion. If both are lifted, `Retain` still leaves the account open.

`server-bot-operator` is denied `cloudformation:SetStackPolicy`, `UpdateTerminationProtection`, and `DeleteStack` on this stack. The GitHub deploy role is the identity that puts the policy back on each deploy.

## Lightsail instance stacks

`personal-site-stack`, `nextcloud-stack`, `vaultwarden-stack`, `opencloud-stack`, and `mailcow-stack` each hold one Lightsail instance (logical ID `Instance`) and its static IP (`StaticIp`). The deploy workflow sets a stack policy on all five after `cdk deploy`. The policy denies `Update:Replace` and `Update:Delete` on those two resources and allows every other update. The stacks also have termination protection, set in `.infrastructure/bin/homeweb.ts`.

In-place changes, such as user data, firewall ports, tags, IAM, buckets, and CloudFront, deploy normally. A change that would replace the instance or the static IP fails the CloudFormation update. CloudFormation rolls back with nothing touched. Replacements come from changes such as the bundle, blueprint, availability zone, or instance name.

User data runs only on first boot. A user data change updates the template and leaves the running instance alone.

Image pins are the `FROM` lines Dependabot updates. Nextcloud and Vaultwarden copy those pins into an image secret and into the launch script. Neither update replaces the instance. The launch script does not run again, so the instance that is already up does not see a new pin until `nextcloud-image-apply` or `vaultwarden-image-apply` is installed. See the image-pin section in the README.

## Lightsail database

`personal-database-stack` holds the imported Lightsail Postgres database `personal-database` at logical ID `Database`. The deploy workflow sets a stack policy on that stack after `cdk deploy`. The policy denies `Update:Replace` and `Update:Delete` on `Database` and allows every other update. The stack has termination protection, set in `PersonalDatabaseStack`.

`DeletionPolicy` and `UpdateReplacePolicy` are `Retain`. A stack update cannot replace or delete the database while the stack policy is in place. Stack policies are not enforced when the stack itself is deleted. Termination protection blocks that deletion. If both are lifted, `Retain` still leaves the database in the account.

The GitHub deploy role `GitHubActionsHomeWebProdDeploy` may call `cloudformation:SetStackPolicy` on this stack, the five instance stacks, and `organization-stack`. That role puts the deny policy back on each deploy. `server-bot-operator` may call `cloudformation:SetStackPolicy` on `personal-database-stack` only. It is still denied that action on `organization-stack`, and it has no `SetStackPolicy` on the instance stacks.

Properties that replace the database: `RelationalDatabaseName`, `AvailabilityZone`, `RelationalDatabaseBlueprintId`, `RelationalDatabaseBundleId`, `MasterUsername`, and `MasterDatabaseName`. To replace it on purpose, snapshot the database, lift this stack's policy with the command in the next section, and merge. The workflow puts the deny policy back.

## Replacing an instance on purpose

1. Snapshot the instance in the Lightsail console, or with `aws lightsail create-instance-snapshot`.
2. Lift the policy on that one stack:

   ```bash
   aws cloudformation set-stack-policy --stack-name <stack> \
     --stack-policy-body '{"Statement":[{"Effect":"Allow","Action":"Update:*","Principal":"*","Resource":"*"}]}'
   ```

3. Merge the change. The deploy replaces the instance. The workflow step after `cdk deploy` then puts the deny policy back.

A replaced instance has a new disk and runs user data again. Nextcloud keeps its files on the instance disk, and Vaultwarden keeps its files under `/vw-data`. Restore them from the snapshot or from backups before you send traffic to the new instance.

## Deleting a stack

Turn off termination protection first:

```bash
aws cloudformation update-termination-protection --stack-name <stack> --no-enable-termination-protection
```
