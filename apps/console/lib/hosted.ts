// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE single integration point for the private hosted package (#8063, epic #7972). It mirrors
// lib/enterprise.ts: the AGPL core never imports `@alethia/hosted` statically. This allowlisted
// file makes ONE tolerant load of it, in the same shape lib/enterprise.ts loads `@alethia/ee` (a
// `const` specifier and `createRequire(import.meta.url)` in one function, with the package listed in
// next.config.ts's `serverExternalPackages`, so the build emits a runtime require that misses
// cleanly when the package is absent; `decide()` says why that shape matters). It hands the package
// the capabilities core owns (HostedCore in @alethia/billing-api) and registers what it returns.
// scripts/check-ee-boundary.mjs allowlists ONLY this file to name the package inside the console's
// code; scripts/check-open-core-boundary.mjs allows this file and next.config.ts's external entry.
//
// WHEN IT LOADS. Only in a process with `ALETHIA_DEPLOYMENT_MODE=hosted`. A self-managed process
// never tries: the package is Alethia's own hosted invoicing and has no business on anyone else's
// instance.
//
// WHEN IT REFUSES TO START, and the trade-off this makes. A hosted process that silently fell back
// to "no invoicing" would stop issuing фактури, and the Art. 113(4) ЗДДС deadline does not wait.
// So the strict answer is "hosted and the package is not there ⇒ refuse to start". But the package
// does not exist yet, and production runs the PUBLIC image in hosted mode today, with the in-tree
// фактура code doing the issuing. Refusing on absence now would take production down. So:
//
//   · `ALETHIA_REQUIRE_HOSTED_MODULE=1` (set only by the future `console-hosted` overlay image,
//     #8065) makes absence fatal: the package missing, invalid, failing to register, or providing
//     no invoice documents refuses to start.
//   · Without it, absence is today's behaviour exactly: nothing is registered, and whatever the
//     in-tree code does is untouched. That is the window in which a hosted image built WITHOUT the
//     package would also start quietly. It is accepted on purpose and closes at the cutover, when
//     the overlay image sets the variable; it is not closed by this file alone.
//   · A package that IS installed but cannot be used (no `register`, `register` throws — which is
//     how a package built against another HOSTED_CORE_VERSION refuses — or a malformed invoice
//     port) refuses to start with or without the variable. So does a package that declares a
//     `BUILT_FOR_CORE_VERSION` this core cannot serve (VERSIONS below). The public image never contains the
//     package, so this cannot fire on production today, and a half-installed package is never a
//     state worth serving from.
//   · The variable set on a process that is NOT hosted also refuses: it says "this process must
//     issue documents", and a self-managed process never does.
//
// A value of the variable other than `1`, `0` or empty refuses too, so a typo (`true`, `yes`)
// cannot quietly mean "not required".
//
// VERSIONS (#7972, design 2026-12-03 §3.3). HostedCore version 2 added `now`, `vies`, `priorVies`,
// `directCard` and the union document store. A package built for version 1 compares `core.version`
// with 1 and refuses anything else, so this file reads the version the package declares
// (`BUILT_FOR_CORE_VERSION`) and offers it that version while it is in SUPPORTED_HOSTED_CORE_VERSIONS.
// The object is the same version-2 object either way: each version is a superset of the one before.
// A version-2 package accepts any core whose `supportedVersions` lists 2. So the console image and
// the re-pinned hosted package can land in either order.
//
// SHADOW MODE (design 2026-12-03 §3.4). `ALETHIA_HOSTED_SHADOW=1` loads and validates the package
// exactly as above, but registers it against a SHADOW core (lib/billing/shadow/recording-core.ts)
// and puts its port in the shadow slot, never the hosted one. The built-in port stays in effect; the
// package only computes documents beside it, through a core that cannot write. The shadow core
// answers only inside an experiment and refuses everything outside one. Shadow mode needs a package
// built for HostedCore version 2 or later, because version 1 reads its clock and VIES around core and
// so cannot be handed the live document's inputs. `ALETHIA_REQUIRE_HOSTED_MODULE=1` still makes a
// missing package fatal. The variable takes `1`, `0` or unset like the other, and refuses anything
// else; set on a process that is not hosted, it refuses too.
//
// Called once at boot from instrumentation.ts, which turns a thrown error into a refused start.
// The registration is kept on globalThis by lib/billing/invoice-documents.ts, so the route chunks
// that hold their own module instances see it as well.

