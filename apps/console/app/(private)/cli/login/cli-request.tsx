// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

/* The approval UI is a client component (it owns `useSearchParams` and the stage machine),
   and this is the half of it that reads the server's description of the request. */
"use client";

import { useEffect, useId, useState, type ReactNode } from "react";
import Link from "next/link";
import { ChevronDown, ChevronUp, Terminal } from "lucide-react";
import { useTranslations } from "next-intl";
import { formatDuration } from "@repo/format";
import { Skeleton } from "@repo/ui/skeleton";
import { StatusBadge } from "@repo/ui/status-badge";
import {
	deviceRequestReadOutcome,
	parseDeviceRequestView,
	GIT_PROVIDER_LABELS,
	serverErrorMessage,
	UNREGISTERED_REQUEST_REASON,
	type DeviceRequestRead,
	type CliDeviceRequestView,
	type CliDeviceRequester,
	type DeviceApprovalScope,
} from "@/lib/auth/cli-device-code";

/**
 * What `/cli/login` knows about the request it is being asked to approve.
 *
 * Four phases and not a boolean, because the three non-success ones mean different things to
 * the button:
 *
 *  - `idle`     — the link itself is malformed, so nothing was asked. The page is already in
 *                 its error stage; this exists so "we never asked" is a state rather than a
 *                 `loading` that happens never to end.
 *  - `loading`  — asked, no answer yet. Approve is not offered: a press during this window is
 *                 a consent given to a screen that has not finished saying what it is for.
 *  - `verified` — the server described the request. Note that a described request is not
 *                 necessarily an approvable one; `view.status` still has to be `pending`.
 *  - `unverified` / `refused` — see `deviceRequestReadOutcome`, which is where the difference
 *                 between them is argued. `refused` withdraws the button, `unverified` keeps
 *                 it and makes the gap visible.
 */
/**
 * Why the request's detail could not be shown: never registered (a client older than #4035), a
 * body that did not parse, or a read that failed. A key of `cli.request`, which words it — the
 * read's own English sentence is not shown, so the panel speaks the reader's language.
 */
type UnverifiedCause = "unregistered" | "unreadable" | "loadFailed";

export type CliDeviceRequestState =
	| { phase: "idle" }
	| { phase: "loading" }
	| { phase: "verified"; view: CliDeviceRequestView }
	| { phase: "unverified"; reason: UnverifiedCause }
	| { phase: "refused"; reason: string };

/**
 * The panel state one read outcome puts the page into, or null for `ok` — where the caller
 * still has to parse the body before it has a view.
 *
 * Written out arm by arm rather than as `{ phase: outcome.kind, reason: outcome.reason }`.
 * The short version leans on TypeScript distributing a union-typed discriminant across a
 * discriminated union, which it does, and which makes the one place the two vocabularies meet
 * unreadable — `kind` is the READ's answer and `phase` is the PANEL's, and they agree only by
 * coincidence of spelling.
 */
function stateFor(outcome: DeviceRequestRead): CliDeviceRequestState | null {
	if (outcome.kind === "refused") return { phase: "refused", reason: outcome.reason };
	if (outcome.kind === "unverified") {
		return { phase: "unverified", reason: outcome.reason === UNREGISTERED_REQUEST_REASON ? "unregistered" : "loadFailed" };
	}
	return null;
}

/**
 * Reads `GET /api/auth/cli/request` so the consent screen can name what it is consenting to.
 *
 * THIS IS THE ONE THING ON THIS PAGE THAT RUNS AS A CONSEQUENCE OF RENDERING, and the reason
 * that is allowed here is the reason it was forbidden in #2213: what mattered was never
 * "a fetch on mount", it was WHICH fetch. #2213's was `POST /api/auth/cli/generate` — the
 * approval itself, fired with no gesture, which bound a victim's account to a phished device
 * code merely because they opened the link. This one is a session-gated GET that decides
 * nothing and writes nothing; the worst a phished link can do with it is show its own sender's
 * details to the person deciding, which is the entire point of showing them.
 *
 * The invariant `page.tsx` states is therefore unchanged and still checkable: `approveDevice`
 * has exactly one caller, the Approve button.
 *
 * It cannot be a server read the way the ACCOUNT is (see `cli-session.tsx`). That one is a
 * session fact and a layout can get it; this one is keyed on `device_code` and `user_code`,
 * and a layout cannot read `searchParams` at all.
 *
 * @param deviceCode the device code from the link, or null when the link is malformed.
 * @param userCode the user code from the link, or null when the link is malformed.
 */
