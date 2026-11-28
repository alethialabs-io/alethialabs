"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The redeem flow for gift links and guest passes (#8003, gift-design SPEC §2 and §3): the landing,
// the "Where should Pro go?" chooser, the done screens and every refusal. It sits in `AuthShell` and
// takes the consent screen's heading block (`ConsentHeading`), the console's one pattern for a screen
// outside the shell.
//
// NOTHING IS SPENT HERE. Confirming makes the chosen organization the session's active one (the same
// write the org switcher makes) and calls `redeemPlanCode`, which acts on the active organization and
// makes every check again inside one transaction. A refusal there leaves the code unspent and comes
// back as a reason, which `refusalScreen` turns into its screen; a call that never answers changes
// nothing and keeps the form.

import { zodResolver } from "@hookform/resolvers/zod";
import { Check, LogIn, TriangleAlert } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { useForm, useWatch } from "react-hook-form";
import { toast } from "sonner";
import { z } from "zod";
import { PLAN_CATALOG } from "@repo/plan-catalog";
import { Alert, AlertDescription, AlertTitle } from "@repo/ui/alert";
import { Button } from "@repo/ui/button";
import { StatusBadge } from "@repo/ui/status-badge";
import { cn } from "@repo/ui/utils";
import { redeemPlanCode } from "@/app/server/actions/gifts";
import { setActiveOrganization } from "@/app/server/actions/workspace";
import { ConsentHeading } from "@/components/auth/consent/consent-heading";
import { hardNavigate } from "@/components/shell/hard-navigate";
import { signOutOfConsole } from "@/components/shell/sign-out";
import type { RedeemResult } from "@/lib/gifts/redeem";
import { authClient } from "@/lib/auth/client";
import { useAuthPrefsStore } from "@/lib/stores/use-auth-prefs-store";
import { clearAllWizardDrafts } from "@/lib/wizard/draft";
import {
	CHOOSE,
	CONTACT,
	DONE,
	day,
	doneCopy,
	EYEBROW,
	LANDING,
	type LinkKind,
	monthsPhrase,
	outcomeSentence,
	PLAN_LABEL,
	type RedeemScreenReason,
	type RefusalContext,
	refusalScreen,
} from "./redeem-copy";
import {
	actionHref,
	authHref,
	type ChoiceView,
	defaultChoice,
	doneInputFor,
	type LinkSummary,
	linkPath,
	orgBilling,
	orgHome,
	orgMembers,
	type RedeemView,
	refusalContextFor,
} from "./redeem-model";

/** Pro's short highlights, from the plan catalog every plan card reads. */
const PRO_HIGHLIGHTS = PLAN_CATALOG.find((p) => p.id === "team")?.highlights ?? [];

/** The StatusBadge tier each plan badge takes. */
const PLAN_TIER = {
	hobby: "idle",
	pro: "active",
	pro_trial: "pending",
	pro_gift: "pending",
	pro_guest_pass: "pending",
	enterprise: "active",
} as const;

/** The eyebrow over a link's screens. */
function eyebrowFor(kind: LinkKind): string {
	return kind === "gift" ? EYEBROW.gift : EYEBROW.pass;
}

/** The redeem flow, at whichever step the page opened it. */
export function RedeemScreen({ view }: { view: RedeemView }) {
	switch (view.step) {
		case "refused":
			return <RefusalView reason={view.reason} ctx={view.ctx} code={view.code} />;
		case "landing":
			return <Landing link={view.link} />;
		case "choose":
			return <ChooseFlow link={view.link} email={view.email} choices={view.choices} />;
	}
}

/** A link's summary rows: plan, length, redeem by. */
function Summary({ link }: { link: LinkSummary }) {
	const length = link.termMonths !== null ? monthsPhrase(link.termMonths) : `${link.termDays} days`;
	const rows: [string, string][] = [
		[LANDING.plan, "Pro"],
		[LANDING.length, length],
		[LANDING.redeemBy, day(link.expiresAt)],
	];
	return (
		<dl className="overflow-hidden rounded-lg border border-border">
			{rows.map(([term, value]) => (
				<div key={term} className="flex items-baseline justify-between gap-4 border-b border-border px-3 py-2.5 last:border-b-0">
					<dt className="text-ui-sm text-text-tertiary">{term}</dt>
					<dd className="text-ui-md font-medium text-text-primary">{value}</dd>
				</div>
			))}
		</dl>
	);
}

