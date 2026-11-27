// Song transport plus a three-band follower (bass, mid, high). The audio graph is created on the first
// play() because browsers only allow sound after a click or key press.
(function () {
  const MV = (window.MV = window.MV || {});

  const el = new Audio();
  el.preload = 'auto';

  let ctx = null;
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

  function ensureGraph() {
    if (!ctx) {
      ctx = new (window.AudioContext || window.webkitAudioContext)();
      const src = ctx.createMediaElementSource(el);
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

    get loaded() { return loaded; },
    get playing() { return loaded && !el.paused && !el.ended; },
    get time() { return el.currentTime || 0; },
    get duration() { return isFinite(el.duration) ? el.duration : 0; },

    load(file) {
      if (url) URL.revokeObjectURL(url);
      url = URL.createObjectURL(file);
      el.src = url;
      el.load();
      this.name = file.name || '';
      loaded = true;
    },

    play() {
      if (!loaded) return;
      ensureGraph();
      el.play().catch(() => {});
    },

    pause() { el.pause(); },

    // The song's sound as a stream, for recording it into an exported video.
    stream() {
      ensureGraph();
      if (!tap) {
        tap = ctx.createMediaStreamDestination();
        analyser.connect(tap);
      }
      return tap.stream;
    },

    seek(t) {
      if (loaded && this.duration) el.currentTime = Math.max(0, Math.min(this.duration, t));
    },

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
