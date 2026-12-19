# n8n (`n8n.thonbecker.biz`)

Self-hosted n8n on Lightsail instance `n8n` (Ubuntu 24.04, `small_3_0`: 2 vCPU,
2 GB RAM, 60 GB SSD, \$12/month, 1 GB swap), published exclusively via a
remotely managed Cloudflare Tunnel.

SQLite stays on `/n8n-data` (covered by daily Lightsail snapshots at 08:00 UTC)
so n8n remains independent of `personal-database` and can continue monitoring
and opening GitHub incidents if Postgres goes down.

## How It Works

Two strictly separated n8n workflows run every 5 minutes on `https://n8n.thonbecker.biz` (outbound polling only—zero public webhook endpoints, protected behind Cloudflare Zero Trust `Personal administrator` only).

### Lane 1 — Server Ops (`server-monitor.json`, `SnapPetal/status` only)

Keeps `status.thonbecker.biz` (`SnapPetal/status`, Upptime) running untouched while automatically verifying, recovering, resolving, or escalating outages:

1. **Poll**: Every 5 minutes, fetches open issues from `SnapPetal/status` using `GitHub Server Ops Token`.
2. **Verify health**: Matches each issue to its service catalog entry and probes the live endpoint up to 3 times (`5s` backoff).
3. **Auto-resolve**: If the live probe returns an expected status (e.g. `200` on `vault.thonbecker.biz/api/alive`), comments the verified recovery timestamp and closes the `SnapPetal/status` issue.
4. **Maintenance suppression**: Between `02:00–04:45 America/Chicago` (nightly `unattended-upgrades` reboots and Sunday `04:15` SSM patching), confirmed outages are skipped rather than rebooted or escalated.
5. **Deterministic recovery (max 1 reboot)**: Outside the maintenance window, if a Lightsail VM host (`personal-web`, `vaultwarden`, `mailcow`, `homeassistant`) is down and does **not** have the `auto-rebooted` label, calls `Lightsail.RebootInstance` using `n8n-recovery` (never attached to any AI node), adds `auto-rebooted`, and comments on the `status` issue.
6. **Log diagnostics & escalation**: If a VM remains down on the next check after `auto-rebooted` (or a container service `ente`/`searxng` or static site is down) and does not yet have `escalated`:
   - Collects read-only logs (`Homeweb-CollectDiagnostics` over SSM for VMs, `Lightsail.GetContainerLog` for containers) using `n8n-recovery`.
   - Scrubs `Bearer` tokens and AWS key patterns (`AKIA`/`ASIA`).
   - Sends scrubbed logs to the dedicated **Ops Diagnostics Agent** (`n8n-ops-bedrock`, Bedrock Claude Sonnet) for root-cause analysis.
   - Opens one escalation issue in `SnapPetal/home-web` labeled `ops-incident`, `incident`, `needs-human`, `service:<name>`, and adds `escalated` + link comment on `SnapPetal/status`.

### Lane 2 — Repo Work (`github-issue-triage.json`, all active `SnapPetal/*` except `status`)

Automates issue triage, coding dispatch, and PR review across active non-fork `SnapPetal/*` repositories (`home-web`, `bible-verse`, `cdk-simplewebsite-deploy`, `cloudflare-os-personal`, `faith-home-restoration-web`, `legacy-nursery`, `personal-web`):

