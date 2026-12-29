// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The project-name rule (lib/validations/project-name.ts, and the create schema's `project_name`):
// trimmed, 1–100 characters, and at least one letter or digit in ANY script. A Bulgarian or Chinese
// name is the person's own name and is accepted; its address is transliterated, or takes the
// fallback when its script has no table.

import { describe, expect, it } from "vitest";
import { projectNameSchema } from "@/lib/validations/project-name";
import { projectSchema } from "@/lib/validations/project-form.schema";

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
		["CJK", "支付"],
		["Greek", "Πύλη"],
	])("accepts %s on create and on rename", (_label, name) => {
		expect(renameProblem(name)).toBeNull();
		expect(createAccepts(name)).toBe(true);
	});

	it.each([
		["0 characters", "", "A project name is required"],
		["101 characters", "a".repeat(101), "Project name must be 100 characters or fewer"],
		["symbols only", "@@@", "Enter at least one letter or number"],
		["an emoji only", "🚀", "Enter at least one letter or number"],
	])("refuses %s", (_label, name, message) => {
		expect(renameProblem(name)).toBe(message);
		expect(createAccepts(name)).toBe(false);
	});
});
