// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// GitOps credential bindings (#9423). One row per environment whose ArgoCD reads a GitHub App repo.
//
// A GitHub App installation token lives one hour, and the deploy writes it into the ArgoCD repository
// Secret once. An in-cluster refresher (`git-repo-token` in the runner image, rendered by
// packages/core/manifests/git_repo_token.go) keeps it fresh: it presents its projected ServiceAccount
// token to `POST /api/gitops/credentials/token`, which verifies that JWT against the keys recorded here
// and mints a new read-only token for one repo in `repos`.
//
// WHAT THIS TABLE MUST NEVER HOLD: a secret. `jwks` is the cluster's PUBLIC ServiceAccount signing keys
// (the route's input schema refuses a JWK with private members), and no token, JWT or key material
// that could mint anything is stored. A row is the trust anchor for ONE environment's refresher.
//
// LIFECYCLE. The deploy job registers the row in two steps through `POST /api/jobs/:id/gitops-binding`:
// first the repos (the row exists, the refresher can be rendered with its id), then the cluster's
// issuer and keys once the deploy has read them. A deploy that wires no refresher removes it from the
// cluster and deletes the row through `DELETE` on the same route (#9446). Until the second step — and
// after the environment is deleted, which deletes the row (cascade) — the token route answers the same retryable 401
// `unauthorized` it gives a token that does not verify, so a binding's state is not observable from
// outside.
//
// TENANCY. `org_id` is the deploy job's org. A trigger in programmables.sql refuses a row whose
// environment is in another org (on the service role too). The app role may only read its org's rows;
// every write goes through the two runner/refresher routes on the service role.

import { sql } from "drizzle-orm";
import { check, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import type { GitopsBindingKeySet } from "@/types/jsonb.types";
import { projectEnvironments } from "./project-environments";

/** Most repos one binding may carry: the apps repo plus BYO git chart repos. */
export const GITOPS_BINDING_MAX_REPOS = 32;

export const gitopsCredentialBindings = pgTable(
	"gitops_credential_bindings",
	{
		// The non-secret binding id the refresher names in each request.
		id: uuid().primaryKey().defaultRandom(),
		environment_id: uuid()
			.notNull()
			.references(() => projectEnvironments.id, { onDelete: "cascade" }),
		// Coarse tenancy (RLS). Copied from the registering deploy job; the bind-org trigger checks it.
		org_id: uuid().notNull(),
		// The cluster's ServiceAccount token issuer, as its discovery document states it. NULL until the
		// deploy reports it (step two).
		issuer: text(),
		// The refresher's ServiceAccount: `system:serviceaccount:argocd:<name>`.
		subject: text().notNull(),
		// The `aud` the refresher's projected token carries: `<console origin>/api/gitops`.
		audience: text().notNull(),
		// The cluster's public ServiceAccount signing keys: the deploy's in-cluster read and, apart from
		// it, the managed issuer's last-read keys (GitopsBindingKeySet, #10045). NULL until step two.
		jwks: jsonb().$type<GitopsBindingKeySet>(),
		jwks_fetched_at: timestamp({ withTimezone: true }),
		// The repos this environment's ArgoCD reads with a renewable token: GitHub App repos, and GitLab or
		// Bitbucket repos one of the org's bot credentials covers (#9434).
		repos: text().array().notNull(),
		last_refresh_at: timestamp({ withTimezone: true }),
		// The typed reason of the last refusal (`repo_not_installed`, `mint_failed`, …); NULL after a
		// successful mint. Never a token, never a JWT.
		last_refresh_error: text(),
		created_at: timestamp({ withTimezone: true }).defaultNow().notNull(),
		updated_at: timestamp({ withTimezone: true }).defaultNow().notNull(),
	},
	(t) => [
		uniqueIndex("gitops_credential_bindings_environment_uq").on(t.environment_id),
		check(
			"gitops_credential_bindings_repos_count",
			sql`cardinality(${t.repos}) BETWEEN 1 AND ${sql.raw(String(GITOPS_BINDING_MAX_REPOS))}`,
		),
		check(
			"gitops_credential_bindings_issuer_iff_jwks",
			sql`(${t.issuer} IS NULL) = (${t.jwks} IS NULL)`,
		),
		check(
			"gitops_credential_bindings_jwks_size",
			sql`${t.jwks} IS NULL OR pg_column_size(${t.jwks}) <= 65536`,
		),
	],
);
