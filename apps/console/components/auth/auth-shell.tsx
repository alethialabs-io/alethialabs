// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

/* Rendered from server pages (login, signup, onboarding, accept-terms) AND from a
   client one (`/cli/login`, which needs useSearchParams). A module reached from both
   graphs without a declared boundary is exactly what threw
   "Element type is invalid … got: undefined" twice during this rollout, so the
   boundary is declared here rather than inferred. It renders Button and
   PrivacySettingsButton, both client components, so it was one already. */
"use client";

import type React from "react";
import { useState } from "react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { ArrowRight } from "lucide-react";
import { toast } from "sonner";
import { AlethiaLockup } from "@repo/brand/lockup";
import { Chrome } from "@repo/brand/site-chrome";
import { LEGAL_ENTITY } from "@repo/legal/entity";
import { PrivacySettingsButton } from "@repo/privacy/privacy-settings-button";
import { Button } from "@repo/ui/button";
import { cn } from "@repo/ui/utils";
import { useViewer } from "@/components/providers/viewer-provider";
import { LanguageSwitch } from "@/components/i18n/language-switch";
import { hardNavigate } from "@/components/shell/hard-navigate";
import { signOutOfConsole } from "@/components/shell/sign-out";
import { authClient } from "@/lib/auth/client";
import { legalUrl, statusUrl } from "@/lib/legal";
import { useAuthPrefsStore } from "@/lib/stores/use-auth-prefs-store";
import { clearAllWizardDrafts } from "@/lib/wizard/draft";

/**
 * Said when the session could not be ended: nothing in this browser was changed. The shell itself
 * says it in the interface language (`auth.shell.signOutFailed`, the same English); this constant is
 * the English the OAuth consent screen still uses.
 */
export const AUTH_SHELL_SIGN_OUT_FAILED = "Couldn't sign you out. You are still signed in. Try again.";

/**
 * "Signed in as … · Sign out" for the screens a person reaches AFTER signing in that sit outside
 * the console shell: accepting terms, onboarding, an invitation, the CLI hand-off, the trial
 * refusal. Without it those screens named nobody, and the only way out was a logo that led to `/`,
 * which sent a signed-in person straight back to the same screen.
 *
 * Renders nothing while nobody is signed in (or it is not known yet), so the pre-auth screens and
 * the first paint of an unseeded page carry no placeholder identity. Signing out runs the same
 * sequence as the console's own menu (`components/shell/sign-out.ts`): end the session, forget
 * what the browser remembers, leave with a full document load.
 */
function SignedInAs() {
  const { viewer } = useViewer();
  const t = useTranslations("auth.shell");
  const [signingOut, setSigningOut] = useState(false);
  if (!viewer) return null;

  /** Ends the session; on failure stays put and says so. Guarded against a second press. */
  const signOut = async () => {
    if (signingOut) return;
    setSigningOut(true);
    const outcome = await signOutOfConsole({
      endSession: () => authClient.signOut(),
      forgetAccount: () => useAuthPrefsStore.getState().forget(),
      clearWizardDrafts: clearAllWizardDrafts,
      leave: hardNavigate,
    });
    if (outcome === "failed") {
      setSigningOut(false);
      toast.error(t("signOutFailed"));
    }
  };

  return (
    <div className="flex min-w-0 items-center gap-3">
      <span className="min-w-0 truncate text-ui-md text-text-tertiary" data-ph-mask>
        <span className="hidden sm:inline">{t("signedInAs")} </span>
        <span className="text-text-primary">{viewer.email}</span>
      </span>
      <Button variant="outline" size="sm" onClick={signOut} pending={signingOut}>
        {t("signOut")}
      </Button>
    </div>
  );
}

/** Width of the centered card; widens for the onboarding plan step. "fluid"
 *  hands width control to the child (the wizard animates it per step). */
type CardWidth = "default" | "wide" | "plans" | "fluid";

