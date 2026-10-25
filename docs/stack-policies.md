# Stack policies

## Server Bot account

`organization-stack` holds the Organizations member account at logical ID `ServerBotAccount`. The deploy workflow sets a stack policy on that stack after `cdk deploy`. The policy denies `Update:Replace` and `Update:Delete` on `ServerBotAccount` and allows every other update. The stack also has termination protection, set in `OrganizationStack`.

The account resource sets `DeletionPolicy` and `UpdateReplacePolicy` to `Retain`. A stack update cannot replace or delete the account while the stack policy is in place. Stack policies are not enforced when the stack itself is deleted. Termination protection blocks that deletion. If both are lifted, `Retain` still leaves the account open.

`server-bot-operator` is denied `cloudformation:SetStackPolicy`, `UpdateTerminationProtection`, and `DeleteStack` on this stack. The GitHub deploy role is the identity that puts the policy back on each deploy.

## Lightsail instance stacks

`personal-site-stack`, `vaultwarden-stack`, `opencloud-stack`, `onlyoffice-stack`, and `mailcow-stack` each hold one Lightsail instance (logical ID `Instance`). `vaultwarden-stack`, `opencloud-stack`, `onlyoffice-stack`, and `mailcow-stack` also hold a static IP (`StaticIp`). `personal-site-stack` holds `personal-web-ip` until `personal-web/tunnel-serving` says `serving=yes`. `nextcloud-stack` holds the Nextcloud instance and no static IP. `homeassistant-stack` holds the Home Assistant instance and no static IP. The deploy workflow sets a stack policy on these stacks after `cdk deploy`. For a stack that still has a static IP, the policy denies `Update:Replace` and `Update:Delete` on `Instance` and `StaticIp`. For `nextcloud-stack`, `homeassistant-stack`, and `personal-site-stack` after the tunnel is serving, it denies those actions on `Instance` only. Every other update is allowed. The stacks also have termination protection, set in `.infrastructure/bin/homeweb.ts`.

`personal-web-ip` is released only after that serving secret is `yes`. The secret does not contain the tunnel token. DeletionPolicy on the deployed static IP is `Retain`, and the previous stack policy denies `Update:Delete` on logical ID `StaticIp`. The workflow drops that deny, deploys once with `-c preparePersonalWebStaticIpRelease=true` to set `DeletionPolicy` to `Delete` while the resource is still in the template, then deploys with `-c personalWebTunnelServing=true`. That second update releases the address and closes public 80/443. While `serving` is not `yes`, the template keeps the static IP and the Cloudflare port rules, and a missing secret is treated as not serving. A later deploy without `-c personalWebTunnelServing=true` would allocate `personal-web-ip` again. The workflow passes the context whenever the secret says `yes`.

`nextcloud-ip` was removed so this account can allocate `onlyoffice-ip` (Lightsail allows 5 static IPs). The deployed static IP's deletion policy was `Retain`, and the previous stack policy denied `Update:Delete` on logical ID `StaticIp`. CloudFormation uses the deletion policy from the previous template when a resource is removed, so a single update that drops `StaticIp` would leave the address allocated. The deploy workflow drops that deny, deploys once with `-c prepareNextcloudStaticIpRelease=true` to set `DeletionPolicy` to `Delete` while the resource is still in the template, then deploys the template that removes it. That second update is what releases the address. `onlyoffice-stack` depends on `nextcloud-stack`, so the release finishes before `onlyoffice-ip` is created.

In-place changes, such as user data, firewall ports, tags, IAM, buckets, and CloudFront, deploy normally. A change that would replace the instance, or the static IP on a stack that still has one, fails the CloudFormation update. CloudFormation rolls back with nothing touched. Replacements come from changes such as the bundle, blueprint, availability zone, or instance name.

User data runs only on first boot. A user data change updates the template and leaves the running instance alone.

Image pins are the `FROM` lines Dependabot updates. Nextcloud and Vaultwarden copy those pins into an image secret and into the launch script. Neither update replaces the instance. The launch script does not run again, so the instance that is already up does not see a new pin until `nextcloud-image-apply` or `vaultwarden-image-apply` is installed. See the image-pin section in the README.

## Lightsail database

`personal-database-stack` holds the imported Lightsail Postgres database `personal-database` at logical ID `Database`. The deploy workflow sets a stack policy on that stack after `cdk deploy`. The policy denies `Update:Replace` and `Update:Delete` on `Database` and allows every other update. The stack has termination protection, set in `PersonalDatabaseStack`.

`DeletionPolicy` and `UpdateReplacePolicy` are `Retain`. A stack update cannot replace or delete the database while the stack policy is in place. Stack policies are not enforced when the stack itself is deleted. Termination protection blocks that deletion. If both are lifted, `Retain` still leaves the database in the account.

The GitHub deploy role `GitHubActionsHomeWebProdDeploy` may call `cloudformation:SetStackPolicy` on this stack, the instance stacks (including `homeassistant-stack`), and `organization-stack`. That role puts the deny policy back on each deploy. It may call `cloudformation:DescribeStackResource` on `nextcloud-stack` and `personal-site-stack`. It may call `secretsmanager:GetSecretValue` on `personal-web/tunnel-serving`, `searxng/cloudflare-tunnel`, `searxng/tunnel-serving`, and `homeassistant/cloudflare-tunnel`. It may call `secretsmanager:PutSecretValue` on `searxng/cloudflare-tunnel` and `homeassistant/cloudflare-tunnel` so the tunnel scripts can store the token. It cannot read `personal-web/cloudflare-tunnel`, cannot write `searxng/tunnel-serving`, and cannot read `homeassistant/bot-token`. It may call `cloudformation:UpdateTerminationProtection` and `cloudformation:DeleteStack` on `onlyoffice-stack`. When that stack's status is `ROLLBACK_COMPLETE`, the workflow also deletes the retained Lightsail instance `onlyoffice`, the IAM user `onlyoffice-instance` (its access keys and policies first), and secrets `onlyoffice/runtime` and `onlyoffice/images`. It does not delete any other instance, user, or secret. `server-bot-operator` may call `cloudformation:SetStackPolicy` on `personal-database-stack` only. It is still denied that action on `organization-stack`, and it has no `SetStackPolicy` on the instance stacks.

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
