# Lightsail container services run linux/amd64. CI builds with
# `docker build --platform linux/amd64`.
# Upstream tags look like 2026.10.2-19ffbcd30. Dependabot treats that
# commit suffix as not comparable, so it will not bump the tag.
# This digest is the manifest of searxng/searxng:2026.10.2-19ffbcd30.
# It is not today's `latest`. Dependabot opens a digest update when
# `latest` moves.
FROM searxng/searxng:latest@sha256:c642712fcedcdaa78fac44f71eada86aff510745826ba1bd1a368211fea2ce7f

# The upstream image declares VOLUME on /etc/searxng. A child image's COPY
# into that path is discarded when the container starts, so settings live
# outside it. SEARXNG_SETTINGS_PATH points SearXNG at this file.
COPY settings.yml /opt/searxng/settings.yml
# Source mode 0755 is preserved, including on builders without BuildKit --chmod.
COPY entrypoint.sh /opt/searxng/entrypoint.sh

# Limiter and Valkey stay off. Cloudflare Access already restricts the site.
# SEARXNG_SECRET is not baked in; the deploy script injects it.
ENTRYPOINT ["/opt/searxng/entrypoint.sh"]
ENV SEARXNG_SETTINGS_PATH=/opt/searxng/settings.yml \
    SEARXNG_BASE_URL=https://search.thonbecker.biz/ \
    SEARXNG_LIMITER=false \
    SEARXNG_IMAGE_PROXY=true

EXPOSE 8080
