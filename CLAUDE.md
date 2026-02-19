# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

HomeWeb is an AWS CDK (TypeScript) project that manages personal cloud infrastructure. All infrastructure code lives under `.infrastructure/`.

## Commands

All commands run from `.infrastructure/`:

```bash
npm run build      # Compile TypeScript
npm run watch      # Watch mode
npm run format     # Format with Prettier
npm run cdk        # CDK CLI access

# Common CDK operations
npx cdk synth              # Synthesize CloudFormation templates
npx cdk diff               # Compare deployed vs local state
npx cdk deploy --all       # Deploy all stacks
npx cdk deploy StackName   # Deploy a single stack
```

There are no tests configured in this project.

Deployment is automated via GitHub Actions on push to `main` (see `.github/workflows/aws-deploy.yml`). Target AWS account: `664759038511` (us-east-1).

## Architecture

The project is a multi-stack AWS CDK app. The entry point is `.infrastructure/bin/homeweb.ts`, which instantiates all stacks. Stack definitions live in `.infrastructure/lib/`.

### Stack dependency: CdnWebStack → IamStack

`CdnWebStack` creates an S3 bucket for processed media and a CloudFront distribution at `cdn.thonbecker.com`. It exports the bucket ARN, which `IamStack` imports to scope IAM permissions for Bedrock/Polly/S3 access. The IAM stack stores generated access keys in AWS Secrets Manager.

### Independent stacks

- **NextcloudMonitoringStack**: Deploys a Node.js 22.x Lambda (`.infrastructure/functions/nextcloud-monitor/index.ts`) on a 5-minute EventBridge schedule. It checks Lightsail instance health metrics and Uptime Kuma status, performs auto-recovery (stop/restart), and sends SNS alerts.
- **EnteStack**: S3 bucket and IAM user for Ente Photos self-hosted service, with CORS and versioning configured.

### Cross-stack references

Stacks pass data via CDK stack outputs/imports (not SSM or hardcoded values). When adding a new stack that needs resources from an existing stack, follow the `CdnWebStack` → `IamStack` pattern of exporting from the producing stack and accepting as a constructor prop in the consuming stack.
