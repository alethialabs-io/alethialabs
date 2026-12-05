"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE SSO STEP-UP SCREEN (`/step-up/sso?org=&next=`, EDN-E5-UI #8650): where a session the sign-in
// policy gate stopped (lib/auth/step-up.ts) signs in again through the organization's identity
// provider. It sits in AuthShell, outside the console shell, with "Signed in as … · Sign out".
//
// - One button per VERIFIED provider, the one whose domain matches the person's address first (Q4).
//   A button starts SSO through `/step-up/sso/start`, which returns to `next` on success and back
//   here with `?error=` on a failure — never to /login.
// - An ACTIVE OWNER also gets the email-code route, the break-glass the spec keeps (Q5/Q6). It signs
//   in again by email code, as the SAME person (the code goes to the signed-in address only): a new
//   session the gate then admits, and records once, alerted and emailed to every owner. The screen
//   says so BEFORE the owner uses it.
// - A member's way out is their personal organization, which no policy gates, and Sign out (Q9).

import { zodResolver } from "@hookform/resolvers/zod";
import { Button } from "@repo/ui/button";
import { Form, FormControl, FormField, FormItem, FormLabel, FormMessage } from "@repo/ui/form";
import { InputOTP, InputOTPGroup, InputOTPSlot } from "@repo/ui/input-otp";
import { REGEXP_ONLY_DIGITS } from "input-otp";
import Link from "next/link";
import { env } from "next-runtime-env";
import { type ReactNode, useState } from "react";
import { useForm } from "react-hook-form";
import { z } from "zod";
import { SignupChallenge } from "@/components/auth/auth-form";
import { AuthCard } from "@/components/auth/auth-shell";
import { hardNavigate } from "@/components/shell/hard-navigate";
import { authClient } from "@/lib/auth/client";
import { CHALLENGE_REFUSAL_CODES, CHALLENGE_REFUSED_MESSAGE } from "@/lib/auth/signup-guard/codes";
import { SSO_REQUIRED_MESSAGE } from "@/lib/validations/sso-enforcement";

/** One verified provider the person can continue with. */
interface StepUpProvider {
	/** The provider's id (what the person reads, and what the start route takes). */
	providerId: string;
	/** Its verified domains, lowercased. */
	domains: string[];
}

/** The props of {@link StepUpSso}. */
export interface StepUpSsoProps {
	org: { id: string; name: string };
	/** The signed-in person's address: the only one an owner's code is sent to. */
	email: string;
	/** Whether the person is an active owner, who keeps the email-code route. */
	owner: boolean;
	/** The organization's verified providers, the email-domain match first. */
	providers: StepUpProvider[];
	/** Where the person returns afterwards (already a safe same-origin path), or null. */
	next: string | null;
	/** Where they land when there is no `next`. */
	fallback: string;
	/** Set when the last SSO attempt failed: the provider it went through, when known. */
	failed: { providerId: string | null } | null;
	/** The personal organization, which no sign-in policy gates. */
	personalHref: string;
}

/** What the owner's code step says for a wrong or spent code. */
export const STEP_UP_CODE_REFUSED = "That code is wrong or has expired. Send a new one.";

/** What it says when the code could not be sent. */
export const STEP_UP_CODE_SEND_FAILED = "We couldn't send the code. Try again.";

/** What it says while the auth server is rate-limiting this browser (the sign-in form's sentence). */
const STEP_UP_RATE_LIMITED = "Too many attempts — wait a minute, then try again.";

/** The code field: six digits. */
const codeSchema = z.object({ code: z.string().regex(/^\d{6}$/, "Enter the 6-digit code.") });

/** The start route for `providerId`, carrying the organization and where to return. */
function stepUpStartHref(orgId: string, providerId: string, next: string | null): string {
	const query = new URLSearchParams({ org: orgId, provider: providerId });
	if (next) query.set("next", next);
	return `/step-up/sso/start?${query.toString()}`;
}

