"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Which draft this tab last sent to the change pull request (GIT-G7b, #6937).
//
// The bar offers "Update pull request" only when the draft moved since it was sent; with nothing new
// it offers "View on GitHub". The server cannot answer that cheaply — the staged rows are written only
// when the board sends them — so the tab remembers the draft's revision (`draftRevision`) at the last
// successful send, in sessionStorage beside the draft itself (`draft-persist.ts`), one slot per
// project:environment. A slot that cannot be read (a private window, cleared storage) reads as
// "unknown", and unknown counts as moved: offering an update that changes nothing is harmless, because
// the same staged state on the same synced commit is rendered once (lib/git/change-pr/change-pr.ts).

import { useCallback, useState } from "react";

/** Prefix of every slot; the scope is appended. */
const PREFIX = "git-change-sent";

/** The storage key of one project:environment. */
export function sentRevisionKey(projectId: string, environmentId: string | null): string {
	return `${PREFIX}:${projectId}:${environmentId ?? "default"}`;
}

/** The revision stored under `key`, or null when none is (or storage cannot be read). */
function readSlot(key: string): string | null {
	try {
		return window.sessionStorage.getItem(key);
	} catch {
		return null;
	}
}

/** Stores `revision` under `key`; a storage that refuses it leaves the answer "unknown". */
function writeSlot(key: string, revision: string): void {
	try {
		window.sessionStorage.setItem(key, revision);
	} catch {
		// Unknown counts as moved; see the header.
	}
}

/**
 * The revision last sent for `projectId`/`environmentId` (null when unknown), and the function that
 * records a new one after a successful send.
 */
export function useSentRevision(
	projectId: string,
	environmentId: string | null,
): { sent: string | null; record: (revision: string) => void } {
	const key = sentRevisionKey(projectId, environmentId);
	const [state, setState] = useState(() => ({ key, sent: readSlot(key) }));
	// The scope changed (another environment): read its slot.
	const current = state.key === key ? state : { key, sent: readSlot(key) };
	if (current !== state) setState(current);
	const record = useCallback(
		(revision: string) => {
			writeSlot(key, revision);
			setState({ key, sent: revision });
		},
		[key],
	);
	return { sent: current.sent, record };
}
