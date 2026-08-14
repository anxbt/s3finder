'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { DirectoryCache } = require('../main/directory-cache');

const entries = [
  { type: 'folder', key: 'datasets/', name: 'datasets', size: 0, etag: '', modified: '', kind: 'folder' },
  { type: 'object', key: 'README.md', name: 'README.md', size: 42, etag: 'etag-1',
    modified: '2026-08-14T00:00:00.000Z', kind: 'text' },
];

test('round-trips entries for an exact bucket and prefix', async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 's3finder-cache-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const cache = new DirectoryCache(root);

  assert.equal(await cache.write('bucket-a', 'datasets/', entries), true);
  assert.deepEqual(await cache.read('bucket-a', 'datasets/'), {
    entries,
    savedAt: (await cache.read('bucket-a', 'datasets/')).savedAt,
  });
  assert.equal(await cache.read('bucket-a', 'other/'), null);
  assert.equal(await cache.read('bucket-b', 'datasets/'), null);
});

test('treats corrupt or invalid records as a cache miss', async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 's3finder-cache-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const cache = new DirectoryCache(root);
  const file = cache.fileFor('bucket-a', '');

  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(file, '{not-json');
  assert.equal(await cache.read('bucket-a', ''), null);

  await fsp.writeFile(file, JSON.stringify({
    version: 1, bucket: 'bucket-a', prefix: '', entries: [{ type: 'object' }],
  }));
  assert.equal(await cache.read('bucket-a', ''), null);
});
