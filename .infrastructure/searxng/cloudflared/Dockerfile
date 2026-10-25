# Official cloudflared. Lightsail container services are linux/amd64.
# cloudflared has no LTS channel. 2026.10.3 is the stable release already
# pinned for personal-web, not a prerelease and not the FIPS build.
# The upstream entrypoint is `cloudflared --no-autoupdate` and its command
# is `version`. This image runs `tunnel run` so the Lightsail deployment
# does not pass a launch command. TUNNEL_TOKEN is injected at deploy time.
# Ingress is the remotely managed tunnel config, not a file in this image.
# Index digest of cloudflare/cloudflared:2026.10.3.
FROM cloudflare/cloudflared:2026.10.3@sha256:faa8e0a1475f137c910be6025f43c8e4092fdd35461b31e19fd1390657a1ff39

ENTRYPOINT ["cloudflared", "--no-autoupdate", "tunnel", "run"]
