"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// TEST CONNECTION's answer (org settings design 2026-12-31, Δ1: Test connection moved into the
// provider row's menu). The test is a preflight run by the enterprise port — OIDC: the issuer's
// discovery document, fetched; SAML: the stored signing certificate and sign-on URL, read without any
// network call — and its answer is a list of checks, each with a detail. What the modal may claim
// follows what was checked (connection-verdict.ts): "reached" only for a fetched OIDC document, never
// for SAML, and never a bare "Passed". A row menu has nowhere to show a list, and a toast is the wrong place for
// a failed check (it times out on the one sentence the admin needs), so the checks open in a small
// modal where the admin is looking. The test changes nothing, so nothing is invalidated.

import { Button } from "@repo/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@repo/ui/dialog";
import { Skeleton } from "@repo/ui/skeleton";
import { StatusBadge } from "@repo/ui/status-badge";
import { CheckCircle2, XCircle } from "lucide-react";
import { useTranslations } from "next-intl";
import { useEffect, useRef, useState } from "react";
import { type SsoProviderRow, type SsoTestResult, testSsoProvider } from "@/app/server/actions/sso";
import { RegionNotice, useRegionNotice } from "@/lib/actions/region-notice";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import { checkDetail, connectionVerdict, isKnownCheck, verdictBadge } from "./connection-verdict";

/** The props of {@link TestConnectionDialog}. */
export interface TestConnectionDialogProps {
	/** The provider being tested; null while the modal is closed. */
	provider: SsoProviderRow | null;
	/** Closes the modal. */
	onClose: () => void;
}

/** Runs one provider's connection test as it opens, and shows each check. */
export function TestConnectionDialog({ provider, onClose }: TestConnectionDialogProps) {
	return (
		<Dialog open={provider !== null} onOpenChange={(open) => (open ? undefined : onClose())}>
			<DialogContent data-slot="sso-test-connection">
				{/* Keyed on the provider, so each opening starts empty and runs the test once. */}
				{provider ? <TestConnectionBody key={provider.id} provider={provider} onClose={onClose} /> : null}
			</DialogContent>
		</Dialog>
	);
}

/** The modal's content for one opening: runs the test on mount and lists the checks. */
function TestConnectionBody({ provider, onClose }: { provider: SsoProviderRow; onClose: () => void }) {
	const t = useTranslations("access.sso.test");
	const [result, setResult] = useState<SsoTestResult | null>(null);
	const region = useRegionNotice();
	const testing = useActionMutation(testSsoProvider, {
		invalidates: [],
		// The checks render in this modal.
		outcome: { on: "screen" },
		onSuccess: (answer) => setResult(answer),
		region,
	});

	// The test, run once on mount: `testing` changes identity with its pending state.
	const run = useRef(testing.mutate);
	const rowId = provider.id;
	useEffect(() => {
		run.current({ id: rowId });
	}, [rowId]);

	// Only an OIDC test makes a network call (the discovery document); a SAML test, and a provider with
	// no stored protocol, read the stored details alone. The words follow that (connection-verdict.ts).
	const kind = provider.type === "oidc" ? "oidc" : "saml";
	const verdict = result ? connectionVerdict(provider.type, result) : null;
	const badge = verdict ? verdictBadge(verdict) : null;

	return (
		<>
			<DialogHeader>
				<DialogTitle>{t("title", { provider: provider.providerId })}</DialogTitle>
				<DialogDescription>{t(`intro.${kind}`)}</DialogDescription>
			</DialogHeader>
			<div className="grid min-w-0 gap-3" aria-busy={testing.isPending || undefined}>
				{result && verdict && badge ? (
					<>
						<div className="grid gap-1.5" data-slot="sso-test-verdict">
							<div>
								<StatusBadge
									status={badge.badge}
									tier={badge.ok ? "active" : "failed"}
									label={t(`badge.${badge.badge}`)}
								/>
							</div>
							<p className="text-ui-sm font-medium text-text-primary">{t(`verdict.${verdict}`)}</p>
						</div>
						<ul className="grid gap-2">
							{result.checks.map((c) => (
								<li key={c.id} className="flex items-start gap-2">
									{c.ok ? (
										<CheckCircle2 aria-hidden size={14} className="mt-0.5 shrink-0 text-text-secondary" />
									) : (
										<XCircle aria-hidden size={14} className="mt-0.5 shrink-0 text-destructive" />
									)}
									<span className="min-w-0 text-ui-sm text-text-primary">
										<span className="sr-only">{c.ok ? t("checkOk") : t("checkFailed")} </span>
										{isKnownCheck(c.id) ? t(`checks.${c.id}`) : c.label}
										<CheckDetailText detail={c.detail} />
									</span>
								</li>
							))}
						</ul>
						<p className="text-ui-sm text-text-secondary" data-slot="sso-test-proof">
							{t(`proof.${kind}`)}
						</p>
					</>
				) : testing.isPending ? (
					<div className="grid gap-2">
						<p className="text-ui-sm text-text-secondary">{t("running")}</p>
						<Skeleton className="h-4 w-3/4" />
						<Skeleton className="h-4 w-2/3" />
					</div>
				) : null}
				<RegionNotice handle={region} />
			</div>
			<DialogFooter>
				<Button type="button" variant="outline" onClick={onClose}>
					{t("close")}
				</Button>
			</DialogFooter>
		</>
	);
}

/** One check's detail: a fixed phrase of the port in the reader's language, anything else as data. */
function CheckDetailText({ detail }: { detail: string }) {
	const t = useTranslations("access.sso.test.detail");
	const read = checkDetail(detail);
	const text =
		read.key === null
			? read.raw
			: read.key === "certValidUntil" || read.key === "certExpired"
				? t(read.key, { date: read.date })
				: t(read.key);
	return <span className="block break-all font-mono text-ui-xs text-text-secondary">{text}</span>;
}
