"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// WHAT A DELETE TAKES WITH IT, stated from the person's side (org settings design 2026-12-31,
// classification Δ4). Classification is not only a label: a value can carry a promotion policy
// (`enforcement`, lib/promotions/gates.ts), and an environment carrying that value then requires manual
// approval and/or a verify pass on every promotion into it. Deleting the value, or its dimension, drops
// those assignments (the foreign keys cascade), so the gates it forced stop applying.
//
// Every figure here comes from the server's own read, never from a guess: the counts are the rail's
// `assignmentCount` / `resourceCount` (`classification.dimensionsPage`, counted under RLS in the org),
// the policies are each value's stored `enforcement`, and whether an ENVIRONMENT carries an enforcing
// value is asked of `classification.valueBreakdown` when the confirmation opens (a gate only ever acts
// on an environment). Until those reads answer the confirmation is held (`pending`); a read that fails
// keeps the gate sentence, because saying too much about a lost protection beats saying too little.
// Nothing is said about a gate a value does not force, and an environment's OWN protection rules are
// untouched by a delete, which is why the sentence says "because of it".

import { useQueries } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import type { DimensionDTO, ValueDTO } from "@/app/server/actions/classification/dimensions";
import { useFormatLocale } from "@/components/i18n/primitive-words";
import { orpc } from "@/lib/rpc/client";

/** What a delete confirmation is about. */
export type DeleteSubject = { kind: "dimension"; dimension: DimensionDTO } | { kind: "value"; value: ValueDTO } | null;

/** Which promotion gates a value forces on an environment carrying it, or null when it forces none. */
export function gateOf(value: Pick<ValueDTO, "enforcement">): "approval" | "verify" | "both" | null {
	const e = value.enforcement;
	if (!e) return null;
	if (e.require_approval && e.require_verify_pass) return "both";
	if (e.require_approval) return "approval";
	if (e.require_verify_pass) return "verify";
	return null;
}

/** The enforcing values among `values`, grouped by the gates they force, in the values' order. */
export function enforcingGroups(values: readonly ValueDTO[]): { gate: "approval" | "verify" | "both"; labels: string[] }[] {
	const groups: { gate: "approval" | "verify" | "both"; labels: string[] }[] = [];
	for (const v of values) {
		const gate = gateOf(v);
		if (!gate) continue;
		const group = groups.find((g) => g.gate === gate);
		if (group) group.labels.push(v.label);
		else groups.push({ gate, labels: [v.label] });
	}
	return groups;
}

/** The kind the promotion gates act on. */
const ENVIRONMENT_KIND = "project_environment";

/** The values a delete of `subject` removes. */
function valuesOf(subject: NonNullable<DeleteSubject>): ValueDTO[] {
	return subject.kind === "value" ? [subject.value] : subject.dimension.values;
}

/** A confirmation's description, and whether the reads it states are still loading. */
export interface DeleteDescription {
	text: string;
	pending: boolean;
}

/** The confirmation's description for `subject`: what goes, which gates stop, and that it is final. */
export function useDeleteDescription(subject: DeleteSubject): DeleteDescription {
	const t = useTranslations("classification.delete");
	const locale = useFormatLocale();
	// The enforcing values something carries: only these can be forcing a gate on an environment.
	const enforcing = subject ? valuesOf(subject).filter((v) => gateOf(v) !== null && v.assignmentCount > 0) : [];
	const breakdowns = useQueries({
		queries: enforcing.map((v) => orpc.classification.valueBreakdown.queryOptions({ input: { valueId: v.id } })),
	});
	if (!subject) return { text: "", pending: false };
	const sentences: string[] = [];
	if (subject.kind === "value") {
		const count = subject.value.assignmentCount;
		sentences.push(count === 0 ? t("valueUnused") : t("valueUsed", { count }));
	} else {
		const d = subject.dimension;
		sentences.push(
			d.resourceCount === 0
				? t("dimensionUnused", { values: d.values.length })
				: t("dimensionUsed", { values: d.values.length, resources: d.resourceCount }),
		);
	}
	const onEnvironment = enforcing.filter((_, i) => {
		const read = breakdowns[i];
		if (!read || read.isError) return true;
		return (read.data ?? []).some((row) => row.resource_kind === ENVIRONMENT_KIND && row.count > 0);
	});
	const or = new Intl.ListFormat(locale, { style: "long", type: "disjunction" });
	for (const group of enforcingGroups(onEnvironment)) {
		sentences.push(t("gates", { labels: or.format(group.labels), gate: group.gate }));
	}
	sentences.push(t("final"));
	return { text: sentences.join(" "), pending: breakdowns.some((b) => b.isPending) };
}
