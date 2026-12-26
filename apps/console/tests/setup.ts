// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import "@testing-library/jest-dom/vitest";
import { cleanup } from "@testing-library/react";
import { afterEach, vi } from "vitest";
import type { NamespaceKeys, NestedKeyOf } from "next-intl";
import type { Messages } from "@/i18n/messages";

/** A namespace of the console catalogue, as `useTranslations` / `getTranslations` take it. */
type CatalogueNamespace = NamespaceKeys<Messages, NestedKeyOf<Messages>>;

// Unmount + reset the DOM between tests (Vitest globals are off, so RTL's automatic
// afterEach cleanup isn't registered for us).
afterEach(() => cleanup());

// Better Auth (lib/config/auth.ts) and the DB client (lib/config/database.ts)
// validate env at import. Provide test-safe values; no real connection is made
// (postgres-js connects lazily).
const TEST_ENV: Record<string, string> = {
  BETTER_AUTH_SECRET: "test-secret-not-used",
  NEXT_PUBLIC_APP_URL: "http://localhost:3000",
  ALETHIA_DATABASE_URL: "postgres://test:test@localhost:5432/test",
};
Object.assign(process.env, TEST_ENV);

// ── Better Auth 1.7's MCP plugin talks to the database while `auth` is being BUILT ──
//
// The note above ("no real connection is made — postgres-js connects lazily") stopped being true
// in 1.7. `mcp({ resource })` upserts that resource into `oauth_resource`, so simply importing
// `@/lib/auth` now issues a SELECT. In a unit test there is no database behind
// ALETHIA_DATABASE_URL, and the query is a floating promise inside the plugin — so it surfaces as
// an UNHANDLED REJECTION (`connect ECONNREFUSED ... :5432`) that fails the whole run, in tests
// that never meant to touch auth at all and cannot catch it.
//
// Stub the plugin for unit tests. This is the right layer: the DB is already absent by design
// here, and the alternative — teaching production code to behave differently under NODE_ENV —
// would be worse. A test that wants to assert on the real plugin config declares its own
// `vi.mock("@better-auth/mcp", ...)`, which takes precedence over this one (see
// tests/lib/auth/index.test.ts). Integration tests, which DO have a database, use a separate
// config and never load this file.
// The third parameter — `{ resource }`, the audience the route verifies tokens against — is
// DISCARDED here, and that is load-bearing to notice: with only this stub in place, deleting the
// argument in app/api/mcp/route.ts left the whole suite green while remote MCP auth was dead
// (#3511). tests/app/api/mcp-route-audience.test.ts declares its own mock, captures all three
// arguments, and is the only thing standing between that argument and a future refactor.
vi.mock("@better-auth/mcp", () => ({
  mcp: () => ({ id: "mcp" }),
  requireMcpAuth: (_auth: unknown, handler: unknown, _opts?: unknown) => handler,
}));
vi.mock("@better-auth/cimd", () => ({ cimd: () => ({ id: "cimd" }) }));
vi.mock("@better-auth/cimd/node", () => ({ fetchClientMetadataResource: () => undefined }));

// next-runtime-env's env() throws for non-public vars in a browser (jsdom) runtime;
// resolve straight from process.env in tests so server-only config (auth/db) loads.
vi.mock("next-runtime-env", () => ({
  env: (key: string) => process.env[key],
}));

// ── Every test runs in ENGLISH, against the real English catalogue, with no provider to mount ──
//
// next-intl reads its language and messages from a React provider (client components) or from the
// request config `next.config.ts` wires in (server). A unit test has neither: component tests render
// one screen with no root layout above it, and server actions run with no request. So the entry
// points are replaced here, once, by translators built over `EN_MESSAGES` itself:
//   - a component asserts the same English it always rendered, because the English catalogue IS the
//     text that used to be inline;
//   - a missing key, or a message called without one of its arguments, THROWS (`onError`), where
//     the real provider would log and render the key — this is not a stub that echoes keys back.
// Bulgarian is proven by tests/i18n/catalogue-parity.test.ts against the catalogues themselves.
vi.mock("next-intl", async () => {
  const actual = await vi.importActual<typeof import("next-intl")>("next-intl");
  const { EN_MESSAGES } = await import("@/i18n/messages");
  // One translator per namespace, kept, as the real hook keeps it: a component that lists `t` in an
  // effect's dependencies must not see a new function on every render.
  const translators = new Map<string | undefined, unknown>();
  return {
    ...actual,
    useLocale: () => "en",
    useTranslations: (namespace?: CatalogueNamespace) => {
      if (!translators.has(namespace)) {
        translators.set(namespace, actual.createTranslator({ locale: "en", messages: EN_MESSAGES, namespace, onError: (error) => { throw error; } }));
      }
      return translators.get(namespace);
    },
  };
});
vi.mock("next-intl/server", async () => {
  const { createTranslator } = await vi.importActual<typeof import("next-intl")>("next-intl");
  const { EN_MESSAGES } = await import("@/i18n/messages");
  return {
    getLocale: async () => "en",
    getMessages: async () => EN_MESSAGES,
    getTranslations: async (namespace?: CatalogueNamespace) =>
      createTranslator({ locale: "en", messages: EN_MESSAGES, namespace, onError: (error) => { throw error; } }),
    getRequestConfig: <T,>(factory: T) => factory,
  };
});
// ── `notify` reaches a test's sonner mock, while the console migrates (feedback system, #10094) ──
//
// `useActionMutation` raises its toasts through `@repo/ui/notify` now, and about thirty component
// suites still assert those toasts on a mocked sonner `toast` (`toast.success("Project updated.")`).
// Until each suite's screen is migrated in its batch, this forwards the three notify calls onto
// whatever `sonner` resolves to in the running file — the file's own mock when it has one, the real
// (and, with no Toaster mounted, silent) sonner when it does not — in the shapes those suites assert:
// a success as `toast.success(say)`, a problem as `toast.error(say)` — followed by its reference line
// when it has one, as the toast reads — with sonner's `{ action }` only when the problem offers Retry. A suite that tests notify directly mocks `@repo/ui/notify`
// itself, which replaces this. DELETE THIS BLOCK when `pnpm check:feedback` F1 reaches zero: by then
// no screen imports sonner and every suite asserts on notify.
vi.mock("@repo/ui/notify", async () => {
  const actual = await vi.importActual<typeof import("@repo/ui/notify")>("@repo/ui/notify");
  const sonner = await import("sonner");
  return {
    ...actual,
    notify: {
      ...actual.notify,
      done: (say: string) => {
        sonner.toast.success(say);
      },
      undoable: (say: string) => {
        sonner.toast.success(say);
      },
      problem: (say: string, options: { retry?: () => void; reference?: string }) => {
        const text = options.reference ? `${say} Reference: ${options.reference}` : say;
        if (options.retry) sonner.toast.error(text, { action: { label: "Retry", onClick: options.retry } });
        else sonner.toast.error(text);
      },
    },
  };
});

