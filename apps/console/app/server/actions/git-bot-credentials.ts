"use server";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Saving and removing an org's GitLab or Bitbucket bot credential (#9434), from the GitLab and
// Bitbucket connector sheets. Both need `manage_connectors`. The credential is verified by using it
// (lib/git/bot-token/store.ts), and a refusal is put under the field it is about. Each save and each
// removal is an Activity record (`git_bot_credential.saved` / `.removed`) naming the provider and the
// namespace — never the token, the key or the secret.

import { z } from "zod";
import { defineAction } from "@/lib/actions/define-action";
import { ActionRefusal, type ActionResult, FieldRefusal } from "@/lib/actions/result";
import { recordActivity } from "@/lib/authz/activity";
import { providerTokenForUser } from "@/lib/auth/provider-token";
import { authorize } from "@/lib/authz/guard";
import type { GitBotTokenKind } from "@/lib/db/schema";
import {
	type GitBotCredentialSummary,
	type GitBotSaveResult,
	deleteGitBotCredential as deleteStoredCredential,
	saveBitbucketBotCredential,
	saveGitlabBotCredential,
} from "@/lib/git/bot-token/store";
import { sentence } from "@/i18n/sentences";

/**
 * The save form's input: a GitLab access token (a group's, a project's, or a dedicated bot user's
 * personal one — `owner: "user"`), or a Bitbucket OAuth consumer.
 */
const saveInput = z.discriminatedUnion("provider", [
	z.object({
		provider: z.literal("gitlab"),
		owner: z.enum(["group", "project", "user"]),
		namespace: z.string().trim().min(1, "Enter the group or project path.").max(255),
		token: z.string().trim().min(1, "Paste the access token.").max(1024),
	}),
	z.object({
		provider: z.literal("bitbucket"),
		namespace: z.string().trim().min(1, "Enter the workspace slug.").max(255),
		clientId: z.string().trim().min(1, "Paste the consumer key.").max(255),
		clientSecret: z.string().trim().min(1, "Paste the consumer secret.").max(1024),
	}),
]);

/** The Activity resource type of a bot credential. */
const RESOURCE = "git_bot_credential";

/** How a credential is named in the Activity log: its provider and what it covers. */
function botCredentialName(provider: "gitlab" | "bitbucket", namespace: string): string {
	return `${provider === "gitlab" ? "GitLab" : "Bitbucket"} ${namespace}`;
}

/** The kind of a credential as the Activity detail line says it. */
function kindLabel(kind: GitBotTokenKind): string {
	if (kind === "gitlab_group_token") return "group access token";
	if (kind === "gitlab_project_token") return "project access token";
	if (kind === "gitlab_personal_token") return "bot user's personal access token";
	return "OAuth consumer";
}

/** The reason line of a removal record: what happened to the credential's tokens. */
function removedReason(provider: "gitlab" | "bitbucket", kind: GitBotTokenKind, revoked: boolean): string {
	if (provider === "bitbucket") return `${kindLabel(kind)} · delete the consumer in Bitbucket to stop new tokens`;
	return revoked
		? `${kindLabel(kind)} · token revoked in GitLab`
		: `${kindLabel(kind)} · GitLab did not confirm the revoke; the token lapses at its expiry`;
}

/** Turns a refused save into the refusal the form shows: under its field, or above the form. */
function refusalOf(result: Exclude<GitBotSaveResult, { ok: true }>): Error {
	if (result.field === null) return new ActionRefusal("conflict", result.message);
	return new FieldRefusal({ [result.field]: [result.message] }, result.message);
}

/**
 * Saves (or replaces) the org's bot credential for one GitLab group or project, or one Bitbucket
 * workspace. Answers what the sheet shows about it — never the secret.
 */
export async function saveGitBotCredential(
	raw: z.input<typeof saveInput>,
): Promise<ActionResult<GitBotCredentialSummary>> {
	return defineAction({ input: saveInput, run: ({ input }) => runSaveGitBotCredential(input) })(raw);
}

/** The body of {@link saveGitBotCredential}, on already-validated input. */
async function runSaveGitBotCredential(input: z.output<typeof saveInput>): Promise<GitBotCredentialSummary> {
	const actor = await authorize("manage_connectors", { type: "connector" });
	const result =
		input.provider === "gitlab"
			? await saveGitlabBotCredential({
					orgId: actor.orgId,
					userId: actor.userId,
					owner: input.owner,
					path: input.namespace,
					token: input.token,
					// A bot user's token is checked through the person's own GitLab link (lib/git/bot-token/gitlab.ts).
					checkerToken: input.owner === "user" ? await providerTokenForUser(actor.userId, "gitlab") : null,
				})
			: await saveBitbucketBotCredential({
					orgId: actor.orgId,
					userId: actor.userId,
					workspace: input.namespace,
					clientId: input.clientId,
					clientSecret: input.clientSecret,
				});
	if (!result.ok) throw refusalOf(result);
	const { credential } = result;
	recordActivity(actor, "git_bot_credential.saved", { type: RESOURCE, id: credential.id }, {
		resourceName: botCredentialName(credential.provider, credential.namespace),
		reason: `${kindLabel(credential.kind)} · ${result.replaced ? "replaced the previous credential" : "new"}`,
	});
	return credential;
}

const deleteInput = z.object({ id: z.uuid() });

/** Removes one of the org's bot credentials. */
export async function deleteGitBotCredential(raw: z.input<typeof deleteInput>): Promise<ActionResult<{ id: string }>> {
	return defineAction({ input: deleteInput, run: ({ input }) => runDeleteGitBotCredential(input) })(raw);
}

/** The body of {@link deleteGitBotCredential}, on already-validated input. */
async function runDeleteGitBotCredential(input: z.output<typeof deleteInput>): Promise<{ id: string }> {
	const actor = await authorize("manage_connectors", { type: "connector" });
	const removed = await deleteStoredCredential(actor.orgId, input.id);
	if (!removed) throw new ActionRefusal("not-found", sentence("botCredentialGone"));
	recordActivity(actor, "git_bot_credential.removed", { type: RESOURCE, id: removed.id }, {
		resourceName: botCredentialName(removed.provider, removed.namespace),
		reason: removedReason(removed.provider, removed.kind, removed.revoked),
	});
	return { id: input.id };
}
