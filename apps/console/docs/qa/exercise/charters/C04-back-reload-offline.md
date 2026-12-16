# C4 — Back, reload, offline

**Goal.** Use the browser the way people do: back and forward through every wizard and filter,
reload in the middle of a mutation, lose the network for 30 seconds while saving. The URL and the
server are the only durable state; anything a reload loses that the user was told was saved is a
defect.

**Runs on.** The sandbox **box** (D1: destructive). Reloading mid-mutation and going offline mid-save
leave half-written rows; that is the point, and it must not happen to the production test org.

**Preconditions.** A box environment, Chrome with devtools (network offline toggle), a project with
a design, a list page with at least two facets of data.

## Steps

1. **Wizards.** In `/[org]/~/new`, `/onboarding` and every multi-step dialog, go forward three steps,
   back two, forward one, then browser-back out of the wizard and forward into it.
2. **Filters.** On every list page, set two facets, press back, press forward, reload, copy the URL
   into a new tab.
3. **Reload mid-mutation.** Click save, create, approve, delete; reload within 200 ms. Read the
   result after the reload on the page and in the CLI.
4. **Offline mid-save.** On the canvas and on a settings form: go offline, save, wait 30 s, go online.
5. **Back after delete.** Delete a project, press back.

## Oracle — broken when

- Back or forward lands on a state the URL does not describe (a filter shown that the URL lacks).
- A reload loses input the page said was saved, or keeps input it said was discarded.
- A mutation interrupted by a reload is applied twice, or half-applied with no visible trace.
- Offline save reports success; or after reconnecting, the page never reconciles.
- Back after a delete shows the deleted thing as if it existed and lets it be edited.

## Severity guide

- `sev:1`: a saved edit lost; a mutation applied twice with a cost or a cloud effect.
- `sev:2`: a page that cannot recover without clearing storage; a wrong state shown after reload.
- `sev:3`: input lost before save with no warning; back/forward desynchronised from the URL.
- `sev:4`: a missing "unsaved changes" hint.

## Refs

`surface: route` (`/[org]/~/new`, `/[org]/[project]/architecture`, the list page); `surface: machine`
when a server state went wrong.

**Becomes.** A filter URL round-trip case in layer (a); a reload-mid-mutation case in layer (d).
