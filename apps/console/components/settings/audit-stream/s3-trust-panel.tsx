"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// "Set up the role in AWS" (EDN-E8-UI, #8655 Q2): the IAM identity provider, the role's trust policy
// with THIS organization's subject pinned, and the permission policy filled in from the bucket and
// prefix as typed — every value from `bootstrap.s3Trust`, so what is copied is what the worker signs.
// On an instance with no OIDC issuer the panel says so in the server's own words; the save would
// refuse with the same sentence.

import { Notice } from "@repo/ui/notice";
import { CopyButton } from "@repo/ui/copy-button";
import { useTranslations } from "next-intl";
import type { ReactNode } from "react";
import type { AuditStreamS3Trust } from "@/lib/rpc/procedures/audit-stream";
import { permissionPolicyJson, trustPolicyJson } from "./audit-stream-copy";

/** The role set-up for an S3 destination. */
export function S3TrustPanel({ trust, bucket, prefix }: { trust: AuditStreamS3Trust; bucket: string; prefix: string }) {
	const t = useTranslations("access.audit.s3");
	const issuer = trust.issuer;
	if (issuer === null) {
		// The refusal an instance with no issuer gives an S3 save (lib/audit-stream/destinations.ts).
		return (
			// A condition of this instance, not something the person just did: it holds until an issuer is set.
			<Notice tone="condition">{t("noIssuer")}</Notice>
		);
	}
	return (
		<section
			aria-label={t("title")}
			className="space-y-3 rounded-lg border border-border px-3 py-3 text-ui-sm text-text-secondary"
		>
			<div>
				<p className="font-medium text-text-primary">{t("title")}</p>
				<p>{t("lead")}</p>
			</div>
			<Step n={1} title={t("step1")}>
				<p>{t("step1Body")}</p>
				<Value label={t("providerUrl")} value={issuer} />
				<Value label={t("audience")} value={trust.audience} />
			</Step>
			<Step n={2} title={t("step2")}>
				<p>{t.rich("step2Body", { code: (chunks) => <code>{chunks}</code> })}</p>
				<Policy json={trustPolicyJson({ ...trust, issuer })} label={t("step2")} />
			</Step>
			<Step n={3} title={t("step3")}>
				<p>{t("step3Body")}</p>
				<Policy json={permissionPolicyJson(bucket, prefix)} label={t("permissionPolicy")} />
			</Step>
			<p>
				<span className="font-medium text-text-primary">{t("step4")}</span>
				{t("step4Body")}
			</p>
		</section>
	);
}

/** One numbered step of the set-up. */
function Step({ n, title, children }: { n: number; title: string; children: ReactNode }) {
	return (
		<div className="space-y-1.5">
			<p className="font-medium text-text-primary">
				{n} · {title}
			</p>
			{children}
		</div>
	);
}

/** A labelled value with a copy control. */
function Value({ label, value }: { label: string; value: string }) {
	return (
		<div className="flex flex-wrap items-center gap-2">
			<span className="w-24 shrink-0">{label}</span>
			<code className="min-w-0 break-all font-mono text-text-primary">{value}</code>
			<CopyButton text={value} />
		</div>
	);
}

/** A policy document with a copy control. */
function Policy({ json, label }: { json: string; label: string }) {
	return (
		<div className="relative">
			<pre
				aria-label={label}
				className="max-h-64 overflow-auto rounded-md bg-surface-sunken px-3 py-2 pr-9 font-mono text-ui-xs text-text-primary"
			>
				{json}
			</pre>
			<div className="absolute top-2 right-2">
				<CopyButton text={json} />
			</div>
		</div>
	);
}
