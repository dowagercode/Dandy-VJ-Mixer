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

    get loaded() { return loaded; },
    get playing() { return loaded && !el.paused && !el.ended; },
    get time() { return el.currentTime || 0; },
    get duration() { return isFinite(el.duration) ? el.duration : 0; },

    load(file) {
      if (url) URL.revokeObjectURL(url);
      url = URL.createObjectURL(file);
      el.src = url;
      el.load();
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
    // highs fall faster, like a hi-hat.
    bands(dt) {
      if (!analyser) return { bass: 0, mid: 0, high: 0 };
      analyser.getByteFrequencyData(bins);
      const hz = ctx.sampleRate / analyser.fftSize;
      const out = {};
      for (const b of BANDS) {
        const lo = Math.max(1, Math.round(b.lo / hz));
        const hi = Math.max(lo + 1, Math.min(bins.length - 1, Math.round(b.hi / hz)));
        let sum = 0;
        for (let i = lo; i <= hi; i++) sum += bins[i];
        let raw = sum / ((hi - lo + 1) * 255);
        raw *= raw;
        const e = env[b.id];
        env[b.id] = e + (raw - e) * (raw > e ? 0.6 : Math.min(1, dt * b.fall));
        out[b.id] = env[b.id];
      }
      return out;
    },
  };
})();
