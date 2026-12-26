# Alethia — the operating contract

This file is what every instance reads before it acts. It holds **only** what you must know
*before* touching anything; everything else is one link away in the routing table at the end.

Keep it that way. It is verified by `pnpm check:docs-contract` (CI, `Authz / open-core guards`):
every path and `pnpm` script named here must exist, and no doc may recommend a command the
runtime guard blocks. It grew to 477 lines once and accumulated ~25 wrong statements — wrong
instructions here cost a wrong *action*, not just confusion.

Do not include any Co-Authored-By or attribution lines in commit messages.

---

## 1. Non-negotiables

- **Never commit or rebase in the main checkout (`app/`).** It is pinned to `dev` and shared by
  every session. One `git add -A` there once swept three features into one commit; a rebase is
  worse, because it moves the branch every other live session resolves against.
- **Never work in a worktree another live instance holds.** Check with `pnpm wt:who`.
- **Never push to `dev`, `staging` or `main`, and never open a feature PR into `staging` or
  `main`.** Feature work goes to `dev`. **Promotions are agents' work when green**: the
  `release/<sha>` → `main` PR that `.github/workflows/promote.yml` opens at a pinned green dev
  commit (the `staging` hop is retired — nothing merges into `staging` any more) merges with
  `gh pr merge <n> --merge --match-head-commit <head sha>`, which `.claude/hooks/guard-merge.sh`
  admits only when every check and every release-gate leg passed for exactly that head.
- **Infrastructure, production and paid services are yours when instructed — done properly.**
  `tofu apply`, prod dispatches, cloud writes, Stripe, Vercel and Cloudflare are not refused
  (maintainer, 2026-11-22). Do them the way an SRE would: `tofu plan -out=tfplan`, read and
  summarise the plan, then `tofu apply tfplan` — never a bare `apply` against a plan nobody read.
  Do not start such an operation on your own initiative; do it fully when told to.
- **Use secrets, never print them.** Raw tokens go through the credential broker:
  `pnpm creds <profile> -- <command>` (`pnpm creds --list`; `scripts/creds/profiles.json`). It
  puts values in the child's environment only and redacts its output. A missing value is stored
  by the maintainer with `! pnpm creds --set <profile>`. `.claude/hooks/guard-secrets.sh` refuses
  what would print one (`printenv`, `bash -x`, `cat .env`, a vault read to stdout, a pasted key).
- **Never run the app on this Mac.** See §3.
- **Never generate a migration on a stale branch, or in two worktrees at once.** See §5.
- **Escape hatches are the maintainer's, not yours**: `--no-verify`,
  `ALETHIA_ALLOW_MAIN_COMMIT`, `ALETHIA_ALLOW_FOREIGN_WT`, `ALETHIA_LOCAL_DEV`.

