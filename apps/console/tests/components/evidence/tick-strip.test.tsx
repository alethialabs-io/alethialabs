// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The drift tick strip's visible line says what the checks since the apply found, in words a person
// reads beside "2 resources no longer match the apply" — never a running counter such as
// "0 matched, then 1 found changes", which read as a contradiction on the sandbox (2026-12-27).

import { formatRecentDate } from "@repo/format";
import { render, screen } from "@testing-library/react";
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { TickStrip } from "@/components/evidence/chain/tick-strip";
import type { EvidenceDriftCheck } from "@/lib/queries/evidence-history";

/** One drift check: in sync, or `drifted` changes found. */
function check(i: number, drifted: number): EvidenceDriftCheck {
	return { jobId: `job-${i}`, at: `2026-12-2${i}T10:00:00.000Z`, inSync: drifted === 0, drifted };
}

describe("TickStrip — the line beside the ticks", () => {
	it("one check that found changes is said as that, with no zero count", () => {
		render(<TickStrip checks={[check(1, 2)]} />);
		expect(screen.getByText("The one drift check since the apply found changes")).toBeInTheDocument();
		expect(screen.queryByText(/0 matched/)).toBeNull();
	});

	it("every check matching, and every check finding changes, are each one sentence", () => {
		const { unmount } = render(<TickStrip checks={[check(1, 0), check(2, 0), check(3, 0)]} />);
		expect(screen.getByText("All 3 drift checks since the apply matched")).toBeInTheDocument();
		unmount();
		render(<TickStrip checks={[check(1, 1), check(2, 2)]} />);
		expect(screen.getByText("All 2 drift checks since the apply found changes")).toBeInTheDocument();
	});

	it("a mix says how many of the checks found changes, out of all of them", () => {
		render(<TickStrip checks={[check(1, 0), check(2, 0), check(3, 1)]} />);
		expect(screen.getByText("1 of 3 drift checks since the apply found changes")).toBeInTheDocument();
		expect(screen.getByRole("img")).toHaveAccessibleName(
			"3 drift checks, oldest first: 2 matched, 1 found changes.",
		);
	});

	it("prints each tick's time in UTC on the server, so the browser's first render matches it", () => {
		// The server's zone and the reader's differ; until hydration both sides print UTC (React #418).
		const html = renderToString(<TickStrip checks={[check(1, 0)]} />);
		const utc = formatRecentDate("2026-12-21T10:00:00.000Z", "datetime", undefined, "UTC");
		expect(html).toContain(`${utc}: matched`);
	});

	it("draws nothing without checks", () => {
		const { container } = render(<TickStrip checks={[]} />);
		expect(container).toBeEmptyDOMElement();
	});
});
