"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// DEPLOY A REVIEWED PLAN (Jobs design §4). The plan's changes, cost, checks and digest once more, then
// where it runs: any available runner (the default), a named one, or one that cannot take it right
// now (shown, disabled, with why). The person's click is the approval and is recorded on the
// receipt, so the dialog says so. The runner rules are the picker's (`runnerPickerConfirmReason`,
// components/runners/runner-select-popover.tsx); this only moves them into a dialog body.

import { formatMonthlyDelta } from "@repo/format";
import { Button } from "@repo/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@repo/ui/dialog";
import { Skeleton } from "@repo/ui/skeleton";
import { cn } from "@repo/ui/utils";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useId, useState } from "react";
import { runnerPickerConfirmReason } from "@/components/runners/runner-select-popover";
import type { ChangeKind } from "@/lib/jobs/changes";
import { useRunnersQuery } from "@/lib/query/use-runners-query";
import { orpc } from "@/lib/rpc/client";

/** The order and words of the change kinds, as the Changes tab groups them. */
const KINDS: readonly ChangeKind[] = ["create", "update", "replace", "delete"];

/** The deploy dialog for plan `planId`. */
export function DeployDialog({
	open,
	onOpenChange,
	planId,
	digest,
	pending,
	onDeploy,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	planId: string;
	/** The plan file's SHA-256 from its receipt, or null when it has none. */
	digest: string | null;
	pending: boolean;
	onDeploy: (runnerId: string | null) => void;
}) {
	const t = useTranslations("jobs.deployDialog");
	const tPicker = useTranslations("runners.picker");
	const changes = useQuery({ ...orpc.jobs.changes.queryOptions({ input: { id: planId } }), enabled: open });
	const { data: runnersData, isError } = useRunnersQuery();
	const runners = runnersData?.runners ?? [];
	const confirmReason = runnerPickerConfirmReason(tPicker, { isError, runnerCount: runnersData ? runners.length : null });
	const [picked, setPicked] = useState<string | null>(null);
	// A pick whose runner went offline or away falls back to "any".
	const selected = picked !== null && runners.some((r) => r.id === picked && r.status === "ONLINE") ? picked : null;
	const group = useId();

	const plan = changes.data?.kind === "plan" ? changes.data : null;
	const counts = KINDS.map((k) => [k, plan?.resources.filter((r) => r.kind === k).length ?? 0] as const).filter(([, n]) => n > 0);
	const checks = plan?.verification?.counts ?? null;

	return (
		<Dialog open={open} onOpenChange={(next) => !pending && onOpenChange(next)}>
			<DialogContent className="max-w-lg" showCloseButton={false} data-slot="deploy-dialog">
				<DialogHeader>
					<DialogTitle>{t("title")}</DialogTitle>
					<DialogDescription>{t("description")}</DialogDescription>
				</DialogHeader>

				<dl className="space-y-1 rounded-md border border-border px-3 py-2 text-ui-sm">
					<div className="flex gap-3">
						<dt className="w-28 shrink-0 text-text-tertiary">{t("changes")}</dt>
						<dd className="text-text-primary">
							{changes.isPending ? (
								<Skeleton className="h-4 w-40" />
							) : counts.length === 0 ? (
								t("noChanges")
							) : (
								counts.map(([k, n]) => t(`kinds.${k}`, { count: n })).join(" · ")
							)}
						</dd>
					</div>
					{plan?.cost?.delta != null && (
						<div className="flex gap-3">
							<dt className="w-28 shrink-0 text-text-tertiary">{t("cost")}</dt>
							<dd className="text-text-primary">{formatMonthlyDelta(plan.cost.delta, "estimate", plan.cost.currency)}</dd>
						</div>
					)}
					{checks && (
						<div className="flex gap-3">
							<dt className="w-28 shrink-0 text-text-tertiary">{t("checks")}</dt>
							<dd className="text-text-primary">
								{checks.fail > 0 ? t("checksFailed", { count: checks.fail }) : t("checksPassed", { count: checks.pass })}
							</dd>
						</div>
					)}
					{digest && (
						<div className="flex gap-3">
							<dt className="w-28 shrink-0 text-text-tertiary">{t("digest")}</dt>
							<dd className="font-mono text-text-primary">{digest.slice(0, 8)}</dd>
						</div>
					)}
				</dl>

				<fieldset className="space-y-1">
					<legend className="mb-1 text-ui-sm font-medium text-text-primary">{t("runOn")}</legend>
					<label className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-ui-sm hover:bg-muted">
						<input type="radio" name={group} checked={selected === null} onChange={() => setPicked(null)} />
						<span className="text-text-primary">{t("anyRunner")}</span>
						<span className="text-text-tertiary">{t("recommended")}</span>
					</label>
					{runners.map((r) => {
						const online = r.status === "ONLINE";
						return (
							<label
								key={r.id}
								className={cn(
									"flex items-center gap-2 rounded-md px-2 py-1.5 text-ui-sm",
									online ? "cursor-pointer hover:bg-muted" : "cursor-not-allowed",
								)}
							>
								<input
									type="radio"
									name={group}
									disabled={!online}
									checked={selected === r.id}
									onChange={() => setPicked(r.id)}
								/>
								<span className={online ? "text-text-primary" : "text-text-disabled"}>{r.name}</span>
								{!online && <span className="text-text-tertiary">{t(r.status === "DRAINING" ? "runnerDraining" : "runnerOffline")}</span>}
							</label>
						);
					})}
					{confirmReason && <p className="px-2 text-ui-sm text-text-secondary">{confirmReason}</p>}
				</fieldset>

				<p className="text-ui-sm text-text-secondary">{t("approval")}</p>

				<DialogFooter>
					<Button variant="outline" size="sm" onClick={() => onOpenChange(false)} disabled={pending} autoFocus>
						{t("keep")}
					</Button>
					<Button size="sm" onClick={() => onDeploy(selected)} disabled={confirmReason !== null || pending} pending={pending}>
						{pending ? t("deploying") : t("deploy")}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
