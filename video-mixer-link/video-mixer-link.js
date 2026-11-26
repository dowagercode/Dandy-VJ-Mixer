// video-mixer-link: the Node for Max half of the Max for Live device.
//
// The browser mixer cannot hear UDP or OSC, but it can open a WebSocket. So this
// script, run by [node.script video-mixer-link.js @autostart 1] inside the device,
// is a tiny WebSocket server on 127.0.0.1. It is written on Node's own 'http' and
// 'crypto' modules, with no npm packages, so nothing has to be installed: the
// device works as soon as it is dropped on a track.
//
//   Max -> here     'lom <property> <value>'   what live.object read from the Live set
//                                               (current_song_time, tempo, is_playing,
//                                               signature_numerator, signature_denominator)
//                   'level <band> <peak>'      the peak of each band, every 16 ms
//                   'port <n>'                 the port number box (restarts the server)
//                   'levels <0|1>'             the "Send levels" switch
//   here -> Max     'lom set tempo <bpm>' / 'lom call start_playing' / 'lom call stop_playing'
//                   'status <words…>'          the status line on the device
//                   'ready'                    sent once at start, so the patch sends
//                                               its port and switch (Max drops messages
//                                               sent before the script runs)
//
//   here -> browser  {"type":"hello", ...} on connecting, then up to ~60 a second
//                    {"type":"state","t":ms,"playing":bool,"tempo":bpm,"num":4,"den":4,
//                     "beat":12.345,"levels":[bass,mid,high]}
//                    t is this process's clock when the beat was read, so the browser
//                    can measure time between messages without its own frame delays.
//   browser -> here  {"type":"play"} / {"type":"stop"} / {"type":"tempo","bpm":128}
//                    (plain text 'play', 'stop', 'tempo 128' works too, for testing by hand)
//
// Outside Max (tests), require('max-api') fails; the file then only exports its parts.
'use strict';

const http = require('http');
const crypto = require('crypto');

const DEFAULT_PORT = 49731;          // far from the usual OSC (57120, 9000) and dev-server ports
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'; // fixed by the WebSocket standard (RFC 6455)
const MAX_FRAME = 64 * 1024;         // the browser only ever sends tiny commands
const MIN_GAP = 12;                  // ms between state messages: at most ~80 a second
const PING_EVERY = 15000;            // ms; a client silent for three pings is dropped
const SLOW_CLIENT = 256 * 1024;      // bytes waiting to go out: skip state messages for it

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

// Only pages on this computer may connect: the mixer opened as a file (Origin
// 'null' or 'file://'), or served from localhost. A web site in another tab could
// otherwise reach 127.0.0.1 too and start or stop Live. No Origin at all is a
// program, not a browser page (a test, wscat).
function originOk(origin) {
  if (origin == null || origin === '' || origin === 'null') return true;
  if (/^file:\/\//i.test(origin)) return true;
  return /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(origin);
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
    socket.on('data', (d) => this.data(d));
    socket.on('error', () => this.drop()); // a closed tab resets the socket: not worth a message
    socket.on('close', () => this.drop());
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
    try { this.socket.end(); } catch (e) { /* already gone */ }
    // A socket that does not finish closing is cut after a second.
    setTimeout(() => this.socket.destroy(), 1000).unref();
    this.link.left(this);
  }

  drop() {
    const was = this.closed;
    this.closed = true;
    try { this.socket.destroy(); } catch (e) { /* already gone */ }
    if (!was) this.link.left(this);
  }
}

// ---- the link: Live's state in, commands out --------------------------------

