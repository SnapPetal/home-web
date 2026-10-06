# ghcr.io/ente/server publishes commit SHAs and `latest`, not semver tags.
# Dependabot cannot bump a commit SHA. This digest is the manifest of
# 163f45c26f130090abed03649530f53d2d976565, which is also `latest` today.
# Dependabot opens a digest update when `latest` moves.
FROM ghcr.io/ente/server:latest@sha256:3511ff25db3bf950abeb3983928eeadeed7f53b690ee94704c14be72fa719b1d

# Lightsail cannot mount museum.yaml. The entrypoint writes it from
# ENTE_MUSEUM_YAML_B64, which deploy.sh injects at deploy time.
COPY entrypoint.sh /entrypoint.sh
ENTRYPOINT ["/entrypoint.sh"]
