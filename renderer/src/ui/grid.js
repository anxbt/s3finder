/**
 * Virtualized thumbnail grid — frontend-spec.md §4.
 *
 * Must stay bounded at 692,000 items. The rules that make that true:
 *
 *  - fixed tile size, so row height never depends on content
 *  - only visible rows + OVERSCAN are in the DOM; tiles are recycled, not created
 *  - on recycle the object URL is revoked and the in-flight fetch aborted
 *  - `loading="lazy"` is never used: it is browser-managed and cannot be
 *    cancelled, so it cannot coexist with the abort behaviour above
 *
 * Memory basis: a decoded 256px thumbnail is 0.14 MB; a decoded full-size
 * 900x1600 image is 5.49 MB. If renderer memory tracks the latter while
 * scrolling, something here is broken.
 */

import { client, IMAGE_KINDS, fmtBytes } from '../data/client.js';

const OVERSCAN = 2;        // rows above and below the viewport
const SETTLE_MS = 120;     // wait for the fling to stop before queueing fetches
const PAD_X = 12;

export class GridView {
  constructor(scrollEl, sizerEl, opts = {}) {
    this.scroll = scrollEl;
    this.sizer = sizerEl;
    this.sched = opts.scheduler;
    this.onOpen = opts.onOpen || (() => {});
    this.onSelect = opts.onSelect || (() => {});
    this.onStats = opts.onStats || (() => {});

    this.model = null;
    this.bucket = null;
    this.tiles = new Map();     // itemIndex -> tile
    this.pool = [];
    this.selected = -1;
    this.metrics = { cols: 1, tileW: 140, rowH: 164 };
    this._fetchTimer = null;
    this._frame = null;

    this._onScroll = () => this.#requestRender();
    this.scroll.addEventListener('scroll', this._onScroll, { passive: true });

    this._ro = new ResizeObserver(() => { this.#measure(); this.#render(); });
    this._ro.observe(this.scroll);
  }

  setModel(model, bucket) {
    this.#releaseAll();
    this.scroll.scrollTop = 0;
    this.model = model;
    this.bucket = bucket;
    this.selected = -1;
    if (model) model.onPage = () => this.#render();
    this.#measure();
    this.#render();
  }

  destroy() {
    this.#releaseAll();
    this.scroll.removeEventListener('scroll', this._onScroll);
    this._ro.disconnect();
  }

  #measure() {
    const cs = getComputedStyle(document.documentElement);
    const tileW = parseInt(cs.getPropertyValue('--tile-w'), 10) || 140;
    const tileH = parseInt(cs.getPropertyValue('--tile-h'), 10) || 164;
    const gap = parseInt(cs.getPropertyValue('--tile-gap'), 10) || 14;
    const usable = Math.max(tileW, this.scroll.clientWidth - PAD_X * 2);
    this.metrics = {
      cols: Math.max(1, Math.floor(usable / (tileW + gap))),
      tileW: tileW + gap,
      rowH: tileH + gap,
    };
  }

  #requestRender() {
    if (this._frame) return;
    this._frame = requestAnimationFrame(() => { this._frame = null; this.#render(); });
  }

  #render() {
    const total = this.model ? this.model.total : 0;
    const { cols, rowH } = this.metrics;
    const rows = Math.ceil(total / cols);
    this.sizer.style.height = `${rows * rowH + 16}px`;

    if (!total) { this.#releaseAll(); return; }

    const top = this.scroll.scrollTop;
    const vh = this.scroll.clientHeight;
    const firstRow = Math.max(0, Math.floor(top / rowH) - OVERSCAN);
    const lastRow = Math.min(rows - 1, Math.ceil((top + vh) / rowH) + OVERSCAN);
    const from = firstRow * cols;
    const to = Math.min(total - 1, (lastRow + 1) * cols - 1);

    for (const [i, tile] of [...this.tiles]) {
      if (i < from || i > to) this.#release(i, tile);
    }
    for (let i = from; i <= to; i++) {
      const tile = this.tiles.get(i);
      if (tile) this.#sync(tile, i);
      else this.#acquire(i);
    }

    this.model.ensureRange(from, to);
    this.#scheduleFetches(from, to);
    this.onStats({ rendered: this.tiles.size, inFlight: this.sched.inFlight, pending: this.sched.pending });
  }

  #newTile() {
    const el = document.createElement('div');
    el.className = 'tile';
    el.innerHTML = '<div class="frame"></div><div class="name"></div><div class="meta"></div>';
    const tile = {
      el,
      frame: el.querySelector('.frame'),
      nameEl: el.querySelector('.name'),
      metaEl: el.querySelector('.meta'),
      img: null, url: null, key: null, index: -1, loading: false,
    };
    el.setAttribute('role', 'gridcell');
    el.addEventListener('click', () => { void this.selectIndex(tile.index, { reveal: false }); });
    el.addEventListener('dblclick', () => {
      const e = this.model && this.model.entryAt(tile.index);
      if (e) this.onOpen(e, tile.index);
    });
    this.sizer.appendChild(el);
    return tile;
  }

  #acquire(index) {
    const tile = this.pool.pop() || this.#newTile();
    tile.el.hidden = false;
    this.tiles.set(index, tile);
    this.#sync(tile, index);
  }

