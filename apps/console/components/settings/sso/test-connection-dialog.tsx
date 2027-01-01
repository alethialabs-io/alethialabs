"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// TEST CONNECTION's answer (org settings design 2026-12-31, Δ1: Test connection moved into the
// provider row's menu). The test is a real preflight run by the enterprise port — OIDC: the issuer's
// discovery document; SAML: the signing certificate and the sign-on URL — and its answer is a list of
// checks, each with a detail. A row menu has nowhere to show a list, and a toast is the wrong place for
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

	return (
		<>
			<DialogHeader>
				<DialogTitle>{t("title", { provider: provider.providerId })}</DialogTitle>
				<DialogDescription>{t("description")}</DialogDescription>
			</DialogHeader>
			<div className="grid min-w-0 gap-3" aria-busy={testing.isPending || undefined}>
				{result ? (
					<>
						<div>
							<StatusBadge
								status={result.ok ? "passed" : "failed"}
								tier={result.ok ? "active" : "failed"}
								label={result.ok ? t("passed") : t("failed")}
							/>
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
										{c.label}
										<span className="block break-all font-mono text-ui-xs text-text-secondary">{c.detail}</span>
									</span>
								</li>
							))}
						</ul>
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
