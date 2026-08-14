'use strict';

/**
 * IPC handlers — backend-spec.md §3. The only bridge surface.
 *
 * Selects between two data sources:
 *   ./source/aws      real S3/STS/EC2 — the default
 *   ./mock/fixtures   fixtures, ONLY behind the explicit --mock flag
 *
 * The mock is gated deliberately. Previously it was the default, and it was
 * convincing enough to be mistaken for real data: credentials appeared to work
 * because the mock verifier accepted any well-formed key, and listDirectory
 * ignored the bucket name entirely. Fake data must never be shown unless it was
 * asked for, so with no connection the renderer gets `kind: 'noconnection'` and
 * shows a prompt instead of anything invented.
 */

const { ipcMain, app, BrowserWindow, dialog, shell } = require('electron');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const errors = require('./errors');
const creds = require('./creds');
const aws = require('./source/aws');
const envsrc = require('./source/env');
const fixtures = require('./mock/fixtures');
const thumb = require('./mock/thumb');
const { NavigationStore } = require('./navigation-store');

// The self-tests must run without credentials or network, so they imply --mock.
const MOCK = process.argv.some((a) => [
  '--mock', '--selftest', '--selftest-preview', '--preview-demo', '--testadd',
].includes(a));
const PROJECT_DIR = path.join(__dirname, '..');

/** Mock-only transfer simulation, from the measurements in backend-spec §1. */
const THROUGHPUT_BPS = 2.4 * 1024 * 1024;
const LIST_PAGE_MS = 332;
const INDEX_QUERY_MS = 15;

const mockStats = {
  objectGets: 0, bytesFetched: 0, cacheHits: 0, cacheBytes: 0, thumbsCached: 0,
  previewCacheHits: 0, previewCacheBytes: 0,
};
const mockThumbCache = new Map();
const mockIndexed = new Set();

/** Registry of buckets and EC2 regions. Becomes `bucket_meta` in SQLite later. */
const registry = { buckets: [], ec2Regions: [] };
let navigationStore = null;

function navStore() {
  if (!navigationStore) {
    navigationStore = new NavigationStore(path.join(app.getPath('userData'), 'navigation.json'));
  }
  return navigationStore;
}

/** requestId -> AbortController, so the renderer can cancel in-flight work. */
const inflight = new Map();

function controllerFor(requestId) {
  const ac = new AbortController();
  if (requestId) inflight.set(requestId, ac);
  return ac;
}
const release = (requestId) => { if (requestId) inflight.delete(requestId); };

/** Mock-only sleep that a cancel() can interrupt. */
function sleep(ms, ac) {
  return new Promise((resolve, reject) => {
    if (ac.signal.aborted) return reject(errors.aborted());
    const t = setTimeout(resolve, ms);
    ac.signal.addEventListener('abort',
      () => { clearTimeout(t); reject(errors.aborted()); }, { once: true });
  });
}

async function readPreviewChunk(bucket, key, etag, opts, signal) {
  const totalHint = Math.max(0, Number(opts.totalSize) || 0);
  const offset = Math.max(0, Number(opts.offset) || 0);
  const length = Math.max(1, Number(opts.length) || Math.max(1, totalHint - offset));
  if (MOCK) {
    const record = fixtures.previewObject(key);
    const source = record ? record.bytes : thumb.render(key);
    const end = Math.min(source.length, offset + length);
    const bytes = source.subarray(offset, end);
    const ac = { signal };
    await sleep(Math.min(140, Math.round((bytes.length / THROUGHPUT_BPS) * 1000)), ac);
    mockStats.objectGets++;
    mockStats.bytesFetched += bytes.length;
    return {
      bytes,
      mime: record ? record.mime : 'image/png',
      etag,
      totalSize: source.length,
      offset,
      complete: offset === 0 && end >= source.length,
      cacheHit: false,
    };
  }
  return aws.getPreviewChunk(optionalConnectionForBucket(bucket), bucket, key, etag, {
    signal, offset, length, totalSize: totalHint,
  });
}

