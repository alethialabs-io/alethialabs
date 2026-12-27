// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The one rule for naming a person who may be the reader, shared by the approvals inbox and the Jobs
// Approval tab: matched by user id, "you" inside a sentence.

import { describe, expect, it } from "vitest";
import { isViewer, personInSentence } from "@/components/approvals/approval-person";

const WORDS = { you: "you", fallback: "a teammate" };

describe("approval-person", () => {
	it("the reader is matched by id", () => {
		expect(isViewer("u1", "u1")).toBe(true);
		expect(isViewer("u1", "u2")).toBe(false);
	});

	it("a missing id on either side is never the reader", () => {
		expect(isViewer(null, null)).toBe(false);
		expect(isViewer(undefined, undefined)).toBe(false);
		expect(isViewer("", "")).toBe(false);
		expect(isViewer("u1", null)).toBe(false);
	});

	it("requester or decider = reader: the sentence says you", () => {
		expect(personInSentence({ userId: "u1", name: "Dana Kim" }, "u1", WORDS)).toBe("you");
	});

	it("neither: the name, else the fallback", () => {
		expect(personInSentence({ userId: "u2", name: "Dana Kim" }, "u1", WORDS)).toBe("Dana Kim");
		expect(personInSentence({ userId: null, name: null }, "u1", WORDS)).toBe("a teammate");
	});

	it("two people with the same name are told apart by id", () => {
		expect(personInSentence({ userId: "u2", name: "Dana Kim" }, "u1", WORDS)).toBe("Dana Kim");
	});
});
