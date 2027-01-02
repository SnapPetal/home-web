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
5. **Deterministic recovery (max 1 reboot)**: Outside the maintenance window, if a Lightsail VM host (`personal-web`, `vaultwarden`, `homeassistant`) is down and does **not** have the `auto-rebooted` label, calls `Lightsail.RebootInstance` using `n8n-recovery` (never attached to any AI node), adds `auto-rebooted`, and comments on the `status` issue.
6. **Log diagnostics & escalation**: If a VM remains down on the next check after `auto-rebooted` (or a container service `ente`/`searxng` or static site is down) and does not yet have `escalated`:
   - Collects read-only logs (`Homeweb-CollectDiagnostics` over SSM for VMs, `Lightsail.GetContainerLog` for containers) using `n8n-recovery`.
   - Scrubs `Bearer` tokens and AWS key patterns (`AKIA`/`ASIA`).
   - Sends scrubbed logs to the dedicated **Ops Diagnostics Agent** (`n8n-ops-bedrock`, Bedrock Claude Sonnet) for root-cause analysis.
   - Opens one escalation issue in `SnapPetal/home-web` labeled `ops-incident`, `incident`, `needs-human`, `service:<name>`, and adds `escalated` + link comment on `SnapPetal/status`.

### Lane 2 — Repo Work (`github-issue-triage.json` + `pr-lifecycle-review.json`, all active `SnapPetal/*` except `status`)

Automates issue triage, coding dispatch, PR creation, 1M-context PR review, and low-risk auto-merge across active non-fork `SnapPetal/*` repositories (`home-web`, `bible-verse`, `cdk-simplewebsite-deploy`, `cloudflare-os-personal`, `faith-home-restoration-web`, `legacy-nursery`, `personal-web`):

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
4. **Sandboxed Coding in GitHub Actions (`agent-code.yml` via `SnapPetal/agent-workflows`)**:
   - Each repo keeps only a thin ~30-line `.github/workflows/agent-code.yml` caller referencing `SnapPetal/agent-workflows/.github/workflows/agent-code-reusable.yml@main` (declaring its toolchain and verification commands).
   - Runs Claude Code on Amazon Bedrock (`us.anthropic.claude-sonnet-4-6`, `--max-turns 50`, OIDC role `GitHubActionsCodingAgentBedrock`) inside a fresh disposable GitHub runner, verifies tests/builds, and pushes branch `agent/issue-<N>` (iterating on existing PR review comments/CI failures on passes 2–3).
5. **Centralized PR Creation, 1M Bedrock Review & Auto-Merge in n8n (`pr-lifecycle-review.json`)**:
   - Every 5 minutes, n8n polls the 7 active repos using `GitHub Repo Work` PAT (no `AGENT_PR_TOKEN` secrets and no per-repo `agent-review.yml` files needed):
     - **Auto-open PR**: Any pushed `agent/issue-<N>` branch with commits ahead of `main` and an open issue `#<N>` automatically gets a PR opened (`Closes #<N>`), immediately triggering the repo's CI checks.
     - **Bedrock PR Review**: Any open non-draft `agent/issue-<N>` PR explicitly tied to an issue (standalone PRs not tied to an issue are ignored) is reviewed once per `headSha` by **Bedrock Claude Haiku 5.5** (`us.anthropic.claude-haiku-5-5`) using the full PR diff and repo `AGENTS.md`, posting a review comment tagged `<!-- n8n-bedrock-review: <headSha> verdict=<verdict> -->`.
     - **3-pass enforcement**: `Changes requested` or CI failures clear `agent-dispatched` on passes 1–2 so `github-issue-triage.json` triggers the next pass, or escalate to `needs-human` on pass 3. `Human review required` escalates to `needs-human` immediately.
     - **Deterministic Auto-Merge**: When the latest `headSha` has `verdict=ready`, the linked issue is `agent-ready` + `risk:low` (no `needs-human`/`ai:hold`), no protected paths are touched (`user-access-stack.ts`, `personal-database-stack.ts`, `iam-stack.ts`, `github-deploy-access/`, `.github/workflows/`, `deployment.jsonc`), and all GitHub Actions workflow runs for `headSha` passed, n8n squash-merges the PR (triggering `Deploy` on `main`), deletes `agent/issue-<N>`, and closes issue `#<N>`.

