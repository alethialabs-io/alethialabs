---
"@repo/ui": minor
---

`GroupedFilterSheet` is now `GroupedFilterDialog` (`@repo/ui/grouped-filter-dialog`): a framed 680px dialog with every group's options visible at once, whose selection is a draft until its primary button applies it. The primary button's words come from `applyLabel`, and Cancel, Clear and the select-all names from `words`. `QuickRangeFilter` takes `custom`, a last "Custom range…" entry that turns its popover into the precise picker the caller passes as `custom.panel`; the picker's panel is exported on its own as `DateRangePanel`.
