// The link to Ableton Live: a WebSocket to the video-mixer-link Max for Live
// device (video-mixer-link/ in this folder), which runs a small server on
// ws://127.0.0.1:<port> inside Live.
//
//   port       opt 'link.port' (default 49731), set in Setup's Video mixer link box;
//              the same number as the device's Port box
//   look       opt 'link.on' (default on): keep trying to connect. Without the
//              device, it tries again after 1, 2, 4, then every 5 seconds, and only
//              the status line says so (the browser's own developer console still
//              notes each failed try; switching this off stops them)
//   follow     opt 'link.follow' (default on): tempo.js takes Live's tempo, time
//              signature and beat, so launch quantise, autopilot bars, Strobe's
//              sync and the beat dots run on Live's clock; Tap and Set 1 rest
//   audio      opt 'link.audio' (default on): the bass / mid / high bands come
//              from the device's levels (audio.js) instead of the song file
//   transport  opt 'link.transport' (default off): the mixer's Play sends play or
//              stop to Live, and a tempo typed or turned in the mixer goes to Live
//
// Live's beat comes some 60 times a second, each message stamped with the device's
// clock. Between messages the beat runs on at Live's tempo; each message nudges it
// back toward Live (a fifth of the difference, so frame-to-frame jitter does not
// show) or, when it is far out (a seek, a loop, start), puts it straight there.
(function () {
  const MV = window.MV;
  const P = MV.params;

  const DEFAULT_PORT = 49731;
  const BACKOFF = [1000, 2000, 4000, 5000]; // ms before each new try; the last repeats
  const PULL = 0.2;        // share of the difference to Live's beat taken per message
  const JUMP = 0.2;        // beats: further out than this, jump
  const FRESH = 500;       // ms: levels older than this are not used
  const PAINT_MS = 250;    // status repaints at most this often while messages stream

  let Socket = window.WebSocket;
  let later = (fn, ms) => setTimeout(fn, ms);
  let cancel = (id) => clearTimeout(id);
  let fakeCtl = null;

  let ws = null;
  let state = 'off';       // 'off', 'connecting', 'on'
  let tries = 0;
  let timer = null;
  let nextDelay = 0;
  let offset = null;       // our clock minus the device's: the smallest seen
  let anchor = null;       // { beat, at, bps, playing }: Live's beat at our time 'at'
  const live = { tempo: 120, num: 4, den: 4, playing: false, levels: null, levelsAt: -1e9, sendsLevels: true };
  const ui = {};
  let paintedAt = -1e9;

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function clock() { return MV.tempo ? MV.tempo.now() : performance.now(); }

  function port() {
    const p = Math.round(Number(P.opt('link.port', DEFAULT_PORT)));
    return p >= 1024 && p <= 65535 ? p : DEFAULT_PORT;
  }

  const connected = () => state === 'on';
  // Following starts with Live's first state message, not on connecting, so the
  // tempo does not show a made-up 120 for the moment in between.
  const following = () => connected() && anchor !== null && !!P.opt('link.follow', true);
  const controls = () => connected() && !!P.opt('link.transport', false);

  // ---- the connection --------------------------------------------------------

  function drop() {
    if (!ws) return;
    const s = ws;
    ws = null;
    s.onopen = s.onmessage = s.onclose = s.onerror = null;
    try { s.close(); } catch (e) { /* not open yet */ }
  }

  function connect() {
    if (timer != null) cancel(timer);
    timer = null;
    drop();
    if (!P.opt('link.on', true)) { setState('off'); return; }
    setState('connecting');
    let s;
    try { s = new Socket('ws://127.0.0.1:' + port()); } catch (e) { lost(); return; }
    ws = s;
    s.onopen = () => {
      if (ws !== s) return;
      tries = 0;
      offset = null; // a new device clock
      anchor = null;
      setState('on');
    };
    s.onmessage = (e) => { if (ws === s) take(e.data); };
    // A failed try ends in close too; the error itself says nothing more.
    s.onerror = () => {};
    s.onclose = () => { if (ws === s) { ws = null; lost(); } };
  }

  function lost() {
    live.levels = null;
    setState('off');
    if (!P.opt('link.on', true)) return;
    nextDelay = BACKOFF[Math.min(tries, BACKOFF.length - 1)];
    tries++;
    timer = later(() => { timer = null; connect(); }, nextDelay);
    paint(true);
  }

  function send(obj) {
    if (!ws || !connected()) return false;
    try { ws.send(JSON.stringify(obj)); return true; } catch (e) { return false; }
  }

  // ---- what the device says ----------------------------------------------------

  function take(text) {
    let m;
    try { m = JSON.parse(text); } catch (e) { return; }
    if (!m || typeof m !== 'object') return;
    if (m.type === 'hello') {
      live.sendsLevels = m.levels !== false;
      if (!live.sendsLevels) live.levels = null;
      paint(true);
    } else if (m.type === 'state') {
      onState(m);
    }
  }

  function onState(m) {
    const recv = clock();
    const tempo = Number(m.tempo);
    const beat = Number(m.beat);
    if (!(tempo > 0) || !isFinite(beat)) return;
    const changed = tempo !== live.tempo || !!m.playing !== live.playing || m.num !== live.num || m.den !== live.den;
    live.tempo = tempo;
    live.num = m.num >= 1 ? Math.round(m.num) : 4;
    live.den = m.den >= 1 ? Math.round(m.den) : 4;
    live.playing = !!m.playing;
    if (Array.isArray(m.levels) && m.levels.length >= 3) {
      live.levels = m.levels.slice(0, 3).map((v) => Math.max(0, Number(v) || 0));
      live.levelsAt = recv;
    }

    // When the beat was read, on our clock. The device's clock and ours run at the
    // same rate but from different starts; the smallest gap seen between them is the
    // message that was held up least (the page may be busy drawing when one comes),
    // so that gap is the one trusted. It creeps up slowly in case the clocks drift.
    let at = recv;
    const t = Number(m.t);
    if (isFinite(t)) {
      const d = recv - t;
      if (offset == null || d < offset) offset = d;
      else offset += (d - offset) * 0.002;
      at = t + offset;
    }

    const bps = tempo / 60;
    if (!live.playing) {
      anchor = { beat, at, bps, playing: false };
    } else if (!anchor || !anchor.playing || anchor.bps !== bps) {
      anchor = { beat, at, bps, playing: true };
    } else {
      const guess = anchor.beat + ((at - anchor.at) / 1000) * anchor.bps;
      const err = beat - guess;
      anchor = { beat: Math.abs(err) > JUMP ? beat : guess + err * PULL, at, bps, playing: true };
    }
    paint(changed);
    if (changed && MV.tempo) MV.tempo.repaint(); // the tempo shown, and the dots for a new time signature
  }

  // Live's beat now: run on from the last message at Live's tempo.
  function beatNow() {
    if (!anchor) return 0;
    if (!anchor.playing) return anchor.beat;
    return anchor.beat + ((clock() - anchor.at) / 1000) * anchor.bps;
  }

  // ---- the light and Setup -------------------------------------------------------

  function setState(s) {
    if (s === state) return;
    state = s;
    paint(true);
    if (MV.tempo) MV.tempo.repaint(); // Tap, Set 1 and the tempo field rest while following
  }

  function statusText() {
    const p = port();
    if (state === 'on') {
      const sig = live.num + '/' + live.den;
      return 'Connected to Live on port ' + p + ' · ' + round(live.tempo) + ' BPM · ' + sig + ' · ' + (live.playing ? 'playing' : 'stopped') +
        (live.sendsLevels ? '' : ' · levels off on the device');
    }
    if (!P.opt('link.on', true)) return 'Not connected: not looking for the device.';
    if (state === 'connecting') return 'Not connected yet: trying port ' + p + '…';
    return 'Not connected. Looking for the device on port ' + p + ' every ' + Math.round(nextDelay / 1000) + ' s.';
  }

  const round = (v) => String(Math.round(v * 100) / 100);

  function paint(now) {
    const t = performance.now();
    if (!now && t - paintedAt < PAINT_MS) return;
    paintedAt = t;
    if (ui.light) {
      ui.light.classList.toggle('on', state === 'on');
      ui.light.classList.toggle('busy', false);
      ui.light.title = state === 'on'
        ? 'Live: connected on port ' + port() + ' · ' + round(live.tempo) + ' BPM ' + live.num + '/' + live.den + (live.playing ? ' · playing' : ' · stopped') + '. Click for Setup.'
        : 'Live: not connected (looking for the video-mixer-link device on port ' + port() + '). Click for Setup.';
    }
    if (ui.status) {
      ui.status.textContent = statusText();
      ui.status.classList.toggle('on', state === 'on');
    }
  }

  function switchRow(key, def, label, title) {
    const row = el('label', 'device');
    row.title = title;
    const box = el('input');
    box.type = 'checkbox';
    box.checked = !!P.opt(key, def);
    box.addEventListener('change', () => {
      P.setOpt(key, box.checked);
      if (key === 'link.on') connect();
      if (MV.tempo) MV.tempo.repaint();
      paint(true);
    });
    row.append(box, el('span', 'dname', label));
    ui.switches[key] = box;
    return row;
  }

  function build(box) {
    ui.status = el('div', 'linkstatus', '');
    ui.status.setAttribute('aria-live', 'polite');
    const field = (ui.port = el('input', 'bpm'));
    field.type = 'number';
    field.min = 1024;
    field.max = 65535;
    field.step = 1;
    field.id = 'linkPort';
    field.value = String(port());
    field.title = 'The port of the video-mixer-link device (its Port box in Live)';
    field.addEventListener('change', () => {
      const v = Math.round(Number(field.value));
      if (v >= 1024 && v <= 65535) P.setOpt('link.port', v);
      field.value = String(port());
      tries = 0;
      connect();
    });
    const label = el('label', 'tlabel', 'Port');
    label.htmlFor = field.id;
    const again = el('button', 'btn sm', 'Connect');
    again.title = 'Try to connect now';
    again.addEventListener('click', () => { tries = 0; connect(); });
    const row = el('div', 'actions');
    row.append(label, field, again);
    ui.switches = {};
    box.append(ui.status, row,
      switchRow('link.follow', true, 'Follow Live tempo & beat', "Live's tempo, time signature and beat drive launch quantise, autopilot, Strobe's sync and the beat dots"),
      switchRow('link.audio', true, 'Use Live audio for bands', "The bass, mid and high bands come from the device's track instead of the song file"),
      switchRow('link.transport', false, 'Mixer transport controls Live', "The mixer's Play starts and stops Live, and tempo changes in the mixer go to Live"),
      switchRow('link.on', true, 'Look for the Live device', 'Keep trying to connect to the device'));
  }

  MV.link = {
    defaultPort: DEFAULT_PORT,
    backoff: BACKOFF,

    // opts: { light, box } the top bar's Live light and Setup's box.
    init(opts) {
      ui.light = opts && opts.light;
      if (opts && opts.box) build(opts.box);
      connect();
    },

    connect() { tries = 0; connect(); },
    get state() { return state; },
    get connected() { return connected(); },
    get following() { return following(); },
    get controls() { return controls(); },
    get playing() { return connected() && live.playing; },
    get tempo() { return live.tempo; },
    get num() { return live.num; },
    get den() { return live.den; },
    get port() { return port(); },
    get nextDelay() { return nextDelay; },
    beat: beatNow,

    // The levels of the device's track [bass, mid, high] (peaks, 0..1), or null when
    // they are not to be used: not connected, switched off, or not coming.
    levels() {
      if (!connected() || !P.opt('link.audio', true) || !live.levels) return null;
      return clock() - live.levelsAt <= FRESH ? live.levels : null;
    },

    // The mixer's Play: with transport control on, tells Live to start or stop.
    // Returns whether Live will be playing, or null when Live is not controlled.
    pressPlay() {
      if (!controls()) return null;
      const go = !live.playing;
      send({ type: go ? 'play' : 'stop' });
      return go;
    },
    // A tempo set in the mixer goes to Live when the mixer controls it.
    sendTempo(bpm) {
      if (!controls()) return false;
      return send({ type: 'tempo', bpm: Math.round(Number(bpm) * 100) / 100 });
    },
    repaint() { paint(true); },
    // A switch changed elsewhere (the palette): Setup's boxes and the tempo show it.
    syncSetup() {
      if (ui.switches) for (const key in ui.switches) ui.switches[key].checked = !!P.opt(key, key !== 'link.transport');
      if (MV.tempo) MV.tempo.repaint();
      paint(true);
    },
    get statusText() { return statusText(); },

    // For tests: a stand-in WebSocket and timer. Returns a controller:
    //   open()       the socket being tried connects
    //   fail()       it fails (or a connected one is lost)
    //   feed(obj)    a message from the device
    //   retry()      the waiting reconnect happens now
    //   sent         what the page sent, parsed;  delays: the reconnect waits asked for
    // fake(null) puts the real WebSocket back and connects again.
    fake(on) {
      drop();
      if (timer != null) cancel(timer);
      timer = null;
      tries = 0;
      if (on === null) {
        Socket = window.WebSocket;
        later = (fn, ms) => setTimeout(fn, ms);
        cancel = (id) => clearTimeout(id);
        fakeCtl = null;
        connect();
        return null;
      }
      const ctl = (fakeCtl = { sockets: [], sent: [], delays: [], pending: null });
      Socket = function (url) {
        this.url = url;
        this.readyState = 0;
        this.send = (t) => { ctl.sent.push(JSON.parse(t)); };
        this.close = () => { this.readyState = 3; };
        ctl.sockets.push(this);
      };
      later = (fn, ms) => { ctl.delays.push(ms); ctl.pending = fn; return 1; };
      cancel = () => { ctl.pending = null; };
      const cur = () => ctl.sockets[ctl.sockets.length - 1];
      ctl.open = () => { const s = cur(); s.readyState = 1; if (s.onopen) s.onopen(); };
      ctl.fail = () => { const s = cur(); s.readyState = 3; if (s.onerror) s.onerror(); if (s.onclose) s.onclose(); };
      ctl.feed = (obj) => { const s = cur(); if (s.onmessage) s.onmessage({ data: JSON.stringify(obj) }); };
      ctl.retry = () => { const fn = ctl.pending; ctl.pending = null; if (fn) fn(); };
      connect();
      return ctl;
    },
  };
})();
