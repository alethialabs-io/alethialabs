"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import * as React from "react";
import { Menu as MenuPrimitive } from "@base-ui/react/menu";
import { CheckIcon, ChevronRightIcon, CircleIcon } from "lucide-react";

import { DisabledReasonItemBody, joinDescribedBy } from "./disabled-reason";
import { cn } from "./utils";

/**
 * Migrated Radix DropdownMenu → base-ui `Menu`. Structural changes:
 * - Radix `Content` → base-ui `Positioner` (owns side/sideOffset/align) wrapping a styled `Popup`.
 * - Radix `SubContent` → the submenu's own `Positioner` + `Popup`.
 * - `Portal` takes no `className`/`data-slot` (only `container`/`keepMounted`).
 * - `data-[state=open|closed]` → `data-[open]`/`data-[closed]` on popups; the trigger's open state is
 *   `data-[popup-open]` (base-ui) not `data-[state=open]`.
 * - base-ui does NOT move DOM focus onto items (roving/composite), so item hover/keyboard styling
 *   keys off `data-[highlighted]` instead of Radix's `focus:`.
 * - checkbox/radio indicators use `data-[checked]`; CSS vars are `--available-height` /
 *   `--transform-origin` (set on the Positioner, inherited by the Popup).
 * Radix default `align="start"` is preserved (base-ui Positioner defaults to `center`).
 */

function DropdownMenu({
  ...props
}: React.ComponentProps<typeof MenuPrimitive.Root>) {
  return <MenuPrimitive.Root data-slot="dropdown-menu" {...props} />;
}

/** base-ui `Menu.Portal` takes no `className`/`data-slot` — forward children/props straight through. */
function DropdownMenuPortal({
  ...props
}: React.ComponentProps<typeof MenuPrimitive.Portal>) {
  return <MenuPrimitive.Portal {...props} />;
}

function DropdownMenuTrigger({
  ...props
}: React.ComponentProps<typeof MenuPrimitive.Trigger>) {
  return <MenuPrimitive.Trigger data-slot="dropdown-menu-trigger" {...props} />;
}

function DropdownMenuContent({
  className,
  side,
  sideOffset = 4,
  align = "start",
  alignOffset,
  ...props
}: Omit<React.ComponentProps<typeof MenuPrimitive.Popup>, "children"> &
  Pick<
    React.ComponentProps<typeof MenuPrimitive.Positioner>,
    "side" | "sideOffset" | "align" | "alignOffset"
  > & {
    children?: React.ReactNode;
  }) {
  return (
    <MenuPrimitive.Portal>
      <MenuPrimitive.Positioner
        side={side}
        sideOffset={sideOffset}
        align={align}
        alignOffset={alignOffset}
        // The layer is on the Positioner: its inline `transform` makes it a stacking context, so a
        // z-index on the Popup alone would only order it inside that context (#6144, popover.tsx).
        className="z-[var(--z-overlay)]"
      >
        <MenuPrimitive.Popup
          data-slot="dropdown-menu-content"
          className={cn(
            "bg-popover text-popover-foreground data-[open]:animate-in data-[closed]:animate-out data-[closed]:fade-out-0 data-[open]:fade-in-0 data-[closed]:zoom-out-95 data-[open]:zoom-in-95 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 max-h-(--available-height) min-w-[8rem] origin-(--transform-origin) overflow-x-hidden overflow-y-auto rounded-md border p-1 shadow-md",
            className,
          )}
          {...props}
        />
      </MenuPrimitive.Positioner>
    </MenuPrimitive.Portal>
  );
}

function DropdownMenuGroup({
  ...props
}: React.ComponentProps<typeof MenuPrimitive.Group>) {
  return <MenuPrimitive.Group data-slot="dropdown-menu-group" {...props} />;
}

/** The event base-ui's `Menu.Item` hands its `onClick`: a div mouse event carrying base-ui's
 * `preventBaseUIHandler`. Typed from the primitive so the wrapper cannot drift from it. */
type MenuItemClickEvent = Parameters<
  NonNullable<React.ComponentProps<typeof MenuPrimitive.Item>["onClick"]>
>[0];

