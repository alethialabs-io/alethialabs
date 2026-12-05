"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// ADD A PASSKEY OR SECURITY KEY (EDN-E9-UI, #8656): name it, then the browser asks.
//
// The name is filled from this browser and device so the list can tell keys apart. Continue calls
// the passkey plugin (`authClient.passkey.addPasskey`), and while the browser's own prompt is open
// the step shows the mark loader — the wait is the browser's, so its length is unknown. A closed or
// timed-out prompt, and a browser with no WebAuthn, each say so in place. The session-policy module
// refuses the registration with SECOND_FACTOR_REQUIRED when the person already holds a factor and
// this session has not proved one; the caller then asks for a proof first and comes back here.
//
// A registered passkey also counts as this session's proof (Q10, ee/src/session-policy/plugin.ts), so
// the step-up enrolment continues as soon as it is added.

import { zodResolver } from "@hookform/resolvers/zod";
import { MarkLoader } from "@repo/brand/loader";
import { Button } from "@repo/ui/button";
import { Form, FormControl, FormDescription, FormField, FormItem, FormLabel, FormMessage } from "@repo/ui/form";
import { Input } from "@repo/ui/input";
import { useHydrated } from "@repo/ui/use-hydrated";
import { useEffect, useState } from "react";
import { useForm } from "react-hook-form";
import { z } from "zod";
import { authClient } from "@/lib/auth/client";
import {
	defaultPasskeyName,
	PASSKEY_ALREADY_ADDED,
	PASSKEY_NOT_ADDED,
	PASSKEY_UNSUPPORTED,
	passkeyFailureOf,
	passkeysSupported,
} from "./security-copy";

/** A passkey's name: something to tell it apart by. */
export const passkeyNameSchema = z.object({
	name: z.string().trim().min(1, "Give it a name.").max(64, "Use 64 characters or fewer."),
});

/** What the name form holds. */
export type PasskeyNameInput = z.input<typeof passkeyNameSchema>;

/** The props of {@link AddPasskey}. */
export interface AddPasskeyProps {
	/** The passkey was added. */
	onAdded: () => void;
	/** The module refused because this session must prove a factor first. */
	onNeedsProof: () => void;
	/** Cancel; omitted where there is nothing to go back to. */
	onCancel?: () => void;
	/** What the continue button says. */
	submitLabel?: string;
}

/** The name field, Continue, and what the browser's prompt came to. */
export function AddPasskey({ onAdded, onNeedsProof, onCancel, submitLabel = "Continue" }: AddPasskeyProps) {
	const form = useForm<PasskeyNameInput>({
		resolver: zodResolver(passkeyNameSchema),
		defaultValues: { name: "" },
	});
	const [waiting, setWaiting] = useState(false);
	const [attemptFailure, setFailure] = useState<string | null>(null);
	// What the browser is, read only once hydrated: the step-up screen renders on the server first,
	// where there is no browser to ask, and the first client render must match it.
	const hydrated = useHydrated();
	const unsupported = hydrated && !passkeysSupported();
	const failure = unsupported ? PASSKEY_UNSUPPORTED : attemptFailure;

	useEffect(() => {
		if (!form.getValues("name")) form.setValue("name", defaultPasskeyName(navigator.userAgent));
	}, [form]);

	/** Registers a passkey under `name`; the browser's prompt does the rest. */
	const add = async ({ name }: PasskeyNameInput) => {
		if (waiting) return;
		if (!passkeysSupported()) return;
		setWaiting(true);
		setFailure(null);
		try {
			const { error } = await authClient.passkey.addPasskey({ name: name.trim() });
			if (!error) {
				onAdded();
				return;
			}
			const kind = passkeyFailureOf(error);
			if (kind === "second-factor-required") {
				onNeedsProof();
				return;
			}
			setFailure(
				kind === "already-added"
					? PASSKEY_ALREADY_ADDED
					: kind === "unsupported"
						? PASSKEY_UNSUPPORTED
						: kind === "cancelled"
							? PASSKEY_NOT_ADDED
							: (error.message ?? PASSKEY_NOT_ADDED),
			);
		} catch {
			setFailure(PASSKEY_NOT_ADDED);
		} finally {
			setWaiting(false);
		}
	};

	return (
		<Form {...form}>
			<form onSubmit={form.handleSubmit(add)} className="space-y-4" data-slot="add-passkey">
				<p className="text-ui-md text-text-secondary">
					Your browser will ask you to use your fingerprint, face, screen lock, or to touch your security key.
				</p>
				<FormField
					control={form.control}
					name="name"
					render={({ field }) => (
						<FormItem>
							<FormLabel>Name</FormLabel>
							<FormControl>
								<Input {...field} className="h-10" disabled={waiting} maxLength={64} />
							</FormControl>
							<FormDescription>So you can tell your keys apart later. Filled from this browser and device.</FormDescription>
							<FormMessage />
						</FormItem>
					)}
				/>
				{waiting ? (
					<div className="flex items-center gap-2 text-ui-md text-text-secondary">
						<MarkLoader size="inline" label="Waiting for your browser" />
						<span aria-hidden="true">Follow the prompt from your browser…</span>
					</div>
				) : null}
				{failure ? (
					<p role="alert" className="text-ui-md text-text-primary">
						{failure}
					</p>
				) : null}
				<div className="flex justify-end gap-2">
					{onCancel ? (
						<Button type="button" variant="outline" onClick={onCancel} disabled={waiting}>
							Cancel
						</Button>
					) : null}
					<Button type="submit" disabled={waiting || unsupported}>
						{failure && !unsupported ? "Try again" : submitLabel}
					</Button>
				</div>
			</form>
		</Form>
	);
}
