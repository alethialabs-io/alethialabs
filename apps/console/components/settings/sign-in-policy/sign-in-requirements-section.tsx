"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// SETTINGS › SSO › SIGN-IN REQUIREMENTS (EDN-E9-UI, #8656): what every member of the organization must
// do to sign in — a second factor (any, or passkeys only), MFA at the identity provider, and how long
// a session lives — as the signed-off design draws it (management design/second-factor-2026-12-05),
// with the maintainer's answers on #8656.
//
// - It renders ABOVE the SSO upsell for every plan (Q1): requiring a second factor is Pro and up,
//   while single sign-on is not.
// - The three switches use E5-UI's settings row (Q12): a StatusBadge says where each stands and ONE
//   button says what pressing it does ("Turn on…" / "Turn off…"), each behind a confirmation. The
//   lifetimes stay a form with one Save, presets plus "Custom…" (Q6), confirmed only when a lifetime
//   gets shorter. The instance default is the running auth server's own lifetime (Q7).
// - Tightening names who it steps up (`wouldStepUp`), counted under the setting it proposes (Q11): the
//   passkeys-only confirmation asks the read with `proposedPhishingResistantOnly: true`.
// - The module's refusals are shown at the top of the section in its own words. An owner told to hold
//   the factor they would require gets one action that opens Account settings at Sign-in security; a
//   plan refusal gets the way to Billing.
// - A member (`canEdit` false) reads the values as text and badges, with no control and no list. A
//   lapsed plan keeps what it set enforced and offers only the relaxing move.
//
// The server decides every rule; a control disabled here carries the reason, and the write re-checks.

import { Alert, AlertDescription } from "@repo/ui/alert";
import { Button } from "@repo/ui/button";
import { DisabledReason } from "@repo/ui/disabled-reason";
import { Form, FormControl, FormField, FormItem, FormLabel, FormMessage } from "@repo/ui/form";
import { Input } from "@repo/ui/input";
import { RegionError } from "@repo/ui/region-error";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@repo/ui/select";
import { StatusBadge } from "@repo/ui/status-badge";
import { zodResolver } from "@hookform/resolvers/zod";
import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { type ReactNode, useState } from "react";
import { type UseFormReturn, useForm, useWatch } from "react-hook-form";
import { toast } from "sonner";
import { z } from "zod";
import { updateSignInPolicy } from "@/app/server/actions/sign-in-policy";
import { ConfirmAction } from "@/components/confirm/confirm-action";
import { TalkToSalesSheet } from "@/components/enterprise/talk-to-sales-sheet";
import { AccountSettingsDialog } from "@/components/shell/account-settings-dialog";
import { PanelSkeleton } from "@/components/skeletons/page-skeletons";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import { orpc } from "@/lib/rpc/client";
import type { SignInPolicyBootstrap, SignInPolicyView } from "@/lib/rpc/procedures/sign-in-policy";
import { readRefusalOf, retryUnlessRefused } from "@/lib/rpc/refusal";
import { useWorkspaceStore } from "@/lib/stores/use-workspace-store";
import {
	SESSION_IDLE_MINUTES,
	SESSION_MAX_AGE_MINUTES,
	type SignInPolicyUpdateInput,
} from "@/lib/validations/sign-in-policy";
import {
	CUSTOM,
	IDLE_HINT,
	IDLE_PRESETS,
	idleLabel,
	type LifetimeChange,
	type LifetimePreset,
	lifetimeChangeLines,
	MAX_AGE_HINT,
	MAX_AGE_PRESETS,
	maxAgeLabel,
	PLAN_LABEL,
	POLICY_SWITCHES,
	type PolicySwitch,
	presetValueOf,
	shortens,
	SWITCH_COPY,
} from "./policy-copy";
import { StepUpList } from "./step-up-list";

/** The owner refusals the section answers with a way to fix them. */
const OWNER_REFUSALS: Record<string, string> = {
	OWNER_NEEDS_PASSKEY: "Add a passkey",
	OWNER_NEEDS_SECOND_FACTOR: "Set up a second factor",
};

/** The props of {@link SignInRequirementsSection}. */
export interface SignInRequirementsSectionProps {
	/** The addressed organization's id, to find its display name. */
	orgId: string;
	/** Its slug, for the Billing link, and the name until the workspace knows it. */
	orgSlug: string;
}

