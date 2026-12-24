# Builds on amd64 and arm64. The compiled JavaScript is the same on both, so it is built on the
# machine's own architecture; the dependencies are installed for the target.

FROM --platform=$BUILDPLATFORM node:24-alpine AS build
WORKDIR /app
RUN corepack enable
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
COPY package.json pnpm-lock.yaml pnpm-workspace.yam[l] ./
RUN pnpm install --frozen-lockfile
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN pnpm build

FROM node:24-alpine AS dependencies
WORKDIR /app
RUN corepack enable
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
COPY package.json pnpm-lock.yaml pnpm-workspace.yam[l] ./
RUN pnpm install --frozen-lockfile --prod && mkdir -p node_modules

FROM node:24-alpine
ENV NODE_ENV=production DATA_DIR=/data PORT=3000
WORKDIR /app
COPY --from=dependencies /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
# The compiled validator and its parameters, from which the batcher takes its script.
COPY contracts/plutus.json contracts/preprod.json ./contracts/
# A new named volume takes the owner of this directory.
RUN mkdir /data && chown node:node /data
USER node
EXPOSE 3000
# `node:sqlite` prints a warning on Node 24 that says nothing about this service.
CMD ["node", "--disable-warning=ExperimentalWarning", "dist/main.js"]
