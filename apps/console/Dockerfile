# syntax=docker/dockerfile:1
# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Enterprise/hosted console image. For a community-only image use
# Dockerfile.community. Build context = repo root:
#   docker build -f apps/console/Dockerfile -t alethia-console .
#
# Targets:
#   build   — full monorepo install + `next build`.
#   migrate — the one-shot `migrate` service: the build's /app (the drizzle migrator, lib/db, tsx)
#             on the minimal `runtime` OS layer, without the build's package managers.
#   runner  — slim Next standalone runtime (default).

# Pinned by digest (#9026); see the `runtime` stage below.
FROM node:22-alpine3.25@sha256:4e5e4d771c83a7427bf92fa7706b43a3bb0e0374ff2583319a4af2e46e05e694 AS base
RUN corepack enable
WORKDIR /app

# ---- build: install workspace deps + produce the standalone bundle ----
FROM base AS build
COPY . .
# Include @alethia/ee so its build toolchain (esbuild) + deps install — it's a
# workspace dependency of console but `console...` alone doesn't pull its devDeps.
RUN pnpm install --frozen-lockfile --filter console... --filter @alethia/ee
# Placeholder env so the strict zod config modules (auth/database/storage) pass
# validation while `next build` collects page data — importing route modules
# constructs the auth instance, which builds the Drizzle client + reads config at
# load time. These are BUILD-ONLY and do NOT carry into the runner stage (real
# values come from the runtime env / compose env_file). postgres-js + the S3
# client connect lazily, so no service is contacted during the build.
ENV BETTER_AUTH_SECRET=build-time-placeholder \
    BETTER_AUTH_URL=http://localhost:3000 \
    ALETHIA_DATABASE_URL=postgres://build:build@localhost:5432/build \
    ALETHIA_APP_DATABASE_URL=postgres://build:build@localhost:5432/build \
    ALETHIA_STORAGE_ENDPOINT=http://localhost:8333 \
    ALETHIA_STORAGE_ACCESS_KEY_ID=build \
    ALETHIA_STORAGE_SECRET_ACCESS_KEY=build
# Canvas is gated by a NEXT_PUBLIC_ flag that Next inlines at build time. Default
# off; pass --build-arg NEXT_PUBLIC_CANVAS_ENABLED=true (or via compose build.args)
# to bake the design-project canvas into the image.
ARG NEXT_PUBLIC_CANVAS_ENABLED=false
ENV NEXT_PUBLIC_CANVAS_ENABLED=$NEXT_PUBLIC_CANVAS_ENABLED
# Deploy release (git SHA). Here it keys the PostHog source-map upload (next.config.ts reads it during
# `next build`). It is NOT inlined into the bundle: the browser reads it at runtime through
# next-runtime-env, so the `runner` stage sets it again below (#5621). CI passes VERSION=${{ github.sha }}.
ARG VERSION=dev
ENV NEXT_PUBLIC_APP_VERSION=$VERSION
ENV ALETHIA_EDITION=enterprise \
    ALETHIA_SOURCE_COMMIT=$VERSION
ARG ALETHIA_CORE_SOURCE_URL=https://github.com/alethialabs-io/alethialabs
ENV ALETHIA_CORE_SOURCE_URL=$ALETHIA_CORE_SOURCE_URL
# PostHog Error-tracking source-map upload (see next.config.ts). projectId + API host are non-secret
# build args; the personal WRITE key is a BuildKit secret mounted ONLY on the console build step below,
# so it never lands in an image layer. No key → withPostHogConfig no-ops (OSS/local build unaffected).
ARG POSTHOG_PROJECT_ID=
ARG POSTHOG_API_HOST=https://eu.posthog.com
ENV POSTHOG_PROJECT_ID=$POSTHOG_PROJECT_ID POSTHOG_API_HOST=$POSTHOG_API_HOST
# Build the enterprise package (esbuild → ee/dist/index.js) BEFORE next build, so
# next's serverExternalPackages trace pulls @alethia/ee + its deps into the
# standalone bundle. Without dist/, the loader's tolerant require falls back to the
# community build (no orgs/teams/SSO).
#
# Licence custody (EDN-E3): the define marks this as a release image build. The enterprise code
# then verifies an installed ALETHIA_LICENSE_KEY only against the public keys compiled in from
# ee/src/license-keys.ts, and ignores the development-only ALETHIA_LICENSE_PUBLIC_KEY and
# ALETHIA_LICENSE_ACTIVE whatever NODE_ENV the container is started with. The verification key
# is part of the image, not an operator setting; no signing key is ever present in this build.
RUN pnpm --filter @alethia/ee build --define:__ALETHIA_LICENSE_IMAGE_BUILD__=true
# The PostHog write key (BuildKit secret) is exported only for this RUN; absent → empty → no upload.
RUN --mount=type=secret,id=posthog_api_key \
    POSTHOG_API_KEY="$(cat /run/secrets/posthog_api_key 2>/dev/null || true)" \
    pnpm --filter console build

