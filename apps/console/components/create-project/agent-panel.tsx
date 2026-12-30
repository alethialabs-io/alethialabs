"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// "Do this from your agent" (create-project SPEC §3, decision D4): one closed disclosure beside Create
// that shows the same create as the sentence to give an agent, the MCP call it becomes and the
// `alethia project create` line, built from what the form holds now (`toAgentRequest`). Closed by default, so the page reads as a form first.

import { Button } from "@repo/ui/button";
import { CopyButton } from "@repo/ui/copy-button";
import { ChevronDown, ChevronUp, Terminal } from "lucide-react";
import { useTranslations } from "next-intl";
import { useId, useState } from "react";
import { type AgentGap, type AgentRequest, mcpCallText } from "./agent-request";

/** The disclosure's toggle; the panel renders where the screen puts {@link AgentPanel}. */
export function useAgentDisclosure() {
	const [open, setOpen] = useState(false);
	const panelId = useId();
	return { open, panelId, toggle: () => setOpen((o) => !o) };
}

/** The footer's "Do this from your agent" button. */
export function AgentToggle({ open, panelId, onToggle }: { open: boolean; panelId: string; onToggle: () => void }) {
	const t = useTranslations("projects.create.fromAgent");
	const Chevron = open ? ChevronUp : ChevronDown;
	return (
		<Button type="button" variant="ghost" size="sm" aria-expanded={open} aria-controls={panelId} onClick={onToggle}>
			<Terminal aria-hidden="true" className="size-3.5" />
			{t("toggle")}
			<Chevron aria-hidden="true" className="size-3.5" />
		</Button>
	);
}

/** One block: its label, a copy button, and the text. */
function Block({ label, text }: { label: string; text: string }) {
	const t = useTranslations("projects.create.fromAgent");
	return (
		<div className="space-y-2 border-t border-border p-3 first:border-t-0">
			<div className="flex items-center justify-between gap-2 text-ui-xs text-muted-foreground">
				<span>{label}</span>
				<CopyButton text={text} label={t("copyLabel", { what: label })} />
			</div>
			<pre className="whitespace-pre-wrap break-all font-mono text-ui-sm leading-5 text-foreground">{text}</pre>
		</div>
	);
}

/** The open disclosure: the sentence, the MCP call and the terminal line, or why there is nothing to say yet. */
export function AgentPanel({
	panelId,
	request,
	gap,
}: {
	panelId: string;
	request: AgentRequest | null;
	/** Why `request` is null: the one thing the form still lacks, said instead of the create. */
	gap: AgentGap | null;
}) {
	const t = useTranslations("projects.create.fromAgent");
	return (
		<div id={panelId} data-slot="agent-panel" className="border border-border bg-surface-sunken">
			<div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-2 text-ui-sm text-muted-foreground">
				<span>{request ? t("intro") : t(`gap.${gap ?? "draft"}`)}</span>
				{request ? (
					<CopyButton
						text={`${request.sentence}\n\n${mcpCallText(request.mcp)}\n\n${request.cli}`}
						label={t("copyAll")}
					/>
				) : null}
			</div>
			{request ? (
				<>
					<Block label={t("ask")} text={request.sentence} />
					<Block label={t("call")} text={mcpCallText(request.mcp)} />
					<Block label={t("terminal")} text={request.cli} />
				</>
			) : null}
		</div>
	);
}