import { createRequire } from "node:module";
import {
	HOSTED_CORE_VERSION,
	type HostedCore,
	type HostedModule,
	type HostedPackage,
	type InvoiceDocumentPort,
	negotiateHostedCoreVersion,
	SUPPORTED_HOSTED_CORE_VERSIONS,
} from "@alethia/billing-api";
import { deploymentMode } from "@/lib/billing/config";
import type { CreditNoteStore } from "@/lib/billing/factura/credit-note";
import type { FacturaStore } from "@/lib/billing/factura/issue";
import type { SweepStore } from "@/lib/billing/factura/sweeper";
import { registerInvoiceDocuments, registerShadowInvoiceDocuments } from "@/lib/billing/invoice-documents";
import { requireFromWorkingDirectory } from "@/lib/enterprise-require";

/** The environment variable that makes a missing or unusable hosted package fatal at boot. */
export const REQUIRE_HOSTED_MODULE_ENV = "ALETHIA_REQUIRE_HOSTED_MODULE";

/** The environment variable that registers the hosted package as the shadow candidate instead of in effect. */
export const HOSTED_SHADOW_ENV = "ALETHIA_HOSTED_SHADOW";

/** The first HostedCore version a shadow candidate may be built for (SHADOW MODE above). */
const SHADOW_MIN_CORE_VERSION = 2;

/** What the one-time load decided. Recorded as an outcome, like lib/enterprise.ts's EditionState. */
export type HostedState =
	| { kind: "not-hosted" }
	| { kind: "absent" }
	| { kind: "loaded"; invoiceDocuments: boolean; shadow?: true }
	| { kind: "failed"; error: Error };

/**
 * The document store this console hands a hosted package: the фактура, credit-note and sweep stores
 * in one object (HostedCore version 2). Their method names do not collide.
 */
export type ConsoleDocumentStore = FacturaStore & CreditNoteStore & SweepStore;

/** The HostedCore this console builds over its in-tree stores. */
export type ConsoleHostedCore = HostedCore<ConsoleDocumentStore>;

let state: HostedState | null = null;
let pending: Promise<HostedState> | null = null;

/** Reads a `1`/`0` switch: true for `1`, false for unset, empty or `0`, and throws for anything else. */
function readSwitch(name: string, meaning: string): boolean {
	const raw = (process.env[name] ?? "").trim();
	if (raw === "" || raw === "0") return false;
	if (raw === "1") return true;
	throw new Error(
		`${name} must be "1" or "0" (or unset); got an unrecognised value, so this process cannot tell ${meaning}.`,
	);
}

/** Reads the opt-in that makes a missing package fatal. */
function hostedModuleRequired(): boolean {
	return readSwitch(REQUIRE_HOSTED_MODULE_ENV, "whether it must issue invoice documents");
}

/** Reads the shadow switch. */
function hostedShadow(): boolean {
	return readSwitch(HOSTED_SHADOW_ENV, "whether the hosted package runs in effect or as the shadow candidate");
}

/** Whether an unknown error is Node's missing-module error for the hosted package itself. */
function isMissingHostedPackage(error: unknown, pkg: string): boolean {
	if (!(error instanceof Error)) return false;
	const code = "code" in error && typeof error.code === "string" ? error.code : undefined;
	const message = error.message.replaceAll("\\", "/");
	return (
		code === "MODULE_NOT_FOUND" &&
		(message.includes(`'${pkg}'`) ||
			message.includes(`"${pkg}"`) ||
			message.includes(`Cannot find module ${pkg}`) ||
			message.includes(`/${pkg}/`))
	);
}

/** Whether the dynamically loaded value exports `register(core)`. */
function isHostedPackage(value: unknown): value is HostedPackage<ConsoleDocumentStore> {
	return (
		typeof value === "object" &&
		value !== null &&
		"register" in value &&
		typeof value.register === "function"
	);
}

/** Whether a value has every operation of the invoice document port as a function. */
function isInvoiceDocumentPort(value: unknown): value is InvoiceDocumentPort {
	return (
		typeof value === "object" &&
		value !== null &&
		"issueForPaidInvoice" in value &&
		typeof value.issueForPaidInvoice === "function" &&
		"issueForRefund" in value &&
		typeof value.issueForRefund === "function" &&
		"issuedFor" in value &&
		typeof value.issuedFor === "function" &&
		"sweep" in value &&
		typeof value.sweep === "function"
	);
}

/** Whether `register` returned an object whose invoice port, when present, is well formed. */
function isHostedModule(value: unknown): value is HostedModule {
	if (typeof value !== "object" || value === null) return false;
	if (!("invoiceDocuments" in value) || value.invoiceDocuments === undefined) return true;
	return isInvoiceDocumentPort(value.invoiceDocuments);
}

