# .claude/skills

**This repo is the source of truth for these skills. Edit them here.** They are committed so every
worktree / autonomous instance loads them with zero setup (no plugin, no marketplace trust prompt).

The public plugin marketplace [`alethialabs-io/skills`](https://github.com/alethialabs-io/skills)
is a **build output** of this directory, like the CLI mirror: `.github/workflows/mirror-skills.yml`
runs `.github/mirror/build-skills.sh` on pushes to `main` and overwrites that repo from here. Which
skills it publishes (`PUBLISHED=` in that script) and why the rest are left out is stated there. An
edit made directly in `alethialabs-io/skills` is lost on the next mirror run. (There used to be a
`sync-skills.sh` that copied skills the other way, FROM that repo into this one; it was deleted in
#8054 because a run would have reverted edits made here.)

Vendored from [mattpocock/skills](https://github.com/mattpocock/skills) (MIT, see `NOTICE`; their
frontmatter names the `source:`): `grilling`, `grill-me`, `research`, `handoff`, `domain-modeling`,
`codebase-design`.

Original Alethia skills: `alethia-design`, `alethia-docs`, `alethia-security-review`, `db-pipeline`,
`dev`, `foundry`, `decompose`, `console-prod-qa`. Vendored from Vercel: `vercel-microfrontends`
(pinned in `skills-lock.json`).

`console-prod-qa` names this repo's production host, its route manifest and its destructive-action
registry, and it is the one skill here that is `disable-model-invocation: true` **because it mutates
production**, not merely because it is long-running. A session reasoning about QA must not reach it;
the maintainer names it. Its `allowlist.yaml` ships with empty digests on purpose, so an unfilled
checkout refuses the run rather than aiming it at whatever account happens to be signed in.

`dev` describes *this* repo's sandbox box and `pnpm env:*` commands, which mean nothing in another
codebase. It is **model-invocable** (no `disable-model-invocation`) — a session that starts reasoning
about how to run the app has to find it without being told, which is the entire point of it existing.

The working-discipline rule that routes to these lives in `CLAUDE.md`; the wayfinder is `.claude/COORDINATION.md`
(our coordination board), not a skill.
