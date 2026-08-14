'use strict';

/**
 * Mock data source — frontend-spec.md §8.
 *
 * Stands in for the S3 + SQLite-index layer described in backend-spec.md §4-5.
 * It lives in the MAIN process, behind the real IPC handlers, so the renderer
 * cannot tell it from the real thing. Swapping to live S3 is a change to
 * main/ipc.js only; no renderer code moves.
 *
 * The shape mirrors the real bucket as measured, not a flattering fixture:
 * the real prefix tree, real filename patterns, a 722 KB mean object size, and
 * one directory holding 12,946 entries. A fixture with 50 items would let a
 * broken virtualizer look correct.
 *
 * Because this stands in for the index, it implements sort/search/paging here
 * rather than letting the renderer do it — the renderer must never hold a full
 * key list (692k keys would be ~138 MB of JS heap).
 */

const errors = require('../errors');

const ARCHIVE = 'datasets/local-archive/2026-08-12/';
const TORU = 'datasets/toruanno-archive/2026-08-09/';
const V3 = ARCHIVE + 'diabolikv3-atomic-clean-20260723/';
const DATASET = V3 + 'files/dataset_rfdetr_768/';
const TRAIN = DATASET + 'train/';
const TEST = DATASET + 'test/';
const VALID = DATASET + 'valid/';

/** Directory tree — folders only. Mirrors the real bucket layout. */
const FOLDERS = {
  '': ['code/', 'datasets/', 'models/', 'preview-showcase/', 'shared/'],
  'datasets/': [
    'datasets/cbse-pdfs/',
    'datasets/local-archive/',
    'datasets/scratch-pre-post/',
    'datasets/toruanno-archive/',
  ],
  'datasets/local-archive/': [ARCHIVE],
  [ARCHIVE]: [
    ARCHIVE + 'diabolikv2-selected-sources-20260704/',
    V3,
    ARCHIVE + 'diabolikv3-combined-fresh-20260722/',
    ARCHIVE + 'diabolikv3-reviewed-gt-20260725/',
    ARCHIVE + 'ocr-gold-holdout-v1-source/',
    ARCHIVE + 'sam3-diagram-table-rfdetr-768/',
    ARCHIVE + 'scratch-dataset-batch-001-clean-mapped/',
    ARCHIVE + 'scratch-dataset-batch-001-improved/',
    ARCHIVE + 'scratch-dataset-batch-002/',
    ARCHIVE + 'storage-archive-smoke/',
  ],
  [V3]: [V3 + 'files/'],
  [V3 + 'files/']: [DATASET],
  [DATASET]: [TRAIN, TEST, VALID],
  'datasets/toruanno-archive/': [TORU],
  [TORU]: [TORU + 'diabolik-v3-textbook-diagram-review-20260724/'],
};

/**
 * Leaf directories holding objects. Counts for train/test/valid are the real
 * measured figures — 12,946 is the directory the virtualization contract is
 * checked against.
 */
const FILE_DIRS = {
  [TRAIN]: { count: 12946, style: 'mixed' },
  [TEST]: { count: 1847, style: 'sam3' },
  [VALID]: { count: 923, style: 'sam3' },
  [DATASET]: { count: 2, style: 'manifest' },
  'datasets/cbse-pdfs/': { count: 64, style: 'pdf' },
  'datasets/scratch-pre-post/': { count: 218, style: 'sam3' },
  [TORU + 'diabolik-v3-textbook-diagram-review-20260724/']: { count: 1204, style: 'mistral' },
  [ARCHIVE + 'storage-archive-smoke/']: { count: 3, style: 'sam3' },
};

const PREVIEW_MD = Buffer.from(`# Quick Look for S3\n\nThis Markdown document is rendered safely inside the app.\n\n## What it proves\n\n- **Space** opens and closes the preview.\n- Arrow keys move through nearby files.\n- Raw HTML is escaped: <script>window.previewInjected = true</script>\n\n| Format | Viewer |\n| --- | --- |\n| Images | Gallery |\n| Markdown | Rendered and source |\n| PDF | Range-loaded pages |\n\n\`\`\`python\nprint("S3Finder preview")\n\`\`\`\n`);

