// Transient and pitch detection: two analysers, each with its own On switch in
// Setup (opts 'an.onsets' and 'an.pitch', off by default; buttons of the same ids
// switch them, so they can be MIDI-learned and are in the palette). The sums are
// in analysis-dsp.js and run in an AudioWorklet, off the main thread; its source
// is made from MV.analysisDsp and loaded from a Blob URL, or, where the browser
// refuses that (a page opened as a file), a data: URL: no file to fetch, so it
// works from file://. Off means its worklet node is told to stop (its
// process() returns false), disconnected and dropped: no work at all. While one
// is on, its share of the audio thread is shown by the load meter.
//
// What they listen to (opt 'an.src'):
//   song    the song file (audio.js's node)
//   input   an audio input (opt 'an.device'), the same menu as Record output's,
//           e.g. BlackHole or an interface's loopback carrying Live's sound
//   live    the video-mixer-link device in Live (link.js): it does the analyses in
//           Max and sends them, stamped with its clock; the browser's worklets stay
//           off. The mixer tells it which are wanted and with which settings.
//
// Transients: four detectors, full / low (kick) / mid (snare) / high (hats), each
// with its own switch (opt 'onset.<band>.on'), sliders 'onset.<band>.sens', .gap
// (ms), .attack and .decay (ms, the envelope), and a Trigger (opt
// 'onset.<band>.fire'): any button to fire on each onset (a pad, a scene, Go,
// Next, an LFO's restart, Clear feedback…). Each band's envelope (0..1: up over
// the attack, then down, about 5% left after the decay) is a modulation source.
//
// Pitch: sliders 'pitch.lo' / 'pitch.hi' (the note range, MIDI numbers), 'pitch.gate'
// (below this confidence the last pitch is held) and 'pitch.smooth'. Outputs, as
// modulation sources: pitch (0..1 over the range), note class (C = 0 … B = 11/12, a
// hue's turn) and confidence. Setup shows the note.
//
// The modulation sources are what an LFO can follow instead of its wave (mod.js):
// value('env.full' | 'env.low' | 'env.mid' | 'env.high' | 'pitch' | 'note' | 'conf').
(function () {
  const MV = window.MV;
  const P = MV.params;

  const BANDS = ['full', 'low', 'mid', 'high'];
  const BAND_NAME = { full: 'Full', low: 'Low (kick)', mid: 'Mid (snare)', high: 'High (hats)' };
  const SOURCES = [['song', 'Song file'], ['input', 'Audio input…'], ['live', 'Live device']];
  const OUTPUTS = [
    ['env.full', 'Onsets: full'], ['env.low', 'Onsets: low (kick)'], ['env.mid', 'Onsets: mid (snare)'], ['env.high', 'Onsets: high (hats)'],
    ['pitch', 'Pitch'], ['note', 'Note (C…B)'], ['conf', 'Pitch confidence'],
  ];
  const NOTES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
  const noteName = (m) => NOTES[((Math.round(m) % 12) + 12) % 12] + (Math.floor(Math.round(m) / 12) - 1);
  const pct = (v) => Math.round(v * 100) + '%';
  const msf = (v) => Math.round(v) + ' ms';
  const FLASH_MS = 90;
  const STALE_MS = 250;   // no pitch estimate for this long: confidence falls to 0

  // ---- sliders and switches -------------------------------------------------------

  for (const b of BANDS) {
    const n = 'Onsets ' + b + ' ';
    P.define({ id: 'onset.' + b + '.sens', label: 'Sensitivity', long: n + 'sensitivity', min: 0, max: 1, def: 0.5, fmt: pct });
    P.define({ id: 'onset.' + b + '.gap', label: 'Min gap', long: n + 'minimum gap', min: 10, max: 1000, def: 100, anchor: 10, curve: 2, fmt: msf });
    P.define({ id: 'onset.' + b + '.attack', label: 'Attack', long: n + 'attack', min: 0, max: 200, def: 2, anchor: 0, curve: 2, fmt: msf });
    P.define({ id: 'onset.' + b + '.decay', label: 'Decay', long: n + 'decay', min: 10, max: 3000, def: 250, anchor: 10, curve: 2, fmt: msf });
  }
  P.define({ id: 'pitch.lo', label: 'Lowest note', long: 'Pitch lowest note', min: 12, max: 108, def: 36, fmt: noteName });
  P.define({ id: 'pitch.hi', label: 'Highest note', long: 'Pitch highest note', min: 12, max: 108, def: 84, fmt: noteName });
  P.define({ id: 'pitch.gate', label: 'Confidence gate', long: 'Pitch confidence gate', min: 0, max: 1, def: 0.5, fmt: pct });
  P.define({ id: 'pitch.smooth', label: 'Smoothing', long: 'Pitch smoothing', min: 0, max: 1, def: 0.2, fmt: pct });

  const v = (id) => P.values[id];
  const isOn = (kind) => !!P.opt('an.' + kind, false);
  const src = () => { const s = P.opt('an.src', 'song'); return SOURCES.some((x) => x[0] === s) ? s : 'song'; };
  const bandOn = (b) => !!P.opt('onset.' + b + '.on', true);
  const fireOf = (b) => String(P.opt('onset.' + b + '.fire', '') || '');
  const now = () => (MV.tempo ? MV.tempo.now() : performance.now());

  // ---- what the analysers found -----------------------------------------------------

  const st = {};
  for (const b of BANDS) st[b] = { at: -1e9, from: 0, env: 0, count: 0, strength: 0, flash: -1e9 };
  const pitch = { held: null, smooth: null, conf: 0, hz: 0, at: -1e9, count: 0 };
  const eng = {
    ctx: null, url: null, module: null, failed: '', srcNode: null, srcKey: '', stream: null, opening: null,
    nodes: { onsets: null, pitch: null }, blocks: { onsets: 0, pitch: 0 }, cost: { onsets: 0, pitch: 0 }, test: null,
  };
  let note = '';  // the last problem, for Setup
  let liveSent = '';
  let lastTick = 0;

  function onset(band, at, strength) {
    if (!BANDS.includes(band) || !bandOn(band)) return;
    const s = st[band];
    const t = Math.min(at, now());
    s.from = s.env;
    s.at = t;
    s.strength = strength || 1;
    s.count++;
    s.flash = performance.now();
    const id = fireOf(band);
    if (id && MV.mixer && MV.mixer.fire) MV.mixer.fire(id);
  }

  function pitchIn(hz, conf, at) {
    pitch.hz = hz;
    pitch.conf = Math.max(0, Math.min(1, conf || 0));
    pitch.at = Math.min(at, now());
    pitch.count++;
    if (hz > 0 && pitch.conf >= v('pitch.gate')) pitch.held = 69 + 12 * Math.log2(hz / 440);
  }

  // Once a frame (main.js, before the modulation): the envelopes, the pitch's
  // smoothing, the Live device's wants, and Setup's lights.
  function tick() {
    const t = now();
    const dt = lastTick ? Math.max(0, Math.min(0.1, (t - lastTick) / 1000)) : 0;
    lastTick = t;
    const any = isOn('onsets') || isOn('pitch');
    if (!any && !eng.nodes.onsets && !eng.nodes.pitch) { paintCost(false); return; }
    if (src() !== 'live' && any && !eng.srcNode && eng.failed !== wantedKey()) attach(); // a song loaded since, say
    for (const b of BANDS) {
      const s = st[b];
      if (!isOn('onsets')) { s.env = 0; continue; }
      const e = t - s.at, a = v('onset.' + b + '.attack'), d = v('onset.' + b + '.decay');
      if (e < 0) continue;
      s.env = e < a ? s.from + (1 - s.from) * (e / a) : Math.exp((-3 * (e - a)) / d);
      if (s.env < 1e-3) s.env = 0;
    }
    if (isOn('pitch')) {
      if (t - pitch.at > STALE_MS) pitch.conf = 0;
      if (pitch.held != null) {
        const k = v('pitch.smooth'), tau = k * k;
        pitch.smooth = pitch.smooth == null || tau <= 0 ? pitch.held : pitch.smooth + (pitch.held - pitch.smooth) * (1 - Math.exp(-dt / tau));
      }
    }
    if (src() === 'live') sendWants();
    paintCost(false);
    if (ui.built && !ui.box.closest('[hidden]')) paintUi();
    flashDots();
  }

  // A modulation source's value now, 0..1.
  function value(name) {
    if (name.startsWith('env.')) { const s = st[name.slice(4)]; return s && isOn('onsets') ? s.env : 0; }
    if (!isOn('pitch')) return 0;
    if (name === 'conf') return pitch.conf;
    if (pitch.smooth == null) return 0;
    if (name === 'note') return (((Math.round(pitch.smooth) % 12) + 12) % 12) / 12;
    if (name === 'pitch') {
      const lo = Math.min(v('pitch.lo'), v('pitch.hi')), hi = Math.max(v('pitch.lo'), v('pitch.hi'));
      return hi > lo ? Math.max(0, Math.min(1, (pitch.smooth - lo) / (hi - lo))) : 0;
    }
    return 0;
  }

  // ---- the worklets -------------------------------------------------------------------

  function workletSource() {
    return 'const DSP = (' + MV.analysisDsp.toString() + ')();\n' +
`const clock = () => (typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now());
class MVAnalysis extends AudioWorkletProcessor {
  constructor(o) {
    super();
    const p = (o && o.processorOptions) || {};
    this.kind = p.kind;
    this.d = this.kind === 'pitch' ? new DSP.Pitch(sampleRate) : new DSP.Onsets(sampleRate);
    this.mono = new Float32Array(128);
    this.work = 0; this.blocks = 0; this.stopped = false; this.since = currentFrame;
    this.port.onmessage = (e) => {
      const m = e.data || {};
      if (m.stop) this.stopped = true;
      if (m.set && this.d.set) for (const b in m.set) this.d.set(b, m.set[b]);
    };
  }
  process(inputs) {
    if (this.stopped) return false;
    this.blocks++;
    const ch = inputs[0];
    if (ch && ch.length && ch[0]) {
      const n = ch[0].length;
      if (this.mono.length !== n) this.mono = new Float32Array(n);
      const t0 = clock(), m = this.mono;
      if (ch.length === 1) m.set(ch[0]);
      else for (let i = 0; i < n; i++) { let s = 0; for (let c = 0; c < ch.length; c++) s += ch[c][i]; m[i] = s / ch.length; }
      const ev = this.d.push(m, currentFrame);
      this.work += clock() - t0;
      if (ev.length) this.port.postMessage({ ev });
    }
    if (currentFrame - this.since >= sampleRate / 4) {
      this.port.postMessage({ cost: this.work, span: (currentFrame - this.since) / sampleRate, blocks: this.blocks });
      this.work = 0; this.since = currentFrame;
    }
    return true;
  }
}
registerProcessor('mv-analysis', MVAnalysis);
`;
  }

  function context() {
    if (!eng.ctx) eng.ctx = MV.audio.context();
    return eng.ctx;
  }

  function loadModule() {
    const ctx = context();
    if (eng.module) return eng.module;
    if (!ctx.audioWorklet) return Promise.reject(new Error('this browser has no AudioWorklet'));
    // A Blob URL first; a page opened as a file has the origin "null", and Chrome
    // will not load a worklet from its Blob URLs, so then the same source as a data: URL.
    const text = workletSource();
    if (!eng.url) eng.url = URL.createObjectURL(new Blob([text], { type: 'application/javascript' }));
    eng.module = ctx.audioWorklet.addModule(eng.url)
      .catch(() => ctx.audioWorklet.addModule('data:text/javascript;charset=utf-8,' + encodeURIComponent(text)));
    eng.module.catch(() => { eng.module = null; });
    return eng.module;
  }

  // A context time (s) on the page's clock (ms): when it is heard.
  function toPage(ctxTime) {
    const ctx = eng.ctx;
    let base = null;
    try { const ts = ctx.getOutputTimestamp(); if (ts && ts.performanceTime > 0) base = ts.performanceTime + (ctxTime - ts.contextTime) * 1000; } catch (e) { /* older browser */ }
    if (base == null) base = performance.now() - (ctx.currentTime - ctxTime) * 1000;
    // performance.now() and the page clock (tempo.js) are the same unless a test froze it
    return base - performance.now() + now();
  }

  function onPort(kind, m) {
    if (m.cost != null) {
      eng.cost[kind] = m.span > 0 ? m.cost / (m.span * 1000) : 0;
      eng.blocks[kind] = m.blocks;
      return;
    }
    if (!m.ev || !eng.ctx) return;
    const sr = eng.ctx.sampleRate;
    for (const e of m.ev) {
      if (kind === 'onsets') onset(e.band, toPage(e.at / sr), e.strength);
      else pitchIn(e.hz, e.clarity, toPage(e.at / sr));
    }
  }

  function bandSettings() {
    const o = {};
    for (const b of BANDS) o[b] = { on: bandOn(b), sens: v('onset.' + b + '.sens'), gap: v('onset.' + b + '.gap') / 1000 };
    return o;
  }

  async function start(kind) {
    if (eng.nodes[kind] || eng.starting === kind) return;
    eng.starting = kind;
    try {
      await loadModule();
      if (!isOn(kind) || src() === 'live' || eng.nodes[kind]) return;
      const node = new AudioWorkletNode(context(), 'mv-analysis', { numberOfInputs: 1, numberOfOutputs: 0, processorOptions: { kind } });
      node.port.onmessage = (e) => onPort(kind, e.data || {});
      if (kind === 'onsets') node.port.postMessage({ set: bandSettings() });
      eng.nodes[kind] = node;
      eng.blocks[kind] = 0;
      eng.cost[kind] = 0;
      if (eng.srcNode) eng.srcNode.connect(node);
      say('');
    } catch (e) {
      say('Could not start the analyser: ' + ((e && e.message) || e));
    } finally {
      if (eng.starting === kind) eng.starting = null;
    }
  }

  function stop(kind) {
    const node = eng.nodes[kind];
    if (!node) return;
    eng.nodes[kind] = null;
    try { node.port.postMessage({ stop: true }); } catch (e) { /* gone */ }
    try { if (eng.srcNode) eng.srcNode.disconnect(node); } catch (e) { /* was not connected */ }
    node.port.onmessage = null;
    eng.cost[kind] = 0;
  }

  // The node the analysers listen to, for the chosen source.
  function wantedKey() {
    if (eng.test) return 'test';
    const s = src();
    return s === 'input' ? 'input:' + P.opt('an.device', '') : s;
  }
  function detach() {
    if (eng.srcNode) for (const k of ['onsets', 'pitch']) if (eng.nodes[k]) { try { eng.srcNode.disconnect(eng.nodes[k]); } catch (e) { /* not connected */ } }
    eng.srcNode = null;
    eng.srcKey = '';
    if (eng.stream) { for (const t of eng.stream.getTracks()) t.stop(); eng.stream = null; }
  }
  function connectAll() {
    for (const k of ['onsets', 'pitch']) if (eng.nodes[k] && eng.srcNode) eng.srcNode.connect(eng.nodes[k]);
  }
  async function attach() {
    const key = wantedKey();
    if (eng.srcNode && eng.srcKey === key) return;
    if (eng.opening === key) return;
    detach();
    if (key === 'test') { eng.srcNode = eng.test; eng.srcKey = key; connectAll(); return; }
    if (key === 'song') {
      const n = MV.audio.node();
      if (!n) { say('No song file loaded: load one, or pick another source.'); return; } // tried again each frame: cheap
      eng.ctx = MV.audio.context();
      eng.srcNode = n;
      eng.srcKey = key;
      say('');
      connectAll();
      return;
    }
    if (key.startsWith('input')) {
      eng.opening = key;
      try {
        const stream = await MV.recorder.openInput(P.opt('an.device', ''));
        if (wantedKey() !== key || !(isOn('onsets') || isOn('pitch'))) { for (const t of stream.getTracks()) t.stop(); return; }
        eng.stream = stream;
        eng.srcNode = context().createMediaStreamSource(stream);
        eng.srcKey = key;
        say('');
        connectAll();
        if (ui.device) MV.recorder.fillInputs(ui.device, P.opt('an.device', '')); // labels appear once allowed
      } catch (e) {
        eng.failed = key; // not asked again every frame; a change of source or switch tries again
        say(e && e.name === 'NotAllowedError' ? 'Permission to use the audio input was denied.' : 'Could not open the audio input: ' + ((e && e.message) || e));
      } finally {
        if (eng.opening === key) eng.opening = null;
      }
    }
  }

  // Make the graph match the switches and the source.
  function sync() {
    eng.failed = '';
    const live = src() === 'live';
    for (const k of ['onsets', 'pitch']) {
      if (isOn(k) && !live) start(k);
      else stop(k);
    }
    if (!live && (isOn('onsets') || isOn('pitch'))) attach();
    else detach();
    if (live) sendWants(true);
    else if (liveSent) { liveSent = ''; if (MV.link) MV.link.want(null); }
    if (!isOn('onsets')) for (const b of BANDS) st[b].env = 0;
    if (!isOn('pitch')) { pitch.conf = 0; }
    if (ui.built) paintUi(true);
    paintCost(true);
  }

  // The Live device: what is wanted, sent when it changes.
  function wants() {
    if (src() !== 'live') return null;
    const on = {};
    for (const b of BANDS) if (bandOn(b)) on[b] = { sens: Math.round(v('onset.' + b + '.sens') * 100) / 100, gap: Math.round(v('onset.' + b + '.gap')) };
    return { onsets: isOn('onsets') ? on : null, pitch: isOn('pitch') };
  }
  function sendWants(force) {
    if (!MV.link) return;
    const w = wants();
    const key = JSON.stringify(w);
    if (!force && key === liveSent) return;
    liveSent = key;
    MV.link.want(w && (w.onsets || w.pitch) ? w : null);
  }

  // A message from the device (link.js), at: its time on this page's clock.
  function fromLive(m, at) {
    if (src() !== 'live') return;
    if (m.type === 'onset' && isOn('onsets')) onset(String(m.band), at, Number(m.strength) || 1);
    else if (m.type === 'pitch' && isOn('pitch')) pitchIn(Number(m.hz) || 0, Number(m.conf) || 0, at);
    if (ui.built) paintUi(true);
  }

  // Settings the onset worklet keeps itself (sensitivity, gap, the bands' switches).
  let sentSettings = '';
  function pushSettings() {
    const node = eng.nodes.onsets;
    if (!node) return;
    const s = bandSettings();
    const key = JSON.stringify(s);
    if (key === sentSettings) return;
    sentSettings = key;
    node.port.postMessage({ set: s });
  }

  // ---- Setup ----------------------------------------------------------------------------

  const ui = { built: false };
  function say(t) { if (note === t) return; note = t; if (ui.note) ui.note.textContent = t; }

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function onSwitch(kind, label, title) {
    const row = el('label', 'device anon');
    row.title = title;
    const box = el('input');
    box.type = 'checkbox';
    box.checked = isOn(kind);
    box.addEventListener('change', () => setOn(kind, box.checked));
    const lamp = el('span', 'anlamp');
    row.append(box, el('span', 'dname', label), lamp);
    const wrap = el('div', 'anhead');
    wrap.append(row, P.learnDot('an.' + kind, label + ' on / off'));
    ui[kind + 'Box'] = box;
    ui[kind + 'Lamp'] = lamp;
    return wrap;
  }

  // The buttons a detector can fire, in groups, with names.
  function triggerChoices() {
    const groups = [];
    const pads = [];
    const n = MV.clips && MV.clips.pads ? MV.clips.pads.length : 16;
    for (let i = 0; i < n; i++) { const p = MV.clips.pads[i]; pads.push(['pad.' + (i + 1), 'Pad ' + (i + 1) + (p ? ' · ' + p.clip : '')]); }
    groups.push(['Pads', pads]);
    const scenes = [];
    for (let r = 1; r <= 16; r++) if (MV.clips.target('scene.' + r)) scenes.push(['scene.' + r, 'Scene ' + r]);
    groups.push(['Scenes', scenes.concat([['scene.go', 'Go (launch the cued scene)'], ['scene.next', 'Next scene'], ['clips.stop', 'Stop all'], ['scene.auto', 'Autopilot on / off']])]);
    const lfos = [];
    for (let i = 1; i <= MV.mod.NL; i++) lfos.push(['lfo' + i + '.restart', 'LFO ' + i + ': restart']);
    groups.push(['LFOs', lfos]);
    const named = { clear: 'Clear feedback', play: 'Play / pause', 'tempo.tap': 'Tap tempo', 'tempo.one': 'Set beat 1', 'out.fit': 'Fit arrangement to screen', 'rec.out': 'Record output' };
    const taken = new Set(groups.flatMap((g) => g[1].map((x) => x[0])).concat(['an.onsets', 'an.pitch', 'ui.map', 'ui.modulate', 'ui.macromap']));
    const other = Object.keys(named).map((id) => [id, named[id]]);
    for (const id of other) taken.add(id[0]);
    for (const id of P.buttonIds().sort()) {
      if (taken.has(id)) continue;
      const fx = MV.effects.label && MV.effects.label(id);
      other.push([id, fx || (MV.mixer && MV.mixer.actionLabel && MV.mixer.actionLabel(id)) || (MV.arr && MV.arr.label(id)) || id]);
    }
    groups.push(['Other', other]);
    return groups;
  }
  function fillTrigger(sel, band) {
    const want = fireOf(band);
    sel.textContent = '';
    sel.add(new Option('Trigger: nothing', ''));
    let found = !want;
    for (const [name, items] of triggerChoices()) {
      if (!items.length) continue;
      const g = document.createElement('optgroup');
      g.label = name;
      for (const [id, text] of items) { g.append(new Option(text, id)); if (id === want) found = true; }
      sel.append(g);
    }
    if (!found) sel.add(new Option(want + ' (not in the page now)', want));
    sel.value = want;
  }

  function build() {
    if (ui.built || !ui.box) return;
    ui.built = true;
    const box = ui.box;
    const srcRow = el('div', 'actions');
    const s = (ui.src = el('select'));
    s.id = 'anSrc';
    s.setAttribute('aria-label', 'What the transient and pitch analysers listen to');
    for (const [id, name] of SOURCES) s.add(new Option(name, id));
    s.value = src();
    s.addEventListener('change', () => { setSource(s.value); });
    const d = (ui.device = el('select'));
    d.id = 'anDevice';
    d.setAttribute('aria-label', 'Audio input for the analysers');
    d.hidden = src() !== 'input';
    d.addEventListener('change', () => { P.setOpt('an.device', d.value); sync(); });
    srcRow.append(el('span', 'tlabel', 'Listen to'), s, d);
    ui.liveNote = el('p', 'hint anlive');
    ui.note = el('p', 'hint');
    ui.note.setAttribute('aria-live', 'polite');
    ui.note.textContent = note;

    const on = onSwitch('onsets', 'Transients', 'Spectral-flux onset detection in four bands, each its own detector');
    const bands = el('div', 'anbands');
    ui.bands = {};
    for (const b of BANDS) {
      const cell = el('div', 'anband');
      cell.dataset.band = b;
      const head = el('div', 'anbandhead');
      const lab = el('label', 'device');
      const cb = el('input');
      cb.type = 'checkbox';
      cb.checked = bandOn(b);
      cb.addEventListener('change', () => { P.setOpt('onset.' + b + '.on', cb.checked); pushSettings(); sendWants(); });
      const lamp = el('span', 'anlamp');
      lab.append(cb, el('span', 'dname', BAND_NAME[b]), lamp);
      const trig = el('select', 'antrig');
      trig.setAttribute('aria-label', BAND_NAME[b] + ' onsets: the button to fire');
      trig.title = 'Fire this on each onset: a pad, a scene, Go, an LFO\'s restart, Clear feedback…';
      fillTrigger(trig, b);
      const fill = () => fillTrigger(trig, b);
      trig.addEventListener('focus', fill);
      trig.addEventListener('pointerdown', fill);
      trig.addEventListener('change', () => P.setOpt('onset.' + b + '.fire', trig.value));
      const meter = el('div', 'bandmeter anenv');
      meter.title = 'Envelope (a modulation source: pick it as an LFO\'s source)';
      meter.append(el('i'));
      head.append(lab, trig);
      cell.append(head, meter);
      for (const p of ['sens', 'gap', 'attack', 'decay']) cell.append(P.row('onset.' + b + '.' + p));
      bands.append(cell);
      ui.bands[b] = { cell, cb, lamp, trig, meter, count: el('span') };
    }

    const pon = onSwitch('pitch', 'Pitch', 'Pitch of a single voice or instrument (MPM, mono): pitch, note and confidence');
    const pnote = (ui.pitchNote = el('div', 'annote', '—'));
    pnote.title = 'The note heard (held while confidence is under the gate) and the confidence';
    const pconf = (ui.conf = el('div', 'bandmeter anenv'));
    pconf.title = 'Confidence';
    pconf.append(el('i'));
    const prow = el('div', 'anpitch');
    prow.append(pnote, pconf);
    const prows = el('div', 'anrows');
    for (const id of ['pitch.lo', 'pitch.hi', 'pitch.gate', 'pitch.smooth']) prows.append(P.row(id));

    box.append(srcRow, ui.liveNote, on, bands, pon, prow, prows, ui.note);
    MV.recorder.fillInputs(d, P.opt('an.device', ''));
    if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) navigator.mediaDevices.addEventListener('devicechange', () => MV.recorder.fillInputs(d, P.opt('an.device', '')));
    paintUi(true);
    if (ui.onBuilt) ui.onBuilt();
  }

  let paintedAt = 0;
  function paintUi(force) {
    if (!ui.built) return;
    const t = performance.now();
    for (const b of BANDS) {
      const u = ui.bands[b];
      const lit = t - st[b].flash < FLASH_MS;
      if (u.lit !== lit) { u.lit = lit; u.lamp.classList.toggle('hit', lit); }
      const w = Math.round(st[b].env * 100) + '%';
      if (u.w !== w) { u.w = w; u.meter.firstElementChild.style.width = w; }
    }
    if (!force && t - paintedAt < 100) return;
    paintedAt = t;
    if (document.activeElement !== ui.onsetsBox) ui.onsetsBox.checked = isOn('onsets');
    if (document.activeElement !== ui.pitchBox) ui.pitchBox.checked = isOn('pitch');
    ui.src.value = src();
    ui.device.hidden = src() !== 'input';
    for (const b of BANDS) {
      const u = ui.bands[b];
      u.cb.checked = bandOn(b);
      u.cell.classList.toggle('off', !isOn('onsets') || !bandOn(b));
      if (document.activeElement !== u.trig && u.trig.value !== fireOf(b)) fillTrigger(u.trig, b);
    }
    const name = pitch.smooth == null ? '—' : noteName(pitch.smooth);
    const txt = isOn('pitch') ? name + (pitch.smooth != null ? ' · ' + Math.round(pitch.conf * 100) + '%' : '') : 'off';
    if (ui.pitchNote.textContent !== txt) ui.pitchNote.textContent = txt;
    ui.pitchNote.classList.toggle('held', isOn('pitch') && pitch.conf < v('pitch.gate'));
    ui.conf.firstElementChild.style.width = Math.round((isOn('pitch') ? pitch.conf : 0) * 100) + '%';
    ui.liveNote.textContent = liveText();
    ui.liveNote.hidden = src() !== 'live';
    pushSettings();
  }

  function liveText() {
    if (src() !== 'live') return '';
    if (!MV.link || !MV.link.connected) return 'The Live device is not connected (see Video mixer link). Nothing runs in the browser.';
    if (!MV.link.canAnalyse) return 'This copy of the video-mixer-link device cannot analyse: put the newer one from this folder on the track.';
    const a = MV.link.analysing;
    if (!isOn('onsets') && !isOn('pitch')) return 'Live device: nothing wanted.';
    if (!a) return 'Asking the Live device…';
    const parts = [];
    if (isOn('onsets')) parts.push(a.off && a.off.onsets ? 'transients switched off on the device' : 'transients ' + (a.onsets.length ? a.onsets.join(', ') : 'none'));
    if (isOn('pitch')) parts.push(a.off && a.off.pitch ? 'pitch switched off on the device' : a.pitch ? 'pitch' : 'no pitch');
    return 'Live device sends: ' + parts.join(' · ') + '. Nothing runs in the browser.';
  }

  // Near the load meter: each analyser's share of the audio thread, while it runs.
  let costAt = 0;
  function paintCost(force) {
    const e = ui.cost;
    if (!e) return;
    const t = performance.now();
    if (!force && t - costAt < 250) return;
    costAt = t;
    const parts = [];
    if (src() === 'live') {
      if (isOn('onsets') || isOn('pitch')) parts.push('Live: ' + [isOn('onsets') && 'onsets', isOn('pitch') && 'pitch'].filter(Boolean).join(', '));
    } else {
      for (const [k, name] of [['onsets', 'Onsets'], ['pitch', 'Pitch']]) if (eng.nodes[k]) parts.push(name + ' ' + (eng.cost[k] * 100).toFixed(1) + '%');
    }
    const text = parts.join(' · ');
    e.hidden = !text;
    if (e.textContent !== text) e.textContent = text;
  }

  // The beat dots in the top bar flash on each onset.
  let dotsLit = false;
  function flashDots() {
    const d = ui.dots || (ui.dots = document.querySelector('#tempo .beats'));
    if (!d) return;
    const t = performance.now();
    const lit = isOn('onsets') && BANDS.some((b) => t - st[b].flash < FLASH_MS);
    if (lit !== dotsLit) { dotsLit = lit; d.classList.toggle('hit', lit); }
  }

  function setOn(kind, on) {
    P.setOpt('an.' + kind, !!on);
    sync();
  }
  function setSource(s) {
    if (!SOURCES.some((x) => x[0] === s)) return;
    P.setOpt('an.src', s);
    if (ui.device) { ui.device.hidden = s !== 'input'; if (s === 'input') MV.recorder.fillInputs(ui.device, P.opt('an.device', '')); }
    sync();
  }

  P.button('an.onsets', () => setOn('onsets', !isOn('onsets')));
  P.button('an.pitch', () => setOn('pitch', !isOn('pitch')));

  // ---- tests: the same sums on the main thread ----------------------------------------------

  let dsp = null;
  // kind 'onsets' -> [{ band, t (s), strength }]; 'pitch' -> [{ t, hz, clarity }].
  // params: { <band>: { sens, gap (s), on } } for onsets.
  function offline(kind, samples, sr, params) {
    dsp = dsp || MV.analysisDsp();
    const d = kind === 'pitch' ? new dsp.Pitch(sr) : new dsp.Onsets(sr);
    if (kind === 'onsets') for (const b of BANDS) d.set(b, Object.assign({ sens: 0.5, gap: 0.05 }, params && params[b]));
    const out = [];
    for (let i = 0; i < samples.length; i += 128) for (const e of d.push(samples.subarray(i, i + 128), i)) out.push(Object.assign({}, e, { t: e.at / sr }));
    return out;
  }

  MV.analysis = {
    BANDS, SOURCES, OUTPUTS, noteName,
    // opts: { box (Setup's), cost (the span by the load meter), onBuilt }
    init(o) {
      ui.box = o.box;
      ui.cost = o.cost;
      ui.onBuilt = o.onBuilt;
      sync();
    },
    build,
    get built() { return ui.built; },
    tick,
    value,
    sync,
    setOn, setSource,
    on: isOn,
    get source() { return src(); },
    fromLive,
    offline,
    // For tests: listen to this node instead of the source (null: the source again).
    useNode(node) { eng.test = node || null; detach(); sync(); },
    node: (kind) => eng.nodes[kind],
    get context() { return eng.ctx; },
    // How many audio blocks a worklet has worked through (its last report), and its cost (0..1).
    blocks: (kind) => eng.blocks[kind],
    cost: (kind) => eng.cost[kind],
    get connected() { return !!eng.srcNode; },
    count: (band) => (st[band] ? st[band].count : 0),
    lastAt: (band) => (st[band] ? st[band].at : null),
    env: (band) => (st[band] ? st[band].env : 0),
    get pitch() { return { hz: pitch.hz, conf: pitch.conf, midi: pitch.smooth, held: pitch.held, count: pitch.count, at: pitch.at, name: pitch.smooth == null ? '' : noteName(pitch.smooth) }; },
    get note() { return note; },
    get noteText() { return ui.pitchNote ? ui.pitchNote.textContent : ''; },
    // For tests: forget what was found.
    reset() { for (const b of BANDS) Object.assign(st[b], { at: -1e9, from: 0, env: 0, count: 0, flash: -1e9 }); Object.assign(pitch, { held: null, smooth: null, conf: 0, hz: 0, at: -1e9, count: 0 }); },
  };
})();
