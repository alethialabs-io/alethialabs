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
//
// CREATING AN ORGANIZATION HERE (#8020). The chooser's last row creates a Hobby organization for the
// code. It is created exactly as the create-a-team sheet creates its trial org: the same submit schema
// (`createOrgSchema`), the same availability read, and Better Auth's `/organization/create`, whose
// server hooks (ee/) refuse a reserved or malformed slug and make the creator its owner. Then the new
// org is made active and redeemed for like any other row. Once created it is kept as a row, so a retry
// never creates a second one — unless the redemption in the SAME submit that created it is refused:
// then the new organization is removed again (`discardChooserOrganization`, #8080), which the server
// does only while it is still empty and this person is its sole owner. A removed row leaves the list.

import { zodResolver } from "@hookform/resolvers/zod";
import { Check, LogIn, TriangleAlert } from "lucide-react";
import { useState } from "react";
import { useForm, useWatch } from "react-hook-form";
import { notify } from "@repo/ui/notify";
import { z } from "zod";
import { PLAN_CATALOG } from "@repo/plan-catalog";
import { Alert, AlertDescription, AlertTitle } from "@repo/ui/alert";
import { Button } from "@repo/ui/button";
import { Form, FormControl, FormField, FormItem, FormLabel, FormMessage } from "@repo/ui/form";
import { Input } from "@repo/ui/input";
import { StatusBadge } from "@repo/ui/status-badge";
import { cn } from "@repo/ui/utils";
import { isOrgSlugAvailable } from "@/app/server/actions/billing";
import { discardChooserOrganization, redeemPlanCode } from "@/app/server/actions/gifts";
import { setActiveOrganization } from "@/app/server/actions/workspace";
import { ConsentHeading } from "@/components/auth/consent/consent-heading";
import { createOrgSchema } from "@/components/org/create-org.wizard";
import { SLUG_TAKEN } from "@/components/org/pending-paid-setup";
import { hardNavigate } from "@/components/shell/hard-navigate";
import { signOutOfConsole } from "@/components/shell/sign-out";
import type { RedeemResult } from "@/lib/gifts/redeem";
import { ORG_CREATE_LIMIT_CODE, ORG_CREATE_LIMIT_MESSAGE } from "@/lib/abuse/org-create-limit-copy";
import { authClient } from "@/lib/auth/client";
import { ORG_SLUG_RESERVED_CODE, ORG_SLUG_RESERVED_MESSAGE } from "@/lib/routing";
import { useAuthPrefsStore } from "@/lib/stores/use-auth-prefs-store";
import { slugifyDraft, slugifyOrEmpty } from "@/lib/utils/slugify";
import { clearAllWizardDrafts } from "@/lib/wizard/draft";
import {
	type LinkKind,
	type RedeemCopy,
	type RedeemScreenReason,
	type RefusalContext,
	useRedeemCopy,
} from "./redeem-copy";
import {
	actionHref,
	authHref,
	type ChoiceView,
	createOrgFailure,
	defaultChoice,
	doneInputFor,
	type LinkSummary,
	linkPath,
	NEW_ORG,
	newOrgChoice,
	orgBilling,
	orgHome,
	orgMembers,
	type RedeemView,
	refusalContextFor,
} from "./redeem-model";

