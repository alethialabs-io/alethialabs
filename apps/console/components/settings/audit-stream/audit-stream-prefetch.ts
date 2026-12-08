// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import "server-only";

import type { QueryClient } from "@tanstack/react-query";
import { retryUnlessRefused } from "@/lib/rpc/refusal";
import { serverOrpc } from "@/lib/rpc/server";

/**
 * The Streaming section's prefetch (#8655, B1): the bootstrap, and — only when it says the viewer
 * may manage destinations — the destination list, under the exact keys `AuditStreamSection` asks
 * for, so the section paints with its rows. A refused or failed read is left for the browser: the
 * page dehydrates settled reads only.
 */
export async function prefetchAuditStream(queryClient: QueryClient): Promise<void> {
	const rpc = serverOrpc();
	const boot = rpc.auditStream.bootstrap.queryOptions({ input: undefined, retry: retryUnlessRefused });
	await queryClient.prefetchQuery(boot);
	if (queryClient.getQueryData(boot.queryKey)?.canManage !== true) return;
	await queryClient.prefetchQuery(
		rpc.auditStream.destinations.queryOptions({ input: undefined, retry: retryUnlessRefused }),
	);
}
