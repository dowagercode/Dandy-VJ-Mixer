// Test of the device's WebSocket server, without Max: node tools/test-server.js
// Uses Node's own WebSocket client (Node 22+) where there is one, which is a
// separate implementation of the standard, and raw sockets for the odd cases.
// Live bundles a Node for Max node binary, which tests/smoke.py finds and uses.
'use strict';

const net = require('net');
const path = require('path');
const crypto = require('crypto');
const L = require(path.join(__dirname, '..', 'video-mixer-link.js'));

let failed = 0;
function check(name, got, want) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failed++;
  console.log((ok ? 'ok    ' : 'FAIL  ') + name + (ok ? '' : '   got ' + JSON.stringify(got) + ', wanted ' + JSON.stringify(want)));
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms) {
  const t0 = Date.now();
  while (Date.now() - t0 < (ms || 3000)) { if (fn()) return true; await wait(10); }
  return false;
}

// A masked client frame, as a browser sends it.
function clientFrame(opcode, text, fin) {
  const payload = Buffer.from(text, 'utf8');
  const mask = crypto.randomBytes(4);
  const n = payload.length;
  const head = n < 126 ? Buffer.from([0, 0x80 | n]) : Buffer.concat([Buffer.from([0, 0x80 | 126]), Buffer.from([n >> 8, n & 255])]);
  head[0] = (fin === false ? 0 : 0x80) | opcode;
  const body = Buffer.from(payload.map((b, i) => b ^ mask[i & 3]));
  return Buffer.concat([head, mask, body]);
}

// A raw connection: handshake, then frames in and out.
function raw(port, headers, host) {
  return new Promise((resolve) => {
    const s = net.connect(port, host || '127.0.0.1');
    const key = crypto.randomBytes(16).toString('base64');
    let buf = Buffer.alloc(0);
    let head = null;
    const frames = [];
    s.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      if (head == null) {
        const i = buf.indexOf('\r\n\r\n');
        if (i < 0) return;
        head = buf.subarray(0, i).toString();
        buf = buf.subarray(i + 4);
        resolve({ s, key, head: () => head, frames });
      }
      const r = L.decodeFrames(buf);
      buf = r.rest;
      for (const f of r.frames) frames.push({ op: f.opcode, text: f.payload.toString() , masked: f.masked, raw: f.payload });
    });
    s.on('error', () => {});
    s.write('GET / HTTP/1.1\r\nHost: ' + (host || '127.0.0.1') + ':' + port + '\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
      'Sec-WebSocket-Key: ' + key + '\r\nSec-WebSocket-Version: 13\r\n' + (headers || '') + '\r\n');
  });
}

