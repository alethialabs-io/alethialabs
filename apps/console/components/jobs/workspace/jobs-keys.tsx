"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The jobs workspace's keyboard help (Jobs final design §4; fidelity audit JOB-12): a keyboard icon at
// the end of the toolbar, and `?`, open one dialog listing the workspace's keys — the same keys
// shortcuts.ts registers, said once, the way the approvals inbox says its own (approvals-keys.tsx).

import { Button } from "@repo/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@repo/ui/dialog";
import { Keyboard } from "lucide-react";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { KeyCap } from "@/components/approvals/approvals-keys";
import { SHORTCUT_LIST_HELP } from "@/lib/shortcuts/registry";
import { useShortcut } from "@/lib/shortcuts/use-shortcut";

/** The keys the dialog lists, each with its message key. */
const KEYS = [
	{ keys: ["J", "K"], label: "move" },
	{ keys: ["1", "2", "3", "4"], label: "tabs" },
	{ keys: ["E"], label: "page" },
	{ keys: ["F"], label: "find" },
	{ keys: ["/"], label: "search" },
	{ keys: ["?"], label: "help" },
] as const;

/** The keyboard icon button and its help dialog; `?` opens it too. */
export function JobsKeys() {
	const t = useTranslations("jobs.keys");
	const [open, setOpen] = useState(false);
	useShortcut(SHORTCUT_LIST_HELP, () => setOpen(true));
	return (
		<>
			<Button variant="ghost" size="icon-sm" aria-label={t("open")} aria-keyshortcuts="?" onClick={() => setOpen(true)}>
				<Keyboard aria-hidden />
			</Button>
			<Dialog open={open} onOpenChange={setOpen}>
				<DialogContent className="max-w-sm">
					<DialogHeader>
						<DialogTitle>{t("title")}</DialogTitle>
						<DialogDescription>{t("description")}</DialogDescription>
					</DialogHeader>
					<dl className="divide-y divide-border">
						{KEYS.map((row) => (
							<div key={row.label} className="flex items-center justify-between gap-4 py-2">
								<dt className="text-ui-md text-text-primary">{t(`key.${row.label}`)}</dt>
								<dd className="flex gap-1">
									{row.keys.map((k) => (
										<KeyCap key={k}>{k}</KeyCap>
									))}
								</dd>
							</div>
						))}
					</dl>
				</DialogContent>
			</Dialog>
		</>
	);
}

/** The key hints under the empty pane's sentence: "J K move · / search · ? all shortcuts". */
export function JobsKeyHints() {
	const t = useTranslations("jobs.keys");
	return (
		<p className="flex flex-wrap items-center justify-center gap-x-1.5 gap-y-1 text-ui-sm text-text-tertiary" aria-hidden>
			<KeyCap>J</KeyCap>
			<KeyCap>K</KeyCap>
			<span>{t("hintMove")}</span>
			<span>·</span>
			<KeyCap>/</KeyCap>
			<span>{t("hintSearch")}</span>
			<span>·</span>
			<KeyCap>?</KeyCap>
			<span>{t("hintAll")}</span>
		</p>
	);
}
