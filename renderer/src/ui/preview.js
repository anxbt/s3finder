import { client, IMAGE_KINDS, fmtBytes } from '../data/client.js';

const TEXT_CHUNK = 2 * 1024 * 1024;
const TEXT_LIMIT = 20 * 1024 * 1024;
const JSON_FORMAT_LIMIT = 5 * 1024 * 1024;
const IMAGE_LIMIT = 64 * 1024 * 1024;
const IMAGE_EDGE = 4096;
const PDF_CHUNK = 1024 * 1024;
const PANEL_KEY = 's3finder.preview.panel.v1';

const IMAGE_EXT = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp']);
const MARKDOWN_EXT = new Set(['md', 'markdown']);
const JSON_EXT = new Set(['json', 'jsonl']);
const TEXT_EXT = new Set([
  'txt', 'log', 'csv', 'tsv', 'yaml', 'yml', 'toml', 'xml', 'sql',
  'py', 'rs', 'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'sh', 'zsh', 'go',
  'java', 'c', 'h', 'cpp', 'hpp', 'css', 'html', 'svg',
]);

const extOf = (entry) => {
  const name = String(entry && entry.name || '');
  return name.includes('.') ? name.split('.').pop().toLowerCase() : '';
};

export function previewKind(entry) {
  const ext = extOf(entry);
  if (entry && entry.type === 'folder') return 'folder';
  if (IMAGE_EXT.has(ext)) return 'image';
  if (MARKDOWN_EXT.has(ext) || entry.kind === 'markdown') return 'markdown';
  if (ext === 'pdf' || entry.kind === 'pdf') return 'pdf';
  if (JSON_EXT.has(ext) || entry.kind === 'json') return 'json';
  if (TEXT_EXT.has(ext) || ['text', 'code', 'yaml'].includes(entry.kind)) return 'text';
  return 'binary';
}

function button(label, title, onClick, className = '') {
  const el = document.createElement('button');
  el.className = `ql-btn ${className}`.trim();
  el.type = 'button';
  el.textContent = label;
  el.title = title || label;
  el.addEventListener('click', onClick);
  return el;
}

function editableTarget(target) {
  return target instanceof Element && Boolean(target.closest('input, textarea, select, [contenteditable="true"]'));
}

let markdownPromise = null;
function loadMarkdownIt() {
  if (globalThis.markdownit) return Promise.resolve(globalThis.markdownit);
  if (markdownPromise) return markdownPromise;
  markdownPromise = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'app://bundle/vendor/markdown-it/markdown-it.min.js';
    script.addEventListener('load', () => resolve(globalThis.markdownit), { once: true });
    script.addEventListener('error', () => reject(new Error('Could not load Markdown renderer.')), { once: true });
    document.head.appendChild(script);
  });
  return markdownPromise;
}

let pdfPromise = null;
async function loadPdfJs() {
  if (!pdfPromise) {
    pdfPromise = import('app://bundle/vendor/pdfjs/build/pdf.mjs').then((pdfjs) => {
      pdfjs.GlobalWorkerOptions.workerSrc = 'app://bundle/vendor/pdfjs/build/pdf.worker.mjs';
      return pdfjs;
    });
  }
  return pdfPromise;
}

export class PreviewController {
  constructor(root, opts) {
    this.root = root;
    this.grid = opts.grid;
    this.scheduler = opts.scheduler;
    this.getBucket = opts.getBucket;
    this.getModel = opts.getModel;
    this.onStats = opts.onStats || (() => {});

    this.entry = null;
    this.index = -1;
    this.gallery = false;
    this.generation = 0;
    this.requestIds = new Set();
    this.urls = new Set();
    this.filmUrls = new Set();
    this.zoom = 1;
    this.markdownMode = 'rendered';
    this.markdownText = '';
    this.scrollPositions = { rendered: 0, source: 0 };
    this.pdfCleanup = null;

    this.#build();
    this.#restorePanelSize();
    this._onKey = (event) => this.#onKey(event);
    document.addEventListener('keydown', this._onKey, true);
  }