(async () => {
  // the wire format on its own
  check('accept key from RFC 6455 example', L.acceptKey('dGhlIHNhbXBsZSBub25jZQ=='), 's3pPLMBiTxaQ9kYGzzhZRbK+xOo=');
  const big = 'x'.repeat(70000);
  const mid = 'y'.repeat(300);
  check('frame lengths: short, 16-bit, 64-bit', [L.encodeFrame(1, 'hi').length, L.encodeFrame(1, mid).length, L.encodeFrame(1, big).length], [4, 304, 70010]);
  const two = Buffer.concat([clientFrame(1, 'one'), clientFrame(1, mid)]);
  const d = L.decodeFrames(two);
  check('decodes two masked frames back to back', d.frames.map((f) => [f.opcode, f.masked, f.payload.toString().slice(0, 3)]), [[1, true, 'one'], [1, true, 'yyy']]);
  const part = L.decodeFrames(two.subarray(0, 10));
  check('a frame cut short waits for the rest', [part.frames.length, part.rest.length], [1, 1]);
  check('origins: file and localhost yes, web sites no', ['null', 'file://', 'http://localhost:8123', 'http://127.0.0.1', 'https://example.com', 'http://localhost.evil.com', undefined].map(L.originOk),
    [true, true, true, true, false, false, true]);

  // a whole link on a free port, with a stand-in for Max
  const outs = [];
  let clock = 1000;
  const link = L.createLink({ out: (...w) => outs.push(w), now: () => clock });
  link.start(0);
  await until(() => link.port > 0);
  const port = link.port;
  check('listens on 127.0.0.1, and says so', [link.host, outs.filter((o) => o[0] === 'status').slice(-1)[0].join(' ')], ['127.0.0.1', 'status listening on ' + port + ' · 0 clients']);
  check('  ...the address line says network is off', link.infoText, 'Network off: pages on this computer only.');

  const hasWS = typeof WebSocket === 'function';
  if (!hasWS) console.log('skip  Node has no WebSocket client (Node 22+): raw socket checks only');
  if (hasWS) {
    const got = [];
    const ws = new WebSocket('ws://127.0.0.1:' + port);
    ws.onmessage = (e) => got.push(JSON.parse(e.data));
    await until(() => got.length >= 2);
    check('a client gets hello, then the state', got.slice(0, 2).map((m) => m.type), ['hello', 'state']);
    check('  ...and the status line counts it', outs.filter((o) => o[0] === 'status').slice(-1)[0].slice(-3), ['·', '1', 'client']);
    clock = 1500;
    ws.send(JSON.stringify({ type: 'time', id: 7, t0: 123.5 }));
    await until(() => got.some((m) => m.type === 'time'));
    check('a time ping is answered with the device clock', got.find((m) => m.type === 'time'), { type: 'time', id: 7, t0: 123.5, t1: 1500 });
    got.splice(got.findIndex((m) => m.type === 'time'), 1);
    link.lom('tempo', 128);
    link.lom('is_playing', 1);
    link.lom('signature_numerator', 3);
    link.lom('signature_denominator', 4);
    link.level('bass', 0.5);
    link.level('mid', 0.25);
    clock = 2000;
    link.lom('current_song_time', 12.5);
    await until(() => got.length >= 3);
    const s = got[2];
    check('a song-time reading sends the state with its time and the levels', [s.type, s.t, s.playing, s.tempo, s.num, s.den, s.beat, s.levels], ['state', 2000, true, 128, 3, 4, 12.5, [0.5, 0.25, 0]]);
    clock = 2005;
    link.lom('current_song_time', 12.6);
    clock = 2020;
    link.lom('current_song_time', 12.7);
    await wait(100);
    check('  ...but not more often than every 12 ms', got.slice(3).map((m) => m.beat), [12.7]);
    link.setLevels(0);
    clock = 3000;
    link.lom('current_song_time', 13);
    await until(() => got.some((m) => m.beat === 13));
    check('  ...levels left out when switched off', ['levels' in got.slice(-1)[0], got.filter((m) => m.type === 'hello').slice(-1)[0].levels], [false, false]);
    link.setLevels(1);
    outs.length = 0;
    ws.send(JSON.stringify({ type: 'play' }));
    ws.send(JSON.stringify({ type: 'tempo', bpm: 140.123 }));
    ws.send('stop');
    ws.send(JSON.stringify({ type: 'tempo', bpm: 5000 }));
    ws.send('{"type":"wobble"}');
    await until(() => outs.filter((o) => o[0] === 'lom').length >= 3);
    await wait(50);
    check('commands from the page go to live.object; bad ones are dropped', outs.filter((o) => o[0] === 'lom'),
      [['lom', 'call', 'start_playing'], ['lom', 'set', 'tempo', 140.12], ['lom', 'call', 'stop_playing']]);
    // a second page at the same time
    const got2 = [];
    const ws2 = new WebSocket('ws://127.0.0.1:' + port);
    ws2.onmessage = (e) => got2.push(JSON.parse(e.data));
    await until(() => got2.length >= 2 && link.clients === 2);
    clock = 4000;
    link.lom('current_song_time', 20);
    await until(() => got.some((m) => m.beat === 20) && got2.some((m) => m.beat === 20));
    check('two pages both get the state', [link.clients, got.slice(-1)[0].beat, got2.slice(-1)[0].beat], [2, 20, 20]);
    ws2.close();
    await until(() => link.clients === 1);
    check('a page closing is counted out', link.clients, 1);

    // transients and pitch: only to a page that asks, stamped with the device clock
    const of = (type) => got.filter((m) => m.type === type);
    got.length = 0;
    const quiet = () => { clock += 16; link.level('bass', 0.01); link.level('mid', 0.01); link.level('high', 0.01); };
    for (let i = 0; i < 150; i++) quiet(); // 2.4 s of a quiet track: the followers settle
    link.pitch(220);
    await wait(50);
    check('no onsets or pitch to a page that did not ask', [of('onset').length, of('pitch').length], [0, 0]);
    check('  ...hello says the device can analyse', got.length === 0 && link.switches.onsets && link.switches.pitch, true);
    ws.send(JSON.stringify({ type: 'analyse', onsets: { low: { sens: 0.5, gap: 100 }, high: { sens: 2, gap: 'x' } }, pitch: true }));
    await until(() => of('analyse').length);
    check('analyse is answered with what will be sent', of('analyse')[0], { type: 'analyse', onsets: ['low', 'high'], pitch: true, off: { onsets: false, pitch: false } });
    clock += 16; link.level('bass', 0.5); link.level('mid', 0.01); link.level('high', 0.01); // a kick: the bass from -40 to -6 dB
    const kickAt = clock;
    await until(() => of('onset').length);
    check('a kick is an onset in the low band, stamped with the device clock', of('onset').map((m) => [m.band, m.t, m.strength > 1]), [['low', kickAt, true]]);
    clock += 16; link.level('bass', 0.01); clock += 16; link.level('bass', 0.6);
    await wait(50);
    check('  ...not again within the minimum gap', of('onset').length, 1);
    for (let i = 0; i < 20; i++) quiet();
    clock += 16; link.level('bass', 0.5);
    await until(() => of('onset').length >= 2);
    check('  ...but after it', of('onset').map((m) => m.band), ['low', 'low']);
    link.level('bass', 0.3); link.level('mid', 0.3);
    for (let i = 0; i < 8; i++) { clock += 25; link.pitch(220 + (i % 2) * 0.3); }
    await until(() => of('pitch').length >= 3);
    const pm = of('pitch').slice(-1)[0];
    check('fzero~\'s pitch goes out, steady: high confidence', [Math.round(pm.hz), pm.conf > 0.8, pm.t === clock], [220, true, true]);
    for (let i = 0; i < 8; i++) { clock += 25; link.pitch(100 * Math.pow(2, (i * 7 % 12) / 4)); }
    await wait(50);
    check('  ...jumping about: low confidence', of('pitch').slice(-1)[0].conf < 0.3, true);
    link.setPitch(0);
    await until(() => of('analyse').length >= 2);
    const np = of('pitch').length;
    clock += 25; link.pitch(220);
    await wait(50);
    check('the device\'s Pitch switch off: the page is told, and no more pitch', [of('analyse')[1].pitch, of('analyse')[1].off.pitch, of('pitch').length === np], [false, true, true]);
    link.setPitch(1);
    ws.send(JSON.stringify({ type: 'analyse', onsets: null, pitch: false }));
    await until(() => of('analyse').length >= 4);
    for (let i = 0; i < 20; i++) quiet();
    clock += 16; link.level('bass', 0.5);
    clock += 25; link.pitch(220);
    await wait(50);
    check('  ...nothing wanted: nothing sent', [of('analyse').slice(-1)[0].onsets, of('onset').length, of('pitch').length === np], [[], 2, true]);

    ws.close();
    await until(() => link.clients === 0);
  }

  // raw: ping gets a pong, fragments are joined, unmasked frames are refused, close is answered
  const r = await raw(port, 'Origin: null\r\n');
  check('handshake answers 101 with the right accept key', [/^HTTP\/1.1 101/.test(r.head()), r.head().includes('Sec-WebSocket-Accept: ' + L.acceptKey(r.key))], [true, true]);
  await until(() => r.frames.length >= 2);
  r.s.write(clientFrame(0x9, 'abc'));
  await until(() => r.frames.some((f) => f.op === 0xa));
  check('ping gets a pong with the same data', r.frames.filter((f) => f.op === 0xa).map((f) => [f.text, f.masked]), [['abc', false]]);
  outs.length = 0;
  r.s.write(Buffer.concat([clientFrame(1, '{"type":', false), clientFrame(0, '"play"}', true)]));
  await until(() => outs.some((o) => o[0] === 'lom'));
  check('a message in two fragments is put back together', outs.filter((o) => o[0] === 'lom'), [['lom', 'call', 'start_playing']]);
  r.s.write(Buffer.from([0x81, 0x02, 0x68, 0x69])); // 'hi', not masked
  await until(() => r.frames.some((f) => f.op === 0x8));
  const cf = r.frames.find((f) => f.op === 0x8);
  check('an unmasked frame is refused with close 1002', cf ? cf.raw.readUInt16BE(0) : null, 1002);

  const r2 = await raw(port, '');
  await until(() => r2.frames.length >= 2);
  r2.s.write(clientFrame(0x8, ''));
  await until(() => r2.frames.some((f) => f.op === 0x8));
  check('a close is answered with a close', r2.frames.filter((f) => f.op === 0x8).length, 1);

  const r3 = await raw(port, 'Origin: https://example.com\r\n');
  check('a page from a web site is refused', /^HTTP\/1.1 403/.test(r3.head()), true);

  // a plain visit
  const body = await new Promise((res) => require('http').get('http://127.0.0.1:' + port + '/', (x) => { let b = ''; x.on('data', (c) => { b += c; }); x.on('end', () => res(b)); }));
  check('a plain visit says it is running', /video-mixer-link is running on port \d+/.test(body), true);

  // the port changing, and a busy port
  const other = L.createLink({ out: (...w) => outs.push(w), now: () => clock });
  outs.length = 0;
  other.start(port);
  await until(() => other.problem);
  check('a busy port says so', other.problem, 'port ' + port + ' is busy: choose another');
  other.setPort(port + 1 > 65535 ? port - 1 : port + 1);
  await until(() => other.port > 0);
  check('  ...and a new port starts it again', [other.problem, other.port > 0], ['', true]);
  other.stop();
  link.stop();

  // ---- Network on: other computers, with the pairing code ----
  check('private addresses: LAN yes, internet no', ['192.168.1.20', '10.0.0.5', '172.20.1.1', '::ffff:192.168.0.9', '127.0.0.1', '8.8.8.8', '172.32.0.1', '2600:381::1', 'fd12::3'].map(L.privateAddress),
    [true, true, true, true, true, false, false, false, true]);
  check('LAN origins: private address or name.local', ['http://192.168.1.5:8000', 'http://studio.local', 'https://example.com', 'http://192.168.1.5.evil.com', 'null'].map(L.lanOrigin), [true, true, false, false, false]);
  check('addresses shown: IPv4 of real adapters only (Windows names too)', L.lanAddresses({
    'vEthernet (WSL)': [{ family: 'IPv4', address: '172.20.1.1' }], 'Loopback Pseudo-Interface 1': [{ family: 'IPv4', address: '127.0.0.1', internal: true }],
    'Wi-Fi': [{ family: 'IPv4', address: '169.254.3.3' }, { family: 4, address: '192.168.0.7' }, { family: 'IPv6', address: 'fe80::1' }],
    en0: [{ family: 'IPv4', address: '10.0.1.4' }], utun3: [{ family: 'IPv4', address: '10.8.0.2' }] }), ['192.168.0.7', '10.0.1.4']);
  let remote = false;   // pretend the next connections come from another computer
  const nouts = [];
  const nlink = L.createLink({ out: (...w) => nouts.push(w), now: () => clock, isLocal: () => !remote, codeDelay: 0, settle: 0, name: 'studio.local' });
  nlink.start(0);
  await until(() => nlink.listening);
  nlink.setNetwork(1);
  await until(() => nlink.listening && nlink.code.length === 6);
  const nport = nlink.port;
  const code = nlink.code;
  check('network on: listens on every interface, makes a code and gives it to the patch to keep', [nlink.host, nlink.listening, /^\d{6}$/.test(code), nouts.some((o) => o[0] === 'code' && String(o[1]).padStart(6, '0') === code)],
    ['0.0.0.0', true, true, true]);
  check('  ...the address line has the addresses, the name, the port and the code', new RegExp('^Other computers: .*studio\\.local · port ' + nport + ' · code ' + code + '$').test(nlink.infoText) || nlink.infoText, true);
  check('  ...and the status line says network', nouts.filter((o) => o[0] === 'status').slice(-1)[0].join(' '), 'status listening on ' + nport + ' for the network · 0 clients');
  const lan = L.lanAddresses()[0];
  if (lan) {
    const rl = await raw(nport, 'Origin: null\r\n', lan);
    check('  ...a connection to this computer\'s network address (' + lan + ') is answered', /^HTTP\/1.1 101/.test(rl.head()), true);
    rl.s.destroy();
    await until(() => nlink.clients === 0);
  } else console.log('skip  no network address to connect to');
  nlink.setCode(Number(code)); // the patch's echo of the code it was given: no change
  check('  ...the patch echoing the code back changes nothing', nlink.code, code);

  // A page by WebSocket: what it is told, and how it is closed.
  function page(first) {
    return new Promise((resolve) => {
      const p = { msgs: [], code: null, reason: null };
      const w = new WebSocket('ws://127.0.0.1:' + nport);
      p.ws = w;
      w.onopen = () => { for (const m of first || []) w.send(JSON.stringify(m)); };
      w.onmessage = (e) => p.msgs.push(JSON.parse(e.data));
      w.onclose = (e) => { p.code = e.code; p.reason = e.reason; resolve(p); };
      setTimeout(() => resolve(p), 600);
    });
  }
  if (hasWS) {
    remote = false;
    const here = await page([]);
    check('a page on this computer needs no code', [here.msgs.map((m) => m.type).slice(0, 2), here.code, nlink.clients], [['hello', 'state'], null, 1]);
    here.ws.close();
    await until(() => nlink.clients === 0);
    remote = true;
    nouts.length = 0;
    const none = await page([{ type: 'play' }, { type: 'hello' }]);
    check('another computer without a code is refused, told why, and its commands ignored', [none.msgs, none.code, none.reason, nouts.some((o) => o[0] === 'lom')],
      [[], 4001, 'pairing code needed: type the code shown on the device', false]);
    const who = await page([{ type: 'who' }]);
    check('  ..."who are you" tells only the name and that a code is needed', who.msgs, [{ type: 'who', device: 'video-mixer-link', name: 'studio.local', code: true }]);
    who.ws.close();
    const bad = code === '111111' ? '222222' : '111111';
    const wrong = await page([{ type: 'hello', code: bad }]);
    check('  ...a wrong code is refused', [wrong.msgs, wrong.code, wrong.reason], [[], 4003, 'wrong pairing code']);
    const good = await page([{ type: 'hello', code: code.slice(0, 3) + ' ' + code.slice(3) }]);
    check('  ...the right code (spaces allowed) gets hello and the state', [good.msgs.map((m) => m.type), good.msgs[0].network, good.code, nlink.clients], [['hello', 'state'], true, null, 1]);
    nouts.length = 0;
    clock = 9000;
    good.ws.send(JSON.stringify({ type: 'play' }));
    good.ws.send(JSON.stringify({ type: 'time', id: 1, t0: 5 }));
    await until(() => good.msgs.some((m) => m.type === 'time'));
    check('  ...then its commands count and time pings are answered', [nouts.filter((o) => o[0] === 'lom'), good.msgs.find((m) => m.type === 'time')],
      [[['lom', 'call', 'start_playing']], { type: 'time', id: 1, t0: 5, t1: 9000 }]);
    clock = 10000;
    nlink.lom('current_song_time', 3.25);
    await until(() => good.msgs.some((m) => m.beat === 3.25));
    check('  ...and the state, levels and all, as on this computer', ['levels' in good.msgs.slice(-1)[0], good.msgs.slice(-1)[0].t], [true, 10000]);
    // too many wrong codes: locked for a minute, even with the right one
    for (let i = 0; i < 5; i++) await page([{ type: 'hello', code: bad }]);
    const lockedOut = await page([{ type: 'hello', code }]);
    check('five wrong codes in a minute lock pairing, even with the right code', [lockedOut.code, lockedOut.reason], [4029, 'too many wrong pairing codes: wait a minute']);
    clock += 61000;
    const after = await page([{ type: 'hello', code }]);
    check('  ...a minute later the right code works again', [after.msgs.map((m) => m.type).slice(0, 1), after.code], [['hello'], null]);
    after.ws.close();
    // a new code sends away the pages paired with the old one
    nouts.length = 0;
    const closed = new Promise((res) => { good.ws.onclose = (e) => res([e.code, e.reason]); });
    nlink.newCode();
    check('New code: another code, kept by the patch', [nlink.code !== code, nouts.some((o) => o[0] === 'code')], [true, true]);
    check('  ...and the pages paired with the old one are sent away', await closed, [4003, 'the pairing code was changed on the device']);
  }
  // a page served by a computer of the network: allowed only with Network on, and then with the code even from here
  remote = false;
  const lanPage = await raw(nport, 'Origin: http://192.168.1.5:8000\r\n');
  await wait(100);
  check('a page served from the network needs the code even on this computer', [/^HTTP\/1.1 101/.test(lanPage.head()), lanPage.frames.length, nlink.pending], [true, 0, 1]);
  lanPage.s.destroy();
  const site = await raw(nport, 'Origin: https://example.com\r\n');
  check('  ...a web site is still refused', /^HTTP\/1.1 403/.test(site.head()), true);
  site.s.destroy();
  nlink.setNetwork(0);
  await until(() => nlink.listening);
  check('network off: back on 127.0.0.1 only', [nlink.host, nlink.infoText], ['127.0.0.1', 'Network off: pages on this computer only.']);
  const lanPage2 = await raw(nlink.port, 'Origin: http://192.168.1.5:8000\r\n');
  check('  ...and a page served from the network is refused again', /^HTTP\/1.1 403/.test(lanPage2.head()), true);
  lanPage2.s.destroy();
  nlink.stop();

  // Inside Max: the script run as node.script runs it, with a stand-in max-api
  // module that records what goes out and plays the patch's part.
  const fs = require('fs');
  const os = require('os');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vml-'));
  fs.mkdirSync(path.join(tmp, 'max-api'));
  fs.writeFileSync(path.join(tmp, 'max-api', 'index.js'), `
    const h = {};
    const say = (w) => process.stdout.write(JSON.stringify(w) + '\\n');
    module.exports = {
      addHandlers(o) { Object.assign(h, o); },
      outlet(...w) { say(w); if (w[0] === 'ready') { h.code(0); h.levels(0); h.network(0); h.port(Number(process.env.VML_PORT)); } return Promise.resolve(); },
      post(t) { say(['post', t]); },
      registerShutdownHook() {},
    };`);
  const free = await new Promise((res) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
  const child = require('child_process').spawn(process.execPath, [path.join(__dirname, '..', 'video-mixer-link.js')],
    { env: Object.assign({}, process.env, { NODE_PATH: tmp, VML_PORT: String(free) }) });
  const lines = [];
  let partial = '';
  child.stdout.on('data', (b) => { partial += b; const parts = partial.split('\n'); partial = parts.pop(); for (const l of parts) lines.push(JSON.parse(l)); });
  await until(() => lines.some((l) => l[0] === 'status' && l.join(' ').includes('listening on ' + free)));
  check('in Max: ready, then it moves to the port the patch sends', [lines[0][0] === 'status' || lines[0][0] === 'ready', lines.some((l) => l[0] === 'ready'),
    lines.filter((l) => l[0] === 'status').slice(-1)[0].join(' ')], [true, true, 'status listening on ' + free + ' · 0 clients']);
  if (hasWS) {
    const hi = await new Promise((res) => { const ws = new WebSocket('ws://127.0.0.1:' + free); ws.onmessage = (e) => { res(JSON.parse(e.data)); ws.close(); }; });
    check('  ...and a page connects, told levels are off', [hi.type, hi.port, hi.levels], ['hello', free, false]);
  }
  child.kill();
  fs.rmSync(tmp, { recursive: true, force: true });
  [r.s, r2.s, r3.s].forEach((s) => s.destroy());
  console.log(failed ? failed + ' failed' : 'all passed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.log('FAIL  threw ' + (e && e.stack)); process.exit(1); });

