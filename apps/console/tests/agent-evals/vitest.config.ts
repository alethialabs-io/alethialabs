// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The agent eval project, tier 1 (AGT-L10, #6865): a headless agent over the real /api/mcp route,
// against real Postgres, graded on the rows it leaves. It needs the migrated database the
// integration suite uses, so it reuses that suite's setup (connection defaults, the
// `next-runtime-env` shim) and its `server-only` stub.
//
// Files are `*.agent-eval.ts`, so neither the unit run (`tests/**/*.test.ts`) nor the integration
// run (`tests/integration/**`) picks them up. CI runs them in .github/workflows/agent-evals.yml:
//   pnpm -C apps/console exec vitest run --config tests/agent-evals/vitest.config.ts

import path from "path";
import { defineConfig } from "vitest/config";

const consoleRoot = path.resolve(__dirname, "../..");

export default defineConfig({
	root: consoleRoot,
	css: { postcss: {} },
	test: {
		css: false,
		environment: "node",
		include: ["./tests/agent-evals/**/*.agent-eval.ts"],
		setupFiles: ["./tests/integration/setup.ts"],
		// Each scenario waits on jobs and approvals through wait_for_job, which polls every 2s.
		testTimeout: 120_000,
		hookTimeout: 60_000,
		fileParallelism: false,
	},
	resolve: {
		alias: {
			"@": consoleRoot,
			"server-only": path.resolve(consoleRoot, "tests/integration/server-only-stub.ts"),
		},
	},
});
