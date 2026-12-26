"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE THREE EDN-E9-UI STEP-UP SCREENS (#8656), each the body of a `/step-up/*` page that read the
// gate's decision on the server (app/(public)/step-up/second-factor/step-up-read.ts):
//
// - {@link StepUpSecondFactor} (`/step-up/second-factor`): prove a factor the person holds and the
//   policy accepts. Under passkeys-only the code form is not drawn: an app code and a recovery code
//   do not satisfy it. A session signed in through SSO whose provider did not assert MFA, where the
//   organization asks for that, is told why it is asked.
// - {@link StepUpEnrol} (`/step-up/enrol`): set one up. Any factor: a passkey (recommended) or an
//   authenticator app, through the same parts as the account dialog. Passkeys only: a passkey, with a
//   proof of the app first when the person holds one (the module's SECOND_FACTOR_REQUIRED). A passkey
//   added here counts as this session's proof (Q10), so the screen continues at once.
// - {@link StepUpReauthenticate} (`/step-up/reauthenticate`): only a NEW session clears a lifetime
//   limit, so there is nothing to type — "Sign in again" ends this session and opens sign-in, which
//   returns to the page the person was on.
//
// Success is a full load of `next` (or the organization): the gate runs again on the new request and
// lets the session in.

import { Button } from "@repo/ui/button";
import { type ReactNode, useState } from "react";
import { notify } from "@repo/ui/notify";
import { minutesInEnglishWords } from "@/components/settings/sign-in-policy/minutes-in-words";
import { hardNavigate } from "@/components/shell/hard-navigate";
import { authClient } from "@/lib/auth/client";
import { AddPasskey } from "../add-passkey";
import { ProveFactor } from "../prove-factor";
import { RecoveryCodesView } from "../recovery-codes";
import { recoveryCodeUsedMessage } from "../security-copy";
import { TotpSetup } from "../totp-setup";
import { StepUpCard } from "./step-up-card";

/** What every step-up screen is given. */
interface StepUpBase {
	org: { id: string; name: string };
	/** The gate's sentence, as it is. */
	message: string;
	/** Where the person returns once the step-up is done. */
	back: string;
	/** The personal organization. */
	personalHref: string;
}

/** The props of {@link StepUpSecondFactor}. */
export interface StepUpSecondFactorProps extends StepUpBase {
	/** The factors the person holds. */
	factors: { passkey: boolean; app: boolean; locked: boolean };
	/** Whether only a passkey or security key counts here. */
	passkeyOnly: boolean;
	/** The identity provider the session signed in through, when the organization asks it for MFA it did not assert. */
	ssoWithoutMfa: string | null;
}

/** `/step-up/second-factor`: confirm a factor you hold. */
export function StepUpSecondFactor({ org, message, back, personalHref, factors, passkeyOnly, ssoWithoutMfa }: StepUpSecondFactorProps) {
	const [recovery, setRecovery] = useState(false);
	const app = factors.app && !passkeyOnly;
	return (
		<StepUpCard
			orgName={org.name}
			title={passkeyOnly ? "Use your passkey" : "Confirm it is you"}
			message={message}
			personalHref={personalHref}
		>
			<div className="space-y-4">
				{ssoWithoutMfa ? (
					<p className="text-ui-md text-text-secondary" data-slot="step-up-idp-mfa">
						You signed in through <span className="font-mono">{ssoWithoutMfa}</span>, which did not tell Alethia that
						you used multi-factor there. {org.name} asks for that, so confirm a factor here once for this session.
					</p>
				) : null}
				<ProveFactor
					passkey={factors.passkey}
					app={app}
					locked={factors.locked}
					codeLabel={recovery ? "Recovery code" : "Code from your authenticator app"}
					submitLabel="Continue"
					onProved={(proof) => {
						if (proof.via === "code" && proof.proof.recoveryCodesLeft !== null) {
							// Few left asks for something (regenerate them), so it stays until read (rule 3).
							const said = recoveryCodeUsedMessage(proof.proof.recoveryCodesLeft);
							if (said.description)
								notify.problem(`${said.title} ${said.description}`, { subject: "account:recovery-codes" });
							else notify.done(said.title, { subject: "account:recovery-codes" });
						}
						hardNavigate(back);
					}}
				/>
				{app && !factors.locked ? (
					<button
						type="button"
						onClick={() => setRecovery((r) => !r)}
						className="text-ui-sm text-text-tertiary transition-colors hover:text-text-primary"
					>
						{recovery ? "Use a code from your app instead" : "Use a recovery code instead"}
					</button>
				) : null}
				{passkeyOnly ? (
					<p className="text-ui-sm text-text-secondary">
						{org.name} does not accept codes from an authenticator app or recovery codes, because a code can be typed
						into a fake site. Passkey on another device? Your browser&apos;s prompt can use a phone or security key.
					</p>
				) : null}
				{factors.locked ? (
					<p className="text-ui-sm text-text-secondary">
						Lost access to every factor? Ask an owner of {org.name}; they cannot see or reset your factors, but can
						switch the requirement off.
					</p>
				) : null}
			</div>
		</StepUpCard>
	);
}

/** The props of {@link StepUpEnrol}. */
export interface StepUpEnrolProps extends StepUpBase {
	/** The signed-in address, as an authenticator app lists the account. */
	email: string;
	/** Whether only a passkey or security key counts here: then only a passkey is offered. */
	passkeyOnly: boolean;
	/** Whether the person holds a confirmed authenticator app (which does not count here when passkeyOnly). */
	holdsApp: boolean;
	/** Whether that app is locked now. */
	appLocked: boolean;
}

/** Which part of the enrolment is on screen. */
type EnrolView = "choose" | "passkey" | "prove" | "app" | { codes: string[] };

