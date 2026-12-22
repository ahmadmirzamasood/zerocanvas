# The build sandbox (SECURITY "Build sandbox"): Node, tar and a warm npm cache, nothing else.
# Built with the repository root as its context (`image_build_context` in wrangler.jsonc).
FROM node:22-bookworm-slim

RUN apt-get update -qq \
  && apt-get install -y -qq --no-install-recommends ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && install -d -o node -g node /site /npm-cache

# Every generated project of a framework has the same lockfile, so its packages can be cached
# here. `npm ci --prefer-offline` then downloads nothing; a newer lockfile still works through
# the registry.
USER node
COPY --chown=node:node crates/compiler/templates/next/package.json crates/compiler/templates/next/package-lock.json /tmp/next/
COPY --chown=node:node crates/compiler/templates/astro/package.json crates/compiler/templates/astro/package-lock.json /tmp/astro/
RUN for f in next astro; do \
    (cd /tmp/$f && npm ci --cache /npm-cache --ignore-scripts --no-audit --no-fund && rm -rf node_modules); \
  done && rm -rf /tmp/next /tmp/astro

# The sandbox starts commands as root only to install the proxy's certificate; builds run as `node`.
USER root
WORKDIR /site
ENTRYPOINT ["sleep", "infinity"]
