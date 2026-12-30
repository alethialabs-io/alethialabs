"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import type React from "react";
import { Suspense, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { ArrowUpRight, CircleAlert, CircleCheck, CircleX, type LucideIcon } from "lucide-react";
import { useTranslations } from "next-intl";
import { Button } from "@repo/ui/button";
import { Notice } from "@repo/ui/notice";
import { cn } from "@repo/ui/utils";
import {
	isValidDeviceCode,
	isValidUserCode,
	serverErrorMessage,
} from "@/lib/auth/cli-device-code";
import { signInHref } from "@/lib/auth/sign-in-href";
import { useCliAccount } from "./cli-session";
import {
	CliRequestDetails,
	CliRequester,
	gitTokenSentence,
	useCliDeviceRequest,
	useRemainingMs,
} from "./cli-request";
import { CliLoginBodySkeleton } from "./loading";

type Stage = "confirm" | "approving" | "declining" | "approved" | "declined" | "error";

/**
 * The browser half of the CLI device flow (RFC 8628). It approves NOTHING on mount:
 * it shows the `user_code` the terminal printed and waits for an explicit press.
 *
 * That gesture is the whole security boundary. The device code is client-chosen, so a
 * link like /cli/login?device_code=<attacker-uuid> could be sent to any signed-in user;
 * when this page auto-approved on mount, opening it bound the victim's account to the
 * attacker's code and handed the attacker's polling CLI the victim's access token,
 * 90-day refresh token and raw git-provider OAuth token. The user must be able to see
 * WHAT they are approving and choose to approve it.
 *
 * THE INVARIANT, STATED SO IT SURVIVES THE NEXT REFACTOR: `approveDevice` has exactly one
 * caller — the Approve button's `onClick` below. No `useEffect` may call it, and neither
 * may anything that runs as a consequence of rendering. #2213 was not a bug in the fetch;
 * it was a bug in WHO started it.
 *
 * There IS now a fetch on mount, and it does not touch that invariant: `useCliDeviceRequest`
 * issues a session-gated GET that decides nothing and writes nothing, so it can be read as the
 * screen finding out what it is about to ask for. The rule the invariant states is about
 * `approveDevice`, and it is the rule a reader should check — not "does this file contain a
 * useEffect", which was never the property that mattered.
 *
 * #3889 is the other half of the same argument. A gesture is only worth what the person knew
 * when they made it, so the Approve button is offered only where this screen has SAID what
 * approving does — see `approvable` below, and `deviceRequestReadOutcome` for the one failure
 * mode where it is offered with the gap named instead.
 */
function CliLoginContent() {
	const account = useCliAccount();
	const t = useTranslations("cli");
	const tDetails = useTranslations("cli.details");
	const searchParams = useSearchParams();
	const deviceCode = searchParams.get("device_code");
	const userCode = searchParams.get("user_code");
	const linkIsWellFormed =
		isValidDeviceCode(deviceCode) && isValidUserCode(userCode);

	const [stage, setStage] = useState<Stage>(
		linkIsWellFormed ? "confirm" : "error",
	);
	const [failure, setFailure] = useState<CliFailure>(
		linkIsWellFormed
			? { action: "approve", message: "", signedOut: false }
			: {
					action: "link",
					message: t("badLink"),
					signedOut: false,
				},
	);

	// #3889. The server's description of what is being approved — which account, what is handed
	// over, who is asking, how long is left. Read on mount, and only ever READ: see the note on
	// `useCliDeviceRequest` for why a GET here does not reopen #2213, which was about a POST.
	//
	// Passed nulls for a malformed link, so nothing is asked about a request that does not
	// parse. The page is already in its error stage in that case.
	const request = useCliDeviceRequest(
		linkIsWellFormed ? deviceCode : null,
		linkIsWellFormed ? userCode : null,
	);
	const remainingMs = useRemainingMs(
		request.phase === "verified" ? request.view.expires_at : null,
	);

	// The countdown reaching zero is a STATE CHANGE, not a number hitting a bound: the decision
	// window has closed, `/api/auth/cli/generate` will refuse, and the button has to go. Reading
	// it here rather than re-fetching means the screen closes at the same instant the server
	// does, without a poll.
	const windowClosed = remainingMs !== null && remainingMs <= 0;
	const lifecycle =
		request.phase === "verified"
			? windowClosed && request.view.status === "pending"
				? "expired"
				: request.view.status
			: null;

	// THE GATE THIS ISSUE IS ABOUT. Approve is offered only where the screen has said what
	// approving does:
	//   · `verified` + `pending` — the request is described and live.
	//   · `unverified`           — the detail could not be READ, which is not the same as the
	//                              request being bad. Withdrawing the button here would sign out
	//                              every already-shipped `alethia login`, which never registers
	//                              and so leaves nothing to read. The screen states the gap in
	//                              place of the detail rather than rendering blanks as answers.
	// Everything else — still loading, refused by the server, or already approved/denied/expired
	// — offers no Approve at all.
	const approvable =
		request.phase === "unverified" ||
		(request.phase === "verified" && lifecycle === "pending");

	// The lifecycle with `pending` taken out, so `CliRequestClosedLifecycle` is reached with a value
	// its map is total over. Deriving it here rather than asserting at the call site is what
	// makes a fifth lifecycle a compile error instead of an undefined heading.
	const closedLifecycle =
		lifecycle === null || lifecycle === "pending" ? null : lifecycle;

	/** Binds this device code to the signed-in account — only ever from the button. */
	async function approveDevice() {
		setStage("approving");
		try {
			const response = await fetch("/api/auth/cli/generate", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
				},
				body: JSON.stringify({ device_code: deviceCode, user_code: userCode }),
			});

			if (!response.ok) {
				const body: unknown = await response.json().catch(() => null);
				setFailure({
					action: "approve",
					message: serverErrorMessage(body, t("approveFailed")),
					signedOut: response.status === 401,
				});
				setStage("error");
				return;
			}
			setStage("approved");
		} catch {
			setFailure({
				action: "approve",
				message: t("unreachable"),
				signedOut: false,
			});
			setStage("error");
		}
	}

	/**
	 * Records the refusal SERVER-SIDE — only ever from the "This isn't me" button.
	 *
	 * This page used to call `setStage("declined")` and nothing else, and said so honestly in
	 * the declined copy below: the refusal lived in React state, so re-opening the link offered
	 * the prompt again and the polling CLI never learned it had been refused. That was #3887,
	 * which this file's own comment pointed at — and it has since landed, so the button can now
	 * do what the screen always claimed.
	 *
	 * A failure is SURFACED rather than swallowed. Telling somebody their refusal was recorded
	 * when it was not is worse than telling them to close the terminal.
	 */
	async function declineDevice() {
		setStage("declining");
		try {
			const response = await fetch("/api/auth/cli/deny", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ device_code: deviceCode, user_code: userCode }),
			});
			if (!response.ok) {
				const body: unknown = await response.json().catch(() => ({}));
				setFailure({
					action: "decline",
					signedOut: response.status === 401,
					message: serverErrorMessage(
						body,
						// NOT the approval fallback. A deny that fails with a body carrying no
						// `error` — a 502 HTML page from the proxy, a Next error page, an edge
						// rate-limit page — would otherwise tell somebody who pressed "This isn't
						// me" that APPROVAL failed, and drop the one instruction that matters when
						// a refusal did not record. The sibling `catch` arm below says the same
						// thing for the same reason.
						t("refusalNotRecorded"),
					),
				});
				setStage("error");
				return;
			}
			setStage("declined");
		} catch {
			setFailure({
				action: "decline",
				message: t("refusalUnreachable"),
				signedOut: false,
			});
			setStage("error");
		}
	}

	if (stage === "confirm" || stage === "approving" || stage === "declining") {
		const busy = stage === "approving" || stage === "declining";
		const expired = lifecycle === "expired";
		// The REGISTERED code once one is known, and the link's only until then. They are equal by
		// construction whenever both exist — `/api/auth/cli/request` 409s on a disagreement — and
		// preferring the server's is what makes this plate mean "what the terminal printed" rather
		// than "what the link said", which is the only reading under which comparing it is worth anything.
		const code = request.phase === "verified" ? request.view.user_code : userCode;
		const bound = account ?? (request.phase === "verified" ? request.view.account.email : null);
		const gitLine = gitTokenSentence(request.phase === "verified" ? request.view.scopes : null, tDetails);
		return (
			<CliStageFrame announcement={stageAnnouncement(stage, t)}>
				<div className="flex flex-col gap-5">
					<CliHeading>{t("heading")}</CliHeading>
					<CliRequester request={request} />

					<div>
						<p className="mb-1.5 text-ui-sm text-text-tertiary">{t("codeQuestion")}</p>
						{/* The code is set at a display size rather than at a `--text-ui-*` rung, and that is a
						    decision rather than drift: the reader is character-matching this string against a
						    terminal, one glyph at a time, and legibility of a code being compared is not
						    reading type. `text-2xl` stays on a scale rather than a number this file invented. */}
						<div
							className={cn(
								"border border-border-strong bg-surface-sunken py-3.5 text-center font-mono text-2xl tracking-[0.24em]",
								expired ? "text-text-disabled line-through decoration-1" : "text-text-primary",
							)}
							aria-label={t("codeLabel")}
						>
							{code}
						</div>
					</div>

					{expired ? (
						<>
							<p className="text-ui-md leading-relaxed text-text-secondary">{t("expired")}</p>
							<DocsLink label={t("docsLink")} />
						</>
					) : (
						<>
							{request.phase === "refused" ? (
								<Notice tone="problem">
									<p className="font-medium">{t("refusedHeading")}</p>
									<p className="text-ui-sm text-text-secondary">{request.reason}</p>
								</Notice>
							) : closedLifecycle === "approved" || closedLifecycle === "denied" ? (
								<Notice tone="condition">{t(`closed.${closedLifecycle}`)}</Notice>
							) : null}

							{/* Deny and Approve at the same width, Deny first. Approve is ABSENT rather than
							    disabled where approval is not on offer: a greyed-out button invites the reader to
							    look for what would enable it, which on a refused or closed request is nothing and
							    on a loading one is a wait they should not watch. Deny stays in every case: it is
							    the safe direction, `/api/auth/cli/deny` revokes an approval as well as pre-empting
							    one, and its own failure is surfaced by `declineDevice`. */}
							<div className={cn("grid gap-2", approvable ? "grid-cols-2" : "grid-cols-1")}>
								<Button
									variant="outline"
									className="w-full"
									onClick={declineDevice}
									disabled={busy}
									pending={stage === "declining"}
								>
									{stage === "declining" ? t("denying") : t("deny")}
								</Button>
								{approvable ? (
									<Button
										className="w-full"
										onClick={approveDevice}
										disabled={busy}
										pending={stage === "approving"}
									>
										{stage === "approving" ? t("approving") : t("approve")}
									</Button>
								) : null}
							</div>

							{approvable ? (
								<div className="flex flex-col gap-1.5 text-ui-sm leading-relaxed text-text-tertiary">
									<p>
										{bound
											? t.rich("consequence", {
													account: bound,
													b: (chunks) => <span className="font-medium text-text-secondary">{chunks}</span>,
												})
											: t("consequenceNoAccount")}
										{gitLine ? ` ${gitLine}` : null}
									</p>
									<p>{t("notYou")}</p>
								</div>
							) : null}
						</>
					)}

					<CliRequestDetails request={request} account={bound} remainingMs={remainingMs} />
				</div>
			</CliStageFrame>
		);
	}

	if (stage === "approved" || stage === "declined") {
		const key = stage === "approved" ? "approved" : "denied";
		return (
			<CliStageFrame announcement={stageAnnouncement(stage, t)}>
				<CliResult icon={stage === "approved" ? CircleCheck : CircleX} title={t(`${key}.title`)} body={t(`${key}.body`)} />
			</CliStageFrame>
		);
	}

	// The failure names what failed — the link, the approval or the refusal — and offers the way on
	// that fits it: another try where the request is still answerable, sign-in again where the
	// session ended, and the docs for a link that never parsed (starting again is the way on).
	const copy = failureCopy(failure, t);
	const retryable = failure.action !== "link" && !failure.signedOut;
	return (
		<CliStageFrame announcement={stageAnnouncement(stage, t)}>
			<CliResult
				icon={failure.action === "link" ? CircleX : CircleAlert}
				title={copy.title}
				body={failure.message}
				alert
				action={
					failure.signedOut ? (
						<Button nativeButton={false} render={<Link href={signInHref(currentPathWithQuery(searchParams))} />}>
							{t("signIn")}
						</Button>
					) : retryable ? (
						<Button variant="outline" onClick={() => setStage("confirm")}>
							{t("tryAgain")}
						</Button>
					) : (
						<DocsLink label={t("docsLink")} />
					)
				}
			/>
		</CliStageFrame>
	);
}

