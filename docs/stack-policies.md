# Stack policies on the Lightsail instance stacks

`personal-site-stack`, `nextcloud-stack`, and `vaultwarden-stack` each hold one Lightsail instance (logical ID `Instance`) and its static IP (`StaticIp`). The deploy workflow sets a stack policy on all three after `cdk deploy`. The policy denies `Update:Replace` and `Update:Delete` on those two resources and allows every other update. The stacks also have termination protection, set in `.infrastructure/bin/homeweb.ts`.

In-place changes, such as user data, firewall ports, tags, IAM, buckets, and CloudFront, deploy normally. A change that would replace the instance or the static IP fails the CloudFormation update. CloudFormation rolls back with nothing touched. Replacements come from changes such as the bundle, blueprint, availability zone, or instance name.

User data runs only on first boot. A user data change updates the template and leaves the running instance alone.

Image pins are the `FROM` lines Dependabot updates. Nextcloud and Vaultwarden copy those pins into an image secret and into the launch script. Neither update replaces the instance. The launch script does not run again, so the instance that is already up does not see a new pin until `nextcloud-image-apply` or `vaultwarden-image-apply` is installed. See the image-pin section in the README.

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
