# Claude Code Configuration

This folder contains configuration for [Claude Code](https://claude.ai/code).

## Files

- **`settings.json`** - Shared project settings (committed to Git)
- **`settings.local.json`** - Local overrides (gitignored, not committed)

Claude Code will merge both files, with `settings.local.json` taking precedence.

## Permissions

The default permissions allow Claude to:
- Run yarn/npm commands for building and updating dependencies
- Execute git commands for version control
- Run CDK commands for infrastructure deployment
- Use aws-vault for AWS credential management
- Run AWS CLI commands for retrieving stack outputs

## Local Overrides

To customize settings locally without affecting the shared configuration:

1. Copy `settings.json` to `settings.local.json`
2. Modify `settings.local.json` with your personal preferences
3. Your changes will not be committed (gitignored)