// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The tenancy fixtures of the router's `clusters.*` procedures. One file per router namespace, so a
// lane adding a read edits only its own feature's file (#8859); ../registry.ts composes them, and
// rpc-tenancy.shared.ts runs every fixture through both entry points in both editions.

import { type TenancyFeature, field, hasCluster, projectOf } from "../kit";

/** The `clusters.*` procedures' fixtures. */
export const feature: TenancyFeature = {
	namespace: "clusters",
	fixtures: {
		// #6122. Each org's cluster is under management (its environment has deployed), so a list that
		// served the wrong org — or both — names the other org's cluster by its row id.
		"clusters.list": {
			kind: "org-scoped",
			input: undefined,
			markers: (out, s) => ({ x: hasCluster(out, s.clusterX), y: hasCluster(out, s.clusterY) }),
		},
		// #6819: the filtered page over the same universe — its rows are the list's rows.
		"clusters.page": {
			kind: "org-scoped",
			input: {},
			// A keyset page (LST-3 #7485): each row wraps its cluster as `{ id, cluster }`.
			markers: (out, s) => {
				const rows = field(out, "rows");
				const clusters = Array.isArray(rows) ? rows.map((row: unknown) => field(row, "cluster")) : undefined;
				return { x: hasCluster(clusters, s.clusterX), y: hasCluster(clusters, s.clusterY) };
			},
		},
		// LST-3 (#7485): one cluster by its own id, for a `?selected=` link whose row is not loaded. The
		// same composed read as the page, narrowed: another org's cluster id answers null, never its row.
		"clusters.detail": {
			kind: "by-id",
			input: (s, org) => ({ clusterId: org === "x" ? s.clusterX : s.clusterY }),
			reveals: (out, s, org) => hasCluster([out], org === "x" ? s.clusterX : s.clusterY),
		},
		// A project's path to its first cluster (its Clusters page's empty state). Asked for another
		// org's project it answers null, never that project's facts.
		"clusters.firstRun": {
			kind: "by-id",
			input: (s, org) => ({ projectId: projectOf(s, org) }),
			reveals: (out, s, org) => field(field(out, "project"), "id") === projectOf(s, org),
		},
	},
};
