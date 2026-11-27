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
  // mode is remembered for that mode. Setup is a page of its own for the things
  // set once per session (controllers, Push screen, output window, tempo,
  // patterns, audio routing), so the playing modes only show what is played.
  const MODES = {
    stage: { clips: false, arrange: false, inspector: false },
    perform: { clips: true, arrange: false, inspector: true },
    arrange: { clips: false, arrange: true, inspector: true },
    setup: { clips: false, arrange: false, inspector: false },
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
    $('setup').hidden = !setup;
    $('view').hidden = setup;
    // style.css lays the panes out by mode and by which are open.
    for (const m in MODES) document.body.classList.toggle('mode-' + m, m === mode);
    for (const k of ['clips', 'arrange', 'inspector']) document.body.classList.toggle('no-' + k, !open[k]);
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
    put(dividers.split, on && open.arrange, $('arrange').getBoundingClientRect(), false);
  }

  function buildDividers() {
    const work = $('work');
    for (const key of ['clips', 'inspector', 'split']) {
      const d = document.createElement('div');
      d.className = 'divider ' + (key === 'split' ? 'h' : 'v');
      d.dataset.edge = key;
      d.hidden = true;
      d.title = (key === 'split' ? 'Drag to resize the picture and the arrangement' : key === 'clips' ? 'Drag to resize the clips pane' : 'Drag to resize the inspector')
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
        if (key === 'split') { drag.arr = r('arrange').height; drag.stage = r('stage').height; }
        d.classList.add('active');
        document.body.classList.add('resizing', key === 'split' ? 'resizing-h' : 'resizing-v');
      });
      d.addEventListener('pointermove', (e) => {
        if (!drag) return;
        drag.px = sizeFor(key, drag, e.clientX - drag.x, e.clientY - drag.y);
        setVar(key === 'clips' ? '--clips-w' : key === 'inspector' ? '--inspector-w' : mode === 'perform' ? '--arr-h' : '--stage-h', drag.px);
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
    for (const id of ['work', 'clips', 'console', 'view', 'arrange']) ro.observe($(id));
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
  const CLIP_MAIN = ['speed', 'bright', 'contrast'];

  function where(target) { return target === 'mix' ? 'the whole mix' : 'layer ' + target.slice(1); }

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
    for (const id of ids) if (main.includes(id)) card.append(P.row(id));
    const rest = ids.filter((id) => !main.includes(id));
    card.dataset.more = moreKey;
    if (!rest.length) return;
    const box = el('div', 'fxmore');
    for (const id of rest) box.append(P.row(id));
    const b = el('button', 'morebtn', 'more');
    b.title = 'Show or hide this card\'s other ' + rest.length + (rest.length === 1 ? ' slider' : ' sliders');
    b.addEventListener('click', () => setMore(card));
    card.append(box, b);
    if (P.opt('ui.more', {})[moreKey]) setMore(card, true);
  }

  // A folded card's head shows its main values, e.g. "×1.020 · 0.40° · 0.970".
  function summary(ids) {
    return ids.filter((id) => P.specs[id]).map((id) => P.specs[id].fmt(values[id])).join(' · ');
  }

  // One effect's card: grip, name, On, its learn dot, a summary while folded, move
  // and remove (shown on hover and when open), then its sliders (and for Dither the
  // pattern menu).
  function effectCard(t, inst) {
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
    const legacyClipFeedback = t.clip != null && inst.ids.on === t.key + '.fx';
    if (inst.ids.on === 'fx.master') on.id = 'fxMaster';
    if (legacyClipFeedback) {
      // The channel strip owns this switch's learn dot; this is the same switch.
      on.addEventListener('click', () => { const x = P.target(inst.ids.on); if (x) x.fire(); });
      on.dataset.map = inst.ids.on;
    } else {
      on.addEventListener('click', () => FX.toggle(inst));
      head.append(P.learnDot(inst.ids.on, inst.name.toLowerCase() + ' on ' + where(t.key)));
    }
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

  // Audio bands. Setup has each band's setting menu and level meter; Perform has
  // the amounts under the channel strips, each with a small meter and its aim.
  function buildBands() {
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

  function paintAims() {
    for (const b of BANDS) {
      const a = aim(b.to);
      const p = TYPES[a.type].params.find((x) => x.id === a.param);
      b.aimEl.textContent = '→ ' + TYPES[a.type].name + ' ' + (p ? p.label : a.param);
    }
  }

  function buildInspector() {
    for (const b of BANDS) P.define(b.spec);
    P.define(FPS);

    for (const t of TARGETS) {
      const tab = el('button', 'btn sm', t.tab);
      tab.style.setProperty('--c', MV.colours.css(MV.colours.keyOf(t.key))); // its colour chip (colours.js)
      tab.title = t.key === 'mix' ? 'Effects on the whole mix' : 'Layer ' + t.tab + ': its clip\'s speed and colour, and its effects';
      tab.addEventListener('click', () => select(t.key));
      $('targets').append(tab);
      t.tabEl = tab;

      const group = (t.group = el('div', 'group'));
      group.hidden = true;
      group.style.setProperty('--c', tab.style.getPropertyValue('--c')); // the selected card's edge

      // A clip's tab: its pad card (placed later), then the clip's own controls,
      // then its effects. The mix tab starts with its effects and ends with Output.
      if (t.clip != null) {
        group.append(plainCard(t, 'clip', 'Clip', CLIP_ROWS.map((k) => t.key + '.' + k), CLIP_MAIN.map((k) => t.key + '.' + k)));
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
        if (type) addEffect(t.key, type);
      });
      add.append(menu);
      group.append(add);
      wireDrop(t);

      if (t.key === 'mix') group.append(plainCard(t, 'output', 'Output', [FPS.id], [FPS.id]));
      $('groups').append(group);
      placeCards(t);
      unfold(t.key, P.opt('ui.open.' + t.key, null));
    }
    FX.onChange(chainChanged);

    fillPatterns();
    placeCard(MV.clips.padChannel(MV.clips.selectedPad));
    buildBands();
    markDriven();

    $('reset').addEventListener('click', () => {
      const t = targetOf(selected);
      for (const inst of FX.chain(t.key)) FX.reset(t.key, inst.uid);
      if (t.clip != null) for (const k of CLIP_ROWS) P.reset(t.key + '.' + k);
      else P.reset(FPS.id);
    });

    // A click anywhere but on an effect card lets the selected card go (it stays open).
    document.addEventListener('pointerdown', (e) => {
      if (selCard && !(e.target.closest && e.target.closest('.fxcard.fx'))) selectCard(null);
    }, true);

    const was = P.opt('ui.selected', 'mix');
    select(targetOf(was) ? was : 'mix');
  }

  // Add an effect at the end of a tab's chain, open and select it.
  function addEffect(key, type) {
    const inst = FX.add(key, type);
    if (!inst) return null;
    selectCard(key, inst.uid);
    if (inst.card.scrollIntoView) inst.card.scrollIntoView({ block: 'nearest' });
    return inst;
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
    paintCrumb();
  }

  // The breadcrumb over the cards: the tab (with its colour chip) › the open card,
  // and the clip's file name.
  function paintCrumb() {
    const t = targetOf(selected);
    if (!t || !t.group) return;
    $('crumb').style.setProperty('--c', MV.colours.css(MV.colours.keyOf(t.key)));
    const name = t.clip == null ? 'Mix' : 'Layer ' + t.tab;
    if ($('targetName').textContent !== name) $('targetName').textContent = name;
    const c = t.group.querySelector(':scope > .fxcard.open .fxhead b');
    const card = c ? c.textContent : '';
    if ($('crumbCard').textContent !== card) $('crumbCard').textContent = card;
    const clip = t.clip == null ? '' : MV.clips.channel(t.clip).name || 'empty';
    if ($('crumbClip').textContent !== clip) { $('crumbClip').textContent = clip; $('crumbClip').title = clip; }
  }

  // The parts of the inspector that follow things changed elsewhere (a channel
  // strip's Feedback button, a MIDI pad, automation). Cheap enough to do every
  // frame; the folded cards' values only a few times a second.
  let sumAt = 0;
  function paintInspector(now) {
    for (const t of TARGETS) {
      let lit = false;
      for (const inst of FX.chain(t.key)) {
        const on = FX.isOn(inst);
        inst.onEl.classList.toggle('on', on);
        lit = lit || on;
      }
      t.tabEl.classList.toggle('lit', lit);
    }
    paintCrumb();
    if (now - sumAt < 200) return;
    sumAt = now;
    const t = targetOf(selected);
    const put = (e, text) => { if (e.textContent !== text) e.textContent = text; };
    for (const inst of FX.chain(t.key)) if (!inst.card.classList.contains('open')) put(inst.sumEl, summary(inst.mainIds));
    for (const x of t.plain || []) if (!x.card.classList.contains('open')) put(x.sum, summary(x.ids));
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
    // With 'Mixer transport controls Live' on, Play starts or stops Live, and the
    // song file or the clips follow along, so both say the same.
    const go = MV.link.pressPlay();
    if (go !== null) {
      if (MV.audio.loaded) { if (go) MV.audio.play(); else MV.audio.pause(); }
      else freeRun = go;
      return;
    }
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
    if (id === 'rec.out') return MV.recorder.active;
    if (id === 'arr.follow') return MV.arr.following;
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
    else if (e.closest('#console, #clips, #arrange, #view')) {
      if (mode === 'setup' || mode === 'stage') setMode(e.closest('#arrange') ? 'arrange' : 'perform');
      const pane = e.closest('#console') ? 'inspector' : e.closest('#clips') ? 'clips' : e.closest('#arrange') ? 'arrange' : null;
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
    { label: 'Go: launch the cued scene', id: 'scene.go', keys: 'Enter' },
    { label: 'Next scene', id: 'scene.next' },
    { label: 'Stop all', id: 'clips.stop' },
    { label: 'Sort pads by name', id: 'clips.sort' },
    { label: 'Clear feedback', id: 'clear', keys: 'C' },
    { label: 'Tap tempo', id: 'tempo.tap', keys: 'T' },
    { label: 'Set beat 1', id: 'tempo.one' },
    { label: 'Play / pause', id: 'play', keys: 'Space' },
    { label: 'Record arrangement', id: 'arr.rec', keys: 'R' },
    { label: 'Record output', id: 'rec.out', keys: '⇧R' },
    { label: 'Follow arrangement', id: 'arr.follow' },
    { label: 'Autopilot', id: 'scene.auto' },
    { label: 'MIDI map mode', id: 'ui.map', keys: 'M' },
  ];
  function paletteItems() {
    const out = [];
    const taken = new Set(ACTIONS.map((a) => a.id));
    const push = (o) => out.push(Object.assign({ value: () => valueOf(o.id), mapping: () => (o.id ? MV.midi.short(o.id) : '') }, o));
    for (const a of ACTIONS) push({ label: a.label, id: a.id, keys: a.keys, kind: 'action', run: () => { const x = P.target(a.id); if (x) x.fire(); } });
    push({ label: 'Output window', kind: 'action', keys: 'O', run: () => MV.output.toggle() });
    push({ label: 'Push screen: connect or let go', kind: 'action', run: () => MV.push2.press() });
    push({ label: 'Connect to Live', kind: 'action', run: () => MV.link.connect() });
    push({ label: 'Follow Live tempo', kind: 'action', value: () => (P.opt('link.follow', true) ? 'on' : 'off'),
      run: () => { P.setOpt('link.follow', !P.opt('link.follow', true)); MV.link.syncSetup(); } });
    push({ label: 'Fullscreen', kind: 'action', keys: 'F', run: fullscreen });
    push({ label: 'MIDI monitor', kind: 'action', keys: '⇧M', run: () => MV.midiDebug.toggle() });
    push({ label: 'Load song…', kind: 'action', run: () => $('songFile').click() });
    push({ label: 'Save arrangement', kind: 'action', run: () => MV.arr.saveFile() });
    push({ label: 'Open arrangement…', kind: 'action', run: () => MV.arr.openFile() });
    push({ label: 'Reset this tab', kind: 'action', run: () => $('reset').click() });
    [['stage', 'Stage', '1'], ['perform', 'Perform', '2'], ['arrange', 'Arrange', '3'], ['setup', 'Setup', '4']]
      .forEach(([m, name, k]) => push({ label: 'Mode: ' + name, kind: 'action', keys: k, run: () => setMode(m) }));
    const tab = targetOf(selected);
    for (const type of FX.MENU) {
      push({ label: 'Add effect: ' + TYPES[type].name + ' to ' + (tab.clip == null ? 'Mix' : 'Layer ' + tab.tab), kind: 'action',
        run: () => { if (mode === 'setup' || mode === 'stage') setMode('perform'); if (!panes().inspector) togglePane('inspector', true); addEffect(selected, type); } });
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
    MV.recorder.tick();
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
      MV.push2.grab(outCanvas); // the Push screen's copy, only while it wants one
      pictures++;
    }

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
    if (manual !== true) requestAnimationFrame(frame);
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
    FX.init(); // the effect chains and their sliders, before anything shows them
    MV.tempo.init({ box: $('tempo'), setup: $('tempoSetup') });
    MV.link.init({ light: $('liveLight'), box: $('linkSetup') });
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
    buildTopbar();
    wireTransport();
    wireMapMode();
    P.button('play', togglePlay);
    P.button('clear', () => fx.clear());

    $('stopAll').addEventListener('click', () => P.target('clips.stop').fire());
    MV.recorder.init({ button: $('recOut'), mode: $('recAudio'), device: $('recDevice'), note: $('recNote') });
    MV.output.init({ canvas: $('out'), button: $('output'), screens: $('outScreen'), note: $('outNote') });

    $('pickSong').addEventListener('click', () => $('songFile').click());
    $('patLoad').addEventListener('click', () => $('patFile').click());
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
      // Dropped on a pad: that pad gets the (first) video. On a layer's header or
      // strip: the empty pads down that layer's column.
      const pad = e.target.closest && e.target.closest('.pad');
      const chan = e.target.closest && e.target.closest('.chan, .lhead');
      const at = pad ? { pad: parseInt(pad.dataset.pad, 10) } : chan ? { ch: parseInt(chan.dataset.ch, 10) } : null;
      takeFiles(Array.from(e.dataTransfer.files), at);
    });

    $('clear').addEventListener('click', () => fx.clear());
    $('full').addEventListener('click', fullscreen);
    stage.addEventListener('dblclick', fullscreen);
    stage.addEventListener('click', () => select('mix'));

    // Delete or Backspace with an effect card selected resets that effect's
    // sliders. This listens first (capture), so the arrangement does not also
    // delete its selected block with the same key press. (Map mode's Delete,
    // registered before this one, unmaps instead.)
    window.addEventListener('keydown', (e) => {
      if (e.metaKey || e.ctrlKey || e.altKey || !selCard) return;
      if (e.key !== 'Delete' && e.key !== 'Backspace') return;
      if (typing(e)) return;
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
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (typing(e)) return;
      const tag = e.target.tagName;
      if (e.code === 'Space') { e.preventDefault(); togglePlay(); }
      else if (e.key === 'Enter') { if (tag !== 'BUTTON') { e.preventDefault(); P.target('scene.go').fire(); } }
      else if (e.key === '/') { e.preventDefault(); MV.palette.open(); }
      else if (e.key === 'o' || e.key === 'O') MV.output.toggle();
      else if (e.key === 'f' || e.key === 'F') fullscreen();
      else if (e.key === 'c' || e.key === 'C') fx.clear();
      else if (e.key === 'M' && e.shiftKey) MV.midiDebug.toggle();
      else if (e.key === 'R' && e.shiftKey) MV.recorder.toggle();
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
      fx, values, setValue: P.set, togglePlay, takeFiles, setMode, togglePane, select, fillPatterns, selectCard, setMapMode, reveal,
      openCard: (key, which) => unfold(key || selected, which),
      get selectedCard() { return selCard; },
      get steps() { return steps; },
      get pictures() { return pictures; },
      get mode() { return mode; },
      get selected() { return selected; },
      get mapping() { return mapping; },
      tick() { frame(performance.now(), true); }, // for tests: one frame without waiting for the browser
    };
    MV.push2.init({ button: $('pushScreen'), note: $('pushNote'), picture: $('pushPicture'), mirror: $('pushMirror'), mirrorButton: $('pushMirrorBtn'), diag: $('midiDiag') });
    last = performance.now();
    requestAnimationFrame(frame);
  }

  start();
})();
