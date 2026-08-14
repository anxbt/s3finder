/**
 * Modal sheet — frontend-spec.md §3.
 *
 * Slides down from the titlebar, the way a macOS sheet does. Used for every
 * "add" flow: connection, bucket, EC2 region.
 *
 * The renderer collects credentials here but never keeps them: values go
 * straight over IPC to the main process and the field objects are dropped when
 * the sheet closes. Nothing is written to localStorage, and password fields
 * carry autocomplete="off" so Chromium's saver never sees them.
 */

const FOCUSABLE = 'input, select, textarea, button';

export class Sheet {
  constructor(host) {
    this.host = host;
    this.el = null;
    this._onKey = null;
  }

  get isOpen() { return Boolean(this.el); }

  /**
   * @param spec {title, description?, note?, fields[], submitLabel?, onSubmit}
   *   onSubmit(values) may throw { field?, message } to show an inline error
   *   and keep the sheet open.
   * @returns Promise<boolean> — true if submitted, false if cancelled.
   */
  open(spec) {
    if (this.el) this.close();

    return new Promise((resolve) => {
      const wrap = document.createElement('div');
      wrap.className = 'sheet-wrap';
      wrap.innerHTML = `
        <div class="sheet-backdrop"></div>
        <form class="sheet" novalidate>
          <h2></h2>
          <p class="sheet-desc"></p>
          <div class="sheet-fields"></div>
          <p class="sheet-note"></p>
          <p class="sheet-error" hidden></p>
          <div class="sheet-actions">
            <button type="button" class="btn cancel">Cancel</button>
            <button type="submit" class="btn primary"></button>
          </div>
        </form>`;

      const form = wrap.querySelector('form');
      const fieldsEl = wrap.querySelector('.sheet-fields');
      const errEl = wrap.querySelector('.sheet-error');
      const submitBtn = wrap.querySelector('.primary');

      wrap.querySelector('h2').textContent = spec.title;
      const desc = wrap.querySelector('.sheet-desc');
      desc.textContent = spec.description || '';
      desc.hidden = !spec.description;
      const note = wrap.querySelector('.sheet-note');
      note.textContent = spec.note || '';
      note.hidden = !spec.note;
      submitBtn.textContent = spec.submitLabel || 'Add';

      /**
       * `spec.fields` may be an array, or a function of the current values so
       * the form can change shape — the Source picker swaps between typed keys,
       * an AWS profile, and .env, which need different inputs.
       */
      let controls = new Map();
      const build = (values) => {
        const list = typeof spec.fields === 'function' ? spec.fields(values) : spec.fields;
        const next = new Map();
        const frag = document.createDocumentFragment();
        // `values` wins over the field's default so a rerender preserves what
        // the user already typed — otherwise changing the Source picker would
        // wipe the bucket name entered above it.
        for (const f of list) frag.appendChild(this.#field(f, next, values));
        fieldsEl.replaceChildren(frag);
        controls = next;

        for (const f of list) {
          if (!f.rerender) continue;
          const el = controls.get(f.name);
          if (!el) continue;
          el.addEventListener('change', () => {
            const current = {};
            for (const [n, c] of controls) current[n] = c.value;
            build(current);
            const again = controls.get(f.name);
            if (again) again.focus();
          });
        }
      };
      build({});

      const finish = (submitted) => { this.close(); resolve(submitted); };

      wrap.querySelector('.cancel').addEventListener('click', () => finish(false));
      wrap.querySelector('.sheet-backdrop').addEventListener('click', () => finish(false));

      this._onKey = (e) => { if (e.key === 'Escape') finish(false); };
      document.addEventListener('keydown', this._onKey);

      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        errEl.hidden = true;
        for (const el of controls.values()) el.closest('.sheet-field').classList.remove('bad');

        const values = {};
        for (const [name, el] of controls) values[name] = el.value.trim();

        submitBtn.disabled = true;
        submitBtn.textContent = 'Checking…';
        try {
          await spec.onSubmit(values);
          finish(true);
        } catch (err) {
          errEl.textContent = (err && err.message) || 'Something went wrong.';
          errEl.hidden = false;
          const bad = err && err.field && controls.get(err.field);
          if (bad) { bad.closest('.sheet-field').classList.add('bad'); bad.focus(); }
          submitBtn.disabled = false;
          submitBtn.textContent = spec.submitLabel || 'Add';
        }
      });

      this.host.appendChild(wrap);
      this.el = wrap;
      requestAnimationFrame(() => wrap.classList.add('in'));
      const first = fieldsEl.querySelector(FOCUSABLE);
      if (first) first.focus();
      return undefined;
    });
  }

  close() {
    if (this._onKey) document.removeEventListener('keydown', this._onKey);
    this._onKey = null;
    if (this.el) { this.el.remove(); this.el = null; }
  }

  #field(f, controls, values = {}) {
    // A labelled rule, for grouping credential fields inside a larger form.
    if (f.type === 'divider') {
      const d = document.createElement('div');
      d.className = 'sheet-divider';
      d.innerHTML = '<span></span>';
      d.querySelector('span').textContent = f.label;
      return d;
    }

    const wrap = document.createElement('label');
    wrap.className = 'sheet-field';

    const label = document.createElement('span');
    label.className = 'sheet-label';
    label.textContent = f.label + (f.optional ? '  (optional)' : '');
    wrap.appendChild(label);

    // A value already entered survives a rerender; otherwise fall back to the
    // field's declared default.
    const prior = Object.prototype.hasOwnProperty.call(values, f.name)
      ? values[f.name] : undefined;
    const initial = prior !== undefined && prior !== '' ? prior : f.value;

    let el;
    if (f.type === 'select') {
      el = document.createElement('select');
      el.className = 'sheet-input';
      for (const o of f.options) {
        const opt = document.createElement('option');
        opt.value = typeof o === 'string' ? o : o.value;
        opt.textContent = typeof o === 'string' ? o : o.label;
        el.appendChild(opt);
      }
      if (initial) el.value = initial;
    } else {
      el = document.createElement('input');
      el.className = 'sheet-input';
      el.type = f.type === 'password' ? 'password' : 'text';
      el.placeholder = f.placeholder || '';
      el.value = initial || '';
      el.autocomplete = 'off';
      el.spellcheck = false;
      if (f.mono) el.classList.add('mono');
    }
    // Field name is exposed on the element so tests (and DevTools) can address
    // inputs by name rather than by position, which shifts as forms change.
    el.dataset.field = f.name;
    wrap.appendChild(el);
    controls.set(f.name, el);

    if (f.help) {
      const help = document.createElement('span');
      help.className = 'sheet-help';
      help.textContent = f.help;
      wrap.appendChild(help);
    }
    return wrap;
  }
}
