// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// The minimal-attributes rule (editions identity spec Q21, §9.4 F2): Alethia keeps a provisioned
// User's userName, name, displayName, emails, active and externalId, and nothing else.
//
// `@better-auth/scim` 1.7.29 has no option to narrow what it stores: every User attribute it
// validates (title, phone numbers, addresses, roles, entitlements, the Enterprise User extension…)
// lands in `scim_user.serialized_attributes`. So the narrowing is done in front of it. The module's
// companion plugin is registered AFTER the SCIM plugin, so its `onRequest` sees the body the SCIM
// plugin has already canonicalised (attribute names in their schema case, Entra's PATCH quirks
// normalised), and rewrites it to the attributes below before the endpoint parses it. What is not
// sent to the plugin is never stored; integration test scim-provisioning reads a stored row back to
// prove it.

/** The core User schema; the only resource schema a minimal User declares. */
const CORE_USER_SCHEMA = "urn:ietf:params:scim:schemas:core:2.0:User";

/** The User attributes Alethia keeps (Q21), lower-cased for comparison. */
const KEPT_ATTRIBUTES = new Set(["username", "name", "displayname", "emails", "active", "externalid"]);

/** The `name` sub-attributes Alethia keeps. */
const KEPT_NAME_PARTS = ["formatted", "givenName", "familyName"] as const;

/** The `emails` sub-attributes Alethia keeps. */
const KEPT_EMAIL_PARTS = ["value", "primary", "type"] as const;

/** Whether `value` is a plain object. */
function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The value of `key` in `record`, matched without regard to case. */
function readKey(record: Record<string, unknown>, key: string): unknown {
	const wanted = key.toLowerCase();
	for (const [name, value] of Object.entries(record)) {
		if (name.toLowerCase() === wanted) return value;
	}
	return undefined;
}

/** `name` cut down to the parts Alethia keeps; undefined when none is left. */
function minimalName(value: unknown): Record<string, unknown> | undefined {
	if (!isRecord(value)) return undefined;
	const name: Record<string, unknown> = {};
	for (const part of KEPT_NAME_PARTS) {
		const partValue = readKey(value, part);
		if (partValue !== undefined) name[part] = partValue;
	}
	return Object.keys(name).length > 0 ? name : undefined;
}

/** `emails` with every entry cut down to the parts Alethia keeps. */
function minimalEmails(value: unknown): unknown {
	if (!Array.isArray(value)) return value;
	return value.map((entry) => {
		if (!isRecord(entry)) return entry;
		const email: Record<string, unknown> = {};
		for (const part of KEPT_EMAIL_PARTS) {
			const partValue = readKey(entry, part);
			if (partValue !== undefined) email[part] = partValue;
		}
		return email;
	});
}

/**
 * A User resource (a POST or PUT body, or the value of a path-less PATCH operation) cut down to the
 * kept attributes. `schemas` is kept as the core User schema alone, because an extension schema
 * declared without its attributes is refused by the plugin. `withSchemas` is false for a PATCH
 * value, which carries no `schemas`.
 */
export function minimalUserResource(resource: Record<string, unknown>, withSchemas: boolean): Record<string, unknown> {
	const kept: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(resource)) {
		const lower = key.toLowerCase();
		if (!KEPT_ATTRIBUTES.has(lower)) continue;
		if (lower === "name") {
			const name = minimalName(value);
			if (name) kept[key] = name;
			continue;
		}
		kept[key] = lower === "emails" ? minimalEmails(value) : value;
	}
	if (withSchemas) kept.schemas = [CORE_USER_SCHEMA];
	return kept;
}

/**
 * Whether a PATCH `path` addresses a kept attribute: `userName`, `active`, `emails[type eq "work"]
 * .value`, `name.givenName`… An extension attribute (`urn:…:enterprise:2.0:User:department`) or a
 * dropped core one (`title`, `name.middleName`) is not. A core attribute written with its schema
 * prefix is read without it.
 */
export function isKeptUserPath(path: string): boolean {
	let normalized = path.trim();
	const corePrefix = `${CORE_USER_SCHEMA}:`;
	if (normalized.toLowerCase().startsWith(corePrefix.toLowerCase())) {
		normalized = normalized.slice(corePrefix.length);
	}
	if (normalized.toLowerCase().startsWith("urn:")) return false;
	const root = normalized.split(/[.[]/, 1)[0]?.trim().toLowerCase() ?? "";
	if (!KEPT_ATTRIBUTES.has(root)) return false;
	if (root !== "name") return true;
	const rest = normalized.slice(normalized.split(/[.[]/, 1)[0]?.length ?? 0);
	if (rest === "") return true;
	const part = rest.replace(/^\./, "").toLowerCase();
	return KEPT_NAME_PARTS.some((kept) => kept.toLowerCase() === part);
}

/** One PATCH operation cut down to the kept attributes, or null when nothing of it is kept. */
function minimalPatchOperation(operation: unknown): unknown {
	if (!isRecord(operation)) return operation;
	const path = readKey(operation, "path");
	const value = readKey(operation, "value");
	if (typeof path === "string" && path.trim() !== "") {
		if (!isKeptUserPath(path)) return null;
		if (path.trim().toLowerCase() === "name") {
			const name = minimalName(value);
			return name ? { ...operation, value: name } : null;
		}
		return path.trim().toLowerCase() === "emails" ? { ...operation, value: minimalEmails(value) } : operation;
	}
	if (!isRecord(value)) return operation;
	const kept = minimalUserResource(value, false);
	return Object.keys(kept).length > 0 ? { ...operation, value: kept } : null;
}

/**
 * The body of a SCIM User request cut down to the kept attributes: a POST or PUT resource, or a
 * PATCH whose operations on dropped attributes are removed (an operation that keeps nothing goes;
 * a PATCH left with no operation changes nothing). Anything that is not a User mutation body is
 * answered as it came, for the plugin to validate.
 */
export function minimalUserBody(method: string, body: unknown): unknown {
	if (!isRecord(body)) return body;
	if (method === "POST" || method === "PUT") return minimalUserResource(body, true);
	if (method !== "PATCH") return body;
	const operations = readKey(body, "Operations");
	if (!Array.isArray(operations)) return body;
	return {
		...body,
		Operations: operations.map(minimalPatchOperation).filter((operation) => operation !== null),
	};
}

/** Whether a request path is a SCIM User mutation the minimal-attributes rule applies to. */
export function isUserMutation(method: string, pathname: string): boolean {
	if (method === "POST") return /\/scim\/v2\/Users$/.test(pathname);
	if (method === "PUT" || method === "PATCH") return /\/scim\/v2\/Users\/[^/]+$/.test(pathname);
	return false;
}
