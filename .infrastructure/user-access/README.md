# User & CLI Access (`user-access-stack`)

Account `664759038511`, region `us-east-1`.

`user-access-stack` defines IAM identities without storing any passwords or access keys in CloudFormation or git:

| Identity | Type | Access | MFA |
| --- | --- | --- | --- |
| `thonbecker` | IAM User (`homeweb-admins`) | `AdministratorAccess` | Required |
| `jadenbecker` | IAM User (`homeweb-server-operators`) | Lightsail servers/containers/DB operations, SSM Run Command on `HomewebSsmHost=yes` hosts, weekly patch logs, read-only status/observability; denies resource deletions, Session Manager, and IAM admin | Required |
| `homeweb-cli-readonly` | IAM User | `ReadOnlyAccess` + `sts:AssumeRole` on `homeweb-agent-operator` | Not required |
| `homeweb-agent-operator` | IAM Role | `PowerUserAccess` (all services except IAM/Organizations/Account); trusted only by `homeweb-cli-readonly` | Not required |

## Post-deploy credential setup (out-of-band)

1. **Console access for `thonbecker` and `jadenbecker`**:
   - In the AWS IAM Console, open each user -> **Security credentials** -> **Enable console access** (require password reset at first sign-in).
   - On first sign-in, each user changes their password and registers an MFA device under **My Security Credentials**. All other AWS actions are denied until the session is MFA-authenticated.
2. **CLI access key for `homeweb-cli-readonly`**:
   - In the AWS IAM Console, open `homeweb-cli-readonly` -> **Security credentials** -> **Create access key** (Command Line Interface).
   - Store the access key as `[default]` in `~/.aws/credentials` so all everyday CLI commands and default agent reads stay read-only:

```ini
[default]
aws_access_key_id = AKIA...
aws_secret_access_key = ...
```

   - Configure `~/.aws/config` so `[default]` is read-only and `[profile homeweb-agent]` automatically assumes `homeweb-agent-operator` when needed:

```ini
[default]
region = us-east-1
output = json

[profile homeweb-agent]
region = us-east-1
output = json
role_arn = arn:aws:iam::664759038511:role/homeweb-agent-operator
source_profile = default
role_session_name = homeweb-agent-cli
```

   - Verify both profiles:

```bash
# Read-only default
aws sts get-caller-identity

# Assumed PowerUser role for write / CDK / advanced agent work
aws sts get-caller-identity --profile homeweb-agent
```