/* `mx-auto` alongside each width, the way SettingsShell writes its own
   (`mx-auto w-full min-w-0 max-w-[1200px]`). It centres nothing that `<main>`'s
   `justify-center` was not already centring, so it changes no pixel — what it changes
   is that the class list now SAYS "this is the page's content width" in the one shape
   the console states that in. RUBRIC.md's S2 asks whether the single max-width
   governing a route comes from its shell, and `scripts/check-route-states.mjs`
   answers it by looking for a centred block; a shell that centres with flexbox
   instead declared a width nothing could attribute to it, so `/cli/login` — the one
   private route wearing this shell — scored "no max-width anywhere" while visibly
   sitting in a 392px card. */
const CARD_MAX: Record<CardWidth, string> = {
  default: "mx-auto max-w-[392px]",
  wide: "mx-auto max-w-[496px]",
  plans: "mx-auto max-w-[980px]",
  fluid: "mx-auto max-w-none",
};

interface AuthShellProps {
  /** Right-hand topbar prompt, e.g. "New to Alethia?". Omit to hide the switch. */
  switchPrompt?: string;
  /** Where the switch link points, e.g. "/signup". */
  switchHref?: string;
  /** Switch link label, e.g. "Create an account". */
  switchLabel?: string;
  /** Card max-width; transitions between steps. Defaults to "default". */
  cardWidth?: CardWidth;
  children: React.ReactNode;
}

/**
 * The shell every public console screen wears.
 *
 * It used to cover four of the seven routes under `(public)`; `/auth/oauth/consent`,
 * `/invites/accept` and `/cli/login` each drew a near-miss copy of its logo and
 * centring, with different offsets and a different card. They all use this now, so
 * the front door of the product is one surface however you arrive at it.
 *
 * The blueprint grid backdrop is the same one the marketing hero uses — it became
 * shareable when `.ah-grid-bg` moved into `@repo/brand`. So did `.ah-pulse`, which
 * this footer had always referenced but which was only ever defined in the
 * marketing app's stylesheet: the status dot below rendered as a zero-size empty
 * span and had never once been visible.
 */
