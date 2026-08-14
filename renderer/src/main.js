/**
 * Renderer entry point — wiring, navigation, and the add flows.
 *
 * Talks to the backend only through `client` / `window.s3finder`. It cannot
 * tell whether the data behind that boundary is real S3 or the `--mock`
 * fixtures, which is the whole point of the IPC contract.
 */

import { Scheduler, DirectoryModel, client } from './data/client.js';
import { Sidebar } from './ui/sidebar.js';
import { Toolbar } from './ui/toolbar.js';
import { GridView } from './ui/grid.js';
import { StatusBar } from './ui/statusbar.js';
import { Sheet } from './ui/sheet.js';
import { PreviewController } from './ui/preview.js';

const $ = (id) => document.getElementById(id);
const api = window.s3finder;
const NAV_KEY = 's3finder.navigation.v1';

const state = {
  bucket: null, prefix: '', view: 's3', ec2Region: null,
  sort: 'name', dir: 'asc', search: '',
  history: [''], hIndex: 0,
  connections: [], buckets: [], ec2Regions: [],
  regions: [], sources: { profiles: [], env: { exists: false, hasKey: false }, mock: false },
};

const scheduler = new Scheduler(8);
const statusbar = new StatusBar($('statusbar'));
const sheet = new Sheet(document.body);
let preview = null;

const grid = new GridView($('scroll'), $('sizer'), {
  scheduler,
  onOpen: (entry, index) => {
    if (entry.type === 'folder') navigate(entry.key);
    else if (preview) void preview.open(entry, index, true);
  },
  onStats: (s) => statusbar.update(s),
});

preview = new PreviewController($('preview'), {
  grid,
  scheduler,
  getBucket: () => state.bucket,
  getModel: () => grid.model,
  onStats: (s) => statusbar.update(s),
});

const sidebar = new Sidebar($('sidebar'), {
  onSelectBucket: (b) => {
    state.bucket = b.name; state.prefix = ''; state.history = ['']; state.hIndex = 0;
    persistNavigation();
    load();
  },
  onAddBucket: () => addBucket(),
  onRemoveBucket: async (b) => {
    await api.removeBucket(b.name);
    if (state.bucket === b.name) state.bucket = null;
    await refreshSidebar(); await load();
  },
  onRemoveConnection: async (c) => {
    await api.removeConnection(c.id);
    state.bucket = null;
    await refreshSidebar(); await load();
  },
  onAddEc2Region: () => addEc2Region(),
  onRemoveEc2Region: async (r) => { await api.removeEc2Region(r.region); await refreshSidebar(); },
  onOpenEc2: (r) => showEC2(r.region),
});

const toolbar = new Toolbar(
  { nav: $('nav'), crumbs: $('crumbs'), tools: $('tools') },
  {
    onNavigate: (prefix) => navigate(prefix),
    onBack: () => history(-1),
    onForward: () => history(1),
    onSort: (sort, dir) => {
      state.sort = sort; state.dir = dir; persistNavigation(); load();
    },
    onSearch: (q) => { state.search = q; load(); },
  },
);

/* ---------- credential fields, shared by all three sheets ---------- */

function sourceOptions() {
  const opts = [{ value: 'keys', label: 'Enter access keys' }];
  if (state.sources.profiles.length) opts.push({ value: 'profile', label: 'Use an AWS profile' });
  if (state.sources.env.hasKey) opts.push({ value: 'env', label: 'Use the .env file' });
  return opts;
}

/**
 * Which inputs a connection needs depends on where its credentials come from.
 * A profile or .env already holds the key material, so only a name and region
 * are asked for — retyping a 40-character secret you have on disk is noise.
 */
/**
 * `prefix` namespaces these fields when they are embedded in another sheet.
 * Without it the connection's `name`/`region` collide with the bucket's own
 * `name`/`region` in the combined first-run form, and the values cross over.
 */
function credentialFields(values, prefix = '') {
  const p = (n) => `${prefix}${n}`;
  const source = values[p('source')] || sourceOptions()[0].value;
  const head = [
    { type: 'divider', label: 'AWS credentials' },
    { name: p('source'), label: 'Credentials from', type: 'select',
      options: sourceOptions(), value: source, rerender: true },
  ];

  if (source === 'profile') {
    return [...head,
      { name: p('profile'), label: 'Profile', type: 'select', options: state.sources.profiles,
        help: 'Read from ~/.aws/credentials. Never leaves this machine.' },
      { name: p('region'), label: 'Default region', type: 'select', value: 'ap-south-1',
        options: state.regions, help: 'Used for API calls and EC2, not the bucket location.' },
    ];
  }
  if (source === 'env') {
    return [...head,
      { name: p('region'), label: 'Default region', type: 'select',
        value: state.sources.env.region || 'ap-south-1', options: state.regions,
        help: 'Read from .env — a plaintext secret beside the app. Fine for you; do not ship it.' },
    ];
  }
  return [...head,
    { name: p('name'), label: 'Connection name', placeholder: 'intelgrader' },
    { name: p('accessKeyId'), label: 'Access key ID', placeholder: 'AKIA…', mono: true,
      help: '20 characters, beginning AKIA (long-term) or ASIA (temporary).' },
    { name: p('secretAccessKey'), label: 'Secret access key', type: 'password', mono: true },
    { name: p('sessionToken'), label: 'Session token', type: 'password', optional: true, mono: true,
      help: 'Required only for temporary ASIA keys.' },
    { name: p('region'), label: 'Default region', type: 'select', value: 'ap-south-1',
      options: state.regions },
  ];
}

