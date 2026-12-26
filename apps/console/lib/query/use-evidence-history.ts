"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// One environment's history reads for the Evidence page (S7 + S8): its earlier applies, keyset-walked
// like every list, and its recent drift checks for the tick strip.

import { useQuery } from "@tanstack/react-query";
import type { EvidenceApplyRow } from "@/lib/queries/evidence-history";
import { type KeysetList, useKeysetList } from "@/lib/query/use-keyset-list";
import { orpc } from "@/lib/rpc/client";

/** The keyset walk over `environmentId`'s earlier applies, newest first; idle until `enabled`. */
export function useEvidenceHistory(environmentId: string, enabled: boolean): KeysetList<EvidenceApplyRow, null> {
	return useKeysetList(orpc.evidence.history, { environmentId }, { enabled });
}

/** `environmentId`'s recent drift checks, oldest first; idle until `enabled`. */
export function useEvidenceDriftChecks(environmentId: string, enabled: boolean) {
	return useQuery({ ...orpc.evidence.driftChecks.queryOptions({ input: { environmentId } }), enabled });
}
