// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The jobs workspace's frame measurements, shared by the workspace (jobs-client.tsx), the log
// (job-log.tsx) and the route skeletons, so a skeleton is the page's shape by construction rather
// than by a copy that drifts the moment the page moves (RUBRIC S3).
//
// THE WORKSPACE HAS ONE WIDTH. The job used to be a hybrid page — the log edge to edge, everything
// else in a narrower centred column — recorded as an S2 decision. In the split workspace the pane is
// the space beside the list and every tab fills it, so there is no second column any more.

/**
 * The height of the job view's frame — one screen, less the topbar, from `lg`; below `lg` at least
 * that, and as tall as its content.
 *
 * WHY TWO FORMS. From `lg` the workspace is the approved desktop design: a frame one screen tall in
 * which the list and the pane each keep their place (`WORKSPACE_SCROLL`). Below `lg` the pane is too
 * narrow for a job's tab to fit beside the list (434px at 768), and a tab that overflows a one-screen
 * frame scrolled inside the pane — a second scroll container under the shell's `<main>` (RUBRIC R3,
 * release-gate run 52550902413). There the frame grows with its content instead, and the page
 * scrolls in `<main>` like every other page.
 *
 * DERIVED, not guessed. `AppShell`'s root is `h-dvh` and `Topbar` is `h-[53px]`, so `<main>` is
 * exactly this tall. The string this replaces was `h-[calc(100vh-3.5rem)]`, which was wrong twice
 * and quietly: 3.5rem is 56px against a 53px topbar, and `100vh` against an `h-dvh` shell means the
 * pane keeps counting a mobile URL bar that the shell above it already stopped counting. Neither
 * shows as a scrollbar — the frame comes out SHORTER than its parent, so it just leaves a strip.
 *
 * Exported because the route skeletons need the identical value, and two copies of a viewport
 * calculation drift the moment the topbar does.
 */
export const JOB_VIEWPORT_HEIGHT = "min-h-[calc(100dvh-53px)] lg:h-[calc(100dvh-53px)]";

/**
 * A region that scrolls inside the workspace — the list, and a job's reading tabs — where the frame is
 * one screen tall (`lg` up, `JOB_VIEWPORT_HEIGHT`); below `lg` the region takes its content's height
 * and the page scrolls in `<main>`.
 */
export const WORKSPACE_SCROLL = "lg:overflow-y-auto";

/**
 * The log tab's height below `lg`, where the frame grows with its content: one screen less the topbar,
 * so the log keeps its own scroller there too. A log is a terminal that follows its tail as lines
 * arrive (`job-log.tsx`), which needs a box of fixed height; from `lg` the frame gives it one.
 */
export const JOB_LOG_TAB_HEIGHT = "max-lg:h-[calc(100dvh-53px)]";

/**
 * The strip above the log: the line count on the left, the stream's state on the right.
 *
 * Its HEIGHT is the part that matters, and it is fixed: the strip is drawn for every job in every
 * stream state — connecting, live, disconnected, complete — so the log under it starts at the same
 * place whatever the stream is doing.
 */
export const JOB_LOG_STRIP = "flex h-9 shrink-0 items-center justify-between gap-4 border-b border-border/40 px-5";

/**
 * The workspace's own insets inside its full-bleed frame (the approved mockup's `.ws-host`: 20px 28px,
 * 16px at 1024 and below): the toolbar and the card sit this far from the sidebar and the topbar.
 */
export const WORKSPACE_INSET_X = "px-4 lg:px-7";
/** The inset above the first thing in the workspace: the toolbar, or the card on the page route. */
export const WORKSPACE_INSET_TOP = "pt-4 lg:pt-5";
/** The card's margins: the side insets, and the bottom one. */
export const WORKSPACE_CARD_MARGIN = "mx-4 mb-4 lg:mx-7 lg:mb-5";

/** The list's column inside the card: 372px at 1440, 300px at 1024 (the mockup's `.ws` grid). */
export const WORKSPACE_LIST_WIDTH = "w-full md:w-[300px] xl:w-[372px]";

/**
 * The Jobs toolbar's search below 1440: 232px with its "/" hint hidden (the shortcut still works and the
 * empty pane names it), so the whole placeholder "Search jobs, projects, errors…" still fits, and the
 * search plus five facets, the range and the keyboard button hold one row at a true 1280 (re-audit 2
 * and 3; the approved mockup also narrows its `.search` in its narrower frames). From 1440 the shared
 * 260px. Passed to both the toolbar and its skeleton, so the skeleton cannot drift from it; the
 * skeleton's action is drawn at the keyboard button's 32px, not a facet's 96px, or the skeleton
 * wraps a row the page does not (B2).
 */
export const JOBS_TOOLBAR =
	"sm:max-[1439px]:[&>[data-slot=filter-search]]:w-58 sm:max-[1439px]:[&>[data-part=search]]:w-58 max-[1439px]:[&_[data-slot=filter-search-hint]]:hidden [&_[data-part=action]]:w-8";
