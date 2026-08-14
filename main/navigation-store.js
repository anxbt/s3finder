'use strict';

const fsp = require('node:fs/promises');
const path = require('node:path');

const VERSION = 1;

function normalize(input) {
  if (!input || typeof input !== 'object') return null;
  if (typeof input.bucket !== 'string' || !input.bucket) return null;
  if (typeof input.prefix !== 'string') return null;

  const history = Array.isArray(input.history)
    ? input.history.filter((p) => typeof p === 'string').slice(-200)
    : [];
  if (!history.length || !history.includes(input.prefix)) history.push(input.prefix);

  let hIndex = Number.isInteger(input.hIndex) ? input.hIndex : history.indexOf(input.prefix);
  hIndex = Math.max(0, Math.min(history.length - 1, hIndex));
  if (history[hIndex] !== input.prefix) hIndex = history.indexOf(input.prefix);

  return {
    bucket: input.bucket,
    prefix: input.prefix,
    sort: ['name', 'size', 'modified'].includes(input.sort) ? input.sort : 'name',
    dir: input.dir === 'desc' ? 'desc' : 'asc',
    history,
    hIndex,
  };
}

class NavigationStore {
  constructor(file) {
    this.file = file;
    this.pending = Promise.resolve();
  }

  async read() {
    try {
      const record = JSON.parse(await fsp.readFile(this.file, 'utf8'));
      if (record.version !== VERSION) return null;
      return normalize(record.state);
    } catch {
      return null;
    }
  }

  write(input) {
    const state = normalize(input);
    if (!state) return Promise.resolve(false);

    // Serialize writes so rapid folder navigation cannot let an older rename
    // land after a newer state.
    this.pending = this.pending.catch(() => {}).then(async () => {
      const dir = path.dirname(this.file);
      const tmp = `${this.file}.${process.pid}.tmp`;
      await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
      try {
        await fsp.writeFile(tmp, JSON.stringify({ version: VERSION, state }), { mode: 0o600 });
        await fsp.rename(tmp, this.file);
        return true;
      } finally {
        await fsp.rm(tmp, { force: true }).catch(() => {});
      }
    });
    return this.pending;
  }
}

module.exports = { NavigationStore, normalize };
