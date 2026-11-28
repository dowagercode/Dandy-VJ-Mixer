// Random layouts (README, "Random layouts"): 🎲 in the Clips pane's head picks a
// random 1..N of the playable pads (videos and generators), hides the rest, gives
// each picked pad a random looping region, and lays the picked objects out on the
// picture in a random style. Everything is drawn from a seeded generator, so a
// layout is a pure function of (seed, the pads available, the options, the format):
// typing a seed back in (click the #seed) makes the same layout again.
//
//   plan(input)   the pure part: which pads, their regions and modes, the tile each
//                 one fills (a box on the picture, 0..1 each way, y down), its
//                 depth and turn, frames and blends. No reads of the page.
//   apply(plan)   does it: through P.set / P.setOpt (an armed arrangement records it
//                 like any hand move; a macro-locked slider is left alone, P.set
//                 skips it), from the sliders' own values (P.base), so modulation
//                 never bakes in.
//
// Each object is fitted inside its tile: its quad (frame included) projected
// through the camera it is seen through (the default one for 2D layers, the
// camera's own values for 3D ones, as Fit arrangement works in scene.js), scaled
// about its centre until its screen box just fits the tile, and moved so the boxes
// share a centre. Clip shapes are not known for sure until an object has drawn (a
// frame adds a border), so the fit is done again once every picked object has
// drawn (tick(), after each picture): the second fit only corrects the first.
//
// Styles: grid, mosaic (a guillotine split of the picture), scatter (mild overlap),
// cascade, ring, centre + satellites, layer stack (all large, overlapping, blends
// from a tasteful few) and 3D spread (3D layers at varied depths; only with Allow 3D).
// Options (opts, saved): layout.n (up to N clips), layout.style, layout.pp (allow
// ping-pong), layout.d3 (allow 3D), layout.frames, layout.blends, layout.rot.
// Undo layout puts back the last layouts' transforms, visibility, regions, modes,
// blends, frames and 3D switches (up to UNDO_MAX).
(function () {
  const MV = window.MV;
  const P = MV.params;
  const S = MV.space;

  const STYLES = [
    ['any', 'Any'], ['grid', 'Grid'], ['mosaic', 'Mosaic'], ['scatter', 'Scatter'], ['cascade', 'Cascade'],
    ['ring', 'Ring'], ['centre', 'Centre + satellites'], ['stack', 'Layer stack'], ['d3', '3D spread'],
  ];
  // Blends a random layout may pick: ones that look good over video.
  const TASTEFUL = ['Screen', 'Add', 'Lighten', 'Multiply', 'Overlay', 'Soft Light', 'Difference'];
  const BEATS = [0.5, 1, 2, 4, 8, 16, 32];
  const MIN_LEN = 0.25; // s
  const UNDO_MAX = 10;
  const SETTLE_FRAMES = 90; // give up waiting for every object to draw after this many pictures
  const XF = ['x', 'y', 'z', 'rx', 'ry', 'rz', 'scale'];

  // ---- the seeded generator ---------------------------------------------------

  function rng(seed) {
    let a = seed >>> 0 || 1;
    return function () {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  const newSeed = () => 1 + Math.floor(Math.random() * 99999);

  // ---- layouts: boxes [x0, y0, x1, y1] on a picture W wide, 1 high (y down) ---

  const lerp = (a, b, t) => a + (b - a) * t;
  const box = (cx, cy, w, h) => [cx - w / 2, cy - h / 2, cx + w / 2, cy + h / 2];
  // A box of shape ar (w / h) at most w × h.
  const shaped = (w, h, ar) => (w / h > ar ? [h * ar, h] : [w, w / ar]);
  // Keep a box inside the picture (less margin m), shrinking it if it has to.
  function inside(b, W, m) {
    let w = Math.min(b[2] - b[0], W - 2 * m), h = Math.min(b[3] - b[1], 1 - 2 * m);
    const cx = Math.min(Math.max((b[0] + b[2]) / 2, m + w / 2), W - m - w / 2);
    const cy = Math.min(Math.max((b[1] + b[3]) / 2, m + h / 2), 1 - m - h / 2);
    return box(cx, cy, w, h);
  }
  const inset = (b, d) => [b[0] + d, b[1] + d, b[2] - d, b[3] - d];
  function shuffle(r, a) {
    for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
    return a;
  }

  const LAYOUTS = {
    grid(r, n, W, ar) {
      const m = lerp(0.01, 0.05, r()), g = lerp(0.005, 0.04, r());
      // The column count that covers most of the picture with clips this shape.
      const opts = [];
      for (let c = 1; c <= n; c++) {
        const rows = Math.ceil(n / c);
        const cw = (W - 2 * m - (c - 1) * g) / c, ch = (1 - 2 * m - (rows - 1) * g) / rows;
        const [w, h] = shaped(cw, ch, ar);
        opts.push({ c, rows, cw, ch, cover: n * w * h });
      }
      const top = Math.max(...opts.map((o) => o.cover));
      const good = opts.filter((o) => o.cover >= 0.85 * top);
      const o = good[Math.floor(r() * good.length)];
      const out = [];
      for (let i = 0; i < n; i++) {
        const row = Math.floor(i / o.c), col = i % o.c;
        const inRow = row === o.rows - 1 ? n - row * o.c : o.c; // the last row centred
        const x0 = (W - inRow * o.cw - (inRow - 1) * g) / 2 + col * (o.cw + g);
        const y0 = (1 - o.rows * o.ch - (o.rows - 1) * g) / 2 + row * (o.ch + g);
        out.push([x0, y0, x0 + o.cw, y0 + o.ch]);
      }
      return out;
    },
    mosaic(r, n, W, ar) {
      const m = lerp(0.01, 0.04, r()), g = lerp(0.005, 0.03, r());
      const rects = [[m, m, W - m, 1 - m]];
      while (rects.length < n) {
        // Split one, the bigger the likelier, across its longer side (for the clips' shape).
        const area = rects.map((b) => Math.pow((b[2] - b[0]) * (b[3] - b[1]), 2));
        let t = r() * area.reduce((a, x) => a + x, 0), k = 0;
        while (k < rects.length - 1 && (t -= area[k]) > 0) k++;
        const b = rects[k], w = b[2] - b[0], h = b[3] - b[1];
        const f = lerp(0.35, 0.65, r());
        const parts = w / h > ar ? [[b[0], b[1], b[0] + w * f, b[3]], [b[0] + w * f, b[1], b[2], b[3]]]
          : [[b[0], b[1], b[2], b[1] + h * f], [b[0], b[1] + h * f, b[2], b[3]]];
        rects.splice(k, 1, ...parts);
      }
      return shuffle(r, rects.map((b) => inset(b, g / 2)));
    },
    scatter(r, n, W, ar) {
      const m = 0.02, out = [];
      for (let i = 0; i < n; i++) {
        const s = Math.sqrt((W / n) * lerp(0.45, 0.75, r()));
        let [w, h] = [s * Math.sqrt(ar), s / Math.sqrt(ar)];
        const k = Math.min(1, (W - 2 * m) * 0.85 / w, (1 - 2 * m) * 0.85 / h);
        w *= k; h *= k;
        let best = null;
        for (let t = 0; t < 40; t++) {
          const cx = lerp(m + w / 2, W - m - w / 2, r()), cy = lerp(m + h / 2, 1 - m - h / 2, r());
          const b = box(cx, cy, w, h);
          let ov = 0;
          for (const o of out) ov += Math.max(0, Math.min(b[2], o[2]) - Math.max(b[0], o[0])) * Math.max(0, Math.min(b[3], o[3]) - Math.max(b[1], o[1]));
          if (!best || ov < best.ov) best = { b, ov };
        }
        out.push(best.b);
      }
      return out;
    },
    cascade(r, n, W, ar) {
      const m = 0.03;
      const k = n === 1 ? 0.8 : lerp(0.45, 0.62, r());
      const [w, h] = shaped((W - 2 * m) * k, (1 - 2 * m) * k, ar);
      const flip = r() < 0.5;
      const out = [];
      for (let i = 0; i < n; i++) {
        const t = n === 1 ? 0.5 : i / (n - 1);
        const x0 = lerp(m, W - m - w, flip ? 1 - t : t), y0 = lerp(m, 1 - m - h, t);
        out.push([x0, y0, x0 + w, y0 + h]);
      }
      return out;
    },
    ring(r, n, W, ar) {
      const m = 0.03;
      if (n === 1) { const [w, h] = shaped(W * 0.6, 0.6, ar); return [box(W / 2, 0.5, w, h)]; }
      const s = Math.min(W, 1) * Math.min(0.42, Math.max(0.16, 2.4 / (n + 2)));
      const [w, h] = shaped(s * Math.max(1, ar), s * Math.max(1, 1 / ar), ar);
      const rx = W / 2 - m - w / 2, ry = 0.5 - m - h / 2;
      const a0 = r() * Math.PI * 2;
      const out = [];
      for (let i = 0; i < n; i++) {
        const a = a0 + (i * 2 * Math.PI) / n;
        out.push(box(W / 2 + rx * Math.cos(a), 0.5 + ry * Math.sin(a), w, h));
      }
      return out;
    },
    centre(r, n, W, ar) {
      const m = 0.02;
      const k = n === 1 ? 0.75 : lerp(0.46, 0.56, r());
      const [cw, ch] = shaped(W * k, k, ar);
      const out = [box(W / 2, 0.5, cw, ch)];
      if (n === 1) return out;
      const s = Math.min(W, 1) * Math.min(0.26, Math.max(0.12, 1.6 / (n + 3)));
      const [w, h] = shaped(s * Math.max(1, ar), s * Math.max(1, 1 / ar), ar);
      const rx = W / 2 - m - w / 2, ry = 0.5 - m - h / 2;
      const a0 = r() * Math.PI * 2;
      for (let i = 1; i < n; i++) {
        const a = a0 + ((i - 1) * 2 * Math.PI) / (n - 1);
        out.push(box(W / 2 + rx * Math.cos(a), 0.5 + ry * Math.sin(a), w, h));
      }
      return out;
    },
    stack(r, n, W, ar) {
      const m = 0.01, out = [];
      for (let i = 0; i < n; i++) {
        const k = lerp(0.7, 1, r());
        const [w, h] = shaped((W - 2 * m) * k, (1 - 2 * m) * k, ar);
        out.push(box(lerp(m + w / 2, W - m - w / 2, r()), lerp(m + h / 2, 1 - m - h / 2, r()), w, h));
      }
      return out;
    },
  };

  // ---- the plan (pure) ----------------------------------------------------------
  //
  // input: { seed, items: [{ pad, obj, gen, dur, ar, order }] (the playable pads,
  //   ar their clips' shape, order their place in the layer stack, 0 at the
  //   bottom), aspect (the picture's w / h), bpm, opts: { n, style, pp, d3, frames,
  //   blends, rot }, cap, blends (the blend names), frameStyles (how many) }
  // Returns { seed, style, picks: [{ pad, obj, tile: [x0, y0, x1, y1] (0..1 of
  //   the picture, y down), d3, depth, rx, ry, rz, region: { in, out } | null,
  //   mode, blend?, frame?: { on, style } }] }.
  function plan(input) {
    const r = rng(input.seed);
    const o = input.opts;
    const items = input.items.slice().sort((a, b) => a.pad - b.pad);
    const max = Math.max(0, Math.min(o.n | 0, input.cap, items.length));
    if (!max) return { seed: input.seed, style: null, picks: [] };
    const k = 1 + Math.floor(r() * max);
    const pool = items.slice();
    const chosen = [];
    for (let i = 0; i < k; i++) chosen.push(pool.splice(Math.floor(r() * pool.length), 1)[0]);
    const styles = STYLES.map((s) => s[0]).filter((s) => s !== 'any' && (s !== 'd3' || o.d3));
    let style = styles.includes(o.style) ? o.style : styles[Math.floor(r() * styles.length)];
    const W = input.aspect;
    // The picked clips' typical shape (a geometric mean).
    const ar = Math.exp(chosen.reduce((a, c) => a + Math.log(c.ar > 0 ? c.ar : 16 / 9), 0) / k);
    const d3 = style === 'd3';
    const base = d3 ? (r() < 0.5 ? 'scatter' : 'grid') : style;
    const tiles = LAYOUTS[base](r, k, W, ar).map((b) => inside(inset(b, 0.004), W, 0.004));
    const beat = input.bpm > 0 && isFinite(input.bpm) ? 60 / input.bpm : 0.5;
    const blendIx = (name) => Math.max(0, input.blends.indexOf(name));
    const bottom = chosen.reduce((a, c) => (c.order < a.order ? c : a), chosen[0]);
    const picks = chosen.map((c, i) => {
      const t = tiles[i];
      const p = { pad: c.pad, obj: c.obj, tile: [t[0] / W, t[1], t[2] / W, t[3]], d3, depth: S.DIST, rx: 0, ry: 0, rz: 0, region: null, mode: 'loop' };
      if (d3) { p.depth = S.DIST * lerp(0.9, 3.2, r()); p.ry = lerp(-25, 25, r()); p.rx = lerp(-12, 12, r()); }
      if (o.rot) p.rz = Math.round(lerp(-8, 8, r()) * 10) / 10;
      // A loop of a whole number of beats (or bars) that fits the clip.
      if (c.dur > 0) {
        const lens = BEATS.map((b) => b * beat).filter((L) => L >= MIN_LEN && L <= c.dur - 0.05);
        if (lens.length) {
          const L = lens[Math.floor(r() * lens.length)];
          const a = Math.round(r() * (c.dur - 0.05 - L) * 1000) / 1000;
          p.region = { in: a, out: Math.round((a + L) * 1000) / 1000 };
        } else p.region = { in: 0, out: null };
      }
      if (o.pp && !c.gen && r() < 0.35) p.mode = 'pingpong';
      if (style === 'stack' || o.blends) p.blend = c === bottom && style === 'stack' ? 0 : blendIx(TASTEFUL[Math.floor(r() * TASTEFUL.length)]);
      if (o.frames) p.frame = { on: r() < 0.6, style: Math.floor(r() * input.frameStyles) };
      return p;
    });
    return { seed: input.seed, style, picks };
  }

  // ---- what the page has --------------------------------------------------------

  const canvas = () => document.getElementById('out');
  const aspect = () => { const c = canvas(); return c && c.height ? c.width / c.height : 16 / 9; };
  function opts() {
    const n = P.opt('layout.n', 4);
    return {
      n: Number.isInteger(n) && n >= 1 ? n : 4,
      style: STYLES.some((s) => s[0] === P.opt('layout.style', 'any')) ? P.opt('layout.style', 'any') : 'any',
      pp: !!P.opt('layout.pp', false), d3: !!P.opt('layout.d3', false), frames: !!P.opt('layout.frames', false),
      blends: !!P.opt('layout.blends', false), rot: !!P.opt('layout.rot', false),
    };
  }
  // The clip's shape: as drawn (frame left out), else the video's, else 16:9.
  function shapeOf(id) {
    const e = MV.mixer && MV.mixer.fx ? MV.mixer.fx.extent(id) : null;
    if (e && e.aspect > 0) return e.aspect;
    const o = MV.clips.object(id);
    const v = o && o.video;
    return v && v.videoWidth && v.videoHeight ? v.videoWidth / v.videoHeight : 16 / 9;
  }
  // The pads a layout can use: playable, their object not inside a group.
  function items() {
    const order = MV.layers.order();
    const out = [];
    MV.clips.pads.forEach((_, i) => {
      const p = MV.clips.padInfo(i);
      if (!p || !p.obj || !P.specs[p.obj + '.x'] || MV.layers.parentOf(p.obj)) return;
      out.push({ pad: i, obj: p.obj, gen: p.gen, dur: p.dur, ar: Math.round(shapeOf(p.obj) * 1e4) / 1e4, order: Math.max(0, order.indexOf(p.obj)) });
    });
    return out;
  }
  const maxN = () => Math.max(1, Math.min(MV.clips.cap, items().length || 1));

  // ---- fitting an object in its tile --------------------------------------------

  const FLAT = { x: 0, y: 0, z: S.DIST, yaw: 0, pitch: 0, roll: 0, fov: S.FOV };
  const camB = () => S.camera({ x: P.base['cam.x'], y: P.base['cam.y'], z: P.base['cam.z'], yaw: P.base['cam.yaw'], pitch: P.base['cam.pitch'], roll: P.base['cam.roll'], fov: P.base['cam.fov'] }, aspect());
  const lim = (id, x) => { const sp = P.specs[id]; return sp ? P.clamp(x, sp.min, sp.max) : x; };

  // The picture box (-1..1, up positive) round an object's projected quad: [x0, y0, x1, y1].
  function projBox(cam, o, hw, hh) {
    const a = S.axes(o);
    let b = null;
    for (const [sx, sy] of [[-1, 1], [1, 1], [1, -1], [-1, -1]]) {
      const q = S.project(cam, S.add([o.x, o.y, o.z], S.add(S.scl(a.x, sx * hw * o.scale), S.scl(a.y, sy * hh * o.scale))));
      if (!q) return null;
      if (!b) b = [q[0], q[1], q[0], q[1]];
      else { b[0] = Math.min(b[0], q[0]); b[1] = Math.min(b[1], q[1]); b[2] = Math.max(b[2], q[0]); b[3] = Math.max(b[3], q[1]); }
    }
    return b;
  }

  // Where an object goes so its quad (hw × hh at scale 1) fills tile t as far as it
  // fits: { x, y, z, rx, ry, rz, scale }, clamped to the sliders' ranges.
  function placement(p, hw, hh) {
    const cam = p.d3 ? camB() : S.camera(FLAT, aspect());
    const d = p.d3 ? p.depth : S.DIST;
    // The tile on the picture, -1..1 up positive.
    const T = [p.tile[0] * 2 - 1, 1 - p.tile[3] * 2, p.tile[2] * 2 - 1, 1 - p.tile[1] * 2];
    const at = (nx, ny) => S.add(cam.pos, S.add(S.scl(cam.fwd, d), S.add(S.scl(cam.right, nx * d * cam.tan * cam.aspect), S.scl(cam.up, ny * d * cam.tan))));
    const c = at((T[0] + T[2]) / 2, (T[1] + T[3]) / 2);
    const id = p.obj;
    const yaw = p.d3 ? P.base['cam.yaw'] : 0, pitch = p.d3 ? P.base['cam.pitch'] : 0, roll = p.d3 ? P.base['cam.roll'] : 0;
    const o = { x: c[0], y: c[1], z: p.d3 ? c[2] : 0, rx: lim(id + '.rx', pitch + p.rx), ry: lim(id + '.ry', yaw + p.ry), rz: lim(id + '.rz', roll + p.rz), scale: 1 };
    o.scale = lim(id + '.scale', ((T[3] - T[1]) / 2) * d * cam.tan / hh);
    for (let pass = 0; pass < 8; pass++) {
      const b = projBox(cam, o, hw, hh);
      if (!b) break;
      const k = Math.min((T[2] - T[0]) / Math.max(1e-6, b[2] - b[0]), (T[3] - T[1]) / Math.max(1e-6, b[3] - b[1]));
      const dx = (T[0] + T[2]) / 2 - (b[0] + b[2]) / 2, dy = (T[1] + T[3]) / 2 - (b[1] + b[3]) / 2;
      if (Math.abs(k - 1) < 1e-5 && Math.abs(dx) < 1e-5 && Math.abs(dy) < 1e-5) break;
      o.scale = lim(id + '.scale', o.scale * k);
      const dd = S.dot(S.sub([o.x, o.y, o.z], cam.pos), cam.fwd);
      const m = S.add(S.scl(cam.right, dx * dd * cam.tan * cam.aspect), S.scl(cam.up, dy * dd * cam.tan));
      o.x += m[0]; o.y += m[1]; if (p.d3) o.z += m[2];
    }
    // Rounded down to the sliders' precision, a touch inside the tile.
    o.scale = Math.floor(o.scale * 0.999 * 1e4) / 1e4;
    for (const kk of ['x', 'y', 'z']) o[kk] = lim(id + '.' + kk, Math.round(o[kk] * 1e4) / 1e4);
    return o;
  }

  function setv(id, x) {
    if (!P.specs[id] || P.base[id] === x) return;
    P.set(id, x);
    if (MV.midi) MV.midi.touched(id);
  }

  function place(p, real) {
    const e = real ? MV.mixer.fx.extent(p.obj) : null;
    const ar = shapeOf(p.obj);
    const o = placement(p, e ? e.hw : ar, e ? e.hh : 1);
    for (const k of XF) if (k !== 'z' || p.d3) setv(p.obj + '.' + k, o[k]);
    if (!p.d3) { setv(p.obj + '.rx', 0); setv(p.obj + '.ry', 0); }
  }

  // ---- doing it -----------------------------------------------------------------

  const undo = [];
  let last = null;     // the last plan applied
  let settling = null; // { plan, frames } until every picked object has drawn
  let seedNow = null;
  const ui = {};

  const FRAME_K = ['frame.on', 'frame.style'];
  function snapshot() {
    const objs = {};
    for (const id of MV.clips.objectIds()) {
      if (!P.specs[id + '.x']) continue;
      const base = {};
      for (const k of XF.concat(FRAME_K)) if (P.specs[id + '.' + k]) base[k] = P.base[id + '.' + k];
      const o = MV.clips.object(id);
      objs[id] = { base, blend: P.opt(id + '.blend', 0), d3: MV.layers.is3d(id), shown: !!(o && o.shown) };
    }
    const pads = {};
    MV.clips.pads.forEach((_, i) => { const p = MV.clips.padInfo(i); if (p) pads[i] = { in: p.in, out: p.out, mode: p.mode }; });
    return { objs, pads };
  }

  function say(text) { if (MV.clips.say) MV.clips.say(text); }

  function apply(pl) {
    settling = null;
    if (!pl.picks.length) { say('No clips to lay out.'); return false; }
    undo.push(snapshot());
    if (undo.length > UNDO_MAX) undo.shift();
    const picked = new Set(pl.picks.map((p) => p.obj));
    for (const id of MV.clips.shownIds()) if (!picked.has(id)) MV.clips.hide(id);
    for (const p of pl.picks) {
      if (p.region) MV.clips.setRegion(p.pad, p.region.in, p.region.out, p.mode);
      else MV.clips.setRegion(p.pad, MV.clips.padInfo(p.pad).in, MV.clips.padInfo(p.pad).out, p.mode);
      if (MV.layers.is3d(p.obj) !== p.d3) MV.layers.set3d(p.obj, p.d3);
      if (p.blend != null && P.opt(p.obj + '.blend', 0) !== p.blend) P.setOpt(p.obj + '.blend', p.blend);
      if (p.frame) { setv(p.obj + '.frame.on', p.frame.on ? 1 : 0); if (p.frame.on) setv(p.obj + '.frame.style', p.frame.style); }
    }
    for (const p of pl.picks) MV.clips.show(p.obj);
    for (const p of pl.picks) place(p, false);
    last = pl;
    settling = { plan: pl, frames: 0 };
    const name = STYLES.find((s) => s[0] === pl.style)[1];
    say('Layout #' + pl.seed + ': ' + pl.picks.length + (pl.picks.length === 1 ? ' clip, ' : ' clips, ') + name.toLowerCase() + '.');
    paint();
    return true;
  }

  // After each picture: once every picked object has drawn, fit again with its
  // real shape (its frame included).
  function tick() {
    if (!settling) return;
    const s = settling;
    s.frames++;
    const fx = MV.mixer.fx;
    const ready = s.plan.picks.every((p) => fx.extent(p.obj));
    if (!ready && s.frames < SETTLE_FRAMES) return;
    settling = null;
    for (const p of s.plan.picks) if (fx.extent(p.obj)) place(p, true);
  }

  function randomize(seed) {
    const sd = Number.isInteger(seed) && seed > 0 ? seed : newSeed();
    seedNow = sd;
    P.applyOpt('layout.seed', sd);
    const pl = plan(inputFor(sd));
    return apply(pl) ? pl : null;
  }
  function inputFor(seed) {
    return { seed, items: items(), aspect: aspect(), bpm: MV.tempo.bpm, opts: opts(), cap: MV.clips.cap, blends: MV.clips.blends, frameStyles: MV.clips.frameStyles.length };
  }

  function undoLayout() {
    const s = undo.pop();
    settling = null;
    if (!s) { paint(); return false; }
    for (const i in s.pads) {
      const p = MV.clips.padInfo(+i), w = s.pads[i];
      if (p && (p.in !== w.in || p.out !== w.out || p.mode !== w.mode)) MV.clips.setRegion(+i, w.in, w.out, w.mode);
    }
    for (const id in s.objs) {
      if (!P.specs[id + '.x']) continue;
      const w = s.objs[id];
      if (MV.layers.is3d(id) !== w.d3) MV.layers.set3d(id, w.d3);
      if (P.opt(id + '.blend', 0) !== w.blend) P.setOpt(id + '.blend', w.blend);
      for (const k in w.base) setv(id + '.' + k, w.base[k]);
      const o = MV.clips.object(id);
      if (o && !!o.shown !== w.shown) { if (w.shown) MV.clips.show(id); else MV.clips.hide(id); }
    }
    say('Layout undone.');
    paint();
    return true;
  }

  // ---- the controls -------------------------------------------------------------

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function paint() {
    if (!ui.box) return;
    const sd = seedNow != null ? seedNow : P.opt('layout.seed', null);
    ui.seed.textContent = sd ? '#' + sd : '#—';
    ui.undo.disabled = !undo.length;
    // Only while the menu is open: counting the pads reads the layer order, which
    // must not be touched while the page is still starting (groups come back later).
    if (ui.pop.hidden) return;
    const mx = maxN();
    ui.n.max = String(mx);
    ui.n.value = String(Math.min(opts().n, mx));
  }

  function check(label, key, tip) {
    const l = el('label', 'rndchk');
    const c = el('input');
    c.type = 'checkbox';
    c.checked = !!P.opt(key, false);
    c.addEventListener('change', () => P.applyOpt(key, c.checked));
    l.title = tip;
    l.append(c, document.createTextNode(' ' + label));
    return l;
  }

  function build(host) {
    const box = (ui.box = el('span', 'rnd'));
    const go = el('button', 'btn sm rndgo', '🎲');
    go.id = 'layoutRandom';
    go.dataset.map = 'layout.random';
    go.title = 'Random layout: shows a random 1 to N of the pads, each looping a random region, laid out on the picture in a random style (the ▾ menu: style, N and options)';
    go.setAttribute('aria-label', 'Random layout');
    go.addEventListener('click', () => P.target('layout.random').fire());
    const seed = (ui.seed = el('button', 'btn sm rndseed'));
    seed.title = 'The last layout\'s seed: click to type one and make that layout again';
    const field = (ui.field = el('input', 'rndfield'));
    field.type = 'text';
    field.inputMode = 'numeric';
    field.hidden = true;
    field.setAttribute('aria-label', 'Layout seed');
    seed.addEventListener('click', () => { seed.hidden = true; field.hidden = false; field.value = String(seedNow || P.opt('layout.seed', '') || ''); field.focus(); field.select(); });
    const done = (run) => {
      if (field.hidden) return;
      field.hidden = true;
      seed.hidden = false;
      const v = parseInt(String(field.value).replace(/[^\d]/g, ''), 10);
      if (run && v > 0) randomize(v);
    };
    field.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Enter') done(true); if (e.key === 'Escape') done(false); });
    field.addEventListener('blur', () => done(false));
    const more = el('button', 'btn sm rndmore', '▾');
    more.title = 'Random layout options: style, how many clips, ping-pong, 3D, frames, blends, rotation';
    more.setAttribute('aria-label', 'Random layout options');
    more.setAttribute('aria-expanded', 'false');
    const pop = (ui.pop = el('div', 'rndpop'));
    pop.hidden = true;
    const r1 = el('div', 'rndrow');
    const sl = el('label', '', 'Style');
    const st = (ui.style = el('select'));
    st.id = 'layoutStyle';
    sl.htmlFor = st.id;
    for (const [id, name] of STYLES) st.add(new Option(name, id));
    st.value = opts().style;
    st.addEventListener('change', () => P.applyOpt('layout.style', st.value));
    r1.append(sl, st);
    const r2 = el('div', 'rndrow');
    const nl = el('label', '', 'Up to');
    const n = (ui.n = el('input'));
    n.type = 'number';
    n.id = 'layoutN';
    n.min = '1';
    n.step = '1';
    nl.htmlFor = n.id;
    n.title = 'At most this many clips (1 to the render cap of ' + MV.clips.cap + ', and no more than the pads with clips)';
    n.addEventListener('change', () => { const v = P.clamp(Math.round(Number(n.value) || 1), 1, maxN()); P.applyOpt('layout.n', v); paint(); });
    r2.append(nl, n, el('span', 'hint', 'clips'));
    const r3 = el('div', 'rndrow rndchecks');
    r3.append(check('Allow ping-pong', 'layout.pp', 'Some videos may loop ping-pong (never generators)'),
      check('Allow 3D', 'layout.d3', '3D spread: layers in 3D at varied depths'),
      check('Frames', 'layout.frames', 'Random frames: on or off, a random style'),
      check('Blends', 'layout.blends', 'Random blend modes, from a tasteful few'),
      check('Tilt', 'layout.rot', 'A slight random turn, up to 8°'));
    const r4 = el('div', 'rndrow');
    const un = (ui.undo = el('button', 'btn sm', 'Undo layout'));
    un.id = 'layoutUndo';
    un.title = 'Put back what the last random layout changed (up to ' + UNDO_MAX + ' layouts)';
    un.addEventListener('click', () => P.target('layout.undo').fire());
    r4.append(un, P.learnDot('layout.undo', 'undo random layout'));
    pop.append(r1, r2, r3, r4);
    more.addEventListener('click', (e) => {
      e.stopPropagation();
      pop.hidden = !pop.hidden;
      more.setAttribute('aria-expanded', String(!pop.hidden));
      if (!pop.hidden) paint();
    });
    document.addEventListener('pointerdown', (e) => { if (!pop.hidden && !box.contains(e.target)) { pop.hidden = true; more.setAttribute('aria-expanded', 'false'); } });
    box.append(go, P.learnDot('layout.random', 'random layout'), seed, field, more, pop);
    host.append(box);
    paint();
  }

  P.button('layout.random', () => randomize());
  P.button('layout.undo', () => undoLayout());

  MV.randomize = {
    STYLES: STYLES.map((s) => s[0]),
    TASTEFUL,
    rng,
    plan,
    apply,
    randomize,
    undo: undoLayout,
    tick,
    paint,
    // For tests: what a seed would make now, without doing it.
    planFor: (seed) => plan(inputFor(seed)),
    items,
    get last() { return last; },
    get settled() { return !settling; },
    get undoDepth() { return undo.length; },
    init(opts2) { if (opts2 && opts2.box) build(opts2.box); },
  };
})();
