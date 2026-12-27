// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * A human-viewable URL for a Rekor log entry: the Sigstore search UI for the public-good log, else
 * the log's own entries API for a private one. Client-safe.
 */
export function rekorEntryUrl(logUrl: string | undefined, logIndex: number): string {
	if (!logUrl || logUrl.includes("rekor.sigstore.dev")) {
		return `https://search.sigstore.dev/?logIndex=${logIndex}`;
	}
	return `${logUrl.replace(/\/+$/, "")}/api/v1/log/entries?logIndex=${logIndex}`;
}
