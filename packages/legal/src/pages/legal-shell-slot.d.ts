// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The frame slot the legal pages render into.
 *
 * Five pages beside this file are hash-sealed: `LEGAL_DOCUMENTS[].contentHash` in
 * `../documents.ts` is the SHA-256 of each file's bytes, and every clickwrap acceptance stores it. So
 * their import lines cannot change, and each one imports its frame as
 * `import { LegalShell } from "@/components/legal/legal-shell"` — the path it had inside the
 * marketing app, where the pages were written. The unsealed pages beside them import it the same
 * way, so a site fills one slot for all of them.
 *
 * That import is therefore the contract a rendering site fulfils, not something this package ships:
 * the frame (header, footer, cross-links) is the site's, the text is the package's. A site that
 * renders `@alethialabs/legal/pages/<id>` resolves that one specifier to its own shell, e.g. in a
 * Next.js app: `turbopack.resolveAlias["@/components/legal/legal-shell"] = "./components/legal/legal-shell.tsx"`
 * (a tsconfig `paths` entry is not enough on its own: bundlers do not apply it inside node_modules).
 *
 * This declaration types that contract for the package's own type-check and release build. It is a
 * `.d.ts`, so it is neither compiled nor shipped; a consuming app type-checks against its real shell.
 */
declare module "@/components/legal/legal-shell" {
	import type { ReactNode } from "react";

	/** Props every legal page passes to the site's legal frame. */
	export interface LegalShellProps {
		/** Document title rendered as the page heading. */
		title: string;
		/** Human-readable "last updated" date shown under the title. */
		lastUpdated: string;
		/** Document body — plain semantic HTML (h2/h3/p/ul/a). */
		children: ReactNode;
	}

	/** The site's frame for one legal document. */
	export function LegalShell(props: LegalShellProps): ReactNode;
}
