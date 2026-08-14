'use strict';

/**
 * Electron main process — backend-spec.md §2.
 *
 * Invariant: THERE IS NO HTTP SERVER. Not on loopback, not anywhere. That is
 * what removes the CSRF / DNS-rebinding class of attack a 127.0.0.1 server
 * would expose to every web page the user visits. Verify with:
 *   lsof -iTCP -sTCP:LISTEN -P | grep -i electron
 */

const { app, BrowserWindow, shell, session, protocol, net } = require('electron');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const ipc = require('./ipc');

const isDev = process.argv.includes('--dev');
const isMac = process.platform === 'darwin';
const isFixtureMode = process.argv.some((arg) => [
  '--mock', '--selftest', '--selftest-preview', '--preview-demo', '--testadd',
].includes(arg));

// Synthetic credentials used only by --mock/self-test flows. Keep the AWS-like
// pieces split so repository secret scanners do not mistake fixtures for live
// credentials; they are joined only in the local test process.
const FIXTURE_ACCESS_KEY = ['AKIA', 'QWERTYUIOPASDFGH'].join('');
const FIXTURE_ACCESS_KEY_2 = ['AKIA', 'MNBVCXZLKJHGFDSA'].join('');
const FIXTURE_REJECT_KEY = ['AKIA', 'ZZZZRTYUIOPASDFG'].join('');
const FIXTURE_SECRET_KEY = ['abcdefghijklmnopqrst', 'uvwxyz0123456789ABCD'].join('');

const RENDERER_DIR = path.join(__dirname, '..', 'renderer');
const APP_ICON = path.join(__dirname, '..', 'assets', 'branding', 's3finder-icon.png');
const VENDOR_ROOTS = {
  '/vendor/markdown-it/': path.join(__dirname, '..', 'node_modules', 'markdown-it', 'dist'),
  '/vendor/pdfjs/': path.join(__dirname, '..', 'node_modules', 'pdfjs-dist'),
};

/**
 * The renderer is served over a custom `app://` scheme rather than file://.
 * Chromium blocks ES modules from file:// (opaque origin, CORS), so file://
 * would force the whole renderer into classic scripts and a global namespace.
 * A real scheme gives a proper origin, so ES modules and a meaningful CSP both
 * work — and it is what a shipped Electron app should do regardless.
 */
protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);

function registerAppProtocol() {
  protocol.handle('app', (request) => {
    const { pathname } = new URL(request.url);
    const rel = decodeURIComponent(pathname === '/' ? '/index.html' : pathname);
    for (const [prefix, root] of Object.entries(VENDOR_ROOTS)) {
      if (!rel.startsWith(prefix)) continue;
      const vendorRel = rel.slice(prefix.length);
      const vendorTarget = path.normalize(path.join(root, vendorRel));
      if (!vendorTarget.startsWith(root + path.sep)) {
        return new Response('Forbidden', { status: 403 });
      }
      return net.fetch(pathToFileURL(vendorTarget).toString());
    }
    const target = path.normalize(path.join(RENDERER_DIR, rel));
    // Containment check — a crafted app:// URL must not escape the renderer dir.
    if (!target.startsWith(RENDERER_DIR + path.sep)) {
      return new Response('Forbidden', { status: 403 });
    }
    return net.fetch(pathToFileURL(target).toString());
  });
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1180,
    height: 760,
    minWidth: 640,
    minHeight: 420,
    icon: APP_ICON,
    // Finder's sidebar is an NSVisualEffectView, not a flat gray rectangle.
    // Let the native sidebar material show through the renderer's translucent
    // left rail. Do not make the whole BrowserWindow transparent: on Electron
    // 43 that can drop the web-content surface after a navigation/repaint.
    backgroundColor: '#1e1e1e',
    show: false,

    // Real traffic lights on macOS rather than simulated ones. This is a
    // genuine gain over the browser-based design: the controls are the OS's,
    // so they get inactive-gray, hover glyphs and full-screen behaviour for
    // free, and cannot drift when macOS updates.
    ...(isMac
      ? {
        titleBarStyle: 'hiddenInset',
        trafficLightPosition: { x: 13, y: 8 },
        vibrancy: 'sidebar',
        visualEffectState: 'followWindow',
      }
      : { titleBarStyle: 'hidden', titleBarOverlay: { color: '#323232', symbolColor: '#d8d8d8', height: 28 } }),

    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'bridge.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      spellcheck: false,
    },
  });

  // show() alone leaves the window behind whatever had focus when the app was
  // launched from a background shell. Raise it explicitly.
  win.once('ready-to-show', () => {
    win.show();
    win.focus();
    if (isMac && app.dock) app.focus({ steal: true });
  });
  win.loadURL('app://bundle/index.html');
  if (isDev) win.webContents.openDevTools({ mode: 'detach' });

  // Surface renderer errors on stdout. Without this a thrown error in the
  // renderer is invisible to a headless test run.
  if (isDev || process.argv.some((a) => a.startsWith('--test') || a.startsWith('--selftest'))) {
    win.webContents.on('console-message', (_event, details) => {
      if (details.level === 'warning' || details.level === 'error') {
        console.error(`[renderer] ${details.sourceId}:${details.lineNumber} ${details.message}`);
      }
    });
  }

  // Hardening: the renderer may not navigate away or spawn windows. Any
  // external link opens in the real browser instead.
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });

  return win;
}