/** The section's body: pending, failed, or the rows for the read's answer. */
export function SignInRequirementsSection({ orgId, orgSlug }: SignInRequirementsSectionProps) {
	const orgName = useWorkspaceStore((s) => s.organizations.find((o) => o.id === orgId)?.name) ?? orgSlug;
	const read = useQuery(orpc.signInPolicy.policy.queryOptions({ input: undefined, retry: retryUnlessRefused }));
	if (readRefusalOf(read.error) === "forbidden") return null;
	if (read.isError && !read.data) {
		return (
			<RegionError
				title="Couldn't load the sign-in policy"
				description={`Something went wrong reading what ${orgName} requires to sign in.`}
				onRetry={() => void read.refetch()}
			/>
		);
	}
	if (!read.data) return <PanelSkeleton lines={5} />;
	return read.data.canEdit ? (
		<SignInRequirementsEditor boot={read.data} orgName={orgName} orgSlug={orgSlug} />
	) : (
		<SignInRequirementsReadOnly boot={read.data} />
	);
}

/** A settings row: title, badges, what it does, and its control. */
function PolicyRow({
	title,
	badge,
	description,
	control,
	children,
}: {
	title: string;
	badge?: ReactNode;
	description: ReactNode;
	control?: ReactNode;
	children?: ReactNode;
}) {
	return (
		<div className="flex flex-col gap-3 px-4 py-3.5 sm:flex-row sm:items-start" data-slot="policy-row">
			<div className="min-w-0 flex-1 space-y-1">
				<div className="flex flex-wrap items-center gap-2">
					<span className="text-ui-md font-medium text-text-primary">{title}</span>
					{badge}
				</div>
				<p className="text-ui-sm text-text-secondary">{description}</p>
				{children}
			</div>
			{control ? <div className="shrink-0">{control}</div> : null}
		</div>
	);
}

/** On or Off, as a badge. */
function OnOff({ on }: { on: boolean }) {
	return <StatusBadge status={on ? "on" : "off"} tier={on ? "active" : "idle"} label={on ? "On" : "Off"} />;
}

/** The plan a setting needs, as a badge. */
function PlanBadge({ plan }: { plan: string }) {
	return <span className="vx-badge-mono border px-1.5 py-px leading-none text-text-secondary">{plan}</span>;
}

/** A member's view: the values as text and badges, no control, no list. */
export function SignInRequirementsReadOnly({ boot }: { boot: SignInPolicyBootstrap }) {
	const { policy } = boot;
	return (
		<div className="rounded-lg border border-border bg-surface shadow-sm" data-slot="sign-in-requirements-readonly">
			<p className="border-b border-border px-4 py-3 text-ui-sm text-text-secondary">
				Only an owner of this organization can change its sign-in policy.
			</p>
			<dl className="divide-y divide-border">
				{POLICY_SWITCHES.map((key) => (
					<div key={key} className="flex items-center justify-between gap-3 px-4 py-2.5 text-ui-sm">
						<dt className="text-text-primary">{SWITCH_COPY[key].title}</dt>
						<dd>
							<OnOff on={policy[key]} />
						</dd>
					</div>
				))}
				<div className="flex items-center justify-between gap-3 px-4 py-2.5 text-ui-sm">
					<dt className="text-text-primary">Session lifetime</dt>
					<dd className="text-text-secondary">{maxAgeLabel(policy.sessionMaxAgeMinutes, boot.instanceSessionMaxAgeMinutes)}</dd>
				</div>
				<div className="flex items-center justify-between gap-3 px-4 py-2.5 text-ui-sm">
					<dt className="text-text-primary">Idle timeout</dt>
					<dd className="text-text-secondary">{idleLabel(policy.sessionIdleMinutes)}</dd>
				</div>
			</dl>
		</div>
	);
}

