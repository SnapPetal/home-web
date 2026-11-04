# Prepared rotation recovery (not executed)

This recovery is gated and defaults to read-only preflight. Source publication
does not execute the workflow or authorize its mutation steps.

## Observed incident and exact scope

- Existing service deployment 72 is ACTIVE, failed deployment 73 is FAILED.
- Cloudflare token was already rotated; both replacements are AWSCURRENT at the
  exact version IDs compiled into recover.py. Never rotate or store again.
- Read-only ECR inspection identified missing ECR tag `searxng:cloudflared-2026.10.3`; AWS reported
  "Took too long". A known cause is not the same as a verified resolution.
- No IAM, Access, DNS, domain, database, snapshot, capacity or app-image changes.
- Optional image repair republishes the exact pinned cloudflared 2026.10.3 source
  to a unique recovery tag and deploys its immutable digest. This changes the
  connector image URI and must be explicitly reviewed. It does not prove the
  resulting bytes match the deleted image.

## Required publication/workflow integration

The implementation lives in `.infrastructure/searxng/recovery/`; its production
and PR-validation workflows live in `.github/workflows/`.
The supplied PR CI runs synthetic refusal/reconciliation tests and a real pinned
connector build/version/entrypoint check without AWS credentials. Normal existing
source CI must also pass before production execution.

The manual recovery workflow has two modes. Both require the exact reviewed main
SHA, production environment, existing production AWS role and Cloudflare token,
and share `homeweb-production-deploy` with ordinary production deployment.

1. Run `preflight`: exact 72/73 checks, current-secret version metadata, private
   origin/domain mapping/topology checks, then official resolver protocol discovery.
   No secret values, image publication or other mutations are requested.
2. After explicit review of the repair scope, run `execute`, supplying confirmation
   `resume-existing-searxng-rotation-73`. Metadata and resolver protocol must pass
   before image building/publication. The real resolver is still untested at this
   stage; protocol discovery alone cannot establish secret access.
3. The workflow verifies legacy `cloudflared-2026.10.3` is still missing and builds
   only the exact pinned Dockerfile. It tests architecture, entrypoint and version,
   publishes a unique `cloudflared-recovery-<run-id>-<attempt>` tag once, resolves
   the immutable digest, independently pulls it and repeats runtime checks.
4. Only successful checks mechanically produce fresh cause-resolution evidence
   bound to that reviewed source SHA/run/digest. No operator-invented diagnosis or
   resolved=true form is needed. Evidence hash binds the steps within the reviewed
   workflow; it is not an independent signature or extra authorization.
5. The official unchanged asm-exec resolves both existing AWSCURRENT values into
   the child runner. All safety checks are repeated. Failed 73 is compared internally
   against the resolved replacements before only the reviewed connector URI is
   replaced with its verified immutable digest. Application URI stays unchanged.

Shared workflow serialization and unique tags reduce external-writer races;
ECR mutable tags have no atomic create-if-absent guarantee. No tag mutability or
lifecycle settings are altered. Retention repair is a separate reviewed change.
A push failure has an uncertain outcome: inspect ECR read-only, never blindly
rerun or repush. Any repeated workflow attempt requires review of existing state.

Exactly one deployment request is made. An ambiguous submission is reconciled
through service and deployment history; no automatic retry. Any deployment newer
than 73 prevents starting again. Current private origin, exact domain mapping,
capacity, runtime configuration and exact secret metadata are guarded.

After ACTIVE, a new connector and healthy tunnel are required. Each old connector
UUID is disconnected individually at most once using `client_id`; there is never
a tunnel-wide DELETE. Ambiguity stops further deletion and triggers reads only.
Success requires healthy new connectivity, no old IDs and unchanged deployment.
Interrupted/partial success requires read-only reconciliation and separately
reviewed resume work, never rerunning the initial submission.

## Local tests

    python3 -m unittest discover -p '*_test.py' -v

Tests use synthetic values and mocks, no network. Live preflight, real container CI, resolver execution, image publication,
deployment and connection retirement are separate verification stages; a local
unit-test pass is not proof that any of those stages succeeded.

Official Cloudflare targeted-disconnect contract:
https://developers.cloudflare.com/api/typescript/resources/zero_trust/subresources/tunnels/subresources/cloudflared/
