---
"@repo/format": patch
---

`formatDate`'s time-zone note no longer says client components are safe without a zone: they are server-rendered too, so pass a stable zone until hydration.
