// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The project-name rule (lib/validations/project-name.ts, and the create schema's `project_name`):
// NFC, trimmed, 1–100 characters, nothing invisible or controlling, and an address — at least one
// Latin, Cyrillic or Greek letter, or a digit. A name only in another script (`支付`) is refused
// rather than given a shared fallback address.

import { describe, expect, it } from "vitest";
import { PROJECT_ADDRESS_SCRIPTS } from "@/lib/utils/slugify";
import { projectNameSchema } from "@/lib/validations/project-name";
import { projectSchema } from "@/lib/validations/project-form.schema";
import {
	PROJECT_NAME_INVISIBLE_MESSAGE,
	PROJECT_NAME_NO_ADDRESS_MESSAGE,
} from "@/lib/validations/project-name-rule";

/** The first message the rename rule gives `name`, or null when it passes. */
function renameProblem(name: string): string | null {
	const parsed = projectNameSchema.safeParse(name);
	return parsed.success ? null : (parsed.error.issues[0]?.message ?? "?");
}

/** Whether the create schema's name rule accepts `name`. */
function createAccepts(name: string): boolean {
	return projectSchema.shape.project_name.safeParse(name).success;
}

describe("the project-name rule", () => {
	it.each([
		["1 character", "a"],
		["63 characters", "a".repeat(63)],
		["100 characters", "a".repeat(100)],
		["Cyrillic", "Плащания"],
		["Greek", "Πύλη"],
		["mixed CJK with a Latin letter", "支付 v2"],
	])("accepts %s on create and on rename", (_label, name) => {
		expect(renameProblem(name)).toBeNull();
		expect(createAccepts(name)).toBe(true);
	});

	it.each([
		["0 characters", "", "A project name is required"],
		["101 characters", "a".repeat(101), "Project name must be 100 characters or fewer"],
		["symbols only", "@@@", PROJECT_NAME_NO_ADDRESS_MESSAGE],
		["an emoji only", "🚀", PROJECT_NAME_NO_ADDRESS_MESSAGE],
		["CJK only", "支付", PROJECT_NAME_NO_ADDRESS_MESSAGE],
		["Arabic only", "مرحبا", PROJECT_NAME_NO_ADDRESS_MESSAGE],
		["a Hangul filler", "\u3164", PROJECT_NAME_INVISIBLE_MESSAGE],
		["NUL", "\u0000a", PROJECT_NAME_INVISIBLE_MESSAGE],
		["a bidi override", "a\u202Eb", PROJECT_NAME_INVISIBLE_MESSAGE],
		["a zero-width space", "ab\u200B", PROJECT_NAME_INVISIBLE_MESSAGE],
	])("refuses %s", (_label, name, message) => {
		expect(renameProblem(name)).toBe(message);
		expect(createAccepts(name)).toBe(false);
	});

	it("names exactly the scripts the transliterator supports", () => {
		expect(PROJECT_NAME_NO_ADDRESS_MESSAGE).toContain(` ${PROJECT_ADDRESS_SCRIPTS} letter`);
	});

	it("stores the NFC form of a decomposed name", () => {
		const parsed = projectNameSchema.safeParse("\u041c\u0430\u0438\u0306");
		expect(parsed.success && parsed.data).toBe("Май");
	});
});
