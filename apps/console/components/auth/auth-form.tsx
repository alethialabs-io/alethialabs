"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { lookup } from "@/lib/typed-object";
import type React from "react";

import { authClient } from "@/lib/auth/client";
import {
	CHALLENGE_REFUSAL_CODES,
	SIGNUP_CHALLENGE_ACTION,
	SIGNUP_DISPOSABLE_EMAIL,
	SIGNUP_NETWORK_LIMIT,
	isSignupRefusalCode,
	type SignupRefusalCode,
} from "@/lib/auth/signup-guard/codes";
import { requestEmailCode } from "@/app/server/actions/auth";
import { track } from "@/lib/analytics/track";
import {
	isOAuthResumeQuery,
	oauthResumeExpired,
	oauthResumeUrl,
	signedOAuthQuery,
} from "@/lib/auth/oauth-resume";
import { safeNext } from "@/lib/auth/safe-next";
import { useAuthPrefsStore, type AuthMethod } from "@/lib/stores/use-auth-prefs-store";
import { arrayIncludes } from "@/lib/type-guards";
import { AuthCard } from "@/components/auth/auth-shell";
import {
	OAUTH_PROVIDERS,
	arrangeSignInMethods,
	type AuthProvider,
} from "@/components/auth/sign-in-methods";
import { ProviderIcon, PROVIDER_LABELS } from "@repo/ui/provider-icon";
import { Button } from "@repo/ui/button";
import { Input } from "@repo/ui/input";
import {
	InputOTP,
	InputOTPGroup,
	InputOTPSlot,
} from "@repo/ui/input-otp";
import { ArrowRight, Fingerprint, KeyRound, Lock } from "lucide-react";
import { REGEXP_ONLY_DIGITS } from "input-otp";
import { useRouter, useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Controller, useForm, useWatch } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import * as z from "zod";
import { env } from "next-runtime-env";
import { useHydrated } from "@repo/ui/use-hydrated";
import { isOrgSlug } from "@repo/org-slug";
import { hardNavigate } from "@/components/shell/hard-navigate";
import {
	conditionalMediationAvailable,
	PASSKEY_AUTOCOMPLETE,
	shouldReportPasskeyFailure,
} from "@/components/auth/passkey/passkey-sign-in";
import { clearPrefillEmail, readPrefillEmail, writePrefillEmail } from "@/components/auth/prefill-email";
import {
	clearSentCode,
	readLatestSentCode,
	readSentCode,
	resendCooldownLeft,
	writeSentCode,
} from "@/components/auth/sent-code";
import {
	codeSchema,
	defineSignInWizard,
	emailStepSchema,
	SIGN_IN_STEPS,
	type SignInValues,
} from "@/components/auth/sign-in.wizard";
import { STEP_PARAM } from "@/lib/query/view-url-params";
import { useShallowWizardLocation } from "@/lib/wizard/location";
import { SETTLE_FAILED_MESSAGE } from "@/lib/wizard/steps";
import type { Settlement, WizardLocation } from "@/lib/wizard/types";
import { useWizardEngine } from "@/lib/wizard/use-wizard";

export type AuthMode = "login" | "signup";

// Per-mode copy lives in the catalogue (`auth.form.login` / `auth.form.signup`). Logic is
// identical — email-OTP (type "sign-in") creates the user on first verify, so signup and login
// share the same code paths.

/**
 * The sign-in page's location: the shallow one (`lib/wizard/location.ts`), with the URL that names
 * no step read as naming one. A link that carries `?email=` opens on the email step with the address
 * filled in, as it always has; any other opens on the sign-in options. Reading it as a step, rather
 * than as "none", is what lets browser Back return to the address the page was opened on: the
 * engine resumes a URL that names no step at the step the user last moved to.
 *
 * The code step's URL names the step and nothing else (`?step=code`, R6 A-25). The address the code
 * went to is NOT in the URL — it would reach server logs, analytics page views and `Referer` headers.
 * This tab's record of the send (`sent-code.ts`) holds it, and the email step's gate reads it back
 * on a refresh, so the code step still says where the code went.
 */
function signInLocation(base: WizardLocation): WizardLocation {
	return {
		read: (name) => {
			const value = base.read(name);
			if (name !== STEP_PARAM || value !== null) return value;
			return base.read("email") ? SIGN_IN_STEPS.email : SIGN_IN_STEPS.providers;
		},
		push: base.push,
		replace: base.replace,
		leave: base.leave,
	};
}

/** Whether `location` names a step that comes after the email step: the code, or "no account". */
function pastEmailStep(location: WizardLocation): boolean {
	const step = location.read(STEP_PARAM);
	return step !== null && pastEmailStepId(step);
}

/** Whether step `id` comes after the email step: the code, or "no account". */
function pastEmailStepId(id: string): boolean {
	return id === SIGN_IN_STEPS.code || id === SIGN_IN_STEPS.noAccount;
}

/**
 * The address the form shows: the watched value, else the form's own value, else this tab's record
 * of the send. The first that is not blank, trimmed; "" when none is. See the note where it is used.
 */
export function shownAddress(watched: string | undefined, current: string | undefined, recorded: string | null): string {
	for (const candidate of [watched, current, recorded]) {
		const trimmed = candidate?.trim() ?? "";
		if (trimmed !== "") return trimmed;
	}
	return "";
}

/** The email step's gate of the form on screen, set by it (see `settleEmailStep`). */
let mountedSettle: (() => Promise<Settlement>) | null = null;

/**
 * The sign-in wizard, asking the mounted form's gate. With no form mounted it answers that the
 * check failed — never "not started" — so nothing could send a code on its word.
 */
const SIGN_IN_WIZARD = defineSignInWizard(
	() => mountedSettle?.() ?? Promise.resolve({ kind: "unknown", message: SETTLE_FAILED_MESSAGE }),
);

/** Formats a remaining-seconds count as `m:ss` (e.g. 29 → "0:29"). */
function fmtCountdown(seconds: number): string {
	const m = Math.floor(seconds / 60);
	const s = String(seconds % 60).padStart(2, "0");
	return `${m}:${s}`;
}

/**
 * Pulls a 6-digit code out of whatever was pasted — "418 902", "code: 418902", a whole
 * line lifted out of the email. Shared by the OTP field's own paste handling and the
 * step-level listener, so there is one definition of what a pasted code looks like.
 */
function digitsOnly(pasted: string): string {
	return pasted.replace(/\D/g, "").slice(0, 6);
}

// The form's refusals are catalogue keys under `auth.form.errors`, translated where they are shown:
//   sendFailed         — the sign-in code email could not be sent (or the request failed outright);
//   oauthResumeFailed  — sign-in succeeded but the server did not continue the OAuth authorization;
//   connectionExpired  — the provider's signed sign-in link has expired (#8042): the server refuses
//                        every sign-in that carries it, so the only way on is a new link, which only
//                        the client can start;
//   rateLimited        — the auth server is rate-limiting this browser.

/**
 * What the form says when a code is refused, keyed by the email-OTP plugin's error code. Each says
 * what to do next: a wrong code can be corrected, but an expired or exhausted one is gone, and
 * retyping it can never work — those point at Resend. `clear` empties the field only where the
 * code in it is dead; a mistyped digit is easier to fix in place.
 */
const VERIFY_FAILURES = {
	INVALID_OTP: { key: "invalidCode", clear: false },
	OTP_EXPIRED: { key: "codeExpired", clear: true },
	TOO_MANY_ATTEMPTS: { key: "tooManyAttempts", clear: true },
} as const;

/** The refusal for any other code the verify call answers with: never the server's own text. */
const VERIFY_FAILED = { key: "invalidCode", clear: false } as const;

/**
 * The catalogue key (`auth.form.errors`) for each sign-up refusal code. The server's English for
 * the same codes is `SIGNUP_REFUSAL_MESSAGES`; the catalogue's English is identical.
 */
const SIGNUP_REFUSAL_KEYS = {
	[SIGNUP_DISPOSABLE_EMAIL]: "signupDisposableEmail",
	[SIGNUP_NETWORK_LIMIT]: "signupNetworkLimit",
} as const satisfies Record<SignupRefusalCode, string>;