export function useCliDeviceRequest(
	deviceCode: string | null,
	userCode: string | null,
): CliDeviceRequestState {
	// ONLY THE ANSWER IS STATE. `idle` and `loading` are derived below from the arguments and
	// from whether an answer has arrived, so nothing in the effect BODY writes state — the only
	// `setAnswered` calls are inside the async callback, which is the subscribe-to-an-external-
	// source shape `react-hooks/set-state-in-effect` describes as the correct one. The obvious
	// version, seeding `loading` and re-seeding it from the effect, writes state twice on every
	// mount to express something both reads already know.
	//
	// The answer is KEYED on the codes it was fetched for. The abort below already stops a
	// resolved fetch touching a component that has moved on, but an abort is a race the key is
	// not: an answer about a device_code the page is no longer showing can never be rendered as
	// though it were about the current one.
	const requestKey = deviceCode && userCode ? `${deviceCode} ${userCode}` : null;
	const [answered, setAnswered] = useState<{
		key: string;
		state: CliDeviceRequestState;
	} | null>(null);

	useEffect(() => {
		if (!deviceCode || !userCode) return;
		const key = `${deviceCode} ${userCode}`;
		const setState = (state: CliDeviceRequestState) => setAnswered({ key, state });

		// Aborted on unmount, and the abort is checked before every `setState`. Without it a
		// StrictMode double-mount (and every fast navigation away) resolves into a component
		// that is gone, which React reports as an update-on-unmounted warning.
		const controller = new AbortController();

		const query = new URLSearchParams({
			device_code: deviceCode,
			user_code: userCode,
		});

		void (async () => {
			try {
				const response = await fetch(`/api/auth/cli/request?${query}`, {
					signal: controller.signal,
					headers: { accept: "application/json" },
					// The answer names the signed-in account and the requester's IP, and its
					// countdown is only correct at the instant it was computed. The route says
					// `no-store`; saying it here too means a bfcache restore or a back-button
					// return re-asks rather than re-showing a decision window that has closed.
					cache: "no-store",
				});
				const body: unknown = await response.json().catch(() => null);
				if (controller.signal.aborted) return;

				const failed = stateFor(
					deviceRequestReadOutcome(
						response.status,
						response.ok ? null : serverErrorMessage(body, ""),
					),
				);
				if (failed) {
					setState(failed);
					return;
				}

				const view = parseDeviceRequestView(body);
				if (!view) {
					// A 200 whose body is not the documented shape is not a described request.
					// Treating it as one is how a consent screen renders `undefined` as a blank
					// and the blank reads as an answer.
					setState({
						phase: "unverified",
						reason: "unreadable",
					});
					return;
				}
				setState({ phase: "verified", view });
			} catch {
				if (controller.signal.aborted) return;
				// No status at all — a transport failure. Unknown, not known-broken, so the
				// screen warns rather than withdrawing the button. See deviceRequestReadOutcome,
				// which never answers `ok` without one, hence the `?? { phase: "loading" }` that
				// is unreachable rather than meaningful.
				setState(stateFor(deviceRequestReadOutcome(null)) ?? { phase: "loading" });
			}
		})();

		return () => controller.abort();
	}, [deviceCode, userCode]);

	if (requestKey === null) return { phase: "idle" };
	return answered?.key === requestKey ? answered.state : { phase: "loading" };
}

/** How often the decision countdown re-reads the clock. */
const COUNTDOWN_TICK_MS = 1_000;

/**
 * Milliseconds left before a request's decision window closes, ticking down, or null when the
 * request carries no deadline.
 *
 * It reaches zero rather than going negative, and the caller treats zero as expired — so the
 * screen stops offering a button at the moment the button would stop working, instead of
 * offering one that fails on press. That is the difference between a countdown that is
 * decoration and one that is a control.
 *
 * `null` for a row with no `pending_expires_at` (a client too old to register one). The caller
 * says so in words; it must not render as `0s`, which would read as "expired".
 */
export function useRemainingMs(expiresAt: string | null): number | null {
	const deadline = expiresAt === null ? null : Date.parse(expiresAt);
	const usable = deadline !== null && Number.isFinite(deadline) ? deadline : null;

	// THE CLOCK IS THE STATE; the remaining time is derived from it. The obvious shape — hold
	// `remaining` in state and `setRemaining` from the effect — reads the clock in a render
	// expression and writes state synchronously in an effect body, which is what
	// `react-hooks/purity` and `react-hooks/set-state-in-effect` are both pointing at. Here the
	// only writer is the interval CALLBACK, which is the subscribe-to-an-external-source shape
	// those rules describe as correct, and the one clock read is a LAZY initialiser that runs
	// once.
	//
	// The consequence worth knowing: between mount and the first tick, `now` is as old as the
	// read that produced `expiresAt` — a few hundred milliseconds on a live request. It costs a
	// countdown that starts fractionally high and is corrected within a second, and it buys a
	// deadline already in the past being reported as closed on the FIRST render rather than one
	// tick later, which is the case that actually matters.
	const [now, setNow] = useState(() => Date.now());

	useEffect(() => {
		if (usable === null) return;
		const timer = setInterval(() => setNow(Date.now()), COUNTDOWN_TICK_MS);
		return () => clearInterval(timer);
	}, [usable]);

	return usable === null ? null : Math.max(0, usable - now);
}