/** Where a person sent back to their terminal can read how the terminal sign-in works. */
const TERMINAL_SIGN_IN_DOCS = "/docs/reference/cli/authentication#login";

/** The one docs link the CLI screen carries, on the cards that send someone back to start again. */
function DocsLink({ label }: { label: string }) {
	return (
		<a
			href={TERMINAL_SIGN_IN_DOCS}
			target="_blank"
			rel="noopener noreferrer"
			className="inline-flex items-center gap-1 text-ui-sm text-text-primary underline underline-offset-4"
		>
			{label}
			<ArrowUpRight className="size-3" aria-hidden="true" />
		</a>
	);
}

/**
 * The screen's one heading. Every stage names itself with it, so the route keeps the single `<h1>`
 * the shared-surface allowlist records for this file: it is outside the console shell, arrived at
 * from a terminal, and nothing else on screen says what it is.
 */
function CliHeading({ children }: { children: React.ReactNode }) {
	return <h1 className="text-ui-xl font-semibold leading-snug text-text-primary">{children}</h1>;
}

/** A stage that has ended — approved, denied or failed: one icon, the title, one sentence, one way on. */
function CliResult({
	icon: Icon,
	title,
	body,
	alert = false,
	action,
}: {
	icon: LucideIcon;
	title: string;
	body: string;
	/** The sentence reports a failure, announced as it appears. */
	alert?: boolean;
	action?: React.ReactNode;
}) {
	return (
		<div className="flex flex-col items-center gap-3 py-2 text-center">
			<span className="flex size-10 items-center justify-center rounded-full bg-surface-muted text-text-primary">
				<Icon className="size-5" aria-hidden="true" />
			</span>
			<CliHeading>{title}</CliHeading>
			<p role={alert ? "alert" : undefined} className="text-ui-md leading-relaxed text-text-secondary">
				{body}
			</p>
			{action}
		</div>
	);
}

