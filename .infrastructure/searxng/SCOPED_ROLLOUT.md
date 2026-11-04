# Private SearXNG rollout

This additive integration is based on main
`0105cf15c03397c46dd42d694825bbd07e79c8ce` and PR1426 head
`fba7260c1d68be24e4093f6089d0cedee9b3e50e`. It preserves the untagged-only
registry lifecycle policy, retention CI, narrow recovery IAM policy and recovery
runner. The recovery workflow completed on 2026-11-04; a limiter dispatch must
still read and bind the actual current ACTIVE version, never assume a version.

## Required before deployment

- Independently review this integration and pass CI on the exact source,
  including the real pinned-image tests. Local synthetic tests are not production
  validation. The production workflow repeats real-container tests before AWS login.
- Use the verbatim pinned official resolver documented in `rollout/UPSTREAM.md`.
  A sanitized protocol check validates its advertised schema and a literal-only
  public marker result before image pushes. It never requests a real secret.
  The launcher rejects inherited dynamic references and discards resolver stderr;
  only its two explicit current references may resolve. The resolver transiently
  places resolved values in child argv. Do not expose process arguments or raw logs.
- If any credential resolution is denied, stop. No direct secret-read fallback,
  old deployment credential injection or IAM expansion is implemented.
- Arrange publication without accidentally dispatching broad Deploy. Its SearXNG
  runtime step becomes an explicit not-deployed notice; unrelated steps still
  change other systems. Publication, merge and dispatch remain separate actions.
- The manual rollout, recovery and broad Deploy share `homeweb-production-deploy`
  with cancellation disabled. That lock does not serialize out-of-band AWS writers.

## No-delete registry admission

The build path builds both linux/amd64 images locally with attestations disabled,
then requires a complete paginated inventory and `digest_count + 2 <= 20` before
any push. It checks the current app and connector digests exist and have tags,
rejects reused new-build tags, and refreshes the inventory before and after each
push while reserving the remaining worst-case new digests. At capacity it stops;
it never deletes, untags, changes lifecycle policy or retargets an existing tag.
Current and rollback images are preserved because there are no deletion actions.

This is admission for this controlled workflow, not a global ECR quota, byte cap,
automatic cleanup system or durable rollback catalog. Recovery and out-of-band
writers are not retroactively constrained. A failed/partial push remains counted
on the next inventory. Future cleanup needs separately reviewed exact candidates,
recovery evidence and authorization; this patch grants none.

## Capacity evidence

Use an already-authorized read-only metric source. This is a trusted operator
attestation of the actual response, not cryptographic authentication of arbitrary
JSON. Do not route around a denied principal or invent measurements. No IAM
expansion or capacity bypass is implemented. Supply account, region, service,
post-rotation ACTIVE deployment version, collector principal, and UTC times:

    {
      "account": "664759038511", "region": "us-east-1", "service": "searxng",
      "deployment_version": "ACTUAL_ACTIVE_INTEGER",
      "source_principal": "arn:aws:iam::664759038511:user/ALREADY_AUTHORIZED_READER",
      "metric": "MemoryUtilization", "statistic": "Maximum", "period": 300,
      "window_start": "ACTUAL_UTC_START", "window_end": "ACTUAL_UTC_END",
      "collected_at": "ACTUAL_UTC_COLLECTION", "peak_percent": 0,
      "points": [{"timestamp": "ACTUAL_UTC_SAMPLE", "maximum": 0}]
    }

Values above are placeholders, not deployment evidence. At least six unique
five-minute Maximum samples must span 25 minutes inside a 30–65 minute window.
The whole window must begin after the actual current deployment creation time.
No gap may exceed ten minutes. All samples must be finite, nonnegative and
below 70%; declared peak must match. The evidence expires 15 minutes after its
window end/collection and is rechecked immediately before submission. If builds
outlast that window, collect new evidence and rerun after inspecting current
state. There is no skip switch. Read-only preflight does not write AWS resources.

## Exact mutation scope

The manual workflow requires the exact reviewed main SHA and current deployment
version. It first checks an ACTIVE Nano/scale-1 two-container private baseline,
no pending deployment, expected repository and dormant domain mappings. It builds
only the two pinned SearXNG/Valkey images, pushes to existing ECR, and submits
immutable image digests. The existing cloudflared image/config is unchanged.

