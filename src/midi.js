// Plug-and-play MIDI with learn-style mapping.
//
// The page hands over a host object:
//   target(id)      -> { type: 'slider', get(), set(v) } with v in 0..1,
//                      or { type: 'button', fire() }, or null
//   onMaps()        -> mappings or learn state changed, redraw the learn dots
//   onDevices()     -> the device list changed
//   onActivity(name)-> a listening device sent something
//
// MV.midi.tap(fn) hands fn a record of every message from every input, whether or
// not it drove anything. The monitor (mididebug.js) is built on that.
//
// Mappings are saved per controller name, so each controller keeps its own
// layout and replugging just works.
(function () {
  const MV = (window.MV = window.MV || {});

  const LS_MAPS = 'mv.midi.maps';
  const LS_LISTEN = 'mv.midi.listen';

  function load(key) {
    try { return JSON.parse(localStorage.getItem(key)) || {}; } catch (e) { return {}; }
  }
  function save(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) { /* private window */ }
  }

  let maps = load(LS_MAPS);       // { deviceName: { 'cc:1:14': targetId } }
  let listen = load(LS_LISTEN);   // { deviceName: true | false }
  let host = null;
  let access = null;
  let learning = null;
  let status = 'starting';        // starting | ok | unsupported | denied
  const state = {};               // 'device|key' -> { last, picked }
  const taps = [];                // monitor hooks: called with a record for every message

  // Live gets first claim on the Ableton boxes, so the engine ignores them unless told otherwise.
  function listens(name) {
    return name in listen ? listen[name] : !/\b(push|move)\b/i.test(name);
  }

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
    for (const p of portLabels()) {
      p.input.onmidimessage = (e) => onMessage(p.name, e.data, { port: p.port, time: e.timeStamp });
    }
    host.onDevices();
  }

  // Turn raw bytes into a record the monitor can show: what kind of message, which
  // control, what value. Only 'cc' and 'note' go on to drive anything.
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
      action: 'unused',   // unused | ignored | unmapped | learned | pickup | set | fired | held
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
    route(r);
    for (const fn of taps) {
      try { fn(r); } catch (e) { console.error(e); }
    }
  }

  function route(r) {
    const { device: name, kind, ch, num, val } = r;
    if (kind !== 'cc' && kind !== 'note') return;
    if (!r.listened) { r.action = 'ignored'; return; }
    host.onActivity(name);

    const key = kind + ':' + ch + ':' + num;
    const sk = name + '|' + key;
    r.action = 'unmapped';

    if (learning) {
      const t = host.target(learning);
      if (!t) {
        learning = null;
        host.onMaps();
      } else {
        // Sliders take knobs and faders; buttons take pads, keys or a pressed CC button.
        if (t.type === 'slider' && kind !== 'cc') return;
        if (t.type === 'button' && kind === 'cc' && val < 64) return;
        (maps[name] = maps[name] || {})[key] = learning;
        save(LS_MAPS, maps);
        r.target = learning;
        r.action = 'learned';
        learning = null;
        host.onMaps();
        if (t.type === 'button') {
          state[sk] = { last: val, picked: true };
          return; // the press that taught the mapping does not also fire it
        }
        state[sk] = { last: null, picked: true };
      }
    }

    const id = maps[name] && maps[name][key];
    if (!id) return;
    const t = host.target(id);
    if (!t) return;
    r.target = id;
    const s = state[sk] || (state[sk] = { last: null, picked: false });

    if (t.type === 'button') {
      r.action = 'held';
      if (kind === 'note') { t.fire(); r.action = 'fired'; }
      else {
        if (val >= 64 && (s.last || 0) < 64) { t.fire(); r.action = 'fired'; }
        s.last = val;
      }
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

  MV.midi = {
    init(h) {
      host = h;
      if (!navigator.requestMIDIAccess) {
        status = 'unsupported';
        host.onDevices();
        return;
      }
      navigator.requestMIDIAccess({ sysex: false }).then(
        (a) => {
          access = a;
          status = 'ok';
          access.onstatechange = attach; // fires on plug and unplug
          attach();
        },
        () => {
          status = 'denied';
          host.onDevices();
        }
      );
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
        list.push({ name, listen: listens(name) });
      }
      return list;
    },

    setListen(name, on) {
      listen[name] = !!on;
      save(LS_LISTEN, listen);
      host.onDevices();
    },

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
  };
})();
