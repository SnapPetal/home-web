# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

HomeWeb is an AWS CDK (TypeScript) project that manages personal cloud infrastructure. All infrastructure code lives under `.infrastructure/`.

## Commands

All commands run from `.infrastructure/`.

**Package manager**: This project uses **yarn** exclusively. The lockfile is `yarn.lock`. Never use `npm install`, `npm update`, or other npm commands that create `package-lock.json`, as having multiple lockfiles causes CDK bundling to fail. Use `npx` for running CDK CLI commands (it won't create lockfiles).

```bash
yarn install   # Install dependencies
yarn build     # Compile TypeScript
yarn watch     # Watch mode
yarn format    # Format with Prettier
yarn cdk       # CDK CLI access

# Common CDK operations
npx cdk synth              # Synthesize CloudFormation templates
npx cdk diff               # Compare deployed vs local state
npx cdk deploy --all       # Deploy all stacks
npx cdk deploy StackName   # Deploy a single stack
```

There are no tests configured in this project.

Deployment is automated via GitHub Actions on push to `main` (see `.github/workflows/aws-deploy.yml`). Target AWS account: `664759038511` (us-east-1).

## AWS Credentials

This project uses **aws-vault** for credential management. Before running AWS CLI or CDK commands locally, export credentials:

```bash
aws-vault export thonbecker
```

This will output environment variables that you can source:

```bash
eval $(aws-vault export thonbecker)
```

Or run commands directly with aws-vault:

```bash
aws-vault exec thonbecker -- npx cdk deploy
aws-vault exec thonbecker -- aws cloudformation describe-stacks
```

## Architecture

The project is a multi-stack AWS CDK app. The entry point is `.infrastructure/bin/homeweb.ts`, which instantiates all stacks. Stack definitions live in `.infrastructure/lib/`.

### Stack dependencies

**CdnWebStack → IamStack**: `CdnWebStack` creates an S3 bucket for processed media and a CloudFront distribution at `cdn.thonbecker.com`. It exports the bucket ARN, which `IamStack` imports to scope IAM permissions for Bedrock/Polly/S3 access. `IamStack` exposes `role` (BedrockPollyS3Role) and `user` (bedrock-polly-s3-user) as public properties.

**IamStack → S3VectorsStack**: `S3VectorsStack` receives the `IamStack` role and user as constructor props and attaches a managed policy granting full `s3vectors:*` access to the `thonbecker-vectors` vector bucket.

**NextcloudMonitoringStack → NetdataStack**: `NextcloudMonitoringStack` creates an SNS topic and exposes it as `alertTopic`. `NetdataStack` receives this topic as a constructor prop and grants the `netdata-sns-user` publish permissions, enabling Netdata health alerts to use the same notification channel as Lambda auto-recovery alerts.

### Independent stacks

- **NextcloudMonitoringStack**: Deploys a Node.js 22.x Lambda (`.infrastructure/functions/nextcloud-monitor/index.ts`) bundled via `aws-lambda-nodejs` (esbuild) on a 5-minute EventBridge schedule. It checks Lightsail instance health metrics, performs auto-recovery (stop/restart) when AWS health checks fail, and sends SNS alerts. Creates an SNS topic (`NextcloudRecoveryTopic`) subscribed to `thon.becker@gmail.com`.
- **NetdataStack**: IAM user (`netdata-sns-user`) with SNS publish permissions for Netdata monitoring service running on Lightsail. Shares the `NextcloudRecoveryTopic` from NextcloudMonitoringStack. Credentials stored in Secrets Manager as `netdata-user-secret-key` for use in Netdata's `health_alarm_notify.conf`.
- **EnteStack**: S3 bucket and IAM user for Ente Photos self-hosted service, with CORS and versioning configured.
- **DbBackupStack**: S3 bucket (`nextcloud-db-backups-thonbecker`) with 7-day object expiration for MariaDB/PostgreSQL backups, plus a dedicated IAM user (`nextcloud-db-backup-user`) for the Lightsail server's `backup-to-s3.sh` script.

### Patterns

**Cross-stack references**: Stacks pass data via CDK stack outputs/imports (not SSM or hardcoded values). When adding a new stack that needs resources from an existing stack, follow the `CdnWebStack` → `IamStack` pattern of exporting from the producing stack and accepting as a constructor prop in the consuming stack.

**IAM access keys**: Each service stack that needs S3 access creates an IAM user, generates a `CfnAccessKey`, and stores the secret access key in AWS Secrets Manager (e.g., `bedrock-polly-s3-user-secret-key`, `nextcloud-db-backup-user-secret-key`, `ente-s3-user-secret-key`). Access key IDs are emitted as `CfnOutput`.