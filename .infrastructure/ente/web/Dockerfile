# Pinned photos web export. deploy.sh reads this FROM line, extracts
# /out/photos, rewrites ENTE_API_ORIGIN_PLACEHOLDER, and publishes the
# files to the photos web bucket. This image is not run as a service.
# ghcr.io/ente/web publishes commit SHAs and `latest`, not semver tags.
# This digest is the manifest of 5c9b57764cc3ba213de8d0e78d967a873ed46de6,
# which is also `latest` today. Dependabot opens a digest update when it moves.
FROM ghcr.io/ente/web:latest@sha256:f135d345510d9f85545960543961a7b6cd0b78d20e004704a2a0165b7692f3ef
