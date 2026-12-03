---
name: dev
description: How to run the Alethia app — the console, its backends, a runner, or the E2E/browser flows. Use whenever you need a RUNNING app rather than a passing test: starting the console, reproducing a bug in the browser, checking a UI change, wiring Stripe/OAuth, or when a command like `pnpm dev:up` is blocked. The Mac is not a runtime; environments run on the sandbox box via `pnpm env:*`.
license: AGPL-3.0-only
---

# Running Alethia

**The Mac is not a runtime.** It keeps the editor, git, and the cheap checks (`tsc`,
`lint`, `vitest`). Everything that *runs the product* — the console, Postgres, OpenFGA,
object storage, runners — lives on a Hetzner sandbox box, one environment per branch,
served over HTTPS.

**The box lives in the private harness** (#8567), cloned beside this checkout at `../harness`:
its IaC is `../harness/infra/sandbox`, its driver `../harness/scripts/env.sh`, and the scripts that
run on the box `../harness/scripts/box/`. Every `pnpm env:*` below is a `scripts/harness.sh` shim
that runs that copy from your current checkout. Without a `../harness` clone (a fork) the shim says
the command is maintainer-only and exits 69 — build, type-check, lint and unit tests still run
locally. The harness's own `../harness/skills/box/SKILL.md` is the box's full manual.

This is not a preference. The laptop measured 92% disk and 86% swap with `go build`
failing on ENOSPC; `pnpm dev:up`, `pnpm dev:stack` and `pnpm compose:up` are blocked by
`.claude/hooks/guard-runtime.sh`.

## The loop

```bash
pnpm env:up          # this branch gets an env: database, storage, store, URL. Idempotent.
pnpm env:push        # after editing — rsync the working tree (uncommitted work included)
pnpm env:logs        # tail the console  ← SIGN-IN CODES ARE PRINTED HERE
pnpm env:open        # open it in a browser
pnpm env:down        # give the slot back when you're done with the branch
```

`env:up` prints the URL. Branch envs get a **slot** hostname —
`https://env1-dev.alethialabs.io`, `env2-dev…` — not a branch-named one, and
`pnpm env:status` shows which slot your branch holds.

That is not cosmetic. Cloudflare's Universal SSL covers the apex and **one** level of
subdomain, so `<slug>.dev.alethialabs.io` is outside the certificate and every request
fails the TLS handshake before it is sent. Only the integration env at
`dev.alethialabs.io` worked. One label deep, per slot, costs nothing and always resolves.

**There is no hot reload.** The sync is on command, so an edit on your Mac is invisible
to the box until `pnpm env:push`. If you are iterating tightly, run `pnpm env:push
--watch` in a second console (needs `brew install fswatch`).

## Signing in

No credential is copied to the box — every secret is minted there. That includes *not*
setting `ALETHIA_SES_REGION`, which makes `getEmailConfig()` return `ses: null` and
`sendEmail` **log** the message instead of sending it
(`packages/email/src/{config,send}.ts`).

So: request an email OTP, then read the six-digit code out of `pnpm env:logs`. This is
**verified working** on the live box, not a design intention.

**Social sign-in and Stripe webhooks only work on `dev.alethialabs.io`**, the primary
env. OAuth redirect URIs cannot contain wildcards, so they are registered against that
one hostname. Branch envs are email-OTP only. Don't debug "broken Google sign-in" on a
branch env — it was never wired.

## Provider test keys (billing on a branch env)

A minted `.env` carries no provider key, so billing is unconfigured on a branch env. Do not
append keys to the box-side `.env` over ssh. That is refused by policy. Use `pnpm env:set`:

```bash
# Paddle sandbox: secrets from the `paddle-sandbox` creds profile, plus non-secret values
pnpm env:set --profile paddle-sandbox --set PADDLE_ENVIRONMENT=sandbox --set BILLING_PROVIDER=paddle
# Stripe test: the profile holds STRIPE_API_KEY; the console reads STRIPE_SECRET_KEY
pnpm env:set --profile stripe-test --keys STRIPE_SECRET_KEY=STRIPE_API_KEY --set BILLING_PROVIDER=stripe
pnpm env:set --unset BILLING_PROVIDER         # remove a key
pnpm env:set --profile paddle-sandbox --dry-run   # check the values and list the names; send nothing
```

- **Secrets come only from a `pnpm creds` profile.** `--keys NAME` takes the profile var of the
  same name, and `--keys NAME=VAR` renames it. Without `--keys`, every var the profile lists is
  used. A value travels over ssh **stdin**, never on argv. Output names keys, never values. A
  missing profile value is stored by the maintainer: `! pnpm creds --set <profile>`. One run
  takes one profile. The repo's `paddle-sandbox` holds only `PADDLE_API_KEY`, so for the full
  Paddle set the maintainer creates a machine-local profile that holds all three:
  `! pnpm creds --set paddle-sandbox-billing PADDLE_API_KEY NEXT_PUBLIC_PADDLE_CLIENT_TOKEN PADDLE_WEBHOOK_SECRET`.
- **`--set NAME=VALUE` is for non-secret values only.** Price ids, `PADDLE_ENVIRONMENT`,
  `BILLING_PROVIDER` and flags are examples. A name ending in `KEY`, `SECRET` or `TOKEN` is
  refused on `--set`.
- **What it refuses:** a key name outside the provider set (`PADDLE_*`, `NEXT_PUBLIC_PADDLE_*`,
  `STRIPE_*`, `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY`, `BILLING_PROVIDER`, `NRA_ESHOP_NUMBER`).
  The release gate's market-waiver flag is not settable here: only `release-gate.yml` may set it.
  Any live-shaped value (`sk_live_`, `rk_live_`, `pk_live_`,
  `pdl_live_`, `live_`). A Paddle key that is not `pdl_sdbx_…`, or a client token that is not
  `test_…`. A Stripe key that is not `sk_test_`/`rk_test_` (`pk_test_` for publishable).
  A profile whose name contains `live` or `prod`. An env this instance does not hold, `dev`
  included unless the registry names you as its holder.
- **It restarts your console** so the new `.env` is read. `--no-restart` skips that. `env:push`
  does not reload `.env`, because the console sources it only at start.
- Stripe **webhooks** still reach only `dev.alethialabs.io` (see above). A branch env can
  create checkouts, but it receives no Stripe events.

## Browser tests

`pnpm env:test` runs Playwright **on the box** and rsyncs `playwright-report/` and
`test-results/` back into your worktree. It defaults to `--project=hero`, the project CI
gates on; pass another, e.g. `pnpm env:test --project=canvas`.

**They cannot run from your Mac against the public URL.** Sign-in scrapes the one-time code
out of the console's stdout, and that log exists only on the box
(`/var/log/alethia-<slug>.log`). The Playwright process has to read that file, so it has to
be the same machine. Browsers and their OS libraries install on first run, then cache.

`elench-live` and `elench-ai` **self-skip** on a branch env — the minted `.env` carries no
`ANTHROPIC_API_KEY` and no `ALETHIA_AI_MOCK`, deliberately. A skip is not a pass.

## Other things you may want

| Need | Command |
|---|---|
| `tsc` / `lint` / `vitest` for a worktree | `pnpm env:check` — worktrees are de-hydrated (no local `node_modules`) |
| **Browser tests** | `pnpm env:test` — Playwright on the box; report and traces come back to your worktree |
| A provisioning runner against your env | `pnpm env:runner` |
| A shell on the box | `pnpm env:ssh`, then `tmux attach -t alethia-<slug>` |
| Everything running, capacity, who holds what | `pnpm env:status` |
| A clean database | `pnpm env:up --fresh` — drops and recreates **only your** env's database |
| Provider TEST keys (Paddle sandbox, Stripe test) in your env | `pnpm env:set --profile <creds profile>` — see "Provider test keys" above |
| Local disk / Docker / worktree health | `pnpm dev:doctor` |

## Rules that will bite you

- **The box is SHARED — one box, one Postgres, one OpenFGA, for every instance and the
  maintainer.** It caps at **2** environments. That is a hard memory budget, not a
  policy: an env floors at **5.2 GB** and reaches **~7 GB** after a browser run (measured
  on the box; the earlier "~2–3 GB" was a guess, and wrong by 3x), against 15.6 GB of
  RAM. A third env OOMs the box. The next one is refused with a list of who holds it —
  nothing is ever evicted automatically, because a silent swap kills someone else's run.
  **There is no standing integration env, so do not assume a slot is free** — this bullet
  used to promise that "`dev` permanently holds one as the integration env at
  `dev.alethialabs.io`, so there is one branch slot for everyone else", and on 2026-09-08
  `dev` held none, `dev.alethialabs.io` 404'd, and BOTH slots were branch envs — one of
  them a registration with nothing running behind it (#4350). Ask `pnpm env:status`, which
  now separates an env that is merely slow (`?-no-answer`) from one with no session at all
  (`?-not-running`).
- **Take a slot only when you need a RUNNING app** — reproducing a bug, checking UI,
  testing auth. Building, type-checking, linting and unit tests do not need one. With
  one shared branch slot this is now a courtesy to whoever is waiting, not just tidiness.
- **`pnpm env:down` before you finish with a branch.** Nothing reclaims it for you.
- **The box costs money by the hour it EXISTS, running or idle.** Deleting it is the only
  thing that stops the meter — €69.49/mo left up 24/7 against **€0.72/mo reaped**. So
  `pnpm env:reap --now` when you finish for the day, and if the box is up and idle it is
  costing money right now. `pnpm env:timer` installs a launchd job that reaps it after
  90 idle minutes; the session banner warns once the box has been up 12h.
- **REAPING DELETES THE BOX FOR EVERYONE — check `pnpm env:status` first.** Every
  environment on it goes: the slot, the database, the OpenFGA store, the tunnel. `env:box`
  restores the *box*, not the envs. `env:reap` prints what it is about to destroy, and
  then refuses in two cases:
  - **someone else's env was touched in the last 60 minutes** — refused, and `--now` is
    not a way around it. Ask them to `pnpm env:down`, or wait for it to go idle.
  - **your own env is still live** — also refused, because it dies too. Release it with
    `pnpm env:down` and reap, or say you meant both: `pnpm env:reap --now --include-mine`.

  `pnpm env:reap --dry-run` decides and prints without touching anything, and works from a
  worktree. Until 2026-09-02 that first refusal could not fire between two instances on one
  Mac: ownership was recorded as `user@host`, which every agent, worktree and shell here
  shares. It is now the same instance identity `pnpm wt:who` uses, so `env:status` marks
  which env is **← you**, and an environment written before the fix carries a bare
  `user@host` owner that is deliberately counted as **someone else's** — `pnpm env:up`
  rewrites it, `pnpm env:down` releases it (#3841).
- **Never `docker compose down -v` or `pnpm db:reset`.** `docker-compose.yml` pins
  `name: alethia`, so those delete the volumes *every* window is using. Blocked.
- **Never run `docker compose` from an env's tree on the box.** Each env is a different
  checkout; a branch that touched the compose file would re-converge the shared
  containers under every other env. `../harness/scripts/box/env-shared.sh` owns the shared tier.
- **Never build fleet runner images on the box.** `pnpm env:runner` uses `MODE=native`
  deliberately — an image built for the wrong architecture is what churned ~100 fleet
  VMs in 8 hours.
- **The box is billed BY THE HOUR, and only while it exists.** A stopped Hetzner server
  bills in full — *"you pay for a server for as long as it exists, regardless of whether
  it is turned on or not"* — so removing it is the only thing that stops the meter. On
  cpx42 that is **69.49 EUR/mo left up 24/7 against 0.72 reaped**, and it is not
  hypothetical: the box ran continuously for its first day because nothing stopped it.
- **Reaping is automatic if someone installed the timer — check, do not assume.**
  `pnpm env:timer status` says whether it is loaded; `pnpm env:timer` installs it (launchd,
  every 30 min, reaps after 90 idle minutes). It is a per-machine opt-in, so on a fresh
  machine there is nothing scheduled. Either way run `pnpm env:reap --now` when you finish
  for the day — the timer is a backstop for forgetting, not a substitute for finishing.
  While the box is down the hostnames return a Cloudflare origin error, and the only things
  still billing are the Primary IP (0.50 EUR/mo) and the snapshots (~0.22).
- **The address is stable across the cycle.** A Primary IP is held separately from the
  server, so a restored box comes back on the same address — no DNS change, no
  `known_hosts` surprise. That 0.50 EUR is what makes routine teardown safe.
- **If the box is down, restore it: `pnpm env:box`, from the main checkout.** Agents may,
  by the maintainer's ruling on #4483 (2026-09-18) — and must reap it again when finished
  (`pnpm env:reap --now`, or `pnpm env:timer`), because it bills while it exists. Use the
  wrappers, never raw `tofu` against `../harness/infra/sandbox`: they carry the checks below.
  Run it from the main checkout and nowhere else: from a worktree it would apply against
  empty state and build a **second** box, breaking `dev.alethialabs.io` —
  `require_main_checkout` in `../harness/scripts/env.sh` refuses that.
- **The box's SSH allowlist follows this Mac's IP; do not hand-edit it.** The IP is dynamic,
  and on 2026-09-23 an IP change left a restored box unreachable, and so un-reapable, for ~10h
  (#5025). Before its first SSH, every `env:*` command now checks the public IP. If the IP is not
  admitted, it rewrites the `/32` in the box's gitignored `terraform.tfvars` (backup kept) and applies a
  plan confined to `hcloud_firewall.sandbox`. It refuses any plan that touches anything else.
  `pnpm env:allow-ip` does only that step. If the IP cannot be determined, the command fails
  closed. `--no-refresh` on any command (or `ALETHIA_SANDBOX_NO_IP_REFRESH=1`) skips the refresh,
  but `env:box` then refuses to build a box this machine could not reach. Details: `../harness/infra/sandbox/README.md`.
- **What `pnpm env:check` touches, in order** (#5504). (1) Its arguments are parsed first:
  `--help`/`-h` prints usage and exits 0, and a bad argument exits 2. Neither runs anything remote.
  (2) It asks whether the box is up, read-only: a `tofu output` of the server IP and an
  `hcloud server describe`. If the box is down, it stops there and refreshes nothing. If it is up, it
  looks up this Mac's public IP (an HTTPS call to ipify/icanhazip) and reads the box's firewall
  (`hcloud`). If the firewall does not admit the IP, it says what it will do and then **applies a
  plan targeted at `hcloud_firewall.sandbox`**. It first **rewrites the `/32` in the gitignored
  `terraform.tfvars` beside the box's state** (leaving a
  `terraform.<timestamp>.backup.tfvars`) only when tfvars itself does not admit the IP. When tfvars
  already admits it, only the live firewall is updated and tfvars is untouched.
  With `--no-refresh` this step does none of that; on an IP the firewall does not admit, the run
  then fails at SSH, and `pnpm env:allow-ip` is the refresh on its own. (`env:box --no-refresh`
  instead refuses before any plan or apply.)
  (3) It rsyncs your worktree to the box, rebuilds the `@alethia/ee` build there, and runs `check-types`, `lint`
  and vitest in your env's directory on the box. `up`, `push`, `down`, `status`, `verify`, `logs`,
  `open`, `ssh`, `test` and `runner` share steps 1 and 2. `../harness/scripts/lib/env-allowlist-test.sh`
  (the harness's CI) drives `--help` and a bad argument on every `env:*` command and fails if any of them
  reaches the IP lookup, `hcloud`, `tofu` or `ssh`.
- **"box: down" from a worktree used to be a lie.** State is gitignored and lives only in
  the harness main clone (in this repo's main checkout until `pnpm env:migrate-state` has moved
  it, once); `env.sh` resolves it there. If you ever see a state-read error,
  that is a bug in the script, not something to work around.

## What still runs locally

Building, type-checking, linting, unit tests, git, and every read-only Docker command.
`pnpm db:up` (Postgres only, ~30 MB) is still allowed for local integration tests.

If you genuinely need a local runtime, `export ALETHIA_LOCAL_DEV=1` **before launching
`claude`** — an inline `VAR=1 pnpm dev:up` prefix cannot work, because the guard is a
PreToolUse hook spawned before the command runs.

## Spend: what the box and the e2e runs cost you

`.claude/hooks/guard-spend.sh` charges every priced action to `~/.alethia/spend-ledger.jsonl`
before it runs, against **EUR 80 per rolling 7 days** shared by every instance on this machine:
`pnpm env:box` is EUR 1, an `e2e-nightly.yml` floor dispatch EUR 0.50 plus EUR 15 per heavy input
per provider, `e2e-ai-nightly.yml` EUR 0.10, and `gh run rerun` the price of the jobs it reruns.
`pnpm spend:status` prints the window and what is left. A charge is taken even when the command
then never runs, and a ledger that cannot be read or written refuses the charge.
`env:up`/`push`/`logs`/`status`/`down`/`reap` are free. `env:box` is refused while the reap
LaunchAgent is missing (`pnpm env:timer` installs it), and `pnpm env:timer off` is refused outright.

## Recovering from a destructive command

`.claude/hooks/guard-destroy.sh` snapshots a work tree before `git reset --hard`, `git clean`,
`git checkout`/`git restore` of paths, `git switch --discard-changes`, `git rm -f`,
`git worktree remove --force`, or an `rm` inside a work tree. It pins the entries
`git stash drop`/`clear` would drop and the tips `git branch -D` would drop. Each lands under
`refs/safety/<worktree-name>/<UTC timestamp>[-stash-N|-branch-name]` in the SHARED repository, so
it survives the worktree being deleted. **Tracked changes are always captured**, whatever their path.
Untracked files are captured within a budget of 5000 files / 50 MB per snapshot. New files in
tracked directories go first, smallest first. Then each wholly-untracked directory gets an equal
share of what is left, so one big directory cannot crowd out a small real file. Anything over
budget is left out, and a one-line note names every group that was. **Ignored files** (`.env`,
build output) and untracked dependency caches (`.pnpm-store`, `node_modules`, `.yarn/cache`, `.npm`,
`.venv`, `.terraform`, `.gradle`) are never captured. Run these from any checkout:

```
git for-each-ref --sort=-refname refs/safety/          # what is there
git show --stat <ref>                                  # what one snapshot holds
git diff <ref>^ <ref>                                  # exactly what it saved, against HEAD then
git restore --source=<ref> --worktree -- <path>…       # put files back into the current tree
git checkout <ref> -- <path>…                          # the same, and stage them
# a whole removed worktree: a tree on the snapshot's PARENT, then the snapshot's files onto it
git worktree add ../wt-recovered <ref>^
git -C ../wt-recovered restore --source=<ref> --worktree -- .
git stash store -m recovered <ref>                     # a …-stash-N pin only
git branch <name> <ref>                                # a …-branch-<name> pin only
```

**Restore a tree snapshot as FILES, never as a commit.** Do not check a snapshot out as a branch,
and do not use it as a worktree base: its commit carries every untracked file it captured
(`.bak` settings, local documents), and this repository is public. `.githooks/pre-push` and
`guard-destroy.sh` both refuse to push a commit written by the snapshot identity. A `-stash-N` or
`-branch-<name>` pin is the original commit, not a snapshot, so the last two lines are safe.

`session-cleanup.sh` deletes snapshots older than 30 days.

### Backups of everything that is not a local tree

For what lives elsewhere — a remote branch or tag, a GitHub repo, release or issue, terraform state,
a database, a docker volume, a cloud server or volume, Kubernetes objects — `guard-destroy.sh`
takes a backup first and then lets the command run; a backup that fails refuses it. Remote refs go
to `refs/safety/remote/<ts>/heads|tags/<name>` (pruned with the snapshots after 30 days); the rest
to `~/.alethia/backups/<kind>/<UTC ts>/`, each with a `MANIFEST` whose `restore:` line says how to
put it back (nothing prunes that directory):

```
pnpm backups:ls [<kind>]                                   # newest first; never prints contents
git push origin +refs/safety/remote/<ts>/heads/<b>:refs/heads/<b>   # a remote branch put back
```

## Reference

- `../harness/infra/sandbox/README.md` — the box, sizing, cost, and why it is x86 rather than ARM
- `../harness/scripts/env.sh` — the entry point, reached through `scripts/harness.sh`;
  `../harness/scripts/box/` runs on the box
- `CLAUDE.md` → *Running the app*
