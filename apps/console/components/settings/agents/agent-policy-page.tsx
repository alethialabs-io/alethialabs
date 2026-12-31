"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Settings · Agents (`/{org}/~/settings/agents`), built to the org-settings design of 2026-12-31
// (agents Δ1–Δ5, signed off that day): the kill switch, keeping agents off production and how long a
// request stays open.
//
// ONE READ, `agents.policy`: the stored settings (a missing row is every default), who changed them
// last, `canManage` (the PDP's answer to `org:manage_agents`), the org's name, whether the plan has
// the Enterprise agent controls, and — for a viewer without the verb — who holds it. Everything that
// decides what is drawn comes from that read, which the route awaits on the server, so the first
// paint and the hydrating browser draw the same page. The page never guesses a permission: the server
// action re-checks `org:manage_agents` on every write, and this page only mirrors that answer.
//
// EACH ROW SAYS ONE SENTENCE, true for its current value (Δ1): the old static body and its "On."
// line are one sentence now. With access off the switch is the one control (Δ3): no banner, and
// Keep agents off production keeps its stored value, disabled, saying how to change it.
//
// EACH CONTROL SAVES ON CHANGE through the one `updateAgentPolicy` action, optimistically, and the
// mutation rolls the cached read back on a failure. There is no page-level Save. All controls wait
// while a save is in flight, so two optimistic patches can never interleave. A failed save is said
// under the card whose control was used; a failed turn-off is said inside its confirmation, which
// stays open.
//
// Turning agent access OFF asks first (`ConfirmAction level="confirm"`, registered in
// destructive-actions.yaml as `settings.agent-access.turn-off`); turning it on does not.
//
// THE ENTERPRISE CONTROLS (Δ2). "Require a different person to approve" and "Allowed agent apps"
// have no write path yet (AGT-L14), so on Enterprise they are not drawn at all: a switch that cannot
// move reads as broken. Outside Enterprise one line says what Enterprise adds, with Talk to sales.

import { formatMinutes } from "@repo/format";
import { Button } from "@repo/ui/button";
import { EmptyState } from "@repo/ui/empty";
import { Notice } from "@repo/ui/notice";
import { PageToolbar } from "@repo/ui/page-toolbar";
import { RegionError } from "@repo/ui/region-error";
import { Switch } from "@repo/ui/switch";
import { cn } from "@repo/ui/utils";
import { useQuery } from "@tanstack/react-query";
import { Bot } from "lucide-react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { type ReactNode, useId, useState } from "react";
import { updateAgentPolicy } from "@/app/server/actions/agents/policy";
import { ConfirmAction } from "@/components/confirm/confirm-action";
import { TalkToSalesButton } from "@/components/enterprise/talk-to-sales-sheet";
import { SettingsSection } from "@/components/settings/settings-ui";
import { useHolderPhrase } from "@/components/settings/tokens/token-holders";
import { AgentPolicySkeleton } from "@/components/settings/agents/agent-policy-skeleton";
import { useRelativeTime } from "@/components/time/relative-time";
import { RegionNotice, useRegionNotice } from "@/lib/actions/region-notice";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import type { AgentPolicyPatch } from "@/lib/agents/policy";
import { orpc } from "@/lib/rpc/client";
import type { AgentPolicyRead } from "@/lib/rpc/procedures/agents";
import { readRefusalOf, retryUnlessRefused } from "@/lib/rpc/refusal";

/** The request-lifetime presets, in order; each one's label is `agent.policy.ttl.<minutes>`. */
const TTL_PRESETS = [15, 30, 60, 240, 1440] as const;

/** Whether `minutes` is one of the presets, so it has a label in the catalogue. */
function isPreset(minutes: number): minutes is (typeof TTL_PRESETS)[number] {
	return TTL_PRESETS.some((preset) => preset === minutes);
}

/** Which card's control a save came from: its failure is said under that card. */
type SaveOrigin = "access" | "approvals";

