// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

"use client";

import { useTranslations } from "next-intl";
import { useState } from "react";
import { useFormContext } from "react-hook-form";
import { cn } from "@repo/ui/utils";
import type { CreateProjectValues, CreateSource } from "./create-project.wizard";
import {
	SOURCE_GRID_CLASS,
	SOURCE_OPTION_CLASS,
	START_TILES,
	type StartTile,
	type TemplateSource,
	tileOf,
} from "./source-options";

/** The starting point a tile stands for when it is picked. A template keeps the last choice made. */
function sourceForTile(tile: StartTile, lastTemplate: TemplateSource): CreateSource {
	if (tile === "repo") return "import";
	if (tile === "describe") return "describe";
	if (tile === "blank") return "blank";
	return lastTemplate;
}

/**
 * "Start from": the ways to start as one native radio group (arrow keys move between them, the
 * checked one is said by the browser, not only by a border), and under the Template tile its
 * choices as a second group: the three that create the same cluster, a divider, then the
 * bring-your-own ones. The form keeps one value, `source`; the tile is derived from it.
 */
export function SourceField({ templates }: { templates: { cluster: TemplateSource[]; own: TemplateSource[] } }) {
	const { watch, setValue } = useFormContext<CreateProjectValues>();
	const source = watch("source");
	const tile = tileOf(source);
	const t = useTranslations("projects.create");
	const [lastTemplate, setLastTemplate] = useState<TemplateSource>(
		source === "import" || source === "describe" || source === "blank" ? "standard" : source,
	);

	/** Sets the starting point as a person's edit, so the draft and the dirty state follow. */
	const choose = (next: CreateSource) => {
		if (next !== "import" && next !== "describe" && next !== "blank") setLastTemplate(next);
		setValue("source", next, { shouldDirty: true, shouldValidate: true });
	};

	return (
		<div className="space-y-3">
			<fieldset>
				<legend className="sr-only">{t("fields.startFrom")}</legend>
				<div className={SOURCE_GRID_CLASS}>
					{START_TILES.map((option) => {
						const Icon = option.icon;
						const checked = tile === option.value;
						return (
							<label
								key={option.value}
								className={cn(
									SOURCE_OPTION_CLASS,
									"cursor-pointer transition-colors hover:border-ring has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring",
									checked && "border-foreground ring-1 ring-inset ring-foreground",
								)}
							>
								<input
									type="radio"
									name="create-start"
									value={option.value}
									checked={checked}
									onChange={() => choose(sourceForTile(option.value, lastTemplate))}
									className="sr-only"
									aria-label={t(`tiles.${option.value}.title`)}
									aria-describedby={`start-${option.value}-description`}
								/>
								<Icon aria-hidden="true" className="mt-1 size-4 shrink-0 text-muted-foreground" />
								<span className="min-w-0">
									<span className="block text-ui-md leading-6 font-medium text-foreground">
										{t(`tiles.${option.value}.title`)}
									</span>
									<span
										id={`start-${option.value}-description`}
										className="block text-ui-sm text-muted-foreground"
									>
										{t(`tiles.${option.value}.description`)}
									</span>
								</span>
							</label>
						);
					})}
				</div>
			</fieldset>
			{tile === "template" && source !== "import" && source !== "describe" && source !== "blank" ? (
				<fieldset>
					<legend className="sr-only">{t("fields.template")}</legend>
					<div className="flex flex-wrap items-center gap-2">
						{templates.cluster.map((value) => (
							<TemplateChoice key={value} value={value} checked={source === value} onChoose={choose} />
						))}
						{templates.own.length > 0 ? (
							<span aria-hidden="true" className="mx-1 h-5 w-px bg-border" />
						) : null}
						{templates.own.map((value) => (
							<TemplateChoice key={value} value={value} checked={source === value} onChoose={choose} />
						))}
					</div>
					<p className="mt-2 text-ui-sm text-muted-foreground">{t(`templates.${source}.line`)}</p>
				</fieldset>
			) : null}
		</div>
	);
}

/** One template choice: a native radio drawn as a chip. */
function TemplateChoice({
	value,
	checked,
	onChoose,
}: {
	value: TemplateSource;
	checked: boolean;
	onChoose: (value: CreateSource) => void;
}) {
	const t = useTranslations("projects.create");
	return (
		<label
			className={cn(
				"inline-flex h-8 cursor-pointer items-center whitespace-nowrap border border-border bg-card px-3 text-ui-md text-muted-foreground transition-colors hover:border-ring has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring",
				checked && "border-foreground font-medium text-foreground",
			)}
		>
			<input
				type="radio"
				name="create-template"
				value={value}
				checked={checked}
				onChange={() => onChoose(value)}
				className="sr-only"
			/>
			{t(`templates.${value}.label`)}
		</label>
	);
}