export function AuthShell({
  switchPrompt,
  switchHref,
  switchLabel,
  cardWidth = "default",
  children,
}: AuthShellProps) {
  const status = statusUrl();
  const t = useTranslations("auth.shell");
  return (
    <div className="relative flex min-h-screen flex-col overflow-hidden bg-background">
      {/* The same page chrome the marketing site wears — the hairline viewport frame
          and the grain. It is what makes a page read as an instrument plate rather than
          a document, and the front door had been the one surface without it: arriving at
          /login from the marketing site changed products mid-flow. Both layers are fixed,
          aria-hidden and pointer-events:none, so nothing here is in the tab order or the
          a11y tree.

          Rails OFF. They are fixed to the left edge, and `.vx-rail--bottom` sits at
          `bottom: 28px` — the same line as this footer's `pb-7` legal row, so the
          vertical "ἀλήθεια" landed hard against "© 2026 Alethia Labs". Marketing has a
          tall footer with room beside it; a single card over one line of legal text does
          not, and there is nowhere else on this page for a rail to go. */}
      <Chrome rails={false} />
      <div className="ah-grid-bg" aria-hidden="true" />

      {/* top bar */}
      <header className="relative z-30 flex items-center justify-between gap-4 px-8 py-6">
        <Link
          href="/"
          aria-label={t("homeLabel")}
          className="vx-clamp vx-clamp--tight inline-flex items-center transition-opacity hover:opacity-80"
        >
          <AlethiaLockup tag="labs" size={24} className="text-text-primary" />
        </Link>

        <div className="flex min-w-0 items-center gap-3">
          {/* The language switch sits on every front-door screen, beside whatever the right-hand
              side says, so a buyer can turn the purchase path into Bulgarian before typing anything. */}
          <LanguageSwitch className="shrink-0" />
          {switchPrompt && switchHref && switchLabel ? (
            <div className="flex items-center gap-3 whitespace-nowrap">
              <span className="hidden text-ui-md text-text-tertiary sm:inline">
                {switchPrompt}
              </span>
              {/* This is an `<a href>` to the other front door, and it is announced as a
                  LINK: `@repo/ui/button` gives any `render` element with an `href`
                  `role="link"` (#5444). It once carried its own `role="link"` because
                  base-ui stamps `role="button"` on a non-native render, and as a button it
                  shared its accessible name with the no-account card's real "Create an
                  account" button on /login — two BUTTONS of one name, one of which carries
                  the email the visitor just typed (strict mode, run 35917620550).
                  tests/components/auth-shell-switch-role.test.tsx pins the link role. */}
              <Button
                variant="outline"
                size="sm"
                nativeButton={false}
                render={<Link href={switchHref} />}
              >
                {switchLabel}
                <ArrowRight className="size-3.5 opacity-70" />
              </Button>
            </div>
          ) : (
            // No switch means a screen past sign-in (the two front doors are the only callers that
            // pass one), so it says who is signed in and offers the way out.
            <SignedInAs />
          )}
        </div>
      </header>

      {/* center stage */}
      <main className="relative z-20 flex flex-1 items-center justify-center px-6 pb-14 pt-2">
        <div
          className={cn(
            "w-full transition-[max-width] duration-[420ms] ease-[cubic-bezier(0.2,0,0,1)]",
            CARD_MAX[cardWidth],
          )}
        >
          {children}
        </div>
      </main>

      {/* footer */}
      <footer className="relative z-30 flex flex-wrap items-center justify-between gap-4 px-8 pb-7 pt-5">
        <div className="flex flex-wrap items-center gap-4 font-mono text-ui-2xs tracking-[0.06em] text-text-tertiary">
          {/* The year was hard-coded and would have quietly gone stale. */}
          <span>© {new Date().getFullYear()} {LEGAL_ENTITY.tradingName}</span>
          <a href={legalUrl("/terms")} className="vx-clamp vx-clamp--tight transition-colors hover:text-text-primary">
            {t("terms")}
          </a>
          <a href={legalUrl("/privacy")} className="vx-clamp vx-clamp--tight transition-colors hover:text-text-primary">
            {t("privacy")}
          </a>
          <a href={legalUrl("/legal/source")} className="vx-clamp vx-clamp--tight transition-colors hover:text-text-primary">
            {t("source")}
          </a>
          {/* Consent was withdrawable from the signed-in account menu and from
              nowhere on the public pages — where the choice is actually made. */}
          <PrivacySettingsButton className="vx-clamp vx-clamp--tight cursor-pointer transition-colors hover:text-text-primary" />
        </div>

        {status ? (
          <a
            href={status}
            target="_blank"
            rel="noreferrer"
            className="vx-clamp vx-clamp--tight inline-flex items-center gap-2"
          >
            <span className="ah-pulse" />
            <span className="font-mono text-ui-2xs tracking-[0.06em] text-text-tertiary transition-colors hover:text-text-primary">
              {t("statusOk")}
            </span>
          </a>
        ) : null}
      </footer>
    </div>
  );
}

/**
 * The card surface that wraps a single auth/onboarding step.
 *
 * There is no card any more — no border, no fill, no shadow. An outlined box parked
 * in the middle of an empty viewport is the one shape this design system does not
 * make anywhere else, and it read as a template rather than as Alethia.
 *
 * What holds the content instead is the clamp: the `[ · ]` mark promoted to a UI
 * device, four hairline corner marks drawn from a single masked border
 * (`.vx-clamp`, packages/brand/src/tokens.css). It is normally a hover state; the
 * `--held` modifier pins it, which is exactly "this is the subject" — the right thing
 * to say about the only object on the page.
 *
 * `--card` is the one modifier. The device is tuned for controls, where a 7px arm is
 * proportionate; across ~400px of card the same arm reads as a scuff rather than a
 * bracket. Only the arm LENGTH grows — `--cl-gap` stays at its default, so the marks sit
 * exactly as close to the content as they do on every button. It has to be a modifier
 * in tokens.css and not a `[--cl-len:20px]` utility here: Tailwind puts that in
 * `@layer utilities`, `.vx-clamp` is unlayered, and unlayered always wins — so the
 * utility applied and computed to 7px anyway.
 *
 * Note the marks are drawn OUTSIDE the box, so nothing between here and `<main>` may
 * clip: no `overflow-hidden` on an ancestor, and the shell's centring wrapper leaves
 * `px-6` of room for them.
 */
export function AuthCard({
  className,
  children,
}: {
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <div
      className={cn(
        "auth-pane-in vx-clamp vx-clamp--held vx-clamp--card px-9 pb-8 pt-9",
        className,
      )}
    >
      {children}
    </div>
  );
}
