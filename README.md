# Fast Time Logger — Azure DevOps Extension

An Azure DevOps work-item-tab extension for tracking time: start/stop/pause/resume
timer, manual entry, edit/delete logs, offline-first with background sync.
Built specifically to fix the "slow to load" problem common in marketplace
time-tracking extensions.

## Why this is fast

Most slow ADO extensions block their first render on an SDK handshake and an
API call before showing anything. This one does the opposite:

1. **First paint is local-only.** `index.html` inlines all CSS (no extra
   stylesheet request) and ships a static skeleton, so something renders the
   instant the iframe's HTML parses — before any JavaScript even runs.
2. **The interactive UI mounts from `localStorage` synchronously.** Timer
   state and log history are read with plain synchronous calls — no
   `await`, no network — so the timer is ticking and buttons are clickable
   within a few milliseconds of `main.js` executing.
3. **The Azure DevOps SDK loads lazily, in the background, via a separate
   chunk.** `connectToAdoInBackground()` runs *after* the UI is already
   live. If the SDK handshake is slow, the user never notices — they're
   already using the timer.
4. **Writes are batched, not continuous.** We never write to the work item
   field on every tick. A single field update (read current value, add,
   save) happens only when a log entry is finalized.

Verified bundle sizes from an actual production build (`npm run build`):

| Chunk | Raw | Gzip | When it loads |
|---|---|---|---|
| `index.html` (incl. inlined CSS) | 7.3 KB | 2.4 KB | Immediately |
| App entry (`store`, `timer`, `render`, `main`) | 13.9 KB | 4.7 KB | Immediately |
| **Total before any ADO contact** | **~21 KB** | **~7 KB** | — |
| ADO SDK + WorkItemTracking + glue | ~24 KB | ~8.5 KB | Lazily, in background |

That's roughly 10x under a 200KB budget for the part that gates first paint,
and there is no React/Angular/Vue runtime at all — just vanilla ES modules.

## Project structure

```
azuredevops-timelogger/
├── vss-extension.json       # Extension manifest (work-item-form-tab contribution)
├── package.json
├── vite.config.js           # Build config — code-splits the ADO SDK out of the critical path
├── index.html               # Entry HTML: inlined critical CSS + static skeleton
├── img/
│   └── extension-icon.png
├── src/
│   ├── main.js               # App bootstrap: instant local render, then background ADO connect
│   └── lib/
│       ├── store.js          # localStorage-backed timer state + log CRUD
│       ├── timer.js          # Drift-corrected timer engine, idle detection, formatting
│       ├── ado.js             # Azure DevOps SDK wrapper (lazy-loaded only)
│       ├── sync.js            # Background sync manager (online/offline, backoff retry)
│       └── render.js          # Small framework-free DOM helpers
└── dist/                     # Build output (generated, not committed)
```

## Setup

```bash
npm install
```

## Local development

```bash
npm run dev
```

This serves the UI standalone in a normal browser tab (not inside ADO). The
app detects it isn't framed by the ADO host (`isInsideAdoHost()` returns
false) and stays in local-only mode — the timer, manual logging, edit/delete,
and localStorage persistence all work fully without any Azure DevOps
connection, which makes UI iteration fast without needing to redeploy into a
real ADO org for every change.

## Production build

```bash
npm run build
```

Output goes to `dist/`. Confirm the chunk split is intact (this is what keeps
first paint small):

```bash
npm run build
# Expect something like:
#   dist/index.html                7 KB
#   dist/assets/index-XXXX.js     14 KB   <- entry, loads immediately
#   dist/assets/ado-XXXX.js        1 KB   <- lazy
#   dist/assets/SDK.min-XXXX.js    9 KB   <- lazy
#   dist/assets/index-XXXX.js     14 KB   <- lazy (WorkItemTracking API)
```

If you ever see only one big `dist/assets/*.js` file, something reintroduced
a static import of `ado.js` elsewhere in the app and broke the lazy split —
check for that before shipping.

## Configuring the work item field

By default the extension writes accumulated minutes to `Custom.TimeSpent` and
stores operation-dedupe ids in `Custom.TimeLoggerLedger`.
To use different fields, edit the constants in `src/lib/ado.js`:

```js
const TIME_FIELD = 'Custom.TimeSpent'; // change to your field's reference name
const SYNC_LEDGER_FIELD = 'Custom.TimeLoggerLedger'; // text field for op ids
```

`TIME_FIELD` should be a **numeric field**. `SYNC_LEDGER_FIELD` should be a
**plain text / large text field**. If the fields don't exist yet, create them
first in
**Project Settings → Process → Work Item Types** (or via `witadmin` /
the REST API for inherited processes).

