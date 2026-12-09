# syntax=docker/dockerfile:1

# ---- build: compile TypeScript ------------------------------------------------
FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev --ignore-scripts

# ---- run-as-agent: the setuid helper that drops agents to their own user -------
FROM debian:bookworm-slim AS runas
RUN apt-get update && apt-get install -y --no-install-recommends gcc libc6-dev && rm -rf /var/lib/apt/lists/*
COPY docker/run-as-agent.c /src/run-as-agent.c
RUN gcc -O2 -Wall -Werror -static -o /run-as-agent /src/run-as-agent.c

# ---- runtime: the service, and the sandbox the agents' shell commands run in ---
FROM node:24-bookworm-slim
ENV NODE_ENV=production
# git + gh for agents (phase 2+), psql to check DB access, tini as PID 1.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl git gnupg postgresql-client tini \
 && install -m 0755 -d /etc/apt/keyrings \
 && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /etc/apt/keyrings/githubcli.gpg \
 && chmod go+r /etc/apt/keyrings/githubcli.gpg \
 && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list \
 && apt-get update && apt-get install -y --no-install-recommends gh \
 && apt-get purge -y gnupg && apt-get autoremove -y && rm -rf /var/lib/apt/lists/*

# Language runtimes, so the agents can build and test projects in any of the supported
# stacks (Node is the base image): Python, .NET 8, Java 17 + Maven, Go.
ARG GO_VERSION=1.23.4
# .NET: Microsoft's apt package on amd64; on arm64 (no Debian packages) their install script.
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 python3-venv python3-pip openjdk-17-jdk-headless maven libicu72 \
 && if [ "$(dpkg --print-architecture)" = amd64 ]; then \
      curl -fsSL https://packages.microsoft.com/config/debian/12/packages-microsoft-prod.deb -o /tmp/ms.deb \
      && dpkg -i /tmp/ms.deb && rm /tmp/ms.deb \
      && apt-get update && apt-get install -y --no-install-recommends dotnet-sdk-8.0; \
    else \
      curl -fsSL https://builds.dotnet.microsoft.com/dotnet/scripts/v1/dotnet-install.sh -o /tmp/dotnet-install.sh \
      && bash /tmp/dotnet-install.sh --channel 8.0 --install-dir /usr/share/dotnet && rm /tmp/dotnet-install.sh \
      && ln -s /usr/share/dotnet/dotnet /usr/bin/dotnet; \
    fi \
 && rm -rf /var/lib/apt/lists/* \
 && curl -fsSL "https://go.dev/dl/go${GO_VERSION}.linux-$(dpkg --print-architecture).tar.gz" | tar -C /usr/local -xz
ENV PATH="/usr/local/go/bin:${PATH}" DOTNET_CLI_TELEMETRY_OPTOUT=1 DOTNET_NOLOGO=1 PIP_BREAK_SYSTEM_PACKAGES=1

WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY agents ./agents
COPY stacks ./stacks
COPY templates ./templates
COPY playbooks ./playbooks
COPY site ./site

# The image's built-in "node" user (uid 1000) runs the engine and matches the host user
# that owns the mounted folders. Agents run as "agent" (uid 1001) through run-as-agent:
# they share group "agentwork" (1001) with the engine for the worktrees they work in, and
# cannot read the engine's environment or data. Not root.
RUN groupadd --gid 1001 agentwork \
 && useradd --uid 1001 --gid 1001 --create-home --home-dir /home/agent --shell /bin/bash agent \
 && usermod -aG agentwork node \
 && mkdir -p /app/data /app/logs /app/runs /work/projects /home/node/.npm /home/agent/.npm \
 && chown -R node:node /app/data /app/logs /app/runs /work /home/node/.npm \
 && printf '[safe]\n\tdirectory = *\n' > /home/agent/.gitconfig \
 && chown -R agent:agentwork /home/agent && chmod 700 /home/agent \
 && chmod 700 /app/data /home/node && chmod 750 /app/logs
COPY --from=runas --chown=root:node --chmod=4750 /run-as-agent /usr/local/bin/run-as-agent
USER node
ENV DATA_DIR=/app/data LOGS_DIR=/app/logs RUNS_DIR=/app/runs PROJECTS_DIR=/work/projects PORT=3000
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD node -e "fetch('http://127.0.0.1:3000/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "dist/index.js"]
