# syntax=docker/dockerfile:1

# Both stages are Debian bookworm so the glibc-linked binary runs as built.
FROM rust:1.94.1-bookworm AS build
# The default 30s idle timeout is short enough that a slow crates.io mirror
# fails the build outright.
ENV CARGO_NET_RETRY=10 CARGO_HTTP_TIMEOUT=120
# The browser view's AV1 encoder, SVT-AV1, builds from source with these.
RUN apt-get update \
    && apt-get install -y --no-install-recommends cmake nasm \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /src
COPY . .
# Release images compile in the relay for remote access (docs/relay.md); empty leaves it off.
ARG CDASH_RELAY_DOMAIN= CDASH_ACCOUNT_URL= CDASH_ACCOUNT_KEY=
RUN --mount=type=cache,target=${CARGO_HOME}/registry \
    --mount=type=cache,target=${CARGO_HOME}/git \
    --mount=type=cache,target=/src/target,sharing=locked \
    cargo build --release --locked -p cdash-agent \
    && mkdir -p /out \
    && cp target/release/cdash-agent /out/cdash-agent

FROM node:22-bookworm-slim

# chromium, xvfb and the fonts are the browser view's: a real (not headless)
# Chromium on a virtual display, so sites serve it the page a person gets.
RUN apt-get update \
    && apt-get install -y --no-install-recommends tmux git curl ca-certificates sudo unzip procps \
        chromium xvfb fonts-liberation fonts-noto-color-emoji \
    && printf '%s\n' 'node ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/node \
    && chmod 0440 /etc/sudoers.d/node \
    && visudo -cf /etc/sudoers \
    && git config --system --add safe.directory '*' \
    && rm -rf /var/lib/apt/lists/*

ARG CLAUDE_CODE_VERSION=2.1.319
ARG CODEX_VERSION=0.167.0
# OpenCode v2 only: the dashboard rejects v1 and unknown future majors.
ARG OPENCODE_VERSION=2.2.6
ARG PLAYWRIGHT_MCP_VERSION=0.0.86
RUN npm install -g \
        "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" \
        "@openai/codex@${CODEX_VERSION}" \
        "@opencode/cli@${OPENCODE_VERSION}" \
        "@playwright/mcp@${PLAYWRIGHT_MCP_VERSION}" \
    && claude --version \
    && codex --version \
    && opencode --version \
    && playwright-mcp --version \
    && npm cache clean --force

# Runs at every start, as node, before the agent. The browser on 127.0.0.1:9222
# is shared by every session: the port map sends them all to it, and each CLI's
# Playwright MCP drives it, so the Browser button shows what the agent does.
COPY --chmod=755 <<'EOF' /usr/local/bin/cdash-docker-start
#!/bin/sh
port=9222
profile=$HOME/.cache/cdash-browser
claude_dir=${CLAUDE_DIR:-$HOME/.claude}
mcp="playwright-mcp --cdp-endpoint http://127.0.0.1:$port"

# A restart leaves the X lock, and Chromium refuses a profile locked under
# another container's host name.
rm -f /tmp/.X99-lock "$profile"/Singleton*
Xvfb :99 -screen 0 1280x800x24 -nolisten tcp >/dev/null 2>&1 &
# No user namespaces under Docker's default seccomp profile, so no Chromium
# sandbox; the container is the boundary. The loop brings Chromium back when
# the last window is closed. 1280 wide is the stream's own maximum.
while :; do
    chromium --remote-debugging-port=$port --user-data-dir="$profile" \
        --no-sandbox --disable-dev-shm-usage --no-first-run --no-default-browser-check \
        --window-size=1280,800 about:blank >/dev/null 2>&1
    sleep 2
done &

mkdir -p "$claude_dir"
[ -e "$claude_dir/cdash-browsers.json" ] || printf '{ "/": %s }\n' "$port" > "$claude_dir/cdash-browsers.json"
# A playwright server the user already set up is left alone.
claude mcp get playwright >/dev/null 2>&1 || claude mcp add --scope user playwright -- $mcp
codex mcp get playwright >/dev/null 2>&1 || codex mcp add playwright -- $mcp
# shortcut: OpenCode has no `mcp get`, so any "playwright" in its global config counts; parse the JSON if that misfires.
grep -qs '"playwright"' "$HOME"/.config/opencode/opencode.json* || opencode mcp add --global playwright -- $mcp

exec "$@"
EOF

# Cache mounts are not image layers; /out retains the finished binary.
COPY --from=build /out/cdash-agent /usr/local/bin/cdash-agent

# Projects mount under the home volume, so the picker (which opens at $HOME)
# lists it first. The mountpoint must be owned by node.
RUN mkdir -p /home/node/projects && chown node:node /home/node/projects
ENV LANG=C.UTF-8 LC_ALL=C.UTF-8 DISPLAY=:99

USER node
WORKDIR /home/node/projects
EXPOSE 23274
HEALTHCHECK --interval=15s --timeout=3s --start-period=15s --retries=3 \
    CMD curl -fsS --max-time 2 --output /dev/null "http://127.0.0.1:${PORT:-23274}/api/health"
ENTRYPOINT ["cdash-docker-start"]
CMD ["cdash-agent"]
