"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The contact-sales form (design c1) and the "check your email" card that replaces it (c2), #8257.
// It posts to the console's public intake; nothing reaches sales until the emailed link is opened.

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { zodResolver } from "@hookform/resolvers/zod";
import { useForm } from "react-hook-form";
import { Button } from "@repo/ui/button";
import { Form, FormControl, FormDescription, FormField, FormItem, FormLabel, FormMessage } from "@repo/ui/form";
import { Input } from "@repo/ui/input";
import { Textarea } from "@repo/ui/textarea";
import { disp, mono } from "@repo/brand/site-primitives";
import {
	CONTACT_SALES_MAIL,
	contactSalesSchema,
	intakeErrorMessage,
	submitContactSales,
	type ContactSalesInput,
	type IntakeOutcome,
} from "@/lib/contact-sales/intake";
import { TurnstileWidget } from "./turnstile-widget";

/** How long the Resend button waits after a send, so a second email is not asked for at once. */
const RESEND_WAIT_SECONDS = 60;

/** Shown when the bot-check script could not load. */
const CHALLENGE_BLOCKED = `The bot check could not load. A browser extension may be blocking challenges.cloudflare.com. Allow it for this page, or email ${CONTACT_SALES_MAIL}.`;

/** The wall clock, in ms. Only ever called from an event handler or a timer, never while rendering. */
function currentTime(): number {
	return Date.now();
}

/** The card both states sit in. */
const CARD: React.CSSProperties = {
	border: "1px solid var(--border-strong)",
	borderRadius: "var(--radius-xl)",
	background: "var(--surface)",
	boxShadow: "var(--shadow-md)",
};

/** A notice line under the form: an error, or why the form cannot be sent. */
function Notice({ children }: { children: React.ReactNode }) {
	return (
		<p
			role="alert"
			style={{
				margin: 0,
				padding: "10px 12px",
				border: "1px solid var(--border-strong)",
				borderRadius: "var(--radius-md)",
				background: "var(--surface-muted)",
				fontSize: 13,
				lineHeight: 1.5,
				color: "var(--text-primary)",
			}}
		>
			{children}
		</p>
	);
}

/** Props for {@link ContactSalesForm}. */
export interface ContactSalesFormProps {
	/** The Turnstile site key, or null when the form is not configured (the intake would answer 503). */
	siteKey: string | null;
}

/**
 * The form, then the check-your-email card. A Turnstile token is single-use, so the widget is remounted
 * (`round`) after every send, including the resend from the card.
 */
