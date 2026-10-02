FROM ghcr.io/ente/server:163f45c26f130090abed03649530f53d2d976565

# Lightsail cannot mount museum.yaml. The entrypoint writes it from
# ENTE_MUSEUM_YAML_B64, which deploy.sh injects at deploy time.
COPY entrypoint.sh /entrypoint.sh
ENTRYPOINT ["/entrypoint.sh"]
