// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { errorDigest, isExpectedRequestError } from "@/lib/errors";

/** Next.js server-startup hook. Runs once per app instance on the Node runtime. */
export async function register() {
	if (process.env.NEXT_RUNTIME !== "nodejs") return;
	const { log } = await import("@/lib/observability/log");
	const startupLog = log.child({ component: "instrumentation" });
	// Boot the OTel traces + metrics SDK FIRST so the global tracer/meter are registered
	// before any loop or request records a span/metric. Endpoint-gated: unset ⇒ a complete
	// no-op (no provider registered), so this never adds cost or a dependency. It patches
	// nothing (no auto-instrumentations), so the sibling loops below are unaffected.
	const { startOtel } = await import("@/lib/observability/otel");
	startOtel();
	// Sentry error tracking (DSN-gated: a complete no-op unless SENTRY_DSN is set — @sentry/nextjs is
	// not even imported). Booted AFTER OTel and configured to NOT install its own tracer/propagator
	// (skipOpenTelemetrySetup) so the OTel SDK above + the sibling loops below are untouched. Never
	// throws — a bad DSN degrades to no error tracking, it can't crash startup.
	if (process.env.SENTRY_DSN) {
		const { initSentryServer } = await import("@/lib/observability/sentry");
		await initSentryServer().catch((err) =>
			startupLog.error("sentry init failed", { component: "sentry", err }),
		);
	}
	// Instance secrets (#6803): in production, refuse to start while any of them holds a template
	// placeholder rather than a value generated for this install. The message names each variable and
	// how to generate it. A self-hosted instance then makes the full check (EDN-H2, #6902): every
	// value its edition needs present and of the right shape (lib/config/selfhost-secrets.ts says
	// when that applies). Neither message carries a value. A hosted production deployment also
	// refuses to start with the sign-in rate limits switched off (lib/config/auth.ts).
	if (process.env.NODE_ENV === "production") {
		const { assertInstanceSecrets } = await import("@/lib/crypto/secrets");
		const { assertAuthRateLimitSetting, authRateLimitSetting } = await import("@/lib/config/auth");
		const { assertSelfHostedConfig, selfHostedConfigCheckApplies } = await import(
			"@/lib/config/selfhost-secrets"
		);
		try {
			assertInstanceSecrets(process.env, ["BETTER_AUTH_SECRET"]);
			assertAuthRateLimitSetting(process.env);
			if (authRateLimitSetting(process.env) === "warn") {
				startupLog.warn("ALETHIA_AUTH_RATE_LIMIT=0: the sign-in rate limits are OFF in this production build", {
					component: "auth",
				});
			}
			if (selfHostedConfigCheckApplies(process.env)) assertSelfHostedConfig(process.env);
		} catch (err) {
			startupLog.error("configuration is not usable — refusing to start", {
				component: "secrets",
				err,
			});
			throw err;
		}
	}
	// Decide the edition at BOOT for this module instance (#6149, R2). A failed enterprise load used
	// to surface as one thrown request and then a silently community process serving every org
	// address from the personal scope. Bundled chunks can hold their own module instances, so this
	// does not decide for them — each still rethrows a failed load on every call (lib/enterprise.ts);
	// what this adds is a loud failure at startup, before the first request, in the common case.
	const { editionState, startEnterpriseWorkers } = await import("@/lib/enterprise");
	const edition = editionState();
	if (edition.kind === "failed") {
		startupLog.error("enterprise edition failed to load — refusing to start", {
			component: "edition",
			err: edition.error,
		});
		throw edition.error;
	}
	startupLog.info("edition decided", {
		component: "edition",
		edition: edition.kind === "community" ? `community (${edition.reason})` : "enterprise",
	});
	// The operator allowlist of OIDC issuers on a private network (#9008, lib/sso/private-issuers.ts):
	// a malformed value refuses to start, naming the entry, rather than leaving an origin the operator
	// listed silently refused; set on a hosted deployment, it is ignored with a warning.
	const { decidePrivateIssuersAtBoot } = await import("@/lib/sso/private-issuers");
	try {
		decidePrivateIssuersAtBoot();
	} catch (err) {
		startupLog.error("ALETHIA_SSO_PRIVATE_ISSUERS is not usable — refusing to start", { component: "sso", err });
		throw err;
	}
	// The enterprise modules' background loops (the audit-stream delivery worker, EDN-E8), started
	// once per process. The community edition has none, and neither has an enterprise build whose
	// modules start none — so until one is built this starts nothing.
	startEnterpriseWorkers();
	// Decide the private hosted package at BOOT (#8063). In hosted mode it is loaded and its invoice
	// document port registered; with ALETHIA_REQUIRE_HOSTED_MODULE=1 (the console-hosted image only) a
	// missing or unusable package refuses to start, because a hosted process issuing no фактури is the
	// failure that must never be silent. Without that variable a missing package changes nothing.
	const { loadHostedModule } = await import("@/lib/hosted");
	try {
		const hosted = await loadHostedModule();
		startupLog.info("hosted module decided", {
			component: "hosted",
			hosted:
				hosted.kind === "loaded"
					? `loaded (invoice documents: ${hosted.invoiceDocuments ? "yes" : "no"}${hosted.shadow ? ", as the shadow candidate" : ""})`
					: hosted.kind,
		});
	} catch (err) {
		startupLog.error("hosted module failed to load — refusing to start", { component: "hosted", err });
		throw err;
	}
	const { startStaleJobRecovery } = await import("@/lib/jobs/recovery");
	startStaleJobRecovery();
	// In-app fleet controller (sibling loop). Pools live in the DB; import any legacy
	// FLEET_POOLS env config once, then run the loop (a no-op tick when no pools exist).
	const { seedFleetPoolsFromEnv } = await import("@/lib/fleet/pools-db");
	await seedFleetPoolsFromEnv().catch((err) =>
		startupLog.error("pool seed failed", { component: "fleet", err }),
	);
	const { startFleetScaler } = await import("@/lib/fleet/scaler");
	startFleetScaler();
	// In-app alert-delivery retry sweep (self-hostable; no external cron).
	const { startAlertScheduler } = await import("@/lib/alerts/scheduler");
	startAlertScheduler();
	// The alert delivery gate hears billing and entitlements-ledger changes (a staff switch-off
	// included) and re-reads that organization at once, instead of up to a minute later.
	const { listenForPlanChanges } = await import("@/lib/alerts/plan-gate");
	listenForPlanChanges();
	// In-app connection sweep: keeps cloud health + the asset-inventory baseline fresh and backfills
	// never-synced connections (self-hostable; no external cron — the /api route stays for hosted).
	const { startConnectionSweeper } = await import("@/lib/cloud-providers/sweep");
	startConnectionSweeper();
	// In-app payment-hold sweeper (ADR 0002 §5.4): the REQUIRED scheduled caller that advances every due
	// payment hold under its payer's lease, raises the age alerts and sends the hold emails. It runs on
	// every instance; the lease serialises them (the /api/internal/payment-holds/sweep twin stays for hosted).
	const { startPaymentHoldSweeper } = await import("@/lib/billing/payment-holds/sweeper");
	startPaymentHoldSweeper();
	// In-app inbound support-email reconcile sweep (MAIL-L4 #7251): every 10 minutes, ingests support@
	// mail SES left in S3 that no notification delivered (the webhook was down, or the subscription did
	// not exist yet). Not started unless the ALETHIA_SUPPORT_INBOUND_* contract is fully configured.
	const { startSupportInboundSweeper } = await import("@/lib/support/inbound/sweep");
	startSupportInboundSweeper();
	// In-app access-change sweep (EDN-P1b #8743): every minute, records an access change request left
	// `approved` for over 5 minutes by an interrupted apply as `failed` (outcome: interrupted). It never
	// re-runs the write — the approver approves a new request instead.
	const { startAccessChangeSweeper } = await import("@/lib/approvals/access-change/sweep");
	startAccessChangeSweeper();
	// In-app reaper for OAuth clients that registered dynamically and never got a token (#8782): hourly,
	// counts only. The rule and its safety are lib/agents/oauth-client-reaper.ts.
	const { startOAuthClientReaper } = await import("@/lib/agents/oauth-client-reaper");
	startOAuthClientReaper();
	// In-app sweep of expired CLI idempotency keys (CLI-L11b #6932): hourly, counts only. A key is held
	// a day; an expired row already answers nothing, so the sweep only bounds the table.
	const { startCliIdempotencySweeper } = await import("@/lib/cli/idempotency-sweep");
	startCliIdempotencySweeper();
	// In-app capability refresh: keeps the per-tenant capabilities catalog (launchable regions +
	// instance-types) fresh via a hash-gated change-detector, and backfills never-synced connections
	// (self-hostable; the /api/internal/capabilities/sweep route stays for hosted).
	const { startCapabilitySweeper } = await import(
		"@/lib/cloud-providers/capabilities/sweep"
	);
	startCapabilitySweeper();
	// Orphan reclaim: deletes cloud resources an interrupted job created but never recorded in tofu
	// state (so no `destroy` can ever find them, and they bill forever). Report-only unless
	// ALETHIA_ORPHAN_RECLAIM is explicitly on — see lib/reclaim/guards.ts for why that is opt-in.
	const { startOrphanReclaim } = await import("@/lib/reclaim/sweep");
	startOrphanReclaim();
	// Supervised reconcile loop (B2c "keep proving it + self-heal + don't leak"): env-status
	// convergence backstop, periodic drift scheduler, ephemeral-env reaper, and retention GC —
	// each heartbeat-stamped. Sibling to the loops above; idempotent + safe across instances.
	const { startReconcileLoop } = await import("@/lib/reconcile/loop");
	startReconcileLoop();
	// Which invoice document implementation answers, read AFTER the built-in one has registered (the
	// reconcile loop imports it; the explicit import makes that independent of the loop). "hosted module
	// decided" above says the package loaded; this says it is the one in effect. The console-hosted
	// overlay's boot check asserts `hosted-package` here, because before #7972's two-slot fix the
	// built-in registration silently replaced the package's port right after the first line was logged.
	await import("@/lib/billing/factura/register");
	const { invoiceDocumentsSource, shadowInvoiceDocumentsSource } = await import("@/lib/billing/invoice-documents");
	// `shadow` says whether the hosted package runs beside the one in effect as a candidate that cannot
	// write (ALETHIA_HOSTED_SHADOW=1, lib/billing/shadow/): "in effect: built-in, shadow: hosted-package".
	startupLog.info("invoice documents in effect", {
		component: "hosted",
		invoiceDocuments: invoiceDocumentsSource(),
		shadow: shadowInvoiceDocumentsSource(),
	});
	// Independent loop-liveness watcher — raises the throttled degraded alerts on its OWN interval, not
	// hosted in any supervised loop, so a dead loop (incl. reconcile) can't mute alerting for all loops.
	const { startHeartbeatWatcher } = await import(
		"@/lib/observability/heartbeats"
	);
	startHeartbeatWatcher();
	// The console's change bus (#6115): one `alethia_change` LISTEN for this process, proved by a
	// NOTIFY round trip at boot and every 30 s (supervised — a deaf LISTEN turns /health degraded).
	const { startRealtimeBus } = await import("@/lib/realtime/self-test");
	startRealtimeBus();
	// Sync the static authz registry (permissions + built-in roles) — idempotent.
	const { seedAuthz } = await import("@/lib/authz/seed");
	await seedAuthz().catch((err) =>
		startupLog.error("seed failed", { component: "authz", err }),
	);
	// Mirror the model + grants into OpenFGA when the enterprise engine is active;
	// a no-op in the community build. Runs after the registry seed so grants exist.
	const { getTupleSync } = await import("@/lib/authz/tuple-sync");
	void getTupleSync()
		.backfill()
		.catch((err) =>
			startupLog.error("FGA backfill failed", { component: "authz", err }),
		);
}

