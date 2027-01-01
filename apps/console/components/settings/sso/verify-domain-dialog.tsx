"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// VERIFY DOMAIN, in its own modal (org settings design 2026-12-31, Δ1). A provider in "Pending domain"
// carries a Verify domain button in its table row; it opens this: the DNS TXT record to publish, and
// Verify domain. Sign-in through the provider stays off until the record is found.
//
// SHOWING THE RECORD DOES NOT REPLACE IT (R6 E-19). `requestSsoDomainVerification` calls
// `@better-auth/sso`'s `/sso/request-domain-verification`, which answers with the provider's ACTIVE
// token when one exists and mints a new one only when there is none or it has expired (seven days after
// it was issued). So opening this again — after a reload, from another admin's browser — shows the
// record already published, and the modal says so.
//
// The commonest answer to Verify is a refusal — the TXT record is not visible yet — and it is the one
// sentence the admin needs, so it is written in the problem tone directly above the button it answers,
// never a toast behind the modal. A failure that is not the person's (the server broke) is the region's
// notice with Retry. Both writes are the same server actions the page always used, gated on
// `member:manage_members` on the server; this modal is only ever opened for a viewer who holds it.

import { Button } from "@repo/ui/button";
import { CopyButton } from "@repo/ui/copy-button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@repo/ui/dialog";
import { Notice } from "@repo/ui/notice";
import { Skeleton } from "@repo/ui/skeleton";
import { useTranslations } from "next-intl";
import { useEffect, useRef, useState } from "react";
import {
	requestSsoDomainVerification,
	type SsoDomainToken,
	type SsoProviderRow,
	verifySsoDomain,
} from "@/app/server/actions/sso";
import { RegionNotice, useRegionNotice } from "@/lib/actions/region-notice";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import { ssoReadKeys } from "@/lib/query/use-sso-query";

/** The props of {@link VerifyDomainDialog}. */
export interface VerifyDomainDialogProps {
	/** The pending provider whose domain is being verified; null while the modal is closed. */
	provider: SsoProviderRow | null;
	/** Closes the modal. */
	onClose: () => void;
}

/** The Verify domain modal for one pending provider. */
export function VerifyDomainDialog({ provider, onClose }: VerifyDomainDialogProps) {
	// Whether a verification is in flight: its answer belongs to this modal, so it cannot be closed.
	const [busy, setBusy] = useState(false);

	/** Closes, unless a verification is in flight. */
	const handleOpenChange = (open: boolean) => {
		if (!open && !busy) onClose();
	};

	return (
		<Dialog open={provider !== null} onOpenChange={handleOpenChange}>
			<DialogContent data-slot="sso-verify-domain">
				{provider ? (
					// Keyed on the provider, so each opening starts with nothing read and reads the record once;
					// the next opening shows whatever the server holds then (the same record while it is valid).
					<VerifyDomainBody key={provider.id} provider={provider} onClose={onClose} onBusyChange={setBusy} />
				) : null}
			</DialogContent>
		</Dialog>
	);
}

/** The modal's content for one opening: reads the record on mount, then verifies on request. */
function VerifyDomainBody({
	provider,
	onClose,
	onBusyChange,
}: {
	provider: SsoProviderRow;
	onClose: () => void;
	onBusyChange: (busy: boolean) => void;
}) {
	const t = useTranslations("access.sso.verify");
	const [record, setRecord] = useState<SsoDomainToken | null>(null);
	const [refusal, setRefusal] = useState<string | null>(null);
	const recordRegion = useRegionNotice();
	const verifyRegion = useRegionNotice();

	const reading = useActionMutation(requestSsoDomainVerification, {
		invalidates: [],
		// The record renders in the modal.
		outcome: { on: "screen" },
		onSuccess: (token) => setRecord(token),
		onRefusal: (error) => setRefusal(error.message),
		region: recordRegion,
	});
	const verifying = useActionMutation(verifySsoDomain, {
		invalidates: ssoReadKeys(),
		// The modal closes onto the row, which now reads "Connected".
		outcome: { on: "screen" },
		onRefusal: (error) => setRefusal(error.message),
		region: verifyRegion,
		onSuccess: () => onClose(),
	});

	// The read, taken once on mount: `reading` changes identity with its pending state, and an effect
	// keyed on it would read the record again each time.
	const read = useRef(reading.mutate);
	const rowId = provider.id;
	useEffect(() => {
		read.current({ id: rowId });
	}, [rowId]);

	const pending = verifying.isPending;
	useEffect(() => {
		onBusyChange(pending);
	}, [pending, onBusyChange]);

	return (
		<>
			<DialogHeader>
				<DialogTitle>{t("title", { domain: provider.domain })}</DialogTitle>
				<DialogDescription>{t("description", { provider: provider.providerId })}</DialogDescription>
			</DialogHeader>

			<div className="grid min-w-0 gap-3">
				{record ? (
					<>
						<RecordField label={t("record")} value={record.record} copyLabel={t("copyRecord")} />
						<RecordField label={t("value")} value={record.token} copyLabel={t("copyValue")} />
						<p className="text-ui-sm text-text-secondary">{t("sameRecord")}</p>
					</>
				) : reading.isPending ? (
					<div className="grid gap-3" aria-busy="true" aria-label={t("loadingRecord")}>
						<RecordSkeleton label={t("record")} />
						<RecordSkeleton label={t("value")} />
					</div>
				) : null}
				<RegionNotice handle={recordRegion} />
			</div>

			<DialogFooter className="flex-col gap-3 sm:flex-col">
				{refusal ? (
					// The server's own sentence, beside the button it answers.
					<Notice tone="problem" raised>
						{refusal}
					</Notice>
				) : null}
				<RegionNotice handle={verifyRegion} />
				<div className="flex justify-end gap-2">
					<Button type="button" variant="outline" disabled={pending} onClick={onClose}>
						{t("cancel")}
					</Button>
					<Button
						type="button"
						pending={pending}
						disabled={record === null}
						onClick={() => {
							setRefusal(null);
							verifyRegion.clear();
							verifying.submit({ id: provider.id });
						}}
					>
						{pending ? t("verifying") : t("verify")}
					</Button>
				</div>
			</DialogFooter>
		</>
	);
}

/** One value of the record: its label, the value in mono on the sunken surface, and Copy. */
function RecordField({ label, value, copyLabel }: { label: string; value: string; copyLabel: string }) {
	return (
		<div className="grid gap-1.5">
			<p className="text-ui-sm font-medium text-text-primary">{label}</p>
			<div className="flex min-w-0 items-center gap-2 rounded-md border border-border bg-surface-sunken py-1.5 pr-1.5 pl-2.5">
				<code className="min-w-0 flex-1 break-all font-mono text-ui-sm text-text-primary">{value}</code>
				<CopyButton text={value} label={copyLabel} className="shrink-0" />
			</div>
		</div>
	);
}

/** A record value still being read: its label as text, a bar where the value goes. */
function RecordSkeleton({ label }: { label: string }) {
	return (
		<div className="grid gap-1.5">
			<p className="text-ui-sm font-medium text-text-primary">{label}</p>
			<Skeleton className="h-9 w-full" />
		</div>
	);
}
