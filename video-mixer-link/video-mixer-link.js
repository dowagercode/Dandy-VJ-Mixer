// video-mixer-link: the Node for Max half of the Max for Live device.
//
// The browser mixer cannot hear UDP or OSC, but it can open a WebSocket. So this
// script, run by [node.script video-mixer-link.js @autostart 1] inside the device,
// is a tiny WebSocket server: on 127.0.0.1 only, or, with the Network switch on, on
// every network interface, so a mixer on another computer of the same network can
// connect with the device's pairing code. It is written on Node's own 'http',
// 'crypto' and 'os' modules, with no npm packages, so nothing has to be installed:
// the device works as soon as it is dropped on a track.
//
//   Max -> here     'lom <property> <value>'   what live.object read from the Live set
//                                               (current_song_time, tempo, is_playing,
//                                               signature_numerator, signature_denominator)
//                   'level <band> <peak>'      the peak of each band, every 16 ms
//                   'port <n>'                 the port number box (restarts the server)
//                   'levels <0|1>'             the "Send levels" switch
//                   'network <0|1>'            the "Network" switch (restarts the server)
//                   'code <n>'                 the saved pairing code (0: none yet)
//                   'newcode'                  the "New code" button
//                   'pitch <hz>'               fzero~'s estimate of the track's pitch
//                   'onsetsw <0|1>' / 'pitchsw <0|1>'  the "Onsets" and "Pitch" switches
//   here -> Max     'lom set tempo <bpm>' / 'lom call start_playing' / 'lom call stop_playing'
//                   'status <words…>'          the status line on the device
//                   'info <words…>'            the address line: where other computers connect
//                   'code <n>'                 a new pairing code, kept by the patch (saved with the set)
//                   'ready'                    sent once at start, so the patch sends
//                                               its port and switch (Max drops messages
//                                               sent before the script runs)
//
//   here -> browser  {"type":"hello", ...} on connecting (a page on another computer:
//                    once its own hello has the right code), then up to ~60 a second
//                    {"type":"state","t":ms,"playing":bool,"tempo":bpm,"num":4,"den":4,
//                     "beat":12.345,"levels":[bass,mid,high]}
//                    t is this process's clock when the beat was read, so the browser
//                    can measure time between messages without its own frame delays.
//                    {"type":"time","id":n,"t0":ms,"t1":ms} the answer to a time ping, t1 this
//                    process's clock, so the page can tell the two clocks' offset and the delay
//                    {"type":"analyse","onsets":[bands],"pitch":bool,"off":{...}} what it will
//                    send that page, and {"type":"onset","t":ms,"band":"low","strength":1.4},
//                    {"type":"pitch","t":ms,"hz":220.1,"conf":0.93}, to pages that asked
//   browser -> here  {"type":"hello","code":"123456"} first (the code only needed from
//                    another computer), {"type":"time","id":n,"t0":ms} now and then,
//                    {"type":"play"} / {"type":"stop"} / {"type":"tempo","bpm":128}
//                    {"type":"analyse","onsets":{"low":{"sens":0.5,"gap":100},…}|null,"pitch":bool}
//                    (plain text 'play', 'stop', 'tempo 128' works too, for testing by hand)
//   Refusals close the WebSocket with a reason the page shows: 4001 pairing code needed,
//   4003 wrong pairing code (or the code was changed), 4029 too many wrong codes.
//
// Outside Max (tests), require('max-api') fails; the file then only exports its parts.
'use strict';

const http = require('http');
const crypto = require('crypto');
const os = require('os');

const DEFAULT_PORT = 49731;          // far from the usual OSC (57120, 9000) and dev-server ports
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'; // fixed by the WebSocket standard (RFC 6455)
const MAX_FRAME = 64 * 1024;         // the browser only ever sends tiny commands
const MIN_GAP = 12;                  // ms between state messages: at most ~80 a second
const PING_EVERY = 15000;            // ms; a client silent for three pings is dropped
const SLOW_CLIENT = 256 * 1024;      // bytes waiting to go out: skip state messages for it
const HELLO_WAIT = 5000;             // ms a page on another computer has to send its code
const TRIES = 5;                     // wrong codes from one address...
const TRIES_ALL = 20;                // ...or from all addresses together...
const TRY_WINDOW = 60000;            // ...within a minute lock pairing for that long
const ADDR_EVERY = 10000;            // ms between looks at the network addresses (Wi-Fi changes)
const PITCH_GAP = 20;                // ms between pitch messages to a page
const PITCH_SPAN = 150;              // ms of fzero~ estimates the confidence looks at
const AN_BANDS = ['full', 'low', 'mid', 'high'];

