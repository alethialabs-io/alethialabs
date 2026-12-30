// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Bulgarian wording of the shared schemas' validation messages stays in step with the schemas.
//
// The map is keyed by the English text the schema emits, so a reworded schema message would fall
// back to English on a Bulgarian screen with nothing failing. This test reads `lib/validations/` as
// text and fails in both directions: a key the schemas no longer say, and a literal message they say
// that has no Bulgarian and is not one of the API-only messages listed below.

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { translateValidationMessage, VALIDATION_MESSAGES_BG } from "@/i18n/validation-messages";

const VALIDATIONS = join(__dirname, "../../lib/validations");

/** Every schema source under lib/validations, concatenated. */
const SOURCE = readdirSync(VALIDATIONS)
	.filter((file) => file.endsWith(".ts"))
	.map((file) => readFileSync(join(VALIDATIONS, file), "utf8"))
	.join("\n");

/**
 * Messages the schemas spell out that no console form shows: they answer an API or CLI request, or
 * they are values rather than messages. They stay English by design.
 */
const API_ONLY = new Set([
	"Not a SCIM connection id",
	"Not a SCIM credential id",
	"accepted",
	"edited",
	"rejected",
	"https://",
	"oci://",
	"org",
	"instance_type and node_size are mutually exclusive: pass one",
	"issuer is required for oidc",
	"key reference is required",
	"key reference must not contain whitespace",
	"must be a single owner/repo segment",
	"must be unpadded base64url",
	"pass the IdP metadata as a URL or a document, not both",
	"repository must be owner/name",
	"send at least one setting",
	// POST /api/cli/projects only: `alethia project create --template / --from-scan`.
	"A template or scans make one production environment: send stage production",
	"Start from a template or from scans, not both",
]);

/** The literal strings the schemas pass to a check, or as a `message:` or `error:`. */
function literalMessages(source: string): string[] {
	const pattern =
		/(?:\.(?:min|max|regex|email|url|refine|length|nonempty|startsWith|endsWith|int|positive|nonnegative|gte|lte|includes)\([^"\n]*|message: |error: )"([^"\n]{3,})"/g;
	return [...new Set([...source.matchAll(pattern)].map((m) => m[1] ?? ""))];
}

describe("the Bulgarian wording of lib/validations messages", () => {
	it("translates only messages the schemas still say", () => {
		const stale = Object.keys(VALIDATION_MESSAGES_BG).filter((english) => !SOURCE.includes(`"${english}"`));
		expect(stale).toEqual([]);
	});

	it("has a Bulgarian wording for every form-facing message the schemas spell out", () => {
		const missing = literalMessages(SOURCE).filter((m) => !API_ONLY.has(m) && !(m in VALIDATION_MESSAGES_BG));
		expect(missing).toEqual([]);
	});

	it("shows English as written, Bulgarian translated, and an unknown message untouched", () => {
		expect(translateValidationMessage("en", "Enter a name.")).toBe("Enter a name.");
		expect(translateValidationMessage("bg", "Enter a name.")).toBe("Въведете име.");
		expect(translateValidationMessage("bg", "Something new")).toBe("Something new");
	});
});
