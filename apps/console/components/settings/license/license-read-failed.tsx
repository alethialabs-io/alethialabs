"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The License page's read failed (artboard E2): a region error with Try again, as Billing's is.
// Distinct from an UNKNOWN license (A6), which is a read that succeeded and could not tell the
// state. A refusal (no `org:view`) never reaches here: the page renders the refusal instead.

import { useRouter } from "next/navigation";
import { RegionError } from "@repo/ui/region-error";
import { useLicenseCopy } from "./license-copy";

/** The failed read, with a retry that re-renders the page on the server. */
export function LicenseReadFailed() {
	const LICENSE = useLicenseCopy();
	const router = useRouter();
	return <RegionError title={LICENSE.readFailedTitle} description={LICENSE.readFailedBody} onRetry={() => router.refresh()} />;
}
