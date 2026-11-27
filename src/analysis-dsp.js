// The sums behind transient and pitch detection (src/analysis.js). They run in an
// AudioWorklet, off the main thread: analysis.js turns MV.analysisDsp into the
// worklet's own source (its text, so the function must use nothing from outside
// itself), and tests run the same code on the main thread on synthetic audio
// (MV.analysis.offline).
//
// Onsets: spectral flux. A 1024-sample Hann window every 256 samples (5.3 ms at
// 48 kHz; 2048 / 512 above 64 kHz), its spectrum's magnitudes, and in each band
// the mean rise of its bins since the last window (falls count as nothing).
// Bands: full (30 Hz to 16 kHz), low (30 to 150 Hz: the kick), mid (150 Hz to
// 2 kHz: the snare's body) and high (2 to 16 kHz: hats), the same split as the
// audio bands and the Live device. Each band has its own detector: a flux value is
// an onset when it is a peak (higher than the window before and not lower than the
// one after, so it is known one window late), above an adaptive threshold (the
// median of the last 0.5 s of flux plus a multiple of their mean deviation from
// it, the median counted four times over so a steady noise does not trip it, plus
// a small floor so silence stays quiet; sensitivity lowers the last two) and at
// least the minimum gap after the band's last onset. An onset's time is the start
// of the window that peaked plus three quarters of a window: a sharp attack makes
// the biggest rise when it has just come into the newest quarter of the window.
//
// Pitch: McLeod's MPM, mono, a 2048-sample window (4096 above 64 kHz) every half
// window (21 ms at 48 kHz).
// The normalised square difference n(τ) = 2 r(τ) / m(τ), with the autocorrelation
// r through an FFT; the first of its key maxima (the highest point between two
// zero crossings, after it first goes below zero) that reaches 0.9 of the highest
// gives the period, sharpened by a parabola through the three points around it.
// n at that peak is the clarity, 0 to 1: about 1 for a clean tone, low for noise,
// which is the confidence. Periods from 24 samples (2 kHz) to half the window
// (47 Hz at 48 kHz); quieter than -70 dBFS is no pitch.
(function () {
  const MV = (window.MV = window.MV || {});

  MV.analysisDsp = function analysisDsp() {
    // ---- FFT: in place, radix 2, complex ------------------------------------------
    const plans = {};
    function plan(n) {
      if (plans[n]) return plans[n];
      const rev = new Uint32Array(n);
      let bits = 0;
      while ((1 << bits) < n) bits++;
      for (let i = 0; i < n; i++) {
        let r = 0;
        for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b);
        rev[i] = r;
      }
      const cos = new Float64Array(n / 2), sin = new Float64Array(n / 2);
      for (let i = 0; i < n / 2; i++) { cos[i] = Math.cos((2 * Math.PI * i) / n); sin[i] = -Math.sin((2 * Math.PI * i) / n); }
      return (plans[n] = { rev, cos, sin });
    }
    // inverse: the inverse transform without the 1/n.
    function fft(re, im, inverse) {
      const n = re.length;
      const p = plan(n);
      for (let i = 0; i < n; i++) {
        const j = p.rev[i];
        if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
      }
      const sg = inverse ? -1 : 1;
      for (let size = 2; size <= n; size <<= 1) {
        const half = size >> 1, step = n / size;
        for (let i = 0; i < n; i += size) {
          for (let k = 0; k < half; k++) {
            const wr = p.cos[k * step], wi = sg * p.sin[k * step];
            const a = i + k, b = a + half;
            const xr = re[b] * wr - im[b] * wi, xi = re[b] * wi + im[b] * wr;
            re[b] = re[a] - xr; im[b] = im[a] - xi;
            re[a] += xr; im[a] += xi;
          }
        }
      }
    }

    // ---- onsets ----------------------------------------------------------------------
    const BANDS = [['full', 30, 16000], ['low', 30, 150], ['mid', 150, 2000], ['high', 2000, 16000]];
    const HISTORY = 0.5; // seconds of flux the threshold looks at

    class Onsets {
      constructor(sr) {
        this.sr = sr;
        this.n = sr > 64000 ? 2048 : 1024;
        this.hop = this.n / 4;
        this.buf = new Float32Array(this.n);
        this.fill = 0;           // samples in buf
        this.pos = 0;            // sample index of buf[0]
        this.win = new Float32Array(this.n);
        for (let i = 0; i < this.n; i++) this.win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / this.n);
        this.re = new Float64Array(this.n);
        this.im = new Float64Array(this.n);
        this.prev = new Float64Array(this.n / 2);
        this.cur = new Float64Array(this.n / 2);
        this.first = true;
        const bin = sr / this.n;
        const H = Math.max(8, Math.round((HISTORY * sr) / this.hop));
        this.bands = BANDS.map(([id, lo, hi]) => {
          const a = Math.max(1, Math.ceil(lo / bin)), b = Math.min(this.n / 2 - 1, Math.floor(hi / bin)); // no bin in two bands
          return { id, a, b: Math.max(a, b), on: true, sens: 0.5, gap: 0.1, hist: new Float64Array(H), hn: 0, hi: 0, f1: 0, f2: 0, thr1: Infinity, last: -1e12 };
        });
        this.sorted = new Float64Array(H);
      }
      // p: { sens (0..1), gap (s), on }
      set(band, p) {
        const b = this.bands.find((x) => x.id === band);
        if (!b) return;
        if (p.sens != null) b.sens = Math.max(0, Math.min(1, p.sens));
        if (p.gap != null) b.gap = Math.max(0, p.gap);
        if (p.on != null) b.on = !!p.on;
      }
      // Mono samples whose first is sample number `at`. Returns the onsets found:
      // [{ band, at (sample number), strength (flux over threshold, 1 = at it) }].
      push(x, at) {
        const out = [];
        if (this.fill === 0) this.pos = at;
        for (let i = 0; i < x.length; i++) {
          this.buf[this.fill++] = x[i];
          if (this.fill === this.n) {
            this.frame(out);
            this.buf.copyWithin(0, this.hop);
            this.fill -= this.hop;
            this.pos += this.hop;
          }
        }
        return out;
      }
      frame(out) {
        const n = this.n, re = this.re, im = this.im;
        for (let i = 0; i < n; i++) { re[i] = this.buf[i] * this.win[i]; im[i] = 0; }
        fft(re, im, false);
        const cur = this.cur, prev = this.prev;
        // Linear magnitudes, scaled so a full-scale sine is about 1. (A log here
        // would make a kick's faint spill into the mid band count as much as the
        // snare's own rise; linear keeps the bands apart.)
        const k = 4 / n;
        for (let i = 0; i < n / 2; i++) cur[i] = k * Math.hypot(re[i], im[i]);
        const peakAt = this.pos - this.hop + (3 * n) / 4; // the frame before this one peaked
        for (const b of this.bands) {
          let f = 0;
          if (!this.first) {
            for (let i = b.a; i <= b.b; i++) { const d = cur[i] - prev[i]; if (d > 0) f += d; }
            f /= b.b - b.a + 1;
          }
          // b.f1 (the last window's flux) is an onset if it is a peak above its threshold.
          if (b.on && b.f1 > b.thr1 && b.f1 > b.f2 && b.f1 >= f && (peakAt - b.last) / this.sr >= b.gap) {
            b.last = peakAt;
            out.push({ band: b.id, at: peakAt, strength: b.f1 / b.thr1 });
          }
          // this window's threshold, from the flux before it
          const thr = this.threshold(b);
          b.hist[b.hi] = f;
          b.hi = (b.hi + 1) % b.hist.length;
          if (b.hn < b.hist.length) b.hn++;
          b.f2 = b.f1;
          b.f1 = f;
          b.thr1 = thr;
        }
        this.first = false;
        this.prev = cur;
        this.cur = prev;
      }
      threshold(b) {
        if (b.hn < 8) return Infinity; // just started: too little to compare with yet
        const s = this.sorted.subarray(0, b.hn);
        s.set(b.hist.subarray(0, b.hn));
        s.sort();
        const med = s[b.hn >> 1];
        let dev = 0;
        for (let i = 0; i < b.hn; i++) dev += Math.abs(s[i] - med);
        dev /= b.hn;
        const sens = b.sens;
        return 4 * med + (3 - 2.5 * sens) * dev + 0.0001 + 0.004 * (1 - sens) * (1 - sens);
      }
    }

    // ---- pitch: MPM ----------------------------------------------------------------------
    class Pitch {
      constructor(sr) {
        this.sr = sr;
        this.w = sr > 64000 ? 4096 : 2048;
        this.hop = this.w / 2;
        this.n = this.w * 2;
        this.buf = new Float32Array(this.w);
        this.fill = 0;
        this.pos = 0;
        this.re = new Float64Array(this.n);
        this.im = new Float64Array(this.n);
        this.nsdf = new Float64Array(this.w / 2 + 2);
        this.minLag = Math.max(2, Math.floor(sr / 2000));
        this.maxLag = this.w / 2;
      }
      // Returns [{ at (sample number of the window's middle), hz (0: none), clarity, rms }].
      push(x, at) {
        const out = [];
        if (this.fill === 0) this.pos = at;
        for (let i = 0; i < x.length; i++) {
          this.buf[this.fill++] = x[i];
          if (this.fill === this.w) {
            out.push(this.estimate());
            this.buf.copyWithin(0, this.hop);
            this.fill -= this.hop;
            this.pos += this.hop;
          }
        }
        return out;
      }
      estimate() {
        const w = this.w, re = this.re, im = this.im, x = this.buf;
        let e = 0;
        for (let i = 0; i < w; i++) { re[i] = x[i]; im[i] = 0; e += x[i] * x[i]; }
        for (let i = w; i < this.n; i++) { re[i] = 0; im[i] = 0; }
        const at = this.pos + w / 2;
        const rms = Math.sqrt(e / w);
        if (rms < 3e-4) return { at, hz: 0, clarity: 0, rms };
        fft(re, im, false);
        for (let i = 0; i < this.n; i++) { re[i] = re[i] * re[i] + im[i] * im[i]; im[i] = 0; }
        fft(re, im, true); // re[τ] * n is the autocorrelation r(τ)
        const nsdf = this.nsdf, max = this.maxLag;
        let m = 2 * e;
        for (let t = 0; t <= max + 1; t++) {
          if (t > 0) m -= x[t - 1] * x[t - 1] + x[w - t] * x[w - t];
          nsdf[t] = m > 1e-12 ? (2 * (re[t] / this.n)) / m : 0;
        }
        // key maxima: after n first goes below zero, the top of each positive run
        const peaks = [];
        let t = 1;
        while (t < max && nsdf[t] > 0) t++;
        let best = -1, bestV = 0;
        while (t < max) {
          while (t < max && nsdf[t] <= 0) t++;
          best = -1; bestV = -Infinity;
          while (t < max && nsdf[t] > 0) {
            if (nsdf[t] > bestV) { bestV = nsdf[t]; best = t; }
            t++;
          }
          if (best > 0 && best >= this.minLag) peaks.push(best);
        }
        if (!peaks.length) return { at, hz: 0, clarity: 0, rms };
        let top = 0;
        for (const p of peaks) top = Math.max(top, nsdf[p]);
        const pick = peaks.find((p) => nsdf[p] >= 0.9 * top);
        const a = nsdf[pick - 1], b = nsdf[pick], c = nsdf[pick + 1];
        const den = a - 2 * b + c;
        const shift = den !== 0 ? Math.max(-0.5, Math.min(0.5, (0.5 * (a - c)) / den)) : 0;
        const lag = pick + shift;
        const peak = b - 0.25 * (a - c) * shift;
        return { at, hz: this.sr / lag, clarity: Math.max(0, Math.min(1, peak)), rms };
      }
    }

    return { fft, Onsets, Pitch, BANDS: BANDS.map((b) => b[0]) };
  };
})();
