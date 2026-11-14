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
| `onlyoffice-stack` | Office Lightsail host; depends on SSM |
| `opencloud-stack` | Files/Radicale Lightsail host; depends on SSM |
| `opencloud-mcp-stack` | Independent MCP ECR repository and credential resources |
| `mailcow-stack` | Mail Lightsail host and MCP integration; depends on SSM |
| `homeassistant-stack` | Home Assistant Lightsail host; depends on SSM |
| `personal-database-stack` | Imported, retained Lightsail Postgres; no replacement |
| `personal-site-stack` | Static site/CDN and Spring Boot Lightsail host; depends on SSM |
| `github-oidc-stack` | HomeWeb production deployment role. Stays in this app; see `github-deploy-access/ADOPTION.md` |
| `personal-web-github-oidc-stack` | PersonalWeb production publishing role. Stays in this app |
| `github-deploy-access` app | Separate CDK app (`bin/github-deploy-access.ts`) for the other repositories' GitHub entry roles. The deploy workflow synthesizes it before the routine stacks. Adoption is import-only |
| `budget-stack` | Reconcile existing Personal Budget notifications |

## Routine deployment scope

The routine allowlist is `deployment/routine-stacks.json` (13 stacks). The four
non-routine app stacks remain defined, unchanged, in `manual-stacks.json`.
Administrative OIDC, budget and historical cleanup are excluded from routine CI.
OpenCloud MCP remains manual-only. Unrelated projects, CDKToolkit and daily-health
are outside this scope. Resource definitions, physical IDs and retention are unchanged.

Each deployment context is synthesized once, its actual assembly dependency closure
is checked, and `cdk deploy --app cdk.out` consumes that assembly. Unknown stacks,
physical stack-name changes, wrong account/region, excluded transitive dependencies,
unknown dependency IDs and nested assembly dependencies fail closed.

This guard is not IAM isolation. The existing role can still assume shared bootstrap
roles until a separately reviewed role/policy migration restricts that path.
The source's existing tunnel/static-IP migration logic is preserved but has NOT been
approved or executed by this candidate. Do not run deployment merely to test guards.
Direct Ente and Mailcow publishing, PersonalWeb publishing, and named SSM apply
operations remain unchanged. SearXNG runtime deployment remains manual-only.

Local tests use fixtures solely as unit tests, never as synth evidence.
On November 6, 2026, [Docker-backed validation](https://github.com/SnapPetal/home-web/actions/runs/42313382377)
at commit `c093acd446f4d4a44926106df3c39f74fd11dbe5` synthesized both pinned baseline
`43c243be9016918cbab176e3b706c73d2a50137d` and candidate in default,
`preparePersonalWebStaticIpRelease=true` and `personalWebTunnelServing=true` contexts.
All three pairs matched exactly for templates, assembly/dependency metadata, asset
manifests and staged asset hashes. The temporary branch-specific validator was
removed after this evidence was recorded; reusable deployment checks remain.
This source-only change does not deploy AWS resources or establish live IAM isolation.
