"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE SHOW-ONCE DIALOG (EDN-E7-UI, #8652; design boards 4 and 5): the only time a SCIM credential's
// secret exists in the browser. Modelled on the service tokens' TokenCreatedDialog (same title shape,
// same "I've copied it" footer, no extra close guard: losing it costs a rotation, not an outage, Q3).
//
// A DIALOG WITH SEVERAL COPY VALUES, ONE SECRET AMONG THEM (Q9). Each value is labelled as the
// connection's identity provider names it — Okta's "SCIM connector base URL" and "Bearer token",
// Entra's "Tenant URL", "Token endpoint", "Client identifier", "Client secret" — and only the secret
// carries the strong outline. A copy that does not happen says so and selects the value, as the
// runner token's CopyField does, because this value cannot be read again.
//
// The token lives in the caller's state only while this is open; closing drops it. Nothing logs it,
// and no MCP tool or CLI read ever carries it (the CLI's `connect`/`rotate` print it once to the
// person at the terminal, from the same action).

import { formatDate } from "@repo/format";
import { Button } from "@repo/ui/button";
import { COPY_FAILED_MESSAGE } from "@repo/ui/copy-button";
import { copyText } from "@repo/ui/copy-text";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@repo/ui/dialog";
import { cn } from "@repo/ui/utils";
import { CalendarClock, Check, Copy } from "lucide-react";
import { createTranslator, useLocale, useTranslations } from "next-intl";
import { useRef, useState } from "react";
import type { IssuedScimCredential } from "@/app/server/actions/scim";
import { dateLocaleFor, type Locale } from "@/i18n/locales";
import { ACCESS_MESSAGES } from "@/i18n/messages/access";

/** The secret dialog's translator for one interface language. */
function secretCopy(locale: Locale) {
	return createTranslator({ locale, messages: ACCESS_MESSAGES[locale], namespace: "access.scim.secret" });
}

/** One value the identity provider is given. */
interface SecretValue {
	label: string;
	/** What else it is called, after a dot. */
	aside?: string;
	value: string;
	/** The secret: the strong outline, and named for a screen reader. */
	secret?: boolean;
}

/** The values a credential's mode gives its identity provider, in the order the IdP asks for them. */
export function secretValues(issued: IssuedScimCredential, locale: Locale = "en"): SecretValue[] {
	const t = secretCopy(locale);
	const name = issued.name ?? t("yourIdp");
	switch (issued.authMode) {
		case "bearer":
			return [
				{ label: "SCIM connector base URL", aside: t("aside.entraTenant"), value: issued.endpoints.baseUrl },
				{ label: "Bearer token", aside: t("aside.shownOnce"), value: issued.token, secret: true },
				{ label: "Unique identifier field", aside: t("aside.asks", { name }), value: "userName" },
			];
		case "oauth":
			return [
				{ label: "Tenant URL", aside: t("aside.scimBase"), value: issued.endpoints.baseUrl },
				{ label: "Token endpoint", value: issued.endpoints.tokenUrl },
				{ label: "Client identifier", aside: t("aside.connectionId"), value: issued.connectionId },
				{ label: "Client secret", aside: t("aside.shownOnce"), value: issued.token, secret: true },
			];
		default:
			// A connection made before modes were stored: every value, named for both modes.
			return [
				{ label: "SCIM base URL", aside: t("aside.bothBase"), value: issued.endpoints.baseUrl },
				{ label: "Token endpoint", aside: t("aside.forOauth"), value: issued.endpoints.tokenUrl },
				{ label: "Client identifier", aside: t("aside.connectionId"), value: issued.connectionId },
				{ label: "Token", aside: t("aside.tokenBoth"), value: issued.token, secret: true },
			];
	}
}

/** The dialog's title and the sentence under it, for the credential's mode. */
export function secretHeading(issued: IssuedScimCredential, locale: Locale = "en"): { title: string; description: string } {
	const t = secretCopy(locale);
	const name = issued.name ?? t("yourIdp");
	switch (issued.authMode) {
		case "bearer":
			return {
				title: t("bearerTitle"),
				description: t("bearerDescription", { name }),
			};
		case "oauth":
			return {
				title: t("oauthTitle"),
				description: t("oauthDescription", { name }),
			};
		default:
			return {
				title: t("tokenTitle"),
				description: t("tokenDescription"),
			};
	}
}

