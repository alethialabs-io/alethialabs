"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// A value's usage, in a small modal (org settings design 2026-12-31, classification Δ1): which kinds of
// resource carry it and how many of each ("Environment 2, Project 1"). Read-only; the per-kind read is
// asked only while the modal is open. Resource NAMES are not shown: they live across fourteen tables
// and the read does not resolve them, so the per-kind count is the honest answer. The count in the
// description is the one the value row showed (the rail's server read), so the title line never says
// "Loading" while the breakdown arrives.

import { Button } from "@repo/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@repo/ui/dialog";
import { Skeleton } from "@repo/ui/skeleton";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import type { ValueDTO } from "@/app/server/actions/classification/dimensions";
import { orpc } from "@/lib/rpc/client";
import { useKindWords } from "./resource-kind-labels";

/** The value usage modal. Open while `value` is set. */
export function ValueDrillDialog({
	value,
	dimensionLabel,
	onClose,
}: {
	value: ValueDTO | null;
	dimensionLabel: string;
	onClose: () => void;
}) {
	const t = useTranslations("classification");
	const kinds = useKindWords();
	// The `classification.valueBreakdown` GET read (#6129), asked only while the modal is open.
	const { data, isPending, isError, refetch } = useQuery(
		orpc.classification.valueBreakdown.queryOptions({
			input: { valueId: value?.id ?? "" },
			enabled: Boolean(value),
		}),
	);
	const rows = data ?? [];

	return (
		<Dialog open={Boolean(value)} onOpenChange={(open) => !open && onClose()}>
			<DialogContent>
				{value && (
					<>
						<DialogHeader>
							<DialogTitle className="text-ui-lg font-medium leading-snug">{value.label}</DialogTitle>
							<DialogDescription className="text-ui-sm text-text-secondary">
								{t("drill.description", {
									dimension: dimensionLabel,
									resources: t("count.resources", { count: value.assignmentCount }),
								})}
							</DialogDescription>
						</DialogHeader>
						{isPending ? (
							<div aria-hidden className="grid gap-2">
								<Skeleton className="h-9 w-full" />
								<Skeleton className="h-9 w-full" />
							</div>
						) : isError ? (
							// A failed read must not read as "nothing carries this value": that would invite
							// deleting a value that may be in use. Problem ink, beside its retry.
							<div role="alert" className="flex flex-wrap items-center gap-3 text-ui-sm text-destructive">
								<span>{t("drill.error")}</span>
								<Button variant="outline" size="sm" onClick={() => void refetch()}>
									{t("drill.retry")}
								</Button>
							</div>
						) : rows.length === 0 ? (
							<p className="m-0 text-ui-sm text-text-secondary">{t("drill.none")}</p>
						) : (
							<ul aria-label={t("drill.kindsLabel", { label: value.label })} className="m-0 grid list-none p-0">
								{rows.map((r) => (
									<li
										key={r.resource_kind}
										className="flex items-center justify-between gap-4 border-b py-2 text-ui-sm last:border-b-0"
									>
										<span className="text-text-primary">{kinds.name(r.resource_kind)}</span>
										<span className="tabular-nums text-text-secondary">{r.count}</span>
									</li>
								))}
							</ul>
						)}
						<DialogFooter>
							<Button variant="outline" onClick={onClose}>
								{t("drill.close")}
							</Button>
						</DialogFooter>
					</>
				)}
			</DialogContent>
		</Dialog>
	);
}