/** Narrows a cached value to the policy read. */
function isPolicyRead(value: unknown): value is AgentPolicyRead {
	return (
		typeof value === "object" &&
		value !== null &&
		"settings" in value &&
		typeof value.settings === "object" &&
		value.settings !== null &&
		"canManage" in value
	);
}

/**
 * The policy read with `patch` applied — the optimistic update. A value that is not the read
 * (nothing cached yet) is returned as it is; only the toggles the patch names move.
 */
export function withPolicyPatch(current: unknown, patch: AgentPolicyPatch): unknown {
	if (!isPolicyRead(current)) return current;
	const s = current.settings;
	return {
		...current,
		settings: {
			...s,
			agentAccessEnabled: patch.agentAccessEnabled ?? s.agentAccessEnabled,
			agentsMayNotApplyToProduction: patch.agentsMayNotApplyToProduction ?? s.agentsMayNotApplyToProduction,
			approvalTtlMinutes: patch.approvalTtlMinutes ?? s.approvalTtlMinutes,
		},
	};
}

/**
 * One switch row (Δ1): the title and the switch, and under the title the one sentence that is true
 * for the current value. The switch is named by the title and described by the sentence.
 */
function SwitchRow({
	title,
	sentence,
	checked,
	disabled,
	onCheckedChange,
}: {
	title: string;
	sentence: ReactNode;
	checked: boolean;
	disabled: boolean;
	onCheckedChange: (next: boolean) => void;
}) {
	const sentenceId = useId();
	return (
		<div className="flex items-start justify-between gap-6 p-4">
			<div className="flex min-w-0 flex-col gap-1">
				<div className="text-ui-md font-medium text-text-primary">{title}</div>
				<p id={sentenceId} data-slot="consequence" className="max-w-[72ch] text-ui-sm text-text-tertiary">
					{sentence}
				</p>
			</div>
			<Switch
				checked={checked}
				disabled={disabled}
				aria-label={title}
				aria-describedby={sentenceId}
				onCheckedChange={(next) => onCheckedChange(next)}
			/>
		</div>
	);
}

/** The settings card that holds a section's rows. */
function SettingsCard({ children }: { children: ReactNode }) {
	return <div className="divide-y divide-border rounded-sm border border-border bg-surface">{children}</div>;
}

/**
 * The request-lifetime presets: a segmented row of toggle buttons with `aria-pressed`, acting on
 * click. Not `@repo/ui/segmented-control`: that one is sized for two or three short codes at 11px and
 * has no disabled state, and this row carries five labels at the body rung and is disabled read-only.
 */
function TtlPresets({
	label,
	value,
	disabled,
	labelOf,
	onChange,
}: {
	label: string;
	value: number;
	disabled: boolean;
	labelOf: (minutes: (typeof TTL_PRESETS)[number]) => string;
	onChange: (minutes: number) => void;
}) {
	return (
		<div role="group" aria-label={label} className="inline-flex w-fit flex-wrap rounded-md border border-border bg-surface-sunken p-0.5">
			{TTL_PRESETS.map((minutes) => {
				const pressed = value === minutes;
				return (
					<button
						key={minutes}
						type="button"
						aria-pressed={pressed}
						disabled={disabled}
						onClick={() => {
							if (!pressed) onChange(minutes);
						}}
						className={cn(
							"h-7 rounded-sm px-3 text-ui-sm whitespace-nowrap transition-colors duration-[var(--dur-1)] ease-[var(--ease)]",
							pressed ? "bg-surface font-medium text-text-primary shadow-sm" : "text-text-secondary",
							!pressed && !disabled && "hover:text-text-primary",
							// Disabled (a save in flight): the chosen value keeps its ink, so it still reads as chosen.
							disabled && "cursor-not-allowed",
							disabled && !pressed && "text-text-disabled",
						)}
					>
						{labelOf(minutes)}
					</button>
				);
			})}
		</div>
	);
}

