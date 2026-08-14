'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { NavigationStore } = require('../main/navigation-store');

test('persists the latest valid navigation state atomically', async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 's3finder-nav-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const store = new NavigationStore(path.join(root, 'navigation.json'));

  await Promise.all([
    store.write({ bucket: 'bucket-a', prefix: 'datasets/', sort: 'name', dir: 'asc',
      history: ['', 'datasets/'], hIndex: 1 }),
    store.write({ bucket: 'bucket-a', prefix: 'datasets/local/', sort: 'modified', dir: 'desc',
      history: ['', 'datasets/', 'datasets/local/'], hIndex: 2 }),
  ]);

  assert.deepEqual(await store.read(), {
    bucket: 'bucket-a', prefix: 'datasets/local/', sort: 'modified', dir: 'desc',
    history: ['', 'datasets/', 'datasets/local/'], hIndex: 2,
  });
});

test('rejects malformed navigation state', async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 's3finder-nav-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const store = new NavigationStore(path.join(root, 'navigation.json'));

  assert.equal(await store.write({ prefix: 'datasets/' }), false);
  assert.equal(await store.read(), null);
});