/** The step-up screen: continue through the identity provider, or (an owner) enter by email code. */
export function StepUpSso(props: StepUpSsoProps) {
	const [step, setStep] = useState<"sso" | "code">("sso");
	const [sendError, setSendError] = useState<string | null>(null);
	const [sending, setSending] = useState(false);

	// The sign-in challenge on code issuance (REL-L10), exactly as the sign-in form carries it: on only
	// when the deployment configured a site key; a token is single-use, so the widget remounts after
	// each send.
	const challengeSiteKey = env("NEXT_PUBLIC_TURNSTILE_SITE_KEY")?.trim() || null;
	const [challengeToken, setChallengeToken] = useState<string | null>(null);
	const [challengeRound, setChallengeRound] = useState(0);
	const challengePending = challengeSiteKey !== null && challengeToken === null;

	/** Emails a sign-in code to the signed-in address. True when it was sent. */
	const sendCode = async (): Promise<boolean> => {
		if (sending || challengePending) return false;
		setSending(true);
		setSendError(null);
		const token = challengeToken;
		if (challengeSiteKey !== null) {
			setChallengeToken(null);
			setChallengeRound((r) => r + 1);
		}
		try {
			const body = { email: props.email, type: "sign-in" as const };
			const { error } = token
				? await authClient.emailOtp.sendVerificationOtp(body, { headers: { "x-captcha-response": token } })
				: await authClient.emailOtp.sendVerificationOtp(body);
			if (!error) return true;
			setSendError(
				error.code && CHALLENGE_REFUSAL_CODES.includes(error.code)
					? CHALLENGE_REFUSED_MESSAGE
					: error.status === 429
						? STEP_UP_RATE_LIMITED
						: STEP_UP_CODE_SEND_FAILED,
			);
			return false;
		} catch {
			setSendError(STEP_UP_CODE_SEND_FAILED);
			return false;
		} finally {
			setSending(false);
		}
	};

	const challenge =
		challengeSiteKey !== null ? (
			<SignupChallenge
				key={challengeRound}
				siteKey={challengeSiteKey}
				onToken={setChallengeToken}
				onUnavailable={() => setSendError(CHALLENGE_REFUSED_MESSAGE)}
			/>
		) : null;

	if (step === "code") {
		return (
			<OwnerCodeStep
				{...props}
				sending={sending}
				sendError={sendError}
				challenge={challenge}
				challengePending={challengePending}
				onResend={() => void sendCode()}
				onBack={() => {
					setSendError(null);
					setStep("sso");
				}}
			/>
		);
	}
	return (
		<SsoStep
			{...props}
			sending={sending}
			sendError={sendError}
			challenge={challenge}
			challengePending={challengePending}
			onEmailCode={async () => {
				if (await sendCode()) setStep("code");
			}}
		/>
	);
}

/** What both steps share from the screen. */
interface StepProps extends StepUpSsoProps {
	sending: boolean;
	sendError: string | null;
	challenge: ReactNode;
	challengePending: boolean;
}

/** The first step: the provider buttons, the owner's email-code route, and the way out. */
function SsoStep({
	org,
	email,
	owner,
	providers,
	next,
	failed,
	personalHref,
	sending,
	sendError,
	challenge,
	challengePending,
	onEmailCode,
}: StepProps & { onEmailCode: () => void }) {
	const [opening, setOpening] = useState<string | null>(null);
	const failedProvider = failed?.providerId ? providers.find((p) => p.providerId === failed.providerId) : undefined;
	const failedName = failedProvider?.providerId ?? (providers.length === 1 ? providers[0]?.providerId : undefined);

	/** Starts SSO through `providerId`: a full navigation to the start route, which leaves for the IdP. */
	const start = (providerId: string) => {
		if (opening) return;
		setOpening(providerId);
		hardNavigate(stepUpStartHref(org.id, providerId, next));
	};

	return (
		<AuthCard>
			<div className="mb-6 flex flex-col gap-2.5">
				<p className="vx-eyebrow">{org.name}</p>
				<h1 className="font-grotesk text-display-sm font-semibold leading-[1.05] tracking-display text-text-primary">
					Sign in through {org.name}&apos;s identity provider
				</h1>
				<p className="text-ui-lg leading-[1.55] text-text-secondary" role={failed ? "alert" : undefined}>
					{failed
						? `Couldn't sign you in through ${failedName ?? "the identity provider"}. It may be unavailable, or it refused the sign-in. Try again, or ask your identity provider's admin.`
						: SSO_REQUIRED_MESSAGE}
				</p>
			</div>

			<div className="space-y-3">
				{providers.length === 0 ? (
					<p className="text-ui-md text-text-secondary" data-slot="step-up-no-provider">
						{org.name} has no verified identity provider right now. Ask an owner of {org.name}.
					</p>
				) : (
					providers.map((p, i) => (
						<Button
							key={p.providerId}
							className="h-11 w-full justify-between"
							variant={i === 0 ? "default" : "outline"}
							pending={opening === p.providerId}
							disabled={opening !== null && opening !== p.providerId}
							onClick={() => start(p.providerId)}
						>
							<span>
								{opening === p.providerId
									? `Opening ${p.providerId}…`
									: failed && p.providerId === failedName
										? `Try ${p.providerId} again`
										: `Continue with ${p.providerId}`}
							</span>
							{providers.length > 1 ? (
								<span className="font-mono text-ui-xs opacity-70">{p.domains.join(", ")}</span>
							) : null}
						</Button>
					))
				)}

				{next ? (
					<p className="text-ui-sm text-text-tertiary">
						You&apos;ll come back to <span className="font-mono">{next}</span> afterwards.
					</p>
				) : null}
				{providers.length > 1 && !failed ? (
					<p className="text-ui-sm text-text-tertiary">
						The provider whose domain matches your address ({email}) comes first.
					</p>
				) : null}
			</div>

			{owner ? (
				<div className="mt-6 space-y-3 border-t border-border pt-5" data-slot="step-up-owner-route">
					<p className="vx-eyebrow">or, as an owner</p>
					<Button
						variant="outline"
						className="h-11 w-full"
						pending={sending}
						disabled={challengePending}
						onClick={onEmailCode}
					>
						{sending ? "Sending a code…" : "Enter with an email code"}
					</Button>
					{challenge}
					{sendError ? (
						<p role="alert" className="text-ui-sm text-text-primary">
							{sendError}
						</p>
					) : null}
					<p className="text-ui-sm text-text-secondary">
						Owners keep this route so a broken identity provider cannot lock {org.name} out. We&apos;ll send a code to{" "}
						<span className="text-text-primary" data-ph-mask>
							{email}
						</span>
						. Your entry is recorded in Activity and every owner of {org.name} is emailed.
					</p>
				</div>
			) : (
				<div className="mt-6 space-y-2 border-t border-border pt-5 text-ui-sm text-text-secondary">
					<p>
						Not working for you? Ask an owner of {org.name}. You can still use your other organizations.
					</p>
					<Link href={personalHref} className="text-text-primary underline underline-offset-2">
						Go to your personal organization
					</Link>
				</div>
			)}
		</AuthCard>
	);
}