/** The lifetimes form: a preset or a custom number of minutes for each. */
const lifetimesSchema = z
	.object({
		maxAge: z.string(),
		maxAgeCustom: z.string(),
		idle: z.string(),
		idleCustom: z.string(),
	})
	.superRefine((v, ctx) => {
		const check = (preset: string, custom: string, path: "maxAgeCustom" | "idleCustom", bounds: { min: number; max: number }, what: string) => {
			if (preset !== CUSTOM) return;
			const n = Number(custom);
			if (custom.trim() === "" || !Number.isInteger(n) || n < bounds.min || n > bounds.max) {
				ctx.addIssue({
					code: "custom",
					path: [path],
					message: `${what} is a whole number of minutes from ${bounds.min} to ${bounds.max}.`,
				});
			}
		};
		check(v.maxAge, v.maxAgeCustom, "maxAgeCustom", SESSION_MAX_AGE_MINUTES, "The session lifetime");
		check(v.idle, v.idleCustom, "idleCustom", SESSION_IDLE_MINUTES, "The idle timeout");
	});

/** What the lifetimes form holds. */
type LifetimesValues = z.infer<typeof lifetimesSchema>;

/** The form's values for a policy. */
function lifetimesOf(policy: SignInPolicyView): LifetimesValues {
	const maxAge = presetValueOf(policy.sessionMaxAgeMinutes, MAX_AGE_PRESETS);
	const idle = presetValueOf(policy.sessionIdleMinutes, IDLE_PRESETS);
	return {
		maxAge,
		maxAgeCustom: maxAge === CUSTOM ? String(policy.sessionMaxAgeMinutes ?? "") : "",
		idle,
		idleCustom: idle === CUSTOM ? String(policy.sessionIdleMinutes ?? "") : "",
	};
}

/** The minutes a form choice means. */
function minutesOf(preset: string, custom: string, presets: readonly LifetimePreset[]): number | null {
	if (preset === CUSTOM) return Number(custom);
	return presets.find((p) => p.value === preset)?.minutes ?? null;
}

/** Only the lifetimes the form changes. */
export function lifetimeChangeOf(policy: SignInPolicyView, values: LifetimesValues): LifetimeChange {
	const change: LifetimeChange = {};
	const maxAge = minutesOf(values.maxAge, values.maxAgeCustom, MAX_AGE_PRESETS);
	const idle = minutesOf(values.idle, values.idleCustom, IDLE_PRESETS);
	if (maxAge !== policy.sessionMaxAgeMinutes) change.sessionMaxAgeMinutes = maxAge;
	if (idle !== policy.sessionIdleMinutes) change.sessionIdleMinutes = idle;
	return change;
}

/** What a pressed switch would do. */
interface SwitchIntent {
	key: PolicySwitch;
	on: boolean;
}

