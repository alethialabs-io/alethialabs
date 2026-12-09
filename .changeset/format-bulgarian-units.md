---
"@repo/format": minor
---

`formatMinutes`, `formatQuota`, `formatDuration` and `formatRelative` take an optional `locale` (`DateLocale`, default `en-GB`). In `bg-BG` the units are Bulgarian (`2 ч 15 мин`, `3 мин 20 сек`, `5 д 3 ч`, `<1 мин / 200 мин`) and a relative time reads `преди 3 минути`. With no locale the output is byte-identical to before.
