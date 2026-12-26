"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { formatBytes } from "@repo/format";
import { Paperclip, X } from "lucide-react";
import { useTranslations } from "next-intl";
import { useId, useRef, useState } from "react";
import { Button } from "@repo/ui/button";
import {
	ATTACHMENT_ACCEPT,
	type AttachmentRejection,
	attachmentRejection,
} from "@/components/support/attachment-policy";

/** Each refusal's sentence in `support.attachments`. */
const REJECTION_KEY = {
	type: "rejectType",
	empty: "rejectEmpty",
	size: "rejectSize",
} as const satisfies Record<AttachmentRejection, string>;

interface AttachmentPickerProps {
	/** Currently-selected files (owned by the parent form). */
	files: File[];
	/** Replaces the selected-file list. */
	onChange: (files: File[]) => void;
}

/**
 * Collects optional case attachments before submit. The files are held by the parent (not
 * uploaded here) and posted to the created case after submission. Rejects, client-side, what the
 * upload route would refuse — the same `attachment-policy` decides both — and says why under the
 * field (SPEC §2 row 5), until the next pick. A file the browser gives no type (a `.log`) is judged
 * by its extension.
 */
export function AttachmentPicker({ files, onChange }: AttachmentPickerProps) {
	const t = useTranslations("support.attachments");
	const inputRef = useRef<HTMLInputElement>(null);
	const inputId = useId();
	const rejectionsId = useId();
	// The sentences for the files the last pick left out, one per file.
	const [rejections, setRejections] = useState<string[]>([]);

	/** Validates + merges newly-picked files into the list, skipping invalid ones. */
	function handleSelected(selected: FileList | null) {
		if (!selected) return;
		const next = [...files];
		const refused: string[] = [];
		for (const file of Array.from(selected)) {
			const rejection = attachmentRejection(file);
			if (rejection !== null) {
				refused.push(t(REJECTION_KEY[rejection], { name: file.name }));
				continue;
			}
			if (next.some((f) => f.name === file.name && f.size === file.size)) continue;
			next.push(file);
		}
		setRejections(refused);
		onChange(next);
		if (inputRef.current) inputRef.current.value = "";
	}

	/** Removes one file from the list by index. */
	function removeAt(index: number) {
		onChange(files.filter((_, i) => i !== index));
	}

	return (
		<div className="space-y-2">
			<input
				aria-label={t("inputLabel")}
				ref={inputRef}
				id={inputId}
				type="file"
				multiple
				accept={ATTACHMENT_ACCEPT}
				className="sr-only"
				onChange={(e) => handleSelected(e.target.files)}
			/>
			<Button
				type="button"
				variant="outline"
				size="sm"
				aria-describedby={rejections.length > 0 ? rejectionsId : undefined}
				onClick={() => inputRef.current?.click()}
			>
				<Paperclip className="h-4 w-4" />
				{t("add")}
			</Button>
			<p className="text-xs text-muted-foreground">{t("hint")}</p>
			{rejections.length > 0 && (
				<ul id={rejectionsId} role="alert" className="space-y-0.5 text-ui-xs text-destructive">
					{rejections.map((sentence) => (
						<li key={sentence}>{sentence}</li>
					))}
				</ul>
			)}

			{files.length > 0 && (
				<ul className="space-y-1.5 pt-1">
					{files.map((file, i) => (
						<li
							key={`${file.name}-${file.size}`}
							className="flex items-center justify-between gap-3 rounded-md border px-3 py-2 text-sm"
						>
							<span className="min-w-0 truncate">{file.name}</span>
							<span className="flex items-center gap-3 text-muted-foreground">
								<span className="text-xs">{formatBytes(file.size)}</span>
								<button
									type="button"
									aria-label={t("remove", { name: file.name })}
									onClick={() => removeAt(i)}
									className="text-muted-foreground transition-colors hover:text-foreground"
								>
									<X className="h-4 w-4" />
								</button>
							</span>
						</li>
					))}
				</ul>
			)}
		</div>
	);
}
