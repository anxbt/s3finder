# S3Finder — Backend Specification

**Status:** draft 1 · **Target:** Electron main process (Node), macOS · Windows · Ubuntu/Debian
**Companion:** [frontend-spec.md](frontend-spec.md) — consumes §3 of this document.

> This spec is the agenda for the backend discussion as much as its conclusion. §10 lists what is still undecided. Everything here rests on measurements taken against the real bucket; those are cited inline so the reasoning can be re-checked rather than trusted.

---

## 1. Governing facts

Every design choice below traces to one of these. They were measured, not assumed.

| Fact | Value | Consequence |
|---|---|---|
| Throughput to ap-south-1 | **2.4 MB/s**, flat from 8→32 workers | Bandwidth-bound, not latency- or concurrency-bound. Scheduling matters more than parallelism |
| Thumbnails cannot be shortcut | JPEGs have **no EXIF thumbnail**, are baseline, and truncated reads give only a proportional top slice | A thumbnail costs the **whole object**. No server-side trick avoids it |
| Thumbnail size | **5.6 KB** WebP @ 256px, from a 722 KB source | **129× reduction**, paid once. The cache is the entire performance story |
| Decode cost | 3.7 ms full, 2.7 ms via `draft()` | ~0.1% of transfer time. **Decode is not a bottleneck** — do not optimise it |
| Full enumeration | 4.31 s / 12,946 keys → **3.8 min** for 692k | Re-listing per navigation is fatal at scale |
| Prefix-sharded listing | only **1.6×** faster (uneven shards) | Parallel listing is not the fix |
| SQLite at 692k rows | insert **2.49 s**, index 0.36 s, **178 MB**, queries **<1 ms** | The index *is* the fix |
| Listings already carry ETag + Size | confirmed | **Never issue a HEAD request** |

**Scale target: 200 GB / ~692,000 objects.** Sized for that from the start.

---

## 2. Process model

```
┌─ main process (Node) ────────────────────────────────────┐
│  credentials · S3 client · SQLite index · thumb cache    │
│  scheduler · EC2 client                                  │
└───────────────────────┬──────────────────────────────────┘
                        │ contextBridge (preload)
┌───────────────────────┴──────────────────────────────────┐
│  renderer (Chromium) — UI only, no credentials           │
└──────────────────────────────────────────────────────────┘
```

**Invariant: there is no HTTP server.** Not on loopback, not on any interface. This is load-bearing — it is what removes the CSRF / DNS-rebinding class of attack that a `127.0.0.1` server would expose to every web page the user visits. Verified by `lsof -iTCP -sTCP:LISTEN -P` returning nothing for the app.

Renderer hardening: `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`. The preload exposes exactly the §3 methods and nothing else — no generic `invoke(channel, ...)` passthrough, which would re-open the whole surface.

**Credentials never cross the bridge.** They are held in main-process memory, are never logged, and are scrubbed from every error path — including **the access key ID and the account ARN**, not just the secret, since the SDK embeds identity in `AccessDenied` responses.

---

## 3. The IPC API

Authoritative definition. `MockClient` in the renderer implements the same shape (frontend-spec §7, §8).

```ts
listConnections():                         Promise<PublicConnection[]>   // masked, no secret
addConnection(input):                      Promise<PublicConnection>     // verifies via STS
removeConnection(id):                      Promise<true>
listRegions():                             Promise<string[]>

listBuckets():                             Promise<Bucket[]>
addBucket({name, region, connectionId}):   Promise<Bucket>   // region 'auto' = GetBucketLocation
removeBucket(name):                        Promise<true>

listEc2Regions():                          Promise<Ec2Region[]>
addEc2Region({region, connectionId}):      Promise<Ec2Region>
removeEc2Region(region):                   Promise<true>

listDirectory(bucket, prefix, opts):       Promise<Page>
getThumbnail(bucket, key, etag, opts):     Promise<Uint8Array>
getObject(bucket, key, opts):              Promise<Uint8Array>   // opts.range for partial
getStats():                                Promise<Stats>
getConfig():                               Promise<Config>
listInstances(region):                     Promise<Instance[]>
instanceAction(id, 'start'|'stop'|'reboot'): Promise<void>
warmPrefix(bucket, prefix):                Promise<WarmHandle>
cancel(requestId):                         void
```

