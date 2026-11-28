// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The refusal of the per-account daily ceiling on organization creates (#8080), kept apart from the
// limiter (./org-create-limit.ts, which reaches the database) so a client component can read it.
//
// The sentence avoids the words the create forms read as a slug collision (`slug`, `unique`, `exist`,
// `taken` — components/org/create-org-sheet.tsx and components/gifts/redeem/redeem-model.ts), so it
// is never shown under the slug field as "That slug is taken".

/** The machine-readable code of the refusal. */
export const ORG_CREATE_LIMIT_CODE = "ORG_CREATE_LIMIT_REACHED";

/** What the person is told: what happened, when they can try again, and that nothing else changed. */
export const ORG_CREATE_LIMIT_MESSAGE =
	"You've reached today's limit for creating organizations on one account. You can create another after 00:00 UTC. The organizations you already have are not affected.";