const CRED_NOTE = 'Credentials stay in this app’s memory only — never written to disk, '
  + 'never logged, and never sent back to this window. They are cleared when you quit.';

const connectionPayload = (v, prefix = '') => {
  const p = (n) => v[`${prefix}${n}`];
  return {
    source: p('source') || 'keys',
    name: p('name'),
    profile: p('profile'),
    accessKeyId: p('accessKeyId'),
    secretAccessKey: p('secretAccessKey'),
    sessionToken: p('sessionToken'),
    region: p('region'),
  };
};

const connectionPicker = (v) => ({
  name: 'connectionId', label: 'Connection', type: 'select', rerender: true,
  value: v.connectionId || state.connections[0].id,
  options: [
    ...state.connections.map((c) => ({ value: c.id, label: `${c.name} — ${c.identity}` })),
    { value: '__new__', label: 'New connection…' },
  ],
});

/** Embedded credential fields are namespaced `conn_` to avoid name collisions. */
const CONN_PREFIX = 'conn_';

async function resolveConnectionId(v) {
  if (v.connectionId && v.connectionId !== '__new__') return v.connectionId;
  const conn = await api.addConnection(connectionPayload(v, CONN_PREFIX));
  return conn.id;
}

/* ---------- add flows ---------- */

function addConnection() {
  return sheet.open({
    title: 'Connect to AWS',
    description: 'Verified with sts:GetCallerIdentity before it is saved.',
    note: CRED_NOTE,
    submitLabel: 'Connect',
    fields: (v) => credentialFields(v),
    onSubmit: async (v) => { await api.addConnection(connectionPayload(v)); await refreshSidebar(); },
  });
}

/**
 * Add bucket.
 *
 * With no connection, a bucket name alone is useless — there are no credentials
 * to read it with — so the credential fields appear inline. Once connections
 * exist it collapses to a picker, which still offers "New connection…".
 *
 * The two regions are different things, not a duplication:
 *   Default region — on the CONNECTION. Where API calls and EC2 queries go.
 *   Bucket region  — where the bucket physically lives. Auto-detected via
 *                    GetBucketLocation, cached, and may differ.
 */
function addBucket() {
  return sheet.open({
    title: 'Add bucket',
    description: 'Buckets are added by name — this key cannot enumerate them, '
               + 'because s3:ListAllMyBuckets is denied.',
    note: CRED_NOTE,
    submitLabel: 'Add',
    fields: (v) => {
      const has = state.connections.length > 0;
      const base = [
        { name: 'name', label: 'S3 bucket name', placeholder: 'my-training-data', mono: true,
          help: '3–63 characters: lowercase letters, digits, dots and hyphens.' },
        { name: 'region', label: 'Bucket region', type: 'select', value: 'auto',
          options: [{ value: 'auto', label: 'Detect automatically' }, ...state.regions],
          help: 'Auto-detect calls GetBucketLocation once, then caches it.' },
      ];
      if (has) base.push(connectionPicker(v));
      const needNew = !has || v.connectionId === '__new__';
      return needNew ? [...base, ...credentialFields(v, CONN_PREFIX)] : base;
    },
    onSubmit: async (v) => {
      const connectionId = await resolveConnectionId(v);
      await api.addBucket({ name: v.name, region: v.region, connectionId });
      await refreshSidebar();
      await load();
    },
  });
}

function addEc2Region() {
  return sheet.open({
    title: 'Add EC2 region',
    description: 'Instances are discovered with DescribeInstances, not added by hand — '
               + 'so what you add is a region to scan.',
    note: CRED_NOTE,
    submitLabel: 'Add',
    fields: (v) => {
      const has = state.connections.length > 0;
      const base = [
        { name: 'region', label: 'Region', type: 'select', value: 'ap-south-1', options: state.regions },
      ];
      if (has) base.push(connectionPicker(v));
      const needNew = !has || v.connectionId === '__new__';
      return needNew ? [...base, ...credentialFields(v, CONN_PREFIX)] : base;
    },
    onSubmit: async (v) => {
      const connectionId = await resolveConnectionId(v);
      await api.addEc2Region({ region: v.region, connectionId });
      await refreshSidebar();
    },
  });
}

