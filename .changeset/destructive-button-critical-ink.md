---
"@repo/ui": patch
---

`Button` `variant="destructive"`: the label and the border are the critical signal (`--destructive`) at rest, with a transparent fill and the critical surface on hover, so an armed destructive action no longer computes to the same ink, fill and border as the outline Cancel beside it. Destructive `DropdownMenuItem` and `ContextMenuItem` highlight with the same critical surface instead of a `--destructive` alpha.
