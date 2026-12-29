"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Export window (`open=export`, S10 v1, MODALS.md): a bundle to hand to an auditor. Two columns at
// the window's full width — what to include and the files it will hold on the left, what each file
// proves and how to check a receipt on the right — and one primary action. Preparing is synchronous
// and bounded on the server; when it is ready the body is replaced by one file card and Download.
// The summary sheet (the grid as a PDF) is a later step and is not promised here.

import { formatBytes, formatRecentDate } from "@repo/format";
import { Button } from "@repo/ui/button";
import { cn } from "@repo/ui/utils";
import { FileArchive } from "lucide-react";
import { useTranslations } from "next-intl";
import { useId, useState } from "react";
import { prepareEvidenceExportAction } from "@/app/server/actions/evidence-export";
import { useFormatLocale } from "@/components/i18n/primitive-words";
import { useDisplayZone } from "@/components/time/relative-time";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import type { EvidenceListRow } from "@/lib/queries/evidence-posture";
import { globalHref } from "@/lib/routing";
import type { ExportScope } from "../evidence-url";
import {
	EvidenceDialog,
	EvidenceDialogBody,
	EvidenceDialogFooter,
	EvidenceDialogHeader,
	GROUP_LABEL,
} from "./evidence-dialog";

const FILES = ["receipts", "environments", "drift", "exceptions", "keys", "sums"] as const;

