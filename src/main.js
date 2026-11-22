// Mixer page: layout modes, the inspector, transport, audio reactivity and MIDI,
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

  const FX = MV.effects;
  const TYPES = FX.TYPES;
  const FB = TYPES.feedback.params;
  const CLIP_ROWS = ['speed', 'bright', 'contrast', 'sat', 'hue'];
  // How many pictures a second reach the screen. 60 is smooth; lower is a choppy,
  // stop-motion look and less work for the computer.
  const FPS = { id: 'out.fps', label: 'Frame rate', min: 1, max: 60, def: 60, fmt: (v) => Math.round(v) + ' fps' };
  // Audio reactivity: three bands, each pushing a setting of its own choice by its
  // own amount (in slider travel). A band aims at a setting of an effect type and
  // pushes it on every instance of that type, on the mix and on every clip. A
  // Feedback setting is saved by its bare name ('zoom'), as before chains; any
  // other as '<type>.<setting>' ('wave.amount'). Bass keeps the old 'bassAmt' id
  // so saved MIDI mappings and automation still find it.
  const BANDS = [
    { band: 'bass', name: 'Bass', amt: 'bassAmt', target: 'bassTarget', defTarget: 'zoom', def: 0.3 },
    { band: 'mid', name: 'Mid', amt: 'midAmt', target: 'midTarget', defTarget: 'hue', def: 0 },
    { band: 'high', name: 'High', amt: 'highAmt', target: 'highTarget', defTarget: 'displace', def: 0 },
  ];
  for (const b of BANDS) {
    b.spec = { id: b.amt, label: 'Amount', min: -1, max: 1, def: b.def, fmt: (v) => v.toFixed(2) };
    b.to = b.defTarget;
  }
  // A band's aim as { type, param }.
  function aim(to) {
    const i = to.indexOf('.');
    return i < 0 ? { type: 'feedback', param: to } : { type: to.slice(0, i), param: to.slice(i + 1) };
  }
  function validAim(to) {
    if (typeof to !== 'string') return false;
    const a = aim(to);
    if (a.type === 'feedback' && to.includes('.')) return false;
    return !!TYPES[a.type] && TYPES[a.type].params.some((p) => p.id === a.param);
  }

  // What the inspector can show: the whole mix, or one clip. Each has its own
  // chain of effects (src/effects.js), each effect a card.
  const TARGETS = [{ key: 'mix', tab: 'Mix' }];
  for (let n = 1; n <= MV.clips.count; n++) TARGETS.push({ key: 'c' + n, tab: String(n), clip: n - 1 });
  const targetOf = (key) => TARGETS.find((t) => t.key === key);

  const STEP = 1 / 60;
  const values = P.values;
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
    MV.clips.setShowing(open.clips);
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

  // ---- inspector ----------------------------------------------------------

  // The selected effect card ({ target, uid } or null). Delete or Backspace puts
  // its sliders back to their defaults; Escape lets it go.
  let selCard = null;
  // The card being dragged to a new place in its chain.
  let dragging = null;

  function where(target) { return target === 'mix' ? 'the whole mix' : 'clip ' + target.slice(1); }

  function selectCard(target, uid) {
    selCard = target && uid ? { target, uid } : null;
    for (const t of TARGETS) {
      for (const inst of FX.chain(t.key)) {
        inst.card.classList.toggle('selected', !!selCard && selCard.target === t.key && selCard.uid === inst.uid);
      }
    }
  }

  function selectedInstance() { return selCard ? FX.find(selCard.target, selCard.uid) : null; }

  // One effect's card: grip, name, On, its learn dot, move and remove, then its
  // sliders (and for Dither the pattern menu).
  function effectCard(t, inst) {
    const T = TYPES[inst.type];
    const card = el('div', 'fxcard fx');
    card.dataset.uid = inst.uid;
    const head = el('div', 'fxhead');
    const grip = el('span', 'grip', '⠿');
    grip.title = 'Drag to move this effect in the chain: the picture goes through the effects from top to bottom';
    const name = el('b', '', inst.name);
    name.title = T.about + ' Click to select; Delete puts its sliders back to their defaults.';
    const on = (inst.onEl = el('button', 'btn sm', 'On'));
    on.title = inst.name + ' on ' + where(t.key);
    head.append(grip, name, on);
    const legacyClipFeedback = t.clip != null && inst.ids.on === t.key + '.fx';
    if (inst.ids.on === 'fx.master') on.id = 'fxMaster';
    if (legacyClipFeedback) {
      // The channel strip owns this switch's learn dot; this is the same switch.
      on.addEventListener('click', () => { const x = P.target(inst.ids.on); if (x) x.fire(); });
    } else {
      on.addEventListener('click', () => FX.toggle(inst));
      head.append(P.learnDot(inst.ids.on, inst.name.toLowerCase() + ' on ' + where(t.key)));
    }
    const move = (d) => {
      const c = FX.chain(t.key);
      FX.move(t.key, inst.uid, c.indexOf(inst) + d);
    };
    const up = el('button', 'btn sm mv', '↑');
    up.title = 'Earlier in the chain';
    up.addEventListener('click', () => move(-1));
    const down = el('button', 'btn sm mv', '↓');
    down.title = 'Later in the chain';
    down.addEventListener('click', () => move(1));
    const del = el('button', 'btn sm mv', '×');
    del.title = 'Remove this effect (its automation lanes and MIDI mappings wait for an effect like it)';
    del.addEventListener('click', () => FX.remove(t.key, inst.uid));
    head.append(up, down, del);
    head.addEventListener('click', (e) => {
      if (e.target.closest('button, select, input')) return;
      selectCard(t.key, inst.uid);
    });
    card.append(head);

    if (T.pattern) {
      const row = el('div', 'patrow');
      const pick = (inst.patEl = el('select'));
      pick.setAttribute('aria-label', 'Dither pattern for ' + where(t.key));
      pick.addEventListener('change', () => setPattern(inst, pick.value));
      const load = el('button', 'btn sm', 'Load…');
      load.title = 'Load pattern images: Aseprite dithering matrices, dithering strips or black-and-white brush tiles (PNG or BMP). Dropping them on the page works too.';
      load.addEventListener('click', () => { select(t.key); selectCard(t.key, inst.uid); $('patFile').click(); });
      row.append(pick, load);
      inst.patHint = el('div', 'hint pathint');
      card.append(row, inst.patHint);
    }
    for (const p of T.params) card.append(P.row(inst.ids.param(p.id)));

    // Dragging by the grip: the card becomes draggable only while the grip is held,
    // so its sliders still drag as sliders.
    grip.addEventListener('pointerdown', () => { card.draggable = true; });
    grip.addEventListener('pointerup', () => { if (!dragging) card.draggable = false; });
    card.addEventListener('dragstart', (e) => {
      if (!card.draggable) return;
      dragging = { target: t.key, uid: inst.uid };
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', inst.name);
      card.classList.add('dragging');
    });
    card.addEventListener('dragend', () => {
      card.draggable = false;
      card.classList.remove('dragging');
      dragging = null;
      for (const c of t.group.querySelectorAll('.fxcard.fx')) c.classList.remove('dropabove', 'dropbelow');
    });
    inst.card = card;
    return card;
  }

  // Where in a chain a card dropped at height y lands: before the first card
  // whose middle is below y.
  function dropIndex(t, y) {
    const cards = FX.chain(t.key).filter((x) => !(dragging && x.uid === dragging.uid)).map((x) => x.card);
    let i = 0;
    for (const c of cards) {
      const r = c.getBoundingClientRect();
      if (y > r.top + r.height / 2) i++;
    }
    return i;
  }

  function wireDrop(t) {
    t.group.addEventListener('dragover', (e) => {
      if (!dragging || dragging.target !== t.key) return;
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer.dropEffect = 'move';
      const i = dropIndex(t, e.clientY);
      const rest = FX.chain(t.key).filter((x) => x.uid !== dragging.uid);
      for (const x of FX.chain(t.key)) x.card.classList.remove('dropabove', 'dropbelow');
      if (rest[i]) rest[i].card.classList.add('dropabove');
      else if (rest.length) rest[rest.length - 1].card.classList.add('dropbelow');
    });
    t.group.addEventListener('drop', (e) => {
      if (!dragging || dragging.target !== t.key) return;
      e.preventDefault();
      e.stopPropagation();
      FX.move(t.key, dragging.uid, dropIndex(t, e.clientY));
    });
  }

  // Put a tab's effect cards in chain order, just before its Add effect menu.
  function placeCards(t) {
    for (const inst of FX.chain(t.key)) {
      if (!inst.card) effectCard(t, inst);
      t.group.insertBefore(inst.card, t.addEl);
    }
  }

  // A chain changed (src/effects.js): cards, patterns, lanes and dots follow.
  function chainChanged(key, what) {
    const t = targetOf(key);
    if (!t || !t.group) return;
    if (what.removed) {
      if (what.removed.card) what.removed.card.remove();
      fx.forget(what.removed.key);
      if (selCard && selCard.target === key && selCard.uid === what.removed.uid) selectCard(null);
    }
    placeCards(t);
    if (what.added && TYPES[what.added.type].pattern) {
      fillPatternMenu(what.added);
      setPattern(what.added, P.opt(what.added.ids.pat, MV.dither.fallback));
    }
    markDriven();
    MV.arr.refresh();
    MV.clips.repaint();
    midiHost.onMaps();
  }

  function setPattern(inst, name) {
    const pat = MV.dither.get(name) || MV.dither.get(MV.dither.fallback);
    P.setOpt(inst.ids.pat, pat.name);
    inst.patEl.value = pat.name;
    inst.patHint.textContent = MV.dither.describe(pat);
    fx.setPattern(inst.key, pat);
  }

  function ditherInstances() {
    const out = [];
    for (const t of TARGETS) for (const inst of FX.chain(t.key)) if (TYPES[inst.type].pattern) out.push(inst);
    return out;
  }

  function fillPatternMenu(inst) {
    const all = MV.dither.list();
    inst.patEl.textContent = '';
    for (const [title, user] of [['Built in', false], ['Loaded', true]]) {
      const items = all.filter((p) => p.user === user);
      if (!items.length) continue;
      const g = document.createElement('optgroup');
      g.label = title;
      for (const p of items) g.append(new Option(p.label, p.name));
      inst.patEl.append(g);
    }
  }

  // Fill every pattern menu from the pool and send each Dither its pattern.
  function fillPatterns() {
    for (const inst of ditherInstances()) {
      fillPatternMenu(inst);
      setPattern(inst, P.opt(inst.ids.pat, MV.dither.fallback));
    }
  }

  // Pattern images go into the pool; the last one becomes the pattern of the
  // selected Dither card, or else the first Dither of whatever the inspector shows.
  function loadPatterns(files) {
    const sel = selectedInstance();
    const inst = sel && TYPES[sel.type].pattern ? sel : FX.chain(selected).find((x) => TYPES[x.type].pattern) || null;
    return Promise.allSettled(files.map((f) => MV.dither.addFile(f))).then((results) => {
      const ok = results.filter((r) => r.status === 'fulfilled').map((r) => r.value);
      if (ok.length && inst) P.setOpt(inst.ids.pat, ok[ok.length - 1].name);
      fillPatterns();
      const bad = results.length - ok.length;
      if (bad && inst) inst.patHint.textContent = bad + (bad === 1 ? ' file' : ' files') + ' could not be read as a pattern.';
      return ok;
    });
  }

  function buildInspector() {
    for (const b of BANDS) P.define(b.spec);
    P.define(FPS);

    for (const t of TARGETS) {
      const tab = el('button', 'btn sm', t.tab);
      tab.title = t.key === 'mix' ? 'Effects on the whole mix' : 'Clip ' + t.tab + ': its effects and colour';
      tab.addEventListener('click', () => select(t.key));
      $('targets').append(tab);
      t.tabEl = tab;

      const group = (t.group = el('div', 'group'));
      group.hidden = true;

      // A clip's tab: its pad card (placed later), then the clip's own controls,
      // then its effects. The mix tab starts with its effects and ends with Output.
      if (t.clip != null) {
        const clip = el('div', 'fxcard');
        const h = el('div', 'fxhead');
        h.append(el('b', '', 'Clip'));
        clip.append(h);
        for (const k of CLIP_ROWS) clip.append(P.row(t.key + '.' + k));
        group.append(clip);
      }

      // The chain's cards go before the Add effect menu.
      const add = (t.addEl = el('div', 'addfx'));
      const menu = el('select');
      menu.setAttribute('aria-label', 'Add an effect to ' + where(t.key));
      menu.title = 'Add an effect at the end of the chain. The same effect can be added more than once.';
      menu.add(new Option('+ Add effect', ''));
      for (const type of FX.MENU) menu.add(new Option(TYPES[type].name, type));
      menu.addEventListener('change', () => {
        const type = menu.value;
        menu.value = '';
        if (!type) return;
        const inst = FX.add(t.key, type);
        if (inst) {
          selectCard(t.key, inst.uid);
          if (inst.card.scrollIntoView) inst.card.scrollIntoView({ block: 'nearest' });
        }
      });
      add.append(menu);
      group.append(add);
      wireDrop(t);

      if (t.key === 'mix') {
        const out = el('div', 'fxcard');
        const h = el('div', 'fxhead');
        h.append(el('b', '', 'Output'));
        out.append(h, P.row(FPS.id));
        group.append(out);
      }
      $('groups').append(group);
      placeCards(t);
    }
    FX.onChange(chainChanged);

    fillPatterns();
    placeCard(MV.clips.padChannel(MV.clips.selectedPad));

    for (const b of BANDS) {
      const strip = el('div', 'band');
      const head = el('div', 'bandrow');
      const pick = el('select');
      pick.id = b.target;
      pick.title = 'The setting ' + b.name.toLowerCase() + ' pushes, on every effect of that kind';
      for (const type of ['feedback'].concat(FX.MENU.filter((x) => x !== 'feedback'))) {
        const g = document.createElement('optgroup');
        g.label = TYPES[type].name;
        for (const p of TYPES[type].params) g.append(new Option(p.label, type === 'feedback' ? p.id : type + '.' + p.id));
        pick.append(g);
      }
      const saved = P.opt(b.target, b.defTarget);
      if (validAim(saved)) b.to = saved;
      pick.value = b.to;
      pick.addEventListener('change', () => {
        b.to = pick.value;
        P.setOpt(b.target, b.to);
        markDriven();
      });
      b.meter = el('div', 'bandmeter');
      b.meter.title = b.name + ' level';
      b.meter.append(el('i'));
      const name = el('label', '', b.name);
      name.htmlFor = b.target;
      head.append(name, pick, b.meter);
      strip.append(head, P.row(b.amt));
      $('bands').append(strip);
    }
    markDriven();

    $('reset').addEventListener('click', () => {
      const t = targetOf(selected);
      for (const inst of FX.chain(t.key)) FX.reset(t.key, inst.uid);
      if (t.clip != null) for (const k of CLIP_ROWS) P.reset(t.key + '.' + k);
      else P.reset(FPS.id);
    });

    // A click anywhere but on an effect card lets the selected card go.
    document.addEventListener('pointerdown', (e) => {
      if (selCard && !(e.target.closest && e.target.closest('.fxcard.fx'))) selectCard(null);
    }, true);

    const was = P.opt('ui.selected', 'mix');
    select(targetOf(was) ? was : 'mix');
  }

  // The selected pad's card sits at the top of its channel's tab.
  function placeCard(ch) {
    TARGETS[ch + 1].group.prepend(MV.clips.card());
  }

  function select(key) {
    if (key !== selected && selCard) selectCard(null);
    selected = key;
    P.setOpt('ui.selected', key);
    for (const t of TARGETS) {
      t.group.hidden = t.key !== key;
      t.tabEl.classList.toggle('on', t.key === key);
      if (t.clip != null) MV.clips.channel(t.clip).ui.strip.classList.toggle('selected', t.key === key);
    }
  }

  // The parts of the inspector that follow things changed elsewhere (a channel
  // strip's Feedback button, a MIDI pad, automation). Cheap enough to do every frame.
  function paintInspector() {
    for (const t of TARGETS) {
      let lit = false;
      for (const inst of FX.chain(t.key)) {
        const on = FX.isOn(inst);
        inst.onEl.classList.toggle('on', on);
        lit = lit || on;
      }
      t.tabEl.classList.toggle('lit', lit);
    }
    const t = targetOf(selected);
    const text = t.clip == null ? 'Whole mix' : 'Clip ' + t.tab + ': ' + (MV.clips.channel(t.clip).name || 'empty');
    if ($('targetName').textContent !== text) $('targetName').textContent = text;
  }

  // Sliders a band is pushing show a dot riding along the slider.
  function markDriven() {
    for (const t of TARGETS) {
      for (const inst of FX.chain(t.key)) {
        for (const p of TYPES[inst.type].params) {
          const parts = P.rowParts(inst.ids.param(p.id));
          if (parts) parts.row.classList.toggle('driven', BANDS.some((b) => { const a = aim(b.to); return a.type === inst.type && a.param === p.id; }));
        }
      }
    }
  }

  // ---- files ----------------------------------------------------------------

  function isAudio(file) {
    return file.type.startsWith('audio/') || /\.(mp3|wav|flac|m4a|aac|ogg|aif|aiff)$/i.test(file.name);
  }
  function isVideo(file) {
    return file.type.startsWith('video/') || /\.(mp4|mov|webm|m4v|mkv)$/i.test(file.name);
  }

  function isImage(file) {
    return file.type.startsWith('image/') || /\.(png|bmp|gif|webp)$/i.test(file.name);
  }

  function loadSong(file) {
    MV.audio.load(file);
    $('songName').textContent = file.name;
    $('songName').classList.add('on');
    $('stage').classList.add('loaded');
    MV.arr.setSong(file.name);
    MV.tempo.setSong(file.name); // the song's own tempo and beat 1, if it has them
  }

  // Songs go to the transport; videos go on clip pads (`at`: { pad } or { ch } for
  // where the first one goes, see MV.clips.addFiles); images are dither patterns.
  function takeFiles(files, at) {
    const videos = [];
    const images = [];
    for (const file of files) {
      if (isAudio(file)) loadSong(file);
      else if (isVideo(file)) videos.push(file);
      else if (isImage(file)) images.push(file);
    }
    if (images.length) loadPatterns(images);
    if (videos.length) {
      MV.clips.addFiles(videos, at);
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

  // What a mapped control's light on the controller shows (midi.js turns it into
  // a colour): switches bright when on and dim when off, one-press actions dim and
  // briefly bright when fired, pads and scenes as clips.js says.
  function switchState(id) {
    const def = FX.switchDefault(id); // an effect's On switch, in a chain right now
    if (def != null) return !!P.opt(id, def);
    if (/^c\d\.(bypass|solo)$/.test(id)) return !!P.opt(id, false);
    if (id === 'scene.auto') return !!P.opt(id, false);
    if (/^c\d\.loop$/.test(id)) return !!P.opt(id, true);
    if (id === 'arr.rec') return MV.arr.armed;
    if (id === 'arr.follow') return MV.arr.following;
    if (id === 'play') return playing();
    return null;
  }

  function lightOf(id) {
    if (/^(pad|scene)\.\d+$/.test(id)) return MV.clips.light(id);
    const on = switchState(id);
    if (on != null) return on ? 'on' : 'dim';
    const t = P.target(id);
    if (t && t.type === 'button') return performance.now() - P.firedAt(id) < MV.midi.flashMs ? 'on' : 'dim';
    return null; // sliders have no light
  }

  const midiHost = {
    target: (id) => P.target(id) || MV.clips.target(id),
    note: (num, device) => MV.clips.note(num, device),
    cc: (num, device) => MV.clips.cc(num, device),
    light: lightOf,

    onMaps() {
      for (const dot of document.querySelectorAll('.learn')) {
        const id = dot.dataset.learn;
        const text = MV.midi.describe(id);
        const waiting = MV.midi.learning === id;
        dot.classList.toggle('mapped', !!text && !waiting);
        dot.classList.toggle('learning', waiting);
        dot.title = waiting ? 'Move a control…' : text ? text + '. Click to unmap.' : 'MIDI learn';
      }
      MV.clips.repaint(); // the pad card shows its pad's note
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
        // A controller with an output of its own can show what its pads and buttons do.
        if (d.lights !== null) {
          const lights = el('label', 'device lights' + (d.lights ? '' : ' off'));
          lights.title = 'Light this controller\'s mapped pads and buttons to show their state';
          const box2 = el('input');
          box2.type = 'checkbox';
          box2.checked = d.lights;
          box2.addEventListener('change', () => MV.midi.setLights(d.name, box2.checked));
          lights.append(box2, el('span', 'dname', 'lights'));
          box.appendChild(lights);
        }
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
  const state = { channels: null, chain: [], order: null };

  // The chain of a target as fx.frame() wants it: [{ key, type, on, p }], with
  // each instance's settings as the sliders have them plus whatever the audio
  // bands push. The entries are kept on the instances and refilled every frame.
  function liveChain(target, lv) {
    const out = [];
    for (const inst of FX.chain(target)) {
      const T = TYPES[inst.type];
      const e = inst.entry || (inst.entry = { key: inst.key, type: inst.type, on: false, p: inst.live });
      e.on = FX.isOn(inst);
      for (const p of T.params) inst.live[p.id] = values[inst.ids.param(p.id)];
      // Pushes are in slider travel, so they follow a curved slider's feel. Bands
      // aimed at the same setting add up.
      let push = null;
      for (const b of BANDS) {
        const a = aim(b.to);
        if (a.type !== inst.type) continue;
        push = push || {};
        push[a.param] = (push[a.param] || 0) + lv[b.band] * values[b.amt];
      }
      for (const id in push) {
        const key = inst.ids.param(id);
        inst.live[id] = P.denorm(key, P.norm(key, inst.live[id]) + push[id]);
        const parts = P.rowParts(key);
        if (parts) parts.dot.style.left = P.norm(key, inst.live[id]) * 100 + '%';
      }
      out.push(e);
    }
    return out;
  }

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
    MV.tempo.tick(); // launches waiting for this beat fire before the clips tick
    MV.clips.tick();

    const lv = MV.audio.bands(dt);
    const chains = TARGETS.map((t) => liveChain(t.key, lv));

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
      for (let i = 0; i < state.channels.length; i++) state.channels[i].chain = chains[i + 1];
      state.chain = chains[0];
      state.order = MV.clips.order();
      state.beat = MV.tempo.beat();
      state.bps = MV.tempo.bpm / 60;
      // Effects that move by themselves (Wave, Strobe, VHS) run on song time while
      // the song plays, so a recorded video shows them where the song is.
      const time = MV.audio.loaded && MV.audio.playing ? MV.audio.time : steps * STEP;
      fx.frame(state, n, time, STEP);
      steps += n;
      fx.draw();
      pictures++;
    }

    for (const b of BANDS) b.meter.firstElementChild.style.width = Math.round(lv[b.band] * 100) + '%';
    paintInspector();
    drawTransport();
    MV.midi.tick();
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
    FX.init(); // the effect chains and their sliders, before anything shows them
    MV.tempo.init({ box: $('tempo') });
    MV.clips.init({ fx, pads: $('pads'), chans: $('chans'), preview: $('preview'), xfade: $('xfade'), running });
    MV.clips.onGrid = () => midiHost.onMaps(); // new rows' learn dots
    // A pad opens its channel's tab with the pad's card on top; a channel strip just the tab.
    MV.clips.onSelect = (ch, pad) => {
      if (pad != null) placeCard(ch);
      select('c' + (ch + 1));
      midiHost.onMaps();
    };
    buildInspector();
    MV.arr.init({ root: $('arrange'), repaint: () => MV.clips.repaint() });
    buildLayout();
    wireTransport();
    P.button('play', togglePlay);
    P.button('clear', () => fx.clear());

    $('stopAll').addEventListener('click', () => P.target('clips.stop').fire());
    MV.output.init({ canvas: $('out'), button: $('output'), screens: $('outScreen'), note: $('outNote') });

    $('pickSong').addEventListener('click', () => $('songFile').click());
    $('songFile').addEventListener('change', (e) => { takeFiles(Array.from(e.target.files)); e.target.value = ''; });
    $('patFile').addEventListener('change', (e) => { loadPatterns(Array.from(e.target.files)); e.target.value = ''; });

    const stage = $('stage');
    // Files dropped on the page. Effect cards and channel strips being dragged to a
    // new place are not files and are left to their own handlers.
    const ours = (e) => dragging || MV.clips.dragging || !(e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files'));
    window.addEventListener('dragover', (e) => { e.preventDefault(); if (!ours(e)) stage.classList.add('over'); });
    window.addEventListener('dragleave', () => stage.classList.remove('over'));
    window.addEventListener('drop', (e) => {
      e.preventDefault();
      if (ours(e)) { stage.classList.remove('over'); return; }
      stage.classList.remove('over');
      // Dropped on a pad: that pad gets the (first) video. On a channel strip: a new
      // pad playing on that channel.
      const pad = e.target.closest && e.target.closest('.pad');
      const chan = e.target.closest && e.target.closest('.chan');
      const at = pad ? { pad: parseInt(pad.dataset.pad, 10) } : chan ? { ch: parseInt(chan.dataset.ch, 10) } : null;
      takeFiles(Array.from(e.dataTransfer.files), at);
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

    // Delete or Backspace with an effect card selected resets that effect's
    // sliders. This listens first (capture), so the arrangement does not also
    // delete its selected block with the same key press.
    window.addEventListener('keydown', (e) => {
      if (e.metaKey || e.ctrlKey || e.altKey || !selCard) return;
      if (e.key !== 'Delete' && e.key !== 'Backspace') return;
      const tag = e.target.tagName;
      if (tag === 'SELECT' || tag === 'TEXTAREA' || (tag === 'INPUT' && e.target.type !== 'range') || e.target.isContentEditable) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      FX.reset(selCard.target, selCard.uid);
    }, true);
    window.addEventListener('keydown', (e) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const tag = e.target.tagName;
      if (tag === 'SELECT' || tag === 'TEXTAREA' || (tag === 'INPUT' && e.target.type !== 'range')) return;
      if (e.code === 'Space') { e.preventDefault(); togglePlay(); }
      else if (e.key === 'Enter') { if (tag !== 'BUTTON') { e.preventDefault(); P.target('scene.go').fire(); } }
      else if (e.key === 'o' || e.key === 'O') MV.output.toggle();
      else if (e.key === 'f' || e.key === 'F') fullscreen();
      else if (e.key === 'c' || e.key === 'C') fx.clear();
      else if (e.key === 'm' || e.key === 'M') MV.midiDebug.toggle();
      else if (e.key === 't' || e.key === 'T') P.target('tempo.tap').fire();
      else if (e.key === '1') setMode('stage');
      else if (e.key === '2') setMode('perform');
      else if (e.key === '3') setMode('arrange');
      else if (e.key === 'Escape') { MV.midi.cancelLearn(); selectCard(null); }
    });
    // Space on a focused button would also click it; the key handler above already did the job.
    window.addEventListener('keyup', (e) => {
      if (e.code === 'Space' && e.target.tagName === 'BUTTON') e.preventDefault();
    });

    MV.midi.init(midiHost);
    midiHost.onMaps();

    MV.mixer = {
      fx, values, setValue: P.set, togglePlay, takeFiles, setMode, togglePane, select, fillPatterns, selectCard,
      get selectedCard() { return selCard; },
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