function DropdownMenuItem({
  className,
  inset,
  variant = "default",
  onSelect,
  onClick,
  disabled,
  disabledReason,
  children,
  "aria-describedby": ariaDescribedBy,
  ...props
}: Omit<React.ComponentProps<typeof MenuPrimitive.Item>, "onSelect"> & {
  inset?: boolean;
  variant?: "default" | "destructive";
  /** Why the item cannot be used. Set, it disables the item and shows the reason IN the item (a menu
   * cannot host a hover tooltip on a disabled row) — see disabled-reason.tsx. */
  disabledReason?: string | null;
  /** Radix-compatible selection callback. base-ui fires item selection via `onClick` (mouse +
   * keyboard activation) — its own `onSelect` is the DOM text-selection event — so we map
   * `onSelect` → `onClick` to preserve the call-site API. */
  onSelect?: React.MouseEventHandler<HTMLElement>;
}) {
  const handleClick =
    onSelect || onClick
      ? (event: MenuItemClickEvent) => {
          onSelect?.(event);
          onClick?.(event);
        }
      : undefined;
  const reasonId = React.useId();
  return (
    <MenuPrimitive.Item
      data-slot="dropdown-menu-item"
      data-inset={inset}
      data-variant={variant}
      disabled={disabledReason ? true : disabled}
      aria-describedby={
        disabledReason
          ? joinDescribedBy(ariaDescribedBy, reasonId)
          : ariaDescribedBy
      }
      // A destructive item is red — the failed-status red (`--status-failed-fg`), the same reference
      // the destructive Button variant uses (see packages/ui/src/button.tsx for why it is not
      // `--destructive`). A disabled one drops the red: it cannot run, so it must not look armed.
      className={cn(
        "data-[highlighted]:bg-accent data-[highlighted]:text-accent-foreground data-[variant=destructive]:text-[color:var(--status-failed-fg,var(--destructive))] data-[variant=destructive]:data-[highlighted]:bg-[var(--signal-critical-surface)] data-[variant=destructive]:data-[highlighted]:text-[color:var(--status-failed-fg,var(--destructive))] data-[variant=destructive]:*:[svg]:!text-[color:var(--status-failed-fg,var(--destructive))] data-[variant=destructive]:data-[disabled]:text-foreground data-[variant=destructive]:data-[disabled]:*:[svg]:!text-muted-foreground [&_svg:not([class*='text-'])]:text-muted-foreground relative flex cursor-default items-center gap-2 rounded-sm px-2 py-1.5 text-sm outline-hidden select-none data-[disabled]:pointer-events-none data-[disabled]:opacity-50 data-[inset]:pl-8 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
        // The reason must not be dimmed with the item: the label dims instead.
        disabledReason && "data-[disabled]:opacity-100",
        className,
      )}
      {...props}
      onClick={handleClick}
    >
      {disabledReason ? (
        <DisabledReasonItemBody id={reasonId} reason={disabledReason}>
          {children}
        </DisabledReasonItemBody>
      ) : (
        children
      )}
    </MenuPrimitive.Item>
  );
}

function DropdownMenuCheckboxItem({
  className,
  children,
  checked,
  ...props
}: React.ComponentProps<typeof MenuPrimitive.CheckboxItem>) {
  return (
    <MenuPrimitive.CheckboxItem
      data-slot="dropdown-menu-checkbox-item"
      className={cn(
        "data-[highlighted]:bg-accent data-[highlighted]:text-accent-foreground relative flex cursor-default items-center gap-2 rounded-sm py-1.5 pr-2 pl-8 text-sm outline-hidden select-none data-[disabled]:pointer-events-none data-[disabled]:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
        className,
      )}
      checked={checked}
      {...props}
    >
      <span className="pointer-events-none absolute left-2 flex size-3.5 items-center justify-center">
        <MenuPrimitive.CheckboxItemIndicator>
          <CheckIcon className="size-4" />
        </MenuPrimitive.CheckboxItemIndicator>
      </span>
      {children}
    </MenuPrimitive.CheckboxItem>
  );
}

function DropdownMenuRadioGroup({
  ...props
}: React.ComponentProps<typeof MenuPrimitive.RadioGroup>) {
  return (
    <MenuPrimitive.RadioGroup
      data-slot="dropdown-menu-radio-group"
      {...props}
    />
  );
}

function DropdownMenuRadioItem({
  className,
  children,
  ...props
}: React.ComponentProps<typeof MenuPrimitive.RadioItem>) {
  return (
    <MenuPrimitive.RadioItem
      data-slot="dropdown-menu-radio-item"
      className={cn(
        "data-[highlighted]:bg-accent data-[highlighted]:text-accent-foreground relative flex cursor-default items-center gap-2 rounded-sm py-1.5 pr-2 pl-8 text-sm outline-hidden select-none data-[disabled]:pointer-events-none data-[disabled]:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
        className,
      )}
      {...props}
    >
      <span className="pointer-events-none absolute left-2 flex size-3.5 items-center justify-center">
        <MenuPrimitive.RadioItemIndicator>
          <CircleIcon className="size-2 fill-current" />
        </MenuPrimitive.RadioItemIndicator>
      </span>
      {children}
    </MenuPrimitive.RadioItem>
  );
}