// Close codes the page shows the reason of (4000-4999 are free for applications).
const NEED_CODE = 4001, WRONG_CODE = 4003, TOO_MANY = 4029;

const OP = { cont: 0x0, text: 0x1, binary: 0x2, close: 0x8, ping: 0x9, pong: 0xa };

// ---- the WebSocket wire format (RFC 6455), just what is needed -------------

function acceptKey(key) {
  return crypto.createHash('sha1').update(key + GUID).digest('base64');
}

// One whole frame from the server: not masked (only clients mask).
function encodeFrame(opcode, payload) {
  if (!Buffer.isBuffer(payload)) payload = Buffer.from(payload == null ? '' : String(payload), 'utf8');
  const n = payload.length;
  let head;
  if (n < 126) {
    head = Buffer.alloc(2);
    head[1] = n;
  } else if (n < 65536) {
    head = Buffer.alloc(4);
    head[1] = 126;
    head.writeUInt16BE(n, 2);
  } else {
    head = Buffer.alloc(10);
    head[1] = 127;
    head.writeUInt32BE(Math.floor(n / 4294967296), 2);
    head.writeUInt32BE(n >>> 0, 6);
  }
  head[0] = 0x80 | opcode; // FIN: never fragmented
  return Buffer.concat([head, payload]);
}

// Whole frames at the start of buf: { frames: [{ fin, opcode, masked, payload }], rest, error }.
// rest is what is left of a frame still arriving.
function decodeFrames(buf) {
  const frames = [];
  let off = 0;
  while (buf.length - off >= 2) {
    const b0 = buf[off];
    const b1 = buf[off + 1];
    const masked = (b1 & 0x80) !== 0;
    let len = b1 & 0x7f;
    let p = off + 2;
    if (len === 126) {
      if (buf.length - p < 2) break;
      len = buf.readUInt16BE(p);
      p += 2;
    } else if (len === 127) {
      if (buf.length - p < 8) break;
      len = buf.readUInt32BE(p) * 4294967296 + buf.readUInt32BE(p + 4);
      p += 8;
    }
    if (len > MAX_FRAME) return { frames, rest: Buffer.alloc(0), error: 'frame too big' };
    const need = (masked ? 4 : 0) + len;
    if (buf.length - p < need) break;
    const payload = Buffer.from(buf.subarray(p + (masked ? 4 : 0), p + need)); // a copy, unmasked in place
    if (masked) for (let i = 0; i < len; i++) payload[i] ^= buf[p + (i & 3)];
    frames.push({ fin: (b0 & 0x80) !== 0, opcode: b0 & 0x0f, masked, payload });
    off = p + need;
  }
  return { frames, rest: Buffer.from(buf.subarray(off)) };
}

