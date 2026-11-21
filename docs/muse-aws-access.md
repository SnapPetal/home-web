# Muse AWS access

`iam-stack` defines `muse-readonly` with AWS `ReadOnlyAccess` and permission to
assume `muse-ops-admin`. The role trusts only that user and grants
`AdministratorAccess` for up to eight hours. **The user can therefore obtain full
account administrator privileges**; read-only describes its direct permissions,
not the effective privileges available to it.

The stack does not create access keys or store credentials. Before deployment,
check that neither name already exists and review the CloudFormation change set.
After deployment, arrange a secure, controlled credential handoff to Muse,
then verify ordinary read-only access and request an eight-hour session with
`sts:AssumeRole`, `--duration-seconds 28800`, and a meaningful source identity.
Assuming the role from an existing role session is role chaining and AWS limits
that session to one hour. Do not put keys or session credentials in git, workflow logs,
or CloudFormation outputs. Prefer federation over an IAM user when Muse supports
it, and rotate or revoke any user keys when no longer needed.

Grok access remains in place during this transition. Once Muse is verified,
remove `GrokOpsAdminRole` and its assume policy from `iam-stack`, and deploy
that change. `grok-mcp-readonly` is an externally managed IAM user: inspect its
keys, policies, and usage before separately disabling its credentials and
deleting the user. Removing it from the CDK stack does not delete that user.
