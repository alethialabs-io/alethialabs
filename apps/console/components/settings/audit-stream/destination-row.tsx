"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// One audit-stream destination on Settings › Activity (EDN-E8-UI, #8655): name, kind, where it goes,
// a StatusBadge, the delivery facts, the owner's pause Switch and an overflow menu (Edit, Re-validate,
// Copy destination id, Delete). A failing or stopped row shows its last error inline, and a stopped
// one makes "Fix settings" its first action.
//
// WHO MAY DO WHAT is decided by the server and only mirrored here: pausing and deleting are always
// allowed to people who manage members, also after the plan lapses (Q20/Q36); resuming, editing and
// re-validating need the `auditStream` entitlement, so on a lapsed organization they are DISABLED
// WITH THE REASON, never hidden. Pause keeps a confirmation (#8655 Q4); resume runs at once.
//
// Re-validating does not probe the destination — AWS, Splunk and Datadog answer only on the next
// real send — so its copy promises "tried at once", never "works".

import { copyText } from "@repo/ui/copy-text";
import { Button } from "@repo/ui/button";
import { DisabledReason } from "@repo/ui/disabled-reason";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@repo/ui/dropdown-menu";
import { StatusBadge } from "@repo/ui/status-badge";
import { Switch } from "@repo/ui/switch";
import { MoreHorizontal } from "lucide-react";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import { useState } from "react";
import { notify } from "@repo/ui/notify";
import {
	deleteAuditStreamDestination,
	revalidateAuditStreamDestination,
	setAuditStreamDestinationEnabled,
} from "@/app/server/actions/audit-stream";
import { ConfirmAction } from "@/components/confirm/confirm-action";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import type { AuditStreamDestinationView } from "@/lib/audit-stream/destinations";
import { orpc } from "@/lib/rpc/client";
import {
	badgeOf,
	deletionDescription,
	deliveryFacts,
	gapsHref,
	KIND_LABEL,
	pauseDescription,
	targetOf,
} from "./audit-stream-copy";

/** The props of {@link DestinationRow}. */
export interface DestinationRowProps {
	destination: AuditStreamDestinationView;
	/** Whether the plan includes streaming: resume, edit and re-validate need it. */
	entitled: boolean;
	orgSlug: string;
	/** The instant relative times are measured against. */
	now: Date;
	/** Opens the sheet on this destination (edit, or view on a lapsed plan). */
	onOpen: () => void;
}