1. **Poll & isolate**: Every 5 minutes, lists active `SnapPetal/*` repos using `GitHub Repo Work`, excludes `SnapPetal/status`, and skips pull requests and `ops-incident` issues.
2. **Triage untriaged issues** (issues without `triaged`):
   - Fetches the repo's `AGENTS.md` (if present).
   - Calls the dedicated **Work Triage Agent** (`n8n-triage-bedrock`, Bedrock Claude Haiku) to classify the issue (`agent-ready`, `needs-human`, or `needs-info`) and rate risk (`low`, `medium`, `high`).
   - Applies a programmatic safety override: any issue mentioning `PersonalDatabaseStack`, `personal-database`, `iam-stack`, `user-access-stack`, `GenerateSecretString`, `encryptionKey`, `rsa_key`, `DeleteInstance`, `Organizations`, or carrying `incident`/`auto-rebooted` is forced to `needs-human`.
   - Posts the triage summary and proposed plan as a comment and applies labels:
     - `agent-ready` + `risk: low` → adds `triaged`, `agent-ready`, `risk:low`, and **auto-adds `ai-implement`**.
     - `agent-ready` + `risk: medium`/`high` → adds `triaged`, `agent-ready`, `risk:medium`/`risk:high` (waits for you to add `ai-implement` manually; human merge required).
     - `needs-human` / `needs-info` → adds `triaged`, classification, and `risk:*` (human review required).
3. **Dispatch Bedrock coding agent (max 3 passes)**: On the next 5-minute poll, any open issue with `ai-implement`, without `agent-dispatched`, and without `needs-human` checks its pass labels (`agent-pass-1`, `agent-pass-2`, `agent-pass-3`):
   - **Passes 1–3**: Dispatches `.github/workflows/agent-code.yml` with `pass_number` (`1`, `2`, or `3`), adds `agent-dispatched` + `agent-pass-<N>`, and comments the pass number.
   - **After 3 passes**: Stops all automation, adds `needs-human`, and comments that the 3-pass automated limit was reached.
4. **Code & PR review in GitHub Actions (global reusable workflows)**:
   - Global defaults live centrally in **`SnapPetal/agent-workflows`** (public, zero secrets): `.github/workflows/agent-code-reusable.yml` and `.github/workflows/agent-review-reusable.yml`. Each repo only keeps ~30-line caller stubs declaring its toolchain capability and optional per-repo overrides (`allow_auto_merge`, `max_passes`, `max_turns`, `bedrock_model`, `require_linked_issue`, `extra_safety_rules`, `extra_review_rules`, `extra_protected_paths`) plus its own `AGENTS.md`.
   - `agent-code-reusable.yml` rejects `pass_number > max_passes`, assumes OIDC role `GitHubActionsCodingAgentBedrock`, runs Claude Code on Amazon Bedrock (`us.anthropic.claude-sonnet-4-6`, `--max-turns 50`) on branch `agent/issue-<N>` (iterating on existing PR review comments/CI failures on passes 2–3), runs the repo's tests/checks, and opens/updates a PR against `main` (`Closes #<N>`). If a pass fails before `max_passes`, it clears `agent-dispatched` so n8n triggers the next pass; on the final pass failure, it adds `needs-human`.
   - `agent-review-reusable.yml` assumes the separate read-only OIDC role `GitHubActionsReviewAgentBedrock`, runs Claude Code on Amazon Bedrock with the **1M-token context window** (`us.anthropic.claude-sonnet-4-6[1m]`), and reviews only non-draft `agent/issue-*` PRs explicitly tied to a GitHub issue (`closingIssuesReferences` / `Closes #N`, `Fixes #N`, `Resolves #N`). PRs not tied to an issue are ignored. Its verdict controls the loop:
     - **`Ready to merge`**: If `allow_auto_merge` is enabled, the linked issue is `agent-ready` + `risk:low` (no `needs-human`/`ai:hold`), and the diff touches no protected IAM/DB/workflow paths (`user-access-stack.ts`, `personal-database-stack.ts`, `iam-stack.ts`, `github-deploy-access/`, `.github/workflows/`, plus repo `extra_protected_paths`), a separate deterministic **`Auto-Merge Low-Risk PR`** job waits for all CI checks to pass and squash-merges the PR (deleting the `agent/issue-<N>` branch and closing the issue). Medium/high-risk or protected-path PRs stay open for human merge.
     - **`Changes requested`**: Clears `agent-dispatched` on passes 1–2 so n8n schedules the next pass, or escalates to `needs-human` once `agent-pass-<max_passes>` is set.
     - **`Human review required`**: Security/IAM/retention/policy violations escalate immediately to `needs-human` without burning remaining passes.