app.whenReady().then(() => {
  if (isMac && app.dock) app.dock.setIcon(APP_ICON);

  // Defence in depth: even though the renderer loads no remote content, a CSP
  // means an accidental remote reference fails loudly rather than silently.
  session.defaultSession.webRequest.onHeadersReceived((details, cb) => {
    cb({
      responseHeaders: {
        ...details.responseHeaders,
        'Content-Security-Policy': [
          "default-src 'self'; img-src 'self' blob: data:; style-src 'self' 'unsafe-inline'; "
          + "script-src 'self'; worker-src 'self'; connect-src 'self'; object-src 'none'",
        ],
      },
    });
  });

  registerAppProtocol();
  ipc.register();
  const win = createWindow();

  // Verifying credentials costs a round trip, so the window opens immediately
  // and is told once the connection lands, rather than blocking startup.
  if (!isFixtureMode) {
    ipc.autoConnect().then((summary) => {
      if (summary && !win.isDestroyed()) win.webContents.send('connections-changed');
    });
  }
  if (process.argv.includes('--selftest')) runSelfTest(win);
  if (process.argv.includes('--selftest-preview')) runPreviewSelfTest(win);
  if (process.argv.includes('--testreal-preview')) runRealPreviewSmoke(win);
  const realPreviewHold = process.argv.find((arg) => arg.startsWith('--testreal-preview-hold='));
  if (realPreviewHold) runRealPreviewHold(win, realPreviewHold.split('=')[1] || 'image');
  if (process.argv.includes('--preview-demo')) runPreviewDemo(win);
  if (process.argv.includes('--testadd')) runAddFlowTest(win);
  if (process.argv.includes('--probe')) runProbe(win);
  if (process.argv.includes('--watch')) runWatch(win);
  if (process.argv.includes('--testreal')) runRealTest(win);

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (!isMac) app.quit();
});

/**
 * `npm start -- --testreal -- <profile> <bucket>` — end-to-end against REAL AWS.
 *
 * Read-only: lists prefixes, fetches a few thumbnails, checks the ETag cache.
 * Uses a `~/.aws/credentials` profile, so no secret is typed or logged.
 */
async function runRealTest(win) {
  const argv = process.argv.slice(2).filter((a) => !a.startsWith('--'));
  const PROFILE = argv[0] || 'intelgrader';
  const BUCKET = argv[1] || 'intelgrader-shared-data-bucket';
  const wc = win.webContents;
  const run = (js) => wc.executeJavaScript(js, true);
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const results = [];

  try {
    await new Promise((r) => wc.once('did-finish-load', r));
    await wait(600);

    const sources = await run('window.__s3f.state.sources');
    results.push({ step: 'credential sources discovered', ok: sources.profiles.includes(PROFILE),
      detail: `profiles: ${sources.profiles.join(', ')} | .env key: ${sources.env.hasKey}` });

    const conn = await run(`window.s3finder.addConnection({
      source: 'profile', profile: ${JSON.stringify(PROFILE)}, region: 'ap-south-1' })`);
    results.push({ step: 'sts:GetCallerIdentity via profile', ok: Boolean(conn && conn.identity),
      detail: `${conn.identity} (${conn.accessKeyIdMasked})` });

    const t0 = Date.now();
    const bucket = await run(`window.s3finder.addBucket({
      name: ${JSON.stringify(BUCKET)}, region: 'auto', connectionId: ${JSON.stringify(conn.id)} })`);
    results.push({ step: 'bucket region auto-detected', ok: Boolean(bucket.region),
      detail: `${bucket.region} in ${Date.now() - t0} ms` });

    await run('(async () => { await window.__s3f.refreshSidebar(); await window.__s3f.load(); })()');
    await wait(1500);
    const top = await run(`(() => [...document.querySelectorAll('.tile .name')].map(e => e.textContent))()`);
    results.push({ step: 'real top-level listing', ok: top.length > 0,
      detail: top.join(', ') || 'EMPTY' });

    // The measured scale case: 12,946 objects.
    const TRAIN = 'datasets/local-archive/2026-08-12/diabolikv3-atomic-clean-20260723/'
                + 'files/dataset_rfdetr_768/train/';
    const tEnum = Date.now();
    await run(`window.__s3f.navigate(${JSON.stringify(TRAIN)})`);
    let counters = { total: 0 };
    for (let i = 0; i < 90; i++) {
      await wait(500);
      // Wait for the model to actually BE the new prefix — sampling too early
      // reads the previous directory and reports a bogus total.
      const st = await run(`(() => { const m = window.__s3f.grid.model;
        return m ? { prefix: m.prefix, indexing: m.indexing, total: m.total } : null; })()`);
      if (!st || st.prefix !== TRAIN) continue;
      counters = await run('window.__s3f.counters()');
      if (!st.indexing && st.total > 0) break;
    }
    results.push({ step: 'enumerated the 12,946-object prefix',
      ok: counters.total === 12946,
      detail: `${counters.total} objects in ${((Date.now() - tEnum) / 1000).toFixed(1)} s` });
    results.push({ step: 'virtualization holds on real data',
      ok: counters.tilesInDom < 200 && counters.inFlight <= 8,
      detail: `${counters.tilesInDom} tiles, ${counters.inFlight} in flight, ${counters.pagesHeld} pages` });

    // Thumbnails: fetched once, then served from the ETag cache.
    await wait(9000);
    const s1 = await run('window.s3finder.getStats()');
    const painted = await run(`(() => [...document.querySelectorAll('.tile img')]
      .filter(i => i.src && i.naturalWidth > 0).length)()`);
    results.push({ step: 'real thumbnails rendered', ok: painted > 0,
      detail: `${painted} painted, ${s1.objectGets} GETs, ${(s1.bytesFetched / 1048576).toFixed(1)} MB, `
        + `${(s1.cacheBytes / 1024).toFixed(0)} KB cached` });

    await run("window.__s3f.navigate('')"); await wait(1200);
    await run(`window.__s3f.navigate(${JSON.stringify(TRAIN)})`); await wait(6000);
    const s2 = await run('window.s3finder.getStats()');
    results.push({ step: 'ETag cache avoids refetching', ok: s2.cacheHits > 0,
      detail: `${s2.cacheHits} hits, GETs ${s1.objectGets} -> ${s2.objectGets}` });

    console.log(`\n=== SELF TEST: real AWS (profile ${PROFILE}, bucket ${BUCKET}) ===`);
    console.table(results);
    console.log(results.every((r) => r.ok) ? 'PASS\n' : 'FAIL\n');
  } catch (err) {
    console.error('real test failed:', err);
  } finally {
    app.exit(0);
  }
}

