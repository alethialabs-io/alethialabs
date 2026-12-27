"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { createContext, useContext } from "react";

/**
 * The words the shared primitives write themselves — a dialog's hidden "Close", a failed region's
 * "Try again", a copy button's name — as opposed to the words a screen hands them.
 *
 * `@repo/ui` takes no i18n dependency. An app that speaks another language mounts one
 * `UiWordsProvider` near its root with these words in that language; every primitive below it
 * reads its defaults from there. A prop a screen passes still wins over the provider, and with no
 * provider at all (the marketing site, a unit test) every primitive says exactly the English it
 * always said.
 */
export interface UiWords {
	/** A dialog's or sheet's close button. */
	close: string;
	/** A collapsed breadcrumb's "more" marker. */
	more: string;
	/** The retry button of a failed region. */
	tryAgain: string;
	/** A failed region's default title. */
	regionErrorTitle: string;
	/** A failed region's default description. */
	regionErrorDescription: string;
	/** A copy button's name. */
	copy: string;
	/** What a copy control says when the copy did not happen. */
	copyFailed: string;
	/** A command dialog's default title. */
	commandTitle: string;
	/** A command dialog's default description. */
	commandDescription: string;
	/** A facet filter's empty list. */
	noMatches: string;
	/** A facet filter's search placeholder. */
	searchPlaceholder: string;
	/** Read after a selected facet option. */
	selected: string;
	/** The funnel filter's trigger name. */
	filterAndSort: string;
	/** The funnel filter's three section labels. */
	filterBy: string;
	groupBy: string;
	sortBy: string;
	/** A field help popover's docs link. */
	learnMore: string;
	/** The toast stack's accessible name. "Messages", never "Notifications": that is the bell. */
	messages: string;
	/** Shown once per session in the first toast: how the keyboard reaches the stack. */
	messagesHint: string;
	/** A toast's Undo button. Must differ from the word for Cancel (SPEC §4). */
	undo: string;
	/** A failed action's Retry button. */
	retry: string;
	/** An unconfirmed action's Check button: re-read what the server holds. */
	check: string;
	/** A toast's View button: open the place the result can be seen. */
	view: string;
	/** Raised when an Undo's server reversal did not take. */
	undoFailed: string;
	/** Before a support reference: "Reference R-7F3K9Q". */
	referenceLabel: string;
	/** After a support reference. */
	referenceHelp: string;
	/** An inline status while a save runs. */
	saving: string;
	/** An inline status once a save has landed. */
	saved: string;
	/** A notice's or banner's dismiss button. */
	dismiss: string;
}

/** The primitives' own English — the default, and what they said before the provider existed. */
export const ENGLISH_UI_WORDS: UiWords = {
	close: "Close",
	more: "More",
	tryAgain: "Try again",
	regionErrorTitle: "Couldn't load this",
	regionErrorDescription: "Couldn't load this part of the page.",
	copy: "Copy to clipboard",
	copyFailed: "Couldn't copy. Select the text and copy it yourself.",
	commandTitle: "Command Palette",
	commandDescription: "Search for a command to run...",
	noMatches: "No matches.",
	searchPlaceholder: "Search…",
	selected: "selected",
	filterAndSort: "Filter & sort",
	filterBy: "Filter by",
	groupBy: "Group by",
	sortBy: "Sort by",
	learnMore: "Learn more",
	messages: "Messages",
	messagesHint: "Alt+T moves to these messages",
	undo: "Undo",
	retry: "Retry",
	check: "Check",
	view: "View",
	undoFailed: "Couldn't undo that. Make the change again from the page.",
	referenceLabel: "Reference",
	referenceHelp: "send it to support if this happens again",
	saving: "Saving…",
	saved: "Saved",
	dismiss: "Dismiss",
};

const UiWordsContext = createContext<UiWords>(ENGLISH_UI_WORDS);

/** Supplies the primitives' own words, in the app's interface language, to everything below it. */
export function UiWordsProvider({ words, children }: { words: UiWords; children: React.ReactNode }) {
	return <UiWordsContext.Provider value={words}>{children}</UiWordsContext.Provider>;
}

/** The primitives' own words: the nearest provider's, else English. */
export function useUiWords(): UiWords {
	return useContext(UiWordsContext);
}
