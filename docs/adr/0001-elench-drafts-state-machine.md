<!-- SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io> -->
<!-- SPDX-License-Identifier: AGPL-3.0-only -->

# Elench drafts: server-side rows keyed by (user, org id, conversation), saved by compare-and-set

**Status:** Accepted (maintainer delegation 2026-10-08; veto window open) · **Revision:** 7.1
(2026-10-08) · **Issue:** #5464 · **Supersedes:** revision 2 of this ADR (833e4e9c4, a client-only
`sessionStorage` store) and the draft store reverted from #5423 (head 2c1314267) · **Consumed by:**
ADR 0003 (`docs/adr/0003-chat-turn-answered-and-billed-once.md`, #5548, issue #5515), revision 5.1

**Amendment (2026-12-01, #7005, #7006).** The two timer polls are lifted onto the console's change
stream (`apps/console/lib/realtime/README.md`). §6.4 and D30: `listDrafts` no longer runs every 60 s
(every 10 s during D30); it runs on each `drafts` hint (an `elench_drafts` trigger, routed to the
row's owner in the row's org), at most once per 5 s while the surface is open, and once when the
surface opens after a hint it missed. During D30 the store adds one re-list 125 s after the claim was
last seen, because a holder that dies writes nothing a hint could carry and only a read settles its
claim (S5). D20: the "Being answered" wait reads `getThread` at once, on each `turns` hint (an
`agent_turn_claims` trigger, routed to the claim's owner), and 95 s after a read that still found the
turn running (its 90 s lease and a margin), instead of every 5 s. §14's slice text below records what
each slice built at the time and is not rewritten.

**Amendment (2026-10-13, #5848).** §14 gains slice 12, the artifact "Open in new chat" draft (D3, AC14):
no earlier slice's scope held `openArtifactInNewChat` or the composer's artifact chip.

**Amendment (2026-10-08, as shipped in #5724).** §4.1 only: `contentToEditor` writes the gaps
with its own split on `\n` and `\t`, not Lexical's `insertRawText`; and a mention's `id` and `label`
must be normalized like the text.

**Revision 7.1 (2026-10-08, delta review of revision 7).** Two inline blockers and four advisories.
(1) The heartbeat is sent only while this tab holds a **granted** claim (`sending`), never while
`claiming`: a route-handler `fetch` can overtake the `claimDraft` it would renew, and a
`not-claimed` answer then put the words back in an editable box while the claim landed. Its
`not-claimed` and `gone` answers are read only in `phase = routing`; in every other phase the
outstanding write's own answer decides (D34, S7, D35). (2) An external send now has failure arms:
D10x and D10y take a token-less `sending` entry, and a refused or failed external send lands in the
box through the new **D10f**, with its cell target kept, so G4 and row 32 are true for the
empty-cell prompt after ADR 0003 slice 9. (3) The cell target is part of the draft's **content**
(`cell_target`), not of the marker: it is frozen by a claim, kept by a release, emptied by a consume,
and no send reads the widget grid's `pendingCellTarget` slot from slice 9 on, so a later turn can
never carry a stale target (ADR 0003 §9.2). (4) ADR 0003's one-refusal-handler check moves to slice
9 here, the slice in which the store first owns a send. Advisories taken: the heartbeat's reads and
transaction are stated (§3.4); D34 stops on 401/403; its rate-limit bucket is named. Rejected: the
claim that `route.ts:196-197` throws a 500 before the hold (both schemas end in `.catch(…)`,
`route.ts:71-74`, `:89`, so `.parse` cannot throw).

**Revision 7 (2026-10-08, independent review of revision 6).** Ten inline blockers and fifteen
advisories. (1) The claim heartbeat is a `fetch` to a route handler, never a server action, so
Next's global action queue cannot starve it (§1, §3.4, D34, I10). (2) `startConversation` skips the
lease settle for its own live token (§5.1 step 1). (3) `hasTurn` applies ADR 0003's one `turnText`
(trim, line endings to `\n`) to **both** sides; ADR 0003 slice 2 owns `lib/agent/turn-key.ts`, and
this ADR only imports it (§4.2, §14). (4) The empty-cell prompt is an external send: D10y carries
`metadata.cellTarget` (§7.2). (5) D9d's certain refusals are the routes' real pre-hold ones (400,
401, 402, 413, 503; there is no 429) plus ADR 0003's typed `committed: false` refusals. (6) Every `agent_threads` read names `user_id = actor.userId`; the
`owner_all` policy is not what isolates them (§4 step 5). (7) A project anchor needs
`projects.org_id = actor.orgId`, read explicitly; `authorizeQuiet` alone admits any project id for
an org-wide grant (§4 step 4). (8-10) The slices: D21/D22/D26 move to 7b, every S test names its
slice, slice 9 adds the mount points slice 11 fills, 11 is blocked by 10, cross-ADR order is named,
and every existing test a slice breaks is in its scope (§14). Advisories taken: RLS is `ENABLE`d
explicitly; the Lexical figures are re-measured on the pinned 0.52.0; `z.uuid()`; a credential-
looking paste is not autosaved until the notice is answered (Q7); the third retention rule is
dropped as subsumed; `created.threadRevision` is never null (ADR 0003 slice 1 lands first); the
"fails on dev" rule is restated for new modules (§11). Rejected: none.

**Revision 6 (2026-10-08, acceptance).** The maintainer delegated design acceptance to the
orchestrating session. This revision (a) records a decision for every open question, each with the
question kept beside it so it can be vetoed by number (§13); (b) adopts the four changes ADR 0003
§9.4 asks of this ADR, so the interface between the two is stated once and identically in both
(§5.3: the turn id, the refusal shape, D9d, D20, S4/S5's text check, D9b's cell target, `created`'s
thread revision); (c) corrects the worst-case body figure to the R7 re-measurement everywhere it was
still quoted at the old value; (d) re-verifies §1 against `origin/dev` @ e02417059; and (e) adds
the ordered implementation slices (§14). **Wherever this document says "#5515", it means the design
in ADR 0003**, which is that issue's ADR.

**Maintainer decision (2026-10-04, second): claim before send, and one copy of the text.**
Revision 5 applies it. (a) Before **any** send, first or later, the draft row is **claimed**
server-side: a compare-and-set moves it from `active` to `sending` at the revision the box showed,
with a claim token and the turn id, so exactly one send can consume a given draft (§3.4). The claim
ends at the hand-off: it is **consumed** when the turn is stored (a first turn) or accepted by the
chat route (a later turn), or **released**, with the text intact, on failure, timeout, crash or tab
close. (b) The draft's content holds the text **once**: the Lexical editor JSON is no longer stored,
and the editor is rebuilt from the text and the mention spans (§4.1). The 900 KB refine is gone; a
maximal message is at most 0.76 MB on the wire, under every limit on every send path (§4.1). This
closes the five revision-4 gaps G31-G35 (§11.6). Revision 5.1 is the one fix round after this
revision's own adversarial review: the claim's lease now measures silence, renewed by a heartbeat,
instead of a sum of deadlines (R0), plus R1-R10 (§11.6).

**Scope (revision 4).** This ADR covers **draft persistence only**: typed text and the text of a
failed first send are never lost, across tabs, devices, reloads, org switches, slug renames and
suspension, and every notice about them is true. **Turn idempotency** (answering and billing a chat
turn exactly once, turn claims and leases, `maxDuration`, the HITL continuation, the chat routes'
billing org, and transcript compare-and-set for later turns) moved to **#5515**, a design-first issue
of its own. Revision 3's `agent_turn_claims` table, its claim table and its route changes are
removed from this document. §5.3 states the one interface drafts need from #5515, and what drafts do
while it is open.

**Maintainer ruling (2026-10-04): server-side drafts.** Unsent drafts and failed first turns live in
the database. They are keyed by (user id, org id, conversation id), never by an org slug. They are
autosaved with a monotonic revision (compare-and-set) and can be read from any tab or device.
`sessionStorage` is at most a cache. This revision rewrites the design around that ruling. It
replaces revision 2's §6 ("Why not server-side drafts"), which argued for the opposite.

**Decision (accepted, revision 6).**

1. **One row per unsent message.** A new table, `elench_drafts`, holds at most one row per
   `(user_id, org_id, conversation_id)`. `org_id` is the id the server resolved for the request
   (`currentActor().orgId`), never a slug. The row holds the composer's text **once**, its mention
   spans, any pending artifact placements, an optional **claim** (§3.4) and an optional
   **failed-send marker**. Its RLS
   policy requires **both** `user_id = app.current_owner` **and** `org_id = app.current_org`.
   A teammate in the same org can never read it.
2. **Every write is a compare-and-set on `revision`.** The client sends the revision it last saw. A
   write against an older revision changes nothing and returns the current row. No path overwrites
   words that the writer has not seen.
3. **Every send claims the draft first, and exactly one send consumes it.** `claimDraft` saves
   the box's content and moves the row to `sending` in one compare-and-set. A second tab or device
   that presses Enter on the same draft fails that compare-and-set and is told the message is
   being sent, or was sent, elsewhere. A first send then runs `startConversation`, one transaction
   that checks the claim token, inserts the thread under the client-minted conversation id with the
   first turn, and empties the draft. A release and a consume of one claim lock the same row, so
   exactly one of them happens: the words are either the thread's first message (or the accepted
   later turn) or back in the draft, never both and never neither.
4. **Drafts never send a stored turn twice on their own.** A committed first turn is loaded, never
   re-sent (§5.2), and its id is fixed at commit. Whether the **server** answers and bills a turn
   once is #5515's question; drafts use only the interface in §5.3 and change nothing in the chat
   routes' billing until it lands.
5. **The client is a cache and a save queue.** It keeps unsaved edits in memory, and in
   `sessionStorage` **only until the server acknowledges them**. It reports truthfully whether the
   words on screen are saved to the account, and resolves conflicts in the open.

**Why.** #5423 grew a client draft store over eight review rounds. Revision 2 removed three classes
of its failures: a key that changes, two editable copies, and a snapshot that diverges from memory.
The 21 gaps found on this PR show that revision 2 then accumulated a fourth class: **a
client-side guess about server state** (`checked`, `realmId`, `rev` bumps, rule P, the `rewritten`
outcome). Server-side rows with compare-and-set remove that class. The server decides every
question about shared state, in one transaction, and returns the row. §11 shows, case by case,
what is eliminated and what still needs a transition and a test.

| Class | Gaps it produced | Removed by |
|---|---|---|
| A key that changes under the words | #5423: 4173571375, 4173571377, 4174362779, 4174713084, 4174713086; #5512: G17 | The key is `(user, org id, conversation id)`, and the conversation id is the thread id from birth (I2) |
| Two copies of one message | #5423: 4173297525, 4173404109; #5512: G2, G4, G20 | At submit the words **move** from the draft into the first turn, in one transaction (I1). There is no snapshot and no rule P. |
| Storage that diverges from the truth | #5423: 4174550045, 4174130695; #5512: G7, G8, G19 | The server row is the truth. The cache holds only unacknowledged edits and is removed on acknowledgement (I4). |
| A client guess about server state | #5512: G1, G3, G13, G14, G15, G16, G18, G21 | Compare-and-set outcomes and the start-outcome table, each carrying the thread's committed first-turn id. The client never infers. |
| A turn billed twice | #5423: 4173024467; #5512: G1, G18 | **Moved to #5515.** Drafts contribute the client-minted, never-re-minted first-turn id (§5.3). |

---

## 1. Context: what the code does today (origin/dev @ e02417059)

Every statement was first read at fbe2409c8 and **re-verified for revision 6 at e02417059**; the
statements revision 7's review named were re-read at `origin/dev` @ 37af47c95 (between the two, only
`elench-modal.tsx`, `thread-rail.tsx` and one test moved; #5655's narrow rail sheet landed there). Three statements about `use-elench-threads.ts` had become false (#5677, #5680
rewrote the initial resume) and are corrected below; several line numbers moved and are updated.
Package claims are read from the versions `apps/console/package.json` pins on dev, `ai@6.0.300`
and `next@16.3.8` (revision 5 had read them from a stale local install of 6.0.279 and 16.3.4; the
Next line numbers are identical in both, the `ai` ones are updated).

**The composer and the send path (unchanged from revision 2).**
- The draft is the composer's own Lexical state. `ElenchComposer` reads `seed` once at mount
  (`apps/console/components/agent/elench/elench-composer.tsx:67-77`). It clears the editor after a
  send only when the editor still holds exactly the sent text (`elench-composer.tsx:188-193`).
  Anything that unmounts the composer drops the words.
- Five things unmount the composer: a modal/panel flip (`elench-conversation.tsx:502-531`), the
  landing giving way to the docked transcript (`elench-empty-landing.tsx:116-122`,
  `elench-conversation.tsx:440`), close (`elench-surface.tsx:21`), a lineage change (epoch-keyed
  boundary, `elench-conversation.tsx:435`; `use-elench-store.ts:218-263`, `:278-289`), and reload.
- A failed first send is component state (`use-elench-send.ts:72-78`), reset on every lineage
  change (`elench-conversation.tsx:270-273`).
- Mentions travel through a global store slot. `beforeSend` stages them in the slot
  (`elench-conversation.tsx:244-255`), and `prepareBody` reads it (`:158-195`).
- **The per-call `body` of `sendMessage` never reaches the route.** `useAgentChat` returns its own
  `body` from `prepareSendMessagesRequest: ({ messages }) => ({ body: { messages, ...prepareBody } })`
  (`apps/console/components/agent/use-agent-chat.ts:60-64`). The transport sends a returned `body`
  as it is. It merges `options.body` only into the callback's argument
  (`ai@6.0.300`, `dist/index.mjs:14465-14486`). The same callback also drops `trigger` and
  `messageId`, which the transport passes in (`:14473-14474`).
- Reopen resumes `resumeIdRef.current ?? list[0]?.id` (`use-elench-threads.ts:106`). Since #5677 and
  #5680 the resume runs once per (open, project), stands down when the user picked a thread or
  started a new chat while it loaded (an `epoch` check, `:99-101`, `:107`, `:110`), writes nothing
  after a close (`cancelled`, `:104`, `:109`), and points the store at the thread with
  `resumeThread`, which leaves `mainView` alone (`:112`; `use-elench-store.ts:282`). Neither
  `listThreads` (`:103`) nor the resume's own `getThread` (`:108`) has a `catch`, so a rejection
  still leaves the body on its skeleton (`setInitialResolved(true)`, `:119`, is never reached).
- Two things put a stored transcript into `useChat`: the initial resume, which calls
  `setInitialMessages` itself (`use-elench-threads.ts:111`), and `loadInto` (`:49-56`), which a
  user's pick (`:132-137`) and the re-select after a delete (`:175`) use. Both feed the same
  `initialMessages` and bump the lineage. Below, "`loadInto`" means either.
  The "No reply arrived" state needs `messages.length === initialMessages.length` with a trailing
  user turn (`elench-conversation.tsx:223-229`).
- Regenerate is a real feature on answered turns (`elench-conversation.tsx:464`,
  `components/agent/agent-chat.tsx:326`), as well as the Retry of an unanswered one (`:302`).

**Threads, billing and tenancy.**
- `agent_threads` (`apps/console/lib/db/schema/agent.ts:21-45`) has a server-minted id
  (`:24`, `uuid().primaryKey().defaultRandom()`). `createThread` is idempotent through a
  read-then-insert on `messages->0->>'id'`, and rewrites the turn while the row holds one message
  (`app/server/actions/agent.ts:56-105`; lookup `:67-90`). The lookup ignores `project_id`.
- `createThread` writes `org_id: owner` (`agent.ts:97`), and every thread action runs under
  `withOwnerScope` (`agent.ts:66`, `:127`, `:164`, `:197`), which sets both RLS variables to the
  user (`lib/db/index.ts:93-98`). Org-level threads are user-scoped, so one thread is listed in
  every org.
- `listThreads` reaps zero-message rows older than an hour and tombstones older than a day
  (`agent.ts:128-143`). `getThread` returns null for a tombstone and for a missing row alike
  (`agent.ts:162-172`). `deleteThread` deletes the row (cascading widgets and feedback) and
  writes a tombstone (`agent.ts:195-217`).
- The chat routes save the client's transcript wholesale. The stream uses `originalMessages:
  messages` from the request (`app/api/agent/route.ts:282`), and `onFinish` saves the finished
  list (`route.ts:376-383`) through `saveTranscript`, whose `updateLive` call
  (`lib/agent/transcript-save.ts:121`) replaces the whole list
  (`lib/agent/thread-transcript.ts:30`, `.set({ messages, … })`).
- **The budget hold has no per-turn identity.** `/api/agent` reserves it with
  `assertAiAllowed(actor.orgId, "agent", actor.userId)` (`route.ts:201`). Its `refId` is the
  thread id (`route.ts:220-225`), so two requests for the same turn reserve and spend twice.
  `onAbort` releases the hold on a client disconnect (`route.ts:370-372`).
- The project assistant declares `maxDuration = 300` (`app/api/projects/[projectId]/assistant/route.ts:51`),
  but nothing enforces it: the console ships as `output: "standalone"` (`next.config.ts:35`) and runs
  as `node apps/console/server.js` (`apps/console/Dockerfile:93`), with no `vercel.json`, and `maxDuration` is a
  deployment-platform setting. The comment at `agent.ts:121` that leans on it is wrong. Both facts
  belong to #5515; nothing in this ADR depends on a route duration.
- **The tenant of a chat turn is the session's org**, which every tab shares. Both routes call
  `currentActor()` (`route.ts:171`; `assistant/route.ts:181`). That prefers the org in the URL and
  falls back to `active_organization_id` where the address names none, which includes `/api/**`
  (`lib/authz/guard.ts:27-38`; `lib/authz/org-scope.ts:24-25`). `switchOrg` writes the session
  value (`lib/stores/use-workspace-store.ts:50-53`).
- **A server action's tenant is the page's org at the moment it is POSTed.** The proxy publishes
  the request path on `x-alethia-path`. A server action is a POST to the document's **current**
  path, and a forwarded action keeps the first pass's value (`lib/authz/org-path.ts:16-21`). So
  `currentActor()` inside an action invoked from `/acme/…` resolves `acme`. Precisely, Next 16.3.8
  POSTs to the router's `state.canonicalUrl` (`client/components/router-reducer/reducers/server-action-reducer.js:74`),
  and it queues every action of the page, globally, behind any pending action **and any pending
  navigation** (`client/components/app-router-instance.js:108-170`, `dispatchAction`: an action
  dispatched while `actionQueue.pending !== null` is appended at `:162-169` and starts only when the
  head settles). The **only** way into that queue is `callServer` (`client/app-call-server.js:14-26`),
  which every server action call goes through. A `fetch` to a route handler calls the browser's
  `fetch` directly and never enters it: nothing in Next's client patches `window.fetch`. The draft
  claim's heartbeat relies on exactly this (D34). The org switcher navigates
  with `router.push` (`components/org-switcher.tsx:108`) and the drafts store outlives the `[org]`
  layout, so a write issued under `/acme/…` that is still queued when the switch commits is POSTed
  to `/beta/…` and resolves `beta` (#5512 thread 4178302266). When the page's slug names no org in which the caller holds
  an **active** `member` row, `urlScopedOrgId` calls `notFound()` (`org-scope.ts:100-116`, the call
  at `:153`), and `currentActor()` propagates the throw. That covers a renamed slug, a slug that
  never existed, a removed member and a suspended one (`setMemberSuspended`,
  `app/server/actions/members.ts:242`; the `status = 'active'` join is `org-scope.ts:112`). The
  throw's digest starts with `NEXT_HTTP_ERROR_FALLBACK`, which `isExpectedRequestError` already
  recognizes (`lib/errors.ts:67-77`).
- **In community every org slug resolves to the personal scope.** `getActiveScope` ignores its org
  argument without the enterprise resolver and answers `orgId === userId` (`lib/auth/scope.ts:20-31`).
  `currentActor()` accepts that collapse as its second arm (`guard.ts:50-65`).
  `resolveNamedOrgScope` is strictly two-way and refuses it (`guard.ts:154-160`, comment `:59-64`).
- `authorize()` records activity through `enforce()`. `authorizeQuiet()` uses `can()` and records
  nothing (`guard.ts:96-122`).

**RLS.**
- `owner_all` on `agent_threads` and nine other tables is an **OR**: `user_id = app.current_owner
  OR org_id = app.current_org` (`lib/db/programmables.sql:1117-1137`). On a table whose `org_id`
  is a real org, any member of that org passes the second arm.
- `kubeconfig_mint_requests` is the precedent for a row that is its requester's alone. Its policy is
  an **AND** of the org and the actor (`programmables.sql:1160-1176`).
- `withScope` sets both variables per transaction (`lib/db/index.ts:72-82`). `withActorScope` sets
  them to the actor's user and resolved org (`:108-113`).

**Retention and erasure hosts.**
- The erasure register erases `agent_threads` by `user_id` (`lib/privacy/erasure-plan.ts:118-127`).
  `tests/privacy/erasure-register-schema.test.ts` checks every table and column it names against
  the schema.
- Time-based sweeps run on the supervised reconcile loop, for example `kubeconfig-mint-sweep`
  (`lib/reconcile/loop.ts:52`, `:130-131`; `lib/kubeconfig-mint/sweep.ts:1-22`).
- RLS policies are tested against the real policy with `describeIfDb`
  (`tests/integration/db.ts:61`; pattern: `tests/integration/support-rls.test.ts`).

**Size limits on the send paths (measured for revision 5).**
- **Server actions: 1 MiB.** `next.config.ts:65` sets only `allowedOrigins`, so the default applies:
  `bodySizeLimitBytes = … : 1024 * 1024`, and a larger body is a 413 thrown inside the action handler
  (`next@16.3.8`, `dist/server/app-render/action-handler.js:518-548`). The setting is global: it
  would widen every server action in the console, not only the drafts.
- **Route handlers: no Next limit, but the proxy clones at most 10 MiB.** `proxy.ts` runs on every
  request, and Next buffers a body for it up to `proxyClientMaxBodySize = 10485760`
  (`dist/server/config-shared.js:279`, `dist/server/body-streams.js:30`, `:93-104`); past that it
  logs a warning and **truncates** the body for the handler too. A chat request carries the whole
  transcript, so this is a dev limit on long conversations that drafts do not change (§12).
- **The message caps from #5423.** `MAX_USER_MESSAGE_CHARS = 100_000` UTF-16 code units
  (`lib/ai/message-limits.ts:20`). Every metered chat route answers 400 for a malformed `messages`
  and **413** for a last user turn over the cap, before any budget hold (`refuseUserMessage`,
  `message-limits.ts:86-101`; imported by `app/api/agent/route.ts:21`,
  `app/api/agent/[agentId]/route.ts:16`, `app/api/projects/[projectId]/assistant/route.ts:22`). The
  composer and `createThread` refuse the same number (`elench-composer.tsx:30`, `agent.ts:9`).
- **Lexical's JSON is up to 90× the text.** A mention pill is a `TextNode` whose text is `@label`
  (`components/agent/elench/mention-node.ts:29`, `:65-70`), and pasted text becomes one serialized
  node per line and per tab. Measured for revision 7 with `lexical@0.52.0`, the version dev pins
  (`^0.52.0`, lock 0.52.0; revision 6 had measured 0.50.0): `createEditor`, `insertRawText` in a
  `discrete` update, then `JSON.stringify({ editor: state.toJSON(), text })`. 100,000 characters on
  one line is 200,313 B; 50,000 one-character lines is **6,200,191 B**; 100,000 tabs is
  **9,000,226 B**. The #5512 round-3 review
  measured 996,935 B for a 78,371-character paste of 7,000 IP addresses (#5512 thread 4178302268).
- **Postgres.** A `text` value is TOASTed (compressed or moved out of line) above about 2 kB and may
  be up to 1 GB, so a 300 kB draft is an ordinary row. `text` and `jsonb` cannot hold U+0000, and
  the UTF-8 encoder replaces an unpaired surrogate.

## 2. Vocabulary

- **Conversation**: one thing on screen that can hold a transcript. Its **conversation id** is a
  UUID that the client mints at New chat, at Open in new chat, or at first open. From the first
  send it is also the `agent_threads.id`.
- **Scope**: `(orgId, anchor)`, where `orgId` is the id the server resolved and `anchor` is `org` or
  `project:<id>`. The user is implicit, because every row and every cache item belongs to the
  signed-in user. A **key** is a scope plus a conversation id.
- **Draft**: the `elench_drafts` row for a key. Its **content** is `{ text, mentions, artifacts,
  cellTarget }`, where each mention is a span of `text` (§4.1) and `cellTarget` is the widget-grid
  cell the text is aimed at, or null. Only a failed cell prompt sets it (D10f); the composer keeps
  it through edits and never sets it itself. The text is held once.
- **Draft state**: `active` (editable), `sending` (claimed: frozen, being sent by one tab), or
  `discarded` (§3.4).
- **Claim**: `{ token, turnId, kind: "first" | "later", claimedAt }` on a `sending` row. The token is
  minted by the claiming tab, per attempt.
- **Hand-off**: the moment a claimed text stops being the draft's and becomes a turn. For a first
  turn it is the commit of `startConversation`; for a later turn it is the chat route **accepting**
  the request (a 2xx response). The draft claim ends at the hand-off; #5515's turn claim starts
  there (§5.3).
- **Thread status** of a key, as `listDrafts` reports it from `agent_threads`:
  - `none`: there is no row.
  - `unlisted`: the row is live and has zero messages.
  - `listed`: the row is live and has messages.
  - `deleted`: there is a tombstone.

  The draft's `thread_seen` flag tells two kinds of `none` apart. If the flag is false, the
  conversation was never sent. If it is true, the thread existed once and has since been reaped.
- **Failed-send marker**: `{ turnId, kind, error, at, uncertain }` on the draft. (Revision 7 also
  put a `cellTarget` here; it is now in the content, which a release keeps and an edit does not
  clear.)
  `turnId` is null only when the lease found the claimed id stored with another text (§3.4 S5); the
  next claim then mints a fresh one (D9, D10). It
  records that a send of this draft was claimed and then released. It holds no text, because the
  text is the draft's content. `uncertain` is true only for a later turn released by the lease (§3.4
  S5), where the server cannot know whether the chat route accepted it.
- **Acknowledged**: the server returned a revision for exactly the content on screen.
- **Unsaved**: memory holds content that no server revision acknowledges.

## 3. Data model

### 3.1 `elench_drafts`

In `apps/console/lib/db/schema/agent.ts`, beside `agentThreads`:

| Column | Type | Notes |
|---|---|---|
| `id` | `uuid` PK, `defaultRandom()` | row id. It is never shown and never sent by the client. |
| `user_id` | `uuid` not null | the session user (`currentActor().userId`) |
| `org_id` | `uuid` not null | `currentActor().orgId`. In community this is the user id, which is the one tenant (§1). |
| `project_id` | `uuid` null | the anchor. Null is org-level. It is immutable after insert. |
| `conversation_id` | `uuid` not null | the thread id, from birth |
| `revision` | `integer` not null | starts at 1 on insert. Each successful write adds one. |
| `status` | `text` not null, `'active' \| 'sending' \| 'discarded'` | §3.4. A discard is soft (§6.2). |
| `discarded_at` | `timestamptz` null | set with `status = 'discarded'` |
| `text` | `text` not null | the message, held **once**. There is no editor JSON column (§4.1). |
| `mentions` | `jsonb` `$type<ElenchDraftMention[]>()` not null default `[]` | spans of `text`: `{ id, type, label, start, end }` (§4.1) |
| `artifacts` | `jsonb` `$type<string[]>()` not null default `[]` | pending Open-in-new-chat placements |
| `cell_target` | `jsonb` `$type<ElenchCellTarget>()` null | `{ x, y }`, part of the content (§2). Emptied with the text by a consume (S2/S3), kept by a release (S4/S5) |
| `claim_token` | `uuid` null | set with `status = 'sending'` (§3.4) |
| `claim_turn_id` | `uuid` null | the turn id the claim will send; never re-minted for this text (§5.3) |
| `claim_kind` | `text` null, `'first' \| 'later'` | |
| `claimed_at` | `timestamptz` null | the server's clock; drives the lease (§3.4 S5) |
| `failed_send` | `jsonb` `$type<ElenchFailedSend>()` null | the marker (§2) |
| `last_sent` | `jsonb` `$type<ElenchLastSent>()` null | `{ turnId, kind, at }` of the last consumed claim. It holds no text. It is how any tab learns that a draft it showed was sent elsewhere (D30). |
| `thread_seen` | `boolean` not null default false | set when the thread is known to have existed |
| `title` | `text` null | last known thread title, for the Unsent label |
| `last_writer` | `text` null | an opaque tab id, used only to word a conflict ("another tab" or "this tab") |
| `created_at`, `updated_at` | `timestamptz` | `updated_at` drives retention |

Constraints and indexes:
- `unique (user_id, org_id, conversation_id)`: the key.
- `index (user_id, org_id, project_id, updated_at desc)`: for `listDrafts`.
- `index (updated_at)` and `index (discarded_at)`: for the sweep.
- `check (status = 'discarded') = (discarded_at is not null)`.
- `check ((status = 'sending') = (claim_token is not null and claim_turn_id is not null and
  claim_kind is not null and claimed_at is not null))`.
- `index (claimed_at) where status = 'sending'`: for the lease settle (§3.4 S5).
- `check (octet_length(text) <= 300000)`: 100,000 UTF-16 code units (`MAX_USER_MESSAGE_CHARS`,
  `lib/ai/message-limits.ts:20`) at 3 UTF-8 bytes each, the worst case for well-formed text (a
  surrogate pair is 2 units and 4 bytes). zod enforces the character limit first (§4.1).

The JSONB interfaces `ElenchDraftMention`, `ElenchCellTarget`, `ElenchFailedSend` and `ElenchLastSent` go in
`apps/console/types/jsonb.types.ts`, as CLAUDE.md §6 requires.

### 3.2 The key and the policy agree

Revision 3's turn-claim table had a global primary key under an org-scoped policy, so a row made in
one org was invisible to, and collided with, the same key in another (#5512 thread 4177659592; the
claim table moved to #5515). `elench_drafts` is built so that cannot happen:

- **No visible-key collision.** The only unique constraint is `(user_id, org_id, conversation_id)`,
  and its columns are exactly the two the policy pins plus the conversation. A row that RLS hides
  from a transaction always differs from that transaction's rows in `user_id` or `org_id`, so it
  can never violate a unique check for an insert that transaction makes. The same conversation id
  in two orgs (an org-level thread is listed in every org, §1) is two rows, by design (§6.3).
- **The row id is never a key.** `id` is server-minted and never sent by a client (§3.1), so no
  input names a row the caller cannot see.
- **No foreign key to `agent_threads`.** A draft exists before its thread does (§5.1), and the
  thread's `org_id` is the user id, not the draft's org (§1). Removal with the thread is the
  owner-pinned purge in §3.3, called inside `deleteThread`'s transaction (§6.3), not a cascade.
- **The sweep** runs as the service role (§9), which RLS does not filter.

An I test asserts the first point: in one database, user U inserts `(U, A, C)` under org A and
`(U, B, C)` under org B, and both succeed.

### 3.3 RLS

`elench_drafts` gets its **own** policy in `programmables.sql`, modelled on
`kubeconfig_mint_requests` (`:1167-1176`). It is deliberately **not** added to the `owner_all`
OR loop (`:1127`):

```sql
ALTER TABLE public.elench_drafts ENABLE ROW LEVEL SECURITY;  -- without it the policy is inert
DROP POLICY IF EXISTS owner_only ON public.elench_drafts;
CREATE POLICY owner_only ON public.elench_drafts FOR ALL
  USING (user_id = current_setting('app.current_owner', true)::uuid
         AND org_id = current_setting('app.current_org', true)::uuid)
  WITH CHECK (user_id = current_setting('app.current_owner', true)::uuid
         AND org_id = current_setting('app.current_org', true)::uuid);
```

Under the OR policy, any member of an org whose id is `app.current_org` would read every
member's drafts. Drafts may contain pasted secrets (§9), so this is the one table where that would
be a leak of the worst kind. Unset variables are NULL, and NULL denies. RLS is `ENABLE`d, as every
policy-bearing table in `programmables.sql` is (`:1128`, `:1169`), and **not** `FORCE`d: no table in
the repo forces it, and the two functions below rely on the table owner bypassing it (they raise if
it is ever forced). The I test asserts `relrowsecurity` is true for `elench_drafts`.

One `SECURITY DEFINER` function crosses orgs, and only within the caller's own rows:

```sql
-- Purges the CURRENT OWNER's drafts of one conversation in every org (deleteThread, §6.3).
-- The owner comes from the GUC that withScope sets, never from an argument, so no caller can
-- point it at another user.
CREATE FUNCTION public.purge_elench_drafts_of_conversation(p_conversation uuid) RETURNS integer
  LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public SET row_security = off AS $$
  WITH d AS (DELETE FROM public.elench_drafts
             WHERE user_id = current_setting('app.current_owner', true)::uuid
               AND conversation_id = p_conversation RETURNING 1)
  SELECT count(*)::int FROM d $$;
```

A companion `count_elench_drafts_of_conversation(p_conversation)`, with the same owner pin and
`SELECT` only, feeds the delete confirm. Both functions are `REVOKE`d from `PUBLIC` and granted to
the app role. Both set `row_security = off`, as the repo's own SECURITY DEFINER precedent does
(`programmables.sql`, the `project_environments` default-check comment): if the owner is ever not
the table owner, or `FORCE ROW LEVEL SECURITY` is added, the call **raises** instead of silently
purging only the current org's rows (revision-4 review advisory A11).

### 3.4 The draft claim: states and transitions (server)

A draft row is in one of three states. Only the server moves it, and every move is one transaction
that locks the row `FOR UPDATE` and adds one to `revision`.

| # | From | Action | Guard (checked under the lock) | To | Effect |
|---|---|---|---|---|---|
| S1 | `active` at `base`, or absent with `base = 0` | `claimDraft(key, base, content, turnId, token, kind)` | `content.text` non-empty after trim; `kind = first` needs thread status `none`/`deleted`, `kind = later` needs `listed`/`unlisted` | `sending` | writes `content` (this is also the flush), sets the claim, clears `failed_send` |
| S1r | `sending` with the **same** `token` | `claimDraft` (a retry of a request whose answer was lost) | — | unchanged | answers `claimed` again: the claim is idempotent per token |
| S2 | `sending`, `token`, `kind = first` | `startConversation(…, token)` | the thread insert wrote the row (§5.1) | `active` | content emptied, claim cleared, `last_sent := { turnId, kind, at }`, `thread_seen := true`; **the turn is the thread's first message, in the same transaction** |
| S3 | `sending`, `token`, `kind = later` | `consumeDraft(key, token)` | — | `active` | content emptied, claim cleared, `last_sent := { turnId, kind, at }` |
| S4 | `sending`, `token` | `releaseClaim(key, token, error, uncertain?, freshTurnId?)` | for `kind = later` without `freshTurnId`: the thread does **not** hold this turn (`hasTurn`, §4.2: a message whose id is `claim_turn_id` **and** whose `turnText` equals `turnText` of the row's text). If it does, the turn reached the transcript, and this is S3 instead, answered `consumed` | `active` | content **kept**, claim cleared, `failed_send := { turnId: freshTurnId ?? claim_turn_id, kind, error, at, uncertain }`; except that when the thread holds `claim_turn_id` with a **different** text and no `freshTurnId` was given, `failed_send.turnId := null` and `uncertain := false`, exactly as S5 does, so the next claim mints a fresh id instead of re-sending a doomed one (revision 7). `uncertain` is the caller's: a reloaded tab that cannot know whether its later turn's route accepted says so (D26). With `freshTurnId` (ADR 0003's `turn-committed-different-text`, D9d) it is always this row, never S3, and `uncertain` is false: the stored turn holds an earlier text, and the edit is a new turn (ADR 0003 §9.4 change 1). |
| S5 | `sending`, `claimed_at < now() - 120 s` | the **lease settle**, run first inside every action that locks or lists the row, and by the daily sweep (§9). **Never** inside a request that presents the row's live `claim_token` (`consumeDraft`, `releaseClaim`, the heartbeat `touchClaim`, and `startConversation` with `origin = composer`, §5.1 step 1): those act on their own claim, whatever its age. | — | `active` | `kind = first`: as S4 (provably unsent, see below). `kind = later`: if the thread holds this turn (`hasTurn`: id **and** text, §4.2), as S3 (the turn reached the transcript); if it holds `claim_turn_id` with a **different** text, as S4 with `failed_send.turnId := null` and `uncertain: false` (that text can never be stored under that id, ADR 0003 §9.3; the client mints a fresh id at the next claim, D9, so the server still never mints a turn id); otherwise as S4 with `uncertain: true` |
| S7 | `sending`, `token` | `touchClaim(key, token)`: the claiming tab's heartbeat, every 20 s while it holds the **granted** claim (`sending`, never `claiming`: D34). It is `POST /api/elench/drafts/heartbeat`, a **route handler** called with `fetch`, never a server action (§4.2) | — | `sending` | `claimed_at := now()`. Answers `touched` or `not-claimed(row, thread)` |
| S6 | `active` | `discardDraft` / `restoreDraft` (§6.2) | `revision = base` | `discarded` / `active` | unchanged from revision 4 |

Every other action against a `sending` row writes nothing and answers `claimed(row, thread)`,
where `row.claim` carries `{ turnId, kind, claimedAt, token }` (the token is returned only to the
user who owns the row, under RLS, and lets a tab recognize its **own** abandoned claims, D33).
`saveDraft` and `discardDraft` are such actions, so the frozen text cannot be edited or discarded
while it is being sent. `deleteThread`'s purge removes a row in any state (§6.3).

**Why a first-turn claim that reaches the lease is provably unsent.** S2 consumes the claim in the
transaction that stores the turn. A `sending` row whose kind is `first` therefore has no stored
turn, and once S4 or S5 clears the token, a late `startConversation` carrying it fails the token
check and writes nothing. A release and a start of one claim lock the same row, so exactly one of
them happens (closes G31 and G32).

**Why a later-turn claim needs the transcript check, and what it cannot know.** The chat routes are
#5515's and this ADR does not change them, so the server does not learn when a route accepted a
later turn; the claiming tab reports it with S3. If that tab dies between the route's acceptance and
S3, the lease settles the row. If the route's save already holds the turn (`onFinish`, which also
runs on an abort: `ai@6.0.300` `index.mjs:6700-6712`, revision-3 review advisory A8), S5 consumes; if not,
S5 releases with `uncertain: true` and the
**same** `claim_turn_id`. The UI then says so (D31), and a re-send carries that same turn id, which
is exactly the key #5515's turn claim refuses a second answer for. That residual case is the
boundary in §5.3.

**Why a heartbeat and 120 s, not a lease sized from the deadlines.** A live tab's claim can
legitimately outlive any fixed sum of its client deadlines: Next 16.3.8 runs every server action of
the page through **one** queue (`next/dist/client/app-call-server.js:17`,
`components/app-router-instance.js:138-169`), so a `consumeDraft` can wait behind a `listDrafts`, a
30 s start, or an unrelated console action, and D32's retries have no fixed end. Revision 5 sized a
90 s lease from those deadlines, and the #5512 rev-5 review (inline, line 360) showed a live tab
whose consume reached the server at 92 s being settled as if it were dead. So the lease no longer
measures the claim's life; it measures **silence**. The claiming tab renews it every 20 s with
`touchClaim` (S7, D34) from the moment `claimed-by-you` arrives, through every phase of `sending`,
until a consume or a release is acknowledged. It never sends one while `claiming`: a claim not yet
granted has nothing to renew, and the server set `claimed_at` when it granted it, so the lease
starts then and the first heartbeat follows within 20 s. (Revision 7 also sent it while
`claiming`. As a `fetch` it can overtake the `claimDraft` it would renew, find the row `active`,
answer `not-claimed`, and D11n then put the words back in an editable box while the claim landed and
D9b sent them: the same words in the box and in the turn. #5512 delta review of revision 7, inline
at line 1012.) 120 s is six missed heartbeats, and twice Chrome's intensive throttling of a
hidden tab's timers (one wake-up a minute). A request that carries the live token never settles its
own claim (S5). So only a tab that has stopped running loses its claim to the lease.

**Why the heartbeat is a route handler, not a server action (revision 7).** Revision 6 made
`touchClaim` a server action. Every server action of the page runs through Next's one global queue
(§1), so a heartbeat waited behind exactly the stall the lease exists to survive: a queued
`listDrafts`, a 30 s start, an unrelated console action, or an **abandoned** request that Next still
runs (I10). A tab whose queue head stalled 120 s sent no heartbeat, another tab's `listDrafts` then
settled its live claim, and the live tab's late consume answered `not-claimed`: R0's failure again
(#5512 review of revision 6, inline at line 426). `touchClaim` is therefore
`POST /api/elench/drafts/heartbeat`, called with `fetch`, which never enters that queue (§1:
`callServer` is the queue's only entry). It is guarded like an action (§4): zod on
`{ orgId, conversationId, token }`; the actor is `resolveTurnActor(userId, orgId)` (ADR 0003 §6.1,
strictly two-way, so a removed or suspended member gets 403 and the claim lapses by the lease); then
one `withActorScope` **transaction**: `UPDATE elench_drafts SET claimed_at = now() WHERE user_id =
actor.userId AND org_id = actor.orgId AND conversation_id = $c AND status = 'sending' AND
claim_token = $token RETURNING 1` answers `touched`. When it matched nothing, the same transaction
reads the row (`user_id`, `org_id`, `conversation_id`) and §4.2's `thread` (with its explicit
`user_id = actor.userId` predicate), and answers `not-claimed(row, thread)`, or `gone(thread)` when
there is no row. It never settles anything. A route handler has no server action's origin
check; a forged cross-site POST would need the claim token, a 122-bit value that never leaves the
user's own rows and tab, so it renews nothing. It is rate limited per user in the **same**
`checkRateLimit` bucket as the actions (§4 step 7, 20 per second); a 429 changes nothing, and the
next tick retries.

**Who may release.**
- **The claiming tab**, at once, with its token: on a refusal, a failure, or its own timeout (D11).
- **The same tab after a reload**, with the token restored from the cache (D26).
- **Nobody else, until the claim has been silent for 120 s.** Another tab or device sees `claimed`
  and shows "Being sent from another tab or device" with the text read-only (D30). After 120 s with
  no heartbeat, the next action from **any** tab or device of the same user and org settles it (S5);
  no tab of another user or org can reach the row (§3.3).

## 4. Server API

All actions go in a new `apps/console/app/server/actions/elench-drafts.ts` (`"use server"`), except
the heartbeat, which is the route handler `apps/console/app/api/elench/drafts/heartbeat/route.ts`
(§3.4, "Why the heartbeat is a route handler"). Every action does the following:

1. It parses its input with a zod schema. The input never carries `user_id`, and no input field
   is trusted as a tenant.
2. It resolves `actor = await currentActor()`. For a server action, that is the page's org (§1).
   **A `notFound()` from that call is caught here and never reaches the client as a throw.** The
   action recognizes it by its digest (`NEXT_HTTP_ERROR_FALLBACK`, the shape
   `isExpectedRequestError` tests, `lib/errors.ts:67-77`) and rethrows anything else, including a
   redirect. It then decides, with one service-role read of the **caller's own** membership, which
   of two true things happened:
   - `input.orgId === userId`, or the caller still holds an **active** `member` row in
     `input.orgId`: the org still exists for this user under another address. The slug was renamed
     (or now names nothing). The outcome is `scope-changed { reason: "address", slug }`, where
     `slug` is the org's current slug (`~` for the personal org). It writes nothing.
   - Otherwise (removed, suspended, or the org is gone): the outcome is `forbidden { reason:
     "membership" }`. It writes nothing.

   The read names only `input.orgId` and the session's user id, so it reveals nothing to a caller
   that a membership list does not already show them. It never trusts `input.orgId` as a tenant;
   it only chooses which refusal to return.
3. It refuses with outcome `scope-changed { reason: "other-org" }` when `input.orgId !==
   actor.orgId`, and writes nothing. The **common** cause is ordinary navigation: the write was
   queued for org A's key and POSTed after the tab moved to org B's page (§1). The client holds such
   writes rather than sending them (D29), so this answer is the race between a navigation and a POST,
   or a reused slug, and the client treats it as **held**, never as a permanent block (D24). A change
   of signed-in person never reaches here with the old key, because D25 clears the tab first.
   (Revision 4 said the cause was a reused slug; #5512 thread 4178302266 showed that wrong.)
   `listDrafts`, `deleteThread` and `countDraftsOfConversation` have no key, so they take an
   optional `orgHint`: the org id of the scope this tab last listed. Step 2 uses it, and nothing
   else does, to choose between `address` and `membership`. Without a hint (a first load) the page
   itself is already a 404, because the `[org]` layout resolves the same slug (revision-4 review advisory A12).
   In community `input.orgId === userId`, so a renamed slug answers `address` with `slug: "~"`: the
   tenant is the same, and the notice reads "Open Elench again to save" rather than naming a new
   address (revision-4 review advisory A13).
4. It authorizes **quietly**, because an autosave is not an activity-log event (`guard.ts:106-122`).
   For an org anchor it calls `authorizeQuiet("view", { type: "org" })`. For a project anchor it
   **first** reads `SELECT 1 FROM projects WHERE id = $projectId AND org_id = actor.orgId`, and
   then calls `authorizeQuiet("view", { type: "project", id })`. Either failing is
   `forbidden`, the same answer for a project of another org and for one that does not exist. The
   explicit read is what enforces "a project of **this** org": `authorizeQuiet` alone does not,
   because `PostgresRbacPDP.can` answers yes for **any** org-wide grant (`resource_id = null`)
   without looking at the target id (`lib/authz/evaluate.ts:22-32`, `coversResource`), and fetches
   a project's ancestors only when a scoped grant is in play (`postgres-rbac-pdp.ts:182-186`). So a
   member with an org-wide `project:view` would otherwise pass for another org's project id
   (revision 6 claimed the authz call was enough; that was false). ADR 0003 §6.2 applies the same
   read to the chat routes.
5. It runs in `withActorScope(actor, tx => …)` (`lib/db/index.ts:108-113`), so both RLS
   variables are the actor's. **Every statement on `agent_threads` names `user_id = actor.userId`
   explicitly** (the thread status, `firstTurnId` and `hasTurn` reads of §4.2, `listDrafts`' join,
   §5.1 step 3's insert and step 5's read). That predicate, not the policy, is what keeps these reads
   to the caller's own threads: `owner_all` is `user_id = current_owner OR org_id = current_org`
   (`programmables.sql:1124-1137`), and `withActorScope` sets `current_org` to the actor's **real**
   org, so the policy alone admits every `agent_threads` row of the page's org. Today every thread
   row has `org_id = user_id` (`agent.ts:97`), so no teammate's row exists to admit; the predicate
   keeps it so the day org-scoped threads land (Q6), and an I test inserts a teammate's thread with
   `org_id` = the page org and asserts no action sees it.
6. It returns a discriminated union. It never throws for an expected outcome: an
   `UnauthorizedError` becomes `unauthorized`, a `ForbiddenError` becomes `forbidden`, and a
   `notFound()` becomes `scope-changed` or `forbidden` by step 2. A database error is caught and
   returned as `unavailable`, which is **transient**. On the client, a rejected action call that is a
   network failure (offline, fetch error) is transient as well. Any **other** rejection is retried at
   most three times (D27) and then becomes `blocked: error` (§7.4). It is never retried for ever,
   because retrying a deterministic throw behind a "Retrying" footer is exactly #5512 thread
   4177659600.
7. It is rate limited per user with `checkRateLimit` (`lib/rate-limit.ts:62`) at 20 writes per
   second. A refusal is `{ outcome: "rate-limited" }`, which the client treats as transient.

### 4.1 Input schemas

```ts
const keySchema = z.object({
  orgId: z.uuid(),
  projectId: z.uuid().nullable(),
  conversationId: z.uuid(),
});
const mentionFieldSchema = z.string().max(256).refine(isNormalizedDraftText, "invalid");
const draftMentionSchema = z.object({
  id: mentionFieldSchema,                                // normalized like the text (amendment, #5724)
  type: z.enum(MENTION_TYPES),
  label: mentionFieldSchema.min(1),
  start: z.number().int().min(0),                        // UTF-16 offsets into text
  end: z.number().int().min(1),
});
const contentSchema = z.object({
  text: z.string().max(MAX_USER_MESSAGE_CHARS).refine(isNormalizedDraftText, "invalid"),
  mentions: z.array(draftMentionSchema).max(50)          // one span per pill
    .refine(m => distinctMentions(m) <= 20, "invalid"),  // the routes' cap (lib/ai/mentions.ts:50)
  artifacts: z.array(z.uuid()).max(10),
  cellTarget: z.object({ x: z.number().int().min(0).max(4), y: z.number().int().min(0) })
    .nullable(),                                         // the routes' cell shape (route.ts:71-74)
}).refine(spansAreValid, "invalid");  // sorted, non-overlapping, end ≤ text.length, text.slice(start, end) === "@" + label
```

**The text is stored once (maintainer decision (b), G34).** The draft holds no Lexical JSON. The
composer derives `{ text, mentions }` from the editor with one span **per pill**. (The send-time walk at
`elench-composer.tsx:156-170` dedupes; the deduped list, at most 20 as the routes require, is derived from the
spans at send, and the typeahead refuses a 21st distinct mention.) It rebuilds the editor from them with one pure function,
`contentToEditor(content)`: each gap split on exactly `\n` and `\t` (a line-break node per `\n`, a
tab node per `\t`, text nodes between), `$createMentionNode` for each span. Its
inverse is `editorToContent`, and a property test pins the round trip. **Not `insertRawText`
(amendment, #5724):** Lexical 0.52's `insertRawText` tokenizes with `/(\r?\n|\t)/`, so it folds
`\r\n` into one line break; normalization keeps `\r`, so a draft holding `\r\n` would come back one
unit shorter and every span after it would move. **A mention's `id` and `label` are normalized
too (amendment, #5724):** they are stored in `jsonb`, which refuses U+0000 and changes a lone
surrogate, so the schema refuses an `id` or `label` that `isNormalizedDraftText` rejects (U+0000
present, or not well-formed). With well-formed labels and text, no span can split a surrogate pair.
R7's worst case (256 × U+0001 ids and labels) is still admitted. `isNormalizedDraftText` is
`text === text.replaceAll("\u0000", "").toWellFormed()`: the composer applies the same
normalization on every `EDIT`, so the box never shows a character Postgres would change or refuse
(§1). Normalization runs in the editor, on input and paste, **before** any span is taken, so
offsets always index the normalized text. **One string is capped everywhere**: the box text as
typed, untrimmed. The composer's limit moves from the trimmed text (`elench-composer.tsx:171-175`)
to that same string, so a message the composer allows always passes zod, and trimming at send only
shortens it (R6). On send the draft row **is** the message source: a first turn's text is read from the locked
row (§5.1), and a later turn's text is the claim's own content, returned by `claimDraft` (D9). At no
moment is the text held twice, in the row or on the wire.

**Why not raise the cap instead.** A maximal message as Lexical JSON is 9.0 MB (§1). Storing it
would need `serverActions.bodySizeLimit` of about 10 MB, which is global and widens every server
action in the console, and it would ship up to 9 MB on every 800 ms autosave. The compact form has
a bound that follows from `MAX_USER_MESSAGE_CHARS` alone, so there is no separate byte cap to drift
from it.

**The bound, measured.** The largest `claimDraft` / `saveDraft` argument, encoded by React's
`encodeReply` exactly as the action call sends it, with 50 mentions of 200-character labels and 10
artifacts:

| Text (100,000 UTF-16 code units) | UTF-8 bytes stored | Action body |
|---|---|---|
| ASCII on one line | 100,000 | 115,316 B |
| 50,000 one-character lines | 100,000 | 165,316 B |
| 100,000 tabs | 100,000 | 215,316 B |
| 100,000 × U+4E2D (3-byte BMP) | 300,000 | 315,316 B |
| 50,000 emoji (surrogate pairs) | 200,000 | 215,316 B |
| 100,000 × U+0001 (JSON `\u0001`, 6 B each; the worst case) | 100,000 | **615,316 B** |

With every mention id and label also 256 × U+0001 (the per-field caps), the body is **757,235 B**,
measured the same way: 72% of the 1 MiB action limit (1,048,576 B, §1). That is the true worst
case for the schema above (R7). There is no `too-large` outcome any more: zod's character cap is the only size refusal,
and it is the same number the composer, `createThread` and the routes' 413 enforce, so a message
the composer allows always saves. A U test pins this: `encodeReply` of the worst-case argument is
under 1 MiB.

**Every send path carries a maximal draft.**

| Path | What crosses the wire | Largest | Limit |
|---|---|---|---|
| D10/D9 claim (`claimDraft`, also the flush) | content | 757,235 B (615,316 B with ordinary ids and labels) | 1 MiB action body |
| D10b first turn (`startConversation`, `origin: composer`) | key, token, turn id; **no text** (read from the row) | < 1 kB | 1 MiB |
| D10x external start (`startConversation`, external origin) | the prompt's text and mentions | 757,235 B | 1 MiB |
| D12 / D9 the turn itself (`sendMessage` → chat route) | the transcript, whose last user turn is ≤ 100,000 chars | the last turn ≤ 600 kB plus the transcript | 413 at 100,000 chars (`message-limits.ts:99`), so exactly 100,000 is accepted; the proxy's 10 MiB clone (§1), a dev limit unchanged here |
| `consumeDraft`, `releaseClaim` | key, token | < 1 kB | 1 MiB |
| the cache (`sessionStorage`) | `local` and `sending` content, as JSON | up to about 1.2 M code units in the pathological all-control-character case (U+0001 is 6 units in JSON) | the 1,000,000-unit budget (I4), counted in JSON units: past it the cache is refused and the footer says so truthfully ("This tab can't keep it either"); the server row still holds the frozen text (R7) |

A test per row: A › `a 100,000-unit draft of U+0001 claims, starts and stores the turn`;
A › `a 100,000-tab draft saves and the row's text round-trips`; S9 › `a 50,000-line paste is
claimed and sent as the first message`; S9 › `a 50,000-line paste is sent as a later turn`;
U › `the worst-case action argument encodes under 1 MiB`.

### 4.2 Actions

| Action | Input | Effect | Outcomes |
|---|---|---|---|
| `listDrafts` | `{ projectId, orgHint? }` (the org is the page's) | Settles any stale claim of the scope (S5). Reads the active and sending drafts of this scope, plus the discarded drafts of the last 24 h. It joins `agent_threads` on `id = conversation_id AND user_id = actor.userId` (tombstones included; §4 step 5) for each draft's thread status and title. | `{ outcome: "ok", orgId: actor.orgId, drafts }` |
| `saveDraft` | key, `baseRevision` (0 = none yet), content, `threadSeen?`, `tabId`, `failedSend?` | Locks the row `FOR UPDATE` and settles a stale claim (S5). Inserts when `baseRevision = 0` and no row exists. Updates when `revision = baseRevision` and the row is `active`. Clears `failed_send` when the text changes, unless it is `uncertain` (cleared only by `dismissFailedSend: true`, D31). With `failedSend` (`{ turnId, kind, error, uncertain }`, sent only by D10f for a failed **external** send, which has no claim to release), it sets `failed_send` to it, with `at := now()`, in the same compare-and-set as the content. Sets `thread_seen` only when the server finds the thread row. | `saved(revision)` · `conflict(row, thread)` · `claimed(row, thread)` · `discarded(row, thread)` · `gone(thread)` (no row, and `baseRevision > 0`) · `limit` (§4.3) · `invalid` · `scope-changed` · `unauthorized` · `forbidden` · `rate-limited` · `unavailable` |
| `claimDraft` | key, `baseRevision`, content, `turnId`, `token`, `kind`, `tabId` | S1 / S1r (§3.4). Settles a stale claim first. | `claimed-by-you(revision, content)` · `claimed(row, thread)` (another token) · `conflict(row, thread)` · `discarded(row, thread)` · `gone(thread)` · `wrong-kind(thread)` · `empty` · the refusals of `saveDraft` |
| `consumeDraft` | key, `token` | S3 | `consumed(revision)` · `not-claimed(row, thread)` (the token is no longer the row's) · `gone(thread)` |
| `releaseClaim` | key, `token`, `error`, `uncertain?`, `freshTurnId?` | S4 (or S3 when a later turn is already in the transcript, `hasTurn`, and no `freshTurnId` is given) | `released(row)` · `consumed(revision)` · `not-claimed(row, thread)` · `gone(thread)` |
| `touchClaim` (route handler `POST /api/elench/drafts/heartbeat`, not an action) | `{ orgId, conversationId, token }` | S7: the claiming tab's heartbeat (§3.4). Never settles anything. | 200 `touched` · 200 `not-claimed(row, thread)` · 200 `gone(thread)` · 400 invalid · 401 · 403 (`resolveTurnActor` refused the org) · 429 rate-limited |
| `discardDraft` | key, `baseRevision` | Sets `status = 'discarded'` and `discarded_at = now()`, and adds one to `revision`, when `revision = baseRevision` and the row is `active`. **It never touches `agent_threads`.** | `discarded(revision)` · `conflict(row, thread)` · `claimed(row, thread)` · `gone(thread)` |
| `restoreDraft` | key, `baseRevision` | Sets the row back to active when it is discarded at `baseRevision`. | `saved(revision)` · `conflict(row, thread)` · `gone(thread)` |
| `startConversation` | key, `revision` (the claim's), `token` (composer) **or** external text and mentions, `turnId`, `origin`, `cellTarget?`, `title` | §5 | §5 |
| `deleteThread` (changed) | `{ id, orgHint? }` | As today, plus `purge_elench_drafts_of_conversation(id)` in the same transaction (§6.3) | `{ purged }` |
| `countDraftsOfConversation` | `{ id, orgHint? }` | For the delete confirm | `{ count, orgs }` |

`not-claimed` is how a tab learns the outcome of a claim it abandoned: the row's `thread` says
whether the start committed (`firstTurnId = turnId`, the claim was consumed) or not (the claim was
released by the lease, or never landed), and the row carries the current text. No outcome makes the
client guess.

**`thread` on every refusal.** Each `conflict`, `claimed`, `not-claimed`, `discarded`, `gone` and
`draft-conflict` outcome
carries `thread: { status, firstTurnId, hasTurn }`, read from `agent_threads` **in the same
transaction** as the row it returns. `status` is §2's thread status, and `firstTurnId` is
`messages->0->>'id'` of a live row, or null when there is no live row or it has no messages.
`hasTurn` is whether the live row's `messages` hold a message `m` whose id is the turn id the
request names (the claim's, or the row's `claim_turn_id`) **and** for which
`turnText(m) === turnText({ parts: [{ type: "text", text: row.text }] })`: the **same** function on
**both** sides. It is how a later-turn claim's outcome is read. `turnText` is defined once, in ADR
0003 §5.2, and implemented once, in `lib/agent/turn-key.ts`, which **ADR 0003 slice 2 owns**; this
ADR imports it and never defines its own (§14: slice 4 is blocked by ADR 0003 slice 2). Its
definition, stated identically in both ADRs: the message's `text` parts joined in order with no
separator; then U+0000 removed and `toWellFormed()` (§4.1's normalization); then `\r\n` and `\r`
to `\n`; then trimmed. Applying it to the row's untrimmed text is what makes a later turn typed with
a trailing space or newline, which the send trims (D9b, as `elench-composer.tsx:171` does today),
compare equal to what the route stored. Revision 6 applied it to the stored side only, so such a
turn failed `hasTurn`, S5 then released it with a fresh id, and Enter answered and billed it twice
(#5512 review of revision 6, inline at line 600). An id match with a different text is not `hasTurn`
(ADR 0003 §9.4 change 1). This is what lets the client tell "my own start committed" from "another
tab edited the draft" without guessing (D17, #5512 thread 4177659608). The read names
`user_id = actor.userId` (§4 step 5), which is what keeps it to the caller's own threads.

### 4.3 Bounds

`saveDraft` refuses a **new** row when the scope already holds 200 active drafts. That refusal is
`limit`. An existing row is never refused for the count, and nothing is ever evicted (I3). The
client keeps the words in the tab and says so (§7).

## 5. First send and failed first turn

### 5.1 `startConversation`

```
startConversation({ orgId, projectId, conversationId, turnId, origin,
                    token?, revision?, text?, mentions?, cellTarget?, title })
```

The whole action is **one** `withActorScope` transaction:

1. `SELECT … FROM elench_drafts WHERE (user, org, conversation) FOR UPDATE`. Then the lease settle
   (S5), **unless** `origin = composer` and the row's `claim_token = token`: that request presents
   the live token, and S5 never runs inside such a request, whatever the claim's age. (Revision 6
   ran it unconditionally here, so a composer start queued behind Next's action queue for more than
   120 s settled its own claim and bounced the words back as a release.) For an external origin, or
   a composer token that is not the row's, the settle runs as everywhere else.
   - `origin = composer`: the row must be `sending` with `claim_token = token`, `claim_kind =
     first` and `claim_turn_id = turnId`. Otherwise return `not-claimed(row, thread)` (§4.2:
     `thread` carries the status and the committed first-turn id). Nothing is written. This is the
     fence: a start whose claim was released or settled can never commit.
   - An external origin: the row must be absent, or `active` at `revision`. A `sending` row answers
     `claimed(row, thread)`, and any other mismatch `draft-conflict(row, thread)`. Nothing is
     written. An external prompt is not the draft's text, so it takes no claim.
2. Decide the first turn. For `origin = composer`, the text, mentions and cell target are **read
   from the locked row**, never taken from the input. The claim froze the row at exactly the content
   the box showed (S1). For an external origin they come from the input, validated by `contentSchema`. The stored
   text is `text.trim()`, as every send trims (the composer's `submit`, `elench-composer.tsx:171`;
   D9b; D10y); mention spans are re-based onto the trimmed text.
3. `INSERT INTO agent_threads (id, user_id, org_id, project_id, title, messages) VALUES
   (conversationId, actor.userId, actor.userId, projectId, …, [{ id: turnId, role: "user",
   parts: [{ type: "text", text }], metadata: { mentions, cellTarget } }]) ON CONFLICT (id) DO
   NOTHING RETURNING id, revision`.
4. The insert wrote the row, so the outcome is `created(revision, threadRevision)`: the draft's new
   revision, and the inserted thread row's `agent_threads.revision` (1, its column default). That
   column is ADR 0003 slice 1's, which lands before this ADR's slice 1 (§14), so `threadRevision`
   is never null (ADR 0003 §9.4 change 4). In the same transaction, the draft row is updated as
   follows:
   - for `origin = composer`, S2: the content is emptied, the row is `active` and the claim is
     cleared;
   - for an external start, the content is left unchanged; when step 1 found **no** draft row, one is
     inserted (empty content, `revision` 1) with `ON CONFLICT DO NOTHING`, and if that insert wrote
     nothing (a concurrent save inserted the key first), the whole transaction rolls back, the thread
     insert included, and answers `draft-conflict(row, thread)`. So an external start and D10f's
     fencing save at base 0 can never both commit: whichever inserts the key second loses (D10f);
   - `failed_send` is set to null, `thread_seen` to true, and `revision` goes up by one.
5. The insert wrote nothing. The server reads the conflicting row with `WHERE id = conversationId
   AND user_id = actor.userId`, tombstones included, and returns exactly one outcome. A row of
   another owner, live or tombstone, is therefore never read, and both answer the same `conflict`
   (Q1's no-oracle point, pinned by an I test for each). For `origin = composer`, every outcome but
   `already-stored` also **releases the claim in the same transaction** (S4, with the outcome as the
   error), so the row is `active` with its text and is never left frozen:

| The conflicting row | Outcome | Draft row (composer) |
|---|---|---|
| none with `user_id = actor.userId` (another owner's id, live or tombstone) | `conflict(revision)` | released (S4) |
| a tombstone | `deleted(revision)` | released (S4) |
| `kind ≠ 'agent'`, `project_id` differs (null-safe), or zero messages | `conflict(revision)` | released (S4) |
| first message id ≠ `turnId` | `conflict(revision)` | released (S4) |
| first message id = `turnId` | `already-stored(revision)` | consumed, as for `created` (step 4) |

There is no `rewritten` outcome and no `realmId`. A stored first turn is never rewritten. A retry
of a released first send is a new claim (S1) at the released revision, so it sends exactly what the
box shows then, with the **same** `turnId` (D10).

Mentions are stored on the first message's `metadata`, so a stored turn carries its own mentions
(advisory A3). From now on every turn also carries its mentions on its own message: `sendMessage({ id:
turnId, parts, metadata: { mentions } })` (the `parts` form, §5.3 item 1). **This ADR changes no chat route**, so the routes keep reading
`body.mentions`, which the existing `pendingMentions` slot feeds through `prepareBody`
(`elench-conversation.tsx:158-195`, `:244-255`), exactly as on dev. The slot is staged
synchronously before the `sendMessage` of the same key, so it carries that send's mentions. Reading
them from the last user message's `metadata.mentions` instead, and then deleting the slot, is a
route change and belongs to #5515 (G12).

### 5.2 Who sends the turn

After `created` the client calls `sendMessage` **only if** the key is mounted and active in this
tab. It never calls it after `already-stored`, after a `draft-conflict` that reveals a committed
turn, or on a tab that merely loaded the thread. In each of those cases it runs `loadInto(id)` and
bumps the lineage, so `useChat` holds the stored transcript (G13). If the turn has no reply, the
transcript shows it with "No reply arrived" and Retry (`elench-conversation.tsx:223-229`). A send is
then always one visible user action on a visible turn.

### 5.3 The interface with ADR 0003 (#5515), and what drafts do while it is open

Answering and billing a turn exactly once is #5515, designed in ADR 0003 (#5548). This section is
the contract between the two ADRs; ADR 0003 §9.3-§9.4 states the same contract from its side, and a
change to either side changes both documents. Drafts need exactly two things from it, and give it
four:

1. **A send carries a client turn id.** It is the user message's own id. Drafts mint it at the
   claim (D9, D10) and store it as `claim_turn_id`. A first turn stores it as `messages[0].id`; a
   later turn sends it as the message's `id` (`sendMessage({ id: turnId, parts, metadata })`).
   **It must be the `parts` form**: the `text` form rebuilds the message from `text` and drops a
   caller's `id`, so the push mints a new one (`ai@6.0.300` `index.mjs:14636-14643`, `:14667-14670`).
   A U test pins that the pushed user message's id is `turnId`. It is kept across a release on the failed-send marker (§2) and
   across a reload through the cache (D26), and it is **never re-minted for a turn that is stored**:
   a committed start is loaded, not sent again (§5.2, D13, D17). So `(thread id, turn id)` names
   one turn from its birth, which is the key #5515 needs.
2. **A refused send says whether its turn is committed, whether the text it sent is the committed
   one, and whether it is answered**: ADR 0003's `TurnRefusal { refusal, turnId, committed,
   textCommitted, answered, revision, answerId }` (its §9.3). The client reads it in exactly one
   place, D9d: `committed: false` is a certain release (arm a), `committed && textCommitted` is a
   consume and then D20 (arm c), and `committed && !textCommitted` is a release under a fresh turn
   id (arm d).

What drafts give ADR 0003 (its §9.4 changes 1-4, adopted in revision 6; revision 7 corrected
changes 2 and 3):
- **The turn id**, minted at the claim and never re-minted for a stored turn (item 1), and replaced
  by a fresh id only for an edit the route refused as `turn-committed-different-text` (D9d (d), S4
  with `freshTurnId`, D31).
- **A text-aware settle**: S4's redirect to S3 and the S5 lease consume a later claim only when the
  stored turn's `turnText` equals the claimed text (`hasTurn`, §4.2); an id match with another text
  is released, so an edit is never consumed as if it had been sent.
- **The cell target on the message**: the empty-cell prompt is an **external** send (D10x into a
  new conversation, D10y into an existing one), and both put `cellTarget`, taken from the
  `SUBMIT_EXTERNAL` event, on the user message's `metadata`. A composer send (D9b, D10b) sends the
  draft content's `cellTarget`, which only D10f sets: the Retry of a failed cell prompt. **No send
  reads the widget grid's `pendingCellTarget` slot.** From slice 9 on the empty-cell effect passes
  the cell in the event and stops staging the slot, so nothing writes it again and no later turn
  can carry a stale target; ADR 0003 slice 9 deletes the slot with `takePendingCellTarget`.
  (Revision 6 put the target on D9b only, which a cell prompt never takes; revision 7 had D9b and
  D10y **read** the slot without clearing it, so once ADR 0003 slice 9 deleted the only take, every
  later turn carried the last clicked cell: #5548 delta review of revision 5, inline at line 905.)
- **The thread revision on `created`**: §5.1 step 4, D12.

**The order between the two ADRs' slices** (both §14 tables state it identically):
- ADR 0003 slice 1 (its migration) lands before this ADR's slice 1: both edit
  `lib/db/schema/agent.ts`, `programmables.sql` and the migrations, and `startConversation` returns
  the `revision` column slice 1 adds.
- This ADR's slice 4 is blocked by ADR 0003 slice 2 (`turn-key.ts`, `turnText`) and ADR 0003 slice
  4 (`resolveTurnActor`, which the heartbeat route uses).
- ADR 0003 slice 6 (the first that answers a refusal) is blocked by this ADR's slice 4 (the server
  half: S4's `freshTurnId`, S4/S5's text-aware `hasTurn`) and slice 7b (the client half: D9d's
  four arms). 7b is a pure reducer with no caller until slices 8-9; until then ADR 0003 slice 6's
  own composer path (its §9.3, `onTurnRefused`) is the only client, and it never consumes a draft.
  ADR 0003 slice 6 ships that composer path **only**: no store exists for it to check.
- This ADR's slice 9 is blocked by ADR 0003 slice 6: both edit `elench-conversation.tsx`,
  `use-elench-store.ts` and `app-shell.tsx`, and slice 9 wires `created.threadRevision` into the
  transport's revision through the setter slice 6 adds (D12). Slice 9 is also where the store first
  owns a send, so it adds ADR 0003 §9.3's **one-handler check**: `onTurnRefused` dispatches a
  refusal to the store (D9d, D10f, D20) when the store holds a `sending` entry for the refused turn
  id, and runs the composer path otherwise, with that ADR's C test `One refusal handler`. (Revision 7
  left the check in ADR 0003 slice 6, which cannot see the store; #5548 delta review of revision 5,
  inline at line 1451.)
- ADR 0003 slice 9 is blocked by this ADR's slices 7b and 9 (the store owns every send, D10f
  handles an external send's refusal, D10y carries the cell target, and the one-handler check is
  live), and deletes the composer path, `body.cellTarget`, `takePendingCellTarget` and the
  `pendingCellTarget` slot.

`turn-has-accepted-approval` (ADR 0003 revision 5) answers only a regenerate, which the drafts store
never sends, so no D9d arm reads it.

Drafts never read the chat route's billing org. A draft's tenant is the server action's page org
(§4), checked against the key on every write.

**The boundary between the two claims.** They guard different things and never overlap in time:

| | Draft claim (this ADR, §3.4) | Turn claim (#5515) |
|---|---|---|
| Guards | **this text is sent once**: one draft is consumed by at most one send | **this turn is answered and billed once** |
| Key | the draft row `(user, org, conversation)` + a per-attempt token | `(thread id, turn id, attempt key)` (ADR 0003 §4.1) |
| Lives | from Enter until the **hand-off** (§2): the start's commit, or the chat route's 2xx | from the route's acceptance until the answer is stored or the turn fails |
| Taken by | the client, through `claimDraft` | the chat route |
| Ends | consumed (S2/S3), released with the text intact (S4), or settled by the 120 s lease (S5) | #5515's lease and outcomes |
| Passes on | the turn id, never re-minted | — |

Neither table reads the other. The draft claim reserves no budget and answers nothing; the turn
claim never holds or returns draft text. The one place they meet is a later turn whose tab died
**after** the route accepted it and **before** `consumeDraft`: the lease cannot tell whether the
route answered, so it releases the text with `uncertain: true` and the same turn id (S5), and the
UI says the message may have been sent (D31). A re-send of that text is a send of the same turn id,
which #5515 refuses as `turn-in-progress` or `turn-answered` (D20). **While #5515 is open**, that one
case can be answered twice, as any re-send on dev can; the notice tells the user to check the
conversation first, and it is strictly narrower than dev, where a reload during a later turn loses
the words and a retype is always a new turn. **Once ADR 0003 lands** the case narrows further:
acceptance appends the user turn to the stored transcript in the same transaction (its decision 3,
§5), so from the hand-off on `hasTurn` is true and S5 **consumes**; `uncertain` is then left only
for a tab that died before acceptance committed, and its re-send is accepted or refused exactly
once by the turn claim.

**While #5515 is open, nothing about turns regresses against dev @ e02417059.**
- The chat routes, `components/agent/use-agent-chat.ts` and the budget hold are not changed by this
  ADR. D20 and D9d's arms (c) and (d) are dormant: no route returns those refusals yet.
- A committed start is sent **at most once by this design**: only the tab whose start returned
  `created`, and only while the key is mounted and active (D12). Every other path loads the
  transcript (§5.2). Today a lost `createThread` response makes Retry call it again and send again
  (#5423 4173024467), so this is strictly fewer sends.
- Retry on "No reply arrived" is `regenerate()`, as today (`elench-conversation.tsx:223-229`, `:302`).
  Two tabs that both press it can still both be answered and billed, as today. That case is #5515's.
- A later turn sent from a tab whose transcript is older than the row still replaces the row on
  save, as today (§12). Drafts only guarantee that **this design** never puts a tab in that state
  without loading the transcript first (D9, D22).

### 5.4 Where a failed first turn lives

| What failed | Where the words are | What every tab and device shows |
|---|---|---|
| The claim did not land (an error, a timeout, the database unreachable) | the box, and the row as it was | The words are in the box, editable again (D10c). Nothing was frozen. |
| The claim landed and the start did not commit (an error, a timeout, a crash, a tab close) | the draft row, `sending` and then released by this tab (S4) or by the lease (S5) | The words are back in the box with `failed_send`, and every reader shows "Not sent. Retry" with the same `turnId` (D11). While the claim is live, other tabs show "Being sent from another tab or device" (D30). |
| The transaction committed, and the response was lost | `agent_threads.messages[0]` | The thread is listed and shows "No reply arrived" + Retry (D17 loads it; nothing auto-sends). Who answers a Retry pressed in two places is #5515. |
| The commit succeeded, and the route then failed (402, provider error, abort) | `agent_threads.messages[0]` | as above. Retry is a second attempt the user asked for, and is billed as today. |
| A later turn: the route refused or failed before its 2xx | the draft row, released by this tab (S4) | The words are back in the box with "Not sent" and the route's reason (D9c). |
| A later turn: the tab died after the route's 2xx and before `consumeDraft` | the transcript, if the route saved it; otherwise unknown | The lease consumes if the transcript holds the turn, and otherwise releases with `uncertain` (S5, D31). §5.3 states the residual case. |
| The database is unreachable for the flush too | memory and the `sessionStorage` cache only | "Not saved to your account: kept in this tab only. Retrying." (§7) |

## 6. Cross-tab and cross-device semantics

### 6.1 Ownership

A draft row belongs to one key. Any tab or device of the same user in the same org may write it,
but only by compare-and-set. Two tabs on one conversation edit one row. The second writer's stale
base becomes `conflict(row)`, and the client resolves it without losing either text (D14-D16).

### 6.2 Discard is soft and draft-only

`discardDraft` marks the row discarded and keeps its content for **24 hours**. It never calls
`deleteThread`, so a Discard can never delete a conversation that another tab is using (G14). A
committed start is a listed thread whose words are its first message. It has no Discard: removing
it is the rail's Delete, with its confirm. In this tab, Undo calls `restoreDraft`. Another tab that
holds unsaved edits for the row gets `discarded(row)` on its next save. It keeps its words and
shows "Discarded in another tab or device. Restore". Restore is `restoreDraft` followed by a save at
the new base.

### 6.3 Deleting a thread

`deleteThread(id)` keeps its tombstone logic (`agent.ts:195-217`). In the same transaction it also
calls `purge_elench_drafts_of_conversation(id)`. That removes the user's drafts for that
conversation in **every** org, because an org-level thread is listed in every org (§1; G6). The
confirm dialog calls `countDraftsOfConversation` first and names the count and the number of orgs,
and says when one of them is being sent right now (a `sending` row; R8).
After the delete, another tab's next save gets `gone`. Edits it had saved are gone with the thread,
because the confirm counted them. Edits it never saved are words the confirm could not count, so
they move to a new conversation with a notice (D18). Nothing is resurrected (AC16).

### 6.4 What each tab learns, and when

A tab learns about another tab's or device's change at three moments: on its next write (the
outcome), on `listDrafts` (open, focus, scope change, and each `drafts` hint of the org's change
stream while the surface is open, at most once per 5 s; amended 2026-12-01, #7006), and on a chat
route's refusal once #5515 lands (D20). The change stream carries only "a draft of yours in this org
changed", never the row; the list is the read. A tab whose `local` is
empty adopts the server row silently. A tab that holds unsaved edits never has them overwritten (I5).

## 7. The client: a cache and a save queue

### 7.1 The entry

```ts
interface DraftEntry {
  key: DraftKey;                     // { orgId, anchor, conversationId }, immutable (I2)
  server: ServerDraft | null;        // the last row the server returned (state, claim, failed_send, last_sent); null = never seen
  local: Content | null;             // unacknowledged edits; null when equal to server's content.
                                     // While claiming/sending: ONLY the text typed after the claim.
  epoch: number;                     // bumped ONLY when the box content is replaced from outside (I6)
  claiming: { attempt: string; token: string; turnId: string; kind: "first" | "later"; content: Content } | null;
  sending: { attempt: string; token: string | null;  // null = an external send (D10x, D10y): no claim
             turnId: string; kind: "first" | "later"; text: string;
             mentions: DraftMention[]; cellTarget: CellTarget | null; origin: Origin; at: number;
             phase: "starting" | "routing" | "consuming" | "releasing" } | null;
  pendingFailedSend: FailedSend | null; // D10f's marker, sent with every save of this key until one is acknowledged
  abandoned: string[];               // tokens of this tab's own claims it gave up on (D32, D33)
  save: "idle" | "saving" | "retrying" | "held" | "blocked";
  blockedBy: BlockReason | null;     // §7.4
  conflict: { kind: "edited" | "discarded" | "gone" | "claimed" | "uncertain"; row: ServerDraft | null } | null;
  thread: ThreadStatus;              // from listDrafts and every outcome's `thread` (§4.2)
  transcript: "unloaded" | "loading" | "loaded"; // whether useChat holds this key's stored transcript
  ackSeq: number;                    // the request sequence number of the last write the server answered
}
```

The composer shows `local ?? server.content` while the key is idle, and shows only `local` (text
typed after the claim) while `claiming` or a claimed `sending` (`token ≠ null`) is set; an external send (`token = null`) leaves the box as it was; it is read-only while `claiming ≠ null`
(one round trip, D9/D10). A pending send shows as a "Sending…" bubble from `sending.text`.

**The queue (G32).** A single per-key queue holds at most one request in flight, and every write
goes through it: `saveDraft`, `claimDraft`, `startConversation`, `consumeDraft`, `releaseClaim`,
`discardDraft` and `restoreDraft`. Edits arriving during a request are coalesced into the next one.
Every request, `listDrafts` included, takes a sequence number from one per-tab counter when it is
**sent**. **Every request has a client timeout**: 30 s for `startConversation`, 15 s for every other
write. A server action call cannot be cancelled, so a timeout **abandons** the request: the slot is
freed at once, and the late answer is dropped by its sequence number (D32). Abandoning is always
safe, because no write is blind: a save is a compare-and-set whose late landing is recognized as this
tab's own (D14s), and every claim-bearing write names a token that the next step fences (§3.4, §5.1
step 1).

**The page org (G33).** The store keeps `pageOrg`: the org id of the page this tab shows, or null
while it is not known. It is set by D29. The queue sends a write for key `k` **only when
`k.orgId = pageOrg`**; otherwise the key is `held`, and nothing is POSTed. So a write is never sent
from another org's page by the store's own timing, and `scope-changed { reason: "other-org" }` is
left as a race between a navigation and a POST already on the wire, which is also held (D24).

**The tab id** (`last_writer`, `claimDraft`'s `tabId`) is minted per page load and kept in memory
only. A duplicated tab copies `sessionStorage`, so a cached id would make two tabs one writer.

### 7.2 Transitions

| # | State | Event | Guard | Effect |
|---|---|---|---|---|
| D1 | any | `OPEN_NEW` | the active key is `none`, with no content and no row | none (no clutter) |
| D2 | any | `OPEN_NEW` | otherwise | mint a key. `activeKey[scope] := k'`. The old entry is untouched. |
| D3 | any | `OPEN_ARTIFACT_NEW(a)` | — | mint a key. `local := { …empty, artifacts: [a] }`, saved. No thread row is created. |
| D4 | any | `SELECT(k)` | `k.scope = current` | `activeKey[scope] := k`. If `thread ∈ {listed, unlisted}`, run `loadInto` (`transcript := loading`, then `loaded`). Otherwise open the entry without `getThread` (G21); `transcript := loaded`, because there is nothing stored to load. |
| D5 | any | `EDIT(epoch, content)` | `epoch = entry.epoch`, `claiming = null` | `local := normalize(content)` (§4.1; or null when it equals `server.content` and nothing is being sent). The editor yields `text` and `mentions`; `artifacts` and `cellTarget` are carried over from the shown content, so an edit never drops a failed cell prompt's target. Schedule a save after 800 ms of quiet. |
| D6 | any | `EDIT(epoch, …)` | `epoch ≠ entry.epoch` | dropped. Only D9b, D10b, D11r, D15, D16, D17, D19, D22 (when it changes the shown content) and D30 bump `epoch`, and each of those replaces the box from outside. A list refresh, a save acknowledgement or a persist result never bumps it, so keystrokes typed meanwhile are kept (G16). |
| D7 | dirty | save timer, blur, `visibilitychange: hidden`, before SUBMIT | no request in flight; not `held`; `claiming = null` and `sending = null` (a frozen row is never saved; text typed during a send waits for the send's outcome) | `saveDraft(base = server?.revision ?? 0, local)` |
| D8 | saving | `saved(r)` | — | `server := { …sent content, revision: r }`, `ackSeq := seq`. If the save carried `pendingFailedSend`, it is cleared. If `local` still equals what was sent, `local := null` and the cache item is removed (I4). Otherwise save again. |
| D9 | Drafting | `SUBMIT` | `thread ∈ {listed, unlisted}`, `transcript = loaded`, the chat's `status ∈ {ready, error}` (no other request of this Chat in flight, R3), text non-empty and within the limit, no `conflict`, `claiming = null`, `sending = null` | `claiming := { attempt, token: mint(), turnId: server?.failed_send?.turnId ?? mint(), kind: later, content: the box }`, and `local := null`: the box now shows `claiming.content`, read-only, so `local` holds only what is typed **after** the claim answers. `claimDraft(base = server?.revision ?? 0, content, …)`. This **is** the flush; there is no separate save. (G35, R1) |
| D9a | Drafting | `SUBMIT` | `thread ∈ {listed, unlisted}`, `transcript ≠ loaded` | **No claim, no send.** The box is untouched. `loadInto(k)` and a lineage bump. The notice reads "This conversation has messages from another tab or device. They are shown now. Press Enter to send." A later SUBMIT is D9. (#5512 thread 4177659625) |
| D9b | claiming (later) | `claimed-by-you(r)` | `attempt = claiming.attempt` | `sending := { …claiming, text, mentions, cellTarget, phase: routing }` (all three from `claiming.content`), `claiming := null`, `server := { content, state: sending, revision: r }`, `epoch++`, and the box empties (`local := null`, shown as empty). Stage the mentions in the `pendingMentions` slot synchronously, then `sendMessage({ id: turnId, parts: [{ type: "text", text: text.trim() }], metadata: { mentions, cellTarget } })`, where `cellTarget` is the claimed content's (`claiming.content.cellTarget`): null for an ordinary composer turn, and the cell of a failed cell prompt for its Retry (D10f). It **never** reads the widget grid's `pendingCellTarget` slot (§5.3). The empty-cell prompt itself is not a composer send: it is D10x / D10y (ADR 0003 §9.4 change 3). |
| D9c | sending (later, routing) | that turn's chat request reaches `status = streaming` (the hand-off, §2), or, once ADR 0003 lands, its stream carries `data-turn-accepted { turnId }` (ADR 0003 §5: the route answers 2xx only after acceptance), whichever is first | `turnId = sending.turnId`, and it is the last user message | For an external send (`sending.token = null`, D10y): `sending := null`; there is no claim to consume. Otherwise `phase := consuming`. `consumeDraft(token)`. On `consumed(r)`: `server := empty active row at r`, `sending := null`; if `local ≠ null` (typed after the claim), save it at base `r`. On `not-claimed(row, thread)` (the lease ran first, which needs 120 s with no heartbeat): if `row.last_sent.turnId = turnId`, adopt as consumed; otherwise the lease released the text although the route has it, so `conflict := uncertain` with the bar "This message was sent, and a copy came back to the draft because the send took too long to confirm. **Discard the copy** / **Keep it**". Nothing is sent automatically. |
| D9d | sending (later, routing) | that turn's chat request fails **before** `streaming`: a non-2xx, a network error, Stop, or 60 s without reaching `streaming` (the tab then calls `stop()`, so the route sees a disconnect) | `turnId = sending.turnId`, `sending.token ≠ null` (an external send's failure is D10f, which reads the same four arms) | Remove the optimistic user message `turnId` from `useChat` (it never reached the route's transcript). Then, by what failed: **(a) a certain refusal**, one the route answers before its budget hold and which stores nothing: 401 (no session, `route.ts:162-163`; `assistant/route.ts:171-172`), 503 (AI not configured, `route.ts:164-168`; `assistant/route.ts:173-177`), 400 (`route.ts:175-186`, `message-limits.ts:96`), 413 (`message-limits.ts:99`) and 402 (the budget refusal, `route.ts:205-215`; `assistant/route.ts:217`). There is no 429 on either route (revision 6 listed one; `git grep 429` over both routes and `message-limits.ts` is empty). And, once ADR 0003 lands, every typed refusal with `committed: false` (409 `thread-busy`, `transcript-stale`, `client-outdated`; 410 `thread-deleted`; 404 `thread-not-found`, `project-not-found`; 403 `org-forbidden`; ADR 0003 §9.4 change 2): `phase := releasing`, `releaseClaim(token, error, uncertain: false)`, then D11r / D11c / D11n. The card reads "Not sent: <reason>. Your message is back in the box." `transcript-stale` also runs `loadInto(k)` and reads "This conversation has newer messages. They are shown now. Press Enter to send." (D9a's wording), and `thread-deleted` is D18 after the release. **(b) An uncertain failure**: Stop, the 60 s deadline, a network error, any status not listed in (a) or (c)-(d), which includes 500, 502 and 504 (a 503 is the route's own refusal, above; revision 6 read it as uncertain and showed a false "may already have been sent"): `releaseClaim(token, error, uncertain: true)`, because the route may still finish and save the turn in the background (`onFinish` runs on abort, `ai@6.0.300` `index.mjs:6700-6712`), and the box then shows D31's card instead of "Not sent" (R4). **(c) A refusal that says the turn is committed with this text** (ADR 0003 `turn-in-progress`, `turn-answered`: `committed: true`, `textCommitted: true`): **not** a failure. `consumeDraft(token)`, then D20. **(d) `turn-committed-different-text`** (`committed: true`, `textCommitted: false`): an earlier text is stored under this id, so the box's text is a new turn. `releaseClaim(token, error, freshTurnId: mint())` (S4 with `freshTurnId`; never consumed), then D11r, `loadInto(k)` and a lineage bump; the card reads "An earlier version of this message was already sent. It is shown above. Your edit is still in the box." Enter sends the edit under the fresh id (ADR 0003 §9.4 change 1). Retry is Enter on the box in every arm. Arms (c) and (d) are dormant until ADR 0003 slice 6 lands. |
| D10 | Drafting | `SUBMIT` | `thread ∈ {none, deleted}`, text non-empty and within the limit, no `conflict`, `claiming = null`, `sending = null` | `claiming := { attempt, token: mint(), turnId: server?.failed_send?.turnId ?? mint(), kind: first, content: the box }`, and `local := null`, as in D9. `claimDraft(base = server?.revision ?? 0, content, …)`. |
| D10b | claiming (first) | `claimed-by-you(r)` | `attempt = claiming.attempt` | `sending := { …claiming, text, mentions, cellTarget, phase: starting }`, `claiming := null`, `server := { content, state: sending, revision: r }`, `epoch++`, the box empties and the bubble shows. Then `startConversation(origin: composer, token, turnId, revision: r)`. The server reads the text from the frozen row (§5.1 step 2), which is exactly what the box showed. |
| D10c | claiming | any other answer: `conflict`, `claimed`, `discarded`, `gone`, `wrong-kind`, `empty`, `limit`, `invalid`, `scope-changed`, `forbidden`, `unauthorized`, transient, or the claim's own timeout (D32) | `attempt = claiming.attempt` | `local := claiming.content` (null when it equals `server.content`), `claiming := null`. **Nothing is sent**, and the box shows the same words, editable again. The outcome then takes its own transition (D14-D16, D18, D24, D27, D28, D30), and the notice is prefixed "Not sent:". On a timeout the token also goes to `abandoned` and `releaseClaim(token)` is queued (D33), because the claim may have landed. (#5512 thread 4177659605) |
| D10x | any | `SUBMIT_EXTERNAL(text, mentions, cellTarget?)` | `thread ∈ {none, deleted}`, no `claiming`, no `sending`, the row is not `sending` | `sending := { attempt, token: null, turnId: mint(), kind: first, text, mentions, cellTarget, origin, phase: starting }`. `startConversation(revision: server?.revision ?? 0, origin, text, mentions, cellTarget, …)`. The box is untouched. An external prompt is not the draft's text, so it takes no claim (§5.1 step 1). Its failure is D10f. |
| D10y | any | `SUBMIT_EXTERNAL(text, mentions, cellTarget?)` | `thread ∈ {listed, unlisted}`, `transcript = loaded`, the chat's `status ∈ {ready, error}`, no `claiming`, no `sending` (otherwise D10z) | `sending := { attempt, token: null, turnId: mint(), kind: later, text, mentions, cellTarget, origin, phase: routing }`, then `sendMessage({ id: turnId, parts: [{ type: "text", text: text.trim() }], metadata: { mentions, cellTarget } })`. The box is untouched; an external prompt takes no claim, so there is no heartbeat (D34 needs a token). The entry exists so the send has an owner: its hand-off is D9c's token-less arm, and its failure is D10f. This is the empty-cell prompt's path into an existing conversation: `elench-conversation.tsx:313-324` stages the cell (`setPendingCellTarget`) and sends the text; slice 9 turns that effect into `SUBMIT_EXTERNAL(text, [], { x, y })` with the cell taken from `pendingCellRequest`, and the effect **stops staging** `pendingCellTarget` (§5.3), so the target is on the stored message when ADR 0003 slice 9 deletes `body.cellTarget`. (With `transcript ≠ loaded`, D9a first.) |
| D10f | sending, `token = null` (an external send) | D10x's start answers anything but `created` / `already-stored` (D12 / D13) or `deleted` / `conflict` (D18), or fails, or passes its 30 s timeout (D32); or D10y's chat request fails before `streaming` (D9d's event) | `attempt = sending.attempt` | **The prompt goes into the box, and the save that puts it there fences the send.** For D10y, remove the optimistic user message first, and read the failure with D9d's arms: (c) `turn-in-progress` / `turn-answered`: the prompt is stored, so nothing goes back; `sending := null`, then D20. `thread-deleted`: D18, which carries the prompt into a new conversation without its cell target (a cell names a place in **this** conversation's grid). Otherwise (D9d (a) or (b); (d) cannot answer a freshly minted id, and is read as (b)): `epoch++`; the box shows `sending.text` with its mentions, then `"\n\n"` and what the box held (`local ?? server.content`) when that is not empty; its `cellTarget := sending.cellTarget`; `pendingFailedSend := { turnId: sending.turnId, kind, error, uncertain }`, with `uncertain` true only for D9d (b); and `saveDraft(base = server?.revision ?? 0, that content, failedSend)` (§4.2). `sending := null`. The outcome: **`saved`** (D8): for D10x the start can no longer commit, because it needs the row absent or at the revision it was sent with, and this save moved it (§5.1 steps 1 and 4); the card reads "Not sent: <reason>. Your message is back in the box." for (a), plus D9d (a)'s `transcript-stale` load and wording, and D31's card for (b). **`conflict(row, thread)` with `thread.firstTurnId = sending.turnId`**: D10x's start committed first, so the prompt is taken back out of the box (the box keeps what it held before) and D17 runs. **Any other outcome** is the save's own (D14-D16, D24, D27-D30), with the merged content kept in `local` and the marker in `pendingFailedSend`, so nothing is lost (I5). The Retry is Enter on the box: a claimed composer send (D9 / D10) under `failed_send.turnId` with the content's `cellTarget`. (Revision 7 had no such arm: D10y's request had no entry, so after ADR 0003 slice 9 deleted the composer path a refused cell prompt was lost; #5512 delta review of revision 7, inline at line 981.) |
| D10z | claiming or sending | `SUBMIT` / `SUBMIT_EXTERNAL` / Retry | — | refused: "Wait for the message that is being sent." Across tabs and devices the claim serializes sends (D30). |
| D11 | sending (first, starting) | `START_FAIL(error)`: a rejected call, `unavailable`, or the start's 30 s timeout (D32) | `attempt = sending.attempt`, `sending.token ≠ null` (an external start's failure is D10f) | `phase := releasing`. `releaseClaim(token, error)`. The bubble reads "Not sent yet. Checking…". **Nothing is put back in the box yet**: the words go back only when the server says the start can no longer commit (D11r), so there is never a moment where the box and a committed turn both hold them (G31). |
| D11r | releasing | `released(row)` | — | The release is definitive (§3.4: the start, or the route, can no longer consume this claim). `epoch++`. `server := row`. The box shows `row.text`, followed by `"\n\n" + local` only when `local ≠ null`. `local` is non-null here only for text typed **after** a claim answered (D9b, D10b), because D9/D10 set it to null at the claim and a restored `claiming` carries none (R1). The merged content is saved at `row.revision`. `sending := null`. The card reads "Not sent. Your message is back in the box." |
| D11c | releasing | `not-claimed(row, thread)` | `row.last_sent.turnId = turnId`, or `thread.firstTurnId = turnId`, or `thread.hasTurn` | The send was consumed before the release arrived: D17 (a first turn) or D9c's `consumed` arm (a later turn). |
| D11n | releasing | `not-claimed(row, thread)` | otherwise | The claim was released by the lease, or never landed. As D11r with the returned row. |
| D11t | releasing | the release fails transiently or times out | — | Retry with D27's backoff. The token stays in `abandoned` and in the cache. The words are safe in the frozen row and in the cache; the lease settles the row after 120 s of silence at the latest (S5). |
| D12 | sending (first) | `created(r, threadRevision)` | `attempt = sending.attempt` | `server := { empty, active, revision: r }`, `thread := listed`, `transcript := loaded` (the tab's `useChat` is empty for a new conversation, exactly as on dev), `sending := null`. `threadRevision` seeds the transport's base revision through the setter ADR 0003 slice 6 adds to `useAgentChat` (its §9.1), so the first `sendMessage` carries the right base revision. Slice 9 wires it; it lands after ADR 0003 slice 6 (§5.3, the order). If `k` is mounted and active, `sendMessage({ id: turnId, parts: [{ type: "text", text: the stored text }], metadata: { mentions } })` pushes the one turn, so the transcript the route saves starts with `messages[0].id = turnId`, the stored one (R5). Otherwise nothing runs, and the transcript shows "No reply arrived" on open. Pending `artifacts` are placed, and a placement that fails gets a toast naming the artifact. If `local ≠ null` (typed during the send), it is saved at `r`. |
| D13 | sending | `already-stored(r)` | attempt matches | As D12, but **no** `sendMessage`: `loadInto(k)` and a lineage bump (§5.2). |
| D14 | dirty | `conflict(row)` on save | `local` equals `row.content` | adopt: `server := row`, `local := null` |
| D14s | dirty | `conflict(row)` on save | `row.last_writer = this tab's id` | This tab's own abandoned save landed (D32). Save `local` at `base = row.revision`, silently. (G32) |
| D15 | dirty | `conflict(row)` on save | otherwise | `conflict := edited`. The box keeps `local`. The bar reads "Changed in another tab or device", with **Keep mine** (save at `base = row.revision`) and **Use theirs** (`epoch++`, `local := null`, `server := row`). When `row.last_sent` is newer than our base, the bar reads "This message was sent from another tab or device" and names its first 60 characters from the transcript once loaded. No autosave runs while the conflict is open. The words stay in memory and the cache. |
| D16 | dirty | `discarded(row)` | — | `conflict := discarded`. The box keeps `local`, with **Restore** (`restoreDraft` and then save) and **Let it go** (`epoch++`, entry removed). |
| D17 | any | a first send of this tab is learned to be committed (D11c, D26) | — | `thread := listed`, `sending := null`, `loadInto` and a lineage bump, and no auto-send. The box holds only `local`, the text typed **after** the claim. It never holds the sent text, because the claim emptied the box and only a definitive release puts the text back (G31). The notice reads "Your first message was sent", plus "The text you typed after it is still in the box" only when `local ≠ null`. |
| D18 | any | `startConversation` answers `deleted` or `conflict` (§5.1 step 5; the claim was released in that transaction), D9d's `thread-deleted` refusal after its release, or `gone(thread)` on save with `local ≠ null` | — | **FORK**: mint `k''` in the same scope, carry `sending.text` and its mentions (or the start's external prompt), then `local`, and `artifacts`, and save under `k''` at base 0. On `saved`, `discardDraft(k, released revision)`, so the words live in one row (soft, 24 h). `sending := null`. `activeKey` moves only if it was `k`. The notice reads "That conversation was deleted. Your message is kept in a new one." or "This conversation was started from another tab or device. Your message is kept in a new one." |
| D19 | any | `gone(thread)` on save with `local = null`, `claiming = null` and `sending = null` | — | `epoch++`. `server := null`. If `k` is not the active key, remove the entry. If the thread is `deleted`, the notice reads "Removed the unsent message of a conversation you deleted." |
| D19L | any | `listDrafts` (request sequence `q`) no longer lists `k` | `local = null`, `claiming = null`, `sending = null`, `server ≠ null`, **and** `ackSeq < q` | as D19. A key the server never acknowledged is **never** removed by a list, and neither is a key whose last write was answered after the list was requested. (#5512 thread 4177659614) |
| D20 | any | a chat route refuses a turn as `turn-in-progress` or `turn-answered` (ADR 0003 §9.3: `committed: true`, `textCommitted: true`) | — | **Dormant until ADR 0003 slice 6 lands.** No error card. If this tab holds the turn's claim, `consumeDraft(token)` first (D9d (c)). `loadInto(k)` and a lineage bump. For `turn-in-progress` the loaded transcript ends on the user turn, so it reads "Being answered in another tab or device" instead of "No reply arrived", and `getThread` is read at once, on each `turns` hint of the org's change stream, and 95 s after a read that still found the turn running, until its `inFlight` is null, then loaded again (amended 2026-12-01, #7005: it was a 5 s poll). For `turn-answered` the load is all. This is the transition ADR 0003 names as "D20"; its other refusals are D9d's arms (a) and (d). |
| D21 | Drafting / Failed | `DISCARD` | `claiming = null`, `sending = null`, the row is not `sending` | `discardDraft(base)`. The Undo toast calls `restoreDraft`. A `conflict` answer means another tab changed it, so the discard did not happen; the notice says so and shows that text (D15). A `claimed` answer is D30. |
| D22 | — | `SERVER_ROWS(list)` (`listDrafts`, request sequence `q`, succeeded for the current scope generation) | — | Only keys of the list's own scope are read. For each listed key with `ackSeq < q`: a row in `sending` whose token is not in `abandoned` is D30, and one whose token is is D33; a row that is `active` while this tab holds a claim (`sending.token ≠ null`) is read by the claim-outcome table as `not-claimed(row)` (the claim was consumed, or settled after 120 s of silence), never adopted into the box directly (R9); otherwise, if `local = null` and `claiming = null` and `sending = null`, adopt the row (`epoch++` only when the content differs from what is shown); if `local ≠ null` and the row's revision is newer than our base, set `conflict := edited` (D15). A row with `failed_send.uncertain` is D31. A key whose last write was answered after `q` keeps its newer state. Unlisted keys go to D19L. Thread status is updated, and **when a mounted key's status changes from `none`/`deleted` to `listed`/`unlisted`, run `loadInto(k)` and bump the lineage**. `listDrafts` failing changes nothing (§7.4). (#5512 thread 4177659625) |
| D23 | — | `SCOPE_CHANGE(s')` (org switch, an anchor change through `openPanel`/`openModal`/`togglePanel`, `use-elench-store.ts:218-263`) | — | The selector shows only `s'`. `activeKey := activeKey[s']`. Requests in flight carry their own key and never read the active one. `listDrafts` runs for `s'` with a generation guard, so a late answer for `s` is dropped (AC7). An org change is also `PAGE_ORG(null)` (D29) at once. |
| D24 | — | any outcome `scope-changed` | — | For `reason: "other-org"` the key is `held` (not blocked): its words stay in memory and the cache under the org id key, and D29 resumes it when this tab shows that org again. The footer reads "Not saved yet: this tab shows another organization. It saves when you go back to <org name> in this tab." For `reason: "address"` the key is `blocked: scope` with the bar "This organization's address changed. Open it at its new address in this tab to save.", linking to the same path under the returned slug; following the link is a `PAGE_ORG` for the same org id, which re-arms it (D29). No other org ever sees the words (G17, G33; #5512 threads 4177659600, 4178302266). |
| D25 | — | `VIEWER_CHANGE(A → B or none)` from `useViewer()` (`components/providers/viewer-provider.tsx:86-100`) | — | Memory and every cache item are cleared. A's saved drafts are on the server for A; a claim A held settles by the lease. The menu sign-out (`components/shell/sidebar-profile.tsx:76`) confirms first when an entry is unsaved, held or sending: "N messages are not saved to your account yet and will be lost." |
| D26 | — | `LOAD(scope)` | — | Remove cache items of other viewers. Read this scope's cache items, zod-validated: unsaved edits with their base revision, and any `claiming` or `sending` with its token. Then `listDrafts`, then D22 with those as `local`. A restored `claiming` or `sending` is released at once by its own token (`releaseClaim(token, "reload", uncertain: kind = later and phase ≠ starting)`), and the answer is read by D11r / D11c / D11n, so a committed first send lands in D17 and an uncommitted one is back in the box. A restored **external** `sending` (`token = null`) is D10f with `error: "reload"`: for D10x the fencing save decides (`saved`, or the committed start's `conflict`); for D10y it is arm (b), `uncertain`, because the route may have accepted it. |
| D27 | — | a write fails transiently (`unavailable`, `rate-limited`, a network failure) | — | `save := retrying`, with backoff 1, 2, 4 … 60 s and an immediate retry on `online`. Any **other** rejected call is retried at most three times and then goes to D28 as `error` (§4 step 6). Raise a notice **each time a key enters** an unsaved state (G19). |
| D28 | — | a write answers `unauthorized` / `forbidden` / `limit` / `invalid`, or D27 gives up with `error` | — | `save := blocked` with the reason (§7.4). The words stay in memory and the cache. A blocked key is not retried automatically, except `unauthorized` (retried once after the viewer signs in again in this tab) and `limit` (retried when another draft of the scope is sent or discarded). |
| D29 | — | `PAGE_ORG(id \| null)`: null is dispatched **synchronously before** the navigation starts (the org switcher before its `router.push`, and a `popstate` listener for Back/Forward), so no write is handed to Next after a switch began; the id arrives when `listDrafts` for the new scope generation answers `orgId` | — | `pageOrg := id`. With an id, every key of that org that is `held`, or `blocked: scope` for `address`, resumes its queue and saves its `local`. A key of any other org stays or becomes `held` (§7.1). A write handed to Next **before** the switch may still be POSTed to the new page; it answers `other-org` and is held (D24). (G33, R2) |
| D30 | any | an outcome or a listed row shows the row `sending` under a token **not** in `abandoned` | — | Another tab or device is sending this draft. `conflict := claimed`. The box is read-only and keeps whatever it shows (an unsaved `local` is kept, I5); the bar reads "Being sent from another tab or device." No autosave. The row's end is a write (a consume or release), so the `drafts` hint re-lists it; while it lasts the store also re-lists once 125 s after the claim was last seen, which is what settles a claim whose holder died (S5) (amended 2026-12-01, #7006: it was a 10 s poll). When the row is `active` again: if `row.last_sent.turnId = row's former claim turn id`, the message went out, so with `local = null`, or `local` equal to the sent content, the box adopts the emptied row and the notice reads "This message was sent from another tab or device", and the transcript is loaded (D22); a different `local` is D15. If the row came back with its text (released), it is adopted as in D22. (G35) |
| D31 | any | a row arrives with `failed_send.uncertain = true` | — | The text is in the box (adopted as in D22, or kept as `local`). `conflict := uncertain`, and the card reads "This message may already have been sent: the tab that sent it stopped confirming. Check the conversation before you send it again", with **Show conversation** (`loadInto`). Enter is allowed and sends the same turn id (§5.3). The marker, and with it the turn id, survives edits: `saveDraft` keeps an `uncertain` marker until the card's **Dismiss** clears it, so a corrected re-send still carries the same turn id for #5515 (R10) **until** the route answers `turn-committed-different-text`; from then on the edit is a new turn under a fresh id (D9d (d); ADR 0003 §9.4 change 1). "Never re-minted for a stored turn" still holds: the fresh id names the edit, which is not stored. |
| D32 | any | a queued request's client timeout passes (§7.1) | — | The request is abandoned: the slot is freed and the late answer is dropped by its sequence number. A claim goes to D10c, a start to D11, a release to D11t, a consume is retried (D27; a `not-claimed` is read as in D9c), and a save is retried at the same base (D14s recognizes a late landing of the abandoned one). (G32) |
| D33 | any | an outcome or a listed row shows the row `sending` under a token **in** `abandoned` | — | This is this tab's own abandoned claim, never another tab's. `releaseClaim(token)` at once, read by D11r / D11c / D11n; the token leaves `abandoned` on `released` or `not-claimed`. |
| D34 | `sending` with a token (a **granted** claim), in every phase; never `claiming` | every 20 s, and at once on `visibilitychange: visible` | `sending.token ≠ null`; the timer starts at `claimed-by-you` (D9b, D10b) and stops when `sending` clears | `touchClaim(token)` (S7): a `fetch` to `POST /api/elench/drafts/heartbeat`, never a server action, so it runs outside the per-key queue **and** outside Next's global action queue (§1, §3.4), with a 10 s fetch timeout of its own. A claim not yet granted has nothing to renew: a heartbeat sent while `claiming` could overtake `claimDraft` and answer `not-claimed` for a claim about to land (revision 7.1). **Reading the answer.** `touched` changes nothing. `not-claimed(row, thread)` and `gone(thread)` are read only if, when the answer arrives, `sending.token` is still the token it carried **and** `phase = routing`: then no write of this claim is outstanding, so `not-claimed` can only mean the lease settled it (this tab was silent past 120 s), and it goes to the claim-outcome table (consumed if `last_sent` or `hasTurn` names this turn, D11n otherwise), and `gone` to D35. In `starting`, `consuming` or `releasing`, a start, consume or release of this token is in flight and its own answer, from its own transaction, decides; a heartbeat that raced it is dropped, so a heartbeat landing after the start committed can never pre-empt D12's send with D17. 401 or 403 **stops** the timer for this claim (the session ended, or `resolveTurnActor` refused the org: a removed member), and the lease settles it; a 429 or any other failure is retried at the next tick. |
| D35 | `sending` | `gone(thread)` from `consumeDraft`, `releaseClaim`, `touchClaim` (read only in `routing`, D34) or `startConversation` (a delete elsewhere purged the frozen row, §6.3) | — | Before the hand-off (`phase ∈ {starting, routing, releasing}`): D18, so `sending.text` moves into a new conversation with "That conversation was deleted. Your message is kept in a new one." After it (`consuming`): the text is the sent turn, so `sending := null` and D19. (R8) |
| D36 | Drafting | `EDIT` whose `local` text newly matches the credential detector (Q7) | this key has no credential acknowledgement | **The autosave is held, so the paste never reaches the server unasked**: `save := held` with reason `credential`, and D7 does not run for this key. The notice (Q7) offers **Save to my account** (acknowledge: the key records it, the hold lifts, D7 runs) and **Keep in this tab only** (the hold stays; the words are in memory and the cache, I4, and `beforeunload` asks before a close). Editing the match away lifts the hold. Enter still works: a claim stores the content because the user chose to send it, and the sent turn is stored anyway. (Revision 7; the review of revision 6 showed the 800 ms autosave had written the secret before revision 6's notice appeared.) |

**Reading a claim's outcome.** It reads only the outcome and the `thread` and `last_sent` the server
returned with it, from the same transaction (§4.2), so it never guesses. `turnId` is this tab's
claim's turn id.

| Outcome | Server state it proves | Transition |
|---|---|---|
| `claimed-by-you(r)` | the row is frozen under our token | D9b / D10b |
| `created(r, threadRevision)` / `already-stored(r)` | the first turn is stored, and the claim consumed in the same transaction | D12 / D13 |
| `consumed(r)` | the later turn's claim is consumed | D9c |
| `released(row)` | the claim is gone and **nothing can consume it any more** | D11r |
| `not-claimed(row, thread)`, with `row.last_sent.turnId = turnId`, `thread.firstTurnId = turnId` or `thread.hasTurn` | the send was consumed | D17 (first) / D9c (later) |
| `not-claimed(row, thread)`, otherwise | the lease released it, or the claim never landed | D11n |
| `deleted(r)` / `conflict(r)` from `startConversation` | the conversation is not ours to start; the claim was released in the same transaction | D18 |
| `claimed(row)` | another token holds it | D30, or D33 when the token is ours |

A send therefore never reads as "changed in another tab" when it was ours, and another tab's edit
never reads as "your message was sent" (#5512 thread 4177659608).

**Invariants.**
- **I1. One editable text per conversation.** Before a send the words are the draft. During the
  claim the box is read-only (D9/D10). While the claim is live the words are the frozen row and
  `sending.text`, which is not editable, and the box holds only text typed afterwards. Afterwards
  they are the stored turn, or back in the box after a **definitive** release (D11r). No moment has
  two editable copies, and no moment has the same words in the box and in a stored turn (G31).
- **I2. The key is immutable**: `(orgId, anchor, conversationId)`. Only FORK (D18) re-keys, and
  only into a new key.
- **I3. Nothing evicts words.** Words leave the draft only by a consume (S2, S3, or S5 when the
  transcript holds the turn), D19/D19L (gone, with nothing unsaved and nothing unacknowledged), D21
  (discard), D15 "Use theirs", D16 "Let it go", D9c "Discard the copy", D18's discard after the fork
  saved, or D25 (viewer change). No cap, timeout, storage failure, list refresh, remount or
  navigation removes them. A timeout only ever releases, and a release keeps the text.
- **I4. The cache holds only unacknowledged words.** A key's `sessionStorage` item exists only while
  `local ≠ null`, `claiming ≠ null`, `sending ≠ null` or `pendingFailedSend ≠ null`, and is removed on D8 and when a send's
  outcome is read. A cache write that fails or would cross the 1,000,000-code-unit budget is not
  retried. The key is marked "this tab can't keep it either" (§7.4), and Elench never takes room
  from the canvas draft or the pending paid setup (G7).
- **I5. Unsaved edits are never overwritten** by a server row, a list refresh or another tab.
  Only the user's choice in D15/D16 replaces them.
- **I6. A stale editor update is never applied.** `epoch` changes only when the box is replaced
  from outside (the transitions D6 lists). An `EDIT` stamped with an older epoch is dropped. Typing
  during a refresh or a save is never dropped (G16).
- **I7. A stored turn id is never re-minted, and a stored turn is never sent from an unloaded
  transcript.** A committed start is loaded (D13, D17), and a send into a listed thread needs
  `transcript = loaded` (D9, D9a, D22). This is the half of turn identity drafts own (§5.3).
- **I8. Tenancy is the server's.** Drafts are keyed by the server-resolved org id. Every action
  compares it with the page's actor (§4 steps 2-3), and a page that no longer resolves answers a
  true refusal, never a throw the client retries. The client never POSTs a key's write from another
  org's page (D29).
- **I9. Exactly one send consumes a draft.** Every send of the draft's text claims it first (D9,
  D10), the claim is a compare-and-set at the revision the box showed, and a consume needs the
  claim's token. Two tabs or devices that press Enter on one draft get one `claimed-by-you` and one
  `claimed` or `conflict` (G35).
- **I10. No unanswered request holds a key's queue.** Each has a client timeout, and its
  abandonment is safe (§7.1, D32) (G32). Abandoning frees the **per-key** slot only: Next's own
  action queue still runs the abandoned call, so a later **action** can wait behind it. Correctness
  never depends on that latency: the claim is kept alive by heartbeats (D34), not by deadlines (R2),
  and the heartbeat is a route-handler `fetch`, which never enters Next's action queue
  (`next@16.3.8`: `callServer`, `client/app-call-server.js:14-26`, is the only way into
  `dispatchAction`, `client/components/app-router-instance.js:108-170`). Revision 6 said the same
  sentence while the heartbeat was itself a server action, which made it false.

### 7.3 The cache

`sessionStorage["alethia:elench:v3:" + viewerId + ":" + orgId + ":" + anchor + ":" + conversationId]
= { base, local, claiming?, sending?, abandoned, epoch }`, zod-validated on read. A claim's token
is cached with it, so a reload can release its own claim (D26). `activeKey[scope]` is mirrored per tab
under `alethia:elench:v3:active:…`. It holds no words. At the first `LOAD`, every
`alethia:elench:draft:v2:*` and `alethia:elench:drafts:v1` item is removed.

### 7.4 What the user is told (true notices)

The composer footer shows one status per key. It never says "Saved" unless the server acknowledged
exactly the content on screen.

| State | Text |
|---|---|
| acknowledged | "Saved" (shown for 2 s after a save, then nothing) |
| saving | "Saving…" |
| retrying, cache ok | "Not saved to your account yet. Kept in this tab. Retrying." Only for a transient failure (D27). |
| retrying, cache refused | "Not saved. This tab can't keep it either. Copy it before you close the tab." `beforeunload` asks for confirmation. |
| blocked: unauthorized | "Not saved: you are signed out. Sign in again in this tab to save it." |
| blocked: forbidden (`membership`) | "Not saved: you are no longer an active member of this organization. Copy your message; it is kept in this tab only." |
| blocked: forbidden (other) | "Not saved: you can no longer write here." |
| held (`other-org`, D24, D29) | "Not saved yet: this tab shows another organization. It saves when you go back to <org name> in this tab." `beforeunload` asks for confirmation. |
| blocked: scope (`address`) | D24 |
| held (`credential`, D36) | "Not saved to your account: this looks like a credential. **Save to my account** · **Keep in this tab only**" |
| blocked: limit | "Not saved: you have 200 unsent messages here. Send or discard some to save this one." |
| blocked: invalid / error | "Not saved: something went wrong saving this message. It is kept in this tab only." Reported to error tracking by field path only (§9). |
| sending, this tab | the bubble: "Sending…", then "Not sent yet. Checking…" while a release is in flight (D11) |
| claimed elsewhere | "Being sent from another tab or device." (D30) |
| uncertain | D31, or D9c's "a copy came back" bar |
| conflict | D15/D16 |

The rail's Unsent group shows a count of keys that are not acknowledged. It is a section of
`ThreadRail`, so it shows in the docked rail at `lg` and up and in the modal's narrow-screen sheet
below `lg` (#5655, on dev since 37af47c95); there the rail is behind a toggle, which shows the same
count when it is not zero (Q3). The docked **panel** renders no `ThreadRail` in either context, org
or project (it has `ElenchConversationSwitcher`, `elench-panel.tsx:65`), so there the Unsent
entries and their count are in the switcher's list. A toast is raised each
time a key **enters** an unsaved or blocked state, and it names the conversation (G19).

### 7.5 Flush on leave

A server action cannot ride `sendBeacon` or a `keepalive` fetch. Two mechanisms cover leaving:

- **Reload.** The cache is written after 300 ms of quiet and synchronously on `pagehide`. A reload
  restores the unacknowledged words from it and saves them again (D26).
- **Closing the tab.** `sessionStorage` goes with the tab, so a close loses whatever the server has
  not acknowledged. `visibilitychange: hidden` starts a save at once, and it usually completes. What
  can be lost is at most the edits made since the last acknowledged save: the 800 ms debounce, plus a
  save that was still in flight. When a key is already unsaved for a longer reason (§7.4),
  `beforeunload` asks for confirmation first (Q4).
- **Closing or crashing during a send.** The text is on the server already: the claim froze it in
  the row (S1). Nothing releases it from the closed tab, so the 120 s lease does (S5), and the next
  open on any tab or device finds the words back in the box with "Not sent" (a first turn), with
  D31's "may already have been sent" (a later turn the transcript does not hold), or the turn in the
  transcript. Text typed **after** the claim
  is unacknowledged and follows the rule above.

## 8. Org and account switches

### 8.1 The chat routes are #5515's

Revision 3 made both chat routes take a named org and resolve it "with `currentActor()`'s three-way
check". Review showed that function takes no argument (`lib/authz/guard.ts:27`) and that the
obvious resolver is unsafe in enterprise (`ee/src/scope.ts:87-94`; #5512 thread 4177659598). The
billing org of a chat turn is therefore #5515's, with the resolver it must specify. This ADR does
not change it. Drafts do not depend on it: every draft write is a server action whose tenant is the
page's org and is checked against the key (§4 steps 2-3), and a failed first send is retried through
`startConversation`, which is such an action. So a draft of org A is never saved, started or retried
under org B, whatever the session's active org is. A **later** turn's billing org stays the
session's, as on dev today, until #5515 lands.

### 8.2 Switches

- **Org switch in this tab**: D23. A's drafts stay on the server for A and are not shown in B.
- **Org switch in another tab**: no effect on this tab's draft actions. A server action's tenant is
  this tab's page (§1). (A chat turn's billing org is #5515, §8.1.)
- **Slug rename**: the action's `currentActor()` throws `notFound()`, which §4 step 2 turns into
  `scope-changed { reason: "address", slug }`, and D24 offers the new address in this tab. It is
  never a transient "Retrying" (#5512 thread 4177659600).
- **Slug reuse**: the key holds the org id, so a reused slug can never show A's words under B. The
  actor resolves to B, and §4 step 3 refuses with `scope-changed { reason: "other-org" }`.
- **Account switch or sign-out**: D25. Server drafts are A's, readable only under A's RLS scope.
- **Membership ends** (removed, or suspended through `setMemberSuspended`,
  `app/server/actions/members.ts:242`): `currentActor()` throws `notFound()` for the org's page
  (`org-scope.ts:112`), which §4 step 2 turns into `forbidden { reason: "membership" }`. The tab
  keeps the words and says so truthfully (§7.4); they are never retried. The server rows of that
  org are unreadable to the user and the sweep deletes them (§9). A suspended member who is
  reinstated within 30 days gets them back, because the sweep deletes only after the window.

## 9. Retention, cleanup and privacy

**Drafts may contain secrets.** People paste kubeconfigs, tokens and connection strings into a chat
box. Under this ruling those strings reach Postgres, and its backups, before anyone decides to
send them. Revision 2 argued against server drafts for this reason, and the ruling accepts the
cost. This design bounds it:

- **Who can read a draft:** only its user, through the app role, in the org it was written in.
  `owner_only` is an AND (§3.3), so org owners and admins cannot read members' drafts. The service
  role can read every row. It is used only by the sweep, the erasure executor and operators with
  database access. No action or route returns another user's draft, and none has an admin view.
- **What is never logged:** draft content, mention spans and failed-send errors that
  echo input. A zod failure is reported by field path only. PostHog's LLM capture
  (`route.ts:322-347`) sees a turn only once it is sent, as today.
- **Retention:** the `elench-drafts-sweep` task runs once a day on the reconcile loop
  (`lib/reconcile/loop.ts`, the same host as `kubeconfig-mint-sweep`). It uses the service role and
  touches only rows whose own timestamps have passed:
  - discarded drafts 24 h after `discarded_at`;
  - every other draft 30 days after `updated_at` (Q2), whether or not its user is still an active
    member of its org. (Revision 6 listed a third rule for ended memberships, also measured from
    `updated_at`; it deleted nothing the rule above does not, so it is gone.)
  - a `sending` row silent for 120 s is settled first (S5), as in every action.
- **On thread delete:** purged in the same transaction (§6.3).
- **On account delete:** `elench_drafts` is added to `ERASURE_RULES` as `erase` by `user_id`, next to `agent_threads` (`lib/privacy/erasure-plan.ts:118-127`).
  `tests/privacy/erasure-register-schema.test.ts` then checks the names against the schema.
- **Backups:** a purged draft remains in database backups until the backup retention expires, and
  so does every intermediate revision an autosave wrote (they also pass through the WAL), even if
  the user deleted the paste before sending. The privacy notice must say so. This is the residual
  cost the ruling accepts; D36 keeps a credential-looking paste out of it until the user says to
  save it.
- **The tab:** `sessionStorage` holds a key's words only while the server has not acknowledged them
  (I4), and is cleared on a viewer change (D25).

## 10. Migration and rollout (via the db pipeline)

This section groups the work by layer. **§14 is the build plan**: it splits these three groups into
ordered, scoped slices, and where the two differ, §14 wins. Three groups. Slice 1 alone holds `mutex:migration`, the board's single-migration lock
(`.claude/skills/db-pipeline/SKILL.md`).

**Group 1: server (Q1 decided: approved).**
1. Rebase onto `origin/dev`. Add `elenchDrafts` to `apps/console/lib/db/schema/agent.ts`, with the JSONB interfaces in
   `apps/console/types/jsonb.types.ts`.
2. Generate in one worktree only: `pnpm -F console db:generate` (`scripts/db-generate.sh` is
   lock-guarded), then `pnpm -F console check:migrations`. Do not edit the generated SQL by hand.
3. In `programmables.sql`: the `owner_only` AND policy, the two `SECURITY DEFINER` functions
   with `REVOKE … FROM PUBLIC`, and the grants to the app role. They are idempotent
   (`DROP POLICY IF EXISTS`, and `CREATE OR REPLACE` with an explicit `DROP FUNCTION IF EXISTS`
   if a return type ever changes; the 42P13 trap).
4. `app/server/actions/elench-drafts.ts` (§4, including the `notFound()` mapping of step 2 and the
   `thread` field of §4.2), the claim actions `claimDraft`, `consumeDraft` and `releaseClaim` with
   the lease settle (§3.4), `startConversation` (§5.1), and the purge in `deleteThread`. The lease
   settle also runs in the daily sweep (§9).
   `createThread` keeps its arguments for the project assistant's callers; its return type gains
   the thread's `revision` in ADR 0003 slice 1, which lands first (§5.3, the order).
5. **No chat route, no `use-agent-chat.ts` change.** Those are #5515's (§5.3, §8.1).
6. The sweep task, and the erasure register row.
7. Tests: an integration test, `tests/integration/elench-drafts-rls.test.ts`
   (`describeIfDb`). It checks that a member never reads another member's draft in the same org,
   that the org wall holds, that one user's same conversation id in two orgs is two rows (§3.2), and
   that the purge function never touches another user's rows. Action tests in
   `tests/actions/elench-drafts.test.ts`, including: a page path whose slug was renamed answers
   `scope-changed { reason: "address" }` with the new slug and writes nothing; a suspended member's
   page answers `forbidden { reason: "membership" }` and writes nothing; a `conflict` after a
   committed start names its `firstTurnId`, and a `conflict` from another tab's edit names none.
8. An `alethia-security-review` pass. It covers seam 3 (RLS, the new table, the SECURITY DEFINER
   functions), seam 2 (every action gated) and seam 1 (no secret persisted in a column that is
   surfaced or logged; drafts are not `execution_metadata`-like dumps, but they hold user-typed
   secrets).

**Group 2: the client store, the cache and the composer.** This adds `lib/stores/elench-drafts/` (§14 slices 7a-8):
a pure `reduce(entry, event) → { entry, effects }`, the per-key queue, a cache adapter with a fake
that can refuse writes, and the selectors `useDraft(key)` and `useUnsent(scope)`.
- `ElenchComposer` seeds from the entry and reseeds on an `epoch` change.
- `useElenchSend` shrinks to dispatch.
- `pendingMentions` and the `beforeSend` staging stay until #5515 moves the routes to message
  metadata (§5.1).
- `newChat` mints a conversation id.
- `contentToEditor` / `editorToContent` and the text normalization (§4.1); the composer stops
  serializing Lexical state for drafts.
- The per-request client timeouts, `abandoned`, and `pageOrg` with the hold (§7.1).
- A later turn is sent with `sendMessage({ id: turnId, … })`, and the store watches that turn's
  `useChat` status for the hand-off (D9c, D9d). `use-agent-chat.ts` is not changed.
- The empty-cell effect dispatches `SUBMIT_EXTERNAL` with its cell and stops staging
  `pendingCellTarget` (§5.3), and `onTurnRefused` gains ADR 0003 §9.3's one-handler check: a
  refusal of a send the store owns goes to the store only (slice 9).

**Group 3: threads, the rail and notices (two `class:ui` draft PRs, §14 slices 10-11; Q3).**
- `useElenchThreads` resumes `activeKey[scope]` instead of `list[0]`, and catches `listThreads` and
  the resume's `getThread` (G10). `listDrafts` is called by the store's effects (slice 8: `LOAD`,
  focus, the 60 s poll, a scope change), not by the hook.
- The Unsent group, the delete-confirm count and the narrow toggle's count (slice 10); the footer
  status, the bars, D9a/D24/D31/D36's notices and G10's inline error, rendered into the mount points
  slice 9 adds (slice 11). `VIEWER_CHANGE` is subscribed by slice 9's drafts root. D20 (the
  "Being answered" state for a store-owned send) is in 7b; ADR 0003 slice 6 already shows it on
  its composer path, and its slice 9 hands it to the store.

**Rollout order.** The server slices change no request the client already makes, so they deploy
first.
`use-elench-store.ts:100` ("Flipping never remounts the chat") is corrected to "transcript" on the
way.

## 11. Cases: what the server model eliminates, and what still needs a transition and a test

**Sources:**
- #5464's 17 acceptance criteria;
- every inline thread, review body and advisory comment on #5423;
- all 21 inline gaps on #5512: G1-G11 from the first review (all resolved against revision 2) and
  G12-G21 from the second review;
- the six advisories in #5512's second review summary (A1-A6);
- the nine inline gaps on #5512 revision 3 (G22-G30, §11.5).
- the five inline gaps on #5512 revision 4 (G31-G35) and the three advisories of that review
  (A11-A13), §11.6.

**Status:** **E** means eliminated by the server model: the mechanism that produced the case no
longer exists. **H** means handled: the case still applies, and a named transition with a test
covers it. **M** means moved to #5515 (turn idempotency): the case is about answering or billing a
turn, and this ADR keeps today's behaviour for it (§5.3).

**Test files** (paths under `apps/console/`; each belongs to exactly one slice of §14):
- **S9 / S10 / S11**: the surface tests. They drive the real `ElenchSurface` / `useElenchThreads` /
  `ElenchConversation` / store / Lexical stack, with the server actions faked in memory **with real
  compare-and-set semantics**. The number is the slice that adds the test, and each slice has its
  own file: S9 `tests/components/elench-drafts-surface.test.tsx` (composer, send, reload restore,
  scope and org changes), S10 `tests/components/elench-drafts-threads.test.tsx` (resume of
  `activeKey`, the Unsent group, the switcher, the delete confirm), S11
  `tests/components/elench-draft-notices.test.tsx` (every assertion on a notice, bar or footer
  text). A test that needs a later slice's UI is that later slice's.
- **U**: slice 2 `tests/lib/elench/draft-content.test.ts`; slice 7a
  `tests/lib/stores/elench-drafts-drafting.test.ts`; slice 7b
  `tests/lib/stores/elench-drafts-sending.test.ts`; slice 8
  `tests/lib/stores/elench-drafts-effects.test.ts`. A U test of a transition lives in the slice
  that implements it (§14).
- **A**: slice 3 `tests/actions/elench-drafts.test.ts`; slice 4
  `tests/actions/elench-draft-claims.test.ts` and `tests/api/elench-drafts-heartbeat.test.ts`;
  slice 5 `tests/actions/elench-start.test.ts` and `tests/actions/agent.test.ts`.
- **I**: slice 1 `tests/integration/elench-drafts-rls.test.ts`; slice 5
  `tests/integration/elench-drafts-threads.test.ts` (the `user_id` predicate against a teammate's
  thread whose `org_id` is the page org; `conflict` for another owner's live row and tombstone).
- **R**: the route tests are ADR 0003's (its slices 6 and 9); this ADR adds none.
- **C**: ADR 0003's `tests/components/agent-turn-refusal.test.tsx` (its slice 6), which slice 9 here
  extends with that ADR's `One refusal handler` test (§5.3).

**"Fails on dev", stated for new modules.** Every test is red on its slice's **base** and green on
the slice's branch, and on the branch it reaches its assertion. Concretely: revert the slice's
non-test diff and run the test. For a behaviour the slice changes, it must fail on its assertion,
not at import (#5423 issue comment 5972776917, adv 1). For a module the slice creates
(`elench-drafts.ts`, the reducer files, the heartbeat route), the reverted run fails at import, which
is the only way it can fail; the branch run must then reach an assertion, so a test that would
pass with the import stubbed out does not count.

### 11.1 #5464 acceptance criteria

| # | Case | St. | How | Test |
|---|---|---|---|---|
| 1 | Minimize/maximize keeps a draft and an edit after a failed start; Retry sends what the box shows | E | The composer is a view of the entry, and a definitive release (D11r) puts the failed text back into the box, so Retry is Enter on the box | S9 › `modal↔panel keeps the restored text and its edit; Retry sends the box` |
| 2 | Text typed during an in-flight first send survives landing → docked | E | D10b empties the box at the claim (I1), and new text is new content, saved after the send's outcome (D12, D11r) | S9 › `words typed while the thread is created stay in the docked box, and the first turn is only what was sent` |
| 3 | Close/reopen keeps a draft and a failed start, for a user with threads | E | Rows are on the server, and reopen resumes `activeKey[scope]` | S10 › `reopen with threads returns to the failed new conversation` |
| 4 | Each thread keeps its own draft, and re-select keeps it | E | One row per key (I2) | S10 › `A→B→A→B keeps each draft; re-selecting keeps it` |
| 5 | New chat starts empty and keeps the previous unsent conversation (no single slot) | H | D1, D2 | S10 › `New chat twice keeps both under Unsent` |
| 6 | Reload keeps the draft and the failed start, and lands where the user was. (The AC's "never stored server-side" is superseded by the 2026-10-04 ruling.) | E | Server rows, the per-tab `activeKey`, and D26 | S11 › `reload lands on the active conversation with its draft and its Not-sent card` |
| 7 | Org/account switch: A never seeds B; Retry never runs under B; a switch mid-load neither wedges nor writes A under B | H | D23, D24, D25, I8. A failed start's Retry is `startConversation`, an action in the page's org (§8.1). A **later** turn's billing org is #5515. | S9 › `org switch shows B's empty box and keeps A's failed start for A`; S9 › `scope change during listDrafts settles for the new scope only`; A › `startConversation from org B's page with A's key is scope-changed and stores nothing` |
| 8 | A bound never evicts the shown conversation or a failed start; any eviction is visible | E | Nothing evicts (I3). `limit` refuses a new row and says so. | A › `the 201st new draft is refused with limit and existing rows still save`; U › `no event removes words except the listed ones` (property test) |
| 9 | A storage failure is surfaced, and surfaced again after recovery then failure | H | D27, D28, §7.4, a notice per key entry | U › `fail, recover, fail raises two notices` |
| 10 | After a failed write, a reload never brings back sent, cleared or discarded words, including "deploy" → "deploy now" | E | The server row is the truth. The cache holds only unacknowledged edits with their base, and D22 turns a stale base into a conflict, never an overwrite. | S11 › `a cache item older than the server row becomes a conflict, not a resurrection` |
| 11 | A later send in a thread born from New chat never prunes another conversation's draft | E | No pruning by prefix exists. Each key is a row. | S9 › `a second send in a new thread leaves New chat's draft saved` |
| 12 | Relocation never hides a failed start; Retry never sends other words | E | There is no relocation. A failed start is the draft's own content plus a marker. | S10 › `a reaped thread's draft and a failed start stay two rows` |
| 13 | Relocated and then sent never comes back after a reload | E | No relocation; D12 empties the row in the start's own transaction | S10 › `sending from an Unsent entry removes it for good` |
| 14 | An artifact Open-in-new-chat draft survives a reload and the 1 h reap, and is never labelled "deleted" | E | D3 creates a draft row with `artifacts` and no thread row, so there is nothing to reap | S10 › `artifact new chat creates no thread; the chip survives a reload; the first send places it` |
| 15 | A reaped thread's draft is kept, and the notice does not say "deleted" | H | `thread = none` with `thread_seen` shows under Unsent as "no longer available" | S10 › `a reaped thread's draft shows under Unsent as no longer available` |
| 16 | A thread deleted here or elsewhere is not resurrected | H | §6.3 purge in the delete transaction, D19, D18 for unsaved words only | A › `deleteThread purges the user's drafts of that conversation in every org`; S9 › `delete elsewhere then reload: no draft` |
| 17 | No path writes one conversation's words into another | E | Immutable keys, the start reads its text from its own locked row, mentions ride their own message, and the scope check | U › `no event writes a key other than its own`; A › `startConversation stores the locked row's text, not the input's` |

### 11.2 #5423 review cases outside the ACs

| # | Case | Source | St. | How | Test |
|---|---|---|---|---|---|
| 18 | Retry with an emptied box sent text the user had deleted | 5970188569 adv 3 | E | Retry is Enter on the box. An empty box sends nothing, and the card says the box is empty. | S11 › `an emptied box sends nothing and says so` |
| 19 | Typing during the in-flight first send left the sent text in the box, so Enter sent it twice | 5973688789 adv 1 | E | D10b empties the box at the claim, and only a definitive release puts the sent text back (D11r) | covered by #2 |
| 20 | The card said "has not been lost" while a close or reload lost it | 5973688789 adv 2 | H | §7.4: the copy derives from the acknowledgement state | S11 › `the card names where the words are` |
| 21 | Per-keystroke serialization near 100k characters | 5970188569 adv 5 | H | An 800 ms server debounce, a 300 ms cache debounce, and selection-only updates write nothing | U › `selection-only updates write nothing; writes are debounced` |
| 22 | A second account in one tab, where every personal org is `~` | 5970702244 | E | Rows are RLS-bound to the user, the key is an org id and never `~`, and D25 | I › `user B never reads A's draft`; S9 › `account B in the same tab never sees A's words` |
| 23 | Acknowledging notices wholesale dropped one not yet shown | 5971810475 adv 2 | H | Notices are acknowledged by id | U › `ack removes only the shown notice ids` |
| 24 | An org switch after load wrote A's thread as B's remembered conversation | 5971076371 adv 3 | H | `activeKey` is written per scope from the key's own scope (D23) | S10 › `org switch after load leaves B's active conversation as it was` |
| 25 | An owner change mid-load wedged the skeleton | 5970752756 adv 3 | H | D23's generation guard, G10's catch | covered by #7 |
| 26 | A `sessionStorage` getter that throws (`SecurityError`) | probe in 5970752756 | E | The cache is optional. The server still saves, and the footer is true. | S9 › `with storage that throws, drafts still save to the server` |
| 27 | The too-long card stays after the text is shortened | 5970188569 adv 4 | H | The card derives from the entry's text | S11 › `the too-long card clears once the box is under the limit` |
| 28 | The store keeps `ctx`/`threadId` across an `[org]` remount | first design review on #5512 | H | D23 | covered by #7 and #24 |
| 29 | A stale tab sends into a thread deleted elsewhere | 5972776917 adv 2 | H | `startConversation` returns `deleted`, which goes to D18 | A › `a tombstoned id answers deleted`; S9 › `send into a deleted conversation keeps the words in a new one` |
| 30 | A draft for an unlisted thread is unreachable | 4174130689 P2; 5970752756 adv 4 | H | `listDrafts` returns every row with its thread status, and the Unsent group shows `none`/`unlisted` | S10 › `an unlisted thread's draft is shown under Unsent` |
| 31 | A start that completes after a close or org switch sends into an unmounted chat | design review (`elench-surface.tsx:21`) | H | D12's mounted-and-active guard | S10 › `close during startConversation: reopen shows "No reply arrived"` |
| 32 | A failed suggestion, seed or cell prompt is kept and re-sent as it was | 5969533222; 5969992305 | E | An external send that fails, into a new conversation (D10x) or an existing one (D10y), puts the prompt into the box as the draft's content with its `cellTarget` in that content and the failed-send marker (D10f); its Retry is a claimed composer send (D9 / D10) that sends the content's `cellTarget` | S10 › `a failed seed prompt survives a reload in the box and Retry sends it with its cell target`; S9 › `a refused empty-cell prompt into an existing conversation, driven through pendingCellRequest, is in the box with its cell, and Enter lands the widget in that cell` |
| 33 | A failed `startThread` sent into `threadId: null`, and a committed-but-unattached row made Retry bill twice | 4173024467 | E | One transaction with a client-minted id; a lost response is loaded, never re-sent (D13, D17). Server-side exactly-once billing is **M** (#5515). | A › `a lost response then Retry answers already-stored`; S9 › `a lost created response: the next Enter loads the turn and sends nothing` |

### 11.3 #5512 inline gaps (G1-G11: first review, resolved on revision 2; G12-G21: second review)

| # | Gap (thread comment id) | St. | How the server model handles it | Test |
|---|---|---|---|---|
| G1 | A PK conflict returned the existing row, so a duplicated tab billed twice and erased the other tab's reply. Different turn ids were rewritten. `RECONCILE(listed)` left `thread=local`. (4177444315) | E | Compare-and-set on the draft serializes starts. The start-outcome table has no rewrite. `listDrafts` reports `listed`, and D22 loads the transcript. A second **answer** to one turn is **M** (#5515). | A › `two startConversation calls at one base: one created, one draft-conflict`; S9 › `duplicated tab: Retry in B after A's success loads A's transcript, and a further send from B keeps A's turns` |
| G2 | Nothing held the submitted text; mentions came through a global slot (4177444322) | E | D10 moves the words out of the box (I1). Mentions ride the message metadata (§5.1). | U › `the first turn is exactly the locked row's text`; R › `mentions are read from the last user message` |
| G3 | A persisted in-flight start had no exit; Discard during Starting; Undo; no timeout (4177444324) | E | The claim and its token are cached; a reload releases by token (D26), and the answer is definitive: `released` or a consumed claim (D17). Discard of a `sending` row is refused (`claimed`). The 30 s timeout is D11, which releases rather than restores. | S9 › `reload during startConversation restores the words in the box, or the thread if it committed` |
| G4 | `SUBMIT_EXTERNAL` had no transition, and FORK dropped external text (4177444326) | E | D10x, D10y and D10z. On failure, for both D10x and D10y, the prompt goes into the box with its cell target (D10f), and FORK carries it (D18). | U › `SUBMIT_EXTERNAL in every state`; U › `SUBMIT_EXTERNAL into a listed thread refused transcript-stale: loads, and the prompt and its cell target are in the box` |
| G5 | I6 was client-only, and the route billed under the session org (4177444337) | M | #5515 (§8.1). Draft writes are org-checked actions (I8). | — (#5515) |
| G6 | A delete cleared one org's draft, and the confirm undercounted (4177444340) | H | §6.3: purge across orgs, pinned to the current owner, and count in the confirm | A › `purge removes the drafts in orgs A and B, and never another user's`; S10 › `the confirm counted two` |
| G7 | "Never evict" spent the origin's `sessionStorage` (4177444343) | E | The cache holds only unacknowledged words, within a budget, and refusing it never evicts (I4) | U › `at the budget a cache write is refused and a canvas-draft write still succeeds` |
| G8 | The unmount flush could write a sent message back (4177444345) | E | Writes come from the store's `local`, never from the editor. D10 bumps `epoch`, so a late editor update is dropped (I6). | S9 › `landing → first send succeeds → unmount → reload: the box is empty` |
| G9 | A sign-out other than the menu left secrets in the tab (4177444348) | H | D25 is raised by `useViewer()`, D26 sweeps other viewers' items, and the cache holds only unsaved words (I4) | S9 › `a session that ends without the menu clears the cache` |
| G10 | The LOAD-time `getThread` wedged the skeleton; the anchor change was not a scope change (4177444353) | H | Slice 10 (§14) adds the catch (still missing on dev, §1), and the draft renders with an inline error and Retry. The anchor change is D23. | S11 › `getThread rejecting on load renders the draft with Retry`; S10 › `project and back restores each anchor's active conversation` |
| G11 | Traceability: no row for 4173024467, wrong citations (4177444357) | H | Row 33. This table cites every source by id. | review |
| G12 | The per-call `body` is dropped by `use-agent-chat.ts:61-63` (4177527031) | H | No draft path relies on the per-call `body`. The first turn's mentions are stored on its message (§5.1). Later turns keep the existing slot, as on dev, until #5515 changes the routes and the transport. | A › `the stored first turn carries its mentions` |
| G13 | `ALREADY_STORED` in a mounted tab left `useChat` empty, so the next Enter overwrote the row (4177527037) | H | D13, D17 and D22 always run `loadInto` and bump the lineage (D20 too, once #5515 lands). D9 needs `transcript = loaded`. §5.2 forbids an auto-send. | S9 › `B gets already-stored, the transcript shows A's turns, and B's next send keeps them in the row` |
| G14 | Discard ran an unconditional `deleteThread` (4177527041) | E | §6.2: Discard is a soft delete of the draft row only. A committed start has no Discard. | A › `discardDraft never changes agent_threads`; S9 › `Discard in B while A chats in the thread leaves the thread and its widgets` |
| G15 | `checked` was never set on a successful reconcile, and `RECONCILE(absent)` on `local` had no row (4177527043) | E | There is no `checked` and no client gate. Retry is a `startConversation` that the server classifies. | S9 › `reload after a startConversation that threw: Retry works at once` |
| G16 | I9's rev bump on every non-EDIT transition dropped keystrokes (4177527050) | E | `epoch` bumps only on an outside replacement of the box (I6). A refresh, an acknowledgement or a persist result never bumps it. | U › `an EDIT after a list refresh or a save ack in the same tick is kept` |
| G17 | The key used `orgSlug`, which is renamable and reusable (4177527056) | E | The key is the server-resolved org id. Every action checks it against the page's actor (§4 step 3). | A › `saveDraft with an orgId other than the page actor's is scope-changed and writes nothing`; S9 › `after a slug rename, the words stay under the org id and save after reload` |
| G18 | After T30, two attempts in one realm could store stale text over an edit (4177527060) | E | No `rewritten` outcome and no realm. A start needs the live claim's token, so every older attempt answers `not-claimed`. | A › `a late start whose claim was released is not-claimed and stores nothing` |
| G19 | The notice fired only on ∅ → non-∅ (4177527068) | H | A notice is raised each time a key enters an unsaved or blocked state, and it names the conversation (§7.4) | U › `one key permanently unsaved, then another fails: two notices` |
| G20 | T24 after a reload applied rule P to an edited text, and Retry sent the stale snapshot (4177527076) | E | No rule P. The box after D17 holds only text typed after the claim, never the sent text, and the notice states that the first message was sent. A committed turn is never rewritten. | S11 › `committed-but-lost start, type more, reload: the box holds only the later text and the notice says the first message was sent` |
| G21 | A `gone` Unsent conversation could not be opened (4177527085) | H | D4 opens `none`/`deleted` keys without `getThread` | S10 › `an Unsent entry whose thread was reaped opens and sends` |

### 11.4 #5512 second-review advisories

| # | Advisory | St. | How | Test |
|---|---|---|---|---|
| A1 | No outcome for "the insert wrote nothing and the RLS read found nothing" | H | Named `conflict` in §5.1, then D18 | A › `an id held by another owner answers conflict` |
| A2 | I6 named the billing org but did not check the project | M | #5515 (the hold is the route's; ADR 0003 §6.2). A project draft's own action reads `projects.org_id = actor.orgId` explicitly, then authorizes (§4 step 4). | A › `saveDraft for a project of another org is forbidden, for a member with an org-wide project:view grant` |
| A3 | A stored first turn has no mentions | E | Mentions are stored in the first message's metadata (§5.1) | A › `the stored first turn carries its mentions` |
| A4 | An entry with `artifacts` and no words had no state name | E | States are not derived from content any more. An artifacts-only draft is an ordinary row, and D1 checks "no content". | U › `D1 with an artifacts-only draft mints a new key` |
| A5 | A stale tab can rebuild a conversation deleted more than a day ago | H | **The first-send path.** While the tombstone lives, `startConversation` answers `deleted`, and D18 forks to a new key. After the tombstone is reaped, a start from a stale draft creates a thread under the old id that holds only the first turn, read from the draft row, never the old transcript. **A stale tab's later turn** that carries the old transcript is transcript compare-and-set, **M** (#5515). | A › `a start after the tombstone is reaped stores only the first turn` |
| A6 | The count line said rows 18-46 | E | This table replaces it (§11.5) | — |

### 11.5 #5512 revision-3 inline gaps (G22-G30)

| # | Gap (thread comment id) | St. | How | Test |
|---|---|---|---|---|
| G22 | The turn claim refuses the HITL continuation, which is a second request for an answered user turn (4177659589) | M | #5515 case 7. This ADR adds no claim, so approvals work as on dev. | — (#5515) |
| G23 | The claim's global primary key collides across orgs under an org-scoped policy; `deleteThread` cannot remove it (4177659592) | M | The claim table is #5515 case 8. `elench_drafts` has no such collision: its unique key contains both policy columns (§3.2), and removal is the owner-pinned purge (§3.3, §6.3). | I › `one user's conversation C in orgs A and B is two rows, and both inserts succeed` |
| G24 | `maxDuration` bounds nothing under `output: "standalone"`; `agent.ts:121` is wrong (4177659595) | M | #5515's wrong-code facts. §1 states the fact; nothing here depends on a route duration. | — (#5515) |
| G25 | `currentActor()` cannot resolve a named org, and the enterprise fallback lands a removed member on their personal org (4177659598) | M | #5515's wrong-code facts. §8.1: drafts never use the route's billing org. | — (#5515) |
| G26 | A renamed slug or ended membership throws `notFound()`, which the client retried for ever as transient (4177659600) | H | §4 step 2 maps it to `scope-changed { reason: "address", slug }` or `forbidden { reason: "membership" }`; D24 and D28 never retry them; §7.4 says which. Other throws stop after three tries (D27). | A › `a renamed slug answers scope-changed with the new slug and writes nothing`; A › `a suspended member answers forbidden(membership) and writes nothing`; S11 › `after a rename the footer offers the new address, and following it in this tab saves the words` |
| G27 | D10 ignored the flush's outcome; a `draft-conflict` with no committed turn had no transition (4177659605) | H | D10/D10b/D10c: the start runs only after `claimed-by-you` for exactly the content on screen, with the box read-only for the claim. Any other claim answer sends nothing (D10c). | U › `every claim outcome × SUBMIT: only claimed-by-you starts`; S11 › `device B saves, device A presses Enter inside the debounce: nothing is sent and the conflict bar shows both texts` |
| G28 | D17's guard read a first-message id no outcome carried (4177659608) | H | Every refusal carries `thread: { status, firstTurnId, hasTurn }` and the row's `last_sent` from the same transaction (§4.2); §7.2's claim-outcome table classifies by them. | A › `a conflict after a committed start names its firstTurnId; a conflict from another tab's edit names none`; S11 › `a lost created response, then the 30 s timeout: the release answers not-claimed, the card says the message was sent, and no second send happens` |
| G29 | D19's list arm removed entries with unsaved words (`limit`, `too-large`, `forbidden`, retrying, a race with the first save) (4177659614) | H | D19L applies only to a key with nothing unsaved, nothing in flight, a server row seen, and no write answered after the list was requested. | U › property `no SERVER_ROWS removes an entry whose local ≠ null or whose server = null`; S9 › `New chat, type, focus inside the debounce: the words stay` |
| G30 | D22 set `listed` without loading the transcript, and D9 then sent from an empty `useChat` (4177659625) | H | D22 loads on a status change of a mounted key; D9 requires `transcript = loaded`; D9a loads instead of sending. | S9 › `device A starts K; on device B the refresh lands and B sends: the row holds A's turns followed by B's` |

### 11.6 #5512 revision-4 inline gaps (G31-G35) and that review's advisories (A11-A13)

| # | Gap (thread comment id) | St. | How | Test |
|---|---|---|---|---|
| G31 | D17 kept the text D11 had put back, so after a late commit the box held the sent message as "your edited text", and Enter sent it twice (4178302258) | H | Nothing puts the sent text back until the server answers `released`, after which the start can never commit (§3.4, D11, D11r). A commit learned late is D17, whose box holds only the text typed after the claim, and whose "still in the box" line appears only when there is such text. | S9 › `reload during a start that commits: the box is empty and no second turn is sent`; S9 › `a start slower than 30 s that commits: the release answers not-claimed and the box holds only the later text`; U › `no transition puts sending.text into the box except D11r` |
| G32 | D11's timeout save waited behind the unanswered start in a one-slot queue, or bypassed it and broke the queue's invariant (4178302264) | H | Every request has a client timeout and is abandoned, not awaited (§7.1, D32, I10). The timeout runs a release, which is safe to race with the abandoned start because both lock the row and the start needs the token (§5.1 step 1). A late save of this tab's own is D14s. | U › `a start that never answers: after 30 s the release is sent, and a late created answer is ignored`; U › `a save that never answers: after 15 s the next save is sent, and the late landing is rebased silently` |
| G33 | A write POSTed after an org switch was answered `other-org`, which blocked the key for ever (4178302266) | H | The client sends a key's write only from that org's page and holds it otherwise (§7.1, D29). `other-org` is a race and is `held`, resumed by `PAGE_ORG`. §4 step 3's cause is corrected. | S11 › `type on A, switch to B while a save is in flight, switch back: the words save under A and the footer says Saved`; S9 › `Back/Forward between orgs inside the debounce: no write is POSTed from B's page`; S9 › `following the address link re-arms the blocked key and saves it` |
| G34 | The 900 KB content cap was reached far below 100,000 characters, so a first message the route accepts became unsendable (4178302268) | E | The editor JSON is no longer stored; the text is held once (§4.1). There is no byte cap and no `too-large`: the only size refusal is `MAX_USER_MESSAGE_CHARS`, the same number as the composer and the routes' 413. The worst case is 757,235 B, measured (R7), against 1 MiB. | A › `a first message of 99,999 chars in 1-char lines saves and starts`; U › `the worst-case action argument encodes under 1 MiB`; U › property `contentToEditor ∘ editorToContent is the identity` |
| G35 | D9 sent a later turn from the shared draft without a compare-and-set, so two devices both sent it (4178302271) | H | D9 claims the draft at its revision before it sends (I9); the second device's claim answers `claimed` or `conflict` with `last_sent`, and it shows "This message was sent from another tab or device" (D30, D15). | S11 › `two devices, same draft, Enter on both: one turn is sent, and the other device shows the sent notice`; A › `two claimDraft calls at one base: one claimed-by-you, one claimed` |
| A11 | The definer functions lacked `SET row_security = off` | H | §3.3 | I › `the purge raises instead of filtering when row security is forced` |
| A12 | §4 step 2's membership read needs `input.orgId`, which three actions do not take | H | `orgHint` (§4 step 3) | A › `listDrafts on a renamed slug with orgHint answers scope-changed(address)` |
| A13 | In community a renamed org's `address` outcome linked to `~` | H | Worded as "Open Elench again to save" (§4 step 3) | A › `community: a renamed slug answers address with slug ~` |

**The new transitions, each with its test** (the rows above cite most of them):

| Transition | Test |
|---|---|
| S1r claim retry by token | A › `a claimDraft retried with the same token answers claimed-by-you and changes nothing` |
| S4 for a later turn already in the transcript | A › `releaseClaim of a later claim whose turn is stored answers consumed` |
| S5 lease, first turn | A › `a first-turn claim silent for 120 s is released by the next listDrafts with its text intact` |
| S5 lease, later turn | A › `a later-turn claim silent for 120 s: consumed if the transcript holds the turn, released uncertain otherwise` |
| D9b / D9c | S9 › `a later turn: claimed, sent with turnId as the message id, consumed at streaming` |
| D9c `not-claimed` | U › `consume after the lease released a silent claim: the copy-came-back bar, nothing sent` |
| D9d | S9 › `the route answers 402 before streaming: the user bubble is removed and the words are back in the box` |
| D11t | U › `a release that keeps failing retries with backoff and the cache keeps the token` |
| D30 | S11 › `device A's live claim: device B's box is read-only with the being-sent bar` |
| D31 | S11 › `a tab closed after its later turn's route accepted: the next open shows may-already-have-been-sent, and Enter after an edit still sends the same turn id` |
| D33 | U › `a listed row frozen under this tab's abandoned token is released, never shown as another tab's` |
| D21 on a frozen row | A › `discardDraft on a sending row answers claimed and changes nothing` |
| D26 restoring a claim | S9 › `reload between claimDraft and startConversation: the words are back in the box once` |
| S4 with `freshTurnId` (ADR 0003 §9.4 change 1) | A › `releaseClaim with freshTurnId keeps the text, never consumes, and stores the fresh id on failed_send` |
| S5 text-aware settle (change 1) | A › `the lease settle releases, not consumes, a claim whose stored turn has different text` |
| D9d (a) typed `committed: false` refusals (change 2) | U › `transcript-stale, thread-busy, client-outdated, 410, 404 and 403 release certain: no may-already-have-been-sent card` |
| D9d (c) / D20 | U › `turn-in-progress consumes, loads the transcript and polls until inFlight is null` |
| D9d (d) | S9 › `an uncertain later turn stored by a late acceptance, edited and re-sent: turn-committed-different-text keeps the edit in the box under a new turn id, and Enter sends it as a new turn` |
| D10y cell target (change 3) | U › `SUBMIT_EXTERNAL with a cellTarget into a listed thread sends it in the user message's metadata`; S9 › `the empty-cell prompt into an existing conversation, driven through pendingCellRequest, stores its cell target on its own message`; S9 › `after a cell prompt, the next composer turn's stored message has no cellTarget` |
| D12 `threadRevision` (change 4) | U › `created seeds the transport's base revision with threadRevision` |
| §5.3 item 1, the `parts` form | U › `the pushed user message's id is turnId` |

**The revision-5 review** (#5512 inline at line 360 for R0; the summary comment for R1-R10):

| # | Finding | St. | How | Test |
|---|---|---|---|---|
| R0 | The 90 s lease settled a **live** tab's later-turn claim whose consume reached the server late; a false "tab closed" notice and a re-send followed (blocker) | H | The lease measures silence: a 20 s heartbeat (S7, D34), 120 s, and no request carrying the live token ever settles its own claim (S5) | A › `consumeDraft with the live token on a claim older than 120 s consumes, and never settles first`; U › `a granted claim held through a 100 s action-queue stall is still held: heartbeats renew it` (the fake stalls a server action that never resolves after `claimed-by-you`; the heartbeat `fetch` still fires every 20 s); A › `the heartbeat route renews claimed_at for the live token, and for any other token renews nothing`; S9 › `a later turn whose consume is delayed 95 s is consumed once, and no other device shows the text` |
| R1 | A timed-out or reloaded `claiming` doubled the text in D11r | H | D9/D10 set `local := null` at the claim; D10c restores; D11r merges only post-claim text | S9 › `Enter inside the debounce, reload: the box holds the text once` |
| R2 | §1 named the wrong POST target, and I10 ignored Next's global action queue | H | §1 corrected; `PAGE_ORG(null)` dispatched before the navigation (D29); I10 restated | S9 › `a save handed to Next before router.push is answered other-org and held, then saved on return` |
| R3 | `streaming` as the hand-off depends on the step-0 marker; status is per Chat | H | D9 requires `status ∈ {ready, error}`; D9c requires our turn to be the last user message; the dependency is pinned | R › `both chat routes write a data-agent-step part before the model's first token` |
| R4 | A release after Stop, a timeout, a network error or a 5xx could say "Not sent" while the route later saved the turn | H | Only the routes' own pre-hold refusals (400, 401, 402, 413, 503) and ADR 0003's typed `committed: false` refusals release as certain; the rest release `uncertain` (D9d; revision 7 corrected the list) | S11 › `a 5xx before streaming releases uncertain and shows the check-the-conversation card` |
| R5 | D12 read as two identical first turns | H | D12 states `useChat` is empty and one `sendMessage({ id: turnId })` pushes the turn | S9 › `a first send leaves exactly one user turn, with id turnId, in the saved transcript` |
| R6 | Trim, cap and spans disagreed | H | One untrimmed string capped everywhere; spans per pill on normalized text; at most 20 distinct mentions | U › `a 100,000-char paste with a trailing newline is refused by the composer, never by the server`; U › property `spans index the normalized text` |
| R7 | The measured worst case understated the bound; the cache budget is in JSON units | H | Re-measured at 757,235 B; the cache row states its true limit | U › `the worst-case action argument, control-character ids and labels included, encodes under 1 MiB` |
| R8 | No `gone` arm during a send | H | D35; the delete confirm names a message being sent | S9 › `delete in tab B while tab A's first send is starting: A's words move to a new conversation` |
| R9 | D22 had no arm for an `active` row while this tab is sending | H | D22 reads it through the claim-outcome table | U › `a list that shows our sending row active resolves through not-claimed` |
| R10 | Editing cleared the `uncertain` marker and its turn id | H | The marker survives edits until Dismiss (D31, `saveDraft`) | A › `saveDraft keeps an uncertain failed_send across a text change` |

**The revision-6 review** (#5512, ten inline blockers and the advisory comment; the advisories this
revision took are named in the header):

| # | Finding (inline line on revision 6) | St. | How | Test |
|---|---|---|---|---|
| B1 | The heartbeat was a server action, so Next's global action queue starved it, and R0's failure came back (426) | H | `touchClaim` is a route-handler `fetch` (§1, §3.4, D34, I10) | U › `the heartbeat is sent with fetch while a server action is pending and never resolves`; A › `the heartbeat route refuses an org the caller is not an active member of with 403 and renews nothing` |
| B2 | `startConversation` ran the lease settle against its own live claim (625) | H | §5.1 step 1 skips S5 for `origin = composer` with the row's token | A › `a composer start whose claim is 130 s old and whose token is live commits, and is not settled first` |
| B3 | `hasTurn` normalized one side only, and disagreed with ADR 0003 on trim and line endings (600) | H | One `turnText`, ADR 0003's, on both sides (§4.2); the send trims (D9b, §5.1 step 2) | A › `a later turn typed with a trailing newline and stored trimmed is hasTurn, and S5 consumes it` |
| B4 | ADR 0003's change 3 was on D9b, which the empty-cell prompt never takes (878) | H | D10y (and D10x) carry `metadata.cellTarget` (§7.2) | see `D10y cell target` above |
| B5 | The certain-refusal list named a 429 the routes never return and missed 401 and 503 (873) | H | D9d (a) lists 400, 401, 402, 413, 503 with their lines, plus ADR 0003's typed `committed: false` refusals | U › `401 and 503 before streaming release certain: Not sent, never may-already-have-been-sent` |
| B6 | The thread reads relied on `owner_all`, which admits every row of the page's org (606) | H | Every `agent_threads` statement names `user_id = actor.userId` (§4 step 5) | I › `a teammate's thread whose org_id is the page org is invisible to listDrafts, hasTurn and the start's conflict read` |
| B7 | `authorizeQuiet` on a project admits another org's project for an org-wide grant (476) | H | An explicit `projects.org_id = actor.orgId` read first (§4 step 4) | A2's test |
| B8 | `turn-key.ts` was in both ADRs' parallel slices (1452) | H | ADR 0003 slice 2 owns it; slice 4 here is blocked by it (§14) | — (plan) |
| B9 | 7a used transitions only 7b defines (1489) | H | D21, D22 and D26 move to 7b (§14) | — (plan) |
| B10 | Slice 9's tests needed slice 10, and slice 11 had no mount point (1503) | H | Every S test names its slice; slice 9 adds the mount points; 11 is blocked by 10 (§14) | — (plan) |

**The delta review of revision 7** (#5512, two inline blockers and the advisory comment):

| # | Finding (inline line on revision 7) | St. | How | Test |
|---|---|---|---|---|
| B1' | The heartbeat, now a `fetch`, overtook the `claimDraft` it renewed; its `not-claimed` put the words back in an editable box while the claim landed and sent them (1012) | H | No heartbeat while `claiming`; a `not-claimed` or `gone` answer is read only in `routing` with the same token (D34, S7, §3.4) | U › `no heartbeat is sent while claiming`; U › `a heartbeat answered not-claimed while claimDraft is still pending changes nothing, and the claim then sends once`; U › `a heartbeat not-claimed that arrives while the start is in flight is dropped, and created sends the first turn once`; U › `a heartbeat answered 403 stops the timer` |
| B2' | D10y had no refusal or failure arm, so after ADR 0003 slice 9 a refused cell prompt was lost (981) | H | D10x and D10y take a token-less `sending` entry; D10f puts the prompt and its cell target in the box with a fencing save; ADR 0003's one-handler check (slice 9 here) routes the refusal to the store | U › `SUBMIT_EXTERNAL into a listed thread refused transcript-stale: loads, and the prompt and its cell target are in the box`; U › `an external send that fails before streaming with a 5xx is in the box with the may-already-have-been-sent marker and the same turn id`; U › `an external start that times out is fenced by the save; a start that committed first is read as D17 and the prompt is not put back`; A › `saveDraft with failedSend writes the marker and the content in one compare-and-set`; A › `an external start with no draft row inserts one, and loses to a base-0 save that inserted first`; S9 › row 32's empty-cell test |

### 11.7 Count

The table has 100 cases: 17 ACs, 16 #5423 review cases, 21 #5512 gaps from revisions 1-2, 9
advisories (A1-A6, A11-A13), 9 revision-3 gaps, 5 revision-4 gaps, 11 revision-5 review findings
(R0-R10), 10 revision-6 review blockers (B1-B10) and 2 revision-7 delta blockers (B1', B2').
**34 are eliminated** by the server model (E), **60 are handled** by a transition and a test, or by
the plan (H), and **6 are moved** to #5515
(M: G5, A2, G22, G23, G24, G25). Rows 33 and G1 are E for their draft half and name their billing
half as #5515's.

## 12. Out of scope

- **Turn idempotency: #5515.** Answering and billing a turn exactly once, turn claims, a real
  duration bound on the chat routes, the HITL continuation, the chat routes' billing org and its
  resolver, regenerate semantics, and the switch of mentions from `body` to message metadata. §5.3
  is the interface drafts need from it.
- **Later turns that fail after hand-off** stay in the client transcript until `onFinish` saves
  them. That is server-side transcript saving (`lib/agent/thread-transcript.ts`), which #5464
  excludes.
- **A stale tab's later turn overwrites the transcript.** The routes save the client's
  `originalMessages` wholesale (`route.ts:282`, `:376-383`). Even a turn claim would not stop a tab
  with an old transcript from sending a **new** turn whose save replaces newer turns. The fix is a
  transcript revision checked by compare-and-set at save time, which is #5515 case 6. This design never **puts** a tab in that state itself (I7).
- Whether org-level threads should be org-scoped server-side (Q6).
- Lexical undo history across a remount, which is per mount.
- Real-time push of another device's edits. A tab learns at the moments in §6.4.
- **The proxy's 10 MiB body clone** (§1) truncates a chat request whose **transcript** is larger.
  That is a limit on long conversations on dev today, not on a draft: the largest draft argument is 0.76 MB.

## 13. Decisions (maintainer delegation, 2026-10-08)

The maintainer delegated these to the orchestrating session (ruling 2026-10-08). Each answer is
the one friendliest to the SRE using Elench that is also safe; where they conflict, security,
tenant isolation and money correctness win. Each question is kept beside its answer, so any one can
be vetoed by number on #5512. Revision 3's questions about the claim lease (old Q9), regenerate
billing (old Q11) and transcript compare-and-set (old Q8) moved to #5515 / ADR 0003 with their
cases.

1. **Q: Widen #5464's scope to the drafts server half?** (the table and its policy, the two
   owner-pinned functions, `app/server/actions/elench-drafts.ts`, `startConversation`, the
   `deleteThread` purge in `app/server/actions/agent.ts`, the sweep and the erasure row; none is in
   #5464's `scope:` globs today.) **Decision: approved, as the slices of §14**, each with its own
   `scope:` globs; slice 1 alone holds `mutex:migration`, and every server slice (1, 3-6) gets an
   `alethia-security-review` pass. No chat route and no `use-agent-chat.ts` change is in it. *Why:*
   the words cannot be server-side without the server half. **Security note: the thread id is
   client-minted.** A thread's id is today server-minted (`createThread`'s insert omits `id`,
   `agent.ts:93-102`; `schema/agent.ts:24`), but a client-chosen id already reaches an insert:
   the chat routes recreate a missing thread under the body's `threadId`
   (`lib/agent/transcript-save.ts:148-154`). `startConversation` makes the client-minted id the
   normal path, so this is stated once: `agent_threads.id` is the table's only primary key, global
   across users, and its policy is `owner_all` (`programmables.sql:1127-1135`). A user X who learns
   user Y's unsent conversation id can **squat** it by inserting first. That is a denial of service,
   never a read: Y's insert writes nothing, the conflicting row is invisible to Y under RLS, and §5.1
   step 5 answers `conflict`, which D18 turns into a fork that keeps Y's words under a fresh id. The
   design closes the rest: the id is minted with `crypto.randomUUID()` (122 random bits) and is not
   put in a URL, a log line or an analytics event before its first send commits; `conflict` is the
   same outcome for another owner's row, live or tombstone, as for a mismatch on one's own, so it
   is no existence oracle; and `already-stored` and `deleted` need a row with `user_id =
   actor.userId`. That holds because §5.1 step 5's read names `user_id` explicitly (§4 step 5), not
   because of `owner_all`, which would admit a teammate's row once threads are org-scoped (Q6); an I
   test pins `conflict` for another owner's live row and for another owner's tombstone. Slice 5's
   security review checks exactly these three points. *Why approve despite it:* the squat costs the
   victim one fork and no words, and the existing route path has the same property today.
2. **Q: Retention of active drafts?** **Decision: 30 days after the last edit; discarded drafts
   24 h; a draft of an org the user is no longer an active member of follows the same 30 days**, so a
   reinstated member gets it back (§8.2, §9). *Why:* 30 days covers a holiday, and a longer window
   keeps pasted secrets at rest for longer.
3. **Q: The Unsent rail group, the footer status, the conflict bar and the D9a/D24 notices are new
   UI. How do they ship?** **Decision: as two `class:ui` PRs (§14 slices 10 and 11) that open as
   drafts and stay drafts until the maintainer accepts the design**, per `.claude/COORDINATION.md`.
   The Unsent group is a section of `ThreadRail` (`components/agent/thread-rail.tsx`), so it appears
   wherever the rail does: the docked column at `lg` and up, and the left sheet that #5655 (#5650)
   opens from the modal below `lg`. Because below `lg` the rail is behind a toggle, that toggle shows
   the Unsent count when it is not zero. *Why:* a phone user must be able to see that words are
   unsent without opening a sheet, and the class rule exists because visible UI needs the
   maintainer's eye.
4. **Q: Flush on tab close?** (Server actions cannot use `keepalive`, and `sessionStorage` closes with
   the tab.) **Decision: accept** that closing a tab can lose the edits since the last acknowledged
   save (§7.5): the save on `visibilitychange: hidden` covers most of them, and `beforeunload` asks
   when a key is already unsaved for a longer reason. *Why:* the alternative is a second write path
   (a `keepalive` route handler) outside the server actions' origin and org checks, with a 64 KB
   cap, to save at most the last 800 ms of typing. Revisit if telemetry shows real loss.
5. **Q: Conflict default?** **Decision: never auto-merge text.** Adopt silently only when the tab
   has no unsaved edits (D14, D22); otherwise Keep mine / Use theirs (D15). *Why:* a merged command
   is a command nobody typed.
6. **Q: Org-level threads are user-scoped (`agent.ts:97`), so one thread is listed in every org, with
   a draft per org. Change that here?** **Decision: no; a separate issue.** §3.2 and §6.3 are
   correct either way. *Why:* it changes thread visibility, which is a product decision with its own
   migration, and drafts do not depend on it.
7. **Q: A paste that looks like a credential?** **Decision (revision 7): the autosave of that
   draft is held until the user answers an inline notice**, the first time per draft: "Not saved to
   your account: this looks like a credential. **Save to my account** · **Keep in this tab only**"
   (D36). No blocking of the box or of Enter, no redaction. Detection is client-side and
   best-effort, and the notice claims no more. *Why:* revision 6 showed the notice after the paste,
   by which time the 800 ms autosave had usually written the secret, and every intermediate revision
   reaches the WAL and backups (§9). Holding the save costs the SRE one click and keeps the secret
   off the server unless they choose otherwise; pasting a log is still not in the way.
8. **Q: The draft limit per scope?** **Decision: 200**, refusing new rows only, never evicting, and
   saying so (§4.3, §7.4). *Why:* nobody loses words to a cap, and a runaway client cannot grow the
   table without bound.
9. **Q: The start timeout (D11)?** **Decision: 30 s.** A late commit is safe: the timeout releases by
   token, and the release and the start lock one row, so exactly one of them wins (D11c, D17). *Why:*
   the user gets their words back after 30 s instead of watching a spinner, at no risk of a double
   send.
10. **Q: A read-only box during the claim (D9, D10)?** **Decision: accept.** It lasts one claim round
    trip. *Why:* it is what makes "the start sends exactly what the box showed" true without a
    second copy of the words; the alternative is rule P again.
11. **Q: A slug rename offers the new address in this tab (D24)?** **Decision: accept.** The new slug
    is returned only to a caller who is still an active member (§4 step 2). *Why:* a reload of the old
    address is a 404, and the unsaved words live in this tab, so navigating in this tab is the only
    exit that keeps them.
12. **Q: The claim lease (§3.4)?** **Decision: a 20 s heartbeat and 120 s of silence.** *Why:* a live
    tab renews its claim for as long as it holds it, so only a tab that stopped running loses it;
    shorter risks a throttled hidden tab, longer keeps a crashed tab's words frozen for longer.
13. **Q: One more round trip per later turn** (`claimDraft`, the chat request, `consumeDraft` after the
    hand-off)? **Decision: accept.** The claim replaces the flush revision 4 already paid, and the
    consume runs after streaming starts, so the user waits one claim round trip before the bubble.
    *Why:* it is the price of I9 (one draft, one send), which stops a command being run twice from
    two devices.
14. **Q: Normalizing the box** (U+0000 removed, an unpaired surrogate becomes U+FFFD, as the user types
    or pastes)? **Decision: accept.** *Why:* Postgres cannot store the first and changes the second,
    so without it "Saved" would be false.

## 14. Implementation slices

Ordered. Each slice is one PR into `dev`, sized to be reviewable (about 800 changed lines or fewer,
tests included). Slices with no dependency between them have disjoint `scope:` globs and may run in
parallel. Slices 3, 4 and 5 all own `app/server/actions/elench-drafts.ts`, and are strictly serial
(3 → 4 → 5). Only slice 1 has a migration (migrations are serialized repo-wide: it holds
`mutex:migration`). Every slice's tests are red on its base and green on its branch, as §11 defines
"fails on dev". Every existing test a slice breaks is in that slice's scope. **Cross-ADR
dependencies** (ADR 0003's slices are "0003/<n>") are stated identically in ADR 0003 §14 and in
§5.3 above. #5464's `scope:` names `lib/stores/elench-drafts.ts`; the slices use the directory
`lib/stores/elench-drafts/`, and each slice's issue carries the globs below.

| # | Title | Scope globs (under `apps/console/`) | Blocked by | Migration | Security review |
|---|---|---|---|---|---|
| 1 | `elench_drafts` table, RLS and owner-pinned functions | `lib/db/schema/agent.ts`, `lib/db/migrations/**`, `lib/db/programmables.sql`, `types/jsonb.types.ts`, `tests/integration/elench-drafts-rls.test.ts` | **0003/1** (same schema, policy and migration files; its `revision` column) | **yes** | **yes** (seam 3) |
| 2 | Draft content codec | `lib/elench/draft-content.ts`, `components/agent/elench/draft-editor.ts`, `tests/lib/elench/draft-content.test.ts`, `tests/components/elench-draft-editor.test.ts` | — | no | no |
| 3 | Draft actions: gate, list, save, discard, restore | `app/server/actions/elench-drafts.ts`, `lib/elench/draft-outcomes.ts`, `lib/elench/draft-gate.ts`, `tests/actions/elench-drafts.test.ts` | 1, 2 | no | **yes** (seams 2, 3) |
| 4 | The draft claim: claim, consume, release, the heartbeat route, the lease | `app/server/actions/elench-drafts.ts`, `lib/elench/draft-claims.ts`, `app/api/elench/drafts/heartbeat/route.ts`, `tests/actions/elench-draft-claims.test.ts`, `tests/api/elench-drafts-heartbeat.test.ts` | 3, **0003/2** (`turn-key.ts`), **0003/4** (`resolveTurnActor`) | no | **yes** (seams 2, 3; a cookie-authenticated route handler) |
| 5 | `startConversation` and the thread-delete purge | `app/server/actions/elench-drafts.ts`, `app/server/actions/agent.ts`, `tests/actions/elench-start.test.ts`, `tests/actions/agent.test.ts`, `tests/integration/elench-drafts-threads.test.ts` | 4 (and 0003/1 through 1) | no | **yes** (seams 2, 3) |
| 6 | Retention sweep and erasure register | `lib/elench/drafts-sweep.ts`, `lib/reconcile/loop.ts`, `lib/privacy/erasure-plan.ts`, `tests/lib/elench/drafts-sweep.test.ts`, `tests/lib/reconcile/loop.test.ts` | 4 | no | **yes** (service role) |
| 7a | Client reducer: drafting | `lib/stores/elench-drafts/reducer-drafting.ts`, `lib/stores/elench-drafts/types.ts`, `tests/lib/stores/elench-drafts-drafting.test.ts` | 2, 3 | no | no |
| 7b | Client reducer: sending | `lib/stores/elench-drafts/reducer-sending.ts`, `lib/stores/elench-drafts/reducer.ts`, `tests/lib/stores/elench-drafts-sending.test.ts` | 7a | no | no |
| 8 | Client effects: queue, cache, page org, heartbeat, list | `lib/stores/elench-drafts/queue.ts`, `lib/stores/elench-drafts/cache.ts`, `lib/stores/elench-drafts/heartbeat.ts`, `lib/stores/elench-drafts/store.ts`, `lib/stores/elench-drafts/selectors.ts`, `tests/lib/stores/elench-drafts-effects.test.ts` | 5, 7b | no | no |
| 9 | Composer and conversation on the store, the drafts root, the mount points | `components/agent/elench/elench-composer.tsx`, `components/agent/elench/use-elench-send.ts`, `components/agent/elench/elench-conversation.tsx`, `components/agent/elench/elench-surface.tsx`, `components/agent/elench/elench-drafts-root.tsx`, `components/agent/elench/draft-status/slots.tsx`, `components/shell/app-shell.tsx`, `lib/stores/use-elench-store.ts`, `tests/components/elench-drafts-surface.test.tsx`, `tests/components/elench-composer-limit.test.tsx`, `tests/components/elench-composer-submit.test.tsx`, `tests/components/use-elench-send.test.tsx`, `tests/components/elench-conversation-retry.test.tsx`, `tests/components/agent-turn-refusal.test.tsx` | 8, **0003/6** (same files; its revision setter and `onTurnRefused`) | no | no |
| 10 | Threads, the rail's Unsent group and the delete confirm (`class:ui`, draft) | `components/agent/elench/use-elench-threads.ts`, `components/agent/thread-rail.tsx`, `components/agent/elench/elench-modal.tsx`, `components/agent/elench/elench-conversation-switcher.tsx`, `tests/components/elench-drafts-threads.test.tsx`, `tests/components/use-elench-threads.test.tsx` | 9 | no | no |
| 11 | Footer status, bars and notices (`class:ui`, draft) | `components/agent/elench/draft-status/**`, `components/shell/sidebar-profile.tsx`, `tests/components/elench-draft-notices.test.tsx` | 10 (and 9's mount points) | no | no |
| 12 | The artifact "Open in new chat" draft (`class:ui`, draft) | `components/agent/elench/elench-conversation.tsx`, `components/agent/elench/elench-composer.tsx`, `components/agent/elench/draft-artifact-chips.tsx`, `tests/components/elench-drafts-threads.test.tsx` | 10, 11 (same conversation and composer) | no | no |

**Cross-ADR, the other direction:** 0003/6 is blocked by slices 4 and 7b here; 0003/9 is blocked by
slices 7b and 9 here.

**Done when**, per slice:

1. The schema, the generated migration (`pnpm -F console db:generate` in one worktree, after
   rebasing over 0003/1, then `check:migrations`), RLS `ENABLE`d on `elench_drafts`, the `owner_only`
   AND policy and the two `SECURITY DEFINER` functions with `row_security = off`, `REVOKE … FROM
   PUBLIC` and the app-role grant are on dev; the `cell_target` column is in the table and the JSONB interfaces (`ElenchCellTarget` included) are in `types/jsonb.types.ts`; the
   I tests prove that RLS is enabled on the table, that a member never reads another member's draft
   in one org, that the org wall holds, that one conversation in two orgs is two rows (§3.2), that
   the purge never touches another user's rows, and that it raises when row security is forced
   (A11).
2. `contentSchema` (with `z.uuid()` and the nullable `cellTarget`), `isNormalizedDraftText`, the span rules and the
   distinct-mention cap (§4.1) are one module; `contentToEditor` / `editorToContent` round-trip by
   property test; the worst-case argument encodes under 1 MiB (R7). No caller yet.
3. The action preamble of §4 (zod, `currentActor()`, the `notFound()` mapping to `address` /
   `membership`, `other-org`, the explicit `projects.org_id` read and quiet authorization,
   `withActorScope` with the explicit `user_id` predicate on every `agent_threads` statement, the
   outcome union, the rate limit) and `listDrafts`, `saveDraft`, `discardDraft`, `restoreDraft` with
   their compare-and-set and §4.3 limit are on dev, `saveDraft` with its `failedSend` input (D10f), with the A tests of G17, G26, A2 (an org-wide
   grant and another org's project), A12, A13, AC8 and B2' delta finding's `saveDraft with failedSend` test. `draft-outcomes.ts` exports every outcome of
   §4.2, including the claim outcomes slice 4 implements, so slice 7a can start.
4. `claimDraft`, `consumeDraft`, `releaseClaim` (with `freshTurnId`, and S4's null-id arm), the
   heartbeat route `POST /api/elench/drafts/heartbeat` (§3.4: zod, `resolveTurnActor`, the
   token-matched update, the rate limit) and the S5 lease settle (never inside a live-token request;
   `hasTurn` with 0003/2's `turnText` on both sides) are on dev, with the S1-S7 A tests, B1's and
   B3's tests, and ADR 0003 §9.4 change 1's A test (`the lease settle releases, not consumes, a
   claim whose stored turn has different text`). This is the server half 0003/6 waits for.
5. `startConversation` (§5.1: both origins, the step 1 settle exception, the trimmed text in the
   `parts` form, the outcome table, `created`'s `threadRevision` read from the inserted row) and the
   purge plus `countDraftsOfConversation` in `deleteThread`'s transaction are on dev, with B2's A
   test, B2' delta finding's `an external start with no draft row inserts one, and loses to a base-0 save that inserted first`, the cell target read from the locked row for a composer start, and the I tests of `elench-drafts-threads.test.ts`. `createThread` is not changed here
   (0003/1 already made it return the revision).
6. The daily `elench-drafts-sweep` on the reconcile loop (discarded 24 h, every other draft 30
   days, and the S5 settle for silent claims) and the `ERASURE_RULES` row are on dev;
   `tests/privacy/erasure-register-schema.test.ts` passes unchanged.
7a. A pure `reduce(entry, event) → { entry, effects }` for D1-D8, D14-D16, D19, D19L, D23-D25,
    D27-D29 and D36, with the U property tests of I3, I5 and I6 over **these** events (no event
    removes words except the listed ones; unsaved edits are never overwritten; a stale-epoch edit is
    dropped). It stands alone: none of these transitions reads a claim outcome.
7b. D9-D13 (D10f included: an external send's token-less entry and its failure arms), D17, D18, D20-D22, D26 and D30-D35 and the claim-outcome table, including D9d's four
    arms with revision 7's certain list (ADR 0003 §9.4 changes 1 and 2, the client half), D9b's and
    D10y's `metadata.cellTarget` (D9b's from the claimed content, never from the slot), D34's answer-reading rule (only in `routing`, same token), and D22's and D26's reads of `sending` rows through D30/D33 and
    the claim-outcome table, with the U tests named in §11.6; 7a's property tests then run over
    **every** event. This is the client half 0003/6 waits for.
8. The per-key queue with client timeouts and abandonment (D32), the `sessionStorage` cache with its
   budget and the removal of the v1/v2 keys (§7.3), `pageOrg` and `PAGE_ORG` (D29), the heartbeat
   timer as a `fetch` to slice 4's route (D34: started at `claimed-by-you`, never while `claiming`, stopped on 401/403), and the `listDrafts` calls (`LOAD`, focus, the 60 s
   poll, a scope change), and `useDraft` / `useUnsent`, with U tests against a fake cache that can
   refuse writes and a fake server action that never resolves. Nothing renders it yet.
9. The composer seeds from the entry and reseeds on `epoch`, normalizes on input and paste, caps the
   untrimmed text, and trims at send; `useElenchSend` dispatches; the empty-cell prompt effect
   dispatches `SUBMIT_EXTERNAL(text, [], { x, y })` with the cell from `pendingCellRequest` and no
   longer calls `setPendingCellTarget` (§5.3); `onTurnRefused` dispatches a refusal to the store when
   the store holds a `sending` entry for its turn id, and runs ADR 0003 slice 6's composer path
   otherwise (that ADR's §9.3 one-handler check, with its C test `One refusal handler`); `newChat` mints a conversation id; a later
   turn is sent with `sendMessage({ id: turnId, … })` and the hand-off is watched (D9c, D9d);
   `created.threadRevision` is wired into 0003/6's revision setter (D12); `ElenchDraftsRoot`, mounted
   once in `AppShell`, runs `LOAD`, `PAGE_ORG` and the `useViewer()` subscription (D25) whether or not
   the surface is open; `draft-status/slots.tsx` exports `DraftFooterSlot` and `DraftBarSlot`, which
   the composer and the conversation render and which render nothing until slice 11; the
   `use-elench-store.ts` comment ("Flipping never remounts the chat") is corrected. Every **S9** test
   of §11 passes, the stale-cell and refused-cell-prompt tests included. If the slice runs past about 800 lines, the conversation half
   (`elench-conversation.tsx`, `elench-surface.tsx`, the root, the slots) splits into a 9b with the
   same dependencies; slice 10 and ADR 0003 slice 9 then wait for both, and "0001/9" in either
   ADR means 9 and 9b.
10. `useElenchThreads` resumes `activeKey[scope]` and catches `listThreads` / the resume's
    `getThread` into a `loadError` state (G10); the rail shows the Unsent group in the docked column
    and in the narrow sheet, the narrow toggle shows the count, the panel's conversation switcher
    lists the same entries, and the delete confirm names the draft count, the orgs and a message
    being sent (§6.3). Every **S10** test passes. Opens as a draft PR; the maintainer marks it ready.
11. The footer status of §7.4, the conflict, claimed, uncertain and credential bars, D9a/D24/D31/D36
    and G10's inline error with Retry, rendered into slice 9's slots; the sign-out confirm (D25); a
    notice raised once per key entering an unsaved state (G19). Every **S11** test passes. Its issue
    is filed only after slice 9 merges, because `draft-status/**` contains slice 9's `slots.tsx`
    (an open issue's scope may not name a file an in-flight PR touches). Opens as a draft PR; the
    maintainer marks it ready.
12. "Open in new chat" from an artifact dispatches `OPEN_ARTIFACT_NEW` (D3) for a freshly minted
    conversation: a draft row with the artifact in `artifacts` and no thread row, so the reap of
    empty threads has nothing to remove. The composer shows each pending artifact as a chip above
    the box, named from the artifact, and the chip comes back with the draft after a reload. The
    first send creates the thread (D12) and places the artifact on its grid. S10's `artifact new
    chat creates no thread; the chip survives a reload; the first send places it` passes (AC14).
    Opens as a draft PR; the maintainer marks it ready.

Slices 1 (after 0003/1) and 2 run in parallel. After 4, slices 5 and 6 run in parallel, and 7a can
start once 3 is on dev. 9, 10, 11 and 12 are serial.
