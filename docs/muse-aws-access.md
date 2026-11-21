# Muse AWS access

`iam-stack` defines `muse-readonly` with AWS `ReadOnlyAccess` and permission to
assume `muse-ops-admin`. The role trusts only that user and grants
`AdministratorAccess` for up to one hour. **The user can therefore obtain full
account administrator privileges**; read-only describes its direct permissions,
not the effective privileges available to it.

The stack does not create access keys or store credentials. Before deployment,
check that neither name already exists and review the CloudFormation change set.
After deployment, arrange a secure, controlled credential handoff to Muse,
then verify ordinary read-only access and request a one-hour session with
`sts:AssumeRole`, `--duration-seconds 3600`, and a meaningful source identity.
Do not put keys or session credentials in git, workflow logs,
or CloudFormation outputs. Prefer federation over an IAM user when Muse supports
it, and rotate or revoke any user keys when no longer needed.

Deploying this change removes the CDK-managed Grok administrator role and its
assume policy before Muse credentials have been provisioned. The old Grok IAM
user is externally managed and is not deleted by the stack update. Inspect its
keys, policies, and usage before separately disabling its credentials and
deleting the user. Existing assumed-role sessions can remain valid until they
expire.
