// Smart guides for laying objects out on the picture (README, "Moving objects").
// scene.js asks this file while a drag moves, turns or scales the selection; this
// file only does the 2D screen-space arithmetic and draws the guides. Everything
// is in px on the canvas (0, 0 = the picture's top-left corner), so the picture's
// edges, centre lines and thirds follow the output format (format.js).
//
// While dragging, the moving box (the screen box round the selection's projected
// corners, frames included: scene.js boxOf, as the selection overlay draws it)
// snaps its left / centre / right and top / middle / bottom to:
//   the picture's edges, centre lines and thirds
//   other visible objects' edges and centres
//   equal spacing with its neighbours in the same row or column (as Figma does)
//   the grid, if one is chosen
// when within the snap distance (px on screen). The closest candidate on each axis
// wins. Thin lines show what it snapped to, only while dragging.
// Turning snaps near 15° steps, scaling near round factors (25 %, 50 %, 100 %, 200 % …).
//
// Switch and choices (opts, saved):
//   scene.snap      on / off (button 'scene.snap': MIDI-learnable, in the palette)
//   snap.dist       px on screen (4, 8, 12, 16; default 8)
//   snap.grid       0 (no grid) or the cells across the picture's short side (8, 16, 32)
//   snap.gridShow   'drag' (only while dragging) or 'always'
// Holding ⌘ / Ctrl while dragging bypasses snapping (with Snap off, ⌘ gives the old
// fixed steps instead: scene.js).
(function () {
  const MV = window.MV;
  const P = MV.params;
  const SVG = 'http://www.w3.org/2000/svg';
  const DISTS = [4, 8, 12, 16];
  const GRIDS = [0, 8, 16, 32];
  const ANGLE_STEP = 15;
  const ANGLE_TOL = 4; // degrees
  const FACTORS = [0.25, 0.5, 0.75, 1, 1.5, 2, 3, 4];

  const on = () => !!P.opt('scene.snap', true);
  const dist = () => { const d = +P.opt('snap.dist', 8); return DISTS.includes(d) ? d : 8; };
  const grid = () => { const g = +P.opt('snap.grid', 0); return GRIDS.includes(g) ? g : 0; };
  const gridShow = () => (P.opt('snap.gridShow', 'drag') === 'always' ? 'always' : 'drag');
  // Does this event snap: Snap on, unless ⌘ / Ctrl bypasses it.
  const live = (e) => on() !== !!(e && (e.metaKey || e.ctrlKey));

  // The grid's lines along one side (length n px), centred on the picture so its
  // centre line is one of them: cells of size the short side / grid().
  function gridLines(n, w, h) {
    const g = grid();
    if (!g) return [];
    const cell = Math.min(w, h) / g;
    const out = [];
    const c = n / 2;
    for (let k = -Math.ceil(c / cell); k <= Math.ceil(c / cell); k++) {
      const x = c + k * cell;
      if (x >= -0.01 && x <= n + 0.01) out.push(x);
    }
    return out;
  }

  // A drag's snapping: the boxes of the other objects showing ([x0, y0, x1, y1]
  // px), the picture's size. Worked out once when the drag starts.
  function begin(others, w, h) {
    return { others: others.filter(Boolean), w, h, guides: [] };
  }

  const ov = (a0, a1, b0, b1) => a0 < b1 && a1 > b0;

  // Every candidate move along one axis (0: x, 1: y) for box b: [{ d, guides }].
  function candidates(s, b, ax) {
    const i0 = ax, i1 = ax + 2, j0 = 1 - ax, j1 = 3 - ax; // along, and across
    const n = ax ? s.h : s.w, m = ax ? s.w : s.h;
    const feats = [b[i0], (b[i0] + b[i1]) / 2, b[i1]];
    const out = [];
    // A line across the picture at v along this axis, from a to c across.
    const line = (v, a, c, cls) => (ax ? { x1: a, y1: v, x2: c, y2: v, cls } : { x1: v, y1: a, x2: v, y2: c, cls });
    const lineTo = (v, cls, a, c) => { for (const f of feats) out.push({ d: v - f, guides: [line(v, a, c, cls)] }); };
    for (const v of [0, n / 3, n / 2, (2 * n) / 3, n]) lineTo(v, 'pic', 0, m);
    for (const o of s.others) {
      const a = Math.min(o[j0], b[j0]), c = Math.max(o[j1], b[j1]);
      for (const v of [o[i0], (o[i0] + o[i1]) / 2, o[i1]]) lineTo(v, 'obj', a, c);
    }
    for (const v of gridLines(n, s.w, s.h)) for (const f of feats) out.push({ d: v - f, guides: [], grid: true });
    // Equal spacing: neighbours in the same row (for x) or column (for y).
    const tol = dist();
    const row = s.others.filter((o) => ov(o[j0], o[j1], b[j0], b[j1]));
    const size = b[i1] - b[i0];
    const before = row.filter((o) => o[i1] <= b[i0] + tol).sort((p, q) => q[i1] - p[i1]);
    const after = row.filter((o) => o[i0] >= b[i1] - tol).sort((p, q) => p[i0] - q[i0]);
    // A gap's marker: from p's far side to q's near side, across where they meet.
    const gap = (lo, hi, p, q) => {
      const a = Math.max(p[j0], q[j0]), c = Math.min(p[j1], q[j1]);
      const mid = a < c ? (a + c) / 2 : (p[j0] + p[j1] + q[j0] + q[j1]) / 4;
      return ax ? { x1: mid, y1: lo, x2: mid, y2: hi, cls: 'gap' } : { x1: lo, y1: mid, x2: hi, y2: mid, cls: 'gap' };
    };
    // Where the box would be (its near edge at x) as a box, for the markers.
    const at = (x) => { const q = b.slice(); q[i0] = x; q[i1] = x + size; return q; };
    const L = before[0], R = after[0];
    if (L && R) {
      const x = (L[i1] + R[i0] - size) / 2;
      if (x >= L[i1]) out.push({ d: x - b[i0], guides: [gap(L[i1], x, L, at(x)), gap(x + size, R[i0], at(x), R)] });
    }
    if (L) {
      const L2 = s.others.filter((o) => o !== L && o[i1] <= L[i0] && ov(o[j0], o[j1], L[j0], L[j1])).sort((p, q) => q[i1] - p[i1])[0];
      if (L2) { const g = L[i0] - L2[i1], x = L[i1] + g; out.push({ d: x - b[i0], guides: [gap(L2[i1], L[i0], L2, L), gap(L[i1], x, L, at(x))] }); }
    }
    if (R) {
      const R2 = s.others.filter((o) => o !== R && o[i0] >= R[i1] && ov(o[j0], o[j1], R[j0], R[j1])).sort((p, q) => p[i0] - q[i0])[0];
      if (R2) { const g = R2[i0] - R[i1], x = R[i0] - g - size; out.push({ d: x - b[i0], guides: [gap(R[i1], R2[i0], R, R2), gap(x + size, R[i0], at(x), R)] }); }
    }
    return out;
  }

  // The move [dx, dy] (px) that snaps box b, and the guides for it (kept in s.guides).
  function fit(s, b) {
    const tol = dist();
    const d = [0, 0];
    for (const ax of [0, 1]) {
      let best = null;
      for (const c of candidates(s, b, ax)) if (Math.abs(c.d) <= tol && (!best || Math.abs(c.d) < Math.abs(best.d) - 1e-6)) best = c;
      if (best) d[ax] = best.d;
    }
    // The guides: whatever the snapped box lines up with now.
    const nb = [b[0] + d[0], b[1] + d[1], b[2] + d[0], b[3] + d[1]];
    const g = [];
    for (const ax of [0, 1]) for (const c of candidates(s, nb, ax)) if (Math.abs(c.d) < 0.5) g.push(...c.guides);
    s.guides = dedupe(g);
    return d;
  }
  function dedupe(g) {
    const seen = new Set();
    return g.filter((x) => { const k = [x.x1, x.y1, x.x2, x.y2].map((q) => q.toFixed(1)).join() + x.cls; if (seen.has(k)) return false; seen.add(k); return true; });
  }

  // An angle (degrees) to the nearest 15° step, if it is within a few degrees of it.
  function angle(a) {
    const t = Math.round(a / ANGLE_STEP) * ANGLE_STEP;
    return Math.abs(a - t) <= ANGLE_TOL ? t : a;
  }
  // A scale k to a round factor when the handle (at r px from the centre; r0 at
  // factor k0) is within the snap distance of where that factor puts it.
  function factor(k, r, r0, k0) {
    let best = k, bd = dist();
    for (const t of FACTORS) {
      const dd = Math.abs((r0 * t) / (k0 || 1) - r);
      if (dd <= bd) { bd = dd; best = t; }
    }
    return best;
  }

  // ---- drawing ------------------------------------------------------------------

  const ui = {};
  function svg(tag, attrs) {
    const e = document.createElementNS(SVG, tag);
    for (const k in attrs) e.setAttribute(k, attrs[k]);
    return e;
  }
  let shown = '';
  // frame: [left, top, width, height] of the canvas in the stage; guides: the
  // drag's (null when not dragging); dragging: an object is being moved.
  function paint(stage, frame, guides, dragging) {
    if (!ui.svg) {
      ui.svg = svg('svg', { class: 'overlay snapguides', 'aria-hidden': 'true' });
      ui.grid = svg('path', { class: 'grid', d: '' });
      ui.lines = svg('g', {});
      ui.svg.append(ui.grid, ui.lines);
      stage.append(ui.svg);
    }
    const [, , w, h] = frame || [0, 0, 0, 0];
    const showGrid = !!frame && grid() > 0 && (gridShow() === 'always' || dragging);
    const g = guides && frame ? guides : [];
    const key = (frame || []).join() + '|' + showGrid + grid() + '|' + g.map((x) => [x.x1, x.y1, x.x2, x.y2].map((q) => q.toFixed(1)).join() + x.cls).join(';');
    if (key === shown) return;
    shown = key;
    const vis = showGrid || g.length > 0;
    ui.svg.classList.toggle('on', vis);
    if (!vis) { ui.lines.textContent = ''; return; }
    Object.assign(ui.svg.style, { left: frame[0] + 'px', top: frame[1] + 'px', width: w + 'px', height: h + 'px' });
    ui.svg.setAttribute('viewBox', '0 0 ' + w + ' ' + h);
    let d = '';
    if (showGrid) {
      for (const x of gridLines(w, w, h)) d += 'M' + x.toFixed(1) + ' 0V' + h.toFixed(1);
      for (const y of gridLines(h, w, h)) d += 'M0 ' + y.toFixed(1) + 'H' + w.toFixed(1);
    }
    ui.grid.setAttribute('d', d);
    ui.lines.textContent = '';
    for (const x of g) {
      ui.lines.append(svg('line', { class: 'guide ' + x.cls, x1: x.x1.toFixed(1), y1: x.y1.toFixed(1), x2: x.x2.toFixed(1), y2: x.y2.toFixed(1) }));
      if (x.cls === 'gap') {
        // Small end ticks, across the gap.
        const vert = Math.abs(x.x1 - x.x2) < 0.01;
        for (const [px, py] of [[x.x1, x.y1], [x.x2, x.y2]]) {
          ui.lines.append(svg('line', vert ? { class: 'guide gap', x1: px - 4, y1: py, x2: px + 4, y2: py } : { class: 'guide gap', x1: px, y1: py - 4, x2: px, y2: py + 4 }));
        }
      }
    }
  }

  // ---- controls -----------------------------------------------------------------

  const buttons = new Set();
  function paintButtons() {
    const o = on();
    for (const b of buttons) if (b.classList.contains('on') !== o) { b.classList.toggle('on', o); b.setAttribute('aria-pressed', String(o)); }
  }
  function toggle(v) {
    P.setOpt('scene.snap', v == null ? !on() : !!v);
    paintButtons();
  }
  function button(small) {
    const b = document.createElement('button');
    b.className = 'btn sm snapbtn';
    b.textContent = 'Snap';
    b.dataset.map = 'scene.snap';
    b.title = 'Snap objects to the picture, each other, even spacing and the grid while dragging (⌘ / Ctrl while dragging: no snapping)';
    b.addEventListener('click', (e) => { e.stopPropagation(); P.target('scene.snap').fire(); });
    buttons.add(b);
    paintButtons();
    return b;
  }
  function select(label, key, list, def, fmt) {
    const s = document.createElement('select');
    s.setAttribute('aria-label', label);
    s.title = label;
    for (const x of list) s.append(new Option(fmt(x), String(x)));
    s.value = String(P.opt(key, def));
    s.addEventListener('change', () => { const v = s.value; P.setOpt(key, /^\d+$/.test(v) ? +v : v); });
    return s;
  }
  // The Snap row for the Camera card: the switch, its learn dot, distance, grid and when the grid shows.
  function controls() {
    const row = document.createElement('div');
    row.className = 'snaprow';
    row.append(button(), P.learnDot('scene.snap', 'snap on / off'),
      select('Snap distance (px on screen)', 'snap.dist', DISTS, 8, (x) => x + ' px'),
      select('Grid: cells across the picture’s short side', 'snap.grid', GRIDS, 0, (x) => (x ? 'Grid ' + x : 'No grid')),
      select('Show the grid', 'snap.gridShow', ['drag', 'always'], 'drag', (x) => (x === 'drag' ? 'while dragging' : 'always')));
    return row;
  }

  P.button('scene.snap', () => toggle());

  MV.snap = {
    on, dist, grid, gridShow, live, toggle,
    begin, fit, angle, factor, gridLines,
    paint, paintButtons, button, controls,
    // For tests: the guides on screen now (lines, gaps), the grid path's length.
    get shown() { return ui.svg && ui.svg.classList.contains('on') ? { guides: ui.lines.querySelectorAll('.guide:not(.gap)').length, gaps: ui.lines.querySelectorAll('.guide.gap').length, grid: (ui.grid.getAttribute('d') || '').length } : { guides: 0, gaps: 0, grid: 0 }; },
  };
})();
