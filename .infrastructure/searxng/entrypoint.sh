#!/bin/sh
# Fail closed when the deploy-time secret is missing. The value in
# settings.yml is a placeholder and must not be used as the live key.
set -eu

if [ -z "${SEARXNG_SECRET:-}" ]; then
  echo "SEARXNG_SECRET is required and must be injected at deploy time" >&2
  exit 1
fi

exec /usr/local/searxng/entrypoint.sh
