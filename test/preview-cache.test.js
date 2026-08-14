'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { PreviewCache } = require('../main/preview-cache');

async function temporaryCache(t, opts = {}) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 's3finder-preview-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  return { root, cache: new PreviewCache(root, opts) };
}

test('preview cache isolates bucket, key, ETag, and range', async (t) => {
  const { cache } = await temporaryCache(t);
  await cache.write('bucket-a', 'notes/readme.md', 'etag-1', 0, 4, Buffer.from('one!'));

  assert.equal(String(await cache.read('bucket-a', 'notes/readme.md', 'etag-1', 0, 4)), 'one!');
  assert.equal(await cache.read('bucket-b', 'notes/readme.md', 'etag-1', 0, 4), null);
  assert.equal(await cache.read('bucket-a', 'notes/readme.md', 'etag-2', 0, 4), null);
  assert.equal(await cache.read('bucket-a', 'notes/readme.md', 'etag-1', 4, 4), null);
});

test('preview cache writes owner-only files and evicts least-recently-used ranges', async (t) => {
  let now = 1_700_000_000_000;
  const { cache } = await temporaryCache(t, { maxBytes: 7, now: () => now });

  await cache.write('b', 'a', 'e', 0, 4, Buffer.from('aaaa'));
  now += 1000;
  await cache.write('b', 'b', 'e', 0, 4, Buffer.from('bbbb'));
  await cache.prune();

  assert.equal(await cache.read('b', 'a', 'e', 0, 4), null);
  assert.equal(String(await cache.read('b', 'b', 'e', 0, 4)), 'bbbb');

  const file = cache.fileFor('b', 'b', 'e', 0, 4);
  if (process.platform !== 'win32') {
    const mode = (await fsp.stat(file)).mode & 0o777;
    assert.equal(mode, 0o600);
  }

  const entries = await fsp.readdir(path.dirname(file));
  assert.deepEqual(entries, [path.basename(file)], 'atomic writes leave no temporary range files');
});
