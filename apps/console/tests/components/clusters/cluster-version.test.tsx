// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE VERSION SHOWN IS THE VERSION RUNNING (#10669). The cluster record's Kubernetes fact and its
// support notice, one test per state a looker must see: read with no drift, read ahead of the design
// (the cloud moved it), behind it, unpinned, node pools on another version, support from a dated
// table with its "as of" date, a support end unknown, 60 and 30 days out, ended — and not read, which
// is its own state and never puts the designed version in the running slot.

import { render, screen } from "@testing-library/react";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ClusterSupportNotice, ClusterVersionFact, runningVersion } from "@/components/clusters/cluster-version";
import type { ClusterVersionView, SupportView } from "@/lib/clusters/version-readback";
import { NOT_READ, READ_AHEAD } from "./fixtures";

/** A read view with the overrides a test is about. */
function read(over: Partial<Extract<ClusterVersionView, { state: "read" }>> = {}): ClusterVersionView {
	return { ...READ_AHEAD, ...over };
}

/** A support end with the overrides a test is about. */
function support(over: Partial<SupportView>): SupportView {
	if (!READ_AHEAD.support) throw new Error("fixture must carry support");
	return { ...READ_AHEAD.support, ...over };
}

/** The rendered fact's element. */
function fact() {
	const el = document.querySelector('[data-slot="cluster-version"]');
	if (!el) throw new Error("no version fact rendered");
	return el;
}

describe("ClusterVersionFact", () => {
	it("not read: says so, names the designed version only as designed, and never as the running one", () => {
		render(<ClusterVersionFact view={{ ...NOT_READ, designed: "1.30" }} />);
		expect(fact()).toHaveAttribute("data-state", "not_read");
		// Said once: never read is the specific line, with no "Not read yet" above it.
		expect(screen.queryByText("Not read yet")).toBeNull();
		expect(screen.getByText("Never read from the cloud")).toBeInTheDocument();
		expect(screen.getByText("Designed: 1.30")).toBeInTheDocument();
		expect(fact().querySelector(".font-mono")).toBeNull();
		expect(runningVersion({ ...NOT_READ, designed: "1.30" })).toBeNull();
	});

	it("not read after an earlier read: says when it was last read", () => {
		render(<ClusterVersionFact view={{ ...NOT_READ, lastReadAt: "2026-12-30T10:00:00Z" }} />);
		expect(fact()).toHaveTextContent("Last read");
		expect(fact().querySelector("time")).toHaveAttribute("dateTime", "2026-12-30T10:00:00Z");
	});

	it("read, ahead of the design: the running version, when it was read, and the drift in words", () => {
		render(<ClusterVersionFact view={read()} />);
		expect(fact()).toHaveAttribute("data-state", "read");
		expect(screen.getByText("1.31")).toBeInTheDocument();
		expect(fact()).toHaveTextContent("Read from the cloud");
		expect(fact().querySelector("time")).toHaveAttribute("dateTime", "2027-01-01T08:00:00Z");
		expect(screen.getByText("Ahead of the designed 1.30: the cloud upgraded it.")).toBeInTheDocument();
		expect(runningVersion(read())).toBe("1.31");
	});

	it("read, in step with the design", () => {
		render(<ClusterVersionFact view={read({ running: "1.30", drift: { status: "none", level: null } })} />);
		expect(screen.getByText("The design says 1.30 too.")).toBeInTheDocument();
	});

	it("read, behind the design", () => {
		render(<ClusterVersionFact view={read({ running: "1.29", drift: { status: "behind", level: "minor" } })} />);
		expect(screen.getByText("Behind the designed 1.30.")).toBeInTheDocument();
	});

	it("read, with no version pinned in the design", () => {
		render(<ClusterVersionFact view={read({ designed: null, drift: { status: "unpinned", level: null } })} />);
		expect(screen.getByText("The design pins no version, so there is nothing to compare.")).toBeInTheDocument();
	});

	it("names each node pool that runs another version, and why pools were not read", () => {
		render(
			<ClusterVersionFact
				view={read({ nodePools: [{ name: "workers", version: "1.30" }], nodePoolsUnread: "eks ListNodegroups: throttled" })}
			/>,
		);
		expect(fact()).toHaveTextContent("Node pool workers runs 1.30");
		expect(fact()).toHaveTextContent("Node pools not read: eks ListNodegroups: throttled");
	});

	it("support from the cloud's API: the plan's end, with no badge while it is far off", () => {
		render(<ClusterVersionFact view={read()} />);
		expect(fact()).toHaveTextContent("Standard support ends 26 Nov 2027");
		expect(fact()).toHaveTextContent("From the cloud's API, at the read.");
		expect(fact().querySelector(".vx-status")).toBeNull();
	});

	it("support from a dated table names the date it was copied and links the schedule", () => {
		render(
			<ClusterVersionFact
				view={read({
					support: support({
						plan: "upstream",
						end: "2027-02-28",
						source: "dated_table",
						sourceUrl: "https://kubernetes.io/releases/",
						asOf: "2026-12-31",
						daysLeft: 58,
						warning: "within_60_days",
					}),
				})}
			/>,
		);
		expect(fact()).toHaveTextContent("Upstream patches end 28 Feb 2027");
		expect(fact()).toHaveTextContent("as of 31 Dec 2026");
		expect(screen.getByRole("link", { name: "published schedule" })).toHaveAttribute("href", "https://kubernetes.io/releases/");
		expect(screen.getByText("58 days left")).toBeInTheDocument();
	});

	it("links the schedule only when its address is https — the stored read-back is a runner's", () => {
		render(
			<ClusterVersionFact
				view={read({
					support: support({ source: "dated_table", sourceUrl: "javascript:alert(1)", asOf: "2026-12-31" }),
				})}
			/>,
		);
		expect(screen.queryByRole("link", { name: "published schedule" })).toBeNull();
		expect(fact()).toHaveTextContent("published schedule");
	});

	it("an unknown end of support says so, never a guessed date", () => {
		render(<ClusterVersionFact view={read({ support: null, supportUnknown: "AKS 1.38 has no date yet" })} />);
		expect(screen.getByText("End of support unknown")).toBeInTheDocument();
	});
});