/** Pro's short highlights, from the plan catalog every plan card reads. */
const PRO_HIGHLIGHTS = PLAN_CATALOG.find((p) => p.id === "pro")?.highlights ?? [];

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
function eyebrowFor(kind: LinkKind, copy: RedeemCopy): string {
	return kind === "gift" ? copy.EYEBROW.gift : copy.EYEBROW.pass;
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
	const copy = useRedeemCopy();
	const length = link.termMonths !== null ? copy.monthsPhrase(link.termMonths) : copy.daysPhrase(link.termDays);
	const rows: [string, string][] = [
		[copy.LANDING.plan, "Pro"],
		[copy.LANDING.length, length],
		[copy.LANDING.redeemBy, copy.day(link.expiresAt)],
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
	const copy = useRedeemCopy();
	const gift = link.kind === "gift";
	const title = gift
		? copy.LANDING.giftTitle(link.termMonths ?? 1)
		: copy.LANDING.passTitle(link.sender?.name ?? null, link.termDays);
	const lede = gift ? copy.LANDING.giftLede : copy.LANDING.passLede(link.sender?.orgName ?? "Alethia");
	return (
		<div className="space-y-6">
			<ConsentHeading eyebrow={eyebrowFor(link.kind, copy)} title={title}>
				{lede}
			</ConsentHeading>
			<Summary link={link} />
			{PRO_HIGHLIGHTS.length > 0 ? (
				<ul className="space-y-1.5" aria-label={copy.LANDING.includesLabel}>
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
					{copy.LANDING.create}
				</Button>
				<Button
					size="lg"
					variant="outline"
					className="h-12 w-full"
					nativeButton={false}
					render={<a href={authHref("login", link.kind, link.code)} />}
				>
					{copy.LANDING.signIn}
				</Button>
			</div>
			<p className="text-ui-sm text-text-tertiary">{gift ? copy.LANDING.giftFine : copy.LANDING.passFine}</p>
		</div>
	);
}

/** Where the flow is after the landing. */
type Phase =
	| { kind: "form" }
	| { kind: "done"; choice: ChoiceView; result: Extract<RedeemResult, { ok: true }> }
	| { kind: "refused"; reason: RedeemScreenReason; choice: ChoiceView | undefined };

/** Steps 2 and 3: choose, confirm, and what happened. */
function ChooseFlow({ link, email, choices: listed }: { link: LinkSummary; email: string; choices: ChoiceView[] }) {
	const [phase, setPhase] = useState<Phase>({ kind: "form" });
	// An organization created from the chooser stays one of its rows, so it is never created twice.
	const [created, setCreated] = useState<ChoiceView | null>(null);
	const choices = created ? [...listed, created] : listed;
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
			onCreated={setCreated}
			onDiscarded={() => setCreated(null)}
			onDone={(choice, result) => setPhase({ kind: "done", choice, result })}
			onRefused={(reason, choice) => setPhase({ kind: "refused", reason, choice })}
		/>
	);
}

/**
 * The chooser's form: an organization, or `NEW_ORG` with the new organization's name and slug, held
 * to the create-a-team sheet's own schema.
 */
const chooseSchema = z
	.object({ orgId: z.string().min(1), name: z.string(), slug: z.string() })
	.superRefine((values, ctx) => {
		if (values.orgId !== NEW_ORG) return;
		const parsed = createOrgSchema.safeParse({ name: values.name, slug: values.slug });
		if (parsed.success) return;
		for (const issue of parsed.error.issues) ctx.addIssue({ code: "custom", message: issue.message, path: issue.path });
	});

type ChooseValues = z.infer<typeof chooseSchema>;

interface ChooserProps {
	link: LinkSummary;
	email: string;
	choices: ChoiceView[];
	/** An organization was created from the chooser's last row. */
	onCreated: (choice: ChoiceView) => void;
	/** The organization created from the last row was removed again after a refused redemption. */
	onDiscarded: () => void;
	onDone: (choice: ChoiceView, result: Extract<RedeemResult, { ok: true }>) => void;
	onRefused: (reason: RedeemScreenReason, choice: ChoiceView | undefined) => void;
}

/** "Where should Pro go?": the person's organizations, with what redeeming does in each. */
function Chooser({ link, email, choices, onCreated, onDiscarded, onDone, onRefused }: ChooserProps) {
	const copy = useRedeemCopy();
	const gift = link.kind === "gift";
	const form = useForm<ChooseValues>({
		resolver: zodResolver(chooseSchema),
		defaultValues: { orgId: defaultChoice(choices)?.orgId ?? NEW_ORG, name: "", slug: "" },
	});
	const orgId = useWatch({ control: form.control, name: "orgId" });
	const newName = useWatch({ control: form.control, name: "name" });
	const [failed, setFailed] = useState(false);
	const [switching, setSwitching] = useState(false);
	// Until the slug is typed into, it follows the name.
	const [slugEdited, setSlugEdited] = useState(false);
	const submitting = form.formState.isSubmitting;
	const creating = orgId === NEW_ORG;
	const chosen = choices.find((c) => c.orgId === orgId);

	/**
	 * Creates the new organization the way the create-a-team sheet does (see the header). Null when
	 * the slug is refused (the reason on the slug field) or today's create ceiling is reached (the
	 * reason on the name field); throws on anything else.
	 */
	const createOrg = async (values: ChooseValues): Promise<ChoiceView | null> => {
		const parsed = createOrgSchema.parse({ name: values.name, slug: values.slug });
		if (!(await isOrgSlugAvailable(parsed.slug))) {
			form.setError("slug", { message: SLUG_TAKEN });
			return null;
		}
		const { data: org, error } = await authClient.organization.create({ name: parsed.name, slug: parsed.slug });
		if (error || !org) {
			// The per-account daily ceiling on creates (#8080): its own sentence, under the name.
			if (error?.code === ORG_CREATE_LIMIT_CODE) {
				form.setError("name", { message: ORG_CREATE_LIMIT_MESSAGE });
				return null;
			}
			const failure = createOrgFailure(error, ORG_SLUG_RESERVED_CODE);
			if (failure === "failed") throw new Error(error?.message ?? "Couldn't create the organization");
			form.setError("slug", { message: failure === "slug_reserved" ? ORG_SLUG_RESERVED_MESSAGE : SLUG_TAKEN });
			return null;
		}
		const choice = newOrgChoice({ id: org.id, name: org.name, slug: org.slug ?? parsed.slug }, link, new Date());
		onCreated(choice);
		form.setValue("orgId", choice.orgId);
		return choice;
	};

	/**
	 * Removes the organization this submit created after its redemption was refused. Best effort: the
	 * server keeps it unless it is still empty and solely this person's, and a failure keeps the row.
	 */
	const discardCreated = async (choice: ChoiceView): Promise<void> => {
		const outcome = await discardChooserOrganization({ orgId: choice.orgId }).catch(() => null);
		if (outcome?.removed) onDiscarded();
	};

	/** Makes the chosen org (creating it first, for the last row) the active one and redeems the code for it. */
	const submit = form.handleSubmit(async (values) => {
		setFailed(false);
		try {
			const createdNow = values.orgId === NEW_ORG;
			const choice = createdNow ? await createOrg(values) : choices.find((c) => c.orgId === values.orgId);
			if (!choice || choice.outcome.kind === "blocked") return;
			await setActiveOrganization(choice.orgId);
			const result = await redeemPlanCode({ code: link.code });
			if (result.ok) {
				onDone(choice, result);
				return;
			}
			if (createdNow) await discardCreated(choice);
			onRefused(result.reason, choice);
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
			notify.problem(copy.CHOOSE.signOutFailed, { subject: "sign-out" });
		}
	};

	const account = (
		<div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border px-3 py-2.5" data-ph-mask>
			<p className="min-w-0 truncate text-ui-sm text-text-tertiary">
				{copy.CHOOSE.signedInAs} <span className="font-mono text-text-primary">{email}</span>
			</p>
			<Button type="button" variant="link" size="sm" className="px-0" onClick={() => void switchAccount()} disabled={submitting} pending={switching}>
				{copy.CHOOSE.switchAccount}
			</Button>
		</div>
	);

	const label = creating
		? copy.CHOOSE.createApply(newName.trim() || copy.CHOOSE.createFallbackName)
		: chosen
			? gift
				? copy.CHOOSE.applyGift(chosen.name)
				: copy.CHOOSE.applyPass(chosen.name)
			: copy.CHOOSE.title;
	const lede = choices.length === 0 ? copy.CHOOSE.noOrgsLede : gift ? copy.CHOOSE.giftLede : copy.CHOOSE.passLede;
	const note = creating
		? copy.CHOOSE.createNote
		: gift && chosen?.outcome.kind === "renewal_deferred"
			? copy.CHOOSE.creditNote(copy.day(chosen.outcome.endsAt))
			: gift
				? copy.CHOOSE.giftNote
				: copy.CHOOSE.passNote;

	return (
		<Form {...form}>
			<form noValidate onSubmit={(e) => void submit(e)} className="space-y-5" aria-labelledby="redeem-choose-title">
				<ConsentHeading eyebrow={eyebrowFor(link.kind, copy)} title={copy.CHOOSE.title} id="redeem-choose-title">
					{lede}
				</ConsentHeading>
				{account}
				{failed ? (
					<Alert role="alert" className="border-foreground">
						<TriangleAlert aria-hidden />
						<AlertTitle>{copy.CHOOSE.failedTitle(link.kind)}</AlertTitle>
						<AlertDescription>{copy.CHOOSE.failedBody}</AlertDescription>
					</Alert>
				) : null}
				<fieldset className="space-y-1.5" disabled={submitting}>
					<legend className="mb-1.5 text-ui-sm font-medium text-text-primary">{copy.CHOOSE.legend}</legend>
					<div role="radiogroup" aria-label={copy.CHOOSE.legend} className="overflow-hidden rounded-lg border border-border">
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
											<StatusBadge status={c.plan} tier={PLAN_TIER[c.plan]} label={copy.PLAN_LABEL[c.plan]} />
										</span>
										<span id={outcomeId} className="block text-ui-sm text-text-tertiary">
											{copy.outcomeSentence(link.kind, c.name, c.outcome)}
										</span>
									</span>
								</label>
							);
						})}
						<label className="flex cursor-pointer items-start gap-2.5 px-3 py-2.5">
							<input
								type="radio"
								value={NEW_ORG}
								checked={creating}
								aria-describedby="redeem-outcome-new"
								onChange={() => form.setValue("orgId", NEW_ORG)}
								className="mt-1 size-3.5 accent-[var(--ink)]"
							/>
							<span className="min-w-0 flex-1">
								<span className="block text-ui-md font-medium text-text-primary">{copy.CHOOSE.createRow}</span>
								<span id="redeem-outcome-new" className="block text-ui-sm text-text-tertiary">
									{copy.CHOOSE.createNote}
								</span>
							</span>
						</label>
					</div>
					{creating ? (
						<div className="space-y-3 pt-2">
							<FormField
								control={form.control}
								name="name"
								render={({ field }) => (
									<FormItem>
										<FormLabel>{copy.CHOOSE.createName}</FormLabel>
										<FormControl>
											<Input
												{...field}
												autoComplete="organization"
												onChange={(e) => {
													field.onChange(e.target.value);
													if (!slugEdited) form.setValue("slug", slugifyOrEmpty(e.target.value));
												}}
											/>
										</FormControl>
										<FormMessage />
									</FormItem>
								)}
							/>
							<FormField
								control={form.control}
								name="slug"
								render={({ field }) => (
									<FormItem>
										<FormLabel>{copy.CHOOSE.createSlug}</FormLabel>
										<FormControl>
											<Input
												{...field}
												className="font-mono"
												autoComplete="off"
												spellCheck={false}
												onChange={(e) => {
													setSlugEdited(true);
													field.onChange(slugifyDraft(e.target.value));
												}}
											/>
										</FormControl>
										<FormMessage />
									</FormItem>
								)}
							/>
						</div>
					) : null}
				</fieldset>
				<div className="space-y-2">
					<Button
						type="submit"
						size="lg"
						className="h-12 w-full"
						disabled={(!creating && (!chosen || chosen.outcome.kind === "blocked")) || submitting}
						pending={submitting}
					>
						{submitting ? copy.CHOOSE.applying : failed ? copy.CHOOSE.tryAgain : label}
					</Button>
					<p className="text-ui-sm text-text-tertiary">{note}</p>
				</div>
			</form>
		</Form>
	);
}

