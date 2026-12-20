# syntax=docker/dockerfile:1.7
# Springbud server, plus the official agent CLIs (unmodified binaries at pinned versions,
# checksum-verified). Each user signs the CLIs in with their own accounts; the server only starts
# them, as that user's own Unix account.

FROM oven/bun:1.4 AS deps
WORKDIR /app
COPY package.json bun.lock ./
RUN --mount=type=cache,target=/root/.bun/install/cache,sharing=locked \
    bun install --frozen-lockfile --production

FROM oven/bun:1.4 AS web
WORKDIR /app
COPY package.json bun.lock ./
RUN --mount=type=cache,target=/root/.bun/install/cache,sharing=locked \
    bun install --frozen-lockfile
COPY tsconfig.json ./
COPY web ./web
COPY scripts/build-web.ts ./scripts/
RUN bun scripts/build-web.ts

FROM debian:trixie-slim AS clis
ARG TARGETARCH
ARG CLAUDE_VERSION=2.1.353
ARG CLAUDE_SHA256_ARM64=c0a351036fc325af165946ea617f801764388bfa24adf211f778fcbcefb5b75c
ARG CLAUDE_SHA256_AMD64=6c8bbf41f69362e84ab62bfc261cd6d191de8c8c004fe4c4a93774e4c08df399
ARG CODEX_VERSION=0.162.1
ARG CODEX_SHA256_ARM64=bf3ca2719f1143b1440fbd85c149379e696c782c50ad7991f8bfcec60b2600c1
ARG CODEX_SHA256_AMD64=86f268d81b898f3e144c5ecff2ad2fda2c5802e042d6195b72538fe0fa125057
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /out
RUN set -eu; \
    case "$TARGETARCH" in \
      arm64) cp=linux-arm64; csum=$CLAUDE_SHA256_ARM64; xp=aarch64-unknown-linux-musl; xsum=$CODEX_SHA256_ARM64 ;; \
      amd64) cp=linux-x64; csum=$CLAUDE_SHA256_AMD64; xp=x86_64-unknown-linux-musl; xsum=$CODEX_SHA256_AMD64 ;; \
      *) echo "unsupported arch $TARGETARCH" >&2; exit 1 ;; \
    esac; \
    curl -fsSL -o claude "https://downloads.claude.ai/claude-code-releases/${CLAUDE_VERSION}/${cp}/claude"; \
    echo "${csum}  claude" | sha256sum -c -; \
    curl -fsSL -o codex.tar.gz "https://github.com/openai/codex/releases/download/rust-v${CODEX_VERSION}/codex-${xp}.tar.gz"; \
    echo "${xsum}  codex.tar.gz" | sha256sum -c -; \
    tar -xzf codex.tar.gz; rm codex.tar.gz; mv "codex-${xp}" codex; \
    chmod 755 claude codex

FROM oven/bun:1.4-slim AS runtime
ARG VERSION=dev
# Links the GHCR package to its source repository (CI sets the same labels).
LABEL org.opencontainers.image.source="https://github.com/christopherklint97/springbud" \
      org.opencontainers.image.licenses="AGPL-3.0-only" \
      org.opencontainers.image.title="springbud"
WORKDIR /app
# The server runs as "bun". Each Springbud user's agent CLIs run as that user's own account
# (sb-u<id>, created at runtime by springbud-account from the uids in the database). sudo lets
# bun do exactly three things: run springbud-account and springbud-egress (the agents' network
# limit, applied once at start) as root, and run the springbud-agent launcher as a member of
# springbud-agents. No account can read another's home, the server's secrets or its database,
# and the server cannot read the agent homes in /agent-home. The agent accounts have no sudo
# rights, so they cannot use the container's NET_ADMIN capability to lift their network limit.
RUN apt-get update && apt-get install -y --no-install-recommends sudo nftables \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --gid 19999 springbud-agents \
    && printf '%s\n' \
       'Defaults:bun !lecture, !syslog, env_reset' \
       'bun ALL=(root) NOPASSWD: /usr/local/sbin/springbud-account' \
       'bun ALL=(root) NOPASSWD: /usr/local/sbin/springbud-egress' \
       'bun ALL=(%springbud-agents) NOPASSWD: /usr/local/libexec/springbud-agent' \
       >/etc/sudoers.d/springbud \
    && chmod 440 /etc/sudoers.d/springbud \
    && visudo -cq \
    && mkdir -p /data /agent-home /workspace /config \
    && chown bun:bun /data && chmod 700 /data \
    && chmod 711 /agent-home /workspace
ENV NODE_ENV=production \
    SPRINGBUD_VERSION=${VERSION} \
    HOST=127.0.0.1 \
    PORT=3310 \
    DATA_DIR=/data \
    TARGETS_FILE=/config/targets.yaml \
    AGENT_HOME=/agent-home \
    WORKSPACE_DIR=/workspace \
    AGENT_ISOLATION=accounts
COPY --from=clis /out/claude /out/codex /opt/agent-cli/
COPY --chmod=755 docker/agent-cli.sh /usr/local/bin/claude
COPY --chmod=755 docker/agent-cli.sh /usr/local/bin/codex
COPY --chmod=755 docker/springbud-agent /usr/local/libexec/springbud-agent
COPY --chmod=755 docker/springbud-account /usr/local/sbin/springbud-account
COPY --chmod=755 docker/springbud-egress /usr/local/sbin/springbud-egress
COPY --from=deps /app/node_modules ./node_modules
COPY --from=web /app/dist/web ./dist/web
COPY package.json tsconfig.json ./
COPY migrations ./migrations
COPY src ./src
COPY scripts/pair.ts scripts/devices.ts scripts/users.ts scripts/invites.ts ./scripts/
USER bun
EXPOSE 3310
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD bun -e "fetch('http://127.0.0.1:'+(process.env.PORT||3310)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["bun", "src/main.ts"]
