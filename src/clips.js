// Clip pads as slots, laid out like Ableton Live's Session view: a grid of pads,
// four across, with a scene button at the end of each row. Every pad that holds a
// clip owns exactly one object in the 3D scene (docs/SCENE.md): pressing a hidden
// slot shows its object, playing from its region's start; pressing a showing one
// hides it; Shift-press starts it over without hiding.
//
//   pads      the grid. Each pad holds a clip (by file name), a region (in..out), a
//             mode (loop, ping-pong, one-shot, gate), a follow action, what a one-shot does at
//             its end (hide, or hold its last frame) and its object's id. Saved.
//   objects   one per pad with a clip, by a stable id 'o<k>' (allocated once from a
//             counter saved with the pads, opt 'objs.next', and stored on the pad as
//             p.obj, so it travels with the pad's contents on Sort A–Z). Each has its
//             own video player, its sliders (params 'o<k>.x', '.y', '.z', '.rx',
//             '.ry', '.rz', '.scale', '.opacity', '.fade', '.bright', '.contrast',
//             '.sat', '.hue', '.speed', '.frame.on', '.frame.style', '.frame.width',
//             '.frame.px', '.frame.hue', '.frame.light', '.frame.shadow'), its blend
//             (opt 'o<k>.blend'), its frame pattern (opt 'o<k>.frame.pat') and its own
//             effect chain (target 'o<k>' in effects.js). fx.js draws them.
//   pad card  the inspector card for the selected pad (main.js puts it at the top of
//             the Object tab).
//   scenes    each row of the grid is a scene: its ▶ shows every slot in the row and
//             hides the slots showing from other rows (Shift-▶ adds the row without
//             hiding), its number cues it in the preview, and Go launches what is cued.
//
// Every video file that has been loaded stays in a pool, keyed by file name, so the
// arrangement (arrange.js) can play any of them. An object is either played by hand
// (its pad), or told what to show by the arrangement through o.follow.
//
// Performing:
//   fade        each object's Fade ('o<k>.fade', 0 to 4 s): showing and hiding ramp
//               its opacity over that time; a new clip on a showing slot (Load…)
//               crossfades inside the object (fx.js) over the same time.
//   follow      a pad can do something after it has played its region N times (a
//               ping-pong pad: N times there and back; a one-shot: when it reaches
//               its out point): show the next, previous, a
//               random or the first pad (and hide this one), or launch the next scene.
//   autopilot   opt 'scene.auto': Next by itself every N bars or seconds.
//   quantise    pads, scenes, Go, Next and follow actions go through MV.tempo.queue,
//               which fires them on the next beat or bar when launch quantise is on.
//   render cap  at most CAP objects show at once; showing one more hides the one
//               shown longest ago, with a note in the pane's head.
//   ping-pong   a ping-pong pad plays its region forward, then backward, then
//               forward… The forward half plays the video (fx.js keeps each new
//               frame in its ping-pong cache); the backward half is drawn from that
//               cache, timed by the clip's speed on MV.tempo.now(). Once one whole
//               forward pass is cached, the forward half plays from the cache too
//               (no seek back to In at the turn). A region too long for the cache
//               seeks backwards instead (choppy; the pad card says so). o.pp holds
//               the state: u, the phase 0..2L (L the region's length; past L it is
//               going back), and whether the cache is full.
(function () {
  const MV = window.MV;
  const P = MV.params;

  const COLS = 4;
  const MIN_ROWS = 4;
  const CAP = 12;
  const BASE_NOTE = 36; // pad 1's note on most pad controllers (the MPC, a keyboard's C1)
  // Push in User mode sends notes 36 to 99 from its bottom-left pad, left to right,
  // then up a row. The grid sits on Push as it would in Live's Session view: the
  // first row of the page shown on Push's top row, the four columns on its left
  // four pads (the right four are free for now). The scene buttons right of the
  // pads send CC 43 (top) down to CC 36. Per the Push 2 MIDI spec; not yet checked
  // on hardware.
  // A page is PUSH_ROWS rows (32 pads), Push's height. ▲ / ▼ in the pane head
  // (clips.pageUp / clips.pageDown, PageUp / PageDown) turn it: the session
  // scrolls to the page's first row and Push plays that page. Saved as 'ui.padPage'.
  const PUSH_NOTE = 36;
  const PUSH_SCENE_CC = 43;
  const PUSH_ROWS = 8;
  const isPush = (device) => !!device && /push/i.test(device);
  // Blend modes, after DaVinci Resolve's composite modes. The index is what is
  // saved (opt 'o<k>.blend') and what fx.js's blend() switches on, so 0..6 keep
  // their old meaning and new modes are only ever appended. The menus show them
  // grouped as Resolve does (BLEND_GROUPS). Matte modes and Chroma key: fx.js.
  const BLENDS = ['Normal', 'Add', 'Screen', 'Multiply', 'Difference', 'Lighten', 'Darken',
    'Lighter Color', 'Color Dodge', 'Linear Dodge', 'Darker Color', 'Color Burn', 'Linear Burn',
    'Overlay', 'Soft Light', 'Hard Light', 'Vivid Light', 'Linear Light', 'Pin Light', 'Hard Mix',
    'Exclusion', 'Subtract', 'Divide', 'Hue', 'Saturation', 'Color', 'Luminosity',
    'Foreground', 'Alpha', 'Inverted Alpha', 'Lum', 'Inverted Lum', 'Chroma key'];
  const B = (n) => BLENDS.indexOf(n);
  const BLEND_GROUPS = [
    { label: null, ids: ['Normal'] },
    { label: 'Lighten', ids: ['Add', 'Lighten', 'Lighter Color', 'Screen', 'Color Dodge', 'Linear Dodge'] },
    { label: 'Darken', ids: ['Darken', 'Darker Color', 'Multiply', 'Color Burn', 'Linear Burn'] },
    { label: 'Contrast', ids: ['Overlay', 'Soft Light', 'Hard Light', 'Vivid Light', 'Linear Light', 'Pin Light', 'Hard Mix'] },
    { label: 'Difference', ids: ['Difference', 'Exclusion', 'Subtract', 'Divide'] },
    { label: 'Colour', ids: ['Hue', 'Saturation', 'Color', 'Luminosity'] },
    { label: 'Matte', ids: ['Foreground', 'Alpha', 'Inverted Alpha', 'Lum', 'Inverted Lum'] },
    { label: 'Key', ids: ['Chroma key'] },
  ].map((g) => ({ label: g.label, ids: g.ids.map(B) }));
  const CHROMA = B('Chroma key');
  // Fill a <select> with the blend modes, grouped (the Layers list and the Object
  // tab), and blend plugins (plugins.js) last under "Plugins", their option value
  // 'plugin:<id>', as saved. Every menu filled here is filled again when plugins
  // come or go (refillBlends), keeping its choice.
  const blendMenus = new Set();
  function fillBlends(sel) {
    const was = sel.value;
    sel.textContent = '';
    for (const g of BLEND_GROUPS) {
      const box = g.label ? document.createElement('optgroup') : sel;
      if (g.label) { box.label = g.label; sel.append(box); }
      for (const k of g.ids) box.append(new Option(BLENDS[k], k));
    }
    const plugs = MV.plugins ? MV.plugins.list('blend') : [];
    if (plugs.length) {
      const box = document.createElement('optgroup');
      box.label = 'Plugins';
      for (const pl of plugs) box.append(new Option(pl.name, 'plugin:' + pl.id));
      sel.append(box);
    }
    if (blendMenus.size > 200) for (const m of Array.from(blendMenus)) if (!m.isConnected) blendMenus.delete(m);
    blendMenus.add(sel);
    if (was) setBlendMenu(sel, was);
  }
  function refillBlends() {
    for (const sel of Array.from(blendMenus)) { if (!sel.isConnected) blendMenus.delete(sel); else fillBlends(sel); }
  }
  // Show a saved blend in a menu. A plugin blend that is not loaded gets an entry
  // of its own ("… (not loaded)"), so the menu says what the layer is set to.
  function setBlendMenu(sel, v) {
    v = String(v);
    if (sel.value === v) return;
    if (/^plugin:/.test(v) && !Array.from(sel.options).some((o) => o.value === v)) {
      sel.append(new Option(v.slice(7) + ' (not loaded)', v));
    }
    sel.value = v;
  }
  // A blend menu's value as it is saved: a mode's index, or 'plugin:<id>'.
  function readBlend(v) { return /^plugin:/.test(String(v)) ? String(v) : parseInt(v, 10) || 0; }
  const MODES = [
    { id: 'loop', label: 'Loop', title: 'Press shows the object and loops the region; press again hides it' },
    { id: 'pingpong', label: 'Ping-pong', title: 'Press shows the object and plays the region forward, then backward, then forward…; press again hides it. Follow actions count one there-and-back as one loop' },
    { id: 'oneshot', label: 'One-shot', title: 'Press shows the object and plays the region once; then it hides (or holds its last frame: End)' },
    { id: 'gate', label: 'Gate', title: 'The object shows (looping) only while the pad or key is held down' },
  ];
  const ENDS = [
    { id: 'hide', label: 'hide' },
    { id: 'hold', label: 'hold last frame' },
  ];
  const FOLLOWS = [
    { id: 'none', label: 'Nothing' },
    { id: 'next', label: 'Next pad' },
    { id: 'prev', label: 'Previous pad' },
    { id: 'random', label: 'Random pad' },
    { id: 'first', label: 'First pad' },
    { id: 'scene', label: 'Next scene' },
  ];
  const FRAME_STYLES = ['Solid', 'Bevel', 'Dither edge', 'Glow edge', 'Double'];
  const MAX_LOOPS = 64;
  const MIN_LOOP = 0.1; // seconds
  const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
  // The preview draws with a 2D canvas: the nearest canvas mode to each blend (same order as BLENDS).
  // A matte layer (Alpha .. Inverted Lum) draws nothing there (null); Foreground and
  // Chroma key draw as normal; modes the canvas lacks take the nearest it has.
  const OPS = ['source-over', 'lighter', 'screen', 'multiply', 'difference', 'lighten', 'darken',
    'lighten', 'color-dodge', 'lighter', 'darken', 'color-burn', 'multiply',
    'overlay', 'soft-light', 'hard-light', 'hard-light', 'hard-light', 'hard-light', 'hard-light',
    'exclusion', 'difference', 'color-dodge', 'hue', 'saturation', 'color', 'luminosity',
    'source-over', null, null, null, null, 'source-over'];
  const PW = 320;
  const PH = 180;

  // file name -> { name, url, error, dur, videos: { object id: its player } }
  const pool = new Map();
  const objects = new Map(); // object id -> object (see makeObject)
  const blank = document.createElement('video');
  let pads = [];        // per pad: null (empty) or { clip, in, out, mode, after, loops, end, obj }
  let padUi = [];       // per pad: { root, name, bar, thumb, strip (its flipbook), ... }
  let selPad = 0;
  let selObj = null;    // the object selected (outlined on the picture), or null
  let sceneUi = [];     // per row: { root, go, name }
  let cued = null;      // the row the preview shows and Go launches
  let launched = null;  // the row launched last (Next goes on from here)
  let litNow = new Map(); // pad index -> progress, for the pads whose object shows right now
  let queuedNow = { pads: new Set(), scenes: new Set() }; // waiting for a launch boundary
  let showSeq = 0;      // counts shows, for the render cap (oldest first)
  const preview = { players: [] };
  let showing = true;   // is the Clips pane open (thumbnails only play while it is)
  let grid = null;
  let fx = null;
  let running = () => true;
  let noteEl = null;
  let noteUntil = 0;
  let page = 0;         // the page shown (rows page*PUSH_ROWS on), see PUSH_ROWS
  let pageEl = null;    // the pane head's readout ("Pads 1–32")
  const card = {};

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function stamp(t) {
    if (!isFinite(t) || t < 0) t = 0;
    const m = Math.floor(t / 60);
    const s = t - m * 60;
    return m + ':' + (s < 10 ? '0' : '') + s.toFixed(1);
  }

  function noteName(n) { return NOTE_NAMES[n % 12] + (Math.floor(n / 12) - 2); }

  // A message in the Clips pane's head for a few seconds.
  function say(text) {
    if (!noteEl) return;
    noteEl.textContent = text;
    noteEl.title = text;
    noteUntil = performance.now() + 5000;
  }

  function dur(o) {
    const d = o.video.duration;
    return o.clip && isFinite(d) && d > 0 ? d : 0;
  }

  function outPoint(o) { return o.out == null ? dur(o) : o.out; }

  // ---- the pool -------------------------------------------------------------

  // A region kept from an earlier clip (a pad given another file) fitted to this
  // clip's length once it is known: an out point past the end becomes the whole
  // tail; an in point at or past the end gives the whole clip.
  function fitRegions(entry) {
    const d = entry && !entry.error ? entry.dur : 0;
    if (!(d > 0)) return false;
    let changed = false;
    for (const p of pads) {
      if (!p || p.clip !== entry.name) continue;
      if (p.in >= d - MIN_LOOP) { p.in = 0; p.out = null; changed = true; }
      else if (p.out != null && p.out > d - 0.02) { p.out = null; changed = true; }
    }
    if (changed) {
      savePads();
      for (const o of objects.values()) {
        const p = pads[padIndexOf(o.id)];
        if (p && o.clip === entry && !o.follow) { o.in = p.in; o.out = p.out; }
      }
    }
    return changed;
  }

  // Every player of a pool clip (object, thumbnail, preview) reports its length
  // and errors back to the entry.
  function watch(entry, v) {
    v.muted = true;
    v.playsInline = true;
    v.preload = 'auto';
    v.addEventListener('loadedmetadata', () => {
      if (isFinite(v.duration) && v.duration > 0) { entry.dur = v.duration; fitRegions(entry); }
      MV.clips.repaint();
    });
    v.addEventListener('error', () => {
      if (v.src !== entry.url) return; // an old file being let go
      entry.error = 'cannot play ' + entry.name;
      MV.clips.repaint();
    });
    v.src = entry.url;
    v._url = entry.url;
    return v;
  }

  // Each object gets its own player for a clip, so one clip can be on two pads at
  // different positions.
  function videoFor(entry, id) {
    if (!entry.videos[id]) entry.videos[id] = entry.gen ? MV.plugins.genPlayer(entry) : watch(entry, document.createElement('video'));
    return entry.videos[id];
  }

  // ---- generators (plugins.js) -----------------------------------------------
  //
  // A generator plugin is a clip in the pool, 'gen:<plugin id>', that any pad can
  // hold (the pad card's Generator menu, or MV.clips.addGenerator). Its object is
  // like a video's: region, Loop / One-shot / Gate, speed, follow actions, look,
  // frame, blend and effects all work, on the generator's own clock (its length is
  // the plugin's "length"). Ping-pong is not offered: a generator has no frames to
  // cache, so a ping-pong pad given one plays it as a loop. Its settings are the
  // object's: 'o<k>.gen.<param>', defined while the object holds it.
  const GEN = 'gen:';
  const genId = (name) => (typeof name === 'string' && name.startsWith(GEN) ? name.slice(GEN.length) : null);
  // What a pool name is called on a pad: a file's name, or a generator's.
  function clipLabel(name) {
    const id = genId(name);
    if (!id) return name;
    const pl = MV.plugins && MV.plugins.get(id);
    return '◇ ' + (pl && pl.kind === 'generator' ? pl.name : id);
  }
  function syncGenerators() {
    if (!MV.plugins) return;
    const live = new Set();
    for (const pl of MV.plugins.list('generator')) {
      const name = GEN + pl.id;
      live.add(name);
      let e = pool.get(name);
      if (!e) { e = { name, gen: pl.id, url: name, error: '', dur: pl.length, videos: {} }; pool.set(name, e); }
      e.error = pl.error ? pl.name + ': ' + pl.error.split('\n')[0] : '';
      if (e.dur !== pl.length) { e.dur = pl.length; fitRegions(e); }
      e.swatch = MV.plugins.swatch(pl);
      e.url = name + '#' + (e.rev = (e.rev || 0) + 1); // thumbnails and the preview notice the change
    }
    for (const e of pool.values()) {
      if (e.gen && !live.has(e.name)) e.error = 'the generator plugin ' + e.gen + ' is not loaded';
    }
    for (const o of objects.values()) syncGenParams(o);
    window.dispatchEvent(new Event('mv:pool'));
  }
  // An object's generator settings follow its clip: defined while it holds a
  // generator (the values kept by param id when the plugin is loaded again),
  // forgotten when it holds something else.
  function syncGenParams(o) {
    // The clip it holds, or (not yet shown since the page loaded) the one its pad has.
    const p = pads[padIndexOf(o.id)];
    const id = o.clip ? o.clip.gen : p ? genId(p.clip) : null;
    const pl = id && MV.plugins.get(id);
    const want = pl && pl.kind === 'generator' ? pl.params : [];
    const had = o.genParams || [];
    const keepV = {};
    for (const s of had) { const k = o.id + '.gen.' + s.id; if (P.specs[k]) keepV[s.id] = P.values[k]; }
    if (o.genOf === (pl || null) && had === want) return;
    for (const s of had) if (!want.some((x) => x.id === s.id)) P.undefine(o.id + '.gen.' + s.id);
    for (const s of want) {
      const k = o.id + '.gen.' + s.id;
      P.define(Object.assign({}, s, { id: k }));
      if (s.id in keepV) P.apply(k, keepV[s.id]);
    }
    o.genParams = want;
    o.genOf = pl || null;
    if (MV.clips.onGenParams) MV.clips.onGenParams(o.id);
  }
  // Put generator plugin id on pad i (the selected pad if i is null).
  function addGenerator(id, i) {
    const e = pool.get(GEN + id);
    if (!e || e.error) return false;
    if (i == null) i = selPad;
    if (i == null || i < 0) i = nextEmpty(0);
    const p = pads[i];
    if (p && p.mode === 'pingpong') p.mode = 'loop';
    place(i, e, { show: true });
    if (pads[i].mode === 'pingpong') pads[i].mode = 'loop';
    savePads();
    paintPads();
    selectPad(i);
    return true;
  }

  // A File plays from a blob URL; a media helper reference (helper.js refFile) from its own URL.
  const fileUrl = (file) => (file.ref ? file.url : URL.createObjectURL(file));
  function addToPool(file) {
    let entry = pool.get(file.name);
    if (entry) {
      // Same name loaded again: the new file replaces the old one everywhere.
      // Thumbnails and the preview notice the new url on their own.
      for (const v of Object.values(entry.videos)) if (v) { v.pause(); v.removeAttribute('src'); v.load(); }
      if (entry.url.startsWith('blob:')) URL.revokeObjectURL(entry.url);
      entry.url = fileUrl(file);
      entry.error = '';
      entry.dur = 0;
      entry.videos = {};
      for (const o of objects.values()) {
        if (o.clip === entry) { o.clip = null; setClip(o, entry); }
      }
    } else {
      entry = { name: file.name, url: fileUrl(file), error: '', dur: 0, videos: {} };
      pool.set(file.name, entry);
    }
    if (MV.store) MV.store.keepClip(file); // a copy for the next reload (store.js)
    return entry;
  }

  // Files back from the store after a reload (store.js): into the pool as a drop
  // would put them, nothing moves; the pads and objects naming them have them again.
  function restoreFiles(files) {
    for (const f of files) addToPool(f);
    paintPads();
    paintCard();
    window.dispatchEvent(new Event('mv:pool'));
  }

  // Put a pool clip (or nothing) on an object. The old clip keeps playing if a
  // crossfade is showing it.
  function setClip(o, entry) {
    if (o.clip === entry) return;
    if (o.clip && o.video !== o.fadeVideo) o.video.pause();
    o.clip = entry;
    o.video = entry ? videoFor(entry, o.id) : blank;
    fx.setVideo(o.id, entry ? o.video : null);
    syncGenParams(o);
  }

  // ---- objects --------------------------------------------------------------

  const pct = (v) => Math.round(v * 100) + '%';
  const deg = (v) => v.toFixed(1) + '°';
  const units = (v) => (v > 0 ? '+' : '') + v.toFixed(2);
  // The transform's sliders (the Transform card, the map, the picture's handles).
  const XFORM = ['x', 'y', 'z', 'rx', 'ry', 'rz', 'scale', 'opacity'];
  const LOOK = ['fade', 'bright', 'contrast', 'sat', 'hue', 'speed'];
  const FRAME = ['frame.on', 'frame.style', 'frame.width', 'frame.px', 'frame.hue', 'frame.light', 'frame.shadow'];
  // The chroma key's sliders (used while the blend is Chroma key): the key colour
  // as hue and saturation, Similarity, Softness and Spill removal.
  const KEY = ['key.hue', 'key.sat', 'key.sim', 'key.soft', 'key.spill'];

  // The colour key (colours.js) of a pad slot: the four colours, cycled by column.
  function slotKey(i) { return String(((i % COLS) + COLS) % COLS); }
  function padIndexOf(id) { return pads.findIndex((p) => p && p.obj === id); }
  function colourKeyOf(id) { const i = padIndexOf(id); return i < 0 ? 'mix' : slotKey(i); }

  // A colour key's hue (0..1), for an object's frame colour to start in its slot's colour.
  function keyHue(key) {
    const [r, g, b] = MV.colours.rgb(key).map((v) => v / 255);
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
    if (mx === mn) return 0;
    const d = mx - mn;
    let h = mx === r ? (g - b) / d + (g < b ? 6 : 0) : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
    return h / 6;
  }

  // The next object id from the saved counter.
  function allocId() {
    let n = P.opt('objs.next', 1);
    if (!Number.isInteger(n) || n < 1) n = 1;
    // Never hand out an id a pad already has (a counter lost with old saves).
    const used = new Set(pads.filter(Boolean).map((p) => p.obj));
    while (used.has('o' + n) || objects.has('o' + n)) n++;
    P.setOpt('objs.next', n + 1);
    return 'o' + n;
  }

  // An object's sliders, switches, chain and player. Saved values come back (params.js).
  function makeObject(id, padIndex) {
    if (objects.has(id)) return objects.get(id);
    const n = parseInt(id.slice(1), 10);
    const key = padIndex == null ? '0' : slotKey(padIndex);
    // Every object starts at z = 0: what covers what is the layer order (layers.js),
    // and switching 3D on with the default camera does not move it.
    const zDef = 0;
    const def = (s) => P.define(Object.assign({}, s, { id: id + '.' + s.id }));
    def({ id: 'x', label: 'X', min: -16, max: 16, def: 0, anchor: 0, curve: 2, fmt: units });
    def({ id: 'y', label: 'Y', min: -16, max: 16, def: 0, anchor: 0, curve: 2, fmt: units });
    def({ id: 'z', label: 'Z (depth)', min: -32, max: 16, def: zDef, anchor: 0, curve: 2.2, fmt: units });
    def({ id: 'rx', label: 'Rotate X', min: -180, max: 180, def: 0, anchor: 0, curve: 1.4, fmt: deg });
    def({ id: 'ry', label: 'Rotate Y', min: -180, max: 180, def: 0, anchor: 0, curve: 1.4, fmt: deg });
    def({ id: 'rz', label: 'Rotate Z', min: -180, max: 180, def: 0, anchor: 0, curve: 1.4, fmt: deg });
    def({ id: 'scale', label: 'Scale', min: 0.05, max: 8, def: 1, anchor: 1, curve: 2, fmt: (v) => '×' + v.toFixed(2) });
    def({ id: 'opacity', label: 'Opacity', min: 0, max: 1, def: 1, fmt: pct });
    def({ id: 'fade', label: 'Fade', min: 0, max: 4, def: 0, anchor: 0, curve: 2, fmt: (v) => (v < 0.005 ? 'cut' : v.toFixed(2) + ' s') });
    def({ id: 'bright', label: 'Brightness', min: 0, max: 2, def: 1, fmt: pct });
    def({ id: 'contrast', label: 'Contrast', min: 0, max: 2, def: 1, fmt: pct });
    def({ id: 'sat', label: 'Saturation', min: 0, max: 2, def: 1, fmt: pct });
    def({ id: 'hue', label: 'Hue', min: -0.5, max: 0.5, def: 0, fmt: (v) => Math.round(v * 360) + '°' });
    def({ id: 'speed', label: 'Speed', min: -2, max: 2, def: 0, fmt: (v) => '×' + Math.pow(2, v).toFixed(2) });
    def({ id: 'frame.on', label: 'Frame', min: 0, max: 1, def: 0, fmt: (v) => (v >= 0.5 ? 'on' : 'off') });
    def({ id: 'frame.style', label: 'Style', min: 0, max: FRAME_STYLES.length - 1, def: 1, fmt: (v) => FRAME_STYLES[Math.round(v)] });
    def({ id: 'frame.width', label: 'Width', min: 1, max: 16, def: 3, fmt: (v) => Math.round(v) + (Math.round(v) === 1 ? ' pixel' : ' pixels') });
    const cell = P.values['dither.cell'];
    def({ id: 'frame.px', label: 'Pixel size', min: 1, max: 16, def: cell ? Math.round(cell) : 4, fmt: (v) => Math.round(v) + ' px' });
    def({ id: 'frame.hue', label: 'Colour', min: 0, max: 1, def: Math.round(keyHue(key) * 1000) / 1000, fmt: (v) => Math.round(v * 360) + '°' });
    def({ id: 'frame.light', label: 'Lightness', min: 0, max: 1, def: 0.62, fmt: pct });
    def({ id: 'frame.shadow', label: 'Shadow', min: 0, max: 1, def: 0, fmt: pct });
    def({ id: 'key.hue', label: 'Key hue', min: 0, max: 1, def: 1 / 3, fmt: (v) => Math.round(v * 360) + '°' });
    def({ id: 'key.sat', label: 'Key saturation', min: 0, max: 1, def: 1, fmt: pct });
    def({ id: 'key.sim', label: 'Similarity', min: 0, max: 1, def: 0.4, fmt: pct });
    def({ id: 'key.soft', label: 'Softness', min: 0, max: 1, def: 0.1, fmt: pct });
    def({ id: 'key.spill', label: 'Spill removal', min: 0, max: 1, def: 0.5, fmt: pct });
    P.button(id + '.show', () => { const o = objects.get(id); if (o) toggleObj(o); });
    P.button(id + '.reset', () => resetTransform(id));
    MV.mesh.define(id); // its Shape settings (mesh.js)
    const o = {
      id, n, clip: null, video: blank, playing: false, in: 0, out: null, follow: null, blank: false, loops: 0,
      fadeVideo: null, fadeAt: 0, fadeLen: 0,
      shown: false, vis: { from: 0, to: 0, at: 0, len: 0 }, seq: 0, holding: false,
      state: { id, frame: { col: [1, 1, 1] } },
      get name() { return this.clip ? this.clip.name : ''; },
      get error() { return this.clip ? this.clip.error : ''; },
    };
    objects.set(id, o);
    MV.effects.addTarget(id);
    syncGenParams(o);
    if (MV.clips.onObjects) MV.clips.onObjects({ added: id });
    return o;
  }

  // A pad was cleared: its object's sliders, switches, chain and lanes go.
  function forgetObject(id) {
    const o = objects.get(id);
    if (!o) return;
    if (o.clip) o.video.pause();
    if (o.fadeVideo) o.fadeVideo.pause();
    for (const k of XFORM.concat(LOOK, FRAME, KEY)) P.undefine(id + '.' + k);
    for (const s of o.genParams || []) P.undefine(id + '.gen.' + s.id);
    P.unbutton(id + '.show');
    P.dropOpt(id + '.frame.plugin');
    P.unbutton(id + '.reset');
    P.dropOpt(id + '.blend');
    P.dropOpt(id + '.frame.pat');
    MV.mesh.forget(id);
    MV.effects.removeTarget(id);
    fx.drop(id);
    fx.forget(id + ':frame');
    objects.delete(id);
    if (selObj === id) selObj = null;
    if (MV.arr && MV.arr.forgetObject) MV.arr.forgetObject(id);
    if (MV.clips.onObjects) MV.clips.onObjects({ removed: id });
  }

  // Its transform back to the defaults (double-click on the picture).
  function resetTransform(id) {
    for (const k of XFORM) if (P.specs[id + '.' + k]) { P.reset(id + '.' + k); }
  }

  // ---- showing and hiding ---------------------------------------------------

  // How visible an object is now, 0..1: the show / hide ramp over its fade time.
  function visValue(o) {
    const r = o.vis;
    if (!(r.len > 0)) return r.to;
    const k = P.clamp((MV.tempo.now() - r.at) / (r.len * 1000), 0, 1);
    return r.from + (r.to - r.from) * k;
  }

  function setVis(o, on, cut) {
    const now = visValue(o);
    const len = cut ? 0 : P.values[o.id + '.fade'] || 0;
    o.vis = { from: now, to: on ? 1 : 0, at: MV.tempo.now(), len };
    if (on && !o.shown) { o.seq = ++showSeq; if (MV.layers) MV.layers.raise(o.id); } // a newly shown object goes on top
    o.shown = on;
  }

  // A person did something to this object's player; the arrangement records from here on.
  function touch(o) {
    if (MV.clips.onTouch) MV.clips.onTouch(o.id);
  }

  // Show pad p's object, playing from the start of its region. A showing one
  // starts over. A different clip on a showing object (the pad was given another
  // file) crossfades inside it.
  function showPad(i, opts) {
    const p = pads[i];
    const entry = padEntry(p);
    if (!entry || entry.error) return;
    const o = objectOf(p);
    if (!o) return;
    if (o.clip !== entry) {
      if (o.shown && o.clip) fadeFrom(o, entry);
      setClip(o, entry);
    }
    o.loops = 0;
    o.in = p.in;
    o.out = p.out;
    o.playing = true;
    o.holding = false;
    o.video.currentTime = p.in;
    if (o.pp) { o.pp.u = 0; o.pp.pos = p.in; o.pp.at = MV.tempo.now(); o.pp.fill = { from: p.in, prev: p.in }; } // from the start; a full cache stays
    if (!o.shown) setVis(o, true, opts && opts.cut);
    capShown(o);
    touch(o);
    if (MV.mod) MV.mod.trigger('pad', o.id); // LFOs set to restart on a pad
  }

  function hideObj(o, cut) {
    if (!o.shown) return;
    setVis(o, false, cut);
    o.holding = false;
    touch(o);
  }

  // At most CAP objects at once: showing one more hides the one shown longest ago.
  function capShown(keep) {
    const on = Array.from(objects.values()).filter((o) => o.shown);
    if (on.length <= CAP) return;
    on.sort((a, b) => a.seq - b.seq);
    const out = on.filter((o) => o !== keep).slice(0, on.length - CAP);
    for (const o of out) hideObj(o, true);
    say('At most ' + CAP + ' objects show at once: hid ' + out.map((o) => 'pad ' + (padIndexOf(o.id) + 1)).join(', ') + '.');
  }

  function toggleObj(o) {
    const i = padIndexOf(o.id);
    if (o.shown) hideObj(o);
    else if (i >= 0) showPad(i);
  }

  // ---- crossfades inside an object -------------------------------------------

  // How far the object's crossfade has gone, 0..1 (1: none going on).
  function fadeT(o) {
    if (!(o.fadeLen > 0)) return 1;
    return P.clamp((MV.tempo.now() - o.fadeAt) / (o.fadeLen * 1000), 0, 1);
  }

  // The object is about to show `entry` instead of what it shows now: with a fade
  // time set, the old picture fades out as the new one fades in. A different clip
  // goes on playing through the fade; a fade begun in the middle of another holds
  // its last picture.
  function fadeFrom(o, entry) {
    const len = P.values[o.id + '.fade'];
    if (!(len > 0)) { endFade(o); return; }
    const mid = fadeT(o) < 1;
    const keep = !mid && o.clip && entry !== o.clip ? o.video : null;
    const was = o.fadeVideo;
    if (was && was !== keep && was !== (entry ? videoFor(entry, o.id) : null)) was.pause();
    fx.beginFade(o.id, keep);
    o.fadeVideo = keep;
    o.fadeAt = MV.tempo.now();
    o.fadeLen = len;
  }

  function endFade(o) {
    const v = o.fadeVideo;
    if (v && v !== o.video) v.pause();
    o.fadeVideo = null;
    o.fadeLen = 0;
    fx.endFade(o.id);
  }

  function rate(o) { return Math.pow(2, P.values[o.id + '.speed']); }

  // ---- pads -----------------------------------------------------------------

  function padEntry(p) { return p ? pool.get(p.clip) || null : null; }
  function padDur(p) { const e = padEntry(p); return e && !e.error ? e.dur : 0; }
  function padOut(p) { return p.out == null ? padDur(p) : p.out; }
  function padOf(i) { return pads[i] || null; }
  function objectOf(p) { return p && p.obj ? objects.get(p.obj) || null : null; }
  function playable(p) { const e = padEntry(p); return !!e && !e.error && !!objectOf(p); }

  function savePads() {
    P.setOpt('pads', pads.map((p) => p && { clip: p.clip, in: p.in, out: p.out, mode: p.mode, after: p.after, loops: p.loops, end: p.end, obj: p.obj }));
    if (MV.store) MV.store.padsChanged(); // a file no longer used leaves the store, soon
  }

  // Is the object showing this pad's clip and region (played by hand or by the arrangement)?
  function shows(o, p) {
    if (!p || !o || o.blank || !o.clip || o.clip.name !== p.clip) return false;
    if (!(o.follow ? !o.follow.blank : o.shown)) return false;
    if (Math.abs(o.in - p.in) > 0.01) return false;
    return p.out == null ? o.out == null : o.out != null && Math.abs(o.out - p.out) < 0.01;
  }

  // The object this pad plays by hand right now, if it shows.
  function liveObject(p) {
    const o = objectOf(p);
    return o && o.shown && !o.follow && o.clip && o.clip.name === p.clip ? o : null;
  }

  // What a press does to a slot, decided as it fires (so a waiting press sees the
  // object as it is then). restart: Shift-press, starts it over without hiding.
  function act(i, restart) {
    const p = pads[i];
    const o = objectOf(p);
    if (!o || !playable(p)) return;
    if (restart || !o.shown) { showPad(i); return; }
    // A one-shot still playing starts over; one holding its last frame (or a loop) hides.
    if (p.mode === 'oneshot' && !o.holding) { showPad(i); return; }
    hideObj(o);
  }

  // A hand (or a controller, or a follow action) on a pad: with launch quantise on
  // it waits for the next beat or bar, one waiting press per object. Gate pads are
  // played live and never wait.
  function press(i, restart) {
    const p = pads[i];
    if (!playable(p)) return;
    if (p.mode === 'gate') { showPad(i); return; }
    MV.tempo.queue('obj.' + p.obj, () => act(i, restart), { pad: i });
  }

  // Let go of a pad: a gate pad hides its object.
  function release(i) {
    const p = pads[i];
    if (!p || p.mode !== 'gate') return;
    const o = liveObject(p);
    if (o) hideObj(o);
  }

  // The pad a follow action shows after pad i: among the pads with a clip that can
  // play, in reading order. Random picks one of the others if there are any.
  function followTarget(i, what) {
    const list = [];
    for (let k = 0; k < pads.length; k++) if (playable(pads[k])) list.push(k);
    if (!list.length) return null;
    if (what === 'first') return list[0];
    if (what === 'random') {
      const others = list.filter((k) => k !== i);
      const from = others.length ? others : list;
      return from[Math.floor(Math.random() * from.length)];
    }
    if (what === 'next') return list.find((k) => k > i) ?? list[0];
    if (what === 'prev') return list.slice().reverse().find((k) => k < i) ?? list[list.length - 1];
    return null;
  }

  // Pad p has played its region its number of times (or a one-shot reached its
  // end): show the pad it follows on with, and hide this one; or the next scene.
  // Returns true if it did something.
  function followAction(p) {
    const i = pads.indexOf(p);
    if (i < 0 || !p.after || p.after === 'none') return false;
    if (p.after === 'scene') { launchNext(); return true; }
    const j = followTarget(i, p.after);
    if (j == null) return false;
    const o = objectOf(p);
    MV.tempo.queue('obj.' + pads[j].obj, () => {
      showPad(j);
      if (j !== i && o) hideObj(o);
    }, { pad: j });
    return true;
  }

  // The object's pad went once round its region.
  function looped(o) {
    const p = pads[padIndexOf(o.id)];
    if (!p || !p.after || p.after === 'none') return;
    o.loops = (o.loops || 0) + 1;
    if (o.loops >= (p.loops || 1)) {
      o.loops = 0;
      followAction(p);
    }
  }

  // ---- scenes ---------------------------------------------------------------

  function rows() { return pads.length / COLS; }
  function rowHas(r) { return pads.slice(r * COLS, r * COLS + COLS).some(Boolean); }

  // Launch a row, as Live's scene launch does: every slot in it shows (from its
  // region's start; a gate pad keeps looping, as nothing holds it), and the slots
  // showing from other rows hide, unless add (Shift-▶) keeps them. It goes through
  // the same show and hide as a hand on the pads, so the arrangement records it.
  function launchScene(r, add) {
    if (r == null || r < 0 || r >= rows()) return;
    const mine = new Set();
    for (let c = 0; c < COLS; c++) {
      const i = r * COLS + c;
      if (playable(pads[i])) { showPad(i); mine.add(pads[i].obj); }
    }
    if (!add) for (const o of objects.values()) if (o.shown && !mine.has(o.id)) hideObj(o);
    launched = r;
    paintScenes();
    if (MV.mod) MV.mod.trigger('scene', r);
  }

  // The next row with anything on it after row `from`, going round to the top.
  function nextRow(from) {
    const n = rows();
    for (let k = 1; k <= n; k++) {
      const r = (((from + k) % n) + n) % n;
      if (rowHas(r)) return r;
    }
    return null;
  }

  function cue(r) {
    cued = r == null || r < 0 || r >= rows() ? null : r;
    paintScenes();
  }

  // The quantised ways in (the scene buttons, Go, Next, autopilot's fallback):
  // one scene waits at a time, and it takes the place of presses waiting on its slots.
  function queueScene(fn, r) {
    if (r != null) for (let c = 0; c < COLS; c++) { const p = pads[r * COLS + c]; if (p) MV.tempo.cancel('obj.' + p.obj); }
    MV.tempo.queue('scene', fn, { scene: r });
  }
  function launch(r, add) { queueScene(() => launchScene(r, add), r); }
  function launchGo() { queueScene(go, cued != null ? cued : nextRow(launched == null ? -1 : launched)); }
  function launchNext() { queueScene(next, nextRow(launched == null ? -1 : launched)); }

  // Go: launch the cued scene and cue the one after it (nothing cued: as Next).
  function go() {
    const r = cued != null ? cued : nextRow(launched == null ? -1 : launched);
    if (r == null) return;
    launchScene(r);
    cue(nextRow(r));
  }

  // Next: the scene after the one launched last.
  function next() {
    const r = nextRow(launched == null ? -1 : launched);
    if (r != null) launchScene(r);
  }

  // Stop all: every object hides.
  function stopAll() {
    MV.tempo.cancelAll(); // nothing waiting goes off after Stop all
    for (const o of objects.values()) hideObj(o);
    launched = null;
    paintScenes();
  }

  // The pad's region or mode changed: save it, and if it is showing, its object follows.
  function padChanged(p) {
    savePads();
    const o = liveObject(p);
    if (o) {
      o.in = p.in;
      o.out = p.out;
      touch(o);
    }
    paintPads();
    paintCard();
  }

  // Put a clip on pad i. Replacing a pad's clip keeps everything else about the
  // pad: its region (clamped to the new clip once its length is known, see
  // fitRegions), mode, follow action, end and object (so its place in the scene,
  // transform, frame, look, chain, blend and arrangement lanes stay, and the MIDI
  // note stays with the pad). What belongs to the old file goes by itself: the
  // thumbnails and the ping-pong cache are keyed by the file's url. A showing pad
  // crossfades to the new clip. A first clip shows straight away while nothing
  // else shows.
  function place(i, entry, opts) {
    const old = pads[i];
    const p = (pads[i] = old
      ? Object.assign({}, old, { clip: entry.name })
      : { clip: entry.name, in: 0, out: null, mode: 'loop', after: 'none', loops: 1, end: 'hide', obj: null });
    if (!p.obj) p.obj = allocId();
    fitRegions(entry);
    const o = makeObject(p.obj, i);
    if (o.shown || (opts && opts.show) || !anyShown()) showPad(i);
  }

  function anyShown() {
    for (const o of objects.values()) if (o.shown) return true;
    return false;
  }

  // The next empty pad at or after pad `from`. When there is none the grid grows
  // by a row, so a batch of clips always lands in order.
  function nextEmpty(from) {
    let i = pads.indexOf(null, from || 0);
    if (i < 0) {
      i = pads.length;
      growTo(pads.length + COLS);
    }
    return i;
  }

  function growTo(n) {
    n = Math.max(MIN_ROWS * COLS, Math.ceil(n / COLS) * COLS);
    const was = sceneUi.length;
    while (pads.length < n) pads.push(null);
    while (padUi.length < pads.length) padUi.push(buildPad(padUi.length));
    while (sceneUi.length < rows()) sceneUi.push(buildScene(sceneUi.length));
    if (sceneUi.length !== was) gridChanged();
  }

  // The grid changed size: learn dots on new rows show their mappings, and a
  // controller gets its pad lights again.
  function gridChanged() {
    if (MV.clips.onGrid) MV.clips.onGrid();
    if (MV.midi && MV.midi.refreshLights) MV.midi.refreshLights();
  }

  // Empty rows past the first four go away again, but never the rows of a page
  // past the first while it is shown (so it stays there to look at and to fill).
  function shrink() {
    const keep = pageRows() * COLS;
    while (pads.length > keep && pads.slice(-COLS).every((p) => !p) && selPad < pads.length - COLS) {
      pads.length -= COLS;
      for (const u of padUi.splice(-COLS)) u.root.remove();
      sceneUi.pop().root.remove();
      if (cued != null && cued >= rows()) cued = null;
      if (launched != null && launched >= rows()) launched = null;
      gridChanged();
    }
  }

  // Empty a pad: its object goes, with its settings, chain and lanes (Undo in
  // the arrangement brings the lanes back).
  function clearPad(i) {
    const p = pads[i];
    if (!p) return;
    pads[i] = null;
    forgetObject(p.obj);
    shrink();
    savePads();
    paintPads();
    paintCard();
  }

  function selectPad(i, quiet) {
    if (i == null || i < 0 || i >= pads.length) return;
    selPad = i;
    selObj = pads[i] ? pads[i].obj : null;
    P.setOpt('ui.pad', i);
    paintPads();
    paintCard();
    if (!quiet && MV.clips.onSelect) MV.clips.onSelect(i, selObj);
  }

  // Select an object (a click on it in the picture): its pad is selected too.
  function selectObject(id, quiet) {
    if (id == null) { selObj = null; paintPads(); if (!quiet && MV.clips.onSelect) MV.clips.onSelect(null, null); return; }
    const i = padIndexOf(id);
    if (i < 0) return;
    selectPad(i, quiet);
  }

  // Saved pads, checked over: anything odd in them is dropped rather than trusted.
  // Pads saved before objects existed (with a layer 'ch' and no 'obj') get objects.
  function readPads(list) {
    const ok = (v) => typeof v === 'number' && isFinite(v) && v >= 0;
    const seen = new Set();
    return (Array.isArray(list) ? list : []).map((p) => {
      if (!p || typeof p.clip !== 'string' || !p.clip) return null;
      const obj = typeof p.obj === 'string' && /^o\d+$/.test(p.obj) && !seen.has(p.obj) ? p.obj : null;
      if (obj) seen.add(obj);
      return {
        clip: p.clip,
        in: ok(p.in) ? p.in : 0,
        out: ok(p.out) && p.out > (ok(p.in) ? p.in : 0) ? p.out : null,
        mode: MODES.some((m) => m.id === p.mode) ? p.mode : 'loop',
        after: FOLLOWS.some((f) => f.id === p.after) ? p.after : 'none',
        loops: Number.isInteger(p.loops) && p.loops >= 1 && p.loops <= MAX_LOOPS ? p.loops : 1,
        end: ENDS.some((e) => e.id === p.end) ? p.end : 'hide',
        obj,
      };
    });
  }

  function restorePads(list) {
    for (const u of padUi) u.root.remove();
    for (const u of sceneUi) u.root.remove();
    padUi = [];
    sceneUi = [];
    cued = null;
    launched = null;
    pads = readPads(list);
    // Pads without an object (saved before objects existed) get one; objects of
    // pads no longer there go.
    const keep = new Set(pads.filter((p) => p && p.obj).map((p) => p.obj));
    for (const p of pads) if (p && !p.obj) p.obj = allocId();
    // A layout with fewer rows can leave the page shown past its end: back to its last page.
    const wasPage = page;
    page = Math.min(page, maxPage());
    if (page !== wasPage) {
      P.setOpt('ui.padPage', page);
      gridChanged();
    }
    growTo(Math.max(pads.length, pageRows() * COLS));
    paintPage();
    for (const id of Array.from(objects.keys())) if (!keep.has(id)) forgetObject(id);
    pads.forEach((p, i) => { if (p) makeObject(p.obj, i); });

    if (selPad >= pads.length) selPad = 0;
    selObj = pads[selPad] ? pads[selPad].obj : null;
    savePads(); // the layout shown is the one kept (and new objects' ids with it)
    paintPads();
    paintCard();
  }

  // ---- the pad grid ---------------------------------------------------------

  function buildPad(i) {
    const root = el('div', 'pad empty');
    root.dataset.pad = i;
    root.dataset.map = 'pad.' + (i + 1); // in MIDI map mode a click picks the pad to learn a note
    // Placed by row and column, so each row's scene button can sit at its end.
    root.style.gridRow = String(Math.floor(i / COLS) + 1);
    root.style.gridColumn = String((i % COLS) + 1);
    root.style.setProperty('--c', MV.colours.css(slotKey(i)));
    const num = el('span', 'pnum', String(i + 1));
    num.title = 'Select this pad without showing or hiding it';
    const name = el('span', 'pname');
    // Along the bottom: the region (a lighter span where it is less than the whole
    // clip), filling with the slot's colour as it plays.
    const reg = el('i', 'preg');
    const bar = el('i', 'pbar');
    reg.append(bar);
    const eye = el('span', 'peye');
    eye.title = 'This pad\'s object is showing';
    const thumb = el('canvas', 'thumb');
    thumb.width = TW;
    thumb.height = TH;
    thumb.hidden = true;
    const strip = el('canvas');
    strip.width = TW * FLIPS;
    strip.height = TH;
    // On an empty pad, on hover: ◇ puts a generator on it (so does a right-click).
    const gen = el('button', 'pgen', '◇');
    gen.title = 'Put a generator on this pad: a shape, a gradient, a colour, a dither field… (or right-click the pad)';
    gen.setAttribute('aria-label', 'Put a generator on pad ' + (i + 1));
    gen.addEventListener('click', (e) => { const r = gen.getBoundingClientRect(); openGenMenu(i, r.left, r.bottom + 2); e.stopPropagation(); });
    root.addEventListener('contextmenu', (e) => {
      if (pads[i]) return;
      e.preventDefault();
      selectPad(i);
      openGenMenu(i, e.clientX, e.clientY);
    });
    root.append(thumb, num, name, eye, reg, gen);

    // Press shows or hides (and selects) at once, on pointerdown; Shift-press
    // starts it over; the number corner only selects. A gate pad captures the
    // pointer so it hears the release even off the pad; the others do not, so a
    // native drag (to the arrangement) can still start from them.
    let held = false;
    root.addEventListener('pointerdown', (e) => {
      if (e.button) return;
      selectPad(i);
      if (e.target === num || !pads[i]) return;
      held = true;
      if (pads[i].mode === 'gate') {
        try { root.setPointerCapture(e.pointerId); } catch (err) { /* synthetic event */ }
      }
      press(i, e.shiftKey);
    });
    const up = () => { if (held) { held = false; release(i); } };
    root.addEventListener('pointerup', up);
    root.addEventListener('pointercancel', up);

    // Drag a pad out (to the arrangement): its clip, region, mode and object.
    root.draggable = true;
    root.addEventListener('dragstart', (e) => {
      const data = MV.clips.dragData(i);
      if (!data || !e.dataTransfer) { e.preventDefault(); return; }
      e.dataTransfer.effectAllowed = 'copy';
      e.dataTransfer.setData('application/x-mv-clip', JSON.stringify(data));
      e.dataTransfer.setData('text/plain', data.clip);
      if (thumb && !thumb.hidden && e.dataTransfer.setDragImage) e.dataTransfer.setDragImage(thumb, 20, 12);
      root.classList.add('dragging');
    });
    root.addEventListener('dragend', () => root.classList.remove('dragging'));
    grid.append(root);
    return { root, name, reg, bar, thumb, strip, key: '', ready: 0, want: FLIPS, len: 1, shown: -1, lit: false };
  }

  // The region bar along a pad's bottom: where its region lies in the clip.
  function paintPadRegion(i) {
    const p = pads[i];
    const u = padUi[i];
    if (!u) return;
    const d = padDur(p);
    const part = !!p && d > 0 && (p.in > 0 || p.out != null);
    const left = part ? (P.clamp(p.in / d, 0, 1) * 100).toFixed(2) + '%' : '0%';
    const width = part ? (P.clamp((padOut(p) - p.in) / d, 0, 1) * 100).toFixed(2) + '%' : '100%';
    if (u.regKey === left + width + part) return;
    u.regKey = left + width + part;
    u.reg.style.left = left;
    u.reg.style.width = width;
    u.reg.classList.toggle('part', part);
    u.reg.title = part ? 'Region ' + stamp(p.in) + ' – ' + stamp(padOut(p)) + ' of ' + stamp(d) : '';
  }

  // A row's scene button: ▶ launches the row, the number cues it in the preview.
  function buildScene(r) {
    const root = el('div', 'scene');
    root.dataset.row = r;
    root.style.gridRow = String(r + 1);
    root.style.gridColumn = String(COLS + 1);
    const launchBtn = el('button', 'slaunch', '▶');
    launchBtn.title = 'Launch scene ' + (r + 1) + ': every slot in this row shows, the others hide. Shift-click adds the row without hiding the others.';
    launchBtn.setAttribute('aria-label', 'Launch scene ' + (r + 1));
    launchBtn.addEventListener('click', (e) => MV.clips.launch(r, e.shiftKey));
    const name = el('button', 'sname', String(r + 1));
    name.title = 'Cue scene ' + (r + 1) + ': the preview shows it and Go launches it. Click again to uncue.';
    name.addEventListener('click', () => cue(cued === r ? null : r));
    // The learn dot follows ▶, so MIDI map mode (main.js) outlines ▶ as what it maps.
    root.append(launchBtn, P.learnDot('scene.' + (r + 1), 'launch scene ' + (r + 1)), name);
    grid.append(root);
    return { root, launch: launchBtn, name };
  }

  function paintScenes() {
    for (let r = 0; r < sceneUi.length; r++) {
      const u = sceneUi[r].root;
      u.classList.toggle('empty', !rowHas(r));
      u.classList.toggle('cued', r === cued);
      u.classList.toggle('launched', r === launched);
    }
  }

  // ---- preview monitor --------------------------------------------------------

  // A small picture of what the cued scene would look like, drawn flat without
  // effects or depth: one hidden player per slot of the cued row loops that pad's
  // region, laid over each other in pad order with each object's opacity and
  // blend. The players only run while a scene is cued and the Clips pane is open
  // (more decoding players make the song clock stutter). With nothing cued it
  // shows the selected pad's flipbook.
  function buildPreview(box) {
    preview.label = el('div', 'pvlabel', 'Preview');
    const c = (preview.canvas = el('canvas'));
    c.width = PW;
    c.height = PH;
    preview.g = c.getContext('2d');
    const btns = el('div', 'pvbtns');
    const goBtn = el('button', 'btn sm', 'Go');
    goBtn.title = 'Launch the cued scene and cue the next one (Enter)';
    goBtn.addEventListener('click', () => P.target('scene.go').fire());
    const nx = el('button', 'btn sm', 'Next');
    nx.title = 'Launch the scene after the one launched last';
    nx.addEventListener('click', () => P.target('scene.next').fire());
    // Autopilot: Next by itself every so many bars (or seconds), with a countdown.
    const auto = (preview.auto = el('button', 'btn sm', 'Auto'));
    auto.title = 'Autopilot: Next by itself on a schedule (Every below)';
    auto.addEventListener('click', () => P.target('scene.auto').fire());
    preview.count = el('span', 'pvcount');
    preview.count.title = 'Time to the next autopilot launch';
    btns.append(goBtn, P.learnDot('scene.go', 'go: launch the cued scene'), nx, P.learnDot('scene.next', 'next scene'),
      auto, P.learnDot('scene.auto', 'autopilot'), preview.count);
    const every = el('div', 'pvauto');
    const unit = (preview.unit = el('select'));
    unit.setAttribute('aria-label', 'Autopilot counts in');
    unit.title = 'Autopilot counts in bars of the tempo, or in seconds';
    unit.add(new Option('bars', 'bars'));
    unit.add(new Option('seconds', 'seconds'));
    unit.value = autoUnit();
    unit.addEventListener('change', () => {
      P.setOpt('scene.autoUnit', unit.value);
      autoState.due = null;
      P.apply('scene.autoEvery', P.base['scene.autoEvery']); // its value reads in the new unit
    });
    every.append(P.row('scene.autoEvery'), unit);
    box.append(preview.label, c, btns, every);
  }

  // ---- autopilot ------------------------------------------------------------

  // due: when the next launch is, in beats (bars) or seconds of the clock.
  const autoState = { due: null, unit: null };
  function autoUnit() { return P.opt('scene.autoUnit', 'bars') === 'seconds' ? 'seconds' : 'bars'; }

  function autoTick() {
    if (!P.opt('scene.auto', false)) { autoState.due = null; paintAuto(null); return; }
    const unit = autoUnit();
    const n = Math.round(P.values['scene.autoEvery']);
    const bars = unit === 'bars';
    const B = MV.tempo.bar;
    const x = bars ? MV.tempo.beat() : MV.tempo.now() / 1000;
    const step = bars ? n * B : n;
    // Start counting (or again, when the clock jumped or the interval got shorter).
    // In bars the launches land on bar lines.
    if (autoState.due == null || autoState.unit !== unit || autoState.due - x > step + 1e-6) {
      autoState.unit = unit;
      autoState.due = bars ? (Math.floor(x / B + 1e-9) + n) * B : x + n;
    }
    if (x >= autoState.due) {
      // On schedule already, so not through the launch queue (that would be a bar late).
      next();
      autoState.due += step;
      if (x >= autoState.due) autoState.due = x + step; // fell far behind: count from now
    }
    paintAuto(autoState.due - x, bars);
  }

  function paintAuto(left, bars) {
    if (!preview.auto) return;
    const on = left != null;
    preview.auto.classList.toggle('on', on);
    let text = '';
    if (on) {
      if (!bars) text = left.toFixed(1) + ' s';
      else text = left > MV.tempo.bar ? Math.ceil(left / MV.tempo.bar) + ' bars' : Math.ceil(left - 1e-6) + (Math.ceil(left - 1e-6) === 1 ? ' beat' : ' beats');
    }
    if (preview.count.textContent !== text) preview.count.textContent = text;
  }

  function player(c) {
    let v = preview.players[c];
    if (!v) {
      v = preview.players[c] = el('video');
      v.muted = true;
      v.playsInline = true;
      v.preload = 'auto';
    }
    return v;
  }

  // Draw a picture so it fills the preview, cropped like the pads.
  function cover(g, src, w, h) {
    if (!w || !h) return;
    const s = Math.min(w / PW, h / PH);
    g.drawImage(src, (w - PW * s) / 2, (h - PH * s) / 2, PW * s, PH * s, 0, 0, PW, PH);
  }

  function previewTick() {
    if (!preview.g) return;
    const run = showing && !document.hidden && cued != null && cued < rows();
    const layers = [];
    for (let c = 0; c < COLS; c++) {
      const p = run ? pads[cued * COLS + c] : null;
      if (!playable(p)) {
        const v = preview.players[c];
        if (v && !v.paused) v.pause();
        continue;
      }
      if (padEntry(p).gen) {
        // A generator in the preview: its picture, still.
        if (padEntry(p).swatch) layers.push({ v: padEntry(p).swatch, id: p.obj });
        continue;
      }
      const v = player(c);
      const url = padEntry(p).url;
      if (v._url !== url || v._pad !== p || v._in !== p.in) {
        if (v._url !== url) { v._url = url; v.src = url; }
        v._pad = p;
        v._in = p.in;
        v.currentTime = p.in;
      }
      const d = v.duration;
      if (isFinite(d) && d > 0 && !v.seeking) {
        const b = Math.min(p.out == null ? d : p.out, d);
        if (v.ended || v.currentTime >= b - 0.02 || v.currentTime < p.in - 0.05) v.currentTime = p.in;
      }
      if (v.paused) v.play().catch(() => {});
      if (v.readyState >= 2) layers.push({ v, id: p.obj });
    }
    const sp = pads[selPad];
    const text = run ? 'Preview · scene ' + (cued + 1) + ' (flat, no effects)'
      : 'Preview · pad ' + (selPad + 1) + (sp && sp.mode === 'pingpong' ? ' ⇄ ping-pong' : '') + ' (no effects)';
    if (preview.label.textContent !== text) preview.label.textContent = text;
    if (!showing || document.hidden) return;
    // Redraw only when there is something new to show: every canvas update costs
    // the browser a repaint of the page (a lot of one in a headless test browser).
    // While cued, at most about 30 times a second; otherwise when the selected
    // pad's flipbook turns a page.
    const now = performance.now();
    const u = padUi[selPad];
    const key = run ? 'run' : selPad + ':' + (u && !u.thumb.hidden ? u.shown : 'none');
    if (key === preview.drawn && (!run || now - preview.at < 33)) return;
    preview.drawn = key;
    preview.at = now;
    const g = preview.g;
    g.globalAlpha = 1;
    g.globalCompositeOperation = 'source-over';
    g.fillStyle = '#000';
    g.fillRect(0, 0, PW, PH);
    if (run) {
      for (const l of layers) {
        g.globalAlpha = P.clamp(P.values[l.id + '.opacity'] ?? 1, 0, 1);
        const bv = P.opt(l.id + '.blend', 0);
        const op = typeof bv === 'string' ? 'source-over' : OPS[bv];
        if (op === null) continue;
        g.globalCompositeOperation = op || 'source-over';
        cover(g, l.v, l.v.videoWidth || l.v.width, l.v.videoHeight || l.v.height);
      }
      g.globalAlpha = 1;
      g.globalCompositeOperation = 'source-over';
    } else if (u && !u.thumb.hidden) {
      g.drawImage(u.thumb, 0, 0, PW, PH);
    }
  }

  // ---- pad thumbnails ---------------------------------------------------------

  // A pad loops a flipbook of its region rather than a live player of its own:
  // one shared hidden player grabs a few small frames from each pad's region once
  // (again when the region changes), and the pads flip through them. Sixteen live
  // players would decode sixteen videos all the time.
  const TW = 128;
  const TH = 72;
  const FLIPS = 16;      // frames per pad
  const FLIP_FPS = 10;   // fastest flipping
  const grabber = document.createElement('video');
  grabber.muted = true;
  grabber.preload = 'auto';
  let grabbing = false;

  function thumbKey(p) {
    const e = padEntry(p);
    return e && !e.error ? e.url + '|' + p.in + '|' + p.out : '';
  }

  // Resolves on the event, an error, or after a while (a seek that never reports).
  function when(v, name) {
    return new Promise((res) => {
      const done = () => {
        clearTimeout(t);
        v.removeEventListener(name, done);
        v.removeEventListener('error', done);
        res();
      };
      const t = setTimeout(done, 3000);
      v.addEventListener(name, done);
      v.addEventListener('error', done);
    });
  }

  // Draw the grabber's picture into a frame slot, cropped to fill it.
  function grabFrame(g, x) {
    const vw = grabber.videoWidth;
    const vh = grabber.videoHeight;
    if (!vw || !vh) return;
    const s = Math.min(vw / TW, vh / TH);
    g.drawImage(grabber, (vw - TW * s) / 2, (vh - TH * s) / 2, TW * s, TH * s, x, 0, TW, TH);
  }

  // Work through the pads whose flipbook is out of date. Every pad gets its first
  // frame before any pad gets the rest of its flipbook, so with many pads (or a
  // busy page, where each seek can take a second) no pad waits on the others'
  // sixteen seeks to show anything.
  async function grab() {
    if (grabbing) return;
    grabbing = true;
    try {
      for (;;) {
        // A pad with no frames of its current region yet comes first; then the
        // first pad whose flipbook is not complete.
        let i = pads.findIndex((p, k) => thumbKey(p) && padUi[k].key !== thumbKey(p));
        const fresh = i >= 0;
        if (!fresh) i = pads.findIndex((p, k) => thumbKey(p) && padUi[k].key === thumbKey(p) && padUi[k].ready < padUi[k].want);
        if (i < 0) break;
        const p = pads[i];
        const u = padUi[i];
        const key = thumbKey(p);
        if (fresh) {
          u.key = key;
          u.ready = 0;
          u.want = FLIPS;
          u.shown = -1;
        }
        const url = padEntry(p).url;
        const ge = padEntry(p);
        if (ge.gen) {
          // A generator: its picture (plugins.js makes one at 1 s) stands for the flipbook.
          if (ge.swatch) u.strip.getContext('2d').drawImage(ge.swatch, 0, 0, TW, TH);
          u.len = Math.max(padOut(p) - p.in, MIN_LOOP);
          u.ready = 1;
          u.want = 1;
          continue;
        }
        if (grabber._url !== url) {
          grabber._url = url;
          grabber.src = url;
          await when(grabber, 'loadedmetadata');
        }
        const d = grabber.duration;
        if (!(isFinite(d) && d > 0)) { u.want = 0; continue; } // cannot be read; the pad shows its name only
        const entry = padEntry(p);
        if (entry && !entry.dur) { entry.dur = d; fitRegions(entry); for (let k = 0; k < pads.length; k++) paintPadRegion(k); }
        const a = Math.min(p.in, d);
        const b = Math.min(p.out == null ? d : p.out, d);
        u.len = Math.max(b - a, MIN_LOOP);
        const g = u.strip.getContext('2d');
        // A fresh pad: its first frame only, then the next pad.
        const last = fresh ? 1 : FLIPS;
        for (let k = u.ready; k < last; k++) {
          if (pads[i] !== p || thumbKey(p) !== key || u.key !== key) break; // changed meanwhile: it comes round again
          grabber.currentTime = a + ((b - a) * (k + 0.5)) / FLIPS;
          await when(grabber, 'seeked');
          if (pads[i] !== p || thumbKey(p) !== key || u.key !== key) break;
          grabFrame(g, k * TW);
          u.ready = k + 1;
        }
      }
    } finally {
      grabbing = false;
    }
  }

  // Once a frame while the Clips pane is open: each pad shows its next flipbook frame.
  function thumbs(now) {
    if (!showing || document.hidden) return;
    for (let i = 0; i < pads.length; i++) {
      const u = padUi[i];
      if (!u) continue;
      const on = !!u.ready && u.key === thumbKey(pads[i]);
      if (u.thumb.hidden === on) u.thumb.hidden = !on;
      if (!on) continue;
      const step = Math.max(u.len / FLIPS, 1 / FLIP_FPS);
      let k = Math.floor(now / 1000 / step) % u.ready;
      // A ping-pong pad's flipbook goes forward and back too.
      if (pads[i].mode === 'pingpong' && u.ready > 1) {
        const n = 2 * u.ready - 2;
        k = Math.floor(now / 1000 / step) % n;
        if (k >= u.ready) k = n - k;
      }
      if (k === u.shown) continue;
      u.shown = k;
      u.thumb.getContext('2d').drawImage(u.strip, k * TW, 0, TW, TH, 0, 0, TW, TH);
    }
  }

  // Which pads' objects show right now, and how far through the region each is.
  function litPads() {
    const lit = new Map();
    for (let i = 0; i < pads.length; i++) {
      const p = pads[i];
      const o = objectOf(p);
      if (!o || !shows(o, p)) continue;
      const d = dur(o);
      const a = o.in;
      const b = outPoint(o);
      lit.set(i, d && b > a ? P.clamp((posOf(o) - a) / (b - a), 0, 1) : 0);
    }
    return lit;
  }

  // Redraw the parts of the pads that only change on a click (names, states).
  function paintPads() {
    for (let i = 0; i < pads.length; i++) {
      const p = pads[i];
      const u = padUi[i];
      if (!u) continue;
      const e = padEntry(p);
      const missing = !!p && !e;
      const err = !!e && !!e.error;
      u.root.classList.toggle('empty', !p);
      u.root.classList.toggle('missing', missing || err);
      u.root.classList.toggle('selected', i === selPad);
      u.root.classList.toggle('picked', !!p && p.obj === selObj);
      u.name.textContent = p ? (p.mode === 'pingpong' ? '⇄ ' : '') + clipLabel(p.clip) : '';
      u.root.classList.toggle('pp', !!p && p.mode === 'pingpong');
      u.root.draggable = !!p;
      u.root.title = !p ? 'Pad ' + (i + 1) + ': empty. Drop a video here.'
        : missing ? p.clip + ' is missing: load the same file again.'
          : err ? e.error
            : p.clip + ' (' + MODES.find((m) => m.id === p.mode).label.toLowerCase() + ', object ' + String(p.obj).slice(1) + '). Press to show or hide it, Shift-press to start it over. Drag it to the arrangement.';
      paintPadRegion(i);
    }
    paintScenes();
    grab();
  }

  // Once a frame: lit pads (their object shows) and their progress bars.
  function paintLit() {
    const lit = (litNow = litPads());
    queuedNow = queuedPads();
    for (let i = 0; i < pads.length; i++) {
      const u = padUi[i];
      if (!u) continue;
      const on = lit.has(i);
      if (on !== u.lit) { u.lit = on; u.root.classList.toggle('lit', on); }
      if (on) u.bar.style.width = (lit.get(i) * 100).toFixed(1) + '%';
      const q = queuedNow.pads.has(i);
      if (q !== u.queued) { u.queued = q; u.root.classList.toggle('queued', q); }
    }
    for (let r = 0; r < sceneUi.length; r++) {
      const q = queuedNow.scenes.has(r);
      if (q !== sceneUi[r].queued) { sceneUi[r].queued = q; sceneUi[r].root.classList.toggle('queued', q); }
    }
    if (noteEl && noteUntil && performance.now() > noteUntil) { noteEl.textContent = ''; noteUntil = 0; }
  }

  // The pads and scenes waiting for a launch boundary.
  function queuedPads() {
    const out = { pads: new Set(), scenes: new Set() };
    for (const e of MV.tempo.pending()) {
      if (e.info.pad != null) out.pads.add(e.info.pad);
      if (e.info.scene != null) out.scenes.add(e.info.scene);
    }
    return out;
  }

  // ---- the pad card (inspector) ---------------------------------------------

  function buildCard() {
    const root = (card.root = el('div', 'fxcard padcard'));
    const head = el('div', 'fxhead');
    card.title = el('b', '', 'Pad 1');
    const clear = el('button', 'btn sm', 'Clear');
    clear.title = 'Empty this pad (its object goes, with its settings and effects)';
    clear.addEventListener('click', () => clearPad(selPad));
    card.clear = clear;
    head.append(card.title, clear);
    card.clip = el('span', 'name');

    // A bigger preview of the clip with the region over it: In and Out grips at its
    // edges (drag them), the region shaded between, and a bar under the preview to
    // drag the region along whole. Dragging the picture itself scrubs.
    const view = (card.view = el('div', 'pview'));
    view.title = 'Drag to move through the clip. Drag the In and Out grips to set the region (or Shift-drag across the picture).';
    card.video = el('video');
    card.region = el('i', 'region');
    card.head = el('i', 'head');
    card.empty = el('span', 'hint', 'Drop a video here or Load…');
    card.hIn = el('i', 'rgrip in');
    card.hIn.title = 'In: drag to where the region starts';
    card.hOut = el('i', 'rgrip out');
    card.hOut.title = 'Out: drag to where the region ends';
    card.tip = el('span', 'rtip');
    card.tip.hidden = true;
    view.append(card.video, card.region, card.head, card.hIn, card.hOut, card.tip, card.empty);
    card.cursor = 0;
    let drag = null;
    const frac = (e) => {
      const r = view.getBoundingClientRect();
      return P.clamp((e.clientX - r.left) / r.width, 0, 1);
    };

    // In / Out grips and the move bar: each drag changes the pad's region at once
    // (a showing object follows, as any region change does), with the time shown.
    const tipAt = (t, d) => {
      card.tip.hidden = false;
      card.tip.textContent = stamp(t);
      card.tip.style.left = (P.clamp(t / d, 0, 1) * 100) + '%';
    };
    const edgeDrag = (grip, which) => {
      let on = false;
      grip.addEventListener('pointerdown', (e) => {
        const p = padOf(selPad);
        if (e.button || !padDur(p)) return;
        e.stopPropagation(); // not a scrub of the picture
        e.preventDefault();
        on = true;
        try { grip.setPointerCapture(e.pointerId); } catch (err) { /* synthetic event */ }
        grip.classList.add('drag');
      });
      grip.addEventListener('pointermove', (e) => {
        if (!on) return;
        const p = padOf(selPad);
        const d = padDur(p);
        if (!d) return;
        const t = frac(e) * d;
        if (which === 'in') p.in = P.clamp(t, 0, padOut(p) - MIN_LOOP);
        else {
          const o = P.clamp(t, p.in + MIN_LOOP, d);
          p.out = o >= d - 0.02 ? null : o;
        }
        const at = which === 'in' ? p.in : padOut(p);
        seekCursor(at);
        tipAt(at, d);
        padChanged(p);
      });
      const end = () => { if (on) { on = false; grip.classList.remove('drag'); card.tip.hidden = true; } };
      grip.addEventListener('pointerup', end);
      grip.addEventListener('pointercancel', end);
    };
    edgeDrag(card.hIn, 'in');
    edgeDrag(card.hOut, 'out');

    const rbar = (card.rbar = el('div', 'rbar'));
    rbar.title = 'The region: drag it to move it along the clip, keeping its length';
    card.rblock = el('i');
    rbar.append(card.rblock);
    let slide = null;
    rbar.addEventListener('pointerdown', (e) => {
      const p = padOf(selPad);
      const d = padDur(p);
      if (e.button || !d) return;
      try { rbar.setPointerCapture(e.pointerId); } catch (err) { /* synthetic event */ }
      slide = { x0: e.clientX, in0: p.in, len: padOut(p) - p.in };
      rbar.classList.add('drag');
    });
    rbar.addEventListener('pointermove', (e) => {
      if (!slide) return;
      const p = padOf(selPad);
      const d = padDur(p);
      if (!d) return;
      const w = rbar.getBoundingClientRect().width || 1;
      const a = P.clamp(slide.in0 + ((e.clientX - slide.x0) / w) * d, 0, Math.max(0, d - slide.len));
      p.in = a;
      p.out = a + slide.len >= d - 0.02 ? null : a + slide.len;
      seekCursor(a);
      tipAt(a, d);
      card.tip.textContent = stamp(a) + ' – ' + stamp(padOut(p));
      padChanged(p);
    });
    const moveEnd = () => { if (slide) { slide = null; rbar.classList.remove('drag'); card.tip.hidden = true; } };
    rbar.addEventListener('pointerup', moveEnd);
    rbar.addEventListener('pointercancel', moveEnd);
    const move = (e) => {
      const p = padOf(selPad);
      const d = padDur(p);
      if (!d) return;
      const f = frac(e);
      if (drag.shift) {
        const a = Math.min(drag.f0, f) * d;
        const b = Math.max(drag.f0, f) * d;
        if (b - a >= MIN_LOOP) {
          p.in = a;
          p.out = b >= d - 0.02 ? null : b;
          padChanged(p);
        }
      } else {
        // Scrubbing a showing pad scrubs its object too.
        seekCursor(f * d);
        const o = liveObject(p);
        if (o) { o.video.currentTime = f * d; ppScrub(o, f * d); touch(o); }
      }
    };
    view.addEventListener('pointerdown', (e) => {
      if (!padDur(padOf(selPad))) return;
      try { view.setPointerCapture(e.pointerId); } catch (err) { /* synthetic event */ }
      drag = { shift: e.shiftKey, f0: frac(e) };
      move(e);
    });
    view.addEventListener('pointermove', (e) => { if (drag) move(e); });
    view.addEventListener('pointerup', () => { drag = null; });
    view.addEventListener('pointercancel', () => { drag = null; });
    card.time = el('div', 'stime', '–');

    const btns = el('div', 'sbtns');
    const button = (label, title, fn) => {
      const b = el('button', 'btn sm', label);
      b.title = title;
      b.addEventListener('click', fn);
      btns.append(b);
      return b;
    };
    card.play = button('Show', 'Show or hide this pad\'s object (as pressing the pad does)', () => press(selPad));
    card.play.classList.add('show');
    card.setIn = button('In', 'Start the region here', () => setIn(padOf(selPad)));
    card.setOut = button('Out', 'End the region here', () => setOut(padOf(selPad)));
    card.all = button('All', 'The whole clip again', () => wholeClip(padOf(selPad)));
    const file = el('input');
    file.type = 'file';
    file.accept = 'video/*';
    file.hidden = true;
    file.addEventListener('change', () => {
      MV.clips.addFiles(Array.from(file.files), { pad: selPad });
      file.value = '';
    });
    const load = button('Load…', 'Put another video on this pad (its object keeps its place)', () => file.click());
    load.classList.add('load');
    btns.append(file);
    // A generator plugin instead of a video (plugins.js): shown while one is loaded.
    const gen = (card.gen = el('select', 'genpick'));
    gen.setAttribute('aria-label', 'Put a generator on this pad');
    gen.title = 'Put a generator plugin on this pad instead of a video: a picture made by a shader, with its own settings. Load generator plugins in Setup (Plugins) or drop them on the page.';
    gen.addEventListener('change', () => {
      const id = gen.value;
      gen.value = '';
      if (id) addGenerator(id, selPad);
    });
    btns.append(gen);

    const modes = (card.modes = el('div', 'seg pmodes'));
    modes.setAttribute('role', 'group');
    modes.setAttribute('aria-label', 'Pad mode');
    for (const m of MODES) {
      const b = el('button', 'btn sm', m.label);
      b.title = m.title;
      b.dataset.mode = m.id;
      b.addEventListener('click', () => {
        const p = padOf(selPad);
        if (!p) return;
        p.mode = m.id;
        padChanged(p);
      });
      modes.append(b);
    }

    // One-shot's end, and the MIDI note.
    const row = el('div', 'prow');
    const eLabel = (card.endLabel = el('label', '', 'End'));
    const ePick = (card.end = el('select'));
    ePick.id = 'padEnd';
    eLabel.htmlFor = ePick.id;
    ePick.title = 'What a one-shot does when it reaches its end: hide its object, or hold its last frame';
    for (const x of ENDS) ePick.add(new Option(x.label, x.id));
    ePick.addEventListener('change', () => {
      const p = padOf(selPad);
      if (!p) return;
      p.end = ePick.value;
      padChanged(p);
    });
    card.note = el('span', 'pnote');
    card.dot = P.learnDot('pad.1', 'pad 1');
    row.append(eLabel, ePick, el('span', 'grow'), card.note, card.dot);

    // Follow action: what happens once the pad has played its region N times.
    const frow = el('div', 'prow');
    const fLabel = el('label', '', 'After');
    const fPick = (card.after = el('select'));
    fPick.id = 'padAfter';
    fLabel.htmlFor = fPick.id;
    fPick.title = 'Follow action: once this pad has played its region the number of times (a one-shot: when it reaches its end), show that pad and hide this one, or launch the next scene';
    for (const f of FOLLOWS) fPick.add(new Option(f.label, f.id));
    fPick.addEventListener('change', () => {
      const p = padOf(selPad);
      if (!p) return;
      p.after = fPick.value;
      padChanged(p);
    });
    const loops = (card.loops = el('input'));
    loops.type = 'number';
    loops.min = 1;
    loops.max = MAX_LOOPS;
    loops.step = 1;
    loops.setAttribute('aria-label', 'After how many loops');
    loops.title = 'After this many times round the region (1 to 64)';
    loops.addEventListener('change', () => {
      const p = padOf(selPad);
      if (!p) return;
      p.loops = P.clamp(Math.round(Number(loops.value) || 1), 1, MAX_LOOPS);
      padChanged(p);
    });
    card.loopsText = el('span', 'pnote', 'loops');
    frow.append(fLabel, fPick, loops, card.loopsText);
    // Ping-pong: how the backward half is drawn (cached frames, or seeking).
    card.pp = el('div', 'pnote ppnote');
    card.pp.hidden = true;

    root.append(head, card.clip, view, rbar, card.time, btns, modes, row, frow, card.pp);
    return root;
  }

  function seekCursor(t) {
    card.cursor = t;
    if (card.video.src && card.video.readyState >= 1) card.video.currentTime = t;
  }

  // Where In and Out mark: the showing object's position, or the preview's.
  function cursor(p) {
    const o = liveObject(p);
    return o && dur(o) ? posOf(o) : card.cursor;
  }

  function setIn(p) {
    const d = padDur(p);
    if (!d) return;
    p.in = Math.min(cursor(p), d - MIN_LOOP);
    if (padOut(p) < p.in + MIN_LOOP) p.out = null;
    padChanged(p);
  }

  function setOut(p) {
    const d = padDur(p);
    if (!d) return;
    const t = cursor(p);
    p.out = t >= d - 0.02 ? null : t;
    if (padOut(p) < p.in + MIN_LOOP) p.in = 0;
    if (padOut(p) < MIN_LOOP) p.out = null;
    padChanged(p);
  }

  function wholeClip(p) {
    if (!p) return;
    p.in = 0;
    p.out = null;
    padChanged(p);
  }

  // The MIDI note a pad answers to: a learned one, or 36 + its index.
  function noteText(i) {
    const learned = MV.midi.describe('pad.' + (i + 1));
    if (learned) return learned.replace(/^.*?: /, '').replace(/\s*\(ch \d+\)/, '') + ' (learned)';
    const n = BASE_NOTE + i;
    return n <= 127 ? 'note ' + n + ' · ' + noteName(n) : 'no note';
  }

  // The note a Push in User mode sends for pad i, or -1 if the pad is not on Push
  // (only the page shown is).
  function pushNote(i) {
    const r = Math.floor(i / COLS) - page * PUSH_ROWS;
    return r >= 0 && r < PUSH_ROWS ? PUSH_NOTE + (PUSH_ROWS - 1 - r) * 8 + (i % COLS) : -1;
  }

  // Redraw the card for the selected pad.
  function paintCard() {
    if (!card.root) return;
    const i = selPad;
    const p = padOf(i);
    const e = padEntry(p);
    const d = padDur(p);
    card.root.style.setProperty('--c', MV.colours.css(slotKey(i)));
    card.title.textContent = 'Pad ' + (i + 1);
    card.clip.textContent = !p ? 'empty' : !e ? clipLabel(p.clip) + (genId(p.clip) ? ' (its plugin is not loaded)' : ' (missing: load it again)') : e.error || clipLabel(p.clip);
    card.clip.title = p ? p.clip : '';
    card.clip.classList.toggle('on', !!e && !e.error);
    card.root.classList.toggle('empty', !p);
    card.clear.disabled = !p;
    for (const b of [card.setIn, card.setOut, card.all]) b.disabled = !d;
    card.play.disabled = !playable(p);
    const o = objectOf(p);
    const on = !!o && o.shown;
    card.play.textContent = on ? 'Hide' : 'Show';
    card.play.classList.toggle('on', on);
    const url = e && !e.error ? e.url : '';
    if (card.video._url !== url) {
      // A fresh player per clip, so the old one's events cannot reach the new clip's entry.
      // A generator's is its picture (plugins.js).
      const v = url ? (e.gen ? MV.plugins.genPlayer(e) : watch(e, el('video'))) : el('video');
      v._url = url;
      card.video.removeAttribute('src');
      card.video.replaceWith(v);
      card.video = v;
      card.cursor = p ? p.in : 0;
      if (url) v.addEventListener('loadedmetadata', () => { v.currentTime = card.cursor; }, { once: true });
    }
    card.empty.hidden = !!url;
    const whole = !p || (p.in <= 0 && p.out == null);
    card.region.hidden = whole || !d;
    card.hIn.hidden = card.hOut.hidden = !d;
    card.rbar.classList.toggle('off', !d);
    if (d) {
      const l = (P.clamp(p.in / d, 0, 1) * 100) + '%';
      const r = (P.clamp(padOut(p) / d, 0, 1) * 100) + '%';
      const w = (P.clamp((padOut(p) - p.in) / d, 0, 1) * 100) + '%';
      card.region.style.left = l;
      card.region.style.width = w;
      card.hIn.style.left = l;
      card.hOut.style.left = r;
      card.rblock.style.left = l;
      card.rblock.style.width = w;
    }
    card.setIn.classList.toggle('on', !!p && p.in > 0);
    card.setOut.classList.toggle('on', !!p && p.out != null);
    card.time.textContent = d ? stamp(p.in) + ' – ' + stamp(padOut(p)) + ' of ' + stamp(d) : p && e && !e.error ? 'loading…' : '–';
    for (const b of card.modes.children) {
      b.classList.toggle('on', !!p && b.dataset.mode === p.mode);
      b.disabled = !p || (b.dataset.mode === 'pingpong' && !!genId(p.clip));
    }
    paintGenMenu();
    card.end.value = p ? p.end : 'hide';
    card.end.disabled = !p || p.mode !== 'oneshot';
    card.end.hidden = card.endLabel.hidden = !p || p.mode !== 'oneshot';
    card.after.value = p ? p.after : 'none';
    card.after.disabled = !p;
    if (document.activeElement !== card.loops) card.loops.value = p ? p.loops : 1;
    // A one-shot follows when it reaches its end; the count is for loops.
    card.loops.disabled = card.loopsText.hidden = !p || p.after === 'none' || p.mode === 'oneshot';
    card.loops.hidden = card.loopsText.hidden;
    card.loopsText.textContent = p && p.mode === 'pingpong' ? 'there and back' : 'loops';
    paintPpNote();
    const id = 'pad.' + (i + 1);
    if (card.dot.dataset.learn !== id) {
      card.dot.dataset.learn = id;
      card.dot.setAttribute('aria-label', 'MIDI learn: pad ' + (i + 1));
    }
    card.note.textContent = noteText(i);
    const pn = pushNote(i);
    card.note.title = pn < 0 ? 'Not on Push (only the page shown is: pads ' + (page * PUSH_ROWS * COLS + 1) + '–' + ((page + 1) * PUSH_ROWS * COLS) + ')'
      : 'On Push in User mode: note ' + pn + ' (row ' + (Math.floor(i / COLS) - page * PUSH_ROWS + 1) + ' from the top, column ' + ((i % COLS) + 1) + ')';
  }

  // The pad card's Generator menu: one entry per generator plugin loaded.
  function paintGenMenu() {
    const sel = card.gen;
    if (!sel) return;
    const list = MV.plugins ? MV.plugins.generators() : [];
    const sig = list.map((pl) => pl.id + ':' + pl.name).join('|');
    sel.hidden = !list.length;
    if (sel._sig === sig) return;
    sel._sig = sig;
    sel.textContent = '';
    sel.append(new Option('◇ Generator…', ''));
    for (const pl of list) sel.append(new Option(pl.name, pl.id));
  }

  // The small menu ◇ on an empty pad opens: one button per generator loaded.
  let genMenu = null;
  function openGenMenu(i, x, y) {
    if (!genMenu) {
      genMenu = el('div', 'modmenu genmenu');
      genMenu.id = 'genmenu';
      genMenu.hidden = true;
      document.body.append(genMenu);
      document.addEventListener('pointerdown', (e) => { if (!genMenu.hidden && !e.target.closest('#genmenu')) genMenu.hidden = true; }, true);
      window.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !genMenu.hidden) { genMenu.hidden = true; e.stopImmediatePropagation(); } }, true);
    }
    const list = MV.plugins ? MV.plugins.generators() : [];
    genMenu.textContent = '';
    genMenu.append(el('div', 'ctxhead', 'Pad ' + (i + 1) + ': put a generator on it'));
    if (!list.length) genMenu.append(el('div', 'ctxlabel', 'No generator plugins are loaded.'));
    for (const pl of list) {
      const b = el('button', 'btn sm', pl.name);
      b.dataset.gen = pl.id;
      b.title = pl.about || pl.name;
      b.addEventListener('click', () => { genMenu.hidden = true; addGenerator(pl.id, i); });
      genMenu.append(b);
    }
    genMenu.hidden = false;
    const w = genMenu.offsetWidth, h = genMenu.offsetHeight;
    genMenu.style.left = Math.max(4, Math.min(x, window.innerWidth - w - 4)) + 'px';
    genMenu.style.top = Math.max(4, Math.min(y, window.innerHeight - h - 4)) + 'px';
  }

  function paintCardHead() {
    const p = padOf(selPad);
    const d = padDur(p);
    if (!d) { card.head.style.left = '0%'; return; }
    card.head.style.left = (P.clamp(cursor(p) / d, 0, 1) * 100) + '%';
    const o = objectOf(p);
    const on = !!o && o.shown;
    if (card.play.classList.contains('on') !== on) { card.play.classList.toggle('on', on); card.play.textContent = on ? 'Hide' : 'Show'; }
    paintPpNote();
  }

  // Under the pad card for a ping-pong pad: how its backward half is drawn.
  function paintPpNote() {
    const p = padOf(selPad);
    const pp = !!p && p.mode === 'pingpong';
    let text = '';
    if (pp) {
      const o = objectOf(p);
      const info = o && fx.ppInfo ? fx.ppInfo(o.id) : null;
      if (info && info.mode === 'seek') text = 'Ping-pong: the region is too long to cache, so going back seeks the video (may be choppy). Regions up to about ' + PP_LONGEST + ' s (less with several ping-pong pads playing) go back smoothly.';
      else if (info && o.pp && o.pp.full) text = 'Ping-pong: ' + info.filled + ' frames cached at ' + info.w + '×' + info.h + (info.stride > 1 ? ', every other frame' : '') + '.';
      else if (o && o.shown) text = 'Ping-pong: caching frames as it plays forward' + (info && info.filled ? ' (' + info.filled + ')' : '') + '; until one pass is in, going back may be choppy.';
      else text = 'Ping-pong: forward, then backward. The first pass forward caches the frames for going back.';
    }
    if (card.pp.hidden !== !pp) card.pp.hidden = !pp;
    if (card.pp.textContent !== text) { card.pp.textContent = text; card.pp.title = text; }
  }

  // ---- once per display frame -----------------------------------------------

  function tick(o) {
    o.blank = false;
    o.ppOut = null;
    fadeTick(o);
    if (o.follow) { followTick(o, o.follow); return; }
    if (!o.clip) return;
    const v = o.video;
    const live = o.shown || visValue(o) > 0;
    if (!live) { if (!v.paused) v.pause(); return; }
    const p = pads[padIndexOf(o.id)];
    const d = dur(o);
    const loop = !p || p.mode !== 'oneshot';
    if (d && p && p.mode === 'pingpong' && !o.clip.gen) { ppTick(o, v); return; }
    o.pp = null;

    if (d) {
      const a = o.in;
      const b = outPoint(o);
      const whole = a <= 0 && o.out == null;
      // The browser loops a whole clip more smoothly than a seek can, but then
      // the loops cannot be counted, so a pad with a follow action loops by seeking.
      const counting = !!(p && p.after && p.after !== 'none');
      v.loop = loop && whole && !counting;
      const t = v.currentTime;
      if (loop && (!whole || counting)) {
        if (!v.seeking && (t >= b || t < a - 0.05 || v.ended)) {
          const round = t >= b || v.ended; // not a scrub to before the region
          v.currentTime = a;
          if (round) looped(o);
        }
      } else if (!loop && o.playing && !v.seeking && (v.ended || (o.out != null && t >= b))) {
        // Played through once: the follow action, then hide or hold the last frame.
        o.playing = false;
        const followed = p ? followAction(p) : false;
        if (p && p.end === 'hold') o.holding = true;
        else if (!followed) hideObj(o);
      }
    }

    const r = rate(o);
    if (Math.abs(v.playbackRate - r) > 0.001) v.playbackRate = r;

    const want = o.playing && running() && o.shown;
    if (want && v.paused) {
      if (v.ended) v.currentTime = o.in;
      v.play().catch(() => {});
    } else if (!want && !v.paused) {
      v.pause();
    }
    if (want && d && !o.clip.gen) watchdog(o, v, a0(o), outPoint(o));
    else o.wd = null;
  }
  function a0(o) { return o.in || 0; }

  // A video that should be playing but has stuck. The browser sometimes never
  // finishes a seek (v.seeking stays true, and the loop above waits for it for
  // ever), or keeps "playing" while its time stops (a decoder starved by many
  // videos at once), or lets the time run while no new frame is drawn. Each
  // looked like a frozen object that only came back when a loop point moved
  // (that seeks). Here a stuck video is kicked with a fresh seek, at most once
  // every two seconds; MV.clips.stalls counts the kicks.
  const STUCK_MS = 1200;
  let stalls = 0;
  function watchdog(o, v, a, b) {
    const now = performance.now();
    let w = o.wd;
    if (!w || w.v !== v) {
      w = o.wd = { v, t: v.currentTime, at: now, seekAt: 0, kickAt: 0, frameAt: 0, framed: false };
      if (v.requestVideoFrameCallback) {
        const onFrame = () => {
          if (o.wd !== w) return;
          w.frameAt = performance.now();
          w.framed = true;
          v.requestVideoFrameCallback(onFrame);
        };
        v.requestVideoFrameCallback(onFrame);
      }
    }
    const t = v.currentTime;
    let stuck = false;
    if (v.seeking) {
      if (!w.seekAt) w.seekAt = now;
      else if (now - w.seekAt > STUCK_MS) stuck = true;
    } else {
      w.seekAt = 0;
      if (v.paused) { w.at = now; return; } // play() is still starting
      if (Math.abs(t - w.t) > 1e-4) { w.t = t; w.at = now; }
      else if (now - w.at > STUCK_MS) stuck = true;
      // Time runs but no frame has come for a while: only trusted once this video
      // has shown it reports frames, so a browser that never calls back is left alone.
      if (w.framed && w.frameAt && now - w.frameAt > STUCK_MS * 1.5 && now - w.at < 200) stuck = true;
    }
    if (!stuck || now - w.kickAt < 2000) return;
    w.kickAt = now;
    w.at = now;
    w.seekAt = 0;
    w.frameAt = now;
    stalls++;
    o.stalls = (o.stalls || 0) + 1; // per object, for the performance panel (perf.js)
    const to = t >= b - 0.05 || t < a ? a : t + 0.001;
    try { v.currentTime = to; } catch (e) { /* not seekable yet */ }
    if (v.paused) v.play().catch(() => {});
  }


  // ---- ping-pong (see the top of the file) -----------------------------------

  const PP_LONGEST = 20; // s: about the longest region fx.js caches (300 slots: 10 s every frame, 20 s every other frame)
  const PP_EDGE = 0.07;  // s: this near In or Out counts as there

  function ppKey(o, a, b) { return (o.clip ? o.clip.url : '') + '|' + a.toFixed(3) + '|' + b.toFixed(3); }

  function ppInfo(o, key) {
    const info = fx.ppInfo ? fx.ppInfo(o.id) : null;
    return info && info.key === key ? info : null;
  }

  // The pp state of an object for region a..b (made fresh when the region changes).
  function ppState(o, a, b, t) {
    const key = ppKey(o, a, b);
    let s = o.pp;
    if (!s || s.key !== key) {
      // Starting at In (a press seeks there first): the pass that fills the cache starts now.
      const fill = Math.abs(t - a) <= PP_EDGE ? { from: a, prev: a } : null;
      s = o.pp = { key, a, b, u: P.clamp(t - a, 0, b - a), at: MV.tempo.now(), full: false, fill, pos: t, dir: 1 };
    }
    // The cache can be freed under us (budget, size): then it is not full any more.
    if (s.full) { const info = ppInfo(o, key); if (!info || !info.filled) s.full = false; }
    return s;
  }

  // The folded position of phase u: forward over in..out, then back.
  function ppFold(s, u) {
    const L = s.b - s.a;
    return u <= L ? s.a + u : s.b - (u - L);
  }

  // A forward frame from the player at time t: has one whole pass from In to Out
  // been seen without a jump (so the cache holds all of it)?
  function ppFill(o, s, t) {
    const f = s.fill;
    if (!f || t < f.prev - 0.01 || t > f.prev + 1) s.fill = { from: t, prev: t };
    else f.prev = t;
    if (t >= s.b - PP_EDGE && s.fill.from <= s.a + PP_EDGE) {
      const info = ppInfo(o, s.key);
      if (info && info.mode === 'cache' && info.filled) s.full = true;
    }
  }

  // What fx.frame() is asked for: keep frames (capture), or show the cached frame at `show`.
  function ppAsk(o, s, capture, show) {
    o.ppOut = { key: s.key, a: s.a, b: s.b, capture, show };
  }

  // Showing time t of a stretch that is not cached: seek the player there.
  function ppSeek(v, t) {
    if (!v.paused) v.pause();
    if (!v.seeking && Math.abs(v.currentTime - t) > 0.5 / 30) v.currentTime = t;
  }

  // Show phase s.u: from the cache if it has that frame, else by seeking.
  function ppShow(o, s, v) {
    if (fx.ppHas && fx.ppHas(o.id, s.key, s.pos, s.full)) {
      if (!v.paused) v.pause();
      ppAsk(o, s, false, s.pos);
    } else {
      ppSeek(v, s.pos);
      ppAsk(o, s, false, null);
    }
  }

  // A ping-pong pad played by hand.
  function ppTick(o, v) {
    const a = o.in;
    const b = outPoint(o);
    const L = b - a;
    v.loop = false;
    const s = ppState(o, a, b, v.currentTime);
    const now = MV.tempo.now();
    const dt = Math.max(0, (now - s.at) / 1000);
    s.at = now;
    const r = rate(o);
    const go = o.playing && running() && o.shown;
    if (Math.abs(v.playbackRate - r) > 0.001) v.playbackRate = r;
    if (s.u < L && !s.full) {
      // Forward from the player, keeping its frames.
      if (!v.seeking) {
        const t = v.currentTime;
        if (t < a - 0.05) { v.currentTime = a; s.u = 0; s.fill = { from: a, prev: a }; }
        else {
          s.u = P.clamp(t - a, 0, L);
          if (go) ppFill(o, s, t);
          if (t >= b - 0.005 || v.ended) { s.u = L; s.fill = null; } // the turn: from here on it goes back
        }
      }
      s.pos = ppFold(s, s.u);
      s.dir = 1;
      if (s.u < L) {
        ppAsk(o, s, go, null);
        if (go && v.paused) v.play().catch(() => {});
        else if (!go && !v.paused) v.pause();
        return;
      }
      if (!v.paused) v.pause();
    } else if (go) {
      // Backward (or forward from a full cache), on the clock at the clip's speed.
      s.u += dt * r;
    }
    if (s.u >= 2 * L) {
      s.u = L > 0 ? s.u % (2 * L) : 0;
      looped(o); // one there and back
      if (o.pp !== s || !o.shown) return; // the follow action changed things
      if (!s.full) {
        // Forward again from the player, from In.
        s.u = 0;
        s.pos = a;
        s.dir = 1;
        s.fill = { from: a, prev: a };
        v.currentTime = a;
        ppAsk(o, s, false, null);
        if (go && v.paused) v.play().catch(() => {});
        return;
      }
    }
    s.pos = ppFold(s, s.u);
    s.dir = s.u < L ? 1 : -1;
    ppShow(o, s, v);
  }

  // The arrangement plays a ping-pong block: f = { in, out, pos, dir, rate, run }.
  // Going forward it plays the player (and keeps its frames) until the cache is
  // full; going back, or forward from a full cache, it shows cached frames.
  // Paused or scrubbing, it seeks.
  function ppFollow(o, f, v, out) {
    const a = f.in;
    const b = out == null ? dur(o) : out;
    v.loop = false;
    const s = ppState(o, a, b, f.pos);
    s.pos = f.pos;
    s.dir = f.dir < 0 ? -1 : 1;
    s.u = s.dir < 0 ? (b - a) + (b - f.pos) : f.pos - a;
    const want = f.run && f.rate > 0;
    if (f.rate > 0 && Math.abs(v.playbackRate - f.rate) > 0.001) v.playbackRate = f.rate;
    if (!want) {
      s.fill = null;
      ppAsk(o, s, false, null);
      ppSeek(v, f.pos);
      return;
    }
    if (s.dir > 0 && !s.full) {
      if (!v.seeking && Math.abs(v.currentTime - f.pos) > 0.15) { v.currentTime = f.pos; s.fill = { from: f.pos, prev: f.pos }; }
      if (!v.seeking) ppFill(o, s, v.currentTime);
      ppAsk(o, s, true, null);
      if (v.paused) v.play().catch(() => {});
      return;
    }
    s.fill = null;
    ppShow(o, s, v);
  }

  // Where the object's picture is in its clip: a ping-pong object's folded
  // position, else its player's time.
  function posOf(o) {
    return o.pp && o.ppOut ? o.pp.pos : o.video.currentTime;
  }

  // The pad card scrubbed a showing ping-pong object to time t: forward from there.
  function ppScrub(o, t) {
    const s = o.pp;
    if (!s) return;
    s.u = P.clamp(t - s.a, 0, Math.max(0, s.b - s.a - 0.01));
    s.pos = s.a + s.u;
    s.dir = 1;
    s.fill = null;
  }

  // A crossfade that has run its time lets the old clip go. While it runs, the
  // old clip plays and pauses with the transport like the object's own.
  function fadeTick(o) {
    if (!o.fadeLen) return;
    if (fadeT(o) >= 1) { endFade(o); return; }
    const v = o.fadeVideo;
    if (!v || v === o.video) return;
    if (running() && v.paused) v.play().catch(() => {});
    else if (!running() && !v.paused) v.pause();
  }

  // The arrangement says what this object shows right now:
  //   { blank } or { entry, in, out, loop, pp, dir, rate, pos, run }
  //   (pp: ping-pong, pos already folded; dir +1 forward, -1 back)
  // Showing and hiding under the arrangement cut (no fade).
  function followTick(o, f) {
    if (f.blank) {
      o.blank = true;
      if (o.shown) setVis(o, false, true);
      if (o.clip && !o.video.paused) o.video.pause();
      return;
    }
    if (f.entry !== o.clip) { if (o.shown) fadeFrom(o, f.entry); setClip(o, f.entry); }
    if (!o.shown) setVis(o, true, true);
    const v = o.video;
    const d = dur(o);
    if (!d) return;
    const out = f.out >= d - 0.02 ? null : f.out;
    if (o.in !== f.in || o.out !== out) {
      o.in = f.in;
      o.out = out;
    }
    if (f.pp) { ppFollow(o, f, v, out); return; }
    o.pp = null;
    const whole = f.loop && f.in <= 0 && out == null;
    v.loop = whole;
    const want = f.run && f.rate > 0;
    if (f.rate > 0 && Math.abs(v.playbackRate - f.rate) > 0.001) v.playbackRate = f.rate;
    let off = Math.abs(v.currentTime - f.pos);
    if (f.loop) off = Math.min(off, Math.abs(f.out - f.in - off)); // just either side of the loop point is not "off"
    if (!v.seeking && off > (want ? 0.15 : 0.03)) v.currentTime = f.pos;
    if (want && v.paused) v.play().catch(() => {});
    else if (!want && !v.paused) v.pause();
    if (want && !o.clip.gen) watchdog(o, v, f.in, f.out);
    else o.wd = null;
  }

  // HSL to rgb 0..1, for the frame colour.
  // A key colour from hue and saturation (0..1), at full value.
  function hsv(h, s) {
    const f = (n) => { const k = (n + h * 6) % 6; return 1 - s * Math.max(0, Math.min(k, 4 - k, 1)); };
    return [f(5), f(3), f(1)];
  }
  // Hue and saturation (0..1) of an RGB colour (0..1), for the eyedropper.
  function hueSat(r, g, b) {
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
    if (mx <= 0 || d <= 0) return [0, 0];
    let h = mx === r ? (g - b) / d + (g < b ? 6 : 0) : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
    return [h / 6, d / mx];
  }

  function hsl(h, l) {
    const s = 0.78;
    const k = (n) => (n + h * 12) % 12;
    const a = s * Math.min(l, 1 - l);
    const f = (n) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
    return [f(0), f(8), f(4)];
  }

  // ---- sorting and batches --------------------------------------------------

  const byName = (a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });

  // Move pad objects to new places: moves is [[from, to], ...], every `to` empty
  // (or being moved away) afterwards. A learned MIDI note goes with its pad, as do
  // its region, mode, follow action and object.
  function movePads(moves) {
    const objs = moves.map(([from]) => pads[from]);
    for (const [from] of moves) pads[from] = null;
    const notes = {};
    moves.forEach(([from, to], k) => {
      pads[to] = objs[k];
      if (from !== to) notes['pad.' + (from + 1)] = 'pad.' + (to + 1);
    });
    if (Object.keys(notes).length && MV.midi && MV.midi.retarget) MV.midi.retarget(notes);
  }

  // Sort A–Z: every pad's contents in name order (numbers as numbers), packed
  // from pad 1, row by row. Each pad keeps its settings and object; the selected
  // pad follows its clip.
  function sortPads() {
    const list = [];
    pads.forEach((p, k) => { if (p) list.push(k); });
    list.sort((a, b) => byName(pads[a].clip, pads[b].clip) || a - b);
    const sel = pads[selPad];
    movePads(list.map((from, to) => [from, to]));
    if (sel) selPad = pads.indexOf(sel);
    shrink();
    savePads();
    paintPads();
    paintCard();
    if (sel) selectPad(selPad, true);
    gridChanged();
    if (MV.clips.onObjects) MV.clips.onObjects({ moved: true });
  }

  // Several files dropped on the page at once (not on a pad): the whole batch is
  // laid out in name order, so an old order remembered from an earlier drop cannot
  // come back. Files already on pads keep those pads' settings. The batch fills,
  // in reading order, the empty pads and the batch's own pads from the first
  // empty pad or the first of the batch's pads, whichever comes first (so one file
  // of the batch left far down the grid does not pull the whole batch down there);
  // other pads stay where they are. Returns the pads it landed on.
  function layOutBatch(files) {
    const byClip = new Map();
    for (const f of files) byClip.set(f.name, f); // the same name twice: the last one
    const names = Array.from(byClip.keys()).sort(byName);
    const entries = new Map(names.map((nm) => [nm, addToPool(byClip.get(nm))]));
    const had = new Map(); // name -> pad index it is on now
    pads.forEach((p, k) => { if (p && entries.has(p.clip) && !had.has(p.clip)) had.set(p.clip, k); });
    const empty = pads.indexOf(null);
    const start = Math.min(had.size ? Math.min(...had.values()) : Infinity, empty < 0 ? pads.length : empty);
    const sel = pads[selPad];
    // Free the batch's own pads, then take the first free places from start on.
    const held = new Map();
    for (const [nm, k] of had) { held.set(nm, pads[k]); pads[k] = null; }
    const slots = [];
    let from = start;
    while (slots.length < names.length) {
      const k = nextEmpty(from);
      slots.push(k);
      from = k + 1;
    }
    // Put the moved pads back where they were for a moment, so movePads can carry them.
    for (const [nm, k] of had) pads[k] = held.get(nm);
    const moves = [];
    names.forEach((nm, k) => { if (had.has(nm)) moves.push([had.get(nm), slots[k]]); });
    movePads(moves);
    // In name order: a new clip goes on its pad (the first shows if nothing shows).
    names.forEach((nm, k) => {
      const i = slots[k];
      if (!had.has(nm)) place(i, entries.get(nm), null);
      else if (playable(pads[i]) && !anyShown()) showPad(i);
    });
    if (sel && pads.indexOf(sel) >= 0) selPad = pads.indexOf(sel);
    shrink();
    if (moves.length && MV.clips.onObjects) MV.clips.onObjects({ moved: true });
    return slots;
  }

  // ---- pages ----------------------------------------------------------------

  function pageCount() { return Math.max(1, Math.ceil(rows() / PUSH_ROWS)); }

  // The rows the grid keeps for the page shown: the first page as ever (four rows
  // to start), a later one all eight, so its first row can scroll to the top and
  // every pad on Push is there.
  function pageRows() { return page ? (page + 1) * PUSH_ROWS : MIN_ROWS; }

  // The last page ▼ goes to: one empty page after the last row with anything on it.
  function maxPage() {
    let last = -1;
    for (let r = rows() - 1; r >= 0 && last < 0; r--) if (rowHas(r)) last = r;
    return last < 0 ? 0 : Math.floor(last / PUSH_ROWS) + 1;
  }

  // Show page n: the grid grows so the page has its rows (pageRows), the session
  // scrolls to its first row, Push plays it, and its lights are sent again.
  function setPage(n) {
    n = Math.max(0, Math.min(Math.round(n) || 0, Math.max(maxPage(), page)));
    const was = page;
    page = n;
    growTo(pageRows() * COLS);
    if (n < was) shrink();
    if (P.opt('ui.padPage', 0) !== n) P.setOpt('ui.padPage', n);
    paintPage();
    scrollToRow(n * PUSH_ROWS);
    if (n !== was) {
      gridChanged();
      paintCard();
    }
  }

  function paintPage() {
    if (!pageEl) return;
    const a = page * PUSH_ROWS * COLS + 1;
    const text = 'Pads ' + a + '–' + (a + PUSH_ROWS * COLS - 1);
    if (pageEl.textContent !== text) pageEl.textContent = text;
    pageEl.title = 'Page ' + (page + 1) + ' of ' + Math.max(pageCount(), page + 1) + ': the pads on Push now. ▲ / ▼ (PageUp / PageDown) turn the page.';
  }

  // Scroll the session so row r is at the top (as far as it can go); with
  // ifHidden, only if the row is not already in sight. Where the session does not
  // scroll itself (the narrow layouts), the page scrolls instead.
  function scrollToRow(r, ifHidden) {
    const u = padUi[r * COLS];
    const box = grid && grid.closest ? grid.closest('#session') : null;
    if (!u || !box) return;
    if (box.scrollHeight > box.clientHeight + 1) {
      const a = u.root.getBoundingClientRect(), b = box.getBoundingClientRect();
      if (ifHidden && a.top >= b.top && a.bottom <= b.bottom) return;
      box.scrollTop = a.top - b.top + box.scrollTop;
    } else if (u.root.scrollIntoView) {
      u.root.scrollIntoView({ block: 'nearest' });
    }
  }

  // Clips just landed on pads `list`: the page with the first one, scrolled to it,
  // and a note saying where they went.
  function showLanded(list) {
    if (!list.length) return;
    const lo = Math.min(...list), hi = Math.max(...list);
    const pg = Math.floor(lo / COLS / PUSH_ROWS);
    if (pg !== page) setPage(pg);
    scrollToRow(Math.floor(lo / COLS), true);
    say(list.length === 1 ? 'Clip on pad ' + (lo + 1) : list.length + ' clips on pads ' + (lo + 1) + '–' + (hi + 1));
  }

  MV.clips = {
    blends: BLENDS,
    readBlend,
    setBlendMenu,
    refillBlends,
    clipLabel,
    addGenerator,
    isGenerator: (name) => !!genId(name),
    onGenParams: null, // (object id) its generator settings were defined or changed (main.js shows them)
    genParams(id) { const o = objects.get(id); return o && o.genParams ? o.genParams.map((s) => id + '.gen.' + s.id) : []; },
    blendGroups: BLEND_GROUPS,
    fillBlends,
    say,
    chromaKey: CHROMA,
    keyIds: KEY,
    hsv,
    hueSat,
    frameStyles: FRAME_STYLES,
    cap: CAP,
    pool,
    xform: XFORM,
    look: LOOK,
    frameIds: FRAME,
    onTouch: null,   // (object id) a person operated that object's player
    onSelect: null,  // (pad index or null, object id or null) a pad or an object was selected
    onGrid: null,    // the grid grew or shrank by a row
    onObjects: null, // ({ added | removed: id, moved }) objects came, went or changed pads

    // opts: { fx, pads, preview, note, running() } — the grid, the preview's box and
    // the pane head's note; running() says whether the transport lets clips run.
    init(opts) {
      fx = opts.fx;
      running = opts.running;
      grid = opts.pads;
      noteEl = opts.note || null;
      P.button('scene.go', launchGo);
      P.button('scene.next', launchNext);
      P.button('clips.stop', stopAll);
      P.button('clips.sort', sortPads);
      const sort = document.getElementById('sortPads');
      if (sort) sort.addEventListener('click', () => P.target('clips.sort').fire());
      P.button('clips.pageUp', () => setPage(page - 1));
      P.button('clips.pageDown', () => setPage(page + 1));
      for (const [bid, tid] of [['padPageUp', 'clips.pageUp'], ['padPageDown', 'clips.pageDown']]) {
        const b = document.getElementById(bid);
        if (b) b.addEventListener('click', () => P.target(tid).fire());
      }
      pageEl = document.getElementById('padPage');
      const pg = P.opt('ui.padPage', 0);
      page = Number.isInteger(pg) && pg > 0 ? pg : 0;
      P.button('scene.auto', () => {
        P.setOpt('scene.auto', !P.opt('scene.auto', false));
        autoState.due = null;
      });
      P.define({ id: 'scene.autoEvery', label: 'Every', min: 1, max: 64, def: 8,
        fmt: (v) => Math.round(v) + (autoUnit() === 'bars' ? (Math.round(v) === 1 ? ' bar' : ' bars') : ' s') });
      buildCard();
      if (opts.preview) buildPreview(opts.preview);
      // Generator plugins are clips in the pool before the pads come back.
      syncGenerators();
      MV.plugins.onChange((what) => {
        if (!what.added && !what.removed && !what.replaced) { syncGenerators(); refillBlends(); paintPads(); paintCard(); return; }
        const pl = what.added || what.removed || what.replaced;
        if (pl.kind === 'generator') {
          syncGenerators();
          if (what.removed) for (const o of objects.values()) if (o.clip && o.clip.gen === pl.id && o.shown) hideObj(o, true);
        }
        if (pl.kind === 'blend') refillBlends();
        paintPads();
        paintCard();
      });
      restorePads(P.opt('pads', []));
      const was = P.opt('ui.pad', 0);
      selPad = Number.isInteger(was) && was < pads.length ? was : 0;
      selObj = pads[selPad] ? pads[selPad].obj : null;
      paintPads();
      paintCard();
      paintPage();
      if (page) requestAnimationFrame(() => scrollToRow(page * PUSH_ROWS));
    },

    // Is anything loaded on a pad.
    any() { return pads.some((p) => playable(p)); },
    // How many times a stuck video was kicked (see watchdog).
    get stalls() { return stalls; },
    // For the performance panel (perf.js): object id's clip name and its kicks.
    perfOf(id) { const o = objects.get(id); return o ? { clip: o.clip ? o.clip.name : null, gen: !!(o.clip && o.clip.gen), stalls: o.stalls || 0 } : null; },
    // Is any object showing.
    anyShown,

    // Put video files on pads, in name order (numbers counted as numbers, so
    // "clip 10" follows "clip 9").
    //   at { pad }  the first one goes on that pad (replacing its clip, keeping its
    //               object), the others on the following empty pads (a file already
    //               on a pad goes back there).
    //   no at       one file: back on its pad if it has one, else the first empty
    //               pad. Several: the batch is laid out in name order (layOutBatch).
    addFiles(files, at) {
      files = Array.from(files).sort((a, b) => byName(a.name, b.name));
      if (!files.length) return;
      let last = null;
      let landed = [];
      if (!at && files.length > 1) {
        landed = layOutBatch(files);
        last = landed[landed.length - 1];
      } else {
        let first = true;
        let from = 0;
        for (const file of files) {
          const entry = addToPool(file);
          let i = first && at && at.pad != null ? at.pad : -1;
          first = false;
          if (i < 0) {
            i = pads.findIndex((p) => p && p.clip === file.name);
            if (i >= 0) {
              if (!anyShown()) showPad(i);
              last = i;
              landed.push(i);
              continue;
            }
          }
          if (i < 0) i = nextEmpty(from);
          place(i, entry, null);
          last = i;
          landed.push(i);
          from = i + 1;
        }
      }
      savePads();
      paintPads();
      if (last != null && (at || !padOf(selPad))) selectPad(last, !at);
      paintCard();
      showLanded(landed);
      paintPage();
    },

    // The page of the grid shown (and on Push), from 0; setPage(n) turns to it.
    get page() { return page; },
    setPage,
    maxPage,

    // Sort A–Z (the button in the pane head, the palette's "Sort pads by name").
    sortPads,

    // What a pad carries when it is dragged out (to the arrangement), or null for
    // an empty pad: { clip, in, out, mode: 'loop'|'pingpong'|'oneshot'|'gate', obj, pad }.
    // out is in seconds (the clip's length for a whole clip, null while unknown).
    dragData(i) {
      const p = pads[i];
      if (!p) return null;
      const d = padDur(p);
      return { clip: p.clip, in: p.in, out: p.out != null ? p.out : d || null, mode: p.mode, obj: p.obj, pad: i };
    },

    tick() {
      for (const o of objects.values()) tick(o);
      autoTick();
      if (MV.perf && MV.perf.on) MV.perf.go('thumbs'); // the performance panel's stages (perf.js)
      thumbs(performance.now());
      paintLit();
      paintCardHead();
      previewTick();
    },

    // The Clips pane was opened or closed (thumbnails stop while it is closed).
    setShowing(on) { showing = !!on; },

    // What fx.frame() needs for every object (main.js adds each one's chain).
    state() {
      const v = P.values;
      const out = [];
      for (const o of objects.values()) {
        const s = o.state;
        const id = o.id;
        const vis = o.blank ? 0 : visValue(o);
        s.show = !!o.clip && vis > 0.0005;
        s.pp = o.ppOut;
        s.alpha = vis * v[id + '.opacity'];
        s.fade = fadeT(o);
        s.mode = P.opt(id + '.blend', 0);
        s.d3 = !!P.opt(id + '.3d', 0); // 3D layer, or flat on the picture (layers.js)
        s.bright = v[id + '.bright'];
        s.contrast = v[id + '.contrast'];
        s.sat = v[id + '.sat'];
        s.hue = v[id + '.hue'];
        s.x = v[id + '.x'];
        s.y = v[id + '.y'];
        s.z = v[id + '.z'];
        s.rx = v[id + '.rx'];
        s.ry = v[id + '.ry'];
        s.rz = v[id + '.rz'];
        s.scale = v[id + '.scale'];
        const f = s.frame;
        f.on = v[id + '.frame.on'] >= 0.5;
        f.style = v[id + '.frame.style'];
        f.width = v[id + '.frame.width'];
        f.px = v[id + '.frame.px'];
        f.shadow = v[id + '.frame.shadow'];
        f.col = hsl(v[id + '.frame.hue'], v[id + '.frame.light']);
        // A frame plugin's style, when one is chosen (plugins.js): its id and settings.
        f.plugin = P.opt(id + '.frame.plugin', null);
        f.pp = f.plugin ? MV.plugins.values(f.plugin) : null;
        // A blend plugin's settings; a generator's (fx.js draws it on the object's clock).
        s.bpp = typeof s.mode === 'string' ? MV.plugins.values(s.mode.slice(7)) : null;
        if (o.clip && o.clip.gen) {
          const g = s.gen || (s.gen = { p: {} });
          for (const q of o.genParams || []) g.p[q.id] = v[id + '.gen.' + q.id];
          g.pat = o.genOf && o.genOf.pattern ? P.opt(id + '.gen.pat', null) : null; // its dither pattern's name (main.js's menu)
        } else s.gen = null;
        // The chroma key, while the blend is Chroma key (fx.js keys before the frame pass).
        if (s.mode === CHROMA) {
          const k = s.key || (s.key = {});
          k.col = hsv(v[id + '.key.hue'], v[id + '.key.sat']);
          k.sim = v[id + '.key.sim'];
          k.soft = v[id + '.key.soft'];
          k.spill = v[id + '.key.spill'];
        } else s.key = null;
        out.push(s);
      }
      return out;
    },

    // What an object is doing right now, in the terms the arrangement records.
    // pp: a ping-pong pad (time is then the folded position, dir +1 or -1).
    // rate 0 means paused. ready is false until the clip's length is known, and
    // while the object is hidden (a gap in its track).
    describe(id) {
      const o = objects.get(id);
      if (!o) return { ready: false };
      const d = dur(o);
      if (!d || o.error || !o.shown) return { ready: false };
      const p = pads[padIndexOf(id)];
      return {
        ready: true,
        clip: o.name,
        rate: o.playing ? rate(o) : 0,
        loop: !p || p.mode !== 'oneshot',
        pp: !!p && p.mode === 'pingpong',
        dir: o.pp && o.ppOut ? o.pp.dir : 1,
        in: o.in,
        out: outPoint(o),
        time: posOf(o),
        seeking: o.video.seeking,
      };
    },

    // Get a clip's player for an object loading ahead of the moment it is needed.
    prepare(name, id, time) {
      const entry = pool.get(name);
      if (!entry || entry.error || entry.videos[id] || !objects.has(id)) return;
      videoFor(entry, id).currentTime = time;
    },

    repaint() {
      paintPads();
      paintCard();
    },

    // MIDI: 'pad.<n>' is pad n (from 1), 'scene.<n>' launches row n.
    // note(num, device) is the pad an unmapped note plays: on a Push, by its place
    // in the Session-view layout on the page shown; elsewhere pad k is note 36 + k.
    // cc(num, device) is the scene an unmapped Push scene button launches (a row
    // of the page shown).
    target(id) {
      let m = /^pad\.(\d+)$/.exec(id);
      if (m) {
        const i = parseInt(m[1], 10) - 1;
        if (i < 0 || i >= pads.length) return null;
        return { type: 'pad', press: () => press(i), release: () => release(i) };
      }
      m = /^scene\.(\d+)$/.exec(id);
      if (m) {
        const r = parseInt(m[1], 10) - 1;
        if (r < 0 || r >= rows()) return null;
        return { type: 'pad', press: () => launch(r), release: () => {} };
      }
      return null;
    },
    note(num, device) {
      let i = num - BASE_NOTE;
      if (isPush(device)) {
        const k = num - PUSH_NOTE;
        const c = k & 7;
        if (k < 0 || k >= PUSH_ROWS * 8 || c >= COLS) return null; // Push's right four columns: free for later
        i = (page * PUSH_ROWS + PUSH_ROWS - 1 - (k >> 3)) * COLS + c;
      }
      if (i < 0 || i >= pads.length || MV.midi.describe('pad.' + (i + 1))) return null;
      return 'pad.' + (i + 1);
    },
    cc(num, device) {
      if (!isPush(device)) return null;
      const k = PUSH_SCENE_CC - num;
      const r = page * PUSH_ROWS + k;
      if (k < 0 || k >= PUSH_ROWS || r >= rows() || MV.midi.describe('scene.' + (r + 1))) return null;
      return 'scene.' + (r + 1);
    },

    // How a pad's or scene's light on a controller should look (see midi.js). A
    // pad's state carries its slot's colour key ('playing.2', colours.js): bright
    // while its object shows, dim while it is hidden.
    light(id) {
      let m = /^pad\.(\d+)$/.exec(id);
      if (m) {
        const i = parseInt(m[1], 10) - 1;
        const p = pads[i];
        if (!p) return 'empty';
        if (!playable(p)) return 'missing';
        const ck = '.' + slotKey(i);
        if (queuedNow.pads.has(i)) return 'queued' + ck;
        return (litNow.has(i) ? 'playing' : 'loaded') + ck;
      }
      m = /^scene\.(\d+)$/.exec(id);
      if (m) {
        const r = parseInt(m[1], 10) - 1;
        if (r >= rows() || !rowHas(r)) return 'empty';
        if (queuedNow.scenes.has(r)) return 'queued';
        return r === launched ? 'launched' : r === cued ? 'cued' : 'clips';
      }
      return null;
    },

    launchScene,
    cue,
    go,
    next,
    stopAll,
    // The quantised ways in: as a hand on the pad, the scene button, Go and Next.
    press,
    launch,
    launchGo,
    launchNext,
    followTarget,
    get autoDue() { return autoState.due; },
    get cued() { return cued; },
    get launched() { return launched; },
    // For tests: how many preview players are running.
    previewPlaying() { return preview.players.filter((v) => v && !v.paused).length; },

    card: () => card.root,
    get selectedPad() { return selPad; },
    get selectedObject() { return selObj; },
    selectPad,
    selectObject,

    // Objects: by id, the one of a pad, the pad of one, every one in pad order.
    object(id) { return objects.get(id) || null; },
    objectAt(i) { return objectOf(pads[i]); },
    padOf: padIndexOf,
    colourKey: colourKeyOf,
    slotKey,
    objectIds() {
      return pads.map((p) => p && p.obj).filter((id) => id && objects.has(id));
    },
    // Is the object showing (or still fading out).
    visible(id) { const o = objects.get(id); return !!o && !!o.clip && !o.blank && visValue(o) > 0.0005; },
    shownIds() { return Array.from(objects.values()).filter((o) => o.shown).map((o) => o.id); },
    // A label for an object: 'Object 3 · clip.mp4'.
    objectName(id) {
      const o = objects.get(id);
      const i = padIndexOf(id);
      const clip = i >= 0 && pads[i] ? pads[i].clip : o ? o.name : '';
      return 'Object ' + String(id).slice(1) + (clip ? ' · ' + clipLabel(clip) : '');
    },
    // The pool name of what an object holds (its pad's clip), or ''.
    clipOf(id) {
      const o = objects.get(id);
      const i = padIndexOf(id);
      return i >= 0 && pads[i] ? pads[i].clip : o && o.clip ? o.clip.name : '';
    },
    show(id) { const i = padIndexOf(id); if (i >= 0) showPad(i); },
    hide(id) { const o = objects.get(id); if (o) hideObj(o); },
    toggle(id) { const o = objects.get(id); if (o) toggleObj(o); },
    resetTransform,

    // For tests.
    get pads() { return pads; },
    // For tests: an object's ping-pong state { u, pos, dir, full, key } (null if none).
    ppState(id) { const o = objects.get(id); return o && o.pp ? { u: o.pp.u, pos: o.pp.pos, dir: o.pp.dir, full: o.pp.full, key: o.pp.key } : null; },
    showPad,
    // For randomize.js: what a playable pad holds ({ obj, clip, gen, dur, in, out,
    // mode }), or null; and setting its region and mode as the pad card does.
    padInfo(i) {
      const p = pads[i];
      if (!playable(p)) return null;
      const e = padEntry(p);
      return { obj: p.obj, clip: p.clip, gen: !!e.gen, dur: e.dur || 0, in: p.in, out: p.out, mode: p.mode };
    },
    setRegion(i, a, b, mode) {
      const p = pads[i];
      if (!p) return;
      p.in = a;
      p.out = b;
      if (mode && MODES.some((m) => m.id === mode) && !(mode === 'pingpong' && padEntry(p) && padEntry(p).gen)) p.mode = mode;
      padChanged(p);
    },
    release,
    restorePads,
    restoreFiles,
    clearPad,
    act,
  };
})();