/** The agent policy page: the read's states, then the toolbar, the two sections and the footer. */
export function AgentPolicyPage() {
	const rel = useRelativeTime();
	const t = useTranslations("agent.policy");
	const { org: orgSlug } = useParams<{ org: string }>();
	const options = orpc.agents.policy.queryOptions({ input: undefined, retry: retryUnlessRefused });
	const read = useQuery(options);
	const [confirmingOff, setConfirmingOff] = useState(false);
	const [origin, setOrigin] = useState<SaveOrigin>("access");
	// What a failed save leaves as it was, said first in the notice: "A request still stays open for 1 hour: …".
	const [failedContext, setFailedContext] = useState<string | null>(null);
	// A failed save is said under the card whose control was used; a failed turn-off inside its dialog.
	const pageRegion = useRegionNotice();
	const offRegion = useRegionNotice();
	const managers = useHolderPhrase(read.data?.managers ?? null);

	const save = useActionMutation(updateAgentPolicy, {
		outcome: { on: "screen" },
		invalidates: [orpc.agents.key()],
		optimistic: [{ key: options.queryKey, update: (current, patch) => withPolicyPatch(current, patch) }],
		region: pageRegion,
	});
	const turnOff = useActionMutation(updateAgentPolicy, {
		outcome: { on: "screen" },
		invalidates: [orpc.agents.key()],
		optimistic: [{ key: options.queryKey, update: (current, patch) => withPolicyPatch(current, patch) }],
		region: offRegion,
	});

	if (readRefusalOf(read.error) === "forbidden") {
		return (
			<EmptyState
				className="border border-border bg-surface"
				icon={<Bot />}
				title={t("refusedTitle")}
				description={t("refusedBody")}
			/>
		);
	}
	if (read.isError && read.data === undefined) {
		return <RegionError title={t("errorTitle")} description={t("errorBody")} onRetry={() => void read.refetch()} />;
	}
	if (read.data === undefined) return <AgentPolicySkeleton />;

	const { settings, canManage, entitled } = read.data;
	const org = read.data.orgName ?? t("thisOrganization");
	const busy = save.isPending || turnOff.isPending;
	const locked = !canManage || busy;
	const on = settings.agentAccessEnabled;
	const noProd = settings.agentsMayNotApplyToProduction;

	/** A preset's plain label ("1 hour"), for a sentence. */
	const plainTtl = (minutes: number) => (isPreset(minutes) ? t(`ttlPlain.${minutes}`) : formatMinutes(minutes));

	/** What stays as it was if `patch` fails, as the notice's first sentence. */
	const contextOf = (patch: AgentPolicyPatch): string | null => {
		if (patch.approvalTtlMinutes !== undefined) {
			return t("failedTtl", { from: plainTtl(settings.approvalTtlMinutes), to: plainTtl(patch.approvalTtlMinutes) });
		}
		if (patch.agentsMayNotApplyToProduction !== undefined) {
			return patch.agentsMayNotApplyToProduction ? t("failedNoProdOn") : t("failedNoProdOff");
		}
		return patch.agentAccessEnabled === true ? t("failedAccessOn") : null;
	};

	/** Saves `patch`, saying a failure under the card `from`, led by what stays as it was. */
	const submit = (from: SaveOrigin, patch: AgentPolicyPatch) => {
		pageRegion.clear();
		setOrigin(from);
		setFailedContext(contextOf(patch));
		save.submit(patch);
	};

	const strong = (chunks: ReactNode) => <strong className="font-medium text-text-primary">{chunks}</strong>;
	const accessSentence = on ? t("accessOn") : t.rich("accessOff", { strong });
	// With access off a manager is told how to change it; a read-only viewer, who cannot turn access
	// on, is told what the stored value does instead.
	const noProdSentence =
		!on && canManage ? t("noProdDisabledWhileOff") : noProd ? t("noProdOn") : t("noProdOff");
	const changedBy = settings.updatedBy?.name ?? null;
	const changedAt = settings.updatedAt ? rel(settings.updatedAt) : null;
	const activityLink = (chunks: ReactNode) => (
		<Link
			href={`/${orgSlug}/~/settings/activity`}
			className="text-text-secondary underline underline-offset-[3px] hover:text-text-primary"
		>
			{chunks}
		</Link>
	);

	return (
		<div>
			<PageToolbar className="mb-6" description={t("description", { org })} />

			{canManage ? null : (
				// Read-only (Δ5): one sentence at the top naming who can change these, not a reason per control.
				<Notice tone="info" className="mb-5">
					{managers
						? t("readOnlyNamed", { names: managers.names, more: managers.more, total: managers.total })
						: t("readOnlyUnnamed", { org })}
				</Notice>
			)}

			<SettingsSection title={t("accessHeading")}>
				<SettingsCard>
					<SwitchRow
						title={t("accessTitle", { org })}
						sentence={accessSentence}
						checked={on}
						disabled={locked}
						onCheckedChange={(next) => {
							if (next) submit("access", { agentAccessEnabled: true });
							else {
								offRegion.clear();
								setConfirmingOff(true);
							}
						}}
					/>
					<SwitchRow
						title={t("noProdTitle")}
						sentence={noProdSentence}
						checked={noProd}
						disabled={locked || !on}
						onCheckedChange={(next) => submit("access", { agentsMayNotApplyToProduction: next })}
					/>
				</SettingsCard>
				{origin === "access" ? <RegionNotice handle={pageRegion} context={failedContext} className="mt-3" /> : null}
			</SettingsSection>

			<SettingsSection title={t("approvalsHeading")}>
				<SettingsCard>
					<div className="flex flex-col gap-2.5 p-4">
						<div className="text-ui-md font-medium text-text-primary">{t("ttlTitle")}</div>
						<p className="max-w-[72ch] text-ui-sm text-text-tertiary">{t("ttlBody")}</p>
						{canManage ? (
							<TtlPresets
								label={t("ttlGroupLabel")}
								value={settings.approvalTtlMinutes}
								disabled={locked}
								labelOf={(minutes) => t(`ttl.${minutes}`)}
								onChange={(minutes) => submit("approvals", { approvalTtlMinutes: minutes })}
							/>
						) : (
							// Read-only: the value as text, not five disabled buttons whose chosen one is hard to tell.
							<p data-slot="ttl-value" className="text-ui-md font-medium text-text-primary">
								{isPreset(settings.approvalTtlMinutes)
									? t(`ttl.${settings.approvalTtlMinutes}`)
									: formatMinutes(settings.approvalTtlMinutes)}
							</p>
						)}
					</div>
				</SettingsCard>
				{origin === "approvals" ? <RegionNotice handle={pageRegion} context={failedContext} className="mt-3" /> : null}
			</SettingsSection>

			{entitled ? null : (
				// Δ2: one line for what Enterprise adds, in place of two locked rows and their two upsells.
				<p data-slot="enterprise-upsell" className="mb-6 text-ui-sm text-text-tertiary">
					{t("enterpriseAdds")}{" "}
					<TalkToSalesButton
						need={t("salesNeed")}
						variant="link"
						className="h-auto p-0 align-baseline text-ui-sm font-normal text-text-secondary underline underline-offset-[3px] hover:text-text-primary"
					>
						{t("talkToSales")}
					</TalkToSalesButton>
				</p>
			)}

			<p className="text-ui-sm text-text-tertiary">
				{changedAt === null
					? t.rich("activityNote", { link: activityLink })
					: changedBy
						? t.rich("lastChangedBy", { name: changedBy, when: changedAt, link: activityLink })
						: t.rich("lastChanged", { when: changedAt, link: activityLink })}
			</p>

			<ConfirmAction
				open={confirmingOff}
				onOpenChange={(next) => {
					if (!next) offRegion.clear();
					setConfirmingOff(next);
				}}
				title={t("turnOffTitle", { org })}
				description={t("turnOffDescription")}
				confirmLabel={t("turnOffConfirm")}
				pendingLabel={t("turnOffPending")}
				severity={{ level: "confirm" }}
				// The footer's "Turn off agent access" is the retry: the notice offers no second button for it.
				notice={<RegionNotice handle={offRegion} retry={false} />}
				mutation={turnOff}
				variables={confirmingOff ? { agentAccessEnabled: false } : null}
			/>
		</div>
	);
}
