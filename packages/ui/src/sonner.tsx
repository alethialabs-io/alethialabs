"use client"
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only


import {
  CircleCheckIcon,
  InfoIcon,
  OctagonXIcon,
  TriangleAlertIcon,
} from "lucide-react"
import { useTheme } from "next-themes"
import { type CSSProperties, type FocusEvent, useEffect } from "react"
import { Toaster as Sonner, type ToasterProps } from "sonner"

import {
  flushAfterNavigation,
  setStackFocused,
  setStackHovered,
  useStackHidden,
} from "./notify"
import { INLINE_STROKE, MarkGlyph } from "./spinner"
import { useUiWords } from "./ui-words"

/**
 * Where the stack sits (SPEC §5.4, ruled 2026-12-26): bottom-left, above the sidebar's profile bar
 * and its bell. Primary actions live top-right, form Save buttons and dialog footers bottom-right and
 * centre, the canvas save bar bottom-centre; this corner is the one none of them use, and it puts each
 * message beside the bell that keeps its durable copy.
 */
export const TOASTER_POSITION = "bottom-left"
/** 12 px in from the edge, 64 px up: clear of the profile bar. */
export const TOASTER_OFFSET = { left: 12, bottom: 64 }
/** At most three visible; the rest collapse into the stack and Alt+T reaches them. */
export const VISIBLE_TOASTS = 3

/** The custom properties the host sets, typed so no cast is needed to pass them as a style. */
interface ToasterStyle extends CSSProperties {
  "--normal-bg": string
  "--normal-text": string
  "--normal-border": string
  "--border-radius": string
  "--width": string
}

/** next-themes' theme as sonner's: anything else (an unknown or unset theme) follows the system. */
function sonnerTheme(theme: string | undefined): ToasterProps["theme"] {
  return theme === "light" || theme === "dark" ? theme : "system"
}

/**
 * The app's toast host: sonner themed to the design system, bottom-left, three visible, labelled
 * "Messages" in the interface language. It pauses every toast's countdown while the pointer is over
 * the stack or focus is inside it, hides while the bell is open, and on mount shows the messages a
 * previous page left with `notify.afterNavigation`. Mount it once, inside `UiWordsProvider`.
 */
const Toaster = ({ ...props }: ToasterProps) => {
  const { theme } = useTheme()
  const words = useUiWords()
  const hidden = useStackHidden()

  useEffect(() => {
    flushAfterNavigation()
  }, [])

  const style: ToasterStyle = {
    "--normal-bg": "var(--popover)",
    "--normal-text": "var(--popover-foreground)",
    "--normal-border": "var(--border)",
    "--border-radius": "var(--radius)",
    "--width": "360px",
    // sonner defaults to z-index 999999, which is not a layer so much as a refusal to
    // participate in one — and it made `--z-toast` a token with zero consumers, i.e. a
    // named layer that was pure fiction. Pinning it here is what makes the scale real.
    zIndex: "var(--z-toast)",
  }

  /** Focus leaving the stack altogether (not moving between two of its buttons) resumes the timers. */
  const onBlur = (event: FocusEvent<HTMLDivElement>) => {
    const next = event.relatedTarget
    if (next instanceof Node && event.currentTarget.contains(next)) return
    setStackFocused(false)
  }

  return (
    <div
      data-slot="notify-stack"
      className={hidden ? "hidden" : "contents"}
      onPointerEnter={() => setStackHovered(true)}
      onPointerLeave={() => setStackHovered(false)}
      onFocus={() => setStackFocused(true)}
      onBlur={onBlur}
    >
      <Sonner
        theme={sonnerTheme(theme)}
        className="toaster group"
        position={TOASTER_POSITION}
        offset={TOASTER_OFFSET}
        mobileOffset={TOASTER_OFFSET}
        visibleToasts={VISIBLE_TOASTS}
        containerAriaLabel={words.messages}
        icons={{
          success: <CircleCheckIcon className="size-4" />,
          info: <InfoIcon className="size-4" />,
          warning: <TriangleAlertIcon className="size-4" />,
          error: <OctagonXIcon className="size-4" />,
          // The inline [·] mark. Decorative: the toast's own text says what is running and sonner's
          // live region announces it, so a second "Loading" status here would only repeat it.
          loading: (
            <MarkGlyph
              aria-hidden="true"
              className="size-4"
              bracketStroke={INLINE_STROKE}
            />
          ),
        }}
        style={style}
        {...props}
      />
    </div>
  )
}

export { Toaster }
