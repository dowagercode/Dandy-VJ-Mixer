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
//   Live      connected to the Live device with 'Follow Live tempo & beat' on
//             (link.js), the tempo, the beat and the bar length are Live's: a bar is
//             Live's time signature (numerator × 4 / denominator beats, as Live counts
//             in quarter notes), beat 0 is Live's song start. Tap and Set 1 rest; a
//             tempo typed goes to Live if the mixer controls Live's transport. While
//             Live is stopped its beat stands still, so launches go at once. When the
//             link goes, the page's clock carries on from Live's last tempo and beat.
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
  const BAR = 4;           // beats in a bar, on the page's own clock
  const TAPS = 4;          // taps averaged
  const TAP_GAP = 2000;    // ms: a longer gap starts a new count
  const MIN_BPM = 40;
  const MAX_BPM = 240;
  const QUANT = [
    { id: 'off', label: 'Off', beats: 0 },
    { id: '1', label: '1 beat', beats: 1 },
    { id: '4', label: '1 bar', bars: 1 },
    { id: '8', label: '2 bars', bars: 2 },
    { id: '16', label: '4 bars', bars: 4 },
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

  // Following Live: the link is up and its 'Follow Live tempo & beat' is on.
  // Checked on every use, so the switch and the connection take effect at once.
  let wasLive = false;
  let lastLive = null; // { bpm, beat } last seen from Live, to carry on from
  function following() {
    const f = !!(MV.link && MV.link.following);
    if (f !== wasLive) {
      wasLive = f;
      // The link went (or was switched off): the page's clock carries on from Live's
      // tempo and beat, so the beat dots and anything waiting do not jump.
      if (!f && lastLive) {
        P.setOpt('tempo.bpm', Math.round(P.clamp(lastLive.bpm, MIN_BPM, MAX_BPM) * 10) / 10);
        perfOne = now() - (lastLive.beat / (bpm() / 60)) * 1000;
      }
      repaintSoon = true;
    }
    return f;
  }
  let repaintSoon = false;

  function ownBpm() {
    const v = P.opt('tempo.bpm', 120);
    return typeof v === 'number' && isFinite(v) ? P.clamp(v, MIN_BPM, MAX_BPM) : 120;
  }

  function bpm() {
    if (following()) return MV.link.tempo;
    return ownBpm();
  }

  function onSong() { return MV.audio.hasSong && MV.audio.playing; } // tempo and beat 1 are kept per song file

  // Beats since beat 1 (negative before it).
  function beat() {
    if (following()) {
      const b = MV.link.beat();
      lastLive = { bpm: MV.link.tempo, beat: b };
      return b;
    }
    const bps = bpm() / 60;
    if (onSong()) return (MV.audio.time - songOne) * bps;
    return ((now() - perfOne) / 1000) * bps;
  }

  // Beats in a bar: Live's time signature when following (Live counts quarter
  // notes, so 6/8 is a bar of three), four otherwise.
  function barBeats() {
    if (following()) return (MV.link.num * 4) / MV.link.den;
    return BAR;
  }
  // Dots in the bar: one per beat of the time signature (six for 6/8).
  function barDots() { return following() ? MV.link.num : BAR; }

  function quantBeats() {
    const q = QUANT.find((x) => x.id === P.opt('launch.q', 'off'));
    if (!q) return 0;
    return q.bars ? q.bars * barBeats() : q.beats;
  }

  function saveSong() {
    if (!songKey) return;
    try { localStorage.setItem(LS + songKey, JSON.stringify({ bpm: bpm(), one: songOne })); } catch (e) { /* private window */ }
  }

  function setBpm(v) {
    v = Math.round(P.clamp(Number(v) || 120, MIN_BPM, MAX_BPM) * 10) / 10;
    // With the mixer controlling Live, the tempo goes to Live too. While following,
    // Live's answer is the tempo; the mixer's own one stays as it was.
    if (MV.link) MV.link.sendTempo(v);
    if (following()) { paint(true); return MV.link.controls ? v : bpm(); }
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
    if (following()) return bpm(); // Live has the tempo
    t = t == null ? now() : t;
    if (taps.length && (t - taps[taps.length - 1] > TAP_GAP || t <= taps[taps.length - 1])) taps = [];
    taps.push(t);
    if (taps.length > TAPS) taps.shift();
    if (taps.length >= 2) setBpm(60000 / ((taps[taps.length - 1] - taps[0]) / (taps.length - 1)));
    return bpm();
  }

  // Beat 1 is now: on the song if one is loaded, and on the page's own clock.
  function setOne() {
    if (following()) return; // Live's bars start at its song start
    perfOne = now();
    if (MV.audio.hasSong) {
      songOne = MV.audio.time;
      saveSong();
    }
  }

  // ---- the launch queue ---------------------------------------------------

  // Run fn now with quantise off; otherwise on the next boundary. Returns true if queued.
  function enqueue(key, fn, info) {
    const q = quantBeats();
    // Live stopped: its beat stands still, so there is no boundary to wait for.
    const still = following() && !MV.link.playing;
    if (!q || still) { queue.delete(key); fn(); return false; }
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
      const still = following() && !MV.link.playing; // Live stopped: what waits goes now
      for (const [key, e] of Array.from(queue)) {
        if (!q || still || b >= e.at) { fire(key); continue; }
        // The clock went back (a seek, or the song started or stopped and the beat
        // now comes from the other clock): wait for the next boundary from here.
        if (b < e.from - 1e-6) { e.from = b; e.at = (Math.floor(b / q + 1e-9) + 1) * q; }
      }
    }
    following();
    paint(repaintSoon);
  }

  // ---- the controls: top bar and Setup ------------------------------------

  // The top bar has what is played with: the tempo shown, Tap, the beat in the bar
  // and launch quantise. Setup has what is set once: the tempo typed, and Set 1.
  function build(box, setup) {
    ui.show = el('span', 'bpmshow', '120');
    ui.show.title = 'Tempo in beats a minute (type it in Setup, or tap it)';
    const tapBtn = (ui.tap = el('button', 'btn sm', 'Tap'));
    tapBtn.title = 'Tap the beat (T): the tempo is the average of the last four taps';
    tapBtn.addEventListener('click', () => P.target('tempo.tap').fire());
    const dots = (ui.dots = el('span', 'beats'));
    dots.title = 'Beat in the bar';
    ui.follow = el('span', 'tlabel follow', 'Live');
    ui.follow.title = 'Following Live: the tempo and beat come from Live (Setup, Video mixer link)';
    ui.follow.hidden = true;
    const q = (ui.q = el('select'));
    q.id = 'launchQ';
    q.setAttribute('aria-label', 'Launch quantise');
    q.title = 'Launch quantise: pads, scenes, Go, Next and follow actions wait for the next beat or bar (gate pads play at once)';
    for (const x of QUANT) q.add(new Option(x.label, x.id));
    q.value = P.opt('launch.q', 'off');
    q.addEventListener('change', () => P.setOpt('launch.q', q.value));
    box.append(ui.show, el('span', 'tlabel', 'BPM'), ui.follow, tapBtn, P.learnDot('tempo.tap', 'tap tempo'), dots, el('span', 'tlabel', 'Launch'), q);

    const field = (ui.bpm = el('input', 'bpm'));
    field.type = 'number';
    field.min = MIN_BPM;
    field.max = MAX_BPM;
    field.step = 0.1;
    field.id = 'bpmField';
    field.title = 'Tempo in beats a minute (40 to 240)';
    field.addEventListener('change', () => setBpm(field.value));
    const label = el('label', 'tlabel', 'Tempo');
    label.htmlFor = field.id;
    const one = (ui.one = el('button', 'btn sm', 'Set 1'));
    one.title = 'This moment is beat 1 of a bar (with a song loaded: this point in the song, saved with it)';
    one.addEventListener('click', () => P.target('tempo.one').fire());
    ui.note = el('span', 'tlabel follow', 'following Live');
    ui.note.hidden = true;
    (setup || box).append(label, field, el('span', 'tlabel', 'BPM'), one, P.learnDot('tempo.one', 'set beat 1'), ui.note);
    paint(true);
  }

  const TAP_TITLE = 'Tap the beat (T): the tempo is the average of the last four taps';
  const ONE_TITLE = 'This moment is beat 1 of a bar (with a song loaded: this point in the song, saved with it)';
  let shownBeat = -1;
  function paint(all) {
    if (!ui.dots) return;
    const live = following();
    if (all) {
      repaintSoon = false;
      const v = Math.round(bpm() * 100) / 100;
      if (document.activeElement !== ui.bpm) ui.bpm.value = String(v);
      ui.show.textContent = String(v);
      ui.q.value = P.opt('launch.q', 'off');
      // While following, Tap and Set 1 rest; the tempo field only works when the
      // mixer controls Live (it then sets Live's tempo).
      ui.tap.disabled = live;
      ui.one.disabled = live;
      ui.bpm.disabled = live && !MV.link.controls;
      ui.tap.title = live ? 'Following Live: the tempo comes from Live' : TAP_TITLE;
      ui.one.title = live ? "Following Live: bars start at Live's song start" : ONE_TITLE;
      ui.follow.hidden = !live;
      ui.note.hidden = !live;
      const n = barDots();
      if (ui.dots.children.length !== n) {
        ui.dots.textContent = '';
        for (let k = 0; k < n; k++) ui.dots.append(el('i'));
        shownBeat = -1;
      }
    }
    // The dot of the beat in the bar: Live's time signature counts in its own note
    // value (eighths in 6/8), the beat clock in quarter notes.
    const n = ui.dots.children.length;
    const per = live ? 4 / MV.link.den : 1;
    const b = Math.floor(beat() / per + 1e-9);
    const k = ((b % n) + n) % n;
    if (k === shownBeat) return;
    shownBeat = k;
    Array.from(ui.dots.children).forEach((d, i) => d.classList.toggle('on', i === k));
  }

  MV.tempo = {
    // Beats in a bar: four, or Live's time signature while following it.
    get bar() { return barBeats(); },
    quantise: QUANT,

    // opts: { box, setup } where the top bar's tempo controls go, and Setup's.
    init(opts) {
      P.button('tempo.tap', () => tap());
      P.button('tempo.one', setOne);
      if (opts && opts.box) build(opts.box, opts.setup);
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
    // Song time (s) of beat 1, for a beat grid on song time (the arrangement's snapping).
    get one() { return songOne; },
    setBpm,
    tap,
    setOne,
    get quant() { return quantBeats(); },
    get following() { return following(); },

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
