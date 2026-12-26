"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Settings · Agents (`/{org}/~/settings/agents`, AGT-L2 SPEC §3): the org's switches for agents and
// approvals — the kill switch, keeping agents off production, how long a request stays open, and the
// two Enterprise rows.
//
// ONE READ, `agents.policy`: the stored settings (a missing row is every default), who changed them
// last, and `canManage` — the PDP's answer to `org:manage_agents`. The page never guesses a
// permission: without the verb every control is disabled and an inline alert says why. Reading needs
// `org:view`, so a refusal means the viewer is no longer in the org.
//
// EACH CONTROL SAVES ON CHANGE through the one `updateAgentPolicy` action, optimistically, and the
// mutation rolls the cached read back on a refusal. There is no page-level Save: settings that save
// instantly beside a Save button confuse people about what is applied (spec §3, Interactions). One
// mutation serves every control and all of them wait while it is in flight, so two optimistic
// patches can never interleave.
//
// Turning agent access OFF asks first (`ConfirmAction level="confirm"`, registered in
// destructive-actions.yaml as `settings.agent-access.turn-off`); turning it on does not.
//
// THE ENTERPRISE ROWS. Outside Enterprise they are locked with "Available on Enterprise". On
// Enterprise they show the stored value, still disabled: their write path arrives with AGT-L14's
// entitlement (lib/agents/policy.ts), and a switch that moves and then snaps back would be worse
// than one that says it can't change yet. While the entitlement is unknown (`null`, the first paint)
// neither the value's consequence nor the upsell is shown.

import { formatRelative } from "@repo/format";
import { Alert, AlertDescription, AlertTitle } from "@repo/ui/alert";
import { Button } from "@repo/ui/button";
import { DisabledReason } from "@repo/ui/disabled-reason";
import { EmptyState } from "@repo/ui/empty";
import { RegionError } from "@repo/ui/region-error";
import { SectionHeading } from "@repo/ui/section-heading";
import { Switch } from "@repo/ui/switch";
import { cn } from "@repo/ui/utils";
import { useQuery } from "@tanstack/react-query";
import { Bot, Lock, Power } from "lucide-react";
import { type ReactNode, useId, useState } from "react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { updateAgentPolicy } from "@/app/server/actions/agents/policy";
import { ConfirmAction } from "@/components/confirm/confirm-action";
import { useFormatLocale } from "@/components/i18n/primitive-words";
import { AgentPolicySkeleton } from "@/components/settings/agents/agent-policy-skeleton";
import { useEntitlement } from "@/components/settings/enterprise-gate";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import { agentAppIdentity } from "@/lib/agents/catalog";
import type { AgentPolicyPatch } from "@/lib/agents/policy";
import { orpc } from "@/lib/rpc/client";
import type { AgentPolicyRead } from "@/lib/rpc/procedures/agents";
import { readRefusalOf, retryUnlessRefused } from "@/lib/rpc/refusal";
import { useWorkspaceStore } from "@/lib/stores/use-workspace-store";

/** The policy page's translator. */
type PolicyT = ReturnType<typeof useTranslations<"agent.policy">>;

/**
 * A consequence line: a short lead naming the state ("On.", "Off.", "Available on Enterprise.")
 * and the sentence saying what that state does. The page sets the lead in the primary ink.
 */
interface Consequence {
	lead: string;
	text: string;
}

/** The request-lifetime presets, in order (spec §3, O5); each one's label is `agent.policy.ttl.<minutes>`. */
const TTL_PRESETS = [15, 30, 60, 240, 1440] as const;

/** The kill switch's consequence line for its current value. */
function accessConsequence(on: boolean, t: PolicyT): Consequence {
	return { lead: on ? t("on") : t("off"), text: on ? t("accessOn") : t("accessOff") };
}

/** The no-production switch's consequence line for its current value. */
function noProdConsequence(on: boolean, t: PolicyT): Consequence {
	return { lead: on ? t("on") : t("off"), text: on ? t("noProdOn") : t("noProdOff") };
}

