// Plugins: effects, generators, blend modes and frame styles anyone can write and
// share as one .mvplug.json file (docs/PLUGINS.md is the authoring guide).
//
// A plugin is data: a manifest (id, name, version, author, kind, params) and GLSL.
// Nothing in it is ever run as JavaScript, so a plugin from someone else can draw
// on the picture and nothing more: no files, no network, no page. The manifest is
// checked strictly (known fields only, sizes capped) before anything is made of it.
//
//   kinds     effect     a card in any chain (fx.js runs its passes)
//             generator  a picture source a pad can hold instead of a video: it
//                        becomes an object like a clip (pool entry 'gen:<id>')
//             blend      a blend mode, under "Plugins" in the blend menus, saved
//                        by name as 'plugin:<id>'
//             frame      a frame style, after the built-in ones, saved per object
//                        as opt 'o<k>.frame.plugin'
//   params    an effect's are its card's sliders ('<prefix><id><n>.<param>', as
//             any effect's); a generator's are its object's ('o<k>.gen.<param>');
//             a blend's or frame's are one set for the page ('plug.<id>.<param>',
//             in Setup). All go through params.js: MIDI map, automation and
//             modulation work on them as on every slider.
//   loading   Setup's Plugins box (Load…), files dropped on the page, or
//             MV.plugins.load(text). Remembered across reloads (localStorage, as
//             dither patterns are). Loading the same id again replaces it live
//             and keeps every setting (hot reload).
//   built in  plugins/builtin/*.mvplug.json, bundled into plugins/builtin/bundle.js
//             (a page opened from a file cannot fetch JSON): Wave, Mirror and Tile
//             are plugins, loaded through the same path as anyone's.
//
//   load(text, opts)  -> plugin, or throws an Error whose message says what is wrong
//   list(kind) / get(id) / remove(id) / reload()
//   onChange(fn)      fn({ added | removed | replaced: plugin })
(function () {
  const MV = window.MV;
  const P = MV.params;
  const FX = MV.effects;
  const LS = 'mv.plugins.v1';

  const FORMAT = 1;
  const KINDS = ['effect', 'generator', 'blend', 'frame'];
  const LIMIT = {
    file: 64 * 1024,   // characters in the whole file
    glsl: 16000,       // characters in one pass
    passes: 4,
    params: 24,
    choices: 16,
    main: 4,
    text: 300,         // name, author, about, ...
    stored: 48,        // plugins remembered
  };
  // An id names the effect type, so it reads as one: lowercase letters, digits
  // and _, starting with a letter, not ending with a digit (the instance number
  // goes there), at most 32 long.
  const ID = /^[a-z](?:[a-z0-9_]{0,30}[a-z_])?$/;
  const PARAM_ID = /^[a-z][a-z0-9_]{0,23}$/;
  const VERSION = /^(\d{1,4})\.(\d{1,4})\.(\d{1,4})$/;
  const TOP = ['format', 'id', 'name', 'version', 'author', 'kind', 'about', 'license', 'url', 'params', 'main', 'feedback', 'pattern', 'glsl', 'passes', 'length'];
  const PARAM = ['id', 'label', 'type', 'min', 'max', 'def', 'curve', 'anchor', 'unit', 'choices', 'integer'];
  // The function each kind's GLSL must define (checked before compiling, to say so plainly).
  const ENTRY = {
    effect: [/\bvec4\s+effect\s*\(\s*vec2\s+\w+\s*\)/, 'vec4 effect(vec2 uv)'],
    generator: [/\bvec4\s+generate\s*\(\s*vec2\s+\w+\s*\)/, 'vec4 generate(vec2 uv)'],
    blend: [/\bvec3\s+blend\s*\(\s*vec3\s+\w+\s*,\s*vec3\s+\w+\s*,\s*float\s+\w+\s*\)/, 'vec3 blend(vec3 d, vec3 s, float a)'],
    frame: [/\bvec2\s+frameStyle\s*\(\s*float\s+\w+\s*,\s*vec2\s+\w+\s*,\s*vec2\s+\w+\s*\)/, 'vec2 frameStyle(float f, vec2 side, vec2 pos)'],
  };

  const registry = new Map(); // id -> plugin
  const listeners = [];
  let fx = null;
  let bundled = false;

  // ---- units ------------------------------------------------------------------
  // A unit is a format string: {v} (two decimals), {v:N} (N decimals), {+v:N}
  // (with a sign), {x:N} ('×' and N decimals), {int}, {pct} ('50%'), {deg}
  // ('90°'), and any other text as it is: "{v:1} px", "{pct}", "{+v:2} st".
  const TOKEN = /\{(\+?v|x)(?::(\d))?\}|\{(int|pct|deg)\}/g;
  function unitFormat(unit) {
    return (v) => String(unit).replace(TOKEN, (m, a, d, w) => {
      if (w === 'int') return String(Math.round(v));
      if (w === 'pct') return Math.round(v * 100) + '%';
      if (w === 'deg') return Math.round(v) + '°';
      const n = d == null ? 2 : +d;
      if (a === 'x') return '×' + v.toFixed(n);
      return (a === '+v' && v > 0 ? '+' : '') + v.toFixed(n);
    });
  }

  // ---- checking a manifest ------------------------------------------------------

  function fail(msg) { throw new Error(msg); }
  const isNum = (v) => typeof v === 'number' && isFinite(v);
  function text(m, k, need) {
    const v = m[k];
    if (v == null) { if (need) fail('"' + k + '" is missing.'); return ''; }
    if (typeof v !== 'string') fail('"' + k + '" must be text.');
    if (v.length > LIMIT.text) fail('"' + k + '" is longer than ' + LIMIT.text + ' characters.');
    if (/[\u0000-\u001f]/.test(v)) fail('"' + k + '" has control characters in it.');
    return v.trim();
  }
  function onlyFields(o, allowed, where) {
    for (const k of Object.keys(o)) if (!allowed.includes(k)) fail(where + ': unknown field "' + k + '" (allowed: ' + allowed.join(', ') + ').');
  }

  function checkParam(q, i, kind) {
    const where = 'params[' + i + ']';
    if (!q || typeof q !== 'object' || Array.isArray(q)) fail(where + ' must be an object.');
    onlyFields(q, PARAM, where);
    if (typeof q.id !== 'string' || !PARAM_ID.test(q.id)) fail(where + ': "id" must be lowercase letters, digits or _, starting with a letter (at most 24).');
    const label = q.label == null ? q.id : text(q, 'label');
    const type = q.type == null ? 'slider' : q.type;
    if (!['slider', 'switch', 'choice'].includes(type)) fail(where + ' (' + q.id + '): "type" must be slider, switch or choice.');
    const spec = { id: q.id, label: label || q.id, type };
    if (type === 'switch') {
      const def = q.def == null ? 0 : q.def === true ? 1 : q.def === false ? 0 : q.def;
      if (def !== 0 && def !== 1) fail(where + ' (' + q.id + '): a switch\'s "def" is 0 or 1 (or true / false).');
      Object.assign(spec, { min: 0, max: 1, def, fmt: (v) => (v >= 0.5 ? 'on' : 'off') });
      return spec;
    }
    if (type === 'choice') {
      const c = q.choices;
      if (!Array.isArray(c) || c.length < 2 || c.length > LIMIT.choices) fail(where + ' (' + q.id + '): a choice needs "choices", 2 to ' + LIMIT.choices + ' names.');
      const names = c.map((n, k) => {
        if (typeof n !== 'string' || !n || n.length > 40) fail(where + ' (' + q.id + '): choices[' + k + '] must be a name of at most 40 characters.');
        return n;
      });
      const def = q.def == null ? 0 : q.def;
      if (!Number.isInteger(def) || def < 0 || def >= names.length) fail(where + ' (' + q.id + '): a choice\'s "def" is the index of one of its choices.');
      Object.assign(spec, { min: 0, max: names.length - 1, def, choices: names, fmt: (v) => names[Math.max(0, Math.min(names.length - 1, Math.round(v)))] });
      return spec;
    }
    for (const k of ['min', 'max', 'def']) if (!isNum(q[k])) fail(where + ' (' + q.id + '): "' + k + '" must be a number.');
    if (!(q.min < q.max)) fail(where + ' (' + q.id + '): "min" must be below "max".');
    if (q.def < q.min || q.def > q.max) fail(where + ' (' + q.id + '): "def" must be between min and max.');
    Object.assign(spec, { min: q.min, max: q.max, def: q.def });
    if (q.curve != null) {
      if (!isNum(q.curve) || q.curve < 1 || q.curve > 8) fail(where + ' (' + q.id + '): "curve" must be a number from 1 to 8.');
      const anchor = q.anchor == null ? q.min : q.anchor;
      if (!isNum(anchor) || anchor < q.min || anchor > q.max) fail(where + ' (' + q.id + '): "anchor" must be between min and max.');
      if (q.curve > 1) { spec.curve = q.curve; spec.anchor = anchor; }
    } else if (q.anchor != null) fail(where + ' (' + q.id + '): "anchor" only goes with "curve".');
    if (q.integer != null && typeof q.integer !== 'boolean') fail(where + ' (' + q.id + '): "integer" is true or false.');
    if (q.integer) spec.integer = true;
    const unit = q.unit == null ? (spec.integer ? '{int}' : '{v}') : q.unit;
    if (typeof unit !== 'string' || unit.length > 32) fail(where + ' (' + q.id + '): "unit" must be a format string of at most 32 characters, such as "{v:2} px".');
    spec.unit = unit;
    spec.fmt = unitFormat(unit);
    return spec;
  }

  // GLSL is one text, or a list of lines (easier to read and diff in JSON).
  function checkGlsl(g, where) {
    if (Array.isArray(g) && g.length <= 2000 && g.every((l) => typeof l === 'string')) g = g.join('\n');
    if (typeof g !== 'string' || !g.trim()) fail(where + ' must be GLSL source: a text, or a list of lines.');
    if (g.length > LIMIT.glsl) fail(where + ' is longer than ' + LIMIT.glsl + ' characters.');
    if (/^\s*#\s*(version|extension|line|pragma)\b/m.test(g)) fail(where + ': #version, #extension, #line and #pragma are set by the page; leave them out.');
    if (/\bvoid\s+main\s*\(/.test(g)) fail(where + ': leave out main(); the page writes it and calls your function.');
    if (/[^\x09\x0a\x0d\x20-\x7e]/.test(g.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, ''))) fail(where + ': only plain ASCII outside comments.');
    return g;
  }

  // The checked plugin from a manifest (an object), or throws.
  function check(m) {
    if (!m || typeof m !== 'object' || Array.isArray(m)) fail('A plugin file holds one JSON object.');
    onlyFields(m, TOP, 'The plugin');
    if (m.format !== FORMAT) fail('"format" must be ' + FORMAT + ' (this page reads plugin format ' + FORMAT + ').');
    if (typeof m.id !== 'string' || !ID.test(m.id)) fail('"id" must be lowercase letters, digits and _, start with a letter, not end with a digit, at most 32 long.');
    const name = text(m, 'name', true);
    if (!name) fail('"name" is empty.');
    const version = text(m, 'version', true);
    const ver = VERSION.exec(version);
    if (!ver) fail('"version" must look like 1.0.0.');
    if (!KINDS.includes(m.kind)) fail('"kind" must be one of ' + KINDS.join(', ') + '.');
    const kind = m.kind;
    const pl = {
      id: m.id, name, version, major: +ver[1], ref: m.id + '@' + +ver[1], kind,
      author: text(m, 'author'), about: text(m, 'about'), license: text(m, 'license'), url: text(m, 'url'),
      params: [], main: [], feedback: false, pattern: false, glsl: [], length: 16,
    };
    if (m.params != null) {
      if (!Array.isArray(m.params) || m.params.length > LIMIT.params) fail('"params" must be a list of at most ' + LIMIT.params + '.');
      const seen = new Set();
      m.params.forEach((q, i) => {
        const s = checkParam(q, i, kind);
        if (seen.has(s.id)) fail('Two params have the id "' + s.id + '".');
        if (s.id === 'on' || s.id === 'pat') fail('"' + s.id + '" is kept for the card\'s own switch and pattern.');
        seen.add(s.id);
        pl.params.push(s);
      });
    }
    if (m.main != null) {
      if (!Array.isArray(m.main) || m.main.length > LIMIT.main) fail('"main" must list at most ' + LIMIT.main + ' param ids.');
      for (const id of m.main) if (!pl.params.some((s) => s.id === id)) fail('"main" names "' + id + '", which is not one of the params.');
      pl.main = m.main.slice();
    } else pl.main = pl.params.slice(0, 3).map((s) => s.id);
    for (const k of ['feedback', 'pattern']) {
      if (m[k] == null) continue;
      if (typeof m[k] !== 'boolean') fail('"' + k + '" is true or false.');
      pl[k] = m[k];
    }
    if (pl.feedback && kind !== 'effect' && kind !== 'generator') fail('"feedback" is for effects and generators.');
    if (pl.pattern && kind !== 'effect') fail('"pattern" is for effects (a frame always has its object\'s pattern).');
    if (m.length != null) {
      if (kind !== 'generator') fail('"length" is for generators.');
      if (!isNum(m.length) || m.length < 1 || m.length > 600) fail('"length" is seconds, 1 to 600.');
      pl.length = m.length;
    }
    if ((m.glsl == null) === (m.passes == null)) fail('Give the shader as "glsl" (one pass) or "passes" (a list), not both.');
    if (m.passes != null) {
      if (kind === 'blend' || kind === 'frame') fail('"passes" is for effects and generators; a ' + kind + ' is one function in "glsl".');
      if (!Array.isArray(m.passes) || !m.passes.length || m.passes.length > LIMIT.passes) fail('"passes" must be a list of 1 to ' + LIMIT.passes + ' shaders (each a text or a list of lines).');
      pl.glsl = m.passes.map((g, i) => checkGlsl(g, 'passes[' + i + ']'));
    } else pl.glsl = [checkGlsl(m.glsl, '"glsl"')];
    const [re, sig] = ENTRY[kind];
    pl.glsl.forEach((g, i) => { if (!re.test(g)) fail((pl.glsl.length > 1 ? 'passes[' + i + ']' : '"glsl"') + ' must define ' + sig + '.'); });
    return pl;
  }

  // The checked plugin from a file's text, or throws.
  function parse(textIn) {
    if (typeof textIn !== 'string') fail('A plugin is a text file.');
    if (textIn.length > LIMIT.file) fail('That file is larger than ' + Math.round(LIMIT.file / 1024) + ' KB: too big for a plugin.');
    let m;
    try { m = JSON.parse(textIn); } catch (e) { fail('That file is not JSON: ' + e.message); }
    const pl = check(m);
    pl.text = textIn;
    return pl;
  }

  // ---- compile errors -------------------------------------------------------------

  // The compiler's log as "line N: what" with the author's line under it.
  function explain(pl, e) {
    const pass = e.pass || 0;
    const src = pl.glsl[pass] || '';
    const lines = src.split('\n');
    const m = /ERROR:\s*\d+:(\d+):\s*(.*)/.exec(e.log || e.message || '');
    const where = pl.glsl.length > 1 ? 'pass ' + (pass + 1) + ', ' : '';
    if (!m) return 'GLSL error (' + where.replace(/, $/, '') + '): ' + String(e.log || e.message).trim().slice(0, 300);
    const n = +m[1];
    const what = m[2].trim();
    if (n >= 1 && n <= lines.length) {
      const err = new Error('GLSL error, ' + where + 'line ' + n + ': ' + what + '\n  ' + n + ' | ' + lines[n - 1].trim().slice(0, 120));
      err.line = n;
      return err.message;
    }
    return 'GLSL error, ' + where + 'after your code: ' + what + ' (does it define ' + ENTRY[pl.kind][1] + '?)';
  }
  function lineOf(msg) { const m = /line (\d+):/.exec(msg); return m ? +m[1] : null; }

  // Compile pl in fx; throws an Error with the explained message.
  function compile(pl) {
    if (!fx) return;
    try {
      fx.plugin({ id: pl.id, kind: pl.kind, glsl: pl.glsl, params: pl.params, feedback: pl.feedback });
    } catch (e) {
      const err = new Error(explain(pl, e));
      err.line = lineOf(err.message);
      throw err;
    }
  }

  // ---- installing -----------------------------------------------------------------

  // Page-wide params (a blend's or a frame's): 'plug.<id>.<param>'.
  const globalId = (pl, s) => 'plug.' + pl.id + '.' + s.id;
  function defineGlobals(pl, old) {
    const keepVals = {};
    if (old && (old.kind === 'blend' || old.kind === 'frame')) {
      for (const s of old.params) { const id = globalId(old, s); if (P.specs[id]) keepVals[id] = P.values[id]; P.undefine(id); }
    }
    if (pl.kind !== 'blend' && pl.kind !== 'frame') return;
    for (const s of pl.params) {
      const id = globalId(pl, s);
      P.define(Object.assign({}, s, { id, label: pl.name + ' ' + s.label }));
      if (id in keepVals) P.apply(id, keepVals[id]);
    }
  }

  function effectSpec(pl) {
    return { name: pl.name, params: pl.params, main: pl.main, about: pl.about || pl.name + ' (plugin by ' + (pl.author || 'someone') + ')',
      pattern: pl.pattern, plugin: pl.ref, pluginId: pl.id };
  }

  function emit(what) { for (const fn of listeners) { try { fn(what); } catch (e) { console.error(e); } } }

  function save() {
    const out = [];
    for (const pl of registry.values()) if (!pl.builtin) out.push(pl.text);
    try { localStorage.setItem(LS, JSON.stringify(out)); } catch (e) { /* private window or full */ }
  }

  // Put a checked plugin to work (replacing one with the same id).
  function install(pl, opts) {
    const old = registry.get(pl.id) || null;
    pl.builtin = !!(opts && opts.builtin);
    if (old && old.builtin && !pl.builtin) fail('"' + pl.id + '" is a built-in plugin\'s id; give yours another.');
    if (!pl.builtin && FX.BUILTIN.includes(pl.id)) fail('"' + pl.id + '" is a built-in effect\'s name; give your plugin another id.');
    if (old && old.kind !== pl.kind) fail('A ' + old.kind + ' plugin "' + pl.id + '" is loaded already; remove it before loading a ' + pl.kind + ' with that id.');
    if (!old && !pl.builtin && Array.from(registry.values()).filter((x) => !x.builtin).length >= LIMIT.stored) fail('At most ' + LIMIT.stored + ' plugins can be loaded.');
    pl.error = '';
    if (fx) compile(pl); // a GLSL error stops it here, and an older version stays
    registry.set(pl.id, pl);
    if (pl.kind === 'effect') FX.registerType(pl.id, effectSpec(pl));
    defineGlobals(pl, old);
    if (!pl.builtin && !(opts && opts.quiet)) save();
    emit(old ? { replaced: pl, old } : { added: pl });
    return pl;
  }

  function load(textIn, opts) {
    return install(parse(textIn), opts);
  }

  function remove(id) {
    const pl = registry.get(id);
    if (!pl || pl.builtin) return false;
    registry.delete(id);
    if (pl.kind === 'effect') FX.unregisterType(id);
    defineGlobals({ kind: 'none', params: [] }, pl);
    if (fx) fx.unplugin(id);
    save();
    emit({ removed: pl });
    return true;
  }

  // Load every plugin again: the built-in bundle and the remembered ones (the
  // palette's "Reload plugins"). Settings stay.
  function reload() {
    const errors = [];
    for (const pl of Array.from(registry.values())) {
      try { install(parse(pl.text), { builtin: pl.builtin, quiet: true }); } catch (e) { pl.error = e.message; errors.push(pl.id + ': ' + e.message); }
    }
    emit({});
    return errors;
  }

  // At page load: the bundled built-ins, then what was loaded before. A plugin
  // that cannot be read any more is left out (and said so in Setup's list).
  const restoreErrors = [];
  function restore() {
    for (const t of MV.pluginBundle || []) {
      try { install(parse(t), { builtin: true, quiet: true }); } catch (e) { restoreErrors.push('built-in: ' + e.message); }
    }
    bundled = true;
    let saved = [];
    try { saved = JSON.parse(localStorage.getItem(LS)) || []; } catch (e) { /* start fresh */ }
    for (const t of Array.isArray(saved) ? saved.slice(0, LIMIT.stored) : []) {
      try { install(parse(t), { quiet: true }); } catch (e) { restoreErrors.push(e.message); }
    }
  }

  // main.js hands over the render graph: every plugin compiles now. One that
  // does not keeps its place (its cards and settings) and shows its error.
  function attach(f) {
    fx = f;
    for (const pl of registry.values()) {
      try { compile(pl); } catch (e) { pl.error = e.message; console.warn('Plugin ' + pl.id + ': ' + e.message); }
    }
  }

  // ---- generators on pads -----------------------------------------------------------
  //
  // A generator plays on a pad like a clip: a stand-in for a <video> (a canvas,
  // so the pad thumbnails and the preview can draw it) with the player's clock:
  // currentTime, duration (the plugin's "length"), play / pause, loop and
  // playbackRate. fx.js sees v.mvGen and draws the plugin instead of uploading.

  function genPlayer(entry) {
    const c = document.createElement('canvas');
    c.width = 160;
    c.height = 90;
    if (entry.swatch) c.getContext('2d').drawImage(entry.swatch, 0, 0);
    let t = 0;
    let at = 0;
    let rate = 1;
    let paused = true;
    let loop = false;
    const now = () => performance.now() / 1000;
    const d = () => entry.dur;
    const cur = () => {
      if (paused) return t;
      let x = t + (now() - at) * rate;
      if (x >= d()) x = loop ? x % d() : d();
      if (x < 0) x = loop ? d() + (x % d()) : 0;
      return x;
    };
    const rebase = () => { t = cur(); at = now(); };
    const ro = (v) => ({ get: () => v });
    Object.defineProperties(c, {
      mvGen: ro(entry.gen),
      currentTime: { get: cur, set(v) { t = Math.max(0, Math.min(d(), +v || 0)); at = now(); } },
      duration: { get: d },
      paused: { get: () => paused },
      ended: { get: () => !loop && cur() >= d() - 1e-3 },
      readyState: ro(4),
      videoWidth: ro(c.width),
      videoHeight: ro(c.height),
      seeking: ro(false),
      playbackRate: { get: () => rate, set(v) { rebase(); rate = +v || 1; } },
      loop: { get: () => loop, set(v) { rebase(); loop = !!v; } },
      muted: { value: true, writable: true },
      playsInline: { value: true, writable: true },
      preload: { value: 'auto', writable: true },
      play: { value() { if (paused) { t = cur() >= d() - 1e-3 && !loop ? t : cur(); at = now(); paused = false; } return Promise.resolve(); } },
      pause: { value() { if (!paused) { t = cur(); paused = true; } } },
      load: { value() {} },
    });
    return c;
  }

  // A small picture of a generator for its pads, the preview and the
  // arrangement's chips: one frame at 1 s with its default settings.
  function swatch(pl) {
    const c = document.createElement('canvas');
    c.width = 160;
    c.height = 90;
    const g = c.getContext('2d');
    g.fillStyle = '#223';
    g.fillRect(0, 0, c.width, c.height);
    let px = null;
    if (fx) {
      try {
        const p = {};
        for (const s of pl.params) p[s.id] = s.def;
        px = fx.genPicture(pl.id, p, 1, c.width, c.height);
      } catch (e) { px = null; }
    }
    if (px) g.putImageData(new ImageData(new Uint8ClampedArray(px.buffer), c.width, c.height), 0, 0);
    else { g.fillStyle = '#99a'; g.font = '14px sans-serif'; g.fillText(pl.name, 8, 50); }
    return c;
  }

  restore();

  MV.plugins = {
    FORMAT,
    LIMIT,
    KINDS,
    parse,
    check,
    unitFormat,
    load,
    remove,
    reload,
    attach,
    genPlayer,
    swatch,
    globalId,
    get restoreErrors() { return restoreErrors.slice(); },
    get bundled() { return bundled; },
    list(kind) { return Array.from(registry.values()).filter((p) => !kind || p.kind === kind); },
    get(id) { return registry.get(id) || null; },
    // 'id@major' for a loaded plugin id, or null.
    ref(id) { const p = registry.get(id); return p ? p.ref : null; },
    // The page-wide settings of a blend or frame plugin: { param: value }.
    values(id) {
      const pl = registry.get(id);
      if (!pl) return null;
      const out = {};
      for (const s of pl.params) out[s.id] = P.values[globalId(pl, s)];
      return out;
    },
    onChange(fn) { listeners.push(fn); },
    // Load files (dropped, or from Load…): resolves to [{ name, plugin } | { name, error }].
    async loadFiles(files) {
      const out = [];
      for (const f of files) {
        try {
          if (f.size > LIMIT.file * 4) fail('That file is too big for a plugin.');
          out.push({ name: f.name, plugin: load(await f.text()) });
        } catch (e) { out.push({ name: f.name, error: e.message }); }
      }
      return out;
    },
    isPluginFile(f) { return /\.mvplug(\.json)?$/i.test(f.name) || (/\.json$/i.test(f.name) && /mvplug/i.test(f.type || '')); },
  };
})();