/**
 * `npm start -- --watch` — leaves the window open and reports what it is
 * showing every few seconds. For diagnosing "I see nothing" without guessing.
 */
async function runWatch(win) {
  const wc = win.webContents;
  await new Promise((r) => wc.once('did-finish-load', r));
  let n = 0;
  const timer = setInterval(async () => {
    if (win.isDestroyed()) return clearInterval(timer);
    try {
      const s = await wc.executeJavaScript(`(() => {
        const st = document.getElementById('state');
        return {
          conns: window.__s3f.state.connections.length,
          buckets: window.__s3f.state.buckets.map(b => b.name),
          bucket: window.__s3f.state.bucket,
          prefix: window.__s3f.state.prefix,
          tiles: document.querySelectorAll('.tile').length,
          names: [...document.querySelectorAll('.tile .name')].slice(0,6).map(e => e.textContent),
          overlay: st.hidden ? null : st.textContent.trim().slice(0, 60),
        };
      })()`, true);
      console.log(`[watch ${++n}] conns=${s.conns} buckets=[${s.buckets}] `
        + `bucket=${s.bucket} prefix="${s.prefix}" tiles=${s.tiles} `
        + `names=[${s.names}] overlay=${s.overlay === null ? 'none' : JSON.stringify(s.overlay)}`);
    } catch (err) {
      console.log(`[watch] read failed: ${err && err.message}`);
    }
  }, 3000);
}

/** `npm start -- --probe` — dumps what the default view actually renders. */
async function runProbe(win) {
  const wc = win.webContents;
  try {
    await new Promise((r) => wc.once('did-finish-load', r));
    // Long enough for auto-connect (STS + GetBucketLocation + first listing).
    await new Promise((r) => setTimeout(r, 9000));
    const out = await wc.executeJavaScript(`(() => {
      const stateEl = document.getElementById('state');
      const tiles = [...document.querySelectorAll('.tile')];
      return {
        connections: window.__s3f.state.connections.map(c =>
          ({ name: c.name, identity: c.identity, key: c.accessKeyIdMasked, source: c.source, region: c.region })),
        buckets: window.__s3f.state.buckets.map(b => b.name + ' (' + b.region + ')'),
        bucket: window.__s3f.state.bucket,
        prefix: window.__s3f.state.prefix,
        modelTotal: window.__s3f.grid.model ? window.__s3f.grid.model.total : null,
        tilesInDom: tiles.length,
        tileNames: tiles.slice(0, 8).map(t => t.querySelector('.name').textContent),
        stateOverlayVisible: !stateEl.hidden,
        stateOverlayText: stateEl.hidden ? null : stateEl.textContent.trim().slice(0, 80),
        sidebarGroups: [...document.querySelectorAll('.sb-group-name')].map(e => e.textContent),
      };
    })()`, true);
    console.log('\n=== PROBE: default view ===');
    console.log(JSON.stringify(out, null, 2));
  } catch (err) {
    console.error('probe failed:', err);
  } finally {
    app.exit(0);
  }
}

/**
 * `npm start -- --testadd` — drives the add-connection / add-bucket /
 * add-region sheets and checks that validation, the rejected-credentials path,
 * and the success path all behave. Credentials below are obviously synthetic.
 */