/** The different-approver consequence line for the edition and the current value. */
function differentApproverConsequence(entitled: boolean, on: boolean, t: PolicyT): Consequence {
	if (!entitled) return { lead: t("availableOnEnterpriseLead"), text: t("differentApproverNotEntitled") };
	return { lead: on ? t("on") : t("off"), text: on ? t("differentApproverOn") : t("differentApproverOff") };
}

/** The toast after each kind of change. */
function savedMessage(change: { agentAccessEnabled?: boolean; approvalTtlMinutes?: number }, t: PolicyT): string {
	if (change.agentAccessEnabled === true) return t("savedAccessOn");
	if (change.agentAccessEnabled === false) return t("savedAccessOff");
	if (change.approvalTtlMinutes !== undefined) return t("savedTtl");
	return t("saved");
}

/**
 * The footer's first sentence. `when` is already formatted (`formatRelative`); `name` is null when
 * the last changer has no name on record. Null for an org that never changed a default.
 */
function lastChangedLine(name: string | null, when: string | null, t: PolicyT): string | null {
	if (when === null) return null;
	return name ? t("lastChangedBy", { name, when }) : t("lastChanged", { when });
}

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

/** A consequence line, tied to its control by `id` (the control's `aria-describedby`). */
function ConsequenceLine({ id, consequence }: { id: string; consequence: Consequence | null }) {
	if (!consequence) return null;
	return (
		<p id={id} data-slot="consequence" className="col-span-full text-ui-sm text-text-secondary">
			<span className="font-medium text-text-primary">{consequence.lead}</span> {consequence.text}
		</p>
	);
}

/** The small "Enterprise" label beside an Enterprise row's title. */
function EnterpriseLabel() {
	const t = useTranslations("agent.policy");
	return (
		<span className="rounded-sm border border-border px-1.5 py-px text-ui-2xs font-medium tracking-wide text-text-secondary uppercase">
			{t("enterpriseLabel")}
		</span>
	);
}

/**
 * One switch row: title and body on the left, the switch on the right, the consequence line under
 * both. The switch's accessible name is the visible title and its description is the consequence.
 */
function SwitchRow({
	title,
	label,
	body,
	checked,
	disabled,
	disabledReason,
	consequence,
	onCheckedChange,
}: {
	title: ReactNode;
	/** The switch's accessible name: the visible title as text. */
	label: string;
	body: string;
	checked: boolean;
	disabled: boolean;
	/** Why the switch is disabled, when the page's read-only alert does not already say it. */
	disabledReason: string | null;
	consequence: Consequence | null;
	onCheckedChange: (next: boolean) => void;
}) {
	const consequenceId = useId();
	const control = (
		<Switch
			checked={checked}
			disabled={disabled}
			aria-label={label}
			aria-describedby={consequence ? consequenceId : undefined}
			onCheckedChange={(next) => onCheckedChange(next)}
		/>
	);
	return (
		<div className="grid grid-cols-[1fr_auto] items-start gap-x-6 gap-y-2 px-4 py-4">
			<div className="min-w-0 space-y-1">
				<div className="flex flex-wrap items-center gap-2 text-ui-md font-medium text-text-primary">{title}</div>
				<p className="text-ui-sm text-text-tertiary">{body}</p>
			</div>
			<div className="pt-0.5">
				{disabledReason ? <DisabledReason reason={disabledReason}>{control}</DisabledReason> : control}
			</div>
			<ConsequenceLine id={consequenceId} consequence={consequence} />
		</div>
	);
}

/** The settings card that holds a section's rows. */
function SettingsCard({ children }: { children: ReactNode }) {
	return <div className="divide-y divide-border rounded-sm border border-border bg-surface">{children}</div>;
}

