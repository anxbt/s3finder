# S3Finder — Frontend Specification

**Status:** draft 1 · **Target:** Electron renderer process (Chromium) on macOS, Windows, Ubuntu/Debian
**Companion:** [backend-spec.md](backend-spec.md) — the `DataClient` interface below is defined there authoritatively.

---

## 1. Purpose and boundaries

The frontend is a **pure renderer**. It holds no credentials, opens no sockets, and knows nothing about AWS. Everything it needs arrives through a single interface, `DataClient` (§7).

That constraint is what lets the frontend be built and tested today against `MockClient` while the backend is still being designed. When `IpcClient` replaces `MockClient`, no component changes.

```
┌─ renderer (this spec) ───────────────┐   ┌─ main process (backend-spec) ─┐
│  UI components                       │   │  S3, SQLite, thumbnail cache  │
│      ↓                               │   │                               │
│  DataClient  ←── interface ──────────┼───┼──→  IPC handlers              │
│   ├ MockClient  (today, dummy data)  │   │                               │
│   └ IpcClient   (later, real)        │   │                               │
└──────────────────────────────────────┘   └───────────────────────────────┘
```

**The renderer never receives AWS credentials.** Not even redacted. They exist only in the main process.

---

## 2. Design tokens

All visual constants live in `src/tokens.css` as CSS custom properties. **No component may hardcode a colour, font size, or metric.** This is what keeps the design decision (macOS skin / platform-adaptive / neutral) reversible without touching component code.

Values below were extracted from macOS 15.7.7 AppKit. Components consume **semantic** names only.

### Colour — semantic layer

| Token | Light | Dark |
|---|---|---|
| `--bg-window` | `#ECECEC` | `#323232` |
| `--bg-content` | `#FFFFFF` | `#1E1E1E` |
| `--bg-under-page` | `#969696` @ 89.8% | `#282828` |
| `--accent` | `#007AFF` | `#007AFF` |
| `--bg-selected` | `#0064E1` | `#0059D1` |
| `--bg-selected-unfocused` | `#DCDCDC` | `#464646` |
| `--bg-selected-text` | `#B3D7FF` | `#3F638B` |
| `--label` | `#000` @ 84.7% | `#FFF` @ 84.7% |
| `--label-secondary` | `#000` @ 49.8% | `#FFF` @ 54.9% |
| `--label-tertiary` | `#000` @ 25.9% | `#FFF` @ 24.7% |
| `--separator` | `#000` @ 9.8% | `#FFF` @ 9.8% |
| `--grid` | `#E6E6E6` | `#1A1A1A` |

Status accents (light/dark), used for EC2 state dots: blue `#007AFF`/`#0A84FF` · red `#FF3B30`/`#FF453A` · green `#28CD41`/`#32D74B` · orange `#FF9500`/`#FF9F0A` · yellow `#FFCC00`/`#FFD60A` · gray `#8E8E93`/`#98989D`.

**Theme resolution** — three states, and all three must be handled:

```css
:root { /* complete light palette — every token defined here */ }
@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) { /* dark overrides */ } }
:root[data-theme="dark"] { /* dark overrides again, so a manual toggle wins */ }
```

Dark is the effective default, matching the target machine. **No token may have its only definition inside a media query** — that breaks the manual toggle.

### Typography

`--font-ui: system-ui, -apple-system, "SF Pro Text", "Inter", "Segoe UI Variable", "Helvetica Neue", sans-serif`
`--font-mono: ui-monospace, "SF Mono", "Cascadia Mono", "DejaVu Sans Mono", monospace`

Sizes: body **13px**, small 11, label 10, headline 13 bold, title3 15, title2 17, title1 22, largeTitle 26.

Monospace is mandatory for object keys, ETags, byte counts, and instance IDs.

> **Cross-platform note:** SF Pro is **not redistributable**. On macOS `system-ui` resolves to it for free. On Windows and Linux the stack falls through to Segoe UI Variable / Inter. If a bundled font is wanted for consistency, Inter is the intended substitute — part of the open design decision, and it blocks nothing here.

### Metrics

| Token | Value |
|---|---|
| `--titlebar-h` | 28px |
| `--traffic-size` / `--traffic-pitch` | 12px / 20px |
| `--window-radius` | 10px |
| `--sidebar-w` | 180px (resizable) |
| `--column-w` | 200px (Miller columns) |
| `--row-h` | 24px (list rows) |
| `--tile-w` / `--tile-h` | 140px / 164px (grid tile incl. label) |
| `--statusbar-h` | 24px |

