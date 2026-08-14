/**
 * Toolbar — frontend-spec.md §3.
 *
 * Sort and search are dispatched to the backend, never applied client-side:
 * the renderer only ever holds a window of the directory, and S3 itself can
 * only return keys in lexicographic order. The index answers both in <1 ms.
 */

export class Toolbar {
  constructor(els, opts = {}) {
    this.navEl = els.nav;
    this.crumbsEl = els.crumbs;
    this.toolsEl = els.tools;
    this.on = opts;
    this.state = { prefix: '', canBack: false, canForward: false, sort: 'name', dir: 'asc', search: '' };
    this.#buildTools();
  }

  update(patch) { Object.assign(this.state, patch); this.render(); }

  render() {
    const { prefix, canBack, canForward, sort, dir, search } = this.state;

    this.navEl.replaceChildren();
    this.navEl.append(
      this.#btn('‹', () => this.on.onBack && this.on.onBack(), !canBack, 'Back'),
      this.#btn('›', () => this.on.onForward && this.on.onForward(), !canForward, 'Forward'),
    );

    // Breadcrumbs from the prefix. Each segment navigates to its own prefix.
    this.crumbsEl.replaceChildren();
    const segs = prefix ? prefix.replace(/\/$/, '').split('/') : [];
    this.#crumb('Bucket', '', segs.length === 0);
    let acc = '';
    segs.forEach((s, i) => {
      acc += s + '/';
      const at = acc;
      this.crumbsEl.appendChild(Object.assign(document.createElement('span'),
        { className: 'crumb-sep', textContent: '›' }));
      this.#crumb(s, at, i === segs.length - 1);
    });

    this.sortSel.value = `${sort}:${dir}`;
    if (this.searchEl.value !== search) this.searchEl.value = search;
  }

  #buildTools() {
    this.sortSel = document.createElement('select');
    this.sortSel.className = 'btn';
    for (const [v, label] of [
      ['name:asc', 'Name ↑'], ['name:desc', 'Name ↓'],
      ['size:asc', 'Size ↑'], ['size:desc', 'Size ↓'],
      ['modified:asc', 'Modified ↑'], ['modified:desc', 'Modified ↓'],
    ]) {
      this.sortSel.appendChild(Object.assign(document.createElement('option'),
        { value: v, textContent: label }));
    }
    this.sortSel.addEventListener('change', () => {
      const [sort, dir] = this.sortSel.value.split(':');
      this.on.onSort && this.on.onSort(sort, dir);
    });

    this.searchEl = document.createElement('input');
    this.searchEl.className = 'search';
    this.searchEl.type = 'search';
    this.searchEl.placeholder = 'Search this folder';
    let t = null;
    this.searchEl.addEventListener('input', () => {
      clearTimeout(t);
      t = setTimeout(() => this.on.onSearch && this.on.onSearch(this.searchEl.value), 200);
    });

    const theme = this.#btn('◐', () => {
      const root = document.documentElement;
      root.dataset.theme = root.dataset.theme === 'dark' ? 'light' : 'dark';
    }, false, 'Toggle light / dark');

    this.toolsEl.append(this.sortSel, this.searchEl, theme);
  }

  #btn(label, onClick, disabled, title) {
    const b = document.createElement('button');
    b.className = 'btn';
    b.textContent = label;
    b.disabled = !!disabled;
    if (title) b.title = title;
    b.addEventListener('click', onClick);
    return b;
  }

  #crumb(label, prefix, last) {
    const s = document.createElement('span');
    s.className = 'crumb' + (last ? ' last' : '');
    s.textContent = label;
    s.addEventListener('click', () => this.on.onNavigate && this.on.onNavigate(prefix));
    this.crumbsEl.appendChild(s);
  }
}
