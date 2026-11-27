// The output format: the picture's shape (16:9, 9:16, 1:1, 4:5, 4:3, 21:9) and
// resolution (720, 1080 or 2160 on the short side, the long side at most 3840).
// Saved (opts 'out.aspect', 'out.res'). The #out canvas and every buffer the size
// of the picture follow it (fx.resize), and so do the Output window, Record output,
// Export and the Push screen's picture, which all take the canvas. The page's stage
// shows the picture as large as fits, letterboxed or pillarboxed, never stretched.
//
// Changing the format moves nothing: objects, layers and the camera keep their
// values. The field of view covers the picture's short side (space.js), so the
// square in the middle shows the same part of the world in every format. "Fit
// arrangement to screen" (scene.js) is the move that rescales things to fill it.
(function () {
  const MV = (window.MV = window.MV || {});
  const P = { opt: (k, d) => MV.params.opt(k, d), setOpt: (k, v) => MV.params.setOpt(k, v), button: (id, f) => MV.params.button(id, f) };

  const ASPECTS = [
    ['16:9', 16, 9, 'Widescreen: YouTube, TV, projectors'],
    ['9:16', 9, 16, 'Portrait: Reels, TikTok, Shorts, Stories'],
    ['1:1', 1, 1, 'Square'],
    ['4:5', 4, 5, 'Portrait 4:5: Instagram feed'],
    ['4:3', 4, 3, 'Old TV'],
    ['21:9', 21, 9, 'Cinema widescreen'],
  ];
  const RES = [[720, '720'], [1080, '1080'], [2160, '4K']];
  const LONG_MAX = 3840;

  let fx = null;
  let canvas = null;
  let stage = null;
  const ui = {};

  const even = (x) => Math.max(2, 2 * Math.round(x / 2));

  // The pixel size of a format: { w, h }.
  function size(aspect, res) {
    const a = ASPECTS.find((x) => x[0] === aspect) || ASPECTS[0];
    const r = RES.some((x) => x[0] === res) ? res : 720;
    const k = a[1] / a[2];
    let w, h;
    if (k >= 1) { h = r; w = r * k; if (w > LONG_MAX) { w = LONG_MAX; h = LONG_MAX / k; } }
    else { w = r; h = r / k; if (h > LONG_MAX) { h = LONG_MAX; w = LONG_MAX * k; } }
    return { w: even(w), h: even(h) };
  }

  function aspect() { const a = P.opt('out.aspect', '16:9'); return ASPECTS.some((x) => x[0] === a) ? a : '16:9'; }
  function res() { const r = P.opt('out.res', 720); return RES.some((x) => x[0] === r) ? r : 720; }

  // The picture as large as fits in the stage, centred (the stage is black around it).
  function layout() {
    if (!canvas || !stage) return;
    const sw = stage.clientWidth, sh = stage.clientHeight;
    if (!sw || !sh) return;
    const k = canvas.width / canvas.height;
    let w = sw, h = sw / k;
    if (h > sh) { h = sh; w = sh * k; }
    // Unrounded, so the box keeps the picture's exact shape.
    canvas.style.width = w + 'px';
    canvas.style.height = h + 'px';
  }

  function apply() {
    if (!fx) return;
    const s = size(aspect(), res());
    fx.resize(s.w, s.h);
    layout();
    paint();
  }

  function set(a, r) {
    if (a != null) P.setOpt('out.aspect', a);
    if (r != null) P.setOpt('out.res', r);
    apply();
  }

  function say(text) { if (ui.note) ui.note.textContent = text; }

  function paint() {
    if (!ui.box) return;
    const a = aspect(), r = res();
    for (const b of ui.aspects) b.classList.toggle('on', b.dataset.aspect === a);
    ui.res.value = String(r);
    ui.size.textContent = canvas.width + ' × ' + canvas.height;
    ui.undo.disabled = !MV.scene.canUndoFit;
  }

  function fit() {
    const n = MV.scene.fit();
    say(n ? 'Fitted ' + n + (n === 1 ? ' object' : ' objects') + ' to the picture.' : 'Nothing showing to fit.');
    paint();
    return n;
  }

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  // The Output card's format controls (main.js puts them in the card).
  function card() {
    const box = (ui.box = el('div', 'format'));
    const row = el('div', 'fmtrow');
    row.append(el('span', 'fmtlabel', 'Format'));
    const seg = el('div', 'seg');
    ui.aspects = ASPECTS.map(([name, , , tip]) => {
      const b = el('button', 'btn sm', name);
      b.dataset.aspect = name;
      b.title = tip + '. Changes the picture and the files recorded or exported; nothing in the scene moves.';
      b.addEventListener('click', () => set(name, null));
      seg.append(b);
      return b;
    });
    row.append(seg);
    const row2 = el('div', 'fmtrow');
    row2.append(el('span', 'fmtlabel', 'Size'));
    ui.res = el('select', 'fmtres');
    ui.res.title = 'Resolution: pixels on the picture\'s short side (the long side at most 3840)';
    for (const [r, name] of RES) ui.res.add(new Option(name, String(r)));
    ui.res.addEventListener('change', () => set(null, parseInt(ui.res.value, 10)));
    ui.size = el('span', 'fmtsize hint');
    row2.append(ui.res, ui.size);
    const row3 = el('div', 'fmtrow');
    const fitB = el('button', 'btn sm', 'Fit arrangement to screen');
    fitB.id = 'fitBtn';
    fitB.title = 'Scale and move everything showing so it all fits the picture (the camera stays put)';
    fitB.addEventListener('click', fit);
    ui.undo = el('button', 'btn sm', 'Undo fit');
    ui.undo.title = 'Put back what the last Fit moved';
    ui.undo.addEventListener('click', () => { MV.scene.undoFit(); say(''); paint(); });
    row3.append(fitB, ui.undo);
    ui.note = el('span', 'hint fmtnote');
    box.append(row, row2, row3, ui.note);
    paint();
    return box;
  }

  MV.format = {
    ASPECTS: ASPECTS.map((x) => x[0]),
    RES: RES.map((x) => x[0]),
    size,
    // opts: { fx, canvas, stage }
    init(opts) {
      fx = opts.fx;
      canvas = opts.canvas;
      stage = opts.stage;
      P.button('out.fit', fit);
      apply();
      if (window.ResizeObserver) new ResizeObserver(layout).observe(stage);
      window.addEventListener('resize', layout);
      document.addEventListener('fullscreenchange', () => setTimeout(layout, 50));
    },
    card,
    set,
    fit,
    layout,
    get aspect() { return aspect(); },
    get res() { return res(); },
  };
})();
