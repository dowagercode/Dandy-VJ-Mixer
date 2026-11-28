// Arrangement: a timeline that follows the song.
//
//   blocks  when each object of the scene shows, and what its clip does then
//           (gaps: it is hidden):
//           { obj, start, end, clip, offset, rate, loop, in, out, pp }   obj: 'o3'
//           At song time t the clip is at offset + (t - start) * rate, wrapped into
//           in..out if it loops. rate 0 is a held frame. pp: true (with loop true)
//           is ping-pong: the time folds into in..out..in instead, and offset is
//           then a phase along that there-and-back, in..in + 2L (L = out - in;
//           past out it is on the way back), so a block cut in two keeps going the
//           same way. Blocks without pp (all older files) loop as before.
//   lanes   automation, one per slider or switch: [[time, value], ...]
//
// Record writes down what you do while the song plays: when each object shows
// and how its clip is playing (blocks), and every slider and switch you move
// (lanes, the objects' 'o<k>.…' and the camera's 'cam.…' among them). Only what
// you touch is rewritten; everything else keeps playing back. With Follow on, the
// arrangement drives the objects and the sliders.
//
// Loop (like Live's arrangement loop): a brace in the strip above the time ruler,
// { on, start, end } (start / end null until one is drawn). Drag empty strip to
// draw one (Loop goes on), its body to move it, its ends to resize it; all snap to
// the grid as blocks do (Alt or Shift: no snap). Click it to select its span on
// the ruler; double-click the strip to switch Loop on or off. Dim while off,
// bright while on. The Loop button (arr.loop, learnable) and Cmd/Ctrl-L switch it;
// Cmd/Ctrl-L with a ruler selection or a selected block sets the brace to that
// span and switches it on. The transport does the looping (audio.js setLoop): play
// started before the brace runs into it and loops, started after its end plays on.
// Each wrap while recording ends one pass at the loop's end and starts the next at
// its start (one Undo step each): what you touch in a pass is written over (Latch
// or Touch as set), what you leave plays back what earlier passes wrote, and Add
// layers pad presses. Punch with no ruler selection punches the brace. Saved with
// the arrangement (its file and the browser's copy), not in Undo. Export plays
// a..b straight; the Export menu has "Video: loop" for the brace's span.
//
// Tracks: one per object that has blocks or is showing, in pad order, named
// "<pad> · <clip>" in the object's colour. Arrangements saved before objects
// existed (blocks on channels 0 to 3, 'ch') are moved onto the object of the first
// pad holding the block's clip; their old layer lanes ('c<n>.…') are dropped.
(function () {
  const MV = window.MV;
  const P = MV.params;
  const LS = 'mv.arr.';
  const MAX_UNDO = 30;

  let arr = { blocks: [], lanes: {} };
  let follow = true;
  let armed = false;
  let pass = null;      // while recording: { live, open, at, touched: by object id; latch: { id: { at, v, … } }; punch }
  // Overdub modes (saved opts, buttons arr.touch / arr.punch / arr.add, see below):
  //   Touch (else Latch): a slider lane is written only while its control is held
  //     or moving, then the old curve comes back over RAMP seconds; an object only
  //     while a press plays, until its block ends by itself.
  //   Punch: with a ruler range (else the loop brace), Rec writes only inside it (earlier is pre-roll).
  //   Add: pad presses add blocks over the old ones instead of rewriting the track.
  const TOUCH_MS = 300; // a knob is let go after this long without input
  const RAMP = 0.25;    // seconds from the released value back to the old curve
  const held = new Set(); // sliders held with the mouse right now (by param id)
  const touchMode = () => !!P.opt('arr.touch', false);
  const addMode = () => !!P.opt('arr.add', false);
  const punchOn = () => !!P.opt('arr.punch', false);
  let lastT = null;
  let lastNow = 0;
  let fileHandle = null; // the file Save writes back to, where the browser allows that
  let openInput = null;
  let note = null;
  let range = null;      // selected stretch of song time [from, to], or null
  let loop = { on: false, start: null, end: null }; // the loop brace (see the top)
  let seenWraps = 0;     // MV.audio.wraps when last looked at
  // The arrangement is saved per song file name; with no song file under NO_SONG,
  // on the silent clock (audio.js). Loading a song that has no arrangement of its
  // own carries the one made without a song over to it (see setSong).
  const NO_SONG = '(no song)';
  let songKey = NO_SONG;
  const songFile = () => (songKey === NO_SONG ? null : songKey); // the song file's name, or null
  let undo = [];
  let sel = null;       // selected block
  let view = { t0: 0, span: 60 };
  let dirty = true;
  let ui = null;
  let repaintPage = () => {};
  const laneRows = new Map();
  // Dragging clips onto the tracks. A pad, or a chip in the clip bin, carries
  // CLIP_TYPE = JSON { clip, in, out, mode: 'loop'|'pingpong'|'oneshot'|'gate', obj, pad }
  // (obj: the pad's object; null for a bin chip, which goes on the track it is dropped on).
  const CLIP_TYPE = 'application/x-mv-clip';
  let dragInfo = null;  // that data, read at dragstart (dragover cannot read it)
  let ghost = null;     // { ch, start, end, clip } where a drop would land (ch: the object id)
  let hover = null;     // { ch, b, edge: 'l'|'r'|'loop' } the handle under the pointer
  let readout = null;   // { ch, t, text } loop length shown while its handle is dragged
  const MIN_LEN = 0.1;  // shortest block a trim leaves
  const MIN_LOOP = 0.05;
  const followState = {}; // object id -> what it is told to show
  let trackIds = [];      // the objects with a track, in pad order
  let trackKey = '';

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
    if (/^[og]\d+\.blend$/.test(id) || /^o\d+\.shape$/.test(id)) return 'choice'; // a blend, or a shape (mesh.js)
    if (/^[og]\d+\.3d$/.test(id)) return 'toggle'; // a layer's or group's 3D switch (layers.js)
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
    const m = /^o(\d+)\.(.+)$/.exec(id);
    if (m) {
      const what = m[2] === 'blend' ? 'Blend' : m[2] === '3d' ? '3D' : m[2] === 'shape' ? 'Shape' : P.specs[id] ? (/^frame\./.test(m[2]) && m[2] !== 'frame.on' ? 'Frame ' : '') + P.specs[id].label : m[2];
      return 'Object ' + m[1] + ' ' + what;
    }
    // A group of layers (groups.js): its lanes are named "Group 2 X", ...
    const g = /^g(\d+)\.(.+)$/.exec(id);
    if (g) return 'Group ' + g[1] + ' ' + (g[2] === 'blend' ? 'Blend' : g[2] === '3d' ? '3D' : P.specs[id] ? P.specs[id].label : g[2]);
    if (/^cam\./.test(id)) return 'Camera ' + (P.specs[id] ? P.specs[id].label : id.slice(4));
    if (id === 'bassAmt') return 'Bass amount';
    if (id === 'midAmt') return 'Mid amount';
    if (id === 'highAmt') return 'High amount';
    if (id === 'out.fps') return 'Frame rate';

    if (id === 'scene.autoEvery') return 'Autopilot every';
    return P.specs[id] ? P.specs[id].long || P.specs[id].label : id;
  }

  function allIds() {
    const ids = Object.keys(P.specs).filter(kind);
    ids.push(...MV.effects.switchIds());
    for (const o of MV.clips.objectIds()) ids.push(o + '.blend', o + '.3d', o + '.shape');
    if (MV.groups) for (const g of MV.groups.ids()) ids.push(g + '.blend', g + '.3d');
    return ids;
  }

  const steps = (id) => (/\.shape$/.test(id) ? MV.mesh.SHAPES.length : MV.clips.blends.length) - 1;
  function toNorm(id, v) {
    const k = kind(id);
    // A blend plugin ('plugin:<id>') draws at the top of a Blend lane.
    return k === 'slider' ? P.norm(id, v) : k === 'toggle' ? (v ? 1 : 0) : typeof v === 'string' ? 1 : v / steps(id);
  }
  function fromNorm(id, n) {
    const k = kind(id);
    n = P.clamp(n, 0, 1);
    return k === 'slider' ? P.denorm(id, n) : k === 'toggle' ? (n >= 0.5 ? 1 : 0) : Math.round(n * steps(id));
  }
  function current(id) {
    const k = kind(id);
    if (k === 'slider') return P.base[id]; // the hand's value, never the modulation
    if (k === 'toggle') return P.opt(id, !!MV.effects.switchDefault(id)) ? 1 : 0;
    return P.opt(id, 0);
  }
  function applyValue(id, v) {
    const k = kind(id);
    if (k === 'slider') {
      if (Math.abs(P.base[id] - v) < 1e-9) return;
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

  function evalLane(id, t) { return evalPts(arr.lanes[id], id, t); }

  function evalPts(lane, id, t) {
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
  // L: at (written up to), v (the value), inT / inNow (song and page time of the
  // last input), orig (the lane before this touch, for Touch and Punch to go back
  // to), touch (a Touch slider: let go after TOUCH_MS or on pointerup).
  function write(id, v) {
    if (!pass || !kind(id) || !live(id)) return;
    const t = MV.audio.time;
    if (!inPunch(t)) return; // pre-roll or post-roll: played, not written
    const lane = arr.lanes[id] || (arr.lanes[id] = []);
    let L = pass.latch[id];
    if (!L) {
      const orig = lane.slice();
      // First touch: pin the old curve just before, so the new move starts from a step, not a long ramp.
      if (lane.length && kind(id) === 'slider') insertPoint(lane, Math.max(0, t - 0.001), evalLane(id, t));
      L = pass.latch[id] = { at: t, v, orig, touch: touchMode() && kind(id) === 'slider' };
      syncLaneRows();
    }
    removeRange(lane, L.at, t);
    insertPoint(lane, t, v);
    L.at = t;
    L.v = v;
    L.inT = t;
    L.inNow = performance.now();
    dirty = true;
  }

  // Is song time t inside this pass's punch range (always, without one)?
  function inPunch(t) {
    const r = pass && pass.punch;
    return !r || (t >= r[0] && t < r[1] && !pass.punchedOut);
  }

  // Stop writing a lane: its value holds up to song time a, and the old curve is
  // back from b on (a straight line between; none of the old curve after b is
  // changed). t: the song time now (what was written up to there is undone past b).
  function finish(id, a, b, t) {
    const L = pass.latch[id];
    delete pass.latch[id];
    const lane = arr.lanes[id];
    if (!lane) return;
    const hi = Math.max(b, t, L.at);
    removeRange(lane, a - 1e-9, hi);
    insertPoint(lane, a, L.v);
    if (L.orig.length) {
      insertPoint(lane, b, evalPts(L.orig, id, b));
      for (const p of L.orig) if (p[0] > b && p[0] <= hi) insertPoint(lane, p[0], p[1]);
    }
    dirty = true;
  }

  // ---- blocks ---------------------------------------------------------------

  function pos(b, t) {
    const x = b.offset + (t - b.start) * b.rate;
    if (!b.loop) return Math.min(x, b.out);
    const len = b.out - b.in;
    if (len <= 0) return b.in;
    if (b.pp) {
      const u = phase(b, t);
      return u <= len ? b.in + u : b.out - (u - len);
    }
    return b.in + ((((x - b.in) % len) + len) % len);
  }

  // A ping-pong block's phase at song time t: 0..2L, past L on the way back.
  function phase(b, t) {
    const len = b.out - b.in;
    const x = b.offset + (t - b.start) * b.rate - b.in;
    return len > 0 ? (((x % (2 * len)) + 2 * len) % (2 * len)) : 0;
  }

  // Which way a block's clip runs at song time t: 1 forward, -1 back.
  function dirAt(b, t) {
    return b.pp && b.loop && phase(b, t) > b.out - b.in ? -1 : 1;
  }

  // The offset a block starting at song time t would need to go on as b does
  // there (a ping-pong block's phase, else its position).
  function offsetAt(b, t) {
    return b.pp && b.loop && b.out > b.in ? b.in + phase(b, t) : pos(b, t);
  }

  function blockAt(ch, t) {
    for (const b of arr.blocks) if (b.obj === ch && b.start <= t && t < b.end) return b;
    return null;
  }

  // Clear the time a..b on an object's track, trimming or splitting whatever is there.
  function cut(ch, a, b, except) {
    if (b <= a) return;
    const out = [];
    for (const k of arr.blocks) {
      if (k === except || k.obj !== ch || k.end <= a || k.start >= b) { out.push(k); continue; }
      if (k.start < a) out.push(Object.assign({}, k, { end: a }));
      if (k.end > b) out.push(Object.assign({}, k, { start: b, offset: offsetAt(k, b) }));
      if (sel === k) sel = null;
    }
    arr.blocks = out;
  }

  // Move the automation of one object (lanes 'o<k>.…') from the time a..b by d
  // seconds, so a block that is dragged takes its moves with it. What was at the
  // new place is replaced; values either side of it are pinned so they stay as they were.
  function moveLanes(ch, a, b, d) {
    if (!d) return;
    const prefix = ch + '.';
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
    cut(b.obj, b.start, b.end, b); // it replaces whatever it was dropped on
    if (!alone) moveLanes(b.obj, oldStart, oldStart + len, b.start - oldStart);
    save();
  }

  // ---- beat grid, snapping, placing and trimming ----------------------------

  // The tempo's beat grid on song time: { beat, bar } in seconds and beat 1 at `one`.
  function grid() {
    const Tm = MV.tempo;
    const bpm = Tm && Tm.bpm;
    if (!(bpm > 0)) return null;
    const beat = 60 / bpm;
    return { beat, bar: beat * (Tm.bar || 4), one: Tm.one || 0 };
  }

  // Snap step at this zoom: beats when a beat is wide enough to aim at, else bars
  // (or four bars when zoomed far out). w: the track's width in px.
  function snapStep(w) {
    const g = grid();
    if (!g || !w) return 0;
    const px = (s) => (s / view.span) * w;
    return px(g.beat) >= 14 ? g.beat : px(g.bar) >= 10 ? g.bar : g.bar * 4;
  }

  // Alt or Shift held: no snapping.
  function snap(t, w, e) {
    if (e && (e.altKey || e.shiftKey)) return t;
    const step = snapStep(w);
    if (!step) return t;
    const one = grid().one;
    return one + Math.round((t - one) / step) * step;
  }

  function trackWidth() { return ui ? ui.ruler.clientWidth : 0; }

  function clipDur(name) {
    const e = MV.clips.pool.get(name);
    if (e && !e.error && e.dur > 0) return e.dur;
    return binDur.get(name) || 0;
  }

  // The region a drag carries, as block fields: { clip, in, out, loop }. A gate pad
  // plays while held, which a block cannot know, so it loops.
  function regionOf(d) {
    if (!d || typeof d.clip !== 'string' || !d.clip) return null;
    const dur = clipDur(d.clip);
    const a = Math.max(0, Number(d.in) || 0);
    let b = Number(d.out) > a ? Number(d.out) : dur > a ? dur : a + 2;
    if (dur) b = Math.min(b, dur);
    if (b - a < MIN_LOOP) b = a + MIN_LOOP;
    return { clip: d.clip, in: a, out: b, loop: d.mode !== 'oneshot', pp: d.mode === 'pingpong' };
  }

  // How long a dropped block is: a one-shot its region; a loop one pass of it (a
  // ping-pong one there and back), but at least a bar (two seconds at 120 BPM).
  function blockLen(r) {
    const L = r.out - r.in;
    if (!r.loop) return Math.max(MIN_LEN, L);
    const g = grid();
    return Math.max(r.pp ? 2 * L : L, g ? g.bar : 2);
  }

  // A clip dropped at song time t (already snapped): on its pad's object's track
  // (d.obj), or for a bin chip on track ch. It replaces what it lands on, is
  // selected and saved; Undo takes it back.
  function place(ch, t, d) {
    if (pass) return null;
    const r = regionOf(d);
    if (d && typeof d.obj === 'string' && MV.clips.object(d.obj)) ch = d.obj;
    if (!r || typeof ch !== 'string' || !MV.clips.object(ch)) return null;
    const start = P.clamp(t, 0, Math.max(0, songLength() - MIN_LEN));
    const b = { obj: ch, start, end: start + blockLen(r), clip: r.clip, offset: r.in, rate: 1, loop: r.loop, in: r.in, out: r.out };
    if (r.pp) b.pp = true;
    snapshot();
    cut(ch, b.start, b.end);
    arr.blocks.push(b);
    sel = b;
    save();
    return b;
  }

  // Song time at which a looping block first starts its region again, or null.
  // For a ping-pong block: the first time it turns at its out point.
  function firstLoop(b) {
    if (!b.loop || !(b.rate > 0)) return null;
    const len = b.out - b.in;
    if (len <= 0) return null;
    if (b.pp) {
      const u = phase(b, b.start);
      const tw = b.start + ((u < len ? len : 3 * len) - u) / b.rate;
      return tw < b.end - 1e-6 ? tw : null;
    }
    const p = pos(b, b.start);
    const tw = b.start + (b.out - p) / b.rate;
    return tw < b.end - 1e-6 ? tw : null;
  }

  // A ping-pong block's turns after its start: [{ t, at: 'out'|'in' }], every L / rate.
  function turns(b, upTo) {
    const len = b.out - b.in;
    if (!b.pp || !b.loop || !(b.rate > 0) || len <= 0) return [];
    const u = phase(b, b.start);
    const step = len / b.rate;
    let t = b.start + ((u < len ? len : 2 * len) - u) / b.rate;
    let at = u < len ? 'out' : 'in';
    const out = [];
    for (; t < Math.min(b.end, upTo) - 1e-6 && out.length < 4000; t += step) {
      out.push({ t, at });
      at = at === 'out' ? 'in' : 'out';
    }
    return out;
  }

  // Song time from which a non-looping block holds its last frame, or null.
  function holdFrom(b) {
    if (b.loop || !(b.rate > 0)) return null;
    const th = b.start + (b.out - b.offset) / b.rate;
    return th < b.end ? Math.max(b.start, th) : null;
  }

  function beatsText(sec) {
    const g = grid();
    if (!g) return '';
    const n = Math.round((sec / g.beat) * 100) / 100;
    return ' · ' + n + (n === 1 ? ' beat' : ' beats');
  }
  function loopText(b) {
    const len = b.out - b.in;
    return (b.pp ? 'ping-pong ' : 'loop ') + len.toFixed(2) + ' s' + (b.pp ? ' each way' : '') + beatsText(len / (b.rate || 1));
  }

  // One step of a trim: block b (b0 its fields when the drag began) with its edge
  // at song time t. 'l' moves the start and the offset with it, so the picture
  // under the rest stays put; 'r' moves the end; 'loop' (the first loop line)
  // makes the region longer or shorter.
  function trimTo(b, b0, edge, t) {
    if (edge === 'r') {
      b.end = Math.max(b0.start + MIN_LEN, t);
    } else if (edge === 'l') {
      let lo = 0;
      // A clip that plays once cannot start before its in point.
      if (!b0.loop && b0.rate > 0) lo = Math.max(0, b0.start - (b0.offset - b0.in) / b0.rate);
      const ns = P.clamp(t, Math.min(lo, b0.start), b0.end - MIN_LEN);
      b.start = ns;
      b.offset = b0.rate ? offsetAt(b0, ns) : b0.offset;
    } else if (edge === 'loop' && b0.pp) {
      // Ping-pong: the handle is the first turn at the out point, so it sets one
      // direction's length; the picture at the block's start stays the same.
      const p0 = pos(b0, b0.start);
      const back = dirAt(b0, b0.start) < 0;
      const dur = clipDur(b0.clip) || Infinity;
      const run = b0.rate > 0 ? (t - b0.start) * b0.rate : b0.out - p0;
      // Forward from p0 the turn comes after out - p0; going back, after (p0 - in) + L.
      const want = back ? run - (p0 - b0.in) : b0.in + (p0 - b0.in) + run - b0.in;
      const lo = Math.max(MIN_LOOP, back ? p0 - b0.in + 0.01 : p0 - b0.in + 0.01);
      const len = P.clamp(want, lo, Math.max(dur - b0.in, MIN_LOOP));
      b.out = b0.in + len;
      b.offset = back ? b0.in + 2 * len - (p0 - b0.in) : p0;
    } else if (edge === 'loop') {
      const p0 = pos(b0, b0.start);
      const dur = clipDur(b0.clip) || Infinity;
      const out = b0.rate > 0 ? p0 + (t - b0.start) * b0.rate : b0.out;
      b.offset = p0;
      b.out = P.clamp(out, Math.max(b0.in + MIN_LOOP, p0 + 0.01), Math.max(dur, b0.in + MIN_LOOP));
    }
    dirty = true;
  }

  // A trim was let go: a block grown over a neighbour cuts it.
  function endTrim(b, edge) {
    if (edge === 'l' || edge === 'r') cut(b.obj, b.start, b.end, b);
    save();
  }

  // The handle at x px on track ch (w px wide): a block's left or right edge
  // (within 6 px, less on a narrow block) or its first loop line, or null.
  function handleAt(ch, x, w) {
    let best = null;
    let bd = Infinity;
    for (const b of arr.blocks) {
      if (b.obj !== ch) continue;
      const x1 = X(b.start, w);
      const x2 = X(b.end, w);
      if (x < x1 - 6 || x > x2 + 6) continue;
      const zone = P.clamp((x2 - x1) / 3, 2, 6);
      // Where two blocks touch, the one the pointer is over wins.
      const dl = Math.abs(x - x1) + (x < x1 ? 0.5 : 0);
      const dr = Math.abs(x - x2) + (x > x2 ? 0.5 : 0);
      if (dl <= zone + 0.5 && dl < bd) { bd = dl; best = { b, edge: 'l' }; }
      if (dr <= zone + 0.5 && dr < bd) { bd = dr; best = { b, edge: 'r' }; }
      const tw = firstLoop(b);
      if (tw != null) {
        const xl = X(tw, w);
        const d = Math.abs(x - xl);
        if (d <= 4 && x > x1 + zone && x < x2 - zone && d < bd) { bd = d; best = { b, edge: 'loop' }; }
      }
    }
    return best;
  }

  // Video files dropped from the desktop on track ch at time t: the page takes
  // them as it takes any drop (pads, pool), then the first video becomes a block.
  function placeFiles(ch, t, files) {
    if (MV.mixer && MV.mixer.takeFiles) MV.mixer.takeFiles(files);
    const vid = files.find((f) => /^video\//.test(f.type) || /\.(mp4|m4v|mov|webm|mkv|avi)$/i.test(f.name));
    if (!vid) return;
    const t0 = performance.now();
    const go = () => {
      const e = MV.clips.pool.get(vid.name);
      if (e && (e.dur > 0 || e.error || performance.now() - t0 > 5000)) {
        // The video's own pad's object, if it has one now.
        const pi = MV.clips.pads.findIndex((p) => p && p.clip === vid.name);
        const obj = pi >= 0 ? MV.clips.pads[pi].obj : ch;
        if (place(obj, t, { clip: vid.name, in: 0, out: e.dur || 0, mode: 'loop', obj })) say('Placed ' + vid.name + ' on ' + MV.clips.objectName(obj) + '.');
        fillBin();
        return;
      }
      if (performance.now() - t0 < 5000) setTimeout(go, 100);
    };
    go();
  }

  // ---- the clip bin ---------------------------------------------------------

  // A chip per clip in MV.clips.pool, draggable onto the tracks with the whole
  // clip as its region. Rebuilt when the pool changes: on a 'mv:pool' event on
  // window, or when draw() notices (it compares a short signature now and then).
  const thumbs = new Map(); // url -> small canvas with the clip's first frame
  const binDur = new Map(); // clip name -> duration seen by the thumbnail grabber
  let binSig = '';
  let binCount = 0;

  function poolSig() {
    let s = '';
    for (const e of MV.clips.pool.values()) s += e.name + (e.error ? '!' : '') + e.url + '|';
    return s;
  }

  function grabThumb(entry, cb) {
    if (thumbs.has(entry.url)) { cb(thumbs.get(entry.url)); return; }
    const v = document.createElement('video');
    v.muted = true;
    v.preload = 'auto';
    v.playsInline = true;
    const url = entry.url;
    const done = () => { v.removeAttribute('src'); v.load(); };
    v.addEventListener('loadeddata', () => {
      if (isFinite(v.duration) && v.duration > 0) binDur.set(entry.name, v.duration);
      v.currentTime = Math.min(0.1, (v.duration || 0.2) / 2);
    }, { once: true });
    v.addEventListener('seeked', () => {
      const c = document.createElement('canvas');
      c.width = 64;
      c.height = 36;
      try { c.getContext('2d').drawImage(v, 0, 0, c.width, c.height); } catch (err) { /* not drawable */ }
      thumbs.set(url, c);
      done();
      cb(c);
    }, { once: true });
    v.addEventListener('error', done, { once: true });
    v.src = url;
  }

  function fillBin() {
    if (!ui) return;
    binSig = poolSig();
    const bin = ui.bin;
    bin.textContent = '';
    const entries = Array.from(MV.clips.pool.values()).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    if (!entries.length) {
      bin.append(el('span', 'hint', 'Clips: drop videos on the page, then drag pads onto the tracks (or a clip from here onto an object\'s track).'));
      return;
    }
    for (const e of entries) {
      const chip = el('div', 'achip' + (e.error ? ' missing' : ''));
      chip.draggable = !e.error;
      chip.dataset.clip = e.name;
      chip.title = e.name + (e.error ? ' (could not be read)' : '. Drag onto an object\'s track: the whole clip, looping.');
      chip.style.setProperty('--hue', hue(e.name));
      const th = el('canvas', 'athumb');
      th.width = 64;
      th.height = 36;
      const g = th.getContext('2d');
      g.fillStyle = 'hsl(' + hue(e.name) + ' 55% 32%)';
      g.fillRect(0, 0, th.width, th.height);
      if (e.gen) { if (e.swatch) g.drawImage(e.swatch, 0, 0, th.width, th.height); }
      else if (!e.error) grabThumb(e, (c) => g.drawImage(c, 0, 0, th.width, th.height));
      chip.append(th, el('span', 'aname', MV.clips.clipLabel(e.name)));
      chip.addEventListener('dragstart', (ev) => {
        const data = { clip: e.name, in: 0, out: clipDur(e.name), mode: 'loop', obj: null, pad: null };
        ev.dataTransfer.setData(CLIP_TYPE, JSON.stringify(data));
        ev.dataTransfer.setData('text/plain', e.name);
        ev.dataTransfer.effectAllowed = 'copy';
      });
      bin.append(chip);
    }
  }

  // The stretch a..b as an arrangement of its own, starting at zero.
  function slice(a, b) {
    const blocks = [];
    for (const k of arr.blocks) {
      const s0 = Math.max(k.start, a);
      const e0 = Math.min(k.end, b);
      if (e0 > s0) blocks.push(Object.assign({}, k, { start: s0 - a, end: e0 - a, offset: offsetAt(k, s0) }));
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

  // One frame of recording for an object that is being played by hand: a block
  // while it shows, a gap while it is hidden.
  // With a punch range the first frame inside it writes from the punch-in on
  // (a new block starts there); a pressed object in Touch or Add mode
  // stops being written when its block ends by itself (hidden, or a one-shot
  // played through), and its old blocks play again from there.
  function recordChannel(i, t) {
    const d = MV.clips.describe(i);
    let b = pass.open[i];
    if (pass.punch && pass.at[i] < pass.punch[0]) pass.at[i] = pass.punch[0];
    if (pass.touched[i] && (!d.ready || (!d.loop && d.rate === 0))) { endTouch(i, t); return; }
    if (!inPunch(t)) return;
    if (!d.ready) {
      closeBlock(i);
      cut(i, pass.at[i], t);
      pass.at[i] = t;
      return;
    }
    const pp = !!(d.pp && d.loop);
    // A block's rate is clip time per second of song time: a pad playing at its own
    // rate while the transport runs at 2× covers half as much clip per song second.
    const rate = d.rate / (MV.audio.speed || 1);
    let same = b && b.clip === d.clip && b.rate === rate && b.loop === d.loop && !!b.pp === pp &&
      Math.abs(b.in - d.in) < 0.001 && Math.abs(b.out - d.out) < 0.001;
    if (same && !d.seeking) {
      // Scrubbed, restarted or drifted: the block no longer predicts where the clip is.
      // (Ping-pong folds smoothly at its turns, so no wrap to allow for.)
      let off = Math.abs(pos(b, t) - d.time);
      if (b.loop && !pp) off = Math.min(off, Math.abs(b.out - b.in - off));
      if (off > 0.3) same = false;
    }
    if (!same) {
      closeBlock(i);
      // A ping-pong block starts at its phase: going back, past out.
      let offset = pp && d.dir < 0 ? 2 * d.out - d.time : d.time;
      // It starts where the last frame left off (at the punch-in, the punch-in), so
      // no sliver of the old track is left between; it was already playing there.
      let start = t;
      if (!pp && pass.at[i] < t) {
        start = pass.at[i];
        offset -= (t - start) * rate;
        if (!d.loop) offset = Math.max(d.in, offset);
      }
      b = pass.open[i] = { obj: i, start, end: t, clip: d.clip, offset, rate, loop: d.loop, in: d.in, out: d.out };
      if (pp) b.pp = true;
      arr.blocks.push(b);
    }
    cut(i, pass.at[i], t, b);
    b.end = t;
    pass.at[i] = t;
    dirty = true;
  }

  // A pressed object's block ended by itself (Touch or Add mode): it is no longer
  // played by hand, and what was arranged after this point plays again.
  function endTouch(i, t) {
    closeBlock(i);
    delete pass.touched[i];
    pass.live[i] = false;
    pass.at[i] = t;
    dirty = true;
  }

  // The song reached the punch-out: what is open is written up to it, then
  // nothing more this pass; the arrangement plays everything again.
  function punchOut(t) {
    const to = pass.punch[1];
    for (const i of Object.keys(pass.live)) {
      if (pass.live[i] && pass.entered) {
        const b = pass.open[i];
        if (b) { cut(i, pass.at[i], to, b); b.end = to; }
        else if (!pass.touched[i]) cut(i, pass.at[i], to);
      }
      closeBlock(i);
      pass.live[i] = false;
      pass.at[i] = t;
    }
    pass.touched = {};
    for (const id of Object.keys(pass.latch)) finish(id, Math.max(pass.latch[id].inT, to - 0.001), to, t);
    pass.punchedOut = true;
    dirty = true;
  }

  // Touch: a slider let go (pointerup, or TOUCH_MS without input from a knob)
  // goes back to its old curve.
  function releaseTouches(t) {
    const now = performance.now();
    for (const id of Object.keys(pass.latch)) {
      const L = pass.latch[id];
      if (!L.touch || held.has(id)) continue;
      if (L.upT != null) finish(id, Math.max(L.inT, L.upT), Math.max(L.inT, L.upT) + RAMP, t);
      else if (now - L.inNow > TOUCH_MS) finish(id, L.inT, L.inT + RAMP, t);
    }
  }

  // ---- recording passes -----------------------------------------------------

  function snapshot() {
    undo.push(JSON.stringify(arr));
    if (undo.length > MAX_UNDO) undo.shift();
  }

  function beginPass(t) {
    snapshot();
    pass = { live: {}, open: {}, at: {}, latch: {}, touched: {}, before: undo[undo.length - 1],
      punch: punchOn() ? punchSpan() : null, entered: false, punchedOut: false };
    for (const i of MV.clips.objectIds()) passStart(i, t);
  }

  // Where Punch writes: the ruler selection, else the loop brace, else nowhere set (null).
  function punchSpan() {
    if (range) return range.slice();
    const l = loopSpan();
    return l ? l.slice() : null;
  }

  // ---- the loop brace -------------------------------------------------------

  function loopSpan() { // [start, end] of the brace, or null with none
    return loop.start != null && loop.end > loop.start ? [loop.start, loop.end] : null;
  }
  function readLoop(d) {
    const ok = d && typeof d === 'object' && Number.isFinite(d.start) && Number.isFinite(d.end) && d.end > d.start;
    return { on: !!(d && d.on && ok), start: ok ? Math.max(0, d.start) : null, end: ok ? d.end : null };
  }
  // Tell the transport (audio.js), keeping the end inside the song.
  function pushLoop() {
    const l = loopSpan();
    if (!l) { MV.audio.setLoop(false, 0, 0); return; }
    const end = MV.audio.hasSong && MV.audio.duration > 0 ? Math.min(l[1], MV.audio.duration) : l[1];
    MV.audio.setLoop(loop.on && end - l[0] >= MIN_BRACE, l[0], end);
  }
  const MIN_BRACE = 0.1; // shortest loop, in seconds, unsnapped
  // Set the brace to a..b (on: switch Loop on or off too; undefined leaves it).
  function setLoop(a, b, on) {
    if (a != null && b != null) {
      a = Math.max(0, Math.min(a, b));
      b = Math.max(a + MIN_BRACE, Math.max(a, b));
      loop.start = a;
      loop.end = b;
    }
    if (on !== undefined) loop.on = !!on && !!loopSpan();
    pushLoop();
    saveLoop();
    dirty = true;
    if (ui) ui.loopBtn.classList.toggle('on', loop.on);
  }
  function toggleLoop() {
    if (!loopSpan()) { const d = defaultBrace(); setLoop(d[0], d[1], true); return; }
    setLoop(null, null, !loop.on);
  }
  // With no brace yet: four bars from the bar the playhead is in (8 s without a tempo).
  function defaultBrace() {
    const t = MV.audio.time;
    const g = grid();
    if (!g) { const a = Math.floor(t); return [a, a + 8]; }
    const a = Math.max(0, g.one + Math.floor((t - g.one) / g.bar + 1e-6) * g.bar);
    return [a, a + 4 * g.bar];
  }
  // Cmd/Ctrl-L: loop the ruler selection, else the selected block; else Loop on / off.
  function loopKey() {
    const span = range ? range : sel ? [sel.start, sel.end] : null;
    if (span && span[1] - span[0] >= MIN_BRACE) setLoop(span[0], span[1], true);
    else toggleLoop();
  }
  // The brace is saved with the arrangement (the browser's copy) but takes no Undo step.
  function saveLoop() { save(); }

  // A wrap of the loop while recording: what is being written goes up to the loop's
  // end and that pass ends; tick() starts the next one at the loop's start.
  function wrapPass(end) {
    if (!pass) return;
    if (pass.punch && !pass.punchedOut && end >= pass.punch[1]) punchOut(end);
    else {
      for (const i of Object.keys(pass.live)) if (pass.live[i]) recordChannel(i, end);
      for (const id in pass.latch) {
        const L = pass.latch[id];
        if (end > L.at) { removeRange(arr.lanes[id], L.at, end); L.at = end - 0.001; }
      }
    }
    endPass();
  }

  // An object with nothing arranged yet is recorded from the start; one that
  // already has blocks keeps playing them until you touch it.
  function passStart(i, t) {
    pass.live[i] = !arr.blocks.some((b) => b.obj === i);
    pass.open[i] = null;
    pass.at[i] = t;
  }

  function endPass() {
    if (!pass) return;
    for (const i of Object.keys(pass.open)) closeBlock(i);
    for (const id of Object.keys(pass.latch)) {
      const L = pass.latch[id];
      const lane = arr.lanes[id];
      if (!lane) continue;
      // Touch, or inside a punch range: the old curve comes back where you stopped.
      if (L.touch) { finish(id, L.at, L.at + RAMP, L.at); thin(id, 0.004); continue; }
      if (pass.punch) { finish(id, L.at, L.at + 0.001, L.at); continue; }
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
    saveTimer = setTimeout(flushSave, 300);
  }
  function flushSave() {
    if (!saveTimer) return;
    clearTimeout(saveTimer);
    saveTimer = 0;
    try { localStorage.setItem(LS + songKey, JSON.stringify(Object.assign({ plugins: pluginsUsed() }, arr, { loop }))); } catch (e) { /* private window or full */ }
  }
  function isEmpty(a) {
    return !a.blocks.length && !Object.values(a.lanes).some((l) => l && l.length);
  }
  // Where the arranged material ends: the last block's end or lane point.
  function contentEnd() {
    let end = 0;
    for (const b of arr.blocks) end = Math.max(end, b.end);
    for (const id in arr.lanes) for (const p of arr.lanes[id]) end = Math.max(end, p[0]);
    return end;
  }

  // Arrangements from before objects: a block on channel 0 to 3 ('ch') goes to the
  // object of the first pad holding its clip (dropped if no pad holds it), and the
  // old layer lanes ('c<n>.…') are dropped. Returns what was changed, for a note.
  function migrate(a) {
    let moved = 0, lost = 0, lanes = 0;
    a.blocks = a.blocks.filter((b) => {
      if (!b || typeof b !== 'object' || typeof b.clip !== 'string') { lost++; return false; }
      // Ping-pong only on a looping block; anything else in the flag is dropped.
      if ('pp' in b && !(b.pp === true && b.loop)) delete b.pp;
      if (typeof b.obj === 'string') return true;
      const pad = MV.clips.pads.find((p) => p && p.clip === b.clip);
      delete b.ch;
      if (!pad) { lost++; return false; }
      b.obj = pad.obj;
      moved++;
      return true;
    });
    for (const id of Object.keys(a.lanes)) if (/^c\d\./.test(id) || id === 'xfade') { delete a.lanes[id]; lanes++; }
    return { moved, lost, lanes };
  }

  // keepLoop: the loop brace stays as it is unless data has one of its own (Undo,
  // Clear and the like); otherwise it is data's, or none.
  function adopt(data, keepLoop) {
    if (data && data.loop !== undefined) loop = readLoop(data.loop);
    else if (!keepLoop) loop = readLoop(null);
    pushLoop();

    const ok = data && Array.isArray(data.blocks) && data.lanes && typeof data.lanes === 'object' && !Array.isArray(data.lanes);
    arr = ok ? { blocks: data.blocks, lanes: data.lanes } : { blocks: [], lanes: {} };
    const missingPlugins = ok ? expectPlugins(data.plugins) : [];
    if (missingPlugins.length) say('This arrangement uses plugins not loaded here: ' + missingPlugins.join(', ') + '. Their lanes wait until they are loaded (Setup, Plugins).');
    const m = migrate(arr);
    if (m.moved || m.lost || m.lanes) {
      say('Arrangement from the layer version: ' + [m.moved && m.moved + ' blocks moved onto objects', m.lost && m.lost + ' blocks with no pad left out',
        m.lanes && m.lanes + ' layer lanes dropped'].filter(Boolean).join(', ') + '.');
    }
    // An object's lanes are kept while it is gone (a cleared pad, brought back by
    // Undo): hidden and silent, as an effect's lanes wait for their effect.
    for (const id of Object.keys(arr.lanes)) if ((!kind(id) && !/^[og]\d+\./.test(id)) || !Array.isArray(arr.lanes[id])) delete arr.lanes[id];
    sel = null;
    hover = null;
    readout = null;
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

  // The loop brace: a bar with grips at its ends, in the accent colour while Loop
  // is on, grey while off; red corner marks when Punch uses it (no ruler selection).
  function drawLoopBar() {
    const { g, w, h } = prep(ui.loopBar);
    const l = loopSpan();
    if (!w || !l) return;
    const x1 = X(l[0], w), x2 = X(l[1], w);
    if (x2 < 0 || x1 > w) return;
    const col = loop.on ? css('--accent2', '#3ff0d0') : css('--dim', '#888');
    g.globalAlpha = loop.on ? 0.85 : 0.4;
    g.fillStyle = col;
    g.fillRect(x1, 2, Math.max(1, x2 - x1), h - 4);
    g.globalAlpha = 1;
    g.fillRect(x1, 0, 2, h);
    g.fillRect(x2 - 2, 0, 2, h);
    if (punchOn() && !range) {
      g.fillStyle = '#ff3b3b';
      g.beginPath(); g.moveTo(x1, 0); g.lineTo(x1 + 6, 0); g.lineTo(x1, 6); g.fill();
      g.beginPath(); g.moveTo(x2, 0); g.lineTo(x2 - 6, 0); g.lineTo(x2, 6); g.fill();
    }
  }

  function hue(name) {
    let n = 0;
    for (let i = 0; i < name.length; i++) n = (n * 31 + name.charCodeAt(i)) % 360;
    return n;
  }

  // Faint bar lines (and beat lines when there is room) under the blocks.
  function drawGrid(g, w, h) {
    const G = grid();
    if (!G) return;
    const px = (s) => (s / view.span) * w;
    for (const [step, alpha] of [[G.beat, 0.035], [G.bar, 0.08]]) {
      if (px(step) < (step === G.bar ? 6 : 12)) continue;
      g.fillStyle = 'rgba(255,255,255,' + alpha + ')';
      const k0 = Math.ceil((view.t0 - G.one) / step);
      for (let t = G.one + k0 * step; t < view.t0 + view.span; t += step) g.fillRect(Math.round(X(t, w)), 0, 1, h);
    }
  }

  function grip(g, x, h, on) {
    g.fillStyle = on ? '#fff' : 'rgba(255,255,255,.45)';
    g.fillRect(x - 1.5, 5, 3, h - 10);
  }

  function drawTrack(i) {
    const c = ui.tracks.get(i);
    if (!c) return;
    const { g, w, h } = prep(c);
    if (!w) return;
    g.font = '11px ui-monospace, Menlo, monospace';
    drawGrid(g, w, h);
    for (const b of arr.blocks) {
      if (b.obj !== i) continue;
      const x1 = X(b.start, w);
      const x2 = X(b.end, w);
      if (x2 < 0 || x1 > w) continue;
      const entry = MV.clips.pool.get(b.clip);
      const missing = !entry || entry.error;
      const bw = Math.max(1, x2 - x1 - 1);
      g.fillStyle = 'hsl(' + hue(b.clip) + ' 55% ' + (missing ? 14 : b.rate === 0 ? 22 : 32) + '%)';
      g.fillRect(x1, 2, bw, h - 4);
      // A clip that plays once and holds its last frame: the held part darker.
      const th = holdFrom(b);
      if (th != null) {
        const xh = X(th, w);
        g.fillStyle = 'rgba(0,0,0,.42)';
        g.fillRect(xh, 2, x1 + bw - xh, h - 4);
      }
      // Where a looping block starts its region again: a faint line each time,
      // the first one a handle for the loop length. A ping-pong block turns
      // instead: a faint line with a small ◁ where it turns back at its out point
      // and ▷ where it turns forward again at its in point.
      const tw = firstLoop(b);
      if (b.pp && b.rate > 0) {
        const step = (b.out - b.in) / b.rate;
        const hot = hover && hover.b === b && hover.edge === 'loop';
        if ((step / view.span) * w >= 3) {
          const marks = (step / view.span) * w >= 14;
          for (const k of turns(b, view.t0 + view.span)) {
            if (tw != null && Math.abs(k.t - tw) < 1e-6) continue;
            const xk = Math.round(X(k.t, w));
            if (xk < -8) continue;
            g.fillStyle = 'rgba(255,255,255,.22)';
            g.fillRect(xk, 3, 1, h - 6);
            if (marks) {
              g.fillStyle = 'rgba(255,255,255,.45)';
              g.beginPath();
              if (k.at === 'out') { g.moveTo(xk - 1, h - 7); g.lineTo(xk - 6, h - 4.5); g.lineTo(xk - 1, h - 2); }
              else { g.moveTo(xk + 2, h - 7); g.lineTo(xk + 7, h - 4.5); g.lineTo(xk + 2, h - 2); }
              g.fill();
            }
          }
        }
        if (tw != null) {
          const xl = Math.round(X(tw, w));
          g.fillStyle = hot ? '#fff' : 'rgba(255,255,255,.5)';
          g.fillRect(xl, 2, 1, h - 4);
          g.beginPath();
          g.moveTo(xl - 3.5, 2); g.lineTo(xl + 4.5, 2); g.lineTo(xl + 0.5, 7);
          g.fill();
          g.beginPath(); // ◁: it turns back here
          g.moveTo(xl - 1, h - 7); g.lineTo(xl - 6, h - 4.5); g.lineTo(xl - 1, h - 2);
          g.fill();
        }
      } else if (tw != null) {
        const step = (b.out - b.in) / b.rate;
        const hot = hover && hover.b === b && hover.edge === 'loop';
        if ((step / view.span) * w >= 3) {
          g.fillStyle = 'rgba(255,255,255,.22)';
          for (let t = tw + step; t < b.end - 1e-6; t += step) g.fillRect(Math.round(X(t, w)), 3, 1, h - 6);
        }
        const xl = Math.round(X(tw, w));
        g.fillStyle = hot ? '#fff' : 'rgba(255,255,255,.5)';
        g.fillRect(xl, 2, 1, h - 4);
        g.beginPath(); // a small tab at the top marks it as something to drag
        g.moveTo(xl - 3.5, 2); g.lineTo(xl + 4.5, 2); g.lineTo(xl + 0.5, 7);
        g.fill();
      }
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
        const tag = (missing ? 'missing: ' : '') + (b.pp ? '⇄ ' : '') + b.clip + (b.rate === 0 ? ' (held)' : b.rate !== 1 ? ' ×' + b.rate.toFixed(2) : '');
        g.fillText(tag, Math.max(x1, 0) + 7, h / 2 + 4);
        g.restore();
      }
      if (hover && hover.b === b && (hover.edge === 'l' || hover.edge === 'r')) grip(g, hover.edge === 'l' ? x1 + 2 : x1 + bw - 2, h, true);
      else if (b === sel && x2 - x1 > 14) { grip(g, x1 + 3, h, false); grip(g, x1 + bw - 3, h, false); }
    }
    if (ghost && ghost.ch === i) {
      const x1 = X(ghost.start, w);
      const x2 = X(ghost.end, w);
      g.fillStyle = 'rgba(63,240,208,.22)';
      g.fillRect(x1, 2, Math.max(2, x2 - x1 - 1), h - 4);
      g.strokeStyle = css('--accent2', '#3fd');
      g.setLineDash([3, 3]);
      g.lineWidth = 1;
      g.strokeRect(x1 + 0.5, 2.5, Math.max(2, x2 - x1 - 2), h - 5);
      g.setLineDash([]);
      if (ghost.clip && x2 - x1 > 30) {
        g.save();
        g.beginPath();
        g.rect(x1, 0, x2 - x1 - 4, h);
        g.clip();
        g.fillStyle = '#dffaf4';
        g.fillText(ghost.clip, Math.max(x1, 0) + 7, h / 2 + 4);
        g.restore();
      }
    }
    if (readout && readout.ch === i) {
      const x = X(readout.t, w);
      const tw = g.measureText(readout.text).width + 10;
      const lx = P.clamp(x + 6, 0, w - tw);
      g.fillStyle = 'rgba(8,8,12,.88)';
      g.fillRect(lx, 3, tw, h - 6);
      g.fillStyle = '#fff';
      g.fillText(readout.text, lx + 5, h / 2 + 4);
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

  // The tracks: one per object that has blocks, is showing, or had a track before
  // (so rows do not come and go as you show and hide things), in pad order; then
  // objects with blocks but no pad any more. Rebuilt when that list changes.
  const tracked = new Set();
  function syncTracks() {
    if (!ui || !ui.wireTrack) return;
    const objs = MV.clips.objectIds();
    for (const id of objs) if (MV.clips.visible(id)) tracked.add(id);
    for (const b of arr.blocks) tracked.add(b.obj);
    const ids = objs.filter((id) => tracked.has(id));
    for (const b of arr.blocks) if (!ids.includes(b.obj)) ids.push(b.obj);
    const key = ids.map((id) => id + ':' + MV.clips.padOf(id) + ':' + MV.clips.objectName(id)).join('|');
    if (key === trackKey) return;
    trackKey = key;
    trackIds = ids;
    for (const [id, c] of ui.tracks) if (id !== 'new' && !ids.includes(id)) { c.parentElement.remove(); ui.tracks.delete(id); }
    for (const id of ids) {
      let c = ui.tracks.get(id);
      if (!c) {
        const row = el('div', 'arow track');
        row.dataset.obj = id;
        c = el('canvas');
        c.addEventListener('wheel', onWheel, { passive: false });
        row.append(el('div', 'agut'), c);
        ui.tracks.set(id, c);
        ui.wireTrack(c, id);
      }
      // Its pad's number and clip, with a swatch of its colour (colours.js), as on its pad.
      const gut = c.previousSibling;
      const pi = MV.clips.padOf(id);
      const name = pi >= 0 ? (pi + 1) + ' · ' + (MV.clips.pads[pi] ? MV.clips.pads[pi].clip : '') : id + ' (no pad)';
      gut.textContent = '';
      const sw = el('i', 'aswatch');
      sw.style.background = MV.colours.css(MV.colours.keyOf(id));
      gut.append(sw, el('span', 'aname', name));
      gut.title = MV.clips.objectName(id) + '. When its blocks are, it shows; between them it is hidden. Drag its pad here, or a clip from the bin.';
      ui.trackBox.append(c.parentElement); // in order
    }
    dirty = true;
  }

  function draw() {
    if (!ui) return;
    if (++binCount % 30 === 0 && !dragInfo && poolSig() !== binSig) fillBin();
    syncTracks();
    const t = MV.audio.time;
    const w = ui.ruler.clientWidth;
    if (dirty && w) {
      dirty = false;
      drawRuler();
      drawLoopBar();
      for (const i of trackIds) drawTrack(i);
      drawTrack('new');

      for (const id of laneRows.keys()) drawLane(id);
    }
    const x = X(t, w);
    ui.playhead.style.transform = 'translateX(' + x + 'px)';
    ui.playhead.hidden = x < 0 || x > w;
    if (range && w) {
      const x1 = P.clamp(X(range[0], w), 0, w);
      const x2 = P.clamp(X(range[1], w), 0, w);
      ui.range.style.transform = 'translateX(' + x1 + 'px)';
      ui.range.style.width = Math.max(0, x2 - x1) + 'px';
    }
    ui.range.hidden = !range;
    ui.range.classList.toggle('punch', punchOn());
    ui.touchBtn.textContent = touchMode() ? 'Touch' : 'Latch';
    ui.touchBtn.classList.toggle('on', touchMode());
    ui.punchBtn.classList.toggle('on', punchOn());
    ui.addBtn.classList.toggle('on', addMode());
    ui.loopBtn.classList.toggle('on', loop.on);
    const ex = MV.exporter.active;
    ui.stopExport.hidden = !ex;
    ui.exportMenu.hidden = !!ex;
    ui.exportMenu.options[2].disabled = ui.exportMenu.options[3].disabled = !range;
    ui.exportMenu.options[4].disabled = !loopSpan();
    if (ex) note = { text: 'Exporting ' + ex.file + ' in real time: ' + stamp(MV.audio.time) + ' of ' + stamp(ex.b) + '. Keep this tab in front.' + (ex.webm ? ' ' + MV.exporter.WEBM_NOTE : ''), until: performance.now() + 300 };
    ui.rec.classList.toggle('on', armed);
    ui.rec.classList.toggle('live', !!pass);
    ui.follow.classList.toggle('on', follow);
    if (note && performance.now() > note.until) note = null;
    ui.status.textContent = note ? note.text
      : pass && pass.punch && !inPunch(t) ? (pass.punchedOut ? 'Punched out: playing back.' : 'Pre-roll: recording starts at ' + stamp(pass.punch[0]) + '.')
      : pass ? 'Recording. Play the clips and move the controls.'
      : armed ? 'Armed. Recording starts when the transport plays.'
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
    const touchBtn = button('Latch', 'Latch: a control you touch is rewritten until Rec stops. Touch: only while you hold or move it; then the old curve comes back (pads: until the pressed block ends)', () => MV.arr.toggleTouch());
    touchBtn.id = 'arrTouch';
    const punchBtn = button('Punch', 'Punch in/out: Rec writes only inside the part selected on the time ruler (Shift-drag), or with none the loop brace; play from earlier for a pre-roll', () => MV.arr.togglePunch());
    punchBtn.id = 'arrPunch';
    const addBtn = button('Add', 'Add: pad presses add blocks over what is arranged instead of rewriting the track; the old blocks play again after each one', () => MV.arr.toggleAdd());
    addBtn.id = 'arrAdd';
    const loopBtn = button('Loop', 'Loop: play the part under the brace above the time ruler over and over (Cmd/Ctrl-L; with a ruler selection or a selected block, loops that). Drag in the strip above the ruler to draw, move or resize the brace', () => MV.arr.toggleLoop());
    loopBtn.id = 'arrLoop';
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
    for (const [text, value] of [['Export…', ''], ['Video: whole song', 'video'], ['Video: selected part', 'video-part'], ['Arrangement file: selected part', 'file-part'], ['Video: loop', 'video-loop']]) {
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
      el('h2', '', 'Arrangement'), status, rec, P.learnDot('arr.rec', 'record'),
      touchBtn, P.learnDot('arr.touch', 'latch / touch'), punchBtn, P.learnDot('arr.punch', 'punch'), addBtn, P.learnDot('arr.add', 'add'), loopBtn, P.learnDot('arr.loop', 'loop'), fol, P.learnDot('arr.follow', 'follow'),
      button('Undo', 'Undo the last recording or edit', () => MV.arr.undo()), add,
      button('−', 'Zoom out', () => zoom(1.6)), button('+', 'Zoom in', () => zoom(1 / 1.6)),
      button('Fit', 'Show the whole song', () => setView(0, songLength())),
      button('Save', 'Save the arrangement to a file (the same file again after the first time)', () => saveFile(false)),
      button('Save as…', 'Save the arrangement to a new file', () => saveFile(true)),
      button('Open…', 'Load an arrangement file', openFile), exportMenu, stopExport,
      button('Clear', 'Empty the arrangement (Undo brings it back)', () => { if (pass) return; snapshot(); adopt({ blocks: [], lanes: {} }, true); save(); })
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
    const loopBar = mk('', 'loopbar');
    const ruler = mk('', 'ruler');
    // The tracks (syncTracks makes one per object), then a last row to drop a pad
    // on for a track of its own.
    const tracks = new Map();
    const trackBox = el('div', 'atracks');
    rows.append(trackBox);
    const newRow = el('div', 'arow track newtrack');
    const newGut = el('div', 'agut');
    newGut.append(el('span', 'aname hint', '+ track'));
    newGut.title = 'Drop a pad here: its block goes on its object\'s track (made if it has none).';
    const newCanvas = el('canvas');
    newCanvas.addEventListener('wheel', onWheel, { passive: false });
    newRow.append(newGut, newCanvas);
    rows.append(newRow);
    tracks.set('new', newCanvas);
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
    // The clip bin: every clip in the pool, to drag onto an object's track.
    const bin = el('div', 'abin');
    bin.title = 'Every loaded clip. Drag one onto an object\'s track; drop videos on the page to add more.';
    root.append(head, bin, rows, imp);
    ui = { root, status, rec, touchBtn, punchBtn, addBtn, loopBtn, loopBar, follow: fol, add, ruler, tracks, trackBox, lanes, playhead, range: rangeEl, exportMenu, stopExport,
      autoBar, autoToggle, autoCount, autoSmall, picker, bin, wireTrack: null };
    fillBin();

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

    // The loop strip: drag empty space to draw the brace, its body to move it, its
    // ends to resize it (snapped; Alt or Shift: free). A click on it selects its span.
    let ldrag = null;
    const ltime = (e) => {
      const r = loopBar.getBoundingClientRect();
      return P.clamp(T(e.clientX - r.left, r.width), 0, songLength());
    };
    const lpart = (e) => { // 'a' | 'b' (its ends) | 'body' | null, under the pointer
      const l = loopSpan();
      const w = loopBar.clientWidth;
      if (!l || !w) return null;
      const r = loopBar.getBoundingClientRect();
      const x = e.clientX - r.left;
      const xa = X(l[0], w), xb = X(l[1], w);
      const grab = Math.min(6, Math.max(2, (xb - xa) / 4));
      if (Math.abs(x - xa) <= grab) return 'a';
      if (Math.abs(x - xb) <= grab) return 'b';
      return x > xa && x < xb ? 'body' : null;
    };
    loopBar.title = 'Loop brace. Drag here to draw it, drag it to move it, drag its ends to resize it (Alt: no snap). Click it to select its span; double-click to switch Loop on or off.';
    loopBar.addEventListener('pointerdown', (e) => {
      const part = lpart(e);
      const t = ltime(e);
      ldrag = { part: part || 'draw', t, x: e.clientX, l: loopSpan(), moved: false };
      try { loopBar.setPointerCapture(e.pointerId); } catch (err) { /* synthetic event */ }
    });
    loopBar.addEventListener('pointermove', (e) => {
      if (!ldrag) { const p = lpart(e); loopBar.style.cursor = p === 'a' || p === 'b' ? 'ew-resize' : p ? 'grab' : 'crosshair'; return; }
      if (!ldrag.moved && Math.abs(e.clientX - ldrag.x) < 3) return;
      ldrag.moved = true;
      const w = loopBar.clientWidth;
      const t = ltime(e);
      const len = songLength();
      const min = Math.max(MIN_BRACE, e.altKey || e.shiftKey ? 0 : snapStep(w));
      const l = ldrag.l;
      if (ldrag.part === 'draw') {
        const a = snap(ldrag.t, w, e), b = snap(t, w, e);
        const lo = Math.min(a, b), hi = Math.max(a, b);
        if (hi - lo >= min) setLoop(lo, hi, true); // a brace drawn is one to loop
      } else if (ldrag.part === 'body') {
        const d = l[1] - l[0];
        const a = P.clamp(snap(l[0] + (t - ldrag.t), w, e), 0, Math.max(0, len - d));
        setLoop(a, a + d);
      } else if (ldrag.part === 'a') {
        setLoop(P.clamp(snap(t, w, e), 0, l[1] - min), l[1]);
      } else {
        setLoop(l[0], P.clamp(snap(t, w, e), l[0] + min, len));
      }
    });
    const lup = () => {
      if (ldrag && !ldrag.moved && ldrag.part !== 'draw') { const l = loopSpan(); if (l) range = l.slice(); }
      ldrag = null;
    };
    loopBar.addEventListener('pointerup', lup);
    loopBar.addEventListener('pointercancel', () => { ldrag = null; });
    loopBar.addEventListener('dblclick', () => MV.arr.toggleLoop());

    // tracks: click a block to select it, drag to move it in time; drag its edges
    // to trim it, the first loop line to change its loop length; drop clips on them.
    const wireTrack = (ui.wireTrack = (canvas, i) => {
      let drag = null;
      const time = (e) => {
        const r = canvas.getBoundingClientRect();
        return T(e.clientX - r.left, r.width);
      };
      const setHover = (h) => {
        const same = h && hover && h.b === hover.b && h.edge === hover.edge;
        if (!same && (h || hover)) dirty = true;
        hover = h;
        canvas.style.cursor = !h ? '' : h.edge === 'loop' ? 'col-resize' : 'ew-resize';
        if (!drag) readout = h && h.edge === 'loop' ? { ch: i, t: firstLoop(h.b), text: loopText(h.b) } : null;
      };
      canvas.addEventListener('pointerdown', (e) => {
        if (pass) return;
        const r = canvas.getBoundingClientRect();
        const h = handleAt(i, e.clientX - r.left, r.width);
        sel = h ? h.b : blockAt(i, time(e));
        dirty = true;
        if (!sel) return;
        try { canvas.setPointerCapture(e.pointerId); } catch (err) { /* synthetic event */ }
        if (h) {
          setHover(h);
          drag = { trim: h.edge, b: sel, b0: Object.assign({}, sel), moved: false, x: e.clientX };
          return;
        }
        // Alt-drag moves the block alone and leaves its automation where it is.
        drag = { b: sel, t: time(e), start: sel.start, len: sel.end - sel.start, moved: false, alone: e.altKey };
      });
      canvas.addEventListener('pointermove', (e) => {
        if (!drag) {
          if (pass) return;
          const r = canvas.getBoundingClientRect();
          setHover(handleAt(i, e.clientX - r.left, r.width));
          return;
        }
        if (drag.trim) {
          if (!drag.moved && Math.abs(e.clientX - drag.x) < 2) return;
          if (!drag.moved) { snapshot(); drag.moved = true; }
          trimTo(drag.b, drag.b0, drag.trim, snap(time(e), canvas.clientWidth, e));
          if (drag.trim === 'loop') {
            const tw = firstLoop(drag.b);
            readout = { ch: i, t: tw == null ? drag.b.end : tw, text: loopText(drag.b) };
          }
          return;
        }
        const dt = time(e) - drag.t;
        if (!drag.moved && Math.abs((dt / view.span) * canvas.clientWidth) < 3) return;
        if (!drag.moved) { snapshot(); drag.moved = true; }
        drag.b.start = Math.max(0, drag.start + dt);
        drag.b.end = drag.b.start + drag.len;
        dirty = true;
      });
      const end = () => {
        if (drag && drag.moved) {
          if (drag.trim) {
            endTrim(drag.b, drag.trim);
            if (drag.trim === 'loop') say('Loop length ' + loopText(drag.b).slice(5) + '.');
          } else {
            dropBlock(drag.b, drag.start, drag.alone);
          }
        }
        if (drag && drag.trim) readout = null;
        drag = null;
        dirty = true;
      };
      canvas.addEventListener('pointerup', end);
      canvas.addEventListener('pointercancel', end);
      canvas.addEventListener('pointerleave', () => { if (!drag) setHover(null); });

      // Drops: a pad or bin chip (CLIP_TYPE), or video files from the desktop.
      const accepts = (e) => {
        const types = Array.from((e.dataTransfer && e.dataTransfer.types) || []);
        return types.includes(CLIP_TYPE) ? 'clip' : types.includes('Files') || types.includes(MV.helper.MEDIA) ? 'files' : null;
      };
      canvas.addEventListener('dragover', (e) => {
        const what = accepts(e);
        if (!what || pass) return;
        e.preventDefault();
        e.stopPropagation(); // not a drop on the page as a whole
        e.dataTransfer.dropEffect = 'copy';
        const t = Math.max(0, snap(time(e), canvas.clientWidth, e));
        const r = what === 'clip' ? regionOf(dragInfo) : null;
        const len = r ? blockLen(r) : grid() ? grid().bar : 2;
        // A pad's block lands on its own object's track, whichever track it is over.
        const own = dragInfo && typeof dragInfo.obj === 'string' && trackIds.includes(dragInfo.obj) ? dragInfo.obj : i;
        if (!ghost || ghost.ch !== own || ghost.start !== t || ghost.end !== t + len) {
          ghost = { ch: own, start: t, end: t + len, clip: r ? r.clip : '' };
          dirty = true;
        }
      });
      canvas.addEventListener('dragleave', () => { if (ghost) { ghost = null; dirty = true; } });
      canvas.addEventListener('drop', (e) => {
        const what = accepts(e);
        if (!what) return;
        e.preventDefault();
        e.stopPropagation();
        const stage = document.getElementById('stage');
        if (stage) stage.classList.remove('over');
        const t = Math.max(0, snap(time(e), canvas.clientWidth, e));
        ghost = null;
        dirty = true;
        if (pass) return;
        if (what === 'files') { placeFiles(i, t, MV.helper.isMediaDrag(e) ? MV.helper.dropFiles(e) : Array.from(e.dataTransfer.files)); return; }
        let d = null;
        try { d = JSON.parse(e.dataTransfer.getData(CLIP_TYPE)); } catch (err) { /* not ours after all */ }
        dragInfo = null;
        const b = place(i, t, d);
        if (b) say('Placed ' + d.clip + ' on ' + MV.clips.objectName(b.obj) + '. Drag its edges to trim it.');
        else if (i === 'new' && d && !d.obj) say('Drop a clip from the bin on an object\'s track; drop a pad here.');
      });
    });
    wireTrack(newCanvas, 'new');

    // What is being dragged, read as the drag starts: dragover cannot read the data.
    window.addEventListener('dragstart', (e) => {
      dragInfo = null;
      try {
        const s = e.dataTransfer && e.dataTransfer.getData(CLIP_TYPE);
        if (s) dragInfo = JSON.parse(s);
      } catch (err) { /* not a clip */ }
    });
    const dragDone = () => { dragInfo = null; if (ghost) { ghost = null; dirty = true; } };
    window.addEventListener('dragend', dragDone);
    window.addEventListener('drop', dragDone);
    // clips.js (or anything else) can say the pool changed; the bin also notices by itself.
    window.addEventListener('mv:pool', fillBin);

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
      } else if ((e.key === 'r' || e.key === 'R') && !e.shiftKey) { // Shift-R is Record output (main.js)
        MV.arr.toggleRecord();
      }
    });

    new ResizeObserver(() => { dirty = true; }).observe(rows);
    // A new song shows whole; the silent clock growing (no song) keeps the view.
    MV.audio.el.addEventListener('durationchange', () => { pushLoop(); if (MV.audio.hasSong) setView(0, songLength()); else setView(view.t0, view.span); });
    syncLaneRows();
  }

  // ---- arrangement files ----------------------------------------------------

  const FILE_TYPES = [{ description: 'Arrangement', accept: { 'application/json': ['.json'] } }];

  function fileText() {
    // models: the model files (mesh.js) its objects are shaped by, by name, as blocks name their clips.
    return JSON.stringify({ version: 1, song: songFile(), plugins: pluginsUsed(), models: MV.mesh.used(), blocks: arr.blocks, lanes: arr.lanes, loop, mod: MV.mod ? MV.mod.save() : undefined, sets: MV.sets ? MV.sets.save() : undefined }, null, 1);
  }

  // The plugins (plugins.js) an arrangement uses, so a file says what it needs on
  // another computer: [{ ref: 'id@major', kind, name, version }] for plugin effects
  // with lanes or in a chain, generators in blocks or on pads, blend plugins in
  // lanes or on layers, frame plugins on objects. Built-in plugins are left out.
  function pluginsUsed() {
    const out = new Map();
    const add = (id, ref, kind) => {
      const pl = MV.plugins.get(id);
      if (pl && pl.builtin) return;
      const r = pl ? pl.ref : ref || id;
      if (!out.has(r)) out.set(r, pl ? { ref: r, kind: pl.kind, name: pl.name, version: pl.version } : { ref: r, kind: kind || null });
    };
    for (const id of Object.keys(arr.lanes)) {
      const p = MV.effects.parse(id);
      const T = p && MV.effects.TYPES[p.type];
      if (T && T.plugin) add(p.type, T.plugin, 'effect');
      for (const pt of arr.lanes[id] || []) if (typeof pt[1] === 'string' && pt[1].startsWith('plugin:')) add(pt[1].slice(7), null, 'blend');
    }
    for (const r of MV.effects.pluginsUsed()) add(r.split('@')[0], r, 'effect');
    for (const b of arr.blocks) if (b && MV.clips.isGenerator(b.clip)) add(b.clip.slice(4), null, 'generator');
    for (const p of MV.clips.pads) if (p && MV.clips.isGenerator(p.clip)) add(p.clip.slice(4), null, 'generator');
    for (const id of MV.clips.objectIds().concat(MV.groups ? MV.groups.ids() : [])) {
      const b = P.opt(id + '.blend', 0);
      if (typeof b === 'string' && b.startsWith('plugin:')) add(b.slice(7), null, 'blend');
      const f = P.opt(id + '.frame.plugin', null);
      if (f) add(f, null, 'frame');
    }
    return Array.from(out.values()).sort((a, b) => a.ref.localeCompare(b.ref));
  }

  // An arrangement names the plugins it uses: effect types not loaded here are
  // known as placeholders (so their lanes are kept, waiting). Returns the refs
  // that are not loaded.
  function expectPlugins(list) {
    const missing = [];
    for (const e of Array.isArray(list) ? list : []) {
      const ref = e && typeof e === 'object' ? e.ref : e;
      if (typeof ref !== 'string' || ref.length > 64) continue;
      const id = ref.split('@')[0];
      if (MV.plugins.get(id)) continue;
      missing.push(ref);
      if (!e.kind || e.kind === 'effect') MV.effects.expect(id, ref);
    }
    return missing;
  }

  function suggestedName() {
    return (songFile() || 'mixer').replace(/\.[^.]+$/, '') + '.arrangement.json';
  }

  // Save writes back to the file last saved or opened; Save as always asks.
  // Browsers without a save dialog (Brave by default, Firefox) get a download instead.
  async function saveFile(asNew) {
    if (pass) return false;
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
        return true;
      } catch (e) {
        if (e.name === 'AbortError') return false; // the dialog was cancelled
        fileHandle = null;
      }
    }
    const a = el('a');
    a.href = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
    a.download = suggestedName();
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    say('Saved to your downloads folder as ' + a.download);
    return 'download';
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
    if (data.mod && MV.mod) MV.mod.load(data.mod); // the LFOs and macros it was made with
    if (data.sets && MV.sets) MV.sets.load(data.sets); // its sets (sets.js)
    save();
    const noModels = MV.mesh.missing(data.models);
    say('Opened ' + name + (data.song && data.song !== songFile() ? ' (made for ' + data.song + ')' : '') +
      (noModels.length ? '. Models not loaded here: ' + noModels.join(', ') + ' (their objects draw flat until loaded).' : ''));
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
        const m = /^(o\d+)\.speed$/.exec(id);
        if (m && pass) pass.live[m[1]] = true;
      };
      P.onOpt = (key, v) => write(key, kind(key) === 'toggle' ? (v ? 1 : 0) : v);
      // Touch or Add: a press is written until its block ends by itself (recordChannel).
      MV.clips.onTouch = (i) => {
        if (!pass) return;
        if ((touchMode() || addMode()) && !pass.live[i]) pass.touched[i] = true;
        pass.live[i] = true;
      };
      P.button('arr.touch', () => this.toggleTouch());
      P.button('arr.punch', () => this.togglePunch());
      P.button('arr.add', () => this.toggleAdd());
      P.button('arr.loop', () => this.toggleLoop());
      // Which sliders are held with the mouse, for Touch (params.js rows are 'p-<id>').
      document.addEventListener('pointerdown', (e) => {
        const r = e.target;
        if (r && r.type === 'range' && r.id && r.id.startsWith('p-')) held.add(r.id.slice(2));
      }, true);
      const up = () => {
        if (pass) for (const id of held) if (pass.latch[id]) pass.latch[id].upT = MV.audio.time;
        held.clear();
      };
      window.addEventListener('pointerup', up, true);
      window.addEventListener('pointercancel', up, true);
      this.setSong(null); // the arrangement made without a song, until one is loaded
    },

    // A song was loaded (name), or none (null, at start): bring back the arrangement
    // saved for it. A song with no arrangement of its own takes over the one made
    // without a song, which then starts empty again.
    setSong(name) {
      endPass();
      flushSave();
      const from = songKey;
      const carried = arr;
      songKey = name || NO_SONG;
      fileHandle = null;
      undo = [];
      lastT = null;
      let data = null;
      try { data = JSON.parse(localStorage.getItem(LS + songKey)); } catch (e) { /* none saved */ }
      if (!data && name && from === NO_SONG && !isEmpty(carried)) {
        adopt(carried, true);
        save();
        flushSave();
        try { localStorage.removeItem(LS + NO_SONG); } catch (e) { /* private window */ }
        say('The arrangement made without a song now belongs to ' + name + '.');
        return;
      }
      adopt(data);
    },

    // Rec arms recording; it runs while armed and the song is playing.
    toggleRecord() {
      armed = !armed;
      if (armed && !MV.audio.playing) MV.audio.play();
      if (!armed) endPass();
    },

    toggleFollow() { follow = !follow; },

    // Overdub modes (saved). Punch and Add take effect from the next pass;
    // Touch for sliders touched from now on.
    toggleTouch() { P.setOpt('arr.touch', !touchMode()); dirty = true; },
    togglePunch() {
      P.setOpt('arr.punch', !punchOn());
      if (punchOn() && !range && !loopSpan()) say('Punch: Shift-drag on the time ruler (or draw a loop brace above it) to select where Rec writes.');
      dirty = true;
    },
    toggleAdd() { P.setOpt('arr.add', !addMode()); dirty = true; },
    // The loop brace (see the top): toggleLoop is the Loop button, loopKey Cmd/Ctrl-L.
    toggleLoop,
    loopKey,
    setLoop: (a, b, on) => setLoop(a, b, on),
    get loop() { return { on: loop.on, start: loop.start, end: loop.end }; },
    get touch() { return touchMode(); },
    get punch() { return punchOn(); },
    get adding() { return addMode(); },
    // For tests: a slider held (true) or let go (false) with the mouse.
    hold(id, on) { if (on) held.add(id); else { if (pass && pass.latch[id]) pass.latch[id].upT = MV.audio.time; held.delete(id); } },

    undo() {
      if (pass || !undo.length) return;
      adopt(JSON.parse(undo.pop()), true);
      save();
    },

    // Once per display frame, before the clip players tick.
    tick() {
      const A = MV.audio;
      // Real time since the last frame, so one slow frame is not mistaken for a jump in the song.
      const now = performance.now();
      const dt = lastNow ? (now - lastNow) / 1000 : 0;
      lastNow = now;
      const t = A.time;
      const playing = A.playing;
      const moved = lastT == null || Math.abs(t - lastT) > 1e-4;
      // Song time runs at A.rate (2× faster, or backwards: audio.js).
      const jumped = lastT != null && Math.abs(t - lastT - (playing ? dt * A.rate : 0)) > 0.3;
      const back = playing && A.direction < 0;
      const want = armed && playing && !back; // nothing is recorded while playing backwards
      // The loop wrapped (audio.js): the pass is written up to the loop's end, then a new one starts.
      if (A.wraps !== seenWraps) {
        seenWraps = A.wraps;
        const w = A.lastWrap;
        if (pass && w && w.dir > 0) wrapPass(w.from);
      }
      if (pass && (!want || jumped)) endPass(); // a jump in song time starts a fresh pass
      if (!pass && want) beginPass(t);
      if (pass && pass.punch && !pass.punchedOut && t >= pass.punch[1]) punchOut(t);
      if (pass && inPunch(t)) pass.entered = true;
      if (pass) releaseTouches(t);
      const ls = loop.on && playing && !back ? loopSpan() : null;

      for (const i of MV.clips.objectIds()) {
        const ch = MV.clips.object(i);
        if (pass && !(i in pass.live)) passStart(i, t); // an object that came while recording
        const arranged = arr.blocks.some((b) => b.obj === i);
        const live = pass ? pass.live[i] : !(follow && arranged);
        if (pass && !live) pass.at[i] = t; // played back: written from where it is first operated
        if (live) {
          ch.follow = null;
          if (pass) recordChannel(i, t);
          continue;
        }
        const f = followState[i] || (followState[i] = {});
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
          f.pp = !!(b.pp && b.loop);
          f.dir = dirAt(b, t);
          // A clip that does not loop holds its last frame once it has played through.
          const done = !b.loop && b.offset + (t - b.start) * b.rate >= b.out;
          // The clip plays as fast as song time runs; backwards it is scrubbed (paused, seeking to pos).
          f.rate = done ? 0 : Math.min(16, b.rate * A.speed);
          f.pos = pos(b, t);
          f.run = playing && !back;
        }
        ch.follow = f;
        // Get the next block's clip loading a couple of seconds early.
        for (const k of arr.blocks) {
          if (k.obj === i && k.start > t && k.start < t + 2) MV.clips.prepare(k.clip, i, k.offset);
        }
        // ...and, nearing the loop's end, the clip at its start.
        if (ls && t < ls[1] && t > ls[1] - 2) {
          const k = blockAt(i, ls[0]);
          if (k) MV.clips.prepare(k.clip, i, pos(k, ls[0]));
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
      if (pass) return false;
      if (what === 'video-loop') {
        if (!loopSpan()) { say('Draw a loop brace above the time ruler first.'); return false; }
      } else if (what !== 'video' && !range) { say('Shift-drag on the time ruler to select a part first.'); return false; }
      // Without a song, the whole video runs to the end of what is arranged.
      if (what === 'video' && !MV.audio.hasSong && !(contentEnd() > 0)) { say('Nothing is arranged yet: record or place clips first, or select a part.'); return false; }
      const base = (songFile() || 'mixer').replace(/\.[^.]+$/, '');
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
      // Export plays from..to once, straight through: the transport does not loop while it runs.
      const part = what === 'video-loop' ? loopSpan() : range;
      const from = what === 'video' ? 0 : part[0];
      const to = what === 'video' ? (MV.audio.hasSong ? songLength() : Math.min(songLength(), contentEnd())) : Math.min(part[1], songLength());
      const ok = MV.exporter.start(from, to, base, what === 'video');
      if (!ok) say(MV.exporter.error || 'Could not start the export.');
      return ok;
    },

    // Dragging clips to the tracks (see CLIP_TYPE). place(ch, t, data) puts one
    // down as a drop at song time t would (t is used as given: snap it first with
    // snap(t) to land on the grid). For tests and for other panes.
    clipType: CLIP_TYPE,
    place: (ch, t, d) => place(ch, t, d),
    snap: (t) => snap(t, trackWidth()),
    get view() { return { t0: view.t0, span: view.span }; },
    setView: (t0, span) => setView(t0, span),
    get selected() { return sel; },
    // Song time where the last block or automation point ends (0 when empty).
    get end() { return contentEnd(); },
    // For tests: the drop ghost { ch, start, end, clip } and the loop length readout.
    get ghost() { return ghost; },
    get readout() { return readout && readout.text; },
    fillBin,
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
    get undoDepth() { return undo.length; }, // for tests
    get recording() { return !!pass; },
    // For tests: the lanes being written right now.
    get latched() { return pass ? Object.keys(pass.latch) : []; },
    // For tests: the block each channel is recording into right now (null where none).
    get openBlocks() { return pass ? Object.assign({}, pass.open) : {}; },
    // For tests: the objects with a track, in order.
    get tracks() { return trackIds.slice(); },
    // A pad was cleared: its object's blocks and lanes go (Undo brings them back).
    forgetObject(id) {
      if (pass) { endPass(); }
      const lanes = Object.keys(arr.lanes).filter((k) => k.startsWith(id + '.'));
      const blocks = arr.blocks.filter((b) => b.obj === id);
      if (!lanes.length && !blocks.length) return;
      snapshot();
      arr.blocks = arr.blocks.filter((b) => b.obj !== id);
      for (const k of lanes) delete arr.lanes[k];
      if (sel && sel.obj === id) sel = null;
      syncLaneRows();
      save();
      say('Cleared ' + id.replace(/^o/, 'object ') + ': ' + blocks.length + ' blocks and ' + lanes.length + ' lanes went with it (Undo brings them back).');
    },

    get armed() { return armed; },
    get following() { return follow; },
    // For tests.
    load(data) { adopt(data, true); save(); },
    fileText,
    pluginsUsed,
    openText,
    // The pane's Save and Open…, for the top bar's ⋯ menu.
    saveFile: () => saveFile(false),
    openFile: () => openFile(),
    position: pos,
    direction: dirAt,
    value: evalLane,
    thin,
    redraw() { dirty = true; draw(); },
    // An effect was added to or taken out of a chain: lanes for it show or hide.
    refresh: syncLaneRows,
    label,
    live,
  };
})();
