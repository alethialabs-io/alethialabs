"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// ACCOUNT SETTINGS › SIGN-IN SECURITY (EDN-E9-UI, #8656), as the signed-off design draws it
// (management design/second-factor-2026-12-05): the person's own second factors. Factors belong to
// the person, not an organization, so this lives in the account dialog, not on a settings page.
//
// Two parts:
//
// - {@link SignInSecuritySection}, the overview inside the dialog: passkeys and security keys (listed,
//   renamed, removed), the authenticator app (on, locked, or not set up) and its recovery codes (a
//   count, regenerated), and a notice for each organization the person belongs to that requires a
//   second factor they do not hold (Q9). Nothing about the factors is shown that the module does not
//   answer: no set-up date for the app (none is stored) and no "last used" for a passkey.
// - {@link SecurityStepView}, a step that REPLACES the dialog's body while it runs (decision 1: never
//   a dialog on a dialog): setting up the app, showing recovery codes once, adding a passkey, and
//   "Confirm it is you" before a change the module asks a proof for (Q2).
//
// The /step-up/enrol screen mounts the same parts in AuthShell (components/account/security/step-up).
//
// In a build without the session-policy module the status read answers "not available" and nothing
// renders here — no upsell inside the account dialog (design, "Community build").

import { formatDate } from "@repo/format";
import { Button } from "@repo/ui/button";
import { DisabledReason } from "@repo/ui/disabled-reason";
import { EmptyState } from "@repo/ui/empty";
import { Form, FormControl, FormField, FormItem, FormMessage } from "@repo/ui/form";
import { Input } from "@repo/ui/input";
import { RegionError } from "@repo/ui/region-error";
import { SectionHeading } from "@repo/ui/section-heading";
import { Skeleton } from "@repo/ui/skeleton";
import { StatusBadge } from "@repo/ui/status-badge";
import { zodResolver } from "@hookform/resolvers/zod";
import { useQueryClient } from "@tanstack/react-query";
import { ChevronLeft, Info, Lock } from "lucide-react";
import { type ReactNode, useRef, useState } from "react";
import { useForm } from "react-hook-form";
import { notify } from "@repo/ui/notify";
import { authClient } from "@/lib/auth/client";
import type { SecondFactorRequirement } from "@/lib/rpc/procedures/account";
import { AddPasskey, type PasskeyNameInput, passkeyNameSchema } from "./add-passkey";
import { RegenerateCodesConfirm, RemoveAppConfirm, RemovePasskeyConfirm } from "./factor-confirms";
import {
	type FactorStatus,
	type PasskeyRow,
	refreshFactors,
	useFactorStatus,
	usePasskeys,
	useSecondFactorRequirements,
} from "./factor-reads";
import { ProveFactor } from "./prove-factor";
import { RecoveryCodesView } from "./recovery-codes";
import {
	FACTOR_LOCKED_SENTENCE,
	passkeyKindLabel,
	RECOVERY_CODES_LOW,
	recoveryCodeUsedMessage,
} from "./security-copy";
import { TotpSetup } from "./totp-setup";

/** The DOM id of the section, for a caller that opens the dialog at it. */
export const SIGN_IN_SECURITY_ANCHOR = "sign-in-security";

/** How many recovery codes a set holds. */
const RECOVERY_CODES_PER_SET = 10;

/** A step that replaces the dialog's body while it runs. */
export type SecurityStep =
	| { kind: "setup-app" }
	| { kind: "codes"; codes: string[]; after: "app" | "regenerate" }
	| { kind: "add-passkey" }
	| { kind: "prove"; then: ProvenStep };

/** What a proof continues with. */
export type ProvenStep = { kind: "setup-app" } | { kind: "add-passkey" } | { kind: "remove-passkey"; passkey: { id: string; name: string } };

/** The organizations that require a factor the person does not hold. */
export function unmetRequirements(
	requirements: readonly SecondFactorRequirement[],
	status: Pick<FactorStatus, "totp" | "passkey">,
): SecondFactorRequirement[] {
	const app = status.totp?.verified === true;
	return requirements.filter((r) => (r.passkeyOnly ? !status.passkey : !status.passkey && !app));
}

