"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// "Set up the role in AWS" (EDN-E8-UI, #8655 Q2): the IAM identity provider, the role's trust policy
// with THIS organization's subject pinned, and the permission policy filled in from the bucket and
// prefix as typed — every value from `bootstrap.s3Trust`, so what is copied is what the worker signs.
// On an instance with no OIDC issuer the panel says so in the server's own words; the save would
// refuse with the same sentence.

import { Alert, AlertDescription } from "@repo/ui/alert";
import { CopyButton } from "@repo/ui/copy-button";
import type { ReactNode } from "react";
import type { AuditStreamS3Trust } from "@/lib/rpc/procedures/audit-stream";
import { permissionPolicyJson, trustPolicyJson } from "./audit-stream-copy";

/** The refusal an instance with no issuer gives an S3 save (lib/audit-stream/destinations.ts). */
const NO_ISSUER =
	"This instance has no OIDC issuer, so it cannot assume an AWS role. Ask its operator to configure one.";

/** The role set-up for an S3 destination. */
export function S3TrustPanel({ trust, bucket, prefix }: { trust: AuditStreamS3Trust; bucket: string; prefix: string }) {
	const issuer = trust.issuer;
	if (issuer === null) {
		return (
			<Alert variant="destructive">
				<AlertDescription>{NO_ISSUER}</AlertDescription>
			</Alert>
		);
	}
	return (
		<section
			aria-label="Set up the role in AWS"
			className="space-y-3 rounded-lg border border-border px-3 py-3 text-ui-sm text-text-secondary"
		>
			<div>
				<p className="font-medium text-text-primary">Set up the role in AWS</p>
				<p>Do this once in the AWS account that owns the bucket, then paste the role&apos;s ARN below.</p>
			</div>
			<Step n={1} title="Identity provider">
				<p>
					IAM › Identity providers › Add provider › OpenID Connect. Skip this if the account already trusts Alethia for
					a cloud connection.
				</p>
				<Value label="Provider URL" value={issuer} />
				<Value label="Audience" value={trust.audience} />
			</Step>
			<Step n={2} title="Role trust policy">
				<p>
					Create a role for web identity and replace its trust policy with this. The <code>sub</code> condition lets
					only this organization&apos;s audit stream assume it.
				</p>
				<Policy json={trustPolicyJson({ ...trust, issuer })} label="Role trust policy" />
			</Step>
			<Step n={3} title="Permission">
				<p>Let the role write objects under the prefix, nothing else.</p>
				<Policy json={permissionPolicyJson(bucket, prefix)} label="Permission policy" />
			</Step>
			<p>
				<span className="font-medium text-text-primary">4 · Role ARN.</span> A wrong trust policy shows at the first
				delivery, not on save: the destination stops with AWS&apos;s refusal.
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