const PREVIEW_JSON = Buffer.from(JSON.stringify({
  app: 'S3Finder', preview: true,
  formats: ['images', 'markdown', 'pdf', 'code'],
  cache: { persistent: true, key: 'bucket + key + ETag + range' },
}, null, 2));

const PREVIEW_PY = Buffer.from(`from dataclasses import dataclass\n\n@dataclass\nclass Preview:\n    bucket: str\n    key: str\n    cached: bool = True\n\nprint(Preview("demo", "notes/readme.md"))\n`);

function minimalPdf() {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
    null,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  const stream = 'BT /F1 26 Tf 72 700 Td (S3Finder PDF Preview) Tj /F1 13 Tf 0 -36 Td (Loaded with byte ranges and rendered by PDF.js.) Tj ET';
  objects[3] = `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`;
  let out = '%PDF-1.4\n';
  const offsets = [0];
  objects.forEach((body, i) => {
    offsets.push(Buffer.byteLength(out));
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  // Keep xref beyond the first 1 MiB so the preview self-test exercises the
  // PDFDataRangeTransport path instead of silently passing with an in-memory
  // one-shot document. Comment lines are valid inert PDF bytes.
  const padLine = `% ${'range-fixture'.repeat(8)}\n`;
  out += padLine.repeat(Math.ceil((1.2 * 1024 * 1024) / Buffer.byteLength(padLine)));
  const xref = Buffer.byteLength(out);
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    out += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out);
}

const PREVIEW_PDF = minimalPdf();
const PREVIEW_OBJECTS = new Map([
  ['preview-showcase/README.md', { bytes: PREVIEW_MD, mime: 'text/markdown', kind: 'markdown' }],
  ['preview-showcase/config.json', { bytes: PREVIEW_JSON, mime: 'application/json', kind: 'json' }],
  ['preview-showcase/preview.py', { bytes: PREVIEW_PY, mime: 'text/plain', kind: 'code' }],
  ['preview-showcase/guide.pdf', { bytes: PREVIEW_PDF, mime: 'application/pdf', kind: 'pdf' }],
]);

/**
 * Fault injection so the renderer's degraded states (frontend-spec.md §6) can be
 * exercised without breaking anything real.
 */
const FAULTS = {
  'shared/': () => errors.permission('s3:ListBucket',
    'Listing this prefix requires s3:ListBucket on shared/.'),
  'code/': () => errors.network('Connection reset while listing code/.'),
  'models/': null, // resolves, but empty
};

/** Deterministic PRNG so a reload shows the same bucket, not a new one. */
function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hash32(str) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

const hex = (rnd, n) =>
  Array.from({ length: n }, () => '0123456789abcdef'[Math.floor(rnd() * 16)]).join('');

const KIND_BY_EXT = {
  jpg: 'jpeg', jpeg: 'jpeg', png: 'png', json: 'json', pdf: 'pdf', txt: 'text', yaml: 'yaml',
};

function filename(style, i, rnd) {
  switch (style) {
    case 'sam3':
      return `diabolik_d1_sam3__all_${String(i + 1).padStart(6, '0')}.jpg`;
    case 'mistral':
      return `mistral_reviewed__${hex(rnd, 16)}__dup-${String(i % 4).padStart(2, '0')}.jpg`;
    case 'pdf':
      return `cbse_class10_${2018 + (i % 8)}_set${(i % 3) + 1}_p${String(i).padStart(3, '0')}.pdf`;
    case 'manifest':
      return i === 0 ? 'manifest.json' : 'data.yaml';
    case 'mixed':
    default:
      return i % 3 === 0
        ? `mistral_reviewed__${hex(rnd, 16)}__dup-${String(i % 4).padStart(2, '0')}.jpg`
        : `diabolik_d1_sam3__all_${String(i + 1).padStart(6, '0')}.jpg`;
  }
}

/**
 * Object sizes track the measured distribution: 722 KB mean, ~1.2 MB max.
 * Getting this right matters — it drives the byte counters and the status bar.
 */
function sizeFor(style, rnd) {
  if (style === 'manifest') return Math.floor(4_000_000 + rnd() * 1_200_000);
  if (style === 'pdf') return Math.floor(800_000 + rnd() * 3_000_000);
  return Math.floor(250_000 + rnd() * 950_000);
}

const cache = new Map();

function buildDir(prefix) {
  if (cache.has(prefix)) return cache.get(prefix);

  const folders = (FOLDERS[prefix] || []).map((p) => ({
    type: 'folder',
    key: p,
    name: p.slice(prefix.length).replace(/\/$/, ''),
    size: 0,
    etag: '',
    modified: '2026-08-12T17:16:50Z',
    kind: 'folder',
  }));

  const spec = FILE_DIRS[prefix];
  const files = [];
  if (prefix === 'preview-showcase/') {
    const names = ['hero-one.png', 'hero-two.png', ...[...PREVIEW_OBJECTS.keys()].map((k) => k.slice(prefix.length))];
    names.forEach((name, i) => {
      const record = PREVIEW_OBJECTS.get(prefix + name);
      files.push({
        type: 'object', key: prefix + name, name,
        size: record ? record.bytes.length : 722 * 1024,
        etag: `preview-${String(i + 1).padStart(2, '0')}`,
        modified: `2026-08-14T11:${String(20 + i).padStart(2, '0')}:00Z`,
        kind: record ? record.kind : 'png',
      });
    });
  }
  if (spec) {
    const rnd = mulberry32(hash32(prefix));
    for (let i = 0; i < spec.count; i++) {
      const name = filename(spec.style, i, rnd);
      const ext = name.split('.').pop();
      const day = 10 + Math.floor(rnd() * 3);
      const hh = String(Math.floor(rnd() * 24)).padStart(2, '0');
      const mm = String(Math.floor(rnd() * 60)).padStart(2, '0');
      files.push({
        type: 'object',
        key: prefix + name,
        name,
        size: sizeFor(spec.style, rnd),
        etag: hex(rnd, 32),
        modified: `2026-08-${day}T${hh}:${mm}:50Z`,
        kind: KIND_BY_EXT[ext] || 'binary',
      });
    }
  }

  const entries = folders.concat(files);
  cache.set(prefix, entries);
  return entries;
}

function previewObject(key) {
  return PREVIEW_OBJECTS.get(key) || null;
}

const COMPARATORS = {
  name: (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }),
  size: (a, b) => a.size - b.size,
  modified: (a, b) => a.modified.localeCompare(b.modified),
};