**What still stops you: the spend budget — and a deletion that cannot be backed up.** Everything else is delegated.
*Spend* is metered by `.claude/hooks/guard-spend.sh` against **EUR 80 per rolling 7 days**, shared
by every instance, in the ledger `~/.alethia/spend-ledger.jsonl` (`pnpm spend:status` prints the
window). Each priced action (a box bring-up, an e2e dispatch or rerun, a disposable hcloud create)
is charged before it runs — even if it then never runs — and a ledger that cannot be read or
written refuses the charge rather than skipping it. One that would cross the budget is refused —
that is the only spend refusal. Production dispatches are free; a workflow it cannot price is
charged a conservative EUR 1; the expensive cloud creates (clusters, instances, managed DBs) EUR 5
each; other cloud writes are free. An hcloud *mutation* without an explicit disposable `--context`
stays refused, because the default context on this Mac is another company's production. Reads are
NOT refused: a bare `hcloud server list` runs against that production project, so always pass
`--context alethia-e2e|alethia-sandbox` yourself. The budget
is a constant in the hook, so raising it is a reviewed PR. *Deletion* is
`.claude/hooks/guard-destroy.sh`, and it **backs up first, then allows**. Pushes that overwrite or
delete a remote ref (any push to dev/staging/main, force pushes, branch and tag deletes) fetch the
remote's copy into `refs/safety/remote/<ts>/…` (the server rulesets stay the real control); `gh
repo delete|archive` mirrors the repo and exports issues and PRs; `gh release delete` downloads it;
protected `gh api` writes GET the resource first; tfstate deletion and `tofu state rm|mv|push`
copy or `state pull` the state; a non-local `db:reset`/`db:migrate` is `pg_dump`ed (under the same
`pnpm creds` profile when wrapped in one); alethia docker volumes are tarred; an hcloud server
delete snapshots it, an EBS volume delete snapshots it, a `kubectl delete` exports the objects.
Those backups land in `~/.alethia/backups/<kind>/<UTC ts>/` with a MANIFEST saying how to restore —
`pnpm backups:ls` lists them. **A backup that fails refuses the command.** Still refused, because
nothing can be backed up: a GitHub secret no `pnpm creds` profile holds, RDS
`--skip-final-snapshot`, Secrets Manager `--force-delete-without-recovery`, an hcloud volume, a
target the guard cannot read, publishing a snapshot; and, as self-sabotage rather than an
instruction, credential directories and the repo's `.git`. Local git destruction
(`reset --hard`, `clean`, `checkout`/`restore`, `stash drop`, `worktree remove --force`, an `rm` in
a work tree) is **snapshotted first, then allowed**, under `refs/safety/<worktree>/<UTC timestamp>`
— restore steps are in `.claude/skills/dev/SKILL.md`, and a snapshot is restored as files, never
checked out as a branch. Tracked changes are always captured. Untracked files are captured within a
5000-file / 50 MB budget shared fairly across directories, and dependency caches never are.
`.githooks/pre-push` refuses any pushed commit written by the snapshot identity. Neither hook has an escape hatch.
Both parse gh's global flags before the subcommand, which the prefix `deny` rules in
`.claude/settings.json` cannot see past. A hook that CRASHES allows (no hook sets `onFailure: "block"`, so a guard bug never bricks
the shell); every refusal is an explicit exit.

## 2. One worktree per instance (enforced)

`pnpm wt <name>` creates `../wt-<name>` on `feat/<name>` off `dev`. Commit there, push, open a
PR into `dev`. `pnpm wt:ls` lists them · `pnpm wt:who` shows holders · `pnpm wt:rm <name>` ·
`pnpm wt:prune` sweeps landed ones (`--dry-run` previews) · `pnpm wt:dehydrate` gives back the
`node_modules` of the ones nobody holds · `pnpm wt:release` · `pnpm wt:steal <name>`.
`pnpm branch:prune` does the same for the *branches* they leave behind (also `--dry-run`); plain
`git branch -d` cannot, because it asks an ancestry question that a squash merge always answers "no".

A worktree is **owned** while you work in it. Creating, reusing, or writing into one takes a
lease (`scripts/lib/wt-lease.sh`) keyed on your Claude process. Another instance then cannot
reuse, remove, edit, or commit from it — it is told who holds it. Reads stay allowed
(`git -C ../wt-other log`). Leases release automatically when the instance exits.

*Why:* on 2026-07-26 a second instance was handed a live worktree ("already exists … Reusing
it") and committed the first instance's **uncommitted** work under its own message (#1247).

Worktrees are **de-hydrated** — no local `node_modules`. Run their checks with `pnpm env:check`.

Nothing used to put one *back* into that state. A tree that is abandoned but whose branch never
landed is invisible to `wt:prune` — which removes only LANDED, clean trees — so it sat there for
good (#4580). `pnpm wt:dehydrate [--dry-run]` reaps `node_modules` and nothing else: the tree, its
tracked files and its uncommitted work all stay, which is why it can touch the trees `wt:prune`
must refuse. The one other thing it clears is the reaped tree's own dead lease record, so a tree
that read `stale` in `wt:who` reads `free` afterwards. It never touches a tree a live instance
holds — *including yours*; `pnpm wt:release` first if you mean it.

**A live lease is not the only thing that spares a tree, and it never was enough** (#4609). `free`
means no lease was ever *taken*, not that nobody is there — leases are not taken outside
Claude/Codex, so a person working a tree by hand all afternoon looked identical to one abandoned in
July. And `stale` means the agent process is gone, not that nothing is running: an agent that exits
over a `pnpm install` **it started** leaves a stale lease above a live install. So the sweep also
asks how long ago the files were last written, and refuses a tree that is still warm: **1h for
`stale`** (the agent is provably gone, so this only has to outlast an install's quietest moment)
and **24h for `free`** (nothing has ruled out a person). `--min-idle-hours=N` replaces both with one
number and `0` disables the floor — the documented operator override, named on the command line so
it appears in whatever ran it. `wt:who` on this machine once listed a dozen trees as `LIVE` under a
real `claude` process idle for 138 hours: the liveness answer was correct and still useless, which
is why the question is now about the **files**. While it holds a tree the lock is a live foreign lease to everyone, so `git stash` — whose
stack is repo-wide — is refused for the duration of the sweep.

**Do not quote its byte figures as savings, and do not quote #4580's "~2 GB per tree" either — both
are `du`'s numbers.** pnpm here uses APFS clones, so a tree's `node_modules` is mostly references
into the pnpm store and a block is freed only when its **last** reference goes. Measured on one real
tree: `du` said 1996 MB, `df` moved **52 MB** — 38× out. That is the argument *for* the sweep, not
against it: dropping the last reference is the only thing that frees the shared blocks, and an
abandoned, un-prunable tree holds one forever. Run it across the dead trees, then `pnpm store
prune`, then read `df -h /` — which is the only thing that answers "did that help".

If you do have to install one — a generator such as `gen:go-enums` needs a real `node_modules` —
pass **`--frozen-lockfile`**. pnpm enables it in CI and leaves it OFF everywhere else, so a bare
`pnpm install` in a worktree re-resolves the dependency graph and can rewrite `pnpm-lock.yaml`.
That diff then rides into an unrelated PR, where nobody reviewing it is looking at the lockfile.

## 3. Running the app — the Mac is not a runtime

Everything that *runs* the product runs on the sandbox box, one environment per branch:

```
pnpm env:up      # this branch gets a database, storage, an OpenFGA store, a URL
pnpm env:push    # after editing — rsync the working tree  (--watch to automate)
pnpm env:logs    # tail the console  ← sign-in codes are printed here
pnpm env:status  # every env, who holds it, capacity
pnpm env:down    # RELEASE the slot when you're finished with the branch
```

The box and everything that drives it live in the private harness, cloned beside this checkout
at `../harness` (#8567): its IaC is `../harness/infra/sandbox`, its driver
`../harness/scripts/env.sh`. Every `pnpm env:*` name is a `scripts/harness.sh` shim that runs the
harness copy from your current checkout; without a `../harness` clone (a fork) it says the
command is maintainer-only and exits 69.

The box is **shared** with every other instance and the maintainer: 2 environments (a
measured memory ceiling — an env needs 5–7 GB). Take a slot only when you need a *running*
app — build, type-check, lint and unit tests do not need one — and release it when you are
done. Nothing is reclaimed automatically. If the box is down, restore it with `pnpm env:box`
**from the main checkout** and reap it when you finish — agents may, by ruling on #4483. Raw
`tofu apply` stays refused; only these two wrappers are open.

**Ask `pnpm env:status` what is there; do not assume a free slot.** This paragraph used to
promise that "`dev` permanently holds one as the integration env, leaving one branch slot",
and on 2026-09-08 that was false in both halves: `dev` held none, `https://dev.alethialabs.io`
404'd, and BOTH slots were taken by branch envs — one of them a registration with no session
behind it (#4350). An instance reading the old sentence would reason that one slot was free
when zero were, and would also treat `dev.alethialabs.io` as somewhere to check something
against. There is no standing integration env; whether one exists is a question for
`env:status`, which now distinguishes an env that is merely slow (`?-no-answer`) from a
registration with nothing running behind it (`?-not-running`).

The box bills by the hour it **exists**, running or idle — deleting it is the only thing
that stops the meter, so a box left up costs €69.49/mo against €0.72 reaped. Run
`pnpm env:reap --now` when you finish; `pnpm env:timer` makes that automatic after 90
idle minutes.

The local dev servers and the destructive resets are **blocked** by
`.claude/hooks/guard-runtime.sh`. Measured reason: the laptop sat at 92% disk and 86% swap with
`go build` failing on ENOSPC, and the containers were never the cost — `next dev` was.

Read **`.claude/skills/dev/SKILL.md`** before running anything. Still local: build,
type-check, lint, unit tests, git, read-only Docker.

## 4. Landing work

Open a **non-draft PR into `dev`**. Mergify (`.mergify.yml`) auto-queues every non-draft,
conflict-free dev PR **with no unresolved review threads**, and squash-merges it once the
**required checks** pass (`CI required` — ci.yml's aggregator, whose `needs:` list is the set of
CI jobs that gate — plus `contribution-legal`), validating each PR on its own branch — so you never merge against a
`dev` that moved under you. Keep WIP as a draft. On a conflict, rebase onto `origin/dev` and push;
it re-queues itself. Your PR's own run is CI's **fast lane**; the slow gating jobs (console images,
Integration, BYO Postgres, the qa leg) run only in the queue's batch, so their red arrives as a
dequeue, not on your push (`CONTRIBUTING.md`, "Two CI lanes").

**An unresolved review finding keeps a PR out of the queue, and RESOLVING IS A SEPARATE STEP FROM
FIXING.** A review is not a required check, so before #3498 the review and the merge raced by
construction and the review kept losing — five PRs squash-merged with their findings unaddressed,
one by four minutes. `#review-threads-unresolved = 0` closes that. Two consequences you will
otherwise hit:

- **Pushing the fix does not clear the gate.** A thread whose line has moved becomes *outdated*,
  not *resolved*, and outdated threads still count. Fix the code, push, then resolve the
  conversation — a PR that sits green and un-queued forever is usually this.
  `scripts/pr-threads.sh <pr>` lists what is still open (with the outdated ones marked, because
  they still count); `scripts/pr-threads.sh <pr> --resolve <thread-id>` closes one. `gh` has no
  built-in for this, so without that script the instruction above names an action you cannot
  perform. It resolves ONE id at a time on purpose: resolving them all in a batch is
  indistinguishable from dismissing the review, which is what the gate exists to prevent.
- **Only INLINE comments create threads.** A top-level PR comment does not, so a review posted as
  one summary comment gates nothing. That is a silent failure of the gate, not of the PR.

A change to that gate binds only once a promotion has carried it to `main` (Mergify reads its config
only from the default branch); until then, the only thing that actually holds a PR back is opening it
as a **draft**.

**Mergify merges every dev PR; you never do** (maintainer ruling 2026-11-23, enforced by
`.claude/hooks/guard-merge.sh`). A non-draft dev PR queues itself (`pull_request_rules` in
`.mergify.yml`) and is merged by `app/mergify` after the queue re-runs CI on it stacked on
everything ahead of it — the only check that sees two green PRs break each other. Do not run
`gh pr merge` on a dev PR and do not comment `@Mergifyio queue`: hand merges on 2026-11-23 also hid
that auto-queue was switched off. A green PR that has not queued is a bug to find (open threads,
the Mergify Merge Queue check's text), not a reason to merge around the queue. **A promotion merge** (`release/<sha> → main`, opened
by `.github/workflows/promote.yml` at one green dev commit and never moved — the `dev → staging` and
`staging → main` hops are retired and refused) **goes through
`.claude/hooks/guard-merge.sh`**:
`gh pr merge <n> --merge --match-head-commit <head sha>` (the guard refuses without it and prints the
exact command), never `--squash`, `--rebase`, `--auto` or `--delete-branch`, one merge per command,
and only once `gh pr checks <n>` shows nothing failed or pending and every `Release gate (<leg>)`
named in `.github/workflows/release-gate.yml` passed. A release-please PR into `main` (head
`release-please--branches--main--components--<c>`, author `app/alethia-labs-ci`, changing only the
files `release-please-config.json` says it writes) merges the same way under the same checks, and only
while `dev` holds no commit under that component that `main` lacks — merging earlier hides those
commits from release-please for good (`docs/releases/README.md`, "A release can miss a commit"). Any other
merge into this public repo's `main` is the maintainer's, and `--admin`, which bypasses the queue entirely,
is never yours, in any repo. Never merge a red PR.

**Every other `alethialabs-io` repo is different** (web, books, management, ops, hosted, harness, …):
there `main` is just the trunk, and agents merge green PRs into it (maintainer ruling 2026-12-01).
`guard-merge.sh` reads the PR's repository from the URL gh returns and admits
`gh pr merge <n> -R <owner/repo> --squash|--merge|--rebase --match-head-commit <head sha>` when every
check on exactly that head passed or was skipped, the PR is not a draft and not conflicting — never
with `--auto`.

**Claiming board work:** don't hand-pick. Read **`.claude/COORDINATION.md`** and run
`scripts/claim-work.sh --class backend`, then `pnpm wt` the printed slug. Build only within the
issue's `scope:` globs and reference `Closes #<n>` in the PR.

## 5. Database & migrations

The drizzle snapshot chain is **linear and un-mergeable**. Two branches that each run
`db:generate` off the same base produce two snapshots with the same parent — a permanent
collision that jams generation for everyone.

So: **rebase onto the target branch first**, and never generate in two worktrees at once
(`scripts/db-generate.sh` is lock-guarded and warns). If both your branch and the target added
a migration, delete yours, rebase, regenerate.

Full pipeline, JSONB typing and drizzle-zod: **`.claude/skills/db-pipeline/SKILL.md`**.

## 6. Code style

- Never use `any`. Use the real type, or `unknown` with narrowing.
- Never use `as` casts. Types are inferred from the Drizzle schema — there is no generated
  types file.
- Never use `Record<string, unknown>` for a JSONB field with a known shape; define the
  interface in `apps/console/types/jsonb.types.ts`.
- All functions get a brief JSDoc saying what they do.
- `react-hook-form` for all forms (never raw `useState`); `zod` for all user input.
- Group components by feature/domain (`components/connectors/`), not by type.
- Renamed component files are **deleted**, not left as re-exports.
- Tailwind + the shared shadcn/ui system in `@repo/ui` — import `@repo/ui/button`. There is no
  longer a `components/ui/` in the console (#2881 emptied it), and `components.json` points
  `aliases.ui` at `@repo/ui` so `shadcn add` cannot recreate one.
- The console has ONE chat-message family: `apps/console/components/ai-elements/`. Both the agent
  transcript and support threads render through it.
- Shared web code is **promoted** to `packages/<name>` (npm scope `@repo/*`), never duplicated
  across apps.
- Never start coding without a plan and explicit approval.

### The console's shared surface — reach for these BEFORE writing one

Each line below replaced between two and six hand-rolled copies. The rule is the same every
time: **if two pages disagree about how something looks or reads, the user is being told the
product is two products.**

| Need | Use | Never |
|---|---|---|
| A duration, date, size, quota or amount | `@repo/format` | a local `formatDate`, `toFixed`, or `/ 1024` |
| A page **title** | nothing — the sidebar entry and the breadcrumb already say it. `@repo/ui/page-toolbar` — `PageToolbar` — carries the count, the description and the actions | an `<h1>` naming the page |
| A **section** heading inside a page | `@repo/ui/section-heading` — `SectionHeading`, with `level` for the outline | a bespoke `<h2>` at whatever size that file chose |
| A font size | a `--text-ui-*` rung from `packages/brand/src/tokens.css` | `text-[13px]`, or the same number in any other unit |
| An empty list, tab or panel | `@repo/ui/empty` — `EmptyState` | a one-off centred div |
| A loading state | skeleton (known layout) · `MarkLoader` (unknown wait) · `Button pending` (an action, with its own verb) · `ThinkingIndicator` (agent) | a hand-rolled spinner (`Loader2`, `animate-spin`) |
| A status pill | `@repo/ui/status-badge` | a `<Badge>` plus a local colour map |
| A table | `DataTable`, or `@repo/ui/table` for shapes it cannot express | a `<div className="grid">` |
| A layer above the page | a `--z-*` token from `packages/brand/src/tokens.css` | a bare `z-50` or `z-[95]` |
| A list page: filters and paging | the console list standard, **both halves** — server-side filters and facets, and keyset paging (`useKeysetList` + `ListFooter`, or `DataTable keyset=`) | a per-page filter language; page numbers, `?page=`, "Show more" windows, a count pill |
| Telling the person an action's result | `outcome` on `useActionMutation` (`{ on: "screen" }` when the screen already shows it), `@repo/ui/notify` for the few toasts left, `Notice` / `InlineStatus` in place | `import … from "sonner"`, a success toast for what the screen shows, a toast that times out on an error |

Four of those deserve their reason stated, because the reason is what makes them stick:

**The console has no page titles.** The sidebar entry you clicked and the breadcrumb above the
content both say the page's name; a third saying earns nothing. What the breadcrumb does NOT carry
is the count, the description and the buttons — that is `PageToolbar`. A heading *inside* a page is
a separate, smaller thing and keeps its component. The test for the exceptions is **does anything
else on screen already name this?** — not "is there a breadcrumb": some are outside the shell where
there is neither breadcrumb nor sidebar (sign-in, the CLI hand-off, buying a plan), and the rest are
in-shell headings that say something other than the route's name (a question, an invitation, an
error). Each is a recorded decision in `apps/console/shared-surface-allowlist.yaml`.

**The type scale is derived, not designed.** The console carried hardcoded `text-[Npx]` across 23
values against a token file with no UI scale in it at all — the shared-surface guard measures how
many are left; the seven rungs are the seven bands those sites cluster into. The `ui-` prefix is
load-bearing — this ladder is denser than Tailwind's and must not be read as it: `text-ui-sm` is
12px, `text-sm` is 14px.

**Minutes are read by a person.** `0.943 minutes / 200 minutes` is a number the code happens to
hold, not an answer to "how much have I used". `formatMinutes` / `formatQuota` decide once —
`<1 min`, `47 min`, `2h 15m` — so a plan card and a usage table cannot disagree.

**A `<div className="grid">` is not a table.** It reads to a screen reader as a stack of
buttons. There were three shells and a fourth with no header row at all, so its columns were
unlabelled.

**The filter standard has a server half.** `apps/console/lib/query/README.md` is the client
half; `apps/console/lib/queries/` holds the `query*Page` builders and `facets.ts`. A facet's
counts come from the **unfiltered** universe — every builder issues a filtered rows pass and a
separate facet pass that sees only the scope predicates. Filter in memory and the option you
just picked disappears, which makes the filter bar un-un-selectable.

**The paging half is a keyset cursor, and lists carry no counts.** A list pages by the cursor its
`query*Page` builder returns (`apps/console/lib/queries/keyset.ts`), never by page number: there is
no `?page=`, `DataTable` has no page numbers or rows-per-page picker, and `PageToolbar` and
`SectionHeading` have no `count` (epic #7481, closed by #7496). A list's size is its rows, each
marked `data-list-item`. `pnpm check:filter-standard` enforces both halves; an unpaged list is
allowed only as a `bounded` decision in `apps/console/list-standard/` naming its server-side cap.

No stat-card strips.

The feedback row is `pnpm check:feedback` (rules F1–F6, debt in `scripts/feedback-allowlist.yaml`,
which can only fall); the rule behind it is "tell the person once, where they are looking, for as
long as it stays true".

`pnpm check:shared-surface` mechanises **seven of the first nine rows above, plus the stat-card ban**.
The tenth row, a loading state, is enforced separately by `pnpm check:no-adhoc-spinner`, which has no
allowlist. `check:shared-surface`
fails on `toFixed(`, `toLocaleDateString`, `toLocaleTimeString`, a hand-written `$` in front of an
interpolation (including one built from a variable or taken as a `prefix` prop), and a byte division
by 1024; on a raw `<h1>`, which is now a defect to DELETE rather than one to convert, and on a
hand-rolled `<h2>` through `<h6>` section heading; on a hardcoded font size (`text-[13px]`, any
length unit, variant prefix or not); on a centred one-off empty state (`text-center` with `py-6` or
more); on a `<Stat` cell and the `Stat` primitive behind it; on a raw stacking level of 40 or more,
variant prefix or not; and on a `grid-cols-[…]` used as a table.

It also fails on **an alpha applied to a text colour** — `text-muted-foreground/60`, `text-red-500/70`,
`text-foreground/[0.7]`, variant prefix or not — which is not one of the table's rows: the design system
has four named ink tiers and an alpha is a fifth that nobody chose, and at α=0.5 over the page
background the darkest reachable composite is 3.94:1, so the node cannot pass 4.5:1 from any
foreground (#4197). Use a named tier at full strength. An alpha on a **background** or a **border** is
ordinary design and is not read, and neither is `text-ui-sm/5` — that is a rung with its line height,
not an ink tier. This is also the **one rule that reads a file outside `apps/console`**: it runs over
`packages/ui/src` too, because the primitives every console filter bar renders through carried the
defect where no console-rooted scope could see it.

Three of those are stated precisely on purpose, because the imprecise version is wrong. **The
`<h1>` rule inverted in #3733** — it used to say "use `PageHeader`", it now says delete the heading,
and the eleven recorded decisions under it are the pages with no breadcrumb. **The font-size rule is
not "no `text-[…]`"** — that bracket also carries a colour, and `text-[color:var(--text-primary)]`
and `text-[var(--text-ui-lg)]` are both correct; what is matched is a value that STARTS with a
number and ends in a length unit. **The z-index rule is not "no bare `z-*`"** — `packages/brand/src/tokens.css` puts its in-flow lifts at 10/20/30
and its chrome at 100, so `z-10` is a real rung written without its name while `z-40`/`z-50` name a
level in the gap the scale leaves empty. **And the table rule is a SHAPE test, not a class-name
match**: a bracketed column template that is NOT behind a breakpoint, plus a row marker. A table's
columns are the same at every width, so `lg:grid-cols-[280px_1fr]` is a two-pane layout stacking on
a phone and is not a table.

Where each of those bounds runs to the edge of the rule rather than to the edge of what was measured,
that is deliberate: a guard whose cheapest escape route is to deepen the defect — demote the `<h2>`,
raise the padding, add a `md:` prefix, rewrite `text-[13px]` as `text-[0.8125rem]` — is worse than no
guard. The font-size matcher reads `rem`, `em`, `pt`, `ch` and `%` for exactly that reason, though
the console today uses none of them.

**Two rows stay prose, and the file says why**: `StatusBadge`, which has no negative form to match
("a page that should have shown a status pill and showed a `<Badge>`" is not a grep), and the filter
standard's server half, which is a behaviour and needs a unit test. A direct `date-fns` import, a
bare `.toLocaleString(`, an inline `fontSize:` and a class list split across two `cn()` arguments are
also unmatched, deliberately and each for its own stated reason. **Read the omissions in `scripts/check-shared-surface.mjs` rather than inferring
them from this list**: it states every one of them, with the exact token shape and the exact console
directories each matcher reaches, because an unstated exception is how the next reader concludes the
whole table is enforced.

The allowlist carries **two ledgers, and the difference is load-bearing**. `reason:` is a decision —
this surface is genuinely a different thing — and counts against `baseline`. `lifts:` is measured
drift that a named board issue will remove, and counts against `debt`. Both are checked in both
directions, so converting drift into a fix moves two numbers in one diff, and neither list may grow
silently. A `reason:` that means "we haven't got to it yet" is what the split exists to prevent.

Two further checks back up the section rather than restating it: `pnpm -F console check:dead-code`
fails on an unreferenced module or an unused dependency, and `pnpm -F console check:action-boundary`
on a server action that escapes its boundary.

**The CLI has its own shared-surface check, and it has no allowlist.** `pnpm check:cli-surface`
fails on any `<placeholder>` a CLI docs example makes the reader copy from another command, any
input-taking command with no interactive form, any `Mirrors the Go X` claim no test locks, and on
`apps/cli/cli-surface-allowlist.yaml` existing at all — #3664 deleted it, so a finding is fixed in
the command or the page, never excused.

## 7. The harness itself

Ten hooks run around every session (`.claude/settings.json`) — seven of them gate a tool call,
one reports after an edit, and two run at the session boundary. The two newest share their
command-text parser, `.claude/hooks/lib/cmdline.sh`:

| Hook | Event | What it does |
|---|---|---|
| `.claude/hooks/guard-worktree.sh` | PreToolUse · Bash + edits | Lease enforcement + no commits **or rebases** in the main checkout |
| `.claude/hooks/guard-runtime.sh` | PreToolUse · Bash | Blocks local dev servers and destructive resets |
| `.claude/hooks/guard-compose.sh` | PreToolUse · Bash | Blocks a raw `docker compose` bring-up |
| `.claude/hooks/guard-merge.sh` | PreToolUse · Bash | Resolves a PR's repository, base and head. In this public repo: `dev` is refused (the Mergify queue merges it); a green `release/<sha> → main` promotion (the app's PR, head on dev) or a green release-please PR into `main` whose author and files are release-please's may merge with `--merge`; anything else into `main` and any merge into the retired `staging` may not. In any other repo: a green, non-draft, non-conflicting PR may merge into any base with `--match-head-commit <head sha>`. `--admin` and an unresolvable repository are refused everywhere |
| `.claude/hooks/guard-spend.sh` | PreToolUse · Bash | Prices each spend action into `~/.alethia/spend-ledger.jsonl` and refuses one that crosses EUR 80 per rolling 7 days — its only refusal besides hcloud's wrong-account check and the ledger's own integrity |
| `.claude/hooks/guard-secrets.sh` | PreToolUse · Bash | Refuses a command whose effect is to PRINT a secret (env dumps, shell tracing, vault reads to stdout, credential files, a literal key) and names the `pnpm creds` form instead |
| `.claude/hooks/guard-destroy.sh` | PreToolUse · Bash | Backs up what a destructive command would destroy (remote refs, repos, releases, tfstate, databases, volumes, cloud resources) to `~/.alethia/backups/` or `refs/safety/`, then allows it; refuses only what it cannot back up |
| `.claude/hooks/check-migration-chain.sh` | PostToolUse · edits | Reports a forked drizzle snapshot chain at edit time, not at commit time |
| `.claude/hooks/session-runtime.sh` | SessionStart | Runtime banner, and warns when the harness you are running is stale |
| `.claude/hooks/session-cleanup.sh` | SessionStart · SessionEnd | Fast-forwards the main checkout, then sweeps landed worktrees and branches |

`session-cleanup.sh` is the hook that *acts* on what `session-runtime.sh` only warns about. It also
prunes `refs/safety/` snapshots older than 30 days. It is
**async on both events** — the worktree sweep is ~65s and the branch sweep runs into minutes, and a
session that will not start because a prune is walking 200 branches is worse than a tree swept one
session later. It adds no opinion about what is safe to delete: `worktree.sh --prune` and
`branch-prune.sh` make every such judgement, and both already refuse uncommitted work, unlanded
branches and trees a live instance holds. What it adds is a **census of what they refused** — those
trees are never reclaimed by any sweep, so a count is the only thing that keeps them visible.

At SessionEnd it runs `--quick`: the worktree sweep only. The branch sweep is skipped there because
nothing is waiting on the result and an async hook whose process is being torn down may not finish —
and a prune killed mid-flight can leave behind the lease it took. Two consequences worth knowing:
**Ctrl+C that interrupts a turn fires nothing** (no hook event exists for it; Ctrl+C that *exits* is
SessionEnd), and this must never be registered on `Stop`, which fires at the end of **every turn** —
that would prune worktrees out from under lanes that are still building in them.

Beyond the hooks, `.claude/settings.json` carries a **permission policy**. `deny` is absolute
— it beats any allow rule and any hook — and is narrow on purpose: wiping the shared compose
volumes, and reads or edits of credential files (`~/.aws`, `~/.ssh`, `.env`, the prod secrets
file), which back up the broker. Applies, destroys and protected-branch pushes are not denied
here; protected branches are enforced server-side by the rulesets, and guard-destroy backs up the remote ref before any push to one. `allow` pre-approves the routine read-only commands
so the prompts you do see are meaningful.

**A footgun worth knowing:** `guard-runtime.sh` matches **inside quotes**, deliberately — so
`sh -c "…"` cannot smuggle a blocked command past it. The cost is that merely *writing* a
blocked command into a file from a Bash heredoc is also refused. Use the Write/Edit tools for
that; they are not matched.

**The harness you run is the MAIN CHECKOUT's.** Hooks, `settings.json` and CLAUDE.md all
resolve through `$CLAUDE_PROJECT_DIR`, so a session working in a worktree is still gated by
`app/`'s copies. `app/` is pinned to `dev` but is not auto-pulled, so it drifts — and a fix
to a guard cannot take effect for the session that wrote it. The SessionStart banner warns
when this has happened; `git -C <main checkout> pull --ff-only` is the fix.

`.githooks/pre-commit` and `pre-push` are the second layer: they run at commit time with the
real working directory, and they also check the migration chain and SPDX headers.

### Codex harness

Codex uses the project layer in `.codex/`: `config.toml` enables autonomous routine execution
inside the trusted workspace, `hooks.json` adapts the guards above, and `rules/default.rules`
contains the small project command baseline. Run `pnpm codex:doctor` to validate the setup and
`pnpm codex:self-test` to exercise the guards and adapters.

The Codex hooks must be reviewed and trusted once with `/hooks` after first launch or whenever a
hook definition changes. This is a one-time hook trust step, not a per-command approval prompt.
After an implementation request, Codex may edit, run checks, commit, push the feature branch,
and open a PR into `dev` without asking again. The same protected actions remain blocked by the
Codex hooks and `.githooks/`; use `gh` CLI for GitHub delivery so it follows the repository policy.

Codex discovers the shared workflows through `.agents/skills/`. Those entries link to the
canonical `.claude/skills/` directories. Update the canonical skill and run
`pnpm codex:doctor`; do not fork or edit a linked copy.

## 8. Where the truth lives

| Topic | Source |
|---|---|
| **The MVP programme — what is proven, what is next, what is blocked on the maintainer** | **`PROGRAMME.md`** (read it first; its status half is generated, never typed) |
| The beta page ledger — each console page's stage (audited → frozen → tutorial) and its CLI/MCP parity | `docs/beta/pages/README.md` (generated from `docs/beta/pages/ledger.json` by `pnpm gen:page-ledger`) |
| Running the app, envs, the box | `.claude/skills/dev/SKILL.md`, `../harness/infra/sandbox/README.md` |
| Claiming work, the board, the autonomous loop | `.claude/COORDINATION.md` |
| DB pipeline, JSONB, drizzle-zod | `.claude/skills/db-pipeline/SKILL.md` |
| Per-component architecture (console · CLI · runner · core · packages · marketing · docs · admin · ee) | `ARCHITECTURE.md` |
| Testing bar, coverage gates | `TESTING.md` |
| Contributing, branch flow, CI | `CONTRIBUTING.md` |
| Docs style bar (Diátaxis + Vale) | `apps/docs/README.md`, `.claude/skills/alethia-docs/SKILL.md` |
| Security review before shipping | `.claude/skills/alethia-security-review/SKILL.md` |
| IaC rules | `infra/README.md` |
| Open-core boundary | `ee/README.md`, `LICENSING.md` |
| The verification gate (elench) | `ELENCH.md`, `packages/core/verify/README.md` |

**Working discipline** — reach for the right tool by default. Big or ambiguous task → decompose
onto the board (`.claude/skills/decompose/SKILL.md`). Any non-trivial plan → grill it first
(`.claude/skills/grilling/SKILL.md`). Unknowns → research against primary sources
(`.claude/skills/research/SKILL.md`). Security-sensitive change → run the security review.
Handing off → `.claude/skills/handoff/SKILL.md`. Module boundaries →
`.claude/skills/codebase-design/SKILL.md`.
