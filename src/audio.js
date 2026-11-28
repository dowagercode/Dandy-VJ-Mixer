// Song transport plus a three-band follower (bass, mid, high). The audio graph is created on the first
// play() because browsers only allow sound after a click or key press.
// With no song file loaded the transport still runs: a silent clock on performance.now()
// with the same time / duration / playing / play / pause / seek, so the arrangement,
// export and recording work without a song. It is 5 minutes long and grows by a minute
// whenever it runs past the end ('durationchange' fires on `el`, as for a song).
// hasSong says whether a song file is loaded; a timeline always exists.
//
// Speed and direction. speed is how fast song time runs, ¼× to 4× in powers of two
// (setSpeed); the song plays faster or slower at its own pitch (preservesPitch) and
// the silent clock runs as fast. reverse() plays backwards: a browser cannot play
// sound backwards, so the song is paused (silent) and song time runs back on a
// clock of its own, seeking the song element along every SCRUB_MS so the picture,
// the arrangement and the automation follow it back; at 0:00 it stops. play() is
// forward again. rate is the two together (-4..4), time per second of real time.
//
// Loop (setLoop, the arrangement's loop brace): with it on, song time that runs
// forward across the loop's end goes back to its start, and backwards across its
// start to its end, the overshoot carried over so time keeps its pace. Like
// Live, play started after the loop's end runs on past it; started before its
// start, it runs into the loop and then loops (a seek counts as starting again). The song element, the reverse
// clock and the silent clock are all moved. The check happens whenever time is
// read, plus a timer set just before the end, so a wrap is never more than a few
// ms late. wraps counts them and lastWrap says { from, to } of the newest, so
// the arrangement can tell a wrap from a seek. No wrapping while exporting:
// export renders a..b straight.
(function () {
  const MV = (window.MV = window.MV || {});

  const el = new Audio();
  el.preload = 'auto';

  let ctx = null;
  let source = null;  // the song element's node in the graph
  let analyser = null;
  let tap = null;
  let bins = null;
  const BANDS = [
    { id: 'bass', lo: 20, hi: 150, fall: 6 },
    { id: 'mid', lo: 150, hi: 2000, fall: 8 },
    { id: 'high', lo: 2000, hi: 12000, fall: 14 },
  ];
  const env = { bass: 0, mid: 0, high: 0 };
  // Levels from Live (link.js) are each band's peak, 0..1 linear. They are put on
  // the analyser's footing: decibels from LIVE_FLOOR to LIVE_TOP read as 0..1,
  // then squared as the analyser's are, and through the same follower, so a band
  // feels the same from either. A full-scale bass hit is about 1, a quiet pad low.
  const LIVE_FLOOR = -50;
  const LIVE_TOP = -6;
  function fromPeak(p) {
    if (!(p > 0)) return 0;
    const db = 20 * Math.log10(p);
    return Math.max(0, Math.min(1, (db - LIVE_FLOOR) / (LIVE_TOP - LIVE_FLOOR)));
  }
  let url = null;
  let loaded = false;
  let silence = null; // a silent audio stream, for recordings with no sound

  // The silent clock, used while no song file is loaded.
  const SIL_LEN = 300;
  const SIL_GROW = 60;
  const sil = { pos: 0, from: 0, playing: false, dur: SIL_LEN };
  let speed = 1; // ¼..4
  let dir = 1;   // 1 forward, -1 backwards (reverse())
  const SCRUB_MS = 80;
  const SPEED_MIN = 0.25;
  const SPEED_MAX = 4;
  function silTime() {
    let t = sil.playing ? sil.pos + (dir * speed * (performance.now() - sil.from)) / 1000 : sil.pos;
    if (t < 0) { t = 0; sil.pos = 0; sil.playing = false; dir = 1; } // played back to the start
    if (t > sil.dur - 1) {
      while (t > sil.dur - 1) sil.dur += SIL_GROW;
      queueMicrotask(() => el.dispatchEvent(new Event('durationchange')));
    }
    return t;
  }
  function silPause() {
    sil.pos = silTime();
    sil.playing = false;
  }
  // Speed or direction is about to change: the silent clock goes on from where it is.
  function silRebase() {
    sil.pos = silTime();
    sil.from = performance.now();
  }

  // Backwards with a song: the element is paused and song time is this clock's.
  const rev = { on: false, pos: 0, from: 0, seekAt: 0 };
  function revTime() {
    const t = rev.pos - (speed * (performance.now() - rev.from)) / 1000;
    if (t <= 0) { stopRev(0); return 0; }
    // Seek the element along now and then, so a frame drawn from it (and play()) is near.
    const now = performance.now();
    if (now - rev.seekAt >= SCRUB_MS) { rev.seekAt = now; el.currentTime = t; }
    return t;
  }
  function stopRev(at) {
    if (!rev.on) return;
    const t = at == null ? revTime() : at;
    rev.on = false;
    dir = 1;
    el.currentTime = t;
  }
  function revStart(t) {
    rev.pos = t;
    rev.from = performance.now();
    rev.seekAt = 0;
    rev.on = true;
  }
  // The loop (see the top of the file).
  const loop = { on: false, a: 0, b: 0 };
  const LOOP_MIN = 0.05;
  let loopIn = false;  // inside the loop since the last seek (see looped)
  let wraps = 0;
  let lastWrap = null;
  let loopTimer = 0;
  const loopLive = () => loop.on && loop.b - loop.a >= LOOP_MIN && !(MV.exporter && MV.exporter.active);
  function moveTo(t) { // song time is t from now on, playing on as it was
    if (!loaded) { sil.pos = t; sil.from = performance.now(); return; }
    if (rev.on) { revStart(t); rev.seekAt = performance.now(); }
    el.currentTime = t;
  }
  // t: song time as read; returns it after any wrap. loopIn: play has been inside
  // the loop since the last seek, so reaching its end (its start, backwards) turns.
  function looped(t, playing) {
    const ended = loaded && el.ended && !rev.on; // played to the song's very end
    if (!(playing || ended) || !loopLive()) { loopIn = false; return t; }
    if (loaded && el.seeking) return t; // a seek under way can report stale positions
    const len = loop.b - loop.a;
    const fwd = dir > 0;
    // Backwards the clocks stop at 0:00, so a loop starting there turns a little early.
    const atA = loop.a + (loop.a <= 0 ? 0.03 : 0);
    if (fwd && loopIn && (t >= loop.b || (ended && t >= loop.b - 0.05))) {
      const over = Math.max(0, t - loop.b);
      const to = loop.a + (over < len ? over : 0); // far over (the page was held up): the start
      wrapTo(loop.b, to);
      if (ended) el.play().catch(() => {});
      t = to;
    } else if (!fwd && loopIn && t <= atA) {
      const over = Math.max(0, loop.a - t);
      const to = loop.b - (over < len ? over : 0);
      wrapTo(loop.a, to);
      t = to;
    } else {
      loopIn = fwd ? t >= loop.a && t < loop.b : t > loop.a && t <= loop.b;
    }
    // Close to the turn: a timer reads the time then, so the wrap is on time.
    const left = fwd ? loop.b - t : t - atA;
    if (loopIn && !loopTimer && left > 0 && left < 0.3) {
      loopTimer = setTimeout(() => { loopTimer = 0; void MV.audio.time; }, Math.max(0, (left / speed) * 1000 - 2));
    }
    return t;
  }
  function wrapTo(from, to) { // from: the loop end turned at (its start, backwards)
    moveTo(to);
    wraps++;
    lastWrap = { from, to, at: performance.now(), dir };
  }

  function applyRate() {
    el.defaultPlaybackRate = speed; // el.load() puts playbackRate back to this
    el.playbackRate = speed;
    el.preservesPitch = true;
    if ('webkitPreservesPitch' in el) el.webkitPreservesPitch = true;
  }

  function ensureGraph() {
    if (!ctx) {
      ctx = new (window.AudioContext || window.webkitAudioContext)();
      const src = (source = ctx.createMediaElementSource(el));
      analyser = ctx.createAnalyser();
      analyser.fftSize = 2048;
      analyser.smoothingTimeConstant = 0.5;
      analyser.minDecibels = -70;
      analyser.maxDecibels = -15;
      src.connect(analyser);
      analyser.connect(ctx.destination);
      bins = new Uint8Array(analyser.frequencyBinCount);
    }
    if (ctx.state === 'suspended') ctx.resume();
  }

  MV.audio = {
    el,
    name: '', // the song file's name

    get hasSong() { return loaded; },
    get loaded() { return loaded; }, // old name of hasSong
    get playing() { return loaded ? rev.on || (!el.paused && !el.ended) : sil.playing; },
    get time() {
      const t = loaded ? (rev.on ? revTime() : el.currentTime || 0) : silTime();
      return looped(t, this.playing);
    },
    // The loop: on, and song time a..b (see the top of the file).
    setLoop(on, a, b) {
      loop.on = !!on;
      loop.a = Math.max(0, Number(a) || 0);
      loop.b = Math.max(loop.a, Number(b) || 0);
      loopIn = false;
      void this.time; // starts watching from where time is now
    },
    get loop() { return { on: loop.on, a: loop.a, b: loop.b }; },
    get wraps() { return wraps; },
    get lastWrap() { return lastWrap; },
    get speed() { return speed; },
    get direction() { return this.playing ? dir : 1; },
    get rate() { return this.direction * speed; },

    // Song time runs at x (snapped to a power of two, ¼..4) from now on.
    setSpeed(x) {
      x = Number(x) || 1;
      x = Math.pow(2, Math.round(Math.log2(Math.max(SPEED_MIN, Math.min(SPEED_MAX, x)))));
      if (x === speed) return speed;
      if (!loaded) silRebase();
      else if (rev.on) revStart(revTime());
      speed = x;
      applyRate();
      return speed;
    },

    // Play backwards at the current speed (see the top of the file).
    reverse() {
      if (!loaded) {
        silRebase();
        if (sil.pos <= 0) return;
        dir = -1;
        if (!sil.playing) { sil.from = performance.now(); sil.playing = true; }
        return;
      }
      if (rev.on) return;
      const t = el.currentTime || 0;
      if (t <= 0) return;
      el.pause();
      dir = -1;
      revStart(t);
    },
    get duration() {
      if (!loaded) { silTime(); return sil.dur; }
      return isFinite(el.duration) ? el.duration : 0;
    },

    load(file) {
      if (!loaded) silPause();
      if (url && url.startsWith('blob:')) URL.revokeObjectURL(url);
      url = file.ref ? file.url : URL.createObjectURL(file); // a media helper reference plays from its URL (helper.js)
      el.src = url;
      el.load();
      this.name = file.name || '';
      loaded = true;
      rev.on = false;
      dir = 1;
      applyRate();
    },

    play() {
      if (!loaded) {
        if (sil.playing && dir < 0) silRebase();
        dir = 1;
        if (!sil.playing) { sil.from = performance.now(); sil.playing = true; }
        return;
      }
      stopRev();
      applyRate();
      ensureGraph();
      el.play().catch(() => {});
    },

    pause() {
      if (!loaded) { if (sil.playing) silPause(); dir = 1; return; }
      stopRev();
      el.pause();
    },

    // A silent audio track's stream: recordings with no sound still get an audio
    // track, so the file always has data (a headless browser sends no video
    // frames from an idle canvas, and a video-only recording comes out empty).
    silence() {
      ensureGraph();
      if (!silence) {
        const dest = ctx.createMediaStreamDestination();
        const osc = ctx.createOscillator();
        const mute = ctx.createGain();
        mute.gain.value = 0;
        osc.connect(mute);
        mute.connect(dest);
        osc.start();
        silence = dest.stream;
      }
      return silence;
    },

    // The song's sound as a stream, for recording it into an exported video;
    // silence without a song.
    stream() {
      if (!loaded) return this.silence();
      ensureGraph();
      if (!tap) {
        tap = ctx.createMediaStreamDestination();
        analyser.connect(tap);
      }
      return tap.stream;
    },

    seek(t) {
      loopIn = false; // a seek is not a wrap: from here time is watched afresh
      if (!loaded) {
        sil.pos = Math.max(0, Math.min(this.duration, Number(t) || 0));
        sil.from = performance.now();
        return;
      }
      if (!this.duration) return;
      t = Math.max(0, Math.min(this.duration, Number(t) || 0));
      if (rev.on) { revStart(t); rev.seekAt = performance.now(); }
      el.currentTime = t;
    },

    // The audio graph's context (made now if need be), for the transient and pitch
    // analysers (analysis.js); node() is the song's own node to listen to, or null
    // without a song file.
    context() { ensureGraph(); return ctx; },
    node() { if (!loaded) return null; ensureGraph(); return source; },
    get graphReady() { return !!ctx; },

    // Levels of three bands, 0..1 each: bass (below 150 Hz), mid (150 Hz-2 kHz)
    // and high (2-12 kHz). Each jumps up on a hit and falls back smoothly; the
    // highs fall faster, like a hi-hat. From Live's levels when the link has them
    // and 'Use Live audio for bands' is on, otherwise from the song file.
    bands(dt) {
      const live = MV.link ? MV.link.levels() : null;
      if (!live && !analyser) return { bass: 0, mid: 0, high: 0 };
      if (!live) analyser.getByteFrequencyData(bins);
      const hz = analyser ? ctx.sampleRate / analyser.fftSize : 1;
      const out = {};
      BANDS.forEach((b, k) => {
        let raw;
        if (live) {
          raw = fromPeak(live[k]);
        } else {
          const lo = Math.max(1, Math.round(b.lo / hz));
          const hi = Math.max(lo + 1, Math.min(bins.length - 1, Math.round(b.hi / hz)));
          let sum = 0;
          for (let i = lo; i <= hi; i++) sum += bins[i];
          raw = sum / ((hi - lo + 1) * 255);
        }
        raw *= raw;
        const e = env[b.id];
        env[b.id] = e + (raw - e) * (raw > e ? 0.6 : Math.min(1, dt * b.fall));
        out[b.id] = env[b.id];
      });
      return out;
    },
  };
})();
