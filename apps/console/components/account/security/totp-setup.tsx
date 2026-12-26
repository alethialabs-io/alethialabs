"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// SET UP AN AUTHENTICATOR APP, 1 of 2 (EDN-E9-UI, #8656): scan, then confirm a code.
//
// Opening it starts the set-up once (`startTotpEnrolment`), which answers the seed and its
// `otpauth://` URI. The QR is drawn here from the URI (no image request) and the seed is shown
// grouped in fours for typing by hand; both live only in this component's state and go when it
// unmounts. Closing it leaves an unconfirmed app, which counts for nothing and is replaced by the
// next start. Confirming (`confirmTotpEnrolment`) answers the first ten recovery codes, which the
// caller shows once (./recovery-codes.tsx).
//
// The module's refusals, in its words: INVALID_CODE and FACTOR_LOCKED under the field,
// NO_PENDING_ENROLMENT with "Start again", FACTOR_ALREADY_SET_UP as the step's message, and
// SECOND_FACTOR_REQUIRED handed to the caller, which asks the person to prove a factor first.

import { zodResolver } from "@hookform/resolvers/zod";
import { Button } from "@repo/ui/button";
import { copyText } from "@repo/ui/copy-text";
import { Form, FormControl, FormField, FormItem, FormLabel, FormMessage } from "@repo/ui/form";
import { Input } from "@repo/ui/input";
import { Skeleton } from "@repo/ui/skeleton";
import { useEffect, useRef, useState } from "react";
import { useForm } from "react-hook-form";
import { encode } from "uqr";
import { confirmTotpEnrolment, startTotpEnrolment, type TotpEnrolment } from "@/app/server/actions/second-factor";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import { type SecondFactorCodeInput, secondFactorCodeSchema } from "@/lib/validations/sign-in-policy";
import {
	FACTOR_LOCKED,
	groupedSecret,
	INVALID_CODE,
	NO_PENDING_ENROLMENT,
	SECOND_FACTOR_REQUIRED,
} from "./security-copy";

/** The dark modules of a QR matrix as one SVG path, one unit square per module. */
export function qrModulesPath(matrix: readonly (readonly boolean[])[]): string {
	const parts: string[] = [];
	matrix.forEach((row, y) => {
		row.forEach((dark, x) => {
			if (dark) parts.push(`M${x} ${y}h1v1h-1z`);
		});
	});
	return parts.join("");
}

/** The QR code of `value`, drawn as SVG in the current text colour on the page's background. */
function QrCode({ value }: { value: string }) {
	const { data, size } = encode(value, { ecc: "M", border: 2 });
	return (
		<svg
			viewBox={`0 0 ${size} ${size}`}
			role="img"
			aria-label="QR code to scan with your authenticator app"
			className="size-40 rounded-md bg-white p-1 text-black"
			shapeRendering="crispEdges"
		>
			<path d={qrModulesPath(data)} fill="currentColor" />
		</svg>
	);
}

/** The props of {@link TotpSetup}. */
export interface TotpSetupProps {
	/** The signed-in address, as the app lists the account. */
	email: string;
	/** Confirmed: the first recovery codes, to show once. */
	onConfirmed: (codes: string[]) => void;
	/** The module refused because this session must prove a factor first. */
	onNeedsProof: () => void;
	/** Cancel. */
	onCancel: () => void;
}

