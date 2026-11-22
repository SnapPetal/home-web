# Muse and Grok access retirement

The Muse and Grok administrator roles and assume policies were removed by
deployment. The previously retained `muse-readonly` user and externally managed
`grok-mcp-readonly` user were inspected and deleted on 2026-11-22. The Grok
access key was deactivated before deletion; Muse had no access keys. Their
attached policies were detached before the users were deleted.
