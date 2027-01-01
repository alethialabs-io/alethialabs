---
"@repo/ui": patch
---

`DateRangeFilter`: the trigger's pre-mount width reserves the year when the range's label writes it (the first days of January), so the trigger no longer grows at hydration and moves the controls beside it; adds `rangeLabelCarriesYear`.
