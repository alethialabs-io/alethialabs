"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Alerts page · the keyboard shortcut list (`?keys=1`, alerts final design §4 and §5). Opened by `?`
// on the Open now list or by the "Shortcuts" button in a row's preview, and closed by Escape or Close,
// which remove only `keys` from the URL.
//
// The list says where the keys work rather than offering a switch to turn them off: every key is
// answered only while a row of the list has focus, which is the "active only on focus" case WCAG 2.1.4
// allows, so nothing typed anywhere else can trigger one. Rows a read-only member cannot act on are
// left out, so the list never names a key that does nothing for the person reading it.

import { useTranslations } from "next-intl";
import { useAlertsOverlay } from "@/components/alerts/alerts-overlay";
import { Button } from "@repo/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@repo/ui/dialog";

/** One shortcut: its keys and the message key that says what it does. */
interface Shortcut {
	keys: string[];
	does: "next" | "previous" | "open" | "acknowledge" | "snooze" | "resolve" | "select" | "filter" | "list" | "close";
	/** Only for people who may respond to alerts (`respond_alerts`). */
	acts?: boolean;
}

/** The Open now list's keys, in the order the list is used. */
export const SHORTCUTS: readonly Shortcut[] = [
	{ keys: ["j", "↓"], does: "next" },
	{ keys: ["k", "↑"], does: "previous" },
	{ keys: ["↵"], does: "open" },
	{ keys: ["a"], does: "acknowledge", acts: true },
	{ keys: ["s"], does: "snooze", acts: true },
	{ keys: ["e"], does: "resolve", acts: true },
	{ keys: ["x"], does: "select", acts: true },
	{ keys: ["/"], does: "filter" },
	{ keys: ["?"], does: "list" },
	{ keys: ["Esc"], does: "close" },
];

/** The `?keys=1` dialog. */
export function KeysDialog({ canRespond }: { canRespond: boolean }) {
	const t = useTranslations("alerts.keys");
	const overlay = useAlertsOverlay();
	if (overlay.get("keys") !== "1") return null;
	const close = () => overlay.go({ keys: null }, "replace");
	const shown = SHORTCUTS.filter((s) => canRespond || !s.acts);
	return (
		<Dialog open onOpenChange={(o) => !o && close()}>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>{t("title")}</DialogTitle>
					<DialogDescription>{t("description")}</DialogDescription>
				</DialogHeader>
				<dl className="grid grid-cols-[auto_1fr] items-center gap-x-4 gap-y-2 text-ui-sm">
					{shown.map((s) => (
						<div key={s.does} className="contents">
							<dt className="flex gap-1">
								{s.keys.map((k) => (
									<kbd
										key={k}
										className="min-w-6 rounded border border-border bg-muted px-1.5 py-0.5 text-center font-mono text-ui-xs"
									>
										{k}
									</kbd>
								))}
							</dt>
							<dd>{t(`does.${s.does}`)}</dd>
						</div>
					))}
				</dl>
				<p className="text-ui-sm text-muted-foreground">{t("onlyOnFocus")}</p>
				<DialogFooter>
					<Button variant="outline" onClick={close}>
						{t("close")}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