`opts` for `listDirectory`: `{ offset, limit, sort: 'name'|'size'|'modified', dir: 'asc'|'desc', search }`.

### Error taxonomy

Every rejection is structured, never a bare string:

```js
{ kind: 'permission', action: 's3:ListAllMyBuckets', message: '...' }
{ kind: 'invalid',    field: 'accessKeyId',          message: '...' }
{ kind: 'network' | 'notfound' | 'aborted' | 'throttled' | 'internal', message: '...' }
```

`kind: 'invalid'` carries the offending `field` so the sheet can highlight that input rather than showing a general error.

`kind: 'permission'` carries the exact IAM action so the UI can name it in an empty state. This exists because the known key lacks both `s3:ListAllMyBuckets` and `ec2:DescribeInstances` — degrading per-permission is a first-class requirement, not error handling.

---

## 4. S3 access layer

### Region resolution

The bucket is in **ap-south-1**, and `~/.aws/config` carries no region. The AWS CLI v2 follows redirects transparently; **the JS SDK does not cache region information**, so `followRegionRedirects` would pay a 301 round-trip on *every* request — ruinous at viewport-driven GET volume.

**Therefore:** resolve once via `GetBucketLocation`/`HeadBucket`, persist the `bucket → region` map in SQLite, and construct a per-region client. `followRegionRedirects` stays off, or is a last-resort fallback only.

### Connection pool *(silent-failure trap)*

**Invariant: `maxSockets` ≥ worker count.**

```js
new NodeHttpHandler({ httpsAgent: new https.Agent({ keepAlive: true, maxSockets: N }) })
```

Measured in Python: a 32-worker pool against botocore's default of 10 ran **1.64× slower** — threads evict each other's TLS connections and re-handshake. No error, just a third of throughput gone.

The JS SDK defaults `maxSockets` to **50**, not 10, so this only bites above 50 concurrent. Less dangerous than in Python, but set it explicitly and keep it tied to the worker count rather than to a constant.

### Concurrency

**Adaptive, not hardcoded.** Throughput was flat 8→32 on the measured link because bandwidth bound it — but on a fibre link the curve inverts and 32 becomes correct. Ramp workers while measured throughput improves; stop at the plateau. Expose the result as `getConfig().maxConcurrent` so the renderer's scheduler matches it.

Retries: adaptive mode, for 503 `SlowDown` under sustained load.

### Listing

`ListObjectsV2` with `Delimiter: '/'`, `MaxKeys: 1000`, one folder level per call. **Never recursive-list to render a directory.** Listings already return Key, Size and ETag — so **no HEAD request is ever issued**.

---

## 5. The object index (SQLite)

The single highest-value component. Turns a 3.8-minute enumeration into a sub-millisecond query, and delivers the three things S3 cannot do at all: **sort by size/date, substring search, and true directory totals**.

```sql
CREATE TABLE obj (
  bucket   TEXT NOT NULL,
  key      TEXT NOT NULL,
  parent   TEXT NOT NULL,   -- prefix ending in '/', the directory
  name     TEXT NOT NULL,
  size     INTEGER NOT NULL,
  etag     TEXT NOT NULL,
  modified TEXT NOT NULL,   -- ISO 8601, e.g. '2026-08-12T17:16:50Z'
  kind     TEXT NOT NULL,
  PRIMARY KEY (bucket, key)
);
CREATE INDEX ix_dir  ON obj(bucket, parent, name);
CREATE INDEX ix_size ON obj(bucket, parent, size);
CREATE INDEX ix_mod  ON obj(bucket, parent, modified);

CREATE TABLE bucket_meta (name TEXT PRIMARY KEY, region TEXT, indexed_at TEXT);

CREATE TABLE thumb (                    -- cache manifest; drives LRU without stat()ing files
  etag TEXT PRIMARY KEY, bucket TEXT, key TEXT,
  bytes INTEGER, created_at TEXT, last_used TEXT,
  state TEXT NOT NULL                   -- 'ok' | 'failed'  (tombstone)
);
CREATE INDEX ix_lru ON thumb(last_used);
```

