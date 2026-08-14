'use strict';

/**
 * Preload bridge — backend-spec.md §2, §9.
 *
 * Exposes an EXPLICIT method list. Deliberately not a generic
 * `invoke(channel, ...args)` passthrough: that would re-open the entire main
 * process to the renderer and undo the point of contextIsolation.
 *
 * This is the whole of `window.s3finder`. The renderer's DataClient is a thin
 * wrapper over it, so replacing the mock data source in main/ipc.js with real
 * S3 requires no change here and none in the renderer.
 */

const { contextBridge, ipcRenderer } = require('electron');

/**
 * Handlers return { ok, value } | { ok, error }. Rethrow the structured error
 * so callers can `catch (e) { if (e.kind === 'permission') ... }` naturally.
 * Error instances do not survive structured clone, hence the envelope.
 */
async function call(channel, ...args) {
  const res = await ipcRenderer.invoke(channel, ...args);
  if (res && res.ok) return res.value;
  const err = (res && res.error) || { kind: 'internal', message: 'Malformed IPC response.' };
  throw err;
}

let seq = 0;
const nextRequestId = () => `r${++seq}`;

contextBridge.exposeInMainWorld('s3finder', {
  nextRequestId,

  getNavigationState: () => call('getNavigationState'),
  setNavigationState: (state) => call('setNavigationState', state),

  // Connections. `addConnection` receives credentials; nothing ever comes back
  // except the masked public view — no secret, no session token.
  // `listCredentialSources` returns profile NAMES and whether .env defines a
  // key — never the values behind them.
  listCredentialSources: () => call('listCredentialSources'),
  listConnections: () => call('listConnections'),
  addConnection: (input) => call('addConnection', input),
  removeConnection: (id) => call('removeConnection', id),
  listRegions: () => call('listRegions'),

  listBuckets: () => call('listBuckets'),
  addBucket: (input) => call('addBucket', input),
  removeBucket: (name) => call('removeBucket', name),

  listEc2Regions: () => call('listEc2Regions'),
  addEc2Region: (input) => call('addEc2Region', input),
  removeEc2Region: (region) => call('removeEc2Region', region),

  listDirectory: (bucket, prefix, opts) => call('listDirectory', bucket, prefix, opts || {}),
  getThumbnail: (bucket, key, etag, opts) => call('getThumbnail', bucket, key, etag, opts || {}),
  getObject: (bucket, key, opts) => call('getObject', bucket, key, opts || {}),
  getPreviewChunk: (bucket, key, etag, opts) =>
    call('getPreviewChunk', bucket, key, etag, opts || {}),
  openPreviewExternal: (bucket, entry) =>
    call('openPreviewExternal', bucket, entry, { requestId: nextRequestId() }),
  exportPreview: (bucket, entry) =>
    call('exportPreview', bucket, entry, { requestId: nextRequestId() }),
  getStats: () => call('getStats'),
  getConfig: () => call('getConfig'),
  listInstances: (region) => call('listInstances', region),

  /** Fire-and-forget so cancelling never costs a round trip. */
  cancel: (requestId) => ipcRenderer.send('cancel', requestId),

  /**
   * Main pushes this after auto-connecting from .env, which completes after the
   * window has already loaded. The callback receives no data — the renderer
   * re-reads through the normal masked accessors.
   */
  onConnectionsChanged: (cb) => {
    ipcRenderer.on('connections-changed', () => cb());
  },

  platform: process.platform,
});