### Why the extra ledger field exists

The extension now syncs using an operation outbox with idempotency keys.
Each add/edit/delete produces an operation id. During sync, the extension:

1. Checks if the operation id already exists in `SYNC_LEDGER_FIELD`.
2. If it exists, the operation is treated as already applied (no double add).
3. If it doesn't, the delta is applied to `TIME_FIELD` and the operation id
   is appended to the ledger in the same save cycle.

This guarantees retry-safe sync and correct edit/delete compensation while
keeping the same instant local-first UX.

## Packaging with tfx-cli

`tfx-cli` is already listed as a dev dependency, so `npx tfx` works without a
global install. Before your first package, edit `vss-extension.json`:

- Set `"publisher"` to your actual Marketplace publisher ID (create one at
  https://marketplace.visualstudio.com/manage if you don't have one yet).
- Optionally change `"id"` if `fast-time-logger` is taken under your publisher.

Then:

```bash
npm run build
npx tfx extension create --manifest-globs vss-extension.json
```

This produces a `.vsix` file in the project root
(e.g. `your-publisher-id.fast-time-logger-1.0.0.vsix`).

For a private/unlisted build while testing (recommended before your first
public release), use the dev script which forces `public: false`:

```bash
npm run package:dev
```

## Installing the extension into Azure DevOps

### Option A — Publish to Marketplace (private/unlisted), then install

1. Go to https://marketplace.visualstudio.com/manage/publishers/<your-publisher-id>
2. Click **New extension → Azure DevOps**, upload the `.vsix`.
3. Once uploaded, click **Share** on the extension and add your ADO
   organization, OR if `public: false` and unshared, share it explicitly to
   your org from the publisher management page.
4. In your Azure DevOps organization: **Organization Settings → Extensions →
   Browse Marketplace**, find it, and install.

### Option B — Local sideload for testing (no Marketplace upload)

Azure DevOps Services doesn't support direct `.vsix` sideloading the way
some other IDEs do — it still has to go through the Marketplace publish
flow, but you can keep it completely private:

1. Set `"public": false` in `vss-extension.json` (already the default in
   this repo).
2. Run `npx tfx extension publish --manifest-globs vss-extension.json
   --share-with <your-org-name>` — this both publishes (privately) and
   shares to your org in one step, using credentials from
   `tfx login` (run that first if you haven't authenticated).
3. Install it from **Organization Settings → Extensions → Browse
   Marketplace** in your org — it'll show up under the organization's
   private extensions.

### Verifying the tab shows up

Open any work item of a type your process supports, and look for a new
**Time Logger** tab alongside Details/Discussion/History. If it doesn't
appear, double check the `targets` array in the manifest contribution
matches `ms.vss-work-web.work-item-form` and that the extension was shared
to the correct organization.

## Offline behavior

- All timer state and log entries live in `localStorage`, scoped per work
  item ID, so they survive page reloads and work with no network at all.
- `SyncManager` (`src/lib/sync.js`) listens for the browser's `online` event
  and flushes any unsynced logs immediately when connectivity returns; it
  also polls every 30s as a backstop, with exponential backoff (capped at
  60s) if a sync attempt fails.
- Each log entry tracks its own `synced` boolean, shown in the UI as a
  colored left-border (amber = pending, green = synced) so you always know
  what's actually landed on the work item versus what's still local-only.

## Bonus features included

- **Idle detection** — if the timer runs for 10 minutes with no mouse,
  keyboard, touch, or wheel activity inside the tab, it auto-pauses and
  shows a toast. (`IDLE_THRESHOLD_MS` in `src/lib/timer.js`.)
- **Auto-round** — optional toggle that rounds logged time up to the
  nearest 15 minutes, the most common timesheet/billing convention.
  (`roundMinutes()` in `src/lib/timer.js`.)
- **Weekly total** — a lightweight "X logged in the last 7 days" summary
  computed entirely from local log data, no extra API calls.

## Known limitations / things to harden before a public Marketplace release

- The manual "edit minutes" flow uses `window.prompt()` to keep bundle size
  minimal. A proper inline edit row would be a reasonable v1.1 polish item.
- `Custom.TimeSpent` is treated as "total accumulated minutes" — there's no
  per-entry field-level history on the work item itself, only in this
  extension's local log list. If you need server-side audit history per
  entry, you'd extend `ado.js` to also write to a custom REST backend or to
  work item comments/attachments.
- Multi-device sync isn't included — `localStorage` is per-browser-profile,
  so the same person logging time from two machines won't see each other's
  *local* (unsynced) entries, only what's already landed on the work item
  field. This is consistent with "instant offline-first," but worth knowing.
