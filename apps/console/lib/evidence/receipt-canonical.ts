// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import type { VerifyReceiptBody } from "@/types/jsonb.types";

// The canonical receipt form — the TS twin of packages/core/verify/canonical.go (#9069), where the
// rule is stated in full. In short: each object of a receipt-1 type emits the receipt-1 keys it
// carries first, in receipt-1 order (exactly Go's `encoding/json` output for every receipt signed
// before the rule); every other key of that object — including fields this console does not model,
// carried from the receipt as the runner posted it — follows, sorted bytewise; values are encoded
// the way `encoding/json` encodes them (HTML-safe string escaping, map keys sorted).
//
// Carrying the unknown fields is what lets a newer runner add a signed receipt field without the
// console's Rekor anchor digest (receipt-anchor.ts) disagreeing with the Go signer and verifier.

/** The frozen receipt-1 key order of each object type. Never edit: a new field is placed by the rule. */
const RECEIPT_1 = [
	"version",
	"plan_sha256",
	"tofu_version",
	"provider_versions",
	"catalog_version",
	"provider",
	"verdict",
	"report",
	"exception",
	"runner",
	"evaluated_at",
] as const;
const REPORT_1 = ["verdict", "catalog_version", "provider", "controls", "summary"] as const;
const CONTROL_1 = [
	"id",
	"title",
	"severity",
	"status",
	"frameworks",
	"provider",
	"findings",
	"coverage",
] as const;
const FINDING_1 = ["address", "message"] as const;
const SUMMARY_1 = ["pass", "fail", "warn", "not_evaluable"] as const;
const EXCEPTION_1 = ["controls", "reason", "by", "expiry"] as const;

/**
 * Serializes a receipt body to the exact bytes Go's `verify.Receipt.MarshalJSON` produces
 * (`canonicalBytes` in packages/core/verify/receipt.go), including any field this console does not
 * model. This is the single source of truth for the canonical receipt bytes on the console side —
 * the ed25519 receipt signature (receipt-sign.ts) and the Rekor anchor digest (receipt-anchor.ts)
 * both sign/hash over exactly these bytes, so they MUST stay byte-identical to the Go signer or
 * verification breaks across the twins.
 */
export function canonicalReceiptJson(body: VerifyReceiptBody): string {
	const fields: Array<[string, string]> = [
		["version", str(body.version)],
		["plan_sha256", str(body.plan_sha256)],
	];
	if (body.tofu_version) fields.push(["tofu_version", str(body.tofu_version)]);
	if (body.provider_versions && Object.keys(body.provider_versions).length > 0) {
		fields.push(["provider_versions", encodeValue(body.provider_versions)]);
	}
	fields.push(
		["catalog_version", str(body.catalog_version)],
		["provider", str(body.provider)],
		["verdict", str(body.verdict)],
		// Go always emits `report` (pointer marshals its struct, never omitted here).
		["report", canonicalReport(body.report)],
	);
	if (body.exception) {
		const e = body.exception;
		const ef: Array<[string, string]> = [
			["controls", encodeValue(e.controls)],
			["reason", str(e.reason)],
			["by", str(e.by)],
		];
		if (e.expiry) ef.push(["expiry", str(e.expiry)]);
		fields.push(["exception", encodeObject(ef, e, EXCEPTION_1)]);
	}
	if (body.runner) fields.push(["runner", str(body.runner)]);
	if (body.evaluated_at) fields.push(["evaluated_at", str(body.evaluated_at)]);
	return encodeObject(fields, body, RECEIPT_1);
}