/** The operating systems a CLI user agent names, as the reader knows them. */
const OS_NAMES: ReadonlyArray<readonly [RegExp, string]> = [
	[/\bdarwin\b|\bmac ?os\b/i, "macOS"],
	[/\bwindows\b|\bwin32\b/i, "Windows"],
	[/\blinux\b/i, "Linux"],
	[/\bfreebsd\b/i, "FreeBSD"],
];

/**
 * The operating system a CLI user agent names (`alethia/1.4.0 (darwin; arm64)` → `macOS`), or null
 * when it names none this screen knows. Only the OS is lifted out; the full string stays in Details.
 */
export function clientOs(userAgent: string | null): string | null {
	if (!userAgent) return null;
	for (const [pattern, name] of OS_NAMES) {
		if (pattern.test(userAgent)) return name;
	}
	return null;
}

/** The CLI screen's translator for one sub-namespace. */
export type CliT<N extends "cli.who" | "cli.details"> = ReturnType<typeof useTranslations<N>>;

/**
 * What the terminal says it is, in one line: "alethia-cli 0.42.1 on macOS". Every word of it is
 * the CLIENT's claim (`client_name`, `client_version`, `user_agent` come from an unauthenticated
 * process), so it is the code the reader compares, not this line, that decides; Details keeps the
 * raw user agent beside the IP the server observed.
 */
function claimedClient(requester: CliDeviceRequester, t: CliT<"cli.who">): string | null {
	const client = [requester.client_name, requester.client_version].filter(Boolean).join(" ");
	if (!client) return null;
	const os = clientOs(requester.user_agent);
	return os ? t("client", { client, os }) : t("clientNoOs", { client });
}

/**
 * Who is asking, as the top of the card says it: the client's own description of itself (or that it
 * gave none, or that Alethia could not read it) over the IP the request came from.
 *
 * The strings are normalised by `clientMetadataField` on the way in (`parseDeviceRequestView`):
 * bounded to 200 characters, control characters and bidi overrides neutralised, whitespace runs
 * collapsed. React escapes the markup, so what is left renders as itself.
 */
export function CliRequester({ request }: { request: CliDeviceRequestState }) {
	const t = useTranslations("cli.who");
	if (request.phase === "idle" || request.phase === "loading") {
		return (
			<div className="flex items-start gap-3" aria-busy="true" aria-label={t("loading")}>
				<Skeleton className="size-9 shrink-0 rounded-md" />
				<div className="flex flex-1 flex-col gap-1.5 pt-0.5">
					<Skeleton className="h-3.5 w-44" />
					<Skeleton className="h-3 w-56" />
				</div>
			</div>
		);
	}
	const requester = request.phase === "verified" ? request.view.requester : null;
	const claimed = requester ? claimedClient(requester, t) : null;
	const title =
		claimed ??
		(request.phase === "refused" || (request.phase === "unverified" && request.reason !== "unregistered")
			? t("unread")
			: t("anonymous"));
	return (
		<div className="flex items-start gap-3">
			<span className="flex size-9 shrink-0 items-center justify-center rounded-md border border-border-strong bg-surface-sunken text-text-primary">
				<Terminal className="size-[18px]" aria-hidden="true" />
			</span>
			<div role="group" aria-label={t("group")} className="min-w-0">
				<p className="flex flex-wrap items-center gap-x-2 gap-y-1 break-words text-ui-md font-medium text-text-primary">
					<span>{title}</span>
					{/* The name is the client's own claim, which anyone can write: say so where it is read. */}
					{claimed ? <StatusBadge status="unverified" tier="idle" label={t("unverified")} /> : null}
				</p>
				{requester?.request_ip ? (
					<p className="mt-0.5 font-mono text-ui-sm text-text-secondary">{requester.request_ip}</p>
				) : null}
			</div>
		</div>
	);
}

/**
 * The consequence line's second sentence, when approving also hands over a git provider's token: the
 * provider by name when the server listed it, "if one is linked" when the list could not be read,
 * nothing when the server's list has no git token. It acts outside Alethia, so it is never left to
 * Details alone.
 */
