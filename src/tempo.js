// Tempo, beat clock and launch quantise.
//
//   tempo     BPM (40 to 240, opt 'tempo.bpm'), set by typing it or by tapping. Tap
//             averages the last four taps and starts over after a two-second gap.
//   beat 1    'Set 1' marks where the bars start. With a song loaded it marks the
//             song time (saved per song, 'mv.tempo.<song file name>', together with
//             the song's tempo); the performance clock is marked too.
//   clock     beats since beat 1: on song time while the song plays, so the bars
//             stay with the music after a seek; otherwise on the page's own clock.
//             Bars are four beats.
//   quantise  opt 'launch.q': off, 1 beat, 1 bar, 2 bars or 4 bars. When it is on, a
//             pad press, a scene launch, Go, Next and a follow action wait in a queue
//             and fire on the next boundary (see clips.js). Each waiting launch has a
//             key ('ch2', 'scene'): a newer one with the same key takes its place, as
//             a second press on the same track does in Live.
//
// now() is the clock everything time-based in the clips uses (fades, autopilot,
// quantise off the song); tests freeze it with fakeNow(ms) to step through time.
(function () {
  const MV = window.MV;
  const P = MV.params;

  const LS = 'mv.tempo.';
  const BAR = 4;           // beats in a bar
  const TAPS = 4;          // taps averaged
  const TAP_GAP = 2000;    // ms: a longer gap starts a new count
  const MIN_BPM = 40;
  const MAX_BPM = 240;
  const QUANT = [
    { id: 'off', label: 'Off', beats: 0 },
    { id: '1', label: '1 beat', beats: 1 },
    { id: '4', label: '1 bar', beats: 4 },
    { id: '8', label: '2 bars', beats: 8 },
    { id: '16', label: '4 bars', beats: 16 },
  ];

  let fake = null;       // tests: a frozen clock in ms
  let taps = [];
  let songKey = null;
  let songOne = 0;       // song time (s) of beat 1
  let perfOne = 0;       // clock time (ms) of beat 1 when no song plays
  const queue = new Map(); // key -> { fn, at (beat it fires on), from (beat when queued), info }
  const ui = {};

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function now() { return fake != null ? fake : performance.now(); }

  function bpm() {
    const v = P.opt('tempo.bpm', 120);
    return typeof v === 'number' && isFinite(v) ? P.clamp(v, MIN_BPM, MAX_BPM) : 120;
  }

  function onSong() { return MV.audio.loaded && MV.audio.playing; }

  // Beats since beat 1 (negative before it).
  function beat() {
    const bps = bpm() / 60;
    if (onSong()) return (MV.audio.time - songOne) * bps;
    return ((now() - perfOne) / 1000) * bps;
  }

  function quantBeats() {
    const q = QUANT.find((x) => x.id === P.opt('launch.q', 'off'));
    return q ? q.beats : 0;
  }

  function saveSong() {
    if (!songKey) return;
    try { localStorage.setItem(LS + songKey, JSON.stringify({ bpm: bpm(), one: songOne })); } catch (e) { /* private window */ }
  }

  function setBpm(v) {
    v = Math.round(P.clamp(Number(v) || 120, MIN_BPM, MAX_BPM) * 10) / 10;
    // Keep the beat where it is: re-anchor beat 1 so that changing the tempo
    // does not throw the bar position somewhere else.
    if (!onSong()) {
      const b = beat();
      perfOne = now() - (b / (v / 60)) * 1000;
    }
    P.setOpt('tempo.bpm', v);
    saveSong();
    paint(true);
    return v;
  }

  // A tap at time t (ms, default now). Returns the tempo.
  function tap(t) {
    t = t == null ? now() : t;
    if (taps.length && (t - taps[taps.length - 1] > TAP_GAP || t <= taps[taps.length - 1])) taps = [];
    taps.push(t);
    if (taps.length > TAPS) taps.shift();
    if (taps.length >= 2) setBpm(60000 / ((taps[taps.length - 1] - taps[0]) / (taps.length - 1)));
    return bpm();
  }

  // Beat 1 is now: on the song if one is loaded, and on the page's own clock.
  function setOne() {
    perfOne = now();
    if (MV.audio.loaded) {
      songOne = MV.audio.time;
      saveSong();
    }
  }

  // ---- the launch queue ---------------------------------------------------

  // Run fn now with quantise off; otherwise on the next boundary. Returns true if queued.
  function enqueue(key, fn, info) {
    const q = quantBeats();
    if (!q) { queue.delete(key); fn(); return false; }
    const b = beat();
    queue.set(key, { fn, at: (Math.floor(b / q + 1e-9) + 1) * q, from: b, info: info || {} });
    return true;
  }

  function fire(key) {
    const e = queue.get(key);
    queue.delete(key); // first, so the action may queue something new under the same key
    try { e.fn(); } catch (err) { console.error(err); }
  }

  // Once a frame, before the clips tick.
  function tick() {
    if (queue.size) {
      const q = quantBeats();
      const b = beat();
      for (const [key, e] of Array.from(queue)) {
        if (!q || b >= e.at) { fire(key); continue; }
        // The clock went back (a seek, or the song started or stopped and the beat
        // now comes from the other clock): wait for the next boundary from here.
        if (b < e.from - 1e-6) { e.from = b; e.at = (Math.floor(b / q + 1e-9) + 1) * q; }
      }
    }
    paint(false);
  }

  // ---- the controls in the Clips pane -------------------------------------

  function build(box) {
    box.append(el('span', 'tlabel', 'Tempo'));
    const field = (ui.bpm = el('input', 'bpm'));
    field.type = 'number';
    field.min = MIN_BPM;
    field.max = MAX_BPM;
    field.step = 0.1;
    field.title = 'Tempo in beats a minute (40 to 240)';
    field.setAttribute('aria-label', 'Tempo, beats a minute');
    field.addEventListener('change', () => setBpm(field.value));
    const tapBtn = el('button', 'btn sm', 'Tap');
    tapBtn.title = 'Tap the beat (T): the tempo is the average of the last four taps';
    tapBtn.addEventListener('click', () => P.target('tempo.tap').fire());
    const one = el('button', 'btn sm', 'Set 1');
    one.title = 'This moment is beat 1 of a bar (with a song loaded: this point in the song, saved with it)';
    one.addEventListener('click', () => P.target('tempo.one').fire());
    const dots = (ui.dots = el('span', 'beats'));
    dots.title = 'Beat in the bar';
    for (let k = 0; k < BAR; k++) dots.append(el('i'));
    const qLabel = el('label', 'tlabel', 'Launch');
    const q = (ui.q = el('select'));
    q.id = 'launchQ';
    qLabel.htmlFor = q.id;
    q.title = 'Launch quantise: pads, scenes, Go, Next and follow actions wait for the next beat or bar (gate pads play at once)';
    for (const x of QUANT) q.add(new Option(x.label, x.id));
    q.value = P.opt('launch.q', 'off');
    q.addEventListener('change', () => P.setOpt('launch.q', q.value));
    box.append(field, tapBtn, P.learnDot('tempo.tap', 'tap tempo'), one, P.learnDot('tempo.one', 'set beat 1'), dots, qLabel, q);
    paint(true);
  }

  let shownBeat = -1;
  function paint(all) {
    if (!ui.dots) return;
    if (all && document.activeElement !== ui.bpm) ui.bpm.value = String(bpm());
    if (all) ui.q.value = P.opt('launch.q', 'off');
    const b = beat();
    const k = ((Math.floor(b) % BAR) + BAR) % BAR;
    if (k === shownBeat) return;
    shownBeat = k;
    Array.from(ui.dots.children).forEach((d, i) => d.classList.toggle('on', i === k));
  }

  MV.tempo = {
    bar: BAR,
    quantise: QUANT,

    // opts: { box } the element the tempo controls go in.
    init(opts) {
      P.button('tempo.tap', () => tap());
      P.button('tempo.one', setOne);
      if (opts && opts.box) build(opts.box);
    },

    // A song was loaded: its own tempo and beat 1 come back, if it has them.
    setSong(name) {
      songKey = name;
      songOne = 0;
      let rec = null;
      try { rec = JSON.parse(localStorage.getItem(LS + name)); } catch (e) { /* none saved */ }
      if (rec && typeof rec.one === 'number' && isFinite(rec.one)) songOne = Math.max(0, rec.one);
      if (rec && typeof rec.bpm === 'number' && isFinite(rec.bpm)) P.setOpt('tempo.bpm', P.clamp(rec.bpm, MIN_BPM, MAX_BPM));
      paint(true);
    },

    now,
    beat,
    get bpm() { return bpm(); },
    setBpm,
    tap,
    setOne,
    get quant() { return quantBeats(); },

    queue: enqueue,
    cancel(key) { queue.delete(key); },
    cancelAll() { queue.clear(); },
    // The launches waiting: [{ key, at, info }]
    pending() { return Array.from(queue, ([key, e]) => ({ key, at: e.at, info: e.info })); },
    tick,
    repaint() { paint(true); },

    // For tests: freeze the clock at ms (null lets it run again).
    fakeNow(ms) { fake = ms == null ? null : ms; },
    // For tests: forget the taps so far.
    resetTaps() { taps = []; },
  };
})();
