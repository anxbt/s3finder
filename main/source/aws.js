'use strict';

/**
 * Real AWS data source — backend-spec.md §4-6.
 *
 * Implements the same shape as main/mock/fixtures.js so main/ipc.js can pick
 * between them. Everything here is measured-constraint driven:
 *
 *  - Throughput to ap-south-1 measured at 2.4 MB/s, flat 8->32 workers, so
 *    concurrency is capped low and scheduling matters more than parallelism.
 *  - A thumbnail costs the WHOLE object: these JPEGs carry no EXIF thumbnail,
 *    are baseline, and truncation yields only a proportional top slice. There
 *    is no byte-level shortcut, so the disk cache is the entire performance
 *    story (722 KB source -> ~7.5 KB thumbnail, paid once).
 *  - Decode measured at 3.9 ms via Electron's nativeImage, ~0.1% of transfer
 *    time. That is why there is no `sharp` dependency and therefore no
 *    electron-rebuild or per-platform native binaries.
 */

const fsp = require('node:fs/promises');
const path = require('node:path');
const https = require('node:https');
const { app, nativeImage } = require('electron');
const {
  S3Client, ListObjectsV2Command, GetObjectCommand, GetBucketLocationCommand,
} = require('@aws-sdk/client-s3');
const { STSClient, GetCallerIdentityCommand } = require('@aws-sdk/client-sts');
const { EC2Client, DescribeInstancesCommand } = require('@aws-sdk/client-ec2');
const { NodeHttpHandler } = require('@smithy/node-http-handler');
const errors = require('../errors');
const { DirectoryCache } = require('../directory-cache');
const { PreviewCache } = require('../preview-cache');

const MAX_CONCURRENT = 8;
const THUMB_EDGE = 256;
const THUMB_QUALITY = 80;

/**
 * INVARIANT: maxSockets >= worker count.
 *
 * Measured in Python: 32 workers against botocore's default pool of 10 ran
 * 1.64x slower because threads evict each other's TLS connections. The JS SDK
 * defaults to 50 so this only bites above 50 concurrent, but it is set
 * explicitly and tied to the worker count rather than left to a default.
 */
const agent = new https.Agent({ keepAlive: true, maxSockets: MAX_CONCURRENT });
const requestHandler = new NodeHttpHandler({ httpsAgent: agent });

const RETRY = { maxAttempts: 5, retryMode: 'adaptive' };

const credsOf = (conn) => ({
  accessKeyId: conn.accessKeyId,
  secretAccessKey: conn.secretAccessKey,
  ...(conn.sessionToken ? { sessionToken: conn.sessionToken } : {}),
});

const s3Clients = new Map();     // `${connId}\n${region}` -> S3Client
const bucketRegions = new Map(); // bucket -> region

function s3(conn, region) {
  const k = `${conn.id}\n${region}`;
  let c = s3Clients.get(k);
  if (!c) {
    c = new S3Client({
      region,
      credentials: credsOf(conn),
      requestHandler,
      ...RETRY,
      // Deliberately NOT followRegionRedirects: the v3 SDK does not cache
      // region, so it would pay a 301 on every request. We resolve once below.
    });
    s3Clients.set(k, c);
  }
  return c;
}

/** Resolve a bucket's region ONCE and cache it (backend-spec §4). */
async function regionFor(conn, bucket) {
  if (bucketRegions.has(bucket)) return bucketRegions.get(bucket);
  const probe = new S3Client({
    region: conn.region || 'us-east-1',
    credentials: credsOf(conn),
    requestHandler,
    ...RETRY,
  });
  try {
    const out = await probe.send(new GetBucketLocationCommand({ Bucket: bucket }));
    // us-east-1 is reported as null/empty by the API, and 'EU' means eu-west-1.
    const raw = out.LocationConstraint;
    const region = !raw ? 'us-east-1' : (raw === 'EU' ? 'eu-west-1' : raw);
    bucketRegions.set(bucket, region);
    return region;
  } catch {
    // Some keys are denied GetBucketLocation but can still read the bucket.
    // Fall back to the connection's region rather than failing outright.
    const fallback = conn.region || 'us-east-1';
    bucketRegions.set(bucket, fallback);
    return fallback;
  }
}

async function verifyCredentials({ accessKeyId, secretAccessKey, sessionToken, region }) {
  const sts = new STSClient({
    region: region || 'us-east-1',
    credentials: { accessKeyId, secretAccessKey, ...(sessionToken ? { sessionToken } : {}) },
    requestHandler,
    ...RETRY,
  });
  try {
    const out = await sts.send(new GetCallerIdentityCommand({}));
    // Arn looks like arn:aws:iam::123456789012:user/name — keep only the tail.
    const identity = (out.Arn || '').split(':').slice(5).join(':') || 'unknown';
    return { identity, account: out.Account || null };
  } catch (err) {
    throw errors.fromAwsError(err, { action: 'sts:GetCallerIdentity' });
  }
}