/** One destination row. */
export function DestinationRow({ destination: dest, entitled, orgSlug, now, onOpen }: DestinationRowProps) {
	const [confirming, setConfirming] = useState<"pause" | "delete" | null>(null);
	const [refusal, setRefusal] = useState<string | null>(null);
	const keys = [orpc.auditStream.key()];
	const t = useTranslations("access.audit.row");
	const tSection = useTranslations("access.audit.section");
	const locale = useLocale();

	const revalidate = useActionMutation(revalidateAuditStreamDestination, {
		invalidates: keys,
		outcome: { on: "screen" }, // the row's status shows the check's answer
		// The check's refusal (the address now resolves privately, the plan lapsed) stays on the row.
		onRefusal: (error) => setRefusal(error.message),
		onEntitlement: (_feature, message) => setRefusal(message),
		// No toast: the row's status is the answer (SPEC §2 row 1).
		onSuccess: () => setRefusal(null),
	});
	const toggle = useActionMutation(setAuditStreamDestinationEnabled, {
		invalidates: keys,
		outcome: { on: "screen" },
		onEntitlement: (_feature, message) => setRefusal(message),
	});
	const remove = useActionMutation(deleteAuditStreamDestination, {
		invalidates: keys,
		outcome: { on: "screen" },
	});

	const badge = badgeOf(dest, locale);
	const { fact, note } = deliveryFacts(dest, now, locale);
	const upsell = entitled ? null : tSection("upsell");
	const troubled = dest.enabled && dest.state !== "active";
	const stopped = dest.enabled && dest.state === "invalid";
	const failing = dest.enabled && dest.state === "failing";

	/** The Switch: off asks first; on (resume) runs straight away. */
	const onToggle = (next: boolean) => {
		if (toggle.isPending) return;
		if (!next) setConfirming("pause");
		else {
			setRefusal(null);
			toggle.submit({ id: dest.id, enabled: true });
		}
	};

	const revalidateButton = (label: string) => (
		<DisabledReason reason={upsell}>
			<Button
				type="button"
				size="sm"
				variant="outline"
				pending={revalidate.isPending}
				onClick={() => {
					setRefusal(null);
					revalidate.submit({ id: dest.id });
				}}
			>
				{revalidate.isPending ? t("revalidating") : label}
			</Button>
		</DisabledReason>
	);

	return (
		<li data-list-item className="space-y-2 border-t border-border px-4 py-3.5 first:border-t-0">
			<div className="flex flex-col gap-3 sm:flex-row sm:items-start">
				<div className="min-w-0 flex-1 space-y-1">
					<div className="flex flex-wrap items-center gap-2">
						<span className="text-ui-md font-medium text-text-primary">{dest.name}</span>
						<span className="text-ui-sm text-text-tertiary">{KIND_LABEL[dest.kind]}</span>
						<StatusBadge status={badge.status} tier={badge.tier} label={badge.label} />
					</div>
					<p className="break-all font-mono text-ui-sm text-text-secondary">{targetOf(dest.config, locale)}</p>
					<p className="text-ui-sm text-text-secondary">{fact}</p>
					{note ? <p className="text-ui-sm text-text-secondary">{note}</p> : null}
					{!dest.enabled && !entitled ? (
						<p className="text-ui-sm text-text-secondary">{t("resumeNeeds")}</p>
					) : null}
				</div>
				<div className="flex shrink-0 items-center gap-2">
					<DisabledReason reason={!dest.enabled ? upsell : null}>
						<Switch
							aria-label={t("streamingTo", { name: dest.name })}
							checked={dest.enabled}
							disabled={toggle.isPending}
							onCheckedChange={onToggle}
						/>
					</DisabledReason>
					<DropdownMenu>
						<DropdownMenuTrigger
							render={
								<Button variant="ghost" size="icon" className="size-8" aria-label={t("moreActions", { name: dest.name })}>
									<MoreHorizontal />
								</Button>
							}
						/>
						<DropdownMenuContent align="end">
							<DropdownMenuItem onSelect={onOpen}>{entitled ? t("edit") : t("viewSettings")}</DropdownMenuItem>
							<DropdownMenuItem
								disabledReason={upsell}
								onSelect={() => {
									setRefusal(null);
									revalidate.submit({ id: dest.id });
								}}
							>
								{t("revalidate")}
							</DropdownMenuItem>
							<DropdownMenuItem
								onSelect={() => {
									void copyText(dest.id).then((ok) =>
										// The menu closes on select, so there is no control left to turn into a check
										// mark (row 4); the copy is said once, briefly.
										ok
											? notify.done(t("idCopied"), { subject: `copy:${dest.id}` })
											: notify.problem(t("idCopyFailed"), { subject: `copy:${dest.id}` }),
									);
								}}
							>
								{t("copyId")}
							</DropdownMenuItem>
							{troubled ? (
								<DropdownMenuItem render={<Link href={`/${orgSlug}/~/alerts`} />}>
									{t("alert")}
								</DropdownMenuItem>
							) : null}
							<DropdownMenuSeparator />
							<DropdownMenuItem variant="destructive" onSelect={() => setConfirming("delete")}>
								{t("delete")}
							</DropdownMenuItem>
						</DropdownMenuContent>
					</DropdownMenu>
				</div>
			</div>

			{troubled && dest.lastError ? (
				<p className="rounded-md bg-surface-sunken px-3 py-2 text-ui-sm text-text-primary">
					<span className="text-text-secondary">{t("lastError")}</span>
					{dest.lastError}
				</p>
			) : null}
			{refusal ? (
				<p role="alert" className="text-ui-sm text-destructive">
					{refusal}
				</p>
			) : null}

			{stopped || failing ? (
				<div className="flex flex-wrap items-center gap-2">
					{stopped ? (
						<>
							<DisabledReason reason={upsell}>
								<Button type="button" size="sm" onClick={onOpen}>
									{t("fix")}
								</Button>
							</DisabledReason>
							{revalidateButton(t("revalidate"))}
						</>
					) : (
						<>
							{revalidateButton(t("retry"))}
							<DisabledReason reason={upsell}>
								<Button type="button" size="sm" variant="ghost" onClick={onOpen}>
									{t("edit")}
								</Button>
							</DisabledReason>
						</>
					)}
				</div>
			) : null}

			{dest.kind === "datadog" || !dest.enabled || troubled ? (
				<p className="text-ui-sm text-text-secondary">
					{t.rich("gaps", {
						link: (chunks) => (
							<Link href={gapsHref(orgSlug, dest.name)} className="underline underline-offset-2 hover:text-text-primary">
								{chunks}
							</Link>
						),
					})}
				</p>
			) : null}

			<ConfirmAction<{ id: string; enabled: boolean }>
				open={confirming === "pause"}
				onOpenChange={(open) => setConfirming(open ? "pause" : null)}
				title={t("pauseTitle", { name: dest.name })}
				description={pauseDescription(dest, locale)}
				confirmLabel={t("pauseConfirm")}
				pendingLabel={t("pausing")}
				severity={{ level: "confirm" }}
				mutation={toggle}
				variables={confirming === "pause" ? { id: dest.id, enabled: false } : null}
			/>
			<ConfirmAction<{ id: string }>
				open={confirming === "delete"}
				onOpenChange={(open) => setConfirming(open ? "delete" : null)}
				title={t("deleteTitle", { name: dest.name })}
				description={deletionDescription(dest, locale)}
				confirmLabel={t("deleteConfirm")}
				pendingLabel={t("deleting")}
				severity={{ level: "confirm" }}
				mutation={remove}
				variables={confirming === "delete" ? { id: dest.id } : null}
			/>
		</li>
	);
}