Traffic lights: 12px circles on a 20px pitch (measured frames at x = 7, 27, 47), vertically centred. Active `#FF5F57` / `#FEBC2E` / `#28C840`; **inactive windows render all three gray** (~`#242424` on dark) — a strong authenticity cue. Hover reveals ×/−/+ glyphs.

---

## 3. Layout

```
┌──────────────────────────────────────────────────────────────┐
│ ● ● ●   ‹ ›   dataset_rfdetr_768 › train      ⊞ ☰   search   │ titlebar + toolbar
├────────────┬─────────────────────────────────────────────────┤
│ FAVORITES  │                                                 │
│  Recents   │   ┌────┐ ┌────┐ ┌────┐ ┌────┐ ┌────┐            │
│            │   │    │ │    │ │    │ │    │ │    │            │ virtualized
│ BUCKETS    │   └────┘ └────┘ └────┘ └────┘ └────┘            │ content area
│  intel…    │   ┌────┐ ┌────┐ ┌────┐ ┌────┐ ┌────┐            │
│            │   │    │ │    │ │    │ │    │ │    │            │
│ COMPUTE    │   └────┘ └────┘ └────┘ └────┘ └────┘            │
│  EC2       │                                                 │
├────────────┴─────────────────────────────────────────────────┤
│ 12,946 items · 8.92 GB          cache 412 MB · 38 MB fetched │ status bar
└──────────────────────────────────────────────────────────────┘
```

### Component inventory

| Component | Responsibility | Must not |
|---|---|---|
| `WindowChrome` | Titlebar, traffic lights, active/inactive state, drag region | know about data |
| `Sidebar` | Favorites / Buckets / Compute sections, selection, resize | fetch anything |
| `Toolbar` | Back/forward, breadcrumb path, view switcher, search field | hold navigation state |
| `ContentView` | Switches between `GridView` and `ListView` | render tiles itself |
| `GridView` | **Virtualized** thumbnail grid (§4) | ever render all items |
| `ListView` | **Virtualized** 24px rows: name, size, modified, kind | ever render all items |
| `StatusBar` | Item count, total size, cache usage, bytes fetched this session | compute totals itself |
| `EmptyState` | Permission / empty / error states (§6) | show raw error text |
| `Sheet` | Modal add-flows: connection, bucket, EC2 region | retain credential values |
| `Inspector` | Preview pane for a selected object | fetch full objects eagerly |

### Add flows

Each sidebar section header carries a `+` on hover. Three distinct things can be added:

| Sheet | Fields | Notes |
|---|---|---|
| **Connect to AWS** | name · access key ID · secret · session token (optional) · default region | Verified by `sts:GetCallerIdentity` before saving |
| **Add bucket** | bucket name · region (default *detect automatically*) · connection | By name, because `s3:ListAllMyBuckets` is denied — this is the only path, not a fallback |
| **Add EC2 region** | region · connection | Instances are *discovered*, never added by hand |

The sheet collects credentials and hands them straight to IPC; it keeps no copy. Password fields carry `autocomplete="off"`, nothing touches `localStorage`, and **what comes back is masked** — `AKIA••••••••••••DFGH`, no secret, no session token. Field-level errors (`kind: 'invalid'` with a `field`) highlight the offending input rather than showing a general failure.

State lives in one `AppState` store; components read from it and emit intents. No component talks to another directly.

---

## 4. Virtualization contract *(non-negotiable)*

The grid must stay bounded at **692,000 items**. Measured basis: a decoded 256px thumbnail costs **0.14 MB**; a decoded full-size 900×1600 image costs **5.49 MB** — 39× more.

| Rule | Value |
|---|---|
| Tile size | Fixed, from `--tile-w`/`--tile-h`. Never content-derived — variable tiles cause layout thrash |
| Rendered range | Visible rows **+ 2 rows overscan** each direction |
| DOM node ceiling | `cols × (visibleRows + 4)` — typically < 200 nodes regardless of item count |
| Recycle | Reuse tile nodes; never create per-item nodes |
| On recycle | **`URL.revokeObjectURL(oldSrc)` then `img.removeAttribute('src')`** — in that order |
| Bitmap budget | Soft cap **256 MB** of decoded thumbnails (≈1,800 tiles). Evict furthest-from-viewport first |
| Scroll container | `overflow-y: auto` on the content area only. The window body never scrolls |

**Forbidden:** `loading="lazy"`. It is browser-managed and therefore **not cancellable** — it cannot coexist with the abort behaviour in §5. Any tile image must be produced by an explicit fetch the renderer owns.