  /** Position and populate a tile for `index`. Cheap; runs on every render. */
  #sync(tile, index) {
    const { cols, tileW, rowH } = this.metrics;
    const row = Math.floor(index / cols);
    const col = index % cols;
    tile.el.style.transform = `translate(${PAD_X + col * tileW}px, ${row * rowH + 8}px)`;
    tile.index = index;
    tile.el.classList.toggle('sel', index === this.selected);

    const entry = this.model.entryAt(index);
    if (!entry) {
      if (tile.key !== null) this.#clearImage(tile);
      tile.key = null;
      tile.el.classList.remove('folder');
      tile.frame.innerHTML = '<div class="skel"></div>';
      tile.nameEl.textContent = '';
      tile.metaEl.textContent = '';
      return;
    }
    if (tile.key === entry.key) return;      // already showing this entry

    this.#clearImage(tile);
    tile.key = entry.key;
    tile.nameEl.textContent = entry.name;
    tile.el.classList.toggle('folder', entry.type === 'folder');

    if (entry.type === 'folder') {
      tile.frame.innerHTML = '<div class="folder-glyph"></div>';
      tile.metaEl.textContent = '';
    } else if (IMAGE_KINDS.has(entry.kind)) {
      const img = document.createElement('img');
      img.decoding = 'async';
      img.alt = '';
      tile.img = img;
      tile.frame.replaceChildren(img);
      tile.metaEl.textContent = fmtBytes(entry.size);
    } else {
      tile.frame.innerHTML = `<span class="meta">${entry.kind}</span>`;
      tile.metaEl.textContent = fmtBytes(entry.size);
    }
  }

  /** Revoke the object URL and cancel any in-flight fetch. The leak stops here. */
  #clearImage(tile) {
    if (tile.key && tile.loading) this.sched.abort(tile.key);
    tile.loading = false;
    if (tile.url) { URL.revokeObjectURL(tile.url); tile.url = null; }
    if (tile.img) { tile.img.removeAttribute('src'); tile.img = null; }
  }

  #release(index, tile) {
    this.#clearImage(tile);
    tile.key = null;
    tile.index = -1;
    tile.el.hidden = true;
    this.tiles.delete(index);
    this.pool.push(tile);
  }

  #releaseAll() {
    for (const [i, t] of [...this.tiles]) this.#release(i, t);
  }

  #scheduleFetches(from, to) {
    clearTimeout(this._fetchTimer);
    this._fetchTimer = setTimeout(() => this.#enqueue(from, to), SETTLE_MS);
  }

  /**
   * Queue thumbnails for the settled viewport, ordered by distance from its
   * centre, and drop anything still queued that has since scrolled away.
   */
  #enqueue(from, to) {
    if (!this.model) return;
    const centre = (from + to) / 2;
    const keep = new Set();

    for (let i = from; i <= to; i++) {
      const entry = this.model.entryAt(i);
      if (!entry || entry.type !== 'object' || !IMAGE_KINDS.has(entry.kind)) continue;
      keep.add(entry.key);

      const tile = this.tiles.get(i);
      if (!tile || tile.url || tile.loading) continue;

      const priority = Math.abs(i - centre);
      tile.loading = true;
      const wantKey = entry.key;

      this.sched
        .request(entry.key, priority, (rid) => client.thumbnail(this.bucket, entry, rid))
        .then((blob) => {
          // The tile may have been recycled while this was in flight.
          if (tile.key !== wantKey) return;
          tile.loading = false;
          tile.url = URL.createObjectURL(blob);
          if (tile.img) {
            tile.img.src = tile.url;
            tile.img.addEventListener('load', () => tile.img && tile.img.classList.add('in'), { once: true });
          }
        })
        .catch(() => { if (tile.key === wantKey) tile.loading = false; })
        .finally(() => this.onStats({
          rendered: this.tiles.size, inFlight: this.sched.inFlight, pending: this.sched.pending,
        }));
    }

    this.sched.abortQueuedExcept(keep);
  }

  selectedEntry() {
    return this.model && this.selected >= 0 ? this.model.entryAt(this.selected) : undefined;
  }

  selectedThumbnailUrl() {
    const tile = this.tiles.get(this.selected);
    return tile && tile.url ? tile.url : null;
  }

  async selectIndex(index, opts = {}) {
    if (!this.model || this.model.total === 0) return undefined;
    const nextIndex = Math.max(0, Math.min(this.model.total - 1, index | 0));
    const entry = await this.model.entryAtAsync(nextIndex);
    const prev = this.tiles.get(this.selected);
    if (prev) prev.el.classList.remove('sel');
    this.selected = nextIndex;
    if (opts.reveal !== false) {
      const row = Math.floor(nextIndex / this.metrics.cols);
      const top = row * this.metrics.rowH;
      const bottom = top + this.metrics.rowH;
      if (top < this.scroll.scrollTop) this.scroll.scrollTop = top;
      else if (bottom > this.scroll.scrollTop + this.scroll.clientHeight) {
        this.scroll.scrollTop = bottom - this.scroll.clientHeight;
      }
    }
    this.#render();
    const next = this.tiles.get(nextIndex);
    if (next) next.el.classList.add('sel');
    if (entry) this.onSelect(entry, nextIndex);
    return entry;
  }

  moveSelection(delta) {
    const start = this.selected < 0 ? 0 : this.selected;
    return this.selectIndex(start + delta);
  }
}
