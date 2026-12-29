---
"@repo/ui": patch
"@repo/format": minor
---

`@repo/ui/table` uses the approved mockups' type and gutter: 13px body, 12px header, 12px cell padding. `formatRelative` uses the mockups' short ladder (`just now`, `8 min ago`, `3 h ago`, `yesterday`, then the date) for past times in place of date-fns' long forms (future times are unchanged). The new `formatRecentDate` prints `21 Dec` or `21 Dec, 13:58`, with the year only when it is not the current year.

`Button size="sm"` is 13px, the mockups' `.btn.sm` (the default stays 14px). `MultiCombobox`'s field matches the outline `sm` facet triggers it sits beside. A table row's hover marks no longer reach past the row on x, which drew a horizontal scrollbar under one-row tables.