export function ContactSalesForm({ siteKey }: ContactSalesFormProps) {
	const [sentTo, setSentTo] = useState<string | null>(null);
	const [sentAt, setSentAt] = useState(0);
	const [error, setError] = useState<string | null>(null);
	const [pending, setPending] = useState(false);
	const [token, setToken] = useState<string | null>(null);
	const [round, setRound] = useState(0);
	const [blocked, setBlocked] = useState(false);
	const emailRef = useRef<HTMLInputElement | null>(null);

	const form = useForm<ContactSalesInput>({
		resolver: zodResolver(contactSalesSchema),
		mode: "onTouched",
		reValidateMode: "onChange",
		defaultValues: { email: "", company: "", message: "", name: "" },
	});

	/** Spends the current token: clears it and remounts the widget for a fresh one. */
	function nextRound() {
		setToken(null);
		setRound((r) => r + 1);
	}

	/** Sends `values` with the current token, and moves to the card or shows what went wrong. */
	async function send(values: ContactSalesInput): Promise<IntakeOutcome | null> {
		if (!token) return null;
		setPending(true);
		setError(null);
		const outcome = await submitContactSales(values, token);
		setPending(false);
		nextRound();
		if (outcome.kind === "sent") {
			setSentTo(values.email.trim().toLowerCase());
			setSentAt(currentTime());
			return outcome;
		}
		setError(intakeErrorMessage(outcome));
		return outcome;
	}

	/** Goes back to the form with what was typed, to fix the address. */
	function editAddress() {
		setSentTo(null);
		setError(null);
		requestAnimationFrame(() => emailRef.current?.focus());
	}

	if (sentTo) {
		return (
			<CheckEmail
				email={sentTo}
				sentAt={sentAt}
				siteKey={siteKey}
				round={round}
				token={token}
				pending={pending}
				error={error}
				onToken={setToken}
				onBlocked={() => setBlocked(true)}
				blocked={blocked}
				onResend={() => send(form.getValues())}
				onDifferentAddress={editAddress}
			/>
		);
	}

	const waitingForCheck = siteKey !== null && !blocked && token === null;

	return (
		<Form {...form}>
			<form
				noValidate
				aria-label="Contact sales"
				onSubmit={form.handleSubmit(async (values) => {
					await send(values);
				})}
				style={{ ...CARD, padding: 28, display: "flex", flexDirection: "column", gap: 18 }}
			>
				<FormField
					control={form.control}
					name="email"
					render={({ field }) => (
						<FormItem>
							<FormLabel>Work email</FormLabel>
							<FormControl>
								<Input
									type="email"
									autoComplete="email"
									placeholder="you@company.com"
									{...field}
									ref={(el) => {
										field.ref(el);
										emailRef.current = el;
									}}
								/>
							</FormControl>
							<FormMessage />
						</FormItem>
					)}
				/>
				<FormField
					control={form.control}
					name="company"
					render={({ field }) => (
						<FormItem>
							<FormLabel>Company</FormLabel>
							<FormControl>
								<Input type="text" autoComplete="organization" placeholder="Acme" {...field} />
							</FormControl>
							<FormMessage />
						</FormItem>
					)}
				/>
				<FormField
					control={form.control}
					name="name"
					render={({ field }) => (
						<FormItem>
							<FormLabel>
								Your name{" "}
								<span style={{ ...mono, fontSize: 10, letterSpacing: "0.04em", textTransform: "uppercase", color: "var(--text-tertiary)" }}>
									optional
								</span>
							</FormLabel>
							<FormControl>
								<Input type="text" autoComplete="name" {...field} />
							</FormControl>
							<FormMessage />
						</FormItem>
					)}
				/>
				<FormField
					control={form.control}
					name="message"
					render={({ field }) => (
						<FormItem>
							<FormLabel>What do you need?</FormLabel>
							<FormControl>
								<Textarea
									rows={6}
									className="min-h-36"
									placeholder="How many engineers and cloud accounts, which identity provider, and anything about contracts or invoicing."
									style={{ resize: "vertical" }}
									{...field}
								/>
							</FormControl>
							<FormDescription>Up to 2,000 characters.</FormDescription>
							<FormMessage />
						</FormItem>
					)}
				/>

				{siteKey === null ? (
					<Notice>
						This form is not taking requests yet. Email <a href={`mailto:${CONTACT_SALES_MAIL}`}>{CONTACT_SALES_MAIL}</a> and a
						person will reply.
					</Notice>
				) : blocked ? (
					<Notice>{CHALLENGE_BLOCKED}</Notice>
				) : (
					<div role="group" aria-label="Bot check">
						<TurnstileWidget key={round} siteKey={siteKey} onToken={setToken} onUnavailable={() => setBlocked(true)} />
					</div>
				)}

				{error ? <Notice>{error}</Notice> : null}

				<Button type="submit" size="lg" pending={pending} disabled={siteKey === null || blocked || waitingForCheck}>
					{pending ? "Sending…" : "Send"}
				</Button>
				{waitingForCheck && !pending ? (
					<p style={{ margin: 0, fontSize: 12, color: "var(--text-tertiary)" }}>Finish the bot check above to send.</p>
				) : null}
				<p style={{ margin: 0, fontSize: 12, color: "var(--text-tertiary)", lineHeight: 1.5 }}>
					We use your email only to reply to this request.{" "}
					<Link href="/privacy" style={{ color: "var(--text-secondary)", textDecoration: "underline", textUnderlineOffset: 2 }}>
						Privacy
					</Link>
				</p>
			</form>
		</Form>
	);
}

