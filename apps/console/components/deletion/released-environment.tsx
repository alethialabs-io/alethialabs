"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// HOW A RELEASED ENVIRONMENT READS AFTER THE RELEASE (#6927, the "After release" artboard signed off
// on 2026-12-04). Alethia no longer manages it; its resources run in the customer's cloud. The row
// says so and when, offers the handover bundle again — the read-only state stays downloadable until
// the environment or its project is deleted (lib/deletion/state-copies.ts) — and offers nothing that
// would act on it: plan, deploy, destroy and auto-heal are refused server-side for a RELEASED status
// (lib/db/env-status.ts, lib/reconcile/auto-heal.ts).

import { formatDate } from "@repo/format";
import { downloadHandoverBundle, type HandoverDownload } from "@/app/server/actions/deletion";
import { useActionMutation } from "@/lib/actions/use-action-mutation";

/** Saves `download`'s bytes as a file in the browser. */
export function saveBundle(download: HandoverDownload): void {
	const bytes = Uint8Array.from(atob(download.base64), (c) => c.charCodeAt(0));
	const url = URL.createObjectURL(new Blob([bytes], { type: "application/gzip" }));
	const a = document.createElement("a");
	a.href = url;
	a.download = download.fileName;
	a.click();
	URL.revokeObjectURL(url);
}

/**
 * The status line under a RELEASED environment's badge: when it was released and what that means.
 * `releasedAt` is null on a row released before the column was stamped; the line then says only what
 * it means.
 */
export function releasedLine(releasedAt: string | null): string {
	const meaning = "Alethia no longer manages it";
	return releasedAt ? `Released ${formatDate(releasedAt, "date")} · ${meaning}` : meaning;
}

/**
 * Downloads a released environment's handover bundle again and saves it. The action needs
 * `project:release` (the state can hold secrets); a refusal is the action's own toast.
 */
export function useHandoverDownload(): { download: (projectId: string, environmentId: string) => void; pending: boolean } {
	const mutation = useActionMutation(downloadHandoverBundle, {
		outcome: { on: "screen" },
		invalidates: [],
		onSuccess: (data) => saveBundle(data),
	});
	return {
		download: (projectId, environmentId) => mutation.submit({ projectId, environmentId }),
		pending: mutation.isPending,
	};
}
