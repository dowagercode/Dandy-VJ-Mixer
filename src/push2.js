// Push 2: its screen over WebUSB, and its encoders and the two button rows above
// and below the screen in User mode.
//
//   screen    960×160 pixels, eight columns of 120, each one under its encoder and
//             between its upper button (above the screen) and lower button (below).
//             Drawn as pixel art: a bitmap font (Tamzen 5×9, free licence, embedded
//             below) at whole scales, square pixels, no smoothing. Each column, top
//             to bottom: a band saying what its upper button does (in that button's
//             LED colour, bright as it lights), the knob (its name, its value large,
//             a segmented bar), and a band for its lower button. Unused buttons get
//             an empty band. Columns 1 to 4 show the mixer (scene, pad, tempo, beat)
//             under a bar with the selected pad; columns 5 to 8 four sliders of an
//             effect card under a title bar with the card's tab colour: the selected
//             card, or with none selected the first effect of the inspector's tab.
//             With opt 'push2.picture' on, columns 1 and 2 show the picture instead.
//             The bottom row is the MIDI diagnostics line (MV.midi.diag()).
//             Colours come from colours.js, so an object is the same colour on the
//             screen, on Push's pads and buttons and in the page.
//   mirror    a copy of the screen in the page (opt 'push2.mirror'), drawn even
//             with no Push, so the layout can be checked on screen.
//   encoders  CC 71 to 78, relative (1 to 63 up, 65 to 127 down). 1: the cued scene,
//             2: the selected pad, 3: tempo, 4: launch quantise, 5 to 8: the four
//             sliders shown. Shift (CC 49) held makes tempo and sliders finer. The
//             Tempo encoder (CC 14) is tempo too. Touching one (notes 0 to 7) shows
//             its setting large near the bottom of the screen.
//   buttons   upper row (CC 102 to 109): 1 Go, 2 Next, 5 / 6 previous / next
//             effect card, 7 / 8 previous / next page of its sliders. Lower row (CC
//             20 to 24): the inspector's tabs for clips 1 to 4, then Mix.
//   macros    lower button 3 (CC 22) switches to the Macro page: the eight encoders
//             work the macro deck's page shown (src/mod.js), all eight columns
//             show the macros' names and values, upper 7 / 8 turn to the other
//             page of eight. A tab button (or CC 22 again) goes back.
//
// The encoders and buttons are defaults, as Push's pads are: a CC or note learned to
// anything else does that instead (midi.js looks at learned mappings first).
//
// While the screen is held, Live cannot be running, so midi.js is told
// (setPushOwned) to listen to and light Push's Live Port too and to switch Push 2
// to User mode (see midi.js).
//
// The screen protocol is the one tools/push2-display-test.html checked on the real
// Push 2 (from Ableton's published Push 2 interface notes): USB vendor 0x2982,
// product 0x1967, interface 0, bulk OUT endpoint 1. A frame is a 16-byte header,
// then 160 lines of 2048 bytes: 960 pixels of 16 bits little-endian (blue in the top
// 5 bits, green in the middle 6, red in the bottom 5) and 128 filler bytes, every
// byte XORed with E7 F3 E7 FF repeated. The screen goes dark after about 2 s
// without a frame, so one is sent at least every 400 ms even when nothing changed.
(function () {
  const MV = window.MV;
  const P = MV.params;
  const CL = MV.colours;

  const VENDOR = 0x2982;
  const PRODUCT = 0x1967;
  const W = 960, H = 160, LINE = 2048, COL = 120;
  const HEADER = new Uint8Array([0xff, 0xcc, 0xaa, 0x88, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  const MASK = [0xe7, 0xf3, 0xe7, 0xff];
  const CHUNK = 16384;     // the test page sent frames in 16 KB pieces, which worked
  const MIN_GAP = 50;      // ms between frames: at most 20 a second
  const KEEPALIVE = 400;   // ms: resend the last frame this often even if nothing changed
  const IDLE_MS = 100;     // with no Push: how often the mirror and diagnostics look for changes
  const RETRY_MS = 3000;   // after the screen could not be claimed, try again this often...
  const RETRY_FOR = 120000; // ...for two minutes
  const MSG_MS = 1000;     // how long a message stays on the screen
  const STEP = 1 / 200;    // slider travel per encoder tick
  const FINE = 1 / 1000;   // with Shift held
  const CLICKS = 5;        // ticks per step for scenes, pads and quantise (a fine encoder
                           // sends many ticks a turn, so one step a tick would race)
  const PICTURE = 'push2.picture';
  const MIRROR = 'push2.mirror';
  const LIVE_MSG = 'Live is using the Push screen. Quit Live, or set Push 2\'s Control Surface to None in Live\'s preferences, then press Push screen again.';
  const BG = '#000', TEXT = '#ece8f4', DIM = '#8d879b', FAINT = '#2a2833', VOID = '#0e0d12', WARN = '#ff7a5c';

  const isPush = MV.isPush;

  // ---- pixel font ------------------------------------------------------------
  // Tamzen 5×9 (regular), from its BDF: each glyph is 9 rows of 5 pixels, a row one
  // character of 0-9a-v (a 5-bit number, 16 = the leftmost pixel). Capitals sit on
  // rows 2 to 6, descenders on 7 and 8. '·' and '…' are added by hand.
  const GW = 5, GH = 9;
  const FONT_CHARS = ' !"#$%&\'()*+,-./0123456789:;<=>?@ABCDEFGHIJKLMNOPQRSTUVWXYZ[\\]^_`abcdefghijklmnopqrstuvwxyz{|}~°×·…';
  const FONT_DATA =
    '0000000000888808000aaa000000auakuk0004egc2s800oq48m6000ck8mkq000444000000248888420g844448g004uci000' +
    '0044v4400000000c480000u0000000000c00004488gg000ciiic00004c44e0000s248u0000u4c2s00004cku40000ugs2s00' +
    '00cgsic0000u44880000cicic0000cie2c00000c00c00000c00c48002484200000u0u0000084248000s24808000cimmgge0' +
    '00ciuii0000sisis0000eggge0000siiis0000ugsgu0000ugsgg0000egmie0000iiuii0000e444e0000222ic0000ikoki00' +
    '00ggggu0000iuiii0000iqmii0000ciiic0000sisgg0000ciiic6000siski0000egc2s0000v44440000iiiie0000iiicc00' +
    '00iiiui0000iicii0000ha4440000u48gu000e888888e00gg884400s444444s004a000000000000v0084200000000eiie00' +
    '0ggsiis00000cggc00022eiie00000ekoe00068u88800000eiie2c0ggsiii00040c44e00040c4444o0ggkoki000c4444e00' +
    '000muii00000siii00000ciic00000siisgg000eiie22000mogg00000e84u00008u88600000iiie00000iicc00000iiuu00' +
    '000icci00000iiic48000u48u000644s44600444444400o88e88o000qm0000000cic0000000a4a000' +
    '000040000' + '000000l00';
  const GLYPHS = new Map();
  for (let i = 0; i < FONT_CHARS.length; i++) {
    const rows = [];
    for (let r = 0; r < GH; r++) rows.push(parseInt(FONT_DATA[i * GH + r], 32));
    GLYPHS.set(FONT_CHARS[i], rows);
  }
  const SAME = { '–': '-', '—': '-', '’': "'", '‘': "'", '“': '"', '”': '"', ' ': ' ' };
  const glyph = (ch) => GLYPHS.get(ch) || GLYPHS.get(SAME[ch]) || GLYPHS.get('?');

  // Text in the pixel font, at a whole scale, as crisp rectangles (a run of pixels
  // in a row is one rectangle). w: cut to fit, with '…'. Returns the width drawn.
  function px(t, x, y, sc, colour, w, ctx) {
    const c = ctx || g;
    let s = Array.from(String(t == null ? '' : t));
    const cw = GW * sc;
    if (w != null && s.length * cw > w) s = s.slice(0, Math.max(0, Math.floor(w / cw) - 1)).concat('…');
    c.fillStyle = colour;
    for (let k = 0; k < s.length; k++) {
      const rows = glyph(s[k]);
      const gx = x + k * cw;
      for (let r = 0; r < GH; r++) {
        const row = rows[r];
        if (!row) continue;
        let run = -1;
        for (let b = 0; b <= GW; b++) {
          const on = b < GW && (row >> (GW - 1 - b)) & 1;
          if (on && run < 0) run = b;
          else if (!on && run >= 0) { c.fillRect(gx + run * sc, y + r * sc, (b - run) * sc, sc); run = -1; }
        }
      }
    }
    return s.length * cw;
  }
  const pxW = (t, sc) => Array.from(String(t)).length * GW * sc;

  // ---- pixel icons -----------------------------------------------------------
  // 7 rows at most, '#' a pixel; drawn at the band's scale (2).
  const ICONS = {
    play: ['#......', '###....', '#####..', '#######', '#####..', '###....', '#......'],
    next: ['#...#.#', '##..#.#', '###.#.#', '#######', '###.#.#', '##..#.#', '#...#.#'],
    left: ['...#', '..##', '.###', '####', '.###', '..##', '...#'],
    right: ['#...', '##..', '###.', '####', '###.', '##..', '#...'],
    pageLeft: ['..#..#', '.#..#.', '#..#..', '#..#..', '#..#..', '.#..#.', '..#..#'],
    pageRight: ['#..#..', '.#..#.', '..#..#', '..#..#', '..#..#', '.#..#.', '#..#..'],
    knob: ['..###..', '.#...#.', '#..#..#', '#..#..#', '#.....#', '.#...#.', '..###..'],
  };
  function icon(name, x, y, sc, colour) {
    const rows = ICONS[name];
    g.fillStyle = colour;
    for (let r = 0; r < rows.length; r++) for (let b = 0; b < rows[r].length; b++) if (rows[r][b] === '#') g.fillRect(x + b * sc, y + r * sc, sc, sc);
    return rows[0].length * sc;
  }
  // A colour chip: a filled block with its number (or M) knocked out in black.
  function chip(x, y, label, key, hollow) {
    g.fillStyle = CL.css(key);
    g.fillRect(x, y, 16, 18);
    if (hollow) { g.fillStyle = BG; g.fillRect(x + 2, y + 2, 12, 14); }
    px(label, x + 3, y - 1, 2, hollow ? CL.css(key) : BG);
    return 16;
  }

  // ---- the buttons around the screen ------------------------------------------
  // What each upper (CC 102 to 109) and lower (CC 20 to 27) button does by default,
  // for its band: icon, label, colour key, and the target whose light it shows.
  const UPPER = [
    { icon: 'play', label: 'GO', key: 'go', id: 'scene.go' },
    { icon: 'next', label: 'NEXT', key: 'go', id: 'scene.next' },
    null, null,
    { icon: 'left', label: 'FX', key: 'mix', id: 'push.fxPrev' },
    { icon: 'right', label: 'FX', key: 'mix', id: 'push.fxNext', after: true },
    { icon: 'pageLeft', label: 'PAGE', key: 'mix', id: 'push.pagePrev' },
    { icon: 'pageRight', label: 'PAGE', key: 'mix', id: 'push.pageNext', after: true },
  ];
  const LOWER = [
    // The Object tab, in the selected object's colour.
    { chip: 'O', label: 'OBJECT', get key() { const id = MV.clips && MV.clips.selectedObject; return id ? CL.keyOf(id) : 'mix'; }, id: 'push.tab.obj' },
    { chip: 'C', label: 'CAMERA', key: 'mix', id: 'push.tab.cam' },
    { chip: 'K', label: 'MACROS', key: 'mix', id: 'push.macros' },
    null,
    { chip: 'M', label: 'MIX', key: 'mix', id: 'push.tab.mix' },
    null, null, null,
  ];

  // Button CCs and what they do by default (see the top of this file).
  const CCS = {
    14: 'push.tempo',
    49: 'push.shift',
    102: 'scene.go', 103: 'scene.next',
    106: 'push.fxPrev', 107: 'push.fxNext', 108: 'push.pagePrev', 109: 'push.pageNext',
    20: 'push.tab.obj', 21: 'push.tab.cam', 22: 'push.macros', 24: 'push.tab.mix',
    // The Up and Down arrows turn the pad page (clips.js). CC 46 / 47 per the Push 2
    // MIDI spec; not yet checked on hardware.
    46: 'clips.pageUp', 47: 'clips.pageDown',
  };
  for (let k = 1; k <= 8; k++) CCS[70 + k] = 'push.enc.' + k;

  let dev = null;          // the claimed device
  let state = 'off';       // off | connecting | on
  let ui = {};
  let usb = null;          // navigator.usb, or a test's stand-in
  let canvas = null, g = null;
  let mirror = null, mg = null; // the page's copy of the screen
  let pic = null, pg = null, picAt = -1e9;
  const frame = new Uint8Array(LINE * H);
  let black = null;
  let lastKey = null;      // what the screen shows now, as text, to tell if it changed
  let drawnKey = null;     // what the canvas (and mirror) shows now
  let sentAt = -1e9;
  let busy = false;        // a frame is on its way
  let running = false;
  let retry = null;        // { timer, until, dev }
  let shift = false;
  let macroMode = false;   // the encoders work the macro deck (see the top of this file)
  const touched = new Set(); // encoders being touched (0 to 7)
  const acc = {};          // encoder -> ticks not yet a step (the stepped encoders)
  const pages = new Map(); // effect instance key -> page shown
  const fired = {};        // button id -> when it last fired, for its light
  let msg = null;          // { text, until }
  const stats = { encodes: 0, frames: 0, draws: 0 };

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function say(text) {
    if (ui.note) ui.note.textContent = text || '';
    if (ui.note) ui.note.title = text || '';
  }

  function setState(s) {
    state = s;
    if (!ui.button) return;
    ui.button.classList.toggle('on', s === 'on');
    ui.button.classList.toggle('busy', s === 'connecting');
    ui.button.textContent = s === 'connecting' ? 'Push screen…' : 'Push screen';
    ui.button.title = s === 'on' ? 'The Push 2 screen shows the mixer. Click to let it go.'
      : 'Show the mixer on the Push 2 screen (over USB; Live must not be holding the screen)';
    if (ui.picture) ui.picture.hidden = s !== 'on';
  }

  // ---- what is shown ---------------------------------------------------------

  // The effect the encoders 5 to 8 work: the selected card, or else the first one
  // in the chain of the inspector's tab.
  function current() {
    const mx = MV.mixer;
    if (!mx) return null;
    const sc = mx.selectedCard;
    const tab = sc ? sc.target : mx.selected;
    const chain = MV.effects.chain(tab);
    const inst = (sc && MV.effects.find(sc.target, sc.uid)) || chain[0] || null;
    const params = inst ? MV.effects.TYPES[inst.type].params : [];
    const count = Math.max(1, Math.ceil(params.length / 4));
    const page = inst ? Math.min(pages.get(inst.key) || 0, count - 1) : 0;
    const ids = params.slice(page * 4, page * 4 + 4).map((p) => inst.ids.param(p.id));
    return { tab, chain, inst, index: inst ? chain.indexOf(inst) : -1, page, count, ids };
  }

  function tabName(key) { return key === 'mix' ? 'Mix' : key === 'cam' ? 'Camera' : key === 'obj' ? 'Object' : 'Object ' + key.slice(1); }

  function rowHas(r) { return MV.clips.pads.slice(r * 4, r * 4 + 4).some(Boolean); }

  function bpmText(v) { return Number.isInteger(v) ? String(v) : v.toFixed(1); }

  function autoText() {
    if (!P.opt('scene.auto', false)) return 'auto off';
    const due = MV.clips.autoDue;
    if (due == null) return 'auto on';
    if (P.opt('scene.autoUnit', 'bars') === 'seconds') return 'auto ' + Math.max(0, due - MV.tempo.now() / 1000).toFixed(1) + ' s';
    const left = due - MV.tempo.beat();
    const B = MV.tempo.bar;
    if (left > B) return 'auto ' + Math.ceil(left / B) + ' bars';
    const n = Math.max(0, Math.ceil(left - 1e-6));
    return 'auto ' + n + (n === 1 ? ' beat' : ' beats');
  }

  // A band's light: 'on', 'dim' or 'off', as the button's LED (midi.js / main.js).
  function bandState(b) {
    if (!b) return null;
    const full = MV.midi.light ? MV.midi.light(b.id) : null;
    if (full == null) return 'dim';
    const st = String(full).split('.')[0];
    return st === 'on' ? 'on' : st === 'off' || st === 'empty' ? 'off' : 'dim';
  }

  // Everything the screen shows, as plain values; drawn by draw(), compared as text
  // to see whether anything changed.
  function model() {
    const C = MV.clips, T = MV.tempo;
    const sel = C.selectedPad;
    const p = C.pads[sel];
    const mode = p ? { loop: 'loop', pingpong: 'ping-pong', oneshot: 'one-shot', gate: 'gate' }[p.mode] || p.mode : '';
    const q = T.quantise.find((x) => x.id === P.opt('launch.q', 'off'));
    const waiting = T.pending().length;
    const cur = current();
    const rows = Math.min(16, C.pads.length / 4);
    const scenes = [];
    for (let r = 0; r < rows; r++) scenes.push(r === C.launched ? 'l' : r === C.cued ? 'q' : rowHas(r) ? 'c' : 'e');
    const m = {
      cols: [
        ['SCENE', C.launched != null ? String(C.launched + 1) : '–', C.cued != null ? 'cued ' + (C.cued + 1) : 'none cued'],
        ['PAD', String(sel + 1), p ? p.clip : 'empty', mode],
        ['TEMPO', bpmText(T.bpm), 'launch ' + (q ? q.label.toLowerCase() : 'off')],
        ['BEAT', autoText(), waiting ? waiting + ' waiting' : ''],
      ],
      beat: ((Math.floor(T.beat()) % T.bar) + T.bar) % T.bar,
      scenes,
      padKey: C.slotKey(sel),
      padCh: sel % 4,
      padShown: !!(p && C.visible(p.obj)),
      tabKey: cur ? CL.keyOf(cur.tab) : 'mix',
      header: cur && cur.inst ? tabName(cur.tab) + ' · ' + cur.inst.name : cur ? tabName(cur.tab) + ' · no effects' : '',
      page: cur && cur.count > 1 ? cur.page + 1 + '/' + cur.count : '',
      sliders: [],
      on: cur && cur.inst ? MV.effects.isOn(cur.inst) : false,
      upper: UPPER.map(bandState),
      lower: LOWER.map(bandState),
      msg: msg && performance.now() < msg.until ? msg.text : '',
      status: MV.midi.diag ? MV.midi.diag().text : '',
      picture: !!dev && !!P.opt(PICTURE, false),
      macros: macroMode && MV.mod ? MV.mod.macroPage().map((x) => ({ label: x.name, value: x.value, bar: Math.round(x.bar * 1000) / 1000, used: x.used })) : null,
      macroPage: macroMode && MV.mod ? MV.mod.page + 1 + '/2' : '',
    };
    for (let k = 0; k < 4; k++) {
      const id = cur && cur.ids[k];
      const s = id && P.specs[id];
      if (!s) { m.sliders.push(null); continue; }
      const v = P.values[id];
      m.sliders.push({ label: s.label, value: s.fmt(v), bar: Math.round(P.norm(id, v) * 1000) / 1000 });
    }
    // A touched encoder's setting stays large on the screen while it is held.
    if (touched.size) m.msg = touchText(Math.min.apply(null, Array.from(touched)), m) || m.msg;
    return m;
  }

  function touchText(k, m) {
    if (m.macros) { const x = m.macros[k]; return x ? x.label + ' ' + x.value : ''; }
    if (k < 4) {
      const c = m.cols[k];
      return k === 0 ? 'Scene ' + c[1] + ' · ' + c[2] : k === 1 ? 'Pad ' + c[1] + ' · ' + c[2] : k === 2 ? c[1] + ' BPM · ' + c[2] : c[1];
    }
    const s = m.sliders[k - 4];
    return s ? s.label + ' ' + s.value : '';
  }

  // ---- drawing (all on whole pixels: rectangles and the pixel font) ------------

  // Rows of the layout, in screen pixels.
  const Y = { band: 0, bandH: 22, title: 26, titleH: 18, name: 46, value: 60, bar: 88, barH: 8, sub: 98, toast: 102, toastH: 24, low: 130, status: 151 };

  // A button's band: what it does, in its LED colour; bright (inverted) as its LED
  // is, dim when it can do nothing now, empty when the button does nothing.
  function band(k, y, b, st) {
    const x = k * COL;
    if (!b) {
      g.fillStyle = VOID;
      g.fillRect(x + 2, y, COL - 4, Y.bandH);
      return;
    }
    const lit = st === 'on', off = st === 'off';
    g.fillStyle = lit ? CL.css(b.key) : CL.css(b.key, off ? 0.07 : 0.2);
    g.fillRect(x + 2, y, COL - 4, Y.bandH);
    const fg = lit ? BG : CL.css(b.key, off ? 0.35 : 1);
    let cx = x + 8;
    if (b.chip) {
      if (lit) { g.fillStyle = BG; g.fillRect(cx, y + 2, 16, 18); px(b.chip, cx + 3, y + 1, 2, CL.css(b.key)); }
      else chip(cx, y + 2, b.chip, b.key, off);
      cx += 22;
    }
    const iw = b.icon ? ICONS[b.icon][0].length * 2 : 0;
    if (b.icon && !b.after) { icon(b.icon, cx, y + 4, 2, fg); cx += iw + 6; }
    cx += px(b.label, cx, y + 2, 2, fg) + 6;
    if (b.icon && b.after) icon(b.icon, cx, y + 4, 2, fg);
  }

  // A segmented bar: n blocks over the column, each in the colour colourOf(i) gives.
  function segments(x, y, w, n, colourOf) {
    const gap = 2, sw = Math.floor((w - gap * (n - 1)) / n);
    for (let i = 0; i < n; i++) {
      g.fillStyle = colourOf(i) || FAINT;
      g.fillRect(x + i * (sw + gap), y, sw, Y.barH);
    }
  }

  // A value, as large as fits: ×3, or ×2 when it is long.
  function big(t, x, colour) {
    const w = COL - 16;
    if (pxW(t, 3) <= w) px(t, x, Y.value, 3, colour);
    else px(t, x, Y.value + 6, 2, colour, w);
  }

  function knobName(t, x) {
    icon('knob', x, Y.name + 4, 1, DIM);
    px(String(t).toUpperCase(), x + 11, Y.name, 2, DIM, COL - 27);
  }

  function titleBar(x0, x1, key, label, text, right, on) {
    g.fillStyle = CL.css(key, on ? 0.22 : 0.1);
    g.fillRect(x0 + 2, Y.title, x1 - x0 - 4, Y.titleH);
    chip(x0 + 6, Y.title, label, key);
    const rw = right ? pxW(right, 2) + 10 : 0;
    px(text, x0 + 28, Y.title - 1, 2, on ? CL.css(key) : DIM, x1 - x0 - 36 - rw);
    if (right) px(right, x1 - rw, Y.title - 1, 2, TEXT);
  }

  // The Macro page: a title bar over all eight columns, a macro a column.
  function drawMacros(m) {
    titleBar(0, W, 'mix', 'K', 'MACROS ' + (m.macroPage === '2/2' ? '9-16' : '1-8'), m.macroPage, true);
    m.macros.forEach((x, k) => {
      const cx = k * COL + 8, w = COL - 16;
      knobName(x.label, cx);
      big(x.value, cx, x.used ? TEXT : DIM);
      const n = 16, lit = Math.round(x.bar * n);
      segments(cx, Y.bar, w, n, (i) => (i < lit ? '#c9a6ff' : null));
    });
  }

  function draw(m) {
    g.imageSmoothingEnabled = false;
    g.fillStyle = BG;
    g.fillRect(0, 0, W, H);
    if (m.macros) {
      g.fillStyle = FAINT;
      for (let k = 1; k < 8; k++) g.fillRect(k * COL, Y.title + Y.titleH + 2, 1, Y.low - Y.title - Y.titleH - 4);
      for (let k = 0; k < 8; k++) { band(k, Y.band, UPPER[k], m.upper[k]); band(k, Y.low, LOWER[k], m.lower[k]); }
      drawMacros(m);
      drawToast(m);
      return;
    }
    const from = m.picture ? 2 : 0;
    // Faint lines between the eight encoders' columns, over the knob part.
    g.fillStyle = FAINT;
    for (let k = from + 1; k < 8; k++) g.fillRect(k * COL, Y.title + Y.titleH + 2, 1, Y.low - Y.title - Y.titleH - 4);
    for (let k = 0; k < 8; k++) {
      band(k, Y.band, UPPER[k], m.upper[k]);
      band(k, Y.low, LOWER[k], m.lower[k]);
    }
    if (m.picture && pic) {
      // The picture, letterboxed into columns 1 and 2 between the bands.
      const top = Y.title, h0 = Y.low - 4 - top;
      const s = Math.min(240 / pic.width, h0 / pic.height);
      const w = Math.round(pic.width * s), h = Math.round(pic.height * s);
      g.drawImage(pic, Math.round((240 - w) / 2), top + Math.round((h0 - h) / 2), w, h);
    }
    // Columns 1 to 4: the mixer, under a bar with the selected pad.
    const c1 = m.cols[1];
    titleBar(from * COL, 4 * COL, m.padKey, String(m.padCh + 1), 'PAD ' + c1[1] + ' · ' + c1[2] + (c1[3] ? ' · ' + c1[3] : ''), '', c1[2] !== 'empty');
    for (let k = from; k < 4; k++) {
      const c = m.cols[k], x = k * COL + 8, w = COL - 16;
      knobName(c[0], x);
      if (k === 0) {
        big(c[1], x, TEXT);
        // A block a scene row: launched bright green, cued dim green, with clips grey.
        segments(x, Y.bar, w, Math.max(1, m.scenes.length), (i) => ({ l: CL.css('go'), q: CL.css('go', 0.45), c: '#5a5666' })[m.scenes[i]]);
        px(c[2], x, Y.sub, 2, CL.css('go'), w);
      } else if (k === 1) {
        big(c[1], x, CL.css(m.padKey));
        // Whether the pad's object shows: the bar lit in its colour.
        segments(x, Y.bar, w, 1, () => CL.css(m.padKey, m.padShown ? 1 : 0.15));
        px(c[3] || c[2], x, Y.sub, 2, CL.css(m.padKey), w);
      } else if (k === 2) {
        big(c[1], x, TEXT);
        px(c[2], x, Y.sub, 2, DIM, w);
      } else {
        // The beat in the bar, as on the Clips pane: four pixel blocks.
        for (let b = 0; b < 4; b++) {
          g.fillStyle = b === m.beat ? CL.css('go') : FAINT;
          g.fillRect(x + b * 27, Y.value + 6, 22, 18);
        }
        if (c[2]) px(c[2], x, Y.bar - 3, 1, CL.css('go'), w);
        px(c[1], x, Y.sub, 2, DIM, w);
      }
    }
    // Columns 5 to 8: the effect card's title bar, then a slider a column.
    titleBar(4 * COL, W, m.tabKey, m.tabKey === 'mix' ? 'M' : String(parseInt(m.tabKey, 10) + 1), m.header + (m.header && !m.on ? ' (off)' : ''), m.page, m.on);
    for (let k = 0; k < 4; k++) {
      const s = m.sliders[k];
      if (!s) continue;
      const x = (4 + k) * COL + 8, w = COL - 16;
      knobName(s.label, x);
      big(s.value, x, TEXT);
      const n = 16;
      const lit = Math.round(s.bar * n);
      segments(x, Y.bar, w, n, (i) => (i < lit ? CL.css(m.tabKey) : null));
    }
    drawToast(m);
  }

  function drawToast(m) {
    if (m.msg) {
      g.fillStyle = '#1d1b24';
      g.fillRect(0, Y.toast, W, Y.toastH);
      g.fillStyle = CL.css(m.tabKey);
      g.fillRect(0, Y.toast, 4, Y.toastH);
      px(m.msg, 14, Y.toast + 2, 2, TEXT, W - 28);
    }
    // The bottom row: MIDI diagnostics, small.
    if (m.status) px(m.status, 4, Y.status, 1, /^MIDI ok/.test(m.status) ? DIM : WARN, W - 8);
    stats.draws++;
  }

  // The page's copy of the screen, when it is shown.
  function toMirror() {
    if (mg && ui.mirror && !ui.mirror.hidden) mg.drawImage(canvas, 0, 0);
  }

  // Draw the model if it changed (or the picture is on); true if it did.
  function render(m, key) {
    if (key === drawnKey && !m.picture) return false;
    draw(m);
    drawnKey = key;
    toMirror();
    return true;
  }

  // The test page's packing: BGR565 little-endian, masked, 2048-byte lines.
  function encode() {
    const px = g.getImageData(0, 0, W, H).data;
    for (let y = 0; y < H; y++) {
      const row = y * LINE;
      for (let x = 0; x < W; x++) {
        const i = (y * W + x) * 4;
        const v = ((px[i + 2] >> 3) << 11) | ((px[i + 1] >> 2) << 5) | (px[i] >> 3);
        const o = row + x * 2;
        frame[o] = (v & 0xff) ^ MASK[o & 3];
        frame[o + 1] = (v >> 8) ^ MASK[(o + 1) & 3];
      }
      for (let o = row + W * 2; o < row + LINE; o++) frame[o] = MASK[o & 3];
    }
    stats.encodes++;
  }

  function blackFrame() {
    if (!black) {
      black = new Uint8Array(LINE * H);
      for (let o = 0; o < black.length; o++) black[o] = MASK[o & 3];
    }
    return black;
  }

  async function send(d, data) {
    await d.transferOut(1, HEADER);
    for (let o = 0; o < data.length; o += CHUNK) await d.transferOut(1, data.subarray(o, o + CHUNK));
    stats.frames++;
  }

  // ---- the send loop -----------------------------------------------------------

  // Runs on its own timer, not the page's frame loop: at most 20 frames a second,
  // one at a time, and only drawn and packed again when something on it changed.
  async function step() {
    if (busy || !dev) return;
    const m = model();
    const key = JSON.stringify(m);
    const now = performance.now();
    const changed = key !== lastKey || m.picture;
    if (!changed && now - sentAt < KEEPALIVE) return;
    if (changed) {
      render(m, key);
      encode();
      lastKey = key;
    }
    busy = true;
    const d = dev;
    try {
      await send(d, frame);
      sentAt = performance.now();
    } catch (e) {
      if (dev === d) lost('The Push screen stopped (' + e.message + '). Press Push screen to try again.');
    } finally {
      busy = false;
    }
  }

  async function loop() {
    if (running) return;
    running = true;
    while (dev) {
      const t0 = performance.now();
      await step();
      await new Promise((r) => setTimeout(r, Math.max(10, MIN_GAP - (performance.now() - t0))));
    }
    running = false;
  }

  function lost(text) {
    dev = null;
    lastKey = null;
    setState('off');
    MV.midi.setPushOwned(false);
    say(text);
  }

  // With no Push sending: keep the mirror and the diagnostics line up to date.
  function idle() {
    if (ui.diag && MV.midi.diag) {
      const t = MV.midi.diag().text;
      if (ui.diag.textContent !== t) ui.diag.textContent = t;
    }
    if (dev || !ui.mirror || ui.mirror.hidden) return;
    const m = model();
    render(m, JSON.stringify(m));
  }

  function showMirror(on) {
    if (!ui.mirror) return;
    ui.mirror.hidden = !on;
    if (ui.mirrorButton) ui.mirrorButton.classList.toggle('on', !!on);
    if (on) { drawnKey = null; idle(); toMirror(); }
  }

  // ---- connecting -----------------------------------------------------------

  function stopRetry() {
    if (retry) clearTimeout(retry.timer);
    retry = null;
  }

  // After the screen could not be claimed (Live holding it), try again every few
  // seconds for a while, so it comes up by itself once Live lets go.
  function retryLater(d) {
    if (!retry) retry = { until: performance.now() + RETRY_FOR, dev: d };
    if (performance.now() > retry.until) { retry = null; return; }
    retry.timer = setTimeout(() => { if (retry && !dev) connect(d, true); }, RETRY_MS);
  }

  async function connect(d, again) {
    if (!d || dev || state === 'connecting') return false;
    setState('connecting');
    try {
      if (!d.opened) await d.open();
      if (d.configuration === null) await d.selectConfiguration(1);
    } catch (e) {
      setState('off');
      say('Could not open the Push (' + e.message + ').');
      return false;
    }
    try {
      await d.claimInterface(0);
    } catch (e) {
      setState('off');
      say(LIVE_MSG);
      retryLater(d);
      return false;
    }
    stopRetry();
    dev = d;
    lastKey = null;
    sentAt = -1e9;
    setState('on');
    // The screen is ours, so Live is not running: Push's Live Port counts too, and
    // Push 2 goes to User mode (midi.js).
    MV.midi.setPushOwned(true);
    say(again ? 'The Push screen is free again: it shows the mixer.' : '');
    loop();
    return true;
  }

  async function disconnect() {
    stopRetry();
    const d = dev;
    dev = null;
    lastKey = null;
    setState('off');
    if (!d) return;
    MV.midi.setPushOwned(false);
    // Wait for a frame on its way, then leave the screen black.
    for (let k = 0; busy && k < 50; k++) await new Promise((r) => setTimeout(r, 10));
    try { await send(d, blackFrame()); } catch (e) { /* unplugged */ }
    try { await d.releaseInterface(0); } catch (e) { /* already let go */ }
    try { await d.close(); } catch (e) { /* already closed */ }
  }

  // The page is going away: a black frame and let go, as far as there is time for.
  function unload() {
    const d = dev;
    if (!d) return;
    dev = null;
    try {
      d.transferOut(1, HEADER).catch(() => {});
      const b = blackFrame();
      for (let o = 0; o < b.length; o += CHUNK) d.transferOut(1, b.subarray(o, o + CHUNK)).catch(() => {});
      d.releaseInterface(0).catch(() => {});
    } catch (e) { /* gone already */ }
  }

  const isPush2 = (d) => d && d.vendorId === VENDOR && d.productId === PRODUCT;

  async function press() {
    if (state === 'on') { disconnect(); return; }
    if (!usb) { say('This browser has no WebUSB, so it cannot draw on the Push screen. Use Chrome, Edge or Brave.'); return; }
    stopRetry();
    let d = null;
    try {
      const known = await usb.getDevices();
      d = known.find(isPush2) || null;
      if (!d) d = await usb.requestDevice({ filters: [{ vendorId: VENDOR, productId: PRODUCT }] });
    } catch (e) {
      say('No Push 2 picked.');
      return;
    }
    connect(d);
  }

  // ---- encoders and buttons -------------------------------------------------

  function show(t) { msg = { text: t, until: performance.now() + MSG_MS }; }

  // Ticks to whole steps for the encoders that step through a list.
  function clicks(k, d) {
    acc[k] = (acc[k] || 0) + d;
    const n = Math.trunc(acc[k] / CLICKS);
    acc[k] -= n * CLICKS;
    return n;
  }

  function moveCue(n) {
    const C = MV.clips;
    const rows = C.pads.length / 4;
    let r = C.cued != null ? C.cued : C.launched != null ? C.launched : n > 0 ? -1 : rows;
    for (let left = Math.abs(n); left > 0; left--) {
      let k = r + Math.sign(n);
      while (k >= 0 && k < rows && !rowHas(k)) k += Math.sign(n);
      if (k < 0 || k >= rows) break;
      r = k;
    }
    if (r >= 0 && r < rows && r !== C.cued) C.cue(r);
    show(C.cued != null ? 'Cued scene ' + (C.cued + 1) : 'No scene cued');
  }

  function movePad(n) {
    const C = MV.clips;
    let i = C.selectedPad;
    for (let left = Math.abs(n); left > 0; left--) {
      let k = i + Math.sign(n);
      while (k >= 0 && k < C.pads.length && !C.pads[k]) k += Math.sign(n);
      if (k < 0 || k >= C.pads.length) break;
      i = k;
    }
    if (i !== C.selectedPad) C.selectPad(i);
    const p = C.pads[i];
    show('Pad ' + (i + 1) + (p ? ' · ' + p.clip : ''));
  }

  function moveTempo(d) {
    const v = MV.tempo.setBpm(MV.tempo.bpm + d * (shift ? 0.1 : 1));
    show(bpmText(v) + ' BPM');
  }

  function moveQuant(n) {
    const Q = MV.tempo.quantise;
    const i = Math.max(0, Q.findIndex((x) => x.id === P.opt('launch.q', 'off')));
    const j = P.clamp(i + n, 0, Q.length - 1);
    if (j !== i) { P.setOpt('launch.q', Q[j].id); MV.tempo.repaint(); }
    show('Launch ' + Q[j].label.toLowerCase());
  }

  // A slider moved by an encoder, in slider travel, as a hand on it would: through
  // P.set (so the arrangement records it), and knobs mapped to it pick it up again.
  function moveSlider(k, d) {
    const cur = current();
    const id = cur && cur.ids[k];
    if (!id || !P.specs[id]) return;
    P.set(id, P.denorm(id, P.norm(id, P.base[id]) + d * (shift ? FINE : STEP)));
    MV.midi.touched(id);
    show((cur.inst ? cur.inst.name + ' ' : '') + P.specs[id].label + ' ' + P.specs[id].fmt(P.values[id]));
  }

  // A macro moved by encoder k, as a hand on it would (recorded, picked up again).
  function moveMacro(k, d) {
    const x = MV.mod.macroPage()[k];
    if (!x) return;
    P.set(x.id, P.denorm(x.id, P.norm(x.id, P.base[x.id]) + d * (shift ? FINE : STEP)));
    MV.midi.touched(x.id);
    show(x.name + ' ' + P.specs[x.id].fmt(P.values[x.id]));
  }

  function setMacroMode(on) {
    macroMode = !!on && !!MV.mod;
    if (macroMode) show('Macros ' + (MV.mod.page ? '9-16' : '1-8'));
  }

  function turn(k, d) {
    if (macroMode) moveMacro(k, d);
    else if (k === 0) { const n = clicks(0, d); if (n) moveCue(n); }
    else if (k === 1) { const n = clicks(1, d); if (n) movePad(n); }
    else if (k === 2) moveTempo(d);
    else if (k === 3) { const n = clicks(3, d); if (n) moveQuant(n); }
    else moveSlider(k - 4, d);
  }

  function selectFx(d) {
    const cur = current();
    if (!cur || !cur.inst) return;
    const next = cur.chain[cur.index + d];
    if (!next) return;
    MV.mixer.selectCard(cur.tab, next.uid);
    if (next.card && next.card.scrollIntoView) next.card.scrollIntoView({ block: 'nearest' });
    show(tabName(cur.tab) + ' · ' + next.name);
  }

  function turnPage(d) {
    if (macroMode) { MV.mod.setPage(P.clamp(MV.mod.page + d, 0, 1)); show('Macros ' + (MV.mod.page ? '9-16' : '1-8')); return; }
    const cur = current();
    if (!cur || !cur.inst) return;
    const p = P.clamp(cur.page + d, 0, cur.count - 1);
    pages.set(cur.inst.key, p);
    show(cur.inst.name + ' page ' + (p + 1) + '/' + cur.count);
  }

  // Can this button do anything now (for its light)?
  function can(id) {
    if (macroMode) return (id === 'push.pagePrev' && MV.mod.page > 0) || (id === 'push.pageNext' && MV.mod.page < 1);
    const cur = current();
    if (!cur || !cur.inst) return false;
    if (id === 'push.fxPrev') return cur.index > 0;
    if (id === 'push.fxNext') return cur.index < cur.chain.length - 1;
    if (id === 'push.pagePrev') return cur.page > 0;
    if (id === 'push.pageNext') return cur.page < cur.count - 1;
    return false;
  }

  function button(id, fn) {
    return { type: 'button', fire: () => { fired[id] = performance.now(); fn(); } };
  }

  MV.push2 = {
    // opts: { button, note, picture, mirror, mirrorButton, diag } the Push screen
    // button, its message line, the box the Picture on Push switch goes in, the box
    // for the screen's copy and its button, the MIDI list's diagnostics line.
    init(opts) {
      ui = opts || {};
      canvas = el('canvas');
      canvas.width = W;
      canvas.height = H;
      g = canvas.getContext('2d', { willReadFrequently: true });
      g.imageSmoothingEnabled = false;
      if (ui.mirror) {
        mirror = el('canvas');
        mirror.id = 'pushMirrorCanvas';
        mirror.width = W;
        mirror.height = H;
        mirror.title = 'The Push 2 screen (a copy, pixel for pixel)';
        mg = mirror.getContext('2d');
        mg.imageSmoothingEnabled = false;
        ui.mirror.append(mirror);
        showMirror(!!P.opt(MIRROR, false));
        if (ui.mirrorButton) ui.mirrorButton.addEventListener('click', () => { const on = ui.mirror.hidden; P.setOpt(MIRROR, on); showMirror(on); });
      }
      setInterval(idle, IDLE_MS);
      if (ui.picture) {
        const label = el('label', 'device');
        label.title = 'Columns 1 and 2 of the Push screen show the picture (more work for the computer)';
        const box = el('input');
        box.type = 'checkbox';
        box.checked = !!P.opt(PICTURE, false);
        box.addEventListener('change', () => P.setOpt(PICTURE, box.checked));
        label.append(box, el('span', 'dname', 'Picture on Push'));
        ui.picture.append(label);
      }
      setState('off');
      if (ui.button) ui.button.addEventListener('click', press);
      usb = navigator.usb || null;
      window.addEventListener('beforeunload', unload);
      window.addEventListener('pagehide', unload);
      if (!usb) return;
      // A Push 2 allowed before comes back by itself, now and whenever it is plugged in.
      usb.getDevices().then((list) => { const d = list.find(isPush2); if (d) connect(d); }).catch(() => {});
      usb.addEventListener('connect', (e) => { if (isPush2(e.device) && !dev) connect(e.device); });
      usb.addEventListener('disconnect', (e) => {
        if (e.device === dev) lost('The Push was unplugged.');
        if (retry && e.device === retry.dev) stopRetry();
      });
    },

    get state() { return state; },
    get connected() { return !!dev; },
    press,
    disconnect,

    // Once a frame, right after the picture is drawn (main.js): the WebGL canvas
    // only holds its picture until the frame ends, so the copy is made here.
    grab(src) {
      if (!dev || !P.opt(PICTURE, false)) return;
      const now = performance.now();
      if (now - picAt < MIN_GAP) return;
      picAt = now;
      if (!pic) {
        pic = el('canvas');
        pic.width = 240;
        pic.height = 135;
        pg = pic.getContext('2d');
      }
      // The picture's own shape (format.js), letterboxed in the Push's 16:9 box.
      const k = Math.min(pic.width / (src.width || 1), pic.height / (src.height || 1));
      const w = Math.round(src.width * k), h = Math.round(src.height * k);
      pg.fillStyle = '#000';
      pg.fillRect(0, 0, pic.width, pic.height);
      try { pg.drawImage(src, (pic.width - w) >> 1, (pic.height - h) >> 1, w, h); } catch (e) { /* no picture yet */ }
    },

    // midi.js host hooks (through main.js): what an unmapped Push CC or note does.
    // Any Push port, Live or User (Push sends the same messages on both).
    cc(num, device) { return isPush(device) && CCS[num] ? CCS[num] : null; },
    note(num, device) { return isPush(device) && num >= 0 && num < 8 ? 'push.touch.' + (num + 1) : null; },

    target(id) {
      let m = /^push\.enc\.(\d)$/.exec(id);
      if (m) { const k = parseInt(m[1], 10) - 1; return { type: 'encoder', turn: (d) => turn(k, d) }; }
      if (id === 'push.tempo') return { type: 'encoder', turn: moveTempo };
      if (id === 'push.shift') return { type: 'pad', press: () => { shift = true; }, release: () => { shift = false; } };
      m = /^push\.touch\.(\d)$/.exec(id);
      if (m) {
        const k = parseInt(m[1], 10) - 1;
        return { type: 'pad', press: () => touched.add(k), release: () => { if (touched.delete(k)) { const t = touchText(k, model()); if (t) show(t); } } };
      }
      if (id === 'push.fxPrev') return button(id, () => selectFx(-1));
      if (id === 'push.fxNext') return button(id, () => selectFx(1));
      if (id === 'push.pagePrev') return button(id, () => turnPage(-1));
      if (id === 'push.pageNext') return button(id, () => turnPage(1));
      if (id === 'push.macros') return button(id, () => setMacroMode(!macroMode));
      m = /^push\.tab\.(mix|cam|obj)$/.exec(id);
      if (m) {
        return button(id, () => {
          macroMode = false;
          const key = m[1] === 'obj' ? (MV.clips.selectedObject || 'obj') : m[1];
          MV.mixer.select(key);
          show('Inspector: ' + tabName(key));
        });
      }
      return null;
    },

    // Lights for the default buttons: tabs bright when shown; the effect and page
    // buttons dim when they can do something, dark when not, bright just as fired.
    light(id) {
      // in the tab's colour (colours.js): 'on.2', 'dim.mix'
      if (id === 'push.macros') return macroMode ? 'on.mix' : 'dim.mix';
      const m = /^push\.tab\.(mix|cam|obj)$/.exec(id);
      if (m) {
        const sel = MV.mixer ? MV.mixer.selected : 'mix';
        const on = !macroMode && (m[1] === 'obj' ? /^o/.test(sel) : sel === m[1]);
        return (on ? 'on.' : 'dim.') + (m[1] === 'obj' ? LOWER[0].key : 'mix');
      }

      if (!/^push\.(fx|page)(Prev|Next)$/.test(id)) return null;
      if (performance.now() - (fired[id] || -1e9) < MV.midi.flashMs) return 'on';
      return can(id) ? 'dim' : 'off';
    },

    // For tests: the strings each column draws (no pixels).
    texts() {
      const m = model();
      return { cols: m.cols, header: m.header, page: m.page, sliders: m.sliders.map((s) => s && [s.label, s.value]), msg: m.msg,
        macros: m.macros ? m.macros.map((x) => [x.label, x.value]) : null, macroPage: m.macroPage };
    },
    stats,
    get shift() { return shift; },
    get macroMode() { return macroMode; },
    setMacroMode,
    // The screen's canvas and the page's copy, and the pixel font (for tests and the layout).
    get canvas() { return canvas; },
    get mirror() { return mirror; },
    font: { chars: FONT_CHARS, width: GW, height: GH, glyph, draw: (ctx, text, x, y, scale, colour) => px(text, x, y, scale, colour, null, ctx) },
    // For tests: draw the screen as it is now (whether or not a Push is there).
    render() { const m = model(); drawnKey = null; render(m, JSON.stringify(m)); return m; },
    showMirror(on) { P.setOpt(MIRROR, !!on); showMirror(!!on); },
    colour: (key) => CL.rgb(key),
    // For tests: connect to a stand-in device (open, selectConfiguration,
    // claimInterface, transferOut, releaseInterface, close). Resolves to true once
    // it is sending, false if it could not claim the screen.
    fake(d) { stopRetry(); return connect(d); },
    get retrying() { return !!retry; },
    liveMessage: LIVE_MSG,
  };
})();