/** The owner's code step: six digits, sent to the signed-in address; success enters the organization. */
function OwnerCodeStep({
	org,
	email,
	next,
	fallback,
	sending,
	sendError,
	challenge,
	challengePending,
	onResend,
	onBack,
}: StepProps & { onResend: () => void; onBack: () => void }) {
	const form = useForm<z.infer<typeof codeSchema>>({
		resolver: zodResolver(codeSchema),
		defaultValues: { code: "" },
	});
	const [verifying, setVerifying] = useState(false);

	/** Signs in again by email code as the same person; a refusal is the field's error. */
	const verify = async ({ code }: z.infer<typeof codeSchema>) => {
		if (verifying) return;
		setVerifying(true);
		let refused = true;
		try {
			const { error } = await authClient.signIn.emailOtp({ email, otp: code });
			refused = Boolean(error);
			if (error) {
				form.setError("code", { type: "server", message: error.status === 429 ? STEP_UP_RATE_LIMITED : STEP_UP_CODE_REFUSED });
			}
		} catch {
			form.setError("code", { type: "server", message: STEP_UP_CODE_REFUSED });
		}
		if (refused) {
			setVerifying(false);
			return;
		}
		// A new session, signed in by email code: the gate admits it on the next request and records
		// the entry. A full load, so nothing of the old session's state carries over.
		hardNavigate(next ?? fallback);
	};

	return (
		<AuthCard>
			<div className="mb-6 flex flex-col gap-2.5">
				<p className="vx-eyebrow">{org.name} · owner entry</p>
				<h1 className="font-grotesk text-display-sm font-semibold leading-[1.05] tracking-display text-text-primary">
					Enter the code we emailed you
				</h1>
				<p className="text-ui-lg leading-[1.55] text-text-secondary">
					We sent a 6-digit code to{" "}
					<span className="font-medium text-text-primary" data-ph-mask>
						{email}
					</span>
					.
				</p>
			</div>
			<Form {...form}>
				<form onSubmit={form.handleSubmit(verify)} className="space-y-4">
					<FormField
						control={form.control}
						name="code"
						render={({ field }) => (
							<FormItem>
								<FormLabel>Code</FormLabel>
								<FormControl>
									<InputOTP
										maxLength={6}
										value={field.value}
										onChange={field.onChange}
										onComplete={() => void form.handleSubmit(verify)()}
										pattern={REGEXP_ONLY_DIGITS}
										pasteTransformer={(pasted) => pasted.replace(/\D/g, "").slice(0, 6)}
										disabled={verifying}
										data-ph-mask
										containerClassName="w-full"
										autoFocus
									>
										<InputOTPGroup className="grid w-full grid-cols-6 gap-[9px]">
											{[0, 1, 2, 3, 4, 5].map((i) => (
												<InputOTPSlot
													key={i}
													index={i}
													className="h-14 w-full border-border-strong bg-surface-sunken font-mono text-ui-xl font-medium"
												/>
											))}
										</InputOTPGroup>
									</InputOTP>
								</FormControl>
								<FormMessage />
							</FormItem>
						)}
					/>
					<Button type="submit" className="h-11 w-full" pending={verifying}>
						{verifying ? `Entering ${org.name}…` : `Enter ${org.name}`}
					</Button>
					{challenge}
					{sendError ? (
						<p role="alert" className="text-ui-sm text-text-primary">
							{sendError}
						</p>
					) : null}
					<div className="flex items-center justify-between text-ui-md">
						<button
							type="button"
							onClick={onBack}
							className="text-text-tertiary transition-colors hover:text-text-primary"
						>
							Back to single sign-on
						</button>
						<button
							type="button"
							onClick={onResend}
							disabled={sending || challengePending}
							className="text-text-tertiary transition-colors hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-50"
						>
							{sending ? "Sending…" : "Send a new code"}
						</button>
					</div>
					<p className="text-ui-sm text-text-secondary">
						This entry will be recorded in Activity and emailed to every owner of {org.name}.
					</p>
				</form>
			</Form>
		</AuthCard>
	);
}
