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
  const rows = {};
  const buttons = {};
  const fired = {};

  function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

  let saveTimer = 0;
  function saveSoon() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      try { localStorage.setItem(LS, JSON.stringify({ values, opts })); } catch (e) { /* private window */ }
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
    values[id] = clamp(v, p.min, p.max);
    const row = rows[id];
    if (row) {
      row.range.value = norm(id, values[id]);
      row.out.textContent = p.fmt(values[id]);
    }
    saveSoon();
  }

  function set(id, v) {
    apply(id, v);
    if (MV.params.onSet) MV.params.onSet(id, values[id]);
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
    clamp,
    norm,
    denorm,
    set,
    apply,
    onSet: null,   // (id, value) after a person or controller changed a slider
    onOpt: null,   // (key, value) after a person or controller changed a switch or choice
    learnDot,

    define(spec) {
      specs[spec.id] = spec;
      const v = savedValues[spec.id];
      values[spec.id] = typeof v === 'number' && isFinite(v) ? clamp(v, spec.min, spec.max) : spec.def;
      return spec;
    },

    // An effect instance was removed: its sliders go, and so do their saved
    // values, so an instance added again later starts from the defaults. MIDI
    // mappings and automation lanes for the id are kept elsewhere and simply wait.
    undefine(id) {
      delete specs[id];
      delete values[id];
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

      const mod = document.createElement('div');
      mod.className = 'mod';
      const dot = document.createElement('i');
      mod.appendChild(dot);

      row.append(label, out, learnDot(id, p.label), range, mod);
      rows[id] = { row, range, out, dot };
      // Only paints the row: building one (an effect just added) is not a move to record.
      apply(id, values[id]);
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
      if (specs[id]) return { type: 'slider', get: () => norm(id, values[id]), set: (n) => set(id, denorm(id, n)) };
      if (buttons[id]) return { type: 'button', fire: () => { fired[id] = performance.now(); buttons[id](); } };
      return null;
    },

    firedAt(id) { return fired[id] || -1e9; },
  };
})();
