// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// How an access tool is served (EDN-P0, #8649): the dependencies every access handler is built over,
// and `servedAccessChange`, the one way an access write is answered. A feature module serves its reads
// with the ordinary `served` (lib/ai/mcp/served.ts) and its writes with `servedAccessChange`, so no
// access write can reach a server action that changes a setting: the only thing it can do is hand a
// change request to `deps.requestChange`, which records one for a person to approve.

import "server-only";
import { z } from "zod";
import type { Actor } from "@/lib/authz/types";
import { type HandledTool, served } from "@/lib/ai/mcp/served";
import {
	type AccessChangeRequestResult,
	type AccessFeature,
	accessChangeKey,
	accessChangeReason,
	type accessChangeRequestOutput,
} from "./contract";

/** A JSON value: what a recorded change may hold. */
export type JsonValue = z.output<ReturnType<typeof z.json>>;

/** A change an agent asks a person to approve. */
export interface AccessChangeRequest {
	feature: AccessFeature;
	/** The tool that asked, e.g. `request_sso_policy_change`. */
	tool: string;
	/** The change in one sentence, as the approval page shows it. */
	summary: string;
	/** The change itself: what the console makes once a person approves. Never a secret. */
	change: JsonValue;
	/** The requester's note, shown to the approver as untrusted text. */
	reason: string | null;
	/** The caller's key, prefixed so it never collides with a key from another surface. */
	idempotencyKey: string;
}

/** A recorded change request, as the store answers it. */
export interface AccessChangeView {
	id: string;
	status: AccessChangeRequestResult["status"];
	digest_prefix: string;
	expires_at: string;
	/** The console path a person opens to decide it. */
	approve_path: string;
	/**
	 * The recorded change in one sentence. For a repeated key this is the FIRST request's summary, so
	 * the agent is told what is actually waiting, not what it asked for the second time.
	 */
	summary: string;
}

/** Everything the access handlers reach outside themselves, so tests can stand each one in. */
export interface AccessHandlerDeps {
	/**
	 * Records `request` for a person to approve, or returns the request the same key recorded.
	 * `appOrigin` is the console's origin, for the link the people who decide are sent.
	 */
	requestChange(actor: Actor, request: AccessChangeRequest, appOrigin: string): Promise<AccessChangeView>;
}

/** The prefix that keeps an MCP change-request key apart from keys of other surfaces. */
const MCP_ACCESS_KEY_PREFIX = "mcp:access:";

/** The schemas of an access write: a change-request input and the change-request output. */
interface AccessChangeContract<I extends z.ZodObject> {
	scope: "apply";
	inputSchema: I;
	outputSchema: typeof accessChangeRequestOutput;
}

/** The fields every change-request input carries, whatever the feature adds to them. */
const changeRequestFields = z.object({ reason: accessChangeReason, idempotency_key: accessChangeKey });

/** What a feature says about one change: the sentence the approver reads and the change itself. */
export interface DescribedChange {
	summary: string;
	change: JsonValue;
}

/**
 * Serves an access write. `describe` turns the validated input into the change a person is asked to
 * approve; the handler records it through `deps.requestChange` and answers with the request. Nothing
 * else runs: the change is made in the console, by the person who approves it.
 */
export function servedAccessChange<I extends z.ZodObject>(
	feature: AccessFeature,
	tool: string,
	contract: AccessChangeContract<I>,
	deps: AccessHandlerDeps,
	describe: (input: z.output<I>) => DescribedChange,
): HandledTool {
	return served(contract, async (input, ctx) => {
		const { summary, change } = describe(input);
		// The contract's input is built by accessChangeInput, so these two fields are always there;
		// reading them through their own schema keeps that a checked fact rather than an assumption.
		const fields = changeRequestFields.parse(input);
		const view = await deps.requestChange(
			ctx.actor,
			{
				feature,
				tool,
				summary,
				change,
				reason: fields.reason ?? null,
				idempotencyKey: `${MCP_ACCESS_KEY_PREFIX}${fields.idempotency_key}`,
			},
			ctx.appOrigin,
		);
		return {
			approval_id: view.id,
			status: view.status,
			approve_url: new URL(view.approve_path, ctx.appOrigin).toString(),
			digest_prefix: view.digest_prefix,
			summary: view.summary,
			expires_at: view.expires_at,
		};
	});
}
