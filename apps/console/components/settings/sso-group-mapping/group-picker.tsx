"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE GROUP A MAPPING READS, picked from the organization's claim groups and SCIM groups. One
// select for the role-mapping and link-team dialogs, so both name a group the same way: its name,
// and its kind. The option value is `<kind>:<id>`; the mapping
// source is looked up from it, never parsed from free text.

import { useTranslations } from "next-intl";
import { SettingsSelect } from "@/components/settings/settings-ui";
import type { MappingSource } from "@/lib/validations/sso-group-mapping";

/** One group a mapping can read. */
export interface GroupOption {
	/** The select's value: `claim:<id>` or `scim:<id>`. */
	value: string;
	/** The group's name. */
	name: string;
	kind: "claim" | "scim";
	source: MappingSource;
	/** For a claim group, how many people the latest sign-ins placed in it; null for SCIM. */
	observedMembers: number | null;
}

/** The mapping source an option value names, or null when no option has it. */
export function sourceOfOption(groups: readonly GroupOption[], value: string): MappingSource | null {
	return groups.find((g) => g.value === value)?.source ?? null;
}

/** The group picker: a labelled select over `groups`, with help and an error. */
export function GroupPicker({
	label,
	groups,
	value,
	onChange,
	help,
	error,
}: {
	label: string;
	groups: readonly GroupOption[];
	value: string;
	onChange: (value: string) => void;
	help?: string;
	error?: string;
}) {
	const t = useTranslations("access.groupMapping.picker");
	return (
		<div className="grid gap-1.5">
			<span className="text-ui-xs text-text-tertiary">
				{label}
			</span>
			<SettingsSelect
				aria-label={label}
				value={value}
				onChange={onChange}
				placeholder={groups.length === 0 ? t("noGroups") : t("pick")}
				options={groups.map((g) => ({
					value: g.value,
					label: t(g.kind === "claim" ? "optionClaim" : "optionScim", { name: g.name }),
				}))}
			/>
			{error ? (
				<p role="alert" className="text-ui-xs text-destructive">
					{error}
				</p>
			) : null}
			{help ? <p className="text-ui-xs text-text-tertiary">{help}</p> : null}
		</div>
	);
}
