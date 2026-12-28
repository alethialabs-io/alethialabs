"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The approvals keyboard help (approvals final design 2026-12-26 §7), opened by `?` or the keyboard
// icon at the end of the toolbar. It replaces the always-visible key legend: the keys are on the
// buttons that take them, and listed here once.

import { Button } from "@repo/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@repo/ui/dialog";
import { Keyboard } from "lucide-react";
import { useTranslations } from "next-intl";

/** The keys the dialog lists, each with its message key. */
const KEYS = [
	{ keys: ["J", "↓"], label: "next" },
	{ keys: ["K", "↑"], label: "previous" },
	{ keys: ["↵"], label: "review" },
	{ keys: ["A"], label: "approve" },
	{ keys: ["D"], label: "deny" },
	{ keys: ["⌘", "↵"], label: "send" },
	{ keys: ["C"], label: "copy" },
	{ keys: ["/"], label: "search" },
	{ keys: ["?"], label: "help" },
	{ keys: ["Esc"], label: "escape" },
] as const;

/** A key cap. */
export function KeyCap({ children, inButton = false }: { children: string; inButton?: boolean }) {
	return (
		<kbd
			// Inside a button the key is a visual hint: the button names its action, and `aria-keyshortcuts`
			// on the button tells assistive technology about the key. In the help dialog it is the content.
			aria-hidden={inButton || undefined}
			className="inline-flex min-w-5 items-center justify-center rounded border border-border px-1 font-mono text-ui-2xs text-text-secondary"
		>
			{children}
		</kbd>
	);
}

/** The keyboard icon button and its help dialog; `open` is held by the inbox so `?` opens it too. */
export function ApprovalsKeys({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
	const t = useTranslations("approvals.keys");
	return (
		<>
			<Button variant="ghost" size="icon-sm" aria-label={t("open")} onClick={() => onOpenChange(true)}>
				<Keyboard aria-hidden />
			</Button>
			<Dialog open={open} onOpenChange={onOpenChange}>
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