The submit process resolves current secrets securely and checks they match the
post-rotation service. It changes only SearXNG image + limiter=true and adds the
private ephemeral Valkey container. No GetSecretValue is called by our code;
only the unmodified approved resolver performs its documented resolution.
No DNS, Access, domain mappings, service size, IAM, PostgreSQL or snapshots are
changed. Secret payloads remain in child process memory and AWS's existing
plaintext deployment environment. No logs/artifacts contain these values.

No deployment submission is retried. A timeout is reconciled by exact desired
configuration and newer version, with safe version-only output. ACTIVE is not
end-to-end success: verify Access email flow, searches, rate limiting, closed
origin, healthy tunnel and fresh memory afterward. Real production requests
and deliberate outages need their appropriate existing authorization.

Rollback is a reviewed image/config deployment retaining current rotated
credentials. Never activate a pre-rotation deployment or expose a public origin.
The candidate stops after its exact deployment is ACTIVE; the operator owns final
verification and any authorized rollback.

## Explicit routing change against main 0105cf15

Only the SearXNG image/runtime step and its directly preceding comments change
in `.github/workflows/deploy.yml`. The replacement runs no AWS commands, image
builds, credential resolution, or deployment; it prints a constant notice and
writes a constant job-summary statement that SearXNG was **not deployed**. A
successful broad job therefore means its remaining services succeeded, not a
SearXNG rollout. The manual workflow is the sole SearXNG image/runtime route.

No other broad workflow step, trigger, input, concurrency rule or protection is
changed. Existing `searxng-stack` CDK management and explicitly requested tunnel
creation remain as before; this routing change covers image/runtime deployment
only. Other services continue through their existing path. The candidate does
not assert that unrelated existing broad-workflow logging is secret-safe; it
adds no secret-bearing output and removes the broad SearXNG secret-read path.

PR integration tests checkout the candidate PR merge revision without a base-ref
override and build both pinned images from that checkout, then run the local
startup/quota/spoofing/outage/recovery tests. The manual rollout repeats these
tests against its exact reviewed main SHA before AWS credentials are configured.
Neither test path contacts production services or uses real credentials. Local
Docker execution is still unavailable here; CI must pass on the published exact
candidate before a production dispatch.

## Source-verified existing runtime contract

At main 0105cf15, `render_deployment.py` emits exactly five SearXNG environment
keys: SEARXNG_SETTINGS_PATH=/opt/searxng/settings.yml, SEARXNG_BASE_URL at the
search hostname, SEARXNG_SECRET, SEARXNG_LIMITER=false, SEARXNG_IMAGE_PROXY=true.
Cloudflared receives only TUNNEL_TOKEN and no command override. The historical deploy path used a mutable cloudflared version tag. Recovery now
uses a verified immutable connector digest in the same repository. This rollout
preserves the actual current connector URI exactly; live preflight must still
verify the complete post-recovery service contract.
Malformed falsey domain metadata is rejected rather than normalized to absent.
Only null/missing mappings and a valid empty mapping are treated as absent.

## Synth-time resource contract

`searxng-stack.ts` previously asserted that the broad deploy.sh contained old
secret-injection strings. That assertion alone is replaced with meaningful
checks of the manual workflow secure references, shared lock, and scoped
script's private-origin/capacity guards. No resource declaration changes.
Baseline main 0105cf15 and candidate SearXNG templates were independently
synthesized locally and compared equal: six resources, nine outputs, zero
resource changes. This is a focused stack synth, not a full current-main app
synth or an AWS drift check. The PR build retains full synth/coverage checks
and now runs negative tests on the actual SearXNG stack source contract.

Each image tag includes the source SHA, workflow run ID and attempt. Never reuse or remove tags attached to active or rollback digests. Immutable deployment references do not protect an untagged digest from ECR cleanup.

Registry inventory explicitly requests all image statuses. Any archived, activating
or unknown-status image blocks this conservative first implementation, rather than
being omitted from the count. Unsupported CLI schema also fails closed.
