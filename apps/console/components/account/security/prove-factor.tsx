"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// "CONFIRM IT IS YOU" (EDN-E9-UI, #8656): proving a factor the person already holds, on this session.
// Used in two places with the same parts:
//
// - inside the account dialog, before a change the module refuses with SECOND_FACTOR_REQUIRED
//   (adding a factor while holding one, removing a passkey) — Q2, accepted: the dialog asks first,
//   inline, then continues;
// - on `/step-up/second-factor`, where the sign-in policy gate sent the session.
//
// A passkey proves by signing in with it (`authClient.signIn.passkey`): a passkey session counts as
// both factors, so the module and the gate both read it as proved. A code goes to
// `verifySecondFactor`, which accepts a code from the app or a recovery code (the module decides
// which by its shape). The module's refusals are shown in the field in its own words; a locked factor
// disables the field, since a locked factor accepts nothing, a right code included.

import { zodResolver } from "@hookform/resolvers/zod";
import { MarkLoader } from "@repo/brand/loader";
import { Button } from "@repo/ui/button";
import { Form, FormControl, FormField, FormItem, FormLabel, FormMessage } from "@repo/ui/form";
import { Input } from "@repo/ui/input";
import { useState } from "react";
import { useForm } from "react-hook-form";
import { type SecondFactorProof, verifySecondFactor } from "@/app/server/actions/second-factor";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import { authClient } from "@/lib/auth/client";
import { type SecondFactorCodeInput, secondFactorCodeSchema } from "@/lib/validations/sign-in-policy";
import {
	FACTOR_LOCKED,
	FACTOR_LOCKED_SENTENCE,
	PASSKEY_CANCELLED,
	passkeyFailureOf,
	passkeysSupported,
} from "./security-copy";

/** How a factor was proved: a passkey sign-in, or a code (and the recovery codes left after one). */
export type FactorProof = { via: "passkey" } | { via: "code"; proof: SecondFactorProof };

/** The props of {@link ProveFactor}. */
export interface ProveFactorProps {
	/** Whether the person holds a passkey: the passkey button is offered only then. */
	passkey: boolean;
	/** Whether the person holds a confirmed authenticator app: the code field is offered only then. */
	app: boolean;
	/** Whether the app is locked now (five wrong codes): the field starts disabled, with the reason. */
	locked?: boolean;
	/** Called once the session has proved a factor. */
	onProved: (proof: FactorProof) => void;
	/** The code field's label. */
	codeLabel?: string;
	/** The button that submits a code. */
	submitLabel?: string;
	/** What the button says while a code is checked. */
	pendingLabel?: string;
}

/**
 * Prove a factor on this session: "Use your passkey", or a code from the app or a recovery code.
 * Renders only what the person holds.
 */
export function ProveFactor({
	passkey,
	app,
	locked = false,
	onProved,
	codeLabel = "Code from your authenticator app or a recovery code",
	submitLabel = "Confirm",
	pendingLabel = "Checking…",
}: ProveFactorProps) {
	return (
		<div className="space-y-4" data-slot="prove-factor">
			{passkey ? <PasskeyProof onProved={() => onProved({ via: "passkey" })} primary={!app} /> : null}
			{passkey && app ? (
				<div className="flex items-center gap-3" aria-hidden="true">
					<span className="h-px flex-1 bg-border" />
					<span className="font-mono text-ui-2xs uppercase tracking-[0.18em] text-text-tertiary">or</span>
					<span className="h-px flex-1 bg-border" />
				</div>
			) : null}
			{app ? (
				<CodeProof
					locked={locked}
					label={codeLabel}
					submitLabel={submitLabel}
					pendingLabel={pendingLabel}
					onProved={(proof) => onProved({ via: "code", proof })}
				/>
			) : null}
		</div>
	);
}

/** The passkey button, and what the browser prompt came to. */
function PasskeyProof({ onProved, primary }: { onProved: () => void; primary: boolean }) {
	const [waiting, setWaiting] = useState(false);
	const [failure, setFailure] = useState<string | null>(null);

	/** Runs the browser's passkey prompt; a passkey session proves the factor. */
	const use = async () => {
		if (waiting) return;
		if (!passkeysSupported()) {
			setFailure("This browser cannot use passkeys. Use a code from your authenticator app instead.");
			return;
		}
		setWaiting(true);
		setFailure(null);
		try {
			const { error } = await authClient.signIn.passkey();
			if (!error) {
				onProved();
				return;
			}
			setFailure(passkeyFailureOf(error) === "cancelled" ? PASSKEY_CANCELLED : (error.message ?? PASSKEY_CANCELLED));
		} catch {
			setFailure(PASSKEY_CANCELLED);
		} finally {
			setWaiting(false);
		}
	};

	return (
		<div className="space-y-2">
			<Button type="button" className="h-10 w-full" variant={primary ? "default" : "outline"} disabled={waiting} onClick={use}>
				Use your passkey
			</Button>
			{waiting ? (
				<div className="flex items-center gap-2 text-ui-sm text-text-secondary">
					<MarkLoader size="inline" label="Waiting for your passkey" />
					<span aria-hidden="true">Waiting for your passkey…</span>
				</div>
			) : null}
			{failure ? (
				<p role="alert" className="text-ui-sm text-text-primary">
					{failure}
				</p>
			) : null}
		</div>
	);
}

/** The code field: a code from the app or a recovery code, checked by `verifySecondFactor`. */
function CodeProof({
	locked: lockedAtFirst,
	label,
	submitLabel,
	pendingLabel,
	onProved,
}: {
	locked: boolean;
	label: string;
	submitLabel: string;
	pendingLabel: string;
	onProved: (proof: SecondFactorProof) => void;
}) {
	const form = useForm<SecondFactorCodeInput>({
		resolver: zodResolver(secondFactorCodeSchema),
		defaultValues: { code: "" },
	});
	const [locked, setLocked] = useState<string | null>(lockedAtFirst ? FACTOR_LOCKED_SENTENCE : null);
	const verify = useActionMutation(verifySecondFactor, {
		outcome: { on: "screen" },
		invalidates: [],
		onRefusal: (error) => {
			if (error.code === FACTOR_LOCKED) {
				form.clearErrors("code");
				setLocked(error.message);
				return;
			}
			form.setError("code", { type: "server", message: error.message });
		},
		onSuccess: (proof) => onProved(proof),
	});

	return (
		<Form {...form}>
			<form onSubmit={form.handleSubmit((values) => verify.submit(values))} className="space-y-3">
				<FormField
					control={form.control}
					name="code"
					render={({ field }) => (
						<FormItem>
							<FormLabel>{label}</FormLabel>
							<FormControl>
								<Input
									{...field}
									autoComplete="one-time-code"
									spellCheck={false}
									disabled={locked !== null}
									className="h-10 font-mono"
									data-ph-mask
								/>
							</FormControl>
							<FormMessage />
						</FormItem>
					)}
				/>
				{locked ? (
					<div className="space-y-1 text-ui-sm" data-slot="factor-locked">
						<p role="alert" className="text-text-primary">
							{locked}
						</p>
						<p className="text-text-secondary">Recovery codes are locked too. A passkey still works if you have one.</p>
					</div>
				) : null}
				<Button type="submit" className="h-10 w-full" pending={verify.isPending} disabled={locked !== null}>
					{verify.isPending ? pendingLabel : submitLabel}
				</Button>
			</form>
		</Form>
	);
}
