// Mixer page: layout modes, the inspector, transport, audio reactivity and MIDI,
// wired to the render graph, the clip slots, the scene and the arrangement.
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
  // An object's cards (clips.js defines the sliders): Transform, Frame, Look.
  const XFORM = MV.clips.xform;
  const FRAME_ROWS = MV.clips.frameIds;
  const FRAME_MAIN = ['frame.style', 'frame.width', 'frame.hue', 'frame.shadow'];
  const LOOK_ROWS = MV.clips.look;
  const LOOK_MAIN = ['fade', 'bright', 'contrast'];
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
    b.spec = { id: b.amt, label: b.name, min: -1, max: 1, def: b.def, fmt: (v) => v.toFixed(2) };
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

  // What the inspector can show: the whole mix, the camera, or one object (a
  // group of its own per object, all under the Object tab; 'obj' is that tab with
  // no object selected). The mix and each object have their own chain of effects
  // (src/effects.js), each effect a card.
  const TARGETS = [{ key: 'mix' }, { key: 'cam' }, { key: 'obj' }, { key: 'sel' }];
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
  // mode is remembered for that mode. Setup is a page of its own for the things
  // set once per session (controllers, Push screen, output window, tempo,
  // patterns, audio routing), so the playing modes only show what is played.
  const MODES = {
    stage: { clips: false, arrange: false, inspector: false, lfo: false, macros: false },
    perform: { clips: true, arrange: false, inspector: true, lfo: false, macros: false },
    arrange: { clips: false, arrange: true, inspector: true, lfo: false, macros: false },
    setup: { clips: false, arrange: false, inspector: false, lfo: false, macros: false },
  };
  let mode = 'perform';

  function panes() {
    if (mode === 'setup') return Object.assign({}, MODES.setup);
    return Object.assign({}, MODES[mode], P.opt('ui.panes.' + mode, {}));
  }

  function applyLayout() {
    const open = panes();
    const setup = mode === 'setup';
    $('clips').hidden = !open.clips;
    $('arrange').hidden = !open.arrange;
    $('console').hidden = !open.inspector;
    // The LFO and Macros panes share a column (src/mod.js builds them the first time one opens).
    $('lfopane').hidden = !open.lfo;
    $('macropane').hidden = !open.macros;
    $('modpane').hidden = !(open.lfo || open.macros);
    if (open.lfo || open.macros) MV.mod.build();
    $('setup').hidden = !setup;
    if (setup) MV.analysis.build(); // the transient and pitch box, made the first time Setup shows
    $('view').hidden = setup;
    // style.css lays the panes out by mode and by which are open.
    for (const m in MODES) document.body.classList.toggle('mode-' + m, m === mode);
    for (const k of ['clips', 'arrange', 'inspector']) document.body.classList.toggle('no-' + k, !open[k]);
    document.body.classList.toggle('no-mod', !(open.lfo || open.macros));
    MV.clips.setShowing(open.clips);
    for (const b of $('modes').children) b.classList.toggle('on', b.dataset.mode === mode);
    for (const b of $('panes').children) {
      if (!b.dataset.pane) continue;
      b.classList.toggle('on', !!open[b.dataset.pane]);
      b.disabled = setup;
    }
    applySizes();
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
    buildDividers();
    applyLayout();
  }

  // ---- pane dividers --------------------------------------------------------

  // Thin hit areas over the pane edges in #work, placed from the panes' own boxes
  // (so they follow panes being opened and closed, and the modes):
  //   clips      the Clips pane's right edge: its width, --clips-w (420 to 1000 px)
  //   inspector  the inspector's right edge: --inspector-w (220 to 560 px)
  //   mod        the LFO / Macros column's right edge: --mod-w (240 to 560 px)
  //   split      the arrangement's top edge: in Perform the arrangement's height
  //              (--arr-h), in Arrange the picture's height (--stage-h); each side
  //              keeps at least 120 px.
  // Sizes are saved per mode as opt 'ui.sizes.<mode>' = { clips, inspector, split }
  // in px; double-click a divider to forget its size. None in the stacked layouts.
  const DIV_MIN = 120;
  const dividers = {};
  const stacked = () => window.matchMedia('(max-width: 1100px)').matches;

  function sizes() { return Object.assign({}, P.opt('ui.sizes.' + mode, {})); }

  function setVar(name, px) {
    const st = document.documentElement.style;
    if (px == null) st.removeProperty(name);
    else st.setProperty(name, Math.round(px) + 'px');
  }

  // Saved sizes, kept within this window (a size saved on a bigger screen must not
  // squeeze the picture away); nothing is saved here.
  function applySizes() {
    const s = sizes();
    const wr = $('work').getBoundingClientRect();
    if (wr.width && s.clips != null) s.clips = Math.min(s.clips, Math.max(420, wr.width - (s.inspector || 296) - 240));
    if (wr.width && s.inspector != null) s.inspector = Math.min(s.inspector, Math.max(220, wr.width - 240));
    if (wr.height && s.split != null) s.split = Math.min(s.split, Math.max(DIV_MIN, wr.height - DIV_MIN - (mode === 'arrange' ? 60 : 0)));
    setVar('--clips-w', s.clips);
    setVar('--inspector-w', s.inspector);
    if (wr.width && s.mod != null) s.mod = Math.min(s.mod, Math.max(240, wr.width - 240));
    setVar('--mod-w', s.mod);
    const split = s.split != null && (mode === 'perform' || mode === 'arrange') ? s.split : null;
    setVar('--arr-h', mode === 'perform' ? split : null);
    setVar('--stage-h', mode === 'arrange' ? split : null);
    document.body.classList.toggle('sized-arr', mode === 'perform' && split != null);
    placeDividers();
  }

  function saveSize(key, px) {
    const s = sizes();
    if (px == null) delete s[key];
    else s[key] = Math.round(px);
    P.setOpt('ui.sizes.' + mode, s);
  }

  let placing = 0;
  function placeDividersSoon() {
    if (!placing) placing = requestAnimationFrame(() => { placing = 0; placeDividers(); });
  }

  function placeDividers() {
    if (!dividers.clips) return;
    const open = panes();
    const on = (mode === 'perform' || mode === 'arrange') && !stacked();
    const wr = $('work').getBoundingClientRect();
    const put = (d, show, r, vertical) => {
      d.hidden = !show;
      if (!show) return;
      if (vertical) Object.assign(d.style, { left: r.right - wr.left + 'px', top: r.top - wr.top + 'px', height: r.height + 'px', width: '' });
      else Object.assign(d.style, { left: r.left - wr.left + 'px', top: r.top - wr.top + 'px', width: r.width + 'px', height: '' });
    };
    put(dividers.clips, on && open.clips, $('clips').getBoundingClientRect(), true);
    put(dividers.inspector, on && open.inspector, $('console').getBoundingClientRect(), true);
    put(dividers.mod, on && (open.lfo || open.macros), $('modpane').getBoundingClientRect(), true);
    put(dividers.split, on && open.arrange, $('arrange').getBoundingClientRect(), false);
  }

  function buildDividers() {
    const work = $('work');
    for (const key of ['clips', 'inspector', 'mod', 'split']) {
      const d = document.createElement('div');
      d.className = 'divider ' + (key === 'split' ? 'h' : 'v');
      d.dataset.edge = key;
      d.hidden = true;
      d.title = (key === 'split' ? 'Drag to resize the picture and the arrangement' : key === 'clips' ? 'Drag to resize the clips pane' : key === 'mod' ? 'Drag to resize the LFO and Macros pane' : 'Drag to resize the inspector')
        + '. Double-click to reset.';
      work.append(d);
      dividers[key] = d;
      let drag = null;
      d.addEventListener('pointerdown', (e) => {
        if (e.button) return;
        e.preventDefault();
        try { d.setPointerCapture(e.pointerId); } catch (err) { /* synthetic event */ }
        const r = (id) => $(id).getBoundingClientRect();
        drag = { x: e.clientX, y: e.clientY, work: r('work') };
        if (key === 'clips') drag.w = r('clips').width;
        if (key === 'inspector') drag.w = r('console').width;
        if (key === 'mod') drag.w = r('modpane').width;
        if (key === 'split') { drag.arr = r('arrange').height; drag.stage = r('stage').height; }
        d.classList.add('active');
        document.body.classList.add('resizing', key === 'split' ? 'resizing-h' : 'resizing-v');
      });
      d.addEventListener('pointermove', (e) => {
        if (!drag) return;
        drag.px = sizeFor(key, drag, e.clientX - drag.x, e.clientY - drag.y);
        setVar(key === 'clips' ? '--clips-w' : key === 'inspector' ? '--inspector-w' : key === 'mod' ? '--mod-w' : mode === 'perform' ? '--arr-h' : '--stage-h', drag.px);
        if (key === 'split' && mode === 'perform') document.body.classList.add('sized-arr');
        placeDividers();
        MV.arr.redraw();
      });
      const end = () => {
        if (!drag) return;
        if (drag.px != null) saveSize(key, drag.px);
        drag = null;
        d.classList.remove('active');
        document.body.classList.remove('resizing', 'resizing-h', 'resizing-v');
        applySizes();
      };
      d.addEventListener('pointerup', end);
      d.addEventListener('pointercancel', end);
      d.addEventListener('dblclick', () => { saveSize(key, null); applySizes(); MV.arr.redraw(); });
    }
    const ro = new ResizeObserver(placeDividersSoon);
    for (const id of ['work', 'clips', 'console', 'modpane', 'view', 'arrange']) ro.observe($(id));
    let resizing = 0;
    window.addEventListener('resize', () => { clearTimeout(resizing); resizing = setTimeout(applySizes, 100); });
  }

  // The size a divider drag of dx, dy px asks for, kept within its limits.
  function sizeFor(key, drag, dx, dy) {
    const W = drag.work.width;
    const H = drag.work.height;
    const other = (id) => (panes()[id] ? $(id === 'inspector' ? 'console' : id).getBoundingClientRect().width : 0);
    if (key === 'clips') return P.clamp(drag.w + dx, 420, Math.max(420, Math.min(1000, W - other('inspector') - 240)));
    if (key === 'inspector') return P.clamp(drag.w + dx, 220, Math.max(220, Math.min(560, W - other('clips') - 240)));
    if (key === 'mod') return P.clamp(drag.w + dx, 240, Math.max(240, Math.min(560, W - other('clips') - other('inspector') - 240)));
    if (mode === 'perform') return P.clamp(drag.arr - dy, DIV_MIN, Math.max(DIV_MIN, H - DIV_MIN));
    return P.clamp(drag.stage + dy, DIV_MIN, Math.max(DIV_MIN, drag.stage + drag.arr - DIV_MIN));
  }

  // ---- top bar: status lights and the ⋯ menu -----------------------------

  function buildTopbar() {
    const menu = $('moreMenu');
    const btn = $('moreBtn');
    const show = (on) => {
      menu.hidden = !on;
      btn.setAttribute('aria-expanded', String(on));
      btn.classList.toggle('on', on);
    };
    btn.addEventListener('click', () => show(menu.hidden));
    // Choosing an item closes the menu (its learn dot, in map mode, does not).
    menu.addEventListener('click', (e) => { if (e.target.closest('.mitem')) show(false); });
    document.addEventListener('pointerdown', (e) => { if (!menu.hidden && !e.target.closest('#more')) show(false); });
    window.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !menu.hidden) show(false); });
    $('songMenu').addEventListener('click', () => $('songFile').click());
    $('arrSave').addEventListener('click', () => MV.arr.saveFile());
    $('arrOpen').addEventListener('click', () => MV.arr.openFile());
    $('palBtn').addEventListener('click', () => MV.palette.open());
    $('outLight').addEventListener('click', () => MV.output.toggle());
    $('recOut').addEventListener('click', () => MV.recorder.toggle());
    $('pushLight').addEventListener('click', () => setMode('setup'));
    $('liveLight').addEventListener('click', () => setMode('setup'));
  }

  // Output window and Push screen lights; link.js paints the Live light itself.
  let lightsAt = 0;
  function paintStatus(now) {
    if (now - lightsAt < 250) return;
    lightsAt = now;
    $('outLight').classList.toggle('on', MV.output.isOpen);
    const st = MV.push2.state;
    $('pushLight').classList.toggle('on', st === 'on');
    $('pushLight').classList.toggle('busy', st === 'connecting' || MV.push2.retrying);
    $('pushLight').title = 'Push screen: ' + (st === 'on' ? 'connected' : st === 'connecting' ? 'connecting…' : MV.push2.retrying ? 'waiting for Live to let go' : 'not connected') + '. Set it up in Setup.';
  }

  // ---- inspector ----------------------------------------------------------

  // The selected effect card ({ target, uid } or null). Delete or Backspace puts
  // its sliders back to their defaults; Escape lets it go.
  let selCard = null;
  // The card being dragged to a new place in its chain.
  let dragging = null;
  // Each tab shows one card open (an accordion): its main sliders, and the rest
  // behind 'more'. The others fold to a line with their name, On and a few values.
  // Saved per tab as opt 'ui.open.<tab>': an effect's uid, 'clip' or 'output'.
  const openCard = {};
  function where(target) { return target === 'mix' ? 'the whole mix' : target === 'cam' ? 'the camera' : target === 'sel' ? 'the selection' : (target[0] === 'g' ? 'group ' : 'object ') + target.slice(1); }

  function selectCard(target, uid) {
    selCard = target && uid ? { target, uid } : null;
    for (const t of TARGETS) {
      for (const inst of FX.chain(t.key)) {
        inst.card.classList.toggle('selected', !!selCard && selCard.target === t.key && selCard.uid === inst.uid);
      }
    }
    if (selCard) unfold(target, uid);
  }

  function selectedInstance() { return selCard ? FX.find(selCard.target, selCard.uid) : null; }

  // The cards of a tab that take part in the accordion (not the pad card, which
  // always shows whole at the top while its pad is selected).
  function foldCards(t) { return Array.from(t.group.querySelectorAll(':scope > .fxcard[data-uid]')); }

  // Open one card of a tab and fold the others. which: a uid, 'clip', 'output'.
  function unfold(key, which) {
    const t = targetOf(key);
    if (!t || !t.group) return;
    const cards = foldCards(t);
    if (!cards.some((c) => c.dataset.uid === which)) which = cards.length ? cards[0].dataset.uid : null;
    openCard[key] = which;
    P.setOpt('ui.open.' + key, which);
    for (const c of cards) c.classList.toggle('open', c.dataset.uid === which);
    paintCrumb();
  }

  // A card's extra sliders (past its main ones) show while 'more' is on. Kept per card.
  function setMore(card, on) {
    const more = P.opt('ui.more', {});
    on = on == null ? !card.classList.contains('more') : !!on;
    if (on) more[card.dataset.more] = true;
    else delete more[card.dataset.more];
    P.setOpt('ui.more', more);
    card.classList.toggle('more', on);
    const b = card.querySelector(':scope > .morebtn');
    if (b) b.textContent = on ? 'less' : 'more';
  }

  // Sliders into a card: the main ones first, the others in a part 'more' opens.
  // The ids are full slider ids; main is the list of those shown first.
  function fillCard(card, ids, main, moreKey) {
    // (a plugin's colour, three sliders, is one colour row: plugins.js)
    card.append(...MV.plugins.rows(ids.filter((id) => main.includes(id))));
    const rest = ids.filter((id) => !main.includes(id));
    card.dataset.more = moreKey;
    if (!rest.length) return;
    const box = el('div', 'fxmore');
    box.append(...MV.plugins.rows(rest));
    const b = el('button', 'morebtn', 'more');
    b.title = 'Show or hide this card\'s other ' + rest.length + (rest.length === 1 ? ' slider' : ' sliders');
    b.addEventListener('click', () => setMore(card));
    card.append(box, b);
    if (P.opt('ui.more', {})[moreKey]) setMore(card, true);
  }

  // A folded card's head shows its main values, e.g. "×1.020 · 0.40° · 0.970".
  function summary(ids) {
    // A plugin's colour reads as one value, '#rrggbb'.
    return ids.filter((id) => P.specs[id] && P.specs[id].part !== 's' && P.specs[id].part !== 'v')
      .map((id) => (P.specs[id].part === 'h' ? MV.plugins.colorHex(id) || '' : P.specs[id].fmt(values[id]))).join(' · ');
  }

  // One effect's card: grip, name, On, its learn dot, a summary while folded, move
  // and remove (shown on hover and when open), then its sliders (and for Dither the
  // pattern menu).
  function effectCard(t, inst) {
    if (inst.missing) return missingCard(t, inst);
    const T = TYPES[inst.type];
    const card = el('div', 'fxcard fx');
    card.dataset.uid = inst.uid;
    const head = el('div', 'fxhead');
    const grip = el('span', 'grip', '⠿');
    grip.title = 'Drag to move this effect in the chain: the picture goes through the effects from top to bottom';
    const name = el('b', '', inst.name);
    name.title = T.about + ' Click to open and select it; Delete puts its sliders back to their defaults.';
    const on = (inst.onEl = el('button', 'btn sm', 'On'));
    on.title = inst.name + ' on ' + where(t.key);
    inst.sumEl = el('span', 'fxsum');
    head.append(grip, name, on);
    if (inst.ids.on === 'fx.master') on.id = 'fxMaster';
    on.addEventListener('click', () => FX.toggle(inst));
    head.append(P.learnDot(inst.ids.on, inst.name.toLowerCase() + ' on ' + where(t.key)));
    head.append(inst.sumEl);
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
      // Only the menu: loading and removing patterns is in Setup.
      const row = el('div', 'patrow');
      const pick = (inst.patEl = el('select'));
      pick.setAttribute('aria-label', 'Dither pattern for ' + where(t.key));
      pick.addEventListener('change', () => setPattern(inst, pick.value));
      row.append(pick);
      inst.patHint = el('div', 'hint pathint');
      card.append(row, inst.patHint);
    }
    const ids = T.params.map((p) => inst.ids.param(p.id));
    inst.mainIds = (T.main || T.params.slice(0, 3).map((p) => p.id)).map((p) => inst.ids.param(p));
    fillCard(card, ids, inst.mainIds, inst.key);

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

  // A plugin effect that is not loaded (plugins.js): a card that says so, holds
  // the effect's place in the chain and keeps its settings (and its lanes and
  // mappings, which wait) until the plugin is loaded again. × removes it.
  function missingCard(t, inst) {
    const card = el('div', 'fxcard fx missing');
    card.dataset.uid = inst.uid;
    const head = el('div', 'fxhead');
    const name = el('b', '', inst.name);
    name.title = 'A plugin effect that is not loaded';
    inst.onEl = el('button', 'btn sm', 'On');
    inst.onEl.disabled = true;
    inst.sumEl = el('span', 'fxsum', 'not loaded');
    inst.mainIds = [];
    const del = el('button', 'btn sm mv', '×');
    del.title = 'Remove this effect (its settings go; its lanes and MIDI mappings wait for an effect like it)';
    del.addEventListener('click', () => FX.remove(t.key, inst.uid));
    head.append(name, inst.onEl, inst.sumEl, del);
    head.addEventListener('click', (e) => { if (!e.target.closest('button')) selectCard(t.key, inst.uid); });
    const n = Object.keys(inst.held || {}).length;
    card.append(head, el('p', 'hint', 'The plugin ' + inst.ref + ' is not loaded. Load it (Setup, Plugins, or drop its .mvplug.json on the page) and this effect comes back with its ' +
      n + (n === 1 ? ' setting' : ' settings') + ', lanes and mappings.'));
    inst.card = card;
    return card;
  }

  // The Clip and Output cards fold like effect cards, opened by a click on the head.
  function plainCard(t, uid, title, ids, main) {
    const card = el('div', 'fxcard');
    card.dataset.uid = uid;
    const head = el('div', 'fxhead');
    head.append(el('b', '', title));
    const sum = el('span', 'fxsum');
    head.append(sum);
    head.addEventListener('click', (e) => { if (!e.target.closest('button, select, input')) unfold(t.key, uid); });
    card.append(head);
    fillCard(card, ids, main, t.key + ':' + uid);
    (t.plain = t.plain || []).push({ card, sum, ids: main });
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
    if (what.replaced) {
      // A plugin came, changed or went (plugins.js): the card is made again.
      const inst = what.replaced;
      const open = inst.card && inst.card.classList.contains('open');
      if (inst.card) inst.card.remove();
      inst.card = null;
      inst.entry = null;
      fx.forget(inst.key);
      const t0 = targetOf(key);
      if (t0 && t0.group) {
        placeCards(t0);
        if (open) unfold(key, inst.uid);
      }
      if (!inst.missing && TYPES[inst.type].pattern && inst.patEl) {
        fillPatternMenu(inst);
        setPattern(inst, P.opt(inst.ids.pat, MV.dither.fallback));
      }
    }
    if (what.removed) {
      if (what.removed.card) what.removed.card.remove();
      fx.forget(what.removed.key);
      if (selCard && selCard.target === key && selCard.uid === what.removed.uid) selectCard(null);
    }
    const t = targetOf(key);
    if (!t || !t.group) return;
    placeCards(t);
    if (what.added && TYPES[what.added.type].pattern) {
      fillPatternMenu(what.added);
      setPattern(what.added, P.opt(what.added.ids.pat, MV.dither.fallback));
    }
    unfold(key, openCard[key]); // a new card folds, a removed open one hands over to the first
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

  // Fill every pattern menu from the pool and send each Dither its pattern; Setup's
  // list of loaded patterns follows.
  function fillPatterns() {
    for (const inst of ditherInstances()) {
      fillPatternMenu(inst);
      setPattern(inst, P.opt(inst.ids.pat, MV.dither.fallback));
    }
    for (const t of TARGETS) if (t.obj) fillFramePattern(t);
    for (const t of TARGETS) if (t.genPatEl && t.genPatEl.isConnected) fillGenPattern(t);
    listPatterns();
  }

  // Setup's list: each loaded pattern, what kind it was read as, and × to remove it.
  function listPatterns() {
    const box = $('patList');
    box.textContent = '';
    const mine = MV.dither.list().filter((p) => p.user);
    if (!mine.length) { box.append(el('p', 'hint', 'No patterns loaded yet: nine are built in.')); return; }
    for (const p of mine) {
      const row = el('div', 'patitem');
      const del = el('button', 'btn sm mv', '×');
      del.title = 'Remove this pattern (a Dither using it goes back to Bayer 4×4)';
      del.addEventListener('click', () => { MV.dither.remove(p.name); fillPatterns(); });
      row.append(el('span', 'dname', p.label), el('span', 'hint', MV.dither.describe(p)), del);
      box.append(row);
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

  // ---- plugins (plugins.js) ---------------------------------------------------

  // Setup's Plugins box: each plugin (name, kind, version, author, ×), its error
  // if it has one, the page-wide settings of blend and frame plugins, and the
  // plugins the chains, pads and layers ask for that are not loaded.
  function listPlugins() {
    const box = $('plugList');
    if (!box) return;
    box.textContent = '';
    const all = MV.plugins.list();
    for (const pl of all) {
      const row = el('div', 'patitem plugitem' + (pl.error ? ' bad' : ''));
      row.dataset.plugin = pl.id;
      const name = el('span', 'dname', pl.name);
      name.title = (pl.about || pl.name) + ' (' + pl.ref + ')';
      row.append(name, el('span', 'hint', pl.kind + ' · ' + pl.version + (pl.author ? ' · ' + pl.author : '') + (pl.builtin ? ' · built in' : '')));
      if (!pl.builtin) {
        const del = el('button', 'btn sm mv', '×');
        del.title = 'Remove this plugin. Effects using it keep their place and settings until it is loaded again; layers using its blend draw as Normal, frames use their built-in style.';
        del.addEventListener('click', () => MV.plugins.remove(pl.id));
        row.append(del);
      }
      box.append(row);
      if (pl.error) box.append(el('pre', 'hint plugerr', pl.error));
      if (pl.kind === 'blend' || pl.kind === 'frame') box.append(...MV.plugins.rows(pl.params.map((s) => MV.plugins.globalId(pl, s))));
    }
    const missing = missingPlugins();
    if (missing.length) box.append(el('p', 'hint plugmissing', 'Asked for but not loaded: ' + missing.join(', ') + '.'));
  }
  // What the page asks for that is not loaded: plugin effects in chains,
  // generators on pads, blend and frame plugins on objects and groups.
  function missingPlugins() {
    const out = new Set();
    for (const r of FX.pluginsUsed()) if (!MV.plugins.get(r.split('@')[0])) out.add(r);
    for (const p of MV.clips.pads) if (p && MV.clips.isGenerator(p.clip) && !MV.plugins.get(p.clip.slice(4))) out.add(p.clip.slice(4));
    for (const id of MV.clips.objectIds().concat(MV.groups.ids())) {
      const b = P.opt(id + '.blend', 0);
      if (typeof b === 'string' && !MV.plugins.get(b.slice(7))) out.add(b.slice(7));
      const f = P.opt(id + '.frame.plugin', null);
      if (f && !MV.plugins.get(f)) out.add(f);
    }
    return Array.from(out).sort();
  }
  function plugNote(text) { const n = $('plugNote'); if (n) n.textContent = text; }

  // Plugin files (Load…, or dropped on the page): each loaded, or its error said.
  function loadPluginFiles(files) {
    return MV.plugins.loadFiles(files).then((results) => {
      const lines = results.map((r) => r.error ? r.name + ': ' + r.error
        : r.plugin.name + ' ' + r.plugin.version + ' loaded (' + r.plugin.kind + ')' + (r.plugin.kind === 'generator' ? ': put it on a pad with the pad card\'s ◇ Generator menu' : ''));
      plugNote(lines.join('\n'));
      return results;
    });
  }

  // Plugins came, changed or went: every menu that lists them follows.
  function pluginsChanged() {
    for (const t of TARGETS) {
      if (t.addMenu) fillAddMenu(t.addMenu);
      if (t.obj) { fillFrameStyles(t); paintGenCard(t.key); }
    }
    for (const b of BANDS) if (b.pick) { fillBandMenu(b.pick); b.pick.value = b.to; }
    paintAims();
    markDriven();
    listPlugins();
    midiHost.onMaps();
    MV.arr.refresh();
  }

  // Audio bands. Setup has each band's setting menu and level meter; Perform has
  // the amounts under the pad grid, each with a small meter and its aim.
  function buildBands() {
    for (const b of BANDS) {
      const strip = el('div', 'band');
      const head = el('div', 'bandrow');
      const pick = el('select');
      pick.id = b.target;
      pick.title = 'The setting ' + b.name.toLowerCase() + ' pushes, on every effect of that kind';
      b.pick = pick;
      fillBandMenu(pick);
      const saved = P.opt(b.target, b.defTarget);
      if (validAim(saved)) b.to = saved;
      pick.value = b.to;
      pick.addEventListener('change', () => {
        b.to = pick.value;
        P.setOpt(b.target, b.to);
        markDriven();
        paintAims();
      });
      b.meter = el('div', 'bandmeter');
      b.meter.title = b.name + ' level';
      b.meter.append(el('i'));
      const name = el('label', '', b.name);
      name.htmlFor = b.target;
      head.append(name, pick, b.meter);
      strip.append(head);
      $('bands').append(strip);

      const amt = el('div', 'bandamt');
      b.mini = el('div', 'bandmeter mini');
      b.mini.append(el('i'));
      b.aimEl = el('span', 'bandaim');
      const foot = el('div', 'bandfoot');
      foot.append(b.mini, b.aimEl);
      amt.append(P.row(b.amt), foot);
      $('bandAmts').append(amt);
    }
    paintAims();
  }

  // A band's menu: every setting of every effect type (plugin effects too).
  function fillBandMenu(pick) {
    pick.textContent = '';
    for (const type of ['feedback'].concat(FX.MENU.filter((x) => x !== 'feedback'))) {
      const g = document.createElement('optgroup');
      g.label = TYPES[type].name;
      for (const p of TYPES[type].params) g.append(new Option(p.label, type === 'feedback' ? p.id : type + '.' + p.id));
      pick.append(g);
    }
  }

  function paintAims() {
    for (const b of BANDS) {
      const a = aim(b.to);
      const T = TYPES[a.type];
      const p = T ? T.params.find((x) => x.id === a.param) : null;
      b.aimEl.textContent = '→ ' + (T ? T.name : a.type) + ' ' + (p ? p.label : a.param);
    }
  }

  // The tab buttons: Mix, Object (the selected object's group), Camera.
  const TABS = [
    { key: 'mix', label: 'Mix', title: 'Effects on the whole picture, and Output' },
    { key: 'obj', label: 'Object', title: 'The selected object: its pad, where it is in the space, its frame, its look and its effects. Click an object in the picture or a pad to select it.' },
    { key: 'cam', label: 'Camera', title: 'The camera that looks at the scene, and the view buttons' },
  ];
  const tabEls = {};

  function tabOf(key) { return key === 'mix' || key === 'cam' ? key : 'obj'; }

  // A group (the cards under the tabs) for a target, with its chain's Add effect menu.
  function makeGroup(t, colourKey) {
    const group = (t.group = el('div', 'group'));
    group.hidden = true;
    group.dataset.target = t.key;
    group.style.setProperty('--c', MV.colours.css(colourKey)); // the selected card's edge
    $('groups').append(group);
    return group;
  }

  // The Add effect menu: the built-in effects (and built-in plugins) in their
  // order, then the plugins loaded, under "Plugins".
  const isUserPlugin = (type) => !!TYPES[type].plugin && !(MV.plugins.get(type) || {}).builtin;
  function fillAddMenu(menu) {
    menu.textContent = '';
    menu.add(new Option('+ Add effect', ''));
    for (const type of FX.MENU) if (!isUserPlugin(type)) menu.add(new Option(TYPES[type].name, type));
    const mine = FX.MENU.filter(isUserPlugin);
    if (!mine.length) return;
    const g = document.createElement('optgroup');
    g.label = 'Plugins';
    for (const type of mine) g.append(new Option(TYPES[type].name, type));
    menu.append(g);
  }

  function addMenu(t) {
    const add = (t.addEl = el('div', 'addfx'));
    const menu = el('select');
    menu.setAttribute('aria-label', 'Add an effect to ' + where(t.key));
    menu.title = 'Add an effect at the end of the chain. The same effect can be added more than once.';
    t.addMenu = menu;
    fillAddMenu(menu);
    menu.addEventListener('change', () => {
      const type = menu.value;
      menu.value = '';
      if (type) addEffect(t.key, type);
    });
    add.append(menu);
    t.group.append(add);
    wireDrop(t);
  }

  // The chroma key's controls, under Blend while the blend is Chroma key: the key
  // colour (a hue / saturation field: hue across, saturation up; its swatch; the
  // eyedropper: the next click on the picture takes the colour there, from the
  // object's own picture before the key when the click is on this object), then
  // the sliders (all learnable and automatable).
  function keyBlock(t, id) {
    const box = (t.keyEl = el('div', 'okey'));
    box.hidden = true;
    const crow = el('div', 'prow keycol');
    crow.append(el('label', '', 'Key colour'));
    const field = (t.keyField = el('canvas', 'keyfield'));
    field.width = 180;
    field.height = 36;
    field.title = 'The key colour: hue across, saturation up. Drag to choose.';
    const setFrom = (e) => {
      const r = field.getBoundingClientRect();
      P.set(id + '.key.hue', P.clamp((e.clientX - r.left) / r.width, 0, 1));
      P.set(id + '.key.sat', P.clamp(1 - (e.clientY - r.top) / r.height, 0, 1));
    };
    field.addEventListener('pointerdown', (e) => {
      if (mapping) return;
      try { field.setPointerCapture(e.pointerId); } catch (err) { /* synthetic event */ }
      setFrom(e);
      const mv = (ev) => setFrom(ev);
      const up = () => { field.removeEventListener('pointermove', mv); field.removeEventListener('pointerup', up); };
      field.addEventListener('pointermove', mv);
      field.addEventListener('pointerup', up);
    });
    const sw = (t.keySwatch = el('i', 'keyswatch'));
    const pick = (t.keyPick = el('button', 'btn sm keypick', 'Pick'));
    pick.title = 'Eyedropper: click the picture to take the key colour from it (on this object, from its picture before the key). Esc cancels.';
    pick.addEventListener('click', () => armPick(pickArmed === id ? null : id));
    crow.append(field, sw, pick);
    box.append(crow);
    for (const k of MV.clips.keyIds) box.append(P.row(id + '.' + k));
    return box;
  }

  // Paint the key field and its marker (only when the key colour changed).
  function paintKey(t) {
    const h = P.values[t.key + '.key.hue'], sa = P.values[t.key + '.key.sat'];
    const sig = h + ',' + sa;
    if (t.keySig === sig) return;
    t.keySig = sig;
    const c = t.keyField, g = c.getContext('2d');
    if (!t.keyBg) {
      const img = g.createImageData(c.width, c.height);
      for (let y = 0; y < c.height; y++) for (let x = 0; x < c.width; x++) {
        const rgb = MV.clips.hsv(x / (c.width - 1), 1 - y / (c.height - 1));
        const i = (y * c.width + x) * 4;
        img.data[i] = rgb[0] * 255; img.data[i + 1] = rgb[1] * 255; img.data[i + 2] = rgb[2] * 255; img.data[i + 3] = 255;
      }
      t.keyBg = img;
    }
    g.putImageData(t.keyBg, 0, 0);
    const x = h * (c.width - 1), y = (1 - sa) * (c.height - 1);
    g.strokeStyle = '#000';
    g.lineWidth = 3;
    g.strokeRect(x - 3, y - 3, 6, 6);
    g.strokeStyle = '#fff';
    g.lineWidth = 1;
    g.strokeRect(x - 3, y - 3, 6, 6);
    const rgb = MV.clips.hsv(h, sa).map((v) => Math.round(v * 255));
    t.keySwatch.style.background = 'rgb(' + rgb.join(',') + ')';
  }

  // The eyedropper: armed for one object; the next click on the picture samples.
  let pickArmed = null;
  function armPick(id) {
    pickArmed = id;
    for (const t of TARGETS) if (t.keyPick) t.keyPick.classList.toggle('on', t.key === id);
    $('stage').classList.toggle('picking', !!id);
  }
  function pickAt(e) {
    if (!pickArmed || e.button) return;
    const id = pickArmed;
    const r = $('out').getBoundingClientRect();
    const nx = ((e.clientX - r.left) / r.width) * 2 - 1, ny = 1 - ((e.clientY - r.top) / r.height) * 2;
    if (Math.abs(nx) > 1 || Math.abs(ny) > 1) return;
    e.preventDefault();
    e.stopPropagation();
    const hit = MV.scene.hit(nx, ny);
    const rgb = (hit && hit.id === id && fx.sampleObject(id, hit.u, hit.v)) || fx.samplePicture(nx, ny);
    const [h, sa] = MV.clips.hueSat(rgb[0], rgb[1], rgb[2]);
    P.set(id + '.key.hue', h);
    P.set(id + '.key.sat', sa);
    armPick(null);
  }

  // An object's cards: Transform (with the top-down map), Frame, Look, then its
  // effect chain. The pad card goes on top while its pad is selected.
  function addObjectTarget(id) {
    if (targetOf(id)) return;
    const t = { key: id, obj: id };
    TARGETS.push(t);
    makeGroup(t, MV.colours.keyOf(id));
    const ids = (list) => list.map((k) => id + '.' + k);

    // Always on top, never folded: Blend and Opacity (docs/SCENE.md, "Layers").
    const top = (t.topEl = el('div', 'otop'));
    const brow = el('div', 'prow');
    const bl = el('label', '', 'Blend');
    const blend = (t.blendEl = el('select'));
    blend.id = 'blend-' + id;
    bl.htmlFor = blend.id;
    blend.title = 'How this object is laid over what is under it';
    MV.clips.fillBlends(blend);
    MV.clips.setBlendMenu(blend, P.opt(id + '.blend', 0));
    blend.addEventListener('change', () => P.setOpt(id + '.blend', MV.clips.readBlend(blend.value)));
    brow.append(bl, blend);
    top.append(brow, P.row(id + '.opacity'), keyBlock(t, id));
    t.group.append(top);

    const XF = XFORM.filter((k) => k !== 'opacity');
    const xf = plainCard(t, 'transform', 'Transform', ids(XF), ids(XF));
    // The 3D switch: off, the layer is flat on the picture and Z, Rotate X and
    // Rotate Y wait (kept, not used).
    const d3row = el('div', 'd3row');
    const d3 = (t.d3El = el('button', 'btn sm', '3D'));
    d3.title = 'Off: a 2D layer, flat on the picture, stacked by the Layers list, never moved by the camera. On: a 3D layer in the space, seen through the camera.';
    d3.dataset.map = id + '.3d';
    d3.addEventListener('click', () => P.target(id + '.3d').fire());
    t.d3Note = el('span', 'hint', '2D layer: turn on 3D to use Z, Rotate X and Rotate Y');
    d3row.append(d3, P.learnDot(id + '.3d', '3D on or off for ' + where(id)), t.d3Note);
    xf.insertBefore(d3row, xf.children[1]);
    for (const k of ['z', 'rx', 'ry']) { const r = P.rowParts(id + '.' + k); if (r) r.row.classList.add('d3only'); }
    t.xfCard = xf;
    const tools = el('div', 'xtools');
    const reset = el('button', 'btn sm', 'Reset');
    reset.title = 'Put this object back in the middle, facing the camera, at scale 1 (double-click it on the picture does the same)';
    reset.addEventListener('click', () => P.target(id + '.reset').fire());
    tools.append(reset, P.learnDot(id + '.reset', 'reset ' + where(id)));
    const show = el('button', 'btn sm', 'Show');
    show.title = 'Show or hide this object (as its pad does)';
    show.addEventListener('click', () => P.target(id + '.show').fire());
    t.showEl = show;
    tools.append(show, P.learnDot(id + '.show', 'show or hide ' + where(id)));
    xf.insertBefore(tools, xf.children[2]);
    xf.append(MV.scene.mapFor(id));

    const fr = plainCard(t, 'frame', 'Frame', ids(FRAME_ROWS), ids(FRAME_MAIN));
    const on = (t.frameOn = el('button', 'btn sm', 'On'));
    on.title = 'Switch this object\'s frame on or off';
    on.addEventListener('click', () => P.set(id + '.frame.on', P.values[id + '.frame.on'] >= 0.5 ? 0 : 1));
    on.dataset.map = id + '.frame.on';
    fr.querySelector('.fxhead').insertBefore(on, fr.querySelector('.fxhead .fxsum'));
    const prow = el('div', 'patrow');
    const pick = (t.patEl = el('select'));
    pick.setAttribute('aria-label', 'Frame pattern for ' + where(id));
    pick.title = 'The dither pattern the frame\'s pixels are drawn with';
    pick.addEventListener('change', () => setFramePattern(t, pick.value));
    prow.append(pick);
    fr.insertBefore(prow, fr.children[1]);
    // A frame plugin's style instead of the built-in ones (opt '<id>.frame.plugin').
    const srow = (t.fstyleRow = el('div', 'patrow'));
    const fsel = (t.fstyleEl = el('select'));
    fsel.setAttribute('aria-label', 'Frame plugin for ' + where(id));
    fsel.title = 'A frame style from a plugin. While one is chosen the Style slider waits; choose "Built-in style" to use it again.';
    fsel.addEventListener('change', () => { if (fsel.value) P.setOpt(id + '.frame.plugin', fsel.value); else P.dropOpt(id + '.frame.plugin'); });
    srow.append(fsel);
    fr.insertBefore(srow, fr.children[2]);
    fillFrameStyles(t);

    const look = plainCard(t, 'look', 'Look', ids(LOOK_ROWS), ids(LOOK_MAIN));
    // Shape (mesh.js): the picture on a solid; its menu, model row and sliders.
    const shc = plainCard(t, 'shape', 'Shape', ids(MV.mesh.ids), ids(MV.mesh.ids));
    t.plain[t.plain.length - 1].text = () => MV.mesh.summary(id);
    MV.mesh.card(t, id, shc);

    t.group.append(xf, shc, fr, look);
    addMenu(t);
    placeCards(t);
    fillFramePattern(t);
    paintGenCard(id);
    unfold(t.key, P.opt('ui.open.' + t.key, 'transform'));
    markDriven();
  }

  // The frame plugin menu: "Built-in style", then each frame plugin (and the one
  // chosen, if its plugin is not loaded). Hidden while there is none to choose.
  function fillFrameStyles(t) {
    const sel = t.fstyleEl;
    if (!sel) return;
    const list = MV.plugins.list('frame');
    const cur = P.opt(t.key + '.frame.plugin', null);
    sel.textContent = '';
    sel.append(new Option('Built-in style', ''));
    for (const pl of list) sel.append(new Option('Plugin: ' + pl.name, pl.id));
    if (cur && !list.some((pl) => pl.id === cur)) sel.append(new Option(cur + ' (not loaded)', cur));
    sel.value = cur || '';
    t.fstyleRow.hidden = !list.length && !cur;
  }

  // An object's generator settings (when its pad holds a generator plugin): a
  // card of their own, made again when they change.
  function paintGenCard(id) {
    const t = targetOf(id);
    if (!t || !t.group) return;
    if (t.genCard) {
      t.genCard.remove();
      t.plain = (t.plain || []).filter((x) => x.card !== t.genCard);
      t.genCard = null;
    }
    const ids = MV.clips.genParams(id);
    const clip = MV.clips.clipOf(id);
    if (!ids.length && !MV.clips.isGenerator(clip)) return;
    const name = MV.clips.clipLabel(clip).replace(/^◇ /, '');
    const pl = MV.plugins.get(clip.slice(4));
    const main = pl ? pl.main.map((k) => id + '.gen.' + k) : ids.slice(0, 3);
    const card = (t.genCard = plainCard(t, 'gen', 'Generator: ' + name, ids, main));
    t.genPatEl = null;
    if (pl && pl.pattern) {
      // Its dither pattern ("pattern": true): a menu like a Dither card's, under the head.
      const row = el('div', 'patrow');
      const pick = (t.genPatEl = el('select'));
      pick.setAttribute('aria-label', 'Dither pattern for ' + name + ' on ' + where(id));
      pick.addEventListener('change', () => setGenPattern(t, pick.value));
      row.append(pick);
      t.genPatHint = el('div', 'hint pathint');
      card.querySelector('.fxhead').after(row, t.genPatHint);
      fillGenPattern(t);
    }
    if (!ids.length) card.append(el('p', 'hint', 'This generator has no settings.'));
    t.group.insertBefore(card, t.xfCard);
    unfold(t.key, openCard[t.key]);
    markDriven();
  }

  // A generator's pattern menu (opt 'o<k>.gen.pat'; clips.js hands it to fx.js).
  function fillGenPattern(t) {
    const pick = t.genPatEl;
    pick.textContent = '';
    const all = MV.dither.list();
    for (const [title, user] of [['Built in', false], ['Loaded', true]]) {
      const items = all.filter((p) => p.user === user);
      if (!items.length) continue;
      const g = document.createElement('optgroup');
      g.label = title;
      for (const p of items) g.append(new Option(p.label, p.name));
      pick.append(g);
    }
    setGenPattern(t, P.opt(t.key + '.gen.pat', MV.dither.fallback));
  }
  function setGenPattern(t, name) {
    const pat = MV.dither.get(name) || MV.dither.get(MV.dither.fallback);
    if (P.opt(t.key + '.gen.pat', null) !== pat.name) P.setOpt(t.key + '.gen.pat', pat.name);
    t.genPatEl.value = pat.name;
    t.genPatHint.textContent = MV.dither.describe(pat);
  }

  function removeObjectTarget(id) {
    const t = targetOf(id);
    if (!t) return;
    if (MV.clips.card().parentElement === t.group) $('groups').append(MV.clips.card());
    t.group.remove();
    TARGETS.splice(TARGETS.indexOf(t), 1);
    P.dropOpt('ui.open.' + id);
    if (selected === id) select('obj');
  }

  function fillFramePattern(t) {
    const pick = t.patEl;
    pick.textContent = '';
    const all = MV.dither.list();
    for (const [title, user] of [['Built in', false], ['Loaded', true]]) {
      const items = all.filter((p) => p.user === user);
      if (!items.length) continue;
      const g = document.createElement('optgroup');
      g.label = title;
      for (const p of items) g.append(new Option(p.label, p.name));
      pick.append(g);
    }
    setFramePattern(t, P.opt(t.key + '.frame.pat', P.opt('dither.pat', MV.dither.fallback)));
  }

  function setFramePattern(t, name) {
    const pat = MV.dither.get(name) || MV.dither.get(MV.dither.fallback);
    P.setOpt(t.key + '.frame.pat', pat.name);
    t.patEl.value = pat.name;
    fx.setPattern(t.key + ':frame', pat);
  }

  // A group's cards (groups.js): a note, Blend and Opacity on top, its Transform
  // (with the 3D switch, Reset and Ungroup), then its effect chain.
  function addGroupTarget(id) {
    if (targetOf(id)) return;
    const t = { key: id, grp: id };
    TARGETS.push(t);
    makeGroup(t, 'mix');
    const top = (t.topEl = el('div', 'otop'));
    t.flatNote = el('p', 'hint gnote');
    const brow = el('div', 'prow');
    const bl = el('label', '', 'Blend');
    const blend = (t.blendEl = el('select'));
    blend.id = 'blend-' + id;
    bl.htmlFor = blend.id;
    blend.title = 'How this group is laid over what is under it. Any blend but Normal draws the group as one picture.';
    MV.clips.fillBlends(blend);
    MV.clips.setBlendMenu(blend, P.opt(id + '.blend', 0));
    blend.addEventListener('change', () => P.setOpt(id + '.blend', MV.clips.readBlend(blend.value)));
    brow.append(bl, blend);
    top.append(t.flatNote, brow, P.row(id + '.opacity'));
    t.group.append(top);
    const XF = XFORM.filter((k) => k !== 'opacity').map((k) => id + '.' + k);
    const xf = plainCard(t, 'transform', 'Transform', XF, XF);
    const d3row = el('div', 'd3row');
    const d3 = (t.d3El = el('button', 'btn sm', '3D'));
    d3.title = 'Off: a 2D group, its transform flat on the picture (X, Y, Rotate Z, Scale). On: a 3D group, moved and turned in the space.';
    d3.dataset.map = id + '.3d';
    d3.addEventListener('click', () => P.target(id + '.3d').fire());
    t.d3Note = el('span', 'hint', '2D group: turn on 3D to use Z, Rotate X and Rotate Y');
    d3row.append(d3, P.learnDot(id + '.3d', '3D on or off for ' + where(id)), t.d3Note);
    xf.insertBefore(d3row, xf.children[1]);
    for (const k of ['z', 'rx', 'ry']) { const r = P.rowParts(id + '.' + k); if (r) r.row.classList.add('d3only'); }
    t.xfCard = xf;
    const tools = el('div', 'xtools');
    const reset = el('button', 'btn sm', 'Reset');
    reset.title = 'The group\'s transform back: its layers where they were when it was made';
    reset.addEventListener('click', () => P.target(id + '.reset').fire());
    const ung = el('button', 'btn sm', 'Ungroup');
    ung.title = 'Take the layers out of the group (⇧⌘G), keeping them where they are on the picture';
    ung.addEventListener('click', () => MV.layers.ungroup(id));
    tools.append(reset, P.learnDot(id + '.reset', 'reset ' + where(id)), ung);
    xf.insertBefore(tools, xf.children[2]);
    t.group.append(xf);
    addMenu(t);
    placeCards(t);
    unfold(t.key, P.opt('ui.open.' + t.key, 'transform'));
    markDriven();
  }

  function removeGroupTarget(id) {
    const t = targetOf(id);
    if (!t) return;
    t.group.remove();
    TARGETS.splice(TARGETS.indexOf(t), 1);
    P.dropOpt('ui.open.' + id);
    if (selected === id) select('obj');
  }

  // The Selection tab (several layers selected): the settings they share, set on
  // all of them at once. A setting where they differ shows "—" until it is changed.
  const SEL_LOOK = ['fade', 'bright', 'contrast', 'sat', 'hue', 'speed'];
  function selIds(objectsOnly) {
    const out = [];
    for (const id of MV.layers.selection()) {
      if (!objectsOnly) out.push(id);
      else out.push(...MV.layers.objectsOf(id));
    }
    return Array.from(new Set(out)).filter((id) => P.specs[id + '.x']);
  }
  // A slider row for setting k on every selected layer that has it.
  function multiRow(t, k, objectsOnly) {
    const row = el('div', 'mrow');
    const label = el('label', '', '');
    const out = el('output');
    const range = el('input');
    range.type = 'range';
    range.min = 0; range.max = 1; range.step = 0.001;
    range.setAttribute('aria-label', k + ' of the selection');
    range.addEventListener('input', () => {
      for (const id of selIds(objectsOnly)) {
        const pid = id + '.' + k;
        if (!P.specs[pid]) continue;
        P.set(pid, P.denorm(pid, parseFloat(range.value)));
        if (MV.midi) MV.midi.touched(pid);
      }
    });
    range.addEventListener('dblclick', () => { for (const id of selIds(objectsOnly)) if (P.specs[id + '.' + k]) P.reset(id + '.' + k); });
    row.append(label, out, range);
    (t.multi = t.multi || []).push({ k, objectsOnly, label, out, range, row });
    return row;
  }
  function multiSelect(t, k, list, objectsOnly, title) {
    const row = el('div', 'prow');
    const l = el('label', '', title);
    const s = el('select');
    s.id = 'sel-' + k;
    l.htmlFor = s.id;
    s.add(new Option('—', ''));
    for (const [v, name] of list) s.add(new Option(name, v));
    s.addEventListener('change', () => {
      if (s.value === '') return;
      for (const id of selIds(objectsOnly)) {
        if (k === 'blend') P.setOpt(id + '.blend', MV.clips.readBlend(s.value));
        else if (P.specs[id + '.' + k]) P.set(id + '.' + k, parseFloat(s.value));
      }
    });
    row.append(l, s);
    (t.msel = t.msel || []).push({ k, s, objectsOnly });
    return row;
  }
  function buildSelTarget() {
    const t = targetOf('sel');
    makeGroup(t, 'mix');
    const head = (t.headEl = el('p', 'hint selnames'));
    const tools = el('div', 'xtools');
    const grp = el('button', 'btn sm', 'Group');
    grp.title = 'Put the selected layers in a group (⌘G / Ctrl-G)';
    grp.addEventListener('click', () => P.target('layer.group').fire());
    const none = el('button', 'btn sm', 'Select none');
    none.title = 'Let the selection go (Esc on the picture)';
    none.addEventListener('click', () => MV.layers.select([]));
    tools.append(grp, none);
    const top = el('div', 'otop');
    // Blend: the menu with its groups, plus "—" for mixed.
    const bsel = multiSelect(t, 'blend', [], false, 'Blend');
    const bs = bsel.querySelector('select');
    const tmp = el('select');
    MV.clips.fillBlends(tmp);
    for (const child of Array.from(tmp.children)) bs.append(child);
    top.append(bsel, multiRow(t, 'opacity', false));
    const d3row = el('div', 'd3row');
    const d3 = (t.d3El = el('button', 'btn sm', '3D'));
    d3.title = 'Every selected layer 2D or 3D (lit: all 3D; half: some)';
    d3.addEventListener('click', () => {
      const list = selIds(false);
      const on = !list.every((id) => MV.layers.is3d(id));
      for (const id of list) MV.layers.set3d(id, on);
    });
    d3row.append(d3);
    top.append(d3row);
    t.group.append(head, tools, top, MV.sets.card()); // the Set card (sets.js)
    // Frame: on / off and style, for the objects in the selection.
    const fr = el('div', 'fxcard open selcard');
    const fh = el('div', 'fxhead');
    fh.append(el('b', '', 'Frame'));
    const fon = (t.frameOn = el('button', 'btn sm', 'On'));
    fon.title = 'Every selected object\'s frame on or off';
    fon.addEventListener('click', () => {
      const list = selIds(true);
      const on = !list.every((id) => P.values[id + '.frame.on'] >= 0.5);
      for (const id of list) P.set(id + '.frame.on', on ? 1 : 0);
    });
    fh.append(fon);
    fr.append(fh, multiSelect(t, 'frame.style', MV.clips.frameStyles.map((n, i) => [String(i), n]), true, 'Style'));
    const look = el('div', 'fxcard open selcard');
    const lh = el('div', 'fxhead');
    lh.append(el('b', '', 'Look'));
    look.append(lh);
    for (const k of SEL_LOOK) look.append(multiRow(t, k, true));
    const mp = el('div', 'fxcard open selcard');
    const mh = el('div', 'fxhead');
    mh.append(el('b', '', 'Map'));
    mp.append(mh, MV.scene.mapFor('sel'));
    t.group.append(fr, look, mp);
  }
  function paintSel(t) {
    const all = selIds(false);
    const objs = selIds(true);
    const names = all.map((id) => (MV.layers.isGroup(id) ? MV.groups.name(id) : (MV.clips.padOf(id) + 1) + ' · ' + (MV.clips.objectName(id).split(' · ')[1] || ''))).join(', ');
    const txt = all.length + ' layers selected: ' + names + '. Drag, turn and scale them together on the picture; Shift-click to add or take one away.';
    if (t.headEl.textContent !== txt) t.headEl.textContent = txt;
    const same = (vals) => vals.length && vals.every((x) => Math.abs(x - vals[0]) < 1e-6);
    for (const m of t.multi) {
      const list = (m.objectsOnly ? objs : all).filter((id) => P.specs[id + '.' + m.k]);
      const sp = list.length ? P.specs[list[0] + '.' + m.k] : null;
      if (!sp) { m.row.hidden = true; continue; }
      m.row.hidden = false;
      if (m.label.textContent !== sp.label) m.label.textContent = sp.label;
      const vals = list.map((id) => P.values[id + '.' + m.k]);
      const one = same(vals);
      const text = one ? sp.fmt(vals[0]) : '—';
      if (m.out.textContent !== text) m.out.textContent = text;
      m.row.classList.toggle('mixed', !one);
      if (document.activeElement !== m.range) {
        const nv = String(P.norm(list[0] + '.' + m.k, vals[0]));
        if (m.range.value !== nv) m.range.value = nv;
      }
    }
    for (const m of t.msel) {
      const list = (m.objectsOnly ? objs : all);
      const vals = list.map((id) => (m.k === 'blend' ? P.opt(id + '.blend', 0) : Math.round(P.values[id + '.' + m.k])));
      const v = vals.length && vals.every((x) => x === vals[0]) ? String(vals[0]) : '';
      if (m.s.value !== v && document.activeElement !== m.s) m.s.value = v;
    }
    const d3s = all.map((id) => MV.layers.is3d(id));
    t.d3El.classList.toggle('on', d3s.length > 0 && d3s.every(Boolean));
    t.d3El.classList.toggle('mixed', d3s.some(Boolean) && !d3s.every(Boolean));
    const fr = objs.map((id) => P.values[id + '.frame.on'] >= 0.5);
    t.frameOn.classList.toggle('on', fr.length > 0 && fr.every(Boolean));
    t.frameOn.classList.toggle('mixed', fr.some(Boolean) && !fr.every(Boolean));
  }

  // The selection changed (layers.js): the Object tab shows it.
  function selectionChanged(ids, prim) {
    MV.sets.selectionChanged();
    if (ids.length > 1) select('sel');
    else if (prim && MV.layers.isGroup(prim)) select(prim);
    else if (prim) { if (selected !== prim) { placeCard(prim); select(prim); } }
    else select('mix'); // nothing selected: back to the Mix, as a click on empty space always did
  }

  function buildInspector() {
    for (const b of BANDS) P.define(b.spec);
    P.define(FPS);

    for (const tb of TABS) {
      const tab = el('button', 'btn sm', tb.label);
      tab.dataset.tab = tb.key;
      tab.style.setProperty('--c', MV.colours.css('mix'));
      tab.title = tb.title;
      tab.addEventListener('click', () => select(tb.key === 'obj' ? (MV.clips.selectedObject || 'obj') : tb.key));
      $('targets').append(tab);
      tabEls[tb.key] = tab;
    }

    // The mix: its effects, then Output. The camera: its sliders and the view buttons.
    const mixT = targetOf('mix');
    makeGroup(mixT, 'mix');
    addMenu(mixT);
    const oc = plainCard(mixT, 'output', 'Output', [FPS.id], [FPS.id]);
    oc.insertBefore(MV.format.card(), oc.children[1]);
    mixT.group.append(oc);
    placeCards(mixT);
    unfold('mix', P.opt('ui.open.mix', null));

    const camT = targetOf('cam');
    makeGroup(camT, 'mix');
    const cc = plainCard(camT, 'camera', 'Camera', MV.scene.camIds, MV.scene.camIds);
    cc.insertBefore(MV.scene.viewButtons(), cc.children[1]);
    cc.insertBefore(MV.snap.controls(), cc.children[2]); // snapping while dragging objects (snap.js)
    cc.insertBefore(el('p', 'hint camnote', 'The camera moves 3D layers only: 2D layers stay flat on the picture. Turn 3D on for a layer in the Layers list or its Transform card.'), cc.children[2]);
    camT.group.append(cc);
    unfold('cam', 'camera');

    // With no object selected the Object tab says how to get one.
    const noneT = targetOf('obj');
    makeGroup(noneT, 'mix');
    noneT.group.append(el('p', 'hint', 'No object selected. Click an object in the picture, or a pad, to see its settings here.'));

    buildSelTarget();
    for (const id of MV.clips.objectIds()) addObjectTarget(id);
    for (const id of MV.groups.ids()) addGroupTarget(id);
    FX.onChange(chainChanged);

    fillPatterns();
    placeCard(MV.clips.selectedObject);
    buildBands();
    markDriven();

    $('reset').addEventListener('click', () => {
      const t = targetOf(selected);
      if (!t) return;
      for (const inst of FX.chain(t.key)) FX.reset(t.key, inst.uid);
      if (t.obj) for (const k of XFORM.concat(LOOK_ROWS, FRAME_ROWS)) { if (P.specs[t.key + '.' + k]) P.reset(t.key + '.' + k); }
      else if (t.grp) for (const k of XFORM) P.reset(t.key + '.' + k);
      else if (t.key === 'cam') MV.scene.resetCamera();
      else if (t.key === 'mix') P.reset(FPS.id);
    });

    // A click anywhere but on an effect card lets the selected card go (it stays open).
    document.addEventListener('pointerdown', (e) => {
      if (selCard && !(e.target.closest && e.target.closest('.fxcard.fx'))) selectCard(null);
    }, true);

    const was = P.opt('ui.selected', 'mix');
    select(targetOf(was) ? was : tabOf(was) === 'obj' ? (MV.clips.selectedObject || 'obj') : 'mix');
  }

  // Add an effect at the end of a tab's chain, open and select it.
  function addEffect(key, type) {
    const inst = FX.add(key, type);
    if (!inst) return null;
    selectCard(key, inst.uid);
    if (inst.card.scrollIntoView) inst.card.scrollIntoView({ block: 'nearest' });
    return inst;
  }

  // The selected pad's card sits at the top of its object's group.
  function placeCard(id) {
    const t = id && targetOf(id);
    const card = MV.clips.card();
    if (t) t.group.insertBefore(card, t.topEl ? t.topEl.nextSibling : t.group.firstChild);
    else targetOf('obj').group.append(card);
  }

  function select(key) {
    if (!targetOf(key)) key = tabOf(key) === 'obj' ? 'obj' : 'mix';
    if (key !== selected && selCard) selectCard(null);
    selected = key;
    P.setOpt('ui.selected', key);
    for (const t of TARGETS) t.group.hidden = t.key !== key;
    for (const k in tabEls) tabEls[k].classList.toggle('on', tabOf(key) === k);
    const t = targetOf(key);
    tabEls.obj.style.setProperty('--c', MV.colours.css(t.obj ? MV.colours.keyOf(t.obj) : 'mix'));
    paintCrumb();
  }

  // The breadcrumb over the cards: the tab (with its colour chip, "Object 3 ·
  // clip.mp4" for an object) › the open card.
  function paintCrumb() {
    const t = targetOf(selected);
    if (!t || !t.group) return;
    $('crumb').style.setProperty('--c', MV.colours.css(t.obj ? MV.colours.keyOf(t.obj) : 'mix'));
    const name = t.obj ? MV.clips.objectName(t.obj) : t.grp ? MV.groups.name(t.grp) : t.key === 'sel' ? 'Selection · ' + MV.layers.selection().length + ' layers' : t.key === 'cam' ? 'Camera' : t.key === 'obj' ? 'Object' : 'Mix';
    if ($('targetName').textContent !== name) { $('targetName').textContent = name; $('targetName').title = name; }
    const c = t.group.querySelector(':scope > .fxcard.open .fxhead b');
    const card = c && t.key !== 'sel' ? c.textContent : '';
    if ($('crumbCard').textContent !== card) $('crumbCard').textContent = card;
    if ($('crumbClip').textContent !== '') $('crumbClip').textContent = '';
  }

  // The parts of the inspector that follow things changed elsewhere (a MIDI pad,
  // automation, the picture's handles). Cheap enough to do every frame; the folded
  // cards' values only a few times a second.
  let sumAt = 0;
  function paintInspector(now) {
    const lit = { mix: false, obj: false, cam: false };
    for (const t of TARGETS) {
      for (const inst of FX.chain(t.key)) {
        const on = FX.isOn(inst);
        inst.onEl.classList.toggle('on', on);
        if (on && (t.key === 'mix' || t.key === selected)) lit[tabOf(t.key)] = true;
      }
      if (t.obj && t.key === selected) {
        t.frameOn.classList.toggle('on', P.values[t.key + '.frame.on'] >= 0.5);
        const shown = MV.clips.visible(t.key);
        t.showEl.classList.toggle('on', shown);
        if (t.showEl.textContent !== (shown ? 'Hide' : 'Show')) t.showEl.textContent = shown ? 'Hide' : 'Show';
        const b = String(P.opt(t.key + '.blend', 0));
        if (t.blendEl.value !== b) MV.clips.setBlendMenu(t.blendEl, b);
        const keyed = b === String(MV.clips.chromaKey);
        if (t.keyEl.hidden === keyed) t.keyEl.hidden = !keyed;
        if (keyed) paintKey(t);
        else if (pickArmed === t.key) armPick(null);
        const on3 = MV.layers.is3d(t.key);
        t.d3El.classList.toggle('on', on3);
        t.xfCard.classList.toggle('flat', !on3);
        MV.mesh.paint(t);
      }
      if (t.grp && t.key === selected) {
        const b = String(P.opt(t.key + '.blend', 0));
        if (t.blendEl.value !== b) MV.clips.setBlendMenu(t.blendEl, b);
        const on3 = MV.layers.is3d(t.key);
        t.d3El.classList.toggle('on', on3);
        t.xfCard.classList.toggle('flat', !on3);
        const why = MV.groups.flattenWhy(t.key);
        const n = MV.layers.members(t.key).length;
        const note = (why ? 'Effects flatten this group: it is drawn as one picture (because of ' + why.join(', ') + '), then laid over what is under it.'
          : 'Its ' + n + (n === 1 ? ' layer is' : ' layers are') + ' drawn in the scene under the group\'s transform. Effects flatten this group (as do a blend or opacity under 100%).');
        if (t.flatNote.textContent !== note) t.flatNote.textContent = note;
        t.flatNote.classList.toggle('on', !!why);
      }
      if (t.key === 'sel' && selected === 'sel') paintSel(t);
    }
    for (const k in tabEls) tabEls[k].classList.toggle('lit', lit[k]);
    paintCrumb();
    if (now - sumAt < 200) return;
    sumAt = now;
    const t = targetOf(selected);
    if (!t) return;
    const put = (e, text) => { if (e.textContent !== text) e.textContent = text; };
    for (const inst of FX.chain(t.key)) if (!inst.card.classList.contains('open')) put(inst.sumEl, summary(inst.mainIds));
    for (const x of t.plain || []) if (!x.card.classList.contains('open')) put(x.sum, x.text ? x.text() : summary(x.ids));
    MV.plugins.paintSwatches();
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
    songBack = !!(MV.store && MV.store.restoring);
    MV.audio.load(file);
    if (MV.store) MV.store.keepSong(file); // a copy for the next reload (store.js)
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
    const plugs = [];
    const models = [];
    for (const file of files) {
      if (MV.mesh.isModelFile(file)) models.push(file);
      else if (MV.plugins.isPluginFile(file)) plugs.push(file);
      else if (isAudio(file)) loadSong(file);
      else if (isVideo(file)) videos.push(file);
      else if (isImage(file)) images.push(file);
    }
    if (images.length) loadPatterns(images);
    if (plugs.length) loadPluginFiles(plugs);
    // A model goes onto the pad's object it was dropped on, the object under the
    // pointer on the picture, or else the selected one (mesh.js).
    if (models.length) {
      const p = at && at.pad != null ? MV.clips.pads[at.pad] : null;
      const id = p ? p.obj : (at && at.obj) || MV.clips.selectedObject;
      if (!id) MV.clips.say('Drop a model on a pad that has a clip (or select an object first): the clip\'s picture is laid onto it.');
      return MV.mesh.takeFiles(models, id || null);
    }
    if (videos.length) {
      MV.clips.addFiles(videos, at);
      $('stage').classList.add('loaded');
    }
  }

  // ---- transport ------------------------------------------------------------

  // Clips run while the transport plays: the song, or without a song file the silent
  // clock (audio.js), which Play / Pause starts and stops just the same. Until the
  // transport is first used with no song, loaded clips run freely and the clock stays
  // at 0, so dropping clips on the page shows them moving at once.
  // A song brought back by a reload (store.js) counts as no song until the transport
  // is used, so the clips are moving after a refresh as they were before it.
  let touched = false;
  let songBack = false;
  const free = () => !touched && (!MV.audio.hasSong || songBack);

  function running() {
    return MV.audio.playing || free();
  }

  function playing() {
    return MV.audio.playing || (free() && MV.clips.any());
  }

  function togglePlay() {
    // With 'Mixer transport controls Live' on, Play starts or stops Live, and the
    // song file or the silent clock follows along, so both say the same.
    const go = MV.link.pressPlay();
    const was = playing();
    touched = true;
    if (go !== null) {
      if (go) MV.audio.play(); else MV.audio.pause();
      return;
    }
    if (was) MV.audio.pause();
    else MV.audio.play();
  }

  // ---- transport keys (video editor / DAW conventions) ----------------------
  //   J / K / L   shuttle: L plays forward, each further L doubles the speed (1×, 2×, 4×);
  //               J the same backwards (audio.js reverse(): the song is silent and song
  //               time runs back, the picture and arrangement following by seeks); the
  //               other direction while shuttling starts over at 1× that way. K pauses
  //               and puts the speed back to 1×. Holding K, J / L step one frame.
  //   ] [ \       speed ×2, ÷2 (¼× to 4×), back to 1× (song keeps its pitch); with a
  //               layer selected [ ] turn it instead (scene.js)
  //   Home / End  start; end of the song (with no song, of the arrangement)
  //   , .  < >    a beat back / on; a bar (Shift). ← → a beat too, with no layer selected
  // Each is a button (MIDI-learnable, in the palette). Starting and stopping go
  // through Live as Play does when the mixer controls Live's transport.

  // Start or stop the transport, as Play / Pause would, only if it is not so already.
  function setRunning(on) {
    touched = true;
    if (MV.audio.playing === on) return;
    const go = MV.link.pressPlay();
    if (go !== null) on = go;
    if (on) MV.audio.play(); else MV.audio.pause();
  }

  const busy = () => !!MV.exporter.active; // an export plays the song at 1× forward: hands off

  let kHeld = false;
  function shuttle(d) {
    if (busy()) return;
    if (kHeld) { frameStep(d); return; }
    const A = MV.audio;
    touched = true;
    if (A.playing && A.direction === d) A.setSpeed(Math.min(4, A.speed * 2));
    else if (A.playing) { A.setSpeed(1); if (d > 0) A.play(); else A.reverse(); }
    else if (d > 0) setRunning(true);
    else A.reverse();
  }
  function shuttleStop() {
    if (busy()) return;
    setRunning(false);
    MV.audio.setSpeed(1);
  }
  function setSpeed(x) { if (!busy()) MV.audio.setSpeed(x); }

  // One frame: the output frame rate when one is set below 60, else 1/30 s.
  function frameLen() {
    const fps = Math.round(values[FPS.id]);
    return fps > 0 && fps < 60 ? 1 / fps : 1 / 30;
  }
  function seekTo(t) {
    if (busy()) return;
    MV.audio.seek(Math.max(0, Math.min(MV.audio.duration || 0, t)));
  }
  function frameStep(d) {
    if (busy()) return;
    setRunning(false);
    seekTo(MV.audio.time + d * frameLen());
  }
  // To the next beat (bar) line on the tempo's grid, as the arrangement snaps to:
  // from just past a line, back goes to that line.
  function gridStep(d, bars) {
    const bpm = MV.tempo.bpm;
    if (!(bpm > 0)) return;
    const len = (60 / bpm) * (bars ? MV.tempo.bar || 4 : 1);
    const one = MV.tempo.one || 0;
    const k = (MV.audio.time - one) / len;
    const n = d > 0 ? Math.floor(k + 1e-3) + 1 : Math.ceil(k - 1e-3) - 1;
    seekTo(one + n * len);
  }
  function toEnd() {
    seekTo(MV.audio.hasSong ? MV.audio.duration : MV.arr.end || 0);
  }

  function wireTransportKeys() {
    P.button('transport.back', () => shuttle(-1));
    P.button('transport.stop', shuttleStop);
    P.button('transport.fwd', () => shuttle(1));
    P.button('transport.frameBack', () => frameStep(-1));
    P.button('transport.frameFwd', () => frameStep(1));
    P.button('transport.faster', () => setSpeed(MV.audio.speed * 2));
    P.button('transport.slower', () => setSpeed(MV.audio.speed / 2));
    P.button('transport.speed1', () => setSpeed(1));
    P.button('transport.start', () => seekTo(0));
    P.button('transport.end', toEnd);
    P.button('transport.beatBack', () => gridStep(-1, false));
    P.button('transport.beatFwd', () => gridStep(1, false));
    P.button('transport.barBack', () => gridStep(-1, true));
    P.button('transport.barFwd', () => gridStep(1, true));
    window.addEventListener('keyup', (e) => { if (e.key === 'k' || e.key === 'K') kHeld = false; });
    window.addEventListener('blur', () => { kHeld = false; });
  }

  // The key's transport button, or null ('' for a key to swallow). With a layer
  // selected, the arrows and [ ] are the layer's (scene.js nudges and turns it), so
  // they are speed and beat keys only with nothing selected. scene.js listens first;
  // a key it used is defaultPrevented and left alone here too.
  function transportKey(e) {
    if (e.defaultPrevented) return null;
    const k = e.key;
    const layer = MV.layers.movers().length > 0;
    const slider = e.target.type === 'range'; // a focused slider's own Home / End / arrows
    if (!e.shiftKey) {
      const l = k.length === 1 ? k.toLowerCase() : k;
      if (l === 'j') return kHeld ? 'transport.frameBack' : 'transport.back';
      if (l === 'l') return kHeld ? 'transport.frameFwd' : 'transport.fwd';
      if (l === 'k') { if (!e.repeat) kHeld = true; return e.repeat ? '' : 'transport.stop'; }
      if (k === ']' && !layer) return 'transport.faster';
      if (k === '[' && !layer) return 'transport.slower';
      if (k === '\\') return 'transport.speed1';
      if (k === ',') return 'transport.beatBack';
      if (k === '.') return 'transport.beatFwd';
    }
    if (k === '<' || (k === ',' && e.shiftKey)) return 'transport.barBack';
    if (k === '>' || (k === '.' && e.shiftKey)) return 'transport.barFwd';
    if (slider) return null;
    if (k === 'Home') return 'transport.start';
    if (k === 'End') return 'transport.end';
    if ((k === 'ArrowLeft' || k === 'ArrowRight') && !e.shiftKey && !layer) {
      return k === 'ArrowLeft' ? 'transport.beatBack' : 'transport.beatFwd';
    }
    return null;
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
    // The speed, when it is not 1× forward: '2×', '½×', '◀ 1×' backwards.
    const sp = MV.audio.speed;
    const back = MV.audio.direction < 0;
    const txt = sp === 1 && !back ? '' : (back ? '◀ ' : '') + (SPEED_TXT[sp] || sp + '') + '×';
    const spEl = $('speed');
    if (spEl.textContent !== txt) { spEl.textContent = txt; spEl.hidden = !txt; }
  }
  const SPEED_TXT = { 0.25: '¼', 0.5: '½', 1: '1', 2: '2', 4: '4' };

  // ---- MIDI -----------------------------------------------------------------

  // What a mapped control's light on the controller shows (midi.js turns it into
  // a colour): switches bright when on and dim when off, one-press actions dim and
  // briefly bright when fired, pads and scenes as clips.js says.
  function switchState(id) {
    const def = FX.switchDefault(id); // an effect's On switch, in a chain right now
    if (def != null) return !!P.opt(id, def);
    if (id === 'scene.auto') return !!P.opt(id, false);
    if (id === 'scene.snap') return MV.snap.on();
    if (id === 'an.onsets' || id === 'an.pitch') return MV.analysis.on(id.slice(3));
    if (/^o\d+\.show$/.test(id)) return MV.clips.visible(id.slice(0, -5));
    if (/^o\d+\.frame\.on$/.test(id)) return P.values[id] >= 0.5;
    if (/^[og]\d+\.3d$/.test(id)) return MV.layers.is3d(id.slice(0, -3));
    if (id === 'arr.rec') return MV.arr.armed;
    if (id === 'rec.out') return MV.recorder.active;
    if (id === 'arr.follow') return MV.arr.following;
    if (id === 'arr.touch') return MV.arr.touch;
    if (id === 'arr.punch') return MV.arr.punch;
    if (id === 'arr.add') return MV.arr.adding;
    if (id === 'arr.loop') return MV.arr.loop.on;
    if (id === 'play') return playing();
    return null;
  }

  function lightOf(id) {
    if (/^(pad|scene)\.\d+$/.test(id)) return MV.clips.light(id);
    if (id.startsWith('push.')) return MV.push2.light(id);
    const on = switchState(id);
    if (on != null) return on ? 'on' : 'dim';
    const t = P.target(id);
    // Go and Next carry the 'go' colour on Push's colour buttons (colours.js).
    const ck = id === 'scene.go' || id === 'scene.next' ? '.go' : '';
    if (t && t.type === 'button') return (performance.now() - P.firedAt(id) < MV.midi.flashMs ? 'on' : 'dim') + ck;
    return null; // sliders have no light
  }

  const midiHost = {
    target: (id) => P.target(id) || MV.clips.target(id) || MV.push2.target(id),
    // Push's encoders, touch notes and the button rows by the screen (push2.js) come
    // after the pads and scene buttons; anything learned comes before both.
    note: (num, device) => MV.clips.note(num, device) || MV.push2.note(num, device),
    cc: (num, device) => MV.clips.cc(num, device) || MV.push2.cc(num, device),
    light: lightOf,

    onMaps() {
      for (const dot of document.querySelectorAll('.learn')) {
        const id = dot.dataset.learn;
        const text = MV.midi.describe(id);
        const waiting = MV.midi.learning === id;
        dot.classList.toggle('mapped', !!text && !waiting);
        dot.classList.toggle('learning', waiting);
        dot.title = waiting ? 'Move a control…' : text ? text + '. Delete unmaps it.' : 'MIDI learn: click, then move a control';
        // Map mode shows the mapping on the dot itself, small.
        const short = waiting ? '…' : MV.midi.short(id);
        if (dot.textContent !== short) dot.textContent = short;
        const ctl = controlOf(dot);
        if (ctl && ctl.dataset.map !== id) ctl.dataset.map = id;
      }
      paintMap();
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

  // ---- MIDI map mode ------------------------------------------------------

  // As in Live: the learn dots stay out of sight until map mode (M, the MIDI map
  // button, or 'ui.map' from a controller) shows every mappable control. Then a
  // click on a control (or its dot) waits for a knob or pad, Delete unmaps the
  // control clicked, and nothing else the click would do happens. Outside map
  // mode every control just works. The learning itself is midi.js's.
  let mapping = false;
  let mapSel = null; // the control last clicked in map mode

  // What a learn dot maps: the slider row it sits in, or the control just before it.
  function controlOf(dot) {
    const parent = dot.parentElement;
    if (parent && parent.classList.contains('row')) return parent;
    let e = dot.previousElementSibling;
    while (e && (e.classList.contains('learn') || e.classList.contains('grow'))) e = e.previousElementSibling;
    return e;
  }

  function setMapMode(on) {
    mapping = on == null ? !mapping : !!on;
    document.body.classList.toggle('mapping', mapping);
    $('mapBtn').classList.toggle('on', mapping);
    if (mapping) { MV.mod.setModulate(false); MV.mod.setMacroMap(false); }
    if (!mapping) {
      mapSel = null;
      MV.midi.cancelLearn();
    }
    paintMap();
  }

  // Click on a control in map mode: it waits for a controller (again: stops waiting).
  function pickForMap(id) {
    mapSel = id;
    MV.midi.learn(id);
    paintMap();
  }

  function paintMap() {
    for (const e of document.querySelectorAll('[data-map]')) {
      const id = e.dataset.map;
      e.toggleAttribute('data-mapped', !!MV.midi.short(id));
      e.toggleAttribute('data-learning', MV.midi.learning === id);
      e.toggleAttribute('data-mapsel', mapping && mapSel === id);
    }
  }

  function wireMapMode() {
    P.button('ui.map', () => setMapMode());
    $('mapBtn').addEventListener('click', () => setMapMode());
    // The id a press in map mode is for, or null to let the press through (tabs,
    // card heads, the map button itself: getting around still works).
    const hit = (e) => {
      if (!mapping || !e.target.closest || e.target.closest('#mapBtn, #palette')) return null;
      const dot = e.target.closest('.learn');
      if (dot) return dot.dataset.learn;
      const c = e.target.closest('[data-map]');
      return c ? c.dataset.map : null;
    };
    for (const type of ['pointerdown', 'mousedown', 'click', 'dblclick']) {
      document.addEventListener(type, (e) => {
        const id = hit(e);
        if (!id) return;
        e.preventDefault();
        e.stopPropagation();
        if (type === 'click') pickForMap(id);
      }, true);
    }
    // First in line (capture), so Delete unmaps instead of resetting a card or
    // deleting an arrangement block, and Escape stops waiting before anything else.
    window.addEventListener('keydown', (e) => {
      if (!mapping || typing(e)) return;
      if ((e.key === 'Delete' || e.key === 'Backspace') && mapSel) {
        e.preventDefault();
        e.stopImmediatePropagation();
        MV.midi.unmap(mapSel);
        MV.midi.cancelLearn();
        paintMap();
      } else if (e.key === 'Escape') {
        e.stopImmediatePropagation();
        if (MV.midi.learning || mapSel) { mapSel = null; MV.midi.cancelLearn(); paintMap(); }
        else setMapMode(false);
      }
    }, true);
  }

  // A key press meant for a text field, menu or the palette, not a shortcut.
  function typing(e) {
    const t = e.target;
    const tag = t.tagName;
    return tag === 'SELECT' || tag === 'TEXTAREA' || (tag === 'INPUT' && t.type !== 'range') || !!t.isContentEditable;
  }

  // ---- finding a control (the command palette) ------------------------------

  // Bring a control into view wherever it lives: the mode and pane it is in, its
  // tab, its card opened (and 'more' if it is one of the extras), scrolled to,
  // flashed, and focused so the arrow keys move it. Returns the element.
  function reveal(id) {
    const parts = P.rowParts(id);
    let e = parts ? parts.row : null;
    if (!e) {
      const dot = document.querySelector('.learn[data-learn="' + CSS.escape(id) + '"]');
      e = dot ? controlOf(dot) : document.querySelector('[data-map="' + CSS.escape(id) + '"]');
    }
    if (!e) return null;
    if (e.closest('#setup')) setMode('setup');
    else if (e.closest('#console, #clips, #arrange, #view, #modpane')) {
      if (mode === 'setup' || mode === 'stage') setMode(e.closest('#arrange') ? 'arrange' : 'perform');
      const pane = e.closest('#console') ? 'inspector' : e.closest('#clips') ? 'clips' : e.closest('#arrange') ? 'arrange' : e.closest('#lfopane') ? 'lfo' : e.closest('#macropane') ? 'macros' : null;
      if (pane && !panes()[pane]) togglePane(pane, true);
    }
    const group = e.closest('#groups .group');
    const t = group && TARGETS.find((x) => x.group === group);
    if (t) {
      select(t.key);
      const card = e.closest('.fxcard[data-uid]');
      if (card) {
        unfold(t.key, card.dataset.uid);
        if (e.closest('.fxmore')) setMore(card, true);
      }
    }
    if (e.closest('#moreMenu')) $('moreBtn').click();
    if (e.scrollIntoView) e.scrollIntoView({ block: 'nearest' });
    e.classList.remove('flash');
    void e.offsetWidth; // start the flash again
    e.classList.add('flash');
    setTimeout(() => e.classList.remove('flash'), 1400);
    const focus = parts ? parts.range : e.matches('button, select, input') ? e : e.querySelector('button, select, input');
    if (focus) focus.focus({ preventScroll: true });
    return e;
  }

  // Everything the palette can find: sliders and switches (by the names the
  // arrangement uses), pads, and actions. Built when the palette opens, so new
  // effects and pads are in it.
  const ACTIONS = [
    { label: 'New (start over)', id: 'session.new', keys: '⌥⌘N' },
    { label: 'Go: launch the cued scene', id: 'scene.go', keys: 'Enter' },
    { label: 'Next scene', id: 'scene.next' },
    { label: 'Stop all', id: 'clips.stop' },
    { label: 'Sort pads by name', id: 'clips.sort' },
    { label: 'Pads: page up', id: 'clips.pageUp', keys: 'PgUp' },
    { label: 'Pads: page down', id: 'clips.pageDown', keys: 'PgDn' },
    { label: 'Clear feedback', id: 'clear', keys: 'C' },
    { label: 'Tap tempo', id: 'tempo.tap', keys: 'T' },
    { label: 'Set beat 1', id: 'tempo.one' },
    { label: 'Play / pause', id: 'play', keys: 'Space' },
    { label: 'Transport: play backwards (again: faster)', id: 'transport.back', keys: 'J' },
    { label: 'Transport: pause, speed 1×', id: 'transport.stop', keys: 'K' },
    { label: 'Transport: play forward (again: faster)', id: 'transport.fwd', keys: 'L' },
    { label: 'Transport: frame back', id: 'transport.frameBack', keys: 'K+J' },
    { label: 'Transport: frame forward', id: 'transport.frameFwd', keys: 'K+L' },
    { label: 'Transport: double speed', id: 'transport.faster', keys: ']' },
    { label: 'Transport: half speed', id: 'transport.slower', keys: '[' },
    { label: 'Transport: speed 1×', id: 'transport.speed1', keys: '\\' },
    { label: 'Transport: go to start', id: 'transport.start', keys: 'Home' },
    { label: 'Transport: go to end', id: 'transport.end', keys: 'End' },
    { label: 'Transport: back a beat', id: 'transport.beatBack', keys: ', ←' },
    { label: 'Transport: forward a beat', id: 'transport.beatFwd', keys: '. →' },
    { label: 'Transport: back a bar', id: 'transport.barBack', keys: '<' },
    { label: 'Transport: forward a bar', id: 'transport.barFwd', keys: '>' },
    { label: 'Record arrangement', id: 'arr.rec', keys: 'R' },
    { label: 'Record output', id: 'rec.out', keys: '⇧R' },
    { label: 'Fit arrangement to screen', id: 'out.fit' },
    { label: 'Random layout (🎲: random clips, loops and arrangement)', id: 'layout.random' },
    { label: 'Undo random layout', id: 'layout.undo' },
    { label: 'Transients (onset detection) on / off', id: 'an.onsets' },
    { label: 'Pitch detection on / off', id: 'an.pitch' },
    { label: 'Follow arrangement', id: 'arr.follow' },
    { label: 'Arrangement: Latch / Touch', id: 'arr.touch' },
    { label: 'Arrangement: Punch in/out', id: 'arr.punch' },
    { label: 'Arrangement: Add pads (overdub)', id: 'arr.add' },
    { label: 'Arrangement: Loop on / off (⌘L also loops the selection)', id: 'arr.loop', keys: '⌘L' },
    { label: 'Autopilot', id: 'scene.auto' },
    { label: 'Snap objects while dragging on / off (⌘ while dragging bypasses)', id: 'scene.snap' },
    { label: 'MIDI map mode', id: 'ui.map', keys: 'M' },
    { label: 'Modulate mode (LFO)', id: 'ui.modulate', keys: '⇧L' },
    { label: 'Macro map mode', id: 'ui.macromap', keys: '⇧K' },
    { label: 'Layer: bring to front', id: 'layer.front' },
    { label: 'Layer: bring forward', id: 'layer.forward' },
    { label: 'Layer: send backward', id: 'layer.backward' },
    { label: 'Layer: send to back', id: 'layer.back' },
    { label: 'Layer: 3D on / off', id: 'layer.3d' },
    { label: 'Layers: all 2D', id: 'layer.all2d' },
    { label: 'Layers: all 3D', id: 'layer.all3d' },
    { label: 'Group objects', id: 'layer.group', keys: '⌘G' },
    { label: 'Ungroup', id: 'layer.ungroup', keys: '⇧⌘G' },
  ];
  function paletteItems() {
    const out = [];
    const taken = new Set(ACTIONS.map((a) => a.id));
    const push = (o) => out.push(Object.assign({ value: () => valueOf(o.id), mapping: () => (o.id ? MV.midi.short(o.id) : '') }, o));
    for (const a of ACTIONS) push({ label: a.label, id: a.id, keys: a.keys, kind: 'action', run: () => { const x = P.target(a.id); if (x) x.fire(); } });
    push({ label: 'Output window', kind: 'action', keys: 'O', run: () => MV.output.toggle() });
    for (const a of MV.format.ASPECTS) push({ label: 'Output format: ' + a, kind: 'action', value: () => (MV.format.aspect === a ? 'on' : ''), run: () => MV.format.set(a, null) });
    push({ label: 'Push screen: connect or let go', kind: 'action', run: () => MV.push2.press() });
    push({ label: 'Connect to Live', kind: 'action', run: () => MV.link.connect() });
    push({ label: 'Follow Live tempo', kind: 'action', value: () => (P.opt('link.follow', true) ? 'on' : 'off'),
      run: () => { P.setOpt('link.follow', !P.opt('link.follow', true)); MV.link.syncSetup(); } });
    for (const [s, name] of MV.analysis.SOURCES) {
      push({ label: 'Transients and pitch listen to: ' + name.replace('…', ''), kind: 'action', value: () => (MV.analysis.source === s ? 'on' : ''), run: () => MV.analysis.setSource(s) });
    }
    push({ label: 'Fullscreen', kind: 'action', keys: 'F', run: fullscreen });
    push({ label: 'LFO pane', kind: 'action', run: () => { if (mode === 'setup') setMode('perform'); togglePane('lfo'); } });
    push({ label: 'Macros pane', kind: 'action', run: () => { if (mode === 'setup') setMode('perform'); togglePane('macros'); } });
    push({ label: 'MIDI monitor', kind: 'action', keys: '⇧M', run: () => MV.midiDebug.toggle() });
    push({ label: 'Performance panel (frame times, per-object cost, hints)', kind: 'action', keys: '⇧D', value: () => (MV.perf.open ? 'on' : ''), run: () => MV.perf.toggle() });
    push({ label: 'Load song…', kind: 'action', run: () => $('songFile').click() });
    push({ label: 'Save arrangement', kind: 'action', run: () => MV.arr.saveFile() });
    push({ label: 'Open arrangement…', kind: 'action', run: () => MV.arr.openFile() });
    push({ label: 'Reset this tab', kind: 'action', run: () => $('reset').click() });
    push({ label: 'Reload plugins', kind: 'action', run: reloadPlugins });
    push({ label: 'Load plugin…', kind: 'action', run: () => $('plugFile').click() });
    for (const pl of MV.plugins.generators()) {
      push({ label: 'Add generator: ' + pl.name + ' to pad ' + (MV.clips.selectedPad + 1), kind: 'action', run: () => MV.clips.addGenerator(pl.id, MV.clips.selectedPad) });
    }
    [['stage', 'Stage', '1'], ['perform', 'Perform', '2'], ['arrange', 'Arrange', '3'], ['setup', 'Setup', '4']]
      .forEach(([m, name, k]) => push({ label: 'Mode: ' + name, kind: 'action', keys: k, run: () => setMode(m) }));
    const tab = targetOf(selected);
    if (tab && (tab.key === 'mix' || tab.obj || tab.grp)) {
      for (const type of FX.MENU) {
        push({ label: 'Add effect: ' + TYPES[type].name + ' to ' + (tab.obj ? 'Object ' + tab.obj.slice(1) : tab.grp ? MV.groups.name(tab.grp) : 'Mix'), kind: 'action',
          run: () => { if (mode === 'setup' || mode === 'stage') setMode('perform'); if (!panes().inspector) togglePane('inspector', true); addEffect(selected, type); } });
      }
    }
    for (const [v, name] of [['front', 'Front'], ['top', 'Top'], ['side', 'Side'], ['reset', 'Reset']]) {
      push({ label: 'Camera: ' + name + ' view', kind: 'action', run: () => MV.scene.view(v) });
    }
    for (const id of Object.keys(P.specs)) if (P.rowParts(id)) push({ label: MV.arr.label(id), id, kind: 'slider' });
    for (const dot of document.querySelectorAll('.learn')) {
      const id = dot.dataset.learn;
      if (taken.has(id) || P.specs[id]) continue;
      taken.add(id);
      push({ label: FX.label(id) || (MV.arr.label(id) !== id && MV.arr.label(id)) || sentence(dot.getAttribute('aria-label').replace(/^MIDI learn: /, '')), id, kind: 'switch' });
    }
    for (let i = 0; i < MV.clips.pads.length; i++) {
      const p = MV.clips.pads[i];
      push({ label: 'Pad ' + (i + 1) + (p ? ' · ' + p.clip : ''), id: 'pad.' + (i + 1), kind: 'pad' });
    }
    return out;
  }
  function reloadPlugins() {
    const errs = MV.plugins.reload();
    plugNote(errs.length ? errs.join('\n') : 'Plugins reloaded: ' + MV.plugins.list().length + '.');
    return errs;
  }

  function sentence(t) { return t.charAt(0).toUpperCase() + t.slice(1); }

  // A control's value as the palette shows it: a slider's text, a switch on / off.
  function valueOf(id) {
    if (!id) return '';
    if (P.specs[id]) return P.specs[id].fmt(values[id]);
    const on = switchState(id);
    return on == null ? '' : on ? 'on' : 'off';
  }

  function fullscreen() {
    if (document.fullscreenElement) document.exitFullscreen();
    else $('stage').requestFullscreen().catch(() => {});
  }

  // ---- frame loop -----------------------------------------------------------

  let fx = null;
  let outCanvas = null;
  let last = 0;
  let acc = 0;
  let steps = 0;
  let due = 0;       // time since the last picture was made
  let pictures = 0;  // pictures made so far
  const MAX_PASSES = 6;
  const state = { objects: null, chain: [], camera: null };

  // The audio bands are modulation sources (src/mod.js): each pushes its setting on
  // every effect of that kind by its level times its amount, in slider travel, so
  // it follows a curved slider's feel. Bands aimed at the same setting add up, and
  // add to the LFOs and macros.
  function pushBands(lv) {
    for (const b of BANDS) {
      const a = aim(b.to);
      const k = lv[b.band] * values[b.amt];
      for (const t of TARGETS) for (const inst of FX.chain(t.key)) if (inst.type === a.type) MV.mod.push(inst.ids.param(a.param), k);
    }
  }

  // The chain of a target as fx.frame() wants it: [{ key, type, on, p }], with
  // each instance's settings as they are this frame (the sliders plus whatever
  // modulates them). The entries are kept on the instances and refilled every frame.
  function liveChain(target) {
    const out = [];
    for (const inst of FX.chain(target)) {
      const T = TYPES[inst.type];
      const e = inst.entry || (inst.entry = { key: inst.key, type: inst.type, on: false, p: inst.live });
      e.on = FX.isOn(inst);
      for (const p of T.params) inst.live[p.id] = values[inst.ids.param(p.id)];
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
    // The performance panel (perf.js), only while it is open: where the frame's time goes.
    const pf = MV.perf.on ? MV.perf : null;
    if (pf) pf.begin(now, manual === true, began);
    const gapMs = now - last;
    // The first frame's timestamp can be earlier than the moment the loop was started.
    const dt = P.clamp((now - last) / 1000, 0, 0.1);
    last = now;
    acc += dt;

    MV.exporter.tick();
    MV.recorder.tick();
    if (pf) pf.go('arrangement');
    MV.arr.tick();
    MV.tempo.tick(); // launches waiting for this beat fire before the clips tick
    if (pf) pf.go('clips');
    MV.clips.tick();
    if (pf) pf.go('analysis');
    MV.analysis.tick(); // transient envelopes and the pitch, before the modulation reads them
    if (pf) pf.go('mod');

    const lv = MV.audio.bands(dt);
    pushBands(lv);
    MV.mod.tick(dt); // LFOs, macros and the bands: every modulated slider's value for this frame
    const chains = {};
    for (const t of TARGETS) chains[t.key] = liveChain(t.key);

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
      if (pf) pf.go('state');
      state.objects = MV.clips.state();
      // Groups (groups.js): each object where its groups put it, and the tree to draw.
      const R = MV.groups.resolve();
      for (const s of state.objects) {
        s.chain = chains[s.id] || [];
        const L = R.local.get(s.id);
        if (L) { const o = L.state; s.x = o.x; s.y = o.y; s.z = o.z; s.rx = o.rx; s.ry = o.ry; s.rz = o.rz; s.scale = o.scale; s.d3 = L.d3; }
        s.shape = MV.mesh.state(s.id); // a solid instead of the flat card (mesh.js), or null
      }
      const withChains = (list) => { for (const e of list) if (typeof e !== 'string') { e.chain = chains[e.group] || []; withChains(e.children); } };
      withChains(R.tree);
      state.tree = R.tree;
      state.chain = chains.mix;
      state.camera = MV.scene.camera();
      state.order = MV.layers.order();
      state.beat = MV.tempo.beat();
      state.bps = MV.tempo.bpm / 60;
      state.bpb = MV.tempo.bar; // beats in a bar, and the audio bands, for plugins' uBar and uBass/uMid/uHigh
      state.bands = lv;
      // Effects that move by themselves (Wave, Strobe, VHS) run on song time while
      // the transport plays, so a recorded video shows them where the song is.
      const time = MV.audio.playing ? MV.audio.time : steps * STEP;
      fx.frame(state, n, time, STEP);
      steps += n;
      if (pf) pf.go('present');
      fx.draw();
      if (pf) pf.go('ui');
      MV.randomize.tick(); // a random layout fits again once its objects have drawn (randomize.js)
      if (pf) pf.go('push');
      MV.push2.grab(outCanvas); // the Push screen's copy, only while it wants one
      pictures++;
    }
    if (pf) pf.go('ui');
    MV.scene.paint(); // the selection outline and handles over the picture (never in it)
    MV.layers.paint();

    for (const b of BANDS) {
      const w = Math.round(lv[b.band] * 100) + '%';
      b.meter.firstElementChild.style.width = w;
      b.mini.firstElementChild.style.width = w;
    }
    paintInspector(now);
    paintStatus(now);
    drawTransport();
    MV.midi.tick();
    drawMeter(now, began, gapMs);
    if (pf) pf.end();
    if (manual !== true) {
      MV.keepalive.frame();
      requestAnimationFrame(frame);
    }
  }

  // ---- start ----------------------------------------------------------------

  function start() {
    try {
      outCanvas = $('out');
      fx = MV.createFx(outCanvas);
    } catch (e) {
      $('error').textContent = e.message;
      $('error').hidden = false;
      return;
    }
    MV.plugins.attach(fx); // plugins compile now that there is a GL context (plugins.js)
    FX.init(); // the effect chains and their sliders, before anything shows them
    MV.tempo.init({ box: $('tempo'), setup: $('tempoSetup') });
    MV.link.init({ light: $('liveLight'), box: $('linkSetup') });
    MV.clips.init({ fx, pads: $('pads'), preview: $('preview'), note: $('clipsNote'), running });
    MV.clips.onGrid = () => midiHost.onMaps(); // new rows' learn dots
    MV.randomize.init({ box: $('layoutBox') }); // 🎲 random layouts in the Clips pane's head
    MV.scene.init({ fx, stage: $('stage'), canvas: $('out'), fullscreen });
    $('stage').addEventListener('pointerdown', pickAt, true); // the key's eyedropper, before scene.js
    window.addEventListener('keydown', (e) => { if (e.key === 'Escape' && pickArmed) armPick(null); });
    MV.format.init({ fx, canvas: $('out'), stage: $('stage') });
    MV.groups.onGroups = (what) => {
      if (what.added && TARGETS.some((t) => t.key === 'mix' && t.group)) addGroupTarget(what.added);
      if (what.removed) removeGroupTarget(what.removed);
      midiHost.onMaps();
      if (MV.arr && MV.arr.refresh) MV.arr.refresh();
    };
    MV.layers.init({ fx, box: $('layers'), onBuilt: () => midiHost.onMaps() });
    MV.layers.onSelection = selectionChanged;
    MV.sets.onBuilt = () => midiHost.onMaps();
    // A pad (or a click on an object in the picture) opens the Object tab with the
    // pad's card on top; a click on empty space goes back to the Mix.
    MV.clips.onSelect = (pad, id) => {
      placeCard(id);
      const many = MV.layers.selection().length > 1;
      select(many ? 'sel' : id || 'mix');
      midiHost.onMaps();
    };
    // Objects come and go with their pads: their groups follow.
    MV.clips.onObjects = (what) => {
      MV.layers.changed(what);
      if (what.added) addObjectTarget(what.added);
      if (what.removed) removeObjectTarget(what.removed);
      for (const t of TARGETS) if (t.obj) t.group.style.setProperty('--c', MV.colours.css(MV.colours.keyOf(t.obj)));
      if (what.added || what.removed) { midiHost.onMaps(); MV.arr.refresh(); }
    };
    buildInspector();
    MV.mod.init({
      lfo: $('lfopane'), macros: $('macropane'),
      open: (which) => { if (mode === 'setup') setMode('perform'); if (!panes()[which]) togglePane(which, true); },
      onBuilt: () => midiHost.onMaps(),
    });
    MV.analysis.init({ box: $('anSetup'), cost: $('anCost'), onBuilt: () => midiHost.onMaps() });
    MV.arr.init({ root: $('arrange'), repaint: () => MV.clips.repaint() });
    buildLayout();
    buildTopbar();
    wireTransport();
    wireMapMode();
    P.button('play', togglePlay);
    wireTransportKeys();
    P.button('clear', () => fx.clear());

    $('stopAll').addEventListener('click', () => P.target('clips.stop').fire());
    MV.recorder.init({ button: $('recOut'), mode: $('recAudio'), device: $('recDevice'), note: $('recNote') });
    MV.output.init({ canvas: $('out'), button: $('output'), screens: $('outScreen'), note: $('outNote') });

    $('pickSong').addEventListener('click', () => $('songFile').click());
    $('patLoad').addEventListener('click', () => $('patFile').click());
    $('songFile').addEventListener('change', (e) => { takeFiles(Array.from(e.target.files)); e.target.value = ''; });
    $('patFile').addEventListener('change', (e) => { loadPatterns(Array.from(e.target.files)); e.target.value = ''; });
    $('plugLoad').addEventListener('click', () => $('plugFile').click());
    $('plugFile').addEventListener('change', (e) => { loadPluginFiles(Array.from(e.target.files)); e.target.value = ''; });
    $('plugReload').addEventListener('click', () => reloadPlugins());
    MV.plugins.onChange(pluginsChanged);
    MV.clips.onGenParams = (id) => paintGenCard(id);
    listPlugins();
    const bad = MV.plugins.restoreErrors.concat(MV.plugins.list().filter((p) => p.error).map((p) => p.name + ': ' + p.error));
    if (bad.length) plugNote(bad.join('\n'));

    const stage = $('stage');
    // Files dropped on the page. Effect cards being dragged to a
    // new place are not files and are left to their own handlers.
    const ours = (e) => dragging || !(e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files'));

    window.addEventListener('dragover', (e) => { e.preventDefault(); if (!ours(e)) stage.classList.add('over'); });
    window.addEventListener('dragleave', () => stage.classList.remove('over'));
    window.addEventListener('drop', (e) => {
      e.preventDefault();
      const media = MV.helper.isMediaDrag(e); // a file from Setup's Media folders (helper.js)
      if (ours(e) && !media) { stage.classList.remove('over'); return; }
      stage.classList.remove('over');
      // Dropped on a pad: that pad gets the (first) video.
      const pad = e.target.closest && e.target.closest('.pad');
      let at = pad ? { pad: parseInt(pad.dataset.pad, 10) } : null;
      // On the picture: the object there (a model dropped on it takes its picture).
      const r = $('out').getBoundingClientRect();
      if (!at && e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom) {
        const hit = MV.scene.hit(((e.clientX - r.left) / r.width) * 2 - 1, 1 - ((e.clientY - r.top) / r.height) * 2);
        if (hit && hit.id && hit.id[0] === 'o') at = { obj: hit.id };
      }
      if (media) { MV.helper.takeDrop(e, at); return; }
      takeFiles(Array.from(e.dataTransfer.files), at);
    });

    $('clear').addEventListener('click', () => fx.clear());
    $('full').addEventListener('click', fullscreen);

    // Delete or Backspace with an effect card selected resets that effect's
    // sliders. This listens first (capture), so the arrangement does not also
    // delete its selected block with the same key press. (Map mode's Delete,
    // registered before this one, unmaps instead.)
    window.addEventListener('keydown', (e) => {
      if (e.metaKey || e.ctrlKey || e.altKey || !selCard) return;
      if (e.key !== 'Delete' && e.key !== 'Backspace') return;
      if (typing(e)) return;
      if (e.target.type === 'range') return; // a focused slider resets just itself (params.js)
      e.preventDefault();
      e.stopImmediatePropagation();
      FX.reset(selCard.target, selCard.uid);
    }, true);
    window.addEventListener('keydown', (e) => {
      // ⌘K / Ctrl-K opens the palette from anywhere but a text field.
      if ((e.metaKey || e.ctrlKey) && !e.altKey && (e.key === 'k' || e.key === 'K') && !typing(e)) {
        e.preventDefault();
        MV.palette.open();
        return;
      }
      // ⌘L / Ctrl-L: loop the arrangement's ruler selection or selected block, else Loop on / off (arrange.js).
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && (e.key === 'l' || e.key === 'L') && !typing(e)) {
        e.preventDefault();
        if (!MV.exporter.active) MV.arr.loopKey();
        return;
      }
      // ⌘G / Ctrl-G groups the selected layers, ⇧⌘G ungroups.
      if ((e.metaKey || e.ctrlKey) && !e.altKey && (e.key === 'g' || e.key === 'G') && !typing(e)) {
        e.preventDefault();
        P.target(e.shiftKey ? 'layer.ungroup' : 'layer.group').fire();
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (typing(e)) return;
      const tag = e.target.tagName;
      const tk = transportKey(e);
      if (tk !== null) { e.preventDefault(); if (tk) P.target(tk).fire(); return; }
      if (e.code === 'Space') { e.preventDefault(); togglePlay(); }
      else if (e.key === 'Enter') { if (tag !== 'BUTTON') { e.preventDefault(); P.target('scene.go').fire(); } }
      // PageUp / PageDown turn the pad page, but not on a focused slider (its own step).
      else if (e.key === 'PageUp' || e.key === 'PageDown') {
        if (e.target.type !== 'range') { e.preventDefault(); P.target(e.key === 'PageUp' ? 'clips.pageUp' : 'clips.pageDown').fire(); }
      }
      else if (e.key === '/') { e.preventDefault(); MV.palette.open(); }
      else if (e.key === 'o' || e.key === 'O') MV.output.toggle();
      else if (e.key === 'f' || e.key === 'F') fullscreen();
      else if (e.key === 'c' || e.key === 'C') fx.clear();
      else if (e.key === 'M' && e.shiftKey) MV.midiDebug.toggle();
      else if (e.key === 'L' && e.shiftKey) MV.mod.setModulate();
      else if (e.key === 'K' && e.shiftKey) MV.mod.setMacroMap();
      else if (e.key === 'R' && e.shiftKey) MV.recorder.toggle();
      else if (e.key === 'D' && e.shiftKey) MV.perf.toggle();
      else if (e.key === 'm' || e.key === 'M') setMapMode();
      else if (e.key === 't' || e.key === 'T') P.target('tempo.tap').fire();
      else if (e.key === '1') setMode('stage');
      else if (e.key === '2') setMode('perform');
      else if (e.key === '3') setMode('arrange');
      else if (e.key === '4') setMode('setup');
      else if (e.key === 'Escape') { MV.midi.cancelLearn(); selectCard(null); }
    });
    // Space on a focused button would also click it; the key handler above already did the job.
    window.addEventListener('keyup', (e) => {
      if (e.code === 'Space' && e.target.tagName === 'BUTTON') e.preventDefault();
    });

    MV.midi.init(midiHost);
    midiHost.onMaps();

    MV.palette.init({
      items: paletteItems,
      go: (item) => { if (item.run) item.run(); else reveal(item.id); },
      reset: (item) => {
        if (!item.id || !P.specs[item.id]) return false;
        P.reset(item.id);
        reveal(item.id);
        return true;
      },
      map: (item) => {
        if (!item.id) return false;
        setMapMode(true);
        reveal(item.id);
        pickForMap(item.id);
        return true;
      },
    });

    MV.mixer = {
      fx, values, setValue: P.set, togglePlay, takeFiles, setMode, togglePane, select, fillPatterns, selectCard, setMapMode, reveal, reloadPlugins,
      openCard: (key, which) => unfold(key || selected, which),
      get selectedCard() { return selCard; },
      get steps() { return steps; },
      get pictures() { return pictures; },
      get mode() { return mode; },
      get selected() { return selected; },
      get mapping() { return mapping; },
      tick() { frame(performance.now(), true); }, // for tests: one frame without waiting for the browser
      // Fire a button as a MIDI note would (a transient's trigger): an action, or a
      // pad or scene pressed and let go.
      // The palette's name for an action id ('transport.fwd': 'Transport: play forward…'), or ''.
      actionLabel(id) { const a = ACTIONS.find((x) => x.id === id); return a ? a.label : ''; },
      fire(id) {
        const t = midiHost.target(id);
        if (!t) return false;
        if (t.fire) t.fire();
        else if (t.press) { t.press(); setTimeout(() => { if (t.release) t.release(); }, 60); }
        else return false;
        return true;
      },
    };
    MV.push2.init({ button: $('pushScreen'), note: $('pushNote'), picture: $('pushPicture'), mirror: $('pushMirror'), mirrorButton: $('pushMirrorBtn'), diag: $('midiDiag') });
    MV.helper.init({ box: $('helperSetup') }); // the media helper's folders (helper.js)
    MV.store.init({ box: $('storeSetup') }); // the clips and song kept between reloads come back
    last = performance.now();
    requestAnimationFrame(frame);
    MV.keepalive.start((now) => frame(now, true)); // goes on drawing in a hidden tab
  }

  start();
})();
