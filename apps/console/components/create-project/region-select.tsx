"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { useTranslations } from "next-intl";
import {
	type CloudProviderSlug,
	REGION_LABELS,
} from "@/lib/cloud-providers";
import { groupRegions } from "@/lib/cloud-providers/region-groups";
import { creatableRegions } from "@/lib/projects/region-problem";
import {
	Select,
	SelectContent,
	SelectGroup,
	SelectItem,
	SelectLabel,
	SelectTrigger,
	SelectValue,
} from "@repo/ui/select";

interface RegionSelectProps {
	provider: CloudProviderSlug;
	value: string;
	onChange: (region: string) => void;
	disabled?: boolean;
	/** Regions the chosen account cannot use: shown, disabled, and said so — never offered. */
	unavailable?: readonly string[];
}

/**
 * A grouped region picker for the chosen cloud — reads the generated `REGION_LABELS` catalog and
 * groups codes geographically via {@link groupRegions}. The create front door feeds the selection
 * into `CreateProjectInput.project.region`.
 */
export function RegionSelect({
	provider,
	value,
	onChange,
	disabled,
	unavailable = [],
}: RegionSelectProps) {
	const t = useTranslations("projects.create.fields");
	const blocked = new Set(unavailable);
	// Only the regions a project on this cloud can be created in (lib/projects/region-problem.ts): a
	// catalog region the project template cannot plan is not offered.
	const creatable = creatableRegions(provider);
	const groups = groupRegions(
		Object.keys(REGION_LABELS[provider] ?? {}).filter((code) => creatable === null || creatable.includes(code)),
		provider,
	);

	return (
		<Select value={value} onValueChange={onChange} disabled={disabled}>
			<SelectTrigger className="w-full max-w-[280px]" aria-label={t("region")}>
				<SelectValue placeholder={t("selectRegion")} />
			</SelectTrigger>
			<SelectContent>
				{groups.map((g) => (
					<SelectGroup key={g.group}>
						<SelectLabel>{g.group}</SelectLabel>
						{g.regions.map((r) => (
							<SelectItem key={r.value} value={r.value} disabled={blocked.has(r.value)}>
								<span className="flex items-center gap-2">
									{r.label}
									<span className="font-mono text-ui-xs text-muted-foreground">
										{r.value}
									</span>
									{blocked.has(r.value) ? (
										<span className="text-ui-xs text-muted-foreground">{t("regionUnavailable")}</span>
									) : null}
								</span>
							</SelectItem>
						))}
					</SelectGroup>
				))}
			</SelectContent>
		</Select>
	);
}
