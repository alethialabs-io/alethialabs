<!--
SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
SPDX-License-Identifier: AGPL-3.0-only
-->

# The wizard engine

Every multi-step form in the console runs on this engine. A form keeps its step in the URL, its
values in one react-hook-form, and an irreversible step behind an answer from the server.

| File | What it holds |
|---|---|
| `types.ts` | The contract: `WizardDefinition`, `WizardStep`, `StepGate`, `Settlement`, `WizardLocation`, `Wizard`. Types only. |
| `define.ts` | `defineWizard`, which refuses a draft schema that is not an allowlist, and `assertWizardComplete`, which the definitions test runs over every `*.wizard.ts`. |
| `steps.ts` | The engine's decisions as plain functions: the steps shown, where a step request lands, where an issue goes, and what the irreversible gates answer. |
| `draft.ts` | The tab draft: what is kept across a refresh, through the draft schema only. |
| `use-wizard.ts` | `useWizardEngine` (surroundings passed in) and `useWizard` (wired to a console page). |
| `location.ts` | The page around the engine: `useWizardEnvironment` (the App Router and the viewer), `useShallowWizardLocation` (the address bar, with no navigation per step), and the overlay opener. |

A wizard is declared in a `*.wizard.ts` file next to its component. Examples are
`components/org/create-org.wizard.ts` (an overlay with an irreversible payment step) and
`components/auth/sign-in.wizard.ts` (a page for a signed-out person, with no draft).

## Where state lives

This is spec §4.7 (`wizards-and-state.md`). Ask the questions in order. The first yes decides.

| Question | Home | Never |
|---|---|---|
| Did the server say it? | TanStack Query over the read procedures | Copied into `useState` or a store |
| Is it a write? | `useActionMutation` | A raw `await action()` with `e.message` on screen |
| Should a link, a refresh or Back reproduce it? | The URL, through the codec family: filters, wizard and step, open overlay, selection, tab. `push` for intent, `replace` for derived | Field values, secrets |
| Did the user type it into a form? | One `react-hook-form` per form, with a zod schema | A parallel `useState` per field, or a hand-written copy of a rule |
| Must typed values survive a refresh? | The wizard draft (an allowlist) | Ad hoc `sessionStorage` writes |
| Do distant components share UI or document state? | A zustand store. Persist only preferences that are not sensitive | Server data, or a wizard's step |
| Do several flags constrain each other across async steps? | A pure reducer with a state union | Independent booleans |
| None of the above | `useState` | — |

No effect copies props or query data into state. No mount effect writes to the server.

## Irreversible steps

A step that cannot be repeated (a payment, a trial start, an emailed sign-in code) has a gate:
`{ kind: "irreversible", settle }`. Before the engine shows a step, and again on `next()` from such
a step, it asks `settle()` where the step stands. Only that answer moves the wizard past the step;
the URL cannot. A check that throws is "unknown", never "not started".

A done step is a floor: Back never goes past it. Set `revisitable: true` when going back is safe
because the step itself repeats nothing. The step can then be shown again, and its `next()` asks
`settle()` again, so a done answer moves on to where it continues. The sign-in form's email step
works this way: Back from the code field returns to the address, and Continue with the same
address goes to the code field again without sending a second code.

## Signed out

`viewerId: null` means nobody is signed in. The engine then reads and writes no draft, so a
signed-out wizard declares `draft: null`. Pass the environment yourself
(`useWizardEngine(definition, options, { location, viewerId: null })`). `useWizard` reads the
viewer, and a signed-out page has none to read.

## The guard: `pnpm check:wizard-standard`

`scripts/check-wizard-standard.mjs` fails on a component or hook that calls `useForm` and keeps a
step in `useState`. A step kept that way is invisible to the address bar: Back leaves the form, a
refresh starts it over, and a link cannot name a step. CI runs the guard and its `--self-test` in
the `Authz / open-core guards` job.

**It has no allowlist.** Move a multi-step form onto the engine. Do not excuse it.

What it matches, in tracked `.ts` and `.tsx` files under `apps/` and `packages/` (tests excluded):

- a `useState` whose state is named `step`, or has `Step` as a camelCase word (`currentStep`,
  `activeStep`, `stepIndex`);
- a `useState` whose type argument names a type ending in `Step` or `Steps` (`useState<Step>`,
  `useState<WizardStep | null>`);

and only when the same function also calls `useForm` directly.

What it does not match:

- a step under another name (`const [page, setPage] = useState(0)`), or in `useReducer`, a ref or
  a store. The guard reads names and types, not intent;
- a step in one component and the form in another (a parent and a child). The rule is per function;
- `useForm` reached through a hook. That is deliberate: `useWizard` calls `useForm` inside the
  engine, which is the one place a form and a step meet;
- `.js`, `.jsx` and `.mjs` files.

When a new spelling appears in the codebase, add it to the rules in the script, with a self-test case.
