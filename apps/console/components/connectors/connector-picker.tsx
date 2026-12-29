"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Add connection picker (redesign 2026-12-26, direction A): one searchable catalogue grouped by
// kind — Clouds, Source, Agents — with the optional kinds (registries, secrets, observability, DNS)
// behind one line, and a line for the clouds Alethia does not connect yet. Picking an entry continues
// to its connect steps in the SAME window; the window's Back returns here.
//
// THE CATALOGUE IS DATA. The entries are the board's catalogue, less what `notPickable` leaves out
// (not `active`, not offered on this deployment, or not configured on this instance), plus the agent
// catalogue. Nothing here keeps a list of connectors of its own, so hiding a kind or a provider is a
// change to the catalogue, never to this file.

import { Button } from "@repo/ui/button";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@repo/ui/command";
import { groupResults, useCommandSearch } from "@repo/ui/command-search";
import { cn } from "@repo/ui/utils";
import { ChevronRight, Plus } from "lucide-react";
import { useTranslations } from "next-intl";
import { useMemo, useState } from "react";
import type { ConnectorWithConnection } from "@/app/server/actions/connectors";
import { AgentIcon } from "@/components/agents/agent-icon";
import {
	ConnectDialogBody,
	ConnectDialogHeader,
} from "@/components/connectors/connect-dialog-parts";
import { ConnectorIcon } from "@/components/connectors/connector-icon";
import { type ConnectorsT, kindLabel, stateBadge } from "@/components/connectors/connections-copy";
import {
	CONNECTION_KINDS,
	type ConnectionKind,
	type ConnectionRow,
	OPTIONAL_KINDS,
	connectionKindOf,
} from "@/components/connectors/connections";
import { notPickable } from "@/components/connectors/connectors-query";
import { GitProviderIcon } from "@/components/connectors/git-provider-icon";
import { AGENT_APPS, type AgentApp } from "@/lib/agents/catalog";

/** One entry of the picker: a catalogue connector or an agent app. */
export type PickerEntry =
	| { key: string; kind: ConnectionKind; type: "connector"; name: string; integration: ConnectorWithConnection }
	| { key: string; kind: "agents"; type: "agent"; name: string; app: AgentApp };

/** The picker's entries, in kind order then catalogue order. */
export function pickerEntries(
	integrations: readonly ConnectorWithConnection[],
	offeredClouds: readonly string[],
	platformConfigured: Readonly<Record<string, boolean>>,
): PickerEntry[] {
	const connectors: PickerEntry[] = integrations
		.filter((i) => notPickable(i, offeredClouds, platformConfigured[i.slug] ?? true) === null)
		.map((i) => ({ key: i.slug, kind: connectionKindOf(i.group), type: "connector", name: i.name, integration: i }));
	const agents: PickerEntry[] = AGENT_APPS.map((app) => ({
		key: `agent:${app.slug}`,
		kind: "agents",
		type: "agent",
		name: app.name,
		app,
	}));
	const all = [...connectors, ...agents];
	return CONNECTION_KINDS.flatMap((kind) => all.filter((e) => e.kind === kind));
}

/** What an entry says at its end: the state of what is already connected, or nothing for a new one. */
function entryAside(t: ConnectorsT, entry: PickerEntry, rows: readonly ConnectionRow[]): string | null {
	if (entry.type === "agent") {
		return rows.some((r) => r.kind === "agents" && r.agentMark === entry.app.mark) ? t("picker.connected") : null;
	}
	const mine = rows.filter((r) => r.slug === entry.integration.slug);
	if (entry.integration.category === "cloud") return mine.length > 0 ? t("picker.addAnother") : null;
	if (mine.length === 0) return null;
	const attention = mine.find((r) => r.state !== "ok");
	return attention ? (stateBadge(t, attention.state)?.label ?? null) : t("picker.connected");
}

/** The `connectors.picker.how.*` keys: the one-line "how" under an entry. */
type HowKey =
	| "aws"
	| "gcp"
	| "azure"
	| "hetzner"
	| "alibaba"
	| "github"
	| "gitlab"
	| "bitbucket"
	| "claudeCode"
	| "claude"
	| "cursor"
	| "copilot"
	| "codex";

/** Which entries (by picker key) have a "how" line of their own; the rest use the catalogue's description. */
const HOW_KEYS: ReadonlyMap<string, HowKey> = new Map<string, HowKey>([
	["aws", "aws"],
	["gcp", "gcp"],
	["azure", "azure"],
	["hetzner", "hetzner"],
	["alibaba", "alibaba"],
	["github", "github"],
	["gitlab", "gitlab"],
	["bitbucket", "bitbucket"],
	["agent:claude-code", "claudeCode"],
	["agent:claude", "claude"],
	["agent:cursor", "cursor"],
	["agent:github-copilot", "copilot"],
	["agent:codex", "codex"],
]);

/** The line under an entry's name: how it connects, in the catalogue's words for the rest. */
function entryHow(t: ConnectorsT, entry: PickerEntry): string | null {
	const key = HOW_KEYS.get(entry.key);
	if (key) return t(`picker.how.${key}`);
	return entry.type === "connector" ? entry.integration.description || null : null;
}

/** An entry's mark. */
function EntryMark({ entry }: { entry: PickerEntry }) {
	if (entry.type === "agent") return <AgentIcon mark={entry.app.mark} icon={null} name={entry.name} size={18} decorative />;
	if (entry.integration.category === "git") return <GitProviderIcon provider={entry.integration.slug} size={18} />;
	return <ConnectorIcon src={entry.integration.icon_url} name={entry.name} size={18} />;
}

