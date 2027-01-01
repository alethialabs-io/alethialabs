---
"@repo/ui": patch
---

`Button` `variant="destructive"`, and the destructive `DropdownMenuItem` and `ContextMenuItem`, are red: the label and the border use the failed-status red (`--status-failed-fg`, falling back to `--destructive` where that token is not loaded) at rest, on hover and on keyboard focus. A disabled destructive button that is not pending drops the red and reads as a disabled outline button; a disabled destructive menu item drops it too. `--destructive` and `--signal-critical` are unchanged.
