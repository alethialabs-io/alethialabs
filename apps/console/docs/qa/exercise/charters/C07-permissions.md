# C7 — Permissions

**Goal.** Walk the same journeys as `member`, `viewer` and an operator, and with MCP tokens of each
scope, and read the response of every refused action. The question is not only "is it refused" but
"does the refusal say why and what to do", and "is anything shown that cannot then be done".

**Runs on.** Production test org (D1). The member and viewer accounts are fresh plus-addressed
accounts invited into the run's org.

**Preconditions.** Invites into a Pro test org (inviting is a paid entitlement); MCP tokens with
scopes `read`, `read design`, `read design plan`, `read design plan apply`, and the `?readonly` URL.

## Steps

1. As each role, open every console route in the inventory and try every button.
2. As each role, run every CLI write command with `-o json`; record the exit code and the `code`.
3. With each MCP token, `tools/list`, then call each listed tool with a valid argument, and call one
   unlisted tool by name.
4. Compare: what the console shows enabled, what the CLI allows, what MCP lists, for the same role.
5. Read the MCP server's `instructions` with each token and check it names only listed tools.

## Oracle — broken when

- An action is shown enabled and then refused (it should be hidden or disabled with a reason).
- An action is refused on one surface and allowed on another for the same role.
- A refusal has no reason, a generic 500, or an exit code outside the registry
  (`apps/cli/pkg/clierr/registry.go`).
- An MCP token's `tools/list` includes a tool its scopes cannot call, or an unlisted tool can be called.
- The server instructions describe a tool the token cannot see.

## Severity guide

- `sev:1`: an action allowed that the role must not have — **security class**, private ledger only.
- `sev:2`: a role cannot do what it is documented to do.
- `sev:3`: shown-then-refused; a refusal with no next step.
- `sev:4`: copy of a refusal; instructions naming a hidden tool.

## Refs

`surface: route`, `command` or `tool`, whichever surface misbehaved; a cross-surface disagreement
names the one that is wrong and lists the others in `evidence`.

**Becomes.** A row of the MCP scope-refusal matrix (layer c) or an RBAC case in layer (a).
