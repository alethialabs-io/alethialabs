// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// A keyless account whose trust still names the earlier shared subject (`needsResetup`) offers
// "Re-run setup" on its own row in the manage sheet, and pressing it hands THAT account to the host
// (which opens the connect sheet filled in for it). Any other account — healthy, or failed for
// another reason — offers no such action.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render as rtlRender, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { CloudAccount, ConnectorWithConnection } from "@/app/server/actions/connectors";
import { ConnectorDetailSheet } from "@/components/connectors/connector-detail-sheet";

vi.mock("@/lib/rpc/client", async () => {
	const { fakeOrpc } = await import("@/tests/helpers/fake-orpc");
	return {
		orpc: fakeOrpc({
			"classification.canEdit": async () => false,
			"classification.assignments": async () => [],
			"classification.assignmentsForKind": async () => ({}),
			"classification.dimensions": async () => [],
		}).orpc,
	};
});
vi.mock("@/app/server/actions/identities", () => ({ renameCloudAccount: vi.fn() }));
vi.mock("@/app/server/actions/classification/assignments", () => ({
	assignClassification: vi.fn(),
	unassignClassification: vi.fn(),
}));
vi.mock("next/navigation", () => ({
	useParams: () => ({ org: "acme" }),
	useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));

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

/** An AWS connector holding the given accounts. */
function connector(accounts: CloudAccount[]): ConnectorWithConnection {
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

/** Renders the sheet for a manager (or not) with a resetup handler. */
function renderSheet(accounts: CloudAccount[], onResetupAccount: (a: CloudAccount) => void, canManage = true) {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	return rtlRender(
		<QueryClientProvider client={client}>
			<ConnectorDetailSheet
				integration={connector(accounts)}
				open
				onOpenChange={() => {}}
				canManage={canManage}
				onConnect={() => {}}
				onDisconnectConnector={() => {}}
				onDisconnectAccount={() => {}}
				onReverifyAccount={async () => {}}
				onResetupAccount={onResetupAccount}
			/>
		</QueryClientProvider>,
	);
}

describe("ConnectorDetailSheet — Re-run setup", () => {
	it("offers Re-run setup on the account that needs it, and hands that account over", async () => {
		const onResetup = vi.fn();
		renderSheet([LEGACY, OTHER_FAILURE, HEALTHY], onResetup);
		const button = screen.getByRole("button", { name: "Re-run setup for Prod AWS" });
		await userEvent.click(button);
		expect(onResetup).toHaveBeenCalledTimes(1);
		expect(onResetup).toHaveBeenCalledWith(LEGACY);
		expect(screen.getByText(LEGACY.lastError ?? "")).toBeInTheDocument();
	});

	it("offers it on no account that does not need it", () => {
		renderSheet([OTHER_FAILURE, HEALTHY], vi.fn());
		expect(screen.queryByRole("button", { name: /Re-run setup/ })).toBeNull();
	});

	it("is drawn disabled for a viewer who may not manage connections", () => {
		const onResetup = vi.fn();
		renderSheet([LEGACY], onResetup, false);
		expect(screen.getByRole("button", { name: "Re-run setup for Prod AWS" })).toBeDisabled();
	});
});
