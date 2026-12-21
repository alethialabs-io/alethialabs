// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The destination sheet's form (EDN-E8-UI, #8655): one flat set of fields for every kind, the
// react-hook-form resolver's schema, and the mapping to the server actions' inputs.
//
// ONE SET OF RULES. The schema does not restate the server's: it builds the config the action will
// receive and runs `auditStreamConfigSchema` (lib/validations/audit-stream-config.ts, the very schema
// `createAuditStreamInput` uses), moving each issue onto the field it is about. The action validates
// again, and its refusals (an address that resolves privately, the limit, the plan) arrive as the
// form's root error.
//
// THE SECRET IS WRITE-ONLY. On create it is required for every kind but S3. On edit it is sent only
// after "Replace", so an untouched edit keeps the stored one; S3 never sends one.

import { createTranslator } from "next-intl";
import { z } from "zod";
import type { Locale } from "@/i18n/locales";
import bgAuditStreamCopy from "@/i18n/messages/bg/audit-stream-copy.json";
import enAuditStreamCopy from "@/i18n/messages/en/audit-stream-copy.json";
import type { AuditStreamDestinationView } from "@/lib/audit-stream/destinations";
import { AUDIT_STREAM_DATADOG_SITES, auditStreamConfigSchema } from "@/lib/validations/audit-stream-config";
import type { AuditStreamConfig, AuditStreamDatadogSite } from "@/types/jsonb.types";
import type { AuditStreamKind } from "./audit-stream-copy";

/**
 * This helper's words, per language: only its own namespace file, not the catalogue index or the whole
 * `access` namespace. Organization pages (members, teams, activity, approvals) import these helpers,
 * so whatever they import rides in those routes' first-load JS (R10, `apps/console/perf-budgets.yaml`).
 */
const AUDIT_STREAM_COPY: Readonly<Record<Locale, { auditStreamCopy: typeof enAuditStreamCopy }>> = {
	en: { auditStreamCopy: enAuditStreamCopy },
	bg: { auditStreamCopy: bgAuditStreamCopy },
};

/** Every field the sheet can show. Text fields are strings; an empty one is "not given". */
export interface DestinationFormValues {
	kind: AuditStreamKind;
	name: string;
	url: string;
	format: "json_array" | "ndjson";
	index: string;
	sourcetype: string;
	source: string;
	site: AuditStreamDatadogSite;
	service: string;
	/** Datadog tags, comma- or space-separated. */
	tags: string;
	bucket: string;
	region: string;
	prefix: string;
	roleArn: string;
	secret: string;
	/** On edit: whether the stored secret is being replaced. Always true on create. */
	replaceSecret: boolean;
}

/** The fields a server validation message can be placed under. */
export const DESTINATION_FIELDS = [
	"name",
	"url",
	"index",
	"sourcetype",
	"source",
	"site",
	"service",
	"tags",
	"bucket",
	"region",
	"prefix",
	"roleArn",
	"secret",
] as const satisfies readonly (keyof DestinationFormValues)[];

/** A blank form for `kind`. */
export function blankDestination(kind: AuditStreamKind = "webhook"): DestinationFormValues {
	return {
		kind,
		name: "",
		url: "",
		format: "json_array",
		index: "",
		sourcetype: "",
		source: "",
		site: AUDIT_STREAM_DATADOG_SITES[0],
		service: "",
		tags: "",
		bucket: "",
		region: "",
		prefix: "",
		roleArn: "",
		secret: "",
		replaceSecret: true,
	};
}

/** The form for an existing destination: its stored settings, and the secret kept. */
export function destinationValues(dest: Pick<AuditStreamDestinationView, "name" | "config">): DestinationFormValues {
	const base = { ...blankDestination(dest.config.kind), name: dest.name, replaceSecret: false };
	const c = dest.config;
	switch (c.kind) {
		case "webhook":
			return { ...base, url: c.url, format: c.format };
		case "splunk_hec":
			return { ...base, url: c.url, index: c.index ?? "", sourcetype: c.sourcetype ?? "", source: c.source ?? "" };
		case "datadog":
			return { ...base, site: c.site, service: c.service ?? "", tags: (c.tags ?? []).join(", ") };
		case "s3":
			return { ...base, bucket: c.bucket, region: c.region, prefix: c.prefix ?? "", roleArn: c.role_arn };
	}
}

/** A trimmed value, or undefined when empty (an optional field left blank). */
function given(value: string): string | undefined {
	const trimmed = value.trim();
	return trimmed === "" ? undefined : trimmed;
}

/** The config the values describe, before validation. */
export function configOf(v: DestinationFormValues): AuditStreamConfig {
	switch (v.kind) {
		case "webhook":
			return { kind: "webhook", url: v.url.trim(), format: v.format };
		case "splunk_hec":
			return {
				kind: "splunk_hec",
				url: v.url.trim(),
				index: given(v.index),
				sourcetype: given(v.sourcetype),
				source: given(v.source),
			};
		case "datadog": {
			const tags = v.tags
				.split(/[\s,]+/)
				.map((t) => t.trim())
				.filter((t) => t.length > 0);
			return { kind: "datadog", site: v.site, service: given(v.service), tags: tags.length > 0 ? tags : undefined };
		}
		case "s3":
			return {
				kind: "s3",
				bucket: v.bucket.trim(),
				region: v.region.trim(),
				prefix: given(v.prefix),
				role_arn: v.roleArn.trim(),
			};
	}
}

/** The secret the save sends: none for S3, and none on an edit that keeps the stored one. */
export function secretOf(v: DestinationFormValues): string | undefined {
	if (v.kind === "s3" || !v.replaceSecret) return undefined;
	return v.secret;
}

/** A config issue's path (`["url"]`, `["role_arn"]`, `["tags", 3]`) as the form field it is about. */
function fieldOf(path: readonly PropertyKey[]): keyof DestinationFormValues {
	const head = path[0];
	if (head === "role_arn") return "roleArn";
	return DESTINATION_FIELDS.find((field) => field === head) ?? "name";
}

/** The form's schema: the server's config rules, placed on the form's fields. */
export function destinationFormSchemaIn(locale: Locale) {
	const t = createTranslator({ locale, messages: AUDIT_STREAM_COPY[locale], namespace: "auditStreamCopy.form" });
	return z
		.object({
			kind: z.enum(["webhook", "splunk_hec", "datadog", "s3"]),
			name: z.string().trim().min(1, t("enterName")).max(100),
			url: z.string(),
			format: z.enum(["json_array", "ndjson"]),
			index: z.string(),
			sourcetype: z.string(),
			source: z.string(),
			site: z.enum(AUDIT_STREAM_DATADOG_SITES),
			service: z.string(),
			tags: z.string(),
			bucket: z.string(),
			region: z.string(),
			prefix: z.string(),
			roleArn: z.string(),
			secret: z.string(),
			replaceSecret: z.boolean(),
		})
		.superRefine((v, ctx) => {
			const parsed = auditStreamConfigSchema.safeParse(configOf(v));
			if (!parsed.success) {
				for (const issue of parsed.error.issues) {
					ctx.addIssue({ code: "custom", path: [fieldOf(issue.path)], message: issue.message });
				}
			}
			if (v.kind !== "s3" && v.replaceSecret) {
				if (v.secret.length < 16) ctx.addIssue({ code: "custom", path: ["secret"], message: t("secretMin") });
				else if (v.secret.length > 1024) ctx.addIssue({ code: "custom", path: ["secret"], message: t("secretMax") });
			}
		});
}

/** The form's schema in English (the default interface language). */
export const destinationFormSchema = destinationFormSchemaIn("en");