/* ---------------- listing ---------------- */

const KIND_BY_EXT = {
  jpg: 'jpeg', jpeg: 'jpeg', png: 'png', gif: 'image', webp: 'image', bmp: 'image',
  md: 'markdown', markdown: 'markdown',
  json: 'json', jsonl: 'json', yaml: 'yaml', yml: 'yaml', toml: 'text',
  txt: 'text', log: 'text', csv: 'text', tsv: 'text', xml: 'text', sql: 'code',
  py: 'code', rs: 'code', js: 'code', mjs: 'code', cjs: 'code', ts: 'code',
  tsx: 'code', jsx: 'code', sh: 'code', zsh: 'code', go: 'code', java: 'code',
  c: 'code', h: 'code', cpp: 'code', hpp: 'code', css: 'code', html: 'code', svg: 'code',
  pdf: 'pdf', zip: 'archive', tar: 'archive', gz: 'archive', pt: 'model', pth: 'model',
};

const MIME_BY_EXT = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif',
  webp: 'image/webp', bmp: 'image/bmp', pdf: 'application/pdf',
  md: 'text/markdown', markdown: 'text/markdown', json: 'application/json',
  jsonl: 'application/x-ndjson', yaml: 'text/yaml', yml: 'text/yaml',
  csv: 'text/csv', tsv: 'text/tab-separated-values', svg: 'image/svg+xml',
  html: 'text/html', xml: 'application/xml',
};

function contentTypeForKey(key) {
  const name = String(key || '').split('/').pop() || '';
  const ext = name.includes('.') ? name.split('.').pop().toLowerCase() : '';
  return MIME_BY_EXT[ext] || (KIND_BY_EXT[ext] === 'code' || KIND_BY_EXT[ext] === 'text'
    ? 'text/plain' : 'application/octet-stream');
}

const cleanEtag = (e) => String(e || '').replace(/"/g, '');

function toEntry(obj, prefix) {
  const key = obj.Key;
  const name = key.slice(prefix.length);
  const ext = name.includes('.') ? name.split('.').pop().toLowerCase() : '';
  return {
    type: 'object',
    key,
    name,
    size: Number(obj.Size || 0),
    etag: cleanEtag(obj.ETag),
    modified: obj.LastModified ? new Date(obj.LastModified).toISOString() : '',
    kind: KIND_BY_EXT[ext] || 'binary',
  };
}

/**
 * Per-prefix enumeration cache.
 *
 * The renderer's DirectoryModel pages by offset/limit, but S3 uses continuation
 * tokens and cannot seek. So a prefix is enumerated page by page into memory and
 * slices are served from that, with `indexing: true` until it completes — the
 * renderer already renders ">=N" for exactly this case.
 *
 * This is the stopgap the SQLite index (backend-spec §5) replaces. Measured
 * cost for the 12,946-object directory is 4.31 s.
 */
const dirs = new Map();
let directoryCache = null;

function metadataCache() {
  if (!directoryCache) {
    directoryCache = new DirectoryCache(path.join(app.getPath('userData'), 'directory-cache'));
  }
  return directoryCache;
}

function getDir(conn, bucket, prefix) {
  const k = `${bucket}\n${prefix}`;
  let d = dirs.get(k);
  if (!d) {
    d = {
      entries: [], complete: false, error: null, firstPage: null,
      running: true, fromCache: false,
    };
    dirs.set(k, d);
    d.firstPage = initializeDirectory(conn, bucket, prefix, d);
  }
  return d;
}

/**
 * Return cached metadata as soon as it is read from disk, then refresh the
 * prefix from S3 in the background. On a cold prefix, preserve the existing
 * first-page behaviour so the user does not wait for a full enumeration.
 */
async function initializeDirectory(conn, bucket, prefix, d) {
  const cached = await metadataCache().read(bucket, prefix);
  if (cached) {
    d.entries = cached.entries;
    d.fromCache = true;
    d.complete = false;
    stats.directoryCacheHits++;
    enumerate(conn, bucket, prefix, d, true);
    return;
  }
  await enumerate(conn, bucket, prefix, d, false);
}

function enumerate(conn, bucket, prefix, d, preserveCached) {
  let resolvedFirst = false;
  let resolveFirst;
  const firstPageReady = new Promise((r) => { resolveFirst = r; });
  const settleFirst = () => { if (!resolvedFirst) { resolvedFirst = true; resolveFirst(); } };
  const fresh = [];

  (async () => {
    try {
      const region = await regionFor(conn, bucket);
      const client = s3(conn, region);
      let token;
      do {
        const out = await client.send(new ListObjectsV2Command({
          Bucket: bucket, Prefix: prefix, Delimiter: '/', MaxKeys: 1000, ContinuationToken: token,
        }));

        for (const p of out.CommonPrefixes || []) {
          fresh.push({
            type: 'folder',
            key: p.Prefix,
            name: p.Prefix.slice(prefix.length).replace(/\/$/, ''),
            size: 0, etag: '', modified: '', kind: 'folder',
          });
        }
        for (const o of out.Contents || []) {
          // S3 returns a zero-byte object for the folder marker itself; skip it.
          if (o.Key === prefix) continue;
          fresh.push(toEntry(o, prefix));
        }

        // With no cache, publish pages incrementally exactly as before. With a
        // cache, keep the complete old snapshot visible until the refresh is
        // complete so a 1000-key first page never replaces a full directory.
        if (!preserveCached) d.entries = fresh;
        token = out.NextContinuationToken;
        settleFirst();
      } while (token);
      d.entries = fresh;
      d.complete = true;
      d.fromCache = false;
      await metadataCache().write(bucket, prefix, fresh);
    } catch (err) {
      const normalized = errors.fromAwsError(err, { action: 's3:ListBucket' });
      if (preserveCached) {
        // Offline or temporarily denied: a previously visited folder remains
        // useful and navigable, matching a desktop client's cache semantics.
        d.complete = true;
      } else {
        d.error = normalized;
      }
      settleFirst();
    } finally {
      d.running = false;
    }
  })();

  return firstPageReady;
}

const COMPARATORS = {
  name: (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }),
  size: (a, b) => a.size - b.size,
  modified: (a, b) => String(a.modified).localeCompare(String(b.modified)),
};

