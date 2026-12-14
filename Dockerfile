FROM node:26-bookworm-slim AS deps

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci

FROM deps AS build
RUN apt-get update \
  && apt-get install -y --no-install-recommends git \
  && rm -rf /var/lib/apt/lists/*
COPY tsconfig.json ./
COPY src ./src
COPY test ./test
COPY schema ./schema
COPY skills ./skills
COPY scripts/run-tests.mjs scripts/android-ci-runtime.mjs ./scripts/
COPY .github/workflows/publish-ghcr.yml ./.github/workflows/publish-ghcr.yml
COPY examples/android-validation-loop.json examples/flutter-ios-validation-loop.json ./examples/
RUN npm test
RUN npm prune --omit=dev

FROM node:26-bookworm-slim AS runtime

LABEL io.modelcontextprotocol.server.name="io.github.enessubass/mobiloop-mcp"

ENV NODE_ENV=production
WORKDIR /app

# Apply Debian security updates and drop package managers unneeded by the runtime MCP server.
RUN apt-get update \
  && DEBIAN_FRONTEND=noninteractive apt-get upgrade -y --no-install-recommends \
  && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends git ripgrep ca-certificates sqlite3 \
  && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
    /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
    /opt/yarn* /usr/local/bin/yarn /usr/local/bin/yarnpkg \
  && groupadd --gid 10001 mobiloop \
  && useradd --uid 10001 --gid mobiloop --create-home --shell /usr/sbin/nologin mobiloop \
  && mkdir /workspace /artifacts \
  && chown mobiloop:mobiloop /workspace /artifacts \
  && rm -rf /var/lib/apt/lists/*

COPY --chown=mobiloop:mobiloop --from=build /app/node_modules ./node_modules
COPY --chown=mobiloop:mobiloop --from=build /app/dist/src ./dist/src
COPY --chown=mobiloop:mobiloop package.json README.md SECURITY.md LICENSE CHANGELOG.md CONTRIBUTING.md mobiloop.config.example.json ./
COPY --chown=mobiloop:mobiloop docs ./docs
COPY --chown=mobiloop:mobiloop examples ./examples
COPY --chown=mobiloop:mobiloop schema ./schema
COPY --chown=mobiloop:mobiloop skills ./skills

VOLUME ["/workspace"]
ENV MOBILOOP_WORKSPACE_ROOT=/workspace
USER mobiloop

ENTRYPOINT ["node", "/app/dist/src/index.js"]