/** Step 1, signed out: what the link gives, and the way in. */
function Landing({ link }: { link: LinkSummary }) {
	const gift = link.kind === "gift";
	const title = gift
		? LANDING.giftTitle(link.termMonths ?? 1)
		: LANDING.passTitle(link.sender?.name ?? null, link.termDays);
	const lede = gift ? LANDING.giftLede : LANDING.passLede(link.sender?.orgName ?? "Alethia");
	return (
		<div className="space-y-6">
			<ConsentHeading eyebrow={eyebrowFor(link.kind)} title={title}>
				{lede}
			</ConsentHeading>
			<Summary link={link} />
			{PRO_HIGHLIGHTS.length > 0 ? (
				<ul className="space-y-1.5" aria-label="What Pro includes">
					{PRO_HIGHLIGHTS.map((h) => (
						<li key={h} className="flex items-center gap-2 text-ui-md text-text-secondary">
							<Check aria-hidden className="size-3.5 shrink-0 text-text-primary" />
							{h}
						</li>
					))}
				</ul>
			) : null}
			<div className="flex flex-col gap-2">
				<Button size="lg" className="h-12 w-full" nativeButton={false} render={<a href={authHref("signup", link.kind, link.code)} />}>
					{LANDING.create}
				</Button>
				<Button
					size="lg"
					variant="outline"
					className="h-12 w-full"
					nativeButton={false}
					render={<a href={authHref("login", link.kind, link.code)} />}
				>
					{LANDING.signIn}
				</Button>
			</div>
			<p className="text-ui-sm text-text-tertiary">{gift ? LANDING.giftFine : LANDING.passFine}</p>
		</div>
	);
}

/** Where the flow is after the landing. */
type Phase =
	| { kind: "form" }
	| { kind: "done"; choice: ChoiceView; result: Extract<RedeemResult, { ok: true }> }
	| { kind: "refused"; reason: RedeemScreenReason; choice: ChoiceView | undefined };

/** Steps 2 and 3: choose, confirm, and what happened. */
function ChooseFlow({ link, email, choices }: { link: LinkSummary; email: string; choices: ChoiceView[] }) {
	const [phase, setPhase] = useState<Phase>({ kind: "form" });
	if (phase.kind === "done") return <Done link={link} choice={phase.choice} result={phase.result} />;
	if (phase.kind === "refused") {
		return (
			<RefusalView
				reason={phase.reason}
				ctx={refusalContextFor(link, choices, phase.choice)}
				code={link.code}
				onChooseAgain={() => setPhase({ kind: "form" })}
			/>
		);
	}
	return (
		<Chooser
			link={link}
			email={email}
			choices={choices}
			onDone={(choice, result) => setPhase({ kind: "done", choice, result })}
			onRefused={(reason, choice) => setPhase({ kind: "refused", reason, choice })}
		/>
	);
}

const chooseSchema = z.object({ orgId: z.string().min(1) });

type ChooseValues = z.infer<typeof chooseSchema>;

interface ChooserProps {
	link: LinkSummary;
	email: string;
	choices: ChoiceView[];
	onDone: (choice: ChoiceView, result: Extract<RedeemResult, { ok: true }>) => void;
	onRefused: (reason: RedeemScreenReason, choice: ChoiceView | undefined) => void;
}