  get isOpen() { return !this.root.hidden; }

  destroy() {
    document.removeEventListener('keydown', this._onKey, true);
    this.close();
  }

  #build() {
    this.root.className = 'quicklook';
    this.root.setAttribute('role', 'dialog');
    this.root.setAttribute('aria-modal', 'true');
    this.root.setAttribute('aria-label', 'File preview');
    this.root.innerHTML = `
      <div class="quicklook-backdrop"></div>
      <section class="quicklook-panel">
        <header class="quicklook-toolbar">
          <div class="ql-title"><button class="ql-btn ql-close" title="Close preview">×</button><span class="ql-name"></span></div>
          <div class="ql-controls"></div>
          <div class="ql-actions"></div>
        </header>
        <div class="quicklook-body"></div>
        <div class="ql-filmstrip" hidden></div>
      </section>`;
    this.panel = this.root.querySelector('.quicklook-panel');
    this.body = this.root.querySelector('.quicklook-body');
    this.nameEl = this.root.querySelector('.ql-name');
    this.controls = this.root.querySelector('.ql-controls');
    this.actions = this.root.querySelector('.ql-actions');
    this.filmstrip = this.root.querySelector('.ql-filmstrip');
    this.root.querySelector('.ql-close').addEventListener('click', () => this.close());