/** An owner's view: the three rows, the lifetimes form, and the confirmations. */
export function SignInRequirementsEditor({
	boot,
	orgName,
	orgSlug,
}: {
	boot: SignInPolicyBootstrap;
	orgName: string;
	orgSlug: string;
}) {
	const { policy, entitlements, instanceSessionMaxAgeMinutes: instance } = boot;
	const [intent, setIntent] = useState<SwitchIntent | null>(null);
	const [lifetimeIntent, setLifetimeIntent] = useState<LifetimeChange | null>(null);
	const [refusal, setRefusal] = useState<{ message: string; code: string | null; plan: boolean } | null>(null);
	const [accountOpen, setAccountOpen] = useState(false);
	const [salesOpen, setSalesOpen] = useState(false);

	const form = useForm<LifetimesValues>({ resolver: zodResolver(lifetimesSchema), values: lifetimesOf(policy) });
	const maxAgeChoice = useWatch({ control: form.control, name: "maxAge" });
	const idleChoice = useWatch({ control: form.control, name: "idle" });

	const save = useActionMutation(updateSignInPolicy, {
		invalidates: [orpc.signInPolicy.key(), orpc.account.secondFactorRequirements.key()],
		onRefusal: (error) => {
			setIntent(null);
			setLifetimeIntent(null);
			setRefusal({ message: error.message, code: error.code ?? null, plan: false });
		},
		onEntitlement: (_feature, message) => {
			setIntent(null);
			setLifetimeIntent(null);
			setRefusal({ message, code: null, plan: true });
		},
		onSuccess: () => {
			setRefusal(null);
			toast.success("Sign-in policy saved");
		},
	});

	// Who turning passkeys-only on steps up, counted under that setting (Q11). Read only while its
	// confirmation is open.
	const proposingPasskeyOnly = intent?.key === "secondFactorPhishingResistantOnly" && intent.on;
	const proposed = useQuery({
		...orpc.signInPolicy.policy.queryOptions({
			input: { proposedPhishingResistantOnly: true },
			retry: retryUnlessRefused,
		}),
		enabled: proposingPasskeyOnly,
	});

	/** Saves the lifetimes the form changes; asks first when one gets shorter. */
	const onSave = form.handleSubmit((values) => {
		const change = lifetimeChangeOf(policy, values);
		if (Object.keys(change).length === 0) return;
		const tighter =
			(change.sessionMaxAgeMinutes !== undefined && shortens(policy.sessionMaxAgeMinutes, change.sessionMaxAgeMinutes, instance)) ||
			(change.sessionIdleMinutes !== undefined && shortens(policy.sessionIdleMinutes, change.sessionIdleMinutes, null));
		if (tighter) setLifetimeIntent(change);
		else save.submit(change);
	});

	const secondFactorReason = !policy.requireSecondFactor ? "Turn on Require a second factor first." : null;

	/** One switch's row. */
	const switchRow = (key: PolicySwitch) => {
		const on = policy[key];
		const copy = SWITCH_COPY[key];
		const sub = key !== "requireSecondFactor";
		if (!entitlements.requireSecondFactor && !on) {
			return (
				<PolicyRow
					key={key}
					title={copy.title}
					badge={<PlanBadge plan={PLAN_LABEL.requireSecondFactor} />}
					description={
						<>
							{copy.description} Part of the Pro plan.{" "}
							<Link href={`/${orgSlug}/~/settings/billing`} className="underline underline-offset-2 hover:text-text-primary">
								Upgrade
							</Link>
						</>
					}
				/>
			);
		}
		const lapsed = !entitlements.requireSecondFactor && on;
		return (
			<PolicyRow
				key={key}
				title={copy.title}
				badge={<OnOff on={on} />}
				description={
					lapsed
						? `Your plan no longer includes this. It stays on until you switch it off; you cannot switch it back on without ${PLAN_LABEL.requireSecondFactor}.`
						: copy.description
				}
				control={
					<DisabledReason reason={!on && sub ? secondFactorReason : null}>
						{/* The visible label stays "Turn on…"; the ACCESSIBLE name carries the row's title. This
						    section shares a page with SSO enforcement's own "Turn on…" and holds three of
						    its own, so without it a screen reader hears four identical buttons — and the
						    destructive-control audit could not tell `sso.enforcement.on` from them
						    (release gate run 47915717461: "matches 4 controls"). */}
						<Button
							size="sm"
							variant="outline"
							aria-label={`${on ? "Turn off" : "Turn on"} ${copy.title}…`}
							onClick={() => setIntent({ key, on: !on })}
						>
							{on ? "Turn off…" : "Turn on…"}
						</Button>
					</DisabledReason>
				}
			/>
		);
	};

	const lifetimesSet = policy.sessionMaxAgeMinutes !== null || policy.sessionIdleMinutes !== null;
	const ownerAction = refusal?.code ? OWNER_REFUSALS[refusal.code] : undefined;

	const intentTitle = intent
		? intent.on
			? `Tighten ${orgName}'s sign-in policy?`
			: `${offTitle(intent.key)} for ${orgName}?`
		: "";
	const intentDescription = intent ? intentSentence(intent, orgName) : "";
	const intentGate =
		intent?.on && intent.key !== "requireIdpMfaClaim" ? (
			intent.key === "secondFactorPhishingResistantOnly" ? (
				proposed.data ? (
					<StepUpList stepUp={proposed.data.wouldStepUp} orgName={orgName} />
				) : (
					<PanelSkeleton lines={3} />
				)
			) : (
				<StepUpList stepUp={boot.wouldStepUp} orgName={orgName} />
			)
		) : undefined;

	return (
		<div className="space-y-3" data-slot="sign-in-requirements">
			{refusal ? (
				<Alert variant="destructive" data-slot="sign-in-policy-refusal">
					<AlertDescription className="flex flex-wrap items-center justify-between gap-3">
						<span>{refusal.message}</span>
						{ownerAction ? (
							<Button size="sm" variant="outline" onClick={() => setAccountOpen(true)}>
								{ownerAction}
							</Button>
						) : refusal.plan ? (
							<Link href={`/${orgSlug}/~/settings/billing`} className="underline underline-offset-2">
								Upgrade
							</Link>
						) : null}
					</AlertDescription>
				</Alert>
			) : null}

			<div className="divide-y divide-border rounded-lg border border-border bg-surface shadow-sm">
				{POLICY_SWITCHES.map(switchRow)}
			</div>

			<div className="rounded-lg border border-border bg-surface shadow-sm" data-slot="sign-in-lifetimes">
				{!entitlements.sessionPolicy && !lifetimesSet ? (
					<div className="divide-y divide-border">
						<PolicyRow
							title="Session lifetime"
							badge={<PlanBadge plan={PLAN_LABEL.sessionPolicy} />}
							description={`${MAX_AGE_HINT} Now: ${maxAgeLabel(null, instance)}.`}
						/>
						<PolicyRow title="Idle timeout" badge={<PlanBadge plan={PLAN_LABEL.sessionPolicy} />} description={`${IDLE_HINT} Now: none.`} />
						<p className="px-4 py-3 text-ui-sm text-text-secondary">
							Session limits are part of Enterprise.{" "}
							<button type="button" onClick={() => setSalesOpen(true)} className="underline underline-offset-2 hover:text-text-primary">
								Talk to sales
							</button>
						</p>
					</div>
				) : !entitlements.sessionPolicy ? (
					<div className="divide-y divide-border">
						<PolicyRow
							title="Session lifetime"
							description={`Not in your plan. You can set it back to the instance default. Now: ${maxAgeLabel(policy.sessionMaxAgeMinutes, instance)}.`}
						/>
						<PolicyRow title="Idle timeout" description={`Not in your plan. You can remove it. Now: ${idleLabel(policy.sessionIdleMinutes)}.`} />
						<div className="px-4 py-3">
							<Button
								size="sm"
								variant="outline"
								pending={save.isPending}
								onClick={() => save.submit({ sessionMaxAgeMinutes: null, sessionIdleMinutes: null })}
							>
								Set back to the defaults
							</Button>
						</div>
					</div>
				) : (
					<Form {...form}>
						<form onSubmit={onSave} className="divide-y divide-border">
							<LifetimeField
								form={form}
								name="maxAge"
								customName="maxAgeCustom"
								label="Session lifetime"
								hint={MAX_AGE_HINT}
								presets={MAX_AGE_PRESETS}
								instance={instance}
								custom={maxAgeChoice === CUSTOM}
							/>
							<LifetimeField
								form={form}
								name="idle"
								customName="idleCustom"
								label="Idle timeout"
								hint={IDLE_HINT}
								presets={IDLE_PRESETS}
								instance={null}
								custom={idleChoice === CUSTOM}
							/>
							<div className="flex justify-end gap-2 px-4 py-3">
								<Button
									type="button"
									variant="outline"
									size="sm"
									disabled={!form.formState.isDirty || save.isPending}
									onClick={() => form.reset(lifetimesOf(policy))}
								>
									Discard
								</Button>
								<Button type="submit" size="sm" pending={save.isPending} disabled={!form.formState.isDirty}>
									{save.isPending ? "Saving…" : "Save changes"}
								</Button>
							</div>
						</form>
					</Form>
				)}
			</div>

			<ConfirmAction<SignInPolicyUpdateInput>
				open={intent !== null}
				onOpenChange={(open) => {
					if (!open) setIntent(null);
				}}
				title={intentTitle}
				description={intentDescription}
				confirmLabel={intent?.on ? "Save and apply" : "Turn off"}
				pendingLabel="Saving…"
				severity={{ level: "confirm" }}
				gate={intentGate}
				gateLabel="Who is stepped up"
				blocked={proposingPasskeyOnly && !proposed.data}
				mutation={save}
				variables={intent ? switchChange(intent) : null}
			/>
			<ConfirmAction<SignInPolicyUpdateInput>
				open={lifetimeIntent !== null}
				onOpenChange={(open) => {
					if (!open) setLifetimeIntent(null);
				}}
				title={`Tighten ${orgName}'s sign-in policy?`}
				description="Nobody is signed out now. A session past the new limit is asked to sign in again at its next request."
				confirmLabel="Save and apply"
				pendingLabel="Saving…"
				severity={{ level: "confirm" }}
				gate={
					lifetimeIntent ? (
						<ul className="list-disc space-y-1 pl-5 text-ui-md text-text-primary">
							{lifetimeChangeLines(policy, lifetimeIntent, instance, orgName).map((line) => (
								<li key={line}>{line}</li>
							))}
						</ul>
					) : undefined
				}
				gateLabel="Also changing"
				mutation={save}
				variables={lifetimeIntent}
			/>
			<AccountSettingsDialog open={accountOpen} onOpenChange={setAccountOpen} focus="sign-in-security" />
			<TalkToSalesSheet open={salesOpen} onOpenChange={setSalesOpen} />
		</div>
	);
}

