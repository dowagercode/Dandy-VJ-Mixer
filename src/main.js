// Mixer page: layout modes, the inspector, transport, bass follower and MIDI,
// wired to the render graph, the clip players and the arrangement.
(function () {
  const MV = window.MV;
  const P = MV.params;
  const $ = (id) => document.getElementById(id);

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  // Feedback settings. Values are per feedback pass (60 passes a second).
  const FB = [
    { id: 'zoom', label: 'Zoom', min: 0.9, max: 1.1, def: 1.02, fmt: (v) => '×' + v.toFixed(3) },
    { id: 'rotate', label: 'Rotate', min: -5, max: 5, def: 0.4, fmt: (v) => v.toFixed(2) + '°' },
    { id: 'hue', label: 'Hue drift', min: -0.1, max: 0.1, def: 0.01, fmt: (v) => v.toFixed(3) },
    { id: 'decay', label: 'Decay', min: 0.8, max: 1, def: 0.97, fmt: (v) => v.toFixed(3) },
    { id: 'displace', label: 'Displacement', min: 0, max: 0.05, def: 0.004, fmt: (v) => v.toFixed(4) },
    { id: 'mix', label: 'Mix', min: 0, max: 1, def: 0.85, fmt: (v) => v.toFixed(2) },
  ];
  const CLIP_ROWS = ['speed', 'bright', 'contrast', 'sat', 'hue'];
  // How many pictures a second reach the screen. 60 is smooth; lower is a choppy,
  // stop-motion look and less work for the computer.
  const FPS = { id: 'out.fps', label: 'Frame rate', min: 1, max: 60, def: 60, fmt: (v) => Math.round(v) + ' fps' };
  const BASS_AMT = { id: 'bassAmt', label: 'Amount', min: -1, max: 1, def: 0.3, fmt: (v) => v.toFixed(2) };

  // What the inspector can show: the whole mix, or one clip. Each has its own
  // effects with their own settings. Mix feedback sliders are 'zoom', 'rotate', ...;
  // clip 2's are 'c2.fb.zoom', 'c2.fb.rotate', ...
  const TARGETS = [{ key: 'mix', tab: 'Mix', prefix: '', onKey: 'fx.master', onDef: true, live: {} }];
  for (let n = 1; n <= MV.clips.count; n++) {
    TARGETS.push({ key: 'c' + n, tab: String(n), prefix: 'c' + n + '.fb.', onKey: 'c' + n + '.fx', onDef: false, live: {}, clip: n - 1 });
  }

  const STEP = 1 / 60;
  const values = P.values;
  let bassTarget = 'zoom';
  let selected = 'mix';

  function clock(t) {
    t = Math.max(0, Math.floor(t));
    return Math.floor(t / 60) + ':' + String(t % 60).padStart(2, '0');
  }

  // ---- layout modes ---------------------------------------------------------

  // A mode is a starting set of open panes. Opening or closing a pane inside a
  // mode is remembered for that mode.
  const MODES = {
    stage: { clips: false, arrange: false, inspector: false },
    perform: { clips: true, arrange: false, inspector: true },
    arrange: { clips: false, arrange: true, inspector: true },
  };
  let mode = 'perform';

  function panes() { return Object.assign({}, MODES[mode], P.opt('ui.panes.' + mode, {})); }

  function applyLayout() {
    const open = panes();
    $('clips').hidden = !open.clips;
    $('arrange').hidden = !open.arrange;
    $('console').hidden = !open.inspector;
    document.body.classList.toggle('no-inspector', !open.inspector);
    for (const b of $('modes').children) b.classList.toggle('on', b.dataset.mode === mode);
    for (const b of $('panes').children) if (b.dataset.pane) b.classList.toggle('on', !!open[b.dataset.pane]);
    MV.arr.redraw();
  }

  function setMode(m) {
    if (!MODES[m]) return;
    mode = m;
    P.setOpt('ui.mode', m);
    applyLayout();
  }

  function togglePane(name, on) {
    const open = panes();
    open[name] = on == null ? !open[name] : on;
    P.setOpt('ui.panes.' + mode, open);
    applyLayout();
  }

  function buildLayout() {
    const saved = P.opt('ui.mode', 'perform');
    if (MODES[saved]) mode = saved;
    for (const b of $('modes').children) b.addEventListener('click', () => setMode(b.dataset.mode));
    for (const b of $('panes').children) if (b.dataset.pane) b.addEventListener('click', () => togglePane(b.dataset.pane));
    $('monitor').addEventListener('click', () => MV.midiDebug.toggle());
    applyLayout();
  }

  // ---- inspector ------------------------------------------------------------

  function buildInspector() {
    for (const p of FB) {
      for (const t of TARGETS) P.define(Object.assign({}, p, { id: t.prefix + p.id }));
    }
    P.define(BASS_AMT);
    P.define(FPS);

    for (const t of TARGETS) {
      const tab = el('button', 'btn sm', t.tab);
      tab.title = t.key === 'mix' ? 'Effects on the whole mix' : 'Clip ' + t.tab + ': its effects and colour';
      tab.addEventListener('click', () => select(t.key));
      $('targets').append(tab);
      t.tabEl = tab;

      const group = (t.group = el('div', 'group'));
      group.hidden = true;

      // Effects are cards; Feedback is the first. More will stack here.
      const card = el('div', 'fxcard');
      const head = el('div', 'fxhead');
      const on = (t.onEl = el('button', 'btn sm', 'On'));
      on.title = t.key === 'mix' ? 'Feedback over the whole mix' : 'Feedback on this clip only';
      head.append(el('b', '', 'Feedback'), on);
      if (t.key === 'mix') {
        on.id = 'fxMaster';
        const toggle = () => P.setOpt(t.onKey, !P.opt(t.onKey, t.onDef));
        P.button(t.onKey, toggle);
        on.addEventListener('click', toggle);
        head.append(P.learnDot(t.onKey, 'feedback on the whole mix'));
      } else {
        // The clip strip owns this switch (and its learn dot); this is the same one.
        on.addEventListener('click', () => P.target(t.onKey).fire());
      }
      card.append(head);
      for (const p of FB) card.append(P.row(t.prefix + p.id));
      group.append(card);

      if (t.key === 'mix') {
        const out = el('div', 'fxcard');
        const h = el('div', 'fxhead');
        h.append(el('b', '', 'Output'));
        out.append(h, P.row(FPS.id));
        group.append(out);
      }
      if (t.clip != null) {
        const clip = el('div', 'fxcard');
        const h = el('div', 'fxhead');
        h.append(el('b', '', 'Clip'));
        clip.append(h);
        for (const k of CLIP_ROWS) clip.append(P.row(t.key + '.' + k));
        group.append(clip);
      }
      $('groups').append(group);
    }

    $('bassSliders').appendChild(P.row(BASS_AMT.id));
    const saved = P.opt('bassTarget', 'zoom');
    if (FB.some((p) => p.id === saved)) bassTarget = saved;
    const pick = $('bassTarget');
    for (const p of FB) pick.add(new Option(p.label, p.id));
    pick.value = bassTarget;
    pick.addEventListener('change', () => {
      bassTarget = pick.value;
      P.setOpt('bassTarget', bassTarget);
      markDriven();
    });
    markDriven();

    $('reset').addEventListener('click', () => {
      const t = TARGETS.find((x) => x.key === selected);
      for (const p of FB) P.reset(t.prefix + p.id);
      if (t.clip != null) for (const k of CLIP_ROWS) P.reset(t.key + '.' + k);
      else P.reset(FPS.id);
    });

    const was = P.opt('ui.selected', 'mix');
    select(TARGETS.some((t) => t.key === was) ? was : 'mix');
  }

  function select(key) {
    selected = key;
    P.setOpt('ui.selected', key);
    for (const t of TARGETS) {
      t.group.hidden = t.key !== key;
      t.tabEl.classList.toggle('on', t.key === key);
      if (t.clip != null) MV.clips.channel(t.clip).ui.strip.classList.toggle('selected', t.key === key);
    }
  }

  // The parts of the inspector that follow things changed elsewhere (a strip's
  // Feedback button, a pad, automation). Cheap enough to do every frame.
  function paintInspector() {
    for (const t of TARGETS) {
      const on = !!P.opt(t.onKey, t.onDef);
      t.onEl.classList.toggle('on', on);
      t.tabEl.classList.toggle('lit', on);
    }
    const t = TARGETS.find((x) => x.key === selected);
    const text = t.clip == null ? 'Whole mix' : 'Clip ' + t.tab + ': ' + (MV.clips.channel(t.clip).name || 'empty');
    if ($('targetName').textContent !== text) $('targetName').textContent = text;
  }

  function markDriven() {
    for (const t of TARGETS) {
      for (const p of FB) P.rowParts(t.prefix + p.id).row.classList.toggle('driven', p.id === bassTarget);
    }
  }

  // ---- files ----------------------------------------------------------------

  function isAudio(file) {
    return file.type.startsWith('audio/') || /\.(mp3|wav|flac|m4a|aac|ogg|aif|aiff)$/i.test(file.name);
  }
  function isVideo(file) {
    return file.type.startsWith('video/') || /\.(mp4|mov|webm|m4v|mkv)$/i.test(file.name);
  }

  function loadSong(file) {
    MV.audio.load(file);
    $('songName').textContent = file.name;
    $('songName').classList.add('on');
    $('stage').classList.add('loaded');
    MV.arr.setSong(file.name);
  }

  // Songs go to the transport; videos go to clip channels (starting at `channel` if given).
  function takeFiles(files, channel) {
    const videos = [];
    for (const file of files) {
      if (isAudio(file)) loadSong(file);
      else if (isVideo(file)) videos.push(file);
    }
    if (videos.length) {
      MV.clips.addFiles(videos, channel);
      $('stage').classList.add('loaded');
    }
  }

  // ---- transport ------------------------------------------------------------

  // With a song loaded, clips run while the song plays. Without one, Play / Pause
  // holds and releases all the clips together.
  let freeRun = true;

  function running() {
    return MV.audio.loaded ? MV.audio.playing : freeRun;
  }

  function playing() {
    return MV.audio.loaded ? MV.audio.playing : freeRun && MV.clips.any();
  }

  function togglePlay() {
    if (MV.audio.loaded) {
      if (MV.audio.playing) MV.audio.pause();
      else MV.audio.play();
    } else if (MV.clips.any()) {
      freeRun = !freeRun;
    }
  }

  let seeking = false;

  function wireTransport() {
    $('play').addEventListener('click', togglePlay);
    const seek = $('seek');
    seek.addEventListener('pointerdown', () => { seeking = true; });
    seek.addEventListener('input', () => { seeking = true; });
    seek.addEventListener('change', () => {
      MV.audio.seek(parseFloat(seek.value) * MV.audio.duration);
      seeking = false;
    });
  }

  function drawTransport() {
    $('play').textContent = playing() ? 'Pause' : 'Play';
    const d = MV.audio.duration;
    if (!seeking) $('seek').value = d ? MV.audio.time / d : 0;
    const shown = seeking ? parseFloat($('seek').value) * d : MV.audio.time;
    $('time').textContent = clock(shown) + ' / ' + clock(d);
  }

  // ---- MIDI -----------------------------------------------------------------

  const midiHost = {
    target: (id) => P.target(id),

    onMaps() {
      for (const dot of document.querySelectorAll('.learn')) {
        const id = dot.dataset.learn;
        const text = MV.midi.describe(id);
        const waiting = MV.midi.learning === id;
        dot.classList.toggle('mapped', !!text && !waiting);
        dot.classList.toggle('learning', waiting);
        dot.title = waiting ? 'Move a control…' : text ? text + '. Click to unmap.' : 'MIDI learn';
      }
    },

    onDevices() {
      const box = $('midiDevices');
      box.textContent = '';
      const status = MV.midi.status;
      if (status === 'unsupported') {
        box.textContent = 'This browser has no Web MIDI. Use Chrome, Edge or Firefox.';
        return;
      }
      if (status === 'denied') {
        box.textContent = 'MIDI access was blocked. Allow it in the site settings and reload.';
        return;
      }
      const devices = MV.midi.devices();
      if (!devices.length) {
        box.textContent = status === 'ok' ? 'No controllers plugged in.' : 'Looking for controllers…';
        return;
      }
      for (const d of devices) {
        const label = el('label', 'device' + (d.listen ? '' : ' off'));
        label.title = d.listen ? 'The engine listens to this controller' : 'The engine ignores this controller';
        const check = el('input');
        check.type = 'checkbox';
        check.checked = d.listen;
        check.addEventListener('change', () => MV.midi.setListen(d.name, check.checked));
        const act = el('span', 'act');
        act.dataset.device = d.name;
        label.append(check, el('span', 'dname', d.name), act);
        box.appendChild(label);
      }
    },

    onActivity(name) {
      for (const act of document.querySelectorAll('.act')) {
        if (act.dataset.device !== name) continue;
        act.classList.add('hit');
        clearTimeout(act._t);
        act._t = setTimeout(() => act.classList.remove('hit'), 120);
      }
    },
  };

  // ---- frame loop -----------------------------------------------------------

  let fx = null;
  let last = 0;
  let acc = 0;
  let steps = 0;
  let due = 0;       // time since the last picture was made
  let pictures = 0;  // pictures made so far
  const MAX_PASSES = 6;
  const state = { channels: null, master: true, p: TARGETS[0].live };

  // Load meter. A page cannot read the computer's real CPU use, so this measures
  // the next best thing: how much of each frame's time the page's own work takes,
  // and how many frames a second actually reach the screen.
  const meter = { work: 0, gap: 16.7, shown: 0 };

  function drawMeter(now, began, gapMs) {
    const work = performance.now() - began;
    meter.work += (work - meter.work) * 0.1;
    if (gapMs > 0 && gapMs < 1000) meter.gap += (gapMs - meter.gap) * 0.1;
    if (now - meter.shown < 250) return;
    meter.shown = now;
    const fps = 1000 / meter.gap;
    const load = P.clamp(meter.work / (1000 / 60), 0, 1);
    const bar = $('cpu');
    bar.firstElementChild.style.width = Math.round(load * 100) + '%';
    bar.classList.toggle('hot', load > 0.7 || fps < 50);
    $('cpuText').textContent = Math.round(load * 100) + '%  ' + Math.round(fps) + ' fps';
  }

  // manual: called by a test instead of by the browser's frame clock.
  function frame(now, manual) {
    const began = performance.now();
    const gapMs = now - last;
    // The first frame's timestamp can be earlier than the moment the loop was started.
    const dt = P.clamp((now - last) / 1000, 0, 0.1);
    last = now;
    acc += dt;

    MV.exporter.tick();
    MV.arr.tick();
    MV.clips.tick();

    // Each feedback gets its own settings, with the bass pushing the chosen one.
    const bass = MV.audio.bass(dt);
    const spec = P.specs[bassTarget];
    for (const t of TARGETS) {
      for (const p of FB) t.live[p.id] = values[t.prefix + p.id];
      t.live[bassTarget] = P.clamp(t.live[bassTarget] + bass * values.bassAmt * (spec.max - spec.min), spec.min, spec.max);
      P.rowParts(t.prefix + bassTarget).dot.style.left = P.norm(bassTarget, t.live[bassTarget]) * 100 + '%';
    }

    // Frame rate: below 60 a new picture is made only when one is due; in between
    // the last one stays on screen. Feedback passes that came due meanwhile are run
    // together (up to MAX_PASSES), so the effect keeps roughly its speed.
    const fps = Math.round(values[FPS.id]);
    due += dt;
    if (fps >= 60 || due >= 1 / fps) {
      due = fps >= 60 ? 0 : Math.min(due - 1 / fps, 1 / fps);
      fx.uploadSources();
      let n = 0;
      while (acc >= STEP && n < MAX_PASSES) {
        acc -= STEP;
        n++;
      }
      if (n === MAX_PASSES) acc = 0; // fell behind (slow rate or hidden tab); don't try to catch up
      state.channels = MV.clips.state();
      for (let i = 0; i < state.channels.length; i++) state.channels[i].p = TARGETS[i + 1].live;
      state.master = P.opt('fx.master', true);
      fx.frame(state, n, steps * STEP, STEP);
      steps += n;
      fx.draw();
      pictures++;
    }

    $('bassMeter').firstElementChild.style.width = Math.round(bass * 100) + '%';
    paintInspector();
    drawTransport();
    drawMeter(now, began, gapMs);
    if (manual !== true) requestAnimationFrame(frame);
  }

  // ---- start ----------------------------------------------------------------

  function start() {
    try {
      fx = MV.createFx($('out'));
    } catch (e) {
      $('error').textContent = e.message;
      $('error').hidden = false;
      return;
    }
    MV.clips.init({ fx, pane: $('strips'), running });
    MV.clips.onSelect = (i) => select('c' + (i + 1));
    buildInspector();
    MV.arr.init({ root: $('arrange'), repaint: () => MV.clips.repaint() });
    buildLayout();
    wireTransport();
    P.button('play', togglePlay);
    P.button('clear', () => fx.clear());

    $('pickSong').addEventListener('click', () => $('songFile').click());
    $('songFile').addEventListener('change', (e) => { takeFiles(Array.from(e.target.files)); e.target.value = ''; });

    const stage = $('stage');
    window.addEventListener('dragover', (e) => { e.preventDefault(); stage.classList.add('over'); });
    window.addEventListener('dragleave', () => stage.classList.remove('over'));
    window.addEventListener('drop', (e) => {
      e.preventDefault();
      stage.classList.remove('over');
      // Dropped on a clip strip: that channel gets the (first) video.
      const strip = e.target.closest && e.target.closest('.strip');
      takeFiles(Array.from(e.dataTransfer.files), strip ? parseInt(strip.dataset.ch, 10) : null);
    });

    $('clear').addEventListener('click', () => fx.clear());
    const fullscreen = () => {
      if (document.fullscreenElement) document.exitFullscreen();
      else stage.requestFullscreen().catch(() => {});
    };
    $('full').addEventListener('click', fullscreen);
    stage.addEventListener('dblclick', fullscreen);
    stage.addEventListener('click', () => select('mix'));

    document.addEventListener('click', (e) => {
      const dot = e.target.closest('.learn');
      if (dot) MV.midi.toggleLearn(dot.dataset.learn);
    });

    window.addEventListener('keydown', (e) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const tag = e.target.tagName;
      if (tag === 'SELECT' || tag === 'TEXTAREA' || (tag === 'INPUT' && e.target.type !== 'range')) return;
      if (e.code === 'Space') { e.preventDefault(); togglePlay(); }
      else if (e.key === 'f' || e.key === 'F') fullscreen();
      else if (e.key === 'c' || e.key === 'C') fx.clear();
      else if (e.key === 'm' || e.key === 'M') MV.midiDebug.toggle();
      else if (e.key === '1') setMode('stage');
      else if (e.key === '2') setMode('perform');
      else if (e.key === '3') setMode('arrange');
      else if (e.key === 'Escape') MV.midi.cancelLearn();
    });
    // Space on a focused button would also click it; the key handler above already did the job.
    window.addEventListener('keyup', (e) => {
      if (e.code === 'Space' && e.target.tagName === 'BUTTON') e.preventDefault();
    });

    MV.midi.init(midiHost);
    midiHost.onMaps();

    MV.mixer = {
      fx, values, setValue: P.set, togglePlay, takeFiles, setMode, togglePane, select,
      get steps() { return steps; },
      get pictures() { return pictures; },
      get mode() { return mode; },
      get selected() { return selected; },
      tick() { frame(performance.now(), true); }, // for tests: one frame without waiting for the browser
    };
    last = performance.now();
    requestAnimationFrame(frame);
  }

  start();
})();