/** The inverted banner shown while agent access is off, with Turn back on for a manager. */
function AccessOffBanner({ org, onTurnOn, busy }: { org: string; onTurnOn: (() => void) | null; busy: boolean }) {
	const t = useTranslations("agent.policy");
	return (
		<div
			role="status"
			data-slot="agent-access-off"
			className="flex flex-wrap items-center gap-3 rounded-sm bg-ink px-4 py-3 text-ui-md text-ink-foreground"
		>
			<Power aria-hidden className="size-4 shrink-0" />
			<p className="min-w-0 flex-1">
				<strong className="font-medium">{t("offBannerTitle")}</strong> {t("offBannerBody", { org })}
			</p>
			{onTurnOn ? (
				<Button
					size="sm"
					variant="outline"
					disabled={busy}
					onClick={onTurnOn}
					className="border-ink-foreground bg-ink-foreground text-ink hover:bg-ink-foreground hover:text-ink"
				>
					{t("turnBackOn")}
				</Button>
			) : null}
		</div>
	);
}

/** The agent policy page: the read's states, the banner, the three sections and the footer. */
export function AgentPolicyPage() {
	const t = useTranslations("agent.policy");
	const formatLocale = useFormatLocale();
	const options = orpc.agents.policy.queryOptions({ input: undefined, retry: retryUnlessRefused });
	const read = useQuery(options);
	const entitled = useEntitlement("agentPolicy");
	const orgName = useWorkspaceStore((s) => s.organizations.find((o) => o.id === s.activeOrgId)?.name ?? null);
	const org = orgName ?? t("thisOrganization");
	const [confirmingOff, setConfirmingOff] = useState(false);

	const save = useActionMutation(updateAgentPolicy, {
		outcome: { on: "screen" },
		invalidates: [orpc.agents.key()],
		optimistic: [{ key: options.queryKey, update: (current, patch) => withPolicyPatch(current, patch) }],
		onSuccess: (_settings, patch) => toast.success(savedMessage(patch, t)),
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

	const { settings, canManage } = read.data;
	const busy = save.isPending;
	const locked = !canManage || busy;
	const on = settings.agentAccessEnabled;
	const turnOn = () => save.submit({ agentAccessEnabled: true });

	// The Enterprise rows: never editable here (see the header), and why depends on the edition.
	const enterpriseReason = !canManage
		? null
		: entitled === true
			? t("enterpriseNotEditableYet")
			: entitled === false
				? t("availableOnEnterprise")
				: null;
	const allowed = settings.allowedOauthClientIds;
	const changed = lastChangedLine(
		settings.updatedBy?.name ?? null,
		settings.updatedAt ? formatRelative(settings.updatedAt, undefined, formatLocale) : null,
		t,
	);

	return (
		<div className="space-y-6">
			{on ? null : <AccessOffBanner org={org} onTurnOn={canManage ? turnOn : null} busy={busy} />}

			{canManage ? null : (
				<Alert role="status">
					<Lock aria-hidden />
					<AlertTitle>{t("readOnlyTitle")}</AlertTitle>
					<AlertDescription>
						<p>{t("readOnlyBody", { org })}</p>
					</AlertDescription>
				</Alert>
			)}

			<section aria-labelledby="agent-access-heading" className="space-y-3">
				<SectionHeading
					title={<span id="agent-access-heading">{t("accessHeading")}</span>}
					description={t("accessDescription")}
				/>
				<SettingsCard>
					<SwitchRow
						title={t("accessTitle", { org })}
						label={t("accessTitle", { org })}
						body={t("accessBody")}
						checked={on}
						disabled={locked}
						disabledReason={null}
						consequence={accessConsequence(on, t)}
						onCheckedChange={(next) => (next ? turnOn() : setConfirmingOff(true))}
					/>
					<SwitchRow
						title={t("noProdTitle")}
						label={t("noProdTitle")}
						body={t("noProdBody")}
						checked={settings.agentsMayNotApplyToProduction}
						disabled={locked || !on}
						disabledReason={canManage && !on ? t("noProdDisabledWhileOff") : null}
						consequence={noProdConsequence(settings.agentsMayNotApplyToProduction, t)}
						onCheckedChange={(next) => save.submit({ agentsMayNotApplyToProduction: next })}
					/>
				</SettingsCard>
			</section>

			<section aria-labelledby="approvals-heading" className="space-y-3">
				<SectionHeading
					title={<span id="approvals-heading">{t("approvalsHeading")}</span>}
					description={t("approvalsDescription")}
				/>
				<SettingsCard>
					<div className="space-y-2.5 px-4 py-4">
						<div className="space-y-1">
							<div className="text-ui-md font-medium text-text-primary">{t("ttlTitle")}</div>
							<p className="text-ui-sm text-text-tertiary">
								{t.rich("ttlBody", {
									strong: (chunks) => <strong className="font-medium text-text-primary">{chunks}</strong>,
								})}
							</p>
						</div>
						<div role="group" aria-label={t("ttlGroupLabel")} className="flex flex-wrap gap-1.5">
							{TTL_PRESETS.map((minutes) => {
								const pressed = settings.approvalTtlMinutes === minutes;
								return (
									<Button
										key={minutes}
										type="button"
										size="sm"
										variant="outline"
										aria-pressed={pressed}
										disabled={locked}
										onClick={() => {
											if (!pressed) save.submit({ approvalTtlMinutes: minutes });
										}}
										className={cn(pressed && "border-foreground bg-foreground text-background hover:bg-foreground hover:text-background")}
									>
										{t(`ttl.${minutes}`)}
									</Button>
								);
							})}
						</div>
						<p className="text-ui-sm text-text-tertiary">{t("ttlHint")}</p>
					</div>
					<SwitchRow
						title={
							<>
								{t("differentApproverTitle")}
								<EnterpriseLabel />
							</>
						}
						label={t("differentApproverTitle")}
						body={t("differentApproverBody")}
						checked={settings.requireDifferentApprover}
						disabled
						disabledReason={enterpriseReason}
						consequence={
							entitled === null ? null : differentApproverConsequence(entitled, settings.requireDifferentApprover, t)
						}
						onCheckedChange={() => {}}
					/>
				</SettingsCard>
			</section>

			<section aria-labelledby="allowed-apps-heading" className="space-y-3">
				<SectionHeading
					title={<span id="allowed-apps-heading">{t("allowedAppsTitle")}</span>}
					description={t("allowedAppsDescription", { org })}
					actions={<EnterpriseLabel />}
				/>
				<SettingsCard>
					<div className="flex flex-wrap items-start justify-between gap-3 px-4 py-4">
						<div className="min-w-0 space-y-1">
							{allowed === null ? (
								<>
									<div className="text-ui-md font-medium text-text-primary">{t("allowedAppsAny")}</div>
									<p className="text-ui-sm text-text-tertiary">{t("allowedAppsAnyBody")}</p>
								</>
							) : (
								<ul aria-label={t("allowedAppsTitle")} className="space-y-1 text-ui-md text-text-primary">
									{allowed.map((clientId) => (
										<li key={clientId}>{agentAppIdentity({ clientId, name: null, icon: null }).name}</li>
									))}
								</ul>
							)}
						</div>
						<DisabledReason reason={enterpriseReason}>
							<Button size="sm" variant="outline" disabled>
								{t("allowedAppsLimit")}
							</Button>
						</DisabledReason>
					</div>
				</SettingsCard>
			</section>

			<p className="text-ui-sm text-text-tertiary">{changed ? `${changed} ${t("activityNote")}` : t("activityNote")}</p>

			<ConfirmAction
				open={confirmingOff}
				onOpenChange={setConfirmingOff}
				title={t("turnOffTitle", { org })}
				description={t("turnOffDescription")}
				confirmLabel={t("turnOffConfirm")}
				pendingLabel={t("turnOffPending")}
				severity={{ level: "confirm" }}
				mutation={save}
				variables={confirmingOff ? { agentAccessEnabled: false } : null}
			/>
		</div>
	);
}
