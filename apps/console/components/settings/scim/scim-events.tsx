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
import { useLocale, useTranslations } from "next-intl";
import { useMemo } from "react";
import { DataTable } from "@/components/data-table";
import type { ScimConnectionEventRow } from "@/lib/rpc/procedures/scim";
import { orpc } from "@/lib/rpc/client";
import { retryUnlessRefused } from "@/lib/rpc/refusal";
import { SCIM_EVENT_CAP } from "@/lib/validations/scim";
import { dateLocaleFor, type Locale } from "@/i18n/locales";
import { eventLabel, formerMember, shortId } from "./scim-copy";

/** One event as the table holds it. */
type EventRow = ScimConnectionEventRow & { id: string };

/** The events table's column headers. */
interface EventHeaders {
	when: string;
	what: string;
	by: string;
	credential: string;
}

/** The events table's columns, in the interface language. */
function useEventColumns(): ColumnDef<EventRow>[] {
	const t = useTranslations("access.scim.events");
	const locale = useLocale();
	return useMemo(
		() => eventColumns({ when: t("when"), what: t("what"), by: t("by"), credential: t("credential") }, locale),
		[t, locale],
	);
}

/** The events table's columns, with `headers` and dates, events and names in `locale`. */
function eventColumns(headers: EventHeaders, locale: Locale): ColumnDef<EventRow>[] {
	const dateLocale = dateLocaleFor(locale);
	return [
		{
			id: "when",
			header: headers.when,
			accessorFn: (row) => row.createdAt,
			cell: ({ row }) => (
				<span className="whitespace-nowrap">{formatDate(row.original.createdAt, "datetime", undefined, dateLocale)}</span>
			),
		},
		{
			id: "what",
			header: headers.what,
			accessorFn: (row) => eventLabel(row.type, locale),
		},
		{
			id: "by",
			header: headers.by,
			accessorFn: (row) => row.actorName ?? formerMember(locale),
		},
		{
			id: "credential",
			header: headers.credential,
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
}

/** The Events tab of one connection. */
export function ScimEvents({ connectionId, enabled }: { connectionId: string; enabled: boolean }) {
	const query = useQuery({
		...orpc.scim.events.queryOptions({ input: { connectionId }, retry: retryUnlessRefused }),
		enabled,
	});
	const rows: EventRow[] = (query.data ?? []).map((event) => ({ ...event, id: String(event.sequence) }));
	const columns = useEventColumns();
	const t = useTranslations("access.scim.events");
	return (
		<div className="grid gap-3" data-slot="scim-events">
			<p className="text-ui-sm text-text-secondary">{t("lead")}</p>
			<DataTable columns={columns} data={rows} query={query} skeletonRows={5} emptyMessage={t("empty")} />
			{rows.length >= SCIM_EVENT_CAP ? (
				<p className="text-ui-sm text-text-tertiary">{t("capped", { cap: String(SCIM_EVENT_CAP) })}</p>
			) : null}
		</div>
	);
}
