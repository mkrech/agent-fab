# syntax=docker/dockerfile:1
# The image of a box for agent-fab. src/exec/box-image.ts puts this file, the two helpers,
# agents.sh with the host's agent versions, and the repo's setup.sh into a temporary context.
ARG NODE_MAJOR=24
FROM node:${NODE_MAJOR}-bookworm

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      git \
      ripgrep \
      python3 \
      python3-venv \
      build-essential \
      pkg-config \
      ca-certificates \
      curl \
      wget \
      less \
      procps \
      file \
      unzip \
      xz-utils \
      bzip2 \
 && rm -rf /var/lib/apt/lists/*

RUN mkdir -p /usr/local/lib/agent-fab /sandbox \
 && chown 1000:1000 /sandbox

COPY group-signals.c /tmp/agent-fab-group-signals.c
RUN gcc -shared -fPIC -O2 -o /usr/local/lib/agent-fab/libgroupsig.so /tmp/agent-fab-group-signals.c \
 && rm -f /tmp/agent-fab-group-signals.c

COPY stop-helper.py /usr/local/lib/agent-fab/stop.py
RUN chmod 755 /usr/local/lib/agent-fab/stop.py

# npm names the package it misses: only the agent's own leaves it out, a missing dependency can pass
COPY agents.sh /tmp/agent-fab-agents.sh
RUN set -eu; \
    mkdir -p /tmp/agent-fab-install; \
    install_agent() { \
      agent_id="$1"; spec="$2"; guest="$3"; host_command="$4"; host_version="$5"; \
      attempt=1; \
      log="/tmp/agent-fab-install/$agent_id.log"; \
      while [ "$attempt" -le 3 ]; do \
        set +e; \
        npm install -g --loglevel=error --no-audit --no-fund --prefer-online --fetch-timeout=60000 --fetch-retries=2 "$spec" >"$log" 2>&1; \
        rc=$?; \
        set -e; \
        if [ "$rc" -eq 0 ]; then cat "$log"; rm -f "$log"; return 0; fi; \
        cat "$log"; \
        if grep -Eq '(^|[^A-Za-z0-9_])(ETARGET|E404)([^A-Za-z0-9_]|$)' "$log" && grep -Fq "$spec" "$log"; then \
          if grep -q 'ETARGET' "$log"; then npm_code=ETARGET; else npm_code=E404; fi; \
          reason=$(printf 'left out the agent "%s": %s reports version %s, but npm has no %s' \
            "$agent_id" "$host_command" "$host_version" "$spec"); \
          printf 'Sandbox: %s (npm answered %s)\n' "$reason" "$npm_code"; \
          printf 'agent-fab %s\n' "$reason" > "/usr/local/lib/agent-fab/left-out-$agent_id"; \
          printf '#!/bin/sh\ncat %s >&2\nexit 1\n' "/usr/local/lib/agent-fab/left-out-$agent_id" > "/usr/local/bin/$guest"; \
          chmod 755 "/usr/local/bin/$guest"; \
          rm -f "$log"; \
          return 0; \
        fi; \
        if [ "$attempt" -ge 3 ] || ! grep -Eiq 'ETARGET|E404|ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|ESOCKETTIMEDOUT|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|EHOSTDOWN|ENETDOWN|EPIPE|ERR_HTTP2_STREAM_ERROR|E(CONNECTION|IDLE|RESPONSE|TRANSFER)TIMEOUT|UND_ERR_[A-Za-z_]+_TIMEOUT|socket hang up|timed out|connection (reset|refused|closed|aborted)|network (error|timeout|down)|(host|network)( is)? unreachable|temporary failure in name resolution|could not resolve host|temporary error|try again later|DNS: transient error|unrecognized server error|remote server returned error|unexpected end of file|fetch failed|tls handshake timeout|Exit handler never called|(^|[^0-9])5[0-9][0-9] (Internal Server Error|Bad Gateway|Service Unavailable|Gateway Timeout)' "$log"; then \
          echo "Sandbox: npm install failed for $spec" >&2; \
          return 1; \
        fi; \
        if [ "$attempt" -eq 1 ]; then pause=5; else pause=20; fi; \
        printf 'Sandbox: npm install failed for %s: a passing error; trying again in %ss (attempt %s of 3)\n' "$spec" "$pause" "$((attempt + 1))"; \
        sleep "$pause"; \
        attempt=$((attempt + 1)); \
      done; \
    }; \
    if [ -s /tmp/agent-fab-agents.sh ]; then . /tmp/agent-fab-agents.sh; fi; \
    rm -rf /tmp/agent-fab-install /tmp/agent-fab-agents.sh /root/.npm

COPY setup.sh /tmp/agent-fab-setup.sh
RUN set -eu; \
    if [ -s /tmp/agent-fab-setup.sh ]; then \
      set +e; \
      sh -e /tmp/agent-fab-setup.sh > /tmp/agent-fab-setup.log 2>&1; \
      code=$?; \
      set -e; \
      if [ "$code" -ne 0 ]; then \
        echo "setup.sh failed (exit $code); last lines:"; \
        tail -n 40 /tmp/agent-fab-setup.log; \
        printf '\nend of the output of setup.sh\n'; \
        exit "$code"; \
      fi; \
    fi; \
    rm -f /tmp/agent-fab-setup.sh /tmp/agent-fab-setup.log

# OpenShell's exec starts commands with its own environment, not the image's; ld.so.preload
# loads the same library the ENV LD_PRELOAD names there too.
RUN echo /usr/local/lib/agent-fab/libgroupsig.so > /etc/ld.so.preload

ENV LD_PRELOAD=/usr/local/lib/agent-fab/libgroupsig.so
