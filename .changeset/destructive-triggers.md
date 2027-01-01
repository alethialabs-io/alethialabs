---
"@repo/ui": patch
---

`Button` `variant="destructive"` also drops the red when it is `aria-disabled="true"` and not pending, the same way a natively disabled one does, so a focusable-disabled destructive trigger does not look armed.
