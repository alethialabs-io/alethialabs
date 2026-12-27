"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// "Request a cloud" (redesign 2026-12-26): a view of the Connectors page's window, reached from the
// picker's last line or from a search for a cloud Alethia does not connect yet. It goes through the
// existing vendor-feedback path — `requestCloud`, beside `submitFeedback`, emailed to the team inbox
// and stored nowhere — so it is offered only on the hosted service, where that inbox exists.

import { zodResolver } from "@hookform/resolvers/zod";
import { Button } from "@repo/ui/button";
import { Form, FormControl, FormField, FormItem, FormLabel, FormMessage } from "@repo/ui/form";
import { Textarea } from "@repo/ui/textarea";
import { cn } from "@repo/ui/utils";
import { useTranslations } from "next-intl";
import { useForm } from "react-hook-form";
import { requestCloud } from "@/app/server/actions/feedback";
import {
	ConnectDialogBody,
	ConnectDialogFooter,
	ConnectDialogHeader,
} from "@/components/connectors/connect-dialog-parts";
import { FormRootError } from "@/components/forms/form-root-error";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import {
	type CloudRequestInput,
	cloudRequestSchema,
	REQUESTABLE_CLOUD_NAMES,
	REQUESTABLE_CLOUDS,
	type RequestableCloud,
} from "@/lib/validations/feedback";

/** The requestable cloud a free-text search names, if any ("ovh", "civo", "digital ocean", "scaleway"). */
export function requestableCloudFor(search: string): RequestableCloud | null {
	const term = search.trim().toLowerCase().replace(/\s+/g, "");
	if (term.length < 3) return null;
	return REQUESTABLE_CLOUDS.find((cloud) => cloud.startsWith(term) || REQUESTABLE_CLOUD_NAMES[cloud].toLowerCase().startsWith(term)) ?? null;
}

/** The request view: pick a cloud or say which, send, and close on success. */
export function RequestCloudView({
	initial,
	onBack,
	onClose,
}: {
	/** The cloud the person arrived asking for, preselected. */
	initial: RequestableCloud | null;
	onBack?: () => void;
	onClose: () => void;
}) {
	const t = useTranslations("connectors");
	const form = useForm<CloudRequestInput>({
		resolver: zodResolver(cloudRequestSchema),
		defaultValues: { cloud: initial, note: "" },
	});
	const send = useActionMutation(requestCloud, {
		invalidates: [],
		form: { instance: form, fields: ["cloud", "note"] },
		// The request goes to Alethia's inbox, which this page does not show.
		outcome: { on: "elsewhere", say: (_data, variables) => t("request.sent", { name: nameOf(variables.cloud) }) },
		onSuccess: onClose,
	});

	/** The name the confirmation says. */
	function nameOf(cloud: RequestableCloud | null): string {
		return cloud ? REQUESTABLE_CLOUD_NAMES[cloud] : t("request.another");
	}

	return (
		<Form {...form}>
			<form
				noValidate
				className="flex min-h-0 flex-1 flex-col"
				onSubmit={form.handleSubmit((values) => send.submit(values))}
			>
				<ConnectDialogHeader title={t("request.title")} description={t("request.description")} onBack={onBack} />
				<ConnectDialogBody className="space-y-5">
					<FormField
						control={form.control}
						name="cloud"
						render={({ field }) => (
							<FormItem>
								<FormLabel>{t("request.cloud")}</FormLabel>
								<div role="radiogroup" aria-label={t("request.cloud")} className="grid grid-cols-2 gap-2">
									{REQUESTABLE_CLOUDS.map((cloud) => {
										const checked = field.value === cloud;
										return (
											<button
												key={cloud}
												type="button"
												role="radio"
												aria-checked={checked}
												onClick={() => field.onChange(checked ? null : cloud)}
												className={cn(
													"h-9 rounded-sm border px-3 text-left text-ui-md transition-colors",
													checked
														? "border-foreground bg-muted text-text-primary"
														: "border-border text-text-secondary hover:border-border-strong",
												)}
											>
												{REQUESTABLE_CLOUD_NAMES[cloud]}
											</button>
										);
									})}
								</div>
								<FormMessage />
							</FormItem>
						)}
					/>
					<FormField
						control={form.control}
						name="note"
						render={({ field }) => (
							<FormItem>
								<FormLabel>{t("request.note")}</FormLabel>
								<FormControl>
									<Textarea {...field} rows={3} maxLength={500} />
								</FormControl>
								<FormMessage />
							</FormItem>
						)}
					/>
					<FormRootError form={form} />
				</ConnectDialogBody>
				<ConnectDialogFooter
					start={
						<Button type="button" variant="ghost" onClick={onClose}>
							{t("dialog.cancel")}
						</Button>
					}
				>
					<Button type="submit" pending={send.isPending}>
						{send.isPending ? t("request.sending") : t("request.send")}
					</Button>
				</ConnectDialogFooter>
			</form>
		</Form>
	);
}
