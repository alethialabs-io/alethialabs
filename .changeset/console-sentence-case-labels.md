---
"@repo/brand": minor
"@repo/ui": patch
---

`.vx-label`, a sentence-case label in the UI face (600, the 12px rung, secondary ink), in `@layer components` so a site's own utilities win. The console uses it where it used to spell out a mono uppercase eyebrow in utilities, and restyles `.vx-eyebrow` and `.vx-status` the same way in its own stylesheet; the docs keep both as they were.

`@repo/ui`: `StatusBadge` marks a label that is the raw status string with `data-status-label="raw"`, so an app can set it in sentence case without changing the text. The filter bar's reset, the date and quick-range field labels, and the filter-chip and funnel group headers use `vx-label`.