/**
 * The Sign-in security flow a dialog hosts: the step on screen in place of its body (null: none), and
 * whether the recovery codes it may be showing were saved — closing over unsaved codes asks first,
 * because they are never shown again. A hook of this module, so the dialog's own profile form and
 * these steps stay apart.
 */
export function useSecurityFlow() {
	const [step, setStep] = useState<SecurityStep | null>(null);
	const codesSaved = useRef(true);
	return {
		step,
		setStep,
		/** Whether closing now would drop recovery codes nobody said were saved. */
		unsavedCodes: () => step?.kind === "codes" && !codesSaved.current,
		setCodesSaved: (saved: boolean) => {
			codesSaved.current = saved;
		},
	};
}

/** The props of {@link SignInSecuritySection}. */
export interface SignInSecuritySectionProps {
	/** The signed-in person's id: the reads are cached per person. */
	userId: string;
	/** Whether the dialog is open: nothing is fetched until it is. */
	open: boolean;
	/** Starts a step that replaces the dialog's body. */
	onStep: (step: SecurityStep) => void;
}

/** The section inside the account dialog. Renders nothing where second factors are not available. */
export function SignInSecuritySection({ userId, open, onStep }: SignInSecuritySectionProps) {
	const status = useFactorStatus(userId, open);
	const available = status.data?.available === true;
	const passkeys = usePasskeys(userId, open && available);
	const requirements = useSecondFactorRequirements(open && available);
	const client = useQueryClient();
	const [regenerating, setRegenerating] = useState(false);
	const [removingApp, setRemovingApp] = useState(false);
	const [removingPasskey, setRemovingPasskey] = useState<{ id: string; name: string } | null>(null);

	if (status.data && !available) return null;

	const heading = (
		<SectionHeading
			title="Sign-in security"
			level={4}
			description="A second factor protects your account if someone gets into your email or GitHub. Organizations can require one."
		/>
	);

	if (status.isError || passkeys.isError) {
		return (
			<section id={SIGN_IN_SECURITY_ANCHOR} aria-label="Sign-in security" className="scroll-mt-4 space-y-3">
				<div className="h-px bg-border" />
				{heading}
				<RegionError
					title="Couldn't load your second factors"
					description="Something went wrong reading your passkeys and authenticator app."
					onRetry={() => void refreshFactors(client, userId)}
				/>
			</section>
		);
	}

	if (!status.data || !passkeys.data) {
		return (
			<section id={SIGN_IN_SECURITY_ANCHOR} aria-label="Sign-in security" className="scroll-mt-4 space-y-3" aria-busy="true">
				<div className="h-px bg-border" />
				{heading}
				<div className="space-y-2" data-slot="sign-in-security-skeleton">
					<Skeleton className="h-14 w-full" />
					<Skeleton className="h-14 w-full" />
				</div>
			</section>
		);
	}

	const factors = status.data;
	const keys = passkeys.data;
	const app = factors.totp;
	const appOn = app?.verified === true;
	const reqs = requirements.data?.requirements ?? [];
	const unmet = unmetRequirements(reqs, factors);
	const none = !appOn && keys.length === 0;
	const refresh = () => void refreshFactors(client, userId);

	const passkeyBlock = (
		<FactorBlock
			title="Passkeys and security keys"
			description={
				keys.length > 0
					? "Sign in with your fingerprint, face, screen lock or a hardware key. Counts as a second factor everywhere."
					: "None yet. A passkey signs you in without an email code, and some organizations accept only passkeys."
			}
			action={
				<Button size="sm" variant="outline" onClick={() => onStep({ kind: "add-passkey" })}>
					Add a passkey
				</Button>
			}
		>
			{keys.map((key) => (
				<PasskeyItem
					key={key.id}
					passkey={key}
					onRenamed={refresh}
					onRemove={() => setRemovingPasskey({ id: key.id, name: key.name ?? "Unnamed key" })}
				/>
			))}
		</FactorBlock>
	);

	const appBlock = (
		<FactorBlock
			title="Authenticator app"
			description={
				app === null
					? keys.length > 0
						? "Not set up. Optional when you have a passkey; it gives you recovery codes too."
						: "Not set up. Six-digit codes from an app on your phone, plus ten recovery codes."
					: !app.verified
						? "Set-up not finished: it does not count yet. Remove it, or set it up again."
						: app.locked
							? FACTOR_LOCKED_SENTENCE
							: "Six-digit codes from an app on your phone"
			}
			badge={
				appOn ? (
					<StatusBadge
						status={app?.locked ? "locked" : "on"}
						tier={app?.locked ? "failed" : "active"}
						label={app?.locked ? "Locked" : "On"}
					/>
				) : null
			}
			action={
				app === null ? (
					<Button size="sm" variant="outline" onClick={() => onStep({ kind: "setup-app" })}>
						Set up
					</Button>
				) : (
					<DisabledReason reason={app.locked ? "A locked app accepts no code until the lock ends." : null}>
						<Button size="sm" variant="outline" onClick={() => setRemovingApp(true)}>
							Remove
						</Button>
					</DisabledReason>
				)
			}
		>
			{appOn && app ? (
				<FactorRow
					title="Recovery codes"
					description={
						app.recoveryCodesLeft <= RECOVERY_CODES_LOW
							? `${app.recoveryCodesLeft} of ${RECOVERY_CODES_PER_SET} left. Regenerate them before you run out.`
							: `${app.recoveryCodesLeft} of ${RECOVERY_CODES_PER_SET} left · each works once, if you lose your phone`
					}
					action={
						<DisabledReason reason={app.locked ? "A locked app accepts no code until the lock ends." : null}>
							<Button size="sm" variant="outline" onClick={() => setRegenerating(true)}>
								Regenerate
							</Button>
						</DisabledReason>
					}
				/>
			) : null}
		</FactorBlock>
	);

	return (
		<section id={SIGN_IN_SECURITY_ANCHOR} aria-label="Sign-in security" className="scroll-mt-4 space-y-3" data-slot="sign-in-security">
			<div className="h-px bg-border" />
			{heading}

			{none ? (
				<div className="rounded-lg border border-border">
					<EmptyState
						icon={<Lock />}
						title="No second factor yet"
						description="Add a passkey or security key, or set up an authenticator app. Passkeys also let you sign in without an email code."
						action={
							<div className="flex flex-wrap justify-center gap-2">
								<Button size="sm" onClick={() => onStep({ kind: "add-passkey" })}>
									Add a passkey
								</Button>
								<Button size="sm" variant="outline" onClick={() => onStep({ kind: "setup-app" })}>
									Set up an authenticator app
								</Button>
							</div>
						}
					/>
				</div>
			) : keys.length > 0 ? (
				<>
					{passkeyBlock}
					{appBlock}
				</>
			) : (
				<>
					{appBlock}
					{passkeyBlock}
				</>
			)}

			{keys.length > 0 && !appOn ? (
				<Notice>
					Without an authenticator app you have no recovery codes. Add a second passkey so losing one device does not
					lock you out.
				</Notice>
			) : null}

			{unmet.map((r) => (
				<Notice key={r.orgId}>
					<span className="font-medium text-text-primary">
						{r.name} {r.passkeyOnly ? "accepts only passkeys and security keys." : "requires a second factor."}
					</span>{" "}
					<span className="text-text-secondary">
						You will be asked to {r.passkeyOnly ? "add one" : "set one up"} the next time you open {r.name}. Doing it
						here first is the same.
					</span>
				</Notice>
			))}

			<RegenerateCodesConfirm
				open={regenerating}
				onOpenChange={setRegenerating}
				codesLeft={app?.recoveryCodesLeft ?? 0}
				onRegenerated={(codes) => {
					refresh();
					onStep({ kind: "codes", codes, after: "regenerate" });
				}}
			/>
			<RemoveAppConfirm
				open={removingApp}
				onOpenChange={setRemovingApp}
				verified={appOn}
				codesLeft={app?.recoveryCodesLeft ?? 0}
				shortOf={keys.length === 0 && appOn ? reqs : []}
				onRemoved={refresh}
			/>
			<RemovePasskeyConfirm
				passkey={removingPasskey}
				onOpenChange={(next) => {
					if (!next) setRemovingPasskey(null);
				}}
				last={keys.length === 1}
				app={appOn}
				requirements={reqs}
				// No toast: the confirmation closes onto the list the passkey has left (row 1).
				onRemoved={() => {
					setRemovingPasskey(null);
					refresh();
				}}
				onNeedsProof={(passkey) => onStep({ kind: "prove", then: { kind: "remove-passkey", passkey } })}
			/>
		</section>
	);
}

