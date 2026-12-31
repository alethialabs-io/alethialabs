"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The cluster route's own 404, and the ONE answer for a cluster that is not there: an id that cannot
// be a cluster (`page.tsx`, before any read) and a well-formed id whose read settles with no cluster
// the viewer can see (`ClusterRecord`) read the same. Non-leaky: an absent cluster and one in another
// organization, or in a project the viewer may not view, are indistinguishable. A `not-found` file
// receives no params, so the organization is read from the address.

import Link from "next/link";
import { useParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { Button } from "@repo/ui/button";
import { ErrorState } from "@repo/ui/error-state";
import { globalHref } from "@/lib/routing";

/** The cluster route's 404: the cluster is what is missing, and the way back is this org's clusters. */
export default function ClusterNotFound() {
	const { org } = useParams<{ org: string }>();
	const t = useTranslations("environments.clusters.record");
	return (
		<ErrorState
			code="404"
			codeVariant="bracketed"
			title={t("notFoundTitle")}
			description={t("notFoundDescription")}
			actions={
				<Button size="sm" nativeButton={false} render={<Link href={globalHref(org, "clusters")} />}>
					{t("notFoundBack")}
				</Button>
			}
		/>
	);
}
