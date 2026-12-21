"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Settings › License on a self-managed instance (EDN-E4, #6939; artboards A1–A8 and A11 of the
// 2026-12-06 sign-off). Draws the server's one read (lib/license/read.ts); decides nothing about
// permissions itself: `canManage` is the instance-scope `license:manage` answer.
//
// No page heading: the breadcrumb and the nav already name it. PageToolbar carries the
// description, the build and the Check action; each part of the page is a SectionHeading.

import { useState } from "react";
import { Button } from "@repo/ui/button";
import { EmptyState } from "@repo/ui/empty";
import { PageToolbar } from "@repo/ui/page-toolbar";
import { SectionHeading } from "@repo/ui/section-heading";
import { KeyRound } from "lucide-react";
import type { LicensePageRead } from "@/lib/license/types";
import type { LicenseContact } from "@/lib/license/manage";
import { CheckLicenseSheet } from "./check-license-sheet";
import { daysUntil, LICENSE_DOCS, type LicenseCopy, SALES_EMAIL, SUPPORT_EMAIL, useLicenseCopy } from "./license-copy";
import { LicenseStatusCard } from "./license-status-card";
import { DEFAULT_GRACE_DAYS_SHOWN, InstallSteps } from "./license-install";

/** A plain text link. */
function TextLink({ href, children }: { href: string; children: React.ReactNode }) {
	return (
		<a href={href} className="font-medium text-text-primary underline underline-offset-[3px]">
			{children}
		</a>
	);
}

/** The callout above the card for states that need words: the renewal ask, the grace day, the fault. */
function StateCallout({ read, now }: { read: LicensePageRead; now: Date }) {
	const LICENSE = useLicenseCopy();
	const { state, expiresAt, graceEndsAt } = read.status;
	let body: React.ReactNode = null;
	if (state === "expiring" && expiresAt !== null && read.canManage) {
		body = (
			<>
				{LICENSE.expiringCallout(LICENSE.day(expiresAt))} <TextLink href={`mailto:${SALES_EMAIL}`}>{LICENSE.emailSales}</TextLink>
			</>
		);
	} else if (state === "grace" && expiresAt !== null && graceEndsAt !== null) {
		body = LICENSE.graceCallout(LICENSE.day(expiresAt), LICENSE.day(graceEndsAt));
	} else if (state === "expired") {
		body = LICENSE.expiredCallout;
	} else if (state === "invalid") {
		body = (
			<>
				{LICENSE.invalidCallout} <TextLink href={`mailto:${SUPPORT_EMAIL}`}>{LICENSE.emailSupport}</TextLink>
			</>
		);
	} else if (state === "unknown") {
		body = (
			<>
				{LICENSE.unknownCallout} <TextLink href={`mailto:${SUPPORT_EMAIL}`}>{LICENSE.contactSupport}</TextLink>
			</>
		);
	}
	if (body === null) return null;
	// A time-boxed state is the strong weight from 7 days out; the rest read as calm.
	const strong = state === "grace" || (state === "expiring" && expiresAt !== null && daysUntil(expiresAt, now) <= 7);
	return (
		<p
			role="status"
			data-slot="license-callout"
			className={
				strong
					? "rounded-sm border border-ink bg-ink px-4 py-3 text-ui-md text-ink-foreground"
					: "rounded-sm border border-border-strong bg-surface-raised px-4 py-3 text-ui-md text-text-secondary"
			}
		>
			{body}
		</p>
	);
}

/** Who someone without `license:manage` should ask (A11). */
function askLine(contact: LicenseContact, orgSlug: string, LICENSE: LicenseCopy): string {
	switch (contact.kind) {
		case "instance-admins":
			return LICENSE.askInstanceAdmin(contact.emails.join(", "));
		case "org-owners":
			return LICENSE.askOrgOwner(orgSlug);
		case "nobody":
			return LICENSE.askNobody;
	}
}