/** A factor's block: its title row, then its own rows. */
function FactorBlock({
	title,
	description,
	badge,
	action,
	children,
}: {
	title: string;
	description: ReactNode;
	badge?: ReactNode;
	action?: ReactNode;
	children?: ReactNode;
}) {
	return (
		<div className="divide-y divide-border rounded-lg border border-border" data-slot="factor-block">
			<FactorRow title={title} description={description} badge={badge} action={action} strong />
			{children}
		</div>
	);
}

/** One row: a title, what it is, and its control. */
function FactorRow({
	title,
	description,
	badge,
	action,
	strong = false,
}: {
	title: ReactNode;
	description: ReactNode;
	badge?: ReactNode;
	action?: ReactNode;
	strong?: boolean;
}) {
	return (
		<div className="flex items-start gap-3 px-3.5 py-3">
			<div className="min-w-0 flex-1 space-y-0.5">
				<div className="flex flex-wrap items-center gap-2">
					<span className={strong ? "text-ui-md font-medium text-text-primary" : "text-ui-md text-text-primary"}>{title}</span>
					{badge}
				</div>
				<p className="text-ui-sm text-text-secondary">{description}</p>
			</div>
			{action ? <div className="flex shrink-0 items-center gap-1.5">{action}</div> : null}
		</div>
	);
}

