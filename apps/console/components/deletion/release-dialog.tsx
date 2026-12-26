// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

"use client";

// Releasing an environment (CON-L14, #6927; canvas "Release · handover, reason, typed name"), or a
// runner Alethia deployed (#9932, the org-delete canvas's "Release runner"). Alethia stops managing it
// and destroys nothing. A destroy-class confirmation with two gates of its own: the handover bundle
// must be downloaded in THIS dialog (its digest is what the release is bound to), and a reason is
// required, because it is written to Activity, which cannot be edited or erased. Typing
// `project/environment` names both, so a release in the wrong project fails; a runner is typed by its
// name.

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
	downloadRunnerHandoverBundle,
	type HandoverDownload,
	releaseEnvironmentAction,
	releaseRunnerAction,
} from "@/app/server/actions/deletion";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import { orpc } from "@/lib/rpc/client";
import { saveBundle } from "./released-environment";

/** The release form: why, the acknowledgement, and the typed `project/environment`. */
function releaseSchema(
	releaseRef: string,
	m: { reasonRequired: string; reasonTooLong: string; acknowledge: string; typeExactly: string },
) {
	return z.object({
		reason: z.string().trim().min(1, m.reasonRequired).max(500, m.reasonTooLong),
		acknowledged: z.boolean().refine((v) => v, m.acknowledge),
		confirmation: z.string().refine((v) => v.trim() === releaseRef, m.typeExactly),
	});
}

/** What is released: an environment (typed as `project/environment`) or a deployed runner (typed by name). */
export type ReleaseTarget =
	| { kind: "environment"; projectId: string; environmentId: string; /** `project/environment`. */ ref: string }
	| { kind: "runner"; runnerId: string; /** The runner's name. */ ref: string };

/** The props: what to release, as the blocker row named it. */
export interface ReleaseDialogProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	target: ReleaseTarget;
	/** Managed resources in its state, when known. */
	resources: number | null;
}

/** The release dialog. */
export function ReleaseDialog({ open, onOpenChange, target, resources }: ReleaseDialogProps) {
	const releaseRef = target.ref;
	const isRunner = target.kind === "runner";
	const releaseName = isRunner ? target.ref : target.ref.split("/").slice(1).join("/");
	const t = useTranslations("overview.deletion");
	const [bundle, setBundle] = useState<HandoverDownload | null>(null);
	const schema = useMemo(
		() =>
			releaseSchema(releaseRef, {
				reasonRequired: t("reasonRequired"),
				reasonTooLong: t("reasonTooLong"),
				acknowledge: t("acknowledgeRequired"),
				typeExactly: t("typeExactly", { ref: releaseRef }),
			}),
		[releaseRef, t],
	);
	const form = useForm({
		resolver: zodResolver(schema),
		defaultValues: { reason: "", acknowledged: false, confirmation: "" },
	});

	const onDownloaded = (data: HandoverDownload) => {
		saveBundle(data);
		setBundle(data);
	};
	const downloadEnvironment = useActionMutation(downloadHandoverBundle, { outcome: { on: "screen" }, invalidates: [], onSuccess: onDownloaded });
	const downloadRunner = useActionMutation(downloadRunnerHandoverBundle, { outcome: { on: "screen" }, invalidates: [], onSuccess: onDownloaded });
	const releaseEnvironment = useActionMutation(releaseEnvironmentAction, {
		// The environment is RELEASED now: every list that showed it as a blocker, or as live, moves.
		invalidates: [orpc.deletion.key(), orpc.environments.key()],
		outcome: { on: "screen" },
		closes: () => onOpenChange(false),
	});
	const releaseRunner = useActionMutation(releaseRunnerAction, {
		// The runner is no longer deployed by Alethia: it leaves the blocker list, and Runners shows it as registered.
		invalidates: [orpc.deletion.key(), orpc.runners.key()],
		outcome: { on: "screen" },
		closes: () => onOpenChange(false),
	});
	const download = isRunner ? downloadRunner : downloadEnvironment;
	const release = isRunner ? releaseRunner : releaseEnvironment;
	/** Downloads the bundle of whatever this dialog releases. */
	const submitDownload = () => {
		if (target.kind === "runner") downloadRunner.submit({ runnerId: target.runnerId });
		else downloadEnvironment.submit({ projectId: target.projectId, environmentId: target.environmentId });
	};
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
					<AlertDialogTitle>{t(isRunner ? "runnerTitle" : "title", { name: releaseName })}</AlertDialogTitle>
					<AlertDialogDescription>
						{t(isRunner ? "runnerDescription" : "description", { name: releaseName, held })}
					</AlertDialogDescription>
				</AlertDialogHeader>

				<section className="grid gap-2">
					<SectionHeading level={3} title={t("step1")} />
					<p className="text-ui-sm text-muted-foreground">
						{t(isRunner ? "runnerStep1Body" : "step1Body")}
					</p>
					<div className="flex flex-wrap items-center gap-2">
						<Button
							type="button"
							variant="outline"
							size="sm"
							pending={download.isPending}
							onClick={submitDownload}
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
							const confirmed = {
								confirmRef: values.confirmation.trim(),
								reason: values.reason.trim(),
								bundleSha256: bundle.sha256,
							};
							if (target.kind === "runner") releaseRunner.submit({ runnerId: target.runnerId, ...confirmed });
							else
								releaseEnvironment.submit({
									projectId: target.projectId,
									environmentId: target.environmentId,
									...confirmed,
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
											{t(isRunner ? "runnerAcknowledge" : "acknowledge", { name: releaseName })}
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
												ref: releaseRef,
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
								{t("release", { name: releaseName })}
							</Button>
						</AlertDialogFooter>
					</form>
				</Form>
			</AlertDialogContent>
		</AlertDialog>
	);
}
