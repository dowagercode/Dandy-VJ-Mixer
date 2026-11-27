// The colours, in one place: the pads, the objects' outlines and map lines, the
// arrangement's tracks, the inspector's tabs, the Push screen (push2.js) and Push's
// pad and button lights (midi.js) all take their colours from here, so an object is
// the same colour wherever it shows. Objects take their pad slot's colour: the four
// colours cycled by grid column.
//
//   keys      '0' to '3' the slot colours, 'mix' the whole mix (white),
//             'go' Go and Next (the scene buttons above the Push screen).
//   rgb(key)  [r, g, b], 0 to 255.
//   css(key, level)  '#rrggbb', level 1 the colour itself, lower darker.
//
// Push 2 LEDs. While the mixer holds the Push screen (so Live is not running) and
// the browser allows SysEx, midi.js writes these colours into Push 2's LED palette
// at PUSH_SLOTS (indices 1 to 12, bright and dim for each key) with the Push 2
// 'set LED color palette entry' SysEx, then 'reapply color palette', per the
// published Push 2 MIDI spec, and lights pads and buttons with those indices.
// Otherwise (Live may be using the palette, or no SysEx) Push's fixed entries are
// used: 122 white, 124 dark grey, 126 green, as before.
(function () {
  const MV = (window.MV = window.MV || {});

  const COLOURS = {
    0: { name: 'pink', rgb: [255, 79, 163] },
    1: { name: 'teal', rgb: [40, 226, 196] },
    2: { name: 'amber', rgb: [255, 176, 32] },
    3: { name: 'violet', rgb: [150, 110, 255] },
    mix: { name: 'white', rgb: [236, 236, 236] },
    go: { name: 'green', rgb: [96, 240, 96] },
  };
  const KEYS = ['0', '1', '2', '3', 'mix', 'go'];
  // Palette index of each key's bright and dim LED colour (custom entries).
  const PUSH_SLOTS = {};
  KEYS.forEach((k, n) => { PUSH_SLOTS[k] = { bright: 1 + n * 2, dim: 2 + n * 2 }; });
  const LED_DIM = 0.2;   // a dim LED is this much of the colour (LEDs are bright)
  // Push's fixed palette entries (from the spec; the same on every Push 2).
  const FIXED = { white: 122, grey: 124, green: 126, red: 127 };

  const hex = (v) => ('0' + Math.max(0, Math.min(255, Math.round(v))).toString(16)).slice(-2);

  function rgb(key) {
    const c = COLOURS[key];
    return c ? c.rgb.slice() : COLOURS.mix.rgb.slice();
  }

  function css(key, level) {
    const l = level == null ? 1 : level;
    return '#' + rgb(key).map((v) => hex(v * l)).join('');
  }

  // A light state, with a colour key or without, to a Push 2 palette value (an
  // index, or [base, colour] for Push's own blinking). custom: the palette at
  // PUSH_SLOTS is loaded. null: no colour for this state, use the plain table.
  function led(key, state, custom) {
    if (state === 'off' || state === 'empty') return 0;
    if (state === 'missing') return FIXED.red;
    const s = PUSH_SLOTS[key];
    if (!s) return null;
    const bright = custom ? s.bright : key === 'go' ? FIXED.green : null;
    const dim = custom ? s.dim : FIXED.grey;
    if (bright == null) return null;
    if (state === 'on' || state === 'playing' || state === 'launched') return bright;
    if (state === 'dim' || state === 'loaded' || state === 'clips' || state === 'cued') return dim;
    if (state === 'queued') return [dim, bright];
    return null;
  }

  // The SysEx messages that load the custom palette entries into a Push 2, then
  // make it use them. Per the Push 2 MIDI spec: F0 00 21 1D 01 01 03 <index>
  // <r lo7> <r hi1> <g lo7> <g hi1> <b lo7> <b hi1> <w lo7> <w hi1> F7 sets one
  // entry; F0 00 21 1D 01 01 05 F7 reapplies the palette.
  const SYSEX = [0xf0, 0x00, 0x21, 0x1d, 0x01, 0x01];
  function paletteEntry(index, c) {
    const w = Math.round((c[0] + c[1] + c[2]) / 3);
    const out = SYSEX.concat([0x03, index]);
    for (const v of [c[0], c[1], c[2], w]) out.push(v & 0x7f, (v >> 7) & 1);
    out.push(0xf7);
    return out;
  }
  function paletteMessages() {
    const list = [];
    for (const k of KEYS) {
      const c = rgb(k);
      list.push(paletteEntry(PUSH_SLOTS[k].bright, c));
      list.push(paletteEntry(PUSH_SLOTS[k].dim, c.map((v) => Math.round(v * LED_DIM))));
    }
    list.push(SYSEX.concat([0x05, 0xf7]));
    return list;
  }
  // Push 2 'set MIDI mode' (spec: command 0x0A; 0 Live, 1 User, 2 Dual).
  const modeMessage = (mode) => SYSEX.concat([0x0a, mode, 0xf7]);

  // The page's colour variables, for style.css.
  const root = document.documentElement;
  for (const k of KEYS) root.style.setProperty('--c-' + k, css(k));

  MV.colours = {
    keys: KEYS,
    table: COLOURS,
    rgb,
    css,
    // A pad slot's index, an object id ('o3': its pad's slot colour) or an
    // inspector key ('mix', 'cam') to its colour key.
    keyOf(x) {
      if (typeof x === 'number') return String(((x % 4) + 4) % 4);
      if (/^o\d+$/.test(x || '')) return MV.clips && MV.clips.colourKey ? MV.clips.colourKey(x) : 'mix';
      return 'mix';
    },
    led,
    pushSlots: PUSH_SLOTS,
    ledDim: LED_DIM,
    paletteMessages,
    modeMessage,
  };
  // Any port whose name says Push: 'Ableton Push 2 Live Port', '... User Port',
  // 'Push2', 'Ableton Push 2 MIDI 1' on other systems.
  MV.isPush = (name) => /push/i.test(name || '');
})();