/** The write a pressed switch makes: that one setting, and nothing else. */
export function switchChange({ key, on }: SwitchIntent): SignInPolicyUpdateInput {
	if (key === "requireSecondFactor") return { requireSecondFactor: on };
	if (key === "secondFactorPhishingResistantOnly") return { secondFactorPhishingResistantOnly: on };
	return { requireIdpMfaClaim: on };
}

/** The title of a turn-off confirmation, before " for <org>?". */
function offTitle(key: PolicySwitch): string {
	if (key === "requireSecondFactor") return "Stop requiring a second factor";
	if (key === "secondFactorPhishingResistantOnly") return "Accept authenticator apps again";
	return "Stop requiring MFA from your identity provider";
}

/** What a confirmation says the switch does. */
function intentSentence({ key, on }: SwitchIntent, orgName: string): string {
	if (key === "requireSecondFactor") {
		return on
			? `Members of ${orgName} must use a passkey, a security key or an authenticator app. Those without one are asked to set it up at their next request.`
			: `Members of ${orgName} no longer need a second factor to enter it. Nobody loses access.`;
	}
	if (key === "secondFactorPhishingResistantOnly") {
		return on
			? `Only a passkey or security key counts in ${orgName}. Members who hold only an authenticator app are asked to add a passkey at their next request.`
			: `An authenticator app and its recovery codes count again in ${orgName}. Nobody loses access.`;
	}
	return on
		? `A single sign-on counts as a second factor in ${orgName} only when the identity provider says MFA was used. Members whose provider does not are asked to confirm a factor at their next request.`
		: `A single sign-on through ${orgName}'s identity provider counts as a second factor again. Nobody loses access.`;
}

