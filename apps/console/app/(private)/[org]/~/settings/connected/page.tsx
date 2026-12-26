// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { redirect } from "next/navigation";
import { agentManageKey } from "@/components/connectors/connections";

/**
 * `/{org}/~/settings/connected` moved onto Connectors as its Agents group (redesign 2026-12-26). The
 * route stays as a redirect, so the links already out there (`routes_gen.go`, e-mails, consent and
 * approval pages of older builds) still land: on the Agents group, with `?selected=<grant>` opening
 * that connection's manage window.
 */
export default async function ConnectedAgentsRedirect({
	params,
	searchParams,
}: {
	params: Promise<{ org: string }>;
	searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
	const { org } = await params;
	const { selected } = await searchParams;
	const grant = typeof selected === "string" && /^[0-9a-f-]{36}$/i.test(selected) ? selected : null;
	const query = new URLSearchParams({ kind: "agents" });
	if (grant) query.set("connector", agentManageKey(grant));
	redirect(`/${encodeURIComponent(org)}/~/connectors?${query.toString()}`);
}
