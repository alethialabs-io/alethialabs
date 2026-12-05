// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// EDN-E8-UI (#8655) — the destination sheet's form: the server's config schema, placed on the form's
// fields; the secret write-only (required on add, sent on edit only when replaced, never for S3); and
// a stored destination read back into the form without its secret.

import { describe, expect, it } from "vitest";
import {
	blankDestination,
	configOf,
	type DestinationFormValues,
	destinationFormSchema,
	destinationValues,
	secretOf,
} from "@/components/settings/audit-stream/destination-form";
import { createAuditStreamInput } from "@/lib/validations/audit-stream-config";

/** The form's errors for `values`, field → first message. */
function errorsOf(values: DestinationFormValues): Record<string, string> {
	const parsed = destinationFormSchema.safeParse(values);
	if (parsed.success) return {};
	const out: Record<string, string> = {};
	for (const issue of parsed.error.issues) {
		const key = String(issue.path[0]);
		out[key] ??= issue.message;
	}
	return out;
}

const SECRET = "0123456789abcdef0123";

describe("the form's rules are the server's", () => {
	it("a complete webhook passes, and maps to an input createAuditStreamInput accepts", () => {
		const v = { ...blankDestination("webhook"), name: "SOC", url: "https://siem.acme.com/a", secret: SECRET };
		expect(errorsOf(v)).toEqual({});
		expect(createAuditStreamInput.safeParse({ name: v.name, config: configOf(v), secret: secretOf(v) }).success).toBe(true);
	});

	it("puts the URL rule under the URL, and the secret floor under the secret", () => {
		const errors = errorsOf({ ...blankDestination("webhook"), name: "SOC", url: "http://x", secret: "short" });
		expect(errors.url).toBe("Enter an https:// URL, without a user name or password in it.");
		expect(errors.secret).toBe("Use at least 16 characters.");
	});

	it("puts an S3 role ARN refusal under the Role ARN field, and asks no secret", () => {
		const errors = errorsOf({
			...blankDestination("s3"),
			name: "Archive",
			bucket: "acme-audit-archive",
			region: "eu-central-1",
			roleArn: "not-an-arn",
		});
		expect(errors).toEqual({ roleArn: "Enter an IAM role ARN." });
	});

	it("reads Datadog tags separated by commas and spaces, and refuses a bad one", () => {
		const v = { ...blankDestination("datadog"), name: "DD", tags: "env:prod, team:security", secret: SECRET };
		expect(configOf(v)).toEqual({ kind: "datadog", site: "datadoghq.com", service: undefined, tags: ["env:prod", "team:security"] });
		expect(errorsOf({ ...v, tags: "9bad" }).tags).toMatch(/starts with a letter/);
	});
});

describe("the secret is write-only", () => {
	const stored = {
		name: "Splunk Cloud",
		config: { kind: "splunk_hec" as const, url: "https://hec.acme.com", index: "alethia" },
	};

	it("an edit keeps the stored secret: no field to fill, nothing sent", () => {
		const v = destinationValues(stored);
		expect(v).toMatchObject({ kind: "splunk_hec", url: "https://hec.acme.com", index: "alethia", secret: "", replaceSecret: false });
		expect(errorsOf(v)).toEqual({});
		expect(secretOf(v)).toBeUndefined();
	});

	it("after Replace, the new secret is required and sent", () => {
		const v = { ...destinationValues(stored), replaceSecret: true };
		expect(errorsOf(v).secret).toBe("Use at least 16 characters.");
		expect(secretOf({ ...v, secret: SECRET })).toBe(SECRET);
	});

	it("S3 never sends one, even if a value is left in the field", () => {
		expect(secretOf({ ...blankDestination("s3"), secret: SECRET })).toBeUndefined();
	});
});