/** Encodes the report object (always present on a receipt) in canonical form. */
function canonicalReport(report: VerifyReceiptBody["report"]): string {
	const controls = report.controls.map((c) => {
		const cf: Array<[string, string]> = [
			["id", str(c.id)],
			["title", str(c.title)],
			["severity", str(c.severity)],
			["status", str(c.status)],
		];
		if (c.frameworks && c.frameworks.length > 0) cf.push(["frameworks", encodeValue(c.frameworks)]);
		cf.push(["provider", str(c.provider)]);
		if (c.findings && c.findings.length > 0) {
			const findings = c.findings.map((f) =>
				encodeObject(
					[
						["address", str(f.address)],
						["message", str(f.message)],
					],
					f,
					FINDING_1,
				),
			);
			cf.push(["findings", `[${findings.join(",")}]`]);
		}
		if (c.coverage) cf.push(["coverage", str(c.coverage)]);
		return encodeObject(cf, c, CONTROL_1);
	});
	const s = report.summary;
	const summary = encodeObject(
		[
			["pass", num(s.pass)],
			["fail", num(s.fail)],
			["warn", num(s.warn)],
			["not_evaluable", num(s.not_evaluable)],
		],
		s,
		SUMMARY_1,
	);
	return encodeObject(
		[
			["verdict", str(report.verdict)],
			["catalog_version", str(report.catalog_version)],
			["provider", str(report.provider)],
			["controls", `[${controls.join(",")}]`],
			["summary", summary],
		],
		report,
		REPORT_1,
	);
}

/**
 * Encodes one object: the modelled `fields` (already encoded), plus every key of `raw` — the same
 * object as the runner posted it — that the model does not know, then orders the keys by the
 * canonical rule (receipt-1 keys first in `order`, the rest sorted bytewise). A key that matches a
 * modelled one case-insensitively is the modelled field, as Go's decoder treats it.
 */
function encodeObject(fields: Array<[string, string]>, raw: unknown, order: readonly string[]): string {
	const all = new Map<string, string>(fields);
	const modelled = order.map((k) => k.toLowerCase());
	for (const [key, value] of objectEntries(raw)) {
		if (!modelled.includes(key.toLowerCase())) all.set(key, encodeValue(value));
	}
	const first = order.filter((k) => all.has(k));
	const rest = [...all.keys()].filter((k) => !order.includes(k)).sort(compareBytes);
	return `{${[...first, ...rest].map((k) => `${goString(k)}:${all.get(k)}`).join(",")}}`;
}

/** The entries of a plain object, or none for anything else. */
function objectEntries(v: unknown): Array<[string, unknown]> {
	if (typeof v !== "object" || v === null || Array.isArray(v)) return [];
	return Object.entries(v);
}

/** Encodes any JSON value the way Go's `encoding/json` does: object keys sorted at every level. */
function encodeValue(v: unknown): string {
	if (v === null || v === undefined) return "null";
	if (typeof v === "string") return goString(v);
	if (typeof v === "number" || typeof v === "boolean") return JSON.stringify(v);
	if (Array.isArray(v)) return `[${v.map(encodeValue).join(",")}]`;
	const entries = objectEntries(v).sort(([a], [b]) => compareBytes(a, b));
	return `{${entries.map(([k, val]) => `${goString(k)}:${encodeValue(val)}`).join(",")}}`;
}

/** A Go `string` field: absent reads as its zero value, as `encoding/json` would emit it. */
function str(v: string | undefined | null): string {
	return goString(v ?? "");
}

/** A Go `int` field: absent reads as 0. */
function num(v: number | undefined | null): string {
	return JSON.stringify(v ?? 0);
}

// Go's encoder escapes these five on top of what JSON.stringify escapes (HTML safety, and the two
// line separators JavaScript source cannot hold). Built from char codes so no escape sequence has to
// survive in this file.
const GO_EXTRA_ESCAPES = new RegExp(`[${["<", ">", "&", String.fromCharCode(0x2028), String.fromCharCode(0x2029)].join("")}]`, "g");
const BACKSLASH_U = `${String.fromCharCode(92)}u`;

/** Encodes a string exactly as Go's `encoding/json` does. */
function goString(s: string): string {
	return JSON.stringify(s).replace(
		GO_EXTRA_ESCAPES,
		(c) => `${BACKSLASH_U}${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
	);
}

/** Orders keys bytewise over their UTF-8 encoding, as Go's `sort.Strings` does. */
function compareBytes(a: string, b: string): number {
	return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}
