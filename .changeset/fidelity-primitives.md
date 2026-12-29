---
"@repo/ui": patch
"@repo/format": minor
---

`@repo/ui/table` uses the approved mockups' type and gutter: 13px body, 12px header, 12px cell padding. `formatRelative` uses the mockups' short ladder (`just now`, `8 min ago`, `3 h ago`, `yesterday`, then the date) in place of date-fns' long forms. The new `formatRecentDate` prints `21 Dec` or `21 Dec, 13:58`, with the year only when it is not the current year. `@repo/format` no longer depends on date-fns.
