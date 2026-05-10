# AGENTS.md

This file provides guidance to coding agents working in this repository.

## Project Overview

HomeWeb is an AWS CDK project written in TypeScript. The infrastructure code lives under `.infrastructure/`.

## Working Rules

- Run infrastructure commands from `.infrastructure/`.
- Use `yarn` only. Do not use `npm install`, `npm update`, or any command that creates `package-lock.json`.
- Use Node.js 24 to match `.tool-versions` and CI.
- Prefer editing the TypeScript sources in `.infrastructure/lib/`, `.infrastructure/bin/`, and `.infrastructure/functions/`.
- Do not hand-edit generated `.js` and `.d.ts` files under `.infrastructure/lib/` unless there is a specific reason to update build artifacts.

## Commands

Run these from `.infrastructure/`:

```bash
yarn install
yarn build
yarn watch
yarn format
yarn cdk

npx cdk synth
npx cdk diff
npx cdk deploy --all
npx cdk deploy StackName
```

There are no tests configured in this project.

Deployment is automated by GitHub Actions on pushes to `main` using `.github/workflows/aws-deploy.yml`. The target AWS account is `664759038511` in `us-east-1`.

## AWS Credentials

Use `aws-vault` for local AWS and CDK access:

```bash
eval $(aws-vault export thonbecker)
aws-vault exec thonbecker -- npx cdk deploy
aws-vault exec thonbecker -- aws cloudformation describe-stacks
```

## Architecture

The CDK app entry point is `.infrastructure/bin/homeweb.ts`. Stack definitions live in `.infrastructure/lib/`.

### Stack Dependencies

- `CdnWebStack -> IamStack`: `CdnWebStack` exports the processed-media bucket ARN. `IamStack` imports it to scope access for Polly, S3, MediaConvert, and SES. `IamStack` exposes the `homeweb-services-user` IAM user and creates the `personalweb/openai-api-key` secret placeholder for the PersonalWeb runtime.
- `IamStack -> S3VectorsStack`: `S3VectorsStack` receives the IAM user and grants `s3vectors:*` access to the `thonbecker-vectors` vector bucket.
- `NextcloudMonitoringStack -> NetdataStack`: `NextcloudMonitoringStack` creates and exposes the shared operations SNS topic. `NetdataStack` receives that topic and grants the `netdata-sns-user` permission to publish alarms to it.

### Independent Stacks

- `NextcloudMonitoringStack`: Node.js 22.x Lambda in `.infrastructure/functions/nextcloud-monitor/index.ts`, triggered every hour to check Lightsail health, perform auto-recovery, and send SNS alerts to the shared `Operations Alerts` topic.
- `NetdataStack`: IAM user plus Secrets Manager secret for Netdata SNS publishing.
- `EnteStack`: S3 bucket and IAM user for Ente Photos.
- `DbBackupStack`: S3 backup bucket with 7-day expiration plus a dedicated IAM user for backup scripts.
- `CognitoStack`: Cognito user pool and client for `thonbecker.biz`, including production and localhost callback URLs.

### Patterns

- Prefer CDK cross-stack outputs/imports for stack integration.
- Use IAM users with access keys for external services that need long-lived credentials.
- Use IAM roles for AWS-managed workloads such as Lambda.
