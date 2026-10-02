# AGENTS.md

This file provides guidance to coding agents working in this repository.

## Project Overview

HomeWeb is an AWS CDK project written in TypeScript. The infrastructure code lives under `.infrastructure/`.

## Working Rules

- Run infrastructure commands from `.infrastructure/`.
- Use `pnpm` only. Do not use `npm install`, `npm update`, or any command that creates `package-lock.json`.
- Use Node.js 24 to match `.mise.toml` and CI.
- Prefer editing the TypeScript sources in `.infrastructure/lib/`, `.infrastructure/bin/`, and `.infrastructure/functions/`.
- Do not hand-edit generated `.js` and `.d.ts` files under `.infrastructure/lib/` unless there is a specific reason to update build artifacts.

## Commands

Run these from `.infrastructure/`:

```bash
pnpm install
pnpm build
pnpm watch
pnpm format
pnpm cdk

pnpm cdk synth
pnpm cdk diff
pnpm cdk deploy --all
pnpm cdk deploy StackName
```

There are no tests configured in this project.

Deployment is automated by GitHub Actions on pushes to `main` using `.github/workflows/deploy.yml`. The target AWS account is `664759038511` in `us-east-1`.

## AWS Credentials

Use the default AWS credential chain for local AWS and CDK access:

```bash
aws sts get-caller-identity
pnpm cdk deploy
aws cloudformation describe-stacks
```

## Architecture

The CDK app entry point is `.infrastructure/bin/homeweb.ts`. Stack definitions live in `.infrastructure/lib/`.

### Stack Dependencies

- `CdnWebStack -> IamStack`: `CdnWebStack` exports the processed-media bucket ARN. `IamStack` imports it to scope access for Bedrock, Polly, S3, MediaConvert, and SES. `IamStack` exposes the `homeweb-services-user` IAM user and creates the `personalweb/admin-credentials` secret for the PersonalWeb runtime.
- `IamStack -> S3VectorsStack`: `S3VectorsStack` grants the PersonalWeb service user vector-store management access and creates the separate `cloudflare-s3v-explorer` IAM user with scoped read/query/delete-vector access. Its generated credentials are retained in the `cloudflare/s3v-explorer/credentials` Secrets Manager secret for controlled handoff to the Cloudflare Worker.
- `NextcloudMonitoringStack -> NetdataStack`: `NextcloudMonitoringStack` creates and exposes the shared operations SNS topic. `NetdataStack` receives that topic and grants the `netdata-sns-user` permission to publish alarms to it.

### Independent Stacks

- `NextcloudMonitoringStack`: Node.js 22.x Lambda in `.infrastructure/functions/nextcloud-monitor/index.ts`, triggered every hour to check Lightsail health, perform auto-recovery, and send SNS alerts to the shared `Operations Alerts` topic.
- `NetdataStack`: IAM user plus Secrets Manager secret for Netdata SNS publishing.
- `EnteStack`: S3 bucket and IAM user for Ente Photos.
- `DbBackupStack`: S3 backup bucket with 7-day expiration, a Deep Archive backup bucket (`nextcloud-glacier-backups-thonbecker`, 190-day expiration) for the Lightsail server's `backup-to-glacier.sh`, plus a dedicated IAM user for backup scripts.

### Patterns

- Prefer CDK cross-stack outputs/imports for stack integration.
- Use IAM users with access keys for external services that need long-lived credentials.
- Rotate the Cloudflare explorer access key by creating the replacement key, updating the Cloudflare Worker secrets, verifying access, then disabling and deleting the old key.
- Use IAM roles for AWS-managed workloads such as Lambda.
