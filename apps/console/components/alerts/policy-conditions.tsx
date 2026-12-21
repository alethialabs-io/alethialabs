"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The policy "conditions" (the enforced `match`): a severity threshold plus optional
// scope filters (projects / job types / resource types / actions). Each filter only
// narrows — empty means "all". Shared by the policy create sheet and the inline editor.

import { Boxes, ListChecks, Workflow } from "lucide-react";
import { useTranslations } from "next-intl";
import type { ConditionOptions } from "@/lib/rpc/procedures/alerts";
import { FieldHelp } from "@/components/alerts/field-help";
import {
	MIN_SEV_OPTIONS,
	type MinSeverity,
	toMinSeverity,
} from "@/components/alerts/policy-shared";
import { FacetFilter } from "@repo/ui/facet-filter";
import { Label } from "@repo/ui/label";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@repo/ui/select";

/** Editable conditions value (mirrors AlertRuleMatch with a "any" sentinel for severity). */
export interface ConditionsValue {
	min_severity: MinSeverity;
	project_ids: string[];
	job_types: string[];
	resource_types: string[];
	actions: string[];
}

interface PolicyConditionsProps {
	value: ConditionsValue;
	onChange: (next: ConditionsValue) => void;
	options: ConditionOptions;
	editable: boolean;
}

/** Severity threshold + scope filters. */
export function PolicyConditions({
	value,
	onChange,
	options,
	editable,
}: PolicyConditionsProps) {
	const t = useTranslations("alerts.conditions");
	const patch = (p: Partial<ConditionsValue>) => onChange({ ...value, ...p });
	const opts = (xs: string[]) => xs.map((x) => ({ value: x, label: x }));

	if (!editable) {
		const parts: string[] = [];
		const sevOption = MIN_SEV_OPTIONS.find((o) => o.value === value.min_severity);
		if (value.min_severity !== "any" && sevOption) parts.push(t(sevOption.label));
		if (value.project_ids.length) parts.push(t("projectCount", { count: value.project_ids.length }));
		if (value.job_types.length) parts.push(t("jobTypeCount", { count: value.job_types.length }));
		if (value.resource_types.length)
			parts.push(t("resourceTypeCount", { count: value.resource_types.length }));
		if (value.actions.length) parts.push(t("actionCount", { count: value.actions.length }));
		return (
			<p className="text-muted-foreground text-xs">
				{parts.length ? parts.join(" · ") : t("everyEvent")}
			</p>
		);
	}

	return (
		<div className="space-y-4">
			<div className="space-y-2">
				<div className="flex items-center gap-1.5">
					<Label>{t("minSeverity")}</Label>
					<FieldHelp title={t("minSeverity")}>{t("minSeverityHelp")}</FieldHelp>
				</div>
				<Select
					value={value.min_severity}
					onValueChange={(val) => patch({ min_severity: toMinSeverity(val) })}
				>
					<SelectTrigger className="w-full">
						<SelectValue />
					</SelectTrigger>
					<SelectContent>
						{MIN_SEV_OPTIONS.map((o) => (
							<SelectItem key={o.value} value={o.value}>
								{t(o.label)}
							</SelectItem>
						))}
					</SelectContent>
				</Select>
			</div>

			<div className="space-y-2">
				<div className="flex items-center gap-1.5">
					<Label>{t("scope")}</Label>
					<FieldHelp title={t("scopeFilters")}>{t("scopeHelp")}</FieldHelp>
				</div>
				<div className="flex flex-wrap gap-2">
					<FacetFilter
						label={t("projects")}
						icon={Boxes}
						options={options.projects}
						value={value.project_ids}
						onChange={(v) => patch({ project_ids: v })}
						searchPlaceholder={t("searchProjects")}
						emptyText={t("noProjects")}
					/>
					<FacetFilter
						label={t("jobTypes")}
						icon={Workflow}
						options={opts(options.jobTypes)}
						value={value.job_types}
						onChange={(v) => patch({ job_types: v })}
						searchPlaceholder={t("searchJobTypes")}
					/>
					<FacetFilter
						label={t("resourceTypes")}
						icon={Boxes}
						options={opts(options.resourceTypes)}
						value={value.resource_types}
						onChange={(v) => patch({ resource_types: v })}
						searchPlaceholder={t("searchResourceTypes")}
					/>
					<FacetFilter
						label={t("actions")}
						icon={ListChecks}
						options={opts(options.actions)}
						value={value.actions}
						onChange={(v) => patch({ actions: v })}
						searchPlaceholder={t("searchActions")}
					/>
				</div>
			</div>
		</div>
	);
}