# ---- runtime: the OS layer both shipped stages (`runner`, `migrate`) start from ----
# Image hygiene (#9026). The node image is a BUILD base: it carries npm, corepack and yarn, none of
# which a shipped stage runs (the runner is `node server.js`; migrate and the chart's jobs are `node
# <script>`, `tsx` from node_modules, and busybox `sh`/`wget`). Their own dependency trees were most of
# what the release gate (scripts/release/chart-release.sh scan) counted in these images, so they are
# removed here, and the base's packages are brought up to the Alpine index on the day of the build:
# a digest-pinned base is frozen at its publish date. Pinned by digest for a reproducible rebuild;
# Dependabot's docker ecosystem (.github/dependabot.yml) moves the digest with the tag.
FROM node:22-alpine3.25@sha256:4e5e4d771c83a7427bf92fa7706b43a3bb0e0374ff2583319a4af2e46e05e694 AS runtime
RUN apk upgrade --no-cache \
    && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
              /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
              /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-* \
    && rm -rf /var/cache/apk/* /root/.npm

# ---- migrate: one-shot DB migrate (drizzle migrator lives in full node_modules) ----
# It was `FROM build`, so it shipped the build stage's corepack-managed pnpm and its cache. It now
# copies /app alone onto `runtime`. The ENV below is the build stage's, restated, because `FROM build`
# made every one of them part of this image's contract (the chart's jobs and the self-host compose run
# it with only the values they set); keep the two lists equal.
FROM runtime AS migrate
ARG NEXT_PUBLIC_CANVAS_ENABLED=false
ARG VERSION=dev
ARG ALETHIA_CORE_SOURCE_URL=https://github.com/alethialabs-io/alethialabs
ARG POSTHOG_PROJECT_ID=
ARG POSTHOG_API_HOST=https://eu.posthog.com
ENV BETTER_AUTH_SECRET=build-time-placeholder \
    BETTER_AUTH_URL=http://localhost:3000 \
    ALETHIA_DATABASE_URL=postgres://build:build@localhost:5432/build \
    ALETHIA_APP_DATABASE_URL=postgres://build:build@localhost:5432/build \
    ALETHIA_STORAGE_ENDPOINT=http://localhost:8333 \
    ALETHIA_STORAGE_ACCESS_KEY_ID=build \
    ALETHIA_STORAGE_SECRET_ACCESS_KEY=build \
    NEXT_PUBLIC_CANVAS_ENABLED=$NEXT_PUBLIC_CANVAS_ENABLED \
    NEXT_PUBLIC_APP_VERSION=$VERSION \
    ALETHIA_EDITION=enterprise \
    ALETHIA_SOURCE_COMMIT=$VERSION \
    ALETHIA_CORE_SOURCE_URL=$ALETHIA_CORE_SOURCE_URL \
    POSTHOG_PROJECT_ID=$POSTHOG_PROJECT_ID \
    POSTHOG_API_HOST=$POSTHOG_API_HOST
COPY --from=build /app /app
# drizzle-kit (the migration GENERATOR, never run in this image) pins a private esbuild older than
# the one tsx uses. Its native binary is a Go executable that nothing in this image loads, built with
# an old Go toolchain. Keep exactly the esbuild version tsx resolves and drop every other copy.
RUN cd /app/node_modules/.pnpm \
    && keep="$(cd /app/apps/console && node -p "require(require.resolve('esbuild/package.json', { paths: [require('node:fs').realpathSync('node_modules/tsx')] })).version")" \
    && test -n "$keep" \
    && for d in esbuild@* @esbuild+*@*; do \
         [ -e "$d" ] || continue; \
         case "$d" in *@"$keep") ;; *) rm -rf "$d" ;; esac; \
       done
WORKDIR /app/apps/console
CMD ["node", "scripts/migrate.mjs"]

# ---- runner: slim standalone runtime ----
FROM runtime AS runner
WORKDIR /app
# Build args are scoped per stage. Redeclare VERSION here so the running container carries the
# commit that produced its standalone bundle, rather than leaving provenance behind in `build`.
# NEXT_PUBLIC_APP_VERSION must be set HERE, not only in `build`: next-runtime-env reads it from the
# server's RUNTIME process.env (env() and `<PublicEnvScript />` → window.__ENV), which is where the
# post-deploy smoke's build-id check and the PostHog release tag read it (#5621).
# tests/unit/dockerfile-runtime-public-env.test.ts fails if a runtime-read NEXT_PUBLIC_* goes missing.
ARG VERSION=dev
ENV NODE_ENV=production \
    ALETHIA_EDITION=enterprise \
    ALETHIA_SOURCE_COMMIT=$VERSION \
    NEXT_PUBLIC_APP_VERSION=$VERSION
RUN addgroup -S nodejs && adduser -S nextjs -G nodejs
COPY --from=build --chown=nextjs:nodejs /app/apps/console/.next/standalone ./
COPY --from=build --chown=nextjs:nodejs /app/apps/console/.next/static ./apps/console/.next/static
COPY --from=build --chown=nextjs:nodejs /app/apps/console/public ./apps/console/public
USER nextjs
EXPOSE 3000
ENV PORT=3000 HOSTNAME=0.0.0.0
CMD ["node", "apps/console/server.js"]
