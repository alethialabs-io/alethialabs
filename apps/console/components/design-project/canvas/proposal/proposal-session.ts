// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Which proposed changes THIS browser tab accepted into its draft (GIT-A3, #6874).
//
// Undo, Redo and Discard act on the draft and know nothing of the proposal; the proposal row knows
// nothing of the draft. A change this tab accepted and whose component has since left its draft was
// undone or discarded here, so its decision goes back to undecided; one that comes back (a redo) is
// accepted again. That inference is only sound for changes accepted in this tab: another tab's
// acceptance, or one from before a reload, says nothing about THIS draft. So the set is per tab, in
// memory, and forgets on reload — by design, not by omission.

const accepted = new Set<string>();

/** The set's key for a change of a proposal. */
function keyOf(proposalId: string, changeKey: string): string {
	return `${proposalId}\u0000${changeKey}`;
}

/** Records that this tab accepted `changeKey` of `proposalId` into its draft. */
export function rememberAccepted(proposalId: string, changeKey: string): void {
	accepted.add(keyOf(proposalId, changeKey));
}

/** Whether this tab accepted `changeKey` of `proposalId` into its draft. */
export function acceptedHere(proposalId: string, changeKey: string): boolean {
	return accepted.has(keyOf(proposalId, changeKey));
}

/** Forgets everything this tab accepted (a test's reset). */
export function forgetAccepted(): void {
	accepted.clear();
}
