// Plug-and-play MIDI with learn-style mapping.
//
// The page hands over a host object:
//   target(id)      -> { type: 'slider', get(), set(v) } with v in 0..1,
//                      or { type: 'button', fire() },
//                      or { type: 'encoder', turn(d) } for a relative knob (Push's
//                      encoders: 1..63 is +d, 65..127 is d - 128),
//                      or { type: 'pad', press(), release() } (hears note off too), or null
//   note(num, dev)  -> the target an unmapped note plays by default (the clip pads), or null
//   cc(num, dev)    -> the target an unmapped CC drives by default (Push's scene buttons), or null
//   light(id)       -> how a target's light should look now: 'off', 'dim', 'on', or for pads
//                      'empty' | 'loaded' | 'playing' | 'missing' | 'queued', for scenes
//                      'empty' | 'clips' | 'cued' | 'launched' | 'queued'; null for no light
//   onMaps()        -> mappings or learn state changed, redraw the learn dots
//   onDevices()     -> the device list changed
//   onActivity(name)-> a listening device sent something
//
// MV.midi.tap(fn) hands fn a record of every message from every input, whether or
// not it drove anything. The monitor (mididebug.js) is built on that.
//
// Mappings are saved per controller name, so each controller keeps its own
// layout and replugging just works.
//
// Lights go the other way: a controller with an output of the same name (Push's
// User Port by default, others when ticked) is sent each mapped control's state
// back on the same note or CC, so its pads and buttons show what they do.
//
// Push with Live closed. Without Live, Push 2 stays in its Live MIDI mode and sends
// everything on its Live Port. So while push2.js holds the Push screen (which Live
// would hold if it were running), setPushOwned(true) makes every Push port count:
// the Live Port is listened to and lit too (unless unticked in the device list),
// and, with SysEx allowed, Push 2 is switched to User mode (Push 2 'set MIDI mode'
// SysEx F0 00 21 1D 01 01 0A 01 F7, per the published spec: 0 Live, 1 User, 2 Dual)
// and given the channel colours (colours.js). Letting go of the screen, or the page
// closing, switches it back to Live mode (mode 0), so Live finds Push as it expects.
// Lights go to the Push output whose name matches the Push input that last sent
// something, or to every Push output until one has. diag() says what it all is.
(function () {
  const MV = (window.MV = window.MV || {});

  const LS_MAPS = 'mv.midi.maps';
  const LS_LISTEN = 'mv.midi.listen';
  const LS_LIGHTS = 'mv.midi.lights';

  // Light values per kind of control. The Push 2 numbers are from its MIDI spec and
  // not yet checked on hardware: pads and the RGB buttons (scene buttons, the two
  // rows under the display) take palette indices (0 off, 122 white, 124 dark grey,
  // 125 blue, 126 green, 127 red); the plain white buttons take a brightness
  // (0 off, 1 to 6 dim, 127 bright). Other controllers just get on (127) or off (0).
  //
  // 'queued' (a launch waiting for its beat) blinks. On Push's RGB pads and buttons
  // the blinking is Push's own: per the Push 2 spec, the MIDI channel of a Note On or
  // CC picks an animation (1 none, 2 to 6 one-shot, 7 to 11 pulsing, 12 to 16
  // blinking, each from a 24th note to a half note), going between the colour last
  // sent on channel 1 and the new one. So a pair [base, colour] sends the base on
  // channel 1, then the colour on PUSH_BLINK_CH (blinking in eighth notes, which Push
  // times by its own clock unless sent MIDI clock). Not yet checked on hardware.
  // Everything else blinks in software (BLINK).
  const PUSH_BLINK_CH = 14;
  const BLINK = 'blink';
  const LIGHTS = {
    rgb: { off: 0, empty: 0, dim: 124, on: 122, loaded: 124, playing: 126, missing: 127, clips: 124, cued: 125, launched: 126, queued: [124, 126] },
    white: { off: 0, empty: 0, dim: 4, on: 127, loaded: 4, playing: 127, missing: 4, clips: 4, cued: 20, launched: 127, queued: BLINK },
    plain: { off: 0, empty: 0, dim: 0, on: 127, loaded: 0, playing: 127, missing: 0, clips: 0, cued: 127, launched: 127, queued: BLINK },
  };
  const BLINK_MS = 125; // a software blink: on and off four times a second
  const FLASH_MS = 150; // how long a momentary button stays bright after it fired (see main.js)
  const isPush = MV.isPush; // colours.js
  const pushRgbCc = (n) => (n >= 20 && n <= 27) || (n >= 36 && n <= 43) || (n >= 102 && n <= 109);

  function load(key) {
    try { return JSON.parse(localStorage.getItem(key)) || {}; } catch (e) { return {}; }
  }
  function save(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) { /* private window */ }
  }

  let maps = load(LS_MAPS);       // { deviceName: { 'cc:1:14': targetId } }
  let listen = load(LS_LISTEN);   // { deviceName: true | false }
  let lightsPref = load(LS_LIGHTS); // { deviceName: true | false }: send it lights
  let host = null;
  let access = null;
  let learning = null;
  let status = 'starting';        // starting | ok | unsupported | denied
  let sysexOk = false;            // the browser allowed SysEx
  let fakeSysex = null;           // tests: true / false instead of the browser's answer
  let pushOwned = false;          // push2.js holds the Push screen, so Live is not running
  const modeSent = new Set();     // Push outputs switched to User mode and given the palette
  // What came from Push ports, for diag().
  const pushIn = { count: 0, last: '', at: 0, active: null, seen: new Set() };
  const state = {};               // 'device|key' -> { last, picked }
  const taps = [];                // monitor hooks: called with a record for every message

  // Live gets first claim on the Ableton boxes, so the engine ignores them unless
  // told otherwise. The exception is a Push's User Port: Live leaves that one to
  // other software (press User on Push 2, switch Push 3 to User mode). And while
  // the mixer holds the Push screen, Live is not running, so every Push port counts.
  function listens(name) {
    if (name in listen) return listen[name];
    if (/user port/i.test(name)) return true;
    if (isPush(name)) return pushOwned;
    return !/\bmove\b/i.test(name);
  }

  const sysexOn = () => (fakeSysex != null ? fakeSysex : sysexOk);

  function connected() {
    if (!access) return [];
    return Array.from(access.inputs.values()).filter((i) => i.state === 'connected');
  }

  // Two inputs with the same name (a controller with several ports, or plugged in
  // twice) get "#2", "#3" so the monitor can tell them apart.
  function portLabels() {
    const count = {};
    return connected().map((input) => {
      const name = input.name || 'Unknown controller';
      count[name] = (count[name] || 0) + 1;
      return { input, name, port: count[name] > 1 ? name + ' #' + count[name] : name };
    });
  }

  function attach() {
    // A Push output that went away is switched again when it comes back.
    if (access && access.outputs) {
      const live = new Set(Array.from(access.outputs.values()).filter((o) => o.state !== 'disconnected').map((o) => o.name));
      for (const name of Array.from(modeSent)) if (!live.has(name) && !fakes.has(name)) modeSent.delete(name);
    }
    for (const p of portLabels()) {
      p.input.onmidimessage = (e) => onMessage(p.name, e.data, { port: p.port, time: e.timeStamp });
    }
    refreshLights(); // a controller that just came back gets every light again
    syncMode();      // a Push that just came back goes to User mode again (while the screen is held)
    host.onDevices();
  }

  // Turn raw bytes into a record the monitor can show: what kind of message, which
  // control, what value. Only 'cc', 'note' and 'noteoff' go on to drive anything.
  function decode(name, d, meta) {
    const now = performance.now();
    const r = {
      device: name,
      port: (meta && meta.port) || name,
      time: meta && typeof meta.time === 'number' ? meta.time : now, // when the computer received it
      now,                                                           // when the page got to it
      bytes: Array.from(d || []),
      kind: 'other', ch: null, num: null, val: null,
      listened: listens(name),
      target: null,
      action: 'unused',   // unused | ignored | unmapped | learned | pickup | set | fired | released | held
      out: null,          // slider position after the message, 0..1
    };
    if (!d || !d.length) return r;
    const st = d[0];
    if (st >= 0xf8) { r.kind = 'rt'; return r; }
    if (st >= 0xf0) { r.kind = 'sys'; return r; }
    r.ch = (st & 0x0f) + 1;
    const type = st & 0xf0;
    const a = d.length > 1 ? d[1] : 0;
    const b = d.length > 2 ? d[2] : 0;
    if (type === 0xb0) { r.kind = 'cc'; r.num = a; r.val = b; }
    else if (type === 0x90 && b > 0) { r.kind = 'note'; r.num = a; r.val = b; }
    else if (type === 0x90 || type === 0x80) { r.kind = 'noteoff'; r.num = a; r.val = b; }
    else if (type === 0xe0) { r.kind = 'bend'; r.val = (b << 7) | a; }
    else if (type === 0xd0) { r.kind = 'touch'; r.val = a; }
    else if (type === 0xa0) { r.kind = 'polytouch'; r.num = a; r.val = b; }
    else if (type === 0xc0) { r.kind = 'prog'; r.val = a; }
    return r;
  }

  function onMessage(name, d, meta) {
    const r = decode(name, d, meta);
    if (isPush(name) && r.kind !== 'rt' && r.kind !== 'sys' && r.kind !== 'other') notePush(r);
    route(r);
    for (const fn of taps) {
      try { fn(r); } catch (e) { console.error(e); }
    }
  }

  // A message from a Push port: counted and remembered for diag(), and the port it
  // came on is where lights go from now on (see litDevices).
  function notePush(r) {
    pushIn.count++;
    pushIn.at = performance.now();
    pushIn.seen.add(r.device);
    const what = r.kind === 'cc' ? 'cc ' + r.num + ' val ' + r.val
      : r.kind === 'note' ? 'note ' + r.num + ' vel ' + r.val
        : r.kind === 'noteoff' ? 'note off ' + r.num : r.kind + (r.num != null ? ' ' + r.num : '') + (r.val != null ? ' ' + r.val : '');
    pushIn.last = what + ' ch ' + r.ch;
    if (r.listened && pushIn.active !== r.device) {
      pushIn.active = r.device;
      refreshLights(); // the port that answers gets every light
    }
  }

  function route(r) {
    const { device: name, kind, ch, num, val } = r;
    if (kind !== 'cc' && kind !== 'note' && kind !== 'noteoff') return;
    if (!r.listened) { r.action = 'ignored'; return; }
    host.onActivity(name);

    // A note off shares its key with the note, so it finds the same mapping.
    const key = (kind === 'noteoff' ? 'note' : kind) + ':' + ch + ':' + num;
    const sk = name + '|' + key;

    // Letting go of a key only matters to a pad (a gate pad stops); it never teaches anything.
    if (kind === 'noteoff') {
      const id = (maps[name] && maps[name][key]) || (host.note && host.note(num, name));
      const t = id && host.target(id);
      if (t && t.type === 'pad') {
        t.release();
        r.target = id;
        r.action = 'released';
      }
      return;
    }
    r.action = 'unmapped';

    if (learning) {
      const t = host.target(learning);
      if (!t) {
        learning = null;
        host.onMaps();
      } else {
        // Sliders take knobs and faders; buttons and pads take pads, keys or a pressed CC button.
        if (t.type === 'slider' && kind !== 'cc') return;
        if (t.type !== 'slider' && kind === 'cc' && val < 64) return;
        // Push sends notes below 36 when an encoder is touched (0 to 7 for the eight
        // above the screen): a hand on a knob is not a pad being chosen.
        if (t.type !== 'slider' && kind === 'note' && num < 36 && isPush(name)) return;
        // Nor is turning one of its encoders (CC 71 to 79, 14, 15) a button being pressed.
        if (t.type !== 'slider' && kind === 'cc' && isPush(name) && ((num >= 71 && num <= 79) || num === 14 || num === 15)) return;
        (maps[name] = maps[name] || {})[key] = learning;
        save(LS_MAPS, maps);
        refreshLights();
        r.target = learning;
        r.action = 'learned';
        learning = null;
        host.onMaps();
        if (t.type !== 'slider') {
          state[sk] = { last: val, picked: true };
          return; // the press that taught the mapping does not also fire it
        }
        state[sk] = { last: null, picked: true };
      }
    }

    // An unmapped note can still play a clip pad (pad k answers to note 36 + k, or
    // its Session-view place on a Push) until it learns a note of its own; an
    // unmapped CC can still launch a scene from Push's scene buttons.
    const def = kind === 'note' ? host.note && host.note(num, name) : host.cc && host.cc(num, name);
    const id = (maps[name] && maps[name][key]) || def || null;
    if (!id) return;
    const t = host.target(id);
    if (!t) return;
    r.target = id;
    const s = state[sk] || (state[sk] = { last: null, picked: false });

    if (t.type === 'pad') {
      // A CC button acts as a pad too: pressed at 64 and up, let go below.
      if (kind === 'cc') {
        const was = (s.last || 0) >= 64;
        s.last = val;
        if ((val >= 64) === was) { r.action = 'held'; return; }
        if (!was) { t.press(); r.action = 'fired'; }
        else { t.release(); r.action = 'released'; }
        return;
      }
      t.press();
      r.action = 'fired';
      return;
    }

    if (t.type === 'button') {
      r.action = 'held';
      if (kind === 'note') { t.fire(); r.action = 'fired'; }
      else {
        if (val >= 64 && (s.last || 0) < 64) { t.fire(); r.action = 'fired'; }
        s.last = val;
      }
      return;
    }
    // A relative encoder says how far it turned, not where it is: no pickup needed.
    if (t.type === 'encoder') {
      if (kind !== 'cc') { r.action = 'held'; return; }
      const d = val < 64 ? val : val - 128;
      if (d) t.turn(d);
      r.action = 'set';
      return;
    }
    if (kind !== 'cc') { r.action = 'held'; return; }

    // Pickup: a knob takes over only once it reaches or passes the current value,
    // so a knob left somewhere else does not make the slider jump.
    const v = val / 127;
    const cur = t.get();
    if (!s.picked) {
      const near = Math.abs(v - cur) < 0.04;
      const crossed = s.last !== null && (s.last - cur) * (v - cur) <= 0;
      if (near || crossed) s.picked = true;
    }
    s.last = v;
    if (s.picked) {
      t.set(v);
      if (r.action !== 'learned') r.action = 'set';
    } else {
      r.action = 'pickup';
    }
    r.out = t.get();
  }

  function mappingsFor(id) {
    const found = [];
    for (const name in maps) {
      for (const key in maps[name]) {
        if (maps[name][key] === id) found.push({ name, key });
      }
    }
    return found;
  }

  // ---- lights ---------------------------------------------------------------

  const sent = {};      // device name -> Map(key -> value last sent)
  const defaults = {};  // device name -> [[key, target id]] for its unmapped notes and CCs
  const fakes = new Map(); // tests: name -> a stand-in output that records what it is sent

  function lightsOn(name) {
    if (name in lightsPref) return lightsPref[name];
    return isPush(name) && (pushOwned || /user port/i.test(name));
  }

  function outputFor(name) {
    if (fakes.has(name)) return fakes.get(name);
    if (!access || !access.outputs) return null;
    for (const o of access.outputs.values()) if (o.name === name && o.state !== 'disconnected') return o;
    return null;
  }

  // Every output there is (and the tests' stand-ins), by name.
  function outputs() {
    const list = [];
    for (const [name, out] of fakes) list.push({ name, out });
    if (access && access.outputs) {
      for (const o of access.outputs.values()) if (o.state !== 'disconnected' && !fakes.has(o.name)) list.push({ name: o.name || '', out: o });
    }
    return list;
  }

  // Controllers that are listened to, want lights and have an output to send them on.
  // Of Push's ports, only the one that last sent something once one has (Push in
  // User mode ignores lights on its Live Port, and in Live mode those on its User
  // Port); until then all of them, which is cheap.
  function litDevices() {
    const names = new Set(fakes.keys());
    for (const input of connected()) names.add(input.name || 'Unknown controller');
    const list = [];
    const active = pushIn.active && names.has(pushIn.active) && listens(pushIn.active) && lightsOn(pushIn.active) && outputFor(pushIn.active)
      ? pushIn.active : null;
    for (const name of names) {
      if (!listens(name) || !lightsOn(name)) continue;
      if (active && isPush(name) && name !== active) continue;
      const out = outputFor(name);
      if (out) list.push({ name, out });
    }
    return list;
  }

  // ---- Push 2 MIDI mode and palette (SysEx; see the top of this file) ----------

  function sendSysex(out, bytes) {
    try { out.send(bytes); return true; } catch (e) { return false; }
  }

  // Push outputs that have not been switched to User mode yet get the switch and
  // the channel colours (on every Push output: the spec takes SysEx on either port).
  function syncMode() {
    if (!pushOwned || !sysexOn()) return;
    let any = false;
    for (const { name, out } of outputs()) {
      if (!isPush(name) || modeSent.has(name)) continue;
      if (!sendSysex(out, MV.colours.modeMessage(1))) continue;
      for (const m of MV.colours.paletteMessages()) sendSysex(out, m);
      modeSent.add(name);
      any = true;
    }
    if (any) {
      pushIn.active = null; // Push answers on its User Port from now on
      refreshLights();      // every light again, in the new mode and colours
    }
  }

  // Back to Live mode on every Push output switched before.
  function releaseMode() {
    for (const { name, out } of outputs()) if (modeSent.has(name)) sendSysex(out, MV.colours.modeMessage(0));
    modeSent.clear();
  }

  // The notes and CCs a controller drives without any learning (worked out once,
  // again when mappings or the pad grid change).
  function defaultsFor(name) {
    if (defaults[name]) return defaults[name];
    const list = [];
    for (let n = 0; n < 128; n++) {
      const a = host.note && host.note(n, name);
      if (a) list.push(['note:1:' + n, a]);
      const b = host.cc && host.cc(n, name);
      if (b) list.push(['cc:1:' + n, b]);
    }
    return (defaults[name] = list);
  }

  // The custom palette (channel colours) is in Push while it was switched to User mode here.
  const customColours = () => modeSent.size > 0;

  function palette(name, kind, num) {
    if (!isPush(name)) return LIGHTS.plain;
    return kind === 'note' || pushRgbCc(num) ? LIGHTS.rgb : LIGHTS.white;
  }

  // v: a value, or [base, colour] for Push's own blinking (see LIGHTS).
  function sendLight(out, key, v) {
    const [kind, ch, num] = key.split(':');
    const status = kind === 'cc' ? 0xb0 : 0x90;
    try {
      if (Array.isArray(v)) {
        out.send([status | ((parseInt(ch, 10) - 1) & 15), parseInt(num, 10), v[0]]);
        out.send([status | ((PUSH_BLINK_CH - 1) & 15), parseInt(num, 10), v[1]]);
      } else {
        out.send([status | ((parseInt(ch, 10) - 1) & 15), parseInt(num, 10), v]);
      }
    } catch (e) { /* unplugged while sending */ }
  }

  // Once a frame: work out every light and send only the ones that changed.
  function lights() {
    if (!host || !host.light) return;
    const blinkOn = Math.floor(performance.now() / BLINK_MS) % 2 === 0;
    for (const { name, out } of litDevices()) {
      const want = new Map();
      const mine = maps[name] || {};
      for (const key in mine) want.set(key, mine[key]);
      for (const [key, id] of defaultsFor(name)) if (!want.has(key)) want.set(key, id);
      const was = sent[name] || (sent[name] = new Map());
      const now = new Map();
      for (const [key, id] of want) {
        const full = host.light(id);
        if (full == null) continue; // a knob or fader: nothing to light
        // 'playing.2': a state and the colour key of what it belongs to (colours.js).
        const dot = full.indexOf('.');
        const st = dot < 0 ? full : full.slice(0, dot);
        const ck = dot < 0 ? null : full.slice(dot + 1);
        const kind = key.slice(0, key.indexOf(':'));
        const pal = palette(name, kind, parseInt(key.slice(key.lastIndexOf(':') + 1), 10));
        let v = ck != null && pal === LIGHTS.rgb ? MV.colours.led(ck, st, customColours()) : null;
        if (v == null) v = pal[st];
        if (v === BLINK) v = blinkOn ? pal.on : pal.dim;
        now.set(key, v == null ? 0 : v);
      }
      // Compared as text, so a [base, colour] pair counts as unchanged too.
      for (const [key, v] of now) {
        if (String(was.get(key)) !== String(v)) { sendLight(out, key, v); was.set(key, v); }
      }
      // A control that lost its mapping goes dark.
      for (const [key, v] of was) {
        if (now.has(key)) continue;
        if (v !== 0) sendLight(out, key, 0);
        was.delete(key);
      }
    }
  }

  // Forget what was sent, so the next frame sends every light again (and turns off
  // the ones nothing maps to any more).
  function refreshLights() {
    for (const name in defaults) delete defaults[name];
    for (const name in sent) for (const key of sent[name].keys()) sent[name].set(key, NaN);
  }

  // The page is going away: every light off, so the controller is not left lit.
  function blankLights() {
    for (const { name, out } of litDevices()) {
      for (const [key, v] of sent[name] || []) if (v !== 0) sendLight(out, key, 0);
      delete sent[name];
    }
  }

  function unload() {
    blankLights();
    releaseMode(); // Push back in Live mode, for Live next time
  }

  // push2.js holds the Push screen (on) or let it go (off).
  function setPushOwned(on) {
    on = !!on;
    if (on === pushOwned) return;
    if (!on) {
      // Lights off on Push while it is still in User mode, then back to Live mode.
      for (const { name, out } of litDevices()) {
        if (!isPush(name)) continue;
        for (const [key, v] of sent[name] || []) if (v !== 0) sendLight(out, key, 0);
        delete sent[name];
      }
      releaseMode();
    }
    pushOwned = on;
    pushIn.active = null;
    if (on) syncMode();
    refreshLights();
    if (host) host.onDevices();
  }

  const short = (name) => String(name).replace(/^ableton\s+/i, '');

  // What the MIDI side sees of Push, as values and as one line of text (shown on
  // the Push screen's bottom row and in the MIDI list), to tell on hardware what is wrong.
  function diag() {
    const now = performance.now();
    const ins = new Set(pushIn.seen);
    for (const i of connected()) if (isPush(i.name)) ins.add(i.name);
    const outs = outputs().filter((o) => isPush(o.name)).map((o) => o.name);
    const lit = litDevices().filter((d) => isPush(d.name)).map((d) => d.name);
    const heard = Array.from(ins).filter(listens);
    const st = fakeSysex != null ? 'ok' : status;
    const d = {
      status: st, sysex: sysexOn(), owned: pushOwned, ins: Array.from(ins), outs, lit, heard,
      active: pushIn.active, count: pushIn.count, last: pushIn.last, ago: pushIn.count ? Math.floor((now - pushIn.at) / 1000) : null,
      mode: modeSent.size ? 'user mode sent' : pushOwned ? (sysexOn() ? 'no Push output for the mode switch' : 'no sysex: Push stays in Live mode') : 'screen not held: User Port only',
    };
    let t;
    if (st === 'unsupported') t = 'MIDI: none in this browser';
    else if (st === 'denied') t = 'MIDI: no access (permission?)';
    else if (st === 'starting') t = 'MIDI: asking for access...';
    else if (!ins.size && !outs.length) t = 'MIDI ok' + (d.sysex ? '' : ' (no sysex)') + ' · no Push ports seen';
    else {
      t = 'MIDI ok' + (d.sysex ? '' : ' (no sysex)')
        + ' · in: ' + (d.active ? short(d.active) : heard.length ? heard.map(short).join(' + ') : 'none listened')
        + ' · out: ' + (lit.length ? lit.map(short).join(' + ') : 'none')
        + ' · ' + d.mode
        + ' · ' + d.count + ' msg' + (d.count === 1 ? '' : 's') + ' from Push'
        + (d.count ? ' · last: ' + d.last + ' · ' + (d.ago < 100 ? d.ago + ' s ago' : 'long ago') : '');
    }
    d.text = t;
    return d;
  }

  MV.midi = {
    flashMs: FLASH_MS,

    init(h) {
      host = h;
      window.addEventListener('beforeunload', unload);
      window.addEventListener('pagehide', unload);
      if (!navigator.requestMIDIAccess) {
        status = 'unsupported';
        host.onDevices();
        return;
      }
      const got = (a) => {
        access = a;
        sysexOk = !!a.sysexEnabled;
        status = 'ok';
        access.onstatechange = attach; // fires on plug and unplug
        attach();
      };
      // SysEx switches Push 2 to User mode and gives it the channel colours; without
      // it everything else still works (lights in Push's fixed colours, and Push
      // listened to on whichever port it sends on).
      navigator.requestMIDIAccess({ sysex: true }).then(got, () =>
        navigator.requestMIDIAccess({ sysex: false }).then(got, () => {
          status = 'denied';
          host.onDevices();
        }));
    },

    get status() { return status; },
    get learning() { return learning; },

    devices() {
      const seen = new Set();
      const list = [];
      for (const input of connected()) {
        const name = input.name || 'Unknown controller';
        if (seen.has(name)) continue;
        seen.add(name);
        list.push({ name, listen: listens(name), lights: outputFor(name) ? lightsOn(name) : null });
      }
      return list;
    },

    setListen(name, on) {
      listen[name] = !!on;
      save(LS_LISTEN, listen);
      refreshLights();
      host.onDevices();
    },

    // Send lights back to this controller (only does anything if it has an output of the same name).
    setLights(name, on) {
      if (!on) blankLights();
      lightsPref[name] = !!on;
      save(LS_LIGHTS, lightsPref);
      refreshLights();
      host.onDevices();
    },

    listening: listens,
    lightsOn,
    setPushOwned,
    get pushOwned() { return pushOwned; },
    get sysex() { return sysexOn(); },
    diag,
    // How a target's light looks now (the host's answer), for the Push screen's bands.
    light: (id) => (host && host.light ? host.light(id) : null),

    // Once a frame (main.js): lights that changed go out to the controllers.
    tick: lights,
    // The pad grid changed size, or something else the default lights depend on.
    refreshLights,
    blankLights,

    // Click on a learn dot: mapped -> unmap; waiting -> cancel; otherwise wait for a control.
    toggleLearn(id) {
      const mapped = mappingsFor(id);
      if (mapped.length) {
        for (const m of mapped) {
          delete maps[m.name][m.key];
          delete state[m.name + '|' + m.key];
          if (!Object.keys(maps[m.name]).length) delete maps[m.name];
        }
        save(LS_MAPS, maps);
        refreshLights();
        if (learning === id) learning = null;
      } else {
        learning = learning === id ? null : id;
      }
      host.onMaps();
    },

    cancelLearn() {
      if (!learning) return;
      learning = null;
      host.onMaps();
    },

    // MIDI map mode (main.js): clicking a control waits for a knob or pad without
    // unmapping it first, so a mapped control can take another controller too.
    // learn(null) or learn of the same id again stops waiting.
    learn(id) {
      learning = !id || learning === id ? null : id;
      host.onMaps();
    },

    // Controls that moved to another id (pads sorted or laid out again: their
    // learned notes go with them). ids: { oldId: newId, ... }, all at once, so
    // pad.1 -> pad.2 and pad.2 -> pad.3 do not run into each other.
    retarget(ids) {
      let changed = false;
      for (const name in maps) {
        for (const key in maps[name]) {
          const to = ids[maps[name][key]];
          if (to) { maps[name][key] = to; changed = true; }
        }
      }
      if (!changed) return;
      save(LS_MAPS, maps);
      refreshLights();
      host.onMaps();
    },

    // Map mode's Delete: forget every mapping of this control.
    unmap(id) {
      if (!mappingsFor(id).length) return false;
      this.toggleLearn(id); // mapped: toggleLearn unmaps
      if (learning === id) { learning = null; host.onMaps(); }
      return true;
    },

    // Short text for map mode's labels, e.g. "Push · CC 71" or "nanoKONTROL · note 36".
    // A second mapping shows as "+1". Empty if unmapped.
    short(id) {
      const m = mappingsFor(id);
      if (!m.length) return '';
      const [kind, , num] = m[0].key.split(':');
      const dev = isPush(m[0].name) ? 'Push' : m[0].name.split(/\s+/)[0].slice(0, 12);
      return dev + ' · ' + (kind === 'cc' ? 'CC ' : 'note ') + num + (m.length > 1 ? ' +' + (m.length - 1) : '');
    },

    // Text for a learn dot's tooltip, e.g. "nanoKONTROL Studio: CC 14 (ch 1)". Empty if unmapped.
    describe(id) {
      return mappingsFor(id)
        .map((m) => {
          const [kind, ch, num] = m.key.split(':');
          return m.name + ': ' + (kind === 'cc' ? 'CC ' : 'note ') + num + ' (ch ' + ch + ')';
        })
        .join(', ');
    },

    // The slider was moved by hand, so its knobs must pick it up again.
    touched(id) {
      for (const m of mappingsFor(id)) {
        const s = state[m.name + '|' + m.key];
        if (s) s.picked = false;
      }
    },

    tap(fn) { taps.push(fn); },

    // Every connected input, for the monitor's report.
    ports() {
      return portLabels().map((p) => ({
        port: p.port,
        maker: p.input.manufacturer || '',
        listen: listens(p.name),
      }));
    },

    // Saved mappings as text lines, e.g. "nanoKONTROL Studio: CC 14 (ch 1) -> zoom".
    mappings() {
      const lines = [];
      for (const name in maps) {
        for (const key in maps[name]) {
          const [kind, ch, num] = key.split(':');
          lines.push(name + ': ' + (kind === 'cc' ? 'CC ' : 'note ') + num + ' (ch ' + ch + ') -> ' + maps[name][key]);
        }
      }
      return lines;
    },

    // For tests: feed a raw message as if it came from a controller.
    inject(name, bytes, meta) { onMessage(name, bytes, meta); },
    // For tests: a stand-in output for a controller name; what it is sent lands in
    // .sent as byte arrays. fakeOutput(name, false) takes it away again.
    fakeOutput(name, on) {
      if (on === false) { fakes.delete(name); delete sent[name]; modeSent.delete(name); return null; }
      const fake = { name, sent: [], send(bytes) { this.sent.push(Array.from(bytes)); } };
      fakes.set(name, fake);
      delete sent[name];
      modeSent.delete(name);
      syncMode();
      return fake;
    },
    // For tests: pretend the browser gave MIDI access with SysEx (true) or without it
    // (false); null: what the browser really said.
    fakeSysex(on) { fakeSysex = on == null ? null : !!on; },
    // For tests: forget what came from Push ports.
    resetDiag() { pushIn.count = 0; pushIn.last = ''; pushIn.at = 0; pushIn.active = null; pushIn.seen.clear(); },
  };
})();