async function refreshSidebar() {
  const [connections, buckets, ec2Regions] = await Promise.all([
    api.listConnections(), api.listBuckets(), api.listEc2Regions(),
  ]);
  Object.assign(state, { connections, buckets, ec2Regions });
  if (!state.bucket && buckets.length) state.bucket = buckets[0].name;
  syncChrome();
}

/* ---------- states ---------- */

const escapeHtml = (s) => String(s).replace(/[&<>"]/g,
  (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

function showState(html, action) {
  const el = $('state');
  el.innerHTML = html;
  if (action) {
    const b = document.createElement('button');
    b.className = 'btn primary';
    b.textContent = action.label;
    b.addEventListener('click', action.onClick);
    el.appendChild(b);
  }
  el.hidden = false;
}
const hideState = () => { $('state').hidden = true; };

function renderError(err) {
  const kind = err && err.kind;
  if (kind === 'aborted') { hideState(); return; }

  if (kind === 'noconnection') {
    showState(
      '<h2>No connection yet</h2>'
      + `<p>${escapeHtml(err.message)}</p>`
      + '<p>Nothing is shown until you connect — this app never displays sample '
      + 'data as though it were yours.</p>',
      { label: 'Add a bucket', onClick: () => addBucket() },
    );
    return;
  }
  if (kind === 'permission') {
    showState(`<h2>Permission needed</h2><p>${escapeHtml(err.message)}</p>`
      + (err.action ? `<p><code>${escapeHtml(err.action)}</code></p>` : ''));
    return;
  }
  showState('<h2>Couldn\'t load this folder</h2>'
    + `<p>${escapeHtml((err && err.message) || 'Unknown error.')}</p>`);
}

/* ---------- navigation ---------- */

function navigate(prefix) {
  if (state.view === 's3' && prefix === state.prefix) return;
  state.history = state.history.slice(0, state.hIndex + 1);
  state.history.push(prefix);
  state.hIndex = state.history.length - 1;
  state.prefix = prefix;
  state.view = 's3';
  state.search = '';
  preview.close();
  persistNavigation();
  load();
}

function history(delta) {
  const next = state.hIndex + delta;
  if (next < 0 || next >= state.history.length) return;
  state.hIndex = next;
  state.prefix = state.history[next];
  state.view = 's3';
  persistNavigation();
  load();
}

function navigationSnapshot() {
  return {
    bucket: state.bucket,
    prefix: state.prefix,
    sort: state.sort,
    dir: state.dir,
    history: state.history,
    hIndex: state.hIndex,
  };
}

function persistNavigation() {
  const saved = navigationSnapshot();
  try {
    localStorage.setItem(NAV_KEY, JSON.stringify(saved));
  } catch { /* navigation persistence is an optimization, never a blocker */ }
  if (!saved.bucket) return Promise.resolve(false);
  return api.setNavigationState(saved).catch(() => false);
}

async function restoreNavigation() {
  try {
    if (state.sources.mock) return false;
    let saved = await api.getNavigationState().catch(() => null);
    if (!saved) saved = JSON.parse(localStorage.getItem(NAV_KEY) || 'null');
    if (!saved || !state.buckets.some((b) => b.name === saved.bucket)) return false;

    const history = Array.isArray(saved.history)
      ? saved.history.filter((p) => typeof p === 'string')
      : [];
    const prefix = typeof saved.prefix === 'string' ? saved.prefix : '';
    if (!history.length || !history.includes(prefix)) history.push(prefix);

    state.bucket = saved.bucket;
    state.prefix = prefix;
    state.sort = ['name', 'size', 'modified'].includes(saved.sort) ? saved.sort : 'name';
    state.dir = saved.dir === 'desc' ? 'desc' : 'asc';
    state.history = history;
    state.hIndex = Math.max(0, Math.min(history.length - 1,
      Number.isInteger(saved.hIndex) ? saved.hIndex : history.indexOf(prefix)));
    if (state.history[state.hIndex] !== prefix) state.hIndex = state.history.indexOf(prefix);
    return true;
  } catch {
    return false;
  }
}

let indexingTicker = null;

async function load() {
  preview.close();
  state.view = 's3';
  syncChrome();
  hideState();
  clearInterval(indexingTicker);

  if (!state.bucket) {
    grid.setModel(null, null);
    statusbar.update({ total: 0, totalBytes: 0, indexing: false, rendered: 0 });
    renderError({ kind: 'noconnection', message: 'Add a connection and a bucket to get started.' });
    return;
  }

  const model = new DirectoryModel(state.bucket, state.prefix, {
    sort: state.sort, dir: state.dir, search: state.search,
  });

  try {
    await model.init();
  } catch (err) {
    grid.setModel(null, state.bucket);
    statusbar.update({ total: 0, totalBytes: 0, indexing: false, rendered: 0 });
    renderError(err);
    return;
  }

  grid.setModel(model, state.bucket);
  statusbar.update({ total: model.total, totalBytes: model.totalBytes, indexing: model.indexing });
  await persistNavigation();
  if (model.total === 0) showState('<h2>No items</h2><p>This folder is empty.</p>');

  // Enumeration continues in the background against real S3; refresh the count
  // until it settles, which is what turns ">=N" into the exact total.
  if (model.indexing) {
    indexingTicker = setInterval(async () => {
      try {
        const p = await model.refreshTotals();
        statusbar.update({ total: p.total, totalBytes: p.totalBytes, indexing: p.indexing });
        if (!p.indexing) clearInterval(indexingTicker);
      } catch { clearInterval(indexingTicker); }
    }, 700);
  }
}

async function showEC2(region) {
  state.view = 'ec2';
  state.ec2Region = region;
  syncChrome();
  clearInterval(indexingTicker);
  grid.setModel(null, state.bucket);
  statusbar.update({ total: 0, totalBytes: 0, rendered: 0 });
  try {
    const list = await client.listInstances(region);
    if (!list.length) {
      showState(`<h2>No instances</h2><p>Nothing running in ${escapeHtml(region)}.</p>`);
      return;
    }
    const rows = list.map((i) => `<tr><td><code>${escapeHtml(i.id)}</code></td>`
      + `<td>${escapeHtml(i.name || '—')}</td><td>${escapeHtml(i.state)}</td>`
      + `<td>${escapeHtml(i.type || '')}</td><td>${escapeHtml(i.privateIp || '—')}</td></tr>`).join('');
    showState(`<h2>${escapeHtml(region)}</h2>`
      + '<table class="ec2"><thead><tr><th>Instance</th><th>Name</th><th>State</th>'
      + `<th>Type</th><th>Private IP</th></tr></thead><tbody>${rows}</tbody></table>`);
  } catch (err) {
    renderError(err);
  }
}

function syncChrome() {
  toolbar.update({
    prefix: state.prefix,
    canBack: state.hIndex > 0,
    canForward: state.hIndex < state.history.length - 1,
    sort: state.sort, dir: state.dir, search: state.search,
  });
  sidebar.update({
    view: state.view, bucket: state.bucket, ec2Region: state.ec2Region,
    connections: state.connections, buckets: state.buckets, ec2Regions: state.ec2Regions,
  });
}

/* ---------- sidebar resize ---------- */

(function resizable() {
  const el = $('resizer');
  let startX = 0, startW = 0, dragging = false;
  el.addEventListener('mousedown', (e) => {
    dragging = true;
    startX = e.clientX;
    startW = parseInt(getComputedStyle(document.documentElement).getPropertyValue('--sidebar-w'), 10);
    e.preventDefault();
  });
  window.addEventListener('mousemove', (e) => {
    if (!dragging) return;
    const w = Math.min(360, Math.max(140, startW + (e.clientX - startX)));
    document.documentElement.style.setProperty('--sidebar-w', `${w}px`);
  });
  window.addEventListener('mouseup', () => { dragging = false; });
})();

/* ---------- dev hook ---------- */

// Drives --selftest / --testadd and is handy in DevTools. Harmless: the
// renderer is sandboxed, loads no remote content, and holds no credentials.
window.__s3f = {
  state, grid, scheduler, sheet, preview,
  navigate, addConnection, addBucket, addEc2Region, refreshSidebar, load,
  ready: () => Boolean(grid.model && grid.model.total),
  counters: () => ({
    total: grid.model ? grid.model.total : 0,
    tilesInDom: document.querySelectorAll('.tile').length,
    tilesLive: grid.tiles.size,
    pooled: grid.pool.length,
    pagesHeld: grid.model ? grid.model.pages.size : 0,
    inFlight: scheduler.inFlight,
    pending: scheduler.pending,
  }),
};

/* ---------- boot ---------- */

(async function boot() {
  const cfg = await client.getConfig();
  scheduler.setMax(cfg.maxConcurrent);
  state.regions = await api.listRegions();
  state.sources = await api.listCredentialSources();

  await refreshSidebar();
  await restoreNavigation();
  await load();

  // Auto-connect from .env finishes after this point, so pick it up when main
  // says so rather than polling.
  api.onConnectionsChanged(async () => {
    await refreshSidebar();
    if (!(await restoreNavigation()) && !state.bucket && state.buckets.length) {
      state.bucket = state.buckets[0].name;
    }
    await load();
  });

  setInterval(async () => {
    try { statusbar.update({ stats: await client.getStats() }); } catch { /* ignore */ }
  }, 1000);
})();
