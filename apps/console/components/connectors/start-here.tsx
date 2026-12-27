"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// What a brand-new organization sees on Connectors (redesign 2026-12-26): not an empty table, but
// the order to connect things in and why — a cloud first, then git, then an agent if they want one —
// with each step's providers as buttons that open their connect steps directly.

import { Button } from "@repo/ui/button";
import { SectionHeading } from "@repo/ui/section-heading";
import { useTranslations } from "next-intl";
import { AgentIcon } from "@/components/agents/agent-icon";
import type { PickerEntry } from "@/components/connectors/connector-picker";
import { ConnectorIcon } from "@/components/connectors/connector-icon";
import { GitProviderIcon } from "@/components/connectors/git-provider-icon";

/** One provider of a step, as a button with its mark and name. */
function ProviderButton({ entry, onPick, disabled }: { entry: PickerEntry; onPick: (e: PickerEntry) => void; disabled: boolean }) {
	const t = useTranslations("connectors");
	const mark =
		entry.type === "agent" ? (
			<AgentIcon mark={entry.app.mark} icon={null} name={entry.name} size={16} decorative />
		) : entry.integration.category === "git" ? (
			<GitProviderIcon provider={entry.integration.slug} size={16} />
		) : (
			<ConnectorIcon src={entry.integration.icon_url} name={entry.name} size={16} />
		);
	return (
		<Button
			variant="outline"
			size="sm"
			disabled={disabled}
			aria-label={t("start.connectNamed", { name: entry.name })}
			onClick={() => onPick(entry)}
		>
			{mark}
			{entry.name}
		</Button>
	);
}

/** One numbered step. */
function Step({
	n,
	title,
	body,
	entries,
	onPick,
	disabled,
}: {
	n: number;
	title: string;
	body: string;
	entries: readonly PickerEntry[];
	onPick: (e: PickerEntry) => void;
	disabled: boolean;
}) {
	const t = useTranslations("connectors");
	return (
		<li className="grid gap-x-4 gap-y-2 border-t border-border py-5 first:border-t-0 sm:grid-cols-[2rem_1fr]">
			<span className="font-mono text-ui-sm text-text-tertiary" aria-label={t("start.step", { n })}>
				{String(n).padStart(2, "0")}
			</span>
			<div className="space-y-3">
				<div className="space-y-1">
					<SectionHeading level={3} title={title} />
					<p className="max-w-[64ch] text-ui-md leading-relaxed text-text-secondary">{body}</p>
				</div>
				{entries.length > 0 ? (
					<div className="flex flex-wrap gap-2">
						{entries.map((entry) => (
							<ProviderButton key={entry.key} entry={entry} onPick={onPick} disabled={disabled} />
						))}
					</div>
				) : null}
			</div>
		</li>
	);
}

/**
 * The first-run panel: three steps, each with its providers. `canManage` false keeps the cloud and
 * git buttons disabled (the page says why once, above); an agent is personal, so its step stays live.
 */
export function StartHere({
	entries,
	canManage,
	onPick,
	onOther,
}: {
	entries: readonly PickerEntry[];
	canManage: boolean;
	onPick: (entry: PickerEntry) => void;
	/** Opens the whole picker. */
	onOther: () => void;
}) {
	const t = useTranslations("connectors");
	const of = (kind: PickerEntry["kind"]) => entries.filter((e) => e.kind === kind);
	return (
		<section data-slot="connectors-start" className="rounded-md border border-border px-6 py-5">
			<SectionHeading level={2} title={t("start.title")} />
			<p className="mt-1 text-ui-md text-text-secondary">{t("start.description")}</p>
			<ol className="mt-4">
				<Step n={1} title={t("start.cloudTitle")} body={t("start.cloudBody")} entries={of("clouds")} onPick={onPick} disabled={!canManage} />
				<Step n={2} title={t("start.gitTitle")} body={t("start.gitBody")} entries={of("source")} onPick={onPick} disabled={!canManage} />
				<Step n={3} title={t("start.agentTitle")} body={t("start.agentBody")} entries={of("agents")} onPick={onPick} disabled={false} />
			</ol>
			<p className="border-t border-border pt-4 text-ui-sm text-text-tertiary">
				{t("start.other")}{" "}
				<Button variant="link" size="sm" className="h-auto px-0 text-ui-sm" onClick={onOther}>
					{t("start.otherAction")}
				</Button>
			</p>
		</section>
	);
}