/** One labelled value with its copy button. */
function ValueRow({ value }: { value: SecretValue }) {
	const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
	const node = useRef<HTMLElement>(null);
	const t = useTranslations("access.scim.secret");
	const copy = async () => {
		if (await copyText(value.value)) {
			setState("copied");
			setTimeout(() => setState("idle"), 2000);
			return;
		}
		// Select it, so it can be copied by hand: this value is never shown again.
		setState("failed");
		if (node.current) window.getSelection()?.selectAllChildren(node.current);
	};
	return (
		<div className="grid gap-1.5" data-slot="scim-secret-value">
			<span className="text-ui-sm font-medium text-text-primary">
				{value.label}
				{value.aside ? <span className="font-normal text-text-tertiary"> · {value.aside}</span> : null}
			</span>
			<div
				className={cn(
					"flex items-center gap-2 rounded-sm bg-surface-sunken px-2.5 py-2",
					value.secret ? "border border-ink" : "border border-border",
				)}
			>
				<code
					ref={node}
					aria-label={value.label}
					className="min-w-0 flex-1 select-all font-mono text-ui-sm text-text-primary [overflow-wrap:anywhere]"
				>
					{value.value}
				</code>
				<Button
					type="button"
					variant="ghost"
					size="sm"
					className="shrink-0"
					aria-label={state === "copied" ? t("copied", { label: value.label }) : t("copyLabel", { label: value.label })}
					onClick={() => void copy()}
				>
					{state === "copied" ? <Check aria-hidden /> : <Copy aria-hidden />}
					{state === "copied" ? t("copiedShort") : t("copy")}
				</Button>
			</div>
			{state === "failed" ? (
				<p role="status" className="text-ui-sm text-destructive">
					{COPY_FAILED_MESSAGE}
				</p>
			) : null}
		</div>
	);
}

/** The props of {@link ScimSecretDialog}. */
export interface ScimSecretDialogProps {
	/** The credential just issued, with its secret; null while the dialog is closed. */
	issued: IssuedScimCredential | null;
	onClose: () => void;
}

/** "Copy your bearer token" / "Copy your client secret". */
export function ScimSecretDialog({ issued, onClose }: ScimSecretDialogProps) {
	const t = useTranslations("access.scim.secret");
	const locale = useLocale();
	const heading = issued ? secretHeading(issued, locale) : null;
	return (
		<Dialog open={issued !== null} onOpenChange={(next) => (next ? undefined : onClose())}>
			<DialogContent className="sm:max-w-xl">
				<DialogHeader>
					<DialogTitle>{heading?.title ?? t("tokenTitle")}</DialogTitle>
					<DialogDescription>{heading?.description ?? ""}</DialogDescription>
				</DialogHeader>
				{issued ? (
					<div className="grid gap-4">
						{secretValues(issued, locale).map((value) => (
							<ValueRow key={value.label} value={value} />
						))}
						<div className="flex items-start gap-2.5 rounded-sm border border-border bg-surface-sunken px-3 py-2.5 text-ui-sm">
							<CalendarClock aria-hidden className="mt-0.5 size-3.5 shrink-0 text-text-secondary" />
							<div className="min-w-0">
								<p className="font-medium text-text-primary">
									{t(issued.authMode === "oauth" ? "secretExpires" : "tokenExpires", {
										date: formatDate(issued.expiresAt, "date", undefined, dateLocaleFor(locale)),
									})}
								</p>
								<p className="text-text-secondary">
									{t("ownersEmail")}
									{issued.authMode === "oauth" ? t("otherThree") : t("baseStays")}
								</p>
							</div>
						</div>
					</div>
				) : null}
				<DialogFooter>
					<Button size="sm" onClick={onClose}>
						{t("done")}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
