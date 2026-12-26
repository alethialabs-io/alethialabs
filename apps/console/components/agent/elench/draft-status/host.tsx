"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The draft status that is not tied to a mounted composer (ADR 0001 §7.4, §7.5, D25). Mounted once
// per tab by the drafts root, whether or not the Elench surface is open, because a key can become
// unsaved while nobody is looking at it:
//
// - G19: a toast each time a key ENTERS an unsaved, held or blocked state, naming the conversation.
//   The reducer raises one notice per entry; this shows it and acknowledges it by id, so a notice is
//   never shown twice and one not yet shown is never dropped. The footer states the state for as
//   long as it lasts; a conversation that was deleted elsewhere is toasted too (D19), since its box
//   may never be on screen again.
// - `beforeunload` asks before a close when a key is unsaved for a longer reason than the debounce
//   (§7.5, Q4: held, blocked, or retrying with a cache that refused it).
// - the tab's store is registered for the account menu's sign-out confirm (D25);
// - the moment each key is acknowledged after a save is recorded for the footer's "Saved" (§7.4).

import { useEffect } from "react";
import { notify } from "@repo/ui/notify";
import { keyId } from "@/lib/stores/elench-drafts/reducer-drafting";
import type { DraftNoticeItem, DraftsStoreHandle, DraftsView } from "@/lib/stores/elench-drafts/store";
import type { DraftEntry } from "@/lib/stores/elench-drafts/types";
import { asksBeforeUnload, conversationName, COPY, footerOf, heldOtherOrgText, isAcknowledged } from "./copy";
import { registerDraftsStore, setJustSaved } from "./registry";
import { useDraftText } from "./use-draft-text";

/** What a toast for `notice` says, or null when the notice is not the host's to show. */
function toastText(view: DraftsView, notice: DraftNoticeItem): string | null {
	const entry = view.drafts.entries[keyId(notice.key)];
	switch (notice.notice) {
		case "unsaved":
			return view.uncached[keyId(notice.key)] === true ? COPY.retryingUncached : COPY.retrying;
		case "held-other-org":
			return heldOtherOrgText(null);
		case "credential":
			return COPY.credential;
		case "blocked": {
			const footer =
				entry === undefined
					? null
					: footerOf(entry, { uncached: false, keptInTab: false, orgName: null, pathname: "/" });
			return footer?.text ?? COPY.error;
		}
		case "deleted-unsent-removed":
			return COPY.deletedUnsentRemoved;
		default:
			return null;
	}
}

/** The toast subject of one draft key: one message per conversation, replaced by its next notice. */
function draftSubject(id: string): string {
	return `elench-draft:${id}`;
}

/**
 * Shows the host's notices as toasts, in the interface language (`say`), and acknowledges them. A
 * draft that is not saved is a problem, which stays until the key saves (`newlySaved` dismisses it)
 * or the person closes it; a conversation deleted elsewhere is said once and goes (SPEC §2 rows 3, 7).
 */
function toastNotices(store: DraftsStoreHandle, view: DraftsView, say: (english: string) => string): void {
	const shown: number[] = [];
	for (const n of view.notices) {
		const text = toastText(view, n);
		if (text === null) continue;
		shown.push(n.id);
		const id = keyId(n.key);
		const sentence = `${say(conversationName(view.drafts.entries[id]))} — ${say(text)}`;
		if (n.notice === "deleted-unsent-removed") notify.done(sentence, { subject: draftSubject(id) });
		else notify.problem(sentence, { subject: draftSubject(id) });
	}
	if (shown.length > 0) store.ackNotices(shown);
}

/** True while a key's save is on the wire, or the key is retrying, held or blocked. */
function savePending(entry: DraftEntry | undefined): boolean {
	return entry !== undefined && (entry.inflight !== null || entry.save !== "idle");
}

/** How long the footer says "Saved" after an acknowledgement (§7.4). */
const SAVED_SHOWN_MS = 2_000;

/** The keys that went from a pending save to acknowledged between `before` and `view`. */
function newlySaved(before: DraftsView, view: DraftsView): string[] {
	return Object.entries(view.drafts.entries)
		.filter(([id, entry]) => isAcknowledged(entry) && savePending(before.drafts.entries[id]))
		.map(([id]) => id);
}

/** The tab-wide half of the draft status; renders nothing. */
export function DraftStatusHost({ store }: { store: DraftsStoreHandle }): null {
	useEffect(() => registerDraftsStore(store), [store]);
	const say = useDraftText();

	useEffect(() => {
		const timers = new Map<string, ReturnType<typeof setTimeout>>();
		toastNotices(store, store.view.getState(), say);
		const unsubscribe = store.view.subscribe((view, before) => {
			for (const id of newlySaved(before, view)) {
				// Saved now: the problem that said it was not is no longer true.
				notify.dismiss(draftSubject(id));
				clearTimeout(timers.get(id));
				setJustSaved(id, true);
				timers.set(
					id,
					setTimeout(() => {
						timers.delete(id);
						setJustSaved(id, false);
					}, SAVED_SHOWN_MS),
				);
			}
			toastNotices(store, view, say);
		});
		return () => {
			unsubscribe();
			for (const [id, t] of timers) {
				clearTimeout(t);
				setJustSaved(id, false);
			}
		};
	}, [store, say]);

	useEffect(() => {
		/** Asks the browser to confirm the close while words would be lost (§7.5). */
		const onBeforeUnload = (e: BeforeUnloadEvent): void => {
			if (!asksBeforeUnload(store.view.getState())) return;
			e.preventDefault();
			// Older browsers read the prompt from here; every current one shows its own words.
			e.returnValue = "";
		};
		window.addEventListener("beforeunload", onBeforeUnload);
		return () => window.removeEventListener("beforeunload", onBeforeUnload);
	}, [store]);

	return null;
}