`PRAGMA journal_mode = WAL`.

**Measured at 692,000 rows:** insert 2.49 s · index 0.36 s · **178 MB** · paged window `<0.01 ms` · directory totals `0.03 ms` · substring search `1 ms`.

**Refresh:** incremental and background. Paint page 1 from S3 immediately, index the rest behind it; `Page.indexing` tells the UI to show `≥N` until complete. ETag-keyed, therefore idempotent — a re-index is safe at any point.

At 200 GB, **S3 Inventory** becomes the better source (a scheduled manifest removes enumeration from the critical path entirely), but it needs bucket-side configuration and a destination bucket. Open question §10.

---

## 6. Thumbnail cache

The whole performance story, because a thumbnail costs a full object download exactly once and 5.6 KB forever after.

| Aspect | Decision |
|---|---|
| Key | **ETag** — changes when the object changes, so invalidation is automatic |
| Format | WebP q80 @ 256px — **5.6 KB** vs 8.0 KB JPEG |
| Layout | `<userData>/cache/th/ab/cd/<etag>.webp` — **two-level sharding**; 692k files in one directory is unworkable |
| Writes | **Temp file + `rename()`**. A crash mid-write must never leave a truncated thumbnail to be served forever |
| Eviction | LRU driven by the `thumb` table, never by `stat()`ing the filesystem |
| Cap | **Scales with bucket size**, not a fixed 2 GB. ~860 MB at 44 GB; ~3.9 GB at 200 GB |
| Failures | **Tombstoned** (`state='failed'`). An undecodable object must not be retried on every scroll-by |
| Decode | `sharp`. Chosen for ecosystem fit and avoiding a second runtime — **not** for speed; decode is ~0.1% of transfer time |

### Warming

**Viewport-driven by default.** Never bulk-warm implicitly.

But the 129× reduction makes an **opt-in, resumable, per-prefix warm** genuinely worthwhile — the widest directory is ~64 min and ~$1 at measured throughput, after which it is instant forever. It must be per-prefix, not whole-bucket: 200 GB would be ~24 h and ~$22. Idempotent by ETag, so it resumes cleanly.

---

## 7. Scheduler

Bandwidth is the ceiling, so every byte spent on an off-screen tile delays an on-screen one.

- Priority queue ordered by **viewport distance**, supplied by the renderer
- **Foreground tier** preempts background thumbnail work — a preview click must not queue behind 30 thumbnails
- **Single-flight**: concurrent requests for one ETag coalesce into one S3 GET
- `AbortSignal` propagated end-to-end; cancelled work stops the S3 read, not just the promise
- Range GETs for large previews (e.g. a 4.8 MB `manifest.json`) rather than whole-object reads
- Byte and request counters exposed via `getStats()` so cost is never a surprise

---

## 8. Connections, credentials and EC2

### The connection model

A **connection** is one credential set. Buckets and EC2 regions hang off a connection, which makes a second AWS account fall out for free. Three things are user-addable, and the distinction is not cosmetic:

| Added | How | Why |
|---|---|---|
| **Connection** | name, access key ID, secret, optional session token, default region | Validated by `sts:GetCallerIdentity` before it is stored |
| **Bucket** | **by name** | The working key lacks `s3:ListAllMyBuckets`, so enumeration is not available *at all* — by-name is the only path, not a fallback |
| **EC2 region** | region picker | Instances are *discovered* by `DescribeInstances`. You never add an instance by hand; you add a region to scan |

Implemented in `main/creds.js`. Region for a bucket defaults to auto-detect, which resolves once via `GetBucketLocation` and caches — never `followRegionRedirects` (§4).

### Credential handling