async function listDirectory(conn, bucket, prefix, opts = {}) {
  const d = getDir(conn, bucket, prefix);
  if (d.firstPage) await d.firstPage;
  if (d.error) throw d.error;

  let entries = d.entries;
  const search = (opts.search || '').trim().toLowerCase();
  if (search) entries = entries.filter((e) => e.name.toLowerCase().includes(search));

  const cmp = COMPARATORS[opts.sort] || COMPARATORS.name;
  const dir = opts.dir === 'desc' ? -1 : 1;
  entries = entries.slice().sort((a, b) => {
    if (a.type !== b.type) return a.type === 'folder' ? -1 : 1;
    return cmp(a, b) * dir;
  });

  const offset = Math.max(0, opts.offset | 0);
  const limit = opts.limit == null ? entries.length : Math.max(0, opts.limit | 0);

  return {
    entries: entries.slice(offset, offset + limit),
    total: entries.length,
    totalBytes: entries.reduce((s, e) => s + e.size, 0),
    indexing: !d.complete,
    prefix,
  };
}

/* ---------------- objects and thumbnails ---------------- */

const stats = {
  objectGets: 0, bytesFetched: 0, cacheHits: 0, cacheBytes: 0, thumbsCached: 0,
  directoryCacheHits: 0, previewCacheHits: 0, previewCacheBytes: 0,
};

function thumbDir() { return path.join(app.getPath('userData'), 'thumbs'); }
let previewCache = null;

function objectPreviewCache() {
  if (!previewCache) {
    previewCache = new PreviewCache(path.join(app.getPath('userData'), 'preview-cache'));
  }
  return previewCache;
}

/** Two-level shard: 692k files in one directory is unworkable. */
function thumbPath(etag) {
  const safe = String(etag).replace(/[^a-zA-Z0-9-]/g, '').slice(0, 64) || 'none';
  return path.join(thumbDir(), safe.slice(0, 2), safe.slice(2, 4), `${safe}.jpg`);
}

async function readBody(out) {
  if (out.Body && typeof out.Body.transformToByteArray === 'function') {
    return Buffer.from(await out.Body.transformToByteArray());
  }
  const chunks = [];
  for await (const c of out.Body) chunks.push(c);
  return Buffer.concat(chunks);
}

async function getObjectDetailed(conn, bucket, key, { signal, range } = {}) {
  const region = await regionFor(conn, bucket);
  try {
    const out = await s3(conn, region).send(
      new GetObjectCommand({ Bucket: bucket, Key: key, ...(range ? { Range: range } : {}) }),
      { abortSignal: signal },
    );
    const buf = await readBody(out);
    stats.objectGets++;
    stats.bytesFetched += buf.length;
    return {
      bytes: buf,
      mime: out.ContentType || contentTypeForKey(key),
      etag: cleanEtag(out.ETag),
      contentLength: Number(out.ContentLength || buf.length),
      contentRange: out.ContentRange || null,
    };
  } catch (err) {
    if (err && (err.name === 'AbortError' || (signal && signal.aborted))) throw errors.aborted();
    throw errors.fromAwsError(err, { action: 's3:GetObject' });
  }
}

