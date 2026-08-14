'use strict';

/**
 * Bounded on-disk cache for explicit file previews.
 *
 * Directory metadata and thumbnails have separate caches. This cache stores
 * only bytes the user explicitly asked to preview, keyed by the object's ETag
 * and exact byte range. A changed ETag therefore cannot serve stale content.
 * Access time is represented by the file mtime, which keeps the index durable
 * without a second manifest that could get out of sync after a crash.
 */

const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const DEFAULT_MAX_BYTES = 1024 ** 3;
const PRUNE_INTERVAL_MS = 30_000;

function digest(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

class PreviewCache {
  constructor(root, opts = {}) {
    this.root = root;
    this.maxBytes = opts.maxBytes || DEFAULT_MAX_BYTES;
    this.now = opts.now || (() => Date.now());
    this.lastPrune = 0;
    this.pruning = null;
  }

  fileFor(bucket, key, etag, offset, length) {
    const id = digest(`${bucket}\0${key}\0${etag}\0${offset}\0${length}`);
    return path.join(this.root, id.slice(0, 2), id.slice(2, 4), `${id}.bin`);
  }

  async read(bucket, key, etag, offset, length) {
    const file = this.fileFor(bucket, key, etag, offset, length);
    try {
      const bytes = await fsp.readFile(file);
      const now = new Date(this.now());
      await fsp.utimes(file, now, now).catch(() => {});
      return bytes;
    } catch {
      return null;
    }
  }

  async write(bucket, key, etag, offset, length, bytes) {
    if (!Buffer.isBuffer(bytes) && !(bytes instanceof Uint8Array)) return false;
    const file = this.fileFor(bucket, key, etag, offset, length);
    const dir = path.dirname(file);
    const tmp = `${file}.${process.pid}.${this.now()}.tmp`;
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
    await fsp.chmod(dir, 0o700).catch(() => {});
    try {
      await fsp.writeFile(tmp, bytes, { mode: 0o600 });
      await fsp.chmod(tmp, 0o600).catch(() => {});
      await fsp.rename(tmp, file);
    } finally {
      await fsp.rm(tmp, { force: true }).catch(() => {});
    }
    this.#schedulePrune();
    return true;
  }

  #schedulePrune() {
    if (this.pruning || this.now() - this.lastPrune < PRUNE_INTERVAL_MS) return;
    this.lastPrune = this.now();
    this.pruning = this.prune().catch(() => {}).finally(() => { this.pruning = null; });
  }

  async prune() {
    const files = [];
    let total = 0;

    const walk = async (dir) => {
      let entries;
      try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
      await Promise.all(entries.map(async (entry) => {
        const target = path.join(dir, entry.name);
        if (entry.isDirectory()) return walk(target);
        if (!entry.isFile() || !entry.name.endsWith('.bin')) return undefined;
        try {
          const stat = await fsp.stat(target);
          total += stat.size;
          files.push({ file: target, size: stat.size, mtimeMs: stat.mtimeMs });
        } catch { /* raced with another cleanup */ }
        return undefined;
      }));
    };

    await walk(this.root);
    if (total <= this.maxBytes) return { total, removed: 0 };

    files.sort((a, b) => a.mtimeMs - b.mtimeMs);
    let removed = 0;
    for (const item of files) {
      if (total <= this.maxBytes) break;
      try {
        await fsp.rm(item.file, { force: true });
        total -= item.size;
        removed++;
      } catch { /* best-effort eviction */ }
    }
    return { total, removed };
  }
}

module.exports = { PreviewCache, DEFAULT_MAX_BYTES };