### Label Reference

| Label | Lane | Added By | Meaning |
| --- | --- | --- | --- |
| `auto-rebooted` | Server Ops | n8n | One automatic Lightsail reboot was already attempted on this outage. |
| `escalated` | Server Ops | n8n | Logs were diagnosed and an `ops-incident` issue was opened in `home-web`. |
| `ops-incident` | Server Ops | n8n | Infrastructure outage escalation in `home-web` (ignored by Repo Work lane). |
| `triaged` | Repo Work | n8n | Issue has been evaluated by the Bedrock Work Triage Agent. |
| `agent-ready` | Repo Work | n8n | Safe for autonomous PR implementation. |
| `needs-human` | Repo Work | n8n | Requires human engineering/approval (or hit a safety override). |
| `needs-info` | Repo Work | n8n | Needs clarification before implementation. |
| `risk:low` / `medium` / `high` | Repo Work | n8n | Risk level from Bedrock triage (`risk:low` + `agent-ready` is eligible for auto-implement and auto-merge after CI + review). |
| `ai-implement` | Repo Work | n8n (`low` risk) or human | Approved to dispatch `.github/workflows/agent-code.yml` on Bedrock. |
| `agent-dispatched` | Repo Work | n8n | A coding pass is active or awaiting human merge (cleared on retryable pass 1–2 failure/`Changes requested`). |
| `agent-pass-1` / `2` / `3` | Repo Work | n8n | Tracks automated coding passes attempted on the issue; reaching pass 3 without resolution routes to `needs-human`. |

## First-time rollout

1. **Deploy `ssm-stack` and `n8n-stack`** (runs automatically on merge to `main`,
   or locally with `--profile homeweb-agent`).
2. **Mint the SSM hybrid activation** so the host registers itself via
   `n8n-ssm-register.timer`:
   ```bash
   bash .infrastructure/ssm/create-activations.sh
   ```
3. **Create the remotely managed Cloudflare Tunnel `n8n`**:
   - Via GitHub Actions: run `Deploy` (`workflow_dispatch`) with
     `create_n8n_tunnel` checked (requires `GitHubActionsHomeWebProdDeploy` to
     allow `secretsmanager:{DescribeSecret,GetSecretValue,PutSecretValue}` on
     `n8n/cloudflare-tunnel-*`), **or**
   - Locally with `homeweb-agent` AWS credentials:
     ```bash
     AWS_PROFILE=homeweb-agent \
     CLOUDFLARE_API_TOKEN=... \
     CLOUDFLARE_ACCOUNT_ID=... \
     bash .infrastructure/n8n/create-tunnel.sh
     ```
4. **Configure Cloudflare DNS & Zero Trust Access (Personal Administrator Only)**:
   - Create a proxied CNAME for `n8n.thonbecker.biz` pointing to
     `<tunnel-id>.cfargotunnel.com` (printed by `create-tunnel.sh`).
   - Protect the **entire** `n8n.thonbecker.biz` hostname with a Cloudflare
     Access application restricted strictly to your personal administrator
     email only—with **no** `/webhook/*` bypass. Both workflows are 100%
     outbound polling, so no unauthenticated endpoints are exposed.
