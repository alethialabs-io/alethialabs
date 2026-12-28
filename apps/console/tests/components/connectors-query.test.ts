// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The page's pure catalogue rules for clouds a deployment does not offer (#6816): which connectors
// are listed, which take a new connection, and which the Add connection picker offers at all.

import { describe, expect, it } from "vitest";
import type { ConnectorWithConnection } from "@/app/server/actions/connectors";
import { acceptsNewConnections, listedConnectors, notPickable } from "@/components/connectors/connectors-query";

/** A catalog row with nothing connected; `over` makes it the connector a test needs. */
function connector(over: Partial<ConnectorWithConnection>): ConnectorWithConnection {
	return {
		id: `c-${over.slug ?? "datadog"}`,
		slug: "datadog",
		name: "Datadog",
		description: "Datadog.",
		category: "observability",
		auth_method: "api_key",
		organization: "Datadog, Inc.",
		icon_url: "/icons/datadog.png",
		docs_url: null,
		support_url: null,
		privacy_url: null,
		status: "active",
		sort_order: 0,
		created_at: null,
		updated_at: null,
		connected: false,
		connection_details: null,
		group: "observability",
		...over,
	};
}

const aws = connector({ slug: "aws", name: "AWS", category: "cloud", auth_method: "iam_role", group: "clouds" });
const far = connector({ slug: "farcloud", name: "Far Cloud", category: "cloud", auth_method: "ram_role", group: "clouds" });
const tokenCloud = connector({ slug: "tokencloud", name: "Token Cloud", category: "cloud", auth_method: "api_key", group: "clouds" });
const awsKeyless = connector({ slug: "ecr-xacct", category: "registry", auth_method: "iam_role", group: "registries" });
const farKeyless = connector({ slug: "far-secrets-xacct", category: "secrets", auth_method: "ram_role", group: "secrets" });
const tokenRegistry = connector({ slug: "tokencloud-registry", category: "registry", auth_method: "api_key", group: "registries" });
const github = connector({ slug: "github", category: "git", auth_method: "oauth", group: "source" });

/** The slugs of a list, in order. */
const slugs = (rows: ConnectorWithConnection[]) => rows.map((r) => r.slug);

describe("acceptsNewConnections", () => {
	it("is the offered set for a cloud, and always true for anything else", () => {
		expect(acceptsNewConnections(aws, ["aws"])).toBe(true);
		expect(acceptsNewConnections(far, ["aws"])).toBe(false);
		expect(acceptsNewConnections(far, [])).toBe(false);
		expect(acceptsNewConnections(farKeyless, [])).toBe(true);
		expect(acceptsNewConnections(github, [])).toBe(true);
	});
});

describe("listedConnectors", () => {
	it("leaves out a connector that signs in with the identity of a cloud that is not offered", () => {
		expect(slugs(listedConnectors([aws, awsKeyless, farKeyless, github], ["aws"]))).toEqual([
			"aws",
			"ecr-xacct",
			"github",
		]);
	});

	it("leaves it out even when that cloud's card is on the board for an existing account", () => {
		const rows = [aws, far, awsKeyless, farKeyless];
		expect(slugs(listedConnectors(rows, ["aws"]))).toEqual(["aws", "farcloud", "ecr-xacct"]);
	});

	it("lists it once the cloud is offered", () => {
		const rows = [aws, far, awsKeyless, farKeyless];
		expect(slugs(listedConnectors(rows, ["aws", "farcloud"]))).toEqual(slugs(rows));
	});

	it("never drops a connector that takes its own credential, whoever makes it", () => {
		// A registry that needs only a token is usable from any cluster, so a token cloud that is
		// not offered takes nothing with it.
		const rows = [aws, tokenCloud, tokenRegistry, github];
		expect(slugs(listedConnectors(rows, ["aws"]))).toEqual(slugs(rows));
	});

	it("never drops a cloud card: the read decides those", () => {
		expect(slugs(listedConnectors([far], []))).toEqual(["farcloud"]);
	});
});

describe("notPickable — the picker never lists a dead entry", () => {
	it("leaves out an entry that is not active", () => {
		expect(notPickable(connector({ status: "coming_soon" }), ["aws"], true)).toBe("coming_soon");
	});

	it("leaves out a cloud this deployment does not offer", () => {
		expect(notPickable(far, ["aws"], true)).toBe("not_offered");
		expect(notPickable(aws, ["aws"], true)).toBeNull();
	});

	it("leaves out a cloud or git flow this instance cannot run, but keeps GitHub's App setup", () => {
		expect(notPickable(aws, ["aws"], false)).toBe("not_configured");
		expect(notPickable(connector({ slug: "gitlab", category: "git", auth_method: "oauth", group: "source" }), [], false)).toBe(
			"not_configured",
		);
		expect(notPickable({ ...github, github_app: { kind: "not_configured" } }, [], false)).toBeNull();
	});

	it("keeps a connector that takes its own credential", () => {
		expect(notPickable(tokenRegistry, [], false)).toBeNull();
	});
});