async function getObject(conn, bucket, key, opts = {}) {
  return (await getObjectDetailed(conn, bucket, key, opts)).bytes;
}

function totalFromContentRange(value) {
  const match = /\/([0-9]+)$/.exec(String(value || ''));
  return match ? Number(match[1]) : null;
}

/**
 * Read one exact preview range. Cache lookup deliberately happens before the
 * connection check so a previously viewed object remains available offline.
 */
async function getPreviewChunk(conn, bucket, key, etag, opts = {}) {
  const totalHint = Math.max(0, Number(opts.totalSize) || 0);
  const offset = Math.max(0, Number(opts.offset) || 0);
  const requested = Math.max(1, Number(opts.length) || Math.max(1, totalHint - offset));
  const length = totalHint ? Math.min(requested, Math.max(1, totalHint - offset)) : requested;
  const cache = objectPreviewCache();
  const cached = await cache.read(bucket, key, etag, offset, length);
  if (cached) {
    stats.previewCacheHits++;
    return {
      bytes: cached,
      mime: contentTypeForKey(key),
      etag,
      totalSize: totalHint || offset + cached.length,
      offset,
      complete: offset === 0 && Boolean(totalHint) && cached.length >= totalHint,
      cacheHit: true,
    };
  }

  if (!conn) throw { kind: 'noconnection', message: 'Reconnect to fetch this uncached preview.' };
  const end = offset + length - 1;
  const out = await getObjectDetailed(conn, bucket, key, {
    signal: opts.signal,
    range: `bytes=${offset}-${end}`,
  });
  const totalSize = totalFromContentRange(out.contentRange)
    || totalHint
    || (offset === 0 ? out.contentLength : offset + out.bytes.length);
  await cache.write(bucket, key, etag || out.etag, offset, length, out.bytes).catch(() => false);
  stats.previewCacheBytes += out.bytes.length;
  return {
    bytes: out.bytes,
    mime: out.mime || contentTypeForKey(key),
    etag: etag || out.etag,
    totalSize,
    offset,
    complete: offset === 0 && out.bytes.length >= totalSize,
    cacheHit: false,
  };
}

/**
 * Thumbnail: disk cache keyed by ETag, so invalidation is automatic when an
 * object changes. A miss costs the whole object — there is no shortcut.
 */
async function getThumbnail(conn, bucket, key, etag, { signal } = {}) {
  const file = thumbPath(etag);
  try {
    const cached = await fsp.readFile(file);
    stats.cacheHits++;
    return cached;
  } catch { /* cache miss */ }

  const buf = await getObject(conn, bucket, key, { signal });

  let jpeg;
  try {
    const img = nativeImage.createFromBuffer(buf);
    if (img.isEmpty()) throw new Error('undecodable');
    jpeg = img.resize({ height: THUMB_EDGE, quality: 'good' }).toJPEG(THUMB_QUALITY);
  } catch {
    throw errors.internal('Could not decode this image.');
  }

  // Atomic write: a crash mid-write must not leave a truncated thumbnail to be
  // served forever.
  try {
    await fsp.mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    await fsp.writeFile(tmp, jpeg);
    await fsp.rename(tmp, file);
    stats.cacheBytes += jpeg.length;
    stats.thumbsCached++;
  } catch { /* a cache write failure must not fail the request */ }

  return jpeg;
}

async function listInstances(conn, region) {
  const ec2 = new EC2Client({
    region: region || conn.region, credentials: credsOf(conn), requestHandler, ...RETRY,
  });
  try {
    const out = await ec2.send(new DescribeInstancesCommand({}));
    const list = [];
    for (const r of out.Reservations || []) {
      for (const i of r.Instances || []) {
        const nameTag = (i.Tags || []).find((t) => t.Key === 'Name');
        list.push({
          id: i.InstanceId,
          state: i.State ? i.State.Name : 'unknown',
          type: i.InstanceType,
          az: i.Placement ? i.Placement.AvailabilityZone : null,
          publicIp: i.PublicIpAddress || null,
          privateIp: i.PrivateIpAddress || null,
          launched: i.LaunchTime ? new Date(i.LaunchTime).toISOString() : null,
          name: nameTag ? nameTag.Value : null,
        });
      }
    }
    return list;
  } catch (err) {
    throw errors.fromAwsError(err, { action: 'ec2:DescribeInstances' });
  }
}

const getStats = () => ({ ...stats });

/** Drop cached clients for a connection that has been removed. */
function forget(connId) {
  for (const k of [...s3Clients.keys()]) if (k.startsWith(`${connId}\n`)) s3Clients.delete(k);
}

module.exports = {
  MAX_CONCURRENT, verifyCredentials, regionFor,
  listDirectory, getObject, getPreviewChunk, getThumbnail, listInstances,
  getStats, forget, thumbDir, contentTypeForKey,
};
