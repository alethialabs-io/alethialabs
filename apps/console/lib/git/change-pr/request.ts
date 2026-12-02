// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// A CHANGE PULL REQUEST ASKED FOR FROM OUTSIDE THE BOARD (#8481): the CLI route behind
// `alethia changes open-pr` and the MCP tool `open_change_pull_request`. Both call this, and this
// calls the board's writer, `startChangePullRequest` — so the CLI, an agent and the board render the
// same staged rows into the same pull request, with the same refusals.
//
// What it adds to the writer's answer is what a caller outside the console needs to act on it: when
// the same staged state already opened its pull request, that pull request; and, for a refusal, the
// sentence and next step (refusal-message.ts).
//
// The CALLER authorizes: both surfaces hand in an actor the PDP allowed `edit` on the project.

import type { Actor } from "@/lib/authz/types";
import {
	type ChangeOrigin,
	type ChangePullRequestState,
	type ChangeStart,
	defaultStartDeps,
	readChangePullRequestState,
	startChangePullRequest,
} from "./change-pr";
import type { ChangeConflictStatus, ChangePullRequestRefusal } from "./outcome";
import { changeRefusalText } from "./refusal-message";

/** The pull request a change already opened. */
export interface OpenedChangePullRequest {
	number: number;
	url: string;
	conflict: ChangeConflictStatus;
}

/** What {@link requestChangePullRequest} came to. */
export type ChangePullRequestRequest =
	| {
			ok: true;
			jobId: string;
			branch: string;
			/** True when this call queued the render; false when it answered with an earlier one. */
			created: boolean;
			/** `rendering` while the render runs; `opened` when it has opened its pull request. */
			state: "rendering" | "opened";
			pullRequest: OpenedChangePullRequest | null;
	  }
	| {
			ok: false;
			reason: ChangePullRequestRefusal;
			kinds: string[];
			message: string;
			hint: string | null;
	  };

/** The collaborators of {@link requestChangePullRequest}, replaceable in tests. */
export interface ChangeRequestDeps {
	start: (actor: Actor, projectId: string, origin: ChangeOrigin) => Promise<ChangeStart>;
	readState: (actor: Actor, projectId: string) => Promise<ChangePullRequestState>;
}

/** The default collaborators: the board's writer and its state read. */
export const defaultChangeRequestDeps: ChangeRequestDeps = {
	start: (actor, projectId, origin) =>
		startChangePullRequest(actor, projectId, Date.now(), defaultStartDeps, "change", origin),
	readState: readChangePullRequestState,
};

/**
 * Starts (or answers with the existing) change pull request of `projectId` as `actor`, whom the caller
 * has authorized for `edit`, recording which surface asked in `origin`. A refusal carries its sentence
 * and next step.
 */
export async function requestChangePullRequest(
	actor: Actor,
	projectId: string,
	origin: ChangeOrigin,
	deps: ChangeRequestDeps = defaultChangeRequestDeps,
): Promise<ChangePullRequestRequest> {
	const started = await deps.start(actor, projectId, origin);
	if (!started.ok) {
		const kinds = started.kinds ?? [];
		const text = changeRefusalText(started.reason, kinds);
		return { ok: false, reason: started.reason, kinds, message: text.message, hint: text.hint };
	}
	const { jobId, branch, created } = started;
	// A new render has opened nothing yet. An answered earlier one may have: the state names it when
	// the latest change render IS that job and it opened.
	if (!created) {
		const state = await deps.readState(actor, projectId);
		if (state.phase === "done" && state.jobId === jobId && state.status === "opened") {
			const pullRequest = { number: state.number, url: state.url, conflict: state.conflict };
			return { ok: true, jobId, branch, created, state: "opened", pullRequest };
		}
	}
	return { ok: true, jobId, branch, created, state: "rendering", pullRequest: null };
}
