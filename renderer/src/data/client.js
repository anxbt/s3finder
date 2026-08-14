/**
 * DataClient + scheduler — frontend-spec.md §5, §7.
 *
 * The renderer's entire view of the backend is `window.s3finder`, exposed by
 * the preload bridge. Nothing here knows whether the data behind it is the mock
 * source or real S3 — that is the point.
 */

const api = window.s3finder;

/**
 * Priority scheduler.
 *
 * Bandwidth is the binding constraint (2.4 MB/s measured), so every byte spent
 * on an off-screen tile directly delays an on-screen one. Scheduling is the
 * design, not an optimization:
 *
 *  - priority is distance from the viewport centre, recomputed on scroll
 *  - single-flight: a second request for the same id joins the first
 *  - abort actually cancels the work in main, not just the promise
 *  - a foreground action jumps the queue and clears pending background work
 */
export class Scheduler {
  #max;
  #active = new Map();
  #queued = new Map();

  constructor(max = 8) { this.#max = max; }

  setMax(n) { this.#max = Math.max(1, n | 0); this.#pump(); }

  get inFlight() { return this.#active.size; }
  get pending() { return this.#queued.size; }

  /** @param run (requestId) => Promise<any> */
  request(id, priority, run) {
    const queued = this.#queued.get(id);
    if (queued) {
      if (priority < queued.priority) queued.priority = priority;
      return queued.promise;
    }
    const active = this.#active.get(id);
    if (active) return active.promise;          // single-flight

    const entry = { id, priority, run, requestId: null };
    entry.promise = new Promise((resolve, reject) => {
      entry.resolve = resolve;
      entry.reject = reject;
    });
    this.#queued.set(id, entry);
    this.#pump();
    return entry.promise;
  }

  reprioritize(id, priority) {
    const e = this.#queued.get(id);
    if (e) e.priority = priority;
  }

  abort(id) {
    const q = this.#queued.get(id);
    if (q) {
      this.#queued.delete(id);
      q.reject({ kind: 'aborted', message: 'Cancelled.' });
      return;
    }
    const a = this.#active.get(id);
    if (a && a.requestId) api.cancel(a.requestId);
  }

  /** Drop every queued item whose id is not in `keep`. In-flight work is left alone. */
  abortQueuedExcept(keep) {
    for (const id of [...this.#queued.keys()]) if (!keep.has(id)) this.abort(id);
  }

  /**
   * Foreground tier: a user action must not queue behind 30 thumbnails.
   * Clears pending background work and jumps the queue. Already-active
   * background fetches are allowed to finish — cancelling them would waste
   * bytes already paid for.
   */
  foreground(id, run) {
    this.abortQueuedExcept(new Set([id]));
    return this.request(id, -Infinity, run);
  }

  #pump() {
    while (this.#active.size < this.#max && this.#queued.size > 0) {
      let best = null;
      for (const e of this.#queued.values()) {
        if (!best || e.priority < best.priority) best = e;
      }
      this.#queued.delete(best.id);
      this.#active.set(best.id, best);

      best.requestId = api.nextRequestId();
      best.run(best.requestId).then(
        (v) => { this.#active.delete(best.id); best.resolve(v); this.#pump(); },
        (e) => { this.#active.delete(best.id); best.reject(e); this.#pump(); },
      );
    }
  }
}

/**
 * Windowed directory model.
 *
 * Holds only the pages near the viewport, never the full key list — 692,000
 * keys would be roughly 138 MB of JS heap. Sorting and searching are server-side
 * parameters, so changing either means a new model rather than a client re-sort.
 */
export class DirectoryModel {
  static PAGE = 200;

  constructor(bucket, prefix, opts = {}) {
    this.bucket = bucket;
    this.prefix = prefix;
    this.sort = opts.sort || 'name';
    this.dir = opts.dir || 'asc';
    this.search = opts.search || '';
    this.total = 0;
    this.totalBytes = 0;
    this.indexing = false;
    this.pages = new Map();       // pageIndex -> Entry[]
    this.loading = new Set();
    this.pagePromises = new Map();
    this.onPage = null;           // called when a page arrives
  }

  async init() {
    const page = await this.#fetch(0);
    this.total = page.total;
    this.totalBytes = page.totalBytes;
    this.indexing = page.indexing;
    return this;
  }

  entryAt(i) {
    const p = this.pages.get(Math.floor(i / DirectoryModel.PAGE));
    return p ? p[i % DirectoryModel.PAGE] : undefined;
  }

  async entryAtAsync(i) {
    if (i < 0 || i >= this.total) return undefined;
    const pageIndex = Math.floor(i / DirectoryModel.PAGE);
    if (!this.pages.has(pageIndex)) await this.#fetch(pageIndex);
    return this.entryAt(i);
  }

  /**
   * Re-check the totals while the backend is still enumerating a prefix.
   *
   * Against real S3 a directory arrives page by page, so `total` grows and the
   * sort order shifts underneath us. When the count changes, cached pages are
   * dropped so the grid refetches rather than showing a stale ordering.
   */
  async refreshTotals() {
    const before = this.total;
    const page = await api.listDirectory(this.bucket, this.prefix, {
      offset: 0, limit: 1, sort: this.sort, dir: this.dir, search: this.search,
      requestId: api.nextRequestId(),
    });
    this.total = page.total;
    this.totalBytes = page.totalBytes;
    this.indexing = page.indexing;
    if (page.total !== before) {
      this.pages.clear();
      if (this.onPage) this.onPage(0);
    }
    return page;
  }

  /** Request any pages covering [from, to] that are not present or in flight. */
  ensureRange(from, to) {
    const first = Math.max(0, Math.floor(from / DirectoryModel.PAGE));
    const last = Math.floor(Math.min(to, this.total - 1) / DirectoryModel.PAGE);
    for (let p = first; p <= last; p++) {
      if (!this.pages.has(p) && !this.loading.has(p)) this.#fetch(p);
    }
  }

  async #fetch(pageIndex) {
    if (this.pages.has(pageIndex)) {
      return {
        entries: this.pages.get(pageIndex), total: this.total,
        totalBytes: this.totalBytes, indexing: this.indexing,
      };
    }
    if (this.pagePromises.has(pageIndex)) return this.pagePromises.get(pageIndex);

    const task = this.#fetchPage(pageIndex);
    this.pagePromises.set(pageIndex, task);
    try { return await task; } finally { this.pagePromises.delete(pageIndex); }
  }

  async #fetchPage(pageIndex) {
    this.loading.add(pageIndex);
    try {
      const page = await api.listDirectory(this.bucket, this.prefix, {
        offset: pageIndex * DirectoryModel.PAGE,
        limit: DirectoryModel.PAGE,
        sort: this.sort,
        dir: this.dir,
        search: this.search,
        requestId: api.nextRequestId(),
      });
      this.pages.set(pageIndex, page.entries);
      this.total = page.total;
      this.totalBytes = page.totalBytes;
      this.indexing = page.indexing;
      if (this.onPage) this.onPage(pageIndex);
      return page;
    } finally {
      this.loading.delete(pageIndex);
    }
  }
}

export const client = {
  listBuckets: () => api.listBuckets(),
  getConfig: () => api.getConfig(),
  getStats: () => api.getStats(),
  listInstances: (region) => api.listInstances(region),

  /** Returns a Blob. The caller owns the object URL and MUST revoke it. */
  async thumbnail(bucket, entry, requestId) {
    const bytes = await api.getThumbnail(bucket, entry.key, entry.etag, {
      requestId, size: entry.size,
    });
    return new Blob([bytes], { type: 'image/png' });
  },

  async previewChunk(bucket, entry, requestId, offset, length) {
    return api.getPreviewChunk(bucket, entry.key, entry.etag, {
      requestId, offset, length, totalSize: entry.size,
    });
  },
};

export const IMAGE_KINDS = new Set(['jpeg', 'png']);

export function fmtBytes(n) {
  if (!n) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(u.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  const v = n / 1024 ** i;
  return `${v >= 100 || i === 0 ? Math.round(v) : v.toFixed(1)} ${u[i]}`;
}

export const fmtCount = (n) => n.toLocaleString('en-US');
