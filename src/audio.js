// Song transport plus a bass follower. The audio graph is created on the first
// play() because browsers only allow sound after a click or key press.
(function () {
  const MV = (window.MV = window.MV || {});

  const el = new Audio();
  el.preload = 'auto';

  let ctx = null;
  let analyser = null;
  let tap = null;
  let bins = null;
  let env = 0;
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

    // Level of everything below about 150 Hz, 0..1: jumps up on a kick, falls back smoothly.
    bass(dt) {
      if (!analyser) return 0;
      analyser.getByteFrequencyData(bins);
      const hz = ctx.sampleRate / analyser.fftSize;
      const top = Math.max(2, Math.round(150 / hz));
      let sum = 0;
      for (let i = 1; i <= top; i++) sum += bins[i];
      let raw = sum / (top * 255);
      raw *= raw;
      env += (raw - env) * (raw > env ? 0.6 : Math.min(1, dt * 6));
      return env;
    },
  };
})();