Also apply `content-visibility: auto` with `contain-intrinsic-size` on tiles as a cheap second line of defence, and `decoding="async"` to keep decode off the main thread.

### Failure signature to watch for

If renderer memory grows roughly **5.49 MB per image scrolled past**, then full-size objects are reaching `<img>` and/or object URLs are not being revoked. At 0.14 MB per image, the contract is holding.

---

## 5. Fetch contract

Bandwidth is the binding constraint — measured **2.4 MB/s** to ap-south-1, flat from 8 to 32 workers. Every byte spent on an off-screen tile directly delays an on-screen one, so scheduling is not an optimization here, it is the design.

### The scheduler

```
enqueue(key, priority) → Promise<Blob>
```

| Rule | Behaviour |
|---|---|
| Priority | Ordered by **distance from viewport centre**, recomputed on scroll |
| Foreground preemption | A user action (preview click, download) enters a **foreground tier** that pauses background thumbnail work until it completes |
| Cancellation | Tiles leaving the viewport are aborted via `AbortController` |
| Settle debounce | ~120 ms after scroll stops before enqueueing, so a fling does not queue every row it passes |
| Single-flight | Concurrent requests for the same key **coalesce into one**; a duplicate GET steals directly from the ceiling |
| Concurrency | Supplied by the backend, not chosen here (`getConfig().maxConcurrent`) |
| Retry | Transient failures retry with backoff; permanent failures render a broken-tile state and are **tombstoned**, never retried on scroll-by |

The renderer requests *thumbnails*, never full objects, except for an explicit preview or download.

---

## 6. States

Every panel degrades independently, per permission. A missing IAM action is a **first-class UI state**, not an error toast.

| State | Rendering |
|---|---|
| `loading` | Skeleton tiles at correct dimensions — never a spinner over empty space |
| `empty` | "No items" centred, secondary label colour |
| `permission` | Names the exact missing action: *"Listing buckets requires `s3:ListAllMyBuckets`. You can still add a bucket by name."* |
| `error` | Human sentence + a Retry affordance. Never raw SDK text |
| `truncated` | Status bar shows `≥1,000` until the background index completes, then the exact count |
| `offline` | Cached content stays browsable; uncached tiles show a distinct "not cached" glyph |

The `permission` state is why the backend must return a structured error taxonomy (`{ kind: 'permission', action: 's3:ListAllMyBuckets' }`) rather than strings.

---

## 7. The `DataClient` interface

The single boundary between renderer and backend. **`MockClient` and `IpcClient` implement this identically.** Defined authoritatively in [backend-spec.md](backend-spec.md) §3.

```js
/**
 * @typedef {Object} Entry
 * @property {'folder'|'object'} type
 * @property {string} key          full S3 key (or prefix for folders)
 * @property {string} name         display name, last path segment
 * @property {number} size         bytes (0 for folders)
 * @property {string} etag         stable identity — thumbnail cache key
 * @property {string} modified     ISO 8601, e.g. "2026-08-12T17:16:50Z"
 * @property {string} kind         'jpeg' | 'png' | 'json' | 'pdf' | 'folder' | ...
 */

/**
 * @typedef {Object} Page
 * @property {Entry[]} entries
 * @property {number}  total       exact count from the index
 * @property {boolean} indexing    true while background enumeration is still running
 * @property {number}  totalBytes
 */

interface DataClient {
  listBuckets():                              Promise<Bucket[]>
  listDirectory(bucket, prefix, opts):        Promise<Page>   // opts: {offset, limit, sort, search}
  getThumbnail(bucket, key, etag, {signal}):  Promise<Blob>
  getObject(bucket, key, {signal, range}):    Promise<Blob>
  getStats():                                 Promise<Stats>  // cache bytes, fetched bytes, counts
  getConfig():                                Promise<Config> // maxConcurrent, tile size hints
  listInstances(region):                      Promise<Instance[]>
}
```

Every method rejects with a structured error: `{ kind: 'permission'|'network'|'notfound'|'aborted', action?, message }`.

**Sorting and searching are parameters of `listDirectory`, not client-side operations.** The renderer never holds the full key list — 692,000 keys would be ~138 MB of JS heap. The index answers these in under a millisecond.

---

## 8. Dummy data (`MockClient`)

Mirrors the **measured shape of the real bucket**, so the UI is exercised honestly rather than against a flattering fixture.

