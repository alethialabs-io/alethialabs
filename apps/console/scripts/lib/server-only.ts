// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import * as nodeModule from "node:module";
import { pathToFileURL } from "node:url";

/**
 * Lets a tsx script load console modules that `import "server-only"`. That import is a marker Next.js
 * resolves when it bundles the server, and the package is not installed on its own, so outside Next
 * every module that reaches it fails with "Cannot find module 'server-only'" — however far down the
 * import chain it sits. This resolves it to Next's own empty build of it, the file Next maps it to on
 * the server, so the script runs the same code the server runs.
 *
 * Call it BEFORE the first import that can reach a server-only module, and load those modules with a
 * dynamic `import()` after it: tsx compiles a script to CommonJS, where static imports are required
 * before any statement of the script runs. Needs Node 22.15+ (`module.registerHooks`); an older Node
 * is refused with a message rather than a resolver error. Shared by every script that needs it
 * (billing:payment-holds, the CLI demo-token seed).
 */
export function resolveServerOnlyOutsideNext(scriptName: string): void {
	if (typeof nodeModule.registerHooks !== "function") {
		throw new Error(`${scriptName} needs Node 22.15 or later (module.registerHooks).`);
	}
	const empty = pathToFileURL(nodeModule.createRequire(import.meta.url).resolve("next/dist/compiled/server-only/empty.js")).href;
	nodeModule.registerHooks({
		resolve: (specifier, context, nextResolve) =>
			specifier === "server-only" ? { url: empty, shortCircuit: true } : nextResolve(specifier, context),
	});
}