/** What went wrong, as the CLI screen's error stage reports it. */
interface CliFailure {
	/** What failed: the link itself, an approval, or a refusal. */
	action: "link" | "approve" | "decline";
	/** The sentence shown under the title. */
	message: string;
	/** The session ended before the request was answered (a 401), so signing in is the way on. */
	signedOut: boolean;
}

/** The CLI screen's translator (`cli`). */
type CliTranslator = ReturnType<typeof useTranslations<"cli">>;

/** The title for a failure — by what was attempted, never one sentence for all three. */
function failureCopy(failure: CliFailure, t: CliTranslator): { title: string } {
	switch (failure.action) {
		case "link":
			return { title: t("failure.link") };
		case "approve":
			return { title: failure.signedOut ? t("failure.signInToApprove") : t("failure.approve") };
		case "decline":
			return { title: failure.signedOut ? t("failure.signInToRefuse") : t("failure.decline") };
	}
}

/** The sentence a screen reader hears when the stage changes; empty while nothing has happened. */
function stageAnnouncement(stage: Stage, t: CliTranslator): string {
	switch (stage) {
		case "confirm":
			return "";
		case "approving":
			return t("announce.approving");
		case "declining":
			return t("announce.declining");
		case "approved":
			return t("announce.approved");
		case "declined":
			return t("announce.declined");
		case "error":
			// Empty on purpose: the failure's sentence is a `role="alert"` of its own, which is
			// announced as it appears, and a second region repeating it would be read twice.
			return "";
	}
}