5. **Import workflows & bind separate credentials per lane in n8n**:
   - Complete owner setup at `https://n8n.thonbecker.biz`.
   - **Lane 1 — Server Ops (`server-monitor.json`, `SnapPetal/status` only)**:
     1. **GitHub Server Ops Token** (`GitHub API` credential: User `SnapPetal`, Access Token
        = fine-grained PAT with `Issues: Read & Write` on `SnapPetal/status` and
        `SnapPetal/home-web` only; no Actions dispatch or code access).
     2. **AWS Lightsail Recovery (`n8n-recovery`)** (`AWS` credential from Secrets Manager
        `n8n/recovery-credentials`, region `us-east-1`). Deterministic reboot & log fetch
        only—never attached to any AI/LLM node.
     3. **AWS Bedrock Ops Diagnostics (`n8n-ops-bedrock`)** (`AWS` credential from Secrets
        Manager `n8n/ops-bedrock-credentials`, region `us-east-1`). Dedicated Bedrock
        identity for the Ops Diagnostics Agent that analyzes scrubbed host/container logs.
   - **Lane 2 — Repo Work Triage & Coding (`github-issue-triage.json`, all `SnapPetal/*` except `status`)**:
     1. **GitHub Repo Work Token** (`GitHub API` credential: User `SnapPetal`, Access Token
        = fine-grained PAT with `Issues: Read & Write`, `Actions: Read & Write`, and
        `Contents: Read` across `SnapPetal/*` repositories excluding `SnapPetal/status`).
     2. **AWS Bedrock Work Triage (`n8n-triage-bedrock`)** (`AWS` credential from Secrets
        Manager `n8n/triage-bedrock-credentials`, region `us-east-1`). Dedicated Bedrock
        identity for classifying feature/bug issues.
   - Import both workflows from `.infrastructure/n8n/workflows/`:
     - `server-monitor.json` — polls open issues on `SnapPetal/status` every 5
       minutes, verifies service health (3× retry), reboots VM-backed Lightsail
       hosts once outside `02:00–04:45` America/Chicago (`auto-rebooted` prevents
       reboot loops), resolves/closes the `SnapPetal/status` issue once healthy,
       and if still down collects read-only logs (`Homeweb-CollectDiagnostics`
       over SSM for VMs, `Lightsail GetContainerLog` for `ente`/`searxng`), runs
       the dedicated Ops Diagnostics Agent (`n8n-ops-bedrock`), and opens one
       `ops-incident` escalation issue in `SnapPetal/home-web`.
     - `github-issue-triage.json` — polls open issues across all active
       `SnapPetal/*` repositories **except `SnapPetal/status`** (and skips
       `ops-incident` issues) every 5 minutes, triages with the dedicated Work
       Triage Agent (`n8n-triage-bedrock`), auto-labels low-risk `agent-ready`
       issues with `ai-implement` (medium/high risk wait for manual
       `ai-implement`), and dispatches `.github/workflows/agent-code.yml`.
       Opened `agent/*` PRs are reviewed by the separate read-only
       `.github/workflows/agent-review.yml` workflow.
   - Select the matching credentials in each node and activate both workflows.

`status.thonbecker.biz` (`SnapPetal/status`) remains active and unchanged.

## IAM & Agent Separation

- `n8n-instance`: reads only `n8n/cloudflare-tunnel`, `n8n/images`, `n8n/runtime`,
  and SSM registration secrets.
- **Server Ops lane**:
  - `n8n-recovery` (`n8n/recovery-credentials`): Lightsail health reads,
    `GetContainerLog`, `RebootInstance`/`StartInstance`, and `ssm:SendCommand`
    scoped strictly to the read-only `Homeweb-CollectDiagnostics` document on
    tagged monitored VMs, with explicit `Deny` on deletes, Session Manager
    (`ssm:*Session`), SSM document mutations, `iam:*`, `secretsmanager:*`, and
    `bedrock:*`.
  - `n8n-ops-bedrock` (`n8n/ops-bedrock-credentials`): `bedrock:InvokeModel*`
    only for the Server Ops Diagnostics Agent (`server-monitor.json`).
- **Repo Work lane**:
  - `n8n-triage-bedrock` (`n8n/triage-bedrock-credentials`): `bedrock:InvokeModel*`
    only for the Repo Work Triage Agent (`github-issue-triage.json`).
  - `GitHubActionsCodingAgentBedrock`: GitHub OIDC role for
    `.github/workflows/agent-code.yml` across `SnapPetal/*` except `status`
    (Bedrock Claude invoke only; PR branch write only).
  - `GitHubActionsReviewAgentBedrock`: separate GitHub OIDC role for
    `.github/workflows/agent-review.yml` across `SnapPetal/*` except `status`
    (Bedrock Claude invoke only; read-only code review).
