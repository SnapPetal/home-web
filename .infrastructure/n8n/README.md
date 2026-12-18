# n8n (`n8n.thonbecker.biz`)

Self-hosted n8n on Lightsail instance `n8n` (Ubuntu 24.04, `small_3_0`: 2 vCPU,
2 GB RAM, 60 GB SSD, \$12/month, 1 GB swap), published exclusively via a
remotely managed Cloudflare Tunnel.

SQLite stays on `/n8n-data` (covered by daily Lightsail snapshots at 08:00 UTC)
so n8n remains independent of `personal-database` and can continue monitoring
and opening GitHub incidents if Postgres goes down.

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
       Triage Agent (`n8n-triage-bedrock`), and dispatches
       `.github/workflows/agent-code.yml` when you add the `ai-implement` label.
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
