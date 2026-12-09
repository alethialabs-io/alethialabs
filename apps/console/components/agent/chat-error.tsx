"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { isEnumMember } from "@/lib/coerce";
import { asRecord } from "@/lib/records";
import {
	AlertTriangle,
	CreditCard,
	Hourglass,
	KeyRound,
	MessageSquareWarning,
	RefreshCcw,
	ShieldAlert,
	TextCursorInput,
	WifiOff,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { useLocale, useTranslations } from "next-intl";
import { useEffect, useState } from "react";
import { getAiUsageSummary } from "@/app/server/actions/billing";
import { CreditPackDialog } from "@/components/billing/credit-pack-dialog";
import { UpgradeAiSheet } from "@/components/billing/upgrade-ai-sheet";
import { isSelfManaged } from "@/components/shell/shell-edition";
import { useShellEdition } from "@/components/shell/shell-edition-provider";
import { MAX_USER_MESSAGE_CHARS, MESSAGE_TOO_LONG } from "@/lib/ai/message-limits";
import { providerErrorCodeOf } from "@/lib/ai/provider-error";
import type { Locale } from "@/i18n/locales";
import BG_AGENT from "@/i18n/messages/bg/agent.json";
import EN_AGENT from "@/i18n/messages/en/agent.json";
import { track } from "@/lib/analytics/track";
import { Alert, AlertDescription, AlertTitle } from "@repo/ui/alert";
import { Button } from "@repo/ui/button";

type ChatErrorKind =
	| "missing-key"
	| "budget"
	| "too-long"
	| "unanswered"
	| "thread-start"
	| "notice"
	| "provider-billing"
	| "provider-auth"
	| "provider-overloaded"
	| "network";

/**
 * Kinds whose Retry cannot help, so none is offered: re-sending an over-limit message is refused
 * again, and a provider account with no credit or a rejected key fails every attempt until an
 * administrator of this deployment fixes it.
 */
const NO_RETRY: ReadonlySet<ChatErrorKind> = new Set<ChatErrorKind>([
	"too-long",
	"provider-billing",
	"provider-auth",
]);

/**
 * A transcript that ENDS on a user turn with no reply after it — found on load, not raised by
 * any request in this session (most often a first turn that failed and was stored by
 * `createThread`). It is its own class so `classify` recognises it by type rather than by its
 * text, and so it is never counted as a fresh `elench_error`: nothing failed while the user
 * watched, and why the original request failed is not known here.
 */
export class UnansweredTurnError extends Error {
	constructor() {
		super("The reply to this message never arrived.");
		this.name = "UnansweredTurnError";
	}
}

/**
 * A conversation's thread could not be created on its first send, so NOTHING was sent: a send
 * without a thread id is a reply that is never stored. Recognised by type like
 * {@link UnansweredTurnError}; its Retry re-attempts the thread before sending. Elench no longer
 * raises it: since ADR 0001 slice 9 a failed first send puts its words back into the box through
 * the drafts store (D11r), with no card of its own. It stays for any surface that still starts a
 * thread before its first send.
 */
export class ThreadStartError extends Error {
	constructor() {
		super("The conversation could not be started.");
		this.name = "ThreadStartError";
	}
}

/**
 * A card whose words the conversation chose, not a failure it classifies: the stale-revision
 * resume of a continuation, or an answer that stopped at a proposal still awaiting its card
 * (ADR 0003 §9.1). Recognised by type; never counted as an `elench_error`.
 */
export class ChatNoticeError extends Error {
	/** The English title; the card says it in the interface language by `notice`. */
	readonly title: string;
	constructor(readonly notice: ChatNoticeKind) {
		super(EN_AGENT.notices[notice].description);
		this.title = EN_AGENT.notices[notice].title;
		this.name = "ChatNoticeError";
	}
}

/** The cards whose words the conversation chooses, each under `agent.notices.<kind>`. */
export type ChatNoticeKind = keyof typeof EN_AGENT.notices;

/** The AI budget reasons the 402 body carries (mirrors AiBudgetError.reason; "daily" is
 *  the pre-session-window legacy alias, accepted from in-flight old responses; "paused" is free AI
 *  stopped platform-wide by the daily ceiling or the operator switch, lib/abuse/free-ai-pool.ts). */
type BudgetReason = "not_enabled" | "session" | "daily" | "weekly" | "out" | "paused";

/** The parsed shape of the streaming route's 402 body ({error,reason,resetAt,upgradable}). */
interface ParsedBudget {
	message: string;
	reason: BudgetReason;
	resetAt: string | null;
	upgradable: boolean;
}

const BUDGET_REASONS: readonly BudgetReason[] = [
	"not_enabled",
	"session",
	"daily",
	"weekly",
	"out",
	"paused",
];

/**
 * Parse a `useChat` error whose `message` is the streaming route's 402 JSON body
 * ({error, reason, resetAt, upgradable}). Returns the structured budget info, or null if
 * the message isn't our budget JSON (so the caller falls back to regex classification).
 */
function parseBudget(error: Error): ParsedBudget | null {
	const raw = error.message ?? "";
	if (!raw.trim().startsWith("{")) return null;
	try {
		const body: unknown = JSON.parse(raw);
		if (typeof body !== "object" || body === null) return null;
		const b = asRecord(body);
		if (typeof b.reason !== "string") return null;
		if (!isEnumMember(b.reason, BUDGET_REASONS)) return null;
		return {
			message: typeof b.error === "string" ? b.error : EN_AGENT.chatError.server.fallback,
			reason: b.reason,
			resetAt: typeof b.resetAt === "string" ? b.resetAt : null,
			upgradable: b.upgradable === true,
		};
	} catch {
		return null;
	}
}

/**
 * Classify a `useChat` error into a UI-actionable kind. The AI SDK sets `error.message`
 * to the streaming route's response body: our 503 says "AI is not configured…", the 402
 * budget response is a JSON blob with a `reason` (parsed by `parseBudget`), and a dropped
 * fetch throws a generic `TypeError`. An over-limit message is the routes' 413 body, and a
 * reloaded transcript ending on an unanswered turn is an `UnansweredTurnError`, and a first send
 * whose thread could not be created is a `ThreadStartError`. A provider failure is the stream
 * error text a chat route returned from `lib/ai/provider-error.ts` — matched exactly, and before the
 * budget pattern, because the out-of-credit constant says "credit". Everything else falls to
 * network.
 */
function classify(error: Error): ChatErrorKind {
	if (error instanceof UnansweredTurnError) return "unanswered";
	if (error instanceof ThreadStartError) return "thread-start";
	if (error instanceof ChatNoticeError) return "notice";
	if (parseBudget(error)) return "budget";
	const msg = error.message ?? "";
	// The chat routes' 413 body, matched exactly — it is a shared constant, not prose.
	if (msg === MESSAGE_TOO_LONG) return "too-long";
	const provider = providerErrorCodeOf(msg);
	if (provider && provider !== "network") return provider;
	if (/not configured|ANTHROPIC_API_KEY/i.test(msg)) return "missing-key";
	if (/budget|quota|credit|reason|upgradable|"error"/i.test(msg)) return "budget";
	return "network";
}

/** The card's translator. */
type ChatErrorT = ReturnType<typeof useTranslations<"agent.chatError">>;

/** A positive ms delta as a person reads it ("4 hr 48 min", "48 min", "2 days 3 hr", "under a minute"). */
function countdown(ms: number, t: ChatErrorT): string {
	if (!Number.isFinite(ms) || ms < 60_000) return t("countdown.underMinute");
	const totalMinutes = Math.floor(ms / 60_000);
	const days = Math.floor(totalMinutes / 1_440);
	const hours = Math.floor((totalMinutes % 1_440) / 60);
	const minutes = totalMinutes % 60;
	if (days >= 1) return hours > 0 ? t("countdown.daysHours", { days, hours }) : t("countdown.days", { days });
	if (hours >= 1) return minutes > 0 ? t("countdown.hoursMinutes", { hours, minutes }) : t("countdown.hours", { hours });
	return t("countdown.minutes", { minutes });
}

/** Humanize the time until an ISO reset ("in 4 hr 48 min"), or null when unknown. */
function resetsIn(iso: string | null, t: ChatErrorT): string | null {
	if (!iso) return null;
	const ms = new Date(iso).getTime() - Date.now();
	if (Number.isNaN(ms)) return null;
	if (ms <= 0) return t("resetsSoon");
	return t("resetsIn", { countdown: countdown(ms, t) });
}

/** The budget sentences the AI guard writes (lib/billing/ai-guard.ts), by key, in each language. */
const SERVER_BUDGET: Readonly<Record<Locale, ReadonlyMap<string, string>>> = {
	en: new Map(Object.entries(EN_AGENT.chatError.server)),
	bg: new Map(Object.entries(BG_AGENT.chatError.server)),
};

/** Each English guard sentence's key. */
const SERVER_BUDGET_KEY: ReadonlyMap<string, string> = new Map(
	Object.entries(EN_AGENT.chatError.server).map(([key, text]): [string, string] => [text, key]),
);

/** The 402 body's sentence in `locale`: a known guard sentence translated, anything else as it came. */
function budgetSentence(message: string, locale: Locale): string {
	const key = SERVER_BUDGET_KEY.get(message);
	return (key === undefined ? undefined : SERVER_BUDGET[locale].get(key)) ?? message;
}

/** The icon each kind of card carries; its words are `agent.chatError.<kind>`. */
const ICONS: Record<ChatErrorKind, LucideIcon> = {
	"missing-key": KeyRound,
	budget: AlertTriangle,
	"too-long": TextCursorInput,
	unanswered: MessageSquareWarning,
	"thread-start": MessageSquareWarning,
	notice: MessageSquareWarning,
	"provider-billing": CreditCard,
	"provider-auth": ShieldAlert,
	"provider-overloaded": Hourglass,
	network: WifiOff,
};

/** What one card says. */
interface ChatErrorCopy {
	title: string;
	description: string;
}

/**
 * What the card of `kind` says. The missing-key card on an instance its operator runs names the
 * variable, because the person reading it may be the one who sets it. It is shown ONLY where the
 * instance edition says the deployment is self-managed: a customer of the hosted service has no
 * environment to set a variable in, and being told to is an instruction they cannot follow.
 */
function copyOf(kind: Exclude<ChatErrorKind, "notice">, selfManaged: boolean, t: ChatErrorT): ChatErrorCopy {
	if (kind === "missing-key" && selfManaged)
		return { title: t("missingKeySelfManaged.title"), description: t("missingKeySelfManaged.description") };
	if (kind === "too-long")
		return { title: t("too-long.title"), description: t("too-long.description", { max: MAX_USER_MESSAGE_CHARS }) };
	return { title: t(`${kind}.title`), description: t(`${kind}.description`) };
}

/**
 * The transcript's error affordance. Kind-aware (missing-key / budget / too-long / unanswered /
 * thread-start / provider-billing / provider-auth / provider-overloaded / network) so a missing gateway key reads as setup rather than failure — as
 * setup the reader can do only on a self-managed instance, which is read from the instance edition
 * (`useShellEdition`); everywhere else the card names no environment variable — and
 * offers the caller's Retry (`regenerate` for a turn, a thread re-attempt for thread-start) on
 * every kind but too-long and the two operator-side provider kinds (billing, auth) — re-sending
 * cannot succeed until the message, or the deployment's provider account, changes. A busy
 * provider keeps Retry.
 * For the AI-budget (402) case it parses the real reason + reset time from the response body and
 * shows the tier-aware CTA: top-up packs are PAID-plan-only, so a hit limit offers "Buy credits"
 * only once a best-effort summary fetch confirms a paid tier — free (or unknown) tiers get
 * "Upgrade AI plan".
 */
export function ChatError({
	error,
	onRetry,
}: {
	error: Error;
	onRetry?: () => void;
}) {
	const t = useTranslations("agent.chatError");
	const tn = useTranslations("agent.notices");
	const locale = useLocale();
	const kind = classify(error);
	const selfManaged = isSelfManaged(useShellEdition());
	const budget = kind === "budget" ? parseBudget(error) : null;
	const [upgradeOpen, setUpgradeOpen] = useState(false);
	const [creditsOpen, setCreditsOpen] = useState(false);
	// A budget error means a limit is hit — whether "Buy credits" applies depends on the
	// tier (packs are paid-only). Best-effort: default to the upgrade CTA until known.
	const [paidTier, setPaidTier] = useState(false);
	// Report the surfaced error (kind only — never the raw message) once per occurrence. An
	// unanswered turn is NOT an occurrence: it is a past failure re-read from the stored
	// transcript every time the thread opens, so counting it would inflate the error rate with
	// requests this session never made.
	useEffect(() => {
		if (kind === "unanswered" || kind === "notice") return;
		track("elench_error", { kind });
	}, [kind]);
	useEffect(() => {
		if (kind !== "budget") return;
		let alive = true;
		getAiUsageSummary()
			.then((s) => alive && setPaidTier(s.tier !== "ai_free"))
			.catch(() => {
				/* best-effort — unknown tier keeps the upgrade CTA */
			});
		return () => {
			alive = false;
		};
	}, [kind]);

	const base: ChatErrorCopy =
		error instanceof ChatNoticeError
			? { title: tn(`${error.notice}.title`), description: tn(`${error.notice}.description`) }
			: copyOf(kind === "notice" ? "network" : kind, selfManaged, t);
	const Icon = ICONS[kind];
	// When we parsed a real budget body, use the server's human message (translated when it is one
	// the guard writes) + reset time.
	const reset = budget ? resetsIn(budget.resetAt, t) : null;
	const said = budget ? budgetSentence(budget.message, locale) : null;
	const description = said === null ? base.description : reset ? t("resets", { message: said, when: reset }) : said;
	// `not_enabled` always means "subscribe to an AI plan"; a hit limit offers packs only
	// on a paid tier (free orgs can't top up — the upgrade IS their next step).
	const buyCredits = budget !== null && budget.reason !== "not_enabled" && paidTier;

	return (
		<Alert className="rounded-none">
			<Icon />
			<AlertTitle>{base.title}</AlertTitle>
			<AlertDescription>
				<p>{description}</p>
				<div className="mt-2 flex flex-wrap gap-2">
					{budget && (
						<Button
							type="button"
							variant="outline"
							size="sm"
							className="rounded-none"
							onClick={() =>
								buyCredits ? setCreditsOpen(true) : setUpgradeOpen(true)
							}
						>
							{buyCredits ? t("buyCredits") : t("upgradeAiPlan")}
						</Button>
					)}
					{onRetry && !NO_RETRY.has(kind) && (
						<Button
							type="button"
							variant="outline"
							size="sm"
							className="gap-1.5 rounded-none"
							onClick={onRetry}
						>
							<RefreshCcw className="h-3 w-3" />
							{t("retry")}
						</Button>
					)}
				</div>
			</AlertDescription>
			<UpgradeAiSheet open={upgradeOpen} onOpenChange={setUpgradeOpen} />
			<CreditPackDialog
				open={creditsOpen}
				onOpenChange={setCreditsOpen}
				onUpgradeInstead={() => setUpgradeOpen(true)}
			/>
		</Alert>
	);
}
