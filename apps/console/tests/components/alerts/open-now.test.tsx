// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Alerts page · Open now (P2-1). The section's four answers (pending, failed, first-run empty, quiet),
// the row's facts (where, who was told, where it stands), and triage from the keyboard: every key is
// answered only while focus is on a row, and a person who cannot manage alerts gets no triage at all.

import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenAlertRow } from "@/lib/queries/alerts-open";
import type { FakeCall, FakeHandler } from "@/tests/helpers/fake-orpc";
import { queryWrapper } from "@/tests/helpers/query-wrapper";

const h = vi.hoisted(() => ({
	handlers: {} as Record<string, FakeHandler>,
	calls: [] as FakeCall[],
	params: new URLSearchParams(),
}));
const actions = vi.hoisted(() => ({
	acknowledgeAlerts: vi.fn(),
	snoozeAlerts: vi.fn(),
	resolveAlerts: vi.fn(),
	reopenAlerts: vi.fn(),
}));
vi.mock("@/lib/rpc/client", async () => {
	const { fakeOrpc } = await import("@/tests/helpers/fake-orpc");
	return { orpc: fakeOrpc(h.handlers, h.calls).orpc };
});
vi.mock("@/app/server/actions/alerts", () => actions);
vi.mock("next/navigation", () => ({
	useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
	usePathname: () => "/acme/~/alerts",
	useSearchParams: () => h.params,
}));

import { OpenNow } from "@/components/alerts/open-now";

/** An open alert with sensible defaults; `over` replaces any field. */
function alertRow(over: Partial<OpenAlertRow> = {}): OpenAlertRow {
	return {
		id: "11111111-1111-4111-8111-111111111111",
		signal: "system.job.failed",
		title: "Apply failed",
		severity: "critical",
		status: "open",
		subjectKey: "job:1",
		summary: "The apply stopped at step 3.",
		events: 1,
		firstAt: "2026-12-26T10:00:00.000Z",
		lastAt: "2026-12-26T10:00:00.000Z",
		projectId: "p1",
		projectName: "payments",
		environmentId: "e1",
		environmentName: "prod",
		acknowledgedBy: null,
		acknowledgedAt: null,
		snoozedUntil: null,
		resolvedAt: null,
		resolvedReason: null,
		caughtUp: false,
		subject: null,
		told: [{ channelId: "c1", name: "On-call", type: "pagerduty", outcome: "sent", at: "2026-12-26T10:00:01.000Z", deliveryId: "d1" }],
		...over,
	};
}

/** A first page of the list holding `rows`. */
function page(rows: OpenAlertRow[], universeEmpty = rows.length === 0) {
	return { rows, nextCursor: null, facets: { severity: [], project: [], signal: [] }, universeEmpty };
}

const ok = (changed: string[]) => ({ ok: true, data: { changed, skipped: [] } });

beforeEach(() => {
	h.calls.length = 0;
	h.params = new URLSearchParams();
	for (const fn of Object.values(actions)) fn.mockReset();
	h.handlers["alerts.open"] = async () => page([alertRow()]);
});

describe("OpenNow — its answers", () => {
	it("filtered to nothing: says so and offers to clear, not 'nothing is wrong'", async () => {
		h.params = new URLSearchParams("severity=critical");
		h.handlers["alerts.open"] = async () => page([], false);
		render(<OpenNow canRespond watching={1} />, { wrapper: queryWrapper() });
		expect(await screen.findByText("No alert matches these filters")).toBeInTheDocument();
		expect(screen.queryByText("Nothing is wrong right now")).toBeNull();
	});

	it("first run: says nothing is watching yet, and offers no resolved history", async () => {
		h.handlers["alerts.open"] = async () => page([], true);
		render(<OpenNow canRespond watching={0} />, { wrapper: queryWrapper() });
		expect(await screen.findByText("Nothing is watching yet")).toBeInTheDocument();
		expect(screen.queryByText("Resolved in the last 7 days")).toBeNull();
	});

	it("rules on, nothing ever matched: the quiet state with what is watching, not 'nothing is watching'", async () => {
		// The demo-org report: six recommended rules turned on, no alert raised yet. That is quiet.
		h.handlers["alerts.open"] = async () => page([], true);
		render(<OpenNow canRespond watching={6} />, { wrapper: queryWrapper() });
		expect(await screen.findByText("Nothing is wrong right now")).toBeInTheDocument();
		expect(screen.getByText("6 rules are watching. An alert appears here the moment one matches.")).toBeInTheDocument();
		expect(screen.queryByText("Nothing is watching yet")).toBeNull();
	});

	it("rules not yet known: the quiet state without a count, never 'nothing is watching'", async () => {
		h.handlers["alerts.open"] = async () => page([], true);
		render(<OpenNow canRespond watching={null} />, { wrapper: queryWrapper() });
		expect(await screen.findByText("Nothing is wrong right now")).toBeInTheDocument();
		expect(screen.getByText("New alerts appear here the moment a rule matches.")).toBeInTheDocument();
	});

	it("quiet: says nothing is wrong, and keeps the resolved history one click away", async () => {
		h.handlers["alerts.open"] = async () => page([], false);
		render(<OpenNow canRespond watching={1} />, { wrapper: queryWrapper() });
		expect(await screen.findByText("Nothing is wrong right now")).toBeInTheDocument();
		expect(screen.getByText("Resolved in the last 7 days")).toBeInTheDocument();
	});

	it("failed: a region error with a retry, not an empty answer", async () => {
		h.handlers["alerts.open"] = async () => {
			throw new Error("boom");
		};
		render(<OpenNow canRespond watching={1} />, { wrapper: queryWrapper() });
		// A keyset list asks once more before it fails (retryUnlessRefused, after a second).
		expect(await screen.findByText("Couldn't load the open alerts", {}, { timeout: 4000 })).toBeInTheDocument();
		expect(screen.queryByText("Nothing is wrong right now")).toBeNull();
	});

	it("a row says where, who was told, and a missed destination", async () => {
		h.handlers["alerts.open"] = async () =>
			page([
				alertRow({
					told: [
						{ channelId: "c1", name: "On-call", type: "pagerduty", outcome: "sent", at: "2026-12-26T10:00:01.000Z", deliveryId: "d1" },
						{ channelId: "c2", name: "Ops mail", type: "email", outcome: "failed", at: "2026-12-26T10:00:02.000Z", deliveryId: "d2" },
					],
				}),
			]);
		render(<OpenNow canRespond watching={1} />, { wrapper: queryWrapper() });
		// "project / environment" in mono, the project in its own span (alerts final design).
		expect(
			await screen.findByText((_, el) => el?.getAttribute("data-slot") === "alert-where" && el.textContent === "payments / prod"),
		).toBeInTheDocument();
		// The row's own word, not the heading's sentence that also says it.
		expect(screen.getByText("missed", { exact: true })).toBeInTheDocument();
		expect(screen.getByText("Every open alert reached someone. 1 alert missed a destination.")).toBeInTheDocument();
	});
});