/** Scan the code (or type the key), then confirm the six digits the app shows. */
export function TotpSetup({ email, onConfirmed, onNeedsProof, onCancel }: TotpSetupProps) {
	const [enrolment, setEnrolment] = useState<TotpEnrolment | null>(null);
	const [setupError, setSetupError] = useState<{ message: string; restart: boolean } | null>(null);
	const [locked, setLocked] = useState<string | null>(null);
	const [keyCopied, setKeyCopied] = useState(false);
	const [wrongCode, setWrongCode] = useState(false);
	const started = useRef(false);

	const start = useActionMutation(startTotpEnrolment, {
		outcome: { on: "screen" },
		invalidates: [],
		onRefusal: (error) => {
			if (error.code === SECOND_FACTOR_REQUIRED) {
				onNeedsProof();
				return;
			}
			setSetupError({ message: error.message, restart: false });
		},
		onSuccess: (answer) => {
			setSetupError(null);
			setEnrolment(answer);
		},
	});

	const form = useForm<SecondFactorCodeInput>({
		resolver: zodResolver(secondFactorCodeSchema),
		defaultValues: { code: "" },
	});
	const confirm = useActionMutation(confirmTotpEnrolment, {
		outcome: { on: "screen" },
		invalidates: [],
		onRefusal: (error) => {
			if (error.code === NO_PENDING_ENROLMENT) {
				setEnrolment(null);
				setSetupError({ message: error.message, restart: true });
				return;
			}
			if (error.code === FACTOR_LOCKED) setLocked(error.message);
			setWrongCode(error.code === INVALID_CODE);
			form.setError("code", { type: "server", message: error.message });
		},
		onSuccess: (answer) => onConfirmed(answer.recoveryCodes),
	});

	// Started once per opening of the step; React's dev double effect must not start it twice.
	useEffect(() => {
		if (started.current) return;
		started.current = true;
		start.submit({});
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, []);

	return (
		<div className="space-y-5" data-slot="totp-setup">
			<p className="text-ui-md text-text-secondary">
				Any app that shows six-digit codes works: 1Password, Google Authenticator, Microsoft Authenticator, Authy.
			</p>

			{setupError ? (
				<div className="space-y-3" role="alert">
					<p className="text-ui-md text-text-primary">{setupError.message}</p>
					{setupError.restart ? (
						<Button
							type="button"
							variant="outline"
							size="sm"
							pending={start.isPending}
							onClick={() => {
								form.reset({ code: "" });
								setLocked(null);
								start.submit({});
							}}
						>
							Start again
						</Button>
					) : null}
				</div>
			) : null}

			{!setupError ? (
				<section aria-label="Scan this code with the app" className="space-y-3">
					<p className="text-ui-md font-medium text-text-primary">1. Scan this code with the app</p>
					<div className="flex flex-col gap-4 sm:flex-row sm:items-start">
						{enrolment ? <QrCode value={enrolment.otpauthUri} /> : <Skeleton className="size-40" />}
						<div className="min-w-0 space-y-2">
							<p className="text-ui-sm text-text-secondary">Cannot scan? Type this key into the app.</p>
							{enrolment ? (
								<p className="break-all font-mono text-ui-md text-text-primary" data-ph-mask>
									{groupedSecret(enrolment.secret)}
								</p>
							) : (
								<Skeleton className="h-5 w-56" />
							)}
							<Button
								type="button"
								variant="outline"
								size="sm"
								disabled={!enrolment}
								onClick={async () => {
									if (enrolment) setKeyCopied(await copyText(enrolment.secret));
								}}
							>
								{keyCopied ? "Copied" : "Copy key"}
							</Button>
							<p className="text-ui-sm text-text-tertiary">
								Issuer Alethia, account <span className="font-mono">{email}</span>. Shown only while you set up.
								Closing this screen starts over.
							</p>
						</div>
					</div>
				</section>
			) : null}

			<Form {...form}>
				<form onSubmit={form.handleSubmit((values) => confirm.submit(values))} className="space-y-3">
					<FormField
						control={form.control}
						name="code"
						render={({ field }) => (
							<FormItem>
								<FormLabel>2. Enter the six-digit code the app shows</FormLabel>
								<FormControl>
									<Input
										{...field}
										inputMode="numeric"
										autoComplete="one-time-code"
										disabled={!enrolment || locked !== null}
										className="h-10 max-w-48 font-mono"
										data-ph-mask
									/>
								</FormControl>
								<FormMessage />
							</FormItem>
						)}
					/>
					{wrongCode && form.formState.errors.code ? (
						<p className="text-ui-sm text-text-secondary">
							Codes change every 30 seconds. Check the time on your phone is set automatically.
						</p>
					) : null}
					<div className="flex justify-end gap-2">
						<Button type="button" variant="outline" onClick={onCancel}>
							Cancel
						</Button>
						<Button type="submit" pending={confirm.isPending} disabled={!enrolment || locked !== null}>
							{confirm.isPending ? "Confirming…" : "Confirm"}
						</Button>
					</div>
				</form>
			</Form>
		</div>
	);
}