    this.panelResize = new ResizeObserver(() => {
      if (!this.isOpen) return;
      try {
        localStorage.setItem(PANEL_KEY, JSON.stringify({
          width: Math.round(this.panel.offsetWidth), height: Math.round(this.panel.offsetHeight),
        }));
      } catch { /* panel persistence is optional */ }
    });
    this.panelResize.observe(this.panel);
  }

  #restorePanelSize() {
    try {
      const saved = JSON.parse(localStorage.getItem(PANEL_KEY) || 'null');
      if (saved && Number.isFinite(saved.width) && Number.isFinite(saved.height)) {
        this.panel.style.width = `${Math.max(440, saved.width)}px`;
        this.panel.style.height = `${Math.max(320, saved.height)}px`;
      }
    } catch { /* use CSS defaults */ }
  }

  async #onKey(event) {
    if (event.repeat) return;
    const editable = editableTarget(event.target);

    if (event.code === 'Space' && (!editable || this.isOpen)) {
      event.preventDefault();
      event.stopPropagation();
      if (this.isOpen) this.close();
      else await this.openSelected(false);
      return;
    }
    if (this.isOpen && event.key === 'Escape') {
      event.preventDefault();
      this.close();
      return;
    }
    if (this.isOpen && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
      event.preventDefault();
      await this.navigate(event.key === 'ArrowRight' ? 1 : -1);
      return;
    }
    if (!this.isOpen && !editable) {
      if (event.key === 'ArrowLeft') await this.grid.moveSelection(-1);
      else if (event.key === 'ArrowRight') await this.grid.moveSelection(1);
      else if (event.key === 'ArrowUp') await this.grid.moveSelection(-this.grid.metrics.cols);
      else if (event.key === 'ArrowDown') await this.grid.moveSelection(this.grid.metrics.cols);
      else return;
      event.preventDefault();
    }
  }

  async openSelected(gallery = false) {
    const entry = this.grid.selectedEntry();
    if (!entry || entry.type === 'folder') return false;
    return this.open(entry, this.grid.selected, gallery);
  }

  async open(entry, index, gallery = false) {
    if (!entry || entry.type === 'folder') return false;
    this.root.hidden = false;
    this.gallery = Boolean(gallery && previewKind(entry) === 'image');
    await this.#show(entry, index);
    return true;
  }

  close() {
    if (!this.isOpen) return;
    this.root.hidden = true;
    this.generation++;
    this.#cancelRequests();
    this.#clearBody();
    this.#clearFilmstrip();
    this.entry = null;
    this.index = -1;
  }

  async #show(entry, index) {
    const generation = ++this.generation;
    this.#cancelRequests();
    this.#clearBody();
    this.#clearFilmstrip();
    this.entry = entry;
    this.index = index;
    this.nameEl.textContent = entry.name;
    this.controls.replaceChildren();
    this.#renderActions(entry);
    this.#loading();

    const kind = previewKind(entry);
    try {
      if (kind === 'image') await this.#renderImage(entry, generation);
      else if (kind === 'markdown') await this.#renderMarkdown(entry, generation);
      else if (kind === 'json' || kind === 'text') await this.#renderText(entry, generation, kind);
      else if (kind === 'pdf') await this.#renderPdf(entry, generation);
      else this.#renderUnsupported(entry);
      if (generation !== this.generation) return;
      if (this.gallery && kind === 'image') await this.#renderFilmstrip(generation);
    } catch (error) {
      if (generation !== this.generation || error && error.kind === 'aborted') return;
      this.#error(error);
    }
  }

  #renderActions(entry) {
    this.actions.replaceChildren(
      button('⇧', 'Share or export a copy', () => this.#export(entry), 'ql-share'),
      button('Open externally', 'Open with the system default application', () => this.#openExternal(entry), 'ql-action-label'),
    );
  }

  #loading() {
    this.body.innerHTML = '<div class="ql-loading">Preparing preview…</div>';
  }

  #error(error) {
    this.body.innerHTML = '';
    const el = document.createElement('div');
    el.className = 'ql-error';
    const title = document.createElement('strong');
    title.textContent = 'Could not preview this file';
    const detail = document.createElement('span');
    detail.textContent = error && error.message ? error.message : 'Unknown preview error.';
    el.append(title, detail);
    this.body.appendChild(el);
  }

  #renderUnsupported(entry) {
    this.body.innerHTML = '';
    const el = document.createElement('div');
    el.className = 'ql-unsupported';
    const kind = document.createElement('strong');
    kind.textContent = String(entry.kind || 'FILE').toUpperCase();
    const detail = document.createElement('span');
    detail.textContent = `${fmtBytes(entry.size)} · Preview is not available for this format.`;
    el.append(kind, detail);
    this.body.appendChild(el);
  }

  async #fetch(entry, offset, length, foreground = true) {
    const id = `preview:${entry.key}:${offset}:${length}`;
    this.requestIds.add(id);
    const run = (requestId) => client.previewChunk(this.getBucket(), entry, requestId, offset, length);
    try {
      return await (foreground ? this.scheduler.foreground(id, run) : this.scheduler.request(id, -1000, run));
    } finally {
      this.requestIds.delete(id);
      this.onStats({ inFlight: this.scheduler.inFlight, pending: this.scheduler.pending });
    }
  }

  #cancelRequests() {
    for (const id of this.requestIds) this.scheduler.abort(id);
    this.requestIds.clear();
  }

  #clearBody() {
    if (this.pdfCleanup) { this.pdfCleanup(); this.pdfCleanup = null; }
    for (const url of this.urls) URL.revokeObjectURL(url);
    this.urls.clear();
    this.body.replaceChildren();
  }

  #clearFilmstrip() {
    for (const url of this.filmUrls) URL.revokeObjectURL(url);
    this.filmUrls.clear();
    this.filmstrip.replaceChildren();
    this.filmstrip.hidden = true;
  }

  async #renderImage(entry, generation) {
    if (entry.size > IMAGE_LIMIT) {
      throw new Error(`This image is ${fmtBytes(entry.size)}; interactive previews are limited to ${fmtBytes(IMAGE_LIMIT)}.`);
    }

    this.body.innerHTML = '<div class="ql-image-stage"><div class="ql-image-content"></div></div>';
    const stage = this.body.querySelector('.ql-image-stage');
    const content = this.body.querySelector('.ql-image-content');
    const thumbnailUrl = this.grid.selectedThumbnailUrl();
    if (thumbnailUrl) {
      const img = document.createElement('img');
      img.src = thumbnailUrl;
      img.alt = '';
      content.appendChild(img);
    }

    this.zoom = 1;
    const zoomOut = button('−', 'Zoom out', () => this.#setZoom(this.zoom / 1.2));
    const fit = button('Fit', 'Fit to window', () => this.#fitImage());
    const actual = button('100%', 'Actual preview size', () => this.#actualImage());
    const zoomIn = button('+', 'Zoom in', () => this.#setZoom(this.zoom * 1.2));
    this.controls.replaceChildren(zoomOut, fit, actual, zoomIn);

    const response = await this.#fetch(entry, 0, Math.max(1, entry.size));
    if (generation !== this.generation) return;
    const blob = new Blob([response.bytes], { type: response.mime || 'application/octet-stream' });

    if (extOf(entry) === 'gif') {
      const url = URL.createObjectURL(blob);
      this.urls.add(url);
      const img = document.createElement('img');
      img.src = url;
      img.alt = entry.name;
      content.replaceChildren(img);
      return;
    }

    const bitmap = await createImageBitmap(blob);
    if (generation !== this.generation) { bitmap.close(); return; }
    const scale = Math.min(1, IMAGE_EDGE / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    canvas.getContext('2d', { alpha: true }).drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    canvas.setAttribute('aria-label', `${entry.name}, ${canvas.width} by ${canvas.height} pixels`);
    content.replaceChildren(canvas);
    stage.scrollTop = 0;
    stage.scrollLeft = 0;
  }

  #fitImage() {
    this.zoom = 1;
    const content = this.body.querySelector('.ql-image-content');
    if (!content) return;
    content.classList.remove('actual');
    content.style.transform = 'scale(1)';
  }

  #actualImage() {
    this.zoom = 1;
    const content = this.body.querySelector('.ql-image-content');
    if (!content) return;
    content.classList.add('actual');
    content.style.transform = 'scale(1)';
  }

  #setZoom(value) {
    this.zoom = Math.max(.25, Math.min(8, value));
    const content = this.body.querySelector('.ql-image-content');
    if (content) {
      content.classList.add('actual');
      content.style.transform = `scale(${this.zoom})`;
    }
  }

  async #decodeText(entry, generation) {
    const target = Math.min(Math.max(0, entry.size || 0), TEXT_LIMIT);
    if (target === 0) return { text: '', truncated: false, bytesRead: 0 };

    const chunks = [];
    let offset = 0;
    while (offset < target) {
      const length = Math.min(TEXT_CHUNK, target - offset);
      const response = await this.#fetch(entry, offset, length, offset === 0);
      if (generation !== this.generation) return null;
      const bytes = new Uint8Array(response.bytes);
      if (bytes.length === 0) break;
      chunks.push(bytes);
      offset += bytes.length;
      if (bytes.length < length) break;
    }

    const combined = new Uint8Array(offset);
    let cursor = 0;
    for (const chunk of chunks) {
      combined.set(chunk, cursor);
      cursor += chunk.length;
    }
    let text;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(combined); }
    catch { throw new Error('This file is not valid UTF-8 text.'); }
    return { text, truncated: entry.size > offset, bytesRead: offset };
  }

  async #renderText(entry, generation, kind) {
    const decoded = await this.#decodeText(entry, generation);
    if (!decoded || generation !== this.generation) return;
    let text = decoded.text;
    if (kind === 'json' && !decoded.truncated && entry.size <= JSON_FORMAT_LIMIT) {
      try { text = JSON.stringify(JSON.parse(text), null, 2); } catch { /* show original source */ }
    }
    this.controls.replaceChildren();
    this.body.replaceChildren();
    if (decoded.truncated) this.#truncatedNotice();
    const pre = document.createElement('pre');
    pre.className = 'ql-source';
    pre.textContent = text;
    this.body.appendChild(pre);
  }

  async #renderMarkdown(entry, generation) {
    const [decoded, markdownit] = await Promise.all([
      this.#decodeText(entry, generation), loadMarkdownIt(),
    ]);
    if (!decoded || generation !== this.generation) return;
    this.markdownText = decoded.text;
    this.markdownMode = 'rendered';
    this.scrollPositions = { rendered: 0, source: 0 };

    const md = markdownit({ html: false, linkify: false, typographer: false });
    md.renderer.rules.image = (tokens, idx) => {
      const alt = md.utils.escapeHtml(tokens[idx].content || 'image');
      return `<span class="ql-md-image">Image: ${alt}</span>`;
    };
    const defaultLink = md.renderer.rules.link_open
      || ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));
    md.renderer.rules.link_open = (tokens, idx, options, env, self) => {
      const href = tokens[idx].attrGet('href') || '';
      if (!/^https?:\/\//i.test(href)) tokens[idx].attrSet('href', '#');
      tokens[idx].attrSet('target', '_blank');
      tokens[idx].attrSet('rel', 'noopener noreferrer');
      return defaultLink(tokens, idx, options, env, self);
    };
    this.markdownHtml = md.render(this.markdownText);

    const rendered = button('Rendered', 'Rendered Markdown', () => this.#setMarkdownMode('rendered'));
    const source = button('Source', 'Markdown source', () => this.#setMarkdownMode('source'));
    rendered.dataset.mode = 'rendered';
    source.dataset.mode = 'source';
    this.controls.replaceChildren(rendered, source);
    this.markdownTruncated = decoded.truncated;
    this.#paintMarkdown();
  }

  #setMarkdownMode(mode) {
    if (mode === this.markdownMode) return;
    this.scrollPositions[this.markdownMode] = this.body.scrollTop;
    this.markdownMode = mode;
    this.#paintMarkdown();
    this.body.scrollTop = this.scrollPositions[mode] || 0;
  }

  #paintMarkdown() {
    this.body.replaceChildren();
    if (this.markdownTruncated) this.#truncatedNotice();
    if (this.markdownMode === 'rendered') {
      const article = document.createElement('article');
      article.className = 'ql-document';
      article.innerHTML = this.markdownHtml;
      article.addEventListener('click', (event) => {
        const link = event.target.closest('a');
        if (link && link.getAttribute('href') === '#') event.preventDefault();
      });
      this.body.appendChild(article);
    } else {
      const pre = document.createElement('pre');
      pre.className = 'ql-source';
      pre.textContent = this.markdownText;
      this.body.appendChild(pre);
    }
    for (const el of this.controls.querySelectorAll('[data-mode]')) {
      el.classList.toggle('on', el.dataset.mode === this.markdownMode);
    }
  }

  #truncatedNotice() {
    const notice = document.createElement('div');
    notice.className = 'ql-notice';
    notice.textContent = `Showing the first ${fmtBytes(TEXT_CHUNK)} of this file.`;
    this.body.appendChild(notice);
  }

  async #renderPdf(entry, generation) {
    const pdfjs = await loadPdfJs();
    if (generation !== this.generation) return;
    const firstLength = Math.min(PDF_CHUNK, Math.max(1, entry.size));
    const initial = await this.#fetch(entry, 0, firstLength);
    if (generation !== this.generation) return;
    const initialBytes = new Uint8Array(initial.bytes);

    let transport = null;
    let loadingTask;
    if (initialBytes.length >= entry.size) {
      loadingTask = pdfjs.getDocument({
        data: initialBytes,
        cMapUrl: 'app://bundle/vendor/pdfjs/cmaps/', cMapPacked: true,
        standardFontDataUrl: 'app://bundle/vendor/pdfjs/standard_fonts/',
        wasmUrl: 'app://bundle/vendor/pdfjs/wasm/',
        maxImageSize: 40_000_000, canvasMaxAreaInBytes: 96 * 1024 * 1024,
      });
    } else {
      const controller = this;
      transport = new class extends pdfjs.PDFDataRangeTransport {
        constructor() { super(entry.size, initialBytes); }
        requestDataRange(begin, end) {
          controller.#fetch(entry, begin, end - begin, false).then((response) => {
            if (generation === controller.generation) {
              this.onDataRange(begin, new Uint8Array(response.bytes));
            }
          }).catch(() => {});
        }
        abort() { controller.#cancelRequests(); }
      }();
      transport.transportReady();
      loadingTask = pdfjs.getDocument({
        range: transport,
        rangeChunkSize: PDF_CHUNK,
        disableStream: true,
        disableAutoFetch: true,
        cMapUrl: 'app://bundle/vendor/pdfjs/cmaps/', cMapPacked: true,
        standardFontDataUrl: 'app://bundle/vendor/pdfjs/standard_fonts/',
        wasmUrl: 'app://bundle/vendor/pdfjs/wasm/',
        maxImageSize: 40_000_000, canvasMaxAreaInBytes: 96 * 1024 * 1024,
      });
    }

    const pdf = await loadingTask.promise;
    if (generation !== this.generation) { await loadingTask.destroy(); return; }
    this.controls.replaceChildren(Object.assign(document.createElement('span'), {
      className: 'ql-name', textContent: `${pdf.numPages} page${pdf.numPages === 1 ? '' : 's'}`,
    }));
    this.body.replaceChildren();
    const host = document.createElement('div');
    host.className = 'ql-pdf';
    this.body.appendChild(host);

    const rendered = new Map();
    const visible = new Set();
    const placeholders = [];
    const renderPage = async (pageNumber, slot) => {
      if (rendered.has(pageNumber) || generation !== this.generation) return;
      rendered.set(pageNumber, null);
      const page = await pdf.getPage(pageNumber);
      if (generation !== this.generation) return;
      const base = page.getViewport({ scale: 1 });
      const cssWidth = Math.min(860, Math.max(320, this.body.clientWidth - 70));
      const scale = cssWidth / base.width;
      const viewport = page.getViewport({ scale });
      const dpr = Math.min(2, devicePixelRatio || 1);
      const canvas = document.createElement('canvas');
      canvas.width = Math.floor(viewport.width * dpr);
      canvas.height = Math.floor(viewport.height * dpr);
      canvas.style.width = `${Math.floor(viewport.width)}px`;
      canvas.style.height = `${Math.floor(viewport.height)}px`;
      slot.style.minHeight = canvas.style.height;
      slot.replaceChildren(canvas);
      const task = page.render({
        canvasContext: canvas.getContext('2d'), viewport,
        transform: dpr === 1 ? null : [dpr, 0, 0, dpr, 0, 0],
      });
      rendered.set(pageNumber, { page, canvas, task });
      await task.promise;
    };
    const trim = () => {
      if (!visible.size) return;
      const min = Math.min(...visible) - 1;
      const max = Math.max(...visible) + 1;
      for (const [pageNumber, state] of [...rendered]) {
        if (pageNumber >= min && pageNumber <= max) continue;
        if (state) { state.task.cancel(); state.page.cleanup(); }
        rendered.delete(pageNumber);
        placeholders[pageNumber - 1].replaceChildren(`Page ${pageNumber}`);
      }
    };
    const observer = new IntersectionObserver((entries) => {
      for (const item of entries) {
        const pageNumber = Number(item.target.dataset.page);
        if (item.isIntersecting) {
          visible.add(pageNumber);
          void renderPage(pageNumber, item.target);
        } else visible.delete(pageNumber);
      }
      trim();
    }, { root: this.body, rootMargin: '100% 0px' });

    for (let i = 1; i <= pdf.numPages; i++) {
      const slot = document.createElement('section');
      slot.className = 'ql-pdf-page';
      slot.dataset.page = String(i);
      slot.textContent = `Page ${i}`;
      placeholders.push(slot);
      host.appendChild(slot);
      observer.observe(slot);
    }

    this.pdfCleanup = () => {
      observer.disconnect();
      for (const state of rendered.values()) {
        if (state) { state.task.cancel(); state.page.cleanup(); }
      }
      if (transport) transport.abort();
      if (typeof pdf.cleanup === 'function') pdf.cleanup();
      void loadingTask.destroy();
    };
  }

  async navigate(direction) {
    const model = this.getModel();
    if (!model || !this.entry) return false;
    const wantImages = this.gallery;
    let cursor = this.index + direction;
    let inspected = 0;
    while (cursor >= 0 && cursor < model.total && inspected < 2000) {
      const entry = await model.entryAtAsync(cursor);
      if (entry && entry.type === 'object' && (!wantImages || previewKind(entry) === 'image')) {
        await this.grid.selectIndex(cursor);
        await this.#show(entry, cursor);
        return true;
      }
      cursor += direction;
      inspected++;
    }
    return false;
  }

  async #nearbyImages() {
    const model = this.getModel();
    if (!model) return [];
    const before = [];
    const after = [];
    for (const [direction, target] of [[-1, before], [1, after]]) {
      let cursor = this.index + direction;
      let inspected = 0;
      while (cursor >= 0 && cursor < model.total && target.length < 5 && inspected < 1000) {
        const entry = await model.entryAtAsync(cursor);
        if (entry && entry.type === 'object' && previewKind(entry) === 'image') {
          target.push({ entry, index: cursor });
        }
        cursor += direction;
        inspected++;
      }
    }
    return [...before.reverse(), { entry: this.entry, index: this.index }, ...after];
  }

  async #renderFilmstrip(generation) {
    const items = await this.#nearbyImages();
    if (generation !== this.generation) return;
    this.filmstrip.hidden = false;
    this.filmstrip.replaceChildren();
    for (const item of items) {
      const el = document.createElement('button');
      el.className = `ql-film-item${item.index === this.index ? ' on' : ''}`;
      el.title = item.entry.name;
      el.addEventListener('click', async () => {
        await this.grid.selectIndex(item.index);
        await this.#show(item.entry, item.index);
      });
      if (IMAGE_KINDS.has(item.entry.kind)) {
        const img = document.createElement('img');
        img.alt = '';
        el.appendChild(img);
        const id = `film:${item.entry.key}`;
        this.scheduler.request(id, 50 + Math.abs(item.index - this.index),
          (rid) => client.thumbnail(this.getBucket(), item.entry, rid)).then((blob) => {
          if (generation !== this.generation) return;
          const url = URL.createObjectURL(blob);
          this.filmUrls.add(url);
          img.src = url;
        }).catch(() => {});
      } else {
        const label = document.createElement('span');
        label.className = 'ql-film-label';
        label.textContent = item.entry.name;
        el.appendChild(label);
      }
      this.filmstrip.appendChild(el);
    }

    const selectedPosition = items.findIndex((item) => item.index === this.index);
    const adjacent = [items[selectedPosition - 1], items[selectedPosition + 1]].filter(Boolean);
    for (const item of adjacent) {
      if (item.entry.size <= IMAGE_LIMIT) {
        void this.#fetch(item.entry, 0, Math.max(1, item.entry.size), false).catch(() => {});
      }
    }
  }

  async #export(entry) {
    if (!globalThis.s3finder.exportPreview) return;
    await globalThis.s3finder.exportPreview(this.getBucket(), entry);
  }

  async #openExternal(entry) {
    if (!globalThis.s3finder.openPreviewExternal) return;
    await globalThis.s3finder.openPreviewExternal(this.getBucket(), entry);
  }
}