/** The Export window, over the selected environment. */
export function ExportDialog({
	row,
	org,
	scope,
	onScope,
	onClose,
}: {
	row: EvidenceListRow;
	org: string;
	scope: ExportScope;
	onScope: (scope: ExportScope) => void;
	onClose: () => void;
}) {
	const t = useTranslations("evidence.exportWindow");
	const locale = useFormatLocale();
	const zone = useDisplayZone();
	const groupId = useId();
	const [refusal, setRefusal] = useState<string | null>(null);
	const prepare = useActionMutation(prepareEvidenceExportAction, {
		// Preparing a bundle changes nothing any list shows; the result is this window's ready state.
		invalidates: [],
		outcome: { on: "screen" },
		onRefusal: (error) => setRefusal(error.message),
	});
	const ready = prepare.data ?? null;
	const env = `${row.projectName} / ${row.environmentName}`;

	if (ready) {
		return (
			<EvidenceDialog size="lg" onClose={onClose}>
				<EvidenceDialogHeader title={t("readyTitle")} scope={t("subtitle")} />
				<EvidenceDialogBody>
					<div className="flex items-start gap-4 rounded-md border border-border px-4 py-4">
						<FileArchive className="mt-0.5 size-5 shrink-0 text-text-secondary" aria-hidden />
						<div className="min-w-0">
							<p className="truncate font-mono text-ui-md text-text-primary">{ready.fileName}</p>
							<p className="mt-1 text-ui-sm text-text-secondary">
								{t("readyCounts", { environments: ready.environments, receipts: ready.receipts })} ·{" "}
								{formatBytes(ready.sizeBytes)}
							</p>
							<p className="mt-1 text-ui-sm text-text-secondary">
								{t("readyExpires", { when: formatRecentDate(ready.expiresAt, "datetime", undefined, zone, locale) })}
							</p>
						</div>
					</div>
				</EvidenceDialogBody>
				<EvidenceDialogFooter aside={t("recorded")}>
					<Button variant="outline" onClick={onClose}>
						{t("close")}
					</Button>
					<Button
						nativeButton={false}
						render={<a href={`${globalHref(org, "evidence")}/export/${encodeURIComponent(ready.token)}`} download={ready.fileName} />}
					>
						{t("download")}
					</Button>
				</EvidenceDialogFooter>
			</EvidenceDialog>
		);
	}

	const options: { value: ExportScope; title: string; body: string }[] = [
		{ value: "env", title: t("scope.env.title", { env }), body: t("scope.env.body") },
		{ value: "prod", title: t("scope.prod.title"), body: t("scope.prod.body") },
		{ value: "all", title: t("scope.all.title"), body: t("scope.all.body") },
	];

	return (
		<EvidenceDialog size="xl" onClose={onClose}>
			<EvidenceDialogHeader title={t("title")} scope={t("subtitle")} />
			<EvidenceDialogBody className="grid gap-6 space-y-0 md:grid-cols-[280px_minmax(0,1fr)]">
				<div className="space-y-6">
					<div
						role="radiogroup"
						aria-labelledby={groupId}
						onKeyDown={(e) => {
							// Arrow keys move the choice, as a radio group's do.
							const step = e.key === "ArrowDown" || e.key === "ArrowRight" ? 1 : e.key === "ArrowUp" || e.key === "ArrowLeft" ? -1 : 0;
							if (!step) return;
							e.preventDefault();
							const i = options.findIndex((o) => o.value === scope);
							const next = options[(i + step + options.length) % options.length];
							if (next) {
								onScope(next.value);
								e.currentTarget.querySelector<HTMLButtonElement>(`[data-scope="${next.value}"]`)?.focus();
							}
						}}
					>
						<p id={groupId} className={GROUP_LABEL}>
							{t("includeLabel")}
						</p>
						<div className="space-y-2">
							{options.map((o) => (
								<button
									key={o.value}
									type="button"
									role="radio"
									data-scope={o.value}
									aria-checked={scope === o.value}
									tabIndex={scope === o.value ? 0 : -1}
									onClick={() => {
										setRefusal(null);
										onScope(o.value);
									}}
									className={cn(
										"block w-full rounded-md border px-3 py-2.5 text-left transition-colors focus-visible:outline-2 focus-visible:outline-ring",
										scope === o.value ? "border-foreground bg-surface-sunken" : "border-border hover:border-border-strong",
									)}
								>
									<span className="block text-ui-md text-text-primary">{o.title}</span>
									<span className="mt-0.5 block text-ui-sm text-text-secondary">{o.body}</span>
								</button>
							))}
						</div>
					</div>
					<div>
						<p className={GROUP_LABEL}>{t("filesLabel")}</p>
						<ul className="space-y-1 font-mono text-ui-sm text-text-secondary">
							{FILES.map((f) => (
								<li key={f}>{t(`file.${f}.name`)}</li>
							))}
						</ul>
					</div>
				</div>
				<div className="min-w-0 space-y-6">
					<div>
						<p className={GROUP_LABEL}>{t("holdsLabel")}</p>
						<dl className="divide-y divide-border rounded-md border border-border">
							{FILES.map((f) => (
								<div key={f} className="grid gap-1 px-4 py-2.5 sm:grid-cols-[160px_minmax(0,1fr)] sm:gap-4">
									<dt className="font-mono text-ui-sm text-text-primary">{t(`file.${f}.name`)}</dt>
									<dd className="text-ui-md text-text-secondary">{t(`file.${f}.body`)}</dd>
								</div>
							))}
						</dl>
					</div>
					<div>
						<p className={GROUP_LABEL}>{t("checkLabel")}</p>
						<ol className="list-decimal space-y-1 pl-5 text-ui-md text-text-secondary">
							<li>{t("check.one")}</li>
							<li>{t("check.two")}</li>
							<li>{t("check.three")}</li>
						</ol>
					</div>
					{refusal ? (
						<p role="alert" className="text-ui-md text-destructive">
							{refusal}
						</p>
					) : null}
				</div>
			</EvidenceDialogBody>
			<EvidenceDialogFooter aside={t("recorded")}>
				<Button variant="outline" onClick={onClose}>
					{t("cancel")}
				</Button>
				<Button
					pending={prepare.isPending}
					onClick={() => {
						setRefusal(null);
						prepare.mutate(scope === "env" ? { scope, environmentId: row.environmentId } : { scope });
					}}
				>
					{prepare.isPending ? t("preparing") : t("prepare")}
				</Button>
			</EvidenceDialogFooter>
		</EvidenceDialog>
	);
}
