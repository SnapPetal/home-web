# Muse access retirement

The first deployment removes the Muse administrator role and the user's
CDK-managed permissions, and changes the user's deletion policy from Retain
to Delete. It intentionally keeps the user in the stack for this deployment:
CloudFormation uses the existing deletion policy when a resource is removed.

After that deployment succeeds, inspect the live `muse-readonly` user for
credentials and externally attached permissions. Disable and remove any
credentials and detach external policies, then remove the user definition and
the temporary retirement contract in a follow-up deployment. IAM will reject
user deletion if credentials or other dependent resources remain. No keys were
created by this stack, but live state has not been verified.

Removing the previously deployed Grok role and assume policy did not delete
the externally managed Grok user or its keys.
