// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The installation lifecycle, kept current from GitHub's webhooks (spec git-app-pr-loop.md §4.5,
// GIT-G2): `installation` (suspended, unsuspended, removed, new permissions accepted) and
// `installation_repositories` (repositories added to or removed from the installation).
//
// Binding is NOT done here. An `installation.created` for an installation nobody bound through the
// install callback (lib/git/github-app/install-callback.ts) never reaches a handler: the dispatcher
// ignores a delivery with no binding, because the payload alone cannot say which org it is for.
//
// Every write names the resolved installation's own row (`ctx.installation.gitInstallationId`), never
// an id from the payload, so an event changes only the installation it was resolved to.
//
// Importing this module registers its handlers with the dispatcher (the route imports it).

import { and, eq, inArray, isNull, notInArray, sql } from "drizzle-orm";
import { z } from "zod";
import { getServiceDb } from "@/lib/db";
import { type GitInstallationStatus, gitInstallationRepos, gitInstallations } from "@/lib/db/schema";
import {
	type GitHubInstallationRepository,
	listInstallationRepositories,
} from "@/lib/git/github-app/app-client";
import { loadAppCredentialsFor } from "@/lib/git/github-app/credentials";
import { registerWebhookHandler, type WebhookContext } from "./dispatch";

/** The installation status each `installation` action moves the binding to. */
const STATUS_FOR_ACTION: Readonly<Record<string, GitInstallationStatus>> = {
	deleted: "removed",
	suspend: "suspended",
	unsuspend: "active",
};

const permissionsSchema = z.object({
	installation: z.object({ permissions: z.record(z.string(), z.enum(["read", "write", "admin"])) }),
});

const removedSchema = z.object({
	repositories_removed: z.array(z.object({ id: z.number().int().positive() })),
});

/** The writes and reads the handlers make, replaceable in tests. */
export interface InstallationEventDeps {
	setStatus(gitInstallationId: string, status: GitInstallationStatus): Promise<void>;
	setPermissions(gitInstallationId: string, permissions: Record<string, "read" | "write" | "admin">): Promise<void>;
	markRepositoriesRemoved(gitInstallationId: string, providerRepoIds: string[]): Promise<void>;
	listRepositories(registrationId: string | null, installationId: string): Promise<GitHubInstallationRepository[]>;
	syncRepositories(gitInstallationId: string, repositories: GitHubInstallationRepository[]): Promise<void>;
}

/** Reads every repository the installation can see from GitHub; throws when that is not possible. */
async function listRepositories(
	registrationId: string | null,
	installationId: string,
): Promise<GitHubInstallationRepository[]> {
	const app = await loadAppCredentialsFor(registrationId);
	if (!app) throw new Error("the GitHub App that signed this delivery is not configured on this console");
	const listed = await listInstallationRepositories(app, installationId);
	if (!listed.ok) throw new Error(`listing the installation's repositories failed: ${listed.reason} — ${listed.message}`);
	return listed.value;
}

/**
 * Replaces an installation's repository list with `repositories`: listed ones are created or revived,
 * unlisted ones are marked `removed_at` and kept, as the install callback does (binding.ts).
 */
async function syncRepositories(gitInstallationId: string, repositories: GitHubInstallationRepository[]): Promise<void> {
	await getServiceDb().transaction(async (tx) => {
		if (repositories.length > 0) {
			await tx
				.insert(gitInstallationRepos)
				.values(
					repositories.map((r) => ({
						git_installation_id: gitInstallationId,
						provider_repo_id: r.repositoryId,
						full_name: r.fullName,
						default_branch: r.defaultBranch,
						private: r.private,
						pushed_at: r.pushedAt ?? null,
					})),
				)
				.onConflictDoUpdate({
					target: [gitInstallationRepos.git_installation_id, gitInstallationRepos.provider_repo_id],
					set: {
						full_name: sql`excluded.full_name`,
						default_branch: sql`excluded.default_branch`,
						private: sql`excluded.private`,
						// A push stamped since the listing is kept: GREATEST ignores a null.
						pushed_at: sql`greatest(${gitInstallationRepos.pushed_at}, excluded.pushed_at)`,
						removed_at: null,
						updated_at: new Date(),
					},
				});
		}
		await tx
			.update(gitInstallationRepos)
			.set({ removed_at: new Date(), updated_at: new Date() })
			.where(
				and(
					eq(gitInstallationRepos.git_installation_id, gitInstallationId),
					isNull(gitInstallationRepos.removed_at),
					notInArray(
						gitInstallationRepos.provider_repo_id,
						repositories.map((r) => r.repositoryId),
					),
				),
			);
	});
}