// opts: { out(...words) to Max, post(text) to the Max window, now() in ms }.
function createLink(opts) {
  opts = opts || {};
  const out = opts.out || function () {};
  const post = opts.post || function () {};
  const now = opts.now || function () { const t = process.hrtime(); return t[0] * 1000 + t[1] / 1e6; };

  const live = { playing: false, tempo: 120, num: 4, den: 4, beat: 0, t: 0 };
  const peaks = { bass: 0, mid: 0, high: 0 };
  const clients = new Set();
  let server = null;
  let port = 0;
  let wanted = DEFAULT_PORT;
  let problem = '';
  let levelsOn = true;
  let sentAt = -1e9;
  let pinger = null;

  function status() {
    let text;
    if (problem) text = problem;
    else if (!server) text = 'starting…';
    else text = 'listening on ' + port + ' · ' + clients.size + (clients.size === 1 ? ' client' : ' clients');
    out.apply(null, ['status'].concat(text.split(' ')));
    return text;
  }

  function hello() {
    return { type: 'hello', device: 'video-mixer-link', version: 1, port, levels: levelsOn };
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

  function upgrade(req, socket, head) {
    const h = req.headers;
    const refuse = (line) => { try { socket.end('HTTP/1.1 ' + line + '\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'); } catch (e) { /* gone */ } };
    if (String(h.upgrade || '').toLowerCase() !== 'websocket' || !h['sec-websocket-key']) return refuse('400 Bad Request');
    if (!originOk(h.origin)) {
      post('video-mixer-link: refused a page from ' + h.origin + ' (only pages on this computer may connect)');
      return refuse('403 Forbidden');
    }
    if (String(h['sec-websocket-version']) !== '13') {
      try { socket.end('HTTP/1.1 426 Upgrade Required\r\nSec-WebSocket-Version: 13\r\nContent-Length: 0\r\n\r\n'); } catch (e) { /* gone */ }
      return;
    }
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
      'Sec-WebSocket-Accept: ' + acceptKey(h['sec-websocket-key']) + '\r\n\r\n');
    socket.setNoDelay(true); // small messages, sent now rather than bundled
    const c = new Client(socket, link);
    clients.add(c);
    c.send(hello());
    c.send(state());
    if (head && head.length) c.data(head);
    status();
  }

  // A plain visit to http://127.0.0.1:<port> says the device is there: a quick
  // way to check from any browser.
  function page(req, res) {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
    res.end('video-mixer-link is running on port ' + port + ' with ' + clients.size + ' mixer page(s) connected.\n');
  }

  function start(p) {
    if (p != null) wanted = p;
    stop();
    problem = '';
    const s = http.createServer(page);
    s.on('upgrade', upgrade);
    s.on('error', (e) => {
      problem = e.code === 'EADDRINUSE' ? 'port ' + wanted + ' is busy: choose another' : 'cannot listen: ' + (e.code || e.message);
      post('video-mixer-link: ' + problem);
      if (server === s) server = null;
      status();
    });
    s.listen(wanted, '127.0.0.1', () => {
      server = s;
      port = s.address().port; // the real one, when 0 asked for any free port (tests)
      status();
    });
    pinger = setInterval(() => { for (const c of clients) c.ping(); }, PING_EVERY);
    if (pinger.unref) pinger.unref();
    return s;
  }

  function stop() {
    for (const c of Array.from(clients)) c.close(1001, 'device stopped');
    clients.clear();
    if (pinger) clearInterval(pinger);
    pinger = null;
    if (server) { try { server.close(); } catch (e) { /* closed */ } }
    server = null;
  }

  // A message from a browser.
  function command(text, from) {
    let msg = null;
    try { msg = JSON.parse(text); } catch (e) {
      const w = String(text).trim().split(/\s+/);
      msg = { type: w[0], bpm: w[1] != null ? Number(w[1]) : undefined };
    }
    if (!msg || typeof msg !== 'object') return;
    switch (msg.type) {
      case 'play': out('lom', 'call', 'start_playing'); break;
      case 'stop': out('lom', 'call', 'stop_playing'); break;
      case 'tempo': {
        const bpm = Number(msg.bpm);
        if (isFinite(bpm) && bpm >= 20 && bpm <= 999) out('lom', 'set', 'tempo', Math.round(bpm * 100) / 100); // Live's range
        break;
      }
      case 'hello': if (from) from.send(hello()); break;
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
    if (band in peaks && isFinite(v)) peaks[band] = Math.max(0, v);
  }

  const link = {
    start,
    stop,
    command,
    lom,
    level,
    status,
    left(c) { if (clients.delete(c)) status(); },
    setPort(p) {
      p = Math.round(Number(p));
      if (!(p >= 1024 && p <= 65535)) return;
      if (p !== wanted || !server) start(p);
    },
    setLevels(on) {
      levelsOn = !!Number(on);
      for (const c of clients) c.send(hello());
    },
    get port() { return port; },
    get clients() { return clients.size; },
    get live() { return live; },
    get problem() { return problem; },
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
  });
  maxAPI.registerShutdownHook(() => link.stop());
  link.start(DEFAULT_PORT);
  link.status();
  maxAPI.outlet('ready').catch(() => {});
}

module.exports = { DEFAULT_PORT, acceptKey, encodeFrame, decodeFrames, originOk, createLink };