/** The grace period the "When a license ends" section names: the license's own, else the default. */
function graceDaysOf(read: LicensePageRead): number {
	const { expiresAt, graceEndsAt } = read.status;
	if (expiresAt === null || graceEndsAt === null) return DEFAULT_GRACE_DAYS_SHOWN;
	return Math.round((Date.parse(graceEndsAt) - Date.parse(expiresAt)) / 86_400_000);
}

/** The License page. `now` is the server's instant, so the server and browser renders agree. */
export function LicensePage({ read, orgSlug, now: nowIso }: { read: LicensePageRead; orgSlug: string; now: string }) {
	const LICENSE = useLicenseCopy();
	const [checking, setChecking] = useState(false);
	const now = new Date(nowIso);

	if (read.build === "community") {
		return (
			<div className="space-y-6">
				<PageToolbar description={LICENSE.description} actions={<BuildLabel text={LICENSE.buildCommunity} />} />
				<EmptyState
					className="border border-border"
					level={2}
					icon={<KeyRound />}
					title={LICENSE.communityTitle}
					description={LICENSE.communityBody}
					action={
						<div className="flex flex-wrap items-center justify-center gap-2">
							<Button size="sm" nativeButton={false} render={<a href={LICENSE_DOCS.howToSwitch} target="_blank" rel="noreferrer" />}>
								{LICENSE.howToSwitch}
							</Button>
							<Button size="sm" variant="ghost" nativeButton={false} render={<a href={`mailto:${SALES_EMAIL}`} />}>
								{LICENSE.emailSales}
							</Button>
						</div>
					}
				/>
			</div>
		);
	}

	const openCheck = () => setChecking(true);
	const checkButton = read.canManage ? (
		<Button size="sm" variant="outline" onClick={openCheck}>
			{LICENSE.check}
		</Button>
	) : null;
	const install = (
		<section className="space-y-3">
			<SectionHeading level={2} title={LICENSE.installHeading} />
			{read.canManage ? (
				<InstallSteps onCheck={openCheck} />
			) : (
				<p className="text-ui-md text-text-secondary">{askLine(read.contact, orgSlug, LICENSE)}</p>
			)}
		</section>
	);

	return (
		<div className="space-y-8">
			<PageToolbar
				description={LICENSE.description}
				actions={
					<>
						<BuildLabel text={LICENSE.buildEnterprise} />
						{checkButton}
					</>
				}
			/>
			{read.status.state === "none" ? (
				<>
					<EmptyState
						className="border border-border"
						level={2}
						icon={<KeyRound />}
						title={LICENSE.noneTitle}
						description={LICENSE.noneBody}
						action={
							<div className="flex flex-wrap items-center justify-center gap-2">
								{checkButton}
								<Button size="sm" variant="ghost" nativeButton={false} render={<a href={`mailto:${SALES_EMAIL}`} />}>
									{LICENSE.emailSales}
								</Button>
							</div>
						}
					/>
					{install}
				</>
			) : (
				<>
					<StateCallout read={read} now={now} />
					<section className="space-y-3">
						<SectionHeading level={2} title={LICENSE.statusHeading} />
						<LicenseStatusCard status={read.status} now={now} showLicensee={read.canManage} />
					</section>
					{install}
					<section className="space-y-3">
						<SectionHeading level={2} title={LICENSE.endsHeading} />
						<div className="space-y-2 text-ui-md text-text-secondary">
							<p>{LICENSE.endsBody1(graceDaysOf(read))}</p>
							<p>{LICENSE.endsBody2}</p>
						</div>
					</section>
				</>
			)}
			{read.canManage ? <CheckLicenseSheet open={checking} onOpenChange={setChecking} now={now} /> : null}
		</div>
	);
}

/** The build the instance runs, beside the toolbar's action. */
function BuildLabel({ text }: { text: string }) {
	return <span className="font-mono text-ui-sm text-text-tertiary">{text}</span>;
}
