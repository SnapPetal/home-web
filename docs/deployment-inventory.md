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
| `github-oidc-stack` | HomeWeb production deployment role |
| `personal-web-github-oidc-stack` | PersonalWeb production publishing role |
| `budget-stack` | Reconcile existing Personal Budget notifications |

## Deployment controls

`deploy.yml` keeps an explicit stack list and preflight list. After synthesis,
`deployment/check_coverage.py` compares them to CDK's assembly manifest. `deployment/manual-stacks.json` records
explicit reviewed exclusions with reasons. Every synthesized stack must be either
in the automatic deploy list or the manual inventory (never both), and must be
preflighted. Unknown omissions, stale exclusions, and transitive dependencies that would
automatically deploy a manual stack fail the check. PR CI runs the
same coverage check. The retired `nextcloud-monitoring-stack` is preflight-only:
its existing retirement script remains separate from CDK. The retired Server Bot
stack remains outside this deployment; retained cross-stack exports are unchanged.

The production concurrency group is independent of branch/ref and does not cancel
an active rollout on a new push. GitHub concurrency is not a cross-repository lock
and does not guarantee FIFO execution or retain every pending run. The separate
OpenCloud MCP image publisher and PersonalWeb repository are not serialized by
this lock. Coordinate initial MCP infrastructure provisioning before publishing.

Preflight makes only `DescribeStacks` calls. It waits up to 30 minutes per stack,
with bounded CLI calls, through creation/update/import/deletion and cleanup
states. Authorization/network errors, unknown states, failure states, and rolled
back stacks stop the job rather than being mistaken for an absent stack. A
completed rollback requires inspection and an explicit recovery decision; this
helper never continues rollback, deletes resources, or changes protection.

**Existing exception:** `onlyoffice-stack` in `ROLLBACK_COMPLETE` still reaches the
pre-existing destructive recovery block. That block is not changed or endorsed
by this patch. It can delete an instance, IAM credentials, and secrets without
recovery. Review and separately authorize its replacement before live rollout.

## Review before deployment

- Drain any pre-patch deployment runs before the first rollout: the old
  ref-specific concurrency group does not coordinate with the new group.

- `opencloud-mcp-stack` remains excluded from automatic deployment, explicitly
  recorded in `deployment/manual-stacks.json`. Its missing deployment must be
  resolved separately: inspect `cdk diff opencloud-mcp-stack` and approve its
  IAM/credential changes before enrolling it. No IAM definitions changed here.
- Do not run `deploy.yml` merely to test these safeguards: existing stages can
  delete OnlyOffice resources, retire monitoring, release an IP, and update IAM.
- PR synthesis and mocked tests do not establish production health, snapshot
  recoverability, current stack policy enforcement, or live AWS permissions.
- The pipeline's existing health/rollback gaps need separate application-level
  work. In particular, publishing a digest/jar does not prove a host applied it.
- Preserve automatic snapshots; this change introduces no backup tooling and
  does not alter snapshot retention or schedules.

## Local checks

From `.infrastructure/`, with Node 24 and pnpm:

```sh
python3 -m unittest discover -s deployment -p '*_test.py' -v
pnpm install --frozen-lockfile
pnpm build
pnpm cdk synth --no-lookups
python3 deployment/check_coverage.py cdk.out/manifest.json
```

The preflight tests mock AWS CLI responses; they need no AWS credentials and make
no live changes. Coverage tests include missing/new/duplicate stacks and malformed
workflow shapes. Do not substitute a fixture assembly for the synthesized
assembly in CI.
