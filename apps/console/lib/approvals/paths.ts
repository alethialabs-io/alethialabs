// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The approvals page's addresses, with no server imports, so a client component (a plan's job page,
// the inbox, the breadcrumb) links a request to where a person decides it. Two places decide one, and
// both open every request (approvals final design 2026-12-26 §7):
//
//   · the inbox with the request open: `/{org}/~/approvals?selected=<id>` (`?change=<id>` for an
//     access change);
//   · its full review: `/{org}/~/approvals/<id>` (`/{org}/~/approvals/changes/<id>`), where a destroy,
//     a plan over 25 resources and a production second-person review are approved.
//
// The org is in the path, so a link lands in the right org whichever one the person last used (G1).

import { SELECTION_PARAM } from "@/lib/query/view-url-params";

/** The inbox's param naming an open access change (the plan approvals' is `SELECTION_PARAM`). */
export const ACCESS_CHANGE_PARAM = "change";

/** `/{org}/~/approvals`, with the org encoded. */
function approvalsBase(orgSlug: string): string {
	return `/${encodeURIComponent(orgSlug)}/~/approvals`;
}

/**
 * The inbox's param naming its tab, and the one tab a link may name: a request that is no longer
 * waiting is a row of Decided, so a link to it opens there and the rail shows it beside its pane.
 */
const VIEW_PARAM = "view";
/** The tab a link to a decided request opens on. */
type InboxLinkTab = "decided";

/** `?view=<tab>&` for a link that names a tab, or nothing (the inbox opens on Waiting on you). */
function tabQuery(tab: InboxLinkTab | undefined): string {
	return tab ? `${VIEW_PARAM}=${tab}&` : "";
}

/**
 * The inbox in org `orgSlug` with approval `id` open (`?selected=<id>`, the list standard's
 * selected-row param), on tab `tab` when given. With no `id`, the inbox itself.
 */
export function approvalsPath(orgSlug: string, id?: string, tab?: InboxLinkTab): string {
	const base = approvalsBase(orgSlug);
	return id ? `${base}?${tabQuery(tab)}${SELECTION_PARAM}=${encodeURIComponent(id)}` : base;
}

/** The inbox in org `orgSlug` with access change `id` open (`?change=<id>`), on tab `tab` when given. */
export function accessChangeInboxPath(orgSlug: string, id: string, tab?: InboxLinkTab): string {
	return `${approvalsBase(orgSlug)}?${tabQuery(tab)}${ACCESS_CHANGE_PARAM}=${encodeURIComponent(id)}`;
}

/** The full review of approval `id` in org `orgSlug`. */
export function approvalReviewPath(orgSlug: string, id: string): string {
	return `${approvalsBase(orgSlug)}/${encodeURIComponent(id)}`;
}

/** The full review of access change `id` in org `orgSlug`. */
export function accessChangeReviewPath(orgSlug: string, id: string): string {
	return `${approvalsBase(orgSlug)}/changes/${encodeURIComponent(id)}`;
}
