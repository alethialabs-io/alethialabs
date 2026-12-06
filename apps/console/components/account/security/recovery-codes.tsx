"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// RECOVERY CODES, SHOWN ONCE (EDN-E9-UI, #8656): after an authenticator app is confirmed and after a
// regenerate. The ten codes are the action's answer and live only in the caller's component state —
// never in a query cache, the URL, storage or a log. Copy all and Download .txt build the text in the
// browser (Q4); nothing is uploaded. Done stays disabled until "I have saved these codes" is ticked,
// and the caller asks before the codes are dismissed unticked (`LEAVE_CODES_TITLE`).

import { Button } from "@repo/ui/button";
import { Checkbox } from "@repo/ui/checkbox";
import { copyText } from "@repo/ui/copy-text";
import { Form, FormControl, FormField, FormItem, FormLabel } from "@repo/ui/form";
import { type ReactNode, useState } from "react";
import { useForm, useWatch } from "react-hook-form";
import { z } from "zod";
import { recoveryCodesFileName, recoveryCodesText } from "./security-copy";

/** The acknowledgement: the person says they saved the codes. */
const savedSchema = z.object({ saved: z.literal(true, "Tick the box once you have saved these codes.") });

/** What the acknowledgement form holds before it is ticked. */
type SavedValues = { saved: boolean };

/** The props of {@link RecoveryCodesView}. */
export interface RecoveryCodesViewProps {
	/** The codes, as the action answered them. */
	codes: readonly string[];
	/** The signed-in address, for the file's first line and name. */
	email: string;
	/** The line above the heading: what just happened. */
	lead: string;
	/** The heading. */
	title: string;
	/** What the codes are for. */
	description: string;
	/** Reports whether the box is ticked, so the caller can ask before the codes are dismissed unticked. */
	onSavedChange: (saved: boolean) => void;
	/** Done, once ticked. */
	onDone: () => void;
	/** What Done says. */
	doneLabel?: string;
	/** The heading element (the step-up screens give theirs as an `h1` through their own heading). */
	heading?: ReactNode;
}

/** Saves `text` as a file named `name`, from the browser. */
function download(text: string, name: string): void {
	const url = URL.createObjectURL(new Blob([text], { type: "text/plain;charset=utf-8" }));
	const a = document.createElement("a");
	a.href = url;
	a.download = name;
	document.body.append(a);
	a.click();
	a.remove();
	URL.revokeObjectURL(url);
}

/** The ten codes, Copy all, Download .txt, the acknowledgement and Done. */
export function RecoveryCodesView({
	codes,
	email,
	lead,
	title,
	description,
	onSavedChange,
	onDone,
	doneLabel = "Done",
	heading,
}: RecoveryCodesViewProps) {
	const form = useForm<SavedValues>({ defaultValues: { saved: false } });
	const saved = useWatch({ control: form.control, name: "saved" });
	const [copied, setCopied] = useState<"idle" | "copied" | "failed">("idle");
	const text = recoveryCodesText(codes, email);
	const fileName = recoveryCodesFileName(email);

	return (
		<div className="space-y-5" data-slot="recovery-codes">
			<div className="space-y-1.5">
				<p className="text-ui-sm text-text-secondary">{lead}</p>
				{heading ?? <p className="text-ui-lg font-semibold text-text-primary">{title}</p>}
				<p className="text-ui-md text-text-secondary">{description}</p>
				<p className="text-ui-md font-medium text-text-primary">You will not see these again.</p>
			</div>

			<ul
				aria-label="Recovery codes"
				className="grid grid-cols-2 gap-x-6 gap-y-1.5 rounded-lg border border-border bg-surface-sunken px-4 py-3 font-mono text-ui-md text-text-primary"
				data-ph-mask
			>
				{codes.map((code) => (
					<li key={code}>{code}</li>
				))}
			</ul>

			<div className="flex flex-wrap items-center gap-2">
				<Button
					type="button"
					variant="outline"
					size="sm"
					onClick={async () => {
						const ok = await copyText(codes.join("\n"));
						setCopied(ok ? "copied" : "failed");
					}}
				>
					{copied === "copied" ? "Copied" : "Copy all"}
				</Button>
				<Button type="button" variant="outline" size="sm" onClick={() => download(text, fileName)}>
					Download .txt
				</Button>
				<span className="font-mono text-ui-xs text-text-tertiary">{fileName}</span>
			</div>
			{copied === "failed" ? (
				<p role="alert" className="text-ui-sm text-text-primary">
					Couldn&apos;t copy. Select the codes and copy them, or download them instead.
				</p>
			) : null}

			<p className="text-ui-sm text-text-secondary">
				Keep them in a password manager, not next to your phone. Lost them, or used most? Regenerate a new set from
				Sign-in security; the old set stops working.
			</p>

			<Form {...form}>
				<form
					onSubmit={form.handleSubmit((values) => {
						if (savedSchema.safeParse(values).success) onDone();
					})}
					className="space-y-4"
				>
					<FormField
						control={form.control}
						name="saved"
						render={({ field }) => (
							<FormItem className="flex flex-row items-center gap-2.5">
								<FormControl>
									<Checkbox
										checked={field.value}
										onCheckedChange={(next) => {
											field.onChange(next === true);
											onSavedChange(next === true);
										}}
									/>
								</FormControl>
								<FormLabel className="text-ui-md font-normal text-text-primary">
									I have saved these codes somewhere safe
								</FormLabel>
							</FormItem>
						)}
					/>
					<Button type="submit" disabled={!saved}>
						{doneLabel}
					</Button>
				</form>
			</Form>
		</div>
	);
}
