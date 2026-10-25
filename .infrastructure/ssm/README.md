# SSM Run Command on the Lightsail hosts

Standard tier only. The agent makes outbound HTTPS calls to Systems Manager in `us-east-1`. No inbound port is opened. SSH stays limited to `lightsail-connect`. Session Manager is not enabled, and nothing in this directory calls `UpdateServiceSetting`.

Hosts: `personal-web`, `opencloud`, `onlyoffice`, `vaultwarden`, `mailcow`, and `homeassistant`. The retired Lightsail instance is not registered. On `mailcow`, `register-ssm-hybrid.sh` does not change the firewall or mail ports. `homeassistant` user data copies the script and a timer retries until the activation secret is filled, so that host does not need the paste below. The paste still works if the timer did not register it.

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
