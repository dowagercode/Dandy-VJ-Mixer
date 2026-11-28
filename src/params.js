// Parameter registry. Every slider on the page is declared here, so saving,
// MIDI learn and the slider rows all work the same way wherever the slider sits.
//
//   define({ id, label, min, max, def, fmt })  declare a slider
//   row(id)                                    build its DOM row (label, value, learn dot, slider)
//   set(id, v) / reset(id)                     change it (clamps, redraws, saves)
//   button(id, fire)                           declare something a pad or button can trigger
//   undefine(id) / unbutton(id)                forget a slider or button (an effect that was removed)
//   opt(key, def) / setOpt(key, v)             saved switches and choices (not sliders)
//   apply(id, v) / applyOpt(key, v)            the same changes made by played-back automation
//   target(id)                                 what MIDI drives: slider or button
//   firedAt(id)                                when a button last fired through target(), for its light
//   buttonIds()                                every declared button (the command palette lists them)
//
// Base and effective values. base[id] is the slider's own value: what a hand, MIDI,
// automation and recording move, what is saved. values[id] is what the picture,
// the Push screen and the readouts use: the base plus whatever modulation (LFOs,
// macros, the audio bands; src/mod.js) adds this frame. With nothing modulating an
// id the two are the same. mod.js writes values[] once a frame through modulate();
// it never writes base. A slider owned by a macro is locked: set() leaves it alone
// and it follows its macro.
(function () {
  const MV = (window.MV = window.MV || {});
  const LS = 'mv.mixer.v1';

  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(LS)) || {}; } catch (e) { /* start fresh */ }
  const savedValues = saved.values || {};
  const opts = saved.opts || {};
  if (saved.bassTarget && !('bassTarget' in opts)) opts.bassTarget = saved.bassTarget; // older saves

  const specs = {};
  const values = {};
  const base = {};
  const modded = {};  // id -> true while modulation moves values[id] away from base
  let version = 0;    // goes up as sliders are defined and forgotten (mod.js caches by it)
  const rows = {};
  const buttons = {};
  const fired = {};

  function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

  let saveTimer = 0;
  let frozen = false; // New (session.js) wrote the fresh state: nothing more is saved before the reload
  function saveSoon() {
    if (frozen) return;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      try { localStorage.setItem(LS, JSON.stringify({ values: base, opts })); } catch (e) { /* private window */ }
    }, 300);
  }

  // A slider can have an anchor (a resting value, e.g. zoom 1 or rotate 0) and a
  // curve. With a curve the travel near the anchor is fine and gets coarse towards
  // the ends, so a range can reach extremes without making small moves twitchy.
  // The anchor sits at the slider's left end if it is the minimum, the right end if
  // it is the maximum, and in the middle otherwise.
  function anchorAt(p) { return p.anchor === p.min ? 0 : p.anchor === p.max ? 1 : 0.5; }
  function norm(id, v) {
    const p = specs[id];
    if (!p.curve) return (v - p.min) / (p.max - p.min);
    const a = anchorAt(p), k = 1 / p.curve;
    v = clamp(v, p.min, p.max);
    if (v >= p.anchor) return p.max === p.anchor ? a : a + (1 - a) * Math.pow((v - p.anchor) / (p.max - p.anchor), k);
    return a - a * Math.pow((p.anchor - v) / (p.anchor - p.min), k);
  }
  function denorm(id, n) {
    const p = specs[id];
    n = clamp(n, 0, 1);
    if (!p.curve) return p.min + n * (p.max - p.min);
    const a = anchorAt(p);
    if (n >= a) return a === 1 ? p.max : p.anchor + (p.max - p.anchor) * Math.pow((n - a) / (1 - a), p.curve);
    return p.anchor - (p.anchor - p.min) * Math.pow((a - n) / a, p.curve);
  }

  // apply() is how recorded automation moves a slider; set() is a person (or a
  // controller) moving it, which the arrangement may want to record.
  function apply(id, v) {
    const p = specs[id];
    base[id] = clamp(v, p.min, p.max);
    // A modulated slider's value follows at once, with this frame's modulation on top.
    if (!modded[id]) values[id] = base[id];
    else if (MV.mod) MV.mod.refresh(id);
    paint(id);
    saveSoon();
  }

  // The row shows the slider where its base is (or where its macro puts it), the
  // readout and the marker the effective value.
  function paint(id) {
    const row = rows[id];
    if (!row) return;
    const p = specs[id];
    const own = MV.mod && MV.mod.heldAt ? MV.mod.heldAt(id) : null;
    const n = own != null ? own : norm(id, base[id]);
    if (row.shown !== n) { row.shown = n; row.range.value = n; }
    const text = p.fmt(values[id]);
    if (row.text !== text) { row.text = text; row.out.textContent = text; }
  }

  function set(id, v) {
    if (MV.mod && MV.mod.ownerOf && MV.mod.ownerOf(id)) return; // locked: its macro moves it
    apply(id, v);
    if (MV.params.onSet) MV.params.onSet(id, base[id]);
  }

  // mod.js, once a frame: the effective value of a modulated id (v), or null when
  // nothing modulates it any more (back to its base). marker: slider travel of the
  // effective value for the row's marker, or null to hide it.
  function modulate(id, v) {
    const p = specs[id];
    if (!p) return;
    if (v == null) { delete modded[id]; values[id] = base[id]; }
    else { modded[id] = true; values[id] = clamp(v, p.min, p.max); }
    paint(id);
  }

  // A typed value is in the units the slider shows: "50" on a slider that shows
  // "50%" means 0.5. The scale is worked out from the slider's own format, by
  // comparing the number it shows for a value with the value itself.
  function shownNumber(text) {
    const m = /[-+]?\d*[.,]?\d+(e[-+]?\d+)?/i.exec(String(text));
    return m ? parseFloat(m[0].replace(',', '.')) : NaN;
  }
  function displayScale(p) {
    for (const v of [p.max, p.min, p.def]) {
      if (!v) continue;
      const s = shownNumber(p.fmt(v)) / v;
      if (isFinite(s) && s !== 0) return s;
    }
    return 1;
  }

  // Type a value into a slider's row: a box takes the place of its value readout.
  // Return sets it, Esc or clicking away leaves it as it was.
  function editValue(id, first) {
    const r = rows[id];
    const p = specs[id];
    if (!r || !p || r.editing) return;
    const box = document.createElement('input');
    box.type = 'text';
    box.className = 'valedit';
    box.inputMode = 'decimal';
    box.setAttribute('aria-label', p.label + ' value');
    const scale = displayScale(p);
    box.value = first != null ? first : String(+(base[id] * scale).toPrecision(6));
    r.editing = box;
    r.out.hidden = true;
    r.out.after(box);
    box.focus();
    if (first == null) box.select();
    else box.setSelectionRange(box.value.length, box.value.length);
    let done = false;
    const close = (commit) => {
      if (done) return;
      done = true;
      if (commit) {
        const n = shownNumber(box.value);
        if (isFinite(n)) {
          set(id, n / scale);
          if (MV.midi) MV.midi.touched(id);
        }
      }
      box.remove();
      r.out.hidden = false;
      r.editing = null;
      if (commit != null) r.range.focus();
    };
    box.addEventListener('keydown', (e) => {
      e.stopPropagation(); // keys here are typing, never shortcuts
      if (e.key === 'Enter') { e.preventDefault(); close(true); }
      else if (e.key === 'Escape') { e.preventDefault(); close(false); }
    });
    box.addEventListener('blur', () => close(null));
  }

  function learnDot(id, label) {
    const dot = document.createElement('button');
    dot.className = 'learn';
    dot.dataset.learn = id;
    dot.setAttribute('aria-label', 'MIDI learn: ' + label);
    return dot;
  }

  MV.params = {
    specs,
    values,
    base,
    clamp,
    norm,
    denorm,
    set,
    apply,
    modulate,
    paint,
    get version() { return version; },
    onSet: null,   // (id, value) after a person or controller changed a slider
    onOpt: null,   // (key, value) after a person or controller changed a switch or choice
    learnDot,

    define(spec) {
      specs[spec.id] = spec;
      const v = savedValues[spec.id];
      base[spec.id] = values[spec.id] = typeof v === 'number' && isFinite(v) ? clamp(v, spec.min, spec.max) : spec.def;
      delete modded[spec.id];
      version++;
      return spec;
    },

    // An effect instance was removed: its sliders go, and so do their saved
    // values, so an instance added again later starts from the defaults. MIDI
    // mappings and automation lanes for the id are kept elsewhere and simply wait.
    undefine(id) {
      delete specs[id];
      delete values[id];
      delete base[id];
      delete modded[id];
      version++;
      delete rows[id];
      delete savedValues[id];
      saveSoon();
    },

    reset(id) {
      set(id, specs[id].def);
      if (MV.midi) MV.midi.touched(id);
    },

    row(id) {
      const p = specs[id];
      const row = document.createElement('div');
      row.className = 'row';

      const label = document.createElement('label');
      label.textContent = p.label;
      label.htmlFor = 'p-' + id;

      const out = document.createElement('output');

      const range = document.createElement('input');
      range.type = 'range';
      range.id = 'p-' + id;
      range.min = 0;
      range.max = 1;
      range.step = 0.001;
      range.title = 'Double-click to reset';
      range.addEventListener('input', () => {
        set(id, denorm(id, parseFloat(range.value)));
        if (MV.midi) MV.midi.touched(id);
      });
      range.addEventListener('dblclick', () => this.reset(id));
      // With the slider focused (clicked): Delete or Backspace puts it back to its
      // default, and typing a number opens a box for the value; Return sets it.
      range.addEventListener('keydown', (e) => {
        if (e.metaKey || e.ctrlKey || e.altKey || document.body.classList.contains('mapping')) return;
        if (e.key === 'Delete' || e.key === 'Backspace') {
          e.preventDefault();
          e.stopPropagation(); // not also the arrangement's block delete
          this.reset(id);
        } else if (/^[0-9.,+-]$/.test(e.key)) {
          e.preventDefault();
          e.stopPropagation();
          editValue(id, e.key);
        }
      });

      const mod = document.createElement('div');
      mod.className = 'mod';
      const dot = document.createElement('i');
      mod.appendChild(dot);

      out.title = 'Click to type a value';
      out.addEventListener('click', () => { if (!document.body.classList.contains('mapping')) editValue(id, null); });

      row.append(label, out, learnDot(id, p.label), range, mod);
      rows[id] = { row, range, out, dot, label };
      paint(id);
      if (MV.mod && MV.mod.rowMade) MV.mod.rowMade(id);
      return row;
    },

    rowParts(id) { return rows[id]; },

    button(id, fire) { buttons[id] = fire; },
    // Every button id declared so far (for the command palette).
    buttonIds() { return Object.keys(buttons); },
    unbutton(id) { delete buttons[id]; },
    // Forget a saved switch or choice (a removed effect's On switch or pattern).
    dropOpt(key) {
      delete opts[key];
      saveSoon();
    },

    opt(key, def) { return key in opts ? opts[key] : def; },
    setOpt(key, v) {
      opts[key] = v;
      saveSoon();
      if (this.onOpt) this.onOpt(key, v);
    },
    applyOpt(key, v) {
      opts[key] = v;
      saveSoon();
    },

    target(id) {
      if (specs[id]) return { type: 'slider', get: () => norm(id, base[id]), set: (n) => set(id, denorm(id, n)) };
      if (buttons[id]) return { type: 'button', fire: () => { fired[id] = performance.now(); buttons[id](); } };
      return null;
    },

    firedAt(id) { return fired[id] || -1e9; },

    // New (session.js): a copy of what would be saved now, and an end to saving
    // (the page is about to reload with what New wrote).
    snapshot() { return JSON.parse(JSON.stringify({ values: base, opts })); },
    stopSaving() { clearTimeout(saveTimer); frozen = true; },
  };
})();
