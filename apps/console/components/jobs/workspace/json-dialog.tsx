"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// A JSON payload of a job — its inputs (`config_snapshot`) or its raw execution metadata — in a
// centred dialog with Copy, Download and Close (Jobs final design §4, "JSON dialogs"). The payload
// is what `jobs.detail` returned, which `redactJobRow` already redacted on the server, so nothing
// here un-hides a value; a redacted value reads as the marker the server wrote in its place.

import { copyText } from "@repo/ui/copy-text";
import { Button } from "@repo/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@repo/ui/dialog";
import { useTranslations } from "next-intl";
import { useState } from "react";

/** The dialog. `fileName` is what Download saves the payload as. */
export function JsonDialog({
	open,
	onOpenChange,
	title,
	description,
	value,
	fileName,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	title: string;
	description: string;
	value: unknown;
	fileName: string;
}) {
	const t = useTranslations("jobs.pane.json");
	const text = JSON.stringify(value, null, 2) ?? "null";
	const [copy, setCopy] = useState<"idle" | "copied" | "failed">("idle");

	/** Copies the payload and says, on the button, whether the copy really happened. */
	const onCopy = async () => {
		const next = (await copyText(text)) ? "copied" : "failed";
		setCopy(next);
		setTimeout(() => setCopy("idle"), next === "copied" ? 2000 : 4000);
	};

	/** Saves the payload as a `.json` file through a short-lived object URL. */
	const onDownload = () => {
		const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
		const a = document.createElement("a");
		a.href = url;
		a.download = fileName;
		a.click();
		URL.revokeObjectURL(url);
	};

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			{/* The footer's Close is the one way out; a second corner X would be a duplicate control. */}
			<DialogContent className="max-w-3xl" showCloseButton={false}>
				<DialogHeader>
					<DialogTitle>{title}</DialogTitle>
					<DialogDescription>{description}</DialogDescription>
				</DialogHeader>
				<pre
					tabIndex={0}
					className="max-h-[60dvh] overflow-auto whitespace-pre-wrap break-words rounded-md border bg-muted/30 p-3 font-mono text-ui-xs text-text-secondary"
				>
					{text}
				</pre>
				<DialogFooter>
					<Button variant="outline" size="sm" onClick={() => void onCopy()}>
						{copy === "copied" ? t("copied") : copy === "failed" ? t("copyFailed") : t("copy")}
					</Button>
					<Button variant="outline" size="sm" onClick={onDownload}>
						{t("download")}
					</Button>
					<Button size="sm" onClick={() => onOpenChange(false)} autoFocus>
						{t("close")}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