/** One passkey: its name, when it was added and its kind; Rename (inline) and Remove. */
function PasskeyItem({ passkey, onRenamed, onRemove }: { passkey: PasskeyRow; onRenamed: () => void; onRemove: () => void }) {
	const [renaming, setRenaming] = useState(false);
	const form = useForm<PasskeyNameInput>({
		resolver: zodResolver(passkeyNameSchema),
		defaultValues: { name: passkey.name ?? "" },
	});
	const [saving, setSaving] = useState(false);

	/** Renames it through the passkey plugin. */
	const rename = async ({ name }: PasskeyNameInput) => {
		setSaving(true);
		try {
			const { error } = await authClient.passkey.updatePasskey({ id: passkey.id, name: name.trim() });
			if (error) {
				form.setError("name", { type: "server", message: error.message ?? "Couldn't rename it. Try again." });
				return;
			}
			setRenaming(false);
			onRenamed();
		} finally {
			setSaving(false);
		}
	};

	if (renaming) {
		return (
			<Form {...form}>
				<form onSubmit={form.handleSubmit(rename)} className="flex items-start gap-2 px-3.5 py-3">
					<FormField
						control={form.control}
						name="name"
						render={({ field }) => (
							<FormItem className="min-w-0 flex-1">
								<FormControl>
									<Input {...field} aria-label="Passkey name" className="h-8" maxLength={64} autoFocus />
								</FormControl>
								<FormMessage />
							</FormItem>
						)}
					/>
					<Button type="button" size="sm" variant="ghost" onClick={() => setRenaming(false)} disabled={saving}>
						Cancel
					</Button>
					<Button type="submit" size="sm" pending={saving}>
						Save
					</Button>
				</form>
			</Form>
		);
	}

	return (
		<div data-list-item>
			<FactorRow
				title={passkey.name ?? "Unnamed key"}
				description={`Added ${formatDate(passkey.createdAt)} · ${passkeyKindLabel(passkey.deviceType)}`}
				action={
					<>
						<Button size="sm" variant="ghost" onClick={() => setRenaming(true)}>
							Rename
						</Button>
						<Button size="sm" variant="outline" onClick={onRemove}>
							Remove
						</Button>
					</>
				}
			/>
		</div>
	);
}

/** A one-line notice under the factors. */
function Notice({ children }: { children: ReactNode }) {
	return (
		<div className="flex items-start gap-2.5 rounded-lg border border-border px-3.5 py-3 text-ui-sm text-text-secondary" data-slot="factor-notice">
			<Info className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
			<p>{children}</p>
		</div>
	);
}