/**
 * The index query. Folders always sort before objects, matching Finder.
 * Sorting and searching happen here because the real implementation does them
 * in SQLite (<1 ms at 692k rows), not in the renderer.
 */
function listDirectory(prefix, opts = {}) {
  const fault = Object.prototype.hasOwnProperty.call(FAULTS, prefix) ? FAULTS[prefix] : undefined;
  if (typeof fault === 'function') throw fault();

  let entries = buildDir(prefix);

  const search = (opts.search || '').trim().toLowerCase();
  if (search) entries = entries.filter((e) => e.name.toLowerCase().includes(search));

  const cmp = COMPARATORS[opts.sort] || COMPARATORS.name;
  const dir = opts.dir === 'desc' ? -1 : 1;
  entries = entries.slice().sort((a, b) => {
    if (a.type !== b.type) return a.type === 'folder' ? -1 : 1;
    return cmp(a, b) * dir;
  });

  const total = entries.length;
  const totalBytes = entries.reduce((s, e) => s + e.size, 0);
  const offset = Math.max(0, opts.offset | 0);
  const limit = opts.limit == null ? total : Math.max(0, opts.limit | 0);

  return {
    entries: entries.slice(offset, offset + limit),
    total,
    totalBytes,
    indexing: false,
    prefix,
  };
}

function exists(prefix) {
  return prefix === '' ||
    Object.prototype.hasOwnProperty.call(FOLDERS, prefix) ||
    Object.prototype.hasOwnProperty.call(FILE_DIRS, prefix) ||
    Object.prototype.hasOwnProperty.call(FAULTS, prefix);
}

const BUCKETS = [
  { name: 'intelgrader-shared-data-bucket', region: 'ap-south-1', added: 'by-name' },
];

module.exports = { listDirectory, exists, previewObject, BUCKETS, TRAIN, DATASET };
