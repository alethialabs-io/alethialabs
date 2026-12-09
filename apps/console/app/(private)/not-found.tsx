// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE ORG 404 — AND WHY IT LIVES AT `(private)` RATHER THAN AT `[org]`.
//
// `[org]/layout.tsx` resolves the `{org}` slug and calls notFound() when it does not resolve. A
// segment's own `not-found.tsx` is handed to the LayoutRouter for that segment's CHILDREN slot
// (`next/dist/server/app-render/create-component-tree.js` — `notFoundElement` is passed only when
// `isChildrenRouteKey`), so it mounts INSIDE that segment's layout and cannot catch a throw from
// the layout itself. `[org]/not-found.tsx` therefore never saw the org's own failure: the throw
// unwound past it to `app/not-found.tsx`, and a bad org slug rendered the generic "Page not found"
// on all 38 routes beneath this layout (#3891, the same mechanism as #3880 one level down).
//
// The only boundary that can catch it sits at a segment STRICTLY ABOVE `[org]`, and `(private)` is
// that segment. A route group is a real layer of the loader tree — `next-app-loader` resolves the
// whole of FILE_TYPES, `not-found` included, from every layer's own directory — so this file needs
// no renames anywhere and no page below it has to learn to guard. The layout keeps throwing, which
// is what keeps the response a real HTTP 404 rather than a 200 with not-found content.
//
// `(private)/layout.tsx` returns its children bare, so this renders full-page. That is right: the
// org did not resolve, so there is no id to render the dashboard chrome with.
//
// Copy is deliberately non-leaky: an unknown org and a forbidden org read the same — we never
// disclose existence. It is the signed-off 404 form (spec §4, #7875): `[ 404 ]`, "Nothing here.",
// then the reason line, which is what tells this page apart from the root and project 404s (the
// e2e navigation-shell spec asserts it exactly). Nothing else under `(private)` calls notFound() outside `[org]` today, and
// `scripts/check-route-states.mjs` reports any layout that starts to.

import Link from "next/link";
import { useTranslations } from "next-intl";
import { ErrorState } from "@repo/ui/error-state";
import { Button } from "@repo/ui/button";

/** The 404 for an org slug that does not resolve — the boundary above `[org]/layout.tsx`. */
export default function PrivateNotFound() {
	const t = useTranslations("shell.errors");
	return (
		<ErrorState
			fullPage
			code="404"
			codeVariant="bracketed"
			title={t("nothingHere")}
			description={t("noOrg")}
			actions={
				// "Go home" is an `<a href>` and is announced as a link: `@repo/ui/button` gives a
				// `render` element with an `href` `role="link"` (#5444), so it needs no role of its
				// own. It must read the same on every 404 — a link here and a button on
				// `[org]/not-found.tsx` is the disagreement the shared-surface rule exists to prevent.
				<Button size="sm" nativeButton={false} render={<Link href="/" />}>
					{t("goHome")}
				</Button>
			}
		/>
	);
}