/**
 * The organization name as typed into the SSO entry. A pasted sign-in URL
 * (`https://…/sso/acme`) is reduced to its last segment, because that URL is what the SSO
 * settings page hands out and what people will have to hand.
 */
export function ssoSlugFrom(raw: string): string {
	const trimmed = raw.trim().toLowerCase();
	const marker = trimmed.lastIndexOf("/sso/");
	const tail = marker >= 0 ? trimmed.slice(marker + "/sso/".length) : trimmed;
	return tail.split(/[/?#]/)[0] ?? "";
}

/** The SSO field's message when nothing usable was typed: a catalogue key under `auth.form.errors`. */
const SSO_SLUG_REQUIRED = "ssoSlugRequired";
/** The SSO field's message when the name cannot be an organization slug: a catalogue key too. */
const SSO_SLUG_INVALID = "ssoSlugInvalid";

/**
 * The SSO entry's one field: something that reduces to a well-formed organization slug. Its
 * messages are catalogue keys, translated where the field's error is shown.
 */
const ssoSchema = z.object({
	slug: z
		.string()
		.refine((raw) => ssoSlugFrom(raw).length > 0, SSO_SLUG_REQUIRED)
		.refine((raw) => isOrgSlug(ssoSlugFrom(raw)), SSO_SLUG_INVALID),
});
type SsoValues = z.infer<typeof ssoSchema>;

/**
 * Where a NEW account goes after its first sign-in. Every new account passes through
 * `/onboarding` carrying `next`, by email and by provider alike — except an invitation: an invitee
 * is joining an organization that already exists, so they go straight to the invitation, and
 * accepting it is what completes their setup.
 */
export function newAccountDestination(next: string | null): string {
	if (next === null) return "/onboarding";
	if (next === "/invites/accept" || next.startsWith("/invites/accept?")) return next;
	return `/onboarding?next=${encodeURIComponent(next)}`;
}

/** Allowlisted banner copy keyed by `?error=` / `?message=`, as catalogue keys under
 *  `auth.form.errors`. Arbitrary querystring text is never rendered (anti-phishing) — unknown
 *  codes show no banner. */
const AUTH_MESSAGES = {
	oauth: "oauth",
	access_denied: "accessDenied",
	session_expired: "sessionExpired",
	verify_email: "verifyEmail",
	// The four reasons app/(public)/sso/[slug]/route.ts can bounce back with. They
	// arrive under `sso_error`, and none of them had an entry here — so every SP-
	// initiated SSO failure redirected to a login page that looked completely normal
	// and said nothing at all. An allowlist that silently drops a code its own
	// codebase emits is not an allowlist, it is a dropped error.
	unknown_org: "unknownOrg",
	no_provider: "noProvider",
	sso_unavailable: "ssoUnavailable",
	sign_in_unavailable: "ssoStartFailed",
	// The SSO route's answer when the provider refused the connection's signed link (#8042).
	connection_expired: "connectionExpired",
	// The sign-up controls (lib/auth/signup-guard). An OAuth sign-up they refuse comes back here
	// as `?error=<code>`; the English is the server's own (`SIGNUP_REFUSAL_MESSAGES`).
	...SIGNUP_REFUSAL_KEYS,
} as const;

/** A banner's catalogue key under `auth.form.errors`. */
type BannerKey = (typeof AUTH_MESSAGES)[keyof typeof AUTH_MESSAGES];

/**
 * The banner's catalogue key for a `?error=` / `?message=` / `?sso_error=` redirect, or null.
 *
 * Every `error` value is read, last first, because Better Auth APPENDS its own `error` to the
 * errorCallbackURL it was given, which already carries `?error=oauth`. A refused OAuth sign-up
 * therefore arrives as `?error=oauth&error=SIGNUP_NETWORK_LIMIT`, and reading only the first value
 * would show the generic provider message instead of the reason. Only allowlisted codes render;
 * `error_description` never does.
 */
function bannerFor(searchParams: URLSearchParams): BannerKey | null {
	const codes = [
		...searchParams.getAll("error").reverse(),
		searchParams.get("message"),
		searchParams.get("sso_error"),
	];
	for (const code of codes) {
		if (code && Object.hasOwn(AUTH_MESSAGES, code)) return lookup(AUTH_MESSAGES, code) ?? null;
	}
	return null;
}

/** Turnstile's explicit-render script. Loaded only when the sign-up challenge is configured. */
const TURNSTILE_SCRIPT_SRC = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";

/** The slice of the Turnstile browser API the form uses. */
interface TurnstileApi {
	render: (
		el: HTMLElement,
		opts: {
			sitekey: string;
			action: string;
			appearance: "always" | "execute" | "interaction-only";
			callback: (token: string) => void;
			"expired-callback": () => void;
			"error-callback": () => void;
		},
	) => string | undefined;
	remove: (widgetId: string) => void;
}

/** Narrows an unknown value to the Turnstile API by the two methods the form calls. */
function isTurnstileApi(v: unknown): v is TurnstileApi {
	return (
		typeof v === "object" &&
		v !== null &&
		"render" in v &&
		typeof v.render === "function" &&
		"remove" in v &&
		typeof v.remove === "function"
	);
}

/** The Turnstile API the script installed on `window`, or null before it has loaded. */
function turnstileApi(): TurnstileApi | null {
	const api: unknown = Reflect.get(window, "turnstile");
	return isTurnstileApi(api) ? api : null;
}

let turnstileLoad: Promise<TurnstileApi> | null = null;

/** Loads the Turnstile script once per page and resolves with its API. */
function loadTurnstile(): Promise<TurnstileApi> {
	const ready = turnstileApi();
	if (ready) return Promise.resolve(ready);
	turnstileLoad ??= new Promise<TurnstileApi>((resolve, reject) => {
		const script = document.createElement("script");
		script.src = TURNSTILE_SCRIPT_SRC;
		script.async = true;
		script.onload = () => {
			const api = turnstileApi();
			if (api) resolve(api);
			else reject(new Error("challenge unavailable"));
		};
		script.onerror = () => {
			turnstileLoad = null;
			reject(new Error("challenge unavailable"));
		};
		document.head.appendChild(script);
	});
	return turnstileLoad;
}

/**
 * The sign-up challenge (REL-L10). Renders a Turnstile widget and reports its token — or null when
 * the token expires or the widget fails. A token is single-use: the parent remounts this (a new
 * `key`) after every send so the next send gets a fresh one. `interaction-only` keeps it invisible
 * unless Cloudflare decides the visitor must click.
 */
export function SignupChallenge({
	siteKey,
	onToken,
	onUnavailable,
}: {
	siteKey: string;
	onToken: (token: string | null) => void;
	onUnavailable: () => void;
}) {
	const el = useRef<HTMLDivElement>(null);
	// The callbacks change identity every render; the widget must not be re-rendered for that.
	const handlers = useRef({ onToken, onUnavailable });
	useEffect(() => {
		handlers.current = { onToken, onUnavailable };
	});

	useEffect(() => {
		let cancelled = false;
		let widgetId: string | undefined;
		loadTurnstile()
			.then((api) => {
				if (cancelled || !el.current) return;
				widgetId = api.render(el.current, {
					sitekey: siteKey,
					action: SIGNUP_CHALLENGE_ACTION,
					appearance: "interaction-only",
					callback: (token) => handlers.current.onToken(token),
					"expired-callback": () => handlers.current.onToken(null),
					"error-callback": () => handlers.current.onToken(null),
				});
			})
			.catch(() => {
				if (!cancelled) handlers.current.onUnavailable();
			});
		return () => {
			cancelled = true;
			if (widgetId) turnstileApi()?.remove(widgetId);
		};
	}, [siteKey]);

	return <div ref={el} className="flex justify-center empty:hidden" />;
}

/**
 * One OAuth provider tile — spinner while its own sign-in is in flight.
 *
 * `compact` is the three-up row. Each of its tiles is a third of the card, which is about 60px
 * wide at a 320px viewport: no label fits beside the icon there, so below 400px the label goes
 * screen-reader-only and the tile is its icon. `min-w-0` + `truncate` is the backstop for the
 * widths in between — the Button is `whitespace-nowrap`, so without them a long label does not
 * wrap or shrink, it paints past the border.
 */
function ProviderButton({
	provider,
	isLoading,
	loadingProvider,
	compact = false,
	onSelect,
}: {
	provider: AuthProvider;
	isLoading: boolean;
	loadingProvider: string | null;
	/** Rendered in the three-up row rather than on its own full-width line. */
	compact?: boolean;
	onSelect: (provider: AuthProvider) => void;
}) {
	return (
		<Button
			type="button"
			variant="outline"
			onClick={() => onSelect(provider)}
			disabled={isLoading}
			pending={loadingProvider === provider}
			// The three-up tiles take tighter padding and gap: at the card's desktop width a tile is
			// ~105px, and the default 16px sides left "Bitbucket" ~47px of the ~60px it needs.
			className={
				compact
					? "h-[46px] w-full min-w-0 gap-[6px] border-border-strong px-2 text-ui-md hover:border-ring hover:bg-surface-muted"
					: "h-[46px] w-full min-w-0 gap-[9px] border-border-strong text-ui-md hover:border-ring hover:bg-surface-muted"
			}
		>
			<ProviderIcon provider={provider} size={17} decorative />
			<span className={compact ? "min-w-0 truncate max-[399px]:sr-only" : "min-w-0 truncate"}>
				{lookup(PROVIDER_LABELS, provider)}
			</span>
		</Button>
	);
}

/**
 * The remembered method, leading the provider step as the full-width primary button.
 *
 * The "Last used" badge used to sit INLINE after the label, inside a Button that is
 * `whitespace-nowrap`. On the three-up row a tile is ~100px wide at the card's full width, and
 * icon + "Bitbucket" + badge needed roughly twice that — nowrap forbids wrapping and nothing let
 * the content shrink, so the badge painted out past the tile's border. The badge now sits on the
 * button's top edge, out of the label's flow, so the two cannot collide at any width; the label
 * drops "Continue with" below 400px and truncates as a last resort.
 *
 * The badge is aria-hidden and the BUTTON names itself — "<Method> (last used)". Letting the
 * badge text join the name by itself announced "GitHubLast used": the accessible name
 * concatenates descendant text and knows nothing about spacing.
 */
function LeadMethodButton({
	method,
	isLoading,
	loadingProvider,
	onSelect,
}: {
	method: AuthMethod;
	isLoading: boolean;
	loadingProvider: string | null;
	onSelect: (method: AuthMethod) => void;
}) {
	const t = useTranslations("auth.form.lead");
	// A passkey never reads its name: it has its own sentence.
	const name = method === "email" ? t("emailName") : method === "passkey" ? "" : lookup(PROVIDER_LABELS, method);
	const spinning = loadingProvider === method;
	return (
		<Button
			type="button"
			onClick={() => onSelect(method)}
			disabled={isLoading}
			pending={spinning}
			variant="outline"
			aria-label={method === "passkey" ? t("passkeyLastUsed") : t("continueWithLastUsed", { method: name ?? "" })}
			className="relative h-[46px] w-full min-w-0 gap-[9px] border-ring bg-surface-muted text-ui-md hover:bg-surface-muted"
		>
			{method === "email" ? (
				<KeyRound className="size-4 opacity-80" />
			) : method === "passkey" ? (
				<Fingerprint className="size-4 opacity-80" />
			) : (
				<ProviderIcon provider={method} size={17} decorative />
			)}
			<span className="min-w-0 truncate">
				{/* "Continue with Bitbucket" does not fit a 320px viewport's card; the
				    provider's name alone does. Email keeps the phrase — it fits. A passkey
				    says what it does: "Sign in with a passkey". */}
				{method === "passkey" ? (
					t("passkey")
				) : (
					<>
						<span className={method === "email" ? undefined : "max-[399px]:hidden"}>
							{t("continueWith")}{" "}
						</span>
						{name}
					</>
				)}
			</span>
			<span
				aria-hidden="true"
				className="vx-badge-mono pointer-events-none absolute -top-[7px] right-3 border bg-background px-1.5 py-px leading-none"
			>
				{t("lastUsed")}
			</span>
		</Button>
	);
}

interface AuthFormProps {
	mode: AuthMode;
	/**
	 * Whether this instance offers passkey sign-in (the passkey plugin is mounted: an enterprise
	 * build, EDN-E9-UI #8656). The login page asks the auth server; sign-up never offers it.
	 */
	passkeys?: boolean;
}

/**
 * Passwordless auth form for both `/login` and `/signup`. Three steps —
 * providers → email → code, or "no account" in place of the code — keeping the email
 * entry on its own card (Alethia's variant of the design, which inlines it). The steps
 * run on the wizard engine (`sign-in.wizard.ts`). On success a new account lands in
 * the `/onboarding` flow; an existing sign-in resumes `next` / `/dashboard`.
 */
export function AuthForm({ mode, passkeys: passkeysOffered = false }: AuthFormProps) {
	// Passkey sign-in signs an existing account in; it never creates one.
	const passkeys = passkeysOffered && mode === "login";
	const t = useTranslations("auth.form");
	const te = useTranslations("auth.form.errors");
	const copy =
		mode === "login"
			? {
					eyebrow: t("login.eyebrow"),
					title: t("login.title"),
					// No sub-line on /login (first-run design 2026-12-29, sign-in Δ1): the one it had,
					// "Your clusters are where you left them.", was said to every visitor, including one
					// who has never had a cluster.
					sub: null,
					emailEyebrow: t("login.emailEyebrow"),
					emailTitle: t("login.emailTitle"),
					verifyCta: t("login.verifyCta"),
				}
			: {
					eyebrow: t("signup.eyebrow"),
					title: t("signup.title"),
					sub: t("signup.sub"),
					emailEyebrow: t("signup.emailEyebrow"),
					emailTitle: t("signup.emailTitle"),
					verifyCta: t("signup.verifyCta"),
				};
	const searchParams = useSearchParams();
	const router = useRouter();

	// URL params: prefill the email (and skip the provider grid), validate `next`,
	// and surface an allowlisted banner message.
	const prefillEmail = searchParams.get("email") ?? "";
	const next = safeNext(searchParams.get("next"));

	// What the browser remembers from last time. Read AFTER mount, never during render:
	// this form is server-prerendered and then hydrated, so a first client render that
	// consulted localStorage would not match the server's HTML. The DOM is identical on the
	// first client render and the remembered marks appear on the second.
	const rememberedMethod = useAuthPrefsStore((s) => s.lastMethod);
	const rememberedEmail = useAuthPrefsStore((s) => s.lastEmail);
	const remember = useAuthPrefsStore((s) => s.remember);
	const forget = useAuthPrefsStore((s) => s.forget);
	const mounted = useHydrated();
	/** Wraps the OTP field, so the window paste listener can tell "already handled" from "not". */
	const otpRef = useRef<HTMLDivElement>(null);
	const lastMethod = mounted ? rememberedMethod : null;

	// `?provider=github` (etc.) auto-starts that OAuth provider once — one-click deep links from
	// marketing/docs. Validated against the allowlist, and read once: the form opens already
	// "signing in with" it, and the effect below starts the hand-off.
	const [hintedProvider] = useState<AuthProvider | null>(() => {
		const hinted = searchParams.get("provider");
		return hinted && arrayIncludes(OAUTH_PROVIDERS, hinted) ? hinted : null;
	});

	const [isLoading, setIsLoading] = useState(hintedProvider !== null);
	const [loadingProvider, setLoadingProvider] = useState<string | null>(hintedProvider);

	// The steps run on the wizard engine (`sign-in.wizard.ts`, #6953): the step is the URL's
	// `?step=`, so browser Back moves between steps and a refresh stays put (A-25), and the address
	// and the six digits are one react-hook-form (A-18). The person is signed out, so there is no
	// viewer and no draft. The email step's gate is `settleEmailStep` below.
	const baseLocation = useShallowWizardLocation();
	const wizard = useWizardEngine<SignInValues, SignInValues>(
		SIGN_IN_WIZARD,
		{
			defaultValues: { email: prefillEmail, code: "" },
			scope: mode,
			// Never called: verifying the code is the form's own call (`handleVerify`).
			onSubmit: () => undefined,
		},
		{ location: signInLocation(baseLocation), viewerId: null },
	);
	const { form } = wizard;
	const step = wizard.current.id;
	// `email` / `code` are the watched values, for the copy and the disabled states that read them.
	//
	// The address is NOT the watched value alone. `useWatch` keeps its own copy, and a write made
	// before it subscribes never reaches that copy: the remembered address seeded after mount, and
	// the gate's resume of a refreshed code step, both land there. The engine re-renders on every
	// value change, so the form's own value is current on every render — and the code step is only
	// ever shown once the form holds a valid address (the email step's schema gates it). On prod
	// (2026-12-21) the stale copy made the code step read "We sent a 6-digit code to ." for a
	// returning user whose address was the remembered one. The tab's record of the send is the last
	// fallback, past the email step only.
	const watchedEmail = useWatch({ control: form.control, name: "email" });
	const code = useWatch({ control: form.control, name: "code" });
	const email = shownAddress(
		watchedEmail,
		form.getValues("email"),
		mounted && pastEmailStepId(step) ? (readLatestSentCode(mode)?.email ?? null) : null,
	);

	/**
	 * The email step's gate: this tab's record of what the server last did for the address in the
	 * field (`sent-code.ts`). A send it answered for is done, and continues at the code field — or at
	 * "no account" — so nothing re-sends it.
	 */
	const settleEmailStep = async (): Promise<Settlement> => {
		const typed = form.getValues("email").trim();
		// A URL past the email step with no address in the field is a refresh of the code (or "no
		// account") step: the address is this tab's record of the send, not the URL's to carry.
		const resuming = typed === "" && pastEmailStep(baseLocation);
		const sent = resuming ? readLatestSentCode(mode) : readSentCode(mode, typed);
		if (sent === null) return { kind: "not-started" };
		if (resuming) form.setValue("email", sent.email);
		return {
			kind: "done",
			continueAt: sent.route === "code" ? SIGN_IN_STEPS.code : SIGN_IN_STEPS.noAccount,
		};
	};
	// Mounted as the gate in a layout effect, which runs before the engine's boot effect first asks it.
	useLayoutEffect(() => {
		mountedSettle = settleEmailStep;
		return () => {
			if (mountedSettle === settleEmailStep) mountedSettle = null;
		};
	});
	/**
	 * A user's move back to the sign-in options or the email step: a history entry, so the browser's
	 * Back undoes it. Written straight to the URL rather than through `goTo`, which waits for the
	 * engine's first answer from the gate; neither step is past the gate, so neither needs it, and
	 * a click in the first instant after the page loads is not lost.
	 */
	const showStep = (id: typeof SIGN_IN_STEPS.providers | typeof SIGN_IN_STEPS.email) =>
		baseLocation.push({ [STEP_PARAM]: id });
	/** Replaces the code field's value (a paste, a reset). */
	const setCode = (value: string) => form.setValue("code", value);

	// Pre-fill the address once, after mount, and only when the field is still empty.
	//
	// Three sources, in order. An inbound `?email=` (an invitation, a marketing link) is already in
	// the field: it is moved to this tab's hand-off record (`prefill-email.ts`) and taken out of the
	// address bar, so it reaches no further page view, log line or `Referer`, yet survives the
	// switch to the other auth page. Otherwise the address the other auth page handed over in this
	// tab ("no account" → Create an account, the switch link) fills the field and opens the email
	// step, as `?email=` did. Otherwise the remembered address fills the field, the value only:
	//
	// The VALUE only. The step is the URL's, and feeding remembered state into it would
	// move a returning user off the provider tiles and onto the email form a beat after the
	// page settled, which is a worse experience than the one this is meant to improve. The
	// field is not on screen until the email step opens (a prefilled address opens on it,
	// and then this never writes), so the write is not seen.
	const emailSeeded = useRef(false);
	useEffect(() => {
		if (!mounted || emailSeeded.current) return;
		emailSeeded.current = true;
		// A URL that names no step but carries `?email=` reads as the email step; keep it there.
		const stepless = baseLocation.read(STEP_PARAM) === null;
		if (prefillEmail) {
			writePrefillEmail(prefillEmail);
			baseLocation.replace(stepless ? { email: null, [STEP_PARAM]: SIGN_IN_STEPS.email } : { email: null });
			return;
		}
		if (form.getValues("email")) return;
		const handed = readPrefillEmail();
		if (handed !== null) {
			form.setValue("email", handed);
			if (stepless) baseLocation.replace({ [STEP_PARAM]: SIGN_IN_STEPS.email });
			return;
		}
		if (rememberedEmail) form.setValue("email", rememberedEmail);
		// eslint-disable-next-line react-hooks/exhaustive-deps -- once per mount; baseLocation is rebuilt every render
	}, [mounted, prefillEmail, rememberedEmail, form]);

	// SSO entry (A-13): a slug field revealed under the provider tiles, which hands off to the
	// SP-initiated route `/sso/<slug>` — the same address the SSO settings page gives out.
	const [ssoOpen, setSsoOpen] = useState(false);
	const ssoForm = useForm<SsoValues>({
		resolver: zodResolver(ssoSchema),
		defaultValues: { slug: "" },
	});
	// The banner, with the step it was raised on: a refusal belongs to the step that drew it, so going
	// back or forward (a button, or the browser's Back) leaves it behind. A `?error=` banner from a
	// redirect belongs to no step and stays until an action replaces it.
	const [notice, setNotice] = useState<{ text: string; step: string | null } | null>(() => {
		// An auto-started provider clears any banner, as a click on its tile does.
		if (hintedProvider !== null) return null;
		const key = bannerFor(new URLSearchParams(searchParams.toString()));
		return key === null ? null : { text: te(key), step: null };
	});
	const error = notice !== null && (notice.step === null || notice.step === step) ? notice.text : null;
	/** Shows `text` on the current step, or clears the banner for null. */
	const setError = (text: string | null) => setNotice(text === null ? null : { text, step });

	// The sign-up challenge on code issuance (REL-L10): on only when the deployment configured a
	// Turnstile site key (lib/config/auth.ts `getSignupChallengeConfig`, which also needs the
	// server's secret). `challengeRound` remounts the widget after each send, because a token is
	// single-use; `challengeToken` is the current round's token, null until the widget yields one.
	const challengeSiteKey = env("NEXT_PUBLIC_TURNSTILE_SITE_KEY")?.trim() || null;
	const [challengeToken, setChallengeToken] = useState<string | null>(null);
	const [challengeRound, setChallengeRound] = useState(0);
	const challengePending = challengeSiteKey !== null && challengeToken === null;
	/** Spends the current token: clears it and remounts the widget for a fresh one. */
	const nextChallengeRound = () => {
		setChallengeToken(null);
		setChallengeRound((r) => r + 1);
	};
	const challenge =
		challengeSiteKey !== null ? (
			<SignupChallenge
				key={challengeRound}
				siteKey={challengeSiteKey}
				onToken={setChallengeToken}
				onUnavailable={() => setError(te("challengeUnavailable"))}
			/>
		) : null;

	// Resend guard (#8271): the wait is derived from this tab's record of the confirmed send
	// (`sent-code.ts`), which holds the send time and how many resends led to it, so a refresh shows
	// the seconds really left. The record lives in sessionStorage, which the server render cannot
	// see, so it is read only once hydrated; until then the link is closed rather than open.
	// `clock` is the time the wait is measured at, moved on once a second while the wait runs and
	// at each send.
	const [clock, setClock] = useState(() => Date.now());
	const sentRecord = mounted && step === SIGN_IN_STEPS.code ? readSentCode(mode, email, clock) : null;
	const cooldown = sentRecord !== null && sentRecord.route === "code" ? resendCooldownLeft(sentRecord, clock) : 0;
	const resendClosed = !mounted || cooldown > 0;

	// Tick the wait down once per second while it runs.
	useEffect(() => {
		if (cooldown <= 0) return;
		const id = setTimeout(() => setClock(Date.now()), 1000);
		return () => clearTimeout(id);
	}, [cooldown, clock]);

	// OAuth-resume context: the OAuth provider sent a signed-out authorize request here, signed
	// (lib/auth/oauth-resume.ts). The plugin resumes it, not this form: the auth client adds the
	// signed query to the sign-in request, and the server runs the authorization once the session
	// cookie is set. Social sign-in resumes on the provider's callback, a navigation, so it needs
	// nothing here. Email OTP verifies over fetch, so the form follows the URL the verify answers.
	const isOAuthResume = isOAuthResumeQuery(new URLSearchParams(searchParams.toString()));

	/**
	 * Whether this is an OAuth resume whose signed link has expired (#8042). Asked at each sign-in,
	 * not once, because the link expires while the page is open.
	 */
	const resumeExpired = (): boolean =>
		isOAuthResume && oauthResumeExpired(new URLSearchParams(searchParams.toString()));

	// Where a successful auth lands. New accounts (signup) go to the onboarding
	// wizard; the wizard itself is also gated server-side as a safety net. On an OAuth resume the
	// server sends the browser to the client instead, so this is only where it lands if it does not.
	const successDestination =
		mode === "signup" ? newAccountDestination(next) : (next ?? "/dashboard");

	/** The banner for a provider hand-off that never left the page, naming the provider by its label. */
	const oauthFailedMessage = (provider: AuthProvider): string =>
		te("oauthStartFailed", { provider: lookup(PROVIDER_LABELS, provider) ?? provider });

	/**
	 * The OAuth hand-off itself, for a form already marked as signing in with `provider` (by a
	 * click, or by the `?provider=` hint's initial state). Every exit that does not reach the
	 * provider rolls the form back.
	 */
	const startOAuth = async (provider: AuthProvider) => {
		// The server refuses a sign-in that carries an expired connection link (#8042).
		if (resumeExpired()) {
			setError(te("connectionExpired"));
			setIsLoading(false);
			setLoadingProvider(null);
			return;
		}
		// Native providers go through signIn.social; self-hosted GitLab +
		// Bitbucket are wired via the genericOAuth plugin (signIn.oauth2). Both
		// redirect the browser, so control only returns here on error.
		// First-time OAuth users land in onboarding (carrying `next`); existing users
		// resume `next`/dashboard. Provider failures bounce back with ?error=oauth.
		const callbackURL = successDestination;
		const newUserCallbackURL = newAccountDestination(next);
		const errorCallbackURL = `${mode === "signup" ? "/signup" : "/login"}?error=oauth`;
		// 1.7 promoted the generic providers (gitlab, bitbucket) to first-class social
		// providers and deleted `signIn.oauth2`, so the github/google split is gone —
		// one call now covers every provider.
		// Remember the choice before handing off. OAuth leaves the page, so there is no
		// "after" to run here — this is the last moment this code is alive.
		//
		// That makes the write optimistic, so EVERY path that does not reach the provider
		// has to roll it back: the error branch below, and the no-url/no-error branch at
		// the end. Both call forget(). Only the `window.location.href` hand-off keeps the
		// mark. This comment used to assert that a failed attempt never leaves a mark
		// while the third branch quietly did — the invariant is only worth stating if
		// every exit actually holds it.
		remember(provider);

		const { data, error } = await authClient.signIn.social({
			provider,
			callbackURL,
			newUserCallbackURL,
			errorCallbackURL,
		});

		if (error) {
			// The hand-off never happened — don't leave "Last used" on a tile that failed. The
			// copy is the form's own, naming the provider by its label: the auth server's message
			// is not written for this screen, and the raw id ("github") is not a name.
			forget();
			setError(oauthFailedMessage(provider));
			setIsLoading(false);
			setLoadingProvider(null);
			return;
		}
		// Better Auth's redirect plugin normally navigates on `{ url, redirect: true }`,
		// but don't depend on it — redirect explicitly so the button never hangs on the
		// spinner. If there's neither a url nor an error, surface it instead of spinning.
		if (data && "url" in data && typeof data.url === "string" && data.url) {
			window.location.href = data.url;
			return;
		}
		// Third exit, and the one the rollback originally missed: no url AND no error, so
		// the hand-off never happened either. Without this the tile keeps its "Last used"
		// mark and the form goes on recommending the provider that most recently failed.
		forget();
		setError(oauthFailedMessage(provider));
		setIsLoading(false);
		setLoadingProvider(null);
	};

	/**
	 * Signs in with a passkey (EDN-E9-UI #8656): the browser's prompt, or — with `autoFill` — the
	 * passkeys the browser offers in the email field's autofill. A success lands where any sign-in
	 * does and marks "passkey" as the method last used; a failure is the banner, except an autofill
	 * ceremony the browser ended because the person typed instead.
	 */
	const handlePasskeyLogin = async (autoFill = false) => {
		if (!passkeys) return;
		if (resumeExpired()) {
			setError(te("connectionExpired"));
			return;
		}
		if (!autoFill) {
			setIsLoading(true);
			setLoadingProvider("passkey");
			setError(null);
		}
		let data: unknown = null;
		let error: { code?: string; status?: number } | null = null;
		try {
			({ data, error } = await authClient.signIn.passkey({ autoFill }));
		} catch {
			error = { code: "AUTH_CANCELLED" };
		}
		if (error) {
			if (shouldReportPasskeyFailure(autoFill, error)) setError(te("passkeyFailed"));
			setIsLoading(false);
			setLoadingProvider(null);
			return;
		}
		track("login_succeeded", { method: "passkey" });
		remember("passkey");
		if (isOAuthResume) {
			const resume = oauthResumeUrl(data);
			if (resume !== null) {
				hardNavigate(resume);
				return;
			}
			setError(te("oauthResumeFailed"));
			setIsLoading(false);
			setLoadingProvider(null);
			return;
		}
		router.push(successDestination);
	};

	// The email step offers saved passkeys in the field's autofill where the browser can (conditional
	// mediation). Started once per visit to the step; the browser ends it when the person types.
	useEffect(() => {
		if (!passkeys || step !== SIGN_IN_STEPS.email) return;
		let cancelled = false;
		void conditionalMediationAvailable().then((available) => {
			if (available && !cancelled) void handlePasskeyLogin(true);
		});
		return () => {
			cancelled = true;
		};
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [passkeys, step]);

	/** A provider tile's click: marks the form as signing in with it, then hands off. */
	const handleOAuthLogin = async (provider: AuthProvider) => {
		setIsLoading(true);
		setLoadingProvider(provider);
		setError(null);
		await startOAuth(provider);
	};

	// Start the `?provider=` hint's hand-off once. The form's initial state already says it is
	// signing in with that provider, so nothing is set here before the request.
	const providerHintFired = useRef(false);
	useEffect(() => {
		if (providerHintFired.current || hintedProvider === null) return;
		providerHintFired.current = true;
		void startOAuth(hintedProvider);
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, []);

	/**
	 * Asks the server to email a sign-in code. Answers the sentence to show when it was not sent,
	 * or null when it was — so neither caller advances to (or resets) the code step on a send that
	 * never happened. Every sentence is the form's own: a provider failure answers
	 * SIGN_IN_CODE_SEND_FAILED (lib/auth/index.ts), a refused challenge or sign-up has shared copy,
	 * and anything else — including a call that throws — is the generic "couldn't send". The auth
	 * server's `message` is never shown.
	 */
	const sendCode = async (): Promise<string | null> => {
		// The server would refuse the send for the expired signature it carries; say what to do.
		if (resumeExpired()) return te("connectionExpired");
		const type: "sign-in" = "sign-in";
		const body = { email: form.getValues("email").trim(), type };
		// With the challenge on, the token rides in the header Better Auth's captcha plugin reads,
		// and is spent whatever the answer — the next send needs a new one.
		const token = challengeToken;
		if (challengeSiteKey !== null) nextChallengeRound();
		try {
			const { error } = token
				? await authClient.emailOtp.sendVerificationOtp(body, {
						headers: { "x-captcha-response": token },
					})
				: await authClient.emailOtp.sendVerificationOtp(body);
			if (!error) return null;
			if (error.code && CHALLENGE_REFUSAL_CODES.includes(error.code)) {
				return te("challengeRefused");
			}
			if (isSignupRefusalCode(error.code)) return te(SIGNUP_REFUSAL_KEYS[error.code]);
			if (error.status === 429) return te("rateLimited");
			return te("sendFailed");
		} catch {
			return te("sendFailed");
		}
	};

	/**
	 * The email step's Continue. It moves on only through the engine's gate (`sign-in.wizard.ts`),
	 * which asks this tab's record of what the server last did for the address in the field. An
	 * address the server already answered for moves straight on — so a refresh, Back, or a second
	 * Continue never emails a second code (Resend is the one way to ask for one). Any other address
	 * gets the account check, then the send, and the record of that send is what moves the form.
	 */
	const handleSendCode = async () => {
		if (challengePending || isLoading || !wizard.ready) return;
		const address = form.getValues("email").trim();
		/**
		 * The next step. An address the page was opened with (`?email=`) leaves the URL first: the
		 * entry stays the email step, so Back returns to it, and the code step's URL carries no
		 * personal data. A refresh there reads the address from this tab's record of the send.
		 */
		const moveOn = async () => {
			baseLocation.replace({ email: null, [STEP_PARAM]: SIGN_IN_STEPS.email });
			await wizard.next();
		};
		// An address that does not parse: the engine's `next()` puts the sentence under the field.
		if (!emailStepSchema.safeParse({ email: address }).success) {
			await wizard.next();
			return;
		}
		if (readSentCode(mode, address) !== null) {
			setError(null);
			setCode("");
			await moveOn();
			return;
		}
		setIsLoading(true);
		setLoadingProvider("email");
		setError(null);

		try {
			// Gate the login flow: an unknown email is emailed a "sign up" message
			// instead of silently creating an account. Signup always proceeds.
			//
			// A server action that THROWS reaches the browser as the framework's masked
			// production sentence, so a throw here is "couldn't send", never its message.
			let outcome: "send-otp" | "no-account" | "rate-limited";
			try {
				({ outcome } = await requestEmailCode({ email: address, mode }));
			} catch {
				setError(te("sendFailed"));
				return;
			}
			if (outcome === "rate-limited") {
				setError(te("rateLimited"));
				return;
			}
			if (outcome === "no-account") {
				writeSentCode(mode, address, "no-account");
				await moveOn();
				return;
			}
			const failure = await sendCode();
			if (failure) {
				setError(failure);
				return;
			}
			track("signup_email_requested", { mode });
			const sentAt = Date.now();
			writeSentCode(mode, address, "code", sentAt);
			setClock(sentAt);
			setCode("");
			await moveOn();
		} finally {
			setIsLoading(false);
			setLoadingProvider(null);
		}
	};

	const handleVerify = async (value: string) => {
		if (!codeSchema.safeParse({ code: value }).success || isLoading) return;
		setIsLoading(true);
		setLoadingProvider("verify");
		setError(null);

		// A call that throws (the connection dropped) is a failed verify like any other, with no
		// code to branch on — it must not leave the form stuck on "Verifying…".
		let error: { code?: string; status?: number } | null;
		let data: unknown = null;
		try {
			// The address the step names is the one verified: never a blank the page did not show.
			({ data, error } = await authClient.signIn.emailOtp({
				email,
				otp: value,
			}));
		} catch {
			error = { status: 0 };
		}
		if (error) {
			// A refused NEW account (lib/auth/signup-guard) is not a wrong code: say why, from the
			// shared copy. An expired or exhausted code points at Resend, because retyping it can
			// never work; anything else is still "that code didn't work".
			// An expired connection link is neither: no sign-in on this page can continue it.
			const known = lookup(VERIFY_FAILURES, error.code ?? "") ?? VERIFY_FAILED;
			const failure: { message: string; clear: boolean } = resumeExpired()
				? { message: te("connectionExpired"), clear: false }
				: isSignupRefusalCode(error.code)
					? { message: te(SIGNUP_REFUSAL_KEYS[error.code]), clear: true }
					: error.status === 429
						? { message: te("rateLimited"), clear: false }
						: { message: te(known.key), clear: known.clear };
			setError(failure.message);
			if (failure.clear) setCode("");
			setIsLoading(false);
			setLoadingProvider(null);
			return;
		}
		track("login_succeeded", { method: "otp" });
		// The sign-in is done; the record of its code has nothing left to guard.
		clearSentCode();
		clearPrefillEmail();
		// Verified, so this address is worth keeping — see the note on `lastEmail`.
		remember("email", email);
		// On an OAuth resume the verify's answer is the server's next step (the client's redirect_uri
		// with the code, or the consent page). Follow it; never fall through to the dashboard.
		if (isOAuthResume) {
			const resume = oauthResumeUrl(data);
			if (resume !== null) {
				hardNavigate(resume);
				return;
			}
			setError(te("oauthResumeFailed"));
			setIsLoading(false);
			setLoadingProvider(null);
			return;
		}
		router.push(successDestination);
	};

	// Paste anywhere on the code step. The OTP field handles its own paste, but only
	// while one of its slots holds focus — and the natural gesture after switching to the
	// mail app and back is Cmd-V against a page nobody has clicked. This catches that.
	//
	// It defers to the field whenever the paste is already headed there (checked via the
	// event target, not activeElement, so a slot that is focused but not the target still
	// resolves correctly), so a code is never applied twice.
	useEffect(() => {
		if (step !== SIGN_IN_STEPS.code) return;
		const onPaste = (e: ClipboardEvent) => {
			const target = e.target;
			if (target instanceof Node && otpRef.current?.contains(target)) return;
			const pasted = digitsOnly(e.clipboardData?.getData("text") ?? "");
			if (pasted.length < 6) return;
			e.preventDefault();
			setCode(pasted);
			void handleVerify(pasted);
		};
		window.addEventListener("paste", onPaste);
		return () => window.removeEventListener("paste", onPaste);
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [step, email, isLoading]);

	const handleResend = async () => {
		if (resendClosed || isLoading || challengePending) return;
		// The count rides in the record, so the escalating wait also survives a refresh.
		const resends = (sentRecord?.resends ?? 0) + 1;
		setIsLoading(true);
		setLoadingProvider("resend");
		setError(null);
		try {
			const failure = await sendCode();
			if (failure) {
				setError(failure);
				return;
			}
			const sentAt = Date.now();
			writeSentCode(mode, email, "code", sentAt, resends);
			setClock(sentAt);
			setCode("");
		} finally {
			setIsLoading(false);
			setLoadingProvider(null);
		}
	};

	/**
	 * Back to the email step, clearing the half-typed code and any stale error. A step of its own in
	 * the history, so the browser's Back returns to the code. The record of the sent code stays:
	 * Continue with the same address comes back here without sending another.
	 */
	const backToEmail = () => {
		setCode("");
		setError(null);
		showStep(SIGN_IN_STEPS.email);
	};

	// The email field has one rule (`emailStepSchema`), so any error on it is that rule's sentence.
	const emailError = form.formState.errors.email?.message ? te("invalidEmail") : undefined;
	const ssoErrorKey = ssoForm.formState.errors.slug?.message;
	const ssoError =
		ssoErrorKey === undefined ? undefined : te(ssoErrorKey === SSO_SLUG_INVALID ? SSO_SLUG_INVALID : SSO_SLUG_REQUIRED);

	/** The SSO entry's submit: hands off to the organization's SP-initiated sign-in route. */
	const handleSsoContinue = (values: SsoValues) => {
		setIsLoading(true);
		setLoadingProvider("sso");
		setError(null);
		if (resumeExpired()) {
			setError(te("connectionExpired"));
			setIsLoading(false);
			setLoadingProvider(null);
			return;
		}
		const slug = ssoSlugFrom(values.slug);
		// On an OAuth resume, the provider's signed query goes to the route, which puts it in the
		// sign-in body as the auth client does for email and social sign-in (#8042). Without it the
		// SSO sign-in lands in the console and the connecting app never hears back.
		const oauthQuery = isOAuthResume ? signedOAuthQuery(window.location.search) : null;
		const params = [
			next ? `next=${encodeURIComponent(next)}` : null,
			oauthQuery ? `oauth_query=${encodeURIComponent(oauthQuery)}` : null,
		].filter((p) => p !== null);
		const search = params.length > 0 ? `?${params.join("&")}` : "";
		// A full document load: `/sso/<slug>` is a route handler that redirects to the identity
		// provider, which a client-side push cannot follow.
		hardNavigate(`/sso/${encodeURIComponent(slug)}${search}`);
	};

	// `role="alert"`: on a failed verification the text swaps in place (and, for a dead
	// code, the OTP field clears underneath it). A sighted user sees both; without a live
	// region a screen-reader user got neither.
	const errorBanner = error ? (
		<div
			role="alert"
			className="border border-destructive/20 bg-destructive/10 px-4 py-3 text-sm text-destructive"
		>
			{error}
		</div>
	) : null;

	// Step 3 — enter the 6-digit code.
	if (step === SIGN_IN_STEPS.code) {
		return (
			<AuthCard key={step}>
				<div className="mb-6 flex flex-col gap-2.5">
					<p className="vx-eyebrow">{t("code.eyebrow")}</p>
					<h1 className="font-grotesk text-display-sm font-semibold leading-[1.05] tracking-display text-text-primary">
						{t("code.title")}
					</h1>
					<p className="text-ui-lg leading-[1.55] text-text-secondary">
						{t.rich("code.sentTo", {
							address: email,
							email: (chunks) => <span className="font-medium text-text-primary">{chunks}</span>,
						})}{" "}
						<button
							type="button"
							onClick={backToEmail}
							className="text-text-tertiary underline underline-offset-2 transition-colors hover:text-text-primary"
						>
							{t("code.change")}
						</button>
					</p>
				</div>

				<div className="space-y-4">
					{errorBanner}

					{/* The wrapper carries the ref the window paste listener tests against —
					    InputOTP renders a hidden field plus the slots, so there is no single
					    node of its own to point at. */}
					<div ref={otpRef}>
						<Controller
							control={form.control}
							name="code"
							render={({ field }) => (
								<InputOTP
									maxLength={6}
									value={field.value}
									onChange={field.onChange}
									onComplete={handleVerify}
									pattern={REGEXP_ONLY_DIGITS}
									// Strip spaces/labels so pasting the grouped code from the email
									// ("418 902") or "code: 418902" fills all six boxes.
									pasteTransformer={digitsOnly}
									disabled={isLoading}
									aria-label={t("code.otpLabel")}
									// Never let session replay capture the login code (OTP digits render as text, not
									// a masked <input>, so maskAllInputs alone wouldn't hide them).
									data-ph-mask
									containerClassName="w-full"
									autoFocus
								>
									<InputOTPGroup className="grid w-full grid-cols-6 gap-[9px]">
										{[0, 1, 2, 3, 4, 5].map((i) => (
											<InputOTPSlot
												key={i}
												index={i}
												className="h-14 w-full border-border-strong bg-surface-sunken font-mono text-[22px] font-medium"
											/>
										))}
									</InputOTPGroup>
								</InputOTP>
							)}
						/>
					</div>

					<PrimaryButton
						type="button"
						onClick={() => handleVerify(code)}
						disabled={isLoading || code.length < 6}
						loading={loadingProvider === "verify"}
						loadingLabel={t("code.verifying")}
					>
						{copy.verifyCta}
					</PrimaryButton>

					{challenge}

					<div className="flex items-center justify-between text-ui-md">
						<button
							type="button"
							onClick={backToEmail}
							className="text-text-tertiary transition-colors hover:text-text-primary"
						>
							{t("code.differentEmail")}
						</button>
						<button
							type="button"
							onClick={handleResend}
							disabled={isLoading || resendClosed || challengePending}
							className="text-text-tertiary transition-colors hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-50"
						>
							{cooldown > 0
								? t("code.resendIn", { time: fmtCountdown(cooldown) })
								: loadingProvider === "resend"
									? t("code.sending")
									: t("code.resend")}
						</button>
					</div>
				</div>
			</AuthCard>
		);
	}

	// No account for this email (login only) — we emailed a sign-up prompt.
	if (step === SIGN_IN_STEPS.noAccount) {
		// The address goes to /signup through this tab's hand-off record, never the URL.
		const signupHref = next ? `/signup?${new URLSearchParams({ next }).toString()}` : "/signup";
		return (
			<AuthCard key={step}>
				<div className="mb-6 flex flex-col gap-2.5">
					<p className="vx-eyebrow">{t("noAccount.eyebrow")}</p>
					<h1 className="font-grotesk text-display-sm font-semibold leading-[1.05] tracking-display text-text-primary">
						{t("noAccount.title")}
					</h1>
					<p className="text-ui-lg leading-[1.55] text-text-secondary">
						{t.rich("noAccount.body", {
							address: email,
							email: (chunks) => <span className="font-medium text-text-primary">{chunks}</span>,
						})}
					</p>
				</div>

				<div className="space-y-4">
					<PrimaryButton
						type="button"
						onClick={() => {
							writePrefillEmail(email);
							router.push(signupHref);
						}}
						loadingLabel={t("noAccount.redirecting")}
					>
						{t("noAccount.create")}
					</PrimaryButton>

					<button
						type="button"
						onClick={() => {
							setError(null);
							showStep(SIGN_IN_STEPS.email);
						}}
						className="mx-auto block text-ui-md text-text-tertiary transition-colors hover:text-text-primary"
					>
						{t("code.differentEmail")}
					</button>
				</div>
			</AuthCard>
		);
	}

	// Step 2 — enter email.
	if (step === SIGN_IN_STEPS.email) {
		return (
			<AuthCard key={step}>
				<div className="mb-6 flex flex-col gap-2.5">
					<p className="vx-eyebrow">{copy.emailEyebrow}</p>
					<h1 className="font-grotesk text-display-sm font-semibold leading-[1.05] tracking-display text-text-primary">
						{copy.emailTitle}
					</h1>
				</div>

				<form
					onSubmit={(event) => {
						event.preventDefault();
						void handleSendCode();
					}}
					className="flex flex-col gap-[9px]"
				>
					{errorBanner}

					<div className="flex flex-col gap-2">
						<label
							htmlFor="email"
							className="font-mono text-ui-2xs uppercase tracking-[0.14em] text-text-tertiary"
						>
							{t("email.label")}
						</label>
						{/* The clamp is on this wrapper, not on the Input: a replaced
						    element renders no ::before, so an <input> cannot draw its own
						    corner marks. --field makes the wrapper answer to the focus of
						    the input inside it. */}
						<div className="vx-clamp vx-clamp--tight vx-clamp--field">
							<Input
								id="email"
								type="email"
								placeholder={t("email.placeholder")}
								autoComplete={passkeys ? PASSKEY_AUTOCOMPLETE : "email"}
								{...form.register("email")}
								required
								// Read-only rather than disabled while sending: a disabled field
								// drops focus, and the value is react-hook-form's either way.
								readOnly={isLoading}
								aria-invalid={emailError ? true : undefined}
								aria-describedby={emailError ? "email-error" : undefined}
								autoFocus
								className="h-[46px] w-full border-border-strong bg-surface-sunken text-sm"
							/>
						</div>
						{emailError ? (
							<p id="email-error" className="text-ui-sm text-destructive">
								{emailError}
							</p>
						) : null}
					</div>

					{challenge}

					<PrimaryButton
						type="submit"
						disabled={isLoading || !email || challengePending}
						loading={loadingProvider === "email"}
						loadingLabel={t("email.sending")}
					>
						{t("email.continue")}
					</PrimaryButton>

					<button
						type="button"
						onClick={() => {
							setError(null);
							showStep(SIGN_IN_STEPS.providers);
						}}
						className="mx-auto mt-2 block text-ui-md text-text-tertiary transition-colors hover:text-text-primary"
					>
						{t("email.otherOptions")}
					</button>
				</form>
			</AuthCard>
		);
	}

	// Step 1 — provider list, arranged around the remembered method (sign-in-methods.ts).
	const layout = arrangeSignInMethods(lastMethod, passkeys);
	/** Opens the email step from either email button. */
	const openEmailStep = () => {
		setError(null);
		showStep(SIGN_IN_STEPS.email);
	};
	const orDivider = (
		<div className="flex items-center gap-3.5 py-2">
			<span className="h-px flex-1 bg-border" />
			<span className="font-mono text-ui-2xs uppercase tracking-[0.18em] text-text-disabled">
				{t("providers.or")}
			</span>
			<span className="h-px flex-1 bg-border" />
		</div>
	);
	return (
		<AuthCard key={step}>
			<div className="mb-6 flex flex-col gap-2.5">
				<p className="vx-eyebrow">{copy.eyebrow}</p>
				<h1 className="font-grotesk text-display-sm font-semibold leading-[1.05] tracking-display text-text-primary">
					{copy.title}
				</h1>
				{copy.sub ? (
					<p className="text-ui-lg leading-[1.55] text-text-secondary">
						{copy.sub}
					</p>
				) : null}
			</div>

			<div className="space-y-[9px]">
				{errorBanner}

				{layout.lead !== null ? (
					// The "Last used" badge straddles the lead's top border; mt-2 keeps it off
					// whatever sits above (the heading block or an error banner).
					<div className="mt-2">
					<LeadMethodButton
						method={layout.lead}
						isLoading={isLoading}
						loadingProvider={loadingProvider}
						onSelect={(method) => {
							if (method === "email") openEmailStep();
							else if (method === "passkey") void handlePasskeyLogin();
							else void handleOAuthLogin(method);
						}}
					/>
					</div>
				) : null}

				{layout.lead === "email" ? orDivider : null}

				{/* A flat 2x2 of four equal tiles said "we have no idea which one you
				    want". For a Kubernetes control plane it is overwhelmingly GitHub, so
				    on a fresh browser it leads at full width and the other three share a
				    row. A remembered provider takes the lead instead (above), and the
				    three it leaves share the row. The e2e specs select by accessible
				    name, so nothing here is position-dependent. */}
				{layout.wide !== null ? (
					<ProviderButton
						provider={layout.wide}
						isLoading={isLoading}
						loadingProvider={loadingProvider}
						onSelect={handleOAuthLogin}
					/>
				) : null}
				<div className="grid grid-cols-3 gap-[9px]">
					{layout.grid.map((provider) => (
						<ProviderButton
							key={provider}
							provider={provider}
							isLoading={isLoading}
							loadingProvider={loadingProvider}
							compact
							onSelect={handleOAuthLogin}
						/>
					))}
				</div>

				{layout.emailBelow ? (
					<>
						{orDivider}
						<Button
							type="button"
							variant="outline"
							onClick={openEmailStep}
							disabled={isLoading}
							className="group h-[46px] w-full gap-[9px] border-border-strong text-ui-md hover:border-ring hover:bg-surface-muted"
						>
							<KeyRound className="size-4 opacity-80" />
							{t("email.continue")}
						</Button>
					</>
				) : null}

				{layout.passkeyBelow ? (
					<Button
						type="button"
						variant="outline"
						onClick={() => void handlePasskeyLogin()}
						disabled={isLoading}
						pending={loadingProvider === "passkey"}
						className="h-[46px] w-full gap-[9px] border-border-strong text-ui-md hover:border-ring hover:bg-surface-muted"
					>
						<Fingerprint className="size-4 opacity-80" />
						{t("lead.passkey")}
					</Button>
				) : null}

				{/* SSO (A-13). It was a disabled "Soon" tile while SP-initiated sign-in already
				    shipped at /sso/<slug>; it now opens a field for the organization's name and
				    hands off to that route, whose refusals come back as `?sso_error=` and render in
				    the banner above. It follows the live providers rather than leading them: most
				    people arriving here sign in with one of those.

				    The raw <button>s elsewhere in this file are inline TEXT affordances
				    — "← Other sign-in options", "Resend", the back-links. They are
				    deliberately not `Button`: they have no box for the clamp to grip,
				    and the `link` variant would underline them. */}
				<Button
					type="button"
					variant="outline"
					onClick={() => {
						setSsoOpen((open) => !open);
						setError(null);
					}}
					disabled={isLoading}
					aria-expanded={ssoOpen}
					aria-controls="sso-entry"
					className="h-[46px] w-full gap-[9px] border-border-strong text-ui-md hover:border-ring hover:bg-surface-muted"
				>
					<Lock className="size-4 opacity-80" />
					{t("providers.sso")}
				</Button>

				{ssoOpen ? (
					<form
						id="sso-entry"
						onSubmit={ssoForm.handleSubmit(handleSsoContinue)}
						className="flex flex-col gap-2 pt-1"
						noValidate
					>
						<label
							htmlFor="sso-slug"
							className="font-mono text-ui-2xs uppercase tracking-[0.14em] text-text-tertiary"
						>
							{t("providers.ssoLabel")}
						</label>
						<div className="flex gap-[9px]">
							<div className="vx-clamp vx-clamp--tight vx-clamp--field flex-1">
								<Input
									id="sso-slug"
									placeholder={t("providers.ssoPlaceholder")}
									autoComplete="organization"
									autoCapitalize="none"
									spellCheck={false}
									{...ssoForm.register("slug")}
									readOnly={isLoading}
									aria-invalid={ssoError ? true : undefined}
									aria-describedby={ssoError ? "sso-slug-error" : "sso-slug-help"}
									autoFocus
									className="h-[46px] w-full border-border-strong bg-surface-sunken text-sm"
								/>
							</div>
							<Button
								type="submit"
								disabled={isLoading}
								pending={loadingProvider === "sso"}
								className="h-[46px] px-4 text-sm"
							>
								{t("providers.ssoContinue")}
							</Button>
						</div>
						{ssoError ? (
							<p id="sso-slug-error" className="text-ui-sm text-destructive">
								{ssoError}
							</p>
						) : (
							<p id="sso-slug-help" className="text-ui-sm text-text-tertiary">
								{t.rich("providers.ssoHelp", {
									mono: (chunks) => <span className="font-mono">{chunks}</span>,
								})}
							</p>
						)}
					</form>
				) : null}

			</div>
		</AuthCard>
	);
}

/**
 * The primary action, 46px with an arrow that nudges on hover.
 *
 * It used to pass `bg-ink text-ink-foreground hover:bg-ink-hover`, which is the
 * `default` variant restated by hand — so the variant was overridden with a copy of
 * itself and drifted from it for free. Only the size and the group hook are local now.
 */
function PrimaryButton({
	loading,
	loadingLabel,
	children,
	...props
}: React.ButtonHTMLAttributes<HTMLButtonElement> & {
	loading?: boolean;
	loadingLabel: string;
}) {
	return (
		<Button
			{...props}
			pending={loading ?? false}
			className="group relative h-[46px] w-full text-sm"
		>
			{loading ? (
				loadingLabel
			) : (
				<>
					{children}
					<ArrowRight className="ml-1 size-4 transition-transform group-hover:translate-x-[3px]" />
					{/* Every form this button ends submits on Enter; the affordance just
					    says so. aria-hidden and absolutely positioned on purpose: the
					    accessible name has to stay exactly "Continue with email" /
					    "Create account", because the e2e fixtures match those and
					    capture.setup.ts needs /continue with email/i to resolve to one
					    node per step. Hidden below `sm` — on a touch keyboard there is
					    no Enter key to point at. */}
					<span
						aria-hidden="true"
						className="vx-badge-mono absolute right-3 hidden border border-current/25 px-1 py-px opacity-45 sm:inline"
					>
						↵
					</span>
				</>
			)}
		</Button>
	);
}