/**
 * Builds what core injects into the hosted package, telling it `version` (the one the package was
 * built for, already negotiated). Imported lazily, so a process that never loads the package never
 * evaluates the фактура stores, the storage client or the Stripe client for it.
 */
export async function buildHostedCore(version: number = HOSTED_CORE_VERSION): Promise<ConsoleHostedCore> {
	const { dbFacturaStore, lookupPriorVies } = await import("@/lib/billing/factura/issue");
	const { dbCreditNoteStore } = await import("@/lib/billing/factura/credit-note");
	const { dbSweepStore } = await import("@/lib/billing/factura/sweeper");
	const { checkVatNumber } = await import("@/lib/billing/vies");
	const { nraEshopNumber } = await import("@/lib/billing/provider/direct-card");
	const { storage } = await import("@/lib/storage");
	const { INVOICE_PDF_BUCKET } = await import("@/lib/storage/invoice-pdf");
	const { ecbEurRate } = await import("@/lib/billing/ecb-rate");
	const { alertOperator } = await import("@/lib/billing/operator-alert");
	const { getStripe } = await import("@/lib/billing/stripe");
	const { log } = await import("@/lib/observability/log");
	const hostedLog = log.child({ component: "hosted" });
	// One object over the three stores. The credit-note store re-exports the фактура store's three
	// methods, so the order of the spread decides nothing; the фактура store goes last to say whose
	// they are.
	const documents: ConsoleDocumentStore = { ...dbSweepStore, ...dbCreditNoteStore, ...dbFacturaStore };
	return {
		version,
		supportedVersions: SUPPORTED_HOSTED_CORE_VERSIONS,
		documents,
		storage: {
			put: (key, body) => storage.put(INVOICE_PDF_BUCKET, key, body, "application/pdf"),
			get: (key) => storage.get(INVOICE_PDF_BUCKET, key),
		},
		async eurRate(currency, day) {
			// The ECB lookup takes the latest publication on or before the UTC date of `on`; noon UTC
			// is the same calendar day as `day` in every zone the supplier works in.
			const rate = await ecbEurRate(currency, new Date(`${day}T12:00:00Z`));
			return rate ? { rate: rate.eurPerUnit, source: rate.source } : null;
		},
		async alertOperator(alert) {
			// Core's operator alert collapses repeats on a typed subject, and the port's dedupe key has
			// no type. It rides the `stripe_customer` subject the in-tree фактура sweeper pages under
			// today, so a hosted page and an in-tree page about the same invoice share one throttle.
			await alertOperator({
				title: alert.title,
				summary: alert.body,
				subject: { type: "stripe_customer", id: alert.dedupeKey },
			});
		},
		stripe: () => getStripe(),
		log: {
			info: (message, fields) => hostedLog.info(message, { ...fields }),
			error: (message, fields) => hostedLog.error(message, { ...fields }),
		},
		now: () => new Date(),
		vies: (country, vatNumber) => checkVatNumber(country, vatNumber),
		priorVies: (orgId, vatNumber, stripeCustomerId) => lookupPriorVies(orgId, vatNumber, stripeCustomerId),
		directCard: { nraEshopNumber: () => nraEshopNumber() },
	};
}

/**
 * The HostedCore version to offer a loaded package: the one its `BUILT_FOR_CORE_VERSION` names, when
 * this core supports it. Throws, so the process refuses to start, for a version it cannot serve.
 */
export function hostedCoreVersionFor(mod: object, pkg: string): number {
	const builtFor: unknown = Reflect.get(mod, "BUILT_FOR_CORE_VERSION");
	const version = negotiateHostedCoreVersion(builtFor);
	if (version === null) {
		throw new Error(
			`${pkg} was built for HostedCore version ${String(builtFor)}, and this console serves ` +
				`${SUPPORTED_HOSTED_CORE_VERSIONS.join(", ")}. Rebuild it against this console's commit. Refusing to start.`,
		);
	}
	return version;
}

