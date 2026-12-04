// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The single-use `state` of a self-hosted App setup (GIT-G8, #6882).
//
// WHAT IT IS. Starting a setup writes a `git_app_registration_states` row — who started it, from
// which org, for which GitHub owner and App name, until when — and hands GitHub
// `<row id>.<tag>`, where the tag is an HMAC-SHA256 of the row id under the deployment's auth secret,
// domain-separated for this purpose. Nothing secret is stored: the row proves nothing on its own, and
// the tag cannot be made without the secret. Re-opening GitHub for a setup in progress recomputes the
// same state from the row, so "Open GitHub again" posts the same link (the canvas's waiting screen).
//
// WHAT THE CALLBACK CHECKS, IN ORDER (lib/git/app-registration/callback.ts):
//   1. the tag verifies and the row exists — else `state_invalid`;
//   2. the person signed in is the person who started it — else `state_invalid`, the same answer,
//      because "this link is someone else's" tells a stranger nothing they should learn;
//   3. it has not been redeemed — else `state_used`;
//   4. it is younger than an hour (GitHub's own limit for the manifest flow: "You must complete all
//      three steps … within one hour") — else `state_expired`.
// Redeeming is one conditional UPDATE (`consumed_at IS NULL`), so two callbacks racing on one state
// yield one redemption. It happens BEFORE the one-time code is exchanged, so a state is never good
// for two exchanges, even when the first exchange fails.

import { createHmac, timingSafeEqual } from "node:crypto";
import { isOrgSlug } from "@repo/org-slug";
import { and, desc, eq, gt, isNull } from "drizzle-orm";
import { z } from "zod";
import { getAuthConfig } from "@/lib/config/auth";
import { getServiceDb } from "@/lib/db";
import { type GitAppRegistrationState, gitAppRegistrationStates } from "@/lib/db/schema";
import type { GitHubAppOwner } from "@/lib/git/github-app/manifest";

/** How long a started setup may take. GitHub's manifest flow allows one hour for all three steps. */
export const REGISTRATION_STATE_TTL_MS = 60 * 60 * 1000;

/** GitHub's limit on an App name ("Registering a GitHub App": at most 34 characters). */
export const GITHUB_APP_NAME_MAX = 34;

/** GitHub's limit on an account login. */
export const GITHUB_LOGIN_MAX = 39;

/**
 * An organization login as this flow accepts it: letters, digits, hyphens and underscores — the set
 * `gitHubAppRegistrationUrl` (manifest.ts) will put in a path. GitHub decides whether it exists.
 */
export const GITHUB_OWNER_LOGIN = /^[A-Za-z0-9_-]+$/;

/** What an admin chooses on step 1 (Owner and name). Shared by the start route and the sheet's form. */
export const registrationStartSchema = z.object({
	owner: z.discriminatedUnion("kind", [
		z.object({ kind: z.literal("personal") }),
		z.object({
			kind: z.literal("organization"),
			login: z
				.string()
				.trim()
				.min(1, "Name the GitHub organization.")
				.max(GITHUB_LOGIN_MAX, `A GitHub organization name has at most ${GITHUB_LOGIN_MAX} characters.`)
				.regex(GITHUB_OWNER_LOGIN, "An organization name has only letters, numbers, - and _."),
		}),
	]),
	name: z
		.string()
		.trim()
		.min(1, "Name the App.")
		.max(GITHUB_APP_NAME_MAX, `GitHub allows ${GITHUB_APP_NAME_MAX} characters.`),
	/** The org slug the setup is started from: where the callback returns. */
	orgSlug: z.string().refine((s) => isOrgSlug(s), "Not an organization."),
});

/** A validated start request. */
export type RegistrationStart = z.infer<typeof registrationStartSchema>;

/** The HMAC key's domain, so this tag can never be confused with another HMAC under the same secret. */
const TAG_DOMAIN = "github-app-registration-state";

/** The tag of one row id under `secret`. */
function tagFor(id: string, secret: string): string {
	return createHmac("sha256", secret).update(`${TAG_DOMAIN}|${id}`).digest("base64url");
}

/** The deployment's auth secret, the key of every tag. */
function stateSecret(): string {
	return getAuthConfig().secret;
}

/** The `state` GitHub carries for the row `id`. */
export function encodeRegistrationState(id: string, secret: string = stateSecret()): string {
	return `${id}.${tagFor(id, secret)}`;
}

/** A UUID, the shape of a row id. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * The row id a `state` names, when its tag verifies under `secret`; null for anything else — an
 * absent, malformed or forged state. Compared in constant time.
 */
