# syntax=docker/dockerfile:1.7
# always-on-agents container image. See docs/setup/docker.md and compose.yaml.
ARG BUN_VERSION=1.5.0

# --- Production dependencies only -------------------------------------------------
FROM oven/bun:${BUN_VERSION}-slim AS deps
WORKDIR /app
COPY package.json bun.lock ./
RUN --mount=type=cache,target=/root/.bun/install/cache \
    bun install --frozen-lockfile --production --ignore-scripts

# --- Type-check and compile the server; build the control UI into dist/ui ---------
FROM oven/bun:${BUN_VERSION}-slim AS build
WORKDIR /app
COPY package.json bun.lock ./
RUN --mount=type=cache,target=/root/.bun/install/cache \
    bun install --frozen-lockfile --ignore-scripts
COPY tsconfig.json ./
COPY src ./src
COPY ui ./ui
RUN bun run build

# --- Runtime ------------------------------------------------------------------------
FROM oven/bun:${BUN_VERSION}-slim AS runtime
# Set to false for a smaller image without the browser_* tools.
ARG INSTALL_BROWSER=true

# bubblewrap sandboxes run_command when the container is allowed to create
# namespaces (compose.sandbox.yaml); git is for checkpoints and the agent's own use.
RUN apt-get update \
 && apt-get install -y --no-install-recommends bubblewrap ca-certificates git \
 && rm -rf /var/lib/apt/lists/*

RUN groupadd --system --gid 10001 aoa \
 && useradd --system --uid 10001 --gid aoa --home-dir /home/aoa --create-home --shell /usr/sbin/nologin aoa \
 && install -d -o aoa -g aoa -m 0700 /var/lib/always-on-agents /var/lib/always-on-agents/data /var/lib/always-on-agents/workspace \
 && install -d -o aoa -g aoa -m 0700 /run/always-on-agents

WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
# dist holds the compiled server and the static control UI (dist/ui); React and Vite stay in the build stage.
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY examples ./examples

# Headless Chromium matched to playwright-core, with its system libraries.
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright
RUN if [ "$INSTALL_BROWSER" = "true" ]; then \
      ./node_modules/.bin/playwright-core install --with-deps --only-shell chromium \
      && rm -rf /var/lib/apt/lists/*; \
    fi

# Release version stamped by .github/workflows/release.yml; "dev" for local builds.
# Declared late so a new version does not invalidate the layers above.
ARG AOA_VERSION=dev
# Full source revision, reported by `version` and `doctor`.
ARG AOA_COMMIT=

# GHCR links the published package to the repository through the source label.
LABEL org.opencontainers.image.title="always-on-agents" \
      org.opencontainers.image.description="Always-on personal agent runtime (Bun, TypeScript)" \
      org.opencontainers.image.source="https://github.com/dipjyotimetia/always-on-agents" \
      org.opencontainers.image.documentation="https://github.com/dipjyotimetia/always-on-agents/blob/main/docs/setup/docker.md" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.version="${AOA_VERSION}" \
      org.opencontainers.image.revision="${AOA_COMMIT}"

ENV NODE_ENV=production \
    HOME=/home/aoa \
    DATA_DIR=/var/lib/always-on-agents/data \
    WORKSPACE_DIR=/var/lib/always-on-agents/workspace \
    HOST=0.0.0.0 \
    PORT=8787 \
    BROWSER=${INSTALL_BROWSER} \
    AOA_VERSION=${AOA_VERSION} \
    AOA_COMMIT=${AOA_COMMIT}

USER aoa
VOLUME ["/var/lib/always-on-agents"]
EXPOSE 8787
# /ready reports whether the runtime can do work (503 otherwise); /health is
# liveness only. A runtime without /ready (404) falls back to /health.
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD ["bun", "-e", "const u = 'http://127.0.0.1:' + (process.env.PORT ?? 8787); fetch(u + '/ready').then((r) => r.status === 404 ? fetch(u + '/health') : r).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
ENTRYPOINT ["bun", "dist/cli.js"]
CMD ["serve"]
