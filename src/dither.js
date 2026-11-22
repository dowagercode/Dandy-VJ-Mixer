// Dither patterns: the pool the Dither effect picks from.
//
// A pattern is a small tile that repeats over the picture and decides, pixel by
// pixel, whether a brightness rounds up or down. Three kinds, all stored the same
// way (one byte per pixel):
//
//   matrix  each pixel is a threshold: it lights once the brightness passes it.
//           Built-in ones are made here; a greyscale image is read as one
//           (Aseprite dithering matrices work as they are).
//   brush   a black-and-white tile (a pixel-art brush). Thresholds are worked out
//           from it so the drawn shape shows at its own coverage, thins out
//           towards black and fills in towards white.
//   strip   a black-and-white image several tiles wide (a dithering strip): tile 1
//           is used for the darkest step, the last tile for the brightest.
//
//   list() / get(name)              the pool
//   addPixels(name, w, h, rgba)     add or replace a pattern from image pixels
//   addFile(file)                   the same from an image file (PNG, BMP, GIF)
//   remove(name)                    drop a loaded pattern
(function () {
  const MV = (window.MV = window.MV || {});
  const LS = 'mv.patterns.v1';
  const MAX_SIDE = 256;       // loaded images larger than this are refused
  const MAX_BRUSH = 64 * 64;  // the brush sums compare every pixel with every other

  const pool = new Map();

  // Turn a score per pixel (lowest lights first) into threshold bytes. Pixels with
  // the same score light together, at the brightness where half of them are due.
  function thresholds(score) {
    const n = score.length;
    const order = Array.from(score.keys()).sort((a, b) => score[a] - score[b]);
    const out = new Uint8Array(n);
    let i = 0;
    while (i < n) {
      let j = i;
      while (j < n && score[order[j]] === score[order[i]]) j++;
      const byte = Math.max(1, Math.min(255, Math.round(((i + (j - i) / 2) / n) * 255)));
      for (let k = i; k < j; k++) out[order[k]] = byte;
      i = j;
    }
    return out;
  }

  function grid(w, h, fn) {
    const s = new Float64Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) s[y * w + x] = fn(x, y);
    return s;
  }

  // Ordered-dither index of a pixel in a 2^k square.
  function bayer(x, y, k) {
    let v = 0;
    for (let b = 0; b < k; b++) {
      const xb = (x >> b) & 1;
      const yb = (y >> b) & 1;
      v = (v << 2) | ((xb ^ yb) << 1) | yb;
    }
    return v;
  }

  // Small repeatable random numbers, so a render looks the same every time.
  function rng(seed) {
    return function () {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  // Blue noise: each next pixel goes where the picture so far is emptiest, so the
  // dots spread evenly with no visible grid.
  function blueNoise(size) {
    const n = size * size;
    const rand = rng(7);
    const energy = new Float64Array(n);
    for (let i = 0; i < n; i++) energy[i] = rand() * 1e-6;
    const R = 7;
    const kernel = [];
    for (let dy = -R; dy <= R; dy++) {
      for (let dx = -R; dx <= R; dx++) kernel.push(dx, dy, Math.exp(-(dx * dx + dy * dy) / (2 * 1.9 * 1.9)));
    }
    const score = new Float64Array(n);
    const placed = new Uint8Array(n);
    for (let r = 0; r < n; r++) {
      let best = -1;
      for (let i = 0; i < n; i++) if (!placed[i] && (best < 0 || energy[i] < energy[best])) best = i;
      placed[best] = 1;
      score[best] = r;
      const bx = best % size;
      const by = (best - bx) / size;
      for (let k = 0; k < kernel.length; k += 3) {
        const x = (bx + kernel[k] + size) % size;
        const y = (by + kernel[k + 1] + size) % size;
        energy[y * size + x] += kernel[k + 2];
      }
    }
    return score;
  }

  function put(p) {
    pool.set(p.name, p);
    return p;
  }

  function builtin(name, label, w, h, score) {
    put({ name, label, w, h, tiles: 1, kind: 'matrix', data: thresholds(score), user: false });
  }

  function makeBuiltins() {
    builtin('bayer2', 'Bayer 2×2', 2, 2, grid(2, 2, (x, y) => bayer(x, y, 1)));
    builtin('bayer4', 'Bayer 4×4', 4, 4, grid(4, 4, (x, y) => bayer(x, y, 2)));
    builtin('bayer8', 'Bayer 8×8', 8, 8, grid(8, 8, (x, y) => bayer(x, y, 3)));
    builtin('blue', 'Blue noise', 32, 32, blueNoise(32));
    const rand = rng(3);
    builtin('white', 'White noise', 64, 64, grid(64, 64, () => rand()));
    builtin('halftone', 'Halftone dots', 8, 8, grid(8, 8, (x, y) =>
      -Math.round(1000 * (Math.cos((2 * Math.PI * (x + 0.5)) / 8) + Math.cos((2 * Math.PI * (y + 0.5)) / 8)))));
    // Lines thicken from their centre; the Bayer term fills each new row in gradually.
    const line = (d, x, y) => Math.min(d, 7 - d) * 64 + bayer(x, y, 3);
    builtin('linesH', 'Lines, horizontal', 8, 8, grid(8, 8, (x, y) => line(y, x, y)));
    builtin('linesV', 'Lines, vertical', 8, 8, grid(8, 8, (x, y) => line(x, x, y)));
    builtin('linesD', 'Lines, diagonal', 8, 8, grid(8, 8, (x, y) => line((x + y) % 8, x, y)));
  }

  // Thresholds for a black-and-white brush tile. A pixel's score is its distance
  // to the nearest pixel of the other colour (the tile wraps round): deep inside
  // the white shape lights first, deep inside the black lights last.
  function brushThresholds(w, h, white) {
    const n = w * h;
    const score = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const x = i % w;
      const y = (i - x) / w;
      let best = Infinity;
      for (let j = 0; j < n; j++) {
        if (white[j] === white[i]) continue;
        let dx = Math.abs((j % w) - x);
        let dy = Math.abs(Math.floor(j / w) - y);
        if (dx > w / 2) dx = w - dx;
        if (dy > h / 2) dy = h - dy;
        const d = dx * dx + dy * dy;
        if (d < best) best = d;
      }
      const dist = Math.sqrt(best);
      score[i] = (white[i] ? -dist : dist) + (bayer(x & 7, y & 7, 3) / 64) * 0.1;
    }
    return thresholds(score);
  }

  function describe(p) {
    const size = p.w + '×' + p.h;
    if (p.kind === 'strip') return p.tiles + '-step strip, ' + size + ' tiles';
    if (p.kind === 'brush') return size + ' brush tile';
    return size + ' threshold matrix';
  }

  function save() {
    const out = [];
    for (const p of pool.values()) {
      if (!p.user) continue;
      let bin = '';
      for (let i = 0; i < p.data.length; i++) bin += String.fromCharCode(p.data[i]);
      out.push({ name: p.name, w: p.w, h: p.h, tiles: p.tiles, kind: p.kind, data: btoa(bin) });
    }
    try { localStorage.setItem(LS, JSON.stringify(out)); } catch (e) { /* private window or full */ }
  }

  function restore() {
    let saved = [];
    try { saved = JSON.parse(localStorage.getItem(LS)) || []; } catch (e) { /* start fresh */ }
    for (const s of saved) {
      try {
        const bin = atob(s.data);
        if (bin.length !== s.w * s.h * s.tiles) continue;
        const data = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) data[i] = bin.charCodeAt(i);
        put({ name: s.name, label: s.name, w: s.w, h: s.h, tiles: s.tiles, kind: s.kind, data, user: true });
      } catch (e) { /* skip a damaged entry */ }
    }
  }

  function addPixels(name, w, h, rgba) {
    if (!(w >= 1 && h >= 1) || w > MAX_SIDE * 16 || h > MAX_SIDE) throw new Error('That image is too large for a dither pattern.');
    const n = w * h;
    const lum = new Uint8Array(n);
    const seen = new Set();
    let max = 0;
    for (let i = 0; i < n; i++) {
      const a = rgba[i * 4 + 3] / 255;
      const v = Math.round((0.2126 * rgba[i * 4] + 0.7152 * rgba[i * 4 + 1] + 0.0722 * rgba[i * 4 + 2]) * a);
      lum[i] = v;
      seen.add(v);
      if (v > max) max = v;
    }
    const twoTone = seen.size === 2;
    const tiles = twoTone && w % h === 0 && w / h >= 2 ? w / h : 1;
    if (tiles === 1 && w > MAX_SIDE) throw new Error('That image is too large for a dither pattern.');

    let data;
    let kind;
    if (tiles > 1) {
      kind = 'strip';
      data = new Uint8Array(n);
      for (let i = 0; i < n; i++) data[i] = lum[i] === max ? 255 : 0;
    } else if (twoTone && n <= MAX_BRUSH) {
      kind = 'brush';
      const white = new Uint8Array(n);
      for (let i = 0; i < n; i++) white[i] = lum[i] === max ? 1 : 0;
      data = brushThresholds(w, h, white);
    } else {
      // The values are the thresholds, scaled so the highest one still lights
      // just before full brightness.
      kind = 'matrix';
      data = new Uint8Array(n);
      for (let i = 0; i < n; i++) data[i] = Math.max(1, Math.min(255, Math.round(((lum[i] + 0.5) / (max + 1)) * 255)));
    }
    const p = put({ name, label: name, w: tiles > 1 ? h : w, h, tiles, kind, data, user: true });
    save();
    return p;
  }

  async function addFile(file) {
    const bmp = await createImageBitmap(file);
    const c = document.createElement('canvas');
    c.width = bmp.width;
    c.height = bmp.height;
    const g = c.getContext('2d', { willReadFrequently: true });
    g.drawImage(bmp, 0, 0);
    const name = file.name.replace(/\.[^.]+$/, '');
    return addPixels(name, c.width, c.height, g.getImageData(0, 0, c.width, c.height).data);
  }

  makeBuiltins();
  restore();

  MV.dither = {
    fallback: 'bayer4',
    list: () => Array.from(pool.values()),
    get: (name) => pool.get(name) || null,
    describe,
    addPixels,
    addFile,
    remove(name) {
      const p = pool.get(name);
      if (!p || !p.user) return false;
      pool.delete(name);
      save();
      return true;
    },
  };
})();