// The language switch refreshes the route through the App Router, which a component test does not
// mount; it renders nothing here, and tests/components/i18n/language-switch.test.tsx unmocks it.
vi.mock("@/components/i18n/language-switch", () => ({ LanguageSwitch: () => null }));

// jsdom lacks a few DOM APIs that Base UI overlays and command lists touch on mount (ResizeObserver, layout
// measurement, pointer capture). Stub them so dialog/command/select-based components render in
// component tests. Purely additive — only fills gaps jsdom doesn't provide.
if (!globalThis.ResizeObserver) {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}
// Element only exists in the jsdom project; node-environment tests skip these DOM stubs.
if (typeof Element !== "undefined") {
  if (!Element.prototype.scrollIntoView) {
    Element.prototype.scrollIntoView = () => {};
  }
  if (!Element.prototype.hasPointerCapture) {
    Element.prototype.hasPointerCapture = () => false;
  }
  if (!Element.prototype.releasePointerCapture) {
    Element.prototype.releasePointerCapture = () => {};
  }
  // jsdom doesn't implement the Web Animations `Element.getAnimations()`. base-ui's ScrollArea
  // (via @repo/ui/scroll-area, and any component that renders it — agent chat panels, dialogs,
  // data-table, widget grid, …) schedules a post-mount `useTimeout(0)` whose callback calls
  // `viewport.getAnimations({ subtree: true })` to recompute the scrollbar thumb once popup
  // animations settle (ScrollAreaViewport.js:259). When that macrotask fires — which happens
  // whenever a test yields to the event loop (`await` / `waitFor` / `userEvent`) while a
  // ScrollArea is mounted — the missing method throws INSIDE the timer, before base-ui's
  // `.catch()`, surfacing as an "Unhandled Error" that flips `pnpm -C apps/console run test` to exit 1
  // even though every test passes (intermittent, because it races the test's unmount/cleanup).
  // Returning [] makes the callback a harmless `Promise.all([]).then(...)`, killing the flake at
  // the root for every ScrollArea-rendering test — no per-test workaround, no error swallowing.
  if (!Element.prototype.getAnimations) {
    Element.prototype.getAnimations = () => [];
  }
  if (!Element.prototype.setPointerCapture) {
    Element.prototype.setPointerCapture = () => {};
  }
}

// jsdom's `focus()` never reads its FocusOptions argument (jsdom@29 has no FocusOptions at all).
// Base UI's focus manager feature-detects `preventScroll` by passing an object whose
// `preventScroll` is a getter and checking whether it was read (verified in @base-ui/react@1.9.0,
// `floating-ui-react/components/FloatingFocusManager.js`). Unread, it concludes restoring focus
// would scroll the page, as on Chrome for Android, and skips returning focus to the trigger after
// an outside press. Desktop browsers do read it. Copying the options with a spread reads every own
// property, the getter included, so jsdom answers the probe as those browsers do. (#6144)
if (typeof HTMLElement !== "undefined") {
  const nativeFocus = HTMLElement.prototype.focus;
  HTMLElement.prototype.focus = function focusReadingOptions(options?: FocusOptions) {
    nativeFocus.call(this, options && { ...options });
  };
}

// jsdom doesn't implement `PointerEvent`. base-ui's overlays (Menu/Popover/Select/Tooltip/…) open on
// pointer interactions (their Floating-UI `useClick`/`useHover` listen for `pointerdown`), so without
// a `PointerEvent` constructor a `userEvent.click`/`fireEvent` never drives them open — the trigger
// stays `aria-expanded="false"` and the popup never mounts, failing any interaction test. Polyfill a
// minimal `PointerEvent` (extends `MouseEvent`) so those gestures reach base-ui. Keyboard already works.
if (
  typeof globalThis !== "undefined" &&
  typeof (globalThis as { PointerEvent?: unknown }).PointerEvent ===
    "undefined" &&
  typeof MouseEvent !== "undefined"
) {
  class PointerEventPolyfill extends MouseEvent {
    public pointerId: number;
    public pointerType: string;
    public width: number;
    public height: number;
    public isPrimary: boolean;
    constructor(type: string, params: PointerEventInit = {}) {
      super(type, params);
      this.pointerId = params.pointerId ?? 1;
      this.pointerType = params.pointerType ?? "mouse";
      this.width = params.width ?? 1;
      this.height = params.height ?? 1;
      this.isPrimary = params.isPrimary ?? true;
    }
  }
  (globalThis as { PointerEvent: unknown }).PointerEvent = PointerEventPolyfill;
}
