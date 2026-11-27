// Song transport plus a three-band follower (bass, mid, high). The audio graph is created on the first
// play() because browsers only allow sound after a click or key press.
// With no song file loaded the transport still runs: a silent clock on performance.now()
// with the same time / duration / playing / play / pause / seek, so the arrangement,
// export and recording work without a song. It is 5 minutes long and grows by a minute
// whenever it runs past the end ('durationchange' fires on `el`, as for a song).
// hasSong says whether a song file is loaded; a timeline always exists.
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
  function silTime() {
    let t = sil.playing ? sil.pos + (performance.now() - sil.from) / 1000 : sil.pos;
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
    get playing() { return loaded ? !el.paused && !el.ended : sil.playing; },
    get time() { return loaded ? el.currentTime || 0 : silTime(); },
    get duration() {
      if (!loaded) { silTime(); return sil.dur; }
      return isFinite(el.duration) ? el.duration : 0;
    },

    load(file) {
      if (!loaded) silPause();
      if (url) URL.revokeObjectURL(url);
      url = URL.createObjectURL(file);
      el.src = url;
      el.load();
      this.name = file.name || '';
      loaded = true;
    },

    play() {
      if (!loaded) {
        if (!sil.playing) { sil.from = performance.now(); sil.playing = true; }
        return;
      }
      ensureGraph();
      el.play().catch(() => {});
    },

    pause() {
      if (!loaded) { if (sil.playing) silPause(); return; }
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
      if (!loaded) {
        sil.pos = Math.max(0, Math.min(this.duration, Number(t) || 0));
        sil.from = performance.now();
        return;
      }
      if (this.duration) el.currentTime = Math.max(0, Math.min(this.duration, t));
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
