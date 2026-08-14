'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('the hidden attribute always suppresses component display rules', () => {
  const css = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'src', 'app.css'), 'utf8');
  assert.match(css, /\[hidden\]\s*\{\s*display:\s*none\s*!important;\s*\}/);
});

test('macOS visual refinement keeps native material and layered folder artwork', () => {
  const root = path.join(__dirname, '..');
  const main = fs.readFileSync(path.join(root, 'main', 'index.js'), 'utf8');
  const css = fs.readFileSync(path.join(root, 'renderer', 'src', 'app.css'), 'utf8');

  assert.match(main, /vibrancy:\s*'sidebar'/);
  assert.match(main, /visualEffectState:\s*'followWindow'/);
  assert.doesNotMatch(main, /transparent:\s*isMac/);
  assert.match(css, /\.sidebar\s*\{[^}]*background:\s*var\(--sidebar-material\)/s);
  assert.match(css, /\.folder-glyph::before\s*\{/);
  assert.match(css, /\.folder-glyph::after\s*\{/);
  assert.match(css, /var\(--folder-front-mid\)/);
});

test('Quick Look is a custom cross-platform layer with Finder keyboard semantics', () => {
  const root = path.join(__dirname, '..');
  const html = fs.readFileSync(path.join(root, 'renderer', 'index.html'), 'utf8');
  const preview = fs.readFileSync(path.join(root, 'renderer', 'src', 'ui', 'preview.js'), 'utf8');
  const main = fs.readFileSync(path.join(root, 'main', 'index.js'), 'utf8');

  assert.match(html, /<div id="preview" hidden><\/div>/);
  assert.match(preview, /if \(event\.repeat\) return;/);
  assert.match(preview, /event\.code === 'Space'/);
  assert.match(preview, /event\.key === 'Escape'/);
  assert.match(preview, /event\.key === 'ArrowLeft' \|\| event\.key === 'ArrowRight'/);
  assert.match(preview, /editableTarget\(event\.target\)/);
  assert.doesNotMatch(main, /\.previewFile\(/);
});

test('preview renderers enforce safe Markdown and bounded PDF loading', () => {
  const root = path.join(__dirname, '..');
  const preview = fs.readFileSync(path.join(root, 'renderer', 'src', 'ui', 'preview.js'), 'utf8');

  assert.match(preview, /markdownit\(\{ html: false, linkify: false/);
  assert.match(preview, /pre\.textContent = this\.markdownText/);
  assert.match(preview, /disableStream: true/);
  assert.match(preview, /disableAutoFetch: true/);
  assert.match(preview, /const PDF_CHUNK = 1024 \* 1024/);
  assert.match(preview, /const IMAGE_EDGE = 4096/);
  assert.match(preview, /const IMAGE_LIMIT = 64 \* 1024 \* 1024/);
});