/** The production dependencies, on the service role (the route runs before any user is known). */
export const defaultInstallationEventDeps: InstallationEventDeps = {
	async setStatus(gitInstallationId, status) {
		await getServiceDb()
			.update(gitInstallations)
			.set({ status, updated_at: new Date() })
			.where(eq(gitInstallations.id, gitInstallationId));
	},
	async setPermissions(gitInstallationId, permissions) {
		await getServiceDb()
			.update(gitInstallations)
			.set({ permissions: { ...permissions }, updated_at: new Date() })
			.where(eq(gitInstallations.id, gitInstallationId));
	},
	async markRepositoriesRemoved(gitInstallationId, providerRepoIds) {
		if (providerRepoIds.length === 0) return;
		await getServiceDb()
			.update(gitInstallationRepos)
			.set({ removed_at: new Date(), updated_at: new Date() })
			.where(
				and(
					eq(gitInstallationRepos.git_installation_id, gitInstallationId),
					inArray(gitInstallationRepos.provider_repo_id, providerRepoIds),
					isNull(gitInstallationRepos.removed_at),
				),
			);
	},
	listRepositories,
	syncRepositories,
};

/**
 * Handles an `installation` event: `deleted`, `suspend` and `unsuspend` move the binding's status;
 * `new_permissions_accepted` refreshes its permission snapshot. Every other action changes nothing.
 */
export async function handleInstallationEvent(
	ctx: WebhookContext,
	deps: InstallationEventDeps = defaultInstallationEventDeps,
): Promise<void> {
	const { action, payload } = ctx.delivery;
	const id = ctx.installation.gitInstallationId;
	const status = action ? STATUS_FOR_ACTION[action] : undefined;
	if (status) {
		await deps.setStatus(id, status);
		return;
	}
	if (action === "new_permissions_accepted") {
		const parsed = permissionsSchema.safeParse(payload);
		if (!parsed.success) throw new Error("installation.new_permissions_accepted carries no permissions");
		await deps.setPermissions(id, parsed.data.installation.permissions);
	}
}

/**
 * Handles an `installation_repositories` event. A removal marks those repositories removed straight
 * from the payload. An addition re-reads the installation's whole list from GitHub, because the
 * payload does not carry a repository's default branch, and a list read once is never half applied.
 * A removed installation's list is left alone.
 */
export async function handleInstallationRepositoriesEvent(
	ctx: WebhookContext,
	deps: InstallationEventDeps = defaultInstallationEventDeps,
): Promise<void> {
	if (ctx.installation.status === "removed") return;
	const id = ctx.installation.gitInstallationId;
	if (ctx.delivery.action === "removed") {
		const parsed = removedSchema.safeParse(ctx.delivery.payload);
		if (!parsed.success) throw new Error("installation_repositories.removed carries no repositories_removed list");
		await deps.markRepositoriesRemoved(
			id,
			parsed.data.repositories_removed.map((r) => String(r.id)),
		);
		return;
	}
	if (ctx.delivery.action === "added" && ctx.delivery.installationId !== null) {
		const repositories = await deps.listRepositories(ctx.registrationId, ctx.delivery.installationId);
		await deps.syncRepositories(id, repositories);
	}
}

registerWebhookHandler("installation", (ctx) => handleInstallationEvent(ctx));
registerWebhookHandler("installation_repositories", (ctx) => handleInstallationRepositoriesEvent(ctx));
