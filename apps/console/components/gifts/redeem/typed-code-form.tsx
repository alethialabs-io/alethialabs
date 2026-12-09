"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// "Enter your code" (#8003, gift-design SPEC §2.1): a gift or guest-pass code typed by hand, reached
// from Settings → Billing → "Redeem a code" or `/redeem`. It only checks the code's SHAPE and opens
// the link the code belongs to; that page reads the code and says whether it works.

import { useMemo } from "react";
import { zodResolver } from "@hookform/resolvers/zod";
import { useRouter } from "next/navigation";
import { useForm } from "react-hook-form";
import { z } from "zod";
import { Button } from "@repo/ui/button";
import { Form, FormControl, FormField, FormItem, FormLabel, FormMessage } from "@repo/ui/form";
import { Input } from "@repo/ui/input";
import { ConsentHeading } from "@/components/auth/consent/consent-heading";
import {
	useRedeemCopy,
} from "./redeem-copy";
import { linkPath } from "./redeem-model";

/** A typed code as the server reads it: upper case, spaces and hyphens dropped. */
function compactCode(raw: string): string {
	return raw.toUpperCase().replace(/[\s-]/g, "");
}

/** The shape of a code: its kind's prefix, then 20 letters and numbers. */
const CODE_SHAPE = /^(GIFT|PASS)[0-9A-Z]{20}$/;

/** The kind and the readable form (`GIFT-XXXXX-…`) of a typed code, or null when it has the wrong shape. */
export function readTypedCode(raw: string): { kind: "gift" | "pass"; code: string } | null {
	const compact = compactCode(raw);
	const match = CODE_SHAPE.exec(compact);
	if (!match) return null;
	const prefix = match[1] === "GIFT" ? "GIFT" : "PASS";
	const groups = compact.slice(prefix.length).match(/.{5}/g) ?? [];
	return { kind: prefix === "GIFT" ? "gift" : "pass", code: [prefix, ...groups].join("-") };
}

/** The typed-code form's schema, refusing with `wrongShape` in the interface language. */
function typedCodeSchema(wrongShape: string) {
	return z.object({
		code: z
			.string()
			.trim()
			.min(1, wrongShape)
			.max(64, wrongShape)
			.refine((v) => readTypedCode(v) !== null, wrongShape),
	});
}

type TypedCodeValues = z.infer<ReturnType<typeof typedCodeSchema>>;

/** The typed-code form. */
export function TypedCodeForm() {
	const copy = useRedeemCopy();
	const router = useRouter();
	const schema = useMemo(() => typedCodeSchema(copy.TYPED.wrongShape), [copy]);
	const form = useForm<TypedCodeValues>({ resolver: zodResolver(schema), defaultValues: { code: "" } });

	/** Opens the link the code belongs to. */
	const submit = form.handleSubmit((values) => {
		const typed = readTypedCode(values.code);
		if (typed) router.push(linkPath(typed.kind, typed.code));
	});

	return (
		<Form {...form}>
			<form noValidate onSubmit={(e) => void submit(e)} className="space-y-6" aria-labelledby="redeem-typed-title">
				<ConsentHeading eyebrow={copy.EYEBROW.redeem} title={copy.TYPED.title} id="redeem-typed-title">
					{copy.TYPED.lede}
				</ConsentHeading>
				<FormField
					control={form.control}
					name="code"
					render={({ field }) => (
						<FormItem>
							<FormLabel>{copy.TYPED.label}</FormLabel>
							<FormControl>
								<Input
									{...field}
									className="font-mono"
									placeholder={copy.TYPED.placeholder}
									autoComplete="off"
									autoCapitalize="characters"
									spellCheck={false}
								/>
							</FormControl>
							<FormMessage />
						</FormItem>
					)}
				/>
				<Button type="submit" size="lg" className="h-12 w-full" pending={form.formState.isSubmitting}>
					{copy.TYPED.submit}
				</Button>
			</form>
		</Form>
	);
}
