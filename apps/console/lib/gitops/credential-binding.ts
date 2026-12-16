// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The names one GitOps credential binding is known by (#9423): the audience its refresher's projected
// ServiceAccount token carries, and that ServiceAccount's name. The console decides both and hands
// them to the deploy through `POST /api/jobs/:id/gitops-binding`, so the manifest the runner renders
// and the subject the token route checks cannot drift apart.

import { createHash } from "node:crypto";

/** The namespace the refresher runs in: where ArgoCD reads its repository Secrets. */
export const GITOPS_REFRESHER_NAMESPACE = "argocd";

/** The prefix of every refresher ServiceAccount name. */
const SERVICE_ACCOUNT_PREFIX = "alethia-git-repo-token-";

/** The username GitHub expects with an installation token over HTTPS. */
export const GITHUB_TOKEN_USERNAME = "x-access-token";

/**
 * The `aud` a refresher's projected token must carry: `<console origin>/api/gitops`. The origin is the
 * one the OIDC issuer uses (`NEXT_PUBLIC_APP_URL`, else `BETTER_AUTH_URL`). Null when neither is set:
 * without a public origin there is no audience no other relying party could also claim, so no binding
 * is registered.
 */
export function gitopsAudience(): string | null {
	const base = (process.env.NEXT_PUBLIC_APP_URL || process.env.BETTER_AUTH_URL || "")
		.trim()
		.replace(/\/+$/, "");
	if (!/^https?:\/\/[^/]+/i.test(base)) return null;
	return `${base}/api/gitops`;
}

/**
 * The refresher ServiceAccount's name for one environment: the prefix plus 12 hex characters of
 * sha256(environment id). Per environment, so two namespace tenants on one shared ArgoCD each get
 * their own ServiceAccount and so their own JWT subject.
 */
export function refresherServiceAccount(environmentId: string): string {
	const digest = createHash("sha256").update(environmentId).digest("hex");
	return `${SERVICE_ACCOUNT_PREFIX}${digest.slice(0, 12)}`;
}

/** The JWT `sub` Kubernetes issues for {@link refresherServiceAccount}. */
export function refresherSubject(environmentId: string): string {
	return `system:serviceaccount:${GITOPS_REFRESHER_NAMESPACE}:${refresherServiceAccount(environmentId)}`;
}
