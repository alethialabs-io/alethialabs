// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Connectors page's URL contract (redesign 2026-12-26): every overlay is a param, old links keep
// landing on the same filter, and `?disconnect=` never splits an agent's key.

import { describe, expect, it } from "vitest";
import {
	ADD_PARAM,
	CLOSE_ALL,
	CONNECT_PARAM,
	CONNECTOR_PARAM,
	DISCONNECT_PARAM,
	RETIRED_PARAMS,
	paramForDisconnect,
	retiredParamsPatch,
	parseDisconnect,
} from "@/components/connectors/connectors-url";
import { STEP_PARAM, WIZARD_PARAM } from "@/lib/query/view-url-params";

/** A param reader over a query string. */
const params = (query: string) => new URLSearchParams(query);

describe("retiredParamsPatch — an old link lands on the same filter", () => {
	it("reads ?type=cloud as the Clouds kind", () => {
		expect(retiredParamsPatch(params("type=cloud"))).toEqual({ kind: ["clouds"] });
	});

	it("reads ?groups= as kinds, chart repositories folded into registries", () => {
		expect(retiredParamsPatch(params("groups=source,chart_repos,registries,nonsense"))).toEqual({
			kind: ["source", "registries"],
		});
	});

	it("reads ?health= as State buckets, dropping buckets the list has no rows for", () => {
		expect(retiredParamsPatch(params("health=connected,attention,coming_soon"))).toEqual({ state: ["healthy", "attention"] });
		expect(retiredParamsPatch(params("health=disconnected"))).toBeNull();
	});

	it("lets the new params win over the old ones", () => {
		expect(retiredParamsPatch(params("kind=agents&groups=clouds&state=attention&health=connected"))).toBeNull();
	});

	it("is null for a link that carries none, and ?view= is simply retired", () => {
		expect(retiredParamsPatch(params("view=cards"))).toBeNull();
		expect(RETIRED_PARAMS).toEqual(expect.arrayContaining(["view", "type", "groups", "health", "vendors"]));
	});
});

describe("?disconnect=", () => {
	it("splits a cloud account's value into the connector and the identity", () => {
		expect(parseDisconnect("aws:id-1")).toEqual({ manageKey: "aws", accountId: "id-1" });
		expect(parseDisconnect(paramForDisconnect("aws", "id-1"))).toEqual({ manageKey: "aws", accountId: "id-1" });
	});

	it("reads a connector-wide value with no identity", () => {
		expect(parseDisconnect("datadog")).toEqual({ manageKey: "datadog", accountId: null });
		expect(paramForDisconnect("datadog", null)).toBe("datadog");
	});

	it("never splits an agent's key", () => {
		expect(parseDisconnect("agent:g-1")).toEqual({ manageKey: "agent:g-1", accountId: null });
	});

	it("is null when empty or naming no connector", () => {
		expect(parseDisconnect(null)).toBeNull();
		expect(parseDisconnect("")).toBeNull();
		expect(parseDisconnect(":id-1")).toBeNull();
	});
});

describe("CLOSE_ALL", () => {
	it("closes the picker, every flow (a cloud's wizard included), manage and disconnect", () => {
		for (const name of [ADD_PARAM, CONNECT_PARAM, WIZARD_PARAM, STEP_PARAM, CONNECTOR_PARAM, DISCONNECT_PARAM]) {
			expect(CLOSE_ALL[name]).toBeNull();
		}
	});
});
