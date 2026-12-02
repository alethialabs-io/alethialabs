// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// WHETHER THE STACK CHANGED, between two inferences of one source repository (GIT-G12).
//
// An inference is a model's answer, so most of it moves between two runs on the same code: the
// confidence, the rationale, the suggested resource name, the size hint. None of that is a change to
// the application. What is one is a NEED appearing or going away — a database, a cache, a queue — and
// its engine family. The signature is therefore the sorted set of `<kind>:<engine>`, and only that.
//
// Only ADDED needs are proposed (rescan.ts). A need that went away is not proposed as a removal: the
// sync never removes a component a file stops declaring (decision D5), and a scan that stopped seeing
// a database is far weaker evidence than one that started.

import type { InferredNeed, InferredStack } from "@/lib/scanner/schema";

/** One need's identity across inferences: its kind and engine family, lower-cased. */
export function needKey(need: Pick<InferredNeed, "kind" | "engine">): string {
	return `${need.kind}:${(need.engine ?? "").trim().toLowerCase()}`;
}

/** The signature of a stack: its needs' identities, sorted and without repeats. */
export function stackSignature(stack: Pick<InferredStack, "needs">): string[] {
	return [...new Set(stack.needs.map(needKey))].sort();
}

/** The needs of `next` whose identity `previous` (a signature) does not hold, in `next`'s order. */
export function addedNeeds(previous: readonly string[], next: Pick<InferredStack, "needs">): InferredNeed[] {
	const had = new Set(previous);
	const seen = new Set<string>();
	const out: InferredNeed[] = [];
	for (const need of next.needs) {
		const key = needKey(need);
		if (had.has(key) || seen.has(key)) continue;
		seen.add(key);
		out.push(need);
	}
	return out;
}

/** True when two signatures name different sets of needs. */
export function signaturesDiffer(a: readonly string[], b: readonly string[]): boolean {
	if (a.length !== b.length) return true;
	return a.some((key, i) => key !== b[i]);
}