| Property | Value |
|---|---|
| Prefix tree | Real: `code/`, `datasets/`, `models/`, `shared/` and the real nested archive paths |
| Scale-test directory | **12,946 entries** at `.../diabolikv3-atomic-clean-20260723/files/dataset_rfdetr_768/train/` |
| Mean object size | 722 KB, max ~1.2 MB |
| Image aspect | 900×1600 portrait, matching the real dataset |
| Filenames | Real patterns: `diabolik_d1_sam3__all_001151.jpg`, `mistral_reviewed__<hash>__dup-01.jpg` |
| Thumbnails | Generated **locally on canvas**, deterministic per key. No network, no AWS, no credentials |
| Simulated latency | ~250 ms per thumbnail at limited concurrency, approximating the measured 2.4 MB/s ceiling |
| Abort | `AbortSignal` is honoured — aborted fetches reject with `{kind:'aborted'}` |

Simulating latency and concurrency is deliberate: a mock that returns instantly would let a broken scheduler look correct.

The mock also exposes fault injection for §6: a prefix that returns `permission`, one that returns `error`, and one that is empty.

---

## 9. Files

```
renderer/
├── index.html
└── src/
    ├── tokens.css        §2 — the only place constants live
    ├── app.css           layout and components
    ├── main.js           wiring, navigation, dev hook
    ├── data/
    │   └── client.js     DataClient + Scheduler (§5) + DirectoryModel (§7)
    └── ui/
        ├── sidebar.js    Sidebar
        ├── toolbar.js    Toolbar — sort/search dispatch
        ├── grid.js       GridView — virtualization (§4)
        └── statusbar.js  StatusBar
```

**ES modules, served over a custom `app://` scheme** registered in `main/index.js`. Chromium blocks module scripts from `file://` (opaque origin), which would otherwise have forced classic scripts and a global namespace; a real scheme also makes the CSP meaningful. Run with `npm start`.

### Where the mock lives — and why it is not here

`MockClient` was **not** built in the renderer. The mock data source sits in the **main process** (`main/mock/`), behind the real IPC handlers in `main/ipc.js`. Consequences:

- The renderer only ever sees `window.s3finder`, so it cannot tell mock from real.
- The process boundary is exercised from day one — structured-clone serialization, the `{ok, error}` envelope, and cancellation over a separate channel.
- Thumbnails arrive as real PNG bytes (`Uint8Array` → `Blob` → object URL), so the revocation contract in §4 is genuinely under test. A renderer-side canvas mock would have bypassed it.
- Wiring real S3 is a change to `main/ipc.js` alone. **No renderer file moves.**

The mock also simulates the measured transfer characteristics — 2.4 MB/s, 332 ms per listing page, and an ETag-keyed cache — because a mock that returns instantly would let a broken scheduler look correct.

---

## 10. Acceptance criteria

Criteria 2–5 are automated: `npm start -- --selftest` drives the 12,946-item directory, samples the counters at five scroll positions, prints a table and exits. Asserting bounded DOM growth is worthless; measuring it is not.

| # | Criterion | Status |
|---|---|---|
| 1 | Window renders in dark mode; real macOS traffic lights, correct titlebar height | manual |
| 2 | 12,946-item directory paints immediately; status bar shows the exact count | **PASS** — 12,946 shown |
| 3 | DOM tile count stays bounded (< 200) while scrolling | **PASS** — peak **66** |
| 4 | In-flight requests never exceed `maxConcurrent` | **PASS** — peak **8 of 8** |
| 5 | Model holds only nearby pages, not the whole listing | **PASS** — **5 of 65** pages; heap 5 MB |
| 6 | Light/dark toggle drives every surface, including manual `data-theme` | manual |
| 7 | Fault prefixes render `permission` / `error` states naming the IAM action | manual — `shared/`, `code/`, `models/` |
| 8 | Window resize reflows tiles; the body never scrolls horizontally | manual |

Criterion 5 is the one that matters most at 200 GB: holding 5 pages of 200 instead of 692,000 keys is the difference between a few hundred KB and ~138 MB of JS heap.

---

## 11. Open questions

1. **Design premise** — macOS skin everywhere, platform-adaptive chrome, or a neutral cross-platform design. Tokens are isolated so this stays cheap, but it must be settled before visual polish.
2. **Miller columns vs single directory view** — the original plan specifies 200px Miller columns. Grid + breadcrumb may serve image browsing better. Not yet decided.
3. **Icon source** — `NSWorkspace` icons are macOS-only. A bundled SVG set is needed for Windows/Linux regardless of (1).
4. **Inspector scope** — how much preview capability (PDF, JSON, large text) belongs in v1.