/** A standalone menu heading. base-ui's `Menu.GroupLabel` must live inside a `Menu.Group`, but Radix's
 * `DropdownMenuLabel` was free-standing (and most call sites use it that way), so this renders a plain
 * styled `<div>` to preserve that. Use `DropdownMenuGroup` + this together for a labelled group. */
function DropdownMenuLabel({
  className,
  inset,
  ...props
}: React.ComponentProps<"div"> & {
  inset?: boolean;
}) {
  return (
    <div
      data-slot="dropdown-menu-label"
      data-inset={inset || undefined}
      className={cn(
        "px-2 py-1.5 text-sm font-medium data-[inset]:pl-8",
        className,
      )}
      {...props}
    />
  );
}

function DropdownMenuSeparator({
  className,
  ...props
}: React.ComponentProps<typeof MenuPrimitive.Separator>) {
  return (
    <MenuPrimitive.Separator
      data-slot="dropdown-menu-separator"
      className={cn("bg-border -mx-1 my-1 h-px", className)}
      {...props}
    />
  );
}

function DropdownMenuShortcut({
  className,
  ...props
}: React.ComponentProps<"span">) {
  return (
    <span
      data-slot="dropdown-menu-shortcut"
      className={cn(
        "text-muted-foreground ml-auto text-xs tracking-widest",
        className,
      )}
      {...props}
    />
  );
}

function DropdownMenuSub({
  ...props
}: React.ComponentProps<typeof MenuPrimitive.SubmenuRoot>) {
  return <MenuPrimitive.SubmenuRoot data-slot="dropdown-menu-sub" {...props} />;
}

function DropdownMenuSubTrigger({
  className,
  inset,
  children,
  ...props
}: React.ComponentProps<typeof MenuPrimitive.SubmenuTrigger> & {
  inset?: boolean;
}) {
  return (
    <MenuPrimitive.SubmenuTrigger
      data-slot="dropdown-menu-sub-trigger"
      data-inset={inset}
      className={cn(
        "data-[highlighted]:bg-accent data-[highlighted]:text-accent-foreground data-[popup-open]:bg-accent data-[popup-open]:text-accent-foreground flex cursor-default items-center rounded-sm px-2 py-1.5 text-sm outline-hidden select-none data-[inset]:pl-8",
        className,
      )}
      {...props}
    >
      {children}
      <ChevronRightIcon className="ml-auto size-4" />
    </MenuPrimitive.SubmenuTrigger>
  );
}

function DropdownMenuSubContent({
  className,
  side,
  sideOffset = 0,
  align = "start",
  alignOffset,
  ...props
}: Omit<React.ComponentProps<typeof MenuPrimitive.Popup>, "children"> &
  Pick<
    React.ComponentProps<typeof MenuPrimitive.Positioner>,
    "side" | "sideOffset" | "align" | "alignOffset"
  > & {
    children?: React.ReactNode;
  }) {
  return (
    <MenuPrimitive.Portal>
      <MenuPrimitive.Positioner
        side={side}
        sideOffset={sideOffset}
        align={align}
        alignOffset={alignOffset}
        // The layer is on the Positioner: its inline `transform` makes it a stacking context, so a
        // z-index on the Popup alone would only order it inside that context (#6144, popover.tsx).
        className="z-[var(--z-overlay)]"
      >
        <MenuPrimitive.Popup
          data-slot="dropdown-menu-sub-content"
          className={cn(
            "bg-popover text-popover-foreground data-[open]:animate-in data-[closed]:animate-out data-[closed]:fade-out-0 data-[open]:fade-in-0 data-[closed]:zoom-out-95 data-[open]:zoom-in-95 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 min-w-[8rem] origin-(--transform-origin) overflow-hidden rounded-md border p-1 shadow-lg",
            className,
          )}
          {...props}
        />
      </MenuPrimitive.Positioner>
    </MenuPrimitive.Portal>
  );
}

export {
  DropdownMenu,
  DropdownMenuPortal,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuItem,
  DropdownMenuCheckboxItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubTrigger,
  DropdownMenuSubContent,
};
