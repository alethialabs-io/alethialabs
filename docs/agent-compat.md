<!-- SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io> -->
<!-- SPDX-License-Identifier: AGPL-3.0-only -->

# Agent client compatibility

This page tracks one question: **which MCP clients can use Alethia, and over which protocol
revision?** It is the record for spec §4.8 (management repo,
`spec/features/beta-2027-01-31/agent-surface.md`) and issue #6863.

**The rule for this page:** a cell says *passes* only when a named test or a recorded run proves
it, and the cell names that test or run. A blank cell means nobody has tested it. It does not mean
the thing fails, and it does not mean it works.

There are two surfaces:

- **The remote endpoint.** `POST /api/mcp` (`apps/console/app/api/mcp/route.ts`), Streamable HTTP
  with OAuth.
- **The local stdio server.** `alethia mcp` (`apps/cli/internal/mcp/server.go`), newline-delimited
  JSON-RPC that runs as the person signed in to the CLI.

## 1. The seven clients

Spec §4.8 names seven clients. Each one runs the same sequence against a running environment:
connect, OAuth with CIMD, list tools, a read call, `request_apply`, `wait_for_job`.

| Client | Version | Connect | OAuth (CIMD) | List tools | Read call | `request_apply` | `wait_for_job` |
|---|---|---|---|---|---|---|---|
| Claude Code | 2.1.332 (Claude Code) (`pnpm mcp:matrix`, 2026-11-28) | passed, revision 2026-07-28 | not tested: the script's relay sends a bearer | passed: 16 tools | passed: 13 projects | refused: {"error":"plan_not_approvable","message":"Something was built, deployed or destroyed on this environment after the approved plan. Run a new plan and request a new approval."} | n/a: request_apply returned no job or approval id |
| claude.ai / Claude Desktop | claude.ai web, custom connector (hand run by the maintainer, 2026-12-05) | passed, Streamable HTTP to `https://alethialabs.io/api/mcp` | not tested: claude.ai registered through Dynamic Client Registration (#8783), not CIMD; sign-in and consent passed | passed: the connector listed the server's tools | passed: read calls answered in chat | not tested | not tested |
| Cursor | | | | | | | |
| VS Code Copilot | | | | | | | |
| Codex CLI | codex-cli 0.154.0 (`pnpm mcp:matrix`, 2026-11-28) | passed, revision 2025-06-18 | not tested: the script's relay sends a bearer | passed: 16 tools | passed: 13 projects | refused: {"error":"plan_not_approvable","message":"Something was built, deployed or destroyed on this environment after the approved plan. Run a new plan and request a new approval."} | n/a: request_apply returned no job or approval id |
| Windsurf | | | | | | | |
| Gemini CLI | 0.71.1 (`pnpm mcp:matrix`, 2026-11-28) | passed, revision 2025-11-25 | not tested: the script's relay sends a bearer | not called: model auth unavailable (Gemini CLI asked for a browser sign-in, which a scripted run cannot answer); set GEMINI_API_KEY to run its model | not called: model auth unavailable (Gemini CLI asked for a browser sign-in, which a scripted run cannot answer); set GEMINI_API_KEY to run its model | not called: model auth unavailable (Gemini CLI asked for a browser sign-in, which a scripted run cannot answer); set GEMINI_API_KEY to run its model | n/a: request_apply was not called |

<!-- mcp-matrix:begin -->
The Claude Code, Codex CLI, Gemini CLI rows above came from `pnpm mcp:matrix` against `https://alethialabs.io/api/mcp` on 2026-11-28 (UTC), not from a hand run.
Each cell is what the server answered on the wire, read by the script's relay, not the model's
account of it. The JSON record of the run is kept outside the repo.
<!-- mcp-matrix:end -->

**Three rows are scripted.** `pnpm mcp:matrix` (`scripts/mcp-matrix.mjs`) runs Claude Code
(`claude -p`), Codex CLI (`codex exec`) and Gemini CLI (`gemini -p`) against a console URL and
rewrites those three rows, and the note above, with `--update-doc`. Each client's model gets the
same fixed sequence: list the tools, call `list_resources` for the projects, call `request_apply`
for a plan of a named project, and call `wait_for_job` when that returns an id. A refusal from
`request_apply` is a valid result and is recorded as `refused`. A client that is not installed is
skipped, and the note says so.

Two clients need more than the server's URL:

- **Codex CLI** 0.154 defers every MCP tool. No tool of the server is in the model's tool list, and
  the model can reach one only from JavaScript inside Codex's `exec` tool. Told to use only that
  server, the model often reported that the server had no tools, although `tools/list` had
  succeeded on the wire. The script sets `features.code_mode.direct_only_tool_namespaces` to
  `["mcp__alethia"]`, which puts the server's tools in the model's tool list.
- **Gemini CLI** 0.71 reads the server from a workspace `.gemini/settings.json` in the run's
  temporary directory. Its model needs its own credentials. Set `GEMINI_API_KEY` to run it. Without
  credentials, Gemini CLI asks to open a browser sign-in. The script stops the run at that prompt
  and records "model auth unavailable". It then runs `gemini mcp list`, which connects to the server
  without the model. So the connect cell is still Gemini's own handshake, but no tools are listed.

  The Gemini API is stricter than the other clients about tool schemas. It refuses a request whose
  function declarations contain a `$ref` loop that never passes an optional property, a nullable
  value or an array item that may be empty. Until #8148, the free-form JSON fields (for example
  `design` and `patch[].value` in the inputs, and `verify_result` in an output) were advertised as
  such a loop. A Gemini CLI run that had a model then failed its first model call
  with HTTP 400 ("ref loops are only supported if they include optional or nullable property
  values…"). The server now advertises those fields as `{}`, which accepts any JSON value, and
  still validates them as JSON on the server. `tests/mcp-compat/remote-route-conformance.test.ts`
  checks every listed input and output schema against this rule and checks each tool name against
  the Gemini function-name rule.

The cells come from the wire, not from the model's account of the run. Each client connects to a
relay that the script starts on `127.0.0.1` under a random path. The relay forwards each request to
`<console>/api/mcp` and reads the JSON-RPC: the revision that `initialize` agreed, the tools listed,
and each tool call's answer. The relay also adds the bearer token, so the clients never see it. That
is why the script does **not** test the "OAuth (CIMD)" column.

The token comes from one of two places. With `--login`, the script signs in to the console as its
own OAuth client, "Alethia MCP matrix". The console publishes that client's Client ID Metadata
Document at `<console>/api/oauth/clients/mcp-matrix.json`. The script opens your browser at the
consent screen, asks for the `read`, `plan` and `apply` scopes, and waits for you to click Allow. It
uses authorization code with PKCE (S256) and a listener on `127.0.0.1`, and keeps the access token in
memory for that one run. `--login` needs an https console. Without `--login`, the token comes from
`ALETHIA_MCP_TOKEN`. Either way it is never printed or written to a file, and it is redacted from the
JSON record. `/api/mcp` accepts only an OAuth access token issued for it (audience
`<console>/api/mcp`). It does not accept a CLI service token. The full record of a run, with each
client's version, exit code, wire log and last model message, goes to a JSON file outside the repo.
`--from <record.json>` rewrites this section from that file later.

```bash
pnpm mcp:matrix --login --url https://<console origin> --project <name> --update-doc
ALETHIA_MCP_TOKEN=… pnpm mcp:matrix --url https://<console origin> --project <name> --update-doc
pnpm mcp:matrix --self-test   # the relay, the summary and --login against built-in fakes; no client runs
```

The four GUI clients need hand runs. Each run needs the client, signed in to a real account, and a
running environment with a URL. CI has neither. The decision rule below is due **2026-12-04**.

The setup pages under `apps/docs/content/docs/agents/` (Claude Code, Claude, Cursor, VS Code,
Codex) say how to add the server to each client. No test checks those steps. Until a row above is
filled, they are instructions, not compatibility claims.

## 2. What CI proves: each surface, revision by revision

These tests post raw JSON-RPC in the wire format of each revision. They do not use an SDK client,
because the SDK's own client agrees with its server by construction. A pass means "a client that
speaks revision X gets these answers". It says nothing about any named client. The MCP SDK is
`@modelcontextprotocol/server` 2.4.0, the version pinned in `pnpm-lock.yaml`.

Tests cited as **R** are in `apps/console/tests/mcp-compat/remote-route-conformance.test.ts`.
Tests cited as **S** are in `apps/cli/internal/mcp/conformance_test.go`.

| Revision | Remote endpoint `/api/mcp` | Local stdio `alethia mcp` |
|---|---|---|
| 2026-07-28 | **Served.** Proven by R, "2026-07-28, the sequence spec §4.8 names": `server/discover` advertises exactly `2026-07-28` and the instructions. `tools/list` lists 19 tools, or 12 under `?readonly`, and fewer for a narrower token. A read call, `request_apply` and `wait_for_job` return their structured results. Bad arguments are refused. | **Served without a handshake.** Proven by S, `TestConformance_TheModernRevisionServesTheSequenceWithoutAHandshake`: `server/discover`, then `tools/list`, then `tools/call`, each with the `_meta` envelope. |
| 2025-11-25 | **Served, stateless.** Proven by R, "the 2025-era revisions are served, stateless": `initialize` agrees on 2025-11-25 and carries the instructions. Then `tools/list` lists 19 tools, a read call, `request_apply` and `wait_for_job` return their structured results, each as its own POST with no session. | **Served.** Proven by S, `TestConformance_EachHandshakeRevisionServesTheSequence/2025-11-25`: `initialize` agrees on 2025-11-25, then `tools/list` and `tools/call`. |
| 2025-06-18 | **Served, stateless**, the same way. Proven by R. | **Served.** Proven by S, `…/2025-06-18`. |
| 2025-03-26 | **Served, stateless**, the same way. After `initialize` the requests carry no `MCP-Protocol-Version` header, because that revision has none. Proven by R. | **Served.** Proven by S, `…/2025-03-26`. |
| 2024-11-05 | **Refused**, `400` and `-32022`, with `supported: ["2026-07-28"]`. Proven by R, "the 2024 revisions are refused". | **Not served.** `initialize` offers 2025-11-25, and under the 2025 lifecycle a client that cannot speak it disconnects. Proven by S, `TestConformance_A2024RevisionIsOfferedTheNewestHandshakeRevision`. |
| 2024-10-07 | **Refused**, same answer. Proven by R. | **Not served**, the same way. Proven by S. |

The remote endpoint serves the 2025-era revisions through the SDK's `legacy: "stateless"` fallback
(#7982): every POST is answered by a fresh server, with no session. It also has these properties,
all proven by R:

- A 2024 revision is refused whether it is named in the `MCP-Protocol-Version` header or only in the
  body of `initialize`, alone or in a batch. A `tools/list` that names a 2024 revision in its header
  is refused too, so leaving out the handshake does not get a 2024 client in.
- At a 2025 revision, `?readonly` lists 12 tools, a token without the `apply` scope is not listed
  `request_apply`, and bad arguments are refused. These are the same answers as at 2026-07-28.
- The 2025-era leg runs behind the same actor resolution. A request whose actor is refused gets the
  route's refusal, not an MCP answer.
- A 2025-era notification gets `202`.
- The route exports `POST` only, so no `GET` (SSE) or `DELETE` (session) handler exists.
- A modern envelope that names a revision the endpoint does not serve gets `-32022`, and so does
  one with no `MCP-Protocol-Version` header.
- The list of tested revisions covers every 2025-era revision that the SDK's
  `SUPPORTED_PROTOCOL_VERSIONS` names. When the SDK learns a new revision, R fails until someone
  adds it here.

**What the R tests stand in for.** OAuth, the actor and plan checks, and the tool handlers are
replaced with stand-ins. Those parts have their own tests: `tests/app/api/mcp-route-audience.test.ts`
and `tests/lib/ai/mcp/*`. The route module, the SDK handler with the route's own posture for each
era, and the real server with the declared tool contract are not stood in.

## 3. Discovery: what a client reads before it connects

`scripts/check-mcp-discovery.sh <base-url>` follows the chain a client follows. A POST to `/api/mcp`
without a token must answer `401`. The `resource_metadata` pointer in that answer must lead to the
RFC 9728 document. That document must name the RFC 8414 authorization server. The server metadata
must advertise CIMD (`client_id_metadata_document_supported`), PKCE `S256`, public clients (`none`)
and the five agent scopes. Every response must be JSON with CORS headers.
`scripts/check-mcp-discovery.sh --self-test` runs the same checks against a local fixture and
needs no deployment.

| Deployment | Date (UTC) | Result |
|---|---|---|
| `https://alethialabs.io` | 2026-11-27 | **Passed**, every check. The script also reported that no dynamic client registration endpoint is advertised. |
| `--self-test` fixture | 2026-11-27 | **Passed.** Removing `S256`, or one agent scope, from the fixture makes it fail. |

This is discovery only. Nothing here fetches a client's metadata document, shows the consent
screen or exchanges a code for a token. For any client, that part is still the "OAuth (CIMD)"
column in §1.

Because no dynamic client registration endpoint exists, a client that can register only through
DCR cannot connect without a pre-registered client id. The spec's rule covers this case: a client
that cannot use CIMD gets a pre-registered client id. Which clients that applies to is a §1
question.

## 4. The decision rule: what is known and what is not

Spec §4.8: *if any of the seven cannot complete the sequence against the modern-only route, the
route accepts legacy revisions (dual-era) and the conformance suite covers both; if a client cannot
use CIMD, it gets a pre-registered client id.*

The rule has been applied for the remote endpoint. Codex CLI 0.154 negotiated 2025-06-18 against
production, and its model saw no Alethia tools. So the route now serves both eras (#7982), the
change this section used to describe as the fallback. The missing tools had a second cause, in the
client: Codex defers MCP tools, so its model does not see them in its tool list (#8041, above).

The tests above settle these points:

- **Both surfaces serve both eras.** The remote endpoint and `alethia mcp` serve 2026-07-28 and the
  2025-era revisions 2025-11-25, 2025-06-18 and 2025-03-26 (§2). Neither serves a 2024 revision.
- **The 2025-era leg has the same checks.** OAuth, the scopes, the actor and the plan check run
  before the route decides which era it serves.

The tests do **not** settle this point: which of the seven clients complete the sequence, and which
use CIMD. Only the §1 runs can answer it.

## 5. Known gaps in the stdio server

These are open findings, not results:

- **No real client has driven it.** The same is true of the remote endpoint.

Two earlier findings are now fixed (#7941). Each fix has a test in S, and a one-line change to the
code makes that test fail:

- **It checks the envelope's revision.** A request whose envelope names a revision other than
  `2026-07-28` gets `-32022` before its method runs. The message is
  `Unsupported protocol version: <requested>`, and the data is
  `{"supported": ["2026-07-28"], "requested": "<requested>"}`. This is the same answer as the SDK's
  stdio entry and the remote endpoint. An envelope that names a 2025 revision is refused too.
  Proven by S, `TestConformance_AnEnvelopeNamingAnUnsupportedRevisionIsRefusedWithTheSupportedList`.
  An envelope with no client capabilities, or a version that is not a string, gets `-32602` with
  the key at fault. Proven by S, `TestConformance_AMalformedEnvelopeIsRefusedNamingTheKey`.
- **It sends the modern result metadata on every 2026-07-28 result.** That is `resultType:
  "complete"` and the server info under `_meta`. `tools/list` and `server/discover` also get
  `ttlMs: 0` and `cacheScope: "private"`. These are the values that the SDK's encode contract
  adds. A 2025-era result gets none of them. Proven by S,
  `TestConformance_EveryModernResultCarriesTheRevisionsResultMetadata`.

## Running the checks

```bash
# remote endpoint, one file (from apps/console)
npx vitest run tests/mcp-compat --maxWorkers=1
# stdio server (from apps/cli)
go test ./internal/mcp/ -run Conformance
# discovery: fixture, or a real deployment
scripts/check-mcp-discovery.sh --self-test
scripts/check-mcp-discovery.sh https://alethialabs.io
```

After you complete a client run, fill in its row in §1. Record the client's version and the date,
and add a link to the transcript or recording for each passed cell. A run with no record does not
count.