describe("ClusterSupportNotice", () => {
	it("says nothing when the version was not read, or support ends far off", () => {
		const { container, rerender } = render(<ClusterSupportNotice view={NOT_READ} />);
		expect(container).toBeEmptyDOMElement();
		rerender(<ClusterSupportNotice view={read()} />);
		expect(container).toBeEmptyDOMElement();
	});

	it("60 days out: a condition notice naming the version, the date and the days left", () => {
		render(<ClusterSupportNotice view={read({ support: support({ end: "2027-02-28", daysLeft: 58, warning: "within_60_days" }) })} />);
		const notice = screen.getByRole("status");
		expect(notice).toHaveAttribute("data-tone", "condition");
		expect(notice).toHaveTextContent("Support for Kubernetes 1.31 on this cluster ends on 28 Feb 2027, in 58 days.");
	});

	it("30 days out: the same notice, with its own warning band", () => {
		render(<ClusterSupportNotice view={read({ support: support({ end: "2027-01-20", daysLeft: 19, warning: "within_30_days" }) })} />);
		expect(document.querySelector('[data-slot="cluster-support-notice"]')).toHaveAttribute("data-warning", "within_30_days");
		expect(screen.getByRole("status")).toHaveTextContent("in 19 days");
	});

	it("ended: a problem notice", () => {
		render(<ClusterSupportNotice view={read({ support: support({ end: "2026-03-23", daysLeft: -284, warning: "ended" }) })} />);
		const notice = screen.getByRole("status");
		expect(notice).toHaveAttribute("data-tone", "problem");
		expect(notice).toHaveTextContent("ended on 23 Mar 2026");
	});
});

/**
 * The text a reader sees, one entry per visual line: a `block` element starts a new line, inline
 * pieces join, and a status badge reads as `[label]` so it is visible in the list.
 */
function visualLines(root: Element): string[] {
	const out: string[] = [];
	let current = "";
	const flush = () => {
		const line = current.replace(/\s+/g, " ").trim();
		if (line) out.push(line);
		current = "";
	};
	const walk = (node: Node) => {
		for (const child of Array.from(node.childNodes)) {
			if (child.nodeType === Node.TEXT_NODE) {
				current += child.textContent ?? "";
				continue;
			}
			if (!(child instanceof Element)) continue;
			if (child.getAttribute("aria-hidden") === "true") continue;
			if (child.classList.contains("vx-status")) {
				current += ` [${child.textContent ?? ""}]`;
				continue;
			}
			if (child.classList.contains("block")) {
				flush();
				walk(child);
				flush();
				continue;
			}
			walk(child);
		}
	};
	walk(root);
	flush();
	return out;
}

/**
 * THE READ STATES, AS TEXT (#10792 look round 4). No read-back can be reached on the sandbox, so this
 * is the visual check: each state rendered, and every line it shows compared word for word with what
 * the design's wording rules ask for. The running version leads; the designed one appears only in a
 * sentence that names it as designed; drift is words; a date gone by is past tense; a table-sourced
 * date says when it was copied. The PR body lists these strings.
 */