/** This page's address with its query, so signing in again returns to the same request. */
function currentPathWithQuery(searchParams: { toString(): string }): string {
	const query = searchParams.toString();
	return query ? `/cli/login?${query}` : "/cli/login";
}

/**
 * Every stage renders inside this, so the polite live region is ONE node that survives stage
 * changes: a region inserted together with its text is not reliably announced, and a stage change
 * with no announcement left a screen-reader user on a screen that had silently become another.
 */
function CliStageFrame({
	announcement,
	children,
}: {
	announcement: string;
	children: React.ReactNode;
}) {
	return (
		<>
			<p role="status" aria-live="polite" className="sr-only">
				{announcement}
			</p>
			{children}
		</>
	);
}

/**
 * What the CLI's sign-in opens in the browser — the device-approval screen.
 *
 * The shell it wears is mounted by `layout.tsx` (`AuthShell`/`AuthCard`), around this page and
 * around `loading.tsx`, so one file decides the route's frame and its width. It stays under
 * `(private)` deliberately — an anonymous visitor should be bounced to `/login?next=…` rather than
 * shown an approval prompt. The heading is drawn by each stage (`CliHeading`): the confirm card
 * names the screen, and a finished stage names its outcome.
 */
export default function CliLoginPage() {
	// The same body `loading.tsx` draws. `useSearchParams` forces a client bailout, and the picture
	// it falls back to must not be a second, different picture of this card.
	return (
		<Suspense fallback={<CliLoginBodySkeleton />}>
			<CliLoginContent />
		</Suspense>
	);
}
