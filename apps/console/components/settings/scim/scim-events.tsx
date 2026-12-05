"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// A connection's Events tab (EDN-E7-UI, #8652; design board 10): its changes and its credentials',
// newest first, from `rpc.scim.events`. The read answers at most SCIM_EVENT_CAP (100) and does not
// page — a `bounded` list decision (apps/console/list-standard/scim.json, Q4). Who did it is the
// actor's name, resolved on the server (Q5); someone since deleted is "A former member". What the
// identity provider did to members is not here: it is in Settings › Activity.

import { formatDate } from "@repo/format";
import { useQuery } from "@tanstack/react-query";
import type { ColumnDef } from "@tanstack/react-table";
import { DataTable } from "@/components/data-table";
import type { ScimConnectionEventRow } from "@/lib/rpc/procedures/scim";
import { orpc } from "@/lib/rpc/client";
import { retryUnlessRefused } from "@/lib/rpc/refusal";
import { SCIM_EVENT_CAP } from "@/lib/validations/scim";
import { eventLabel, FORMER_MEMBER, shortId } from "./scim-copy";

/** One event as the table holds it. */
type EventRow = ScimConnectionEventRow & { id: string };

/** The events table's columns. */
const columns: ColumnDef<EventRow>[] = [
	{
		id: "when",
		header: "When",
		accessorFn: (row) => row.createdAt,
		cell: ({ row }) => <span className="whitespace-nowrap">{formatDate(row.original.createdAt, "datetime")}</span>,
	},
	{
		id: "what",
		header: "What happened",
		accessorFn: (row) => eventLabel(row.type),
	},
	{
		id: "by",
		header: "By",
		accessorFn: (row) => row.actorName ?? FORMER_MEMBER,
	},
	{
		id: "credential",
		header: "Credential",
		accessorFn: (row) => row.credentialId ?? "",
		cell: ({ row }) =>
			row.original.credentialId ? (
				<span className="font-mono text-ui-sm" title={row.original.credentialId}>
					{shortId(row.original.credentialId)}
				</span>
			) : (
				<span className="text-text-tertiary">—</span>
			),
	},
];

/** The Events tab of one connection. */
export function ScimEvents({ connectionId, enabled }: { connectionId: string; enabled: boolean }) {
	const query = useQuery({
		...orpc.scim.events.queryOptions({ input: { connectionId }, retry: retryUnlessRefused }),
		enabled,
	});
	const rows: EventRow[] = (query.data ?? []).map((event) => ({ ...event, id: String(event.sequence) }));
	return (
		<div className="grid gap-3" data-slot="scim-events">
			<p className="text-ui-sm text-text-secondary">
				Changes to this connection and its credentials, newest first. What the identity provider did to members is in
				Settings › Activity.
			</p>
			<DataTable columns={columns} data={rows} query={query} skeletonRows={5} emptyMessage="No events yet." />
			{rows.length >= SCIM_EVENT_CAP ? (
				<p className="text-ui-sm text-text-tertiary">Shows the newest {SCIM_EVENT_CAP}. Older events stay in Activity.</p>
			) : null}
		</div>
	);
}
