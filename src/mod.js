// Modulation: eight LFOs and a deck of sixteen macros, plus the audio bands'
// pushes (main.js hands them in with push()). None of it ever writes a slider's
// own value (P.base, what hands, MIDI, automation and recording move); once a
// frame tick() works out each modulated slider's effective value and hands it to
// P.modulate(), which the picture, the Push screen and the readouts use.
//
//   effective = denorm( (macro's say if a macro owns it, else norm(base)) + offsets )
//
// Offsets are in slider travel (0..1 across the slider), so they follow a curved
// slider's feel, as the bands always did. Only modulated ids are touched.
//
// LFO n (1..8) is a set of sliders of its own, 'lfo<n>.<param>', so it can be
// mapped, automated and modulated like any other: shape, sync, rate (Hz), div
// (tempo-synced, 1/32 to 16 bars, on MV.tempo's beat, so Live's when linked),
// phase, width (the square's pulse width), smooth, fade (fade-in, seconds after a
// restart) and amount. Its restart (free / pad / scene / bar), its source and its
// targets are in the saved config. The source is its own wave ('wave'), or one of
// the transient and pitch analysers' outputs (analysis.js: 'env.full', 'env.low',
// 'env.mid', 'env.high', 'pitch', 'note', 'conf'), 0..1, which it then follows
// instead (-1..1 like a wave, so a one-sided target moves by the value times its
// depth); smooth, fade and amount still apply. The button 'lfo<n>.restart' starts
// LFO n's cycle again (an onset can fire it). A target is { k, v, depth (-1..1), pol ('c' centred,
// 'u' one-sided) } where k says how v picks slider ids:
//   id    v is one slider id
//   pre   every slider whose id starts with v: 'o3.' everything on object 3,
//         'g2.' everything in group 2
//   card  v is an effect instance key 'o3:kaleido1': that card's sliders
//   list  v is a list of ids (a card that is not an effect: Clip, Transform…)
//   each  v is '<p>|<rest>': every '<p><n>.<rest>', e.g. 'o|opacity' is every
//         object's opacity, 'g|x' every group's x
//   type  v is '<type>.<param>': that setting on every effect of that type, on the
//         mix and every object (what an audio band pushes)
// Group kinds never pick an LFO's or a macro's own sliders; only 'id' does, and
// adding one that would make a loop (LFO 1 moving LFO 2 moving LFO 1, a macro
// owning its own LFO…) is refused. Sources are worked out in dependency order.
//
// Macro n (1..16) is the slider 'macro<n>' (0..1) with a name and a list of
// { id, min, max } in the target's slider travel (min > max turns it round). A
// slider a macro owns is locked: it follows the macro, hands and MIDI leave it.
//
// Sets (sets.js) add on last, inside tick(): after the LFOs, macros and bands they
// hand back their members' effective values (transform about the set's centre),
// so a set and an LFO on the same slider add up; one writer, one pass.
//
// Saved as opt 'mod' (the config) with the sliders' values as usual, and in
// arrangement files (save() / load()).
(function () {
  const MV = window.MV;
  const P = MV.params;
  const NL = 8, NM = 16, PAGE = 8;

  const SHAPES = ['Sine', 'Triangle', 'Saw up', 'Saw down', 'Square', 'Sample & hold', 'Smooth random'];
  // Tempo-synced lengths: beats, or (negative) bars of the time signature.
  const DIVS = [['1/32', 1 / 8], ['1/16', 1 / 4], ['1/8', 1 / 2], ['1/4', 1], ['1/2', 2], ['1 bar', -1], ['2 bars', -2], ['4 bars', -4], ['8 bars', -8], ['16 bars', -16]];
  const RETRIG = [['free', 'Free'], ['pad', 'Pad press'], ['scene', 'Scene launch'], ['bar', 'Every bar']];
  const SRCS = ['wave', 'env.full', 'env.low', 'env.mid', 'env.high', 'pitch', 'note', 'conf'];
  const pct = (v) => Math.round(v * 100) + '%';
  const LFO_PARAMS = [
    { id: 'shape', label: 'Shape', min: 0, max: SHAPES.length - 1, def: 0, fmt: (v) => SHAPES[Math.round(v)] },
    { id: 'sync', label: 'Sync', min: 0, max: 1, def: 0, fmt: (v) => (v >= 0.5 ? 'sync' : 'Hz') },
    { id: 'rate', label: 'Rate', min: 0.02, max: 20, def: 1, anchor: 0.02, curve: 3, fmt: (v) => (v < 1 ? v.toFixed(2) : v.toFixed(1)) + ' Hz' },
    { id: 'div', label: 'Length', min: 0, max: DIVS.length - 1, def: 5, fmt: (v) => DIVS[Math.round(v)][0] },
    { id: 'phase', label: 'Phase', min: 0, max: 1, def: 0, fmt: (v) => Math.round(v * 360) + '°' },
    { id: 'width', label: 'Pulse width', min: 0.02, max: 0.98, def: 0.5, fmt: pct },
    { id: 'smooth', label: 'Smooth', min: 0, max: 1, def: 0, fmt: pct },
    { id: 'fade', label: 'Fade in', min: 0, max: 10, def: 0, anchor: 0, curve: 2, fmt: (v) => v.toFixed(1) + ' s' },
    { id: 'amount', label: 'Amount', min: 0, max: 1, def: 1, fmt: pct },
  ];
  const lid = (n, p) => 'lfo' + n + '.' + p;   // n from 1
  const mid = (n) => 'macro' + n;              // n from 1
  const isSource = (id) => /^(lfo\d+\.|macro\d+$)/.test(id);

  // ---- config ---------------------------------------------------------------

  function blank() {
    const c = { lfos: [], macros: [] };
    for (let i = 0; i < NL; i++) c.lfos.push({ retrig: 'free', src: 'wave', targets: [] });
    for (let i = 0; i < NM; i++) c.macros.push({ name: 'Macro ' + (i + 1), maps: [] });
    return c;
  }
  const num = (x, lo, hi, d) => (typeof x === 'number' && isFinite(x) ? Math.max(lo, Math.min(hi, x)) : d);
  // A saved or opened config, checked, so a hand-edited file cannot break the page.
  function clean(raw) {
    const c = blank();
    if (!raw || typeof raw !== 'object') return c;
    (Array.isArray(raw.lfos) ? raw.lfos : []).slice(0, NL).forEach((l, i) => {
      if (!l) return;
      if (RETRIG.some((r) => r[0] === l.retrig)) c.lfos[i].retrig = l.retrig;
      if (SRCS.includes(l.src)) c.lfos[i].src = l.src;
      for (const t of Array.isArray(l.targets) ? l.targets : []) {
        if (!t || !['id', 'pre', 'card', 'list', 'each', 'type'].includes(t.k)) continue;
        if (t.k === 'list' ? !Array.isArray(t.v) : typeof t.v !== 'string') continue;
        const x = { k: t.k, v: t.k === 'list' ? t.v.filter((s) => typeof s === 'string') : t.v, depth: num(t.depth, -1, 1, 0.25), pol: t.pol === 'u' ? 'u' : 'c' };
        if (typeof t.name === 'string') x.name = t.name;
        c.lfos[i].targets.push(x);
      }
    });
    (Array.isArray(raw.macros) ? raw.macros : []).slice(0, NM).forEach((m, i) => {
      if (!m) return;
      if (typeof m.name === 'string' && m.name.trim()) c.macros[i].name = m.name.slice(0, 40);
      const seen = new Set();
      for (const x of Array.isArray(m.maps) ? m.maps : []) {
        if (!x || typeof x.id !== 'string' || seen.has(x.id)) continue;
        seen.add(x.id);
        c.macros[i].maps.push({ id: x.id, min: num(x.min, 0, 1, 0), max: num(x.max, 0, 1, 1) });
      }
    });
    return c;
  }
  // The config without the caches kept on targets.
  function plain() {
    return {
      lfos: cfg.lfos.map((l) => Object.assign({ retrig: l.retrig }, l.src !== 'wave' ? { src: l.src } : {}, { targets: l.targets.map((t) => { const x = { k: t.k, v: t.v, depth: t.depth, pol: t.pol }; if (t.name) x.name = t.name; return x; }) })),
      macros: cfg.macros.map((m) => ({ name: m.name, maps: m.maps.map((x) => ({ id: x.id, min: x.min, max: x.max })) })),
    };
  }

  let cfg = clean(P.opt('mod', null));
  let order = null;   // evaluation order of the sources, null: work it out again
  let owners = null;  // id -> macro index (0-based)
  const listeners = [];

  function changed() {
    order = null;
    owners = null;
    P.applyOpt('mod', plain());
    for (const fn of listeners) fn();
    refreshLocks();
    if (built) repaintUi();
  }

  // ---- sliders of the sources ---------------------------------------------------

  for (let n = 1; n <= NL; n++) {
    for (const s of LFO_PARAMS) P.define(Object.assign({}, s, { id: lid(n, s.id), long: 'LFO ' + n + ' ' + s.label }));
  }
  for (let n = 1; n <= NM; n++) {
    const m = cfg.macros[n - 1];
    P.define({ id: mid(n), min: 0, max: 1, def: 0, fmt: pct, get label() { return m.name; }, get long() { return 'Macro ' + n + (m.name !== 'Macro ' + n ? ' (' + m.name + ')' : ''); } });
  }
  // The getters above read the macro object made by this config; a new config
  // (load) keeps the same objects so they still see its names.
  function adopt(raw) {
    const c = clean(raw);
    cfg.lfos.forEach((l, i) => { l.retrig = c.lfos[i].retrig; l.src = c.lfos[i].src; l.targets = c.lfos[i].targets; });
    cfg.macros.forEach((m, i) => { m.name = c.macros[i].name; m.maps = c.macros[i].maps; });
  }

  // ---- what a target picks ----------------------------------------------------

  function esc(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
  function resolve(t) {
    if (t._ids && t._ver === P.version) return t._ids;
    let ids = [];
    const all = Object.keys(P.specs);
    if (t.k === 'id') ids = P.specs[t.v] ? [t.v] : [];
    else if (t.k === 'list') ids = t.v.filter((id) => P.specs[id] && !isSource(id));
    else if (t.k === 'pre') ids = t.v ? all.filter((id) => id.startsWith(t.v) && !isSource(id)) : [];
    else if (t.k === 'each') {
      const [pre, rest] = t.v.split('|');
      const re = new RegExp('^' + esc(pre || '') + '\\d+\\.' + esc(rest || '') + '$');
      ids = all.filter((id) => re.test(id) && !isSource(id));
    } else if (t.k === 'card') {
      const i = t.v.indexOf(':');
      const inst = MV.effects.find(t.v.slice(0, i), t.v.slice(i + 1));
      if (inst) ids = MV.effects.TYPES[inst.type].params.map((p) => inst.ids.param(p.id)).filter((id) => P.specs[id]);
    } else if (t.k === 'type') {
      const i = t.v.indexOf('.');
      const type = t.v.slice(0, i), param = t.v.slice(i + 1);
      for (const target of MV.effects.targets) for (const inst of MV.effects.chain(target)) if (inst.type === type && P.specs[inst.ids.param(param)]) ids.push(inst.ids.param(param));
    }
    t._ids = ids;
    t._ver = P.version;
    return ids;
  }
  // Effect cards come and go without changing which sliders exist only when one is
  // moved, which does not matter; adding or removing one defines or forgets
  // sliders, which P.version counts.

  function same(a, b) { return a.k === b.k && JSON.stringify(a.v) === JSON.stringify(b.v); }

  // ---- loops: which source moves which ---------------------------------------------

  // A source's node: 'L<i>' or 'M<i>' (0-based), for the sliders of an LFO or a macro.
  function nodeOf(id) {
    let m = /^lfo(\d+)\./.exec(id);
    if (m) return 'L' + (m[1] - 1);
    m = /^macro(\d+)$/.exec(id);
    return m ? 'M' + (m[1] - 1) : null;
  }
  function edges(node) {
    const out = [];
    if (node[0] === 'L') { for (const t of cfg.lfos[+node.slice(1)].targets) if (t.k === 'id') { const n = nodeOf(t.v); if (n) out.push(n); } }
    else for (const x of cfg.macros[+node.slice(1)].maps) { const n = nodeOf(x.id); if (n) out.push(n); }
    return out;
  }
  // Would `from` moving slider `id` close a loop?
  function loops(from, id) {
    const to = nodeOf(id);
    if (!to) return false;
    if (to === from) return true;
    const seen = new Set();
    const walk = (n) => {
      if (n === from) return true;
      if (seen.has(n)) return false;
      seen.add(n);
      return edges(n).some(walk);
    };
    return walk(to);
  }
  // Sources upstream first (Kahn). The guard keeps it a tree; anything left over
  // (a file made by hand with a loop) goes last, a frame behind.
  function evalOrder() {
    if (order) return order;
    const nodes = [];
    for (let i = 0; i < NL; i++) nodes.push('L' + i);
    for (let i = 0; i < NM; i++) nodes.push('M' + i);
    const indeg = {};
    for (const n of nodes) indeg[n] = 0;
    for (const n of nodes) for (const e of edges(n)) indeg[e]++;
    const out = [], queue = nodes.filter((n) => !indeg[n]);
    while (queue.length) {
      const n = queue.shift();
      out.push(n);
      for (const e of edges(n)) if (--indeg[e] === 0) queue.push(e);
    }
    for (const n of nodes) if (!out.includes(n)) out.push(n);
    return (order = out);
  }

  // ---- macros: who owns what --------------------------------------------------------

  function ownerMap() {
    if (owners) return owners;
    owners = {};
    cfg.macros.forEach((m, i) => { for (const x of m.maps) if (!(x.id in owners)) owners[x.id] = i; });
    return owners;
  }
  // The macro (1..16) owning a slider, or 0.
  function ownerOf(id) { const o = ownerMap()[id]; return o == null ? 0 : o + 1; }
  // Where a macro puts a slider it owns, in slider travel, or null.
  function heldAt(id) {
    const o = ownerMap()[id];
    if (o == null) return null;
    const x = cfg.macros[o].maps.find((e) => e.id === id);
    const m = mid(o + 1);
    const k = P.norm(m, P.values[m]);
    return x.min + (x.max - x.min) * k;
  }

  // ---- the LFOs ----------------------------------------------------------------------

  // A repeatable random number in 0..1 for LFO i's cycle n (sample & hold, smooth
  // random): the same cycle always gives the same value, so a test can know it.
  function rnd(i, n) {
    let h = (Math.floor(n) * 374761393 + (i + 1) * 668265263) | 0;
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    h ^= h >>> 16;
    return (h >>> 0) / 4294967296;
  }
  // A shape's value (-1..1) at x cycles.
  function wave(shape, x, width, i) {
    const f = x - Math.floor(x);
    switch (shape) {
      case 0: return Math.sin(2 * Math.PI * f);
      case 1: return f < 0.25 ? 4 * f : f < 0.75 ? 2 - 4 * f : 4 * f - 4;
      case 2: return 2 * f - 1;
      case 3: return 1 - 2 * f;
      case 4: return f < width ? 1 : -1;
      case 5: return rnd(i, x) * 2 - 1;
      default: {
        const a = rnd(i, x), b = rnd(i, Math.floor(x) + 1);
        const k = (1 - Math.cos(Math.PI * f)) / 2;
        return (a + (b - a) * k) * 2 - 1;
      }
    }
  }

  const st = [];
  for (let i = 0; i < NL; i++) st.push({ ph: 0, t: 0, y: null, from: 0, bar: null, x: 0, out: 0, raw: 0 });

  const v = (i, p) => P.values[lid(i + 1, p)];
  function synced(i) { return v(i, 'sync') >= 0.5; }
  function beatLen(i) {
    const d = DIVS[Math.round(v(i, 'div'))][1];
    return d < 0 ? -d * MV.tempo.bar : d;
  }

  // LFO i (0-based) starts its cycle again now (its restart button, which an onset can fire).
  function restart(i) {
    const s = st[i];
    if (!s) return;
    s.ph = 0; s.t = 0; s.from = MV.tempo.beat();
  }

  // Restart the LFOs set to restart on this kind of event ('pad' / 'scene').
  function trigger(kind) {
    let beat = null;
    cfg.lfos.forEach((l, i) => {
      if (l.retrig !== kind) return;
      if (beat == null) beat = MV.tempo.beat();
      const s = st[i];
      s.ph = 0; s.t = 0; s.from = beat;
    });
  }

  // One LFO through one frame: its output in -1..1 (amount and fade-in included
  // in s.amp, not in s.out).
  function runLfo(i, dt) {
    const s = st[i], l = cfg.lfos[i];
    const shape = Math.round(v(i, 'shape'));
    let x;
    if (synced(i)) {
      const beat = MV.tempo.beat();
      const len = beatLen(i);
      if (l.retrig === 'bar') {
        const bar = Math.floor(beat / MV.tempo.bar);
        if (s.bar !== null && bar !== s.bar) s.t = 0;
        s.bar = bar;
        s.from = bar * MV.tempo.bar;
      } else if (l.retrig === 'free') s.from = 0;
      x = (beat - s.from) / len;
    } else {
      if (l.retrig === 'bar') {
        const bar = Math.floor(MV.tempo.beat() / MV.tempo.bar);
        if (s.bar !== null && bar !== s.bar) { s.ph = 0; s.t = 0; }
        s.bar = bar;
      }
      s.ph += dt * v(i, 'rate');
      if (s.ph > 1e6) s.ph -= Math.floor(s.ph);
      x = s.ph;
    }
    x += v(i, 'phase');
    s.x = x;
    // Following an analyser (analysis.js) instead of its own wave: 0..1 as -1..1.
    const raw = l.src !== 'wave' ? (MV.analysis ? 2 * MV.analysis.value(l.src) - 1 : -1) : wave(shape, x, v(i, 'width'), i);
    const sm = v(i, 'smooth');
    const tau = sm * sm;
    if (s.y == null || tau <= 0) s.y = raw;
    else s.y += (raw - s.y) * (dt > 0 ? 1 - Math.exp(-dt / tau) : 0);
    s.t += dt;
    const fade = v(i, 'fade');
    const amp = v(i, 'amount') * (fade > 0 ? Math.min(1, s.t / fade) : 1);
    s.raw = raw;
    s.out = s.y;
    s.amp = amp;
    return s;
  }

  // ---- once a frame -----------------------------------------------------------------

  const pushes = new Map();   // id -> slider travel, from the audio bands this frame
  let off = new Map(), held = new Map();
  let prev = new Set();       // ids modulated last frame
  let manual = false;         // tests: time stands still unless step() moves it

  function push(id, n) { if (P.specs[id]) pushes.set(id, (pushes.get(id) || 0) + n); }

  function finish(id) {
    const h = held.get(id), o = off.get(id), z = setOut.get(id);
    if (z != null) { P.modulate(id, z); return; }
    if (h == null && o == null) {
      if (prev.has(id)) P.modulate(id, null);
      return;
    }
    const n = (h != null ? h : P.norm(id, P.base[id])) + (o || 0);
    P.modulate(id, P.denorm(id, n));
  }

  // Sets (sets.js) add on last, inside this pass: they read each slider's value with
  // the LFOs and macros (pre), and for stagger, the LFOs driving a set slider shifted
  // in phase (at); what they return is the members' value this frame.
  let setOut = new Map();
  const lfoParts = new Map(); // set slider id -> [[lfo index, target]] this frame
  function pre(id) {
    const h = held.get(id), o = off.get(id);
    if (h == null && o == null) return P.base[id];
    return P.denorm(id, (h != null ? h : P.norm(id, P.base[id])) + (o || 0));
  }
  function preAt(id, dph) {
    const ps = lfoParts.get(id);
    if (!ps || !dph) return pre(id);
    let d = 0;
    for (const [i, t] of ps) {
      const s = st[i], l = cfg.lfos[i];
      const y = l.src === 'wave' && !(v(i, 'smooth') > 0) ? wave(Math.round(v(i, 'shape')), s.x + dph, v(i, 'width'), i) : s.out;
      const f = (q) => s.amp * t.depth * (t.pol === 'u' ? (q + 1) / 2 : q);
      d += f(y) - f(s.out);
    }
    const h = held.get(id);
    return P.denorm(id, (h != null ? h : P.norm(id, P.base[id])) + (off.get(id) || 0) + d);
  }
  const setView = { pre, at: preAt, lfo: (id) => lfoParts.has(id) };

  function tick(dt) {
    off = new Map();
    held = new Map();
    lfoParts.clear();
    const touch = (id, n) => off.set(id, (off.get(id) || 0) + n);
    for (const node of evalOrder()) {
      const i = +node.slice(1);
      if (node[0] === 'L') {
        for (const p of LFO_PARAMS) finish(lid(i + 1, p.id));
        const l = cfg.lfos[i];
        const s = runLfo(i, dt); // all eight run (cheap), so the scope and the Push show them
        if (!s.amp || !l.targets.length) continue;
        for (const t of l.targets) {
          const k = s.amp * t.depth * (t.pol === 'u' ? (s.out + 1) / 2 : s.out);
          for (const id of resolve(t)) {
            touch(id, k);
            if (id.startsWith('set')) { if (!lfoParts.has(id)) lfoParts.set(id, []); lfoParts.get(id).push([i, t]); }
          }
        }
      } else {
        const m = cfg.macros[i];
        finish(mid(i + 1));
        if (!m.maps.length) continue;
        const k = P.norm(mid(i + 1), P.values[mid(i + 1)]);
        for (const x of m.maps) if (P.specs[x.id] && !held.has(x.id)) held.set(x.id, x.min + (x.max - x.min) * k);
      }
    }
    for (const [id, n] of pushes) touch(id, n);
    pushes.clear();
    setOut = MV.sets ? MV.sets.contribute(setView) : new Map();
    const now = new Set();
    for (const id of off.keys()) now.add(id);
    for (const id of held.keys()) now.add(id);
    for (const id of setOut.keys()) now.add(id);
    for (const id of now) finish(id);
    for (const id of prev) if (!now.has(id)) { P.modulate(id, null); mark(id, null); }
    prev = now;
    for (const id of now) mark(id, off.has(id) || setOut.has(id) ? P.norm(id, P.values[id]) : null);
    if (built) paintUi();
  }

  // A row's marker: a thin dot where the effective value is (null hides it), and in
  // Modulate mode the reach of the chosen LFO's depth around the base.
  function mark(id, n) {
    const r = P.rowParts(id);
    if (!r) return;
    const on = n != null;
    if (r.modOn !== on) { r.modOn = on; r.row.classList.toggle('modded', on); }
    if (on) {
      const left = Math.round(n * 1000) / 10 + '%';
      if (r.dot.style.left !== left) r.dot.style.left = left;
    }
  }

  // ---- locks ---------------------------------------------------------------------------

  let locked = new Set();
  function lockRow(id) {
    const r = P.rowParts(id);
    if (!r) return;
    const o = ownerOf(id);
    r.row.classList.toggle('locked', !!o);
    r.range.disabled = !!o;
    if (o) {
      const name = cfg.macros[o - 1].name;
      r.label.dataset.owner = 'M' + o;
      r.row.title = 'Follows macro ' + o + (name !== 'Macro ' + o ? ' (' + name + ')' : '') + '. Unmap it in the macro deck to move it by hand.';
    } else {
      delete r.label.dataset.owner;
      r.row.removeAttribute('title');
    }
    P.paint(id);
  }
  function refreshLocks() {
    const now = new Set(Object.keys(ownerMap()));
    for (const id of new Set([...locked, ...now])) lockRow(id);
    locked = now;
  }

  // ---- changing the config ---------------------------------------------------------------

  let note = '';
  function say(t) { note = t; if (ui.note) ui.note.textContent = t; }

  // Add a target to LFO n (1..8). Returns the target, or null (a loop, or nothing).
  function addTarget(n, t) {
    const l = cfg.lfos[n - 1];
    if (!l || !t) return null;
    if (t.k === 'id' && loops('L' + (n - 1), t.v)) { say('That would make a loop: LFO ' + n + ' already moves what moves it.'); return null; }
    let x = l.targets.find((e) => same(e, t));
    if (!x) {
      x = { k: t.k, v: t.v, depth: num(t.depth, -1, 1, 0.25), pol: t.pol === 'u' ? 'u' : 'c' };
      if (t.name) x.name = t.name;
      l.targets.push(x);
    } else {
      if (t.depth != null) x.depth = num(t.depth, -1, 1, x.depth);
      if (t.pol) x.pol = t.pol === 'u' ? 'u' : 'c';
    }
    say('');
    changed();
    return x;
  }
  // LFO n (1..8) follows its wave ('wave') or an analyser's output (SRCS).
  function setSource(n, src) {
    const l = cfg.lfos[n - 1];
    if (!l || !SRCS.includes(src)) return;
    l.src = src;
    st[n - 1].y = null;
    changed();
  }
  function removeTarget(n, t) {
    const l = cfg.lfos[n - 1];
    if (!l) return;
    const i = typeof t === 'number' ? t : l.targets.findIndex((e) => same(e, t));
    if (i < 0 || i >= l.targets.length) return;
    l.targets.splice(i, 1);
    changed();
  }
  function setTarget(n, i, what) {
    const x = cfg.lfos[n - 1] && cfg.lfos[n - 1].targets[i];
    if (!x) return;
    if (what.depth != null) x.depth = num(what.depth, -1, 1, x.depth);
    if (what.pol) x.pol = what.pol === 'u' ? 'u' : 'c';
    P.applyOpt('mod', plain());
    if (built) repaintUi();
  }
  function findTarget(n, t) { const l = cfg.lfos[n - 1]; return l ? l.targets.findIndex((e) => same(e, t)) : -1; }

  // Give slider id to macro n (1..16), taking it from any other macro.
  function mapMacro(n, id, min, max) {
    const m = cfg.macros[n - 1];
    if (!m || !P.specs[id] && !MV.effects.parse(id)) return false;
    if (id === mid(n) || loops('M' + (n - 1), id)) { say('That would make a loop: macro ' + n + ' cannot move what moves it.'); return false; }
    for (const o of cfg.macros) if (o !== m) o.maps = o.maps.filter((x) => x.id !== id);
    let x = m.maps.find((e) => e.id === id);
    if (!x) m.maps.push((x = { id, min: 0, max: 1 }));
    if (min != null) x.min = num(min, 0, 1, x.min);
    if (max != null) x.max = num(max, 0, 1, x.max);
    say('');
    changed();
    return true;
  }
  function unmapMacro(n, id) {
    const m = cfg.macros[n - 1];
    if (!m) return;
    m.maps = m.maps.filter((x) => x.id !== id);
    changed();
  }
  function setRange(n, id, min, max) {
    const x = cfg.macros[n - 1] && cfg.macros[n - 1].maps.find((e) => e.id === id);
    if (!x) return;
    if (min != null) x.min = num(min, 0, 1, x.min);
    if (max != null) x.max = num(max, 0, 1, x.max);
    P.applyOpt('mod', plain());
  }
  function rename(n, name) {
    const m = cfg.macros[n - 1];
    if (!m) return;
    m.name = String(name || '').trim().slice(0, 40) || 'Macro ' + n;
    changed();
    const r = P.rowParts(mid(n));
    if (r) r.label.textContent = m.name;
  }

  // ---- names ---------------------------------------------------------------------------------

  function label(id) { return MV.arr ? MV.arr.label(id) : (P.specs[id] ? P.specs[id].label : id); }
  function describe(t) {
    if (t.name) return t.name;
    if (t.k === 'id') return label(t.v);
    if (t.k === 'list') return t.v.length + ' sliders';
    if (t.k === 'pre') {
      const m = /^([a-z]+)(\d+)\.$/.exec(t.v);
      const kind = m && m[1] === 'o' ? 'Object' : m && m[1] === 'g' ? 'Group' : t.v;
      return (m ? kind + ' ' + m[2] : t.v) + ' · everything';
    }
    if (t.k === 'card') {
      const i = t.v.indexOf(':');
      const target = t.v.slice(0, i), inst = MV.effects.find(target, t.v.slice(i + 1));
      return (target === 'mix' ? 'Mix' : 'Object ' + target.slice(1)) + ' · ' + (inst ? inst.name : t.v.slice(i + 1)) + ' card';
    }
    if (t.k === 'each') {
      const [pre, rest] = t.v.split('|');
      const any = Object.keys(P.specs).find((id) => new RegExp('^' + esc(pre) + '\\d+\\.' + esc(rest) + '$').test(id));
      return 'Every ' + (pre === 'o' ? 'object' : pre === 'g' ? 'group' : pre) + '\'s ' + (any ? P.specs[any].label : rest).toLowerCase();
    }
    if (t.k === 'type') {
      const i = t.v.indexOf('.');
      const T = MV.effects.TYPES[t.v.slice(0, i)];
      const p = T && T.params.find((x) => x.id === t.v.slice(i + 1));
      return 'Every ' + (T ? T.name : t.v.slice(0, i)) + ' · ' + (p ? p.label : t.v.slice(i + 1));
    }
    return '?';
  }

  // ---- the panes ------------------------------------------------------------------------------

  let built = false;
  const ui = {};
  let sel = P.opt('mod.lfo', 0) | 0;      // the LFO the pane shows (0-based), and Modulate mode works with
  let page = P.opt('mod.page', 0) | 0;    // the macro page (0 or 1)
  let modulating = false;
  let macroMapping = false;
  let armed = null;                       // macro (1-based) that clicks give sliders to, in macro map mode
  let onBuilt = () => {};

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  function btn(text, title, fn, cls) {
    const b = el('button', 'btn sm' + (cls ? ' ' + cls : ''), text);
    if (title) b.title = title;
    if (fn) b.addEventListener('click', fn);
    return b;
  }

  function build() {
    if (built) return;
    built = true;
    buildLfo();
    buildMacros();
    buildMenu();
    repaintUi();
    refreshLocks();
    onBuilt();
  }

  function buildLfo() {
    const box = ui.lfoBox;
    const head = el('div', 'panehead');
    head.append(el('h2', '', 'LFO'));
    const tabs = (ui.tabs = el('div', 'seg lfotabs'));
    for (let i = 0; i < NL; i++) {
      const b = btn(String(i + 1), 'LFO ' + (i + 1), () => selectLfo(i));
      b.append(el('i'));
      tabs.append(b);
    }
    ui.modBtn = btn('Modulate', 'Modulate mode: click sliders, cards or pads to add them to this LFO; drag a slider to set how far it moves it (Shift-L)', () => setModulate());
    head.append(el('span', 'grow'), ui.modBtn, P.learnDot('ui.modulate', 'modulate mode'));
    box.append(head, tabs);
    ui.lfos = [];
    for (let i = 0; i < NL; i++) {
      const n = i + 1;
      const pane = el('div', 'lfo');
      pane.hidden = i !== sel;
      const scope = el('canvas', 'scope');
      scope.width = 300;
      scope.height = 56;
      scope.title = 'LFO ' + n + ': its shape over one cycle, and where it is now';
      const top = el('div', 'lfotop');
      const mode = el('div', 'seg');
      const hz = btn('Hz', 'Free running, rate in Hz', () => P.set(lid(n, 'sync'), 0));
      const sy = btn('Sync', 'Locked to the beat (Live\'s, when linked), length in notes and bars', () => P.set(lid(n, 'sync'), 1));
      mode.append(hz, sy);
      const rt = el('select');
      rt.title = 'When the LFO starts its cycle over';
      rt.setAttribute('aria-label', 'LFO ' + n + ' restart');
      for (const [id, name] of RETRIG) rt.add(new Option(id === 'free' ? 'Free' : 'Restart: ' + name.toLowerCase(), id));
      rt.addEventListener('change', () => { cfg.lfos[i].retrig = rt.value; changed(); });
      const sr = el('select', 'lfosrc');
      sr.title = 'What it follows: its own wave, or a transient or pitch analyser (Setup)';
      sr.setAttribute('aria-label', 'LFO ' + n + ' source');
      sr.add(new Option('Wave', 'wave'));
      for (const [id, name] of (MV.analysis ? MV.analysis.OUTPUTS : [])) sr.add(new Option(name, id));
      sr.addEventListener('change', () => setSource(n, sr.value));
      top.append(mode, P.learnDot(lid(n, 'sync'), 'LFO ' + n + ' sync'), rt, sr);
      const rows = el('div', 'lforows');
      for (const p of LFO_PARAMS) if (p.id !== 'sync') rows.append(P.row(lid(n, p.id)));
      const tg = el('div', 'tgts');
      const th = el('div', 'tgthead');
      th.append(el('h3', '', 'Targets'));
      const add = el('select', 'tgtadd');
      add.setAttribute('aria-label', 'Add a group of sliders to LFO ' + n);
      add.title = 'Add a whole object, a card, or one setting on every object or effect. Single sliders: Modulate mode, or right-click a slider.';
      add.add(new Option('+ Add group…', ''));
      const fill = () => fillAdd(add);
      add.addEventListener('focus', fill);
      add.addEventListener('pointerdown', fill);
      add.addEventListener('change', () => {
        const val = add.value;
        add.value = '';
        if (!val) return;
        const t = JSON.parse(val);
        addTarget(n, t);
      });
      th.append(add);
      const list = el('div', 'tgtlist');
      tg.append(th, list);
      pane.append(scope, top, rows, tg);
      box.append(pane);
      ui.lfos.push({ pane, scope, g: scope.getContext('2d'), hz, sy, rt, sr, mode, list, rows });
    }
    ui.note = el('p', 'hint modnote');
    ui.note.setAttribute('aria-live', 'polite');
    box.append(ui.note);
  }

  // The group targets the Add menu offers, from what is in the page now.
  function fillAdd(sel) {
    while (sel.options.length > 1) sel.remove(1);
    for (const g of Array.from(sel.querySelectorAll('optgroup'))) g.remove();
    const group = (name, items) => {
      if (!items.length) return;
      const g = document.createElement('optgroup');
      g.label = name;
      for (const [text, t] of items) g.append(new Option(text, JSON.stringify(t)));
      sel.append(g);
    };
    const ids = Object.keys(P.specs).filter((id) => !isSource(id));
    const objs = MV.clips.objectIds();
    const groups = Array.from(new Set(ids.map((id) => (/^(g\d+)\./.exec(id) || [])[1]).filter(Boolean))).sort();
    group('Everything on…', objs.map((o) => ['Object ' + o.slice(1), { k: 'pre', v: o + '.' }]).concat(groups.map((g) => ['Group ' + g.slice(1), { k: 'pre', v: g + '.' }])));
    const cards = [];
    for (const target of MV.effects.targets) for (const inst of MV.effects.chain(target)) cards.push([(target === 'mix' ? 'Mix' : 'Object ' + target.slice(1)) + ' · ' + inst.name, { k: 'card', v: target + ':' + inst.uid }]);
    group('A card', cards);
    for (const [pre, word] of [['o', 'object'], ['g', 'group']]) {
      const seen = new Map();
      const re = new RegExp('^' + pre + '\\d+\\.(.+)$');
      for (const id of ids) {
        const m = re.exec(id);
        if (!m || seen.has(m[1]) || MV.effects.parse(id)) continue;
        seen.set(m[1], P.specs[id].label);
      }
      group('Every ' + word + '\'s…', Array.from(seen, ([rest, l]) => [l, { k: 'each', v: pre + '|' + rest }]).sort((a, b) => a[0].localeCompare(b[0])));
    }
    const fx = [];
    for (const type of MV.effects.MENU) for (const p of MV.effects.TYPES[type].params) fx.push([MV.effects.TYPES[type].name + ' · ' + p.label, { k: 'type', v: type + '.' + p.id }]);
    group('Every effect of a kind…', fx);
  }

  function buildMacros() {
    const box = ui.macroBox;
    const head = el('div', 'panehead');
    head.append(el('h2', '', 'Macros'));
    const pg = (ui.pages = el('div', 'seg'));
    pg.append(btn('1–8', 'Macros 1 to 8', () => setPage(0)), btn('9–16', 'Macros 9 to 16', () => setPage(1)));
    ui.mapBtn = btn('Map', 'Macro map mode: pick a macro, then click sliders to give them to it; click one again to take it back (Shift-K)', () => setMacroMap());
    head.append(pg, el('span', 'grow'), ui.mapBtn, P.learnDot('ui.macromap', 'macro map mode'));
    box.append(head);
    ui.macroGrid = el('div', 'macros');
    ui.macros = [];
    for (let i = 0; i < NM; i++) {
      const n = i + 1;
      const cell = el('div', 'macro');
      cell.dataset.macro = n;
      const name = el('input', 'mname');
      name.type = 'text';
      name.value = cfg.macros[i].name;
      name.setAttribute('aria-label', 'Macro ' + n + ' name');
      name.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Enter' || e.key === 'Escape') name.blur(); });
      name.addEventListener('change', () => rename(n, name.value));
      const num = el('span', 'mnum', String(n));
      const top = el('div', 'mtop');
      top.append(num, name);
      const list = el('div', 'mmaps');
      cell.append(top, P.row(mid(n)), list);
      ui.macroGrid.append(cell);
      ui.macros.push({ cell, name, list });
    }
    box.append(ui.macroGrid);
  }

  // The right-click menu on a slider.
  function buildMenu() {
    const m = (ui.menu = el('div', 'modmenu'));
    m.id = 'modmenu';
    m.hidden = true;
    document.body.append(m);
    document.addEventListener('pointerdown', (e) => { if (!m.hidden && !e.target.closest('#modmenu')) m.hidden = true; }, true);
    window.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !m.hidden) { m.hidden = true; e.stopImmediatePropagation(); } }, true);
  }

  function rowIdOf(e) {
    const row = e.target.closest && e.target.closest('.row');
    if (!row) return null;
    const r = row.querySelector('input[type=range]');
    const id = r && r.id.startsWith('p-') ? r.id.slice(2) : null;
    return id && P.specs[id] ? id : null;
  }

  function openMenu(id, x, y) {
    build();
    const m = ui.menu;
    m.textContent = '';
    m.append(el('div', 'ctxhead', label(id)));
    {
      m.append(el('div', 'ctxlabel', 'Modulate with LFO…'));
      const g = el('div', 'ctxgrid');
      for (let n = 1; n <= NL; n++) {
        const on = findTarget(n, { k: 'id', v: id }) >= 0;
        const b = btn(String(n), (on ? 'Stop modulating with LFO ' : 'Modulate with LFO ') + n + '…', () => {
          if (on) removeTarget(n, { k: 'id', v: id });
          else if (addTarget(n, { k: 'id', v: id })) selectLfo(n - 1, true);
          m.hidden = true;
        }, on ? 'on' : '');
        b.dataset.lfo = n;
        g.append(b);
      }
      m.append(g);
    }
    {
      m.append(el('div', 'ctxlabel', 'Map to macro…'));
      const g = el('div', 'ctxgrid');
      const own = ownerOf(id);
      for (let n = 1; n <= NM; n++) {
        const b = btn(String(n), (own === n ? 'Unmap from macro ' : 'Map to macro ') + n + ' (' + cfg.macros[n - 1].name + ')…', () => {
          if (own === n) unmapMacro(n, id);
          else if (mapMacro(n, id)) { setPage(n > PAGE ? 1 : 0); open('macros'); }
          m.hidden = true;
        }, own === n ? 'on' : '');
        b.dataset.macro = n;
        g.append(b);
      }
      m.append(g);
    }
    m.hidden = false;
    const w = m.offsetWidth, h = m.offsetHeight;
    m.style.left = Math.max(4, Math.min(x, window.innerWidth - w - 4)) + 'px';
    m.style.top = Math.max(4, Math.min(y, window.innerHeight - h - 4)) + 'px';
  }

  let openPane = () => {};
  function open(which) { openPane(which); }

  function selectLfo(i, reveal) {
    sel = Math.max(0, Math.min(NL - 1, i | 0));
    P.applyOpt('mod.lfo', sel);
    if (reveal) open('lfo');
    if (built) repaintUi();
  }
  function setPage(p) {
    page = p ? 1 : 0;
    P.applyOpt('mod.page', page);
    if (built) repaintUi();
  }

  // Everything but the moving parts: tabs, lists, which rows show.
  function repaintUi() {
    Array.from(ui.tabs.children).forEach((b, i) => {
      b.classList.toggle('on', i === sel);
      b.classList.toggle('used', cfg.lfos[i].targets.length > 0);
    });
    ui.lfos.forEach((L, i) => {
      L.pane.hidden = i !== sel;
      const n = i + 1;
      const sync = P.values[lid(n, 'sync')] >= 0.5;
      L.hz.classList.toggle('on', !sync);
      L.sy.classList.toggle('on', sync);
      const shape = Math.round(P.values[lid(n, 'shape')]);
      const own = cfg.lfos[i].src === 'wave'; // its own wave; else it follows an analyser
      for (const [p, show] of [['shape', own], ['rate', own && !sync], ['div', own && sync], ['phase', own], ['width', own && shape === 4]]) {
        const r = P.rowParts(lid(n, p));
        if (r) r.row.hidden = !show;
      }
      L.mode.hidden = !own;
      L.rt.hidden = !own;
      L.syncShown = sync;
      L.shapeShown = shape;
      L.rt.value = cfg.lfos[i].retrig;
      L.sr.value = cfg.lfos[i].src;
      if (i === sel) fillTargets(L, n);
    });
    ui.modBtn.classList.toggle('on', modulating);
    ui.modBtn.textContent = modulating ? 'Modulating ' + (sel + 1) : 'Modulate';
    ui.mapBtn.classList.toggle('on', macroMapping);
    Array.from(ui.pages.children).forEach((b, k) => b.classList.toggle('on', k === page));
    ui.macros.forEach((M, i) => {
      M.cell.hidden = Math.floor(i / PAGE) !== page;
      M.cell.classList.toggle('armed', macroMapping && armed === i + 1);
      if (document.activeElement !== M.name) M.name.value = cfg.macros[i].name;
      fillMaps(M, i + 1);
    });
    paintRanges();
  }

  function fillTargets(L, n) {
    const l = cfg.lfos[n - 1];
    const key = JSON.stringify(plain().lfos[n - 1].targets) + '|' + P.version;
    if (L.key === key) return;
    L.key = key;
    L.list.textContent = '';
    if (!l.targets.length) L.list.append(el('p', 'hint', 'Nothing yet. Modulate mode (Shift-L) and click sliders, right-click a slider, or add a group above.'));
    l.targets.forEach((t, i) => {
      const r = el('div', 'tgt');
      const ids = resolve(t);
      const name = el('span', 'tname', describe(t));
      name.title = describe(t) + (t.k !== 'id' ? ' (' + ids.length + (ids.length === 1 ? ' slider)' : ' sliders)') : '');
      const cnt = el('span', 'tcount', t.k === 'id' ? '' : String(ids.length));
      const depth = el('input', 'tdepth');
      depth.type = 'range';
      depth.min = -1; depth.max = 1; depth.step = 0.01;
      depth.value = t.depth;
      depth.setAttribute('aria-label', 'Depth: ' + describe(t));
      depth.title = 'Depth: how far it moves (left of the middle: the other way). Double-click: 0';
      const dv = el('output', 'tdv', Math.round(t.depth * 100) + '%');
      depth.addEventListener('input', () => { setTarget(n, i, { depth: parseFloat(depth.value) }); dv.textContent = Math.round(t.depth * 100) + '%'; });
      depth.addEventListener('dblclick', () => { depth.value = 0; depth.dispatchEvent(new Event('input')); });
      const pol = btn(t.pol === 'u' ? '+' : '±', t.pol === 'u' ? 'One-sided: moves only one way from where the slider is. Click for centred.' : 'Centred: swings both ways around where the slider is. Click for one-sided.', () => { setTarget(n, i, { pol: t.pol === 'u' ? 'c' : 'u' }); L.key = null; fillTargets(L, n); }, 'tpol');
      const del = btn('×', 'Stop modulating this', () => removeTarget(n, i), 'tdel');
      r.append(name, cnt, depth, dv, pol, del);
      L.list.append(r);
    });
  }

  function fillMaps(M, n) {
    const m = cfg.macros[n - 1];
    const key = JSON.stringify(m.maps.map((x) => x.id)) + '|' + P.version;
    if (M.key === key) { for (const x of m.maps) { const e = M.rows && M.rows[x.id]; if (e) { if (document.activeElement !== e.lo) e.lo.value = x.min; if (document.activeElement !== e.hi) e.hi.value = x.max; } } return; }
    M.key = key;
    M.list.textContent = '';
    M.rows = {};
    if (!m.maps.length) { M.list.append(el('p', 'hint', 'Nothing mapped')); return; }
    for (const x of m.maps) {
      const r = el('div', 'mmap');
      const name = el('span', 'tname', label(x.id));
      name.title = label(x.id) + (P.specs[x.id] ? '' : ' (not in the page now)');
      if (!P.specs[x.id]) r.classList.add('gone');
      const lo = el('input', 'mlo'), hi = el('input', 'mhi');
      for (const [e, which, t] of [[lo, 'min', 'Where the slider is with the macro at 0'], [hi, 'max', 'Where the slider is with the macro at 100%']]) {
        e.type = 'range'; e.min = 0; e.max = 1; e.step = 0.001;
        e.value = x[which];
        e.title = t + ' (min above max turns it round)';
        e.setAttribute('aria-label', which + ': ' + label(x.id));
        e.addEventListener('input', () => setRange(n, x.id, which === 'min' ? parseFloat(e.value) : null, which === 'max' ? parseFloat(e.value) : null));
      }
      const del = btn('×', 'Take it back from this macro', () => unmapMacro(n, x.id), 'tdel');
      const rng = el('div', 'mrange');
      rng.append(lo, hi);
      r.append(name, del, rng);
      M.list.append(r);
      M.rows[x.id] = { lo, hi };
    }
  }

  // In Modulate mode each target slider of the chosen LFO shows its reach.
  function paintRanges() {
    const want = new Map();
    if (modulating) {
      for (const t of cfg.lfos[sel].targets) {
        for (const id of resolve(t)) want.set(id, t);
      }
    }
    for (const id of ui.ranged || []) if (!want.has(id)) { const r = P.rowParts(id); if (r && r.reach) r.reach.hidden = true; }
    for (const [id, t] of want) {
      const r = P.rowParts(id);
      if (!r) continue;
      if (!r.reach) { r.reach = el('b'); r.dot.parentElement.append(r.reach); }
      const at = heldAt(id) != null ? heldAt(id) : P.norm(id, P.base[id]);
      const d = t.depth * P.values[lid(sel + 1, 'amount')];
      const lo = t.pol === 'u' ? at + Math.min(0, d) : at - Math.abs(d), hi = t.pol === 'u' ? at + Math.max(0, d) : at + Math.abs(d);
      const a = Math.max(0, lo), b = Math.min(1, hi);
      r.reach.hidden = false;
      r.reach.style.left = a * 100 + '%';
      r.reach.style.width = Math.max(0, b - a) * 100 + '%';
    }
    ui.ranged = Array.from(want.keys());
  }

  // The moving parts, once a frame: the scope and the tabs' lights.
  function paintUi() {
    if (!ui.lfoBox || ui.lfoBox.hidden) return;
    const L = ui.lfos[sel];
    const n = sel + 1;
    const sync = P.values[lid(n, 'sync')] >= 0.5, shape = Math.round(P.values[lid(n, 'shape')]);
    if (L.syncShown !== sync || L.shapeShown !== shape) repaintUi();
    Array.from(ui.tabs.children).forEach((b, i) => {
      const s = st[i];
      const lv = cfg.lfos[i].targets.length ? Math.round(((s.out + 1) / 2) * (s.amp || 0) * 100) / 100 : 0;
      if (b.lv !== lv) { b.lv = lv; b.firstElementChild.style.opacity = lv; }
    });
    const g = L.g, W = L.scope.width, H = L.scope.height;
    g.fillStyle = '#121118';
    g.fillRect(0, 0, W, H);
    g.fillStyle = '#2a2833';
    g.fillRect(0, H / 2, W, 1);
    const s = st[sel];
    if (cfg.lfos[sel].src !== 'wave') {
      // Following an analyser: its last few seconds, newest on the right.
      const hist = s.hist || (s.hist = []);
      hist.push(s.out);
      if (hist.length > W) hist.splice(0, hist.length - W);
      g.strokeStyle = '#3ff0d0';
      g.lineWidth = 1.5;
      g.beginPath();
      hist.forEach((y, k) => { const px = W - hist.length + k, yy = H / 2 - y * (H / 2 - 5); if (k) g.lineTo(px, yy); else g.moveTo(px, yy); });
      g.stroke();
      return;
    }
    s.hist = null;
    const x0 = Math.floor(s.x);
    const width = P.values[lid(n, 'width')];
    g.strokeStyle = '#3ff0d0';
    g.lineWidth = 1.5;
    g.beginPath();
    for (let px = 0; px <= W; px++) {
      const y = wave(shape, x0 + (px / W) * 0.9999, width, sel);
      const yy = H / 2 - y * (H / 2 - 5);
      if (px) g.lineTo(px, yy); else g.moveTo(px, yy);
    }
    g.stroke();
    const f = s.x - x0;
    g.fillStyle = '#ff4fa3';
    g.beginPath();
    g.arc(f * W, H / 2 - s.out * (s.amp ? 1 : 0) * (H / 2 - 5), 4, 0, Math.PI * 2);
    g.fill();
  }

  // ---- Modulate mode and macro map mode -------------------------------------------------------

  function setModulate(on) {
    modulating = on == null ? !modulating : !!on;
    if (modulating) { build(); open('lfo'); if (macroMapping) setMacroMap(false); if (MV.mixer && MV.mixer.mapping) MV.mixer.setMapMode(false); }
    document.body.classList.toggle('modulating', modulating);
    document.body.dataset.modlfo = String(sel + 1);
    if (built) repaintUi();
  }
  function setMacroMap(on) {
    macroMapping = on == null ? !macroMapping : !!on;
    if (macroMapping) { build(); open('macros'); if (modulating) setModulate(false); if (MV.mixer && MV.mixer.mapping) MV.mixer.setMapMode(false); if (!armed) armed = page * PAGE + 1; }
    document.body.classList.toggle('macromapping', macroMapping);
    if (built) repaintUi();
  }

  // A target for what is under a click in Modulate mode: a slider row, an effect
  // card's head, a pad or a layer row (the whole object). Null lets the click through.
  function modTargetAt(e) {
    const t = e.target;
    if (!t.closest || t.closest('#lfopane, #topbar, #modmenu, #palette')) return null;
    const id = rowIdOf(e);
    if (id) return { k: 'id', v: id, row: t.closest('.row') };
    const head = t.closest('.fxhead');
    const card = head && head.closest('.fxcard[data-uid]');
    const group = card && card.closest('.group[data-target]');
    if (card && group && !t.closest('button, select, input')) {
      const target = group.dataset.target, uid = card.dataset.uid;
      if (MV.effects.find(target, uid)) return { k: 'card', v: target + ':' + uid };
      const ids = Array.from(card.querySelectorAll('.row input[type=range]')).map((r) => r.id.slice(2)).filter((x) => P.specs[x]);
      if (ids.length) return { k: 'list', v: ids, name: (target === 'mix' ? 'Mix' : target === 'cam' ? 'Camera' : 'Object ' + target.slice(1)) + ' · ' + head.querySelector('b').textContent + ' card' };
    }
    const pad = t.closest('#pads .pad[data-pad]');
    if (pad) { const p = MV.clips.pads[+pad.dataset.pad]; if (p && p.obj) return { k: 'pre', v: p.obj + '.' }; }
    const lr = t.closest('#layers [data-obj]');
    if (lr && !t.closest('input, button, select')) return { k: 'pre', v: lr.dataset.obj + '.' };
    return null;
  }

  function wireModes() {
    let drag = null;
    const n = () => sel + 1;
    document.addEventListener('pointerdown', (e) => {
      if (e.button === 2) return;
      if (macroMapping) {
        if (!e.target.closest) return;
        const cell = e.target.closest('.macro[data-macro]');
        if (cell && !e.target.closest('.mmaps, input[type=text]')) {
          if (e.target.closest('.row')) { /* its own slider: still a choice of macro */ }
          armed = +cell.dataset.macro;
          e.preventDefault(); e.stopPropagation();
          repaintUi();
          return;
        }
        if (e.target.closest('#macropane, #topbar, #modmenu, #palette')) return;
        const id = rowIdOf(e);
        if (!id || !armed) return;
        e.preventDefault(); e.stopPropagation();
        if (ownerOf(id) === armed) unmapMacro(armed, id);
        else mapMacro(armed, id);
        return;
      }
      if (!modulating) return;
      const t = modTargetAt(e);
      if (!t) return;
      e.preventDefault();
      e.stopPropagation();
      if (t.k !== 'id') {
        const i = findTarget(n(), t);
        if (i >= 0) removeTarget(n(), i);
        else addTarget(n(), t);
        return;
      }
      const range = t.row.querySelector('input[type=range]');
      drag = { id: t.v, x: e.clientX, rect: range.getBoundingClientRect(), moved: false, had: findTarget(n(), t) >= 0 };
    }, true);
    document.addEventListener('pointermove', (e) => {
      if (!drag) return;
      if (!drag.moved && Math.abs(e.clientX - drag.x) < 4) return;
      drag.moved = true;
      const at = heldAt(drag.id) != null ? heldAt(drag.id) : P.norm(drag.id, P.base[drag.id]);
      const k = Math.max(0, Math.min(1, (e.clientX - drag.rect.left) / Math.max(1, drag.rect.width)));
      const x = findTarget(n(), { k: 'id', v: drag.id });
      const amt = P.values[lid(n(), 'amount')] || 1;
      const depth = Math.max(-1, Math.min(1, (k - at) / amt));
      if (x < 0) addTarget(n(), { k: 'id', v: drag.id, depth });
      else setTarget(n(), x, { depth });
    }, true);
    const end = (e) => {
      if (!drag) return;
      const d = drag;
      drag = null;
      if (!d.moved) {
        if (d.had) removeTarget(n(), { k: 'id', v: d.id });
        else addTarget(n(), { k: 'id', v: d.id });
      }
      if (e) { e.preventDefault(); e.stopPropagation(); }
    };
    document.addEventListener('pointerup', end, true);
    document.addEventListener('pointercancel', () => { drag = null; }, true);
    // Clicks and the like the pointer press was for go no further in either mode.
    const caught = (e) => {
      if (!e.target.closest) return false;
      if (modulating) return !!modTargetAt(e);
      if (!macroMapping) return false;
      const cell = e.target.closest('.macro[data-macro]');
      if (cell) return !e.target.closest('.mmaps, input[type=text]');
      return !!rowIdOf(e) && !e.target.closest('#macropane, #topbar, #modmenu, #palette');
    };
    for (const type of ['mousedown', 'click', 'dblclick']) {
      document.addEventListener(type, (e) => {
        if (!caught(e)) return;
        e.preventDefault();
        e.stopPropagation();
      }, true);
    }
    document.addEventListener('contextmenu', (e) => {
      const id = rowIdOf(e);
      if (!id) return;
      e.preventDefault();
      openMenu(id, e.clientX, e.clientY);
    });
    window.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      if (modulating) { e.stopImmediatePropagation(); setModulate(false); }
      else if (macroMapping) { e.stopImmediatePropagation(); setMacroMap(false); }
    }, true);
  }

  // ---- public ------------------------------------------------------------------------------------

  MV.mod = {
    NL, NM, PAGE, SHAPES, DIVS, RETRIG, LFO_PARAMS,
    lid, mid,
    // opts: { lfo, macros (the two pane boxes), open(which) (shows a pane), onBuilt() }
    init(opts) {
      ui.lfoBox = opts.lfo;
      ui.macroBox = opts.macros;
      openPane = opts.open || (() => {});
      onBuilt = opts.onBuilt || (() => {});
      P.button('ui.modulate', () => setModulate());
      for (let n = 1; n <= NL; n++) P.button(lid(n, 'restart'), () => restart(n - 1));
      P.button('ui.macromap', () => setMacroMap());
      wireModes();
      refreshLocks();
    },
    build,
    get built() { return built; },
    // Once a frame (main.js), after the audio bands' push()es.
    tick(dt) { tick(manual ? 0 : dt); },
    // Tests: stop the frame loop's clock; step(dt) moves it.
    set manual(on) { manual = !!on; },
    get manual() { return manual; },
    step(dt) { tick(dt); },
    push,
    trigger,
    // A modulated slider's base moved between frames: its value again, with the modulation it has now.
    refresh(id) { if (prev.has(id)) finish(id); },
    reset(i) { const s = st[i - 1]; if (s) { s.ph = 0; s.t = 0; s.y = null; s.from = 0; s.bar = null; } },
    // LFO n's output now (-1..1 before amount and fade, and the whole), for tests and the Push.
    out(n) { const s = st[n - 1]; return s ? { raw: s.raw, out: s.out, amp: s.amp || 0, x: s.x } : null; },
    wave,
    addTarget, removeTarget, setTarget, findTarget,
    setSource,
    restart: (n) => restart(n - 1),
    SRCS,
    setRetrig(n, kind) { const l = cfg.lfos[n - 1]; if (l && RETRIG.some((r) => r[0] === kind)) { l.retrig = kind; changed(); } },
    resolve: (t) => resolve(Object.assign({}, t)).slice(),
    describe,
    mapMacro, unmapMacro, setRange, rename,
    ownerOf, heldAt,
    rowMade(id) {
      if (ownerOf(id)) lockRow(id);
      if (prev.has(id)) mark(id, off.has(id) || setOut.has(id) ? P.norm(id, P.values[id]) : null);
    },
    modded: (id) => prev.has(id),
    get config() { return plain(); },
    get modulating() { return modulating; },
    get macroMapping() { return macroMapping; },
    get armed() { return armed; },
    arm(n) { armed = n; if (built) repaintUi(); },
    setModulate, setMacroMap,
    selectLfo, get lfo() { return sel + 1; },
    setPage, get page() { return page; },
    // The names and values of the macros on the page shown (Push's Macro page).
    macroPage(p) {
      const k = p == null ? page : p;
      const out = [];
      for (let i = k * PAGE; i < k * PAGE + PAGE; i++) {
        const id = mid(i + 1);
        out.push({ id, n: i + 1, name: cfg.macros[i].name, value: P.specs[id].fmt(P.values[id]), bar: P.norm(id, P.values[id]), used: cfg.macros[i].maps.length > 0 });
      }
      return out;
    },
    openMenu,
    get note() { return note; },
    onChange(fn) { listeners.push(fn); },
    // For arrangement files: the config and the sources' own slider values.
    save() {
      const values = {};
      for (const id of Object.keys(P.specs)) if (isSource(id)) values[id] = P.base[id];
      return { config: plain(), values };
    },
    load(d) {
      if (!d || typeof d !== 'object') return;
      if (d.config) adopt(d.config);
      if (d.values) for (const id in d.values) if (P.specs[id] && isSource(id) && typeof d.values[id] === 'number') P.apply(id, d.values[id]);
      for (let n = 1; n <= NM; n++) { const r = P.rowParts(mid(n)); if (r) r.label.textContent = cfg.macros[n - 1].name; }
      changed();
    },
  };
})();
