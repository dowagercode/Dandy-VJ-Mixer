// Arrangement: a timeline that follows the song.
//
//   blocks  what each of the four video channels shows, and when:
//           { ch, start, end, clip, offset, rate, loop, in, out }
//           At song time t the clip is at offset + (t - start) * rate, wrapped into
//           in..out if it loops. rate 0 is a held frame.
//   lanes   automation, one per slider or switch: [[time, value], ...]
//
// Record writes down what you do while the song plays: which clip is on which
// channel and how it is playing (blocks), and every slider and switch you move
// (lanes). Only what you touch is rewritten; everything else keeps playing back.
// With Follow on, the arrangement drives the clip players and the sliders.
(function () {
  const MV = window.MV;
  const P = MV.params;
  const N = 4;
  const LS = 'mv.arr.';
  const MAX_UNDO = 30;

  let arr = { blocks: [], lanes: {} };
  let follow = true;
  let armed = false;
  let pass = null;      // while recording: { live: [per channel], open: [block per channel], latch: { id: { at, v } } }
  let lastT = null;
  let lastNow = 0;
  let fileHandle = null; // the file Save writes back to, where the browser allows that
  let openInput = null;
  let note = null;
  let range = null;      // selected stretch of song time [from, to], or null
  let songKey = null;
  let undo = [];
  let sel = null;       // selected block
  let view = { t0: 0, span: 60 };
  let dirty = true;
  let ui = null;
  let repaintPage = () => {};
  const laneRows = new Map();
  const followState = [];
  for (let i = 0; i < N; i++) followState.push({});

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  // ---- what can be automated ------------------------------------------------

  // Clip speed is not a lane: it is part of each block, so clip positions stay exact.
  // Effect sliders and switches (src/effects.js) are known by their ids even while
  // no effect in a chain has them, so their lanes are kept (see live()).
  function kind(id) {
    if (P.specs[id]) return /\.speed$/.test(id) ? null : 'slider';
    const fx = MV.effects.kindOf(id);
    if (fx) return fx;
    if (/^c\d\.(bypass|solo)$/.test(id)) return 'toggle';
    if (/^c\d\.blend$/.test(id)) return 'choice';
    return null;
  }

  // Can this lane play and be shown right now? A lane of an effect that was taken
  // out of its chain is kept in the arrangement but hidden and silent until an
  // effect with those ids is added again.
  function live(id) {
    const p = MV.effects.parse(id);
    return p ? MV.effects.live(id) : !!kind(id);
  }

  function label(id) {
    const fx = MV.effects.label(id);
    if (fx) return fx;
    const m = /^c(\d)\.(.+)$/.exec(id);
    if (m) {
      const what = m[2] === 'blend' ? 'Blend' : m[2] === 'bypass' ? 'Bypass' : m[2] === 'solo' ? 'Solo' : P.specs[id] ? P.specs[id].label : m[2];
      return 'Clip ' + m[1] + ' ' + what;
    }
    if (id === 'bassAmt') return 'Bass amount';
    if (id === 'midAmt') return 'Mid amount';
    if (id === 'highAmt') return 'High amount';
    if (id === 'out.fps') return 'Frame rate';
    if (id === 'xfade') return 'Crossfader';
    if (id === 'scene.autoEvery') return 'Autopilot every';
    return P.specs[id] ? P.specs[id].label : id;
  }

  function allIds() {
    const ids = Object.keys(P.specs).filter(kind);
    ids.push(...MV.effects.switchIds());
    for (let n = 1; n <= N; n++) ids.push('c' + n + '.bypass', 'c' + n + '.solo', 'c' + n + '.blend');
    return ids;
  }

  const steps = () => MV.clips.blends.length - 1;
  function toNorm(id, v) {
    const k = kind(id);
    return k === 'slider' ? P.norm(id, v) : k === 'toggle' ? (v ? 1 : 0) : v / steps();
  }
  function fromNorm(id, n) {
    const k = kind(id);
    n = P.clamp(n, 0, 1);
    return k === 'slider' ? P.denorm(id, n) : k === 'toggle' ? (n >= 0.5 ? 1 : 0) : Math.round(n * steps());
  }
  function current(id) {
    const k = kind(id);
    if (k === 'slider') return P.values[id];
    if (k === 'toggle') return P.opt(id, !!MV.effects.switchDefault(id)) ? 1 : 0;
    return P.opt(id, 0);
  }
  function applyValue(id, v) {
    const k = kind(id);
    if (k === 'slider') {
      if (Math.abs(P.values[id] - v) < 1e-9) return;
      P.apply(id, v);
      MV.midi.touched(id); // a mapped knob has to pick the slider up again
    } else if (current(id) !== v) {
      P.applyOpt(id, k === 'toggle' ? !!v : v);
      repaintPage();
    }
  }

  // ---- lanes ----------------------------------------------------------------

  // Index of the last point at or before t, or -1.
  function before(lane, t) {
    let lo = 0;
    let hi = lane.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (lane[mid][0] <= t) lo = mid + 1;
      else hi = mid;
    }
    return lo - 1;
  }

  function evalLane(id, t) {
    const lane = arr.lanes[id];
    const i = before(lane, t);
    if (i < 0) return lane[0][1];
    if (i >= lane.length - 1 || kind(id) !== 'slider') return lane[i][1];
    const a = lane[i];
    const b = lane[i + 1];
    return b[0] === a[0] ? b[1] : a[1] + ((b[1] - a[1]) * (t - a[0])) / (b[0] - a[0]);
  }

  function insertPoint(lane, t, v) {
    const i = before(lane, t) + 1;
    lane.splice(i, 0, [t, v]);
    return i;
  }

  // Remove points with a < time <= b.
  function removeRange(lane, a, b) {
    const i = before(lane, a) + 1;
    const j = before(lane, b) + 1;
    if (j > i) lane.splice(i, j - i);
  }

  // Drop points that sit on the line between their neighbours (within eps of the range).
  function thin(id, eps) {
    const lane = arr.lanes[id];
    if (!lane || lane.length < 3 || !live(id)) return; // a waiting lane has no slider to measure against
    if (kind(id) !== 'slider') {
      arr.lanes[id] = lane.filter((p, i) => i === 0 || p[1] !== lane[i - 1][1]);
      return;
    }
    const keep = new Uint8Array(lane.length);
    keep[0] = keep[lane.length - 1] = 1;
    const stack = [[0, lane.length - 1]];
    while (stack.length) {
      const [a, b] = stack.pop();
      let worst = 0;
      let at = -1;
      const pa = lane[a];
      const pb = lane[b];
      for (let i = a + 1; i < b; i++) {
        const p = lane[i];
        const line = pb[0] === pa[0] ? pa[1] : pa[1] + ((pb[1] - pa[1]) * (p[0] - pa[0])) / (pb[0] - pa[0]);
        const d = Math.abs(toNorm(id, p[1]) - toNorm(id, line));
        if (d > worst) { worst = d; at = i; }
      }
      if (worst > eps) {
        keep[at] = 1;
        stack.push([a, at], [at, b]);
      }
    }
    arr.lanes[id] = lane.filter((p, i) => keep[i]);
  }

  function smooth(id) {
    const lane = arr.lanes[id];
    if (!lane || lane.length < 3 || kind(id) !== 'slider') return;
    const out = lane.map((p, i) => {
      let sum = 0;
      let n = 0;
      for (let k = Math.max(0, i - 2); k <= Math.min(lane.length - 1, i + 2); k++) { sum += lane[k][1]; n++; }
      return [p[0], sum / n];
    });
    arr.lanes[id] = out;
    thin(id, 0.01);
  }

  // A slider or switch was moved by hand while recording.
  function write(id, v) {
    if (!pass || !kind(id) || !live(id)) return;
    const t = MV.audio.time;
    const lane = arr.lanes[id] || (arr.lanes[id] = []);
    let L = pass.latch[id];
    if (!L) {
      // First touch: pin the old curve just before, so the new move starts from a step, not a long ramp.
      if (lane.length && kind(id) === 'slider') insertPoint(lane, Math.max(0, t - 0.001), evalLane(id, t));
      L = pass.latch[id] = { at: t, v };
      syncLaneRows();
    }
    removeRange(lane, L.at, t);
    insertPoint(lane, t, v);
    L.at = t;
    L.v = v;
    dirty = true;
  }

  // ---- blocks ---------------------------------------------------------------

  function pos(b, t) {
    const x = b.offset + (t - b.start) * b.rate;
    if (!b.loop) return Math.min(x, b.out);
    const len = b.out - b.in;
    if (len <= 0) return b.in;
    return b.in + ((((x - b.in) % len) + len) % len);
  }

  function blockAt(ch, t) {
    for (const b of arr.blocks) if (b.ch === ch && b.start <= t && t < b.end) return b;
    return null;
  }

  // Clear the time a..b on a channel, trimming or splitting whatever is there.
  function cut(ch, a, b, except) {
    if (b <= a) return;
    const out = [];
    for (const k of arr.blocks) {
      if (k === except || k.ch !== ch || k.end <= a || k.start >= b) { out.push(k); continue; }
      if (k.start < a) out.push(Object.assign({}, k, { end: a }));
      if (k.end > b) out.push(Object.assign({}, k, { start: b, offset: pos(k, b) }));
      if (sel === k) sel = null;
    }
    arr.blocks = out;
  }

  // Move the automation of one channel (lanes 'c<n>.…') from the time a..b by d
  // seconds, so a block that is dragged takes its moves with it. What was at the
  // new place is replaced; values either side of it are pinned so they stay as they were.
  function moveLanes(ch, a, b, d) {
    if (!d) return;
    const prefix = 'c' + (ch + 1) + '.';
    for (const id of Object.keys(arr.lanes)) {
      if (!id.startsWith(prefix)) continue;
      const lane = arr.lanes[id];
      const i = before(lane, a - 1e-9) + 1;
      const j = before(lane, b - 1e-9) + 1;
      if (j <= i) continue; // nothing recorded under the block
      const first = evalLane(id, a);
      const last = evalLane(id, b - 1e-6);
      const seg = lane.splice(i, j - i);
      const na = Math.max(0, a + d);
      const nb = b + d;
      const was = lane.length ? [evalLane(id, na), evalLane(id, nb)] : null;
      removeRange(lane, na - 1e-9, nb - 1e-9);
      const add = [];
      if (was && na > 0.001) add.push([na - 0.001, was[0]]);
      add.push([na, first]);
      for (const p of seg) if (p[0] + d >= na) add.push([p[0] + d, p[1]]);
      add.push([nb - 0.001, last]);
      if (was) add.push([nb, was[1]]);
      for (const p of add) insertPoint(lane, p[0], p[1]);
      thin(id, 0.002);
    }
  }

  // A block was dragged from oldStart to where it is now.
  function dropBlock(b, oldStart, alone) {
    const len = b.end - b.start;
    cut(b.ch, b.start, b.end, b); // it replaces whatever it was dropped on
    if (!alone) moveLanes(b.ch, oldStart, oldStart + len, b.start - oldStart);
    save();
  }

  // The stretch a..b as an arrangement of its own, starting at zero.
  function slice(a, b) {
    const blocks = [];
    for (const k of arr.blocks) {
      const s0 = Math.max(k.start, a);
      const e0 = Math.min(k.end, b);
      if (e0 > s0) blocks.push(Object.assign({}, k, { start: s0 - a, end: e0 - a, offset: pos(k, s0) }));
    }
    const lanes = {};
    for (const id of Object.keys(arr.lanes)) {
      const lane = arr.lanes[id];
      if (!lane.length) continue;
      const out = [[0, evalLane(id, a)]];
      for (const p of lane) if (p[0] > a && p[0] < b) out.push([p[0] - a, p[1]]);
      out.push([b - a, evalLane(id, b)]);
      lanes[id] = out;
    }
    return { version: 1, song: songKey, from: a, to: b, blocks, lanes };
  }

  function closeBlock(i) {
    const b = pass.open[i];
    pass.open[i] = null;
    if (b && b.end - b.start < 0.05) arr.blocks = arr.blocks.filter((k) => k !== b);
  }

  // One frame of recording for a channel that is being played by hand.
  function recordChannel(i, t) {
    const d = MV.clips.describe(i);
    let b = pass.open[i];
    if (!d.ready) {
      closeBlock(i);
      cut(i, pass.at[i], t);
      pass.at[i] = t;
      return;
    }
    let same = b && b.clip === d.clip && b.rate === d.rate && b.loop === d.loop &&
      Math.abs(b.in - d.in) < 0.001 && Math.abs(b.out - d.out) < 0.001;
    if (same && !d.seeking) {
      // Scrubbed, restarted or drifted: the block no longer predicts where the clip is.
      let off = Math.abs(pos(b, t) - d.time);
      if (b.loop) off = Math.min(off, Math.abs(b.out - b.in - off));
      if (off > 0.3) same = false;
    }
    if (!same) {
      closeBlock(i);
      b = pass.open[i] = { ch: i, start: t, end: t, clip: d.clip, offset: d.time, rate: d.rate, loop: d.loop, in: d.in, out: d.out };
      arr.blocks.push(b);
    }
    cut(i, pass.at[i], t, b);
    b.end = t;
    pass.at[i] = t;
    dirty = true;
  }

  // ---- recording passes -----------------------------------------------------

  function snapshot() {
    undo.push(JSON.stringify(arr));
    if (undo.length > MAX_UNDO) undo.shift();
  }

  function beginPass(t) {
    snapshot();
    pass = { live: [], open: [], at: [], latch: {}, before: undo[undo.length - 1] };
    for (let i = 0; i < N; i++) {
      // A channel with nothing arranged yet is recorded from the start; one that
      // already has blocks keeps playing them until you touch its player.
      pass.live[i] = !arr.blocks.some((b) => b.ch === i);
      pass.open[i] = null;
      pass.at[i] = t;
    }
  }

  function endPass() {
    if (!pass) return;
    for (let i = 0; i < N; i++) closeBlock(i);
    for (const id in pass.latch) {
      const L = pass.latch[id];
      const lane = arr.lanes[id];
      if (!lane) continue;
      removeRange(lane, L.at, L.at + 0.001);
      insertPoint(lane, L.at + 0.001, L.v); // hold the last value up to where the pass ended
      thin(id, 0.004);
    }
    const before = pass.before;
    pass = null;
    if (JSON.stringify(arr) === before) undo.pop(); // nothing was recorded
    else save();
    syncLaneRows();
    dirty = true;
  }

  // ---- saving ---------------------------------------------------------------

  let saveTimer = 0;
  function save() {
    dirty = true;
    if (!songKey) return;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      try { localStorage.setItem(LS + songKey, JSON.stringify(arr)); } catch (e) { /* private window or full */ }
    }, 300);
  }

  function adopt(data) {
    const ok = data && Array.isArray(data.blocks) && data.lanes && typeof data.lanes === 'object';
    arr = ok ? { blocks: data.blocks, lanes: data.lanes } : { blocks: [], lanes: {} };
    for (const id of Object.keys(arr.lanes)) if (!kind(id) || !Array.isArray(arr.lanes[id])) delete arr.lanes[id];
    sel = null;
    syncLaneRows();
    dirty = true;
  }

  // ---- drawing --------------------------------------------------------------

  const X = (t, w) => ((t - view.t0) / view.span) * w;
  const T = (x, w) => view.t0 + (x / w) * view.span;

  function prep(c) {
    const w = c.clientWidth;
    const h = c.clientHeight;
    const dpr = window.devicePixelRatio || 1;
    if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) {
      c.width = Math.round(w * dpr);
      c.height = Math.round(h * dpr);
    }
    const g = c.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);
    return { g, w, h };
  }

  function css(name, fallback) {
    return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;
  }

  function stamp(t) {
    t = Math.max(0, t);
    const m = Math.floor(t / 60);
    const s = Math.floor(t % 60);
    return m + ':' + String(s).padStart(2, '0');
  }

  function drawRuler() {
    const { g, w, h } = prep(ui.ruler);
    if (!w) return;
    const sizes = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600];
    const step = sizes.find((s) => (s / view.span) * w >= 56) || 600;
    g.fillStyle = css('--dim', '#888');
    g.font = '10px ui-monospace, Menlo, monospace';
    for (let t = Math.ceil(view.t0 / step) * step; t < view.t0 + view.span; t += step) {
      const x = X(t, w);
      g.fillRect(x, h - 5, 1, 5);
      g.fillText(stamp(t), x + 3, h - 6);
    }
  }

  function hue(name) {
    let n = 0;
    for (let i = 0; i < name.length; i++) n = (n * 31 + name.charCodeAt(i)) % 360;
    return n;
  }

  function drawTrack(i) {
    const { g, w, h } = prep(ui.tracks[i]);
    if (!w) return;
    g.font = '11px ui-monospace, Menlo, monospace';
    for (const b of arr.blocks) {
      if (b.ch !== i) continue;
      const x1 = X(b.start, w);
      const x2 = X(b.end, w);
      if (x2 < 0 || x1 > w) continue;
      const entry = MV.clips.pool.get(b.clip);
      const missing = !entry || entry.error;
      g.fillStyle = 'hsl(' + hue(b.clip) + ' 55% ' + (missing ? 14 : b.rate === 0 ? 22 : 32) + '%)';
      g.fillRect(x1, 2, Math.max(1, x2 - x1 - 1), h - 4);
      if (b === sel) {
        g.strokeStyle = '#fff';
        g.lineWidth = 1.5;
        g.strokeRect(x1 + 0.75, 2.75, Math.max(1, x2 - x1 - 2.5), h - 5.5);
      }
      if (x2 - x1 > 30) {
        g.save();
        g.beginPath();
        g.rect(x1, 0, x2 - x1 - 4, h);
        g.clip();
        g.fillStyle = missing ? '#ffb4b4' : '#fff';
        const tag = (missing ? 'missing: ' : '') + b.clip + (b.rate === 0 ? ' (held)' : b.rate !== 1 ? ' ×' + b.rate.toFixed(2) : '');
        g.fillText(tag, Math.max(x1, 0) + 5, h / 2 + 4);
        g.restore();
      }
    }
  }

  function drawLane(id) {
    const row = laneRows.get(id);
    const lane = arr.lanes[id];
    if (!row || !lane) return;
    const { g, w, h } = prep(row.canvas);
    if (!w) return;
    const Y = (v) => h - 4 - toNorm(id, v) * (h - 8);
    const recording = pass && pass.latch[id];
    g.strokeStyle = css('--line', '#333');
    g.beginPath();
    g.moveTo(0, h / 2);
    g.lineTo(w, h / 2);
    g.stroke();
    if (row.erase) {
      g.fillStyle = '#ff4fa330';
      const a = X(Math.min(row.erase[0], row.erase[1]), w);
      const b = X(Math.max(row.erase[0], row.erase[1]), w);
      g.fillRect(a, 0, b - a, h);
    }
    if (!lane.length) return;
    const step = kind(id) !== 'slider';
    g.strokeStyle = recording ? css('--accent', '#f4a') : css('--accent2', '#3fd');
    g.lineWidth = 1.5;
    g.beginPath();
    g.moveTo(Math.min(0, X(lane[0][0], w)), Y(lane[0][1]));
    let shown = 0;
    for (let i = 0; i < lane.length; i++) {
      const x = X(lane[i][0], w);
      if (step && i > 0) g.lineTo(x, Y(lane[i - 1][1]));
      g.lineTo(x, Y(lane[i][1]));
      if (x >= 0 && x <= w) shown++;
    }
    g.lineTo(Math.max(w, X(lane[lane.length - 1][0], w)), Y(lane[lane.length - 1][1]));
    g.stroke();
    if (shown && shown < w / 7) {
      g.fillStyle = g.strokeStyle;
      for (const p of lane) {
        const x = X(p[0], w);
        if (x >= -3 && x <= w + 3) g.fillRect(x - 2.5, Y(p[1]) - 2.5, 5, 5);
      }
    }
  }

  function draw() {
    if (!ui) return;
    const t = MV.audio.time;
    const w = ui.ruler.clientWidth;
    if (dirty && w) {
      dirty = false;
      drawRuler();
      for (let i = 0; i < N; i++) drawTrack(i);
      for (const id of laneRows.keys()) drawLane(id);
    }
    const x = X(t, w);
    ui.playhead.style.transform = 'translateX(' + x + 'px)';
    ui.playhead.hidden = !MV.audio.loaded || x < 0 || x > w;
    if (range && w) {
      const x1 = P.clamp(X(range[0], w), 0, w);
      const x2 = P.clamp(X(range[1], w), 0, w);
      ui.range.style.transform = 'translateX(' + x1 + 'px)';
      ui.range.style.width = Math.max(0, x2 - x1) + 'px';
    }
    ui.range.hidden = !range;
    const ex = MV.exporter.active;
    ui.stopExport.hidden = !ex;
    ui.exportMenu.hidden = !!ex;
    ui.exportMenu.options[2].disabled = ui.exportMenu.options[3].disabled = !range;
    if (ex) note = { text: 'Exporting ' + ex.file + ' in real time: ' + stamp(MV.audio.time) + ' of ' + stamp(ex.b) + '. Keep this tab in front.', until: performance.now() + 300 };
    ui.rec.classList.toggle('on', armed);
    ui.rec.classList.toggle('live', !!pass);
    ui.follow.classList.toggle('on', follow);
    if (note && performance.now() > note.until) note = null;
    ui.status.textContent = note ? note.text : !MV.audio.loaded ? 'Load a song: the arrangement runs on song time.'
      : pass ? 'Recording. Play the clips and move the controls.'
      : armed ? 'Armed. Recording starts when the song plays.'
      : 'Click a lane to add a point, drag to move it, double-click to delete. Shift-drag draws, Alt-drag erases.';
  }

  // ---- lane rows ------------------------------------------------------------

  // Which lanes are on screen is a view choice only: hidden lanes still play back.
  // Saved as opts: 'arr.hidden' (lane ids), 'arr.lanesOpen', 'arr.lanesSmall'.
  function hiddenSet() { return new Set(P.opt('arr.hidden', [])); }
  function setHidden(id, hide) {
    const h = hiddenSet();
    if (hide) h.add(id); else h.delete(id);
    P.setOpt('arr.hidden', Array.from(h));
    syncLaneRows();
  }

  function syncLaneRows() {
    if (!ui) return;
    for (const [id, row] of laneRows) {
      if (!arr.lanes[id] || !live(id)) { row.row.remove(); laneRows.delete(id); }
    }
    for (const id of Object.keys(arr.lanes)) if (!laneRows.has(id) && live(id)) makeLaneRow(id);
    ui.add.textContent = '';
    ui.add.add(new Option('Add lane…', ''));
    for (const id of allIds()) if (!arr.lanes[id]) ui.add.add(new Option(label(id), id));

    const hidden = hiddenSet();
    const open = P.opt('arr.lanesOpen', true);
    const ids = Array.from(laneRows.keys());
    const shown = ids.filter((id) => !hidden.has(id)).length;
    for (const [id, row] of laneRows) row.row.hidden = hidden.has(id);
    ui.lanes.hidden = !open;
    ui.lanes.classList.toggle('small', !!P.opt('arr.lanesSmall', false));
    ui.autoBar.hidden = !ids.length;
    ui.autoToggle.textContent = (open ? '▾ ' : '▸ ') + 'Automation';
    ui.autoCount.textContent = shown === ids.length ? ids.length + (ids.length === 1 ? ' lane' : ' lanes')
      : shown + ' of ' + ids.length + ' lanes shown';
    ui.autoSmall.classList.toggle('on', !!P.opt('arr.lanesSmall', false));
    if (!ui.picker.hidden) fillPicker();
    dirty = true;
  }

  // The lane picker: a checkbox per lane, plus show all / hide all.
  function fillPicker() {
    const hidden = hiddenSet();
    ui.picker.textContent = '';
    const all = el('div', 'apickrow');
    const btn = (text, hide) => {
      const b = el('button', 'btn sm', text);
      b.addEventListener('click', () => {
        P.setOpt('arr.hidden', hide ? Array.from(laneRows.keys()) : []);
        syncLaneRows();
      });
      return b;
    };
    all.append(btn('Show all', false), btn('Hide all', true));
    ui.picker.append(all);
    for (const id of laneRows.keys()) {
      const row = el('label', 'apick');
      const box = el('input');
      box.type = 'checkbox';
      box.checked = !hidden.has(id);
      box.addEventListener('change', () => setHidden(id, !box.checked));
      row.append(box, el('span', '', label(id)));
      ui.picker.append(row);
    }
  }

  function makeLaneRow(id) {
    const row = el('div', 'arow lane');
    const gut = el('div', 'agut');
    const name = el('span', 'aname', label(id));
    name.title = label(id);
    const sm = el('button', 'btn sm', '~');
    sm.title = 'Smooth this lane';
    sm.hidden = kind(id) !== 'slider';
    sm.addEventListener('click', () => { if (pass) return; snapshot(); smooth(id); save(); });
    const hide = el('button', 'btn sm', '–');
    hide.title = 'Hide this lane (it still plays). Lanes… brings it back.';
    hide.addEventListener('click', () => setHidden(id, true));
    const del = el('button', 'btn sm', '×');
    del.title = 'Delete this lane';
    del.addEventListener('click', () => { if (pass) return; snapshot(); delete arr.lanes[id]; syncLaneRows(); save(); });
    gut.append(name, sm, hide, del);
    const canvas = el('canvas');
    row.append(gut, canvas);
    ui.lanes.append(row);
    const R = { row, canvas, erase: null };
    laneRows.set(id, R);

    const at = (e) => {
      const r = canvas.getBoundingClientRect();
      return { x: e.clientX - r.left, y: e.clientY - r.top, w: r.width, h: r.height };
    };
    const val = (m) => fromNorm(id, 1 - (m.y - 4) / (m.h - 8));
    const hit = (m) => {
      const lane = arr.lanes[id];
      let best = -1;
      let bd = 7;
      for (let i = 0; i < lane.length; i++) {
        const dx = X(lane[i][0], m.w) - m.x;
        const dy = m.h - 4 - toNorm(id, lane[i][1]) * (m.h - 8) - m.y;
        const d = Math.hypot(dx, dy);
        if (d < bd) { bd = d; best = i; }
      }
      return best;
    };
    let drag = null;
    canvas.addEventListener('pointerdown', (e) => {
      if (pass) return;
      const m = at(e);
      const lane = arr.lanes[id];
      const t = Math.max(0, T(m.x, m.w));
      canvas.setPointerCapture(e.pointerId);
      snapshot();
      if (e.altKey) {
        drag = { mode: 'erase' };
        R.erase = [t, t];
      } else if (e.shiftKey) {
        removeRange(lane, t - 1e-6, t);
        insertPoint(lane, t, val(m));
        drag = { mode: 'draw', t, v: val(m) };
      } else {
        let i = hit(m);
        if (i < 0) i = insertPoint(lane, t, val(m));
        drag = { mode: 'move', i };
      }
      dirty = true;
    });
    canvas.addEventListener('pointermove', (e) => {
      if (!drag) return;
      const m = at(e);
      const lane = arr.lanes[id];
      const t = Math.max(0, T(m.x, m.w));
      if (drag.mode === 'erase') {
        R.erase[1] = t;
      } else if (drag.mode === 'draw') {
        const a = Math.min(drag.t, t);
        const b = Math.max(drag.t, t);
        removeRange(lane, a - 1e-6, b); // the stroke replaces what it passes over
        insertPoint(lane, drag.t, drag.v);
        if (t !== drag.t) insertPoint(lane, t, val(m));
        drag.t = t;
        drag.v = val(m);
      } else {
        const lo = drag.i > 0 ? lane[drag.i - 1][0] : 0;
        const hi = drag.i < lane.length - 1 ? lane[drag.i + 1][0] : Infinity;
        lane[drag.i] = [P.clamp(t, lo, hi), val(m)];
      }
      dirty = true;
    });
    const end = () => {
      if (!drag) return;
      const lane = arr.lanes[id];
      if (drag.mode === 'erase') {
        removeRange(lane, Math.min(R.erase[0], R.erase[1]) - 1e-6, Math.max(R.erase[0], R.erase[1]));
        R.erase = null;
      } else if (drag.mode === 'draw') {
        thin(id, 0.01);
      }
      drag = null;
      save();
    };
    canvas.addEventListener('pointerup', end);
    canvas.addEventListener('pointercancel', end);
    canvas.addEventListener('dblclick', (e) => {
      if (pass) return;
      const i = hit(at(e));
      if (i < 0) return;
      arr.lanes[id].splice(i, 1);
      save();
    });
    canvas.addEventListener('wheel', onWheel, { passive: false });
  }

  // ---- view -----------------------------------------------------------------

  function songLength() { return MV.audio.duration || 60; }

  function setView(t0, span) {
    const len = songLength();
    view.span = P.clamp(span, 2, len);
    view.t0 = P.clamp(t0, 0, Math.max(0, len - view.span));
    dirty = true;
  }

  function zoom(factor, around) {
    const c = around == null ? P.clamp(MV.audio.time, view.t0, view.t0 + view.span) : around;
    const f = (c - view.t0) / view.span;
    const span = P.clamp(view.span * factor, 2, songLength());
    setView(c - f * span, span);
  }

  function onWheel(e) {
    e.preventDefault();
    const r = e.currentTarget.getBoundingClientRect();
    if (e.ctrlKey || e.metaKey) zoom(Math.exp(e.deltaY * 0.01), T(e.clientX - r.left, r.width));
    else setView(view.t0 + ((e.deltaX || e.deltaY) / r.width) * view.span, view.span);
  }

  // ---- building the pane ----------------------------------------------------

  function build(root) {
    const head = el('div', 'panehead');
    const status = el('span', 'hint');
    const button = (text, title, fn) => {
      const b = el('button', 'btn sm', text);
      b.title = title;
      b.addEventListener('click', fn);
      return b;
    };
    const rec = button('● Rec', 'Record what you play and move while the song runs (R)', () => MV.arr.toggleRecord());
    rec.id = 'arrRec';
    const fol = button('Follow', 'On: the arrangement drives the clips and sliders. Off: everything is by hand.', () => MV.arr.toggleFollow());
    const add = el('select');
    add.title = 'Add an empty automation lane to draw in';
    add.addEventListener('change', () => {
      if (!add.value) return;
      snapshot();
      arr.lanes[add.value] = [];
      P.setOpt('arr.lanesOpen', true);
      setHidden(add.value, false);
      save();
    });
    const exportMenu = el('select');
    exportMenu.title = 'Export a video, or part of the arrangement. Shift-drag on the time ruler to select a part.';
    for (const [text, value] of [['Export…', ''], ['Video: whole song', 'video'], ['Video: selected part', 'video-part'], ['Arrangement file: selected part', 'file-part']]) {
      exportMenu.add(new Option(text, value));
    }
    exportMenu.addEventListener('change', () => {
      const what = exportMenu.value;
      exportMenu.value = '';
      if (what) MV.arr.export(what);
    });
    const stopExport = button('Stop export', 'Stop now and keep what has been recorded so far', () => MV.exporter.stop());
    stopExport.hidden = true;
    head.append(
      el('h2', '', 'Arrangement'), status, rec, P.learnDot('arr.rec', 'record'), fol, P.learnDot('arr.follow', 'follow'),
      button('Undo', 'Undo the last recording or edit', () => MV.arr.undo()), add,
      button('−', 'Zoom out', () => zoom(1.6)), button('+', 'Zoom in', () => zoom(1 / 1.6)),
      button('Fit', 'Show the whole song', () => setView(0, songLength())),
      button('Save', 'Save the arrangement to a file (the same file again after the first time)', () => saveFile(false)),
      button('Save as…', 'Save the arrangement to a new file', () => saveFile(true)),
      button('Open…', 'Load an arrangement file', openFile), exportMenu, stopExport,
      button('Clear', 'Empty the arrangement (Undo brings it back)', () => { if (pass) return; snapshot(); adopt({ blocks: [], lanes: {} }); save(); })
    );
    const imp = el('input');
    imp.type = 'file';
    imp.accept = '.json,application/json';
    imp.hidden = true;
    imp.addEventListener('change', () => {
      const f = imp.files[0];
      imp.value = '';
      if (!f) return;
      f.text().then((text) => openText(text, f.name));
    });
    openInput = imp;

    const rows = el('div', 'arows');
    const mk = (name, cls) => {
      const row = el('div', 'arow ' + cls);
      const canvas = el('canvas');
      row.append(el('div', 'agut', name), canvas);
      rows.append(row);
      canvas.addEventListener('wheel', onWheel, { passive: false });
      return canvas;
    };
    const ruler = mk('', 'ruler');
    const tracks = [];
    for (let i = 0; i < N; i++) tracks.push(mk('Video ' + (i + 1), 'track'));
    // Automation bar: collapse all lanes, make them thin, or pick which to see.
    const autoBar = el('div', 'abar');
    const autoToggle = button('▾ Automation', 'Collapse or expand the automation lanes (they keep playing)', () => {
      P.setOpt('arr.lanesOpen', !P.opt('arr.lanesOpen', true));
      syncLaneRows();
    });
    autoToggle.classList.add('atoggle');
    const autoCount = el('span', 'hint');
    const autoSmall = button('Thin', 'Thin lanes: more of them fit', () => {
      P.setOpt('arr.lanesSmall', !P.opt('arr.lanesSmall', false));
      syncLaneRows();
    });
    const picker = el('div', 'apicker');
    picker.hidden = true;
    const pickBtn = button('Lanes…', 'Choose which automation lanes to see', () => {
      picker.hidden = !picker.hidden;
      if (!picker.hidden) fillPicker();
    });
    autoBar.append(autoToggle, autoCount, autoSmall, pickBtn, picker);
    rows.append(autoBar);
    const lanes = el('div', 'alanes');
    rows.append(lanes);
    const playhead = el('div', 'aplayhead');
    playhead.hidden = true;
    rows.append(playhead);
    const rangeEl = el('div', 'arange');
    rangeEl.hidden = true;
    rows.append(rangeEl);
    root.append(head, rows, imp);
    ui = { root, status, rec, follow: fol, add, ruler, tracks, lanes, playhead, range: rangeEl, exportMenu, stopExport,
      autoBar, autoToggle, autoCount, autoSmall, picker };

    // ruler: click or drag to move through the song; Shift-drag to select a part of it
    let rdrag = null;
    const rtime = (e) => {
      const r = ruler.getBoundingClientRect();
      return P.clamp(T(e.clientX - r.left, r.width), 0, songLength());
    };
    const rmove = (e) => {
      const t = rtime(e);
      if (rdrag.select) {
        range = Math.abs(t - rdrag.t) < 0.05 ? null : [Math.min(rdrag.t, t), Math.max(rdrag.t, t)];
      } else {
        MV.audio.seek(t);
      }
    };
    ruler.title = 'Click or drag to move through the song. Shift-drag to select a part. Double-click to clear the selection.';
    ruler.addEventListener('pointerdown', (e) => {
      rdrag = { select: e.shiftKey, t: rtime(e) };
      ruler.setPointerCapture(e.pointerId);
      rmove(e);
    });
    ruler.addEventListener('pointermove', (e) => { if (rdrag) rmove(e); });
    ruler.addEventListener('pointerup', () => { rdrag = null; });
    ruler.addEventListener('pointercancel', () => { rdrag = null; });
    ruler.addEventListener('dblclick', () => { range = null; });

    // tracks: click a block to select it, drag to move it in time
    tracks.forEach((canvas, i) => {
      let drag = null;
      const time = (e) => {
        const r = canvas.getBoundingClientRect();
        return T(e.clientX - r.left, r.width);
      };
      canvas.addEventListener('pointerdown', (e) => {
        if (pass) return;
        sel = blockAt(i, time(e));
        dirty = true;
        if (!sel) return;
        canvas.setPointerCapture(e.pointerId);
        // Alt-drag moves the block alone and leaves its automation where it is.
        drag = { b: sel, t: time(e), start: sel.start, len: sel.end - sel.start, moved: false, alone: e.altKey };
      });
      canvas.addEventListener('pointermove', (e) => {
        if (!drag) return;
        const dt = time(e) - drag.t;
        if (!drag.moved && Math.abs((dt / view.span) * canvas.clientWidth) < 3) return;
        if (!drag.moved) { snapshot(); drag.moved = true; }
        drag.b.start = Math.max(0, drag.start + dt);
        drag.b.end = drag.b.start + drag.len;
        dirty = true;
      });
      const end = () => {
        if (drag && drag.moved) dropBlock(drag.b, drag.start, drag.alone);
        drag = null;
      };
      canvas.addEventListener('pointerup', end);
      canvas.addEventListener('pointercancel', end);
    });

    window.addEventListener('keydown', (e) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const tag = e.target.tagName;
      if (tag === 'SELECT' || tag === 'TEXTAREA' || tag === 'INPUT') return;
      if ((e.key === 'Delete' || e.key === 'Backspace') && sel && !pass) {
        e.preventDefault();
        snapshot();
        arr.blocks = arr.blocks.filter((b) => b !== sel);
        sel = null;
        save();
      } else if (e.key === 'r' || e.key === 'R') {
        MV.arr.toggleRecord();
      }
    });

    new ResizeObserver(() => { dirty = true; }).observe(rows);
    MV.audio.el.addEventListener('durationchange', () => setView(0, songLength()));
    syncLaneRows();
  }

  // ---- arrangement files ----------------------------------------------------

  const FILE_TYPES = [{ description: 'Arrangement', accept: { 'application/json': ['.json'] } }];

  function fileText() {
    return JSON.stringify({ version: 1, song: songKey, blocks: arr.blocks, lanes: arr.lanes }, null, 1);
  }

  function suggestedName() {
    return (songKey || 'song').replace(/\.[^.]+$/, '') + '.arrangement.json';
  }

  // Save writes back to the file last saved or opened; Save as always asks.
  // Browsers without a save dialog (Brave by default, Firefox) get a download instead.
  async function saveFile(asNew) {
    if (pass) return;
    const text = fileText();
    if (window.showSaveFilePicker) {
      try {
        if (asNew || !fileHandle) {
          fileHandle = await window.showSaveFilePicker({ suggestedName: fileHandle ? fileHandle.name : suggestedName(), types: FILE_TYPES });
        }
        const w = await fileHandle.createWritable();
        await w.write(text);
        await w.close();
        say('Saved to ' + fileHandle.name);
        return;
      } catch (e) {
        if (e.name === 'AbortError') return; // the dialog was cancelled
        fileHandle = null;
      }
    }
    const a = el('a');
    a.href = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
    a.download = suggestedName();
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    say('Saved to your downloads folder as ' + a.download);
  }

  async function openFile() {
    if (pass) return;
    if (!window.showOpenFilePicker) { openInput.click(); return; }
    try {
      const [handle] = await window.showOpenFilePicker({ types: FILE_TYPES });
      const file = await handle.getFile();
      if (openText(await file.text(), file.name)) fileHandle = handle; // Save now writes back to this file
    } catch (e) {
      if (e.name !== 'AbortError') openInput.click();
    }
  }

  function openText(text, name) {
    let data = null;
    try { data = JSON.parse(text); } catch (e) { /* not an arrangement */ }
    if (!data || !Array.isArray(data.blocks) || !data.lanes) { say('That file is not an arrangement.'); return false; }
    snapshot();
    adopt(data);
    save();
    say('Opened ' + name + (data.song && songKey && data.song !== songKey ? ' (made for ' + data.song + ')' : ''));
    return true;
  }

  // A message that stays in the pane's status line for a few seconds.
  function say(text) {
    note = { text, until: performance.now() + 5000 };
  }

  // ---- public ---------------------------------------------------------------

  MV.arr = {
    // opts: { root, repaint() } — repaint() redraws switches after automation flips one.
    init(opts) {
      repaintPage = opts.repaint;
      build(opts.root);
      P.button('arr.rec', () => this.toggleRecord());
      P.button('arr.follow', () => this.toggleFollow());
      P.onSet = (id, v) => {
        write(id, v);
        // Changing a clip's speed is operating its player.
        const m = /^c(\d)\.speed$/.exec(id);
        if (m && pass) pass.live[m[1] - 1] = true;
      };
      P.onOpt = (key, v) => write(key, kind(key) === 'toggle' ? (v ? 1 : 0) : v);
      MV.clips.onTouch = (i) => { if (pass) pass.live[i] = true; };
    },

    // A song was loaded: bring back the arrangement saved for it.
    setSong(name) {
      endPass();
      songKey = name;
      fileHandle = null;
      undo = [];
      lastT = null;
      let data = null;
      try { data = JSON.parse(localStorage.getItem(LS + name)); } catch (e) { /* none saved */ }
      adopt(data);
    },

    // Rec arms recording; it runs while armed and the song is playing.
    toggleRecord() {
      if (!MV.audio.loaded) return;
      armed = !armed;
      if (armed && !MV.audio.playing) MV.audio.play();
      if (!armed) endPass();
    },

    toggleFollow() { follow = !follow; },

    undo() {
      if (pass || !undo.length) return;
      adopt(JSON.parse(undo.pop()));
      save();
    },

    // Once per display frame, before the clip players tick.
    tick() {
      const A = MV.audio;
      // Real time since the last frame, so one slow frame is not mistaken for a jump in the song.
      const now = performance.now();
      const dt = lastNow ? (now - lastNow) / 1000 : 0;
      lastNow = now;
      if (!A.loaded) {
        for (let i = 0; i < N; i++) MV.clips.channel(i).follow = null;
        draw();
        return;
      }
      const t = A.time;
      const playing = A.playing;
      const moved = lastT == null || Math.abs(t - lastT) > 1e-4;
      const jumped = lastT != null && Math.abs(t - lastT - (playing ? dt : 0)) > 0.3;
      const want = armed && playing;
      if (pass && (!want || jumped)) endPass(); // a jump in song time starts a fresh pass
      if (!pass && want) beginPass(t);

      for (let i = 0; i < N; i++) {
        const ch = MV.clips.channel(i);
        const arranged = arr.blocks.some((b) => b.ch === i);
        const live = pass ? pass.live[i] : !(follow && arranged);
        if (live) {
          ch.follow = null;
          if (pass) recordChannel(i, t);
          continue;
        }
        const f = followState[i];
        const b = blockAt(i, t);
        const entry = b && MV.clips.pool.get(b.clip);
        if (!b || !entry || entry.error) {
          f.blank = true;
        } else {
          f.blank = false;
          f.entry = entry;
          f.in = b.in;
          f.out = b.out;
          f.loop = b.loop;
          // A clip that does not loop holds its last frame once it has played through.
          const done = !b.loop && b.offset + (t - b.start) * b.rate >= b.out;
          f.rate = done ? 0 : b.rate;
          f.pos = pos(b, t);
          f.run = playing;
        }
        ch.follow = f;
        // Get the next block's clip loading a couple of seconds early.
        for (const k of arr.blocks) {
          if (k.ch === i && k.start > t && k.start < t + 2) MV.clips.prepare(k.clip, i, k.offset);
        }
      }

      if (pass) {
        for (const id in pass.latch) {
          const L = pass.latch[id];
          removeRange(arr.lanes[id], L.at, t); // what you are holding replaces what was there
          L.at = Math.max(L.at, t);
        }
      }
      // While paused you can try values by hand; they snap back when the song moves.
      if (follow && (playing || moved)) {
        for (const id in arr.lanes) {
          if (!arr.lanes[id].length || (pass && pass.latch[id]) || !live(id)) continue;
          applyValue(id, evalLane(id, t));
        }
      }

      if (playing && (t < view.t0 || t > view.t0 + view.span)) setView(t - view.span * 0.05, view.span);
      lastT = t;
      draw();
    },

    // what: 'video' (whole song), 'video-part' or 'file-part' (the selected part).
    export(what) {
      if (pass || !MV.audio.loaded) { say('Load a song first.'); return false; }
      if (what !== 'video' && !range) { say('Shift-drag on the time ruler to select a part first.'); return false; }
      const base = (songKey || 'song').replace(/\.[^.]+$/, '');
      if (what === 'file-part') {
        const a = el('a');
        a.href = URL.createObjectURL(new Blob([JSON.stringify(slice(range[0], range[1]), null, 1)], { type: 'application/json' }));
        a.download = base + '.part.arrangement.json';
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 1000);
        say('Saved to your downloads folder as ' + a.download);
        return true;
      }
      armed = false;
      follow = true;
      const from = what === 'video' ? 0 : range[0];
      const to = what === 'video' ? songLength() : range[1];
      const ok = MV.exporter.start(from, to, base, what === 'video');
      if (!ok) say(MV.exporter.error || 'Could not start the export.');
      return ok;
    },

    get range() { return range; },
    setRange(a, b) { range = a == null ? null : [Math.min(a, b), Math.max(a, b)]; },
    slice,
    // For tests: move block k to a new start, as a drag would.
    move(k, start, alone) {
      const b = arr.blocks[k];
      const old = b.start;
      snapshot();
      b.end = start + (b.end - b.start);
      b.start = start;
      dropBlock(b, old, alone);
    },

    get data() { return arr; },
    get recording() { return !!pass; },
    // For tests: the block each channel is recording into right now (null where none).
    get openBlocks() { return pass ? pass.open.slice() : []; },
    get armed() { return armed; },
    get following() { return follow; },
    // For tests.
    load(data) { adopt(data); save(); },
    fileText,
    openText,
    // The pane's Save and Open…, for the top bar's ⋯ menu.
    saveFile: () => saveFile(false),
    openFile: () => openFile(),
    position: pos,
    value: evalLane,
    thin,
    redraw() { dirty = true; draw(); },
    // An effect was added to or taken out of a chain: lanes for it show or hide.
    refresh: syncLaneRows,
    label,
    live,
  };
})();