function safeFilename(name) {
  return path.basename(String(name || 'download')).replace(/[\0/\\:*?"<>|]/g, '_').slice(0, 180) || 'download';
}

async function materializePreview(bucket, entry, signal) {
  if (!entry || typeof entry.key !== 'string' || typeof entry.etag !== 'string') {
    throw { kind: 'invalid', message: 'That preview entry is invalid.' };
  }
  const filename = safeFilename(entry.name);
  const id = crypto.createHash('sha256')
    .update(`${bucket}\0${entry.key}\0${entry.etag}`).digest('hex').slice(0, 24);
  const dir = path.join(app.getPath('userData'), 'preview-open');
  const file = path.join(dir, `${id}-${filename}`);
  try {
    const stat = await fsp.stat(file);
    if (stat.size > 0) return file;
  } catch { /* materialize below */ }

  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  await fsp.chmod(dir, 0o700).catch(() => {});
  const tmp = `${file}.${process.pid}.tmp`;
  const handle = await fsp.open(tmp, 'w', 0o600);
  try {
    let offset = 0;
    let total = Math.max(1, Number(entry.size) || 1);
    while (offset < total) {
      const length = total <= 64 * 1024 * 1024 ? total : Math.min(8 * 1024 * 1024, total - offset);
      const chunk = await readPreviewChunk(bucket, entry.key, entry.etag, {
        offset, length, totalSize: total,
      }, signal);
      total = Math.max(1, Number(chunk.totalSize) || total);
      if (!chunk.bytes || chunk.bytes.length === 0) throw errors.internal('The preview download ended early.');
      await handle.write(chunk.bytes, 0, chunk.bytes.length, offset);
      offset += chunk.bytes.length;
    }
  } finally {
    await handle.close();
  }
  try {
    await fsp.chmod(tmp, 0o600).catch(() => {});
    await fsp.rename(tmp, file);
    return file;
  } finally {
    await fsp.rm(tmp, { force: true }).catch(() => {});
  }
}

const ok = (value) => ({ ok: true, value });
const fail = (error) => ({ ok: false, error: errors.redact(error) });

function handle(channel, fn) {
  ipcMain.handle(channel, async (_event, ...args) => {
    try {
      return ok(await fn(...args));
    } catch (err) {
      if (err && typeof err === 'object' && err.kind) return fail(err);
      return fail(errors.internal(String((err && err.message) || err)));
    }
  });
}

/** Mock verifier — accepts anything well-formed. Only reachable under --mock. */
async function mockVerify({ accessKeyId }) {
  await new Promise((r) => setTimeout(r, 400));
  if (accessKeyId.includes('ZZZZ')) {
    throw errors.permission('sts:GetCallerIdentity',
      'Those credentials were rejected. Check the access key and secret.');
  }
  const suffix = accessKeyId.slice(-4).toLowerCase();
  return { identity: `user/key-${suffix}`, account: '123456789012' };
}

/** Resolve the connection a bucket belongs to, or explain that there is none. */
function connectionForBucket(bucketName) {
  const bucket = registry.buckets.find((b) => b.name === bucketName);
  if (!bucket) throw errors.notfound('That bucket is not in the sidebar.');
  const conn = creds.secretFor(bucket.connectionId);
  if (!conn) throw { kind: 'noconnection', message: 'This bucket has no working connection.' };
  return conn;
}

function optionalConnectionForBucket(bucketName) {
  const bucket = registry.buckets.find((b) => b.name === bucketName);
  return bucket ? creds.secretFor(bucket.connectionId) : null;
}

function register() {
  // Self-tests use synthetic buckets and must never overwrite the real app's
  // last-opened location in the shared Electron userData directory.
  handle('getNavigationState', async () => (MOCK ? null : navStore().read()));
  handle('setNavigationState', async (input) => (MOCK ? false : navStore().write(input)));

  /* ---------- credential sources ---------- */

  handle('listCredentialSources', async () => ({
    profiles: envsrc.listProfiles(),
    env: envsrc.describeEnvFile(PROJECT_DIR),
    mock: MOCK,
  }));

  handle('listConnections', async () => creds.list());

  /**
   * Credentials are resolved from the chosen source HERE, in main. The
   * renderer never sees a secret, not even one it typed.
   */
  handle('addConnection', async (input = {}) => {
    const source = input.source || 'keys';
    let resolved = { ...input, source };

    if (source === 'profile') {
      const p = envsrc.readProfile(input.profile);
      if (!p) throw { kind: 'invalid', field: 'profile', message: 'That profile has no access key.' };
      resolved = {
        source,
        name: input.name || input.profile,
        accessKeyId: p.accessKeyId,
        secretAccessKey: p.secretAccessKey,
        sessionToken: p.sessionToken,
        region: input.region || p.region || 'us-east-1',
      };
    } else if (source === 'env') {
      const e = envsrc.readEnvFile(PROJECT_DIR);
      if (!e) throw { kind: 'invalid', field: 'source', message: '.env has no AWS_ACCESS_KEY_ID.' };
      resolved = {
        source,
        name: input.name || 'env',
        accessKeyId: e.accessKeyId,
        secretAccessKey: e.secretAccessKey,
        sessionToken: e.sessionToken,
        region: input.region || e.region || 'us-east-1',
      };
    }

    return creds.add(resolved, MOCK ? mockVerify : aws.verifyCredentials);
  });

  handle('removeConnection', async (id) => {
    creds.remove(id);
    aws.forget(id);
    registry.buckets = registry.buckets.filter((b) => b.connectionId !== id);
    registry.ec2Regions = registry.ec2Regions.filter((r) => r.connectionId !== id);
    return true;
  });

  handle('listRegions', async () => creds.KNOWN_REGIONS);

  /* ---------- buckets ---------- */

  handle('listBuckets', async () => registry.buckets);

  /**
   * Add by name is the only path, not a fallback: the working key lacks
   * s3:ListAllMyBuckets, so enumeration is unavailable entirely.
   */
  handle('addBucket', async (input = {}) => {
    const name = String(input.name || '').trim();
    if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(name)) {
      throw { kind: 'invalid', field: 'name',
        message: 'Bucket names are 3-63 characters: lowercase letters, digits, dots and hyphens.' };
    }
    if (registry.buckets.some((b) => b.name === name)) {
      throw { kind: 'invalid', field: 'name', message: 'That bucket is already in the sidebar.' };
    }
    const conn = creds.secretFor(input.connectionId);
    if (!conn) throw { kind: 'invalid', field: 'connectionId', message: 'Choose a connection first.' };

    let region = input.region;
    if (!region || region === 'auto') {
      region = MOCK ? conn.region : await aws.regionFor(conn, name);
    }

    const bucket = { name, region, connectionId: conn.id, connectionName: conn.name };
    registry.buckets.push(bucket);
    return bucket;
  });

  handle('removeBucket', async (name) => {
    registry.buckets = registry.buckets.filter((b) => b.name !== name);
    return true;
  });

  /* ---------- EC2 ---------- */

  handle('listEc2Regions', async () => registry.ec2Regions);

  handle('addEc2Region', async (input = {}) => {
    const region = String(input.region || '').trim();
    if (!creds.KNOWN_REGIONS.includes(region)) {
      throw { kind: 'invalid', field: 'region', message: 'Choose a region.' };
    }
    const conn = creds.secretFor(input.connectionId);
    if (!conn) throw { kind: 'invalid', field: 'connectionId', message: 'Choose a connection first.' };
    if (registry.ec2Regions.some((r) => r.region === region && r.connectionId === conn.id)) {
      throw { kind: 'invalid', field: 'region', message: 'That region is already listed.' };
    }
    const entry = { region, connectionId: conn.id, connectionName: conn.name };
    registry.ec2Regions.push(entry);
    return entry;
  });

  handle('removeEc2Region', async (region) => {
    registry.ec2Regions = registry.ec2Regions.filter((r) => r.region !== region);
    return true;
  });

  handle('listInstances', async (region) => {
    const entry = registry.ec2Regions.find((r) => r.region === region);
    const conn = entry && creds.secretFor(entry.connectionId);
    if (!conn) throw { kind: 'noconnection', message: 'Add a connection for this region.' };
    if (MOCK) throw errors.permission('ec2:DescribeInstances');
    return aws.listInstances(conn, region);
  });

  /* ---------- browsing ---------- */

  handle('listDirectory', async (bucket, prefix, opts = {}) => {
    const ac = controllerFor(opts.requestId);
    try {
      if (MOCK) {
        const first = !mockIndexed.has(prefix);
        await sleep(first ? LIST_PAGE_MS : INDEX_QUERY_MS, ac);
        const page = fixtures.listDirectory(prefix, opts);
        mockIndexed.add(prefix);
        return page;
      }
      if (!registry.buckets.length) {
        throw { kind: 'noconnection', message: 'Add a connection and a bucket to get started.' };
      }
      return aws.listDirectory(connectionForBucket(bucket), bucket, prefix, opts);
    } finally {
      release(opts.requestId);
    }
  });

  handle('getThumbnail', async (bucket, key, etag, opts = {}) => {
    const ac = controllerFor(opts.requestId);
    try {
      if (MOCK) {
        const cached = mockThumbCache.get(etag);
        if (cached) { mockStats.cacheHits++; await sleep(4, ac); return cached; }
        const size = opts.size || 722 * 1024;
        await sleep(Math.round((size / THROUGHPUT_BPS) * 1000), ac);
        const png = thumb.render(key);
        mockThumbCache.set(etag, png);
        mockStats.objectGets++;
        mockStats.bytesFetched += size;
        mockStats.cacheBytes += png.length;
        mockStats.thumbsCached++;
        return png;
      }
      return aws.getThumbnail(connectionForBucket(bucket), bucket, key, etag, { signal: ac.signal });
    } finally {
      release(opts.requestId);
    }
  });

  handle('getObject', async (bucket, key, opts = {}) => {
    const ac = controllerFor(opts.requestId);
    try {
      if (MOCK) {
        const size = opts.size || 722 * 1024;
        await sleep(Math.round((size / THROUGHPUT_BPS) * 1000), ac);
        mockStats.objectGets++;
        mockStats.bytesFetched += size;
        return thumb.render(key);
      }
      return aws.getObject(connectionForBucket(bucket), bucket, key,
        { signal: ac.signal, range: opts.range });
    } finally {
      release(opts.requestId);
    }
  });

  handle('getPreviewChunk', async (bucket, key, etag, opts = {}) => {
    const ac = controllerFor(opts.requestId);
    try {
      return readPreviewChunk(bucket, key, etag, opts, ac.signal);
    } finally {
      release(opts.requestId);
    }
  });

  handle('openPreviewExternal', async (bucket, entry, opts = {}) => {
    const ac = controllerFor(opts.requestId);
    try {
      const file = await materializePreview(bucket, entry, ac.signal);
      const failure = await shell.openPath(file);
      if (failure) throw errors.internal(failure);
      return true;
    } finally {
      release(opts.requestId);
    }
  });

  handle('exportPreview', async (bucket, entry, opts = {}) => {
    const ac = controllerFor(opts.requestId);
    try {
      const source = await materializePreview(bucket, entry, ac.signal);
      const result = await dialog.showSaveDialog(BrowserWindow.getFocusedWindow(), {
        title: 'Export a copy',
        defaultPath: safeFilename(entry.name),
      });
      if (result.canceled || !result.filePath) return false;
      await fsp.copyFile(source, result.filePath);
      return true;
    } finally {
      release(opts.requestId);
    }
  });

  handle('getStats', async () => ({
    ...(MOCK ? mockStats : aws.getStats()),
    connections: creds.count(),
    source: MOCK ? 'mock' : 'aws',
  }));

  handle('getConfig', async () => ({
    maxConcurrent: aws.MAX_CONCURRENT,
    tile: { w: thumb.WIDTH, h: thumb.HEIGHT },
    throughputBps: THROUGHPUT_BPS,
    source: MOCK ? 'mock' : 'aws',
  }));

  // Fire-and-forget: cancellation must not need a round trip.
  ipcMain.on('cancel', (_event, requestId) => {
    const ac = inflight.get(requestId);
    if (!ac) return;
    ac.abort();
    inflight.delete(requestId);
  });
}

/**
 * Auto-connect from `.env` at startup — backend-spec.md §8.
 *
 * Connections are memory-only and die with the process, so without this you
 * would re-enter credentials on every launch. Reading them from `.env` on boot
 * keeps that rule intact: nothing new is written to disk, the secret still
 * never leaves the main process, and quitting still clears it.
 *
 * Dev convenience only. A shipped app has no `.env` beside it, so a real user
 * still adds a connection through the UI.
 *
 * Disable with --no-autoconnect.
 */
async function autoConnect() {
  if (MOCK || process.argv.includes('--no-autoconnect')) return null;

  const found = envsrc.readEnvFile(PROJECT_DIR);
  if (!found) return null;

  try {
    const conn = await creds.add({
      source: 'env',
      name: 'env',
      accessKeyId: found.accessKeyId,
      secretAccessKey: found.secretAccessKey,
      sessionToken: found.sessionToken,
      region: found.region || 'us-east-1',
    }, aws.verifyCredentials);

    const summary = { identity: conn.identity, key: conn.accessKeyIdMasked, bucket: null };

    if (found.bucket && !registry.buckets.some((b) => b.name === found.bucket)) {
      const full = creds.secretFor(conn.id);
      const region = await aws.regionFor(full, found.bucket);
      registry.buckets.push({
        name: found.bucket, region, connectionId: conn.id, connectionName: conn.name,
      });
      summary.bucket = `${found.bucket} (${region})`;
    }

    // Redacted by construction: identity and a masked key only, never a secret.
    console.log(`[autoconnect] .env -> ${summary.identity} ${summary.key}`
      + (summary.bucket ? ` -> ${summary.bucket}` : ' (no S3_BUCKET set)'));
    return summary;
  } catch (err) {
    const safe = errors.redact(err);
    console.warn(`[autoconnect] .env credentials rejected: ${safe.message || safe.kind}`);
    return null;
  }
}

module.exports = { register, autoConnect, MOCK };