describe("the Kubernetes fact and notice, line by line, per state", () => {
	beforeAll(() => {
		vi.useFakeTimers({ now: new Date("2027-01-01T10:00:00Z"), toFake: ["Date"] });
	});
	afterAll(() => {
		vi.useRealTimers();
	});

	const API = ["Standard support ends 26 Nov 2027", "From the cloud's API, at the read."];
	const cases: { name: string; view: ClusterVersionView; fact: string[]; notice: string | null }[] = [
		{
			name: "in step",
			view: read({ running: "1.30", drift: { status: "none", level: null } }),
			fact: ["1.30 · eks.9", "Read from the cloud 2 h ago", "The design says 1.30 too.", ...API],
			notice: null,
		},
		{
			name: "ahead",
			view: read(),
			fact: ["1.31 · eks.9", "Read from the cloud 2 h ago", "Ahead of the designed 1.30: the cloud upgraded it.", ...API],
			notice: null,
		},
		{
			name: "behind, with a node pool on another version",
			view: read({ running: "1.29", drift: { status: "behind", level: "minor" }, nodePools: [{ name: "workers", version: "1.28" }] }),
			fact: ["1.29 · eks.9", "Read from the cloud 2 h ago", "Behind the designed 1.30.", "Node pool workers runs 1.28", ...API],
			notice: null,
		},
		{
			name: "unpinned",
			view: read({ designed: null, drift: { status: "unpinned", level: null } }),
			fact: ["1.31 · eks.9", "Read from the cloud 2 h ago", "The design pins no version, so there is nothing to compare.", ...API],
			notice: null,
		},
		{
			name: "support in 60 days",
			view: read({ support: support({ end: "2027-02-28", daysLeft: 58, warning: "within_60_days" }) }),
			fact: [
				"1.31 · eks.9",
				"Read from the cloud 2 h ago",
				"Ahead of the designed 1.30: the cloud upgraded it.",
				"Standard support ends 28 Feb 2027 [58 days left]",
				"From the cloud's API, at the read.",
			],
			notice: "Support for Kubernetes 1.31 on this cluster ends on 28 Feb 2027, in 58 days. Upgrade it to a supported version.",
		},
		{
			name: "support in 30 days",
			view: read({ support: support({ end: "2027-01-20", daysLeft: 19, warning: "within_30_days" }) }),
			fact: [
				"1.31 · eks.9",
				"Read from the cloud 2 h ago",
				"Ahead of the designed 1.30: the cloud upgraded it.",
				"Standard support ends 20 Jan 2027 [19 days left]",
				"From the cloud's API, at the read.",
			],
			notice: "Support for Kubernetes 1.31 on this cluster ends on 20 Jan 2027, in 19 days. Upgrade it to a supported version.",
		},
		{
			name: "support ended",
			view: read({ support: support({ end: "2026-03-23", daysLeft: -284, warning: "ended" }) }),
			fact: [
				"1.31 · eks.9",
				"Read from the cloud 2 h ago",
				"Ahead of the designed 1.30: the cloud upgraded it.",
				"Standard support ended 23 Mar 2026 [Unsupported]",
				"From the cloud's API, at the read.",
			],
			notice: "Support for Kubernetes 1.31 on this cluster ended on 23 Mar 2026. Upgrade it to a supported version.",
		},
		{
			name: "support from a dated table",
			view: read({
				support: support({
					plan: "upstream",
					end: "2027-02-28",
					daysLeft: 58,
					warning: "within_60_days",
					source: "dated_table",
					sourceUrl: "https://kubernetes.io/releases/",
					asOf: "2026-12-31",
				}),
			}),
			fact: [
				"1.31 · eks.9",
				"Read from the cloud 2 h ago",
				"Ahead of the designed 1.30: the cloud upgraded it.",
				"Upstream patches end 28 Feb 2027 [58 days left]",
				"From the published schedule, as of 31 Dec 2026.",
			],
			notice: "Support for Kubernetes 1.31 on this cluster ends on 28 Feb 2027, in 58 days. Upgrade it to a supported version.",
		},
		{
			name: "never read",
			view: { ...NOT_READ, designed: "1.30" },
			fact: ["Never read from the cloud", "Designed: 1.30"],
			notice: null,
		},
		{
			name: "not read, read before",
			view: { ...NOT_READ, designed: "1.30", lastReadAt: "2027-01-01T09:00:00Z" },
			fact: ["Not read yet", "Last read 1 h ago", "Designed: 1.30"],
			notice: null,
		},
	];

	it.each(cases)("$name", ({ view, fact: want, notice }) => {
		const { unmount } = render(
			<>
				<ClusterSupportNotice view={view} />
				<ClusterVersionFact view={view} />
			</>,
		);
		const lines = visualLines(fact());
		const shown = document.querySelector('[data-slot="cluster-support-notice"]');
		const noticeText = shown ? (shown.textContent ?? "").replace(/\s+/g, " ").trim() : null;
		// Printed so the CI log carries the rendered text of every state, for a person to read.
		console.info(`[version-fact] ${JSON.stringify(lines)} notice=${JSON.stringify(noticeText)}`);
		expect(lines).toEqual(want);
		expect(noticeText).toBe(notice);
		unmount();
	});
});
