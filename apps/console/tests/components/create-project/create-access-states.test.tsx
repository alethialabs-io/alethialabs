// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The create page's load states: a role that may not create (#no-permission), the form's reads
// failing (#error), and the `tz` cookie the region is deduced from on the server.

import type { ReactNode } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { beforeEach, describe, expect, it, vi } from "vitest";
import en from "@/i18n/messages/en/projects.json";

const { refresh, captureException } = vi.hoisted(() => ({ refresh: vi.fn(), captureException: vi.fn() }));
vi.mock("next/navigation", () => ({
	useRouter: () => ({ refresh, push: vi.fn(), replace: vi.fn() }),
}));
vi.mock("@/lib/analytics/track", () => ({ captureException }));

import NewProjectError from "@/app/(private)/[org]/~/new/error";
import { CreateForbidden } from "@/components/create-project/create-forbidden";
import { isTimeZoneName, timeZoneFromCookie } from "@/components/create-project/time-zone-cookie";

beforeEach(() => {
	refresh.mockReset();
	captureException.mockReset();
});

/** Renders `node` with the projects messages. */
function withMessages(node: ReactNode) {
	return render(
		<NextIntlClientProvider locale="en" messages={{ projects: en }}>
			{node}
		</NextIntlClientProvider>,
	);
}

describe("CreateForbidden", () => {
	it("says the viewer may not create here, names who can, and leads back", () => {
		withMessages(<CreateForbidden orgSlug="acme" orgName="Acme Cloud" admins={["Dana Okoye", "Rafael Costa"]} />);
		expect(screen.getByRole("heading", { name: "You can't create projects in Acme Cloud" })).toBeInTheDocument();
		expect(
			screen.getByText("Your role can open projects but not create them. Dana Okoye and Rafael Costa can create one, or change your role."),
		).toBeInTheDocument();
		expect(screen.getByRole("link", { name: "Back to projects" })).toHaveAttribute("href", "/acme");
	});

	it("says owners and admins when it cannot name them", () => {
		withMessages(<CreateForbidden orgSlug="acme" orgName="" admins={[]} />);
		expect(screen.getByRole("heading", { name: "You can't create projects in this organization" })).toBeInTheDocument();
		expect(screen.getByText(/An owner or an admin can create one/)).toBeInTheDocument();
	});
});

describe("the create page's error boundary", () => {
	it("says the form did not load and nothing was created, and retries this segment", () => {
		const reset = vi.fn();
		render(<NewProjectError error={Object.assign(new Error("boom"), { digest: "d1g3st" })} reset={reset} />);
		expect(screen.getByRole("heading", { name: "Couldn't load the create form" })).toBeInTheDocument();
		expect(screen.getByText(/Nothing was created\./)).toBeInTheDocument();
		expect(screen.queryByText("boom")).toBeNull();
		expect(screen.getByText("ref d1g3st")).toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: "Try again" }));
		expect(refresh).toHaveBeenCalledTimes(1);
		expect(reset).toHaveBeenCalledTimes(1);
	});
});

describe("the tz cookie", () => {
	it("reads an IANA zone, encoded or not", () => {
		expect(timeZoneFromCookie("Europe%2FSofia")).toBe("Europe/Sofia");
		expect(timeZoneFromCookie("America/Argentina/Buenos_Aires")).toBe("America/Argentina/Buenos_Aires");
		expect(timeZoneFromCookie("UTC")).toBe("UTC");
	});

	it("ignores anything that is not a zone name", () => {
		expect(timeZoneFromCookie(undefined)).toBe("");
		expect(timeZoneFromCookie("%E0%A4%A")).toBe("");
		expect(timeZoneFromCookie("<script>")).toBe("");
		expect(timeZoneFromCookie("a/b/c/d")).toBe("");
		expect(isTimeZoneName("Europe/Sofia; path=/")).toBe(false);
	});
});
