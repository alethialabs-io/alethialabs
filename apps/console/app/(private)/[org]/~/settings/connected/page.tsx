// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { cloudListLabel } from "@repo/cloud-catalog";
import { redirect } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { agentManageKey } from "@/components/connectors/connections";
import { pageMetadata } from "@/lib/seo/page-metadata";

/** The tab title and description: the page this route now lands on, Connectors. */
export async function generateMetadata() {
	const t = await getTranslations("connectors.metadata");
	return pageMetadata({ title: t("title"), description: t("description", { clouds: cloudListLabel() }) });
}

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
