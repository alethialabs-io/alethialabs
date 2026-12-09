// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Unit test for the primitives' own words: with no provider they say the English they always said,
// and under a provider they say the provider's words.

import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { CopyButton } from "../src/copy-button";
import { ENGLISH_UI_WORDS, type UiWords, UiWordsProvider, useUiWords } from "../src/ui-words";

const BULGARIAN: UiWords = {
	...ENGLISH_UI_WORDS,
	copy: "Копирай в клипборда",
	close: "Затвори",
};

/** Renders the `close` word the nearest provider supplies. */
function CloseWord() {
	return <span>{useUiWords().close}</span>;
}

describe("UiWords", () => {
	it("says English with no provider", () => {
		render(<CloseWord />);
		expect(screen.getByText("Close")).toBeTruthy();
	});

	it("says the provider's words below a provider", () => {
		render(
			<UiWordsProvider words={BULGARIAN}>
				<CloseWord />
				<CopyButton text="x" />
			</UiWordsProvider>,
		);
		expect(screen.getByText("Затвори")).toBeTruthy();
		expect(screen.getByRole("button", { name: "Копирай в клипборда" })).toBeTruthy();
	});
});
