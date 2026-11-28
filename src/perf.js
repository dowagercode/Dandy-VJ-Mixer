// Performance panel: where each frame's time goes, what each object costs, how
// the videos decode, what the GPU holds, and plain hints at the likely bottleneck.
// ⇧D, the palette ("Performance panel") or a click on the load meter opens it;
// "Copy report" puts a plain-text snapshot on the clipboard.
//
// Cheap when closed: main.js, fx.js and clips.js only ask MV.perf.on (false) and
// skip every call; no timers, no queries, no wrapped GL calls. While open:
//   - main.js and fx.js call go(stage, id) where the work changes hands; the time
//     between two calls goes to that stage (and to object id, if any)
//   - the WebGL context's draw, upload, read and allocate calls are wrapped (on
//     the context object itself, removed on close) to count draw calls, triangles,
//     uploads (with their time), synchronous reads, shader compiles and allocations
//   - GPU time: EXT_disjoint_timer_query_webgl2 per stage and object where the
//     browser has it (rare in Chrome / Brave on macOS); else, only with "Measure GPU
//     (slows down)" on, gl.finish() at each GPU stage's end, so its time includes
//     the GPU's work (and the frame is slower for it)
(function () {
  const MV = (window.MV = window.MV || {});

  const WINDOW = 2000; // ms of frames the frame-time numbers cover
  const ACC_MS = 1000; // the stage and object numbers: per-frame averages over the last second
  const STAGES = [
    ['export', 'Export / record ticks'],
    ['arrangement', 'Arrangement + tempo'],
    ['clips', 'Clips tick (players, loops)'],
    ['thumbs', 'Thumbnails + preview'],
    ['analysis', 'Transients / pitch'],
    ['mod', 'Bands, LFOs, macros, chains'],
    ['state', 'Frame state (objects, groups, shapes)'],
    ['fx.source', 'fx: sources (upload, adjust, fade)'],
    ['fx.chain', 'fx: object effect chains'],
    ['fx.own', 'fx: chroma key + frame'],
    ['fx.group', 'fx: group chains'],
    ['fx.composite', 'fx: composite (draw into mix)'],
    ['fx.mix', 'fx: mix chain'],
    ['present', 'Present (copy to canvas)'],
    ['push', 'Push screen copy'],
    ['ui', 'UI paint, MIDI'],
  ];
  const STAGE_NAME = Object.fromEntries(STAGES);
  const GL_STAGES = new Set(['fx.source', 'fx.chain', 'fx.own', 'fx.group', 'fx.composite', 'fx.mix', 'present', 'push']);
  const OBJ_PART = { 'fx.source': 'src', 'fx.chain': 'chain', 'fx.own': 'own', 'fx.composite': 'draw', 'fx.group': 'chain', 'fx.mix': 'chain' };

  let gl = null;
  let timer = null;      // EXT_disjoint_timer_query_webgl2, or null
  let timerTried = false;
  let finishing = false; // "Measure GPU (slows down)"
  let ui = null;
  let shownAt = 0;

  // The frame being measured, the frames of the last WINDOW ms, the per-second sums.
  const cur = { stage: null, id: null, t: 0 };
  let fr = null;
  let began = 0;
  let frameNo = 0;
  let samples = [];   // { t, gap (rAF frames only, else null), work, pictures }
  let acc = null;     // sums since accAt
  let last = null;    // the last full second's sums
  let accAt = 0;
  let longs = [];     // the last long frames: { at, gap, work, top, topMs, obj, ... }
  let lastHeap = 0;
  let lastNow = 0;
  const vq = new WeakMap(); // video -> [{ t, dropped, total }] (decode health over the window)

  function newFrame() {
    return { stages: {}, objs: new Map(), draws: 0, tris: 0, uploads: 0, upMs: 0, upBytes: 0, reads: 0, readMs: 0, errs: 0,
      compiles: 0, compileMs: 0, allocs: 0, allocBytes: 0, gc: false, runs: 0, comps: 0 };
  }
  function newAcc(t) {
    return { t, frames: 0, stages: {}, objs: new Map(), draws: 0, tris: 0, uploads: 0, upMs: 0, upBytes: 0, reads: 0, readMs: 0, errs: 0,
      compiles: 0, compileMs: 0, allocs: 0, allocBytes: 0, gcs: 0, work: 0, runs: 0, comps: 0, pics: 0,
      gpu: 0, gpuFrames: new Set(), gpuStages: {}, gpuObjs: new Map() };
  }
  function objRec(map, id) {
    let r = map.get(id);
    if (!r) map.set(id, (r = { src: 0, chain: 0, own: 0, draw: 0, draws: 0, tris: 0, upN: 0, upMs: 0, upW: 0, upH: 0 }));
    return r;
  }

  // ---- the GL context's calls, counted while open ----------------------------

  const WRAPPED = [];
  function wrap(name, fn) {
    const orig = WebGL2RenderingContext.prototype[name];
    gl[name] = function () { return fn(orig, arguments); };
    WRAPPED.push(name);
  }
  function triCount(mode, count) {
    if (mode === gl.TRIANGLES) return Math.floor(count / 3);
    if (mode === gl.TRIANGLE_STRIP || mode === gl.TRIANGLE_FAN) return Math.max(0, count - 2);
    return 0;
  }
  function drew(mode, count) {
    if (!fr) return;
    const n = triCount(mode, count);
    fr.draws++;
    fr.tris += n;
    if (cur.id) { const r = objRec(fr.objs, cur.id); r.draws++; r.tris += n; }
  }
  function install() {
    if (!gl || WRAPPED.length) return;
    wrap('drawArrays', (f, a) => { drew(a[0], a[2]); return f.apply(gl, a); });
    wrap('drawElements', (f, a) => { drew(a[0], a[1]); return f.apply(gl, a); });
    const upload = (f, a, src) => {
      const t = performance.now();
      const out = f.apply(gl, a);
      const dt = performance.now() - t;
      if (fr) {
        const w = src.videoWidth || src.naturalWidth || src.width || 0;
        const h = src.videoHeight || src.naturalHeight || src.height || 0;
        fr.uploads++;
        fr.upMs += dt;
        fr.upBytes += w * h * 4;
        if (cur.id) { const r = objRec(fr.objs, cur.id); r.upN++; r.upMs += dt; r.upW = w; r.upH = h; }
      }
      return out;
    };
    const isSource = (x) => x && typeof x === 'object' && !ArrayBuffer.isView(x) && ('videoWidth' in x || 'naturalWidth' in x || 'getContext' in x || 'codedWidth' in x || 'close' in x);
    wrap('texImage2D', (f, a) => {
      // (target, level, internal, format, type, source): a picture uploaded
      if (a.length === 6 && isSource(a[5])) return upload(f, a, a[5]);
      if (fr) {
        // (target, level, internal, w, h, border, format, type, pixels): storage made (or filled from bytes)
        fr.allocs++;
        fr.allocBytes += (a[3] | 0) * (a[4] | 0) * 4;
      }
      return f.apply(gl, a);
    });
    wrap('texSubImage2D', (f, a) => {
      if (a.length === 7 && isSource(a[6])) return upload(f, a, a[6]);
      if (fr) fr.uploads++;
      return f.apply(gl, a);
    });
    wrap('readPixels', (f, a) => {
      const t = performance.now();
      const out = f.apply(gl, a);
      if (fr) { fr.reads++; fr.readMs += performance.now() - t; }
      return out;
    });
    wrap('getError', (f, a) => { if (fr) fr.errs++; return f.apply(gl, a); });
    for (const name of ['compileShader', 'linkProgram']) {
      wrap(name, (f, a) => {
        const t = performance.now();
        const out = f.apply(gl, a);
        if (fr) { if (name === 'compileShader') fr.compiles++; fr.compileMs += performance.now() - t; }
        return out;
      });
    }
    for (const name of ['renderbufferStorage', 'bufferData', 'createFramebuffer']) {
      wrap(name, (f, a) => {
        if (fr) {
          fr.allocs++;
          if (name === 'renderbufferStorage') fr.allocBytes += (a[2] | 0) * (a[3] | 0) * 4;
          else if (name === 'bufferData' && a[1] && a[1].byteLength) fr.allocBytes += a[1].byteLength;
        }
        return f.apply(gl, a);
      });
    }
  }
  function uninstall() {
    for (const name of WRAPPED) delete gl[name];
    WRAPPED.length = 0;
  }

  // ---- GPU timer queries -------------------------------------------------------

  let query = null;  // { q, stage, id, frame } running now
  let pending = [];
  const spare = [];
  function startQuery(stage, id) {
    endQuery();
    if (!timer || !GL_STAGES.has(stage)) return;
    const q = spare.pop() || gl.createQuery();
    gl.beginQuery(timer.TIME_ELAPSED_EXT, q);
    query = { q, stage, id, frame: frameNo };
  }
  function endQuery() {
    if (!query) return;
    gl.endQuery(timer.TIME_ELAPSED_EXT);
    pending.push(query);
    query = null;
    if (pending.length > 4000) { for (const p of pending.splice(0, 1000)) gl.deleteQuery(p.q); }
  }
  function pollQueries() {
    if (!timer || !pending.length) return;
    const disjoint = gl.getParameter(timer.GPU_DISJOINT_EXT);
    let i = 0;
    for (; i < pending.length; i++) {
      const p = pending[i];
      if (!disjoint && !gl.getQueryParameter(p.q, gl.QUERY_RESULT_AVAILABLE)) break;
      if (!disjoint) {
        const ms = gl.getQueryParameter(p.q, gl.QUERY_RESULT) / 1e6;
        acc.gpu += ms;
        acc.gpuFrames.add(p.frame);
        acc.gpuStages[p.stage] = (acc.gpuStages[p.stage] || 0) + ms;
        if (p.id) acc.gpuObjs.set(p.id, (acc.gpuObjs.get(p.id) || 0) + ms);
      }
      spare.push(p.q);
    }
    if (i) pending.splice(0, i);
  }

  // ---- what main.js and fx.js call while open -----------------------------------

  function close(t) {
    if (!fr || !cur.stage) return;
    const dt = t - cur.t;
    fr.stages[cur.stage] = (fr.stages[cur.stage] || 0) + dt;
    if (cur.id && OBJ_PART[cur.stage]) objRec(fr.objs, cur.id)[OBJ_PART[cur.stage]] += dt;
  }
  function go(stage, id) {
    api.calls++;
    if (!fr) return;
    if (finishing && GL_STAGES.has(cur.stage)) gl.finish(); // the GPU's work for the stage that queued it
    const t = performance.now();
    close(t);
    if (stage === 'fx.mix') fr.runs++; // the mix's chain: once per due step
    else if (stage === 'fx.composite' && id == null) fr.comps++; // a composite (the mix's, or a flattened group's)
    cur.stage = stage;
    cur.id = id == null ? null : id;
    cur.t = t;
    if (timer) startQuery(stage, cur.id);
  }
  function begin(now, manual, t0) {
    api.calls++;
    frameNo++;
    if (!acc) { acc = newAcc(t0); accAt = t0; }
    if (timer) pollQueries();
    fr = newFrame();
    began = t0;
    fr.manual = manual;
    fr.gap = !manual && lastNow ? now - lastNow : null;
    if (!manual) lastNow = now;
    cur.stage = 'export';
    cur.id = null;
    cur.t = t0;
    if (timer) startQuery('export', null);
  }
  function end() {
    api.calls++;
    if (!fr) return;
    if (finishing && GL_STAGES.has(cur.stage)) gl.finish();
    const t = performance.now();
    close(t);
    if (timer) endQuery();
    cur.stage = null;
    const work = t - began;
    const mem = performance.memory;
    if (mem) {
      const h = mem.usedJSHeapSize;
      if (lastHeap && h < lastHeap - 1e6) { fr.gc = true; acc.gcs++; }
      lastHeap = h;
    }
    samples.push({ t, gap: fr.gap, work, pictures: MV.mixer ? MV.mixer.pictures : 0 });
    while (samples.length && samples[0].t < t - WINDOW) samples.shift();
    // Into the second's sums.
    acc.frames++;
    acc.work += work;
    for (const k in fr.stages) acc.stages[k] = (acc.stages[k] || 0) + fr.stages[k];
    for (const [id, r] of fr.objs) {
      const a = objRec(acc.objs, id);
      for (const k of ['src', 'chain', 'own', 'draw', 'draws', 'tris', 'upN', 'upMs']) a[k] += r[k];
      if (r.upW) { a.upW = r.upW; a.upH = r.upH; }
    }
    for (const k of ['draws', 'tris', 'uploads', 'upMs', 'upBytes', 'reads', 'readMs', 'errs', 'compiles', 'compileMs', 'allocs', 'allocBytes', 'runs', 'comps']) acc[k] += fr[k];
    if (fr.runs) acc.pics++;
    // A long frame: what took the time.
    if ((fr.gap != null && fr.gap > 50) || work > 33) {
      let top = null;
      for (const k in fr.stages) if (!top || fr.stages[k] > fr.stages[top]) top = k;
      let obj = null, objMs = 0;
      for (const [id, r] of fr.objs) { const ms = r.src + r.chain + r.own + r.draw; if (ms > objMs) { obj = id; objMs = ms; } }
      longs.push({ at: t, gap: fr.gap, work, top, topMs: top ? fr.stages[top] : 0, obj, objMs, compiles: fr.compiles, compileMs: fr.compileMs,
        allocs: fr.allocs, reads: fr.reads, uploads: fr.uploads, upMs: fr.upMs, gc: fr.gc });
      if (longs.length > 12) longs.shift();
    }
    if (t - accAt >= ACC_MS) { last = acc; acc = newAcc(t); accAt = t; }
    fr = null;
    if (ui && t - shownAt >= 250) { shownAt = t; render(); }
  }

  // ---- reading it all out --------------------------------------------------------

  const sum = (a) => a.reduce((n, x) => n + x, 0);
  const mean = (a) => (a.length ? sum(a) / a.length : 0);
  function pct(a, p) {
    if (!a.length) return 0;
    const s = a.slice().sort((x, y) => x - y);
    return s[Math.min(s.length - 1, Math.floor(p * s.length))];
  }
  const ms = (x) => (x == null ? '–' : x < 0.1 && x > 0 ? x.toFixed(2) : x.toFixed(1));
  const mb = (b) => (b >= 1e9 ? (b / 1e9).toFixed(2) + ' GB' : (b / 1048576).toFixed(b < 10485760 ? 1 : 0) + ' MB');
  const kfmt = (n) => (n >= 1e6 ? (n / 1e6).toFixed(2) + 'M' : n >= 1e4 ? Math.round(n / 1000) + 'k' : n >= 1000 ? (n / 1000).toFixed(1) + 'k' : String(Math.round(n)));
  const blendName = (m) => (typeof m === 'string' && m.startsWith('plugin:') ? m : MV.clips && MV.clips.blends[m | 0]) || 'Normal';

  function gpuInfo() {
    let renderer = '', vendor = '';
    try {
      const d = gl.getExtension('WEBGL_debug_renderer_info');
      renderer = d ? gl.getParameter(d.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
      vendor = d ? gl.getParameter(d.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR);
    } catch (e) { /* not told */ }
    return { renderer, vendor };
  }

  function videoHealth(id, v, t) {
    const q = v.getVideoPlaybackQuality ? v.getVideoPlaybackQuality() : null;
    let hist = vq.get(v);
    if (!hist) vq.set(v, (hist = []));
    if (q) hist.push({ t, dropped: q.droppedVideoFrames, total: q.totalVideoFrames });
    while (hist.length > 2 && hist[0].t < t - WINDOW) hist.shift();
    const a = hist[0], b = hist[hist.length - 1];
    const info = MV.clips && MV.clips.perfOf ? MV.clips.perfOf(id) : null;
    const name = info && info.clip ? info.clip : '';
    const ext = (name.match(/\.([a-z0-9]+)$/i) || [])[1];
    return {
      id, name, w: v.videoWidth, h: v.videoHeight, ready: v.readyState, paused: v.paused, rate: v.playbackRate,
      t: v.currentTime, dur: v.duration, seeking: v.seeking,
      dropped: q ? q.droppedVideoFrames : null, total: q ? q.totalVideoFrames : null,
      droppedNow: a && b ? b.dropped - a.dropped : null, decodedNow: a && b ? b.total - a.total : null, span: a && b ? (b.t - a.t) / 1000 : 0,
      stalls: info ? info.stalls : 0, container: ext ? ext.toLowerCase() : '?',
    };
  }

  // Everything the panel and the report show, measured now.
  function snapshot() {
    const now = performance.now();
    const s = samples.filter((x) => x.t >= now - WINDOW);
    const gaps = s.filter((x) => x.gap != null).map((x) => x.gap);
    const works = s.map((x) => x.work);
    const span = gaps.length ? sum(gaps) / 1000 : 0;
    const vsync = gaps.length >= 5 ? Math.max(4, pct(gaps, 0.1)) : 1000 / 60;
    const missed = gaps.reduce((n, g) => n + Math.max(0, Math.round(g / vsync) - 1), 0);
    const pics = s.length > 1 ? s[s.length - 1].pictures - s[0].pictures : 0;
    const picSpan = s.length > 1 ? (s[s.length - 1].t - s[0].t) / 1000 : 0;
    const A = last || acc || newAcc(now);
    const nf = Math.max(1, A.frames);
    const fx = MV.mixer && MV.mixer.fx;
    const info = fx && fx.perfInfo ? fx.perfInfo() : null;
    const values = MV.params ? MV.params.values : {};
    const frame = {
      fps: span ? gaps.length / span : null, pictureFps: picSpan ? pics / picSpan : null, frames: s.length, rafFrames: gaps.length,
      workAvg: mean(works), workP95: pct(works, 0.95), workMax: works.length ? Math.max(...works) : 0,
      gapAvg: mean(gaps), gapP95: pct(gaps, 0.95), gapMax: gaps.length ? Math.max(...gaps) : 0,
      long33: gaps.filter((g) => g > 33).length, long50: gaps.filter((g) => g > 50).length,
      work33: works.filter((w) => w > 33).length, work50: works.filter((w) => w > 50).length,
      vsync, missed,
    };
    const stages = STAGES.map(([k, label]) => ({ k, label, ms: (A.stages[k] || 0) / nf, gpu: timer && A.gpuFrames.size ? (A.gpuStages[k] || 0) / A.gpuFrames.size : null }))
      .filter((x) => x.ms > 0 || x.gpu);
    const gpu = timer ? (A.gpuFrames.size ? A.gpu / A.gpuFrames.size : null) : null;
    const per = (n) => n / nf;
    const objs = [];
    const videos = [];
    for (const o of info ? info.objects : []) {
      const a = A.objs.get(o.id) || objRec(new Map(), o.id);
      const v = o.video;
      const sh = MV.mesh ? MV.mesh.state(o.id) : null;
      const gen = v && v.mvGen;
      const clip = MV.clips && MV.clips.perfOf ? MV.clips.perfOf(o.id) : null;
      let kind = gen ? 'generator ' + v.mvGen : v ? 'video' : 'empty';
      if (sh && sh.geo) kind += ' on ' + (sh.kind === 'model' ? 'model ' + (sh.geo.name || '') : sh.kind) + ' (' + kfmt(sh.geo.tris) + ' tris' + (sh.wire ? ', wire' : '') + (sh.kind === 'grid' && sh.wave ? ', wave' : '') + ')';
      const mode = MV.params ? MV.params.opt(o.id + '.blend', 0) : 0;
      const m = typeof mode === 'string' ? -1 : mode | 0;
      objs.push({
        id: o.id, kind, clip: clip && clip.clip, live: o.live, size: o.size,
        src: v && !gen ? [v.videoWidth, v.videoHeight] : null,
        upMs: per(a.upMs), upN: per(a.upN), upW: a.upW, upH: a.upH,
        chain: o.chain, passes: o.chain + (o.live ? 1 : 0) + (o.framed ? 1 : 0) + (o.keyed ? 1 : 0) + (o.fading ? 1 : 0),
        bufBytes: o.bufBytes + o.fxBytes, ppBytes: o.ppBytes, ppMode: o.ppMode, blend: blendName(mode),
        copy: m === -1 || (m > 0 && m < 27), deep: o.deep, d3: MV.layers ? MV.layers.is3d(o.id) : false,
        draws: per(a.draws), tris: per(a.tris), shapeTris: sh && sh.geo ? sh.geo.tris : 0, shapeKind: sh && sh.geo ? sh.kind : null, wave: !!(sh && sh.kind === 'grid' && sh.wave),
        msSrc: per(a.src), msChain: per(a.chain), msOwn: per(a.own), msDraw: per(a.draw),
        gpu: timer && A.gpuFrames.size ? (A.gpuObjs.get(o.id) || 0) / A.gpuFrames.size : null,
        stalls: clip ? clip.stalls : 0,
      });
      if (v && !gen && o.live) videos.push(videoHealth(o.id, v, now));
    }
    const groups = (info ? info.groups : []).map((g) => {
      const a = A.objs.get(g.id) || objRec(new Map(), g.id);
      return { id: g.id, name: MV.groups && MV.groups.name ? MV.groups.name(g.id) : g.id, members: g.members, chain: g.chain, bytes: g.bytes,
        msChain: per(a.chain), msDraw: per(a.draw), draws: per(a.draws), gpu: timer && A.gpuFrames.size ? (A.gpuObjs.get(g.id) || 0) / A.gpuFrames.size : null };
    });
    let players = 0, playing = 0;
    if (MV.clips && MV.clips.pool) {
      for (const e of MV.clips.pool.values()) {
        for (const v of Object.values(e.videos || {})) {
          if (!(v instanceof HTMLVideoElement)) continue;
          players++;
          if (!v.paused) playing++;
        }
      }
    }
    const jsMem = performance.memory ? { used: performance.memory.usedJSHeapSize, total: performance.memory.totalJSHeapSize, limit: performance.memory.jsHeapSizeLimit } : null;
    const canvas = document.getElementById('out');
    const rect = canvas ? canvas.getBoundingClientRect() : { width: 0, height: 0 };
    const out = {
      at: new Date().toISOString(), ua: navigator.userAgent, gpu: gpuInfo(), dpr: window.devicePixelRatio,
      timer: !!timer, finishing, frame, stages, gpuMs: gpu,
      counts: { runs: A.pics ? A.runs / A.pics : 0, comps: A.pics ? A.comps / A.pics : 0, draws: per(A.draws), tris: per(A.tris), uploads: per(A.uploads), upMs: per(A.upMs), upBytes: per(A.upBytes),
        reads: A.reads, readMs: A.readMs, errs: A.errs, compiles: A.compiles, compileMs: A.compileMs, allocs: A.allocs, allocBytes: A.allocBytes, gcs: A.gcs, secs: (A === acc ? now - A.t : ACC_MS) / 1000 },
      objs, groups, videos, players, playing, jsMem, mem: info ? info.mem : null, memTotal: info ? info.total : 0, meshCount: info ? info.meshCount : 0, mixChain: info ? info.mixChain : 0,
      out: { w: info ? info.W : 0, h: info ? info.H : 0, float: info ? info.float : null, aspect: MV.format ? MV.format.aspect : '', res: MV.format ? MV.format.res : '',
        fps: Math.round(values['out.fps'] || 60), shown: [Math.round(rect.width), Math.round(rect.height)] },
      longs: longs.slice(),
      calls: api.calls,
    };
    out.hints = hints(out);
    return out;
  }

  // Plain rules over the measurements, most telling first.
  function hints(S) {
    const H = [];
    const F = S.frame;
    const W = S.out.w, Hh = S.out.h;
    // Videos uploaded every frame.
    const ups = S.objs.filter((o) => o.upN > 0.5 && o.upW);
    if (ups.length) {
      const px = sum(ups.map((o) => o.upW * o.upH));
      const big = ups.filter((o) => o.upW * o.upH >= 3840 * 2160 * 0.9);
      const upMs = sum(ups.map((o) => o.upMs));
      if (big.length) H.push(`${big.length} video${big.length > 1 ? 's' : ''} at ${big[0].upW}×${big[0].upH} uploaded every frame (${mb(px * 4)} a frame, ${ms(upMs)} ms in the upload calls) — use smaller files (1080p or 720p) or a lower Output size`);
      else if (px > 4 * 1920 * 1080) H.push(`${ups.length} videos uploaded every frame, ${kfmt(px)} pixels (${mb(px * 4)} a frame, ${ms(upMs)} ms) — smaller files would cut it`);
      else if (upMs > 4) H.push(`video uploads take ${ms(upMs)} ms a frame (${ups.length} video${ups.length > 1 ? 's' : ''})`);
      for (const o of ups) {
        if (o.size && o.upW * o.upH > 2.2 * o.size[0] * o.size[1]) H.push(`${o.id}: its video is ${o.upW}×${o.upH} but is drawn into a ${o.size[0]}×${o.size[1]} buffer — ${(o.upW * o.upH / (o.size[0] * o.size[1])).toFixed(1)}× the pixels uploaded than used`);
      }
    }
    // Shapes.
    for (const o of S.objs) {
      if (!o.shapeKind || !o.live) continue;
      if (o.tris > 100000) H.push(`${o.id}: ${o.shapeKind === 'model' ? 'model' : o.shapeKind} with ${kfmt(o.shapeTris)} tris, drawn ${Math.round(o.tris / Math.max(1, o.shapeTris))}× a frame (depth + colour) = ${kfmt(o.tris)} tris`);
      if (o.shapeKind === 'grid' && o.wave && o.tris > 50000) H.push(`${o.id}: Plane grid with wave: ${kfmt(o.shapeTris)} tris moved on the GPU every frame (cheap; its pixels cost more than its vertices)`);
    }
    if (S.counts.comps > 1.4 && S.counts.runs > 1.4) H.push(`${S.counts.comps.toFixed(1)} composites a picture: frames come late and the Feedback catches up step by step, every layer drawn again for each (only effects on the layers, a moving wave or plugin blends force this; without them the layers are drawn once)`);
    else if (S.counts.runs > 1.4) H.push(`frames come late: the mix's chain runs ${S.counts.runs.toFixed(1)} Feedback steps a picture to keep its speed`);
    if (S.counts.tris > 500000) H.push(`${kfmt(S.counts.tris)} triangles a frame in all`);
    // Ping-pong caches.
    const pp = S.mem ? S.mem.pp : 0;
    if (pp > 100 * 1048576) H.push(`ping-pong cache ${mb(pp)} of GPU memory`);
    // Effect chains.
    const passes = S.objs.filter((o) => o.live).sort((a, b) => b.chain - a.chain);
    const stageMs = Object.fromEntries(S.stages.map((x) => [x.k, x.ms]));
    const total = sum(S.stages.map((x) => x.ms));
    const fxPass = (stageMs['fx.chain'] || 0) + (stageMs['fx.mix'] || 0) + (stageMs['fx.group'] || 0);
    if (passes[0] && passes[0].chain >= 6) H.push(`${passes[0].id} runs ${passes[0].chain} effect passes a frame${fxPass > total * 0.4 && total > 2 ? ' — frame time mostly in the effect chains (' + ms(fxPass) + ' of ' + ms(total) + ' ms)' : ''}`);
    else if (fxPass > total * 0.5 && total > 4) H.push(`frame time mostly in the effect chains: ${ms(fxPass)} of ${ms(total)} ms`);
    const copies = S.objs.filter((o) => o.live && o.copy);
    if (copies.length >= 2) H.push(`${copies.length} layers use a blend other than Normal: each copies the whole ${W}×${Hh} picture once more a frame`);
    // The biggest stage.
    const topStage = S.stages.slice().sort((a, b) => b.ms - a.ms)[0];
    if (topStage && total > 6 && topStage.ms > total * 0.5 && !/^fx\.(chain|mix|group)$/.test(topStage.k)) H.push(`most of the page's frame time is "${topStage.label}": ${ms(topStage.ms)} of ${ms(total)} ms`);
    // GPU- or browser-bound.
    if (F.rafFrames >= 10) {
      const late = F.gapAvg > F.vsync * 1.35 || F.gapP95 > F.vsync * 1.8;
      if (late && F.workAvg < F.vsync * 0.5) {
        H.push(S.gpuMs != null ? `GPU time ${ms(S.gpuMs)} ms a frame against ${ms(F.workAvg)} ms of JS: ${S.gpuMs > F.vsync * 0.8 ? 'GPU-bound' : 'the browser or the compositor holds the frames'}`
          : `GPU-bound (or the browser is busy): frames arrive every ${ms(F.gapAvg)} ms (p95 ${ms(F.gapP95)}) while the page's JS takes ${ms(F.workAvg)} ms — try "Measure GPU" to see where the GPU time goes`);
      } else if (late) H.push(`CPU-bound: the page's own work is ${ms(F.workAvg)} ms a frame (p95 ${ms(F.workP95)}), the display wants one every ${ms(F.vsync)} ms`);
    }
    // Hiccups.
    if (S.counts.compiles) H.push(`${S.counts.compiles} shader compile${S.counts.compiles > 1 ? 's' : ''} in the last second (${ms(S.counts.compileMs)} ms): the first use of an effect, plugin or shape compiles its program — a one-off hiccup${S.counts.compiles > 4 ? '; if it repeats, something recompiles every frame' : ''}`);
    if (S.counts.reads > 2) H.push(`${S.counts.reads} synchronous GPU reads (readPixels) in the last second, ${ms(S.counts.readMs)} ms: each one waits for the GPU (generator thumbnails, the eyedropper, the recorder)`);
    if (S.counts.allocs > 4) H.push(`${S.counts.allocs} GPU buffer / texture allocations in the last second (${mb(S.counts.allocBytes)}): something is being made again and again`);
    if (S.counts.gcs > 1) H.push(`${S.counts.gcs} garbage collections in the last second (JS heap dropped): per-frame allocations`);
    const lg = S.longs.filter((l) => l.at > performance.now() - 10000);
    if (lg.length && F.long50 && F.gapAvg < F.vsync * 1.3) {
      const withJs = lg.filter((l) => l.work > 25);
      H.push(withJs.length ? `hiccups: ${lg.length} long frame${lg.length > 1 ? 's' : ''} in the last 10 s; the worst JS one spent ${ms(Math.max(...withJs.map((l) => l.topMs)))} ms in "${STAGE_NAME[withJs.sort((a, b) => b.topMs - a.topMs)[0].top] || '?'}" (see Long frames)`
        : `hiccups: ${lg.length} long frame${lg.length > 1 ? 's' : ''} in the last 10 s with little JS work — the GPU, the video decoder or the browser held them`);
    }
    // Decoding.
    for (const v of S.videos) {
      if (v.droppedNow > 2) H.push(`${v.id}: the browser dropped ${v.droppedNow} of ${v.decodedNow} video frames in the last ${v.span.toFixed(1)} s (${v.w}×${v.h}) — the decoder cannot keep up: fewer or smaller videos`);
      if (v.stalls) H.push(`${v.id}: its player stuck ${v.stalls} time${v.stalls > 1 ? 's' : ''} and was kicked by the watchdog (a starved decoder or a seek that never finished)`);
      if (!v.paused && v.ready < 3) H.push(`${v.id}: playing but its player has no future frame (readyState ${v.ready}): it waits on the file or the decoder`);
    }
    if (W * Hh > 1920 * 1080 * 1.1) H.push(`Output ${W}×${Hh}: every full-picture pass costs ${(W * Hh / (1920 * 1080)).toFixed(1)}× a 1080p one`);
    if (S.memTotal > 1.5e9) H.push(`estimated GPU memory ${mb(S.memTotal)}`);
    if (!H.length) H.push(F.rafFrames >= 10 ? 'nothing stands out' : 'waiting for frames…');
    return H;
  }

  // ---- the report -------------------------------------------------------------------

  function pad(s, n) { s = String(s); return s.length >= n ? s : s + ' '.repeat(n - s.length); }
  function report(S) {
    S = S || snapshot();
    const F = S.frame;
    const L = [];
    L.push('VIDEO MIXER PERFORMANCE REPORT  ' + S.at);
    L.push('Browser: ' + S.ua);
    L.push('GPU: ' + (S.gpu.renderer || '?') + (S.gpu.vendor ? '  (' + S.gpu.vendor + ')' : ''));
    L.push(`Output: ${S.out.w}×${S.out.h} (${S.out.aspect}, ${S.out.res}p), frame rate ${S.out.fps} fps, float buffers ${S.out.float ? 'yes' : 'no'}; canvas shown at ${S.out.shown[0]}×${S.out.shown[1]} CSS px, devicePixelRatio ${S.dpr}`);
    L.push('GPU timing: ' + (S.timer ? 'EXT_disjoint_timer_query_webgl2' : 'GPU timer not available') + (S.finishing ? '; Measure GPU (gl.finish) ON: stage times include GPU work, frames are slower' : ''));
    L.push('');
    L.push(`FRAMES (last ${WINDOW / 1000} s, ${F.frames} frames, ${F.rafFrames} from the display)`);
    L.push(`  fps presented ${F.fps == null ? '– (no display frames: driven by hand or hidden)' : F.fps.toFixed(1)}, pictures made ${F.pictureFps == null ? '–' : F.pictureFps.toFixed(1)}/s, display interval ≈ ${ms(F.vsync)} ms`);
    L.push(`  frame interval avg ${ms(F.gapAvg)} / p95 ${ms(F.gapP95)} / max ${ms(F.gapMax)} ms; long >33 ms: ${F.long33}, >50 ms: ${F.long50}; missed display intervals: ${F.missed}`);
    L.push(`  page JS per frame avg ${ms(F.workAvg)} / p95 ${ms(F.workP95)} / max ${ms(F.workMax)} ms; over 33 ms: ${F.work33}, over 50 ms: ${F.work50}`);
    L.push(`  GPU per frame: ${S.gpuMs != null ? ms(S.gpuMs) + ' ms' : S.timer ? 'waiting for results' : 'GPU timer not available'}`);
    const C = S.counts;
    L.push(`  per frame: ${C.runs.toFixed(2)} steps and ${C.comps.toFixed(2)} composites a picture, ${kfmt(C.draws)} draw calls, ${kfmt(C.tris)} triangles, ${C.uploads.toFixed(1)} uploads (${mb(C.upBytes)}, ${ms(C.upMs)} ms)`);
    L.push(`  in the last ${C.secs.toFixed(1)} s: shader compiles ${C.compiles} (${ms(C.compileMs)} ms), readPixels ${C.reads} (${ms(C.readMs)} ms), getError ${C.errs}, GPU allocations ${C.allocs} (${mb(C.allocBytes)}), JS heap drops ${C.gcs}`);
    L.push('');
    L.push('JS TIME PER FRAME BY STAGE (ms, average over the last second)' + (S.timer ? '; GPU ms' : ''));
    for (const st of S.stages) L.push('  ' + pad(st.label, 40) + pad(ms(st.ms), 8) + (st.gpu != null ? 'gpu ' + ms(st.gpu) : ''));
    L.push('');
    L.push('OBJECTS');
    for (const o of S.objs) {
      L.push(`  ${o.id}${o.live ? '' : ' (not drawn)'}: ${o.kind}${o.clip ? ' — ' + o.clip : ''}`);
      L.push(`      buffer ${o.size ? o.size.join('×') : '–'}; upload ${o.upW ? o.upW + '×' + o.upH + ' ' + o.upN.toFixed(1) + '/frame ' + ms(o.upMs) + ' ms' : 'none'}; passes ${o.passes} (chain ${o.chain}); blend ${o.blend}${o.copy ? ' (+ full-picture copy)' : ''}; ${o.d3 ? '3D' : '2D'}${o.deep ? ', depth-tested run' : ''}`);
      L.push(`      draws ${o.draws.toFixed(1)}, tris ${kfmt(o.tris)}/frame; ms src ${ms(o.msSrc)} chain ${ms(o.msChain)} own ${ms(o.msOwn)} draw ${ms(o.msDraw)}${o.gpu != null ? '; gpu ' + ms(o.gpu) : ''}; GPU buffers ${mb(o.bufBytes)}${o.ppBytes ? ', ping-pong ' + mb(o.ppBytes) + ' (' + o.ppMode + ')' : ''}; stalls ${o.stalls}`);
    }
    if (!S.objs.length) L.push('  none');
    for (const g of S.groups) L.push(`  group ${g.id} (${g.name}): ${g.members} members flattened, chain ${g.chain}, ${mb(g.bytes)}; ms chain ${ms(g.msChain)} draw ${ms(g.msDraw)}`);
    L.push(`  mix chain: ${S.mixChain} passes`);
    L.push('');
    L.push(`VIDEO DECODING (${S.players} players in the clip pool, ${S.playing} playing)`);
    for (const v of S.videos) {
      L.push(`  ${v.id}: ${v.name || '?'} ${v.w}×${v.h}, container ${v.container} (codec: not exposed by the browser), readyState ${v.ready}, ${v.paused ? 'paused' : 'playing'} at ${v.rate}×, t ${v.t.toFixed(2)}/${isFinite(v.dur) ? v.dur.toFixed(2) : '?'} s${v.seeking ? ', seeking' : ''}`);
      L.push(`      dropped ${v.dropped == null ? '?' : v.dropped} of ${v.total == null ? '?' : v.total} frames in all; last ${v.span.toFixed(1)} s: ${v.droppedNow == null ? '?' : v.droppedNow} dropped of ${v.decodedNow == null ? '?' : v.decodedNow}; watchdog kicks ${v.stalls}`);
    }
    if (!S.videos.length) L.push('  no video playing');
    L.push(`  watchdog kicks in all: ${MV.clips ? MV.clips.stalls : 0}`);
    L.push('');
    L.push('MEMORY (estimated GPU)');
    if (S.mem) {
      const m = S.mem;
      L.push(`  total ≈ ${mb(S.memTotal)}: object buffers ${mb(m.objects)}, video textures ${mb(m.sources)}, effect buffers ${mb(m.effects)}, groups ${mb(m.groups)}, mix ${mb(m.mix)}, depth ${mb(m.depth)}, meshes ${mb(m.meshes)} (${S.meshCount}), ping-pong caches ${mb(m.pp)}, canvas ${mb(m.canvas)}`);
    }
    L.push('  JS heap: ' + (S.jsMem ? `${mb(S.jsMem.used)} used of ${mb(S.jsMem.total)} (limit ${mb(S.jsMem.limit)})` : 'performance.memory not available'));
    L.push(`  video elements alive: ${S.players}`);
    L.push('');
    L.push('LONG FRAMES (latest last)');
    for (const l of S.longs) {
      L.push(`  ${((performance.now() - l.at) / 1000).toFixed(1)} s ago: interval ${ms(l.gap)} ms, JS ${ms(l.work)} ms; most in ${STAGE_NAME[l.top] || l.top || '?'} ${ms(l.topMs)} ms` +
        (l.obj ? `; object ${l.obj} ${ms(l.objMs)} ms` : '') + (l.compiles ? `; ${l.compiles} shader compiles ${ms(l.compileMs)} ms` : '') + (l.allocs ? `; ${l.allocs} allocations` : '') +
        (l.reads ? `; ${l.reads} readPixels` : '') + (l.gc ? '; JS heap dropped (GC)' : ''));
    }
    if (!S.longs.length) L.push('  none');
    L.push('');
    L.push('HINTS');
    for (const h of S.hints) L.push('  - ' + h);
    return L.join('\n');
  }

  // ---- the panel ---------------------------------------------------------------------

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  function table(head, rows) {
    return '<table class="pftable"><tr>' + head.map((h) => '<th>' + esc(h) + '</th>').join('') + '</tr>' +
      rows.map((r) => '<tr>' + r.map((c) => '<td>' + esc(c) + '</td>').join('') + '</tr>').join('') + '</table>';
  }

  function build() {
    const root = el('div');
    root.id = 'perfpanel';
    root.hidden = true;
    const bar = el('div', 'pfbar');
    bar.append(el('h2', '', 'Performance'));
    bar.append(el('span', 'grow'));
    const gpuL = el('label', 'hint');
    const gpuBox = el('input');
    gpuBox.type = 'checkbox';
    gpuBox.id = 'perfFinish';
    gpuL.title = 'Waits for the GPU (gl.finish) after each GPU stage, so stage and object times include the GPU\'s work. The frames get slower while it is on.';
    gpuL.append(gpuBox, ' Measure GPU (slows down)');
    gpuBox.addEventListener('change', () => { finishing = gpuBox.checked; });
    const copy = el('button', 'btn sm', 'Copy report');
    copy.id = 'perfCopy';
    copy.title = 'Copy everything the panel shows, plus the browser and GPU, as plain text';
    copy.addEventListener('click', () => {
      const text = report();
      api.lastReport = text;
      const done = () => { copy.textContent = 'Copied'; setTimeout(() => { copy.textContent = 'Copy report'; }, 1200); };
      const fallback = () => {
        const ta = el('textarea');
        ta.value = text;
        document.body.append(ta);
        ta.select();
        try { document.execCommand('copy'); done(); } catch (e) { /* nothing more to try */ }
        ta.remove();
      };
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(done, fallback);
      else fallback();
    });
    const shut = el('button', 'btn sm', 'Close');
    shut.addEventListener('click', () => api.toggle(false));
    bar.append(gpuL, copy, shut);
    const body = el('div', 'pfbody');
    const sec = (title, cls) => { const s = el('section', 'pfsec ' + cls); s.append(el('h3', '', title)); const c = el('div', 'pfc'); s.append(c); body.append(s); return c; };
    ui = { root, gpuBox };
    ui.sum = sec('Frames', 'pfsum');
    ui.hints = sec('Hints', 'pfhints');
    ui.stages = sec('JS time per frame by stage', 'pfstages');
    ui.objs = sec('Objects', 'pfobjs');
    ui.video = sec('Video decoding', 'pfvideo');
    ui.mem = sec('Memory', 'pfmem');
    ui.longs = sec('Long frames', 'pflongs');
    root.append(bar, body);
    document.body.append(root);
  }

  function render() {
    const S = snapshot();
    api.last = S;
    const F = S.frame;
    const big = (v, label) => '<div class="pfbig"><b>' + esc(v) + '</b><span>' + esc(label) + '</span></div>';
    ui.sum.innerHTML = '<div class="pfbigs">' +
      big(F.fps == null ? '–' : F.fps.toFixed(0), 'fps shown') + big(ms(F.gapAvg), 'ms interval') + big(ms(F.gapP95), 'p95 ms') +
      big(ms(F.gapMax), 'max ms') + big(ms(F.workAvg), 'JS ms') + big(S.gpuMs != null ? ms(S.gpuMs) : '–', 'GPU ms') + '</div>' +
      '<p class="pfline">' + esc(`long frames >33 ms ${F.long33}, >50 ms ${F.long50}; missed display intervals ${F.missed} (interval ≈ ${ms(F.vsync)} ms); pictures made ${F.pictureFps == null ? '–' : F.pictureFps.toFixed(0)}/s; JS p95 ${ms(F.workP95)} / max ${ms(F.workMax)} ms`) + '</p>' +
      '<p class="pfline">' + esc(`${S.counts.runs.toFixed(1)} steps / ${S.counts.comps.toFixed(1)} composites a picture, ${kfmt(S.counts.draws)} draw calls, ${kfmt(S.counts.tris)} tris, ${S.counts.uploads.toFixed(1)} uploads (${mb(S.counts.upBytes)}) a frame · ` +
        (S.timer ? 'GPU timer: on' : 'GPU timer not available' + (S.finishing ? '; measuring with gl.finish()' : ''))) + '</p>' +
      (F.rafFrames ? '' : '<p class="pfline dim">No display frames in the last 2 s (frames are being driven by hand, or the tab is hidden).</p>');
    ui.hints.innerHTML = '<ul>' + S.hints.map((h) => '<li>' + esc(h) + '</li>').join('') + '</ul>';
    const total = sum(S.stages.map((x) => x.ms));
    ui.stages.innerHTML = table(['stage', 'ms', '%'].concat(S.timer ? ['GPU ms'] : []),
      S.stages.map((x) => [x.label, ms(x.ms), total ? Math.round((100 * x.ms) / total) + '%' : ''].concat(S.timer ? [x.gpu == null ? '–' : ms(x.gpu)] : [])));
    ui.objs.innerHTML = S.objs.length ? table(['obj', 'kind', 'upload', 'passes', 'blend', 'depth', 'draws', 'tris', 'ms src/chain/draw', S.timer ? 'GPU ms' : '', 'GPU mem'],
      S.objs.map((o) => [o.id + (o.live ? '' : ' ·'), o.kind, o.upW ? o.upW + '×' + o.upH + ' ' + ms(o.upMs) + ' ms' : '–', o.passes, o.blend + (o.copy ? ' +copy' : ''),
        o.deep ? '3D run' : o.d3 ? '3D' : '2D', o.draws.toFixed(1), kfmt(o.tris), ms(o.msSrc) + ' / ' + ms(o.msChain + o.msOwn) + ' / ' + ms(o.msDraw),
        o.gpu != null ? ms(o.gpu) : '', mb(o.bufBytes + o.ppBytes) + (o.ppBytes ? ' (pp ' + mb(o.ppBytes) + ')' : '')]))
      + (S.groups.length ? table(['group', 'members', 'chain', 'ms chain/draw', 'GPU mem'], S.groups.map((g) => [g.id + ' ' + g.name, g.members, g.chain, ms(g.msChain) + ' / ' + ms(g.msDraw), mb(g.bytes)])) : '')
      : '<p class="dim">No objects yet.</p>';
    ui.video.innerHTML = (S.videos.length ? table(['obj', 'file', 'size', 'ready', 'rate', 'dropped (2 s)', 'dropped / total', 'stalls'],
      S.videos.map((v) => [v.id, v.name, v.w + '×' + v.h + ' ' + v.container, v.ready, v.paused ? 'paused' : v.rate + '×',
        v.droppedNow == null ? '?' : v.droppedNow + ' of ' + v.decodedNow, v.dropped == null ? '?' : v.dropped + ' / ' + v.total, v.stalls])) : '<p class="dim">No video playing.</p>') +
      '<p class="pfline dim">' + esc(`${S.players} players in the pool, ${S.playing} playing; codec is not exposed by the browser`) + '</p>';
    const m = S.mem;
    ui.mem.innerHTML = '<p class="pfline">' + esc(m ? `GPU ≈ ${mb(S.memTotal)}: objects ${mb(m.objects)}, videos ${mb(m.sources)}, effects ${mb(m.effects)}, groups ${mb(m.groups)}, mix ${mb(m.mix)}, depth ${mb(m.depth)}, meshes ${mb(m.meshes)}, ping-pong ${mb(m.pp)}, canvas ${mb(m.canvas)}` : '–') + '</p>' +
      '<p class="pfline">' + esc('JS heap: ' + (S.jsMem ? `${mb(S.jsMem.used)} of ${mb(S.jsMem.total)}` : 'not available') + ` · video elements ${S.players}`) + '</p>';
    ui.longs.innerHTML = S.longs.length ? '<ul>' + S.longs.slice().reverse().map((l) => '<li>' + esc(`${((performance.now() - l.at) / 1000).toFixed(1)} s ago: ${ms(l.gap)} ms interval, JS ${ms(l.work)} ms, most in ${STAGE_NAME[l.top] || '?'} ${ms(l.topMs)} ms` +
      (l.obj ? `, ${l.obj} ${ms(l.objMs)} ms` : '') + (l.compiles ? `, ${l.compiles} shader compiles` : '') + (l.allocs ? `, ${l.allocs} allocations` : '') + (l.reads ? `, ${l.reads} readPixels` : '') + (l.gc ? ', GC' : '')) + '</li>').join('') + '</ul>'
      : '<p class="dim">None yet.</p>';
  }

  const api = (MV.perf = {
    on: false,
    calls: 0, // for tests: instrumentation calls made (none while closed)
    last: null,
    lastReport: '',
    STAGES,
    get open() { return api.on; },
    get timer() { return !!timer; },
    get measuringGpu() { return finishing; },
    set measuringGpu(v) { finishing = !!v; if (ui) ui.gpuBox.checked = finishing; },
    begin, go, end, snapshot, report, render: () => ui && render(),

    toggle(on) {
      const want = on == null ? !api.on : !!on;
      if (want === api.on) return api.on;
      if (!gl) {
        const c = document.getElementById('out');
        gl = c && c.getContext('webgl2');
        if (!gl) return false;
      }
      if (!timerTried) { timerTried = true; timer = gl.getExtension('EXT_disjoint_timer_query_webgl2'); }
      if (!ui) build();
      api.on = want;
      ui.root.hidden = !want;
      document.body.classList.toggle('perf-open', want);
      const meter = document.getElementById('load');
      if (meter) meter.classList.toggle('on', want);
      if (want) {
        samples = []; longs = []; acc = null; last = null; lastNow = 0; lastHeap = 0; fr = null;
        install();
        shownAt = 0;
        render();
      } else {
        if (query) { gl.endQuery(timer.TIME_ELAPSED_EXT); gl.deleteQuery(query.q); query = null; }
        for (const p of pending) gl.deleteQuery(p.q);
        for (const q of spare) gl.deleteQuery(q);
        pending = []; spare.length = 0;
        uninstall();
        fr = null;
        cur.stage = null;
      }
      return api.on;
    },
  });

  // The load meter opens it too.
  const meter = document.getElementById('load');
  if (meter) {
    meter.style.cursor = 'pointer';
    meter.title += ' Click for the performance panel (⇧D).';
    meter.addEventListener('click', () => api.toggle());
  }
})();