interface ConnectorPickerProps {
	entries: readonly PickerEntry[];
	/** The connections already made (the first page is enough to say "Connected" / "Add another account"). */
	rows: readonly ConnectionRow[];
	orgName: string;
	onPick: (entry: PickerEntry) => void;
	/** Opens "Request a cloud"; absent where there is no vendor to send it to (self-managed). */
	onRequestCloud?: () => void;
	/**
	 * Why the viewer cannot connect an organization's connector, or null when they can. Agents are
	 * personal, so their entries stay live whatever this says.
	 */
	deniedReason: string | null;
}

/** The Add connection picker. */
export function ConnectorPicker({ entries, rows, orgName, onPick, onRequestCloud, deniedReason }: ConnectorPickerProps) {
	const t = useTranslations("connectors");
	const [showOptional, setShowOptional] = useState(false);
	const hasOptional = entries.some((e) => OPTIONAL_KINDS.has(e.kind));
	const toSearchText = useMemo(
		() => (entry: PickerEntry) =>
			`${entry.name} ${entry.type === "connector" ? entry.integration.slug : entry.app.slug} ${kindLabel(t, entry.kind)}`,
		[t],
	);
	const isDenied = useMemo(
		() => (entry: PickerEntry) => entry.type === "connector" && deniedReason !== null,
		[deniedReason],
	);
	const search = useCommandSearch(entries, toSearchText, { isDisabled: isDenied });
	const typing = search.search.trim() !== "";
	// A search reaches every kind; with nothing typed the optional kinds wait behind their line.
	const shown = typing || showOptional ? search.results : search.results.filter((e) => !OPTIONAL_KINDS.has(e.kind));
	const groups = groupResults(shown, (e) => e.kind);
	const needCloud = (
		<div className="flex items-center gap-3 rounded-sm px-2 py-2">
			<span
				aria-hidden
				className="flex size-7 shrink-0 items-center justify-center rounded-sm border border-dashed border-border-strong text-text-tertiary"
			>
				<Plus className="size-3.5" />
			</span>
			<span className="min-w-0 flex-1">
				<span className="block font-medium text-text-primary">{t("picker.needCloudTitle")}</span>
				<span className="block truncate text-ui-sm text-text-secondary">{t("picker.needCloudList")}</span>
			</span>
			{onRequestCloud ? (
				<Button variant="outline" size="sm" onClick={onRequestCloud}>
					{t("picker.requestCloud")}
				</Button>
			) : null}
		</div>
	);

	return (
		<>
			<ConnectDialogHeader title={t("picker.title")} description={t("picker.description", { org: orgName })} />
			<Command
				label={t("picker.searchLabel")}
				filteredItems={shown}
				search={search.search}
				onSearchChange={search.onSearchChange}
				className="min-h-0 flex-1 rounded-none border-0"
			>
				<CommandInput placeholder={t("picker.searchPlaceholder")} autoFocus />
				<ConnectDialogBody className="px-2 py-2">
					<CommandList className="max-h-none">
						<CommandEmpty>{t("picker.empty", { query: search.search.trim() })}</CommandEmpty>
						{groups.map(({ group, items }) => (
							<CommandGroup
								key={group}
								heading={
									<span className="flex items-baseline justify-between gap-2">
										<span>{kindLabel(t, group)}</span>
										{group === "agents" ? (
											<span className="font-normal normal-case text-text-tertiary">{t("picker.agentsAside")}</span>
										) : null}
									</span>
								}
							>
								{items.map((entry) => {
									const aside = entryAside(t, entry, rows);
									const how = entryHow(t, entry);
									return (
										<CommandItem
											key={entry.key}
											onSelect={() => onPick(entry)}
											disabledReason={isDenied(entry) ? deniedReason : null}
											className="gap-3 py-2"
										>
											<span
												aria-hidden
												className="flex size-7 shrink-0 items-center justify-center rounded-sm border border-border bg-background"
											>
												<EntryMark entry={entry} />
											</span>
											<span className="min-w-0 flex-1">
												<span className="block truncate font-medium text-text-primary">{entry.name}</span>
												{how ? <span className="block truncate text-ui-sm text-text-secondary">{how}</span> : null}
											</span>
											{aside ? <span className="shrink-0 text-ui-sm text-text-tertiary">{aside}</span> : null}
											<ChevronRight className="size-3.5 shrink-0 text-text-tertiary" aria-hidden />
										</CommandItem>
									);
								})}
								{/* The clouds Alethia does not connect yet: the last row of Clouds (connectors redesign A). */}
								{group === "clouds" && !typing ? needCloud : null}
									</div>
								) : null}
							</CommandGroup>
						))}
						{/* A search that finds no cloud (one Alethia does not connect, say) still offers the
						    request, after whatever else it matched. */}
						{typing && !groups.some((g) => g.group === "clouds") ? needCloud : null}
						{/* The optional kinds wait behind one row at the end (connectors redesign A). */}
						{hasOptional && !typing ? (
							<button
								type="button"
								aria-expanded={showOptional}
								onClick={() => setShowOptional((v) => !v)}
								className="mt-1 flex w-full items-center gap-3 rounded-sm border-t border-border px-2 pt-3 pb-2 text-left text-ui-sm text-text-secondary outline-none hover:text-text-primary focus-visible:underline"
							>
								<ChevronRight
									className={cn("size-3.5 shrink-0 transition-transform", showOptional && "rotate-90")}
									aria-hidden
								/>
								{showOptional ? t("picker.hideOptional") : t("picker.optional")}
							</button>
						) : null}
					</CommandList>
				</ConnectDialogBody>
			</Command>
		</>
	);
}
