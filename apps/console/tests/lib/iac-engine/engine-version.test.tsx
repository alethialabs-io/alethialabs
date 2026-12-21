// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The run page's Engine block (IAC-P2f, docs/design/iac-engine-selection.md §4.3): requested, running,
// source and why; a warning as a caution-tier StatusBadge with its sentence; a notice as plain text;
// a pre-P2 job from what it recorded; and nothing for a job that recorded no engine.

import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { createTranslator } from "next-intl";
import { EngineVersion, engineSourceLabel } from "@/components/jobs/engine-version";
import { EN_MESSAGES } from "@/i18n/messages";

const EOL = {
	code: "engine_eol",
	level: "warning",
	message:
		"OpenTofu 1.9.0 is past upstream support: the 1.9 line ended on 2026-01-01. It runs, but it no longer gets fixes. Alethia's default is 1.13.11.",
};
const RAISED = {
	code: "engine_raised",
	level: "notice",
	message:
		"Asked for OpenTofu 1.9.0; running 1.13.11, the engine that last applied this environment. Alethia never applies an environment with an older engine.",
};

describe("EngineVersion", () => {
	it("shows requested, running, source and why, and each warning with a warning badge", () => {
		render(
			<EngineVersion
				metadata={{
					iac_engine: {
						requested: "1.9.0",
						resolved: "1.9.0",
						ran: "1.9.0",
						source: "download",
						step: "pin",
						reason: "pinned on this environment",
						warnings: [EOL],
					},
				}}
			/>,
		);
		expect(screen.getByText("Requested")).toBeTruthy();
		expect(screen.getByText("Running")).toBeTruthy();
		expect(screen.getAllByText("1.9.0")).toHaveLength(2);
		expect(screen.getByText("Downloaded and verified")).toBeTruthy();
		expect(screen.getByText("pinned on this environment")).toBeTruthy();
		const warning = document.querySelector('[data-engine-warning="engine_eol"]');
		expect(warning?.textContent).toContain("Warning");
		expect(warning?.textContent).toContain(EOL.message);
		expect(document.querySelector("h1, h2, h3, h4, h5, h6")).toBeNull();
	});

	it("shows a notice as text, not a badge, and the binary's own version when it differs", () => {
		render(
			<EngineVersion
				metadata={{
					iac_engine: {
						requested: "1.9.0",
						resolved: "1.13.11",
						ran: "1.13.12",
						source: "baked",
						step: "pin",
						reason: "pinned on this environment",
						raised: true,
						warnings: [RAISED],
					},
				}}
			/>,
		);
		expect(document.querySelector('[data-engine-notice="engine_raised"]')?.textContent).toBe(RAISED.message);
		expect(document.querySelector("[data-engine-warning]")).toBeNull();
		expect(screen.getByText("1.13.12 reported by the binary")).toBeTruthy();
	});

	it("renders a pre-P2 job's engine from what it recorded", () => {
		render(<EngineVersion metadata={{ iac_engine: { requested: "1.13.11", ran: "1.13.11", source: "path" } }} />);
		expect(screen.getByText("From the runner's PATH")).toBeTruthy();
		expect(screen.queryByText(/Why/)).toBeNull();
	});

	it("renders nothing for a job that recorded no engine", () => {
		const { container } = render(<EngineVersion metadata={{}} />);
		expect(container.innerHTML).toBe("");
	});
});

describe("engineSourceLabel", () => {
	it("names every source the runner writes, and shows an unknown one as recorded", () => {
		const t = createTranslator({ locale: "en", messages: EN_MESSAGES, namespace: "jobs" });
		expect(engineSourceLabel(t, "baked")).toBe("Baked into the runner");
		expect(engineSourceLabel(t, "cache")).toBe("From the runner's engine cache");
		expect(engineSourceLabel(t, "mirror")).toBe("mirror");
	});
});
