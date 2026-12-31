// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The reader's one sentence (2026-12-31 design, Δ4): what she can do, and whom to ask for the rest.

import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
	members: [] as Array<{ userId: string; name: string | null; email: string; role: string }>,
}));
vi.mock("@/lib/query/use-activity-query", () => ({ useMembersQuery: () => ({ data: h.members }) }));

import { ActivityReaderNotice } from "@/components/settings/activity/activity-reader-notice";

/** A member of the given role. */
const member = (name: string, role: string) => ({ userId: name, name, email: `${name}@acme.io`, role });

beforeEach(() => {
	h.members = [];
});

describe("ActivityReaderNotice", () => {
	it("names the owners and admins who can export and manage streaming", () => {
		h.members = [member("Rafael Costa", "admin"), member("Mei Lin", "viewer"), member("Dana Okoye", "owner")];
		render(<ActivityReaderNotice />);
		const notice = screen.getByRole("status");
		expect(notice).toHaveTextContent(
			"You can read the activity log. Dana Okoye and Rafael Costa can export it and manage streaming.",
		);
		expect(screen.getByText("You can read the activity log.").tagName).toBe("STRONG");
	});

	it("counts the people past the third", () => {
		h.members = ["A", "B", "C", "D", "E"].map((n) => member(n, "admin"));
		render(<ActivityReaderNotice />);
		expect(screen.getByRole("status")).toHaveTextContent("A, B, C and 2 others can export it and manage streaming.");
	});

	it("says who in general when it cannot name anyone", () => {
		render(<ActivityReaderNotice />);
		expect(screen.getByRole("status")).toHaveTextContent(
			"You can read the activity log. An owner or an admin can export it and manage streaming.",
		);
	});
});
