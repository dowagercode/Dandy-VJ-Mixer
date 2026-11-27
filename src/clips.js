// Clip players, laid out as Ableton Live's Session view. Loaded clips sit on a
// grid of pads; pressing a pad (by mouse or with a MIDI note) plays its clip on
// one of four layers. Each column of the grid IS a layer, as each column in Live
// is a track: its header on top (colour, name, what is playing, stacking, Stop),
// its pads, then its mixer strip right under them. Columns never move.
//
//   pads      the grid. Each pad holds a clip (by file name), a region (in..out), a
//             mode (loop, one-shot, gate) and the layer it plays on (its column's,
//             unless set otherwise; then it wears a tag in that layer's colour).
//             Pads are saved, so the layout comes back after a reload.
//   layers    four players (internally "channels": ids c1..c4, ch.i 0..3), each with
//             its own video, loop region, speed, colour, level, blend mode and
//             effects. Which one is drawn over which is a stacking order of their
//             own (opt 'layers.order', bottom first; 1, 2, 3, 4 to start), shown as
//             a badge in each column header (front, 2, 3, back) with ▲ ▼ Front.
//   pad card  the inspector card for the selected pad (main.js puts it at the top of
//             that pad's layer tab).
//   scenes    each row of the grid is a scene, as in Live's Session view (Resolume calls
//             it a column): its ▶ launches the whole row at once, its number cues it in
//             the preview monitor next to the grid, and Go launches what is cued.
//
// A clip's effect and colour sliders live in the inspector (main.js); fx.js does
// the drawing. Every video file that has been loaded stays in a pool, keyed by file
// name, so the arrangement (arrange.js) can put any of them on any channel at any
// point in the song. A channel is either played by hand (pads), or told what to show
// by the arrangement through ch.follow; pads just light up when a channel shows them.
//
// Performing, as in Resolume and Live:
//   fade        each channel's Fade ('cN.fade', 0 to 4 s): a new clip on the channel
//               crossfades with the old one over that time instead of cutting (fx.js
//               mixes them before the channel's effects). Stop fades out the same way.
//   crossfader  'xfade' (0 = A only, 1 = B only, both full in the middle); each channel
//               is assigned A, B or neither (opt 'cN.xf': 'A', 'B' or '').
//   follow      a pad can do something after it has played its region N times (a
//               one-shot: when it reaches its out point): play the next, previous,
//               a random or the first pad of its column, or the next scene.
//   autopilot   opt 'scene.auto': Next by itself every N bars or seconds.
//   quantise    pads, scenes, Go, Next and follow actions go through MV.tempo.queue,
//               which fires them on the next beat or bar when launch quantise is on.
(function () {
  const MV = window.MV;
  const P = MV.params;

  const N = 4;
  const COLS = 4;
  const MIN_ROWS = 4;
  const BASE_NOTE = 36; // pad 1's note on most pad controllers (the MPC, a keyboard's C1)
  // Push in User mode sends notes 36 to 99 from its bottom-left pad, left to right,
  // then up a row. The grid sits on Push as it would in Live's Session view: grid
  // row 0 on Push's top row, the four columns on its left four pads (the right four
  // are free for now). The scene buttons right of the pads send CC 43 (top) down to
  // CC 36. Per the Push 2 MIDI spec; not yet checked on hardware.
  const PUSH_NOTE = 36;
  const PUSH_SCENE_CC = 43;
  const PUSH_ROWS = 8;
  const isPush = (device) => !!device && /push/i.test(device);
  // Order must match the blend() function in fx.js.
  const BLENDS = ['Normal', 'Add', 'Screen', 'Multiply', 'Difference', 'Lighten', 'Darken'];
  const MODES = [
    { id: 'loop', label: 'Loop', title: 'Repeat the region until another pad takes the layer' },
    { id: 'oneshot', label: 'One-shot', title: 'Play the region once and hold the last frame' },
    { id: 'gate', label: 'Gate', title: 'Play (looping) only while the pad or key is held down' },
  ];
  const FOLLOWS = [
    { id: 'none', label: 'Nothing' },
    { id: 'next', label: 'Next pad' },
    { id: 'prev', label: 'Previous pad' },
    { id: 'random', label: 'Random pad' },
    { id: 'first', label: 'First pad' },
    { id: 'scene', label: 'Next scene' },
  ];
  const MAX_LOOPS = 64;
  const MIN_LOOP = 0.1; // seconds
  const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
  // The preview draws with a 2D canvas: the nearest canvas mode to each blend (same order as BLENDS).
  const OPS = ['source-over', 'lighter', 'screen', 'multiply', 'difference', 'lighten', 'darken'];
  const PW = 320;
  const PH = 180;

  const chans = [];
  // file name -> { name, url, error, dur, videos: [one per channel, made when needed] }
  const pool = new Map();
  const blank = document.createElement('video');
  let pads = [];        // per pad: null (empty) or { clip, in, out, mode, ch }
  let padUi = [];       // per pad: { root, name, bar, thumb, strip (its flipbook), ... }
  let selPad = 0;
  let sceneUi = [];     // per row: { root, go, name }
  let cued = null;      // the row the preview shows and Go launches
  let launched = null;  // the row launched last (Next goes on from here)
  let litNow = new Map(); // pad index -> progress, for the pads a channel shows right now
  let queuedNow = { pads: new Set(), scenes: new Set() }; // waiting for a launch boundary
  const preview = { players: [] };
  let showing = true;   // is the Clips pane open (thumbnails only play while it is)
  let grid = null;
  let fx = null;
  let running = () => true;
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

  function dur(ch) {
    const d = ch.video.duration;
    return ch.clip && isFinite(d) && d > 0 ? d : 0;
  }

  function outPoint(ch) { return ch.out == null ? dur(ch) : ch.out; }

  // ---- the pool -------------------------------------------------------------

  // Every player of a pool clip (channel, thumbnail, preview) reports its length
  // and errors back to the entry.
  function watch(entry, v) {
    v.muted = true;
    v.playsInline = true;
    v.preload = 'auto';
    v.addEventListener('loadedmetadata', () => {
      if (isFinite(v.duration) && v.duration > 0) entry.dur = v.duration;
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

  // Each channel gets its own player for a clip, so one clip can sit on two
  // channels at different positions.
  function videoFor(entry, i) {
    if (!entry.videos[i]) entry.videos[i] = watch(entry, document.createElement('video'));
    return entry.videos[i];
  }

  function addToPool(file) {
    let entry = pool.get(file.name);
    if (entry) {
      // Same name loaded again: the new file replaces the old one everywhere.
      // Thumbnails and the preview notice the new url on their own.
      for (const v of entry.videos) if (v) { v.pause(); v.removeAttribute('src'); v.load(); }
      URL.revokeObjectURL(entry.url);
      entry.url = URL.createObjectURL(file);
      entry.error = '';
      entry.dur = 0;
      entry.videos = [];
      for (const ch of chans) {
        if (ch.clip === entry) { ch.clip = null; show(ch, entry); }
      }
    } else {
      entry = { name: file.name, url: URL.createObjectURL(file), error: '', dur: 0, videos: [] };
      pool.set(file.name, entry);
    }
    return entry;
  }

  // Put a pool clip (or nothing) on a channel. The old clip keeps playing if a
  // crossfade is showing it.
  function show(ch, entry) {
    if (ch.clip === entry) return;
    if (ch.clip && ch.video !== ch.fadeVideo) ch.video.pause();
    ch.clip = entry;
    ch.video = entry ? videoFor(entry, ch.i) : blank;
    fx.setVideo(ch.i, entry ? ch.video : null);
    paint(ch);
  }

  // ---- crossfades ----------------------------------------------------------

  // How far the channel's crossfade has gone, 0..1 (1: none going on).
  function fadeT(ch) {
    if (!(ch.fadeLen > 0)) return 1;
    return P.clamp((MV.tempo.now() - ch.fadeAt) / (ch.fadeLen * 1000), 0, 1);
  }

  // The channel is about to show `entry` (or nothing) instead of what it shows
  // now: with a fade time set, the old picture fades out as the new one fades in.
  // A different clip goes on playing through the fade; the same clip (another
  // region) or a fade begun in the middle of another holds its last picture.
  function fadeFrom(ch, entry) {
    const len = P.values[ch.id + '.fade'];
    if (!(len > 0)) { endFade(ch); return; }
    const mid = fadeT(ch) < 1;
    const keep = !mid && ch.clip && entry !== ch.clip ? ch.video : null;
    const was = ch.fadeVideo;
    if (was && was !== keep && was !== (entry ? videoFor(entry, ch.i) : null)) was.pause();
    fx.beginFade(ch.i, keep);
    ch.fadeVideo = keep;
    ch.fadeAt = MV.tempo.now();
    ch.fadeLen = len;
  }

  function endFade(ch) {
    const v = ch.fadeVideo;
    if (v && v !== ch.video) v.pause();
    ch.fadeVideo = null;
    ch.fadeLen = 0;
    fx.endFade(ch.i);
  }

  // ---- channel actions ------------------------------------------------------

  // A person did something to this clip player; the arrangement records from here on.
  function touch(ch) {
    if (MV.clips.onTouch) MV.clips.onTouch(ch.i);
  }

  // Stop: the channel goes blank (fading out, with a fade time set).
  function stop(ch) {
    if (ch.clip) fadeFrom(ch, null);
    show(ch, null);
    ch.playing = false;
    ch.in = 0;
    ch.out = null;
    ch.pad = null;
    touch(ch);
    paint(ch);
  }

  function restart(ch) {
    if (!dur(ch)) return;
    ch.video.currentTime = ch.in;
    touch(ch);
  }

  function togglePlay(ch) {
    if (!ch.clip) return;
    ch.playing = !ch.playing;
    // Pressing Play on a clip that ran to its end starts it over.
    if (ch.playing && dur(ch) && (ch.video.ended || ch.video.currentTime >= outPoint(ch) - 0.02)) ch.video.currentTime = ch.in;
    touch(ch);
    paint(ch);
  }

  function setLoop(ch, on) {
    if (!!P.opt(ch.id + '.loop', true) !== on) P.setOpt(ch.id + '.loop', on);
  }

  function toggleOpt(ch, name, def) {
    P.setOpt(ch.id + '.' + name, !P.opt(ch.id + '.' + name, def));
    if (name === 'loop') touch(ch);
    if (name === 'solo') for (const c of chans) paint(c); // soloing one silences the others
    else paint(ch);
  }

  // Bypass takes a channel out of the mix without moving its level; while any
  // channel is soloed, only soloed ones show. Both only change what fx.js is sent.
  function silenced(ch) {
    if (P.opt(ch.id + '.bypass', false)) return true;
    return !P.opt(ch.id + '.solo', false) && chans.some((c) => P.opt(c.id + '.solo', false));
  }

  function rate(ch) { return Math.pow(2, P.values[ch.id + '.speed']); }

  // The crossfader's gain for a channel: side A is full from 0 to the middle and
  // falls away to nothing at 1 on a quarter cosine (B the other way round), so the
  // middle has both at full and the travel near the ends is smooth.
  function xfSide(ch) { const v = P.opt(ch.id + '.xf', ''); return v === 'A' || v === 'B' ? v : ''; }
  function xfGain(ch) {
    const side = xfSide(ch);
    if (!side) return 1;
    const x = P.values.xfade;
    const away = side === 'A' ? x - 0.5 : 0.5 - x; // how far the fader is towards the other side
    return away <= 0 ? 1 : Math.max(0, Math.cos(away * Math.PI));
  }

  // ---- pads -----------------------------------------------------------------

  function padEntry(p) { return p ? pool.get(p.clip) || null : null; }
  function padDur(p) { const e = padEntry(p); return e && !e.error ? e.dur : 0; }
  function padOut(p) { return p.out == null ? padDur(p) : p.out; }
  function padOf(i) { return pads[i] || null; }
  function channelOf(i) { const p = pads[i]; return p ? p.ch : i % COLS; }

  function savePads() {
    P.setOpt('pads', pads.map((p) => p && { clip: p.clip, in: p.in, out: p.out, mode: p.mode, ch: p.ch, after: p.after, loops: p.loops }));
  }

  // Is the channel showing this pad's clip and region?
  function shows(ch, p) {
    if (!p || ch.blank || !ch.clip || ch.clip.name !== p.clip) return false;
    if (Math.abs(ch.in - p.in) > 0.01) return false;
    return p.out == null ? ch.out == null : ch.out != null && Math.abs(ch.out - p.out) < 0.01;
  }

  // The channel this pad is playing on by hand right now, if any.
  function liveChannel(p) {
    for (const ch of chans) if (ch.pad === p && !ch.follow && ch.clip && ch.clip.name === p.clip) return ch;
    return null;
  }

  // Press a pad: its clip plays from the start of its region on its channel,
  // replacing whatever was there. Pressing it again starts it over.
  function trigger(i) {
    const p = pads[i];
    const entry = padEntry(p);
    if (!entry || entry.error) return;
    const ch = chans[p.ch];
    if (ch.pad !== p || ch.clip !== entry) fadeFrom(ch, entry); // pressing the same pad again starts it over, with no fade
    show(ch, entry);
    ch.pad = p;
    ch.loops = 0;
    ch.in = p.in;
    ch.out = p.out;
    ch.playing = true;
    setLoop(ch, p.mode !== 'oneshot');
    ch.video.currentTime = p.in;
    touch(ch);
    paint(ch);
  }

  // A hand (or a controller, or a follow action) on a pad: with launch quantise on
  // it waits for the next beat or bar, one waiting pad per channel. Gate pads are
  // played live and never wait.
  function press(i) {
    const p = pads[i];
    if (!playable(p)) return;
    if (p.mode === 'gate') { trigger(i); return; }
    MV.tempo.queue('ch' + p.ch, () => trigger(i), { pad: i });
  }

  // The pad a follow action plays after pad i: among the pads of its column that
  // have a clip that can play. Random picks one of the others if there are any.
  function followTarget(i, what) {
    const col = i % COLS;
    const list = [];
    for (let k = col; k < pads.length; k += COLS) if (playable(pads[k])) list.push(k);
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

  // Pad p has played its region its number of times (or a one-shot reached its end).
  function followAction(p) {
    const i = pads.indexOf(p);
    if (i < 0 || !p.after || p.after === 'none') return;
    if (p.after === 'scene') { launchNext(); return; }
    const j = followTarget(i, p.after);
    if (j != null) press(j);
  }

  // The channel's pad went once round its region.
  function looped(ch) {
    const p = ch.pad;
    if (!p || !p.after || p.after === 'none') return;
    ch.loops = (ch.loops || 0) + 1;
    if (ch.loops >= (p.loops || 1)) {
      ch.loops = 0;
      followAction(p);
    }
  }

  // Let go of a pad: a gate pad stops its channel.
  function release(i) {
    const p = pads[i];
    if (!p || p.mode !== 'gate') return;
    const ch = liveChannel(p);
    if (ch) stop(ch);
  }

  // ---- scenes ---------------------------------------------------------------

  function rows() { return pads.length / COLS; }
  function rowHas(r) { return pads.slice(r * COLS, r * COLS + COLS).some(Boolean); }
  function playable(p) { const e = padEntry(p); return !!e && !e.error; }

  // Launch a row, as Live's scene launch and Resolume's column trigger do: each
  // pad in it plays on its channel (a gate pad keeps looping, as nothing holds it),
  // and a channel whose cell in the row is empty stops. It goes through the same
  // trigger and stop as a hand on the pads, so the arrangement records it as usual.
  function launchScene(r) {
    if (r == null || r < 0 || r >= rows()) return;
    const played = new Set();
    for (let c = 0; c < COLS; c++) {
      const i = r * COLS + c;
      if (playable(pads[i])) { trigger(i); played.add(pads[i].ch); }
    }
    for (let c = 0; c < COLS; c++) {
      if (playable(pads[r * COLS + c]) || played.has(c)) continue;
      if (chans[c].clip) stop(chans[c]);
    }
    launched = r;
    paintScenes();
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
  // one scene waits at a time, and it takes the place of pads waiting on its channels.
  function queueScene(fn, r) {
    for (let c = 0; c < N; c++) MV.tempo.cancel('ch' + c);
    MV.tempo.queue('scene', fn, { scene: r });
  }
  function launch(r) { queueScene(() => launchScene(r), r); }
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

  function stopAll() {
    MV.tempo.cancelAll(); // nothing waiting goes off after Stop all
    for (const ch of chans) if (ch.clip) stop(ch);
    launched = null;
    paintScenes();
  }

  // The pad's region or mode changed: save it, and if it is playing, the channel follows.
  function padChanged(p) {
    savePads();
    const ch = liveChannel(p);
    if (ch) {
      ch.in = p.in;
      ch.out = p.out;
      setLoop(ch, p.mode !== 'oneshot');
      touch(ch);
      paint(ch);
    }
    paintPads();
    paintCard();
  }

  // Put a clip on pad i. A pad keeps its mode and channel when its clip is replaced.
  function place(i, entry, ch) {
    const old = pads[i];
    const p = (pads[i] = {
      clip: entry.name, in: 0, out: null,
      mode: old ? old.mode : 'loop',
      ch: ch != null ? ch : old ? old.ch : i % COLS,
      after: old ? old.after : 'none',
      loops: old ? old.loops : 1,
    });
    const was = old && liveChannel(old);
    if (was) was.pad = null;
    // A pad that was playing goes on playing its new clip; a channel with nothing
    // on it gets the clip straight away, so a first drop shows something.
    if (was || ch != null || !chans[p.ch].clip) trigger(i);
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

  // Empty rows past the first four go away again.
  function shrink() {
    while (pads.length > MIN_ROWS * COLS && pads.slice(-COLS).every((p) => !p) && selPad < pads.length - COLS) {
      pads.length -= COLS;
      for (const u of padUi.splice(-COLS)) u.root.remove();
      sceneUi.pop().root.remove();
      if (cued != null && cued >= rows()) cued = null;
      if (launched != null && launched >= rows()) launched = null;
      gridChanged();
    }
  }

  function clearPad(i) {
    const p = pads[i];
    if (!p) return;
    const ch = liveChannel(p);
    if (ch) stop(ch);
    pads[i] = null;
    shrink();
    savePads();
    paintPads();
    paintCard();
  }

  function selectPad(i, quiet) {
    if (i == null || i < 0 || i >= pads.length) return;
    selPad = i;
    P.setOpt('ui.pad', i);
    paintPads();
    paintCard();
    if (!quiet && MV.clips.onSelect) MV.clips.onSelect(channelOf(i), i);
  }

  // Saved pads, checked over: anything odd in them is dropped rather than trusted.
  function readPads(list) {
    const ok = (v) => typeof v === 'number' && isFinite(v) && v >= 0;
    return (Array.isArray(list) ? list : []).map((p) => {
      if (!p || typeof p.clip !== 'string' || !p.clip) return null;
      return {
        clip: p.clip,
        in: ok(p.in) ? p.in : 0,
        out: ok(p.out) && p.out > (ok(p.in) ? p.in : 0) ? p.out : null,
        mode: MODES.some((m) => m.id === p.mode) ? p.mode : 'loop',
        ch: Number.isInteger(p.ch) && p.ch >= 0 && p.ch < N ? p.ch : 0,
        after: FOLLOWS.some((f) => f.id === p.after) ? p.after : 'none',
        loops: Number.isInteger(p.loops) && p.loops >= 1 && p.loops <= MAX_LOOPS ? p.loops : 1,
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
    for (const ch of chans) ch.pad = null;
    growTo(pads.length);
    if (selPad >= pads.length) selPad = 0;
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
    const num = el('span', 'pnum', String(i + 1));
    num.title = 'Select this pad without playing it (Shift-click works too)';
    const name = el('span', 'pname');
    // A pad set to play on another layer than its column's wears that layer's tag.
    const tag = el('span', 'ptag');
    tag.hidden = true;
    // Along the bottom: the region (a lighter span where it is less than the whole
    // clip), filling with the layer's colour as it plays.
    const reg = el('i', 'preg');
    const bar = el('i', 'pbar');
    reg.append(bar);
    const thumb = el('canvas', 'thumb');
    thumb.width = TW;
    thumb.height = TH;
    thumb.hidden = true;
    const strip = el('canvas');
    strip.width = TW * FLIPS;
    strip.height = TH;
    root.append(thumb, num, name, tag, reg);

    // Press plays (and selects) at once, on pointerdown; Shift or the number corner
    // only selects. A gate pad captures the pointer so it hears the release even
    // off the pad; the others do not, so a native drag (to the arrangement) can
    // still start from them.
    let held = false;
    root.addEventListener('pointerdown', (e) => {
      if (e.button) return;
      selectPad(i);
      if (e.shiftKey || e.target === num || !pads[i]) return;
      held = true;
      if (pads[i].mode === 'gate') {
        try { root.setPointerCapture(e.pointerId); } catch (err) { /* synthetic event */ }
      }
      press(i);
    });
    const up = () => { if (held) { held = false; release(i); } };
    root.addEventListener('pointerup', up);
    root.addEventListener('pointercancel', up);

    // Drag a pad out (to the arrangement): its clip, region, mode and layer.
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
    return { root, name, tag, reg, bar, thumb, strip, key: '', ready: 0, len: 1, shown: -1, lit: false };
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
    const launch = el('button', 'slaunch', '▶');
    launch.title = 'Launch scene ' + (r + 1) + ': every pad in this row plays; a layer with nothing in this row stops';
    launch.setAttribute('aria-label', 'Launch scene ' + (r + 1));
    launch.addEventListener('click', () => MV.clips.launch(r));
    const name = el('button', 'sname', String(r + 1));
    name.title = 'Cue scene ' + (r + 1) + ': the preview shows it and Go launches it. Click again to uncue.';
    name.addEventListener('click', () => cue(cued === r ? null : r));
    // The learn dot follows ▶, so MIDI map mode (main.js) outlines ▶ as what it maps.
    root.append(launch, P.learnDot('scene.' + (r + 1), 'launch scene ' + (r + 1)), name);
    grid.append(root);
    return { root, launch, name };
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

  // A small picture of what the cued scene would look like, drawn without
  // effects: one hidden player per column of the cued row loops that pad's region,
  // stacked by channel with the channel's level and blend. The players only run
  // while a scene is cued and the Clips pane is open (more decoding players make
  // the song clock stutter). With nothing cued it shows the selected pad's flipbook.
  function buildPreview(box) {
    preview.label = el('div', 'pvlabel', 'Preview');
    const c = (preview.canvas = el('canvas'));
    c.width = PW;
    c.height = PH;
    preview.g = c.getContext('2d');
    const btns = el('div', 'pvbtns');
    const go = el('button', 'btn sm', 'Go');
    go.title = 'Launch the cued scene and cue the next one (Enter)';
    go.addEventListener('click', () => P.target('scene.go').fire());
    const nx = el('button', 'btn sm', 'Next');
    nx.title = 'Launch the scene after the one launched last';
    nx.addEventListener('click', () => P.target('scene.next').fire());
    // Autopilot: Next by itself every so many bars (or seconds), with a countdown.
    const auto = (preview.auto = el('button', 'btn sm', 'Auto'));
    auto.title = 'Autopilot: Next by itself on a schedule (Every below)';
    auto.addEventListener('click', () => P.target('scene.auto').fire());
    preview.count = el('span', 'pvcount');
    preview.count.title = 'Time to the next autopilot launch';
    btns.append(go, P.learnDot('scene.go', 'go: launch the cued scene'), nx, P.learnDot('scene.next', 'next scene'),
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
      P.apply('scene.autoEvery', P.values['scene.autoEvery']); // its value reads in the new unit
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
      if (v.readyState >= 2) layers.push({ v, ch: p.ch });
    }
    const text = run ? 'Preview · scene ' + (cued + 1) + ' (no effects)' : 'Preview · pad ' + (selPad + 1) + ' (no effects)';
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
      const o = order();
      layers.sort((a, b) => o.indexOf(a.ch) - o.indexOf(b.ch)); // in layer order, the back one first
      for (const l of layers) {
        const id = chans[l.ch].id;
        g.globalAlpha = P.clamp(P.values[id + '.level'], 0, 1);
        g.globalCompositeOperation = OPS[P.opt(id + '.blend', 0)] || 'source-over';
        cover(g, l.v, l.v.videoWidth, l.v.videoHeight);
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

  // Work through the pads whose flipbook is out of date, one at a time.
  async function grab() {
    if (grabbing) return;
    grabbing = true;
    try {
      for (;;) {
        const i = pads.findIndex((p, k) => thumbKey(p) && padUi[k].key !== thumbKey(p));
        if (i < 0) break;
        const p = pads[i];
        const u = padUi[i];
        const key = (u.key = thumbKey(p));
        u.ready = 0;
        u.shown = -1;
        const url = padEntry(p).url;
        if (grabber._url !== url) {
          grabber._url = url;
          grabber.src = url;
          await when(grabber, 'loadedmetadata');
        }
        const d = grabber.duration;
        if (!(isFinite(d) && d > 0)) continue; // cannot be read; the pad shows its name only
        const entry = padEntry(p);
        if (entry && !entry.dur) { entry.dur = d; for (let k = 0; k < pads.length; k++) paintPadRegion(k); }
        const a = Math.min(p.in, d);
        const b = Math.min(p.out == null ? d : p.out, d);
        u.len = Math.max(b - a, MIN_LOOP);
        const g = u.strip.getContext('2d');
        for (let k = 0; k < FLIPS; k++) {
          if (pads[i] !== p || thumbKey(p) !== key) break; // changed meanwhile: it comes round again
          grabber.currentTime = a + ((b - a) * (k + 0.5)) / FLIPS;
          await when(grabber, 'seeked');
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
      const on = !!u.ready && u.key === thumbKey(pads[i]);
      if (u.thumb.hidden === on) u.thumb.hidden = !on;
      if (!on) continue;
      const step = Math.max(u.len / FLIPS, 1 / FLIP_FPS);
      const k = Math.floor(now / 1000 / step) % u.ready;
      if (k === u.shown) continue;
      u.shown = k;
      u.thumb.getContext('2d').drawImage(u.strip, k * TW, 0, TW, TH, 0, 0, TW, TH);
    }
  }

  // Which pad each channel is showing, and how far through its region it is.
  function litPads() {
    const lit = new Map();
    for (const ch of chans) {
      if (ch.blank || !ch.clip) continue;
      let k = ch.pad && shows(ch, ch.pad) ? pads.indexOf(ch.pad) : -1;
      if (k < 0) k = pads.findIndex((p) => p && p.ch === ch.i && shows(ch, p));
      if (k < 0) k = pads.findIndex((p) => shows(ch, p));
      if (k < 0 || lit.has(k)) continue;
      const d = dur(ch);
      const a = ch.in;
      const b = outPoint(ch);
      lit.set(k, d && b > a ? P.clamp((ch.video.currentTime - a) / (b - a), 0, 1) : 0);
    }
    return lit;
  }

  // Redraw the parts of the pads that only change on a click (names, states).
  function paintPads() {
    for (let i = 0; i < pads.length; i++) {
      const p = pads[i];
      const u = padUi[i];
      const e = padEntry(p);
      const missing = !!p && !e;
      const err = !!e && !!e.error;
      u.root.classList.toggle('empty', !p);
      u.root.classList.toggle('missing', missing || err);
      u.root.classList.toggle('selected', i === selPad);
      // The layer's colour (colours.js): an edge on the pad, its light when playing.
      const c = p ? MV.colours.css(MV.colours.keyOf(p.ch)) : '';
      if (u.colour !== c) { u.colour = c; if (c) u.root.style.setProperty('--c', c); else u.root.style.removeProperty('--c'); }
      u.name.textContent = p ? p.clip : '';
      // Playing on another layer than its column's: a tag says which.
      const away = !!p && p.ch !== i % COLS;
      u.tag.hidden = !away;
      if (away) {
        u.tag.textContent = '→' + (p.ch + 1);
        u.tag.title = 'Plays on layer ' + (p.ch + 1) + ', not on this column\'s layer ' + ((i % COLS) + 1);
      }
      u.root.draggable = !!p;
      u.root.title = !p ? 'Pad ' + (i + 1) + ': empty. Drop a video here.'
        : missing ? p.clip + ' is missing: load the same file again.'
          : err ? e.error
            : p.clip + ' (' + MODES.find((m) => m.id === p.mode).label.toLowerCase() + ', layer ' + (p.ch + 1) + '). Drag it to the arrangement.';
      paintPadRegion(i);
    }
    paintScenes();
    grab();
  }

  // Once a frame: lit pads and their progress bars.
  function paintLit() {
    const lit = (litNow = litPads());
    queuedNow = queuedPads();
    for (let i = 0; i < pads.length; i++) {
      const u = padUi[i];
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
    card.clip = el('span', 'name');
    const clear = el('button', 'btn sm', 'Clear');
    clear.title = 'Empty this pad';
    clear.addEventListener('click', () => clearPad(selPad));
    card.clear = clear;
    head.append(card.title, clear);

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
    // (a playing pad's layer follows, as any region change does), with the time shown.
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
        // Scrubbing a playing pad scrubs its channel too, as dragging a strip did.
        seekCursor(f * d);
        const ch = liveChannel(p);
        if (ch) { ch.video.currentTime = f * d; touch(ch); }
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
    card.play = button('Play', 'Play this pad (as pressing it does)', () => press(selPad));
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
    const load = button('Load…', 'Put another video on this pad', () => file.click());
    load.classList.add('load');
    btns.append(file);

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

    const row = el('div', 'prow');
    const chLabel = el('label', '', 'Layer');
    const chPick = (card.ch = el('select'));
    chPick.id = 'padChannel';
    chLabel.htmlFor = chPick.id;
    chPick.title = 'The layer this pad plays on (its column\'s, unless set otherwise). Pads on the same layer replace each other.';
    for (let n = 1; n <= N; n++) chPick.add(new Option('Layer ' + n, n - 1));
    chPick.addEventListener('change', () => {
      const p = padOf(selPad);
      if (!p) return;
      p.ch = parseInt(chPick.value, 10);
      savePads();
      paintPads();
      selectPad(selPad); // the card moves to that channel's tab
    });
    card.note = el('span', 'pnote');
    card.dot = P.learnDot('pad.1', 'pad 1');
    row.append(chLabel, chPick, el('span', 'grow'), card.note, card.dot);

    // Follow action: what happens once the pad has played its region N times.
    const frow = el('div', 'prow');
    const fLabel = el('label', '', 'After');
    const fPick = (card.after = el('select'));
    fPick.id = 'padAfter';
    fLabel.htmlFor = fPick.id;
    fPick.title = 'Follow action: what plays once this pad has played its region the number of times (a one-shot: when it reaches its end). Pads are taken from this pad\'s column.';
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

    root.append(head, card.clip, view, rbar, card.time, btns, modes, row, frow);
    return root;
  }

  function seekCursor(t) {
    card.cursor = t;
    if (card.video.src && card.video.readyState >= 1) card.video.currentTime = t;
  }

  // Where In and Out mark: the playing channel's position, or the preview's.
  function cursor(p) {
    const ch = liveChannel(p);
    return ch && dur(ch) ? ch.video.currentTime : card.cursor;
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

  // The note a Push in User mode sends for pad i, or -1 if the pad is not on Push.
  function pushNote(i) {
    const r = Math.floor(i / COLS);
    return r < PUSH_ROWS ? PUSH_NOTE + (PUSH_ROWS - 1 - r) * 8 + (i % COLS) : -1;
  }

  // Redraw the card for the selected pad.
  function paintCard() {
    if (!card.root) return;
    const i = selPad;
    const p = padOf(i);
    const e = padEntry(p);
    const d = padDur(p);
    card.title.textContent = 'Pad ' + (i + 1);
    card.clip.textContent = !p ? 'empty' : !e ? p.clip + ' (missing: load it again)' : e.error || p.clip;
    card.clip.title = p ? p.clip : '';
    card.clip.classList.toggle('on', !!e && !e.error);
    card.root.classList.toggle('empty', !p);
    card.clear.disabled = !p;
    for (const b of [card.play, card.setIn, card.setOut, card.all]) b.disabled = !d;
    const url = e && !e.error ? e.url : '';
    if (card.video._url !== url) {
      // A fresh player per clip, so the old one's events cannot reach the new clip's entry.
      const v = url ? watch(e, el('video')) : el('video');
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
      b.disabled = !p;
    }
    card.ch.value = channelOf(i);
    card.ch.disabled = !p;
    card.after.value = p ? p.after : 'none';
    card.after.disabled = !p;
    if (document.activeElement !== card.loops) card.loops.value = p ? p.loops : 1;
    // A one-shot follows when it reaches its end; the count is for loops.
    card.loops.disabled = card.loopsText.hidden = !p || p.after === 'none' || p.mode === 'oneshot';
    card.loops.hidden = card.loopsText.hidden;
    const id = 'pad.' + (i + 1);
    if (card.dot.dataset.learn !== id) {
      card.dot.dataset.learn = id;
      card.dot.setAttribute('aria-label', 'MIDI learn: pad ' + (i + 1));
    }
    card.note.textContent = noteText(i);
    const pn = pushNote(i);
    card.note.title = pn < 0 ? 'Not on Push (only the top eight rows are)' : 'On Push in User mode: note ' + pn + ' (row ' + (Math.floor(i / COLS) + 1) + ' from the top, column ' + ((i % COLS) + 1) + ')';
  }

  function paintCardHead() {
    const p = padOf(selPad);
    const d = padDur(p);
    if (!d) { card.head.style.left = '0%'; return; }
    card.head.style.left = (P.clamp(cursor(p) / d, 0, 1) * 100) + '%';
  }

  // ---- once per display frame -----------------------------------------------

  function tick(ch) {
    ch.blank = false;
    fadeTick(ch);
    if (ch.follow) { followTick(ch, ch.follow); return; }
    if (!ch.clip) return;
    const v = ch.video;
    const d = dur(ch);
    const loop = P.opt(ch.id + '.loop', true);

    if (d) {
      const a = ch.in;
      const b = outPoint(ch);
      const whole = a <= 0 && ch.out == null;
      // The browser loops a whole clip more smoothly than a seek can, but then
      // the loops cannot be counted, so a pad with a follow action loops by seeking.
      const counting = !!(ch.pad && ch.pad.after && ch.pad.after !== 'none');
      v.loop = loop && whole && !counting;
      const t = v.currentTime;
      if (loop && (!whole || counting)) {
        if (!v.seeking && (t >= b || t < a - 0.05 || v.ended)) {
          const round = t >= b || v.ended; // not a scrub to before the region
          v.currentTime = a;
          if (round) looped(ch);
        }
      } else if (!loop && ch.playing && !v.seeking && (v.ended || (ch.out != null && t >= b))) {
        ch.playing = false; // played through once: hold the last frame
        paint(ch);
        if (ch.pad) followAction(ch.pad);
      }
    }

    const r = rate(ch);
    if (Math.abs(v.playbackRate - r) > 0.001) v.playbackRate = r;

    const want = ch.playing && running();
    if (want && v.paused) {
      if (v.ended) v.currentTime = ch.in;
      v.play().catch(() => {});
    } else if (!want && !v.paused) {
      v.pause();
    }

    ch.ui.strip.classList.toggle('held', ch.playing && !running());
    ch.ui.strip.classList.remove('following');
    paintHead(ch);
  }

  // A crossfade that has run its time lets the old clip go. While it runs, the
  // old clip plays and pauses with the transport like the channel's own.
  function fadeTick(ch) {
    if (!ch.fadeLen) return;
    if (fadeT(ch) >= 1) { endFade(ch); return; }
    const v = ch.fadeVideo;
    if (!v || v === ch.video) return;
    if (running() && v.paused) v.play().catch(() => {});
    else if (!running() && !v.paused) v.pause();
  }

  // The arrangement says what this channel shows right now:
  //   { blank } or { entry, in, out, loop, rate, pos, run }
  function followTick(ch, f) {
    ch.ui.strip.classList.add('following');
    ch.ui.strip.classList.remove('held');
    if (f.blank) {
      ch.blank = true;
      if (ch.clip && !ch.video.paused) ch.video.pause();
      return;
    }
    if (f.entry !== ch.clip) fadeFrom(ch, f.entry); // a block with another clip crossfades as a pad would
    show(ch, f.entry);
    const v = ch.video;
    const d = dur(ch);
    if (!d) return;
    const out = f.out >= d - 0.02 ? null : f.out;
    if (ch.in !== f.in || ch.out !== out) {
      ch.in = f.in;
      ch.out = out;
      paint(ch);
    }
    const whole = f.loop && f.in <= 0 && out == null;
    v.loop = whole;
    const want = f.run && f.rate > 0;
    if (f.rate > 0 && Math.abs(v.playbackRate - f.rate) > 0.001) v.playbackRate = f.rate;
    let off = Math.abs(v.currentTime - f.pos);
    if (f.loop) off = Math.min(off, Math.abs(f.out - f.in - off)); // just either side of the loop point is not "off"
    if (!v.seeking && off > (want ? 0.15 : 0.03)) v.currentTime = f.pos;
    if (want && v.paused) v.play().catch(() => {});
    else if (!want && !v.paused) v.pause();
    paintHead(ch);
  }

  function paintHead(ch) {
    const d = dur(ch);
    if (!d) return;
    ch.ui.head.style.left = (ch.video.currentTime / d) * 100 + '%';
    ch.ui.time.textContent = stamp(ch.video.currentTime);
  }

  // Redraw the parts of a channel strip that only change on a click.
  function paint(ch) {
    const ui = ch.ui;
    const d = dur(ch);
    ui.strip.classList.toggle('empty', !ch.clip);
    ui.name.textContent = ch.error || ch.name || 'empty';
    ui.name.title = ch.error || ch.name || '';
    ui.name.classList.toggle('err', !!ch.error);
    ui.fx.classList.toggle('on', P.opt(ch.id + '.fx', false));
    // The strip's Feedback button is the switch of the clip's first Feedback; with
    // that taken out of the chain there is nothing for it to switch.
    ui.fx.hidden = ui.fxDot.hidden = !(MV.effects && MV.effects.has(ch.id, 'feedback1'));
    ui.bypass.classList.toggle('on', P.opt(ch.id + '.bypass', false));
    ui.solo.classList.toggle('on', P.opt(ch.id + '.solo', false));
    ui.strip.classList.toggle('muted', silenced(ch));
    ui.top.classList.toggle('empty', !ch.clip);
    ui.top.classList.toggle('muted', silenced(ch));
    for (const b of ui.xf.children) b.classList.toggle('on', b.dataset.side === xfSide(ch));
    ui.blend.value = P.opt(ch.id + '.blend', 0);
    const whole = ch.in <= 0 && ch.out == null;
    ui.region.hidden = whole || !d;
    if (d && !whole) {
      ui.region.style.left = (ch.in / d) * 100 + '%';
      ui.region.style.width = ((outPoint(ch) - ch.in) / d) * 100 + '%';
    }
    if (!d) {
      ui.head.style.left = '0%';
      ui.time.textContent = ch.clip && !ch.error ? 'loading…' : '';
    }
  }

  // ---- stacking order -------------------------------------------------------

  // Which layer lies on which: layer indices bottom first. Saved, not automated
  // (the arrangement does not record it).
  function order() {
    const o = P.opt('layers.order', null);
    const ok = Array.isArray(o) && o.length === N && o.slice().sort().every((v, k) => v === k);
    return ok ? o.slice() : [0, 1, 2, 3].slice(0, N);
  }

  // Put layer i at place pos in the stack (0 the bottom).
  function restack(i, pos) {
    const o = order();
    pos = P.clamp(pos, 0, N - 1);
    if (o.indexOf(i) === pos) return;
    o.splice(o.indexOf(i), 1);
    o.splice(pos, 0, i);
    P.setOpt('layers.order', o);
    paintOrder();
  }

  // The columns stay where they are; each header's badge says where its layer is
  // in the stack, counted from the front: front, 2, 3, back.
  function paintOrder() {
    const o = order();
    o.forEach((i, k) => {
      const ui = chans[i].ui;
      const fromFront = N - k;
      const text = k === N - 1 ? 'front' : k === 0 ? 'back' : String(fromFront);
      if (ui.place.textContent !== text) ui.place.textContent = text;
      ui.place.title = 'Stacking: ' + (k === N - 1 ? 'the front layer, drawn over all the others'
        : k === 0 ? 'the back layer, under all the others' : 'number ' + fromFront + ' from the front')
        + '. ▲ brings it forward, ▼ sends it back.';
      ui.place.dataset.pos = text;
      ui.back.disabled = k === 0;
      ui.fwd.disabled = k === N - 1;
      ui.front.disabled = k === N - 1;
    });
  }

  // ---- layers: header over each column, mixer strip under it ----------------

  function build(i, heads, pane) {
    const n = i + 1;
    const id = 'c' + n;

    const ch = {
      i, id, clip: null, video: blank, playing: false, in: 0, out: null, follow: null, blank: false, pad: null, ui: {}, state: {},
      loops: 0, fadeVideo: null, fadeAt: 0, fadeLen: 0,
      get loaded() { return !!this.clip; },
      get name() { return this.clip ? this.clip.name : ''; },
      get error() { return this.clip ? this.clip.error : ''; },
    };

    const pct = (v) => Math.round(v * 100) + '%';
    P.define({ id: id + '.level', label: 'Level', min: 0, max: 1, def: n === 1 ? 1 : 0.5, fmt: pct });
    P.define({ id: id + '.speed', label: 'Speed', min: -2, max: 2, def: 0, fmt: (v) => '×' + Math.pow(2, v).toFixed(2) });
    P.define({ id: id + '.bright', label: 'Brightness', min: 0, max: 2, def: 1, fmt: pct });
    P.define({ id: id + '.contrast', label: 'Contrast', min: 0, max: 2, def: 1, fmt: pct });
    P.define({ id: id + '.sat', label: 'Saturation', min: 0, max: 2, def: 1, fmt: pct });
    P.define({ id: id + '.hue', label: 'Hue', min: -0.5, max: 0.5, def: 0, fmt: (v) => Math.round(v * 360) + '°' });
    P.define({ id: id + '.fade', label: 'Fade', min: 0, max: 4, def: 0, anchor: 0, curve: 2,
      fmt: (v) => (v < 0.005 ? 'cut' : v.toFixed(2) + ' s') });

    // Play, Start and Loop no longer have buttons of their own (pads do that job),
    // but controllers mapped to them before keep working.
    P.button(id + '.play', () => togglePlay(ch));
    P.button(id + '.restart', () => restart(ch));
    P.button(id + '.loop', () => toggleOpt(ch, 'loop', true));
    P.button(id + '.stop', () => stop(ch));
    P.button(id + '.front', () => restack(i, N - 1));
    P.button(id + '.bypass', () => toggleOpt(ch, 'bypass', false));
    P.button(id + '.solo', () => toggleOpt(ch, 'solo', false));

    const ui = ch.ui;
    const colour = MV.colours.css(MV.colours.keyOf(i));
    const small = (text, cls, title) => {
      const b = el('button', 'btn sm' + (cls ? ' ' + cls : ''), text);
      if (title) b.title = title;
      return b;
    };

    // The header: colour and name, stacking badge, what is playing, ▲ ▼ Front, Stop.
    const top = (ui.top = el('div', 'lhead empty'));
    top.dataset.ch = i;
    top.style.setProperty('--c', colour);
    const title = el('div', 'ltitle');
    const lname = el('span', 'lname', 'Layer ' + n);
    lname.title = 'Layer ' + n + ': the pads in this column play here. Its effects are in the inspector\'s ' + n + ' tab.';
    ui.place = el('span', 'splace');
    title.append(lname, ui.place);
    ui.name = el('div', 'name lclip', 'empty');
    const ctl = el('div', 'lctl');
    ui.fwd = small('▲', 'lfwd', 'Forward: one place nearer the front of the picture');
    ui.fwd.setAttribute('aria-label', 'Layer ' + n + ' forward');
    ui.fwd.addEventListener('click', () => restack(i, order().indexOf(i) + 1));
    ui.back = small('▼', 'lback', 'Back: one place further behind');
    ui.back.setAttribute('aria-label', 'Layer ' + n + ' back');
    ui.back.addEventListener('click', () => restack(i, order().indexOf(i) - 1));
    ui.front = small('Front', 'lfront', 'Bring this layer to the front, over all the others');
    ui.front.addEventListener('click', () => P.target(id + '.front').fire());
    const stopBtn = small('■', 'lstop', 'Stop this layer: it goes blank until a pad plays on it');
    stopBtn.setAttribute('aria-label', 'Stop layer ' + n);
    stopBtn.addEventListener('click', () => stop(ch));
    ctl.append(ui.fwd, ui.back, ui.front, P.learnDot(id + '.front', 'bring layer ' + n + ' to the front'),
      el('span', 'grow'), stopBtn, P.learnDot(id + '.stop', 'stop layer ' + n));
    top.append(title, ui.name, ctl);
    heads.append(top);

    // The mixer strip under the column.
    const strip = (ui.strip = el('div', 'chan empty'));
    strip.dataset.ch = i;
    strip.style.setProperty('--c', colour);

    // thin position bar, drag to scrub, with the time beside it
    const pos = el('div', 'spos');
    const scrub = el('div', 'scrub');
    scrub.title = 'Where layer ' + n + ' is in its clip: drag to scrub';
    ui.region = el('i', 'region');
    ui.region.hidden = true;
    ui.head = el('i', 'head');
    scrub.append(ui.region, ui.head);
    ui.time = el('span', 'stime');
    pos.append(scrub, ui.time);
    let drag = false;
    const move = (e) => {
      const d = dur(ch);
      if (!d) return;
      const r = scrub.getBoundingClientRect();
      ch.video.currentTime = P.clamp((e.clientX - r.left) / r.width, 0, 1) * d;
      touch(ch);
    };
    scrub.addEventListener('pointerdown', (e) => {
      if (!dur(ch)) return;
      try { scrub.setPointerCapture(e.pointerId); } catch (err) { /* synthetic event */ }
      drag = true;
      move(e);
    });
    scrub.addEventListener('pointermove', (e) => { if (drag) move(e); });
    scrub.addEventListener('pointerup', () => { drag = false; });
    scrub.addEventListener('pointercancel', () => { drag = false; });

    // into the mix
    const blend = el('select');
    blend.title = 'Blend: how this layer is laid over the layers behind it';
    blend.setAttribute('aria-label', 'Layer ' + n + ' blend mode');
    BLENDS.forEach((name, k) => blend.add(new Option(name, k)));
    blend.addEventListener('change', () => P.setOpt(id + '.blend', parseInt(blend.value, 10)));
    ui.blend = blend;
    const route = el('div', 'sroute');
    ui.fx = small('Feedback', 'fxbtn', 'Switch this layer\'s own Feedback effect on or off. Its settings are in the inspector.');
    ui.fx.addEventListener('click', () => { const t = P.target(id + '.fx'); if (t) t.fire(); });
    ui.fxDot = P.learnDot(id + '.fx', 'layer ' + n + ' feedback');
    ui.bypass = small('B', 'sb', 'Bypass: take this layer out of the mix without moving its level');
    ui.solo = small('S', 'ss', 'Solo: while any layer is soloed, only soloed layers show');
    ui.bypass.addEventListener('click', () => toggleOpt(ch, 'bypass', false));
    ui.solo.addEventListener('click', () => toggleOpt(ch, 'solo', false));
    route.append(ui.fx, ui.fxDot, ui.bypass, P.learnDot(id + '.bypass', 'bypass layer ' + n), ui.solo, P.learnDot(id + '.solo', 'solo layer ' + n));

    // Which side of the crossfader the layer is on: A, B or neither (—).
    const xf = el('div', 'sxf');
    xf.title = 'Crossfader side: A, B or not on it (—)';
    const sides = (ui.xf = el('div', 'seg'));
    sides.setAttribute('role', 'group');
    sides.setAttribute('aria-label', 'Layer ' + n + ' crossfader side');
    for (const [side, label, tip] of [['A', 'A', 'Side A of the crossfader'], ['B', 'B', 'Side B of the crossfader'], ['', '—', 'Not on the crossfader']]) {
      const b = el('button', 'btn sm', label);
      b.dataset.side = side;
      b.title = tip;
      b.addEventListener('click', () => { P.setOpt(id + '.xf', side); paint(ch); });
      sides.append(b);
    }
    xf.append(el('span', 'sxlabel', 'X-fade'), sides);

    strip.append(pos, blend, route, xf, P.row(id + '.level'), P.row(id + '.fade'));
    pane.append(strip);

    // Clicking anywhere on a column's header or strip opens that layer in the
    // inspector. main.js marks the strip selected; the header follows it.
    const pick = () => { if (MV.clips.onSelect) MV.clips.onSelect(i, null); };
    top.addEventListener('pointerdown', pick, true);
    strip.addEventListener('pointerdown', pick, true);
    new MutationObserver(() => top.classList.toggle('selected', strip.classList.contains('selected')))
      .observe(strip, { attributes: true, attributeFilter: ['class'] });

    paint(ch);
    return ch;
  }

  // ---- sorting and batches --------------------------------------------------

  const byName = (a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });

  // Move pad objects to new places: moves is [[from, to], ...], every `to` empty
  // (or being moved away) afterwards. A pad that played on its column's layer
  // goes on playing on its new column's; one set to another layer keeps it. A
  // learned MIDI note goes with its pad, as do its region, mode and follow action.
  function movePads(moves) {
    const objs = moves.map(([from]) => pads[from]);
    for (const [from] of moves) pads[from] = null;
    const notes = {};
    moves.forEach(([from, to], k) => {
      const p = objs[k];
      if (p.ch === from % COLS) p.ch = to % COLS;
      pads[to] = p;
      if (from !== to) notes['pad.' + (from + 1)] = 'pad.' + (to + 1);
    });
    if (Object.keys(notes).length && MV.midi && MV.midi.retarget) MV.midi.retarget(notes);
  }

  // Sort A–Z: every pad's contents in name order (numbers as numbers), packed
  // from pad 1, row by row. Each pad keeps its settings; the selected pad follows
  // its clip.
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
  }

  // Several files dropped on the page at once (not on a pad or a layer): the
  // whole batch is laid out in name order, so an old order remembered from an
  // earlier drop cannot come back. Files already on pads keep those pads'
  // settings. The batch fills, in reading order, the empty pads and the batch's
  // own pads from the first of the batch's pads (or the first empty pad, if
  // none of them is on a pad yet); other pads stay where they are.
  function layOutBatch(files) {
    const byClip = new Map();
    for (const f of files) byClip.set(f.name, f); // the same name twice: the last one
    const names = Array.from(byClip.keys()).sort(byName);
    const entries = new Map(names.map((nm) => [nm, addToPool(byClip.get(nm))]));
    const had = new Map(); // name -> pad index it is on now
    pads.forEach((p, k) => { if (p && entries.has(p.clip) && !had.has(p.clip)) had.set(p.clip, k); });
    const start = had.size ? Math.min(...had.values()) : Math.max(0, pads.indexOf(null));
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
    // In name order: a new clip goes on its pad (and plays if its layer shows
    // nothing, as place() does); a pad that came back plays if its layer is empty.
    names.forEach((nm, k) => {
      const i = slots[k];
      if (!had.has(nm)) place(i, entries.get(nm), null);
      else if (playable(pads[i]) && !chans[pads[i].ch].clip) trigger(i);
    });
    if (sel && pads.indexOf(sel) >= 0) selPad = pads.indexOf(sel);
    shrink();
    return slots[slots.length - 1];
  }

  MV.clips = {
    count: N,
    blends: BLENDS,
    pool,
    onTouch: null,  // (channel index) a person operated that clip player
    onSelect: null, // (channel index, pad index or null) a pad or a channel strip was clicked
    onGrid: null,   // the grid grew or shrank by a row

    // opts: { fx, pads, chans, heads, preview, xfade, running() } — the grid, the
    // layer strips and headers (under and over the grid's columns) and the preview
    // containers; running() says whether the transport lets clips run.
    init(opts) {
      fx = opts.fx;
      running = opts.running;
      grid = opts.pads;
      const heads = opts.heads || document.getElementById('lheads');
      for (let i = 0; i < N; i++) chans.push(build(i, heads, opts.chans));
      // The corners over and under the scene column.
      const corner = el('div', 'lcorner', 'Scene');
      corner.title = 'Each row is a scene: ▶ launches the row, its number cues it';
      heads.append(corner);
      opts.chans.append(el('div', 'lcorner'));
      paintOrder();
      P.button('scene.go', launchGo);
      P.button('scene.next', launchNext);
      P.button('clips.stop', stopAll);
      P.button('clips.sort', sortPads);
      const sort = document.getElementById('sortPads');
      if (sort) sort.addEventListener('click', () => P.target('clips.sort').fire());
      P.button('scene.auto', () => {
        P.setOpt('scene.auto', !P.opt('scene.auto', false));
        autoState.due = null;
      });
      P.define({ id: 'scene.autoEvery', label: 'Every', min: 1, max: 64, def: 8,
        fmt: (v) => Math.round(v) + (autoUnit() === 'bars' ? (Math.round(v) === 1 ? ' bar' : ' bars') : ' s') });
      P.define({ id: 'xfade', label: 'Crossfader', min: 0, max: 1, def: 0.5,
        fmt: (v) => (Math.abs(v - 0.5) < 0.005 ? 'A + B' : v < 0.5 ? 'A ' + Math.round((0.5 - v) * 200) + '%' : 'B ' + Math.round((v - 0.5) * 200) + '%') });
      if (opts.xfade) opts.xfade.append(P.row('xfade'));
      buildCard();
      if (opts.preview) buildPreview(opts.preview);
      restorePads(P.opt('pads', []));
      const was = P.opt('ui.pad', 0);
      selPad = Number.isInteger(was) && was < pads.length ? was : 0;
      paintPads();
      paintCard();
    },

    any() { return chans.some((c) => c.clip); },

    // Stacking order, bottom first (see restack). Columns never move; dragging
    // stays null (layers are not dragged any more; main.js still asks).
    order,
    restack,
    dragging: null,
    front(i) { restack(i, N - 1); },

    // Put video files on pads, in name order (numbers counted as numbers, so
    // "clip 10" follows "clip 9").
    //   at { pad }  the first one goes on that pad (replacing it), the others on
    //               the following empty pads (a file already on a pad goes back there).
    //   at { ch }   dropped on a layer: down that layer's column, on its empty pads.
    //   no at       one file: back on its pad if it has one, else the first empty
    //               pad. Several: the batch is laid out in name order (layOutBatch).
    addFiles(files, at) {
      files = Array.from(files).sort((a, b) => byName(a.name, b.name));
      if (!files.length) return;
      let last = null;
      if (!at && files.length > 1) {
        last = layOutBatch(files);
      } else if (at && at.ch != null) {
        const col = P.clamp(at.ch | 0, 0, N - 1);
        for (const file of files) {
          const entry = addToPool(file);
          let i = pads.findIndex((p, k) => !p && k % COLS === col);
          if (i < 0) { i = pads.length + col; growTo(pads.length + COLS); }
          place(i, entry, last == null ? col : null); // the first one plays at once
          last = i;
        }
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
              if (!chans[pads[i].ch].clip) trigger(i);
              last = i;
              continue;
            }
          }
          if (i < 0) i = nextEmpty(from);
          place(i, entry, null);
          last = i;
          from = i + 1;
        }
      }
      savePads();
      paintPads();
      if (last != null && (at || !padOf(selPad))) selectPad(last, !at);
      paintCard();
    },

    // Sort A–Z (the button in the pane head, the palette's "Sort pads by name").
    sortPads,

    // What a pad carries when it is dragged out (to the arrangement), or null for
    // an empty pad: { clip, in, out, mode: 'loop'|'oneshot'|'gate', ch: 0..3, pad }.
    // out is in seconds (the clip's length for a whole clip, null while unknown).
    dragData(i) {
      const p = pads[i];
      if (!p) return null;
      const d = padDur(p);
      return { clip: p.clip, in: p.in, out: p.out != null ? p.out : d || null, mode: p.mode, ch: p.ch, pad: i };
    },

    tick() {
      for (const ch of chans) tick(ch);
      autoTick();
      thumbs(performance.now());
      paintLit();
      paintCardHead();
      previewTick();
    },

    // The Clips pane was opened or closed (thumbnails stop while it is closed).
    setShowing(on) { showing = !!on; },

    // What fx.frame() needs for each channel.
    state() {
      return chans.map((ch) => {
        const s = ch.state;
        const v = P.values;
        s.level = ch.blank || silenced(ch) ? 0 : v[ch.id + '.level'] * xfGain(ch);
        s.fade = fadeT(ch);
        s.mode = P.opt(ch.id + '.blend', 0);
        s.bright = v[ch.id + '.bright'];
        s.contrast = v[ch.id + '.contrast'];
        s.sat = v[ch.id + '.sat'];
        s.hue = v[ch.id + '.hue'];
        return s;
      });
    },

    // What a channel is doing right now, in the terms the arrangement records.
    // rate 0 means paused. ready is false until the clip's length is known.
    describe(i) {
      const ch = chans[i];
      const d = dur(ch);
      if (!d || ch.error) return { ready: false };
      return {
        ready: true,
        clip: ch.name,
        rate: ch.playing ? rate(ch) : 0,
        loop: !!P.opt(ch.id + '.loop', true),
        in: ch.in,
        out: outPoint(ch),
        time: ch.video.currentTime,
        seeking: ch.video.seeking,
      };
    },

    // Get a clip's player for a channel loading ahead of the moment it is needed.
    prepare(name, i, time) {
      const entry = pool.get(name);
      if (!entry || entry.error || entry.videos[i]) return;
      videoFor(entry, i).currentTime = time;
    },

    repaint() {
      for (const ch of chans) paint(ch);
      paintOrder();
      paintPads();
      paintCard();
    },

    // MIDI: 'pad.<n>' is pad n (from 1), 'scene.<n>' launches row n.
    // note(num, device) is the pad an unmapped note plays: on a Push, by its place
    // in the Session-view layout; elsewhere pad k is note 36 + k.
    // cc(num, device) is the scene an unmapped Push scene button launches.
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
        i = (PUSH_ROWS - 1 - (k >> 3)) * COLS + c;
      }
      if (i < 0 || i >= pads.length || MV.midi.describe('pad.' + (i + 1))) return null;
      return 'pad.' + (i + 1);
    },
    cc(num, device) {
      if (!isPush(device)) return null;
      const r = PUSH_SCENE_CC - num;
      if (r < 0 || r >= PUSH_ROWS || r >= rows() || MV.midi.describe('scene.' + (r + 1))) return null;
      return 'scene.' + (r + 1);
    },

    // How a pad's or scene's light on a controller should look (see midi.js). A
    // pad's state carries its channel's colour key ('playing.2', colours.js).
    light(id) {
      let m = /^pad\.(\d+)$/.exec(id);
      if (m) {
        const i = parseInt(m[1], 10) - 1;
        const p = pads[i];
        if (!p) return 'empty';
        if (!playable(p)) return 'missing';
        const ck = '.' + MV.colours.keyOf(p.ch);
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
    xfGain(i) { return xfGain(chans[i]); },
    get autoDue() { return autoState.due; },
    get cued() { return cued; },
    get launched() { return launched; },
    // For tests: how many preview players are running.
    previewPlaying() { return preview.players.filter((v) => v && !v.paused).length; },

    card: () => card.root,
    get selectedPad() { return selPad; },
    padChannel: channelOf,
    selectPad,
    channel(i) { return chans[i]; },
    eject(i) { stop(chans[i]); },
    // For tests.
    get pads() { return pads; },
    trigger,
    release,
    restorePads,
    clearPad,
  };
})();
