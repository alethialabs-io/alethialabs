// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

"use client";

// Releasing an environment (CON-L14, #6927; canvas "Release · handover, reason, typed name"). Alethia
// stops managing it and destroys nothing. A destroy-class confirmation with two gates of its own: the
// handover bundle must be downloaded in THIS dialog (its digest is what the release is bound to), and
// a reason is required, because it is written to Activity, which cannot be edited or erased. Typing
// `project/environment` names both, so a release in the wrong project fails.

import { zodResolver } from "@hookform/resolvers/zod";
import { formatBytes } from "@repo/format";
import {
	AlertDialog,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
} from "@repo/ui/alert-dialog";
import { Button } from "@repo/ui/button";
import { Checkbox } from "@repo/ui/checkbox";
import { Form, FormControl, FormField, FormItem, FormLabel, FormMessage } from "@repo/ui/form";
import { Input } from "@repo/ui/input";
import { SectionHeading } from "@repo/ui/section-heading";
import { Textarea } from "@repo/ui/textarea";
import { useTranslations } from "next-intl";
import { useMemo, useState } from "react";
import { useForm } from "react-hook-form";
import { z } from "zod";
import {
	downloadHandoverBundle,
	type HandoverDownload,
	releaseEnvironmentAction,
} from "@/app/server/actions/deletion";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import { orpc } from "@/lib/rpc/client";
import { saveBundle } from "./released-environment";

/** The release form: why, the acknowledgement, and the typed `project/environment`. */
function releaseSchema(
	environmentRef: string,
	m: { reasonRequired: string; reasonTooLong: string; acknowledge: string; typeExactly: string },
) {
	return z.object({
		reason: z.string().trim().min(1, m.reasonRequired).max(500, m.reasonTooLong),
		acknowledged: z.boolean().refine((v) => v, m.acknowledge),
		confirmation: z.string().refine((v) => v.trim() === environmentRef, m.typeExactly),
	});
}

/** The props: the environment to release, as the blocker row named it. */
export interface ReleaseDialogProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	projectId: string;
	environmentId: string;
	/** `project/environment`. */
	environmentRef: string;
	/** Managed resources in its state, when known. */
	resources: number | null;
}

/** The release dialog. */
export function ReleaseDialog({ open, onOpenChange, projectId, environmentId, environmentRef, resources }: ReleaseDialogProps) {
	const environmentName = environmentRef.split("/").slice(1).join("/");
	const t = useTranslations("overview.deletion");
	const [bundle, setBundle] = useState<HandoverDownload | null>(null);
	const schema = useMemo(
		() =>
			releaseSchema(environmentRef, {
				reasonRequired: t("reasonRequired"),
				reasonTooLong: t("reasonTooLong"),
				acknowledge: t("acknowledgeRequired"),
				typeExactly: t("typeExactly", { ref: environmentRef }),
			}),
		[environmentRef, t],
	);
	const form = useForm({
		resolver: zodResolver(schema),
		defaultValues: { reason: "", acknowledged: false, confirmation: "" },
	});

	const download = useActionMutation(downloadHandoverBundle, {
		invalidates: [],
		onSuccess: (data) => {
			saveBundle(data);
			setBundle(data);
		},
	});
	const release = useActionMutation(releaseEnvironmentAction, {
		// The environment is RELEASED now: every list that showed it as a blocker, or as live, moves.
		invalidates: [orpc.deletion.key(), orpc.environments.key()],
		successMessage: t("released", { ref: environmentRef }),
		closes: () => onOpenChange(false),
	});
	const pending = release.isPending;
	const held = resources === null ? t("heldUnknown") : t("held", { count: resources });

	return (
		<AlertDialog
			open={open}
			onOpenChange={(next) => {
				if (!next && pending) return;
				onOpenChange(next);
			}}
		>
			<AlertDialogContent>
				<AlertDialogHeader>
					<AlertDialogTitle>{t("title", { name: environmentName })}</AlertDialogTitle>
					<AlertDialogDescription>
						{t("description", { name: environmentName, held })}
					</AlertDialogDescription>
				</AlertDialogHeader>

				<section className="grid gap-2">
					<SectionHeading level={3} title={t("step1")} />
					<p className="text-ui-sm text-muted-foreground">
						{t("step1Body")}
					</p>
					<div className="flex flex-wrap items-center gap-2">
						<Button
							type="button"
							variant="outline"
							size="sm"
							pending={download.isPending}
							onClick={() => download.submit({ projectId, environmentId })}
						>
							{bundle ? t("downloadAgain") : t("download")}
						</Button>
						{bundle ? (
							<span className="font-mono text-ui-sm text-muted-foreground" aria-live="polite">
								{bundle.fileName} · {formatBytes(bundle.sizeBytes)} · sha256 {bundle.sha256.slice(0, 4)}…{bundle.sha256.slice(-4)}
							</span>
						) : null}
					</div>
				</section>

				<Form {...form}>
					<form
						className="grid gap-4"
						onSubmit={form.handleSubmit((values) => {
							if (!bundle) return;
							release.submit({
								projectId,
								environmentId,
								confirmRef: values.confirmation.trim(),
								reason: values.reason.trim(),
								bundleSha256: bundle.sha256,
							});
						})}
					>
						<FormField
							control={form.control}
							name="reason"
							render={({ field }) => (
								<FormItem>
									<FormLabel>{t("step2")}</FormLabel>
									<FormControl>
										<Textarea rows={3} {...field} disabled={pending} />
									</FormControl>
									<p className="text-ui-sm text-muted-foreground">{t("noPersonalData")}</p>
									<FormMessage />
								</FormItem>
							)}
						/>
						<FormField
							control={form.control}
							name="acknowledged"
							render={({ field }) => (
								<FormItem>
									<label className="flex cursor-pointer items-start gap-2.5">
										<FormControl>
											<Checkbox
												className="mt-0.5"
												checked={field.value}
												onCheckedChange={(next) => field.onChange(next === true)}
												disabled={pending}
											/>
										</FormControl>
										<span className="text-ui-md">
											{t("acknowledge", { name: environmentName })}
										</span>
									</label>
									<FormMessage />
								</FormItem>
							)}
						/>
						<FormField
							control={form.control}
							name="confirmation"
							render={({ field }) => (
								<FormItem>
									<FormLabel className="text-ui-md font-normal">
										<span>
											{t.rich("step3", {
												ref: environmentRef,
												code: (chunks) => <span className="font-mono font-medium">{chunks}</span>,
											})}
										</span>
									</FormLabel>
									<FormControl>
										<Input autoComplete="off" spellCheck={false} {...field} disabled={pending} />
									</FormControl>
									<FormMessage />
								</FormItem>
							)}
						/>
						<AlertDialogFooter>
							<AlertDialogCancel disabled={pending}>{t("cancel")}</AlertDialogCancel>
							<Button type="submit" variant="destructive" disabled={!bundle} pending={pending}>
								{t("release", { name: environmentName })}
							</Button>
						</AlertDialogFooter>
					</form>
				</Form>
			</AlertDialogContent>
		</AlertDialog>
	);
}
