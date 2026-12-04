# Base image for agent sandboxes. Build with:  npm run sandbox:build
#
# Every task gets a fresh container from this image. The agent's commands run
# inside it as the unprivileged `node` user, with no network by default.
FROM node:24-bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      git ca-certificates python3 python3-pip ripgrep procps make g++ \
 && rm -rf /var/lib/apt/lists/*

# Commits made inside the sandbox get a neutral identity. safe.directory: the
# repo is copied in by root and then chowned; don't let git refuse it.
RUN git config --system user.name "cloud-agent" \
 && git config --system user.email "cloud-agent@users.noreply.example" \
 && git config --system --add safe.directory '*' \
 && git config --system init.defaultBranch main \
 && mkdir -p /workspace && chown node:node /workspace

USER node
WORKDIR /workspace
ENV CI=true NO_COLOR=1 NPM_CONFIG_UPDATE_NOTIFIER=false

# The container just idles; commands are run with `docker exec`.
CMD ["sleep", "infinity"]
