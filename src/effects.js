// Effect chains. The whole mix and each object in the scene (a pad's clip) have a
// chain of their own: an ordered list of effect instances, each one a card in the
// inspector. Object targets come and go with their pads (addTarget / removeTarget).
// The picture goes through the chain in order, so Transform before Feedback makes
// the trails follow the moved clip, and after it moves the whole result.
//
//   instance  { uid, type, n, target, key, ids, card }   uid is type + n ('kaleido1')
//   chain     saved as opt 'fx.chain.<target>': [{ uid, type }, ...]
//
// Slider ids are '<prefix><type><n>.<param>' (prefix '' for the mix, 'o3.' for
// object 3) and the On switch '<prefix><type><n>.on'. The mix's first Feedback and
// first Dither keep the ids they had before chains existed ('zoom', 'fx.master',
// 'dither.cell', 'dither.on', ...), so saved settings, MIDI mappings and automation
// lanes still find them. Objects use the plain form throughout ('o3.feedback1.zoom').
//
// Sliders are defined when an instance is made and forgotten when it is removed.
// MIDI mappings and lanes for a removed instance are kept and come back to life
// when an instance with the same ids is added again.
(function () {
  const MV = window.MV;
  const P = MV.params;

  const pct = (v) => Math.round(v * 100) + '%';
  const deg = (v) => Math.round(v) + '°';
  const num = (d) => (v) => v.toFixed(d);
  const int = (v) => String(Math.round(v));
  const sw = (v) => (v >= 0.5 ? 'on' : 'off');
  const signed = (d) => (v) => (v > 0 ? '+' : '') + v.toFixed(d);

  // Feedback settings. Values are per feedback pass (60 passes a second).
  // The ranges go well past "tasteful", like an analogue loop with the gain cranked:
  // Decay above 1 is loop gain, so the picture feeds itself and blooms until the
  // soft clipping holds it; Edge sharpens (rings, grows contours) or, below 0,
  // smears like a soft lens. Anchor + curve keep fine control near the resting
  // values (see params.js).
  const FB = [
    { id: 'zoom', label: 'Zoom', min: 0.7, max: 1.4, def: 1.02, anchor: 1, curve: 2.5, fmt: (v) => '×' + v.toFixed(3) },
    { id: 'rotate', label: 'Rotate', min: -90, max: 90, def: 0.4, anchor: 0, curve: 2.5, fmt: (v) => v.toFixed(2) + '°' },
    { id: 'hue', label: 'Hue drift', min: -0.5, max: 0.5, def: 0.01, anchor: 0, curve: 2, fmt: num(3) },
    { id: 'decay', label: 'Decay / gain', min: 0.5, max: 1.25, def: 0.97, anchor: 1, curve: 2, fmt: num(3) },
    { id: 'displace', label: 'Displacement', min: 0, max: 0.3, def: 0.004, anchor: 0, curve: 2.5, fmt: num(4) },
    { id: 'edge', label: 'Edge', min: -1, max: 4, def: 0, anchor: 0, curve: 2, fmt: signed(2) },
    { id: 'mix', label: 'Mix', min: 0, max: 1, def: 0.85, fmt: num(2) },
  ];
  // Dither settings. Pixel size is in picture pixels (the picture is 1280 wide, so 4 gives 320×180).
  const DZ = [
    { id: 'cell', label: 'Pixel size', min: 1, max: 16, def: 4, fmt: (v) => Math.round(v) + ' px' },
    { id: 'levels', label: 'Levels', min: 2, max: 8, def: 2, fmt: int },
    { id: 'colour', label: 'Colour', min: 0, max: 1, def: 0, fmt: pct },
    { id: 'bias', label: 'Brightness', min: -0.5, max: 0.5, def: 0, fmt: signed(2) },
    { id: 'motif', label: 'Motif', min: 0, max: 1, def: 1, fmt: pct },
    { id: 'amount', label: 'Amount', min: 0, max: 1, def: 1, fmt: pct },
  ];

  // Every effect type: its name, its sliders, and a line for the card's tooltip.
  // main: the two to four sliders its card shows when open; the rest sit behind
  // the card's 'more', so a chain of cards stays short enough to read.
  // The shaders are in fx.js under the same type names. Switch-like settings are
  // sliders read as off below the middle and on above it, so they can be mapped
  // to a knob or automated like everything else.
  const TYPES = {
    feedback: { name: 'Feedback', short: 'FB', params: FB, main: ['zoom', 'rotate', 'decay'],
      about: 'The picture fed back into itself through zoom, rotate and decay: trails, tunnels, blooms.' },
    dither: { name: 'Dither', params: DZ, pattern: true, main: ['cell', 'levels', 'motif'],
      about: 'Pixel art: big pixels, a few brightness steps and a repeating pattern between them.' },
    transform: { name: 'Transform', main: ['x', 'y', 'scale', 'rotate'], about: 'Move, scale, rotate, flip and crop the picture.', params: [
      { id: 'x', label: 'Position x', min: -1, max: 1, def: 0, anchor: 0, curve: 1.6, fmt: signed(2) },
      { id: 'y', label: 'Position y', min: -1, max: 1, def: 0, anchor: 0, curve: 1.6, fmt: signed(2) },
      { id: 'scale', label: 'Scale', min: 0.1, max: 4, def: 1, anchor: 1, curve: 2, fmt: (v) => '×' + v.toFixed(2) },
      { id: 'rotate', label: 'Rotate', min: -180, max: 180, def: 0, anchor: 0, curve: 1.6, fmt: (v) => v.toFixed(1) + '°' },
      { id: 'flipx', label: 'Flip H', min: 0, max: 1, def: 0, fmt: sw },
      { id: 'flipy', label: 'Flip V', min: 0, max: 1, def: 0, fmt: sw },
      { id: 'crop', label: 'Crop', min: 0, max: 0.45, def: 0, fmt: pct },
      { id: 'tile', label: 'Edges', min: 0, max: 1, def: 0, fmt: (v) => (v < 1 / 3 ? 'clear' : v < 2 / 3 ? 'stretch' : 'repeat') },
    ] },
    kaleido: { name: 'Kaleidoscope', main: ['segments', 'rotate'], about: 'Folds the picture into mirrored slices around a centre.', params: [
      { id: 'segments', label: 'Segments', min: 2, max: 16, def: 6, fmt: int },
      { id: 'rotate', label: 'Rotate', min: -180, max: 180, def: 0, anchor: 0, curve: 1.6, fmt: deg },
      { id: 'cx', label: 'Centre x', min: -0.5, max: 0.5, def: 0, fmt: signed(2) },
      { id: 'cy', label: 'Centre y', min: -0.5, max: 0.5, def: 0, fmt: signed(2) },
      { id: 'zoom', label: 'Zoom', min: 0.25, max: 4, def: 1, anchor: 1, curve: 2, fmt: (v) => '×' + v.toFixed(2) },
    ] },
    split: { name: 'RGB split', main: ['amount', 'angle'], about: 'Red and blue pulled apart from green, sideways or out from the centre.', params: [
      { id: 'amount', label: 'Amount', min: 0, max: 0.1, def: 0.01, anchor: 0, curve: 2, fmt: num(3) },
      { id: 'angle', label: 'Angle', min: -180, max: 180, def: 0, fmt: deg },
      { id: 'radial', label: 'Radial', min: 0, max: 1, def: 0, fmt: pct },
    ] },
    glow: { name: 'Glow', main: ['amount', 'threshold'], about: 'The bright parts bleed light around them.', params: [
      { id: 'threshold', label: 'Threshold', min: 0, max: 1, def: 0.6, fmt: pct },
      { id: 'amount', label: 'Amount', min: 0, max: 4, def: 1.2, anchor: 0, curve: 1.6, fmt: num(2) },
      { id: 'radius', label: 'Radius', min: 1, max: 60, def: 16, anchor: 1, curve: 1.6, fmt: (v) => Math.round(v) + ' px' },
    ] },
    blur: { name: 'Blur', main: ['radius'], about: 'Soft focus.', params: [
      { id: 'radius', label: 'Radius', min: 0, max: 40, def: 6, anchor: 0, curve: 1.6, fmt: (v) => v.toFixed(1) + ' px' },
    ] },
    edge: { name: 'Edge', main: ['amount', 'mix'], about: 'Neon outlines where the picture changes (Sobel).', params: [
      { id: 'amount', label: 'Amount', min: 0, max: 4, def: 1.5, anchor: 0, curve: 1.6, fmt: num(2) },
      { id: 'threshold', label: 'Threshold', min: 0, max: 1, def: 0.1, anchor: 0, curve: 1.6, fmt: num(2) },
      { id: 'mix', label: 'Original', min: 0, max: 1, def: 0, fmt: pct },
    ] },
    strobe: { name: 'Strobe', main: ['rate', 'amount'], about: 'Flashes to black or white at a steady rate (on song time while the song plays), or with Sync on, locked to the beat.', params: [
      { id: 'rate', label: 'Rate', min: 0.5, max: 30, def: 4, anchor: 0.5, curve: 1.8, fmt: (v) => v.toFixed(1) + ' Hz' },
      { id: 'sync', label: 'Sync', min: 0, max: 1, def: 0, fmt: sw },
      // Same order as DIVS in fx.js.
      { id: 'div', label: 'Division', min: 0, max: 6, def: 2, fmt: (v) => ['1/16', '1/8', '1/4', '1/2 bar', '1 bar', '2 bars', '4 bars'][Math.round(v)] },
      { id: 'duty', label: 'Duty', min: 0.02, max: 0.98, def: 0.5, fmt: pct },
      { id: 'colour', label: 'Colour', min: 0, max: 1, def: 1, fmt: (v) => (v < 0.02 ? 'black' : v > 0.98 ? 'white' : pct(v)) },
      { id: 'amount', label: 'Amount', min: 0, max: 1, def: 1, fmt: pct },
    ] },
    vhs: { name: 'VHS', main: ['jitter', 'bleed', 'noise'], about: 'Worn tape: scanlines, wobbling lines, colour bleed, noise and a rolling picture.', params: [
      { id: 'scan', label: 'Scanlines', min: 0, max: 1, def: 0.35, fmt: pct },
      { id: 'jitter', label: 'Jitter', min: 0, max: 0.05, def: 0.004, anchor: 0, curve: 2, fmt: num(4) },
      { id: 'bleed', label: 'Colour bleed', min: 0, max: 0.03, def: 0.004, anchor: 0, curve: 2, fmt: num(4) },
      { id: 'noise', label: 'Noise', min: 0, max: 1, def: 0.15, anchor: 0, curve: 1.6, fmt: pct },
      { id: 'roll', label: 'Roll', min: -2, max: 2, def: 0, anchor: 0, curve: 2, fmt: (v) => v.toFixed(2) + '/s' },
    ] },
    key: { name: 'Luma key', main: ['threshold', 'soft'], about: 'Cuts out the dark parts (or, inverted, the bright ones) so the layers beneath show through. On the mix they go black.', params: [
      { id: 'threshold', label: 'Threshold', min: 0, max: 1, def: 0.25, fmt: pct },
      { id: 'soft', label: 'Softness', min: 0, max: 0.5, def: 0.05, anchor: 0, curve: 1.6, fmt: num(3) },
      { id: 'invert', label: 'Invert', min: 0, max: 1, def: 0, fmt: sw },
    ] },
    colour: { name: 'Colour', main: ['invert', 'posterize'], about: 'Invert, posterize, threshold and hue rotate.', params: [
      { id: 'invert', label: 'Invert', min: 0, max: 1, def: 0, fmt: pct },
      { id: 'posterize', label: 'Posterize', min: 2, max: 32, def: 32, fmt: (v) => (Math.round(v) >= 32 ? 'off' : Math.round(v) + ' levels') },
      { id: 'threshold', label: 'Threshold', min: 0, max: 1, def: 0, fmt: pct },
      { id: 'hue', label: 'Hue rotate', min: -180, max: 180, def: 0, anchor: 0, curve: 1.4, fmt: deg },
    ] },
  };
  // Wave, Mirror and Tile are plugins (plugins/builtin, loaded by plugins.js
  // through the same path as anyone's), so they are not in TYPES until then.

  // The Add effect menu's order. Plugin effects go on the end as they load.
  const MENU = ['transform', 'feedback', 'kaleido', 'mirror', 'tile', 'wave', 'split', 'blur', 'glow', 'edge', 'colour', 'key', 'dither', 'vhs', 'strobe'];
  const DEFAULT_CHAIN = ['feedback1', 'dither1'];

  // Plugin effects (plugins.js) are types too, named by the plugin's id. A type
  // name is lowercase letters, digits and _, not ending in a digit (the instance
  // number follows it).
  const TYPE = '[a-z](?:[a-z0-9_]*[a-z_])?';
  const UID_RE = new RegExp('^(' + TYPE + ')(\\d+)$');
  const ID_RE = new RegExp('^(' + TYPE + ')(\\d+)\\.([a-z][a-z0-9_]*)$');
  const BUILTIN = Object.keys(TYPES);
  // A plugin effect that is not loaded (a chain saved with it, the plugin removed
  // or not loaded on this computer) is a placeholder: its type is { missing: true,
  // plugin: 'id@major' }, its instances keep their settings in inst.held (saved
  // with the chain) and their lanes and mappings wait, as for a removed effect.
  function placeholderType(type, ref) {
    return { name: type, missing: true, plugin: ref || type, params: [], main: [], about: 'A plugin effect that is not loaded.' };
  }

  const TARGETS = ['mix'];
  // An object ('o3') or a group of layers ('g2', groups.js): both have a chain.
  const isObj = (t) => /^[og]\d+$/.test(t || '');
  const prefixOf = (target) => (target === 'mix' ? '' : target + '.');

  const chains = { mix: [] };
  const listeners = [];

  // The ids an instance's sliders and switches use (see the top of this file).
  function idsFor(target, type, n) {
    const pre = prefixOf(target);
    const legacy = target === 'mix' && n === 1;
    if (legacy && type === 'feedback') return { on: 'fx.master', pat: null, param: (p) => p, base: '' };
    const base = pre + (legacy && type === 'dither' ? 'dither' : type + n) + '.';
    return { on: base + 'on', pat: TYPES[type].pattern ? base + 'pat' : null, param: (p) => base + p, base };
  }

  // The first Feedback of the mix is on by default, as it always was; everything else starts off.
  function onDefault(target, type, n) { return target === 'mix' && type === 'feedback' && n === 1; }

  // What an id belongs to, worked out from the id alone, so a lane or mapping for
  // an instance that is not in any chain right now can still be named.
  // -> { target, type, n, param (spec) | null, on: bool, pat: bool } or null
  function parse(id) {
    if (typeof id !== 'string') return null;
    const m = /^(([og])(\d+)\.)?(.+)$/.exec(id);
    const target = m[1] ? m[2] + m[3] : 'mix';
    const rest = m[4];
    // A placeholder's settings are known only by their ids.
    const spec = (type, p) => TYPES[type].params.find((s) => s.id === p)
      || (TYPES[type].missing && /^[a-z][a-z0-9_]*$/.test(p) ? { id: p, label: p, min: -1e9, max: 1e9, def: 0, fmt: (v) => String(v) } : null);
    const out = (type, n, p) => {
      if (p === 'on') return { target, type, n, param: null, on: true, pat: false };
      if (p === 'pat' && TYPES[type].pattern) return { target, type, n, param: null, on: false, pat: true };
      const s = spec(type, p);
      return s ? { target, type, n, param: s, on: false, pat: false } : null;
    };
    if (target === 'mix') {
      if (rest === 'fx.master') return out('feedback', 1, 'on');
      if (FB.some((s) => s.id === rest)) return out('feedback', 1, rest);
      if (rest.startsWith('dither.')) return out('dither', 1, rest.slice(7));
    }
    const k = ID_RE.exec(rest);
    if (!k || !TYPES[k[1]]) return null;
    const n = parseInt(k[2], 10);
    // The mix's first Feedback and Dither only ever use their old ids.
    if (n < 1 || (target === 'mix' && n === 1 && (k[1] === 'feedback' || k[1] === 'dither'))) return null;
    return out(k[1], n, k[3]);
  }

  function find(target, uid) { return (chains[target] || []).find((x) => x.uid === uid) || null; }

  function instanceOf(id) {
    const p = parse(id);
    return p ? find(p.target, p.type + p.n) : null;
  }

  function displayName(type, n) { return TYPES[type].name + (n > 1 ? ' ' + n : ''); }

  // A plugin effect is saved with its plugin ('id@major'), and a placeholder with
  // the settings it holds.
  function save(target) {
    P.setOpt('fx.chain.' + target, chains[target].map((x) => {
      const T = TYPES[x.type];
      const e = { uid: x.uid, type: x.type };
      if (T.plugin) e.plugin = T.plugin;
      if (x.missing) { e.plugin = x.ref || T.plugin; e.held = Object.assign({}, x.held); }
      return e;
    }));
  }

  function changed(target, what) {
    for (const fn of listeners) fn(target, what);
  }

  function toggle(inst) {
    P.setOpt(inst.ids.on, !isOn(inst));
  }

  // Make an instance and define its sliders and switch.
  function make(target, type, n, held, ref) {
    const ids = idsFor(target, type, n);
    const inst = { uid: type + n, type, n, target, key: target + ':' + type + n, ids, name: displayName(type, n), card: null, live: {} };
    if (TYPES[type].missing) {
      inst.missing = true;
      inst.held = held && typeof held === 'object' ? Object.assign({}, held) : {};
      inst.ref = ref || TYPES[type].plugin;
      return inst;
    }
    inst.params = TYPES[type].params;
    for (const s of inst.params) P.define(Object.assign({}, s, { id: ids.param(s.id) }));
    if (held) for (const k in held) if (P.specs[ids.param(k)] && typeof held[k] === 'number') P.apply(ids.param(k), held[k]);
    P.button(ids.on, () => toggle(inst));
    return inst;
  }

  function forget(inst) {
    if (!inst.missing) {
      for (const s of inst.params || TYPES[inst.type].params) P.undefine(inst.ids.param(s.id));
      P.unbutton(inst.ids.on);
    }
    P.dropOpt(inst.ids.on);
    if (inst.ids.pat) P.dropOpt(inst.ids.pat);
  }

  function isOn(inst) { return !inst.missing && !!P.opt(inst.ids.on, onDefault(inst.target, inst.type, inst.n)); }

  // A plugin's type came, changed (hot reload) or went: every instance of it in
  // every chain follows, keeping its settings by param id. A placeholder comes to
  // life; a live instance takes the new params (or, with spec missing, becomes a
  // placeholder holding its values).
  function refit(inst, spec) {
    const vals = inst.missing ? Object.assign({}, inst.held) : {};
    if (!inst.missing) {
      for (const s of (inst.params || TYPES[inst.type].params)) {
        const id = inst.ids.param(s.id);
        if (P.specs[id]) vals[s.id] = P.values[id];
        P.undefine(id);
      }
      P.unbutton(inst.ids.on);
    }
    inst.ids = idsFor(inst.target, inst.type, inst.n);
    if (spec.missing) {
      inst.missing = true;
      inst.held = vals;
      inst.ref = spec.plugin;
      inst.params = null;
    } else {
      inst.missing = false;
      inst.held = null;
      inst.ref = null;
      for (const s of spec.params) {
        const id = inst.ids.param(s.id);
        P.define(Object.assign({}, s, { id }));
        if (typeof vals[s.id] === 'number') P.apply(id, vals[s.id]);
      }
      inst.params = spec.params;
      P.button(inst.ids.on, () => toggle(inst));
    }
    inst.name = displayName(inst.type, inst.n);
  }

  function setType(type, spec) {
    TYPES[type] = spec;
    const i = MENU.indexOf(type);
    if (spec.missing && i >= 0) MENU.splice(i, 1);
    if (!spec.missing && i < 0) MENU.push(type);
    for (const t of TARGETS) {
      let any = false;
      for (const inst of chains[t]) {
        if (inst.type !== type) continue;
        refit(inst, spec);
        any = true;
        changed(t, { replaced: inst });
      }
      if (any) save(t);
    }
  }

  // The lowest number not used by another instance of the type on this target.
  function freeNumber(target, type) {
    let n = 1;
    while (chains[target].some((x) => x.type === type && x.n === n)) n++;
    return n;
  }

  // Set a target's chain to a saved list, keeping instances that are in both.
  function load(target, list) {
    if (!chains[target]) return;
    const want = [];
    const seen = new Set();
    for (const e of Array.isArray(list) ? list : []) {
      const uid = typeof e === 'string' ? e : e && e.uid;
      const m = UID_RE.exec(uid || '');
      if (!m || seen.has(uid)) continue;
      // A plugin effect that is not loaded: a placeholder that keeps its settings.
      const ref = e && typeof e.plugin === 'string' && e.plugin.length <= 64 ? e.plugin : null;
      if (!TYPES[m[1]] && ref && !BUILTIN.includes(m[1])) TYPES[m[1]] = placeholderType(m[1], ref);
      if (!TYPES[m[1]]) continue;
      seen.add(uid);
      want.push({ type: m[1], n: parseInt(m[2], 10), uid, held: e && e.held, ref });
    }
    const old = chains[target];
    const next = want.map((w) => old.find((x) => x.uid === w.uid) || make(target, w.type, w.n, w.held, w.ref));
    chains[target] = next;
    save(target);
    for (const x of old) if (!next.includes(x)) { forget(x); changed(target, { removed: x }); }
    for (const x of next) if (!old.includes(x)) changed(target, { added: x });
    if (next.every((x) => old.includes(x))) changed(target, {});
  }

  MV.effects = {
    TYPES,
    MENU,
    get targets() { return TARGETS.slice(); },
    BUILTIN,

    // plugins.js: a plugin effect's type, named by its id. spec: { name, params,
    // main, about, pattern, plugin: 'id@major' }. Registering again (hot reload)
    // keeps every instance and its settings. unregister: the plugin went; its
    // instances become placeholders that keep their settings.
    registerType(type, spec) {
      if (BUILTIN.includes(type) && !(TYPES[type] && TYPES[type].plugin)) throw new Error(type + ' is a built-in effect.');
      setType(type, spec);
    },
    unregisterType(type) {
      const T = TYPES[type];
      if (!T || !T.plugin || T.missing) return;
      setType(type, placeholderType(type, T.plugin));
    },
    // An arrangement (or anything else) mentions a plugin effect type: until it
    // is loaded, it is known as a placeholder, so its lanes are kept.
    expect(type, ref) {
      if (typeof type !== 'string' || !new RegExp('^' + TYPE + '$').test(type) || TYPES[type]) return;
      TYPES[type] = placeholderType(type, ref);
    },
    // The plugins the chains use: 'id@major' (loaded or not).
    pluginsUsed() {
      const out = new Set();
      for (const t of TARGETS) for (const x of chains[t]) { const T = TYPES[x.type]; if (x.missing) out.add(x.ref || T.plugin); else if (T.plugin) out.add(T.plugin); }
      return Array.from(out).sort();
    },
    prefixOf,
    isObj,
    parse,
    displayName,
    onDefault,
    isOn,

    // Bring back the mix's chain from the saved opts (default: Feedback, Dither).
    init() {
      load('mix', P.opt('fx.chain.mix', DEFAULT_CHAIN));
    },

    // An object came into being (its pad got a clip): its chain, as saved, or
    // empty, so a fresh clip looks clean.
    addTarget(key) {
      if (!isObj(key) || chains[key]) return;
      chains[key] = [];
      TARGETS.push(key);
      load(key, P.opt('fx.chain.' + key, []));
    },

    // An object is gone (its pad was cleared): its effects and their sliders go.
    removeTarget(key) {
      if (!chains[key] || key === 'mix') return;
      for (const x of chains[key]) { forget(x); changed(key, { removed: x }); }
      delete chains[key];
      TARGETS.splice(TARGETS.indexOf(key), 1);
      P.dropOpt('fx.chain.' + key);
    },

    // fn(target, { added | removed | moved }) after a chain changed.
    onChange(fn) { listeners.push(fn); },

    chain(target) { return chains[target] || []; },
    find,
    instanceOf,
    has(target, uid) { return !!find(target, uid); },

    // Add an instance of a type at index (default: the end). It starts switched on,
    // since adding an effect is asking to see it.
    add(target, type, index) {
      if (!chains[target] || !TYPES[type] || TYPES[type].missing) return null;
      const inst = make(target, type, freeNumber(target, type));
      const c = chains[target];
      c.splice(index == null ? c.length : P.clamp(index, 0, c.length), 0, inst);
      P.setOpt(inst.ids.on, true);
      save(target);
      changed(target, { added: inst });
      return inst;
    },

    remove(target, uid) {
      const inst = find(target, uid);
      if (!inst) return;
      chains[target] = chains[target].filter((x) => x !== inst);
      forget(inst);
      save(target);
      changed(target, { removed: inst });
    },

    // Move an instance to a new place in its chain.
    move(target, uid, index) {
      const c = chains[target];
      const inst = find(target, uid);
      if (!inst) return;
      c.splice(c.indexOf(inst), 1);
      c.splice(P.clamp(index, 0, c.length), 0, inst);
      save(target);
      changed(target, { moved: inst });
    },

    // Every slider of an instance back to its default. Its On switch stays as it is.
    reset(target, uid) {
      const inst = find(target, uid);
      if (!inst) return;
      if (inst.missing) return;
      for (const s of TYPES[inst.type].params) P.reset(inst.ids.param(s.id));
    },

    load,
    save,
    toggle,

    // For arrange.js and main.js, given any id:
    //   kindOf  'slider' / 'toggle' for an effect id (in a chain now or not), else null
    //   live    is it in a chain right now
    //   label   'Mix FB Zoom', 'Object 3 Kaleidoscope Segments', 'Mix Wave 2 on'
    //   switchDefault  an effect On switch's default, null for anything else (or not live)
    kindOf(id) {
      const p = parse(id);
      return !p || p.pat ? null : p.on ? 'toggle' : 'slider';
    },
    live(id) {
      const p = parse(id);
      const inst = p && find(p.target, p.type + p.n);
      return !!inst && !inst.missing;
    },
    label(id) {
      const p = parse(id);
      if (!p || p.pat) return null;
      const where = p.target === 'mix' ? 'Mix' : (p.target[0] === 'g' ? 'Group ' : 'Object ') + p.target.slice(1);
      const t = TYPES[p.type];
      if (p.on) return where + ' ' + displayName(p.type, p.n) + ' on';
      return where + ' ' + (t.short || t.name) + (p.n > 1 ? ' ' + p.n : '') + ' ' + p.param.label;
    },
    switchDefault(id) {
      const p = parse(id);
      const inst = p && find(p.target, p.type + p.n);
      if (!p || !p.on || !inst || inst.missing) return null;
      return onDefault(p.target, p.type, p.n);
    },
    // Every On switch in a chain right now.
    switchIds() {
      const out = [];
      for (const t of TARGETS) for (const x of chains[t]) if (!x.missing) out.push(x.ids.on);
      return out;
    },
  };
})();