/** Loads, validates and registers the hosted package, deciding the state. Throws when it fails. */
async function decide(): Promise<HostedState> {
	const required = hostedModuleRequired();
	const shadow = hostedShadow();
	if (deploymentMode() !== "hosted") {
		if (required) {
			throw new Error(
				`${REQUIRE_HOSTED_MODULE_ENV}=1 is set but ALETHIA_DEPLOYMENT_MODE is not "hosted": this ` +
					"process was built to issue invoice documents and is configured never to. Refusing to start.",
			);
		}
		if (shadow) {
			throw new Error(
				`${HOSTED_SHADOW_ENV}=1 is set but ALETHIA_DEPLOYMENT_MODE is not "hosted": there is no issued ` +
					"document here to compare a candidate with. Refusing to start.",
			);
		}
		return { kind: "not-hosted" };
	}
	// THE LOAD, written exactly as lib/enterprise.ts's `loadEnterprise` writes it, and for a reason
	// that is about the build, not style (#8209). The specifier is a `const` in the SAME function as
	// the `createRequire(import.meta.url)(pkg)` call, so the bundler evaluates it to the package name,
	// sees that name in next.config.ts's `serverExternalPackages`, and emits a real runtime require.
	// #8191 passed the specifier into a helper as a PARAMETER: the bundler could not evaluate it,
	// replaced the call with a stub that throws "Cannot find module as expression is too dynamic",
	// and that stub threw from the instrumentation hook, so every production route answered 500. Do
	// not move this call into a helper, and do not drop the next.config.ts entry. The boot check in
	// ci.yml's `build-console` (scripts/ci/console-image-smoke.sh, hosted mode) is what catches it.
	const pkg = "@alethia/hosted";
	let mod: unknown;
	try {
		mod = createRequire(import.meta.url)(pkg);
	} catch (error) {
		if (!isMissingHostedPackage(error, pkg)) throw error;
		// lib/enterprise-require.ts says why the working directory is the second base.
		mod = requireFromWorkingDirectory(pkg);
	}
	if (mod === undefined) {
		if (required) {
			throw new Error(
				`${REQUIRE_HOSTED_MODULE_ENV}=1 but ${pkg} is not installed: this hosted process would issue ` +
					"no invoice documents (фактури). Refusing to start rather than run without them.",
			);
		}
		// Today's production: the public image in hosted mode, the in-tree фактура code issuing.
		return { kind: "absent" };
	}
	if (!isHostedPackage(mod)) {
		throw new Error(`${pkg} is installed but does not export register(core). Refusing to start.`);
	}
	const version = hostedCoreVersionFor(mod, pkg);
	let core: ConsoleHostedCore;
	if (shadow) {
		if (version < SHADOW_MIN_CORE_VERSION) {
			throw new Error(
				`${HOSTED_SHADOW_ENV}=1 but ${pkg} was built for HostedCore version ${version}: a shadow candidate ` +
					`must be built for version ${SHADOW_MIN_CORE_VERSION} or later, so its clock and VIES answer can be ` +
					"the live document's. Refusing to start.",
			);
		}
		const { dispatchingShadowCore } = await import("@/lib/billing/shadow/recording-core");
		core = dispatchingShadowCore(version);
	} else {
		core = await buildHostedCore(version);
	}
	const registered = mod.register(core);
	if (!isHostedModule(registered)) {
		throw new Error(
			`${pkg} register(core) returned no module, or an invoiceDocuments port without all four ` +
				"operations. Refusing to start.",
		);
	}
	const port = registered.invoiceDocuments;
	if (!port) {
		if (required) {
			throw new Error(
				`${REQUIRE_HOSTED_MODULE_ENV}=1 but ${pkg} provides no invoiceDocuments port: this hosted ` +
					"process would issue no invoice documents (фактури). Refusing to start.",
			);
		}
		return shadow ? { kind: "loaded", invoiceDocuments: false, shadow: true } : { kind: "loaded", invoiceDocuments: false };
	}
	if (shadow) {
		const upstream: unknown = Reflect.get(mod, "UPSTREAM_COMMIT");
		registerShadowInvoiceDocuments({
			port,
			candidate: { coreVersion: version, upstreamCommit: typeof upstream === "string" ? upstream : null },
		});
		return { kind: "loaded", invoiceDocuments: true, shadow: true };
	}
	registerInvoiceDocuments(port);
	return { kind: "loaded", invoiceDocuments: true };
}

/**
 * Decides the hosted module once per module instance and returns the outcome; a failed load is
 * rethrown on every later call, never degraded to "absent" (the lesson of lib/enterprise.ts, #6149).
 */
export async function loadHostedModule(): Promise<HostedState> {
	if (state?.kind === "failed") throw state.error;
	if (state) return state;
	pending ??= decide().then(
		(decided) => {
			state = decided;
			return decided;
		},
		(error: unknown) => {
			const failure = error instanceof Error ? error : new Error(String(error));
			state = { kind: "failed", error: failure };
			throw failure;
		},
	);
	return pending;
}

/** The decided state, or null before {@link loadHostedModule} has finished. Never throws. */
export function hostedState(): HostedState | null {
	return state;
}
