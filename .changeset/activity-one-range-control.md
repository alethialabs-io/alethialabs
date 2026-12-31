---
"@repo/ui": minor
---

`GroupedFilterSheet` is now `GroupedFilterDialog` (`@repo/ui/grouped-filter-dialog`): a framed 680px dialog with every group's options visible at once, whose selection is a draft until its primary button applies it. The primary button's words come from `applyLabel`, and Cancel, Clear and the select-all names from `words`. `QuickRangeFilter` takes `custom`, a last "Custom range…" entry that turns its popover into the precise picker the caller passes as `custom.panel`; the picker's panel is exported on its own as `DateRangePanel`.

The precise picker writes days as "24 Dec 2026" and times on a 24-hour clock in text fields (typed days and times are read; text that does not read holds Apply back), where it used the browser's native date and time inputs, and it puts the calendar beside the fields from `sm` up, so the panel is about 330px tall. `DateRangeLabels` gains `day` and `time`, the fields' names. `ListToolbar`'s search takes `fluid`, which lets it narrow to 144px before the row wraps; `ListToolbarSkeleton` takes the same `fluid`.
