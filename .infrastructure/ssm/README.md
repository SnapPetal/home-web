# SSM Run Command on the Lightsail hosts

Standard tier only. The agent makes outbound HTTPS calls to Systems Manager in `us-east-1`. No inbound port is opened. SSH stays limited to `lightsail-connect`. Session Manager is not enabled, and nothing in this directory calls `UpdateServiceSetting`.

Hosts: `personal-web`, `opencloud`, `onlyoffice`, `vaultwarden`, `mailcow`, and `homeassistant`. Nextcloud is retired and is not registered. On `mailcow`, `register-ssm-hybrid.sh` does not change the firewall or mail ports. `homeassistant` user data copies the script and a timer retries until the activation secret is filled, so that host does not need the paste below. The paste still works if the timer did not register it.

`ssm-stack` creates the IAM role `homeweb-ssm-hybrid` (trust `ssm.amazonaws.com`, `AmazonSSMManagedInstanceCore`) and an empty secret `ssm/activation/<instance>` for each host. The activation code is not a stack output and is not in git. `create-activations.sh` writes it. A code lasts 29 days. Nodes that have already registered stay registered after the code expires. `--force` mints a replacement code before then. Each code can register that one host 4 times, which leaves room for a rebuild.

`ssm/register-script` holds this same script. It is not an activation code. User data on a new instance copies that secret to `/usr/local/sbin/register-ssm-hybrid` and runs it once, after the reader keys exist. The script is not inlined in user data: Mailcow's launch script is already at Lightsail's 16 KB cap. A user-data change does not re-run and does not replace an instance that is already up. If the activation secret is still empty at first boot, the script exits without failing boot. Copying the script also fails soft, so first boot is not blocked.

## After deploy

Use admin credentials in account `664759038511`. `server-bot-operator` is denied this.

```bash
bash .infrastructure/ssm/create-activations.sh
```

Then, for each existing host, print one paste and put it into that host's Lightsail browser SSH session:

```bash
bash .infrastructure/ssm/print-paste.sh personal-web
bash .infrastructure/ssm/print-paste.sh opencloud
bash .infrastructure/ssm/print-paste.sh onlyoffice
bash .infrastructure/ssm/print-paste.sh vaultwarden
bash .infrastructure/ssm/print-paste.sh mailcow
bash .infrastructure/ssm/print-paste.sh homeassistant
```

`homeassistant` is in that list as a fallback. A new instance registers from its own timer after `create-activations.sh` fills `ssm/activation/homeassistant`.

The script installs `amazon-ssm-agent` from the snap `stable` channel (the regional `.deb` only if snap install fails), runs `amazon-ssm-agent -register`, and tags the managed node `Name=<instance>` and `HomewebSsmHost=yes`. Running it again does not register a second time.

`server-bot-operator` can then `ssm:SendCommand` with `AWS-RunShellScript` on those tagged nodes. The managed instance id starts with `mi-`.

## Weekly security patch

Maintenance window `homeweb-weekly-ubuntu-2404` opens Sunday at 04:15 America/Chicago. That is after the nightly unattended-upgrades reboot times (03:05 through 04:00), so the weekly job does not share the apt lock or get cut off by that shutdown. The schedule uses the window timezone, so it stays at 04:15 when the clocks change.

One host runs at a time, in this order: `homeassistant`, `onlyoffice`, `vaultwarden`, `opencloud`, `personal-web`, `mailcow`. The next task starts when the previous command exits. The command is document `Homeweb-Ubuntu2404SecurityPatch`, which is `.infrastructure/ssm/weekly-security-patch.sh`. It refuses any OS other than Ubuntu 24.04 (`noble`), runs `unattended-upgrade` (the security pocket already configured on the host), and schedules `shutdown -r +1` only when `/var/run/reboot-required` exists. It does not edit `sources.list`, does not run `do-release-upgrade`, and does not change firewall rules or mail ports.

A reboot is a normal boot. `docker.service` is enabled. Vaultwarden, OnlyOffice, OpenCloud, and Home Assistant containers use `restart: unless-stopped`. Mailcow's compose project and the MCP container come back the same way the nightly 04:00 reboot already does; the weekly script does not `docker compose down`. `personal-web` is not Docker. systemd starts `personal-web.service`. Apply timers keep reconciling after boot.

Stdout and stderr go to `s3://homeweb-ssm-patch-logs-thonbecker/weekly/<instance>/`. The bucket is SSE-S3, blocks public access, and expires those objects after 14 days. There is no CloudWatch log group and no KMS key. The host also appends one line to `/var/log/os-maintenance.log`.

```bash
aws s3 ls s3://homeweb-ssm-patch-logs-thonbecker/weekly/ --recursive
```

The maintenance window itself has no charge. Each Sunday is one hybrid Run Command per host. That invocation is $0.002 since 2026-09-30, about $0.05 a month for these six hosts. Session Manager ($0.05 per hybrid session), Automation steps, OpsCenter, and just-in-time node access are not part of this.

Deploying `ssm-stack` creates the window. It does not patch or reboot anything until the next Sunday. The window selects managed nodes by `Name=<instance>` and `HomewebSsmHost=yes`. After a rebuild, deregister the old `mi-*` id. A connection-lost node with those tags is still a target. `server-bot-operator` cannot deregister it.

Moving one of these hosts to Ubuntu 26.04 is not this job. The plan is `docs/ubuntu-26.04-migration.md`.