/** "Where should Pro go?": the person's organizations, with what redeeming does in each. */
function Chooser({ link, email, choices, onDone, onRefused }: ChooserProps) {
	const gift = link.kind === "gift";
	const form = useForm<ChooseValues>({
		resolver: zodResolver(chooseSchema),
		defaultValues: { orgId: defaultChoice(choices)?.orgId ?? "" },
	});
	const orgId = useWatch({ control: form.control, name: "orgId" });
	const [failed, setFailed] = useState(false);
	const [switching, setSwitching] = useState(false);
	const submitting = form.formState.isSubmitting;
	const chosen = choices.find((c) => c.orgId === orgId);

	/** Makes the chosen org the active one and redeems the code for it. */
	const submit = form.handleSubmit(async (values) => {
		const choice = choices.find((c) => c.orgId === values.orgId);
		if (!choice || choice.outcome.kind === "blocked") return;
		setFailed(false);
		try {
			await setActiveOrganization(choice.orgId);
			const result = await redeemPlanCode({ code: link.code });
			if (result.ok) onDone(choice, result);
			else onRefused(result.reason, choice);
		} catch {
			setFailed(true);
		}
	});

	/** Signs out and comes back to this link after signing in as someone else. */
	const switchAccount = async () => {
		if (switching) return;
		setSwitching(true);
		const outcome = await signOutOfConsole({
			endSession: () => authClient.signOut(),
			forgetAccount: () => useAuthPrefsStore.getState().forget(),
			clearWizardDrafts: clearAllWizardDrafts,
			leave: () => hardNavigate(authHref("login", link.kind, link.code)),
		});
		if (outcome === "failed") {
			setSwitching(false);
			toast.error(CHOOSE.signOutFailed);
		}
	};

	const account = (
		<div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border px-3 py-2.5" data-ph-mask>
			<p className="min-w-0 truncate text-ui-sm text-text-tertiary">
				{CHOOSE.signedInAs} <span className="font-mono text-text-primary">{email}</span>
			</p>
			<Button type="button" variant="link" size="sm" className="px-0" onClick={() => void switchAccount()} disabled={submitting} pending={switching}>
				{CHOOSE.switchAccount}
			</Button>
		</div>
	);

	if (choices.length === 0) {
		return (
			<div className="space-y-6">
				<ConsentHeading eyebrow={eyebrowFor(link.kind)} title={CHOOSE.title}>
					{CHOOSE.noOrgsLede}
				</ConsentHeading>
				{account}
				<Button size="lg" className="h-12 w-full" nativeButton={false} render={<Link href="/dashboard" />}>
					{CHOOSE.goToAlethia}
				</Button>
			</div>
		);
	}

	const label = chosen ? (gift ? CHOOSE.applyGift(chosen.name) : CHOOSE.applyPass(chosen.name)) : CHOOSE.title;
	const note =
		gift && chosen?.outcome.kind === "renewal_deferred"
			? CHOOSE.creditNote(day(chosen.outcome.endsAt))
			: gift
				? CHOOSE.giftNote
				: CHOOSE.passNote;

	return (
		<form noValidate onSubmit={(e) => void submit(e)} className="space-y-5" aria-labelledby="redeem-choose-title">
			<ConsentHeading eyebrow={eyebrowFor(link.kind)} title={CHOOSE.title} id="redeem-choose-title">
				{gift ? CHOOSE.giftLede : CHOOSE.passLede}
			</ConsentHeading>
			{account}
			{failed ? (
				<Alert role="alert" className="border-foreground">
					<TriangleAlert aria-hidden />
					<AlertTitle>{CHOOSE.failedTitle(link.kind)}</AlertTitle>
					<AlertDescription>{CHOOSE.failedBody}</AlertDescription>
				</Alert>
			) : null}
			<fieldset className="space-y-1.5" disabled={submitting}>
				<legend className="mb-1.5 text-ui-sm font-medium text-text-primary">{CHOOSE.legend}</legend>
				<div role="radiogroup" aria-label={CHOOSE.legend} className="overflow-hidden rounded-lg border border-border">
					{choices.map((c) => {
						const blocked = c.outcome.kind === "blocked";
						const outcomeId = `redeem-outcome-${c.orgId}`;
						return (
							<label
								key={c.orgId}
								className={cn(
									"flex items-start gap-2.5 border-b border-border px-3 py-2.5 last:border-b-0",
									blocked ? "cursor-not-allowed" : "cursor-pointer",
								)}
							>
								<input
									type="radio"
									value={c.orgId}
									checked={c.orgId === orgId}
									disabled={blocked}
									aria-describedby={outcomeId}
									onChange={() => form.setValue("orgId", c.orgId)}
									className="mt-1 size-3.5 accent-[var(--ink)]"
								/>
								<span className="min-w-0 flex-1">
									<span className="flex min-w-0 flex-wrap items-center gap-1.5">
										<span className={cn("truncate text-ui-md font-medium", blocked ? "text-text-tertiary" : "text-text-primary")}>
											{c.name}
										</span>
										{c.slug ? <span className="shrink-0 font-mono text-ui-sm text-text-tertiary">{c.slug}</span> : null}
										<StatusBadge status={c.plan} tier={PLAN_TIER[c.plan]} label={PLAN_LABEL[c.plan]} />
									</span>
									<span id={outcomeId} className="block text-ui-sm text-text-tertiary">
										{outcomeSentence(link.kind, c.name, c.outcome)}
									</span>
								</span>
							</label>
						);
					})}
				</div>
			</fieldset>
			<div className="space-y-2">
				<Button
					type="submit"
					size="lg"
					className="h-12 w-full"
					disabled={!chosen || chosen.outcome.kind === "blocked" || submitting}
					pending={submitting}
				>
					{submitting ? CHOOSE.applying : failed ? CHOOSE.tryAgain : label}
				</Button>
				<p className="text-ui-sm text-text-tertiary">{note}</p>
			</div>
		</form>
	);
}