export function gitTokenSentence(scopes: DeviceApprovalScope[] | null, t: CliT<"cli.details">): string | null {
	if (scopes === null) return t("alsoGitMaybe");
	const git = scopes.find((scope) => scope.id === "git_provider_token");
	if (!git) return null;
	const provider = Object.values(GIT_PROVIDER_LABELS).find((name) => git.label.includes(name));
	return provider ? t("alsoGit", { provider }) : t("alsoGitMaybe");
}

/**
 * The "Gives it" sentence, from the scopes the SERVER enumerated (`deviceApprovalScopes`, the
 * function `/api/auth/cli/generate` reads when it decides which git-provider token to stash), so a
 * provider added to the stash cannot become a token this screen never named. Without the server's
 * list it says the git token joins only if one is linked, which is the most it can know.
 */
function givesSentence(scopes: DeviceApprovalScope[] | null, t: CliT<"cli.details">): string {
	if (scopes === null) return t("givesGitMaybe");
	const git = scopes.find((scope) => scope.id === "git_provider_token");
	if (!git) return t("givesTokens");
	const provider = Object.values(GIT_PROVIDER_LABELS).find((name) => git.label.includes(name));
	return provider ? t("givesGit", { provider }) : t("givesGitMaybe");
}

/** One labelled fact in Details. `<dt>`/`<dd>`, so a screen reader can tell the label from the value. */
function DetailRow({ label, children, mono = false }: { label: string; children: ReactNode; mono?: boolean }) {
	return (
		<>
			<dt className="text-text-tertiary">{label}</dt>
			<dd className={mono ? "min-w-0 break-all font-mono text-text-secondary" : "min-w-0 break-words text-text-secondary"}>
				{children}
			</dd>
		</>
	);
}

/**
 * Everything the card does not need in its first three seconds, behind one disclosure: what
 * approving hands over, the account it binds, the raw client facts, the deadline and the way back.
 * Closed by default. The decision rests on the code and the one consequence line above it; this is
 * where a reader who wants the rest finds it.
 */
export function CliRequestDetails({
	request,
	account,
	remainingMs,
}: {
	request: CliDeviceRequestState;
	/** The signed-in account from `cli-session.tsx` — the page's single source for it. */
	account: string | null;
	remainingMs: number | null;
}) {
	const t = useTranslations("cli.details");
	const [open, setOpen] = useState(false);
	const bodyId = useId();
	const view = request.phase === "verified" ? request.view : null;
	const requester = view?.requester ?? null;
	const named = requester ? [requester.client_name, requester.client_version].filter(Boolean).join(" ") : "";
	return (
		<div className="border-t border-border pt-3">
			<button
				type="button"
				aria-expanded={open}
				aria-controls={bodyId}
				onClick={() => setOpen((was) => !was)}
				className="flex w-full items-center justify-between text-ui-sm text-text-secondary hover:text-text-primary focus-visible:text-text-primary"
			>
				{t("toggle")}
				{open ? (
					<ChevronUp className="size-3.5" aria-hidden="true" />
				) : (
					<ChevronDown className="size-3.5" aria-hidden="true" />
				)}
			</button>
			{open ? (
				<dl id={bodyId} className="mt-3 grid grid-cols-[104px_minmax(0,1fr)] gap-x-3 gap-y-2 text-ui-sm">
					<DetailRow label={t("gives")}>{givesSentence(view ? view.scopes : null, t)}</DetailRow>
					{account ? <DetailRow label={t("signedInAs")}>{account}</DetailRow> : null}
					{requester?.user_agent ? (
						<DetailRow label={t("userAgent")} mono>
							{requester.user_agent}
						</DetailRow>
					) : (
						<DetailRow label={t("client")} mono={named.length > 0}>
							{named || t("clientSilent")}
						</DetailRow>
					)}
					<DetailRow label={t("ip")} mono={Boolean(requester?.request_ip)}>
						{requester?.request_ip ?? t("ipUnknown")}
					</DetailRow>
					<DetailRow label={t("expires")}>
						{remainingMs === null ? t("expiresUnknown") : t("expiresIn", { duration: formatDuration(remainingMs) })}
					</DetailRow>
					<DetailRow label={t("undo")}>
						{t.rich("undoBody", {
							link: (chunks) => (
								<Link href="/dashboard/settings/tokens" className="underline underline-offset-4 hover:text-text-primary">
									{chunks}
								</Link>
							),
						})}
					</DetailRow>
				</dl>
			) : null}
		</div>
	);
}
