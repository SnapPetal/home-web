# Muse access retirement

The first deployment removes the Muse administrator role and the user's
CDK-managed permissions, and changes the user's deletion policy from Retain
to Delete. It intentionally keeps the user in the stack for this deployment:
CloudFormation uses the existing deletion policy when a resource is removed.

Before deploying the subsequent user-removal change, confirm that the first
deployment succeeded and inspect the live `muse-readonly` user for credentials
and externally attached permissions. Disable and remove any credentials and
detach external policies. IAM will reject user deletion if credentials or other
dependent resources remain. No keys were created by this stack, but live state
has not been verified.

Removing the previously deployed Grok role and assume policy did not delete
the externally managed Grok user or its keys.