/** One lifetime: a preset select, and a minutes field for "Custom…". */
function LifetimeField({
	form,
	name,
	customName,
	label,
	hint,
	presets,
	instance,
	custom,
}: {
	form: UseFormReturn<LifetimesValues>;
	name: "maxAge" | "idle";
	customName: "maxAgeCustom" | "idleCustom";
	label: string;
	hint: string;
	presets: readonly LifetimePreset[];
	/** The instance's own lifetime, printed beside "Instance default"; null for the idle timeout. */
	instance: number | null;
	custom: boolean;
}) {
	return (
		<div className="flex flex-col gap-3 px-4 py-3.5 sm:flex-row sm:items-start">
			<div className="min-w-0 flex-1 space-y-1">
				<span className="text-ui-md font-medium text-text-primary">{label}</span>
				<p className="text-ui-sm text-text-secondary">{hint}</p>
			</div>
			<div className="w-full space-y-2 sm:w-56">
				<FormField
					control={form.control}
					name={name}
					render={({ field }) => (
						<FormItem>
							<FormLabel className="sr-only">{label}</FormLabel>
							<Select value={field.value} onValueChange={field.onChange}>
								<FormControl>
									<SelectTrigger className="w-full">
										<SelectValue />
									</SelectTrigger>
								</FormControl>
								<SelectContent>
									{presets.map((p) => (
										<SelectItem key={p.value} value={p.value}>
											{p.minutes === null && instance !== null ? maxAgeLabel(null, instance) : p.label}
										</SelectItem>
									))}
									<SelectItem value={CUSTOM}>Custom…</SelectItem>
								</SelectContent>
							</Select>
						</FormItem>
					)}
				/>
				{custom ? (
					<FormField
						control={form.control}
						name={customName}
						render={({ field }) => (
							<FormItem>
								<FormLabel className="text-ui-sm">Minutes</FormLabel>
								<FormControl>
									<Input {...field} inputMode="numeric" className="h-9" />
								</FormControl>
								<FormMessage />
							</FormItem>
						)}
					/>
				) : null}
			</div>
		</div>
	);
}
