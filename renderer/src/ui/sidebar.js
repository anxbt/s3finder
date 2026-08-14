/**
 * Sidebar — frontend-spec.md §3.
 *
 * Two sections only: Buckets and Compute. A connection is NOT a peer list; it
 * is a group header, and buckets and EC2 regions sit under the connection they
 * belong to. That makes a second AWS account a natural grouping rather than a
 * third section to cross-reference.
 *
 * There are no invented shortcuts here. Everything shown is something the user
 * added.
 *
 *   BUCKETS                              +
 *     intelgrader · ap-south-1           x
 *        my-training-data
 *   COMPUTE                              +
 *     intelgrader · ap-south-1           x
 *        ap-south-1
 */

export class Sidebar {
  constructor(el, opts = {}) {
    this.el = el;
    this.on = opts;
    this.state = {
      connections: [], buckets: [], ec2Regions: [],
      bucket: null, ec2Region: null, view: 's3',
    };
  }

  update(patch) { Object.assign(this.state, patch); this.render(); }

  render() {
    const { connections, buckets, ec2Regions, bucket, ec2Region, view } = this.state;
    this.el.replaceChildren();

    this.#section('Buckets', () => this.on.onAddBucket());
    if (!connections.length) {
      this.#empty('No connection yet — click + to add one');
    } else {
      for (const c of connections) {
        const mine = buckets.filter((b) => b.connectionId === c.id);
        this.#group(c, () => this.on.onRemoveConnection(c));
        if (!mine.length) this.#empty('No buckets');
        for (const b of mine) {
          this.#item({
            label: b.name,
            glyph: '🪣',
            detail: b.region,
            title: `${b.name} — ${b.region}`,
            selected: view === 's3' && b.name === bucket,
            onClick: () => this.on.onSelectBucket(b),
            onRemove: () => this.on.onRemoveBucket(b),
          });
        }
      }
    }

    this.#section('Compute', () => this.on.onAddEc2Region());
    if (!connections.length) {
      this.#empty('Add a connection first');
    } else {
      for (const c of connections) {
        const mine = ec2Regions.filter((r) => r.connectionId === c.id);
        if (!mine.length) continue;
        this.#group(c, () => this.on.onRemoveConnection(c));
        for (const r of mine) {
          this.#item({
            label: r.region,
            glyph: '🖥',
            selected: view === 'ec2' && r.region === ec2Region,
            onClick: () => this.on.onOpenEc2(r),
            onRemove: () => this.on.onRemoveEc2Region(r),
          });
        }
      }
      if (!ec2Regions.length) this.#empty('No regions — click + to scan one');
    }
  }

  #section(label, onAdd) {
    const d = document.createElement('div');
    d.className = 'sb-section';
    const span = document.createElement('span');
    span.textContent = label;
    d.appendChild(span);
    if (onAdd) {
      const b = document.createElement('button');
      b.className = 'sb-add';
      b.textContent = '+';
      b.title = `Add ${label.replace(/s$/, '').toLowerCase()}`;
      b.addEventListener('click', (e) => { e.stopPropagation(); onAdd(); });
      d.appendChild(b);
    }
    this.el.appendChild(d);
  }

  /** Connection group header. Removing it removes everything beneath it. */
  #group(conn, onRemove) {
    const from = conn.source === 'profile' ? 'AWS profile'
      : conn.source === 'env' ? '.env' : 'typed keys';
    const d = document.createElement('div');
    d.className = 'sb-group';
    d.title = `${conn.identity || conn.name} · ${conn.accessKeyIdMasked}`
      + `${conn.accountMasked ? ` · account ${conn.accountMasked}` : ''} · from ${from}`;

    const name = document.createElement('span');
    name.className = 'sb-group-name';
    name.textContent = conn.name;

    const meta = document.createElement('span');
    meta.className = 'sb-group-meta';
    meta.textContent = conn.region;

    const x = document.createElement('button');
    x.className = 'sb-remove';
    x.textContent = '×';
    x.title = `Disconnect ${conn.name} and remove everything under it`;
    x.addEventListener('click', (e) => { e.stopPropagation(); onRemove(); });

    d.append(name, meta, x);
    this.el.appendChild(d);
  }

  #empty(text) {
    const d = document.createElement('div');
    d.className = 'sb-empty';
    d.textContent = text;
    this.el.appendChild(d);
  }

  #item({ label, glyph, detail, title, selected, onClick, onRemove }) {
    const d = document.createElement('div');
    d.className = 'sb-item nested' + (selected ? ' sel' : '');
    if (title) d.title = title;

    const g = document.createElement('span');
    g.className = 'sb-glyph';
    g.textContent = glyph || '';
    const l = document.createElement('span');
    l.className = 'sb-label';
    l.textContent = label;
    d.append(g, l);

    if (detail) {
      const s = document.createElement('span');
      s.className = 'sb-detail';
      s.textContent = detail;
      d.appendChild(s);
    }
    if (onRemove) {
      const x = document.createElement('button');
      x.className = 'sb-remove';
      x.textContent = '×';
      x.title = `Remove ${label}`;
      x.addEventListener('click', (e) => { e.stopPropagation(); onRemove(); });
      d.appendChild(x);
    }
    if (onClick) d.addEventListener('click', onClick);

    this.el.appendChild(d);
  }
}
