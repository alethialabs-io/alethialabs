"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE THREE DESTRUCTIVE CONFIRMS OF SIGN-IN SECURITY (EDN-E9-UI, #8656), each an entry in
// apps/console/destructive-actions.yaml:
//
// - account.second-factor.regenerate-codes: "Regenerate recovery codes?" — the old set stops working.
//   Takes a current code from the app (the module accepts no recovery code here). The new set is
//   handed to the caller, which shows it once.
// - account.second-factor.remove-app: "Remove the authenticator app?" — its codes and the recovery
//   codes stop working. Takes a code from the app or a recovery code; an app whose set-up was never
//   confirmed takes none, and the field is not drawn.
// - account.passkey.remove: "Remove passkey “<name>”?" — through the passkey plugin. The module asks
//   for a session that has proved a factor; when it refuses, the caller asks for the proof and
//   then repeats the removal.
//
// Each warns, before the click, when the removal leaves the person short of a requirement of an
// organization they belong to (the same read as the section's notices, #8656 Q9). The module's
// refusals stay in the dialog, under the field, in its own words.

import { zodResolver } from "@hookform/resolvers/zod";
import { Form, FormControl, FormField, FormItem, FormLabel, FormMessage } from "@repo/ui/form";
import { Input } from "@repo/ui/input";
import { useEffect, useState } from "react";
import { type UseFormReturn, useForm, useWatch } from "react-hook-form";
import { regenerateRecoveryCodes, removeTotpFactor } from "@/app/server/actions/second-factor";
import { ConfirmAction } from "@/components/confirm/confirm-action";
import { type RefusalError, useActionMutation } from "@/lib/actions/use-action-mutation";
import { authClient } from "@/lib/auth/client";
import type { SecondFactorRequirement } from "@/lib/rpc/procedures/account";
import { type SecondFactorCodeInput, secondFactorCodeSchema } from "@/lib/validations/sign-in-policy";
import { FACTOR_LOCKED, PASSKEY_CANCELLED, SECOND_FACTOR_REQUIRED, unusedCodesPhrase } from "./security-copy";

/** A code field inside a confirm: the form, its label, and whether it is locked. */
function ConfirmCodeField({
	form,
	label,
	hint,
	locked,
}: {
	form: UseFormReturn<SecondFactorCodeInput>;
	label: string;
	hint?: string;
	locked: boolean;
}) {
	return (
		<Form {...form}>
			<form onSubmit={(e) => e.preventDefault()} className="space-y-1.5">
				<FormField
					control={form.control}
					name="code"
					render={({ field }) => (
						<FormItem>
							<FormLabel>{label}</FormLabel>
							<FormControl>
								<Input {...field} autoComplete="one-time-code" disabled={locked} className="h-10 font-mono" data-ph-mask />
							</FormControl>
							{hint ? <p className="text-ui-sm text-text-secondary">{hint}</p> : null}
							<FormMessage />
						</FormItem>
					)}
				/>
			</form>
		</Form>
	);
}

/** A code form for a confirm: empty each time the dialog opens. */
function useCodeForm(open: boolean) {
	const form = useForm<SecondFactorCodeInput>({
		resolver: zodResolver(secondFactorCodeSchema),
		defaultValues: { code: "" },
	});
	useEffect(() => {
		if (open) form.reset({ code: "" });
	}, [open, form]);
	const code = useWatch({ control: form.control, name: "code" }) ?? "";
	return { form, code, ready: secondFactorCodeSchema.safeParse({ code }).success };
}

/** A refusal shown under the field; a lock disables the field. */
function fieldRefusal(form: UseFormReturn<SecondFactorCodeInput>, setLocked: (locked: boolean) => void) {
	return (error: RefusalError) => {
		if (error.code === FACTOR_LOCKED) setLocked(true);
		form.setError("code", { type: "server", message: error.message });
	};
}

/** The sentence naming the organizations a removal leaves the person short of. */
function ShortOf({ orgs, passkeyOnly }: { orgs: readonly SecondFactorRequirement[]; passkeyOnly: boolean }) {
	if (orgs.length === 0) return null;
	const names = orgs.map((o) => o.name).join(", ");
	return (
		<div className="space-y-1 rounded-md border border-border bg-surface-sunken px-3 py-2.5 text-ui-sm" data-slot="factor-short-of">
			<p className="font-medium text-text-primary">
				{passkeyOnly ? "This is your last passkey." : "This is your only second factor."}
			</p>
			<p className="text-text-secondary">
				{names} {passkeyOnly ? "accepts only passkeys and security keys, so you will be asked to add one" : "requires one, so you will be asked to set one up"} the
				next time you open {orgs.length === 1 ? "it" : "them"}.
			</p>
		</div>
	);
}

/** The props of {@link RegenerateCodesConfirm}. */
export interface RegenerateCodesConfirmProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	/** The unused codes the person holds now, for the sentence. */
	codesLeft: number;
	/** The new set, to show once. */
	onRegenerated: (codes: string[]) => void;
}