describe("OpenNow — triage from the keyboard", () => {
	it("a acknowledges the focused row; e resolves it", async () => {
		actions.acknowledgeAlerts.mockResolvedValue(ok([alertRow().id]));
		actions.resolveAlerts.mockResolvedValue(ok([alertRow().id]));
		const user = userEvent.setup();
		render(<OpenNow canRespond watching={1} />, { wrapper: queryWrapper() });
		const option = await screen.findByRole("option");
		option.focus();
		await user.keyboard("a");
		await waitFor(() => expect(actions.acknowledgeAlerts).toHaveBeenCalledWith({ ids: [alertRow().id] }));
		await user.keyboard("e");
		await waitFor(() => expect(actions.resolveAlerts).toHaveBeenCalledWith({ ids: [alertRow().id] }));
	});

	it("s snoozes the focused row for 4 hours", async () => {
		actions.snoozeAlerts.mockResolvedValue(ok([alertRow().id]));
		const user = userEvent.setup();
		render(<OpenNow canRespond watching={1} />, { wrapper: queryWrapper() });
		(await screen.findByRole("option")).focus();
		const before = Date.now();
		await user.keyboard("s");
		await waitFor(() => expect(actions.snoozeAlerts).toHaveBeenCalled());
		const until = Date.parse(actions.snoozeAlerts.mock.calls[0][0].until);
		expect(until - before).toBeGreaterThanOrEqual(4 * 60 * 60 * 1000 - 1000);
		expect(until - before).toBeLessThanOrEqual(4 * 60 * 60 * 1000 + 60_000);
	});

	it("Enter opens the preview with the summary; Escape closes it", async () => {
		const user = userEvent.setup();
		render(<OpenNow canRespond watching={1} />, { wrapper: queryWrapper() });
		(await screen.findByRole("option")).focus();
		await user.keyboard("{Enter}");
		expect(screen.getByText("The apply stopped at step 3.")).toBeInTheDocument();
		await user.keyboard("{Escape}");
		expect(screen.queryByText("The apply stopped at step 3.")).toBeNull();
	});

	it("j and k move the one tab stop between rows", async () => {
		h.handlers["alerts.open"] = async () =>
			page([alertRow(), alertRow({ id: "22222222-2222-4222-8222-222222222222", title: "Drift found" })]);
		const user = userEvent.setup();
		render(<OpenNow canRespond watching={1} />, { wrapper: queryWrapper() });
		const [first, second] = await screen.findAllByRole("option");
		first.focus();
		await user.keyboard("j");
		expect(second).toHaveFocus();
		expect(second).toHaveAttribute("tabindex", "0");
		expect(first).toHaveAttribute("tabindex", "-1");
		await user.keyboard("k");
		expect(first).toHaveFocus();
	});

	it("a reader who cannot manage alerts gets no triage keys and no actions", async () => {
		const user = userEvent.setup();
		render(<OpenNow canRespond={false} watching={1} />, { wrapper: queryWrapper() });
		(await screen.findByRole("option")).focus();
		await user.keyboard("aes");
		expect(actions.acknowledgeAlerts).not.toHaveBeenCalled();
		expect(actions.resolveAlerts).not.toHaveBeenCalled();
		expect(actions.snoozeAlerts).not.toHaveBeenCalled();
		expect(screen.queryByRole("button", { name: "Acknowledge" })).toBeNull();
	});

	it("the destination-failing alert cannot be resolved by hand", async () => {
		h.handlers["alerts.open"] = async () => page([alertRow({ signal: "system.alerts.destination_failing" })]);
		const user = userEvent.setup();
		render(<OpenNow canRespond watching={1} />, { wrapper: queryWrapper() });
		(await screen.findByRole("option")).focus();
		await user.keyboard("e");
		expect(actions.resolveAlerts).not.toHaveBeenCalled();
	});
});