- Secrets live **only** in main-process memory. Nothing is written to disk; connections die with the process. Keychain persistence remains open question §10.5.
- **`publicView()` is the only shape allowed across the bridge**: no secret, no session token, access key ID masked to `AKIA••••••••••••DFGH`. Account IDs keep only the last four digits, so a screenshot of the sidebar is not a disclosure.
- Field validation runs **before** any network call — a mistyped key produces a named-field error rather than a confusing `AccessDenied`.
- Redaction covers the secret, the access key ID, **and** the account ARN, because the SDK embeds identity in `AccessDenied` responses.
- Optional STS tokens **expire mid-browse (~1 h)**; there must be an explicit expiry → re-auth path rather than a wall of failures.

### EC2

`DescribeInstances` + `DescribeInstanceStatus` per added region, `GetConsoleOutput`, `DescribeVolumes`, `DescribeSecurityGroups`. Start/stop/reboot behind an explicit confirm.

**Out of scope:** all S3 write operations — upload, delete, rename, multipart. Deliberate.

---

## 9. Module map

```
main/
├── index.js         app lifecycle, BrowserWindow, security flags
├── ipc.js           §3 handlers — the only bridge surface
├── creds.js         in-memory credentials, STS validation, redact()
├── s3.js            region resolution, pooled client, listing, GETs
├── index-db.js      SQLite schema, incremental refresh, queries (§5)
├── thumbs.js        sharp pipeline, sharded cache, LRU, tombstones (§6)
├── scheduler.js     priority queue, single-flight, abort, counters (§7)
├── ec2.js           instance operations (§8)
└── errors.js        SDK error → structured taxonomy (§3)
preload/
└── bridge.js        contextBridge — explicit method list, no generic invoke
```

---

## 10. Open questions — the discussion agenda

1. **S3 Inventory.** At 692k objects it removes enumeration entirely, but needs bucket-side config, a destination bucket, and tolerates up to 24 h staleness. Adopt, or stay with incremental listing?
2. **Index freshness.** How do we detect objects added outside the app? Full re-index on open, TTL, manual refresh, or Inventory?
3. **Multi-bucket.** One SQLite file for all buckets (schema above) or one per bucket? Affects cache-cap accounting.
4. **Thumbnail sidecar in S3.** Writing thumbs back under a `thumbs/` prefix is the only lever that helps a *second* machine or user — now relevant since the app is meant to be shared. But writes are currently out of scope, and the key likely lacks `s3:PutObject`. Check the permission before deciding.
5. **Credential persistence.** Memory-only each launch, or OS keychain? Keychain is friendlier and platform-idiomatic, but widens the blast radius.
6. **Adaptive concurrency algorithm.** What signal ends the ramp — throughput plateau, latency inflection, or error rate?
7. **Cache location per platform.** Electron's `app.getPath('userData')` resolves this on all three, but the cap policy should be confirmed per platform.
8. **Offline behaviour.** How much should be browsable from the index alone with no network?

---

## 11. Verification

1. **No listening socket** — `lsof -iTCP -sTCP:LISTEN -P | grep -i s3finder` returns nothing (§2).
2. **Region resolution** — configure `us-east-1`, add the ap-south-1 bucket by name; it must navigate, not `PermanentRedirect` (§4).
3. **`maxSockets`** — confirm the effective agent value; the JS default is 50, so a run below 50 workers shows no gap. Re-run above 50 to confirm the invariant binds (§4).
4. **Index at scale** — insert 692k synthetic rows; confirm <5 s, ~180 MB, sub-ms paged queries (§5).
5. **Cache correctness** — record `getStats()`, revisit a prefix, confirm the object-GET counter does **not** increment. Kill the process mid-write and confirm no truncated thumbnail survives (§6).
6. **Tombstones** — plant an undecodable object; confirm it is fetched once, not on every scroll-by (§6).
7. **Abort propagation** — fling-scroll and confirm in-flight S3 reads are actually cancelled, not merely detached (§7).
8. **Leak test** — run with debug logging, drive every error path (bad bucket, wrong region, malformed key, expired STS), then grep logs *and* all IPC payloads for the secret **and** the access key ID. Zero hits (§8).
9. **Permission degradation** — with the restricted key, confirm bucket listing and EC2 each return `{kind:'permission', action:...}` and the UI names the action (§3).
