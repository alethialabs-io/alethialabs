# syntax=docker/dockerfile:1
# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Docs (Next.js + Fumadocs) self-host image. Build context = repo root:
#   docker build -f apps/docs/Dockerfile -t alethia-docs .
# Stateless — serves the prebuilt MDX site at basePath /docs.

# Pinned by digest, at the same base as apps/console/Dockerfile (#9026); Dependabot's docker ecosystem
# (.github/dependabot.yml) moves the digest with the tag.
FROM node:22-alpine3.25@sha256:4e5e4d771c83a7427bf92fa7706b43a3bb0e0374ff2583319a4af2e46e05e694 AS base
RUN corepack enable
WORKDIR /app

# ---- build: install + `next build` (fumadocs-mdx generates content on install) ----
FROM base AS build
COPY . .
RUN pnpm install --frozen-lockfile --filter docs...
RUN pnpm --filter docs build

# ---- runner: slim standalone runtime ----
# Image hygiene, as the console's `runtime` stage (#9026). The node image is a BUILD base: it carries npm,
# corepack and yarn, and the runtime is `node apps/docs/server.js` and runs none of them. npm's own
# dependency tree was every fixable finding the release chart's vulnerability gate (scripts/release/
# chart-release.sh scan) counted in this image, so it is removed here, and the base's packages are
# brought up to the Alpine index on the day of the build: a digest-pinned base is frozen at its publish
# date.
FROM node:22-alpine3.25@sha256:4e5e4d771c83a7427bf92fa7706b43a3bb0e0374ff2583319a4af2e46e05e694 AS runner
RUN apk upgrade --no-cache \
    && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
              /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
              /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-* \
    && rm -rf /var/cache/apk/* /root/.npm
WORKDIR /app
ENV NODE_ENV=production
RUN addgroup -S nodejs && adduser -S nextjs -G nodejs
COPY --from=build --chown=nextjs:nodejs /app/apps/docs/.next/standalone ./
COPY --from=build --chown=nextjs:nodejs /app/apps/docs/.next/static ./apps/docs/.next/static
COPY --from=build --chown=nextjs:nodejs /app/apps/docs/public ./apps/docs/public
USER nextjs
EXPOSE 3000
ENV PORT=3000 HOSTNAME=0.0.0.0
CMD ["node", "apps/docs/server.js"]