/** Step 3: what the redemption did, and where to go next. */
function Done({ link, choice, result }: { link: LinkSummary; choice: ChoiceView; result: Extract<RedeemResult, { ok: true }> }) {
	const copy = doneCopy(doneInputFor(link, choice, result));
	const secondary =
		link.kind === "gift"
			? { label: DONE.seeBilling, href: orgBilling(choice.slug) }
			: { label: DONE.inviteTeammates, href: orgMembers(choice.slug) };
	return (
		<div className="space-y-6">
			<ConsentHeading eyebrow={copy.eyebrow} title={copy.title}>
				{copy.lede}
			</ConsentHeading>
			<div className="flex flex-col gap-2">
				<Button size="lg" className="h-12 w-full" nativeButton={false} render={<a href={orgHome(choice.slug)} />}>
					{DONE.goTo(choice.name)}
				</Button>
				<Button size="lg" variant="outline" className="h-12 w-full" nativeButton={false} render={<a href={secondary.href} />}>
					{secondary.label}
				</Button>
			</div>
		</div>
	);
}

/** "Your Alethia contact": who to ask about an Enterprise organization's plan. */
function ContactCard() {
	return (
		<div className="space-y-0.5 rounded-lg border border-border px-3 py-2.5">
			<p className="vx-eyebrow">{CONTACT.label}</p>
			<p className="text-ui-md font-medium text-text-primary">{CONTACT.name}</p>
			<p className="font-mono text-ui-sm text-text-secondary">{CONTACT.email}</p>
		</div>
	);
}

interface RefusalViewProps {
	reason: RedeemScreenReason;
	ctx: RefusalContext;
	code: string;
	/** Back to the chooser, for the refusals about one organization. */
	onChooseAgain?: () => void;
}

/** A screen that ends the flow: why, whether the code was used up, and what to do. */
function RefusalView({ reason, ctx, code, onChooseAgain }: RefusalViewProps) {
	const screen = refusalScreen(reason, ctx);
	return (
		<div className="space-y-6">
			<ConsentHeading eyebrow={eyebrowFor(ctx.kind)} title={screen.title}>
				{screen.body}
			</ConsentHeading>
			{screen.note ? <p className="text-ui-md text-text-secondary">{screen.note}</p> : null}
			{screen.contact ? <ContactCard /> : null}
			<div className="flex flex-col gap-2">
				{screen.actions.map((action, i) => {
					const variant = i === 0 ? "default" : "outline";
					const href = actionHref(action, ctx.kind, code);
					if (href !== null) {
						return (
							<Button key={action.label} size="lg" variant={variant} className="h-12 w-full" nativeButton={false} render={<a href={href} />}>
								{action.to === "sign_in" ? <LogIn aria-hidden /> : null}
								{action.label}
							</Button>
						);
					}
					const onClick = action.to === "retry" ? () => hardNavigate(linkPath(ctx.kind, code)) : onChooseAgain;
					return (
						<Button key={action.label} type="button" size="lg" variant={variant} className="h-12 w-full" onClick={onClick}>
							{action.label}
						</Button>
					);
				})}
			</div>
		</div>
	);
}
