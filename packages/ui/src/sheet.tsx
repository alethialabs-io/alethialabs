"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import * as React from "react";
import { Dialog as SheetPrimitive } from "@base-ui/react/dialog";
import { XIcon } from "lucide-react";

import { cn } from "./utils";
import { useUiWords } from "./ui-words";

function Sheet({ ...props }: React.ComponentProps<typeof SheetPrimitive.Root>) {
  return <SheetPrimitive.Root data-slot="sheet" {...props} />;
}

function SheetTrigger({
  ...props
}: React.ComponentProps<typeof SheetPrimitive.Trigger>) {
  return <SheetPrimitive.Trigger data-slot="sheet-trigger" {...props} />;
}

function SheetClose({
  ...props
}: React.ComponentProps<typeof SheetPrimitive.Close>) {
  return <SheetPrimitive.Close data-slot="sheet-close" {...props} />;
}

/** base-ui `Dialog.Portal` takes no `className`/`data-slot` (only `container`/`keepMounted`), so this
 * wrapper forwards children/props straight through — no data-slot. */
function SheetPortal({
  ...props
}: React.ComponentProps<typeof SheetPrimitive.Portal>) {
  return <SheetPrimitive.Portal {...props} />;
}

/** The scrim behind a sheet (Radix `Overlay` → base-ui `Backdrop`; export name kept). */
function SheetOverlay({
  className,
  ...props
}: React.ComponentProps<typeof SheetPrimitive.Backdrop>) {
  return (
    <SheetPrimitive.Backdrop
      data-slot="sheet-overlay"
      className={cn(
        "data-[open]:animate-in data-[closed]:animate-out data-[closed]:fade-out-0 data-[open]:fade-in-0 fixed inset-0 z-[var(--z-overlay)] bg-overlay",
        className,
      )}
      {...props}
    />
  );
}

/**
 * Props forwarded to the sheet's overlay (the scrim). Opt-in and empty by default, so every
 * existing sheet renders exactly the overlay it always did.
 *
 * The case it exists for is a NESTED sheet — one whose `Sheet` root mounts inside another open
 * dialog. base-ui then marks the dialog `nested` and renders its backdrop only when
 * `forceRender` is set (`DialogBackdrop`: `enabled: forceRender || !nested`), so without this a
 * nested sheet has no scrim at all: nothing dims, and nothing outside the panel reads as the
 * place to tap to dismiss (#5706). A nested caller passes `forceRender` and lifts the overlay to
 * `--z-overlay-nested` with its popup.
 */
type SheetOverlayProps = Omit<
  React.ComponentProps<typeof SheetPrimitive.Backdrop>,
  "children"
>;

/** The sheet panel, portalled, with its overlay; `overlayProps` reaches the overlay only. */
function SheetContent({
  className,
  children,
  side = "right",
  showCloseButton = true,
  overlayProps,
  ...props
}: Omit<React.ComponentProps<typeof SheetPrimitive.Popup>, "children"> & {
  side?: "top" | "right" | "bottom" | "left";
  showCloseButton?: boolean;
  children?: React.ReactNode;
  /** Forwarded to the overlay — see {@link SheetOverlayProps}. */
  overlayProps?: SheetOverlayProps;
}) {
  const words = useUiWords();
  return (
    <SheetPortal>
      <SheetOverlay {...overlayProps} />
      <SheetPrimitive.Popup
        data-slot="sheet-content"
        className={cn(
          "bg-background data-[open]:animate-in data-[closed]:animate-out fixed z-[var(--z-overlay)] flex flex-col gap-4 shadow-lg transition ease-in-out data-[closed]:duration-300 data-[open]:duration-500",
          side === "right" &&
            "data-[closed]:slide-out-to-right data-[open]:slide-in-from-right inset-y-0 right-0 h-full w-3/4 border-l sm:max-w-sm",
          side === "left" &&
            "data-[closed]:slide-out-to-left data-[open]:slide-in-from-left inset-y-0 left-0 h-full w-3/4 border-r sm:max-w-sm",
          side === "top" &&
            "data-[closed]:slide-out-to-top data-[open]:slide-in-from-top inset-x-0 top-0 h-auto border-b",
          side === "bottom" &&
            "data-[closed]:slide-out-to-bottom data-[open]:slide-in-from-bottom inset-x-0 bottom-0 h-auto border-t",
          className,
        )}
        {...props}
      >
        {children}
        {showCloseButton && (
          <SheetPrimitive.Close className="ring-offset-background focus:ring-ring data-[open]:bg-secondary absolute top-4 right-4 rounded-xs opacity-70 transition-opacity hover:opacity-100 focus:ring-2 focus:ring-offset-2 focus:outline-hidden disabled:pointer-events-none">
            <XIcon className="size-4" />
            <span className="sr-only">{words.close}</span>
          </SheetPrimitive.Close>
        )}
      </SheetPrimitive.Popup>
    </SheetPortal>
  );
}

function SheetHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="sheet-header"
      className={cn("flex flex-col gap-1.5 p-4", className)}
      {...props}
    />
  );
}

function SheetFooter({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="sheet-footer"
      className={cn("mt-auto flex flex-col gap-2 p-4", className)}
      {...props}
    />
  );
}

function SheetTitle({
  className,
  ...props
}: React.ComponentProps<typeof SheetPrimitive.Title>) {
  return (
    <SheetPrimitive.Title
      data-slot="sheet-title"
      className={cn("text-foreground font-semibold", className)}
      {...props}
    />
  );
}

function SheetDescription({
  className,
  ...props
}: React.ComponentProps<typeof SheetPrimitive.Description>) {
  return (
    <SheetPrimitive.Description
      data-slot="sheet-description"
      className={cn("text-muted-foreground text-sm", className)}
      {...props}
    />
  );
}

export {
  Sheet,
  SheetTrigger,
  SheetClose,
  SheetContent,
  SheetHeader,
  SheetFooter,
  SheetTitle,
  SheetDescription,
};
