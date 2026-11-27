// The link to Ableton Live: a WebSocket to the video-mixer-link Max for Live
// device (video-mixer-link/ in this folder), which runs a small server inside Live:
// on 127.0.0.1, or, with the device's Network switch on, for the local network.
//
//   host       opt 'link.host' (default 127.0.0.1): the computer Live runs on, an IP
//              address or a name.local; opt 'link.hosts' keeps the recent ones
//   port       opt 'link.port' (default 49731), set in Setup's Video mixer link box;
//              the same number as the device's Port box
//   code       opt 'link.code': the pairing code the device shows with Network on,
//              sent in the page's hello; a page on Live's own computer needs none
//   look       opt 'link.on' (default on): keep trying to connect. Without the
//              device, it tries again after 1, 2, 4, then every 5 seconds, and only
//              the status line says so (the browser's own developer console still
//              notes each failed try; switching this off stops them). Refused by the
//              device (no code, a wrong code, too many wrong codes): it stops
//              trying, says why, and waits for a new code or Connect
//   follow     opt 'link.follow' (default on): tempo.js takes Live's tempo, time
//              signature and beat, so launch quantise, autopilot bars, Strobe's
//              sync and the beat dots run on Live's clock; Tap and Set 1 rest
//   audio      opt 'link.audio' (default on): the bass / mid / high bands come
//              from the device's levels (audio.js) instead of the song file
//   transport  opt 'link.transport' (default off): the mixer's Play sends play or
//              stop to Live, and a tempo typed or turned in the mixer goes to Live
//
// Live's beat comes some 60 times a second, each message stamped with the device's
// clock. To place it on this page's clock the page pings the device now and then
// with its own time; the device answers with its time. The answers that came back
// quickest (the lowest round trip) give the two clocks' offset, NTP-style, whichever
// computer the device is on, and the round trip is shown. Before the first answer
// (or from an older device), the smallest gap seen between the two clocks is used.
// Between messages the beat runs on at Live's tempo; each message nudges it back
// toward Live (a fifth of the difference, so frame-to-frame jitter does not show)
// or, when it is far out (a seek, a loop, start), puts it straight there.
//
// Transients and pitch (analysis.js) can come from the device instead of the
// browser: want() says which analyses the mixer wants (sent as 'analyse' now and
// on every new connection); the device's 'onset' and 'pitch' messages, stamped
// with its clock like the beat, are placed on this page's clock with the same
// offset (place()) and handed to MV.analysis.fromLive().
//
// Find looks for devices on the local network: recent hosts first, then whole
// subnets, by opening a WebSocket to the port on each address with a short time
// out and asking "who are you". A device answers with its name and whether it
// needs a code, nothing more.
(function () {
  const MV = window.MV;
  const P = MV.params;

  const DEFAULT_PORT = 49731;
  const DEFAULT_HOST = '127.0.0.1';
  const BACKOFF = [1000, 2000, 4000, 5000]; // ms before each new try; the last repeats
  const PULL = 0.2;        // share of the difference to Live's beat taken per message
  const JUMP = 0.2;        // beats: further out than this, jump
  const FRESH = 500;       // ms: levels older than this are not used
  const PAINT_MS = 250;    // status repaints at most this often while messages stream
  const PING_FAST = [0, 150, 300, 450, 600, 800]; // ms after connecting: the first pings
  const PING_EVERY = 2000; // ms between pings after that
  const SAMPLES = 16;      // time samples kept...
  const SAMPLE_AGE = 60000; // ...for at most this long (clocks drift slowly)
  const RECENT = 8;        // recent hosts kept
  // Find: home networks' usual subnets, after the recent hosts' own.
  const SUBNETS = ['192.168.0.', '192.168.1.', '10.0.0.', '10.0.1.', '172.16.0.'];
  const PROBE_MS = 300;    // a probe that has not connected by then is given up
  const PROBE_ANSWER = 1000; // ms a connected probe waits for the answer
  const PROBES = 48;       // at once: 1300 addresses in about 8 s

  let Socket = window.WebSocket;
  let later = (fn, ms) => setTimeout(fn, ms);
  let cancel = (id) => clearTimeout(id);
  let pingLater = (fn, ms) => setTimeout(fn, ms);
  let fakeCtl = null;

  let ws = null;
  let state = 'off';       // 'off', 'connecting', 'on'
  let tries = 0;
  let timer = null;
  let nextDelay = 0;
  let refused = null;      // { code, reason } the device's last refusal; no retries then
  let offset = null;       // our clock minus the device's: the smallest gap seen
  let samples = [];        // time pings answered: { rtt, offset, at }
  let sync = null;         // the best recent sample: { offset, rtt }
  let pingId = 0;
  let pingTimer = null;
  let pingN = 0;
  let anchor = null;       // { beat, at, bps, playing }: Live's beat at our time 'at'
  const live = { tempo: 120, num: 4, den: 4, playing: false, levels: null, levelsAt: -1e9, sendsLevels: true, name: '', analysis: false, analysing: null };
  let wanted = null;       // the analyses the mixer wants from the device (analysis.js), or null
  const ui = {};
  let paintedAt = -1e9;
  let finding = null;      // a Find under way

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

  // What the Host field takes: an IPv4 address, a name (studio.local), or IPv6 in
  // brackets; a ws:// in front and a :port behind are taken off (the port goes to
  // the port field). Returns { host, port } or null.
  function parseHost(v) {
    v = String(v == null ? '' : v).trim().replace(/^wss?:\/\//i, '').replace(/\/.*$/, '');
    if (!v) return { host: DEFAULT_HOST, port: null };
    let p = null;
    let m = /^\[([0-9a-f:.]+)\](?::(\d+))?$/i.exec(v);
    if (m) return { host: '[' + m[1].toLowerCase() + ']', port: m[2] ? Number(m[2]) : null };
    if ((v.match(/:/g) || []).length > 1) return /^[0-9a-f:.]+$/i.test(v) ? { host: '[' + v.toLowerCase() + ']', port: null } : null;
    m = /^(.*):(\d+)$/.exec(v);
    if (m) { v = m[1]; p = Number(m[2]); }
    if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*\.?$/i.test(v)) return null;
    return { host: v.replace(/\.$/, '').toLowerCase(), port: p };
  }

  function host() {
    const h = parseHost(P.opt('link.host', DEFAULT_HOST));
    return h ? h.host : DEFAULT_HOST;
  }

  const isLocalHost = (h) => /^(127\.\d+\.\d+\.\d+|localhost|\[::1\])$/i.test(h);
  const code = () => String(P.opt('link.code', '') || '').replace(/\D/g, '');
  const recent = () => (Array.isArray(P.opt('link.hosts', [])) ? P.opt('link.hosts', []) : []).filter((h) => parseHost(h));
  const url = (h, p) => 'ws://' + h + ':' + p;

  const connected = () => state === 'on';
  // Following starts with Live's first state message, not on connecting, so the
  // tempo does not show a made-up 120 for the moment in between.
  const following = () => connected() && anchor !== null && !!P.opt('link.follow', true);
  const controls = () => connected() && !!P.opt('link.transport', false);

  // ---- the connection --------------------------------------------------------

  function drop() {
    stopPings();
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
    refused = null;
    setState('connecting');
    let s;
    try { s = new Socket(url(host(), port())); } catch (e) { lost(); return; }
    ws = s;
    s.onopen = () => {
      if (ws !== s) return;
      tries = 0;
      offset = null; // a new device clock
      samples = [];
      sync = null;
      anchor = null;
      // The page's hello: the code, which a device on another computer asks for.
      // Connected once the device's own hello comes back.
      const hi = { type: 'hello', client: 'video-mixer', version: 2 };
      if (code()) hi.code = code();
      raw(hi);
    };
    s.onmessage = (e) => { if (ws === s) take(e.data); };
    // A failed try ends in close too; the error itself says nothing more.
    s.onerror = () => {};
    s.onclose = (e) => {
      if (ws !== s) return;
      ws = null;
      // 4000-4999: the device refused this page (pairing); trying again would not help.
      if (e && e.code >= 4000 && e.code < 5000) refused = { code: e.code, reason: String(e.reason || 'refused') };
      lost();
    };
  }

  function lost() {
    stopPings();
    live.levels = null;
    setState('off');
    if (!P.opt('link.on', true) || refused) { paint(true); return; }
    nextDelay = BACKOFF[Math.min(tries, BACKOFF.length - 1)];
    tries++;
    timer = later(() => { timer = null; connect(); }, nextDelay);
    paint(true);
  }

  function raw(obj) {
    if (!ws) return false;
    try { ws.send(JSON.stringify(obj)); return true; } catch (e) { return false; }
  }

  function send(obj) {
    return connected() ? raw(obj) : false;
  }

  function remember(h) {
    const list = [h].concat(recent().filter((x) => x !== h)).slice(0, RECENT);
    if (JSON.stringify(list) !== JSON.stringify(P.opt('link.hosts', []))) P.setOpt('link.hosts', list);
    fillHosts();
  }

  // ---- the two clocks ------------------------------------------------------------

  function stopPings() {
    if (pingTimer != null) clearTimeout(pingTimer);
    pingTimer = null;
  }

  function ping() {
    pingTimer = null;
    if (!connected()) return;
    raw({ type: 'time', id: ++pingId, t0: Math.round(clock() * 1000) / 1000 });
    pingN++;
    const wait = pingN < PING_FAST.length ? PING_FAST[pingN] - PING_FAST[pingN - 1] : PING_EVERY;
    pingTimer = pingLater(ping, wait);
  }

  // A ping's answer: t0 our clock when sent, t1 the device's when it answered,
  // t2 ours now. The device answered about half way through the round trip.
  function onTime(m) {
    const t2 = clock();
    const t0 = Number(m.t0), t1 = Number(m.t1);
    if (!isFinite(t0) || !isFinite(t1)) return;
    const rtt = t2 - t0;
    if (!(rtt >= 0) || rtt > 10000) return;
    samples.push({ rtt, offset: (t0 + t2) / 2 - t1, at: t2 });
    samples = samples.filter((x) => t2 - x.at <= SAMPLE_AGE).slice(-SAMPLES);
    // The quickest round trip is the one held up least, so its middle is the surest.
    const best = samples.reduce((a, b) => (b.rtt < a.rtt ? b : a));
    sync = { offset: best.offset, rtt: best.rtt, last: rtt, samples: samples.length };
    paint(false);
  }

  // ---- what the device says ----------------------------------------------------

  function take(text) {
    let m;
    try { m = JSON.parse(text); } catch (e) { return; }
    if (!m || typeof m !== 'object') return;
    if (m.type === 'hello') {
      live.sendsLevels = m.levels !== false;
      live.name = typeof m.name === 'string' ? m.name : '';
      live.analysis = !!m.analysis; // a device that can send transients and pitch
      if (!live.sendsLevels) live.levels = null;
      if (state !== 'on') {
        setState('on');
        remember(host());
        pingN = 0;
        stopPings();
        ping();
        live.analysing = null;
        if (wanted) raw(Object.assign({ type: 'analyse' }, wanted));
      }
      paint(true);
    } else if (m.type === 'state') {
      if (state === 'on') onState(m);
    } else if (m.type === 'time') {
      onTime(m);
    } else if (m.type === 'onset' || m.type === 'pitch' || m.type === 'analyse') {
      if (state !== 'on') return;
      if (m.type === 'analyse') live.analysing = { onsets: Array.isArray(m.onsets) ? m.onsets.slice() : [], pitch: !!m.pitch, off: m.off || {} };
      if (MV.analysis) MV.analysis.fromLive(m, place(m.t));
    }
  }

  // A time on the device's clock, on this page's: with the ping answers' offset,
  // else the smallest gap seen (see onState). Never later than now.
  function place(t) {
    const now = clock();
    t = Number(t);
    if (!isFinite(t)) return now;
    const off = sync ? sync.offset : offset;
    return off == null ? now : Math.min(now, t + off);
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

    // When the beat was read, on our clock. With ping answers, the device's time
    // plus the measured offset, wherever the device is. Until then: the clocks run
    // at the same rate from different starts, and the smallest gap seen between
    // them is the message that was held up least (the page may be busy drawing
    // when one comes), so that gap is the one trusted. It creeps up slowly in case
    // the clocks drift.
    let at = recv;
    const t = Number(m.t);
    if (isFinite(t)) {
      const d = recv - t;
      if (offset == null || d < offset) offset = d;
      else offset += (d - offset) * 0.002;
      at = t + (sync ? sync.offset : offset);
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

  // ---- Find: devices on the local network ------------------------------------------

  // A private IPv4 address of this computer, if WebRTC still tells it (browsers now
  // mostly give a name.local instead): its /24 is looked through first.
  function ownSubnets() {
    return new Promise((resolve) => {
      let pc = null;
      const found = [];
      const done = () => { try { if (pc) pc.close(); } catch (e) { /* closed */ } resolve(found); };
      try {
        pc = new RTCPeerConnection({ iceServers: [] });
        pc.createDataChannel('find');
        pc.onicecandidate = (e) => {
          const m = e && e.candidate && /(?:^|\s)((?:10|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d+\.\d+)\.\d+\s/.exec(e.candidate.candidate + ' ');
          if (m && !found.includes(m[1] + '.')) found.push(m[1] + '.');
        };
        pc.createOffer().then((o) => pc.setLocalDescription(o)).catch(done);
        setTimeout(done, 600);
      } catch (e) { done(); }
    });
  }

  // The addresses to try, in order: the host field and recent hosts, then whole /24s.
  function candidates(subnets) {
    const out = [];
    const add = (h) => { if (h && !out.includes(h)) out.push(h); };
    add(host());
    recent().forEach(add);
    for (const sub of subnets) for (let i = 1; i <= 254; i++) add(sub + i);
    return out;
  }

  function probe(h, p, f) {
    return new Promise((resolve) => {
      let s;
      let over = false;
      let to = null;
      const stopper = () => end(null);
      const end = (found) => {
        if (over) return;
        over = true;
        clearTimeout(to);
        f.sockets.delete(s);
        f.ends.delete(stopper);
        if (s) { s.onopen = s.onmessage = s.onclose = s.onerror = null; try { s.close(); } catch (e) { /* not open */ } }
        resolve(found);
      };
      try { s = new Socket(url(h, p)); } catch (e) { resolve(null); return; }
      f.sockets.add(s);
      f.ends.add(stopper);
      to = setTimeout(() => end(null), PROBE_MS);
      s.onopen = () => {
        clearTimeout(to);
        to = setTimeout(() => end(null), PROBE_ANSWER);
        try { s.send(JSON.stringify({ type: 'who' })); } catch (e) { end(null); }
      };
      s.onmessage = (e) => {
        let m = null;
        try { m = JSON.parse(e.data); } catch (x) { /* not ours */ }
        if (!m || m.device !== 'video-mixer-link') return;
        // A device on this computer says hello at once: no code needed.
        if (m.type === 'hello') end({ host: h, name: m.name || h, code: false });
        else if (m.type === 'who') end({ host: h, name: m.name || h, code: !!m.code });
      };
      s.onerror = () => {};
      s.onclose = () => end(null);
    });
  }

  // opts: { hosts: [...] } tries these instead of whole subnets (after the recent
  // hosts), for tests. Resolves with what was found: [{ host, name, code }].
  function find(opts) {
    stopFind();
    const f = (finding = { done: 0, total: 0, found: [], sockets: new Set(), ends: new Set(), stopped: false });
    paintFind();
    const p = port();
    const subnets = opts && opts.hosts ? Promise.resolve([]) : ownSubnets();
    return subnets.then((own) => {
      if (f.stopped) return f.found;
      const mine = recent().concat(host()).map((h) => (/^(\d+\.\d+\.\d+\.)\d+$/.exec(h) || [])[1]).filter((x) => x && !/^127\./.test(x));
      const list = candidates(opts && opts.hosts ? [] : own.concat(mine, SUBNETS));
      if (opts && opts.hosts) opts.hosts.forEach((h) => { if (!list.includes(h)) list.push(h); });
      f.total = list.length;
      let next = 0;
      const worker = () => {
        if (f.stopped || next >= list.length) return Promise.resolve();
        const h = list[next++];
        return probe(h, p, f).then((found) => {
          f.done++;
          if (found && !f.stopped) { f.found.push(found); paintFind(true); } else paintFind();
          return worker();
        });
      };
      const workers = [];
      for (let i = 0; i < PROBES; i++) workers.push(worker());
      return Promise.all(workers).then(() => {
        if (finding === f) { f.finished = true; finding = null; }
        paintFind(true, f);
        return f.found;
      });
    });
  }

  // Cancel: every probe socket is closed.
  function stopFind() {
    const f = finding;
    if (!f) return;
    f.stopped = true;
    finding = null;
    for (const end of Array.from(f.ends)) end();
    f.ends.clear();
    f.sockets.clear();
    paintFind(true, f);
  }

  let findPaintedAt = -1e9;
  function paintFind(now, f) {
    f = f || finding;
    if (!ui.find) return;
    const t = performance.now();
    if (!now && t - findPaintedAt < 120) return;
    findPaintedAt = t;
    ui.find.textContent = finding ? 'Cancel' : 'Find';
    ui.find.title = finding ? 'Stop looking' : 'Look for the device on this network (other computers need its Network switch on)';
    if (!f) { ui.found.hidden = true; return; }
    ui.found.hidden = false;
    ui.findNote.textContent = finding
      ? 'Looking… ' + f.done + (f.total ? ' of ' + f.total : '') + ' addresses · found ' + f.found.length
      : (f.stopped ? 'Stopped. ' : 'Done. ') + (f.found.length ? 'Found ' + f.found.length + ': click one to use it.' : 'No device found. Is its Network switch on, and the firewall letting Live in? Type the address shown on the device.');
    ui.foundList.textContent = '';
    for (const d of f.found) {
      const b = el('button', 'btn sm linkfound', d.name + (d.name !== d.host ? ' · ' + d.host : '') + (d.code ? ' · code needed' : ''));
      b.dataset.host = d.host;
      b.title = 'Use ' + d.host;
      b.addEventListener('click', () => useHost(d.host, d.code));
      ui.foundList.append(b);
    }
  }

  function useHost(h, needsCode) {
    setHost(h);
    if (ui.host) ui.host.value = host();
    if (needsCode && !code() && ui.code) { ui.code.focus(); paint(true); return; }
    tries = 0;
    connect();
  }

  function setHost(v) {
    const h = parseHost(v);
    if (!h) return false;
    P.setOpt('link.host', h.host);
    if (h.port >= 1024 && h.port <= 65535) {
      P.setOpt('link.port', h.port);
      if (ui.port) ui.port.value = String(port());
    }
    return true;
  }

  // ---- the light and Setup -------------------------------------------------------

  function setState(s) {
    if (s === state) return;
    state = s;
    paint(true);
    if (MV.tempo) MV.tempo.repaint(); // Tap, Set 1 and the tempo field rest while following
  }

  const where = () => host() + ', port ' + port();
  function ms(v) { return v < 10 ? String(Math.round(v * 10) / 10) : String(Math.round(v)); }

  function statusText() {
    if (state === 'on') {
      const sig = live.num + '/' + live.den;
      return 'Connected to Live on ' + where() + (sync ? ' · ' + ms(sync.rtt) + ' ms' : '') + ' · ' + round(live.tempo) + ' BPM · ' + sig + ' · ' + (live.playing ? 'playing' : 'stopped') +
        (live.sendsLevels ? '' : ' · levels off on the device');
    }
    if (refused) {
      return 'Refused by the device on ' + host() + ': ' + refused.reason + '. ' +
        (refused.code === 4029 ? 'Wait a minute, then press Connect.' : 'Type the pairing code shown on the device, then press Connect.');
    }
    if (!P.opt('link.on', true)) return 'Not connected: not looking for the device.';
    if (state === 'connecting') return 'Not connected yet: trying ' + where() + '…';
    return 'Not connected. Looking for the device on ' + where() + ' every ' + Math.round(nextDelay / 1000) + ' s.';
  }

  const round = (v) => String(Math.round(v * 100) / 100);

  function syncText() {
    if (!sync) return '';
    return ' · round trip ' + ms(sync.rtt) + ' ms (last ' + ms(sync.last) + ' ms), clocks ' + ms(Math.abs(sync.offset)) + ' ms apart';
  }

  function paint(now) {
    const t = performance.now();
    if (!now && t - paintedAt < PAINT_MS) return;
    paintedAt = t;
    if (ui.light) {
      ui.light.classList.toggle('on', state === 'on');
      ui.light.classList.toggle('busy', false);
      ui.light.title = state === 'on'
        ? 'Live: connected on port ' + port() + ' of ' + host() + (live.name ? ' (' + live.name + ')' : '') + ' · ' + round(live.tempo) + ' BPM ' + live.num + '/' + live.den + (live.playing ? ' · playing' : ' · stopped') + syncText() + '. Click for Setup.'
        : refused ? 'Live: refused by the device on ' + host() + ' (' + refused.reason + '). Click for Setup.'
          : 'Live: not connected (looking for the video-mixer-link device on ' + where() + '). Click for Setup.';
    }
    if (ui.status) {
      ui.status.textContent = statusText();
      ui.status.title = state === 'on' ? syncText().replace(/^ · /, '') : '';
      ui.status.classList.toggle('on', state === 'on');
      ui.status.classList.toggle('bad', !!refused);
    }
  }

  function fillHosts() {
    if (!ui.hosts) return;
    ui.hosts.textContent = '';
    for (const h of [DEFAULT_HOST].concat(recent().filter((x) => x !== DEFAULT_HOST))) {
      const o = el('option');
      o.value = h;
      ui.hosts.append(o);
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

  function labelled(text, input) {
    const l = el('label', 'tlabel', text);
    l.htmlFor = input.id;
    return l;
  }

  function build(box) {
    ui.status = el('div', 'linkstatus', '');
    ui.status.setAttribute('aria-live', 'polite');

    const hf = (ui.host = el('input', 'bpm linkhost'));
    hf.type = 'text';
    hf.id = 'linkHost';
    hf.spellcheck = false;
    hf.autocomplete = 'off';
    hf.setAttribute('autocapitalize', 'off');
    hf.placeholder = DEFAULT_HOST;
    hf.value = host();
    hf.title = "The computer Live runs on: 127.0.0.1 for this one, or the address the device shows (192.168.1.20, or a name.local; on Windows prefer the address)";
    ui.hosts = el('datalist');
    ui.hosts.id = 'linkHosts';
    hf.setAttribute('list', ui.hosts.id);
    fillHosts();
    hf.addEventListener('change', () => {
      if (!setHost(hf.value)) { hf.value = host(); return; }
      hf.value = host();
      tries = 0;
      connect();
    });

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

    const cf = (ui.code = el('input', 'bpm linkcode'));
    cf.type = 'text';
    cf.id = 'linkCode';
    cf.inputMode = 'numeric';
    cf.autocomplete = 'off';
    cf.maxLength = 9;
    cf.placeholder = '——————';
    cf.value = code();
    cf.title = "The pairing code the device shows with Network on. Not needed on Live's own computer.";
    cf.addEventListener('change', () => {
      P.setOpt('link.code', String(cf.value).replace(/\D/g, '').slice(0, 6));
      cf.value = code();
      tries = 0;
      connect();
    });

    const again = el('button', 'btn sm', 'Connect');
    again.title = 'Try to connect now';
    again.addEventListener('click', () => { tries = 0; connect(); });
    const row1 = el('div', 'actions');
    row1.append(labelled('Host', hf), hf, ui.hosts, labelled('Port', field), field);
    const row2 = el('div', 'actions');
    ui.find = el('button', 'btn sm', 'Find');
    ui.find.addEventListener('click', () => { if (finding) stopFind(); else find(); });
    row2.append(labelled('Code', cf), cf, again, ui.find);

    ui.found = el('div', 'linkfind');
    ui.found.hidden = true;
    ui.findNote = el('div', 'hint');
    ui.findNote.setAttribute('aria-live', 'polite');
    ui.foundList = el('div', 'linkfoundlist');
    ui.found.append(ui.findNote, ui.foundList);
    paintFind(true);

    ui.switches = {};
    box.append(ui.status, row1, row2, ui.found,
      switchRow('link.follow', true, 'Follow Live tempo & beat', "Live's tempo, time signature and beat drive launch quantise, autopilot, Strobe's sync and the beat dots"),
      switchRow('link.audio', true, 'Use Live audio for bands', "The bass, mid and high bands come from the device's track instead of the song file"),
      switchRow('link.transport', false, 'Mixer transport controls Live', "The mixer's Play starts and stops Live, and tempo changes in the mixer go to Live"),
      switchRow('link.on', true, 'Look for the Live device', 'Keep trying to connect to the device'));
  }

  MV.link = {
    defaultPort: DEFAULT_PORT,
    defaultHost: DEFAULT_HOST,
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
    get host() { return host(); },
    get local() { return isLocalHost(host()); },
    get refused() { return refused; },
    get nextDelay() { return nextDelay; },
    // The clock estimate: { offset (ours minus the device's, ms), rtt, last, samples } or null.
    get sync() { return sync; },
    parseHost,
    beat: beatNow,
    ping() { stopPings(); ping(); },

    find,
    stopFind,
    get finding() { return finding; },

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
    // The analyses wanted from the device: { onsets: { <band>: { sens, gap } } or
    // null, pitch: bool }, or null for none. Sent now and on each new connection.
    want(w) {
      wanted = w || null;
      return send(Object.assign({ type: 'analyse' }, wanted || { onsets: null, pitch: false }));
    },
    get wanted() { return wanted; },
    // What the device said it will send ({ onsets: [bands], pitch, off: {...} }),
    // whether it can analyse at all, and place() for a device time.
    get analysing() { return connected() ? live.analysing : null; },
    get canAnalyse() { return connected() && live.analysis; },
    place,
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
    //   refuse(code, reason)  the device closes it with a refusal
    //   feed(obj)    a message from the device
    //   retry()      the waiting reconnect happens now
    //   sent         what the page sent, parsed;  delays: the reconnect waits asked for
    // Time pings are not repeated by themselves (MV.link.ping() sends one).
    // fake(null) puts the real WebSocket back and connects again.
    fake(on) {
      drop();
      stopFind();
      if (timer != null) cancel(timer);
      timer = null;
      tries = 0;
      if (on === null) {
        Socket = window.WebSocket;
        later = (fn, ms) => setTimeout(fn, ms);
        cancel = (id) => clearTimeout(id);
        pingLater = (fn, ms) => setTimeout(fn, ms);
        fakeCtl = null;
        connect();
        return null;
      }
      const ctl = (fakeCtl = { sockets: [], sent: [], delays: [], pending: null });
      Socket = function (u) {
        this.url = u;
        this.readyState = 0;
        this.send = (t) => { ctl.sent.push(JSON.parse(t)); };
        this.close = () => { this.readyState = 3; };
        ctl.sockets.push(this);
      };
      later = (fn, ms) => { ctl.delays.push(ms); ctl.pending = fn; return 1; };
      cancel = () => { ctl.pending = null; };
      pingLater = () => null;
      const cur = () => ctl.sockets[ctl.sockets.length - 1];
      ctl.open = () => { const s = cur(); s.readyState = 1; if (s.onopen) s.onopen(); };
      ctl.fail = () => { const s = cur(); s.readyState = 3; if (s.onerror) s.onerror(); if (s.onclose) s.onclose({ code: 1006, reason: '' }); };
      ctl.refuse = (c, reason) => { const s = cur(); s.readyState = 3; if (s.onclose) s.onclose({ code: c, reason }); };
      ctl.feed = (obj) => { const s = cur(); if (s.onmessage) s.onmessage({ data: JSON.stringify(obj) }); };
      ctl.retry = () => { const fn = ctl.pending; ctl.pending = null; if (fn) fn(); };
      connect();
      return ctl;
    },
  };
})();