### Lane 3 — Data Broker Opt-Out (`data-broker-registry-sync.json`, `data-broker-optout-sender.json`, `data-broker-reply-watcher.json`)

Automates recurring data-broker deletion/opt-out emails and reply tracking using native n8n Data Tables (`data_brokers` and `opt_out_profile`) on `/n8n-data` SQLite with zero PII in git and `saveDataSuccessExecution: "none"` on sender/watcher runs:

1. **Registry Sync (`data-broker-registry-sync.json`)**: Runs monthly on the 1st at `09:00 America/Chicago` (plus manual trigger). Seeds 25 curated high-impact brokers and fetches the community opt-out list (`Big-Ass-Data-Broker-Opt-Out-List`) and CA CPPA registry page, deduplicating by email/name and inserting only new rows into `data_brokers` (never overwriting existing status/history).
2. **Daily Drip Sender (`data-broker-optout-sender.json`)**: Runs daily at `10:00 America/Chicago` (outside the `02:00–04:45` maintenance window). Reads all household profile rows from `opt_out_profile` (deduplicating by name, preferring the latest complete row), selects up to 8 due brokers (`new`, 45-day non-response follow-up, or 90-day re-suppression), drafts individual jurisdiction-aware deletion requests per person (up to 16 emails/day for a 2-person household), and sends via **AWS SES** (`AWS SES Privacy Opt-Out`) with a 20–45s Wait between sends.
3. **Reply Watcher & Daily Digest (`data-broker-reply-watcher.json`)**: Polls the Gmail `DataBrokers` label over **IMAP** (`Privacy Mailbox IMAP`, fed by Cloudflare Email Routing `privacy@thonbecker.biz` → Gmail filter) for `UNSEEN` replies, matches each reply to `data_brokers`, classifies with deterministic rules first (`bounced`, `needs_manual`, `confirmed`, `auto_ack`), falls back to **Bedrock Claude Haiku** (`AWS Bedrock Work Triage`, `us.anthropic.claude-haiku-5-5`) for ambiguous replies, and updates `data_brokers`. At `18:00 America/Chicago`, sends a single daily **AWS SES** digest to `thon.becker@gmail.com` listing only `needs_manual` items (confirmation links and web-form brokers); stays silent when nothing needs manual action.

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
        = fine-grained PAT with `Issues: Read & Write`, `Actions: Read & Write`,
        `Contents: Read & Write`, and `Pull requests: Read & Write` across active
        `SnapPetal/*` repositories excluding `SnapPetal/status` and
        `SnapPetal/agent-workflows`).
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
     - `pr-lifecycle-review.json` — polls the 7 active non-`status` repos every
       5 minutes to open PRs from pushed `agent/issue-<N>` branches, run
       Bedrock PR review (`us.anthropic.claude-haiku-5-5` via `n8n-triage-bedrock`),
       retry/escalate up to 3 passes, and squash-merge low-risk `agent-ready` PRs
       once GitHub Actions CI passes.
   - Select the matching credentials in each node and activate all three workflows.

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
    only for the Repo Work Triage and 1M PR Review agents (`github-issue-triage.json`
    and `pr-lifecycle-review.json`).
  - `GitHubActionsCodingAgentBedrock`: GitHub OIDC role for
    `.github/workflows/agent-code.yml` across `SnapPetal/*` except `status`
    (Bedrock Claude invoke only; PR branch write only).
- **Data Broker Opt-Out lane**:
  - `n8n-ses-privacy` (`n8n/ses-privacy-credentials`): `ses:SendEmail` and
    `ses:SendRawEmail` scoped strictly to `identity/thonbecker.biz` with
    `ses:FromAddress = privacy@thonbecker.biz` (no other AWS permissions).
