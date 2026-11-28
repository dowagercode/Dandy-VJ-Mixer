// Sets: a non-destructive modifier over several layers that keeps their
// arrangement. Select layers (Shift-click, a box, ⌘A / Ctrl-A for every layer
// showing) and the inspector's Selection tab shows a Set card: move, turn, tilt,
// spin, scale, spread, size, opacity and stagger for all of them at once, added on
// top of where each one is. Its sliders are ordinary params (MIDI learn,
// automation lanes, LFO and macro targets, the palette, Push), and they never
// write a layer's own values: each frame mod.js asks contribute() for the
// members' effective transform and hands it to P.modulate() inside its own
// modulation pass, after the LFOs and macros, so the two add up. A set at its
// defaults does nothing; back to them, the layers are exactly where they were.
//
//   set0       the temporary set "Selection": its members are the layers selected
//              (two or more), its sliders 'set0.<k>'. It is never saved; when the
//              selection changes while it is moved it is kept as a new set first,
//              so nothing jumps back.
//   set<n>     a kept set ("Keep as set"): opt 'sets' = { list: [{ id, name,
//              members, fx: [{ k, type, copies: { member: uid } }] }] }, opt
//              'sets.next' (the id counter); its sliders 'set<n>.<k>' are saved with
//              the other sliders, and in arrangement files (save() / load()).
//   sliders    mx my mz (move), turn (the whole arrangement about its centre, in the
//              picture plane), tiltx tilty (3D members about the centre), spin (each
//              about its own centre, added to Rotate Z), scale (positions and sizes
//              about the centre), each (each member's own size ×), spread (positions
//              out from / in to the centre ×), opacity (×), stagger (0..1).
//   centre     the mean of the members' own X, Y (their sliders' base values, so an
//              LFO wobbling one member does not move the pivot) and the mean Z of
//              the 3D ones. 2D and 3D layers share X / Y units (a 2D layer is drawn
//              as a 3D one at z = 0 facing the default camera), so a mixed set turns
//              about one centre; tilt and Move Z only move the 3D members. Members
//              inside groups are moved in their own group's space (their own
//              sliders): a set of layers in one group moves rigidly in it; a set
//              mixing layers from different groups uses each one's own numbers.
//   stagger    when an LFO drives a set slider, member j (of n) follows that LFO
//              stagger × j / n of a cycle later, so they move one after another
//              (stagger 1: spread evenly round a whole cycle). Hands, MIDI, macros
//              and automation move all members together. (An LFO with Smooth or
//              following an analyser is not shifted.)
//   fx         "Effect for every member": adds the same effect to each member's
//              chain and shows the effect's sliders on the set card as
//              'set<n>.fx<k>.<param>': moving one moves every copy (added in slider
//              travel to each copy's own value, so the copies start equal and can
//              still be set apart by hand).
//   Apply      bakes the set into the layers' own values (P.set; an armed
//              arrangement records it) and resets the set: the new arrangement.
//              Undo apply (on the card) puts it back; the page has no general undo
//              for slider changes.
(function () {
  const MV = window.MV;
  const P = MV.params;
  const S = MV.space;
  const RAD = Math.PI / 180;

  const units = (v) => (v > 0 ? '+' : '') + v.toFixed(2);
  const deg = (v) => v.toFixed(1) + '°';
  const times = (v) => '×' + v.toFixed(2);
  const pct = (v) => Math.round(v * 100) + '%';
  const KEYS = [
    { id: 'mx', label: 'Move X', min: -16, max: 16, def: 0, anchor: 0, curve: 2, fmt: units },
    { id: 'my', label: 'Move Y', min: -16, max: 16, def: 0, anchor: 0, curve: 2, fmt: units },
    { id: 'mz', label: 'Move Z', min: -16, max: 16, def: 0, anchor: 0, curve: 2, fmt: units },
    { id: 'turn', label: 'Turn', min: -360, max: 360, def: 0, anchor: 0, curve: 1.4, fmt: deg },
    { id: 'tiltx', label: 'Tilt X', min: -180, max: 180, def: 0, anchor: 0, curve: 1.4, fmt: deg },
    { id: 'tilty', label: 'Tilt Y', min: -180, max: 180, def: 0, anchor: 0, curve: 1.4, fmt: deg },
    { id: 'spin', label: 'Spin', min: -360, max: 360, def: 0, anchor: 0, curve: 1.4, fmt: deg },
    { id: 'scale', label: 'Scale', min: 0.05, max: 8, def: 1, anchor: 1, curve: 2, fmt: times },
    { id: 'each', label: 'Each size', min: 0.05, max: 8, def: 1, anchor: 1, curve: 2, fmt: times },
    { id: 'spread', label: 'Spread', min: 0, max: 4, def: 1, anchor: 1, curve: 2, fmt: times },
    { id: 'opacity', label: 'Opacity', min: 0, max: 1, def: 1, fmt: pct },
    { id: 'stagger', label: 'Stagger', min: 0, max: 1, def: 0, fmt: pct },
  ];
  const DEF = {};
  for (const k of KEYS) DEF[k.id] = k.def;
  const MOVE = KEYS.map((k) => k.id).filter((k) => k !== 'stagger');

  const TEMP = 'set0';
  const isSetId = (id) => /^set\d+$/.test(id || '');
  const alive = (m) => !!P.specs[m + '.x'];
  const is3d = (m) => !!P.opt(m + '.3d', 0);
  const wrap = (a) => { const w = ((((a + 180) % 360) + 360) % 360) - 180; return Math.abs(w) < 1e-9 ? 0 : w; };
  const fxId = (sid, k, p) => sid + '.fx' + k + '.' + p;

  // ---- the model ------------------------------------------------------------

  function cleanList(raw) {
    const out = [];
    const seen = new Set();
    for (const s of raw && Array.isArray(raw.list) ? raw.list : []) {
      if (!s || !isSetId(s.id) || s.id === TEMP || seen.has(s.id)) continue;
      seen.add(s.id);
      const fx = [];
      for (const f of Array.isArray(s.fx) ? s.fx : []) {
        if (!f || !Number.isInteger(f.k) || typeof f.type !== 'string') continue;
        const copies = {};
        if (f.copies && typeof f.copies === 'object') for (const m in f.copies) if (typeof f.copies[m] === 'string') copies[m] = f.copies[m];
        fx.push({ k: f.k, type: f.type, copies });
      }
      out.push({
        id: s.id,
        name: typeof s.name === 'string' && s.name.trim() ? s.name.slice(0, 40) : 'Set ' + s.id.slice(3),
        members: Array.isArray(s.members) ? Array.from(new Set(s.members.filter((m) => typeof m === 'string'))) : [],
        fx,
      });
    }
    return out;
  }
  let list = cleanList(P.opt('sets', null));
  const temp = { id: TEMP, name: 'Selection', members: [], fx: [] };
  let active = temp;     // the set the card shows
  let chosen = null;     // a kept set picked from the Sets list (its members selected)
  let lastBake = null;   // what Undo apply puts back
  const listeners = [];

  function plain() { return { list: list.map((s) => ({ id: s.id, name: s.name, members: s.members.slice(), fx: s.fx.map((f) => ({ k: f.k, type: f.type, copies: Object.assign({}, f.copies) })) })) }; }
  function changed() {
    P.setOpt('sets', plain());
    for (const fn of listeners) fn();
    paintList();
    paintCard(true);
  }
  function get(id) { return id === TEMP ? temp : list.find((s) => s.id === id) || null; }

  // A spec whose long name (lanes, the palette) follows the set's name.
  function spec(base, id, long) { const o = Object.assign({}, base, { id }); Object.defineProperty(o, 'long', { get: long, enumerable: true }); return o; }
  function defineSliders(s) {
    for (const k of KEYS) {
      const id = s.id + '.' + k.id;
      if (!P.specs[id]) P.define(spec(k, id, () => (s.id === TEMP ? 'Selection' : s.name) + ' ' + k.label));
    }
    for (const f of s.fx) defineFx(s, f);
  }
  function defineFx(s, f) {
    const T = MV.effects.TYPES[f.type];
    if (!T || T.missing) return false;
    for (const p of T.params) {
      const id = fxId(s.id, f.k, p.id);
      if (!P.specs[id]) P.define(spec(p, id, () => s.name + ' ' + T.name + ' ' + p.label));
    }
    return true;
  }
  function undefineSliders(s) {
    for (const k of KEYS) if (P.specs[s.id + '.' + k.id]) P.undefine(s.id + '.' + k.id);
    for (const f of s.fx) undefineFx(s, f);
  }
  function undefineFx(s, f) {
    for (const id of Object.keys(P.specs).filter((x) => x.startsWith(s.id + '.fx' + f.k + '.'))) P.undefine(id);
  }

  defineSliders(temp);
  for (const k of KEYS) P.apply(TEMP + '.' + k.id, k.def); // the temporary set starts at rest
  for (const s of list) defineSliders(s);

  // A set's slider (k) back at rest?
  function rest(s, get) { return MOVE.every((k) => Math.abs(get(s.id + '.' + k) - DEF[k]) < 1e-9); }
  const baseOf = (id) => P.base[id];

  // ---- the arithmetic -----------------------------------------------------------

  // The members' effective values with set s on top. sv(k, j): set slider k for
  // member j (stagger); mv(id): a member's value before this set; put(id, v).
  function compute(s, sv, mv, put) {
    const mem = s.members.filter(alive);
    const n = mem.length;
    if (!n) return;
    let cx = 0, cy = 0, cz = 0, nz = 0;
    for (const m of mem) { cx += P.base[m + '.x']; cy += P.base[m + '.y']; if (is3d(m)) { cz += P.base[m + '.z']; nz++; } }
    cx /= n; cy /= n; cz = nz ? cz / nz : 0;
    mem.forEach((m, j) => {
      const v = {};
      for (const k of MOVE) v[k] = sv(k, j);
      if (MOVE.every((k) => Math.abs(v[k] - DEF[k]) < 1e-12)) return;
      const d3 = is3d(m);
      const g = (k) => mv(m + '.' + k);
      const set = (k, x) => { const id = m + '.' + k; if (P.specs[id] && Math.abs(x - g(k)) > 1e-12) put(id, x); };
      const k = v.spread * v.scale;
      let d = [(g('x') - cx) * k, (g('y') - cy) * k, d3 ? (g('z') - cz) * k : 0];
      if (d3) {
        const R = S.rot3(v.tilty * RAD, v.tiltx * RAD, v.turn * RAD);
        d = MV.groups.mv(R, d);
        set('x', cx + d[0] + v.mx);
        set('y', cy + d[1] + v.my);
        set('z', cz + d[2] + v.mz);
        const rx = g('rx'), ry = g('ry'), rz = g('rz');
        if (!v.tiltx && !v.tilty && !rx && !ry) set('rz', wrap(rz + v.turn + v.spin));
        else {
          const Rm = S.rot3(ry * RAD, rx * RAD, (rz + v.spin) * RAD);
          const st = MV.groups.stateOf(MV.groups.compose({ R, s: 1, t: [0, 0, 0] }, { R: Rm, s: 1, t: [0, 0, 0] }));
          set('rx', st.rx); set('ry', st.ry); set('rz', wrap(st.rz));
        }
      } else {
        const c = Math.cos(v.turn * RAD), sn = Math.sin(v.turn * RAD);
        set('x', cx + c * d[0] - sn * d[1] + v.mx);
        set('y', cy + sn * d[0] + c * d[1] + v.my);
        set('rz', wrap(g('rz') + v.turn + v.spin));
      }
      set('scale', g('scale') * v.scale * v.each);
      set('opacity', g('opacity') * v.opacity);
    });
  }
  // The linked effects: each copy's value plus how far the set's slider is from rest
  // (in slider travel).
  function computeFx(s, sv, mv, put) {
    for (const f of s.fx) {
      const T = MV.effects.TYPES[f.type];
      if (!T || T.missing) continue;
      for (const p of T.params) {
        const lid = fxId(s.id, f.k, p.id);
        if (!P.specs[lid]) continue;
        const dn = P.norm(lid, sv(lid)) - P.norm(lid, p.def);
        if (Math.abs(dn) < 1e-12) continue;
        for (const m in f.copies) {
          const inst = MV.effects.find(m, f.copies[m]);
          if (!inst || inst.missing) continue;
          const cid = inst.ids.param(p.id);
          if (P.specs[cid]) put(cid, P.denorm(cid, P.norm(cid, mv(cid)) + dn));
        }
      }
    }
  }

  // mod.js, once a frame, inside its pass: m.pre(id) a slider's value with the
  // LFOs and macros (no sets), m.at(id, dphase) the same with the LFOs driving it
  // shifted by dphase cycles, m.lfo(id) whether an LFO drives it. Returns a Map of
  // id -> effective value for the members' sliders the sets move.
  let fxPending = false;
  function contribute(m) {
    const out = new Map();
    if (fxPending) retryFx();
    selectionChanged();
    const cur = (id) => (out.has(id) ? out.get(id) : m.pre(id));
    const put = (id, v) => out.set(id, v);
    for (const s of [temp].concat(list)) {
      if (!s.members.length && !s.fx.length) continue;
      const sid = (k) => s.id + '.' + k;
      if (!P.specs[sid('turn')]) continue;
      const stagger = m.pre(sid('stagger'));
      const n = s.members.filter(alive).length;
      const lfo = stagger > 0 && MOVE.some((k) => m.lfo(sid(k)));
      const sv = lfo ? (k, j) => m.at(sid(k), -stagger * j / Math.max(1, n)) : (k) => m.pre(sid(k));
      if (lfo || !rest(s, m.pre)) compute(s, sv, cur, put);
      if (s.fx.length) computeFx(s, (id) => m.pre(id), cur, put);
    }
    paintCard(false);
    return out;
  }

  // ---- changing sets ----------------------------------------------------------------

  function nextId() {
    let n = P.opt('sets.next', 1);
    if (!Number.isInteger(n) || n < 1) n = 1;
    while (list.some((s) => s.id === 'set' + n)) n++;
    P.setOpt('sets.next', n + 1);
    return 'set' + n;
  }
  // A new kept set of these layers (its sliders at rest). Returns it.
  function create(members, name) {
    const id = nextId();
    const s = { id, name: name || 'Set ' + id.slice(3), members: Array.from(new Set(members || [])), fx: [] };
    list.push(s);
    defineSliders(s);
    changed();
    return s;
  }
  // Keep the temporary set: a new set with its members and its sliders' values (so
  // nothing moves), and the temporary one back at rest. Returns the new set's id.
  function keep() {
    if (temp.members.length < 1) return null;
    const s = create(temp.members);
    for (const k of KEYS) { P.set(s.id + '.' + k.id, P.base[TEMP + '.' + k.id]); P.apply(TEMP + '.' + k.id, k.def); }
    temp.members = [];
    active = chosen = s;
    changed();
    return s.id;
  }
  function remove(id) {
    const s = get(id);
    if (!s || s === temp) return;
    undefineSliders(s);
    list = list.filter((x) => x !== s);
    if (active === s) active = temp;
    if (chosen === s) chosen = null;
    changed();
    selectionChanged(true);
  }
  function rename(id, name) {
    const s = get(id);
    if (!s || s === temp) return;
    s.name = String(name || '').trim().slice(0, 40) || 'Set ' + s.id.slice(3);
    changed();
  }
  function addMembers(id, ids) {
    const s = get(id);
    if (!s || s === temp) return;
    s.members = Array.from(new Set(s.members.concat((ids || []).filter(alive))));
    changed();
    selectionChanged(true);
  }
  function dropMembers(id, ids) {
    const s = get(id);
    if (!s || s === temp) return;
    s.members = s.members.filter((m) => !(ids || []).includes(m));
    changed();
    selectionChanged(true);
  }
  function reset(id) {
    const s = get(id);
    if (!s) return;
    for (const k of KEYS) P.reset(s.id + '.' + k.id);
    for (const f of s.fx) for (const lid of Object.keys(P.specs).filter((x) => x.startsWith(s.id + '.fx' + f.k + '.'))) P.reset(lid);
  }

  // Bake the set into its members' own values and reset it. From the bases: an LFO
  // on a member or on the set is not frozen into the layers.
  function apply(id) {
    const s = get(id);
    if (!s) return false;
    const vals = new Map();
    const cur = (x) => (vals.has(x) ? vals.get(x) : P.base[x]);
    const sv = (k) => P.base[s.id + '.' + k];
    compute(s, sv, cur, (x, v) => vals.set(x, v));
    computeFx(s, baseOf, cur, (x, v) => vals.set(x, v));
    const before = {};
    for (const x of vals.keys()) before[x] = P.base[x];
    const setBefore = {};
    for (const x of Object.keys(P.specs)) if (x.startsWith(s.id + '.')) setBefore[x] = P.base[x];
    const r = (q) => Math.round(q * 1e6) / 1e6;
    for (const [x, v] of vals) { P.set(x, r(v)); if (MV.midi) MV.midi.touched(x); }
    reset(s.id);
    lastBake = { set: s.id, before, setBefore };
    paintCard(true);
    return true;
  }
  function undoApply() {
    const b = lastBake;
    if (!b) return false;
    lastBake = null;
    for (const x in b.before) if (P.specs[x]) P.set(x, b.before[x]);
    for (const x in b.setBefore) if (P.specs[x]) P.set(x, b.setBefore[x]);
    paintCard(true);
    return true;
  }

  // The same effect on every member, its sliders linked on the set's card. The
  // temporary set is kept first (a linked effect needs a set that lasts).
  function linkEffect(id, type) {
    let s = get(id);
    if (!s || !MV.effects.TYPES[type] || MV.effects.TYPES[type].missing) return null;
    if (s === temp) { const kid = keep(); s = kid && get(kid); if (!s) return null; }
    const k = s.fx.reduce((a, f) => Math.max(a, f.k), 0) + 1;
    const f = { k, type, copies: {} };
    for (const m of s.members) {
      if (!MV.effects.targets.includes(m)) continue;
      const inst = MV.effects.add(m, type);
      if (inst) f.copies[m] = inst.uid;
    }
    s.fx.push(f);
    defineFx(s, f);
    changed();
    return f;
  }
  // Take a linked effect off: its copies leave the members' chains, its sliders go.
  function unlinkEffect(id, k) {
    const s = get(id);
    const f = s && s.fx.find((x) => x.k === k);
    if (!f) return;
    for (const m in f.copies) if (MV.effects.find(m, f.copies[m])) MV.effects.remove(m, f.copies[m]);
    undefineFx(s, f);
    s.fx = s.fx.filter((x) => x !== f);
    changed();
  }
  // A plugin effect's type may arrive after the page started: its linked sliders then.
  function retryFx() {
    fxPending = false;
    for (const s of list) for (const f of s.fx) if (!defineFx(s, f)) fxPending = true;
  }
  fxPending = list.some((s) => s.fx.length);

  // ---- the selection ------------------------------------------------------------------

  const same = (a, b) => a.length === b.length && a.every((x) => b.includes(x));
  // When the selection changes (main.js tells it; contribute() also looks once a
  // frame): which set the card shows, and the temporary set's members. A moved
  // temporary set is kept before its members change.
  let selKey = null;
  function selectionChanged(force) {
    if (!MV.layers || !MV.layers.movers) return;
    const mv = MV.layers.movers();
    const k = mv.join();
    if (k === selKey && force !== true) return;
    selKey = k;
    const next = chosen && same(chosen.members, mv) ? chosen : list.find((s) => same(s.members, mv)) || null;
    const tempMembers = !next && mv.length >= 2 ? mv : [];
    if (!same(temp.members, tempMembers) && temp.members.length && !(rest(temp, baseOf))) keep();
    if (chosen && chosen !== next) chosen = null;
    temp.members = tempMembers;
    active = next || temp;
    paintCard(true);
    paintList();
  }
  // Pick a kept set from the list: its members selected, its sliders on the card.
  function choose(id) {
    const s = get(id);
    if (!s || s === temp) return;
    chosen = s;
    const mem = s.members.filter(alive);
    MV.layers.select(mem, mem[mem.length - 1]);
    selectionChanged(true);
  }
  // ⌘A: every layer showing, at the top of the stack (a group as one).
  function selectAll() {
    const top = MV.layers.top();
    const vis = top.filter((id) => (MV.layers.isGroup(id) ? MV.layers.anyVisible(id) : MV.clips.visible(id)));
    MV.layers.select(vis, vis[vis.length - 1]);
    return vis;
  }

  // ---- the card (inspector, Selection tab) and the list (Layers pane) ---------------------

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  function btn(text, title, fn) {
    const b = el('button', 'btn sm', text);
    b.title = title;
    b.addEventListener('click', fn);
    return b;
  }

  const ui = {};
  function card() {
    if (ui.card) return ui.card;
    const c = (ui.card = el('div', 'fxcard open setcard'));
    const h = el('div', 'fxhead');
    ui.title = el('b', '', 'Set');
    ui.keep = btn('Keep as set', 'Name this set (Set 1, Set 2 …) so it lasts; it is listed under Layers', () => keep());
    ui.apply = btn('Apply', 'Bake the set into the layers\' own values (the new arrangement) and reset it', () => apply(active.id));
    ui.undo = btn('Undo apply', 'Put the layers and the set back as they were before Apply', () => undoApply());
    ui.reset = btn('Reset', 'Every set slider back to rest: the layers as they are arranged', () => reset(active.id));
    h.append(ui.title, el('span', 'grow'), ui.keep, ui.apply, ui.undo, ui.reset);
    ui.note = el('p', 'hint setnote', '');
    ui.rows = el('div', 'setrows');
    const fxrow = el('div', 'prow');
    const fl = el('label', '', 'Effects for the set');
    const fs = (ui.fxsel = el('select'));
    fs.id = 'set-addfx';
    fl.htmlFor = fs.id;
    fs.add(new Option('+ Add to every member…', ''));
    fs.addEventListener('focus', fillFxMenu);
    fs.addEventListener('pointerdown', fillFxMenu);
    fs.addEventListener('change', () => { const t = fs.value; fs.value = ''; if (t) linkEffect(active.id, t); });
    fxrow.append(fl, fs);
    ui.fx = el('div', 'setfx');
    c.append(h, ui.note, ui.rows, fxrow, ui.fx);
    paintCard(true);
    return c;
  }
  function fillFxMenu() {
    const fs = ui.fxsel;
    if (fs.options.length > 1) return;
    for (const t of MV.effects.MENU) { const T = MV.effects.TYPES[t]; if (T && !T.missing) fs.add(new Option(T.name, t)); }
  }
  let shownKey = '';
  function paintCard(rebuild) {
    if (!ui.card) return;
    const s = active;
    // No rows (nor learn dots) until there is something to move.
    const key = s === temp && !s.members.length ? '' : s.id + '|' + s.fx.map((f) => f.k + f.type).join() + '|' + P.version;
    if (rebuild || key !== shownKey) {
      if (key !== shownKey) {
        shownKey = key;
        ui.rows.textContent = '';
        for (const k of KEYS) if (P.specs[s.id + '.' + k.id]) ui.rows.append(P.row(s.id + '.' + k.id));
        ui.fx.textContent = '';
        for (const f of s.fx) {
          const T = MV.effects.TYPES[f.type];
          const box = el('div', 'setfxcard');
          const head = el('div', 'fxhead');
          const n = Object.keys(f.copies).length;
          head.append(el('b', '', (T ? T.name : f.type) + ' · linked on ' + n + (n === 1 ? ' layer' : ' layers')), el('span', 'grow'),
            btn('✕', 'Take this effect off every member', () => unlinkEffect(s.id, f.k)));
          box.append(head);
          if (T && !T.missing) for (const p of T.params) { const id = fxId(s.id, f.k, p.id); if (P.specs[id]) box.append(P.row(id)); }
          ui.fx.append(box);
        }
        if (api.onBuilt) api.onBuilt();
      }
      const n = s.members.filter(alive).length;
      ui.title.textContent = (s === temp ? 'Set · selection' : s.name) + ' · ' + n + (n === 1 ? ' layer' : ' layers');
      ui.keep.hidden = s !== temp;
      ui.undo.hidden = !lastBake;
      ui.note.textContent = s === temp
        ? 'Moves, turns and scales the selected layers together, on top of where they are: back to rest, they are as arranged. Keep as set to name it.'
        : 'A kept set: its sliders are saved, mappable and recordable. Rest is the plain arrangement; Apply makes the change the arrangement.';
    }
  }

  function listEl() {
    if (ui.list) return ui.list;
    const box = (ui.list = el('div', 'setlist'));
    const head = el('div', 'panehead');
    const h = el('h2', '', 'Sets');
    h.title = 'Kept sets: click one to select its layers and show its sliders (Selection tab). + adds the selected layers to it, − takes them out, ✎ renames, ✕ deletes it (its layers go back to their arrangement).';
    head.append(h);
    ui.listRows = el('div', 'setlistrows');
    box.append(head, ui.listRows);
    paintList();
    return box;
  }
  function paintList() {
    if (!ui.list) return;
    ui.list.hidden = !list.length;
    ui.listRows.textContent = '';
    for (const s of list) {
      const r = el('div', 'setrow' + (active === s ? ' picked' : ''));
      r.dataset.set = s.id;
      const n = s.members.filter(alive).length;
      const name = el('span', 'setname', s.name + ' · ' + n + (n === 1 ? ' layer' : ' layers'));
      name.title = 'Select its layers and show its sliders';
      name.addEventListener('click', () => choose(s.id));
      name.addEventListener('dblclick', () => startRename(s, name));
      const sel = () => MV.layers.movers();
      r.append(name,
        btn('+', 'Add the selected layers to ' + s.name, () => addMembers(s.id, sel())),
        btn('−', 'Take the selected layers out of ' + s.name, () => dropMembers(s.id, sel())),
        btn('✎', 'Rename', () => startRename(s, name)),
        btn('✕', 'Delete this set (its layers go back to their arrangement)', () => remove(s.id)));
      ui.listRows.append(r);
    }
  }
  function startRename(s, name) {
    const box = el('input', 'valedit');
    box.type = 'text';
    box.value = s.name;
    name.replaceWith(box);
    box.focus();
    box.select();
    let done = false;
    const close = (ok) => { if (done) return; done = true; if (ok) rename(s.id, box.value); else paintList(); };
    box.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') close(true);
      else if (e.key === 'Escape') close(false);
    });
    box.addEventListener('blur', () => close(true));
  }

  // ⌘A / Ctrl-A: select every layer showing (not in a text field, not in the
  // arrangement). Esc (scene.js) lets the selection go.
  window.addEventListener('keydown', (e) => {
    if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey || (e.key !== 'a' && e.key !== 'A')) return;
    const t = e.target;
    const tag = t && t.tagName;
    if (tag === 'SELECT' || tag === 'TEXTAREA' || (tag === 'INPUT' && t.type !== 'range') || (t && t.isContentEditable)) return;
    if (t && t.closest && t.closest('#arrange')) return;
    const m = MV.mixer && MV.mixer.mode;
    if (m && m !== 'perform' && m !== 'arrange') return;
    e.preventDefault();
    selectAll();
  });

  // ---- arrangement files --------------------------------------------------------------

  function save() {
    const values = {};
    for (const s of list) for (const id of Object.keys(P.specs)) if (id.startsWith(s.id + '.')) values[id] = P.base[id];
    return { config: plain(), values };
  }
  function load(d) {
    if (!d || typeof d !== 'object') return;
    for (const s of list) undefineSliders(s);
    list = cleanList(d.config);
    for (const s of list) defineSliders(s);
    fxPending = list.some((s) => s.fx.length);
    if (d.values) for (const id in d.values) if (P.specs[id] && /^set[1-9]\d*\./.test(id) && typeof d.values[id] === 'number') P.apply(id, d.values[id]);
    chosen = null;
    active = temp;
    changed();
  }

  const api = (MV.sets = {
    onBuilt: null, // new slider rows (their learn dots) were made
    KEYS,
    contribute,
    selectionChanged,
    card,
    listEl,
    get list() { return list.map((s) => ({ id: s.id, name: s.name, members: s.members.slice(), fx: s.fx.map((f) => ({ k: f.k, type: f.type, copies: Object.assign({}, f.copies) })) })); },
    get active() { return active.id; },
    get temp() { return temp.members.slice(); },
    get canUndo() { return !!lastBake; },
    create: (members, name) => create(members, name).id,
    keep, remove, rename, addMembers, dropMembers, reset, apply, undoApply,
    linkEffect, unlinkEffect, choose, selectAll,
    fxId,
    save, load,
    onChange(fn) { listeners.push(fn); },
  });
})();