async function runAddFlowTest(win) {
  const wc = win.webContents;
  const run = (js) => wc.executeJavaScript(js, true);
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const results = [];

  /**
   * Set sheet inputs BY FIELD NAME, not position — the Source picker rerenders
   * the form, so positions shift. Returns the field names actually present, so
   * a test can assert the form's shape as well as its behaviour.
   */
  const set = (values) => run(`(() => {
    const v = ${JSON.stringify(values)};
    for (const [name, val] of Object.entries(v)) {
      const el = document.querySelector('.sheet-fields [data-field="' + name + '"]');
      if (!el) continue;
      el.value = val;
      el.dispatchEvent(new Event('input', {bubbles:true}));
      el.dispatchEvent(new Event('change', {bubbles:true}));
    }
    return [...document.querySelectorAll('.sheet-fields [data-field]')].map(e => e.dataset.field);
  })()`);

  const submit = () => run("document.querySelector('.sheet .primary').click(); true");

  /** Set fields, then submit. Applied twice: a rerender can reveal new inputs. */
  const fill = async (values) => {
    await set(values);
    const names = await set(values);
    await submit();
    return names;
  };

  const sheetError = () => run(`(() => { const e = document.querySelector('.sheet-error');
    return e && !e.hidden ? e.textContent : null; })()`);
  const sheetOpen = () => run("Boolean(document.querySelector('.sheet'))");

  try {
    await new Promise((r) => wc.once('did-finish-load', r));
    await wait(700);

    const GOOD_KEY = FIXTURE_ACCESS_KEY;
    const KEY2 = FIXTURE_ACCESS_KEY_2;
    const BAD_KEY = 'AKIATOOSHORT';
    const REJECT_KEY = FIXTURE_REJECT_KEY;
    const SECRET = FIXTURE_SECRET_KEY;

    // 0. Nothing invented: with no connection, the content area must prompt,
    //    never show fixture folders.
    const boot = await run(`(() => { const s = document.getElementById('state');
      return { hidden: s.hidden, text: (s.textContent||'').slice(0, 40),
               tiles: document.querySelectorAll('.tile').length }; })()`);
    results.push({
      step: 'no connection -> prompt, not fake data',
      ok: !boot.hidden && boot.tiles === 0,
      detail: `${boot.tiles} tiles, "${boot.text.trim()}"`,
    });

    // 1. FIRST RUN: with no connection yet, Add Bucket must also collect
    //    credentials — a bucket name alone is useless without them.
    //    Note the `void`: these return a promise that only settles when the
    //    sheet closes, and executeJavaScript awaits returned promises.
    await run('void window.__s3f.addBucket(); true'); await wait(250);
    //    Credential fields are namespaced `conn_` so they cannot collide with
    //    the bucket's own `name` and `region`.
    const names = await fill({
      name: 'my-first-bucket', region: 'auto',
      conn_source: 'keys', conn_name: 'intelgrader',
      conn_accessKeyId: GOOD_KEY, conn_secretAccessKey: SECRET, conn_sessionToken: '',
    });
    await wait(1500);
    const c0 = await run('window.__s3f.state.connections');
    const b0 = await run('window.__s3f.state.buckets');
    results.push({
      step: 'first run: bucket + credentials in one sheet',
      ok: names.includes('conn_accessKeyId') && names.includes('name')
        && c0.length === 1 && b0.some((b) => b.name === 'my-first-bucket'),
      detail: `${names.length} fields -> conn "${c0[0] ? c0[0].name : '-'}" + bucket`,
    });

    // 2. Client-side validation should reject a malformed key with no round trip.
    await run('void window.__s3f.addConnection(); true'); await wait(250);
    await fill({ name: 'test', accessKeyId: BAD_KEY, secretAccessKey: SECRET });
    await wait(300);
    results.push({ step: 'malformed key rejected', ok: Boolean(await sheetError()),
      detail: (await sheetError() || '').slice(0, 52) });

    // 3. A well-formed but rejected key must surface the verify failure.
    await fill({ name: 'test', accessKeyId: REJECT_KEY, secretAccessKey: SECRET });
    await wait(1100);
    results.push({ step: 'bad credentials rejected', ok: Boolean(await sheetError()),
      detail: (await sheetError() || '').slice(0, 52) });

    // 4. Valid credentials: sheet closes, a second connection lands in the sidebar.
    await fill({ name: 'second-account', accessKeyId: KEY2, secretAccessKey: SECRET });
    await wait(1200);
    const closed = !(await sheetOpen());
    const conns = await run('window.__s3f.state.connections');
    results.push({ step: 'second connection added', ok: closed && conns.length === 2,
      detail: conns[1] ? `${conns[1].name} ${conns[1].accessKeyIdMasked}` : 'none' });

    // 5. The public view must carry no secret material.
    const leaked = conns.some((c) => JSON.stringify(c).includes(SECRET)
      || JSON.stringify(c).includes(GOOD_KEY) || JSON.stringify(c).includes(KEY2));
    results.push({ step: 'no secret crosses the bridge', ok: !leaked,
      detail: leaked ? 'LEAK' : 'masked only' });

    // 6. With connections present, the bucket sheet collapses to a picker.
    await run('void window.__s3f.addBucket(); true'); await wait(250);
    const names2 = await fill({ name: 'my-test-bucket', region: 'auto' });
    results.push({
      step: 'later runs: credentials collapse to a picker',
      ok: names2.includes('connectionId') && !names2.includes('accessKeyId'),
      detail: `${names2.length} fields: ${names2.join(', ')}`,
    });
    await wait(700);
    const buckets = await run('window.__s3f.state.buckets');
    const added = buckets.find((b) => b.name === 'my-test-bucket');
    results.push({ step: 'bucket added by name', ok: Boolean(added),
      detail: added ? `region ${added.region}` : 'missing' });

    // 7. Add an EC2 region.
    await run('void window.__s3f.addEc2Region(); true'); await wait(250);
    await fill({ region: 'eu-west-1' }); await wait(600);
    const regions = await run('window.__s3f.state.ec2Regions');
    results.push({ step: 'EC2 region added', ok: regions.length === 1,
      detail: regions.map((r) => r.region).join(', ') || 'none' });

    // 8. Sidebar shows no invented favourites — only what was added.
    const sb = await run(`(() => ({
      sections: [...document.querySelectorAll('.sb-section')].map(e => e.textContent.trim()),
      groups: [...document.querySelectorAll('.sb-group-name')].map(e => e.textContent),
      items: [...document.querySelectorAll('.sb-item .sb-label')].map(e => e.textContent),
    }))()`);
    const invented = sb.items.filter((t) => /Bucket root|Datasets|train \(/.test(t));
    const onlyOurs = sb.groups.every((g) => g === 'intelgrader' || g === 'second-account');
    results.push({
      step: 'sidebar has no invented favourites',
      ok: invented.length === 0 && onlyOurs && sb.groups.length > 0,
      detail: `groups ${[...new Set(sb.groups)].join('+')}; items ${sb.items.join(', ') || 'none'}`,
    });

    console.log('\n=== SELF TEST: add flows ===');
    console.table(results);
    console.log(results.every((r) => r.ok) ? 'PASS\n' : 'FAIL\n');
  } catch (err) {
    console.error('add-flow test failed:', err);
  } finally {
    app.exit(0);
  }
}

/**
 * `npm start -- --selftest` — checks the virtualization contract
 * (frontend-spec.md §4, §10) against the 12,946-object directory and exits.
 * Asserting bounded DOM growth is worthless; measuring it is not.
 */
async function runSelfTest(win) {
  const TRAIN = 'datasets/local-archive/2026-08-12/diabolikv3-atomic-clean-20260723/'
              + 'files/dataset_rfdetr_768/train/';
  const wc = win.webContents;
  const run = (js) => wc.executeJavaScript(js, true);
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  try {
    await new Promise((r) => wc.once('did-finish-load', r));
    await wait(600);

    // The app shows nothing without a connection, by design — so seed one.
    // Under --mock these credentials are synthetic and never leave the process.
    await run(`(async () => {
      const c = await window.s3finder.addConnection({
        source: 'keys', name: 'selftest',
        accessKeyId: ${JSON.stringify(FIXTURE_ACCESS_KEY)},
        secretAccessKey: ${JSON.stringify(FIXTURE_SECRET_KEY)},
        region: 'ap-south-1',
      });
      await window.s3finder.addBucket({ name: 'selftest-bucket', region: 'ap-south-1', connectionId: c.id });
      await window.__s3f.refreshSidebar();
      await window.__s3f.load();
      return true;
    })()`);
    await wait(600);

    const paint = await run(`(() => {
      const overlay = document.getElementById('state');
      const tile = document.querySelector('.tile:not([hidden])');
      if (!tile) return { ok: false, detail: 'no live tile' };
      const r = tile.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      const ok = getComputedStyle(overlay).display === 'none'
        && r.width > 0 && r.height > 0 && (hit === tile || tile.contains(hit));
      return { ok, detail: 'overlay=' + getComputedStyle(overlay).display
        + ', tile=' + Math.round(r.width) + 'x' + Math.round(r.height)
        + ', hit=' + (hit && hit.className) };
    })()`);
    console.log('initial grid paint/hit-test: %s (%s)', paint.ok ? 'PASS' : 'FAIL', paint.detail);

    await run(`window.__s3f.navigate(${JSON.stringify(TRAIN)})`);
    for (let i = 0; i < 40 && !(await run('window.__s3f.ready()')); i++) await wait(100);

    const rows = [];
    const positions = [0, 0.25, 0.5, 0.75, 1];
    for (const p of positions) {
      await run(`(() => { const s = document.getElementById('scroll');
        s.scrollTop = (s.scrollHeight - s.clientHeight) * ${p}; })()`);
      await wait(450);
      rows.push({ at: `${Math.round(p * 100)}%`, ...(await run('window.__s3f.counters()')) });
    }

    // Scroll back to the top: object URLs should have been revoked on the way.
    await run("document.getElementById('scroll').scrollTop = 0");
    await wait(700);
    const final = await run('window.__s3f.counters()');
    const heap = await run('performance.memory ? Math.round(performance.memory.usedJSHeapSize/1048576) : -1');

    console.log('\n=== SELF TEST: virtualization at %d items ===', final.total);
    console.table(rows);
    console.log('after scrolling back to top:', final);
    console.log('renderer JS heap: %d MB', heap);

    const maxDom = Math.max(...rows.map((r) => r.tilesInDom), final.tilesInDom);
    const maxFlight = Math.max(...rows.map((r) => r.inFlight));
    console.log('\nDOM tiles peak: %d (contract: bounded, < 200)', maxDom);
    console.log('in-flight peak: %d (contract: <= maxConcurrent = 8)', maxFlight);
    console.log('pages held:     %d of %d (windowed paging holds a subset)',
      final.pagesHeld, Math.ceil(final.total / 200));
    console.log('%s\n', paint.ok && maxDom < 200 && maxFlight <= 8 ? 'PASS' : 'FAIL');
  } catch (err) {
    console.error('self test failed:', err);
  } finally {
    app.exit(0);
  }
}

async function seedPreviewShowcase(win) {
  const wc = win.webContents;
  const run = (js) => wc.executeJavaScript(js, true);
  await new Promise((resolve) => wc.once('did-finish-load', resolve));
  await run(`(async () => {
    const existing = window.__s3f.state.connections[0];
    const connection = existing || await window.s3finder.addConnection({
      source: 'keys', name: 'preview-demo',
      accessKeyId: ${JSON.stringify(FIXTURE_ACCESS_KEY)},
      secretAccessKey: ${JSON.stringify(FIXTURE_SECRET_KEY)},
      region: 'ap-south-1',
    });
    if (!window.__s3f.state.buckets.some((bucket) => bucket.name === 'preview-demo-bucket')) {
      await window.s3finder.addBucket({
        name: 'preview-demo-bucket', region: 'ap-south-1', connectionId: connection.id,
      });
    }
    await window.__s3f.refreshSidebar();
    window.__s3f.state.bucket = 'preview-demo-bucket';
    window.__s3f.navigate('preview-showcase/');
    return true;
  })()`);

  for (let i = 0; i < 50; i++) {
    const ready = await run(`Boolean(window.__s3f.grid.model
      && window.__s3f.grid.model.prefix === 'preview-showcase/'
      && window.__s3f.grid.model.total === 6)`);
    if (ready) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('Preview showcase did not finish loading.');
}

/** Leave a safe mock Markdown preview open for manual and Computer Use QA. */
async function runPreviewDemo(win) {
  const run = (js) => win.webContents.executeJavaScript(js, true);
  try {
    await seedPreviewShowcase(win);
    await run(`(async () => {
      const model = window.__s3f.grid.model;
      for (let i = 0; i < model.total; i++) {
        const entry = await model.entryAtAsync(i);
        if (entry.name === 'README.md') {
          await window.__s3f.grid.selectIndex(i);
          await window.__s3f.preview.open(entry, i, false);
          break;
        }
      }
      return true;
    })()`);
    win.setTitle('S3Finder Preview Demo');
    win.setAlwaysOnTop(true, 'floating');
    win.show();
    win.focus();
    win.moveTop();
    if (isMac && app.dock) app.focus({ steal: true });
    console.log('preview demo ready');

    if (process.argv.includes('--capture-preview')) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      const markdownCapture = await win.webContents.capturePage();
      const markdownPath = path.join(app.getPath('temp'), 's3finder-quicklook-markdown.png');
      await fsp.writeFile(markdownPath, markdownCapture.toPNG());

      await run(`document.querySelector('[data-mode="source"]').click(); true`);
      await new Promise((resolve) => setTimeout(resolve, 150));
      const sourceCapture = await win.webContents.capturePage();
      const sourcePath = path.join(app.getPath('temp'), 's3finder-quicklook-markdown-source.png');
      await fsp.writeFile(sourcePath, sourceCapture.toPNG());

      await run(`(async () => {
        const model = window.__s3f.grid.model;
        for (let i = 0; i < model.total; i++) {
          const entry = await model.entryAtAsync(i);
          if (entry.name === 'hero-one.png') {
            await window.__s3f.grid.selectIndex(i);
            await window.__s3f.preview.open(entry, i, true);
            break;
          }
        }
        return true;
      })()`);
      await new Promise((resolve) => setTimeout(resolve, 900));
      const galleryCapture = await win.webContents.capturePage();
      const galleryPath = path.join(app.getPath('temp'), 's3finder-quicklook-gallery.png');
      await fsp.writeFile(galleryPath, galleryCapture.toPNG());
      console.log(`preview captures: ${markdownPath}, ${sourcePath}, ${galleryPath}`);
    }
  } catch (error) {
    console.error('preview demo failed:', error);
  }
}

/**
 * `npm start -- --selftest-preview` — exercises the complete Quick Look path
 * through the sandboxed preload bridge without credentials or network access.
 */
async function runPreviewSelfTest(win) {
  const wc = win.webContents;
  const run = (js) => wc.executeJavaScript(js, true);
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const results = [];

  try {
    await seedPreviewShowcase(win);
    await wait(250);

    await run(`(async () => {
      const model = window.__s3f.grid.model;
      for (let i = 0; i < model.total; i++) {
        const entry = await model.entryAtAsync(i);
        if (entry.name === 'README.md') return window.__s3f.grid.selectIndex(i);
      }
    })()`);
    await run(`document.dispatchEvent(new KeyboardEvent('keydown', {
      code: 'Space', key: ' ', bubbles: true, cancelable: true,
    })); true`);
    await wait(500);
    const markdown = await run(`(() => ({
      open: !document.getElementById('preview').hidden,
      rendered: Boolean(document.querySelector('.ql-document')),
      sourceToggle: Boolean(document.querySelector('[data-mode="source"]')),
      scriptNode: Boolean(document.querySelector('.ql-document script')),
      injected: Boolean(window.previewInjected),
      escapedProbe: document.querySelector('.ql-document')?.textContent.includes('<script>') || false,
    }))()`);
    results.push({
      step: 'Space opens safe rendered Markdown',
      ok: markdown.open && markdown.rendered && markdown.sourceToggle
        && !markdown.scriptNode && !markdown.injected && markdown.escapedProbe,
      detail: JSON.stringify(markdown),
    });

    await run(`document.dispatchEvent(new KeyboardEvent('keydown', {
      code: 'Space', key: ' ', repeat: true, bubbles: true, cancelable: true,
    })); true`);
    await wait(80);
    const repeatOpen = await run(`!document.getElementById('preview').hidden`);
    results.push({ step: 'key repeat is ignored', ok: repeatOpen, detail: `open=${repeatOpen}` });

    await run(`document.querySelector('[data-mode="source"]').click(); true`);
    const source = await run(`(() => ({
      visible: Boolean(document.querySelector('.ql-source')),
      literalScript: document.querySelector('.ql-source')?.textContent.includes('<script>') || false,
    }))()`);
    results.push({
      step: 'Markdown source toggle preserves literal source',
      ok: source.visible && source.literalScript,
      detail: JSON.stringify(source),
    });

    await run(`document.dispatchEvent(new KeyboardEvent('keydown', {
      code: 'Space', key: ' ', bubbles: true, cancelable: true,
    })); true`);
    await wait(80);
    const toggledClosed = await run(`document.getElementById('preview').hidden`);
    results.push({ step: 'second Space closes', ok: toggledClosed, detail: `closed=${toggledClosed}` });

    const formGuard = await run(`(async () => {
      const search = document.querySelector('input[type="search"]') || document.querySelector('.search input');
      if (!search) return { found: false, stayedClosed: false };
      search.focus();
      search.dispatchEvent(new KeyboardEvent('keydown', {
        code: 'Space', key: ' ', bubbles: true, cancelable: true,
      }));
      await new Promise((resolve) => setTimeout(resolve, 30));
      search.blur();
      return { found: true, stayedClosed: document.getElementById('preview').hidden };
    })()`);
    results.push({
      step: 'Space is ignored while typing',
      ok: formGuard.found && formGuard.stayedClosed,
      detail: JSON.stringify(formGuard),
    });

    await run(`(async () => {
      const model = window.__s3f.grid.model;
      for (let i = 0; i < model.total; i++) {
        const entry = await model.entryAtAsync(i);
        if (entry.name === 'hero-one.png') {
          await window.__s3f.grid.selectIndex(i);
          return window.__s3f.preview.open(entry, i, true);
        }
      }
    })()`);
    await wait(900);
    const galleryBefore = await run(`(() => ({
      open: !document.getElementById('preview').hidden,
      image: Boolean(document.querySelector('.ql-image-content canvas, .ql-image-content img')),
      filmstrip: !document.querySelector('.ql-filmstrip').hidden,
      filmItems: document.querySelectorAll('.ql-film-item').length,
      name: document.querySelector('.ql-name').textContent,
    }))()`);
    await run(`document.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'ArrowRight', code: 'ArrowRight', bubbles: true, cancelable: true,
    })); true`);
    await wait(700);
    const galleryAfter = await run(`document.querySelector('.ql-name').textContent`);
    results.push({
      step: 'double-click gallery path renders and navigates images',
      ok: galleryBefore.open && galleryBefore.image && galleryBefore.filmstrip
        && galleryBefore.filmItems === 2 && galleryAfter === 'hero-two.png',
      detail: `${JSON.stringify(galleryBefore)} -> ${galleryAfter}`,
    });

    const beforePdf = await run(`window.s3finder.getStats()`);
    await run(`(async () => {
      const model = window.__s3f.grid.model;
      for (let i = 0; i < model.total; i++) {
        const entry = await model.entryAtAsync(i);
        if (entry.name === 'guide.pdf') {
          await window.__s3f.grid.selectIndex(i);
          return window.__s3f.preview.open(entry, i, false);
        }
      }
    })()`);
    for (let i = 0; i < 40; i++) {
      if (await run(`Boolean(document.querySelector('.ql-pdf-page canvas, .ql-error'))`)) break;
      await wait(100);
    }
    const pdf = await run(`(() => ({
      canvasCount: document.querySelectorAll('.ql-pdf-page canvas').length,
      pageCount: document.querySelectorAll('.ql-pdf-page').length,
      error: document.querySelector('.ql-error')?.textContent || '',
    }))()`);
    const afterPdf = await run(`window.s3finder.getStats()`);
    results.push({
      step: 'PDF.js range-loads and keeps bounded page canvases',
      ok: pdf.pageCount === 1 && pdf.canvasCount === 1 && !pdf.error
        && afterPdf.objectGets - beforePdf.objectGets >= 2,
      detail: `${JSON.stringify(pdf)}, GETs +${afterPdf.objectGets - beforePdf.objectGets}`,
    });

    await run(`document.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Escape', code: 'Escape', bubbles: true, cancelable: true,
    })); true`);
    const escaped = await run(`document.getElementById('preview').hidden`);
    results.push({ step: 'Escape closes and cleans up', ok: escaped, detail: `closed=${escaped}` });

    const stats = await run(`window.s3finder.getStats()`);
    results.push({
      step: 'preview traffic uses the bridge',
      ok: stats.objectGets > 0 && stats.bytesFetched > 0,
      detail: `${stats.objectGets} GETs, ${stats.bytesFetched} bytes`,
    });

    console.log('\n=== SELF TEST: cross-platform Quick Look ===');
    console.table(results);
    const passed = results.every((result) => result.ok);
    console.log(passed ? 'PASS\n' : 'FAIL\n');
    app.exit(passed ? 0 : 1);
  } catch (error) {
    console.error('preview self-test failed:', error);
    app.exit(1);
  }
}

/**
 * Read-only live S3 smoke for the foreground preview path and offline cache.
 * It uses the normal .env auto-connect, never logs credentials, and removes
 * the in-memory connection only after the first preview is fully cached.
 */
async function runRealPreviewSmoke(win) {
  const wc = win.webContents;
  const run = (js) => wc.executeJavaScript(js, true);
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const results = [];

  try {
    await new Promise((resolve) => wc.once('did-finish-load', resolve));
    let ready = false;
    for (let i = 0; i < 120; i++) {
      ready = await run(`Boolean(window.__s3f.state.connections.length
        && window.__s3f.state.bucket && window.__s3f.grid.model
        && window.__s3f.grid.model.total)`);
      if (ready) break;
      await wait(250);
    }
    if (!ready) throw new Error('The .env connection or restored S3 directory did not become ready.');

    const picked = await run(`(async () => {
      const model = window.__s3f.grid.model;
      const previewable = /\\.(?:jpe?g|png|webp|gif|bmp|md|markdown|pdf|json|txt|py|rs|js|ts|ya?ml|toml|csv|xml|sql|log)$/i;
      for (let i = 0; i < Math.min(model.total, 400); i++) {
        const entry = await model.entryAtAsync(i);
        if (entry?.type === 'object' && entry.size <= 64 * 1024 * 1024 && previewable.test(entry.name)) {
          await window.__s3f.grid.selectIndex(i);
          await window.__s3f.preview.open(entry, i, false);
          return { index: i, name: entry.name, key: entry.key, kind: entry.kind };
        }
      }
      return null;
    })()`);
    if (!picked) throw new Error('No previewable object was found in the first 400 current entries.');

    const first = await run(`(() => ({
      error: document.querySelector('.ql-error')?.textContent || '',
      rendered: Boolean(document.querySelector('.ql-image-content canvas, .ql-image-content img, .ql-document, .ql-source, .ql-pdf-page canvas')),
    }))()`);
    const beforeOffline = await run(`window.s3finder.getStats()`);
    results.push({
      step: 'live S3 object previewed read-only',
      ok: first.rendered && !first.error,
      detail: `${picked.name} (${picked.kind})`,
    });

    const offline = await run(`(async () => {
      const entry = await window.__s3f.grid.model.entryAtAsync(${picked.index});
      window.__s3f.preview.close();
      const connection = window.__s3f.state.connections[0];
      await window.s3finder.removeConnection(connection.id);
      await window.__s3f.preview.open(entry, ${picked.index}, false);
      return {
        error: document.querySelector('.ql-error')?.textContent || '',
        rendered: Boolean(document.querySelector('.ql-image-content canvas, .ql-image-content img, .ql-document, .ql-source, .ql-pdf-page canvas')),
      };
    })()`);
    const afterOffline = await run(`window.s3finder.getStats()`);
    results.push({
      step: 'same preview reopens after disconnect from ETag cache',
      ok: offline.rendered && !offline.error
        && afterOffline.previewCacheHits > beforeOffline.previewCacheHits,
      detail: `preview cache hits ${beforeOffline.previewCacheHits} -> ${afterOffline.previewCacheHits}`,
    });

    console.log('\n=== SMOKE TEST: live S3 Quick Look ===');
    console.table(results);
    const passed = results.every((result) => result.ok);
    console.log(passed ? 'PASS\n' : 'FAIL\n');
    app.exit(passed ? 0 : 1);
  } catch (error) {
    console.error('live preview smoke failed:', error && error.message ? error.message : error);
    app.exit(1);
  }
}

/**
 * Opens a real S3 object and keeps the window alive for Computer Use QA.
 * Supported kinds are image, json, and pdf. This is deliberately not fixture
 * mode: it waits for the normal .env auto-connect and exercises the real bridge.
 */
async function runRealPreviewHold(win, requestedKind) {
  const wc = win.webContents;
  const run = (js) => wc.executeJavaScript(js, true);
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const kind = ['image', 'json', 'pdf'].includes(requestedKind) ? requestedKind : 'image';

  try {
    await new Promise((resolve) => wc.once('did-finish-load', resolve));
    let ready = false;
    for (let i = 0; i < 120; i++) {
      ready = await run(`Boolean(window.__s3f.state.connections.length
        && window.__s3f.state.bucket && window.__s3f.grid.model
        && window.__s3f.grid.model.total)`);
      if (ready) break;
      await wait(250);
    }
    if (!ready) throw new Error('The live bucket did not become ready.');
    // `connections-changed` triggers one final renderer reload after the main
    // process auto-connects. Let that settle before opening the held preview,
    // otherwise the reload can close a preview that was just rendered.
    await wait(1200);

    const targetPrefix = kind === 'pdf'
      ? 'datasets/cbse-pdfs/'
      : 'datasets/local-archive/2026-08-12/diabolikv3-atomic-clean-20260723/'
        + 'files/dataset_rfdetr_768/train/';
    await run(`window.__s3f.navigate(${JSON.stringify(targetPrefix)}); true`);
    for (let i = 0; i < 120; i++) {
      const prefixReady = await run(`Boolean(window.__s3f.grid.model
        && window.__s3f.grid.model.prefix === ${JSON.stringify(targetPrefix)}
        && window.__s3f.grid.model.total)`);
      if (prefixReady) break;
      await wait(250);
    }

    const pattern = kind === 'image'
      ? '\\.(?:jpe?g|png|webp|gif|bmp)$'
      : kind === 'pdf' ? '\\.pdf$' : '\\.json$';
    const picked = await run(`(async () => {
      const model = window.__s3f.grid.model;
      const wanted = new RegExp(${JSON.stringify(pattern)}, 'i');
      for (let i = 0; i < Math.min(model.total, 800); i++) {
        const entry = await model.entryAtAsync(i);
        if (entry?.type === 'object' && entry.size <= 64 * 1024 * 1024 && wanted.test(entry.name)) {
          await window.__s3f.grid.selectIndex(i);
          await window.__s3f.preview.open(entry, i, ${kind === 'image'});
          return { name: entry.name, key: entry.key, size: entry.size, index: i };
        }
      }
      return null;
    })()`);
    if (!picked) throw new Error(`No real ${kind} object was found in the selected prefix.`);

    win.setTitle(`S3Finder Real ${kind.toUpperCase()} QA`);
    win.setAlwaysOnTop(true, 'floating');
    win.show();
    win.focus();
    win.moveTop();
    if (isMac && app.dock) app.focus({ steal: true });
    console.log(`[real-preview-hold] ${kind}: ${picked.key} (${picked.size} bytes)`);
  } catch (error) {
    console.error('real preview hold failed:', error && error.message ? error.message : error);
  }
}