/** Props for {@link CheckEmail}. */
interface CheckEmailProps {
	email: string;
	/** When the latest email was asked for (ms since the epoch); Resend waits a minute from it. */
	sentAt: number;
	siteKey: string | null;
	round: number;
	token: string | null;
	pending: boolean;
	error: string | null;
	blocked: boolean;
	onToken: (token: string | null) => void;
	onBlocked: () => void;
	onResend: () => Promise<IntakeOutcome | null>;
	onDifferentAddress: () => void;
}

/**
 * The "check your email" card (design c2). Resend sends the same request again with a fresh token; it
 * waits a minute after each send, and says so, rather than failing silently on the rate limit.
 */
function CheckEmail({
	email,
	sentAt,
	siteKey,
	round,
	token,
	pending,
	error,
	blocked,
	onToken,
	onBlocked,
	onResend,
	onDifferentAddress,
}: CheckEmailProps) {
	const headingRef = useRef<HTMLHeadingElement>(null);
	const [now, setNow] = useState(sentAt);
	const [resent, setResent] = useState(false);

	useEffect(() => {
		headingRef.current?.focus();
	}, []);

	// Tick once a second so the wait counts down; it is measured from the latest send.
	useEffect(() => {
		const timer = window.setInterval(() => setNow(currentTime()), 1000);
		return () => window.clearInterval(timer);
	}, []);
	const wait = Math.max(0, Math.ceil((sentAt + RESEND_WAIT_SECONDS * 1000 - now) / 1000));

	/** Resends, and notes that it did. */
	async function resend() {
		setResent(false);
		const outcome = await onResend();
		if (outcome?.kind === "sent") setResent(true);
	}

	const canResend = siteKey !== null && !blocked && token !== null && wait === 0 && !pending;
	const resendLabel = pending ? "Sending…" : wait > 0 ? `Resend in ${wait} s` : "Resend the email";

	return (
		<div role="status" aria-live="polite" style={{ ...CARD, padding: 36, display: "flex", flexDirection: "column", gap: 16 }}>
			<svg
				width={36}
				height={36}
				viewBox="0 0 24 24"
				fill="none"
				stroke="currentColor"
				strokeWidth={1.4}
				strokeLinecap="round"
				strokeLinejoin="round"
				aria-hidden="true"
				style={{ color: "var(--text-secondary)" }}
			>
				<rect x="3" y="5" width="18" height="14" rx="2" />
				<path d="M3 7l9 6 9-6" />
			</svg>
			<h2
				ref={headingRef}
				tabIndex={-1}
				style={{ ...disp, outline: "none", margin: 0, fontSize: 30, fontWeight: 600, lineHeight: 1.15, letterSpacing: "-0.03em", color: "var(--text-primary)" }}
			>
				Check your email
			</h2>
			<p style={{ margin: 0, color: "var(--text-secondary)", lineHeight: 1.55 }}>
				We sent a link to <b style={{ color: "var(--text-primary)", overflowWrap: "anywhere" }}>{email}</b>. Open it to confirm your
				request. Until you do, nothing is sent to our team.
			</p>
			{siteKey !== null && !blocked ? (
				<TurnstileWidget key={round} siteKey={siteKey} appearance="interaction-only" onToken={onToken} onUnavailable={onBlocked} />
			) : null}
			{error ? <Notice>{error}</Notice> : null}
			{resent && !error ? (
				<p style={{ margin: 0, fontSize: 13, color: "var(--text-secondary)" }}>Sent again. Open the newest email.</p>
			) : null}
			<div style={{ display: "flex", flexWrap: "wrap", gap: 10 }}>
				<Button type="button" variant="outline" size="sm" pending={pending} disabled={!canResend} onClick={resend}>
					{resendLabel}
				</Button>
				<Button type="button" variant="outline" size="sm" onClick={onDifferentAddress}>
					Use a different address
				</Button>
			</div>
			<p style={{ margin: 0, fontSize: 12.5, color: "var(--text-tertiary)", lineHeight: 1.5 }}>
				Can&apos;t find it? Check spam or promotions. The subject is &ldquo;Confirm your request to Alethia sales&rdquo;.
			</p>
		</div>
	);
}