/** Step 3: what the redemption did, and where to go next. */
function Done({ link, choice, result }: { link: LinkSummary; choice: ChoiceView; result: Extract<RedeemResult, { ok: true }> }) {
	const copy = useRedeemCopy();
	const done = copy.doneCopy(doneInputFor(link, choice, result));
	const secondary =
		link.kind === "gift"
			? { label: copy.DONE.seeBilling, href: orgBilling(choice.slug) }
			: { label: copy.DONE.inviteTeammates, href: orgMembers(choice.slug) };
	return (
		<div className="space-y-6">
			<ConsentHeading eyebrow={done.eyebrow} title={done.title}>
				{done.lede}
			</ConsentHeading>
			<div className="flex flex-col gap-2">
				<Button size="lg" className="h-12 w-full" nativeButton={false} render={<a href={orgHome(choice.slug)} />}>
					{copy.DONE.goTo(choice.name)}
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
	const copy = useRedeemCopy();
	return (
		<div className="space-y-0.5 rounded-lg border border-border px-3 py-2.5">
			<p className="vx-eyebrow">{copy.CONTACT.label}</p>
			<p className="text-ui-md font-medium text-text-primary">{copy.CONTACT.name}</p>
			<p className="font-mono text-ui-sm text-text-secondary">{copy.CONTACT.email}</p>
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
	const copy = useRedeemCopy();
	const screen = copy.refusalScreen(reason, ctx);
	return (
		<div className="space-y-6">
			<ConsentHeading eyebrow={eyebrowFor(ctx.kind, copy)} title={screen.title}>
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