/** The props of {@link SecurityStepView}. */
export interface SecurityStepViewProps {
	step: SecurityStep;
	userId: string;
	email: string;
	/** Changes the running step, or ends it (null: back to the dialog's body). */
	onStep: (step: SecurityStep | null) => void;
	/** Reports whether the recovery codes on screen are saved, for the dialog's leave question. */
	onCodesSaved: (saved: boolean) => void;
}

/** A step of Sign-in security, in place of the dialog's body, with a way back. */
export function SecurityStepView({ step, userId, email, onStep, onCodesSaved }: SecurityStepViewProps) {
	const client = useQueryClient();
	const status = useFactorStatus(userId, true);
	const refresh = () => void refreshFactors(client, userId);
	const back = (
		<button
			type="button"
			onClick={() => onStep(null)}
			className="inline-flex items-center gap-1 text-ui-sm text-text-tertiary transition-colors hover:text-text-primary"
		>
			<ChevronLeft className="size-3.5" aria-hidden="true" />
			Sign-in security
		</button>
	);

	if (step.kind === "codes") {
		return (
			<RecoveryCodesView
				codes={step.codes}
				email={email}
				lead={
					step.after === "app"
						? "Authenticator app set up. This session counts as confirmed."
						: "New recovery codes. The old set no longer works."
				}
				title={step.after === "app" ? "Save your recovery codes" : "Save your new recovery codes"}
				description="If you lose your phone, each code signs you in once in place of a code from the app."
				onSavedChange={onCodesSaved}
				onDone={() => {
					onCodesSaved(true);
					onStep(null);
				}}
			/>
		);
	}

	if (step.kind === "setup-app") {
		return (
			<StepFrame back={back} title="Set up an authenticator app">
				<TotpSetup
					email={email}
					onConfirmed={(codes) => {
						refresh();
						onCodesSaved(false);
						onStep({ kind: "codes", codes, after: "app" });
					}}
					onNeedsProof={() => onStep({ kind: "prove", then: { kind: "setup-app" } })}
					onCancel={() => onStep(null)}
				/>
			</StepFrame>
		);
	}

	if (step.kind === "add-passkey") {
		return (
			<StepFrame back={back} title="Add a passkey or security key">
				<AddPasskey
					// No toast: the step closes onto the list, and the new passkey is in it (row 1).
					onAdded={() => {
						refresh();
						onStep(null);
					}}
					onNeedsProof={() => onStep({ kind: "prove", then: { kind: "add-passkey" } })}
					onCancel={() => onStep(null)}
				/>
			</StepFrame>
		);
	}

	// "Confirm it is you", then the step it was asked for.
	const factors = status.data;
	return (
		<StepFrame
			back={back}
			title="Confirm it is you"
			description="Confirm a second factor you already have before you change your factors."
		>
			{factors ? (
				<ProveFactor
					passkey={factors.passkey}
					app={factors.totp?.verified === true}
					locked={factors.totp?.locked === true}
					onProved={async (proof) => {
						if (proof.via === "code" && proof.proof.recoveryCodesLeft !== null) {
							// Few left asks for something (regenerate them), so it stays until read (rule 3).
							const said = recoveryCodeUsedMessage(proof.proof.recoveryCodesLeft);
							if (said.description)
								notify.problem(`${said.title} ${said.description}`, { subject: "account:recovery-codes" });
							else notify.done(said.title, { subject: "account:recovery-codes" });
						}
						refresh();
						const then = step.then;
						if (then.kind !== "remove-passkey") {
							onStep(then);
							return;
						}
						const { error } = await authClient.passkey.deletePasskey({ id: then.passkey.id });
						if (error) notify.problem("Couldn't remove the passkey. Try again.", { subject: `passkey:${then.passkey.id}` });
						refresh();
						onStep(null);
					}}
				/>
			) : (
				<Skeleton className="h-24 w-full" />
			)}
		</StepFrame>
	);
}

/** A step's frame: the way back, its title and what it asks. */
function StepFrame({
	back,
	title,
	description,
	children,
}: {
	back: ReactNode;
	title: string;
	description?: string;
	children: ReactNode;
}) {
	return (
		<div className="space-y-4" data-slot="security-step">
			{back}
			<SectionHeading title={title} level={3} description={description} />
			{children}
		</div>
	);
}