/**
 * Captures the FULL server stack for any uncaught request error (Server Components, Route
 * Handlers, Server Actions). The dev overlay and terminal otherwise collapse app frames as
 * "ignore-listed", which hides the real throw site; this logs the error under `err`, through the
 * logger's `err` serializer (its type, message, stack and status fields, and its cause), plus the
 * digest, so a digest seen in the browser maps to an exact `file:line` here.
 */
export async function onRequestError(
	error: unknown,
	request: { path?: string; method?: string },
	context: { routePath?: string; routeType?: string },
): Promise<void> {
	const { log } = await import("@/lib/observability/log");
	const logger = log.child({ component: "onRequestError" });
	// Expected control flow (Next redirect()/notFound(), or the "no session" auth sentinel) is not a
	// bug — log it quietly and do NOT forward to error tracking, which it otherwise floods with
	// non-actionable noise (e.g. logged-out/crawler hits on authed routes throwing "Unauthorized").
	if (isExpectedRequestError(error)) {
		logger.debug("expected request error (not reported)", {
			method: request.method ?? "?",
			path: request.path ?? context.routePath ?? "?",
			digest: errorDigest(error) ?? "-",
		});
		return;
	}
	logger.error("uncaught request error", {
		method: request.method ?? "?",
		path: request.path ?? context.routePath ?? "?",
		route_type: context.routeType ?? "?",
		digest: errorDigest(error) ?? "-",
		err: error,
	});
	// Preserve the former product-analytics hook as a fail-closed no-op. Background contexts cannot
	// prove optional analytics consent, so server errors remain in structured logs and the separately
	// configured operational error tracker below.
	if (process.env.NEXT_RUNTIME === "nodejs") {
		const { captureServerException } = await import("@/lib/analytics/server");
		void captureServerException(error, {
			props: {
				path: request.path ?? context.routePath ?? "unknown",
				method: request.method ?? "unknown",
				routeType: context.routeType ?? "unknown",
				digest: errorDigest(error) ?? "",
			},
		});
		// Also forward to Sentry (→ self-hosted GlitchTip) when SENTRY_DSN is set. DSN-gated no-op
		// otherwise; fire-and-forget + best-effort so it never blocks or masks the original error.
		if (process.env.SENTRY_DSN) {
			const { captureServerError } = await import("@/lib/observability/sentry");
			void captureServerError(error, {
				path: request.path,
				method: request.method,
				routeType: context.routeType,
				routePath: context.routePath,
				digest: errorDigest(error),
			});
		}
	}
}
