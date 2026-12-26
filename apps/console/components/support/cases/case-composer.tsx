"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { zodResolver } from "@hookform/resolvers/zod";
import { Button } from "@repo/ui/button";
import { Textarea } from "@repo/ui/textarea";
import { SendHorizontal } from "lucide-react";
import { useTranslations } from "next-intl";
import { useEffect } from "react";
import { useForm, useWatch } from "react-hook-form";
import { z } from "zod";
import { postCaseMessage } from "@/app/server/actions/support";
import { FormRootError } from "@/components/forms/form-root-error";
import { FieldMessage } from "@/components/support/field-message";
import { useFieldErrorText } from "@/components/support/use-field-error-text";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import type { CaseWithThread, PublicMessage } from "@/lib/queries/support";
import { randomUuid } from "@/lib/random-id";
import { postMessageSchema } from "@/lib/validations/support";
import { readCaseDraft, writeCaseDraft } from "./case-draft";
import { caseKey, supportCaseKeys } from "./case-queries";

/**
 * The id prefix of the reply this composer patches into the case read before the server answers.
 * `CaseThread` reads it to recognise the viewer's own send, which scrolls into view wherever they
 * had scrolled to — so it is one constant, not two copies of a string.
 */
export const OPTIMISTIC_ID_PREFIX = "optimistic-";

/** The composer's one field, validated by the same rule the server applies. */
const replyForm = postMessageSchema.pick({ body: true });

type ReplyForm = z.input<typeof replyForm>;

/** True when `value` is a cached case read (what the optimistic patch may append to). */
function isCaseRead(value: unknown): value is CaseWithThread {
	return typeof value === "object" && value !== null && "messages" in value && Array.isArray(value.messages);
}

/**
 * The reply composer for an OPEN, PENDING or RESOLVED case (a closed case shows a closed notice
 * instead — `CaseDetail`). A react-hook-form form over the server's own rule, through the mutation
 * contract: the reply appears in the thread at once (an optimistic patch of the case read, rolled
 * back if the action fails), Send is disabled while it is in flight (the double-submit guard), a
 * validation refusal lands under the field rather than in a toast, and on settle every key that
 * shows the case is invalidated — the thread, the "My cases" buckets and the bell.
 *
 * What is typed is kept as the case's draft (`case-draft.ts`) until it is sent, so a case closed
 * while the reply is being written — which swaps this composer for the closed notice — does not take
 * the text with it: reopening the case brings the composer back with the reply in it (G-26).
 */
export function CaseComposer({ caseId }: { caseId: string }) {
	const t = useTranslations("support.composer");
	const fieldError = useFieldErrorText();
	const form = useForm<ReplyForm>({
		resolver: zodResolver(replyForm),
		defaultValues: { body: "" },
	});
	const {
		register,
		handleSubmit,
		reset,
		formState: { errors },
	} = form;

	const send = useActionMutation(postCaseMessage, {
		outcome: { on: "screen" },
		invalidates: supportCaseKeys(),
		optimistic: [
			{
				key: caseKey(caseId),
				update: (current, variables) => {
					if (!isCaseRead(current)) return current;
					const optimistic: PublicMessage = {
						id: `${OPTIMISTIC_ID_PREFIX}${randomUuid()}`,
						case_id: caseId,
						author_type: "customer",
						author_id: null,
						author_name: null,
						body: variables.body,
						created_at: new Date(),
					};
					return { ...current, messages: [...current.messages, optimistic] };
				},
			},
		],
		// A message about the request as a whole is said under the box, the only field there is; one
		// about any other key (the case it was sent to) is the form's root error, above the row.
		form: { instance: form, fields: ["body"], keys: { _form: "body" } },
		onSuccess: () => reset({ body: "" }),
	});

	const onSubmit = handleSubmit((values) => {
		if (send.isPending) return;
		send.mutate({ caseId, body: values.body.trim() });
	});

	// The kept draft is read after mount (storage is the browser's, so the server's HTML has the
	// empty box), and every change is written back; the send's `reset` clears it.
	useEffect(() => {
		const draft = readCaseDraft(caseId);
		if (draft !== "") form.reset({ body: draft }, { keepDefaultValues: true });
		const subscription = form.watch((values) => writeCaseDraft(caseId, values.body ?? ""));
		return () => subscription.unsubscribe();
	}, [caseId, form]);

	const body = useWatch({ control: form.control, name: "body" });
	const messageId = `case-reply-message-${caseId}`;

	return (
		<form className="space-y-1" onSubmit={onSubmit} noValidate>
			<Textarea
				aria-label={t("label")}
				aria-invalid={errors.body ? true : undefined}
				aria-describedby={messageId}
				placeholder={t("placeholder")}
				className="min-h-24 resize-y"
				onKeyDown={(e) => {
					if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
						e.preventDefault();
						void onSubmit();
					}
				}}
				{...register("body")}
			/>
			<FormRootError form={form} />
			<div className="flex items-start justify-between gap-4">
				<FieldMessage id={messageId} message={fieldError(errors.body?.message)} />
				<Button
					type="submit"
					size="sm"
					className="shrink-0"
					disabled={body.trim().length === 0}
					pending={send.isPending}
				>
					<SendHorizontal className="size-4" />
					{send.isPending ? t("sending") : t("send")}
				</Button>
			</div>
		</form>
	);
}
