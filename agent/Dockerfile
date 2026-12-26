FROM node:22.24.0-bookworm AS sdk
WORKDIR /sdk
COPY deploy/siwc-lockfile.patch /tmp/siwc-lockfile.patch
RUN git init \
    && git fetch --depth=1 https://github.com/openai/sign-in-with-chatgpt-devkit.git 0a36fefeb913055c8c7a1a29b63d82b96b2e841a \
    && git checkout --detach FETCH_HEAD \
    && test "$(git rev-parse HEAD)" = 0a36fefeb913055c8c7a1a29b63d82b96b2e841a \
    && git apply /tmp/siwc-lockfile.patch \
    && npm ci --ignore-scripts --workspace=@siwc/local --include-workspace-root \
    && npm run build --workspace=@siwc/local \
    && npm prune --omit=dev --ignore-scripts --workspace=@siwc/local

FROM node:22.24.0-bookworm
WORKDIR /app
RUN command -v flock
COPY --from=sdk /sdk/node_modules/ ./vendor/siwc/node_modules/
COPY --from=sdk /sdk/packages/local/package.json ./vendor/siwc/packages/local/
COPY --from=sdk /sdk/packages/local/dist/ ./vendor/siwc/packages/local/dist/
COPY src/ ./src/
USER 1000:1000
RUN node --input-type=module -e "import { DatabaseSync } from 'node:sqlite'; import { createChatGPT } from './vendor/siwc/packages/local/dist/index.js'; new DatabaseSync(':memory:').close(); if (typeof createChatGPT !== 'function') process.exit(1)"
CMD ["flock", "--no-fork", "--exclusive", "--nonblock", "/app/data", "node", "src/main.mjs"]
