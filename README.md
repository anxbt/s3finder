<p align="center">
  <img src="assets/branding/s3finder-readme-banner.png" alt="S3Finder — A native desktop explorer for Amazon S3" width="100%">
</p>

# S3Finder

[![CI](https://github.com/anxbt/s3finder/actions/workflows/ci.yml/badge.svg)](https://github.com/anxbt/s3finder/actions/workflows/ci.yml)

A desktop explorer for large S3 buckets of training images. Electron + Node, cross-platform (macOS · Windows · Ubuntu/Debian).

**Connected to real AWS.** Sample data exists only behind an explicit `--mock` flag — with no connection the app shows a prompt, never invented folders.

## Screenshots

<p align="center">
  <img src="assets/screenshots/s3finder-bucket-grid.jpg" alt="S3Finder browsing 12,946 real S3 objects in its virtualized thumbnail grid" width="100%">
</p>

<table>
  <tr>
    <td width="50%">
      <img src="assets/screenshots/s3finder-image-gallery.jpg" alt="S3Finder Quick Look image gallery with filmstrip navigation">
    </td>
    <td width="50%">
      <img src="assets/screenshots/s3finder-pdf-preview.jpg" alt="S3Finder PDF Quick Look rendering a 174-page document">
    </td>
  </tr>
  <tr>
    <td align="center"><strong>Quick Look image gallery</strong></td>
    <td align="center"><strong>PDF preview with range loading</strong></td>
  </tr>
</table>

## Run

```bash
npm install
npm start
```

## Releases

Download platform installers from [GitHub Releases](https://github.com/anxbt/s3finder/releases/latest).
macOS ships as DMG and ZIP, Windows as an NSIS installer, and Linux as AppImage
and DEB. The complete tagging, packaging, signing, and checksum process is
documented in [releases/README.md](releases/README.md).

Then click **+** next to **Buckets**. The first sheet asks for a bucket name *and* credentials, since a bucket alone is unreadable. Credentials can come from typed keys, a `~/.aws/credentials` profile, or a `.env` file.

> If Electron exits immediately with `Cannot read properties of undefined`, your shell has `ELECTRON_RUN_AS_NODE=1` set — it makes Electron run as plain Node, so `require('electron')` returns a path string. Prefix with `env -u ELECTRON_RUN_AS_NODE`.

## Tests

```bash
npm start -- --testreal            # end-to-end against real AWS (read-only)
npm start -- --testreal -- myprofile my-bucket
npm start -- --selftest            # virtualization at 12,946 objects (--mock)
npm start -- --testadd             # the three add flows (--mock)
npm start -- --mock                # run on fixtures, no credentials
npm run dev                        # DevTools
```

## Credentials

Held in main-process memory only — never written to disk, never logged, and never sent to the renderer. What crosses the bridge is masked (`AKIA••••••••••••5UKC`), with no secret and no session token. They are cleared on quit.

| Source | Notes |
|---|---|
| **Enter keys** | The only source that works on someone else's machine |
| **AWS profile** | Reads `~/.aws/credentials`. Recommended for local use |
| **`.env` file** | `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_REGION`. Dev convenience — a plaintext secret beside the app, so don't ship it |

Two regions, deliberately distinct: a connection's **default region** (where API calls and EC2 go) and a bucket's **region** (where it physically lives, auto-detected via `GetBucketLocation` and cached).

## Layout

```
main/            Node — the backend. No HTTP server, anywhere.
├── index.js     BrowserWindow, security flags, app:// scheme, self-tests
├── ipc.js       IPC handlers — selects between the aws and mock sources
├── creds.js     in-memory connection store, masking, validation
├── errors.js    structured error taxonomy + credential redaction
├── source/
│   ├── aws.js   real S3/STS/EC2: region resolution, listing, thumbnails
│   └── env.js   .env and ~/.aws/credentials readers
└── mock/        fixtures, only reachable via --mock
preload/
└── bridge.js    contextBridge — explicit method list, no generic invoke
renderer/        Chromium — UI only, never sees credentials
```

Specs: [frontend-spec.md](frontend-spec.md) · [backend-spec.md](backend-spec.md)

## What the measurements say

Every design choice traces to a number taken against the live bucket:

| Fact | Consequence |
|---|---|
| Throughput **2.4 MB/s**, flat 8→32 workers | Bandwidth-bound. Scheduling beats parallelism |
| JPEGs have no EXIF thumbnail, are baseline | A thumbnail costs the **whole object**. No shortcut exists |
| Thumbnail **~7.5 KB** from a 722 KB source | ~96× reduction, paid once — the cache is the whole story |
| Decode **3.9 ms** via `nativeImage` (~0.1% of transfer) | No `sharp`, so no `electron-rebuild` and no native binaries |
| Enumeration 3.8 min at 692k objects | Re-listing per navigation is fatal — hence the planned index |
| Decoded thumb 0.14 MB vs full image 5.49 MB | Virtualization decides memory; the shell is rounding error |

## Verified

**Real AWS** (`--testreal`, 8/8): identity `user/rfdetr-training-data`; bucket region auto-detected `ap-south-1` in 182 ms; top-level listing `code, datasets, models, shared`; **12,946 objects enumerated in 4.8 s**; 54 DOM tiles with ≤8 in flight; real thumbnails rendered. The ETag cache survives a process restart — a second run served **418 hits and 0 GETs**.

**Mock** (`--selftest`, `--testadd`): virtualization bounded at 12,946 items (72 tiles, 8 in flight, 5/65 pages, 5 MB heap); all ten add-flow checks pass, including that no secret crosses the bridge.

## Not built yet

The SQLite object index (prefixes are currently enumerated into memory), cache eviction, and EC2 start/stop. See [backend-spec.md](backend-spec.md) §10.

S3 write operations (upload, delete, rename) are deliberately out of scope.
