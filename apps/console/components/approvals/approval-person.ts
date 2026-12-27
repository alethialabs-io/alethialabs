// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// HOW AN APPROVAL NAMES A PERSON WHO MAY BE THE READER. One rule for the approvals inbox and the Jobs
// Approval tab, so the two cannot disagree about who "you" is:
//
//   - In a SENTENCE ("Requested by …", "Approved by …"), the reader is the word "you"
//     (`approvals.pane.you`, "Вас" in Bulgarian, which fits "от …").
//   - A name that stands on its OWN (a list of who can decide, a "Decided by" fact) keeps the name and
//     carries the console's `YouMark` (components/people/you-mark.tsx), the same mark the members table
//     puts on the reader's own row.
//
// The reader is matched by user id, never by name: two people can share a name.

/** Whether `userId` is the reader's. A missing id on either side is never the reader. */
export function isViewer(userId: string | null | undefined, viewerId: string | null | undefined): boolean {
	return typeof userId === "string" && userId !== "" && userId === viewerId;
}

/** A person inside a sentence: `you` for the reader, else their name, else `fallback`. */
export function personInSentence(
	person: { userId: string | null | undefined; name: string | null | undefined },
	viewerId: string | null | undefined,
	words: { you: string; fallback: string },
): string {
	if (isViewer(person.userId, viewerId)) return words.you;
	return person.name ?? words.fallback;
}