/** `/step-up/enrol`: set up a second factor. */
export function StepUpEnrol({ org, message, back, personalHref, email, passkeyOnly, holdsApp, appLocked }: StepUpEnrolProps) {
	const [view, setView] = useState<EnrolView>(passkeyOnly ? "passkey" : "choose");
	const [codesSaved, setCodesSaved] = useState(false);
	const title = passkeyOnly ? "Add a passkey" : "Set up a second factor";
	const card = (body: ReactNode) => (
		<StepUpCard orgName={org.name} title={title} message={message} personalHref={personalHref}>
			{body}
		</StepUpCard>
	);
	const backToChoice = passkeyOnly ? undefined : () => setView("choose");

	if (typeof view === "object") {
		return card(
			<RecoveryCodesView
				codes={view.codes}
				email={email}
				lead="Authenticator app set up. This session counts as confirmed."
				title="Save your recovery codes"
				description="If you lose your phone, each code signs you in once in place of a code from the app."
				onSavedChange={setCodesSaved}
				doneLabel={`Continue to ${org.name}`}
				onDone={() => {
					if (codesSaved) hardNavigate(back);
				}}
			/>,
		);
	}

	if (view === "prove") {
		return card(
			<div className="space-y-4">
				<p className="text-ui-md text-text-secondary">
					You hold an authenticator app, so confirm a code from it first. Then your browser asks for the new passkey.
				</p>
				<ProveFactor passkey={false} app locked={appLocked} codeLabel="Code from your authenticator app" onProved={() => setView("passkey")} />
			</div>,
		);
	}

	if (view === "passkey") {
		return card(
			<div className="space-y-4">
				{passkeyOnly && holdsApp ? (
					<p className="text-ui-md text-text-secondary">
						Your authenticator app does not count for {org.name}. You keep it for other organizations.
					</p>
				) : null}
				<AddPasskey
					submitLabel="Add a passkey"
					// No toast: the page it returns to is reloaded, which would drop one (row 1 there).
					onAdded={() => {
						hardNavigate(back);
					}}
					onNeedsProof={() => setView("prove")}
					onCancel={backToChoice}
				/>
			</div>,
		);
	}

	if (view === "app") {
		return card(
			<TotpSetup
				email={email}
				onConfirmed={(codes) => setView({ codes })}
				onNeedsProof={() => setView("choose")}
				onCancel={() => setView("choose")}
			/>,
		);
	}

	return card(
		<div className="space-y-3" data-slot="step-up-enrol-choice">
			<button
				type="button"
				onClick={() => setView("passkey")}
				className="w-full rounded-lg border border-border-strong px-4 py-3 text-left transition-colors hover:border-ring hover:bg-surface-muted"
			>
				<span className="flex items-center gap-2 text-ui-md font-medium text-text-primary">
					Passkey or security key
					<span className="vx-badge-mono border px-1.5 py-px leading-none">Recommended</span>
				</span>
				<span className="mt-1 block text-ui-sm text-text-secondary">
					Fingerprint, face, screen lock or a hardware key. Also signs you in without an email code.
				</span>
			</button>
			<button
				type="button"
				onClick={() => setView("app")}
				className="w-full rounded-lg border border-border-strong px-4 py-3 text-left transition-colors hover:border-ring hover:bg-surface-muted"
			>
				<span className="block text-ui-md font-medium text-text-primary">Authenticator app</span>
				<span className="mt-1 block text-ui-sm text-text-secondary">
					Six-digit codes from an app on your phone, plus ten recovery codes.
				</span>
			</button>
		</div>,
	);
}

/** The props of {@link StepUpReauthenticate}. */
export interface StepUpReauthenticateProps extends StepUpBase {
	/** Which limit ended the session, and the organization's value for it. */
	limit: { kind: "absolute" | "idle"; minutes: number } | null;
	/** Where sign-in returns afterwards (already a safe same-origin path). */
	next: string | null;
}

/** `/step-up/reauthenticate`: sign in again. */
export function StepUpReauthenticate({ org, message, back, personalHref, limit, next }: StepUpReauthenticateProps) {
	const [leaving, setLeaving] = useState(false);
	const [failed, setFailed] = useState(false);

	/** Ends this session, then opens sign-in, which returns to `next` (or the organization). */
	const signInAgain = async () => {
		if (leaving) return;
		setLeaving(true);
		setFailed(false);
		try {
			const result = await authClient.signOut();
			if (result?.error) throw new Error("sign-out refused");
		} catch {
			setFailed(true);
			setLeaving(false);
			return;
		}
		hardNavigate(`/login?${new URLSearchParams({ next: next ?? back }).toString()}`);
	};

	return (
		<StepUpCard orgName={org.name} title="Sign in again" message={message} personalHref={personalHref}>
			<div className="space-y-4">
				{limit ? (
					<p className="text-ui-md text-text-secondary">
						{limit.kind === "absolute"
							? `${org.name} ends sessions after ${minutesInEnglishWords(limit.minutes)}.`
							: `${org.name} ends sessions after ${minutesInEnglishWords(limit.minutes)} without activity.`}{" "}
						You will come back to the page you were on.
					</p>
				) : (
					<p className="text-ui-md text-text-secondary">You will come back to the page you were on.</p>
				)}
				<Button className="h-11 w-full" pending={leaving} onClick={signInAgain}>
					{leaving ? "Signing out…" : "Sign in again"}
				</Button>
				{failed ? (
					<p role="alert" className="text-ui-sm text-text-primary">
						Couldn&apos;t sign you out. You are still signed in. Try again.
					</p>
				) : null}
			</div>
		</StepUpCard>
	);
}
