# Production deployment inventory

Source-of-truth: `.infrastructure/bin/homeweb.ts`; account `664759038511`, region
`us-east-1`. This is a code inventory, not an assertion of live service health.
Keep construct IDs, retained resources, database logical ID `Database`, and
snapshot settings unchanged when reorganizing code.

| Stack | Responsibility / runtime |
| --- | --- |
| `cdn-page-stack` | Media/CDN storage and delivery; exports consumed by IAM |
| `iam-stack` | PersonalWeb service identity and permissions; depends on CDN |
| `s3-vectors-stack` | Vector storage and explorer access; depends on IAM |
| `ente-stack` | Photo storage, Museum container service, static photos site |
| `searxng-stack` | Search container service and tunnel configuration secrets |
| `ssm-stack` | Hybrid registration and weekly Ubuntu maintenance |
| `vaultwarden-stack` | Password manager Lightsail host; depends on SSM |
| `opencloud-archive-stack` | One-time delayed expiry of retained OpenCloud bucket versions |
| `mailcow-stack` | Mail Lightsail host; depends on SSM |
| `homeassistant-stack` | Home Assistant Lightsail host; depends on SSM |
| `n8n-stack` | n8n workflow automation Lightsail host and Bedrock/OIDC roles; depends on SSM |
| `personal-database-stack` | Imported, retained Lightsail Postgres; no replacement |
| `personal-site-stack` | Static site/CDN and Spring Boot Lightsail host; depends on SSM |
| `user-access-stack` | Human IAM users (`thonbecker`, `jadenbecker`) with MFA enforcement, CLI readonly user, and assumable agent operator role |
| `github-deploy-access` app | Separate CDK app (`bin/github-deploy-access.ts`) for imported GitHub roles and provider; excluded from routine deployment |
| `budget-stack` | Personal Budget ($135/month), AI Marketplace Monthly budget ($25/month), and daily Cost Anomaly Detection ($5 spike) |

## Routine deployment scope

The deployment workflow lists the 13 routine stacks directly. Budget, archive and
administrative access stacks are excluded. The workflow retains the personal-web
SSM apply steps and SearXNG/Ente container deployments.
