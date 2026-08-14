# S3Finder — a macOS Sequoia-native explorer for S3 and EC2

## Context

`intelgrader-shared-data-bucket` holds **153,063 objects / 44.2 GB**, ~95% JPEG/PNG training images across a dozen dataset prefixes. Inspecting it today means `aws s3 ls` one prefix at a time, with no way to *see* images without downloading them by hand. The user works by visual inspection, so a browsable GUI with thumbnails is the unlock.

**S3Finder** is a **local-first, standalone** application: a FastAPI server on localhost plus a browser UI reproducing macOS Sequoia faithfully enough to pass for a native app.

### Location — deliberately outside this repo

Lives at **`~/Desktop/S3Finder/`**, a sibling of `exam-ocr-pipeline`, with **no imports from, and no dependency on, this project**. Plain folder for now; `git init` when it proves itself. It borrows one *architectural pattern* from [scripts/ocr/review_transcripts_app.py](scripts/ocr/review_transcripts_app.py) (FastAPI + argparse + `uvicorn.run` + `/api/*` + binary passthrough) but copies no code, so it can be published as its own project with zero extraction work.

*(Naming note: "Finder" is Apple's app name. Fine for local/personal use; worth reconsidering before any public release.)*

### Security boundary (non-negotiable)

**Not** a hosted service collecting third-party AWS keys. Binds to loopback only — **no `--host` flag**; bind address hardcoded to `127.0.0.1`. (The reference app exposes `--host`, which would let `0.0.0.0` turn this into exactly the credential-collecting service this plan refuses to build.) Credentials live in an in-process dict with a TTL, are redacted from every log and error path, and die on disconnect or shutdown.

### Measured constraints

| Finding | Consequence |
|---|---|
| Key `user/rfdetr-training-data` lacks `s3:ListAllMyBuckets` **and** `ec2:DescribeInstances` | "Add bucket by name" is first-class; every panel degrades per-permission |
| Widest flat dir = **12,946 objects / 8.92 GB**, mean **722 KB**, max 8.8 MB; 4 dirs >5,000 | Drives the entire image pipeline (Part 2) |
| Single-object GET ≈ 0.65 s incl. CLI startup; HEAD ≈ 0.39 s | Latency is real; server-side pooling required |
| **No interpreter has `fastapi`, `uvicorn`, or `boto3`** | Self-bootstrapping venv |
| Machine is **macOS 15.7.7 Sequoia**, Darwin 24.6.0, Dark mode, accent unset (= blue) | Target Sequoia, dark-first |
| Wallpapers are `.heic` (Chrome can't render); glob matches only ~9; `desktoppicture.db` unreadable | `sips` transcode + custom-image picker |

---

## Part 1 — macOS Sequoia design system

Every value below was **extracted from this machine's AppKit**, not guessed. Nothing Apple-copyrighted is redistributed: fonts render from the OS, icons and glyphs are generated at runtime from the user's own install.

### Color tokens (via `NSColor` under `.aqua` / `.darkAqua`)

| Token | Light | Dark |
|---|---|---|
| `windowBackgroundColor` | `#ECECEC` | `#323232` |
| `controlBackgroundColor` / `textBackgroundColor` | `#FFFFFF` | `#1E1E1E` |
| `underPageBackgroundColor` | `#969696` @ 89.8% | `#282828` |
| `controlAccentColor` | `#007AFF` | `#007AFF` |
| `selectedContentBackgroundColor` | `#0064E1` | `#0059D1` |
| `unemphasizedSelectedContentBackgroundColor` | `#DCDCDC` | `#464646` |
| `selectedTextBackgroundColor` | `#B3D7FF` | `#3F638B` |
| `labelColor` | `#000` @ 84.7% | `#FFF` @ 84.7% |
| `secondaryLabelColor` | `#000` @ 49.8% | `#FFF` @ 54.9% |
| `tertiaryLabelColor` | `#000` @ 25.9% | `#FFF` @ 24.7% |
| `separatorColor` | `#000` @ 9.8% | `#FFF` @ 9.8% |
| `gridColor` | `#E6E6E6` | `#1A1A1A` |

Semantic accents (light/dark): blue `#007AFF`/`#0A84FF`, red `#FF3B30`/`#FF453A`, green `#28CD41`/`#32D74B`, orange `#FF9500`/`#FF9F0A`, yellow `#FFCC00`/`#FFD60A`, gray `#8E8E93`/`#98989D` — used for EC2 state dots.

Emitted as CSS custom properties on `:root`, dark set under both `@media (prefers-color-scheme: dark)` and `:root[data-theme="dark"]` so a manual toggle wins both directions. Dark is default, matching the user's system.

### Typography (via `NSFont`)

`system-ui, -apple-system, "SF Pro Text", "Helvetica Neue"` renders genuine SF Pro from `/System/Library/Fonts/SFNS.ttf`. **Body 13pt**, small 11pt, label 10pt, headline 13pt **bold**, title3 15, title2 17, title1 22, largeTitle 26. Object keys / ETags / byte counts use `ui-monospace, "SF Mono"` (`SFNSMono.ttf`).

### Window metrics (via `NSWindow`)

Titlebar **28pt**. Traffic lights: 12pt circles on a **20pt pitch** (measured frames x = 7, 27, 47), vertically centered. Corner radius 10px. Active red `#FF5F57` / yellow `#FEBC2E` / green `#28C840`; **inactive windows render all three gray** (~`#242424` on dark — confirmed by offscreen render), a strong authenticity cue. Hover reveals ×/−/+ glyphs. Sidebar 180pt resizable; Miller columns 200pt; list rows 24pt (`NSTableViewDefaultSizeMode = 2`).

### Genuine Apple artwork at runtime — `macassets` Swift helper

Instead of hand-drawn SVG approximations, a small Swift helper compiled once via `swiftc` (present via CommandLineTools) generates real artwork, which FastAPI serves and caches:

- **File/folder icons** — `NSWorkspace.shared.icon(for: UTType)` → PNG. Verified for folder, jpeg, png, pdf, json, plainText, generic item, `.app` bundles, volumes, with a retina ladder to 2048×2048.
- **Toolbar/sidebar glyphs** — `NSImage(systemSymbolName:)` → PNG. Verified **15/15** resolve (`sidebar.left`, `chevron.right`, `magnifyingglass`, `square.grid.2x2`, `list.bullet`, `trash`, `arrow.clockwise`, `gearshape`, `server.rack`, `photo`, `doc.text`, `folder`, …) at 300–700 B each.

Routes `GET /api/icon?uti=…&size=…` and `GET /api/symbol?name=…&size=…`. Falls back to a small bundled SVG set if `swiftc` is unavailable.

### Desktop chrome (full simulation)

- **Wallpaper** — `/api/wallpapers` lists `/System/Library/Desktop Pictures/*.heic`; `/api/wallpaper/{name}` transcodes via `sips -s format jpeg` and caches. Since that glob matches only ~9 files and the current-wallpaper DB was unreadable, **also ship a picker for any local image**.
- **Menu bar** — 24pt blurred bar:  / **Finder** / File / Edit / View / Go / Window / Help; right side live clock (`Wed 13 Aug 11:04`) + status glyphs. Menus use Sequoia styling: 5px radius, vibrancy, `#0059D1` highlight.
- **Dock** — translucent rounded container, real `.app` icons via `macassets`, cursor-proximity magnification, running-dot indicators.
- **Finder window** — draggable, edge-resizable, working traffic lights (close hides, minimize animates to Dock, zoom maximizes).

---

## Part 2 — The image pipeline (the hard part)

**Governing fact: a 722 KB baseline JPEG cannot be thumbnailed without downloading all 722 KB.** There is no server-side trick that avoids the egress. A full cold scan of the widest directory is **8.92 GB / 12,946 GETs** — 12–20 min on a good link, ~$0.80 egress from ap-south-1.

**Therefore: never bulk-warm. Fetch strictly what enters the viewport.** A user browsing 12,946 images realistically views a few hundred — turning an 8.92 GB problem into ~150 MB, cached permanently after first view.

| # | Challenge | Mitigation |
|---|---|---|
| 1 | Cold-fetch egress dominates (722 KB avg, unavoidable) | Viewport-driven fetching only; ETag disk cache makes it one-time; visible cumulative-MB counter so cost is never a surprise |
| 2 | Browser caps 6 connections/origin (HTTP/1.1) | Decouple: browser→localhost is cheap; the **server** holds a pooled boto3 client with a **16–32 worker** thread pool doing S3 fetches. Server concurrency ≠ browser concurrency |
| 3 | Scroll-fling thundering herd | `AbortController` cancels tiles leaving viewport; **priority queue** ordered by distance from viewport centre; ~120 ms settle debounce before enqueueing |
| 4 | DOM death at 12,946 `<img>` | Windowed virtualization (visible + ~2 rows overscan); fixed-size tiles to avoid layout thrash; `content-visibility: auto` + `contain-intrinsic-size`; null `src` on recycled tiles to release bitmaps |
| 5 | Decode CPU | `img.draft('RGB',(256,256))` **before** `load()` — DCT-domain scaling at 1/2, 1/4, 1/8, ~4–8× faster and far less RAM. Decode in a thread pool, never on the event loop |
| 6 | Listing latency (13 sequential `list_objects_v2`) | Paint page 1 immediately; page the rest in background; never block first paint on full enumeration |
| 7 | Cache growth (~150k × 15 KB ≈ 2.2 GB) | Size-capped LRU eviction, default 2 GB, configurable, usage shown in the status bar |
| 8 | Main-thread paint jank | `decoding="async"` + `loading="lazy"`; fade-in on decode to avoid pop-in |

---

## Part 3 — Structure and backend

```
~/Desktop/S3Finder/
├── README.md
├── requirements.txt        # fastapi uvicorn boto3 pillow jinja2
├── run.sh                  # bootstrap venv + launch
└── s3finder/
    ├── __main__.py         # argparse (--port 8420 only); uvicorn.run(host="127.0.0.1")
    ├── app.py              # routes
    ├── aws.py              # pooled boto3; S3 + EC2 ops; request/byte counters
    ├── creds.py            # in-memory session store, TTL, redact()
    ├── thumbs.py           # draft-decode + ETag LRU disk cache
    ├── wallpaper.py        # sips HEIC->JPEG + cache
    ├── macassets.swift     # icon + SF Symbol generator (compiled once)
    ├── static/{app.css, app.js}
    └── templates/index.html
```

**Port 8420.** Caches under `~/Library/Caches/s3finder/`.

**Bootstrap** (nothing runs today — no interpreter has the stack):
```bash
uv venv .venv --python 3.14 && uv pip install --python .venv -r requirements.txt
```
Verified: this set resolves on Python 3.14 to 21 packages, all wheels (`fastapi 0.141.1`, `boto3 1.43.70`, `pillow 12.3.0`, `starlette 1.6.0`).

**`creds.py`** — `POST /api/session` takes key / secret / optional STS token / region, validates via `sts:GetCallerIdentity`, stores in a module-level dict keyed by a random token in an httpOnly cookie. `DELETE /api/session` drops it. `redact()` scrubs key material from every exception — **including the access key ID and account ARN**, not just the secret; the AWS CLI printed the full ARN unprompted in this session and botocore embeds identity in `AccessDenied`. Presented as a Sequoia sheet sliding from the titlebar.

**`aws.py`** — `list_objects_v2` with `Delimiter='/'`, `MaxKeys=1000`, one folder level per call; never recursive-list to render a directory. For 12,946 objects: `ContinuationToken` load-more with the footer showing `showing 1,000 of ≥12,946` so truncation is visible. All errors normalized to `{error:"permission", action:"s3:ListAllMyBuckets"}`, rendered as a Finder empty state naming the missing IAM action. Counters at `/api/stats`. Object bytes stream via `StreamingResponse` — never presigned URLs, so credentials never reach the browser.

**EC2** — `describe_instances` + `describe_instance_status`, region switcher, start/stop/reboot behind confirm, plus `get_console_output`, `describe_volumes`, `describe_security_groups`. Finder list view with system-colored state dots.

---

## Verification

1. Bootstrap and launch; confirm `http://127.0.0.1:8420`. Confirm no `--host` flag and nothing on a non-loopback interface (`lsof -iTCP -sTCP:LISTEN -P | grep 8420`).
2. Connect with the provided key; `sts:GetCallerIdentity` → `user/rfdetr-training-data`.
3. Bucket empty-state names `s3:ListAllMyBuckets`; add `intelgrader-shared-data-bucket` by name and navigate.
4. **Scale test** — open `…/diabolikv3-atomic-clean-20260723/files/dataset_rfdetr_768/train/` (12,946 objects / 8.92 GB). Confirm page 1 paints fast with `of ≥12,946` shown; fling-scroll and confirm DOM node count stays bounded, in-flight requests stay ≤ pool size, and aborted tiles actually cancel.
5. **Cache test** — record `/api/stats`, reopen the same prefix, confirm the object-GET counter does **not** increment. Confirm LRU eviction at the 2 GB cap.
6. Preview `manifest.json` (4.8 MB) and a `datasets/cbse-pdfs/` PDF; download an object and `shasum`-compare against `aws s3 cp`.
7. EC2 empty-state names `ec2:DescribeInstances`; retest with the EC2-capable key including console output, volumes, security groups.
8. **Leak test** — `--log-level debug` tee'd to file, then deliberately drive error paths (bad bucket, wrong region, malformed key, expired STS). Grep log and all response bodies for the secret **and** the access key ID — zero hits. `DELETE /api/session` clears state; later calls 401.
9. **Fidelity check** — screenshot beside a real Finder window in Dark mode: titlebar height, traffic-light pitch, inactive-gray behaviour, sidebar vibrancy, selection blue, 13pt text. Repeat in Light.

---

## Out of scope

S3 write operations (upload / delete / rename / multipart) were not selected — destructive ops deliberately excluded.

## Unrelated issue worth flagging separately

`exam-ocr-pipeline` has `.pem` private keys at its repo root (`detector-key-pair.pem`, `diagram-detector-key-pair.pem`, `l40-2.pem`) and a `.env` with `OPENROUTER_API_KEY`, `RUNPOD_API_KEY`, `GEMINI_API_KEY`. Worth confirming these are gitignored and absent from history — separate task.
