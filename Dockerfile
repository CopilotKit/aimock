# syntax=docker/dockerfile:1

# --- Build stage ---
FROM node:22.24.0-alpine@sha256:2dcba0c1231f6aeb65339ab6c76a46f4c1e5f697de5a48243abdcbf50edbc498 AS build

RUN corepack enable && corepack prepare pnpm@10.28.2 --activate

WORKDIR /app

COPY package.json pnpm-lock.yaml ./
RUN --mount=type=cache,id=pnpm,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile

COPY tsconfig.json tsdown.config.ts ./
COPY src/ src/

RUN pnpm run build

# --- Runtime root filesystem ---
FROM node:22.24.0-alpine@sha256:2dcba0c1231f6aeb65339ab6c76a46f4c1e5f697de5a48243abdcbf50edbc498 AS runtime-root

# git is needed for sparse-checkout fixture fetching in production.
# The server runs with plain node, so drop the npm/npx bundled in the base
# image: it is not used at runtime and ships an old cross-spawn.
RUN apk add --no-cache git \
    && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx

# --- Production stage ---
# Start from scratch and copy the cleaned filesystem in one layer, so the
# removed npm files are not kept in any lower layer of the final image.
FROM scratch

COPY --from=runtime-root / /

# Same environment as the node base image.
ENV PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
    NODE_VERSION=22.24.0 \
    YARN_VERSION=1.22.22

LABEL org.opencontainers.image.title="aimock"
LABEL org.opencontainers.image.description="Mock infrastructure for AI application testing"
LABEL org.opencontainers.image.source="https://github.com/CopilotKit/llmock"

WORKDIR /app

COPY --from=build /app/dist/ dist/
# package.json sits above dist/ so aimockVersion() reports the real version
COPY --from=build /app/package.json ./
COPY fixtures/ fixtures/

EXPOSE 4010

ENTRYPOINT ["node", "dist/cli.js"]
CMD ["--fixtures", "./fixtures", "--host", "0.0.0.0"]
