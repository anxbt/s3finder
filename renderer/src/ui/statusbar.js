/**
 * Status bar — frontend-spec.md §3, §6.
 *
 * Shows the cumulative bytes fetched so cost is never a surprise, and the live
 * in-flight count so the concurrency ceiling is visible while scrolling. Both
 * exist because bandwidth is the binding constraint.
 */

import { fmtBytes, fmtCount } from '../data/client.js';

export class StatusBar {
  constructor(el) {
    this.el = el;
    this.state = { total: 0, totalBytes: 0, indexing: false, rendered: 0, inFlight: 0, pending: 0, stats: null };
    this.render();
  }

  update(patch) { Object.assign(this.state, patch); this.render(); }

  render() {
    const { total, totalBytes, indexing, rendered, inFlight, pending, stats } = this.state;
    const count = indexing ? `≥${fmtCount(total)}` : fmtCount(total);

    const left = `${count} items · ${fmtBytes(totalBytes)}`;
    const mid = `${rendered} tiles · ${inFlight} in flight${pending ? ` · ${pending} queued` : ''}`;
    const right = stats
      ? `cache ${fmtBytes(stats.cacheBytes)} (${fmtCount(stats.thumbsCached)}) · `
        + `fetched ${fmtBytes(stats.bytesFetched)} · ${fmtCount(stats.cacheHits)} thumb hits · `
        + `${fmtCount(stats.directoryCacheHits || 0)} folder hits`
      : '';

    this.el.replaceChildren();
    this.el.append(
      this.#span(left, 'num'),
      this.#span(mid, 'num'),
      Object.assign(document.createElement('span'), { className: 'spacer' }),
      this.#span(right, 'num'),
    );
  }

  #span(text, cls) {
    const s = document.createElement('span');
    if (cls) s.className = cls;
    s.textContent = text;
    return s;
  }
}