export function decodeRegistrationState(state: string | null, secret: string = stateSecret()): string | null {
	if (!state || state.length > 200) return null;
	const dot = state.indexOf(".");
	if (dot < 0) return null;
	const id = state.slice(0, dot);
	if (!UUID.test(id)) return null;
	const given = Buffer.from(state.slice(dot + 1), "utf8");
	const expected = Buffer.from(tagFor(id, secret), "utf8");
	if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
	return id;
}

/** The owner a row was started for, in manifest.ts's shape. */
export function rowOwner(row: Pick<GitAppRegistrationState, "owner_type" | "owner_login">): GitHubAppOwner {
	return row.owner_type === "organization" && row.owner_login
		? { kind: "organization", login: row.owner_login }
		: { kind: "personal" };
}

/** Writes a new started setup for `actor` and returns its row. */
export async function createRegistrationState(
	actor: { userId: string; orgId: string },
	start: RegistrationStart,
	now: Date = new Date(),
): Promise<GitAppRegistrationState> {
	const [row] = await getServiceDb()
		.insert(gitAppRegistrationStates)
		.values({
			org_id: actor.orgId,
			return_slug: start.orgSlug,
			started_by: actor.userId,
			owner_type: start.owner.kind === "organization" ? "organization" : "user",
			owner_login: start.owner.kind === "organization" ? start.owner.login : null,
			app_name: start.name,
			created_at: now,
			expires_at: new Date(now.getTime() + REGISTRATION_STATE_TTL_MS),
		})
		.returning();
	if (!row) throw new Error("Inserting a GitHub App setup state returned no row.");
	return row;
}

/** One row by id, or null. */
export async function readRegistrationState(id: string): Promise<GitAppRegistrationState | null> {
	const [row] = await getServiceDb()
		.select()
		.from(gitAppRegistrationStates)
		.where(eq(gitAppRegistrationStates.id, id))
		.limit(1);
	return row ?? null;
}

/**
 * The newest setup still in progress — unredeemed and unexpired — started by `userId`, or by anyone
 * when `userId` is omitted. What the card's "Waiting for GitHub" and the waiting screen read.
 */
export async function readOpenRegistrationState(
	now: Date = new Date(),
	userId?: string,
): Promise<GitAppRegistrationState | null> {
	const open = and(isNull(gitAppRegistrationStates.consumed_at), gt(gitAppRegistrationStates.expires_at, now));
	const [row] = await getServiceDb()
		.select()
		.from(gitAppRegistrationStates)
		.where(userId ? and(open, eq(gitAppRegistrationStates.started_by, userId)) : open)
		.orderBy(desc(gitAppRegistrationStates.created_at))
		.limit(1);
	return row ?? null;
}

/**
 * Ends every setup `userId` has in progress ("Start over"). Marks them redeemed rather than deleting
 * them, so a callback that still arrives for one reads `state_used`, not `state_invalid`.
 */
export async function revokeOpenRegistrationStates(userId: string, now: Date = new Date()): Promise<number> {
	const rows = await getServiceDb()
		.update(gitAppRegistrationStates)
		.set({ consumed_at: now })
		.where(
			and(
				eq(gitAppRegistrationStates.started_by, userId),
				isNull(gitAppRegistrationStates.consumed_at),
				gt(gitAppRegistrationStates.expires_at, now),
			),
		)
		.returning({ id: gitAppRegistrationStates.id });
	return rows.length;
}

/** Why a state may not be redeemed by this person now. */
export type RegistrationStateProblem = "state_invalid" | "state_used" | "state_expired";

/** Decides whether `row` may be redeemed by `userId` at `now`. Pure; the order is the file header's. */
export function registrationStateProblem(
	row: Pick<GitAppRegistrationState, "started_by" | "consumed_at" | "expires_at"> | null,
	userId: string,
	now: Date = new Date(),
): RegistrationStateProblem | null {
	if (row === null || row.started_by !== userId) return "state_invalid";
	if (row.consumed_at !== null) return "state_used";
	if (row.expires_at.getTime() <= now.getTime()) return "state_expired";
	return null;
}

/**
 * Redeems the row `id`: sets `consumed_at` if it is still unset. True for the one caller that set it,
 * false for every other — which then answers `state_used`.
 */
export async function redeemRegistrationState(id: string, now: Date = new Date()): Promise<boolean> {
	const rows = await getServiceDb()
		.update(gitAppRegistrationStates)
		.set({ consumed_at: now })
		.where(and(eq(gitAppRegistrationStates.id, id), isNull(gitAppRegistrationStates.consumed_at)))
		.returning({ id: gitAppRegistrationStates.id });
	return rows.length === 1;
}
