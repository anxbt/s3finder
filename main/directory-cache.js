'use strict';

/**
 * Durable S3 directory metadata cache.
 *
 * Object bytes and credentials never live here. Each record contains only the
 * values returned by ListObjectsV2 that the renderer already needs: key, name,
 * size, ETag, modified time and kind. Files are content-addressed by the
 * bucket/prefix pair and verified again after reading, so a hash collision or a
 * partially replaced file can never display another directory.
 */

const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const VERSION = 1;

function digest(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function validEntry(entry) {
  return entry
    && (entry.type === 'folder' || entry.type === 'object')
    && typeof entry.key === 'string'
    && typeof entry.name === 'string'
    && Number.isFinite(entry.size)
    && typeof entry.etag === 'string'
    && typeof entry.modified === 'string'
    && typeof entry.kind === 'string';
}

class DirectoryCache {
  constructor(root) {
    this.root = root;
  }

  fileFor(bucket, prefix) {
    const bucketHash = digest(bucket).slice(0, 16);
    return path.join(this.root, bucketHash, `${digest(`${bucket}\n${prefix}`)}.json`);
  }

  async read(bucket, prefix) {
    try {
      const raw = await fsp.readFile(this.fileFor(bucket, prefix), 'utf8');
      const record = JSON.parse(raw);
      if (record.version !== VERSION || record.bucket !== bucket || record.prefix !== prefix) return null;
      if (!Array.isArray(record.entries) || !record.entries.every(validEntry)) return null;
      return { entries: record.entries, savedAt: record.savedAt || null };
    } catch {
      return null;
    }
  }

  async write(bucket, prefix, entries) {
    if (!Array.isArray(entries) || !entries.every(validEntry)) return false;

    const file = this.fileFor(bucket, prefix);
    const dir = path.dirname(file);
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    const record = {
      version: VERSION,
      bucket,
      prefix,
      savedAt: new Date().toISOString(),
      entries,
    };

    await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
    try {
      await fsp.writeFile(tmp, JSON.stringify(record), { mode: 0o600 });
      await fsp.rename(tmp, file);
      return true;
    } finally {
      await fsp.rm(tmp, { force: true }).catch(() => {});
    }
  }
}

module.exports = { DirectoryCache, VERSION };
