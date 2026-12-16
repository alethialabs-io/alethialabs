# C3 — Hostile input

**Goal.** Put the values a careless or hostile user types into every text field, flag and tool
argument, and read what comes back. Nothing here is an attack on production: the values are inert
strings, and the oracle is whether the product names the problem or quietly mangles the value.

**Runs on.** Production test org (D1). The inputs are stored only in the test org's own rows.

**The value set** (each in every field, one at a time):

| Class | Value |
|---|---|
| Length | 10 000 characters; the empty string; one space |
| Direction | RTL text (`שלום עולם`), mixed LTR/RTL, a right-to-left override character |
| Emoji | a family emoji (multi-codepoint), a flag, a skin-tone modifier |
| Markup | `<b>bold</b>`, `<img src=x>` as plain text, a Markdown link |
| Metacharacters | `'; --`, `$(echo x)`, `` `x` ``, `../`, `%00`, a newline |
| Whitespace | leading and trailing spaces and tabs |
| Lookalikes | a Cyrillic `а` in a name that also exists with a Latin `a` |

## Steps

1. Console: every create and rename dialog (org, project, environment, team, role, token, support
   case), every search box and filter input, the canvas node and property fields.
2. CLI: the same values as positionals and flag values of every write command in
   `inventory.cli.commands` that takes a name, with `-o json` so the response is read exactly.
3. MCP: the same values as the string arguments of `create_project`, `apply_design_patch`,
   `validate_design`, `search_docs`, `send_feedback`.
4. Read each value back on every surface that shows it (list, detail, breadcrumb, CLI table, JSON).

## Oracle — broken when

- A value is accepted on one surface and refused on another (the zod schema and the Go validation
  disagree).
- A value is stored differently from how it was typed (trimmed on one surface, not on another;
  truncated without saying so).
- Markup renders as markup, or a layout breaks (overflow, a row twice its height, an unreadable
  breadcrumb).
- A refusal names no field, or a 500 instead of a 4xx with a reason.
- Two lookalike names can be told apart nowhere.

## Severity guide

- `sev:1`: markup executes, or a value reaches a shell or a query unescaped — **security class**: the
  finding goes to the private harness ledger only, never here.
- `sev:2`: a value that can be created and then cannot be edited, deleted or seen.
- `sev:3`: an unexplained 500, a broken layout, surfaces disagreeing on validity.
- `sev:4`: an unhelpful message, a missing length hint.

## Refs

`surface: route` for a console field; `surface: command` for a CLI path (`project create`);
`surface: tool` for an MCP argument. One validator wrong on ten fields is one finding with ten refs.

**Becomes.** A valid/invalid/edge row in the CLI matrix (layer b) or the MCP schema fuzz (layer c).