// Pages, by where they came from: the mixer opened as a file (Origin 'null' or
// 'file://'), or served from localhost. A web site in another tab could otherwise
// reach the device too and start or stop Live. No Origin at all is a program, not a
// browser page (a test, wscat).
function originOk(origin) {
  if (origin == null || origin === '' || origin === 'null') return true;
  if (/^file:\/\//i.test(origin)) return true;
  return /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(origin);
}

// The mixer served by a computer of the local network (a private address or a
// name.local): allowed only with Network on, and always with the pairing code.
function lanOrigin(origin) {
  const m = /^https?:\/\/([^/:\[\]]+)(:\d+)?$/i.exec(String(origin || ''));
  if (!m) return false;
  const h = m[1].toLowerCase();
  if (/^[a-z0-9-]+(\.[a-z0-9-]+)*\.local$/.test(h)) return true;
  return /^(10\.\d+|192\.168|172\.(1[6-9]|2\d|3[01]))\.\d+\.\d+$/.test(h);
}

// '::ffff:192.168.1.5' (an IPv4 client of an IPv6 socket) -> '192.168.1.5'.
function plainAddress(a) { return String(a || '').replace(/^::ffff:/i, ''); }

// An address of a local network: private IPv4 (10/8, 172.16/12, 192.168/16),
// link-local (169.254/16, fe80::/10) or IPv6 unique-local (fc00::/7). Anything else
// is the internet, refused even with the right code.
function privateAddress(a) {
  a = plainAddress(a).toLowerCase();
  if (/^(10|127)\./.test(a) || /^192\.168\./.test(a) || /^169\.254\./.test(a) || /^172\.(1[6-9]|2\d|3[01])\./.test(a)) return true;
  return a === '::1' || /^f[cd][0-9a-f]{2}:/.test(a) || /^fe[89ab][0-9a-f]:/.test(a);
}

// This computer's addresses: loopback, or one of its own interfaces (a page on this
// computer that typed its network address).
function ownAddress(a) {
  a = plainAddress(a);
  if (a === '::1' || /^127\./.test(a)) return true;
  const ifs = os.networkInterfaces();
  for (const name in ifs) for (const i of ifs[name] || []) if (plainAddress(i.address) === a) return true;
  return false;
}

// The IPv4 addresses other computers can reach this one on (the server listens on
// IPv4 only). Left out: loopback, link-local 169.254.x.x (no router handed it out),
// and virtual adapters (Windows' vEthernet / Hyper-V / WSL, VirtualBox, VMware,
// Docker, macOS's utun / awdl / bridge).
const VIRTUAL = /^(veth|vethernet|vmnet|vboxnet|virtualbox|vmware|hyper-v|docker|br-|bridge|utun|awdl|llw|anpi|gif|stf|tun|tap|zt|tailscale|wsl|loopback)/i;
function lanAddresses(ifs) {
  ifs = ifs || os.networkInterfaces();
  const found = [];
  for (const name in ifs) {
    if (VIRTUAL.test(name.trim())) continue;
    for (const i of ifs[name] || []) {
      const v4 = i.family === 4 || i.family === 'IPv4';
      if (v4 && !i.internal && !/^(127|169\.254)\./.test(i.address)) found.push(i.address);
    }
  }
  return found;
}

// The name other computers may find this one by. On a Mac, Bonjour's name.local,
// which macOS keeps apart from os.hostname() (that can be a router's name for it,
// 'MacBookAir.attlocal.net'), read with scutil (run directly, no shell). On Windows,
// the computer name: name.local works there only where mDNS answers, so the
// address is the one to type.
function localName(done) {
  const guess = String(os.hostname() || '').split('.')[0];
  const fallback = guess ? guess + '.local' : '';
  if (process.platform !== 'darwin') return done(fallback);
  try {
    require('child_process').execFile('/usr/sbin/scutil', ['--get', 'LocalHostName'], { timeout: 2000 }, (err, out) => {
      const n = String(out || '').trim();
      done(!err && /^[A-Za-z0-9-]+$/.test(n) ? n + '.local' : fallback);
    });
  } catch (e) { done(fallback); }
}

function newCode() {
  return String(crypto.randomInt ? crypto.randomInt(1, 1000000) : 1 + Math.floor(Math.random() * 999999)).padStart(6, '0');
}

function sameCode(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// ---- one browser connection ------------------------------------------------

class Client {
  constructor(socket, link) {
    this.socket = socket;
    this.link = link;
    this.buf = Buffer.alloc(0);
    this.parts = null; // a fragmented text message being put back together
    this.closed = false;
    this.missed = 0;   // pings without an answer
    this.address = plainAddress(socket.remoteAddress);
    this.paired = true; // false until a page from another computer sends the code
    this.local = true;  // on this computer (no code needed)
    this.waiting = null;
    this.wants = null;  // the analyses this page asked for (transients, pitch)
    this.lastOnset = {}; // band -> when its last onset went to this page
    socket.on('data', (d) => this.data(d));
    socket.on('error', () => this.drop()); // a closed tab resets the socket: not worth a message
    socket.on('close', () => this.drop());
    // The http server leaves sockets half open: a page that hung up without a close
    // frame would otherwise stay counted until the pings gave up on it.
    socket.on('end', () => this.drop());
  }

  data(chunk) {
    this.missed = 0; // anything at all means it is alive
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    const r = decodeFrames(this.buf);
    this.buf = r.rest;
    for (const f of r.frames) {
      if (this.closed) return;
      this.frame(f);
    }
    if (r.error) this.close(1009, r.error);
  }

  frame(f) {
    // Browsers always mask what they send; a frame that is not masked is not from one.
    if (!f.masked) return this.close(1002, 'frames from a client must be masked');
    switch (f.opcode) {
      case OP.text:
        if (f.fin) this.link.command(f.payload.toString('utf8'), this);
        else this.parts = [f.payload];
        break;
      case OP.cont:
        if (!this.parts) return this.close(1002, 'continuation without a start');
        this.parts.push(f.payload);
        if (this.parts.reduce((n, b) => n + b.length, 0) > MAX_FRAME) return this.close(1009, 'message too big');
        if (f.fin) {
          const text = Buffer.concat(this.parts).toString('utf8');
          this.parts = null;
          this.link.command(text, this);
        }
        break;
      case OP.binary:
        break; // nothing binary is expected; ignored
      case OP.ping:
        this.write(encodeFrame(OP.pong, f.payload));
        break;
      case OP.pong:
        break;
      case OP.close: {
        // Answer with the same code, then hang up.
        const code = f.payload.length >= 2 ? f.payload.readUInt16BE(0) : 1000;
        this.close(code === 1005 || code === 1006 ? 1000 : code);
        break;
      }
      default:
        this.close(1002, 'unknown opcode');
    }
  }

  write(buf) {
    if (this.closed) return false;
    try { this.socket.write(buf); return true; } catch (e) { this.drop(); return false; }
  }

  send(obj, droppable) {
    // A state message can wait for the next one if this client is not keeping up.
    if (droppable && this.socket.writableLength > SLOW_CLIENT) return false;
    return this.write(encodeFrame(OP.text, JSON.stringify(obj)));
  }

  ping() {
    if (++this.missed > 3) return this.drop();
    this.write(encodeFrame(OP.ping, ''));
  }

  close(code, reason) {
    if (this.closed) return;
    const why = Buffer.from(reason || '', 'utf8').subarray(0, 120);
    const body = Buffer.alloc(2 + why.length);
    body.writeUInt16BE(code || 1000, 0);
    why.copy(body, 2);
    this.write(encodeFrame(OP.close, body));
    this.closed = true;
    if (this.waiting) clearTimeout(this.waiting);
    try { this.socket.end(); } catch (e) { /* already gone */ }
    // A socket that does not finish closing is cut after a second.
    setTimeout(() => this.socket.destroy(), 1000).unref();
    this.link.left(this);
  }

  drop() {
    const was = this.closed;
    this.closed = true;
    if (this.waiting) clearTimeout(this.waiting);
    try { this.socket.destroy(); } catch (e) { /* already gone */ }
    if (!was) this.link.left(this);
  }
}

// ---- the link: Live's state in, commands out --------------------------------

// opts: { out(...words) to Max, post(text) to the Max window, now() in ms,
//         isLocal(address) whether a connection comes from this computer (tests
//         pretend another computer with it), codeDelay ms to wait for the patch's
//         saved code before making one, name the computer's name (else looked up) }.
function createLink(opts) {
  opts = opts || {};
  const out = opts.out || function () {};
  const post = opts.post || function () {};
  const now = opts.now || function () { const t = process.hrtime(); return t[0] * 1000 + t[1] / 1e6; };
  const isLocal = opts.isLocal || ownAddress;
  const codeDelay = opts.codeDelay != null ? opts.codeDelay : 1500;

  const live = { playing: false, tempo: 120, num: 4, den: 4, beat: 0, t: 0 };
  const peaks = { bass: 0, mid: 0, high: 0 };
  const clients = new Set();   // pages that get the state
  const pending = new Set();   // pages from another computer that have not sent the code yet
  let server = null;           // the server being started or listening
  let listening = false;
  let host = '127.0.0.1';
  let port = 0;
  let wanted = DEFAULT_PORT;
  let problem = '';
  let levelsOn = true;
  let network = false;
  let code = '';               // the pairing code, six digits; '' none yet
  let name = opts.name || '';
  let infoText = '';
  let sentAt = -1e9;
  let pinger = null;
  let looker = null;
  let codeTimer = null;
  const bornAt = Date.now();
  let renewedAt = 0;
  const fails = new Map();     // address -> times of wrong codes
  let failsAll = [];
  const locked = new Map();    // address -> locked until
  let lockedAll = 0;

  if (!name) localName((n) => { name = n; if (network) info(); });

  function status() {
    let text;
    if (problem) text = problem;
    else if (!listening) text = 'starting…';
    else text = 'listening on ' + port + (network ? ' for the network' : '') + ' · ' + clients.size + (clients.size === 1 ? ' client' : ' clients');
    out.apply(null, ['status'].concat(text.split(' ')));
    return text;
  }

  // The address line on the device: what to type on the other computer.
  // quiet: only when it changed (the regular look at the addresses).
  function info(quiet) {
    let text;
    if (!network) text = 'Network off: pages on this computer only.';
    else {
      const a = lanAddresses();
      const where = a.length ? a.slice(0, 2).join(' or ') + (name ? ' or ' + name : '') : 'no network address yet';
      text = 'Other computers: ' + where + ' · port ' + (port || wanted) + ' · code ' + (code || '…');
    }
    const changed = text !== infoText;
    if (!changed && quiet) return text;
    infoText = text;
    if (changed && network) post('video-mixer-link: ' + text);
    out.apply(null, ['info'].concat(text.split(' ')));
    return text;
  }

  function hello() {
    return { type: 'hello', device: 'video-mixer-link', version: 2, port, levels: levelsOn, network, name, analysis: true };
  }

  function state() {
    const s = { type: 'state', t: Math.round(live.t * 10) / 10, playing: live.playing, tempo: live.tempo,
      num: live.num, den: live.den, beat: Math.round(live.beat * 10000) / 10000 };
    if (levelsOn) s.levels = [peaks.bass, peaks.mid, peaks.high].map((v) => Math.round(v * 10000) / 10000);
    return s;
  }

  function broadcast(force) {
    const t = now();
    if (!force && t - sentAt < MIN_GAP) return;
    sentAt = t;
    if (!clients.size) return;
    const s = state();
    for (const c of clients) c.send(s, true);
  }

  function welcome(c) {
    c.paired = true;
    if (c.waiting) clearTimeout(c.waiting);
    c.waiting = null;
    pending.delete(c);
    clients.add(c);
    c.send(hello());
    c.send(state());
    status();
  }

  function upgrade(req, socket, head) {
    const h = req.headers;
    const refuse = (line) => { try { socket.end('HTTP/1.1 ' + line + '\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'); } catch (e) { /* gone */ } };
    if (String(h.upgrade || '').toLowerCase() !== 'websocket' || !h['sec-websocket-key']) return refuse('400 Bad Request');
    const fromHere = originOk(h.origin);
    if (!fromHere && !(network && lanOrigin(h.origin))) {
      post('video-mixer-link: refused a page from ' + h.origin + ' (web sites may not connect)');
      return refuse('403 Forbidden');
    }
    if (String(h['sec-websocket-version']) !== '13') {
      try { socket.end('HTTP/1.1 426 Upgrade Required\r\nSec-WebSocket-Version: 13\r\nContent-Length: 0\r\n\r\n'); } catch (e) { /* gone */ }
      return;
    }
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
      'Sec-WebSocket-Accept: ' + acceptKey(h['sec-websocket-key']) + '\r\n\r\n');
    socket.setNoDelay(true); // small messages, sent now rather than bundled
    if (!privateAddress(socket.remoteAddress)) {
      post('video-mixer-link: refused ' + plainAddress(socket.remoteAddress) + ' (not on the local network)');
      try { socket.destroy(); } catch (e) { /* gone */ }
      return;
    }
    const c = new Client(socket, link);
    c.local = isLocal(c.address) && fromHere;
    if (c.local) welcome(c);
    else {
      // Another computer (or a page served by one): nothing until its hello has the code.
      c.paired = false;
      pending.add(c);
      c.waiting = setTimeout(() => c.close(NEED_CODE, 'pairing code needed'), HELLO_WAIT);
      if (c.waiting.unref) c.waiting.unref();
    }
    if (head && head.length) c.data(head);
  }

  // ---- pairing ---------------------------------------------------------------

  function prune(list, t) { return list.filter((x) => t - x < TRY_WINDOW); }

  function isLocked(addr) {
    const t = now();
    return (locked.get(addr) || 0) > t || lockedAll > t;
  }

  function wrongTry(addr) {
    const t = now();
    const mine = prune(fails.get(addr) || [], t);
    mine.push(t);
    fails.set(addr, mine);
    failsAll = prune(failsAll, t);
    failsAll.push(t);
    if (mine.length >= TRIES) locked.set(addr, t + TRY_WINDOW);
    if (failsAll.length >= TRIES_ALL) lockedAll = t + TRY_WINDOW;
  }

  function pair(c, msg) {
    const given = String(msg.code == null ? '' : msg.code).replace(/\D/g, '');
    if (isLocked(c.address)) {
      post('video-mixer-link: ' + c.address + ' tried too many wrong codes; waiting a minute');
      return c.close(TOO_MANY, 'too many wrong pairing codes: wait a minute');
    }
    if (!given) return c.close(NEED_CODE, 'pairing code needed: type the code shown on the device');
    if (!code || !sameCode(given, code)) {
      wrongTry(c.address);
      post('video-mixer-link: wrong pairing code from ' + c.address);
      return c.close(WRONG_CODE, 'wrong pairing code');
    }
    fails.delete(c.address);
    c.byCode = true;
    post('video-mixer-link: paired with ' + c.address);
    welcome(c);
  }

  // The saved code from the patch (0: none yet).
  function setCode(n) {
    const v = Math.round(Number(n));
    if (!(v >= 1 && v <= 999999)) return;
    const was = code;
    code = String(v).padStart(6, '0');
    if (code !== was) info();
  }

  // A new code: pages that paired with the old one are sent away.
  function renewCode() {
    code = newCode();
    out('code', Number(code));
    for (const c of Array.from(clients)) if (c.byCode) c.close(WRONG_CODE, 'the pairing code was changed on the device');
    info();
  }

  // ---- the server ----------------------------------------------------------------

  // A plain visit to http://127.0.0.1:<port> says the device is there: a quick
  // way to check from any browser. Another computer learns only that it runs.
  function page(req, res) {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
    if (isLocal(plainAddress(req.socket.remoteAddress))) res.end('video-mixer-link is running on port ' + port + ' with ' + clients.size + ' mixer page(s) connected.\n');
    else res.end('video-mixer-link is running on port ' + port + '. Connect with the pairing code shown on the device.\n');
  }

  function start(p, at) {
    if (p != null) wanted = p;
    stop();
    problem = '';
    // IPv4 only: home networks hand out IPv4 addresses, and IPv6 addresses are often
    // reachable from the internet.
    host = at || (network ? '0.0.0.0' : '127.0.0.1');
    const s = http.createServer(page);
    server = s;
    s.on('upgrade', upgrade);
    s.on('error', (e) => {
      // A server replaced before it was listening says nothing any more.
      if (server !== s) return;
      problem = e.code === 'EADDRINUSE' ? 'port ' + wanted + ' is busy: choose another' : 'cannot listen: ' + (e.code || e.message);
      post('video-mixer-link: ' + problem);
      server = null;
      listening = false;
      status();
    });
    s.listen(wanted, host, () => {
      // listen() looks the address up first, so a server can still come up after
      // start() was called again (the patch sends its port just after starting).
      if (server !== s) { try { s.close(); } catch (e) { /* closed */ } return; }
      listening = true;
      port = s.address().port; // the real one, when 0 asked for any free port (tests)
      status();
      info(true);
    });
    pinger = setInterval(() => { for (const c of clients) c.ping(); }, PING_EVERY);
    if (pinger.unref) pinger.unref();
    if (network) {
      looker = setInterval(() => info(true), ADDR_EVERY);
      if (looker.unref) looker.unref();
    }
    return s;
  }

  function stop() {
    for (const c of Array.from(clients).concat(Array.from(pending))) c.close(1001, 'device stopped');
    clients.clear();
    pending.clear();
    if (pinger) clearInterval(pinger);
    if (looker) clearInterval(looker);
    pinger = looker = null;
    if (server) { try { server.close(); } catch (e) { /* not listening yet */ } }
    server = null;
    listening = false;
  }

  // ---- messages from pages ---------------------------------------------------------

  function command(text, from) {
    let msg = null;
    try { msg = JSON.parse(text); } catch (e) {
      const w = String(text).trim().split(/\s+/);
      msg = { type: w[0], bpm: w[1] != null ? Number(w[1]) : undefined };
    }
    if (!msg || typeof msg !== 'object') return;
    // "Who are you?" (the page's Find): the name and whether a code is needed, nothing more.
    if (msg.type === 'who') {
      if (from) from.send({ type: 'who', device: 'video-mixer-link', name, code: !from.paired });
      return;
    }
    if (from && !from.paired) {
      if (msg.type === 'hello') pair(from, msg);
      return; // nothing else counts before the code
    }
    switch (msg.type) {
      case 'play': out('lom', 'call', 'start_playing'); break;
      case 'stop': out('lom', 'call', 'stop_playing'); break;
      case 'tempo': {
        const bpm = Number(msg.bpm);
        if (isFinite(bpm) && bpm >= 20 && bpm <= 999) out('lom', 'set', 'tempo', Math.round(bpm * 100) / 100); // Live's range
        break;
      }
      case 'hello': if (from) from.send(hello()); break;
      case 'analyse':
        if (from) { from.wants = cleanWants(msg); from.send(analyseAck(from)); }
        break;
      // A time ping: answered at once with this process's clock (see the page's link.js).
      case 'time': {
        const t0 = Number(msg.t0);
        if (from && isFinite(t0)) from.send({ type: 'time', id: msg.id, t0, t1: Math.round(now() * 1000) / 1000 });
        break;
      }
      default: break; // unknown: ignored, so newer pages can talk to older devices
    }
  }

  // What live.object read. Each 'get' answers with the property's name first.
  function lom(prop, value) {
    const v = Number(value);
    switch (prop) {
      case 'current_song_time':
        if (!isFinite(v)) return;
        live.beat = v;
        live.t = now(); // when it was read, as near as this process can tell
        broadcast(false);
        break;
      case 'tempo': if (isFinite(v) && v > 0) live.tempo = v; break;
      case 'is_playing': live.playing = v === 1 || value === true || value === 'true'; break;
      case 'signature_numerator': if (v >= 1) live.num = Math.round(v); break;
      case 'signature_denominator': if (v >= 1) live.den = Math.round(v); break;
      default: break; // answers to 'call' and 'set'
    }
  }

  function level(band, value) {
    const v = Number(value);
    if (!(band in peaks) || !isFinite(v)) return;
    peaks[band] = Math.max(0, v);
    if (!switches.onsets || !clients.size) return;
    const t = now();
    if (band === 'bass') {
      detect('low', peaks.bass, t);
      // the whole track, once per round of the three bands
      detect('full', Math.sqrt(peaks.bass * peaks.bass + peaks.mid * peaks.mid + peaks.high * peaks.high), t);
    } else detect(band, peaks[band], t);
  }

  // ---- transients and pitch, for the pages that ask -----------------------------
  //
  // Onsets: each band's peak (every 16 ms, from peakamp~) in dB, an envelope
  // follower's slow mean and mean deviation of it (about 0.3 s), and an onset when
  // the level jumps (more than 2 dB since the last reading) to above the mean by a
  // threshold that the page's sensitivity sets (4 to 14 dB, plus some of the
  // deviation), louder than -60 dBFS, and at least the page's minimum gap after
  // that band's last onset to it. Stamped with this process's clock, like the beat.
  // Pitch: fzero~'s estimates; the confidence is how steady the last 150 ms of them
  // are (within a third of a semitone is steady) times how loud the track is.

  const switches = { onsets: true, pitch: true };
  const det = {};
  for (const b of AN_BANDS) det[b] = { mean: null, dev: 3, prev: -100 };
  let pitchHist = [];
  let pitchSentAt = -1e9;

  const clampN = (x, lo, hi, d) => { x = Number(x); return isFinite(x) ? Math.max(lo, Math.min(hi, x)) : d; };
  function cleanWants(msg) {
    let onsets = null;
    if (msg.onsets && typeof msg.onsets === 'object') {
      onsets = {};
      for (const b of AN_BANDS) {
        const o = msg.onsets[b];
        if (o && typeof o === 'object') onsets[b] = { sens: clampN(o.sens, 0, 1, 0.5), gap: clampN(o.gap, 10, 1000, 100) };
      }
      if (!Object.keys(onsets).length) onsets = null;
    }
    return { onsets, pitch: !!msg.pitch };
  }
  function analyseAck(c) {
    const w = c.wants || { onsets: null, pitch: false };
    return { type: 'analyse', onsets: switches.onsets && w.onsets ? Object.keys(w.onsets) : [], pitch: switches.pitch && w.pitch,
      off: { onsets: !switches.onsets, pitch: !switches.pitch } };
  }
  function setSwitch(which, on) {
    on = !!Number(on);
    if (switches[which] === on) return;
    switches[which] = on;
    for (const c of clients) if (c.wants) c.send(analyseAck(c));
  }

  function detect(band, peak, t) {
    const db = 20 * Math.log10(Math.max(peak, 1e-5));
    const d = det[band];
    if (d.mean == null) { d.mean = db; d.prev = db; return; }
    const rise = db - d.prev;
    const over = db - d.mean;
    d.prev = db;
    if (rise > 2 && db > -60) {
      for (const c of clients) {
        const w = c.wants && c.wants.onsets && c.wants.onsets[band];
        if (!w) continue;
        const thr = 4 + 10 * (1 - w.sens) + d.dev * (1.5 - w.sens);
        if (over > thr && t - (c.lastOnset[band] || -1e9) >= w.gap) {
          c.lastOnset[band] = t;
          c.send({ type: 'onset', t: Math.round(t * 10) / 10, band, strength: Math.round((over / thr) * 100) / 100 });
        }
      }
    }
    d.dev += (Math.abs(db - d.mean) - d.dev) * 0.05;
    d.mean += (db - d.mean) * 0.05;
  }

  function pitchIn(value) {
    if (!switches.pitch || !clients.size) return;
    const hz = Number(value);
    const t = now();
    const ok = isFinite(hz) && hz > 20 && hz < 5000;
    pitchHist.push({ t, m: ok ? 69 + 12 * Math.log2(hz / 440) : null });
    pitchHist = pitchHist.filter((x) => t - x.t <= PITCH_SPAN);
    if (t - pitchSentAt < PITCH_GAP) return;
    let conf = 0;
    const ms = pitchHist.filter((x) => x.m != null).map((x) => x.m).sort((a, b) => a - b);
    if (ok && ms.length) {
      const med = ms[ms.length >> 1];
      const spread = ms.reduce((n, m) => n + Math.abs(m - med), 0) / ms.length;
      const full = Math.sqrt(peaks.bass * peaks.bass + peaks.mid * peaks.mid + peaks.high * peaks.high);
      const loud = Math.max(0, Math.min(1, (20 * Math.log10(Math.max(full, 1e-5)) + 60) / 30));
      conf = Math.exp(-spread / 0.33) * (ms.length / pitchHist.length) * loud;
    }
    const msg = { type: 'pitch', t: Math.round(t * 10) / 10, hz: ok ? Math.round(hz * 100) / 100 : 0, conf: Math.round(conf * 1000) / 1000 };
    let sent = false;
    for (const c of clients) if (c.wants && c.wants.pitch) { c.send(msg, true); sent = true; }
    if (sent) pitchSentAt = t;
  }

  const link = {
    start,
    stop,
    command,
    lom,
    level,
    pitch: pitchIn,
    setOnsets: (on) => setSwitch('onsets', on),
    setPitch: (on) => setSwitch('pitch', on),
    get switches() { return Object.assign({}, switches); },
    status,
    info,
    left(c) {
      pending.delete(c);
      if (clients.delete(c)) status();
    },
    setPort(p) {
      p = Math.round(Number(p));
      if (!(p >= 1024 && p <= 65535)) return;
      if (p !== wanted || !server) start(p);
    },
    setLevels(on) {
      levelsOn = !!Number(on);
      for (const c of clients) c.send(hello());
    },
    // The Network switch: listen on every interface (with pairing) or on 127.0.0.1.
    setNetwork(on) {
      on = !!Number(on);
      if (on === network) return;
      network = on;
      if (on && !code) {
        // The patch sends the saved code when the script starts; make one only if none comes.
        if (codeTimer) clearTimeout(codeTimer);
        codeTimer = setTimeout(() => { codeTimer = null; if (!code) renewCode(); }, codeDelay);
        if (codeTimer.unref) codeTimer.unref();
      }
      start();
      info();
    },
    setCode,
    // The New code button. Ignored just after loading, when a button may send
    // something as the device is put together, and once a second at most (a button
    // may send on press and on release).
    newCode() {
      const settle = opts.settle != null ? opts.settle : 2000;
      if (Date.now() - bornAt < settle || Date.now() - renewedAt < Math.min(settle, 1000)) return;
      renewedAt = Date.now();
      renewCode();
    },
    get port() { return port; },
    get host() { return host; },
    get listening() { return listening; },
    get clients() { return clients.size; },
    get pending() { return pending.size; },
    get live() { return live; },
    get problem() { return problem; },
    get network() { return network; },
    get code() { return code; },
    get infoText() { return infoText; },
  };
  return link;
}

// ---- inside Max -------------------------------------------------------------

let maxAPI = null;
try { maxAPI = require('max-api'); } catch (e) { maxAPI = null; }

if (maxAPI) {
  const link = createLink({
    out: function () { maxAPI.outlet.apply(maxAPI, arguments).catch(() => {}); },
    post: (text) => maxAPI.post(text),
  });
  maxAPI.addHandlers({
    lom: (prop, value) => link.lom(prop, value),
    level: (band, value) => link.level(band, value),
    port: (p) => link.setPort(p),
    levels: (on) => link.setLevels(on),
    network: (on) => link.setNetwork(on),
    code: (n) => link.setCode(n),
    newcode: () => link.newCode(),
    pitch: (hz) => link.pitch(hz),
    onsetsw: (on) => link.setOnsets(on),
    pitchsw: (on) => link.setPitch(on),
  });
  maxAPI.registerShutdownHook(() => link.stop());
  link.start(DEFAULT_PORT);
  link.status();
  link.info();
  maxAPI.outlet('ready').catch(() => {});
}

module.exports = { DEFAULT_PORT, NEED_CODE, WRONG_CODE, TOO_MANY, acceptKey, encodeFrame, decodeFrames, originOk, lanOrigin, lanAddresses, plainAddress, privateAddress, createLink };
