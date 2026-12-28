"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE SHOW-ONCE DIALOG for a webhook's signing secret: the only time the secret exists in the browser.
// It opens after a webhook destination is added and after its secret is rotated (both in
// destination-dialogs.tsx). The secret lives in the caller's state only while this is open; closing drops
// it. A copy that does not happen says so and selects the value, because it cannot be read again.
// Modelled on the SCIM credential dialog (components/settings/scim/scim-secret-dialog.tsx).

import { Button } from "@repo/ui/button";
import { COPY_FAILED_MESSAGE } from "@repo/ui/copy-button";
import { copyText } from "@repo/ui/copy-text";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@repo/ui/dialog";
import { Check, Copy } from "lucide-react";
import { useTranslations } from "next-intl";
import { useRef, useState } from "react";

interface SigningSecretDialogProps {
	/** The secret to show, or null when the dialog is closed. */
	secret: string | null;
	/** Whether it is a rotation (the previous secret keeps signing for the chosen window). */
	rotated: boolean;
	/** For a rotation: when the previous secret stops signing, already formatted; null when none does. */
	overlapUntil?: string | null;
	/** Closes the dialog and drops the secret. */
	onClose: () => void;
}

/** Shows a webhook signing secret once, with a copy button. */
export function SigningSecretDialog({ secret, rotated, overlapUntil = null, onClose }: SigningSecretDialogProps) {
	const t = useTranslations("alerts.signingSecret");
	const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
	const node = useRef<HTMLElement>(null);

	const copy = async () => {
		if (!secret) return;
		if (await copyText(secret)) {
			setState("copied");
			setTimeout(() => setState("idle"), 2000);
			return;
		}
		setState("failed");
		if (node.current) window.getSelection()?.selectAllChildren(node.current);
	};

	return (
		<Dialog
			open={secret !== null}
			onOpenChange={(open) => {
				if (!open) {
					setState("idle");
					onClose();
				}
			}}
		>
			<DialogContent className="sm:max-w-[480px]">
				<DialogHeader>
					<DialogTitle className="font-display text-ui-xl">{t("title")}</DialogTitle>
					<DialogDescription>
						{!rotated
							? t("description")
							: overlapUntil
								? t("rotatedUntil", { at: overlapUntil })
								: t("rotatedAlone")}
					</DialogDescription>
				</DialogHeader>
				<div className="flex items-start gap-2 rounded-md border border-foreground/40 bg-muted/30 p-3">
					<code ref={node} aria-label={t("label")} className="min-w-0 flex-1 break-all font-mono text-ui-xs">
						{secret}
					</code>
					<Button variant="ghost" size="sm" onClick={copy} aria-label={t("copy")}>
						{state === "copied" ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
					</Button>
				</div>
				{state === "failed" && <p className="text-destructive text-ui-xs">{COPY_FAILED_MESSAGE}</p>}
				<p className="text-muted-foreground text-ui-xs">
					{t.rich("verify", { code: (chunks) => <code className="font-mono">{chunks}</code> })}
				</p>
				<DialogFooter>
					<Button
						size="sm"
						onClick={() => {
							setState("idle");
							onClose();
						}}
					>
						{t("done")}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
