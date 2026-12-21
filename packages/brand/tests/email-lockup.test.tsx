// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The email header's lockup is a PNG rendered from the website's AlethiaLockup by
// scripts/render-email-lockup.mjs, whose markup is a copy (Chrome cannot import a .tsx). This locks
// the copy to the component, so the email and the website cannot show two logos again.

import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { LOCKUP_MARKUP, LOCKUP_SIZE, lockupCss } from "../scripts/render-email-lockup.mjs";
import { AlethiaLockup } from "../src/lockup";

describe("the email lockup", () => {
	it("renders exactly the website's AlethiaLockup tag=labs", () => {
		expect(LOCKUP_MARKUP).toBe(renderToStaticMarkup(<AlethiaLockup tag="labs" size={LOCKUP_SIZE} />));
	});

	it("reads the lockup's geometry from tokens.css", () => {
		const css = lockupCss(readFileSync(new URL("../src/tokens.css", import.meta.url), "utf8"));
		expect(css).toContain(".ah-mark__alethia");
		expect(css).toContain(".ah-mark--static .ah-mark__word");
	});
});
