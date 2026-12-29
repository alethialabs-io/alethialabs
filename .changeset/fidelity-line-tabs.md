---
"@repo/ui": patch
"@repo/brand": patch
---

`@repo/ui/tabs`: in the `line` variant the active trigger no longer draws a border box in the light theme. It shows only the underline, as it already did in the dark theme. `@repo/brand` hides the corner marks on a line tab when it is active or hovered. Keyboard focus still shows them.
A segmented tab list with `data-marks="none"` also leaves the marks off.
