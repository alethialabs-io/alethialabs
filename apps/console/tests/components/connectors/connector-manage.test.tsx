// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Ported from the manage sheet's tests when the sheet became the Connectors page's centred manage
// window (redesign 2026-12-26). The rules are unchanged; only the frame is.
//
// #4490: the manage window's six icon-only account-row controls (Save name, Cancel rename, Re-verify,
// Rename, Disconnect, Classify) were named by `title` alone, or — for Classify — by a bare
// "Classify" shared by every row. `title` IS a valid fallback in the accname algorithm, so a role
// query by name and an axe `button-name` scan both stayed quiet on the title-only defect; a bare
// "Classify" repeated per row is a different defect (duplicate names, not absent ones) that the
// same axe rules don't flag either.
//
// The one axe sweep in this repo (`e2e/flows/cross-cutting.spec.ts`) only ever scans the org overview
// route, non-failing. Save/Cancel additionally sit behind a second conditional (`editingId`) that
// only renders once "Rename" is clicked — a route-level scan could never reach them.
//
// HOW EACH CONTROL IS CHECKED, AND WHY NOT `toHaveAttribute`:
//
// This repo's stated convention (`tests/support/accessible-names.ts:63-67`,
// `page-controls-accessible-names.test.tsx:19-21`) is "assert the NAME, never the attribute" — an
// earlier revision of this file asserted `toHaveAttribute("aria-label", …)` instead, which is
// exactly backwards: it would fail a later, equally correct fix (naming these buttons via an
// `sr-only` span or `aria-labelledby` instead of `aria-label`) even though the accessible name
// stayed identical.
//
// But a bare role query can't pin this fix either — for four of the five title/aria-label pairs
// the two attributes' text is character-identical, so `getByRole("button", { name })` finds the
// same node whether `aria-label` exists or not (jsdom's accname computation falls back to `title`
// when `aria-label` is absent). `expectNamedWithoutTitleFallback` below closes that gap without
// naming any attribute: find the control by its expected name (works via `title` OR `aria-label`,
// deliberately — this step doesn't care which), strip `title`, then assert the SAME name still
// holds. That is red on the pre-fix tree for every control regardless of whether its `title` text
// happened to match: title-only naming disappears the moment `title` is gone; a real `aria-label`
// (or any other naming mechanism) does not. It is also green for any future correct renaming
// mechanism, which a `toHaveAttribute` assertion would not be. `title` is not a reliable
// accessible name in real assistive tech — it never reaches touch, and some screen-reader
// configurations suppress it outright — which is the actual, real-world defect being pinned.
//
// `unnamedControls` (the sweep `page-controls-accessible-names.test.tsx` /
// `shell-chrome-accessible-names.test.tsx` already use) runs alongside the per-control checks so
// the NEXT icon-only control this sheet grows doesn't ship silently unnamed just because it isn't
// individually enumerated here.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render as rtlRender, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { Dialog } from "@repo/ui/dialog";
import type { CloudAccount, ConnectorWithConnection } from "@/app/server/actions/connectors";
import { ConnectDialogContent } from "@/components/connectors/connect-dialog-parts";
import { ConnectorManageView, lastCheckPhrase, type ManageConnectorActions } from "@/components/connectors/connector-manage";
import { MANAGE_DENIED_REASON } from "@/components/errors/manage-gate";
import { unnamedControls } from "../../support/accessible-names";

