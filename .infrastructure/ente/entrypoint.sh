#!/bin/sh
# Write /museum.yaml and start museum. The official image reads museum.yaml
# from the working directory after configurations/local.yaml.
set -eu

if [ -z "${ENTE_MUSEUM_YAML_B64:-}" ]; then
  echo "ENTE_MUSEUM_YAML_B64 is unset" >&2
  exit 1
fi

printf '%s' "$ENTE_MUSEUM_YAML_B64" | base64 -d > /museum.yaml
chmod 600 /museum.yaml

if ! grep -q '^db:' /museum.yaml; then
  echo "decoded museum.yaml is missing the db block" >&2
  exit 1
fi

cd /
exec ./museum
