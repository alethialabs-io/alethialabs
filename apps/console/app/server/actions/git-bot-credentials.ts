"use server";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Saving and removing an org's GitLab or Bitbucket bot credential (#9434), from the GitLab and
// Bitbucket connector sheets. Both need `manage_connectors`. The credential is verified by using it
// (lib/git/bot-token/store.ts), and a refusal is put under the field it is about.

import { z } from "zod";
import { defineAction } from "@/lib/actions/define-action";
import { ActionRefusal, type ActionResult, FieldRefusal } from "@/lib/actions/result";
import { authorize } from "@/lib/authz/guard";
import {
	type GitBotCredentialSummary,
	type GitBotSaveResult,
	deleteGitBotCredential as deleteStoredCredential,
	saveBitbucketBotCredential,
	saveGitlabBotCredential,
} from "@/lib/git/bot-token/store";

/** The save form's input: a GitLab access token, or a Bitbucket OAuth consumer. */
const saveInput = z.discriminatedUnion("provider", [
	z.object({
		provider: z.literal("gitlab"),
		owner: z.enum(["group", "project"]),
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
				})
			: await saveBitbucketBotCredential({
					orgId: actor.orgId,
					userId: actor.userId,
					workspace: input.namespace,
					clientId: input.clientId,
					clientSecret: input.clientSecret,
				});
	if (!result.ok) throw refusalOf(result);
	return result.credential;
}

const deleteInput = z.object({ id: z.uuid() });

/** Removes one of the org's bot credentials. */
export async function deleteGitBotCredential(raw: z.input<typeof deleteInput>): Promise<ActionResult<{ id: string }>> {
	return defineAction({ input: deleteInput, run: ({ input }) => runDeleteGitBotCredential(input) })(raw);
}

/** The body of {@link deleteGitBotCredential}, on already-validated input. */
async function runDeleteGitBotCredential(input: z.output<typeof deleteInput>): Promise<{ id: string }> {
	const actor = await authorize("manage_connectors", { type: "connector" });
	const deleted = await deleteStoredCredential(actor.orgId, input.id);
	if (!deleted) throw new ActionRefusal("not-found", "That bot credential no longer exists.");
	return { id: input.id };
}