// `classification.canEdit` answers TRUE (not false) so `ClassificationControl` takes its
// `showPicker` branch — the same branch a real manager sees — and renders the per-row compact
// "Classify" trigger this sheet puts in production. Answering false would delete that button from
// every tree this file renders, which is exactly how the sixth control went unchecked before #4490's
// third review thread. The now-rendered `ClassificationPicker` queries the org's dimension taxonomy
// on mount; its popover content is never opened in this file, so an empty list is enough — this
// test is about the trigger's name, not the picker. All of them are GET reads since #6129.
vi.mock("@/lib/rpc/client", async () => {
	const { fakeOrpc } = await import("@/tests/helpers/fake-orpc");
	return {
		orpc: fakeOrpc({
			"classification.canEdit": async () => true,
			"classification.assignments": async () => [],
			"classification.assignmentsForKind": async () => ({}),
			"classification.dimensions": async () => [],
		}).orpc,
	};
});
// The sheet owns the rename (#6816): its inline form submits through `useActionMutation`.
const renameCloudAccount = vi.hoisted(() => vi.fn());
vi.mock("@/app/server/actions/identities", () => ({ renameCloudAccount }));
vi.mock("@/app/server/actions/classification/assignments", () => ({
	assignClassification: vi.fn(),
	unassignClassification: vi.fn(),
}));
// `ClassificationPicker` reads the org slug for its "no dimensions yet" link, unconditionally, and
// its writes go through `useActionMutation`, which reads the router (an expired session is sent to
// sign-in).
vi.mock("next/navigation", () => ({
	useParams: () => ({ org: "acme" }),
	useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));

/** Renders under a fresh QueryClient (retries off so a mock rejection would fail fast, not hang). */
function render(ui: React.ReactElement) {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	return rtlRender(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

const ACCOUNTS: CloudAccount[] = [
	{ identityId: "acc-1", name: "Prod AWS", status: "connected" },
	{ identityId: "acc-2", name: "Staging AWS", status: "failed", lastError: "AssumeRole denied." },
];

/** A cloud connector holding `accounts` (by default one connected account and one failed one). */
function connector(accounts: CloudAccount[] = ACCOUNTS): ConnectorWithConnection {
	return {
		id: "c-1",
		slug: "aws",
		name: "AWS",
		description: "Amazon Web Services.",
		category: "cloud",
		auth_method: "iam_role",
		organization: "Amazon",
		icon_url: "/icons/aws/aws-32x32.png",
		docs_url: null,
		support_url: null,
		privacy_url: null,
		status: "active",
		sort_order: 0,
		created_at: null,
		updated_at: null,
		connected: true,
		connection_details: null,
		group: "clouds",
		accounts,
	};
}

/** The host's handlers; each a spy a test can read. */
function handlers(over: Partial<ManageConnectorActions> = {}): ManageConnectorActions {
	return {
		onConnect: vi.fn(),
		onInstallGitHub: vi.fn(),
		onDisconnect: vi.fn(),
		onReverify: vi.fn(async () => {}),
		onResetup: vi.fn(),
		onClose: vi.fn(),
		...over,
	};
}

/** Renders the manage window, open, for a manager unless `over` says otherwise. */
function renderSheet(
	over: { canManage?: boolean; offered?: boolean; accounts?: CloudAccount[]; actions?: Partial<ManageConnectorActions> } = {},
) {
	return render(
		<Dialog open>
			<ConnectDialogContent>
				<ConnectorManageView
					manageKey="aws"
					integration={connector(over.accounts)}
					accountId={null}
					canManage={over.canManage ?? true}
					offeredClouds={over.offered === false ? [] : ["aws"]}
					agents={undefined}
					agentsPending={false}
					projects={[]}
					orgName="Acme"
					orgSlug="acme"
					actions={handlers(over.actions)}
				/>
			</ConnectDialogContent>
		</Dialog>,
	);
}

/**
 * Finds a button by its expected accessible name (via `title` OR `aria-label` — either is a valid
 * source at this step), strips `title`, then re-asserts the SAME name. A control named only by
 * `title` loses its name here; one named by `aria-label` (or any other real mechanism) keeps it.
 */
function expectNamedWithoutTitleFallback(name: string): HTMLElement {
	const control = screen.getByRole("button", { name });
	control.removeAttribute("title");
	expect(control).toHaveAccessibleName(name);
	return control;
}

/** Opens one account's "…" menu (connectors redesign A: Rename, Re-verify, Re-run setup, Disconnect). */
async function openAccountMenu(user: ReturnType<typeof userEvent.setup>, account: string): Promise<void> {
	await user.click(screen.getByRole("button", { name: `Actions for ${account}` }));
	await screen.findByRole("menu");
}

describe("Connector manage window — account row controls are reachable by accessible name", () => {
	it("names each account's menu and Classify per account, independent of title", async () => {
		const user = userEvent.setup();
		const { container } = renderSheet();

		// No standing tag control in an account block (fidelity re-audit CON-2): the picker is
		// reached from the account's menu, and only then is its "Classify <account>" trigger drawn.
		expect(screen.queryByRole("button", { name: "Classify Prod AWS" })).toBeNull();
		await openAccountMenu(user, "Prod AWS");
		await user.click(screen.getByRole("menuitem", { name: "Classify…" }));
		// `ClassificationControl`'s `showPicker` gate depends on `useCanEditClassification`, an
		// async query — the compact "Classify" trigger isn't in the tree until it resolves.
		await waitFor(() =>
			expect(
				screen.getByRole("button", { name: "Classify Prod AWS" }),
			).toBeInTheDocument(),
		);

		// Two accounts, so "Actions"/"Classify" alone would be ambiguous — each name carries the
		// account, same as the board's Connect/Manage controls (#4439).
		expectNamedWithoutTitleFallback("Actions for Prod AWS");
		expectNamedWithoutTitleFallback("Classify Prod AWS");
		expectNamedWithoutTitleFallback("Actions for Staging AWS");

		// The failing account carries Re-verify in place, named for it.
		expectNamedWithoutTitleFallback("Re-verify Staging AWS");

		// The sweep, so the next icon-only control this sheet grows doesn't ship silently unnamed
		// just because nobody added it to the list above.
		expect(unnamedControls(container)).toEqual([]);

		// Every account can be re-verified (#6816), not only one that already failed: a role
		// changed in the cloud is checked from its menu.
		await openAccountMenu(user, "Prod AWS");
		for (const item of ["Rename", "Re-verify", "Disconnect"]) {
			expect(screen.getByRole("menuitem", { name: item })).toBeInTheDocument();
		}
	});

	it("names Save name and Cancel rename once a row enters edit mode, independent of title", async () => {
		const user = userEvent.setup();
		const { container } = renderSheet();

		// Save/Cancel don't exist until "Rename" is clicked — a conditional subtree a route-level
		// axe scan can never reach.
		expect(
			screen.queryByRole("button", { name: "Save name" }),
		).not.toBeInTheDocument();

		await openAccountMenu(user, "Prod AWS");
		await user.click(screen.getByRole("menuitem", { name: "Rename" }));

		// Exactly one row can be editing (`editingId` is a single id, not a set), so these two
		// names need no account in them to stay unique on the page.
		expectNamedWithoutTitleFallback("Save name");
		expectNamedWithoutTitleFallback("Cancel rename");

		// The sweep judges the tree with the classification picker drawn too: Staging AWS's, from its
		// menu, once `useCanEditClassification` settles.
		await openAccountMenu(user, "Staging AWS");
		await user.click(screen.getByRole("menuitem", { name: "Classify…" }));
		await waitFor(() =>
			expect(
				screen.getByRole("button", { name: "Classify Staging AWS" }),
			).toBeInTheDocument(),
		);
		expect(unnamedControls(container)).toEqual([]);
	});
});

describe("Connector manage window — renaming a cloud account (#6816)", () => {
	it("refuses an empty name under the field, and sends nothing", async () => {
		const user = userEvent.setup();
		renameCloudAccount.mockReset();
		renderSheet();

		await openAccountMenu(user, "Prod AWS");
		await user.click(screen.getByRole("menuitem", { name: "Rename" }));
		const field = screen.getByRole("textbox", { name: "Account name" });
		await user.clear(field);
		await user.click(screen.getByRole("button", { name: "Save name" }));

		expect(await screen.findByText("Name cannot be empty.")).toBeInTheDocument();
		expect(renameCloudAccount).not.toHaveBeenCalled();
		// The form is still open, with the field still there to correct.
		expect(screen.getByRole("textbox", { name: "Account name" })).toBeInTheDocument();
	});

	it("sends the trimmed name once and closes the form when the rename lands", async () => {
		const user = userEvent.setup();
		renameCloudAccount.mockReset();
		renameCloudAccount.mockResolvedValue({ ok: true, data: { identityId: "acc-1", name: "Production" } });
		renderSheet();

		await openAccountMenu(user, "Prod AWS");
		await user.click(screen.getByRole("menuitem", { name: "Rename" }));
		const field = screen.getByRole("textbox", { name: "Account name" });
		await user.clear(field);
		await user.type(field, "  Production {Enter}");

		await waitFor(() =>
			expect(renameCloudAccount).toHaveBeenCalledWith({ identityId: "acc-1", name: "Production" }),
		);
		expect(renameCloudAccount).toHaveBeenCalledTimes(1);
		await waitFor(() =>
			expect(screen.queryByRole("textbox", { name: "Account name" })).not.toBeInTheDocument(),
		);
	});

	it("keeps the form open with the server's sentence under the field when the name is refused", async () => {
		const user = userEvent.setup();
		renameCloudAccount.mockReset();
		renameCloudAccount.mockResolvedValue({
			ok: false,
			error: { kind: "validation", message: "Invalid input.", fields: { name: ["Keep the name under 120 characters."] } },
		});
		renderSheet();

		await openAccountMenu(user, "Prod AWS");
		await user.click(screen.getByRole("menuitem", { name: "Rename" }));
		const field = screen.getByRole("textbox", { name: "Account name" });
		await user.clear(field);
		await user.type(field, "Another{Enter}");

		expect(await screen.findByText("Keep the name under 120 characters.")).toBeInTheDocument();
		expect(screen.getByRole("textbox", { name: "Account name" })).toHaveValue("Another");
	});

	it("closes without a request when the name was not changed", async () => {
		const user = userEvent.setup();
		renameCloudAccount.mockReset();
		renderSheet();

		await openAccountMenu(user, "Prod AWS");
		await user.click(screen.getByRole("menuitem", { name: "Rename" }));
		await user.click(screen.getByRole("button", { name: "Save name" }));

		await waitFor(() =>
			expect(screen.queryByRole("textbox", { name: "Account name" })).not.toBeInTheDocument(),
		);
		expect(renameCloudAccount).not.toHaveBeenCalled();
	});
});

describe("Connector manage window — a viewer who may not manage connections (#6816)", () => {
	it("draws every changing control disabled with the reason, and says the window is read-only", async () => {
		const user = userEvent.setup();
		const { container } = renderSheet({ canManage: false });

		for (const name of ["Re-verify Staging AWS", "Add another account"]) {
			const control = screen.getByRole("button", { name });
			expect(control).toBeDisabled();
			expect(control).toHaveAccessibleDescription(MANAGE_DENIED_REASON);
		}
		expect(container.ownerDocument.querySelector('[data-slot="connector-read-only"]')).toHaveTextContent(
			MANAGE_DENIED_REASON,
		);
		// The menu still opens, so the reader sees what exists; every item in it is disabled, and the
		// read-only line above says why.
		await openAccountMenu(user, "Prod AWS");
		for (const item of ["Rename", "Re-verify", "Disconnect"]) {
			expect(screen.getByRole("menuitem", { name: item })).toHaveAttribute("aria-disabled", "true");
		}
	});
});

describe("Connector manage window — a cloud that takes no new connection (#6816)", () => {
	it("says why once, keeps the account's controls, and offers no way to add an account", async () => {
		const user = userEvent.setup();
		const { container } = renderSheet({ offered: false });

		expect(container.ownerDocument.querySelector('[data-slot="connector-not-offered"]')).toHaveTextContent(
			"AWS is not available for new projects in this release.",
		);
		expect(screen.queryByRole("button", { name: "Add another account" })).not.toBeInTheDocument();
		await openAccountMenu(user, "Prod AWS");
		for (const item of ["Rename", "Re-verify", "Disconnect"]) {
			expect(screen.getByRole("menuitem", { name: item })).not.toHaveAttribute("aria-disabled", "true");
		}
	});
});

// A failing account (or one whose trust still names the earlier shared subject, `needsResetup`)
// offers "Re-run setup" on its own row, and pressing it hands THAT account to the host (which opens
// the connect flow filled in for it). A healthy account offers no such action. The callout says
// what failed in plain words; the provider's own error stays behind "Show the provider's error".
const LEGACY: CloudAccount = {
	identityId: "acc-legacy",
	name: "Prod AWS",
	status: "failed",
	lastError: "This connection uses the old shared identity. Re-run setup to bind it to this organization.",
	needsResetup: true,
	setup: { roleArn: "arn:aws:iam::123456789012:role/AlethiaProvisionerRole" },
};
const OTHER_FAILURE: CloudAccount = {
	identityId: "acc-other",
	name: "Staging AWS",
	status: "failed",
	lastError: "AccessDenied",
	needsResetup: false,
};
const HEALTHY: CloudAccount = { identityId: "acc-ok", name: "Dev AWS", status: "connected" };

describe("Connector manage window — Re-run setup", () => {
	it("offers Re-run setup on the account that needs it, and hands that account over", async () => {
		const onResetup = vi.fn();
		renderSheet({ accounts: [LEGACY, OTHER_FAILURE, HEALTHY], actions: { onResetup } });
		const button = screen.getByRole("button", { name: "Re-run setup for Prod AWS" });
		await userEvent.click(button);
		expect(onResetup).toHaveBeenCalledTimes(1);
		expect(onResetup).toHaveBeenCalledWith(LEGACY);
		expect(screen.getAllByText("Alethia could not sign in through this role. Re-run the setup to recreate it, then re-verify.").length).toBe(2);
	});

	it("offers it on every failing account, and on no healthy one", () => {
		renderSheet({ accounts: [OTHER_FAILURE, HEALTHY] });
		expect(screen.getByRole("button", { name: "Re-run setup for Staging AWS" })).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Re-run setup for Dev AWS" })).toBeNull();
	});

	it("names the missing permissions, says when verification failed, and never says verified", () => {
		renderSheet({
			accounts: [
				{
					...OTHER_FAILURE,
					missingPermissions: ["eks:CreateCluster", "iam:PassRole"],
					testedAt: new Date(Date.now() - 4 * 60_000).toISOString(),
				},
			],
		});
		expect(
			screen.getByText(/missing 2 permissions Alethia needs to provision/),
		).toBeInTheDocument();
		expect(screen.getByText("eks:CreateCluster")).toBeInTheDocument();
		expect(screen.queryByText(/verified/)).toBeNull();
		// The raw provider error is kept, collapsed.
		expect(screen.getByText("Show the provider's error")).toBeInTheDocument();
	});

	it("is drawn disabled for a viewer who may not manage connections", () => {
		const onResetup = vi.fn();
		renderSheet({ accounts: [LEGACY], actions: { onResetup }, canManage: false });
		expect(screen.getByRole("button", { name: "Re-run setup for Prod AWS" })).toBeDisabled();
	});
});

// The "last checked" line under an account (fidelity re-audit 3): a healthy account read
// "verified in almost 10 years" from a timestamp ahead of the reader's clock. A future time prints
// nothing; a healthy account says when it was verified; a failing or degraded one when it was
// checked and when it last passed, or that it never passed (connectors mockup, grill D3).
describe("an account's last-check phrase", () => {
	const NOW = Date.parse("2026-12-29T12:00:00.000Z");
	const past = "2026-12-29T11:56:00.000Z";
	const passed = "2026-12-26T09:00:00.000Z";

	it("says verified for a healthy account, checked for a failing or degraded one", () => {
		expect(lastCheckPhrase({ status: "connected", testedAt: past, passedAt: past }, NOW)).toEqual({ checked: "verified" });
		expect(lastCheckPhrase({ status: "failed", testedAt: past, passedAt: passed }, NOW)).toEqual({
			checked: "checkedAt",
			passed: "lastPassed",
		});
		expect(lastCheckPhrase({ status: "degraded", testedAt: past, passedAt: passed }, NOW)).toEqual({
			checked: "checkedAt",
			passed: "lastPassed",
		});
		expect(lastCheckPhrase({ status: "testing", testedAt: past }, NOW)).toBeNull();
	});

	it("says never passed for a failing account with no passing check on record", () => {
		expect(lastCheckPhrase({ status: "failed", testedAt: past }, NOW)).toEqual({ checked: "checkedAt", passed: "neverPassed" });
		expect(lastCheckPhrase({ status: "degraded", testedAt: past }, NOW)).toEqual({ checked: "checkedAt", passed: "neverPassed" });
	});

	it("leaves out a last-passed time in the future rather than printing it or 'never'", () => {
		expect(lastCheckPhrase({ status: "failed", testedAt: past, passedAt: "2036-01-01T00:00:00.000Z" }, NOW)).toEqual({
			checked: "checkedAt",
		});
	});

	it("prints nothing for a time in the future, an unreadable one, or none", () => {
		expect(lastCheckPhrase({ status: "connected", testedAt: "2036-09-01T00:00:00.000Z" }, NOW)).toBeNull();
		expect(lastCheckPhrase({ status: "connected", testedAt: "not a time" }, NOW)).toBeNull();
		expect(lastCheckPhrase({ status: "connected" }, NOW)).toBeNull();
	});

	it("shows a degraded account's check and its provider error, collapsed", () => {
		renderSheet({
			accounts: [
				{
					identityId: "acc-lim",
					name: "Limited AWS",
					status: "degraded",
					missingPermissions: ["iam:PassRole"],
					lastError: "AccessDenied: iam:PassRole",
					testedAt: new Date(Date.now() - 4 * 60_000).toISOString(),
				},
			],
		});
		expect(screen.getAllByText(/\bchecked\b/).length).toBeGreaterThan(0);
		expect(screen.getByText("Show the provider's error")).toBeInTheDocument();
	});

	it("draws a failing account's check and its last pass on the account's line", () => {
		renderSheet({
			accounts: [
				{
					identityId: "acc-lim",
					name: "Limited AWS",
					status: "degraded",
					missingPermissions: ["iam:PassRole"],
					testedAt: new Date(Date.now() - 4 * 60_000).toISOString(),
					passedAt: new Date(Date.now() - 3 * 86_400_000).toISOString(),
				},
			],
		});
		expect(screen.getByText(/checked 4 minutes ago · last passed 3 days ago/)).toBeInTheDocument();
		expect(screen.queryByText(/never passed/)).toBeNull();
	});

	it("says never passed on a failing account no check ever passed", () => {
		renderSheet({
			accounts: [
				{
					identityId: "acc-new",
					name: "Sandbox GCP",
					status: "failed",
					lastError: "Permission denied",
					testedAt: new Date(Date.now() - 4 * 60_000).toISOString(),
				},
			],
		});
		expect(screen.getByText(/checked 4 minutes ago · never passed/)).toBeInTheDocument();
		expect(screen.queryByText(/verified/)).toBeNull();
	});

	it("says only verified on a healthy account", () => {
		const at = new Date(Date.now() - 2 * 3_600_000).toISOString();
		renderSheet({ accounts: [{ ...HEALTHY, testedAt: at, passedAt: at }] });
		expect(screen.getByText(/verified 2 hours ago/)).toBeInTheDocument();
		expect(screen.queryByText(/last passed|never passed/)).toBeNull();
	});
});
