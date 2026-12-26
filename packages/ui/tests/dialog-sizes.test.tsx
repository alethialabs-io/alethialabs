// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The framed dialog sizes (`lg` 680px, `xl` 880px; Evidence build, 2026-12-26). What this locks:
// (1) `default` stays the padded 512px grid every existing caller relies on, with no `data-framed`;
// (2) `lg` and `xl` mark the popup `data-framed`, clamp to the viewport (width and height), drop the
// outer padding, and lay out as a column so `DialogBody` is the only part that scrolls; (3) the
// header and footer carry the bar styles only through the `group-data-[framed]/dialog` variant, so a
// header in a `default` dialog is unchanged.

import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  type DialogSize,
} from "../src/dialog";

/** Renders an open dialog of `size` with a header, a body and a footer. */
function renderDialog(size?: DialogSize) {
  render(
    <Dialog open>
      <DialogContent size={size}>
        <DialogHeader>
          <DialogTitle>Receipt</DialogTitle>
        </DialogHeader>
        <DialogBody>Body</DialogBody>
        <DialogFooter>Footer</DialogFooter>
      </DialogContent>
    </Dialog>,
  )
  return screen.getByRole("dialog")
}

describe("Dialog sizes", () => {
  it("keeps the default size padded and unframed", () => {
    const popup = renderDialog()
    expect(popup.hasAttribute("data-framed")).toBe(false)
    expect(popup.className).toContain("sm:max-w-lg")
    expect(popup.className).toContain("p-6")
  })

  it.each([
    ["lg", "sm:max-w-[680px]"],
    ["xl", "sm:max-w-[880px]"],
  ] as const)("frames %s: column layout, clamped, no outer padding", (size, width) => {
    const popup = renderDialog(size)
    expect(popup.hasAttribute("data-framed")).toBe(true)
    expect(popup.className).toContain(width)
    expect(popup.className).toContain("max-h-[calc(100dvh-4rem)]")
    expect(popup.className).toContain("max-w-[calc(100%-2rem)]")
    expect(popup.className).toContain("flex-col")
    expect(popup.className).toContain("p-0")
    expect(popup.className).not.toContain("p-6")
  })

  it("lets only the body scroll", () => {
    renderDialog("lg")
    const body = screen.getByText("Body")
    expect(body.getAttribute("data-slot")).toBe("dialog-body")
    expect(body.className).toContain("overflow-y-auto")
    expect(body.className).toContain("min-h-0")
  })

  it("draws header and footer as bars only inside a framed window", () => {
    renderDialog("default")
    const header = screen.getByText("Receipt").closest('[data-slot="dialog-header"]')
    const footer = screen.getByText("Footer")
    // The bar styles are scoped to the framed group, so they are inert in a default dialog.
    expect(header?.className).toContain("group-data-[framed]/dialog:border-b")
    expect(footer.className).toContain("group-data-[framed]/dialog:border-t")
    expect(header?.className).not.toMatch(/(^|\s)border-b(\s|$)/)
  })
})
