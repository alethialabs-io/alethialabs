# C12 — Copy and docs

**Goal.** Follow each docs page's commands verbatim, and check that every error message names a next
step. Documentation that is wrong is worse than none: it is read exactly when someone is trying to
do the thing. This charter also carries the CLI's every-command contract and the MCP tool listing,
because both are documented surfaces that can be checked against the code without a browser.

**Runs on.** Two halves.

- **Static half — the repository and CI artifacts.** No account, no spend, no runtime. It reads
  `apps/docs/content/**`, `docs/exercise/inventory.json`, the CLI's error registry
  (`apps/cli/pkg/clierr/registry.go`), the MCP surface (`apps/console/lib/ai/mcp/`), and the CI
  artifact `mcp-catalog` (`alethia mcp -o json`). It never builds Go or runs a suite on the Mac.
- **Live half — production test org (D1).** Run each page's commands verbatim with a signed-in CLI
  against the run's org; plans only, never `apply`.

## Steps

**Static half.**

1. **CLI commands in the docs resolve.** Every `alethia …` line in a docs code block names a command
   path in `inventory.cli.commands` (or a hidden literal), and a group is never shown as if it ran.
2. **CLI flags in the docs exist.** Every `--flag` on such a line is declared by that command, an
   ancestor's persistent flags, or the root. (The inventory's per-command flag list is not complete
   enough to answer this alone; confirm against `apps/cli/cmd/` before filing.)
3. **The MCP tool reference matches the server.** The tools in `apps/docs/content/docs/agents/` (the
   `read-tools`, `change-tools`, `approval-tools` and `access-tools` pages) and every count of tools in the docs match `inventory.mcp_remote`; every tool named in the docs
   as an MCP tool is one.
4. **The server instructions match what a token sees** (`MCP_SERVER_INSTRUCTIONS`, `server.ts`).
5. **Every CLI error code** in the registry has a docs entry and a message that names a next step.

**Live half.**

6. Run every command block of `get-started/`, `guides/` and `reference/cli/` verbatim in order.
7. Provoke each CLI error class once (wrong token, unknown project, missing flag) and read the message.
8. Read every console error and empty state met during C1–C11 for a next step.

## Oracle — broken when

- A documented command, flag, tool or count does not exist or differs from the code.
- A documented command fails when run verbatim on a fresh account.
- An error message names no next step.

## Severity guide

- `sev:2`: a getting-started page cannot be followed to the end (a journey blocked).
- `sev:3`: a reference page that is wrong (a missing tool, a wrong name); an error with no next step.
- `sev:4`: a miscount, wording.

## Refs

`surface: command` for a CLI path; `surface: tool` for an MCP tool. A docs page is not an inventory
surface, so the ref is the command or tool the page gets wrong, and the page goes in `evidence`.

**Becomes.** A docs-vs-code check in CI (`pnpm check:cli-surface` already holds the CLI half for
`<placeholder>` examples; the MCP tool reference has no such check yet).