/** "Regenerate recovery codes?", with a code from the app. */
export function RegenerateCodesConfirm({ open, onOpenChange, codesLeft, onRegenerated }: RegenerateCodesConfirmProps) {
	const { form, code, ready } = useCodeForm(open);
	const [locked, setLocked] = useState(false);
	const regenerate = useActionMutation(regenerateRecoveryCodes, {
		outcome: { on: "screen" },
		invalidates: [],
		onRefusal: fieldRefusal(form, setLocked),
		onSuccess: (answer) => onRegenerated(answer.recoveryCodes),
	});
	return (
		<ConfirmAction<SecondFactorCodeInput>
			open={open}
			onOpenChange={onOpenChange}
			title="Regenerate recovery codes?"
			description={`Your ${unusedCodesPhrase(codesLeft, false)} stop working now, including any you have written down. You will see 10 new codes once.`}
			confirmLabel="Regenerate codes"
			pendingLabel="Regenerating…"
			severity={{ level: "confirm" }}
			gate={
				<ConfirmCodeField
					form={form}
					label="Code from your authenticator app"
					hint="A recovery code is not accepted here."
					locked={locked}
				/>
			}
			gateLabel="Confirm with a code"
			blocked={!ready || locked}
			mutation={regenerate}
			variables={open ? { code } : null}
		/>
	);
}

/** The props of {@link RemoveAppConfirm}. */
export interface RemoveAppConfirmProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	/** Whether the app's set-up was confirmed: an unconfirmed one is removed without a code. */
	verified: boolean;
	/** The unused recovery codes that stop working with it. */
	codesLeft: number;
	/** The organizations removing it leaves the person short of (they hold no passkey). */
	shortOf: readonly SecondFactorRequirement[];
	/** Removed. */
	onRemoved: () => void;
}

/** "Remove the authenticator app?", with a code from the app or a recovery code. */
export function RemoveAppConfirm({ open, onOpenChange, verified, codesLeft, shortOf, onRemoved }: RemoveAppConfirmProps) {
	const { form, code, ready } = useCodeForm(open);
	const [locked, setLocked] = useState(false);
	const remove = useActionMutation(removeTotpFactor, {
		invalidates: [],
		outcome: { on: "screen" },
		onRefusal: fieldRefusal(form, setLocked),
		onSuccess: () => onRemoved(),
	});
	return (
		<ConfirmAction<SecondFactorCodeInput>
			open={open}
			onOpenChange={onOpenChange}
			title="Remove the authenticator app?"
			description={
				verified
					? `Its codes and your ${unusedCodesPhrase(codesLeft, true)} stop working. To use an app again you set it up from the start.`
					: "Its set-up was never finished, so it does not count yet. To use an app you set it up from the start."
			}
			confirmLabel="Remove app"
			pendingLabel="Removing…"
			severity={{ level: "confirm" }}
			gate={
				<div className="space-y-3">
					<ShortOf orgs={shortOf} passkeyOnly={false} />
					{verified ? (
						<ConfirmCodeField form={form} label="Code from the app, or a recovery code" locked={locked} />
					) : null}
				</div>
			}
			gateLabel="Before you remove it"
			blocked={verified && (!ready || locked)}
			mutation={remove}
			variables={open ? { code: verified ? code : "" } : null}
		/>
	);
}

/** The props of {@link RemovePasskeyConfirm}. */
export interface RemovePasskeyConfirmProps {
	/** The passkey being removed, or null while the dialog is closed. */
	passkey: { id: string; name: string } | null;
	onOpenChange: (open: boolean) => void;
	/** Whether it is the last passkey the person holds. */
	last: boolean;
	/** Whether the person holds a confirmed app too (then removing the last passkey is not their last factor). */
	app: boolean;
	/** The organizations the person belongs to that require a second factor. */
	requirements: readonly SecondFactorRequirement[];
	/** Removed. */
	onRemoved: () => void;
	/** The module asks for a proof first; the caller asks for it and then repeats the removal. */
	onNeedsProof: (passkey: { id: string; name: string }) => void;
}

/** "Remove passkey “<name>”?" */
export function RemovePasskeyConfirm({
	passkey,
	onOpenChange,
	last,
	app,
	requirements,
	onRemoved,
	onNeedsProof,
}: RemovePasskeyConfirmProps) {
	// A failure belongs to the passkey it was raised for, so reopening the dialog on another starts clean.
	const [failed, setFailed] = useState<{ id: string; message: string } | null>(null);
	const failure = failed !== null && failed.id === passkey?.id ? failed.message : null;
	// Removing the last passkey leaves short every org that counts only passkeys, and — without an
	// app — every org that requires any second factor.
	const shortOf = last ? requirements.filter((r) => r.passkeyOnly || !app) : [];
	const passkeyOnly = shortOf.length > 0 && shortOf.every((r) => r.passkeyOnly) && app;

	/** Deletes the passkey; a refusal for want of a proof hands over to the caller. */
	const remove = async (): Promise<boolean> => {
		if (!passkey) return false;
		setFailed(null);
		const { error } = await authClient.passkey.deletePasskey({ id: passkey.id });
		if (!error) {
			onRemoved();
			return true;
		}
		if (error.code === SECOND_FACTOR_REQUIRED) {
			onOpenChange(false);
			onNeedsProof(passkey);
			return true;
		}
		setFailed({ id: passkey.id, message: error.message ?? PASSKEY_CANCELLED });
		return false;
	};

	return (
		<ConfirmAction
			open={passkey !== null}
			onOpenChange={onOpenChange}
			title={`Remove passkey “${passkey?.name ?? ""}”?`}
			description="You will no longer be able to sign in or confirm it is you with this key. Also remove it from the device or password manager that holds it."
			confirmLabel="Remove passkey"
			pendingLabel="Removing…"
			severity={{ level: "confirm" }}
			gate={
				shortOf.length > 0 || failure ? (
					<div className="space-y-2">
						<ShortOf orgs={shortOf} passkeyOnly={passkeyOnly} />
						{failure ? (
							<p role="alert" className="text-ui-sm text-text-primary">
								{failure}
							</p>
						) : null}
					</div>
				) : undefined
			}
			gateLabel="Before you remove it"
			run={remove}
		/>
	);
}
