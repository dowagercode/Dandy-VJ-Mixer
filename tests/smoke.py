"""Smoke test: open the mixer in a headless browser and check that the picture
renders, the sliders exist, MIDI learn / pickup / ignore rules work, the MIDI
monitor spots jumpy knobs, clips land on pads, pads play by click and MIDI note,
and clips loop, mix and take Feedback.
The clip checks need ffmpeg (to make two tiny test videos) and are skipped without it.
usage: python3 tests/smoke.py
"""
import base64, hashlib, json, os, re, shutil, socket, subprocess, sys, tempfile, threading, time, urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
B = "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser"
if not os.path.exists(B):
    B = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
def free_port():
    """A port nothing else is using, so a browser left over from another run cannot answer."""
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]

PORT = int(os.environ.get("CDP_PORT", "0")) or free_port()
# The page looks for the Live device on this port instead of 49731, so a device
# running in Live on this computer is never touched by the test.
LINK_PORT = free_port()

class LiveStub:
    """A stand-in for the video-mixer-link device's WebSocket server, to check the
    page's real WebSocket code. It acts as a device on another computer: it wants
    the pairing code CODE in the page's hello (else it closes with the device's
    refusal), then says hello and sends Live's state (97 BPM, stopped) twenty times
    a second. It answers "who are you" (Find) and time pings, these on a clock
    OFFSET ms away from real time and DELAY seconds late each way, as across a
    network. It keeps what the page sends, the Host each page asked for, and how
    many pages are connected.
    Transients and pitch: it answers the page's 'analyse' (kept in analyses) with what
    it will send, then one onset for each band wanted, stamped 400 ms before its
    clock's now, and a 220 Hz pitch stamped now, as the device would."""
    CODE, OFFSET, DELAY = "123456", 1234567.0, 0.015
    def __init__(self, port):
        self.port, self.got, self.done, self.srv = port, [], threading.Event(), None
        self.t0, self.hosts, self.hellos, self.active, self.lock = time.time(), [], [], 0, threading.Lock()
        self.analyses = []
    def clock(self):
        return (time.time() - self.t0) * 1000 + self.OFFSET
    def start(self):
        self.srv = socket.socket()
        self.srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self.srv.bind(("127.0.0.1", self.port))
        self.srv.listen(16)
        self.srv.settimeout(0.2)
        threading.Thread(target=self.run, daemon=True).start()
        return True
    def run(self):
        while not self.done.is_set():
            try: c, _ = self.srv.accept()
            except (socket.timeout, OSError): continue
            threading.Thread(target=self.serve, args=(c,), daemon=True).start()
    def serve(self, c):
        with self.lock: self.active += 1
        out = threading.Lock()
        def send(op, p):
            n = len(p)
            head = bytes([0x80 | op, n]) if n < 126 else bytes([0x80 | op, 126, n >> 8, n & 255])
            with out: c.sendall(head + p)
        def frame(obj): send(1, json.dumps(obj).encode())
        def close(code, reason): send(8, bytes([code >> 8, code & 255]) + reason.encode())
        def answer(m):  # a time ping: late on the way in, the clock read, late on the way out
            time.sleep(self.DELAY)
            t1 = round(self.clock(), 3)
            time.sleep(self.DELAY)
            try: frame({"type": "time", "id": m.get("id"), "t0": m.get("t0"), "t1": t1})
            except OSError: pass
        try:
            data = b""
            while b"\r\n\r\n" not in data:
                d = c.recv(4096)
                if not d: return
                data += d
            key = re.search(rb"Sec-WebSocket-Key: *(\S+)", data, re.I).group(1)
            host = re.search(rb"\r\nHost: *(\S+)", data, re.I)
            self.hosts.append(host.group(1).decode() if host else None)
            accept = base64.b64encode(hashlib.sha1(key + b"258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest())
            c.sendall(b"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + accept + b"\r\n\r\n")
            c.settimeout(0.05)
            buf, paired = data.split(b"\r\n\r\n", 1)[1], False
            while not self.done.is_set():
                if paired:
                    frame({"type": "state", "t": round(self.clock(), 1), "playing": False, "tempo": 97, "num": 4, "den": 4, "beat": 0})
                try:
                    d = c.recv(4096)
                    if not d: return
                    buf += d
                except socket.timeout:
                    pass
                while len(buf) >= 6:
                    n, at = buf[1] & 0x7F, 2
                    if n == 126:  # a longer message: a 16-bit length
                        n, at = int.from_bytes(buf[2:4], "big"), 4
                    if len(buf) < at + 4 + n: break
                    mask = buf[at:at + 4]
                    op, payload = buf[0] & 0x0F, bytes(b ^ mask[i % 4] for i, b in enumerate(buf[at + 4:at + 4 + n]))
                    buf = buf[at + 4 + n:]
                    if op == 8: return
                    if op != 1: continue
                    m = json.loads(payload)
                    if m.get("type") == "who":
                        frame({"type": "who", "device": "video-mixer-link", "name": "stub-live", "code": not paired})
                    elif m.get("type") == "hello":
                        self.hellos.append(m)
                        if m.get("code") != self.CODE:
                            if m.get("code"): close(4003, "wrong pairing code")
                            else: close(4001, "pairing code needed")
                            return
                        paired = True
                        frame({"type": "hello", "device": "video-mixer-link", "version": 2, "port": self.port, "levels": False, "network": True, "name": "stub-live", "analysis": True})
                    elif m.get("type") == "time" and paired:
                        threading.Thread(target=answer, args=(m,), daemon=True).start()
                    elif m.get("type") == "analyse" and paired:
                        self.analyses.append(m)
                        on = m.get("onsets") or {}
                        frame({"type": "analyse", "onsets": sorted(on), "pitch": bool(m.get("pitch")), "off": {}})
                        for band in sorted(on):
                            frame({"type": "onset", "t": round(self.clock() - 400, 1), "band": band, "strength": 1.5})
                        if m.get("pitch"):
                            frame({"type": "pitch", "t": round(self.clock(), 1), "hz": 220.0, "conf": 0.95})
                    elif paired:
                        self.got.append(m)
        except OSError:
            pass
        finally:
            with self.lock: self.active -= 1
            c.close()
    def stop(self):
        self.done.set()
        self.srv.close()
        return True
    def wait_for(self, n, secs=5):
        t0 = time.time()
        while len(self.got) < n and time.time() - t0 < secs: time.sleep(0.05)
        return [m.get("type") for m in self.got]
    def wait_analyse(self, test, secs=5):
        t0 = time.time()
        while not (self.analyses and test(self.analyses[-1])) and time.time() - t0 < secs: time.sleep(0.05)
        return self.analyses[-1] if self.analyses else None
    def wait_active(self, n, secs=3):
        t0 = time.time()
        while self.active != n and time.time() - t0 < secs: time.sleep(0.05)
        return self.active

stub = LiveStub(LINK_PORT)

# A headless browser hands out frames unreliably, so the checks drive the page's
# frame function themselves on a timer. FRAMES runs 12 frames, then evaluates.
# WAIT keeps running frames until the expression is true (or 8 seconds pass).
FRAMES = """new Promise(r => { let n = 0; const id = setInterval(() => { try {
    MV.mixer.tick(); MV.midiDebug.redraw();
    if (++n >= 12) { clearInterval(id); r(%s); } } catch (e) { clearInterval(id); r('THREW ' + e); } }, 20); })"""
WAIT = """new Promise(r => { const t0 = performance.now(); const id = setInterval(() => { try {
    MV.mixer.tick();
    if (%s) { clearInterval(id); r(true); }
    else if (performance.now() - t0 > 8000) { clearInterval(id); r(false); } } catch (e) { clearInterval(id); r('THREW ' + e); } }, 20); })"""

CHECKS = [
    ("keep-alive worker runs but draws nothing while the page is visible", "[MV.keepalive.running, MV.keepalive.ticks]", [True, 0]),
    ("page started", "!!(window.MV && MV.mixer)", True),
    ("float buffers", "MV.mixer.fx.float", True),
    # a headless browser only draws frames when asked, so wait for 30 of them
    ("feedback loop runs", """new Promise(r => { let n = 0; (function f() {
        if (++n < 30) requestAnimationFrame(f); else r(MV.mixer.steps > 20); })(); })""", True),
    ("picture is not black", "MV.mixer.fx.probe() > 0.005", True),
    # with no clips loaded there are no objects yet: the mix, the camera, the audio amounts
    ("sliders: 18 + 7 for the camera, none for objects yet", "document.querySelectorAll('.row input[type=range]').length", 25),
    # 42 + the pad card's + one per scene row (4) = 47, + the pad page's ▲ / ▼ + the arrangement's Loop + New, + the Camera card's Snap
    ("learn dots: 47 + pad page up / down + Loop + New + Snap + Random layout and its Undo", "document.querySelectorAll('.learn').length", 54),
    # frame rate: at 5 a second, half a second makes two or three pictures, not thirty
    ("frame rate slider is on the Mix tab", "!!document.querySelector('#groups .group [id=\"p-out.fps\"]')", True),
    ("low frame rate makes fewer pictures", """new Promise(r => { MV.mixer.setValue('out.fps', 5); const p0 = MV.mixer.pictures, s0 = MV.mixer.steps; let n = 0;
        const id = setInterval(() => { MV.mixer.tick(); if (++n >= 30) { clearInterval(id); const p = MV.mixer.pictures - p0;
          r([p >= 1 && p <= 8, MV.mixer.steps - s0 > p]); } }, 20); })""", [True, True]),
    ("full frame rate makes one every frame", """(MV.mixer.setValue('out.fps', 60), (p0 => { for (let i = 0; i < 5; i++) MV.mixer.tick();
        return MV.mixer.pictures - p0; })(MV.mixer.pictures))""", 5),
    # layout modes and the inspector
    ("starts in perform mode", "[MV.mixer.mode, document.getElementById('clips').hidden, document.getElementById('arrange').hidden, document.getElementById('console').hidden]",
     ["perform", False, True, False]),
    ("arrange mode swaps the panes", "(MV.mixer.setMode('arrange'), [document.getElementById('clips').hidden, document.getElementById('arrange').hidden])", [True, False]),
    ("a pane can be opened inside a mode, and is remembered", """(document.querySelector('[data-pane=clips]').click(), MV.mixer.setMode('stage'),
        MV.mixer.setMode('arrange'), [document.getElementById('clips').hidden, document.getElementById('arrange').hidden])""", [False, False]),
    ("stage mode is the picture alone", """(MV.mixer.setMode('stage'), [document.getElementById('clips').hidden, document.getElementById('arrange').hidden,
        document.getElementById('console').hidden])""", [True, True, True]),
    ("back to perform", "(MV.mixer.setMode('perform'), MV.mixer.togglePane('arrange', true), document.getElementById('console').hidden)", False),
    ("inspector opens on the mix", "[MV.mixer.selected, document.querySelectorAll('#groups .group:not([hidden])').length, document.getElementById('targetName').textContent]",
     ["mix", 1, "Mix"]),
    ("the inspector's tabs: Mix, Object, Camera; Camera has its sliders and the view buttons", FRAMES % """(document.querySelector('#targets [data-tab=cam]').click(), MV.mixer.tick(),
        [Array.from(document.querySelectorAll('#targets .btn')).map(b => b.textContent), MV.mixer.selected, document.getElementById('targetName').textContent,
         !!document.querySelector('#groups .group:not([hidden]) [id="p-cam.z"]'), document.querySelectorAll('#groups .group:not([hidden]) .views .btn').length,
         MV.mixer.values['cam.z'].toFixed(3), MV.mixer.values['cam.fov']])""",
     [["Mix", "Object", "Camera"], "cam", "Camera", True, 4, "2.747", 40]),
    ("  ...with no object selected the Object tab says how to get one", """(document.querySelector('#targets [data-tab=obj]').click(),
        [MV.mixer.selected, /No object selected/.test(document.querySelector('#groups .group:not([hidden])').textContent)])""", ["obj", True]),
    ("each target has its own settings", "(MV.mixer.setValue('cam.fov', 60), MV.mixer.setValue('zoom', 1.1), [MV.mixer.values['cam.fov'], MV.mixer.values.zoom.toFixed(2)])", [60, "1.10"]),
    ("reset only touches what is shown", "(MV.mixer.select('cam'), document.getElementById('reset').click(), MV.mixer.setValue('zoom', 1.02) || [MV.mixer.values['cam.fov'], MV.params.opt('cam.target')])",
     [40, [0, 0, 0]]),
    ("clicking empty space in the picture goes back to the mix", """(() => { const c = document.getElementById('out'); const r = c.getBoundingClientRect();
        for (const t of ['pointerdown', 'pointerup']) { try { c.dispatchEvent(new PointerEvent(t, {clientX: r.left + 10, clientY: r.top + 10, pointerId: 1, button: 0, bubbles: true})); } catch (e) {} }
        return MV.mixer.selected; })()""", "mix"),
    ("load meter shows", FRAMES % "(MV.mixer.tick(), /\\d+%\\s+\\d+ fps/.test(document.getElementById('cpuText').textContent) || document.getElementById('cpuText').textContent)", True),
    # the interface: MIDI map mode, Setup, folding effect cards, the command palette, the top bar
    ("learn dots are out of sight until MIDI map mode", """(window.key = (k, o) => window.dispatchEvent(new KeyboardEvent('keydown', Object.assign({key: k, bubbles: true}, o))),
        window.shown = (e) => !!e && e.getClientRects().length > 0,
        [getComputedStyle(document.querySelector('[data-learn=zoom]')).display, MV.mixer.mapping])""", ["none", False]),
    ("M switches map mode on: dots show, the button lights", """(key('m'), [MV.mixer.mapping, document.body.classList.contains('mapping'),
        getComputedStyle(document.querySelector('[data-learn=zoom]')).display !== 'none', document.getElementById('mapBtn').classList.contains('on')])""",
     [True, True, True, True]),
    ("  ...clicking a slider waits for a knob, and the knob maps it", """(() => { MV.mixer.select('mix'); MV.mixer.openCard('mix', 'feedback1');
        const row = document.getElementById('p-rotate').closest('.row'); row.click(); const a = [MV.midi.learning, row.hasAttribute('data-learning')];
        MV.midi.inject('Test Knobs', [0xb0, 21, 64]); MV.params.reset('rotate');
        return a.concat(MV.midi.describe('rotate'), MV.midi.learning, row.hasAttribute('data-mapped'), document.querySelector('[data-learn=rotate]').textContent); })()""",
     ["rotate", True, "Test Knobs: CC 21 (ch 1)", None, True, "Test · CC 21"]),
    ("  ...a pad clicked in map mode learns instead of playing or selecting", """(() => { const was = MV.clips.selectedPad; const p = document.querySelector('#pads .pad[data-pad="3"]');
        p.dispatchEvent(new PointerEvent('pointerdown', {bubbles: true})); p.click(); const r = [MV.clips.selectedPad === was, MV.midi.learning];
        key('Escape'); return r.concat(MV.midi.learning, MV.mixer.mapping); })()""", [True, "pad.4", None, True]),
    ("  ...Delete unmaps the control clicked", """(document.getElementById('p-rotate').closest('.row').click(), key('Delete'),
        [MV.midi.describe('rotate'), MV.midi.learning, document.getElementById('p-rotate').closest('.row').hasAttribute('data-mapped')])""", ["", None, False]),
    ("  ...Esc lets go of the control, then leaves map mode; the dots hide again", """(key('Escape'), key('Escape'), [MV.mixer.mapping,
        getComputedStyle(document.querySelector('[data-learn=zoom]')).display, MV.mixer.values.rotate])""", [False, "none", 0.4]),
    ("  ...map mode is a learnable button too", "[MV.params.target('ui.map').type, !!document.querySelector('[data-learn=\"ui.map\"]')]", ["button", True]),
    ("Setup (4) has the controllers, Push screen, output window, patterns and audio bands", """(key('4'), [MV.mixer.mode, shown(document.getElementById('midiDevices')),
        shown(document.getElementById('pushScreen')), shown(document.getElementById('output')), shown(document.getElementById('patLoad')),
        shown(document.getElementById('bassTarget')), shown(document.getElementById('bpmField')), shown(document.getElementById('clips')), shown(document.getElementById('console'))])""",
     ["setup", True, True, True, True, True, True, False, False]),
    ("  ...and Perform (2) does not", """(key('2'), [MV.mixer.mode, shown(document.getElementById('midiDevices')), shown(document.getElementById('pushScreen')),
        shown(document.getElementById('output')), shown(document.getElementById('patLoad')), shown(document.getElementById('bassTarget')),
        shown(document.getElementById('pads')), shown(document.getElementById('p-bassAmt')), shown(document.getElementById('launchQ'))])""",
     ["perform", False, False, False, False, False, True, True, True]),
    ("effect cards fold: only the open one shows its main sliders", """(() => { MV.mixer.select('mix'); MV.mixer.openCard('mix', 'feedback1');
        const g = document.querySelector('#groups .group:not([hidden])');
        return [g.querySelectorAll(':scope > .fxcard.open').length, shown(document.getElementById('p-zoom')), shown(document.getElementById('p-decay')),
          shown(document.getElementById('p-edge')), shown(document.getElementById('p-dither.cell')), shown(document.getElementById('p-out.fps')),
          document.getElementById('targetName').textContent + ' › ' + document.getElementById('crumbCard').textContent]; })()""",
     [1, True, True, False, False, False, "Mix › Feedback"]),
    ("  ...a click on a folded card's head opens it", "(document.querySelector('#groups .group:not([hidden]) > .fxcard[data-uid=\"dither1\"] .fxhead b').click(), MV.mixer.selectedCard.uid)", "dither1"),
    ("  ...and the others fold, with a summary of their values", FRAMES % """[document.querySelector('.fxcard[data-uid="dither1"]').classList.contains('open'), shown(document.getElementById('p-dither.cell')), shown(document.getElementById('p-zoom')),
         document.getElementById('crumbCard').textContent, document.querySelector('#groups .group:not([hidden]) > .fxcard[data-uid="feedback1"] .fxsum').textContent]""",
     [True, True, False, "Dither", "×1.020 · 0.40° · 0.970"]),
    ("  ...'more' shows the rest of a card's sliders", """(() => { MV.mixer.openCard('mix', 'feedback1'); const b = document.querySelector('.fxcard[data-uid="feedback1"] .morebtn');
        const a = shown(document.getElementById('p-edge')); b.click(); const c = shown(document.getElementById('p-edge')); b.click();
        MV.mixer.selectCard(null); return [a, c, shown(document.getElementById('p-edge')), shown(document.getElementById('p-zoom'))]; })()""", [False, True, False, True]),
    ("palette: '/' opens it", """(MV.mixer.setMode('setup'), MV.mixer.select('cam'), MV.mixer.openCard('mix', 'dither1'), key('/'),
        [MV.palette.isOpen, document.activeElement.id])""", [True, "palInput"]),
    ("  ...'zoom' finds Mix FB Zoom first, with its value", """(() => { const i = document.getElementById('palInput'); i.value = 'zoom'; i.dispatchEvent(new Event('input'));
        return [MV.palette.labels()[0], document.querySelector('.palrow.on .palvalue').textContent]; })()""", ["Mix FB Zoom", "×1.020"]),
    ("  ...Enter goes to it: Perform, the Mix tab, Feedback open, the slider focused", """(document.getElementById('palInput').dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter', bubbles: true})),
        [MV.palette.isOpen, MV.mixer.mode, MV.mixer.selected, document.activeElement.id, document.querySelector('.fxcard[data-uid="feedback1"]').classList.contains('open'),
         document.getElementById('p-zoom').closest('.row').classList.contains('flash'), shown(document.getElementById('p-zoom'))])""",
     [False, "perform", "mix", "p-zoom", True, True, True]),
    ("  ...a slider behind 'more' opens 'more'", """(() => { key('/'); const i = document.getElementById('palInput'); i.value = 'mix fb edge'; i.dispatchEvent(new Event('input'));
        i.dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter', bubbles: true})); const c = document.querySelector('.fxcard[data-uid="feedback1"]');
        const r = [document.activeElement.id, c.classList.contains('more'), shown(document.getElementById('p-edge'))]; c.querySelector('.morebtn').click(); return r; })()""",
     ["p-edge", True, True]),
    ("  ...⌥Enter puts it back to its default", """(() => { MV.mixer.setValue('zoom', 1.1); key('/'); const i = document.getElementById('palInput'); i.value = 'mix fb zoom';
        i.dispatchEvent(new Event('input')); i.dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter', altKey: true, bubbles: true}));
        const r = [MV.mixer.values.zoom.toFixed(3), MV.palette.isOpen]; i.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true}));
        return r.concat(MV.palette.isOpen); })()""", ["1.020", True, False]),
    ("  ...⌘Enter waits for a knob in map mode", """(() => { key('k', {metaKey: true}); const open = MV.palette.isOpen; const i = document.getElementById('palInput'); i.value = 'mix fb rotate';
        i.dispatchEvent(new Event('input')); i.dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter', metaKey: true, bubbles: true}));
        const r = [open, MV.mixer.mapping, MV.midi.learning]; MV.mixer.setMapMode(false); return r.concat(MV.mixer.mapping, MV.midi.learning); })()""",
     [True, True, "rotate", False, None]),
    ("  ...keys typed in it are not shortcuts", """(() => { key('/'); const i = document.getElementById('palInput'); const m = MV.mixer.mode;
        for (const k of ['1', 'm', 'c', 'Enter']) i.dispatchEvent(new KeyboardEvent('keydown', {key: k, bubbles: true}));
        const r = [MV.mixer.mode, MV.mixer.mapping]; i.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true})); return r.concat(m); })()""",
     ["perform", False, "perform"]),
    ("top bar: modes, transport, tempo, status lights, Live grey until the device connects", """[Array.from(document.querySelectorAll('#modes .btn')).map(b => b.textContent),
        !!document.querySelector('#topbar #play'), !!document.querySelector('#topbar .beats'), !!document.querySelector('#topbar #outLight'), !!document.querySelector('#topbar #pushLight'),
        document.getElementById('liveLight').textContent, document.getElementById('liveLight').classList.contains('on'), /not connected/.test(document.getElementById('liveLight').title)]""",
     [["Stage", "Perform", "Arrange", "Setup"], True, True, True, True, "Live", False, True]),
    ("sixteen empty pads, no objects", "[document.querySelectorAll('#pads .pad').length, document.querySelectorAll('.pad.empty').length, MV.clips.objectIds().length]",
     [16, 16, 0]),
    ("a pad's card shows its default note", "(MV.clips.selectPad(5), document.querySelector('.padcard .pnote').textContent)", "note 41 · F1"),
    # Push in User mode: the grid sits on its pads as in Live's Session view
    ("Push notes map like Session view", "[92, 85, 68, 40, 60].map(n => MV.clips.note(n, 'Ableton Push 2 User Port')).concat(MV.clips.note(40, 'Test Keys'))",
     ["pad.1", "pad.6", "pad.13", None, None, "pad.5"]),
    # the Clips pane: the pad grid (slots), the scene column at the end; no layer headers, strips or crossfader
    ("one pane: the pad grid with the scene column at the end, no layers or crossfader", """(() => { MV.mixer.setMode('perform');
        return [!document.getElementById('lheads') && !document.getElementById('chans') && !document.getElementById('xfade'), document.querySelectorAll('#pads .scene').length,
          document.querySelector('#pads .pad[data-pad="0"]').style.getPropertyValue('--c') === MV.colours.css('0'),
          document.querySelector('#pads .pad[data-pad="5"]').style.getPropertyValue('--c') === MV.colours.css('1'),
          document.querySelector('#pads .pad[data-pad="0"]').draggable, !!document.getElementById('sortPads')]; })()""",
     [True, 4, True, True, False, True]),
    ("  ...four pads across fit at 460, 600 and 900 px (--clips-w), nothing sticks out", """(() => { const r = (e) => e.getBoundingClientRect(); const c = document.getElementById('clips');
        const ok = (w) => { document.documentElement.style.setProperty('--clips-w', w + 'px');
          const p = [0, 1, 2, 3].map(i => r(document.querySelector('#pads .pad[data-pad="' + i + '"]')));
          const row = p.every((b, i) => i === 0 || (Math.abs(b.top - p[0].top) < 1 && b.left > p[i - 1].right - 1));
          return [row, c.scrollWidth <= c.clientWidth + 1, Math.abs(r(c).width - w) < 2]; };
        const res = [ok(460), ok(600), ok(900)]; document.documentElement.style.removeProperty('--clips-w'); return res; })()""",
     [[True, True, True], [True, True, True], [True, True, True]]),
    ("  ...the palette has Sort pads by name", """(() => { key('/'); const i = document.getElementById('palInput'); i.value = 'sort'; i.dispatchEvent(new Event('input'));
        const l = MV.palette.labels(); i.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true}));
        return [l.includes('Sort pads by name'), !!MV.params.target('clips.sort')]; })()""", [True, True]),
    ("Push scene buttons launch scenes", "[43, 40, 36].map(n => MV.clips.cc(n, 'Ableton Push 2 User Port')).concat(MV.clips.cc(43, 'Test Knobs'))",
     ["scene.1", "scene.4", None, None]),
    ("Push User Port is listened to, Live Port and Move are not", """['Ableton Push 2 User Port', 'Ableton Push User Port', 'Ableton Push 2 Live Port', 'Ableton Move']
        .map(n => MV.midi.listening(n))""", [True, True, False, False]),
    ("the mix tab is its chain and Output", "Array.from(document.querySelectorAll('#groups .group:first-child > .fxcard')).map(c => c.querySelector('.fxhead b').textContent)",
     ["Feedback", "Dither", "Output"]),
    ("tempo and launch quantise in the top bar, the tempo field in Setup", """[!!document.querySelector('#tempoSetup .bpm') && !!document.querySelector('#topbar #tempo .bpmshow'), document.querySelectorAll('#tempo .beats i').length,
        Array.from(document.getElementById('launchQ').options).map(o => o.textContent)]""",
     [True, 4, ["Off", "1 beat", "1 bar", "2 bars", "4 bars"]]),
    # tempo: tap with given times (ms)
    ("tap tempo averages the last four taps", """(MV.tempo.resetTaps(), MV.tempo.setBpm(120), [MV.tempo.tap(10000), MV.tempo.tap(10500), MV.tempo.tap(11000), MV.tempo.tap(11500),
        MV.tempo.tap(12100), document.querySelector('#tempoSetup .bpm').value, document.querySelector('#tempo .bpmshow').textContent])""", [120, 120, 120, 120, 112.5, "112.5", "112.5"]),
    ("  ...a gap of over two seconds starts the count again", "[MV.tempo.tap(15000), MV.tempo.tap(15600), MV.tempo.bpm]", [112.5, 100, 100]),
    ("  ...Tap and Set 1 are learnable", "(MV.tempo.setBpm(120), ['tempo.tap', 'tempo.one'].map(id => !!document.querySelector('[data-learn=\"' + id + '\"]') && MV.params.target(id).type))",
     ["button", "button"]),
    # the Live link (link.js) through a stand-in WebSocket (MV.link.fake), on a frozen clock
    ("Live link: connecting turns the Live light green", """(window._lk = MV.link.fake(), _lk.open(), _lk.feed({type: 'hello', device: 'video-mixer-link', version: 1, port: 49731, levels: true}),
        [MV.link.state, document.getElementById('liveLight').classList.contains('on'), /connected on port/.test(document.getElementById('liveLight').title),
         /^Connected to Live/.test(document.querySelector('#linkSetup .linkstatus').textContent)])""", ["on", True, True, True]),
    ("  ...following: Live's tempo and beat, run on between messages", """(() => { MV.tempo.fakeNow(500000);
        _lk.feed({type: 'state', t: 1000, playing: true, tempo: 128, num: 4, den: 4, beat: 16}); const a = [MV.tempo.following, MV.tempo.bpm, MV.tempo.beat()];
        MV.tempo.fakeNow(500500); return a.concat(Math.round(MV.tempo.beat() * 1000) / 1000, document.querySelector('#tempo .bpmshow').textContent); })()""",
     [True, 128, 16, 17.067, "128"]),
    ("  ...a message a little off nudges the beat, one far off jumps", """(() => { _lk.feed({type: 'state', t: 1500, playing: true, tempo: 128, num: 4, den: 4, beat: 17.1});
        const a = Math.round(MV.tempo.beat() * 1000) / 1000; _lk.feed({type: 'state', t: 1500, playing: true, tempo: 128, num: 4, den: 4, beat: 40});
        return [a, MV.tempo.beat()]; })()""", [17.073, 40]),
    ("  ...Tap and Set 1 rest, with a note, and the tempo field too", """(() => { const tap = Array.from(document.querySelectorAll('#tempo .btn')).find(b => b.textContent === 'Tap');
        const one = Array.from(document.querySelectorAll('#tempoSetup .btn')).find(b => b.textContent === 'Set 1');
        return [tap.disabled, one.disabled, MV.tempo.tap(510000), MV.tempo.tap(510300), MV.tempo.bpm, !document.querySelector('#tempoSetup .follow').hidden,
          document.getElementById('bpmField').disabled]; })()""", [True, True, 128, 128, 128, True, True]),
    ("  ...launch quantise waits for Live's bar (3/4: three beats)", """(() => { MV.tempo.fakeNow(501000);
        _lk.feed({type: 'state', t: 2000, playing: true, tempo: 120, num: 3, den: 4, beat: 7.5}); MV.params.setOpt('launch.q', '4'); window._fired = null;
        MV.tempo.queue('test', () => { window._fired = Math.round(MV.tempo.beat() * 10) / 10; }); const a = [MV.tempo.bar, MV.tempo.pending().map(e => e.at)];
        MV.tempo.fakeNow(501700); MV.tempo.tick(); const b = window._fired; MV.tempo.fakeNow(501800); MV.tempo.tick();
        return a.concat(b, window._fired, document.querySelectorAll('#tempo .beats i').length); })()""", [3, [9], None, 9.1, 3]),
    ("  ...with Live stopped a launch goes at once", """(_lk.feed({type: 'state', t: 2800, playing: false, tempo: 120, num: 3, den: 4, beat: 9.1}), window._fired = null,
        MV.tempo.queue('test', () => { window._fired = 'now'; }), MV.params.setOpt('launch.q', 'off'), [window._fired, MV.tempo.pending().length])""", ["now", 0]),
    ("  ...Live's levels drive the bands, unless switched off", """(() => { _lk.feed({type: 'state', t: 2900, playing: false, tempo: 120, num: 4, den: 4, beat: 0, levels: [0.5, 0.001, 0]});
        const a = MV.audio.bands(0.016); MV.params.setOpt('link.audio', false); const b = MV.audio.bands(0.016); const n = MV.link.levels(); MV.params.setOpt('link.audio', true);
        return [a.bass > 0.4, a.mid < 0.01, a.high, MV.link.levels().length, b.bass, n]; })()""", [True, True, 0, 3, 0, None]),
    ("  ...Play and tempo go to Live only with transport control on", """(() => { _lk.sent.length = 0; MV.params.setOpt('link.transport', false); MV.mixer.togglePlay(); MV.tempo.setBpm(131); const off = _lk.sent.length;
        MV.params.setOpt('link.transport', true); MV.mixer.togglePlay();
        _lk.feed({type: 'state', t: 3000, playing: true, tempo: 120, num: 4, den: 4, beat: 0}); MV.mixer.togglePlay(); MV.tempo.setBpm(133);
        _lk.feed({type: 'state', t: 3010, playing: false, tempo: 120, num: 4, den: 4, beat: 0}); MV.mixer.togglePlay(); MV.params.setOpt('link.transport', false);
        return [off, _lk.sent.map(m => m.type + (m.bpm ? ' ' + m.bpm : ''))]; })()""", [0, ["play", "stop", "tempo 133", "play"]]),
    ("  ...losing it: grey again, the page's clock carries on at Live's tempo, tries again after 1, 2, 4, 5 s", """(() => { _lk.delays.length = 0; _lk.fail();
        const tap = Array.from(document.querySelectorAll('#tempo .btn')).find(b => b.textContent === 'Tap');
        const st = [MV.link.state, document.getElementById('liveLight').classList.contains('on'), MV.tempo.following, tap.disabled, MV.tempo.bpm,
          /^Not connected\\. Looking for the device on 127\\.0\\.0\\.1, port \\d+ every 1 s\\.$/.test(document.querySelector('#linkSetup .linkstatus').textContent)];
        for (let i = 0; i < 5; i++) { _lk.retry(); _lk.fail(); }
        const d = _lk.delays.slice(); _lk.retry(); _lk.open(); _lk.fail(); return st.concat([d, _lk.delays.slice(-1)[0]]); })()""",
     ["off", False, False, False, 120, True, [1000, 2000, 4000, 5000, 5000, 5000], 1000]),
    ("  ...the palette has Connect to Live and Follow Live tempo", """(() => { key('/'); const i = document.getElementById('palInput'); i.value = 'live'; i.dispatchEvent(new Event('input'));
        const l = MV.palette.labels(); i.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true}));
        return ['Connect to Live', 'Follow Live tempo'].map(x => l.includes(x)); })()""", [True, True]),
    # another computer: the host and the pairing code, refusals, the two clocks
    ("Live link, Host field: an address, a name.local, ws:// and :port taken off", """[MV.link.parseHost('ws://192.168.1.20:50000/'), MV.link.parseHost(' Studio.local '),
        MV.link.parseHost('fe80::1'), MV.link.parseHost('not a host!'), MV.link.parseHost('')]""",
     [{"host": "192.168.1.20", "port": 50000}, {"host": "studio.local", "port": None}, {"host": "[fe80::1]", "port": None}, None, {"host": "127.0.0.1", "port": None}]),
    ("  ...the Host typed is used, and the code goes in the page's hello", """(() => { window._setLink = (h, c) => { const hf = document.getElementById('linkHost'), cf = document.getElementById('linkCode');
          hf.value = h; hf.dispatchEvent(new Event('change')); cf.value = c; cf.dispatchEvent(new Event('change')); };
        _setLink('Studio.local', '123 456'); const s = _lk.sockets.slice(-1)[0], st = MV.link.statusText; _lk.sent.length = 0; _lk.open();
        return [document.getElementById('linkHost').value, document.getElementById('linkCode').value, s.url === 'ws://studio.local:' + MV.link.port,
          /^Not connected yet: trying studio\\.local, port \\d+…$/.test(st), _lk.sent[0], MV.link.state]; })()""",
     ["studio.local", "123456", True, True, {"type": "hello", "client": "video-mixer", "version": 2, "code": "123456"}, "connecting"]),
    ("  ...a wrong code: refused, says why, stops trying", """(() => { _lk.delays.length = 0; _lk.refuse(4003, 'wrong pairing code');
        return [MV.link.state, _lk.delays.length, document.querySelector('#linkSetup .linkstatus').textContent, /refused/.test(document.getElementById('liveLight').title)]; })()""",
     ["off", 0, "Refused by the device on studio.local: wrong pairing code. Type the pairing code shown on the device, then press Connect.", True]),
    ("  ...time pings: the offset and round trip from the quickest answer place Live's beat", """(() => { MV.link.connect(); _lk.open(); MV.tempo.fakeNow(600000);
        _lk.feed({type: 'hello', device: 'video-mixer-link', version: 2, port: 49731, levels: true, network: true, name: 'studio.local'});
        const last = () => _lk.sent.filter(m => m.type === 'time').slice(-1)[0];
        const p1 = last(); MV.tempo.fakeNow(600040); _lk.feed({type: 'time', id: p1.id, t0: p1.t0, t1: 5020});
        MV.link.ping(); const p2 = last(); MV.tempo.fakeNow(600050); _lk.feed({type: 'time', id: p2.id, t0: p2.t0, t1: 5047});
        MV.link.ping(); const p3 = last(); MV.tempo.fakeNow(600130); _lk.feed({type: 'time', id: p3.id, t0: p3.t0, t1: 5100});
        const s = MV.link.sync; _lk.feed({type: 'state', t: 5100, playing: true, tempo: 120, num: 4, den: 4, beat: 8});
        return [p1.t0, s.rtt, s.offset, s.samples, Math.round(MV.tempo.beat() * 1000) / 1000,
          /^Connected to Live on studio\\.local, port \\d+ · 10 ms · 120 BPM/.test(document.querySelector('#linkSetup .linkstatus').textContent),
          /round trip 10 ms/.test(document.getElementById('liveLight').title)]; })()""",
     [600000, 10, 594998, 3, 8.064, True, True]),
    ("  ...tidy", "(_setLink('127.0.0.1', ''), MV.params.setOpt('link.hosts', []), MV.tempo.fakeNow(null), [MV.link.host, document.getElementById('linkCode').value])", ["127.0.0.1", ""]),
    # the same through a real WebSocket, to a stand-in device in this script (acting as one on another computer)
    ("Live link over a real WebSocket: a stand-in device starts", lambda: stub.start(), True),
    ("  ...the page goes to the Host typed; a wrong code is refused and it says why", WAIT % """(window._lc || (window._lc = (MV.link.fake(null), _setLink('localhost', '000000'), 1)),
        !!MV.link.refused && /^Refused by the device on localhost: wrong pairing code/.test(document.querySelector('#linkSetup .linkstatus').textContent))""", True),
    ("  ...the stand-in was asked for by that name, with that code", lambda: [stub.hosts[-1], stub.hellos[-1].get("code")], ["localhost:%d" % LINK_PORT, "000000"]),
    ("  ...the right code: connected, following its tempo", WAIT % "(window._lc2 || (window._lc2 = (_setLink('localhost', '123456'), 1)), MV.link.connected && MV.tempo.bpm === 97)", True),
    ("  ...the clocks: its offset found through the delay (within 4 ms plus half the best round trip's extra delay), the round trip shown", (WAIT % "MV.link.sync && MV.link.sync.samples >= 6").replace("r(true)", """r([Math.abs(MV.link.sync.offset - (%r - performance.timeOrigin)) < 4 + Math.max(0, MV.link.sync.rtt - 30) / 2 || MV.link.sync.offset - (%r - performance.timeOrigin),
        MV.link.sync.rtt >= 30 && MV.link.sync.rtt < 300 || MV.link.sync.rtt,
        /^Connected to Live on localhost, port \\d+ · \\d+ ms · 97 BPM/.test(document.querySelector('#linkSetup .linkstatus').textContent)])""" % ((stub.t0 * 1000 - stub.OFFSET,) * 2)), [True, True, True]),
    ("  ...Play goes to it", "(MV.params.setOpt('link.transport', true), MV.mixer.togglePlay(), MV.params.setOpt('link.transport', false), true)", True),
    ("  ...and it gets 'play'", lambda: stub.wait_for(1), ["play"]),
    # transients and pitch from the Live device: nothing runs in the browser; the page asks for what it wants
    ("Live device as the analysers' source: the page asks it for transients (each band's settings) and pitch, no worklet runs", """(MV.analysis.reset(), MV.analysis.setSource('live'),
        MV.params.setOpt('onset.low.fire', 'clear'), MV.analysis.setOn('onsets', true), MV.analysis.setOn('pitch', true), [MV.analysis.node('onsets'), MV.analysis.node('pitch'), MV.analysis.connected])""", [None, None, False]),
    ("  ...the stand-in was asked", lambda: (lambda a: a and [sorted((a.get("onsets") or {}).keys()), a.get("pitch"), a["onsets"]["low"]]) (stub.wait_analyse(lambda a: a.get("pitch") and a.get("onsets"))),
     [["full", "high", "low", "mid"], True, {"sens": 0.5, "gap": 100}]),
    ("  ...its onsets and pitch drive the same outputs: counts, the note, the low band's trigger fired", WAIT % "MV.analysis.count('low') >= 1 && MV.analysis.count('high') >= 1 && MV.analysis.pitch.name === 'A3' && MV.analysis.pitch.conf === 0.95", True),
    ("  ...placed on the page's clock by the device clock's offset: the onset 400 ms before the pitch", """(() => { const d = MV.analysis.pitch.at - MV.analysis.lastAt('low');
        return [d > 340 && d < 460 || d, performance.now() - MV.params.firedAt('clear') < 5000, MV.mixer.tick() || MV.analysis.value('pitch').toFixed(3),
          /^Live device sends: transients full, high, low, mid · pitch/.test(document.querySelector('#anSetup .anlive').textContent) || document.querySelector('#anSetup .anlive').textContent,
          document.getElementById('anCost').textContent]; })()""", [True, True, "0.438", True, "Live: onsets, pitch"]),
    ("  ...switched off, the page tells it", "(MV.analysis.setOn('onsets', false), MV.analysis.setOn('pitch', false), MV.params.setOpt('onset.low.fire', ''), true)", True),
    ("  ...the stand-in hears nothing is wanted", lambda: (lambda a: [a.get("onsets"), a.get("pitch")])(stub.wait_analyse(lambda a: not a.get("pitch"))), [None, False]),
    ("  ...tidy", "(MV.analysis.setSource('song'), MV.analysis.reset(), [MV.analysis.source, document.getElementById('anCost').hidden])", ["song", True]),
    ("Find: saved hosts and the list asked, 'who are you' answered with the name and that a code is needed", """(MV.params.setOpt('link.hosts', ['127.0.0.1']),
        MV.link.find({hosts: ['127.0.0.3', '127.0.0.4']}).then(f => [f.map(d => [d.host, d.name, d.code]).sort(), MV.link.finding,
          document.querySelectorAll('#linkSetup .linkfoundlist button').length, /^Done\\. Found 2/.test(document.querySelector('#linkSetup .linkfind .hint').textContent)]))""",
     [[["127.0.0.1", "stub-live", True], ["localhost", "stub-live", True]], None, 2, True]),
    ("  ...every probe is closed afterwards: one page left on the stand-in", lambda: stub.wait_active(1), 1),
    ("  ...clicking one puts it in the Host field and connects (the code is there)", WAIT % """(window._lc3 || (window._lc3 = (Array.from(document.querySelectorAll('#linkSetup .linkfoundlist button')).find(b => b.dataset.host === '127.0.0.1').click(), 1)),
        document.getElementById('linkHost').value === '127.0.0.1' && MV.link.connected)""", True),
    ("  ...Cancel stops at once", """(() => { const all = []; for (let i = 10; i < 200; i++) all.push('127.0.0.' + i); const p = MV.link.find({hosts: all}); const was = !!MV.link.finding;
        MV.link.stopFind(); return p.then(() => [was, MV.link.finding, document.querySelector('#linkSetup .linkfind .hint').textContent.slice(0, 8)]); })()""",
     [True, None, "Stopped."]),
    ("  ...it stops: the light goes grey and the page's own clock runs again", lambda: stub.stop(), True),
    ("  ...grey", WAIT % "!MV.link.connected && !MV.tempo.following && !document.getElementById('liveLight').classList.contains('on')", True),
    ("  ...tidy", "(_setLink('127.0.0.1', ''), MV.params.setOpt('link.hosts', []), MV.tempo.setBpm(120), MV.tempo.bpm)", 120),
    ("strobe sync locks the flashes to the beat", """(() => { const fx = MV.mixer.fx; const chs = MV.clips.state().map(s => Object.assign({}, s, {chain: []}));
        const p = {}; for (const s of MV.effects.TYPES.strobe.params) p[s.id] = s.def; Object.assign(p, {sync: 1, div: 2, duty: 0.5, colour: 1, amount: 1, rate: 30});
        const run = (beat) => { fx.frame({channels: chs, chain: [{key: 'test:strobe', type: 'strobe', on: true, p}], order: [0, 1, 2, 3], beat, bps: 2}, 1, 3.3, 1 / 60);
          return fx.probe() > 0.9; };
        const r = [run(0.1), run(0.6), run(1.2), run(1.7)]; fx.forget('test:strobe'); return r.concat(fx.error()); })()""", [True, False, True, False, 0]),
    ("the camera can be automated", "['Camera X', 'Camera Yaw', 'Camera Field of view'].map(t => Array.from(document.querySelectorAll('#arrange select option')).some(o => o.textContent === t))",
     [True, True, True]),
    # the output window: a stand-in window.open, since a headless browser's pop-ups are unreliable
    ("output window: a blocked pop-up is reported", """(() => { const real = window.open; window.open = () => null;
        try { return [MV.output.open(), MV.output.isOpen, /blocked/.test(document.getElementById('outNote').textContent)]; } finally { window.open = real; } })()""",
     [None, False, True]),
    ("output window shows the picture stream", """(() => { const f = document.createElement('iframe'); f.style.display = 'none'; document.body.append(f);
        const real = window.open; window.open = () => f.contentWindow;
        try { const w = MV.output.open(); const v = f.contentDocument.querySelector('video');
          const r = [w === f.contentWindow, MV.output.isOpen, v.srcObject instanceof MediaStream, v.srcObject === MV.output.stream(),
            document.getElementById('output').classList.contains('on')];
          MV.output.close(); f.remove(); return r.concat(MV.output.isOpen, document.getElementById('output').classList.contains('on'));
        } finally { window.open = real; } })()""", [True, True, True, True, True, False, False]),
    # lights back to Push, through a stand-in output
    # 16 pads + 4 scene buttons, all dark while empty, + one per default Push button that has a
    # light (push2.js's CCS: the buttons by the screen, MACROS, the Up / Down page arrows): 32 now
    ("Push lights: every default light is sent once", """(() => { const P2 = 'Ableton Push 2 User Port'; window._fo = MV.midi.fakeOutput(P2); MV.mixer.tick(); const s = _fo.sent;
        let lit = 0; for (let n = 0; n < 128; n++) { const id = MV.push2.cc(n, P2); if (id && MV.midi.light(id) != null) lit++; }
        return [s.length === 20 + lit || [s.length, 20 + lit], s.length, s.filter(m => m[0] === 0x90 || (m[1] >= 36 && m[1] <= 43)).every(m => m[2] === 0), s.some(m => m[0] === 0x90 && m[1] === 92), s.some(m => m[0] === 0xb0 && m[1] === 43)]; })()""",
     [True, 32, True, True, True]),
    ("  ...then only changes", "(_fo.sent.length = 0, MV.mixer.tick(), MV.mixer.tick(), _fo.sent.length)", 0),
    ("a learned Push button lights its switch", """(() => { const P2 = 'Ableton Push 2 User Port'; MV.midi.toggleLearn('dither.on');
        MV.midi.inject(P2, [0xb0, 20, 127]); MV.midi.inject(P2, [0xb0, 20, 0]); MV.mixer.tick(); const dim = _fo.sent.filter(m => m[1] === 20 && m[0] === 0xb0);
        _fo.sent.length = 0; MV.midi.inject(P2, [0xb0, 20, 127]); MV.midi.inject(P2, [0xb0, 20, 0]); MV.mixer.tick();
        return [dim, MV.params.opt('dither.on'), _fo.sent]; })()""", [[[176, 20, 124]], True, [[176, 20, 122]]]),
    ("  ...dim again when off", """(_fo.sent.length = 0, MV.midi.inject('Ableton Push 2 User Port', [0xb0, 20, 127]), MV.midi.inject('Ableton Push 2 User Port', [0xb0, 20, 0]),
        MV.mixer.tick(), [MV.params.opt('dither.on'), _fo.sent])""", [False, [[176, 20, 124]]]),
    # unmapped, CC 20 goes back to its default (the Object tab button, dim while another tab shows)
    ("  ...and back to its default once unmapped", "(_fo.sent.length = 0, MV.midi.toggleLearn('dither.on'), MV.mixer.tick(), _fo.sent.filter(m => m[0] === 0xb0 && m[1] === 20))", [[176, 20, 124]]),
    ("a one-press button flashes when fired", """new Promise(r => { const P2 = 'Ableton Push 2 User Port'; MV.midi.toggleLearn('scene.next');
        MV.midi.inject(P2, [0xb0, 85, 127]); MV.midi.inject(P2, [0xb0, 85, 0]); MV.mixer.tick(); _fo.sent.length = 0;
        MV.midi.inject(P2, [0xb0, 85, 127]); MV.midi.inject(P2, [0xb0, 85, 0]); MV.mixer.tick(); const a = _fo.sent.slice();
        const c85 = (l) => l.filter(m => m[1] === 85);
        setTimeout(() => { MV.mixer.tick(); const b = _fo.sent.slice(a.length); MV.midi.toggleLearn('scene.next'); r([c85(a), c85(b)]); }, 250); })""",
     [[[176, 85, 127]], [[176, 85, 4]]]),
    ("  ...tidy", "(MV.midi.fakeOutput('Ableton Push 2 User Port', false), MV.midi.describe('dither.on') + MV.midi.describe('scene.next'))", ""),
    # Push 2 screen (push2.js) through a stand-in USB device: it records each transfer's size and when it was made
    ("Push screen: a screen held by another program says so, and retries", """(() => {
        window._usb = (fail) => ({ opened: false, configuration: null, log: [], inflight: 0, maxInflight: 0,
          open() { this.opened = true; return Promise.resolve(); }, selectConfiguration() { this.configuration = {}; return Promise.resolve(); },
          claimInterface() { return fail ? Promise.reject(new Error('busy')) : Promise.resolve(); },
          releaseInterface() { return Promise.resolve(); }, close() { this.opened = false; return Promise.resolve(); },
          transferOut(ep, data) { this.inflight++; this.maxInflight = Math.max(this.maxInflight, this.inflight); this.log.push([performance.now(), data.byteLength, ep]);
            return Promise.resolve().then(() => { this.inflight--; return { status: 'ok', bytesWritten: data.byteLength }; }); } });
        // whole frames: a 16-byte header and what follows it (the stand-in finishes every transfer at once, so none is cut short)
        window._frames = (log) => { const f = []; for (const [t, n] of log) { if (n === 16) f.push({ t, n: 0 }); else if (f.length) f[f.length - 1].n += n; } return f; };
        const d = _usb(true);
        return MV.push2.fake(d).then(ok => { const r = [ok, document.getElementById('pushNote').textContent === MV.push2.liveMessage, MV.push2.retrying, MV.push2.state, d.log.length];
          return MV.push2.disconnect().then(() => r.concat(MV.push2.retrying)); }); })()""", [False, True, True, "off", 0, False]),
    ("Push screen: connected, it sends header + 327680 bytes a frame, one at a time", """new Promise(r => { MV.mixer.select('mix'); MV.mixer.selectCard(null); window._ud = _usb(false);
        MV.push2.fake(_ud).then(ok => setTimeout(() => { const f = _frames(_ud.log);
          r([ok, MV.push2.state, document.getElementById('pushScreen').classList.contains('on'), f.length >= 1, f.every(x => x.n === 327680), _ud.log.every(e => e[2] === 1), _ud.maxInflight]); }, 900)); })""",
     [True, "on", True, True, True, True, 1]),
    ("  ...nothing changed: nothing packed again, but resent within 500 ms", """new Promise(r => { MV.tempo.fakeNow(500000); setTimeout(() => {
        const e0 = MV.push2.stats.encodes, n0 = _ud.log.length;
        setTimeout(() => { const f = _frames(_ud.log.slice(n0)); const gaps = f.slice(1).map((x, i) => x.t - f[i].t);
          MV.tempo.fakeNow(null); r([MV.push2.stats.encodes - e0, f.length >= 2, Math.max.apply(null, gaps) < 500]); }, 1300); }, 1200); })""", [0, True, True]),
    ("  ...the screen's text for a known state", """(MV.tempo.setBpm(120), MV.params.setOpt('launch.q', 'off'), MV.mixer.select('mix'), MV.mixer.selectCard(null),
        (t => [t.cols[2], t.header, t.page, t.sliders.map(x => x && x[0])])(MV.push2.texts()))""",
     [["TEMPO", "120", "launch off"], "Mix · Feedback", "1/2", ["Zoom", "Rotate", "Hue drift", "Decay / gain"]]),
    ("  ...encoder 5 moves the first slider 1/200 of its travel, Shift finer", """(() => { const P2 = 'Ableton Push 2 User Port', was = MV.mixer.values.zoom;
        const n = () => MV.params.norm('zoom', MV.mixer.values.zoom); const n0 = n(); MV.midi.inject(P2, [0xb0, 75, 1]); const a = n() - n0;
        MV.midi.inject(P2, [0xb0, 75, 127]); const b = n() - n0; MV.midi.inject(P2, [0xb0, 49, 127]); MV.midi.inject(P2, [0xb0, 75, 1]); const c = n() - n0;
        MV.midi.inject(P2, [0xb0, 49, 0]); const shiftUp = MV.push2.shift; const msg = MV.push2.texts().msg; MV.mixer.setValue('zoom', was);
        return [Math.round(a * 1e6) / 1e6, Math.round(b * 1e6) / 1e6, Math.round(c * 1e6) / 1e6, shiftUp, /^Feedback Zoom ×/.test(msg)]; })()""", [0.005, 0, 0.001, False, True]),
    ("  ...upper row 6 / 5 select the next / previous effect card, 8 the next page", """(() => { const P2 = 'Ableton Push 2 User Port'; const hit = (cc) => { MV.midi.inject(P2, [0xb0, cc, 127]); MV.midi.inject(P2, [0xb0, cc, 0]); };
        hit(107); const a = [MV.mixer.selectedCard && MV.mixer.selectedCard.uid, MV.push2.texts().header, document.querySelector('.fxcard.selected b').textContent];
        hit(106); const b = MV.mixer.selectedCard.uid; hit(109); const t = MV.push2.texts(); hit(108);
        return [a, b, t.page, t.sliders.map(x => x && x[0]), MV.push2.texts().page]; })()""",
     [["dither1", "Mix · Dither", "Dither"], "feedback1", "2/2", ["Displacement", "Edge", "Mix", None], "1/2"]),
    ("  ...lower row picks the inspector tab", """(() => { const P2 = 'Ableton Push 2 User Port'; const hit = (cc) => { MV.midi.inject(P2, [0xb0, cc, 127]); MV.midi.inject(P2, [0xb0, cc, 0]); };
        hit(21); const a = [MV.mixer.selected, MV.push2.texts().header]; hit(20); a.push(MV.mixer.selected); hit(24); return a.concat(MV.mixer.selected); })()""",
     ["cam", "Camera · no effects", "obj", "mix"]),
    ("  ...encoder 1 moves the cued scene over rows with clips", """(() => { const P2 = 'Ableton Push 2 User Port'; const old = JSON.parse(JSON.stringify(MV.clips.pads));
        const l = Array(12).fill(null); l[0] = {clip: 'x.mp4', in: 0, out: null, mode: 'loop', ch: 0}; l[9] = {clip: 'y.mp4', in: 0, out: null, mode: 'loop', ch: 1}; MV.clips.restorePads(l);
        MV.midi.inject(P2, [0xb0, 71, 5]); const a = MV.clips.cued; MV.midi.inject(P2, [0xb0, 71, 3]); const b = MV.clips.cued; MV.midi.inject(P2, [0xb0, 71, 2]); const c = MV.clips.cued;
        MV.midi.inject(P2, [0xb0, 71, 123]); const d = MV.clips.cued; const t = MV.push2.texts().cols[0];
        MV.clips.cue(null); MV.clips.restorePads(old); return [a, b, c, d, t]; })()""", [0, 0, 2, 0, ["SCENE", "–", "cued 1"]]),
    ("  ...touch notes 0 to 7 never play or learn a pad, and show the setting", """(() => { const P2 = 'Ableton Push 2 User Port';
        const notes = [0, 1, 2, 3, 4, 5, 6, 7].map(n => MV.clips.note(n, P2)); MV.midi.toggleLearn('pad.1');
        for (let n = 0; n < 8; n++) MV.midi.inject(P2, [0x90, n, 127]); const learning = MV.midi.learning; MV.midi.cancelLearn();
        for (let n = 0; n < 8; n++) MV.midi.inject(P2, [0x90, n, 0]); for (let n = 0; n < 8; n++) MV.midi.inject(P2, [0x90, n, 127]);
        const msg = MV.push2.texts().msg; for (let n = 0; n < 8; n++) MV.midi.inject(P2, [0x90, n, 0]);
        return [notes.every(x => x === null), MV.push2.note(4, P2), /^Scene /.test(msg), learning, MV.midi.describe('pad.1'), MV.tempo.pending().length,
          MV.clips.shownIds()]; })()""", [True, "push.touch.5", True, "pad.1", "", 0, []]),
    ("  ...letting go leaves the screen black and the device closed", """MV.push2.disconnect().then(() => { const f = _frames(_ud.log); const last = _ud.log.slice(-20);
        return [MV.push2.state, MV.push2.connected, _ud.opened, f.length > 1]; })""", ["off", False, False, True]),
    # Push with Live closed: Push 2 stays in Live mode and sends on its Live Port. With the screen held
    # (Live cannot be running), every Push port counts and Push 2 is switched to User mode by SysEx.
    ("Push Live Port: ignored until the screen is held, then listened and switched to User mode", """(() => {
        MV.midi.fakeSysex(true); MV.midi.resetDiag(); const L = 'Ableton Push 2 Live Port', U = 'Ableton Push 2 User Port';
        window._mode = (o, v) => o.sent.filter(m => m.length === 9 && m[0] === 0xf0 && m[5] === 1 && m[6] === 0x0a && m[7] === v && m[8] === 0xf7).length;
        const before = [MV.midi.listening(L), MV.midi.lightsOn(L)]; window._lo = MV.midi.fakeOutput(L); window._uo = MV.midi.fakeOutput(U);
        const none = _mode(_lo, 1) + _mode(_uo, 1); window._pd = _usb(false);
        return MV.push2.fake(_pd).then(ok => { for (let i = 0; i < 3; i++) MV.mixer.tick(); window._loSys = _lo.sent.filter(m => m[0] === 0xf0);
          return before.concat([none, ok, MV.midi.listening(L), MV.midi.lightsOn(L), MV.midi.pushOwned, _mode(_lo, 1), _mode(_uo, 1), MV.midi.diag().mode]); }); })()""",
     [False, False, 0, True, True, True, True, 1, 1, "user mode sent"]),
    ("  ...encoders and buttons from the Live Port work as from the User Port", """(() => { const L = 'Ableton Push 2 Live Port'; MV.mixer.select('mix'); MV.mixer.selectCard(null);
        const hit = (cc) => { MV.midi.inject(L, [0xb0, cc, 127]); MV.midi.inject(L, [0xb0, cc, 0]); }; const was = MV.mixer.values.zoom;
        const n0 = MV.params.norm('zoom', was); MV.midi.inject(L, [0xb0, 75, 1]); const d = Math.round((MV.params.norm('zoom', MV.mixer.values.zoom) - n0) * 1e6) / 1e6;
        MV.mixer.setValue('zoom', was); hit(21); const tab = MV.mixer.selected; hit(24); MV.midi.inject(L, [0x90, 3, 127]); MV.midi.inject(L, [0x90, 3, 0]);
        const t = MV.midi.diag(); return [d, tab, MV.mixer.selected, t.active, t.count, /in: Push 2 Live Port · out: Push 2 Live Port · user mode sent · 7 msgs from Push · last: note off 3/.test(t.text) || t.text,
          _mode(_lo, 1) + _mode(_uo, 1)]; })()""",
     [0.005, "cam", "mix", "Ableton Push 2 Live Port", 7, True, 2]),
    # CC 20 (the Object tab) is dim in the Mix's colour while no object is selected
    ("  ...lights go to the port Push answers on, in the slot colours", """(() => { _lo.sent.length = 0; _uo.sent.length = 0; MV.midi.refreshLights(); MV.mixer.tick();
        const cc = (o, n) => o.sent.filter(m => m.length === 3 && m[0] === 0xb0 && m[1] === n).map(m => m[2]);
        return [cc(_lo, 20), cc(_lo, 24), cc(_lo, 102), _lo.sent.some(m => m[0] === 0x90 && m[1] === 92), _uo.sent.length]; })()""",
     [[10], [9], [12], True, 0]),
    ("  ...the palette SysEx sent on claim gives Push the screen's slot colours", """(() => { const ent = {};
        for (const m of _loSys) if (m[6] === 3 && m.length === 17) ent[m[7]] = [m[8] | (m[9] << 7), m[10] | (m[11] << 7), m[12] | (m[13] << 7)];
        return ['0', '1', '2', '3', 'mix'].map(k => JSON.stringify(ent[MV.colours.pushSlots[k].bright]) === JSON.stringify(MV.push2.colour(k)))
          .concat(_loSys.slice(-1)[0].join(','), MV.colours.pushSlots['0'].bright); })()""",
     [True, True, True, True, True, "240,0,33,29,1,1,5,247", 1]),
    ("  ...letting go switches Push back to Live mode, and the Live Port is ignored again", """MV.push2.disconnect().then(() => {
        const L = 'Ableton Push 2 Live Port', r = [_mode(_lo, 0), _mode(_uo, 0), MV.midi.listening(L), MV.midi.pushOwned, MV.midi.diag().mode];
        MV.midi.fakeOutput(L, false); MV.midi.fakeOutput('Ableton Push 2 User Port', false); return r; })""",
     [1, 1, False, False, "screen not held: User Port only"]),
    ("Push without SysEx: the Live Port is listened while the screen is held, no mode switch", """(() => { MV.midi.fakeSysex(false); const L = 'Ableton Push 2 Live Port';
        const lo = MV.midi.fakeOutput(L); const d = _usb(false);
        return MV.push2.fake(d).then(() => { MV.mixer.tick(); const r = [MV.midi.listening(L), lo.sent.filter(m => m[0] === 0xf0).length, MV.midi.diag().mode,
          lo.sent.some(m => m[0] === 0xb0 && m[1] === 20 && m[2] === 124)];
          return MV.push2.disconnect().then(() => { MV.midi.fakeOutput(L, false); MV.midi.fakeSysex(null); return r.concat(MV.midi.listening(L)); }); }); })()""",
     [True, 0, "no sysex: Push stays in Live mode", True, False]),
    ("Push diagnostics line in the MIDI list", """new Promise(r => setTimeout(() => r(/^MIDI/.test(document.getElementById('midiDiag').textContent) || document.getElementById('midiDiag').textContent), 300))""", True),
    # the pixel layout
    ("pixel font: the A glyph's pixels, crisp", """(() => { const c = document.createElement('canvas'); c.width = 5; c.height = 9; const x = c.getContext('2d');
        x.fillStyle = '#000'; x.fillRect(0, 0, 5, 9); MV.push2.font.draw(x, 'A', 0, 0, 1, '#fff'); const d = x.getImageData(0, 0, 5, 9).data; const rows = [];
        for (let y = 2; y < 7; y++) { let s = ''; for (let i = 0; i < 5; i++) { const v = d[(y * 5 + i) * 4]; s += v === 255 ? '#' : v === 0 ? '.' : '?'; } rows.push(s); } return rows; })()""",
     [".##..", "#..#.", "####.", "#..#.", "#..#."]),
    ("  ...the screen is drawn without smoothing (few distinct colours), GO in Go's colour", """(() => { MV.push2.render(); const d = MV.push2.canvas.getContext('2d').getImageData(0, 0, 960, 160).data;
        const set = new Set(); for (let i = 0; i < d.length; i += 4) set.add(d[i] << 16 | d[i + 1] << 8 | d[i + 2]);
        const go = MV.colours.rgb('go'); let hit = false; const gd = MV.push2.canvas.getContext('2d').getImageData(0, 0, 120, 22).data;
        for (let i = 0; i < gd.length; i += 4) if (gd[i] === go[0] && gd[i + 1] === go[1] && gd[i + 2] === go[2]) hit = true;
        return [set.size < 80 || set.size, hit]; })()""", [True, True]),
    ("  ...the mirror in the page copies the screen", """(() => { MV.push2.showMirror(true); MV.push2.render(); const m = document.getElementById('pushMirrorCanvas');
        const a = MV.push2.canvas.getContext('2d').getImageData(0, 0, 960, 160).data, b = m.getContext('2d').getImageData(0, 0, 960, 160).data;
        let same = true; for (let i = 0; i < a.length; i += 397) if (a[i] !== b[i]) { same = false; break; }
        const r = [!!m, m.width, m.height, document.getElementById('pushMirror').hidden, same, getComputedStyle(m).imageRendering]; MV.push2.showMirror(false);
        return r.concat(document.getElementById('pushMirror').hidden); })()""", [True, 960, 160, False, True, "pixelated", True]),
    ("clear wipes the buffer", "(MV.mixer.fx.clear(), MV.mixer.fx.probe())", 0),
    # learn: click the zoom dot, wiggle CC 14 on a made-up controller
    ("learn takes the knob", """(MV.midi.toggleLearn('zoom'),
        MV.midi.inject('Test Knobs', [0xb0, 14, 127]),
        [MV.midi.learning, MV.mixer.values.zoom.toFixed(3), MV.midi.describe('zoom')])""",
     [None, "1.400", "Test Knobs: CC 14 (ch 1)"]),
    ("dot shows mapped", "document.querySelector('[data-learn=zoom]').classList.contains('mapped')", True),
    ("knob moves the slider", "(MV.midi.inject('Test Knobs', [0xb0, 14, 0]), MV.mixer.values.zoom.toFixed(3))", "0.700"),
    ("slider element follows", "document.getElementById('p-zoom').value", "0"),
    # pickup: move the slider by hand, the knob must reach it before it takes over
    ("pickup waits", """(MV.mixer.setValue('zoom', 1.0), MV.midi.touched('zoom'),
        MV.midi.inject('Test Knobs', [0xb0, 14, 10]), MV.mixer.values.zoom.toFixed(3))""", "1.000"),
    ("pickup catches on crossing", "(MV.midi.inject('Test Knobs', [0xb0, 14, 100]), MV.mixer.values.zoom.toFixed(3))", "1.100"),
    # Ableton devices are ignored by default
    ("Push is ignored", """(MV.midi.toggleLearn('mix'),
        MV.midi.inject('Ableton Push 2 Live Port', [0xb0, 71, 90]), MV.midi.learning)""", "mix"),
    ("Move is ignored", "(MV.midi.inject('Ableton Move', [0xb0, 71, 90]), MV.midi.learning)", "mix"),
    ("notes do not map to sliders", "(MV.midi.inject('Test Knobs', [0x90, 40, 100]), MV.midi.learning)", "mix"),
    ("cancel learn", "(MV.midi.cancelLearn(), MV.midi.learning)", None),
    # pads on buttons
    ("pad learns a button", """(MV.midi.toggleLearn('clear'),
        MV.midi.inject('Test Pads', [0x99, 36, 100]), MV.midi.describe('clear'))""", "Test Pads: note 36 (ch 10)"),
    ("pad fires the button", "(MV.midi.inject('Test Pads', [0x99, 36, 100]), MV.mixer.fx.probe())", 0),
    ("mappings are saved per controller", "Object.keys(JSON.parse(localStorage.getItem('mv.midi.maps'))).sort().join()", "Test Knobs,Test Pads"),
    ("unmap", "(MV.midi.toggleLearn('zoom'), MV.midi.describe('zoom'))", ""),
    ("bands idle at zero without a song", "MV.audio.bands(0.016)", {"bass": 0, "mid": 0, "high": 0}),
    # feedback over the whole mix can be switched off: the dots show with no trails
    ("master feedback switch", "(document.getElementById('fxMaster').click(), MV.params.opt('fx.master'))", False),
    ("  ...button and tab show it", FRAMES % "[document.getElementById('fxMaster').classList.contains('on'), document.querySelector('#targets .btn').classList.contains('lit')]", [False, False]),
    ("picture still drawn without feedback", FRAMES % "MV.mixer.fx.probe() > 0.001", True),
    ("pad can switch it back on", """(MV.midi.toggleLearn('fx.master'), MV.midi.inject('Test Pads', [0x99, 37, 100]),
        MV.midi.inject('Test Pads', [0x99, 37, 100]), MV.params.opt('fx.master'))""", True),
    # dither: built-in patterns, loaded matrices, brushes and strips
    ("dither has nine built-in patterns", "MV.dither.list().filter(p => !p.user).length", 9),
    ("bayer 4x4 uses every threshold once", "new Set(MV.dither.get('bayer4').data).size", 16),
    ("a dither card on the mix (objects start with no effects)", "[document.querySelectorAll('#groups .patrow select').length, !!document.getElementById('p-dither.cell'), MV.effects.targets]", [1, True, ["mix"]]),
    ("dither at two levels leaves only black and white", FRAMES % """(() => { MV.params.setOpt('dither.on', true); MV.mixer.tick();
        const px = MV.mixer.fx.pixels(); let mid = 0, white = 0;
        for (let i = 0; i < px.length; i += 4) { if (px[i] !== 0 && px[i] !== 255) mid++; if (px[i] === 255) white++; }
        return [mid, white > 100]; })()""", [0, True]),
    ("  ...in cells of the chosen pixel size", """(() => { MV.mixer.setValue('dither.cell', 8); MV.mixer.tick();
        const px = MV.mixer.fx.pixels(); let uneven = 0;
        for (let y = 0; y < 720; y += 8) for (let x = 0; x < 1280; x += 8) {
          const a = px[(y * 1280 + x) * 4], b = px[((y + 7) * 1280 + x + 7) * 4]; if (a !== b) uneven++; }
        return uneven; })()""", 0),
    ("dither switch lights the button and the tab", FRAMES % "[document.querySelector('#groups .group .fxcard:nth-child(2) .btn').classList.contains('on'), document.querySelector('#targets .btn').classList.contains('lit')]", [True, True]),
    ("amount at zero shows the plain picture", """(() => { MV.mixer.setValue('dither.amount', 0); MV.mixer.tick();
        const px = MV.mixer.fx.pixels(); let mid = 0;
        for (let i = 0; i < px.length; i += 4) if (px[i] !== 0 && px[i] !== 255) mid++;
        MV.mixer.setValue('dither.amount', 1); return mid > 0; })()""", True),
    ("a greyscale image loads as a threshold matrix", """(() => { const v = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5], px = [];
        for (const g of v) px.push(g, g, g, 255);
        const p = MV.dither.addPixels('test matrix', 4, 4, px);
        return [p.kind, p.tiles, new Set(p.data).size, p.data[0] < p.data[1]]; })()""", ["matrix", 1, 16, True]),
    ("a black-and-white tile loads as a brush", """(() => { const px = [];
        for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) { const g = x >= 2 && x < 6 && y >= 2 && y < 6 ? 255 : 0; px.push(g, g, g, 255); }
        const p = MV.dither.addPixels('test brush', 8, 8, px), d = p.data;
        let inner = 0, outer = 0; for (let i = 0; i < 64; i++) { const x = i % 8, y = i >> 3;
          if (x >= 2 && x < 6 && y >= 2 && y < 6) inner = Math.max(inner, d[i]); else outer = outer ? Math.min(outer, d[i]) : d[i]; }
        return [p.kind, inner < outer, d[3 * 8 + 3] < d[2 * 8 + 2], d[0] > d[1 * 8 + 1]]; })()""", ["brush", True, True, True]),
    ("  ...and shows its shape at its own coverage", FRAMES % """(() => { const p = MV.dither.get('test brush'); let lit = 0;
        for (const t of p.data) if (t / 255 <= 0.25) lit++; return lit; })()""", 16),
    ("a wide black-and-white image loads as a strip", """(() => { const px = [];
        for (let y = 0; y < 4; y++) for (let x = 0; x < 16; x++) { const tile = x >> 2, g = ((x & 3) + (y & 3) * 4) < tile * 5 ? 255 : 0; px.push(g, g, g, 255); }
        const p = MV.dither.addPixels('test strip', 16, 4, px);
        return [p.kind, p.tiles, p.w, p.h, p.data.length]; })()""", ["strip", 4, 4, 4, 64]),
    ("loaded patterns appear in the menus and can be picked", """(() => { MV.mixer.fillPatterns();
        const pick = document.querySelector('#groups .patrow select'); pick.value = 'test strip'; pick.dispatchEvent(new Event('change'));
        return [pick.querySelectorAll('optgroup').length, MV.params.opt('dither.pat'), document.querySelector('#groups .pathint').textContent]; })()""",
     [2, "test strip", "4-step strip, 4×4 tiles"]),
    ("a strip dithers to black and white too", FRAMES % """(() => { const px = MV.mixer.fx.pixels(); let mid = 0;
        for (let i = 0; i < px.length; i += 4) if (px[i] !== 0 && px[i] !== 255) mid++; return mid; })()""", 0),
    ("loaded patterns are kept for next time", "JSON.parse(localStorage.getItem('mv.patterns.v1')).map(p => p.name).sort().join()", "test brush,test matrix,test strip"),
    ("dither lanes can be automated", "Array.from(document.querySelectorAll('#arrange select option')).filter(o => /Dither/.test(o.textContent)).length", 7),
    ("dither off again", FRAMES % """(MV.params.setOpt('dither.on', false), MV.params.setOpt('dither.pat', 'bayer4'), MV.mixer.fillPatterns(), MV.mixer.setValue('dither.cell', 4),
        MV.dither.remove('test matrix'), MV.dither.remove('test brush'), MV.dither.remove('test strip'), MV.mixer.fillPatterns(),
        [MV.params.opt('dither.on'), MV.dither.list().length])""", [False, 9]),
    # effect chains: order, adding, the same effect twice, removing, Delete resets, saving
    ("the mix's default chain is Feedback, Dither, with the old ids", """MV.effects.targets.map(t => { const c = MV.effects.chain(t);
        return [c.map(x => x.type).join(), c[0].ids.on, c[0].ids.param('zoom'), c[1].ids.on, c[1].ids.param('cell'), c[1].ids.pat]; })""",
     [["feedback,dither", "fx.master", "zoom", "dither.on", "dither.cell", "dither.pat"]]),
    ("add an effect from the menu: a card at the end of the chain, on and selected", """(() => {
        window.cards = (n) => Array.from(document.querySelectorAll('#groups .group')[n].querySelectorAll(':scope > .fxcard')).map(c => c.querySelector('.fxhead b').textContent);
        window.card = (uid, n) => document.querySelectorAll('#groups .group')[n || 0].querySelector(':scope > .fxcard[data-uid="' + uid + '"]');
        const m = document.querySelector('#groups .group .addfx select'); m.value = 'kaleido'; m.dispatchEvent(new Event('change'));
        return [cards(0), MV.params.opt('kaleido1.on'), !!document.getElementById('p-kaleido1.segments'), MV.mixer.selectedCard, card('kaleido1').classList.contains('selected')]; })()""",
     [["Feedback", "Dither", "Kaleidoscope", "Output"], True, True, {"target": "mix", "uid": "kaleido1"}, True]),
    ("  ...and the picture goes through it after Feedback", FRAMES % "MV.mixer.fx.ran('mix')", ["mix:feedback1", "mix:kaleido1"]),
    ("move it before Feedback with ↑", """(() => { for (let i = 0; i < 2; i++) card('kaleido1').querySelector('.fxhead .mv').click(); MV.mixer.tick();
        return [cards(0), MV.params.opt('fx.chain.mix').map(e => e.uid), MV.mixer.fx.ran('mix')]; })()""",
     [["Kaleidoscope", "Feedback", "Dither", "Output"], ["kaleido1", "feedback1", "dither1"], ["mix:kaleido1", "mix:feedback1"]]),
    ("the same effect twice: two sets of ids with their own values", """(() => { const k = MV.effects.add('mix', 'kaleido'); MV.mixer.setValue('kaleido2.segments', 12);
        return [k.uid, MV.mixer.values['kaleido1.segments'], MV.mixer.values['kaleido2.segments'], MV.arr.label('kaleido2.segments'), MV.arr.label('o3.kaleido1.segments'),
          cards(0)]; })()""",
     ["kaleido2", 6, 12, "Mix Kaleidoscope 2 Segments", "Object 3 Kaleidoscope Segments", ["Kaleidoscope", "Feedback", "Dither", "Kaleidoscope 2", "Output"]]),
    ("Delete on a selected card resets its sliders, keeps it on and in the chain", """(() => { MV.mixer.setValue('kaleido1.segments', 9); MV.mixer.setValue('kaleido1.zoom', 2);
        MV.mixer.selectCard(null); card('kaleido1').querySelector('.fxhead b').click(); const sel = MV.mixer.selectedCard.uid;
        window.dispatchEvent(new KeyboardEvent('keydown', {key: 'Delete'}));
        return [sel, MV.mixer.values['kaleido1.segments'], MV.mixer.values['kaleido1.zoom'], MV.params.opt('kaleido1.on'), MV.effects.chain('mix').length,
          MV.mixer.values['kaleido2.segments']]; })()""", ["kaleido1", 6, 1, True, 4, 12]),
    ("  ...Escape lets the card go", "(window.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape'})), [MV.mixer.selectedCard, document.querySelectorAll('.fxcard.selected').length])", [None, 0]),
    ("removing one keeps the other", """(() => { Array.from(card('kaleido1').querySelectorAll('.fxhead .mv')).find(b => b.textContent === '×').click();
        return [MV.effects.chain('mix').map(x => x.uid), !!MV.params.specs['kaleido1.segments'], !!document.getElementById('p-kaleido1.segments'), MV.mixer.values['kaleido2.segments'],
          MV.params.target('kaleido1.on')]; })()""", [["feedback1", "dither1", "kaleido2"], False, False, 12, None]),
    ("a lane for a removed effect waits, hidden, and comes back with it", """(() => { MV.arr.load({blocks: [], lanes: {'kaleido1.zoom': [[0, 2]], 'kaleido2.segments': [[0, 10]]}});
        const before = [Object.keys(MV.arr.data.lanes).length, Array.from(document.querySelectorAll('.arow.lane .aname')).map(e => e.textContent)];
        MV.effects.add('mix', 'kaleido');
        const after = Array.from(document.querySelectorAll('.arow.lane .aname')).map(e => e.textContent).sort();
        MV.arr.load({blocks: [], lanes: {}}); return before.concat([after]); })()""",
     [2, ["Mix Kaleidoscope 2 Segments"], ["Mix Kaleidoscope 2 Segments", "Mix Kaleidoscope Zoom"]]),
    ("the chain is saved and comes back", WAIT % """(JSON.parse(localStorage.getItem('mv.mixer.v1')).opts['fx.chain.mix'] || []).map(e => e.uid).join() === 'feedback1,dither1,kaleido2,kaleido1'""", True),
    ("  ...restoring it from the saved list", """(() => { const saved = JSON.parse(JSON.stringify(MV.params.opt('fx.chain.mix'))); MV.effects.load('mix', []); const empty = cards(0);
        MV.effects.load('mix', saved); return [empty, cards(0), MV.effects.chain('mix').map(x => x.uid), MV.params.opt('fx.master', true)]; })()""",
     [["Output"], ["Feedback", "Dither", "Kaleidoscope 2", "Kaleidoscope", "Output"], ["feedback1", "dither1", "kaleido2", "kaleido1"], True]),
    ("  ...tidy", "(MV.effects.remove('mix', 'kaleido1'), MV.effects.remove('mix', 'kaleido2'), cards(0))", ["Feedback", "Dither", "Output"]),

    ("an audio band can push any effect's setting", """(() => { const opts = Array.from(document.querySelectorAll('#bassTarget option')).map(o => o.value);
        return [opts.includes('zoom'), opts.includes('wave.amount'), opts.includes('kaleido.segments'), document.getElementById('bassTarget').value]; })()""", [True, True, True, "zoom"]),
    # every effect type, run on the mix: no WebGL errors, and the picture changes
    ("every effect runs in a chain without WebGL errors", FRAMES % """(() => { const out = {};
        for (const type of MV.effects.MENU) { MV.effects.add('mix', type); MV.mixer.tick(); MV.mixer.tick(); out[type] = MV.mixer.fx.error();
          MV.effects.remove('mix', MV.effects.chain('mix').slice(-1)[0].uid); }
        return out; })()""", {t: 0 for t in ["transform", "feedback", "kaleido", "mirror", "tile", "wave", "split", "blur", "glow", "edge", "colour", "key", "dither", "vhs", "strobe"]}),
    ("every effect changes the picture", """(() => { const fx = MV.mixer.fx, T = MV.effects.TYPES;
        const chs = MV.clips.state().map(s => Object.assign({}, s, {chain: []}));
        const run = (chain) => { fx.frame({channels: chs, chain, order: [0, 1, 2, 3]}, 1, 3.3, 1 / 60); return fx.pixels(); };
        const base = run([]); let lit = 0; for (let i = 0; i < base.length; i += 4) if (base[i] + base[i + 1] + base[i + 2] > 60) lit++;
        const tweak = {transform: {scale: 0.5}, glow: {threshold: 0.1, amount: 3}, vhs: {noise: 1, scan: 1}, key: {invert: 1}, colour: {invert: 1}, blur: {radius: 20}};
        const out = {base: lit > 500};
        for (const type of Object.keys(T)) { if (type === 'feedback') continue;
          const p = {}; for (const s of T[type].params) p[s.id] = s.def; Object.assign(p, tweak[type] || {});
          const px = run([{key: 'test:' + type, type, on: true, p}]); let diff = 0;
          for (let i = 0; i < px.length; i += 4) if (Math.abs(px[i] - base[i]) + Math.abs(px[i + 1] - base[i + 1]) + Math.abs(px[i + 2] - base[i + 2]) > 30) diff++;
          out[type] = [fx.error(), diff > 200]; fx.forget('test:' + type); }
        return out; })()""",
     dict({"base": True}, **{t: [0, True] for t in ["dither", "transform", "kaleido", "mirror", "split", "wave", "glow", "blur", "edge", "tile", "strobe", "vhs", "key", "colour"]})),
    # monitor: a smooth knob, a relative encoder, two controls fighting over one CC
    ("monitor opens", "(MV.midiDebug.reset(), MV.midiDebug.toggle(true), !document.getElementById('mididebug').hidden)", True),
    ("smooth knob is called smooth", """(() => { for (let v = 0; v <= 127; v += 2) MV.midi.inject('Mon', [0xb0, 20, v]);
        const t = MV.midiDebug.summary().find(t => t.name === 'Mon CC 20 ch 1');
        return [t.jumps, t.maxStep, /^Smooth/.test(t.verdicts[0])]; })()""", [0, 2, True]),
    ("relative knob is spotted", """(() => { for (let i = 0; i < 20; i++) MV.midi.inject('Mon', [0xb0, 21, i % 5 ? 1 : 127]);
        return /^Relative knob/.test(MV.midiDebug.summary().find(t => t.name === 'Mon CC 21 ch 1').verdicts[0]); })()""", True),
    ("two controls on one CC are spotted", """(() => { for (let i = 0; i < 20; i++) MV.midi.inject('Mon', [0xb0, 22, i % 2 ? 100 - i : 20 + i]);
        const t = MV.midiDebug.summary().find(t => t.name === 'Mon CC 22 ch 1');
        return [t.jumps > 10, t.flips > 5, /flips back and forth/.test(t.verdicts[0])]; })()""", [True, True, True]),
    ("a single skip is a jump, not a fight", """(() => { for (const v of [10, 11, 12, 60, 61, 62]) MV.midi.inject('Mon', [0xb0, 23, v]);
        const t = MV.midiDebug.summary().find(t => t.name === 'Mon CC 23 ch 1');
        return [t.jumps, t.flips, t.maxStep]; })()""", [1, 0, 48]),
    ("pickup hold is explained", """(() => { MV.mixer.setValue('decay', 1); MV.midi.toggleLearn('decay');
        MV.midi.inject('Mon', [0xb0, 24, 127]); MV.mixer.setValue('decay', 1); MV.midi.touched('decay');
        MV.mixer.setValue('decay', 0.9); MV.midi.touched('decay');
        for (let v = 126; v > 116; v--) MV.midi.inject('Mon', [0xb0, 24, v]);
        const t = MV.midiDebug.summary().find(t => t.name === 'Mon CC 24 ch 1');
        return [MV.mixer.values.decay.toFixed(2), t.verdicts.some(v => /pickup/.test(v))]; })()""", ["0.90", True]),
    ("other message kinds are logged", """(MV.midi.inject('Mon', [0xe0, 0, 64]), MV.midi.inject('Mon', [0xf8]), MV.midi.inject('Mon', [0xc0, 5]),
        MV.midiDebug.summary().some(t => t.name === 'Mon pitch bend ch 1'))""", True),
    ("monitor rows and log are drawn", FRAMES % """[document.querySelectorAll('.mdrow').length,
        document.querySelectorAll('.mdlog div').length > 100, document.querySelectorAll('.mdlog .jump').length > 10]""", [7, True, True]),
    ("report is text", "(r => [r.includes('CONTROLS'), r.includes('Mon: CC 24 (ch 1) -> decay'), r.includes('JUMP')])(MV.midiDebug.report())", [True, True, True]),
    ("monitor closes", "(MV.midiDebug.toggle(false), document.getElementById('mididebug').hidden)", True),
    ("Delete on a focused slider puts it back to its default", """(() => { const id = Object.keys(MV.params.specs).find(k => /zoom$/.test(k) && MV.params.specs[k].max === 1.4 && MV.params.rowParts(k)); const r = MV.params.rowParts(id); if (!r) return 'no row';
      MV.params.set(id, 1.2); r.range.focus();
      r.range.dispatchEvent(new KeyboardEvent('keydown', {key: 'Delete', bubbles: true, cancelable: true}));
      return Math.abs(MV.params.values[id] - MV.params.specs[id].def) < 1e-9; })()""", True),
    ("typing a number on a focused slider opens a box; Return sets it", """(() => { const id = Object.keys(MV.params.specs).find(k => /zoom$/.test(k) && MV.params.specs[k].max === 1.4 && MV.params.rowParts(k)); const r = MV.params.rowParts(id); r.range.focus();
      r.range.dispatchEvent(new KeyboardEvent('keydown', {key: '1', bubbles: true, cancelable: true}));
      const box = r.row.querySelector('.valedit'); if (!box) return 'no box';
      box.value = '1.25'; box.dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter', bubbles: true, cancelable: true}));
      return [MV.params.values[id], !!r.row.querySelector('.valedit'), r.out.hidden]; })()""", [1.25, False, False]),
    ("a typed value is in the units shown (50 on a % slider is 0.5); Esc leaves it", """(() => { const id = Object.keys(MV.params.specs).find(k => /%$/.test(MV.params.specs[k].fmt(1)) && MV.params.specs[k].max === 1 && MV.params.rowParts(k));
      if (!id) return 'no % slider'; const r = MV.params.rowParts(id); r.out.click();
      const box = r.row.querySelector('.valedit'); box.value = '50'; box.dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter', bubbles: true}));
      const a = MV.params.values[id]; r.out.click(); const b2 = r.row.querySelector('.valedit'); b2.value = '90';
      b2.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true}));
      return [Math.round(a * 100) / 100, Math.round(MV.params.values[id] * 100) / 100]; })()""", [0.5, 0.5]),
]

# Layers (layers.js): the stack order and each object's 3D switch. Red is o1, blue o2.
# lrows() is the Layers list's object ids, top (front) first; lrow(id) a row's element.
LAYER_CHECKS = [
    ("the Layers list: the objects showing, front on top, each with its controls", FRAMES % """(() => { hideAll(); MV.mixer.tick(); for (const id of ['o1', 'o2']) MV.clips.resetTransform(id);
        MV.params.setOpt('o1.blend', 0); MV.params.setOpt('o2.blend', 0); MV.clips.show('o1'); MV.clips.show('o2'); MV.clips.selectObject('o2'); MV.mixer.tick();
        window.lrows = () => Array.from(document.querySelectorAll('#layers .lrow')).map(r => r.dataset.obj);
        window.lrow = (id) => document.querySelector('#layers .lrow[data-obj="' + id + '"]');
        const r = lrow('o2');
        return [lrows(), MV.layers.order(), !!r.querySelector('select.lblend'), !!r.querySelector('input.lop[data-map="o2.opacity"]'), !!r.querySelector('.learn[data-learn="o2.opacity"]'),
          r.querySelector('.l3d').classList.contains('on'), r.querySelector('.leye').classList.contains('on'), r.querySelector('.lname').textContent, r.classList.contains('picked'),
          Array.from(document.querySelectorAll('#layers .panehead .btn')).map(b => b.textContent)]; })()""",
     [["o2", "o1"], ["o1", "o2"], True, True, True, False, True, "2 · blue.mp4", True, ["All 2D", "All 3D", "Group"]]),
    ("2D layers: the front one covers the back one whatever their depth", FRAMES % """(() => { MV.mixer.setValue('o2.z', -5); MV.mixer.setValue('o1.z', 2); MV.mixer.tick();
        return [rgb(), rgbAt(3, 3), MV.mixer.fx.drawn()]; })()""", [[0, 0, 255], [0, 0, 255], ["o1", "o2"]]),
    ("▲ on red's row brings it forward: red covers blue", FRAMES % """(lrow('o1').querySelector('.lmv').click(), MV.mixer.tick(), [lrows(), MV.layers.order(), rgb(), MV.mixer.fx.drawn(),
        lrow('o1').querySelectorAll('.lmv')[0].disabled])""", [["o1", "o2"], ["o2", "o1"], [255, 0, 0], ["o2", "o1"], True]),
    ("dragging blue's grip above red restacks it", FRAMES % """(() => { const g = lrow('o2').querySelector('.lgrip'); const top = lrow('o1').getBoundingClientRect();
        const ev = (t, y) => g.dispatchEvent(new PointerEvent(t, {clientX: top.left + 5, clientY: y, pointerId: 7, bubbles: true}));
        ev('pointerdown', top.bottom + 8); ev('pointermove', top.top + 4); const mark = lrow('o1').classList.contains('dropabove'); ev('pointerup', top.top + 4); MV.mixer.tick();
        return [mark, lrows(), MV.layers.order(), rgb()]; })()""", [True, ["o2", "o1"], ["o1", "o2"], [0, 0, 255]]),
    ("the blend menu in the list changes the picture: add, multiply", FRAMES % """(() => { const b = lrow('o2').querySelector('select.lblend'); b.value = 1; b.dispatchEvent(new Event('change')); MV.mixer.tick();
        const a = [MV.params.opt('o2.blend'), rgb(), document.getElementById('blend-o2').value];
        b.value = 3; b.dispatchEvent(new Event('change')); MV.mixer.tick(); a.push(rgb()); MV.params.setOpt('o2.blend', 0); MV.mixer.tick(); return a.concat([b.value]); })()""",
     [1, [255, 0, 255], "1", [0, 0, 0], "0"]),
    ("the list's opacity slider is the object's opacity", FRAMES % """(() => { const o = lrow('o2').querySelector('input.lop'); o.value = 0.5; o.dispatchEvent(new Event('input')); MV.mixer.tick();
        const c = rgb(); const r = [Math.round(MV.mixer.values['o2.opacity'] * 100), c[0] > 100 && c[0] < 160 && c[2] > 100 && c[2] < 160];
        MV.params.reset('o2.opacity'); MV.mixer.tick(); return r.concat(o.value); })()""", [50, True, "1"]),
    ("picking: the topmost 2D layer under the pointer wins, whatever the depth", """(() => { MV.mixer.setValue('o2.scale', 0.5); MV.mixer.setValue('o2.z', -5); MV.mixer.setValue('o1.z', 2); MV.mixer.tick();
        const a = [MV.scene.pick(0, 0), MV.scene.pick(0.8, 0.8)]; MV.layers.toFront('o1'); MV.mixer.tick(); a.push(MV.scene.pick(0, 0));
        MV.layers.toFront('o2'); return a; })()""", ["o2", "o1", "o1"]),
    ("  ...a click on it selects it, and so does a click on its row", """(() => { MV.mixer.tick(); const c = MV.scene.screenOf('o2'); MV.clips.selectObject(null); sev('pointerdown', c.x, c.y); sev('pointerup', c.x, c.y);
        const a = MV.clips.selectedObject; lrow('o1').querySelector('.lname').click(); const b = MV.clips.selectedObject; MV.clips.selectObject('o2'); return [a, b]; })()""", ["o2", "o1"]),
    ("a 2D layer: drag moves X / Y only, Alt-drag turns it (Rotate Z), the wheel leaves its depth, Shift-wheel scales it, Shift+arrows never touch Z", FRAMES % """(() => {
        MV.mixer.tick(); const v = MV.mixer.values; const c = MV.scene.screenOf('o2'); const z0 = v['o2.z'];
        sev('pointerdown', c.x, c.y); sev('pointermove', c.x + 20, c.y); sev('pointermove', c.x + 40, c.y - 20); sev('pointerup', c.x + 40, c.y - 20);
        const n = MV.scene.screenOf('o2'); const moved = [Math.abs(n.x - c.x - 40) < 1.5, Math.abs(n.y - c.y + 20) < 1.5, v['o2.z'] === z0];
        sev('pointerdown', n.x + 50, n.y, {altKey: true}); sev('pointermove', n.x, n.y - 50, {altKey: true}); sev('pointerup', n.x, n.y - 50, {altKey: true});
        const rz = Math.round(v['o2.rz']); const s0 = v['o2.scale'];
        sev('wheel', n.x, n.y, {deltaY: 100}); const afterWheel = [v['o2.z'] === z0, v['o2.scale'] === s0];
        sev('wheel', n.x, n.y, {deltaY: -100, shiftKey: true}); const grew = v['o2.scale'] > s0;
        document.activeElement.blur(); const y0 = v['o2.y']; key('ArrowUp', {shiftKey: true});
        return moved.concat([rz, afterWheel, grew, v['o2.z'] === z0, Math.round((v['o2.y'] - y0) * 100) / 100, [v['o2.rx'], v['o2.ry']]]); })()""",
     [True, True, True, 90, [True, True], True, True, 0.5, [0, 0]]),
    ("  ...its outline and handles are the flat quad", FRAMES % """(() => { for (const k of ['rz', 'x', 'y', 'scale']) MV.params.reset('o2.' + k); MV.mixer.setValue('o2.scale', 0.5); MV.mixer.tick();
        const p = MV.scene.corners('o2'); const r = document.getElementById('out').getBoundingClientRect(); const k = r.width / 1280;
        return p.map(q => [Math.round(q[0] / k), Math.round(q[1] / k)]); })()""", [[320, 180], [960, 180], [960, 540], [320, 540]]),
    ("a 2D layer ignores the camera: orbiting leaves the picture as it was", FRAMES % """(() => { MV.mixer.setValue('o1.z', 0); MV.mixer.setValue('o2.z', 0); MV.mixer.setValue('o2.x', 0.4);
        MV.mixer.setValue('o2.rz', 15); MV.mixer.tick(); const a = MV.mixer.fx.pixels();
        MV.mixer.setValue('cam.yaw', 35); MV.mixer.setValue('cam.x', 1.2); MV.mixer.setValue('cam.fov', 70); MV.mixer.tick(); const b = MV.mixer.fx.pixels();
        let d = 0; for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) d++; MV.scene.resetCamera(); MV.mixer.tick(); return d; })()""", 0),
    ("switching 3D on with the default camera does not move anything (pixels)", FRAMES % """(() => { MV.mixer.setValue('o1.scale', 0.6); MV.mixer.setValue('o1.x', -0.5); MV.mixer.setValue('o1.rz', -20);
        MV.params.setOpt('o2.blend', 1); MV.mixer.setValue('o2.frame.on', 1); MV.mixer.tick(); const a = MV.mixer.fx.pixels();
        lrow('o2').querySelector('.l3d').click(); MV.layers.set3d('o1', true); MV.mixer.tick(); const b = MV.mixer.fx.pixels();
        let d = 0; for (let i = 0; i < a.length; i += 4) if (Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]) > 6) d++;
        return [MV.layers.is3d('o1'), MV.layers.is3d('o2'), lrow('o2').querySelector('.l3d').classList.contains('on'), d]; })()""", [True, True, True, 0]),
    ("  ...and orbiting then moves the 3D layers", FRAMES % """(() => { MV.mixer.tick(); const a = MV.mixer.fx.probe(); MV.mixer.setValue('cam.yaw', 40); MV.mixer.tick(); const b = MV.mixer.fx.probe();
        MV.scene.resetCamera(); MV.params.setOpt('o2.blend', 0); MV.mixer.setValue('o2.frame.on', 0); return Math.abs(a - b) > 0.005; })()""", True),
    ("mixed stack: 3D layers next to each other sort by depth; a 2D layer sits at its place", FRAMES % """(() => { for (const id of ['o1', 'o2']) MV.clips.resetTransform(id);
        MV.mixer.setValue('o1.z', 0.5); MV.mixer.tick(); const both3d = [MV.layers.order(), MV.mixer.fx.drawn(), rgb(), MV.scene.pick(0, 0)];
        MV.layers.set3d('o2', false); MV.mixer.tick(); const top2d = [MV.mixer.fx.drawn(), rgb(), MV.scene.pick(0, 0)];
        MV.layers.toBack('o2'); MV.mixer.tick(); const under = [MV.mixer.fx.drawn(), rgb(), MV.scene.pick(0, 0)];
        return [both3d, top2d, under]; })()""",
     [[["o1", "o2"], ["o2", "o1"], [255, 0, 0], "o1"], [["o1", "o2"], [0, 0, 255], "o2"], [["o2", "o1"], [255, 0, 0], "o1"]]),
    ("the Object tab: Blend and Opacity on top, the 3D switch on Transform, Z / Rotate X / Y greyed for a 2D layer", FRAMES % """(() => { MV.layers.toFront('o2'); MV.clips.selectObject('o2'); MV.mixer.openCard('o2', 'transform'); MV.mixer.tick();
        const g = document.querySelector('#groups .group[data-target=o2]'); const top = g.firstElementChild; const xf = g.querySelector('.fxcard[data-uid=transform]');
        const a = [top.classList.contains('otop'), !!top.querySelector('#blend-o2'), !!top.querySelector('[id="p-o2.opacity"]'), !!xf.querySelector('[id="p-o2.opacity"]'),
          !!g.querySelector('.fxcard[data-uid=look] select'), xf.classList.contains('flat'), getComputedStyle(xf.querySelector('.d3row .hint')).display !== 'none',
          getComputedStyle(P_row('o2.z')).pointerEvents, getComputedStyle(P_row('o2.x')).pointerEvents];
        xf.querySelector('.d3row .btn').click(); MV.mixer.tick();
        return a.concat([MV.layers.is3d('o2'), xf.classList.contains('flat'), getComputedStyle(P_row('o2.z')).pointerEvents]); })()""",
     [True, True, True, False, False, True, True, "none", "auto", True, False, "auto"]),
    ("  ...the Camera card says it moves 3D layers only", "/3D layers only/.test(document.querySelector('[data-target=cam] .camnote').textContent)", True),
    ("All 2D / All 3D, and the palette's layer actions on the selected object", """(() => { const b = Array.from(document.querySelectorAll('#layers .panehead .btn'));
        b[1].click(); const all3 = [MV.layers.is3d('o1'), MV.layers.is3d('o2')]; b[0].click(); const all2 = [MV.layers.is3d('o1'), MV.layers.is3d('o2')];
        MV.clips.selectObject('o2'); P_fire('layer.back'); const back = MV.layers.order(); P_fire('layer.front'); const front = MV.layers.order();
        P_fire('layer.backward'); const bw = MV.layers.order(); P_fire('layer.forward'); const fw = MV.layers.order(); P_fire('layer.3d'); const on = MV.layers.is3d('o2'); P_fire('o2.3d');
        return [all3, all2, back, front, bw, fw, on, MV.layers.is3d('o2')]; })()""",
     [[True, True], [False, False], ["o2", "o1"], ["o1", "o2"], ["o2", "o1"], ["o1", "o2"], True, False]),
    ("a newly shown object goes on top, even after restacking", FRAMES % """(() => { MV.layers.toFront('o1'); MV.clips.hide('o2'); MV.clips.selectObject('o1'); MV.mixer.tick();
        const list = lrows(); MV.clips.show('o2'); MV.mixer.tick(); return [list, MV.layers.order(), lrows(), rgb()]; })()""",
     [["o1"], ["o1", "o2"], ["o2", "o1"], [0, 0, 255]]),
    ("migration: a saved object moved in depth or turned becomes 3D, else 2D (its old default depth back to 0)", """(() => { const P = MV.params;
        const mig = (z, ry) => { P.dropOpt('o2.3d'); P.apply('o2.z', z); P.apply('o2.ry', ry); MV.layers.changed({added: 'o2'}); return [P.opt('o2.3d'), Math.round(MV.mixer.values['o2.z'] * 100) / 100]; };
        const r = [mig(0.04, 0), mig(0.02, 0), mig(-1, 0), mig(0, 30), mig(0.07, 0)];
        P.setOpt('o2.3d', 0); MV.clips.resetTransform('o2'); return r; })()""",
     [[0, 0], [0, 0], [1, -1], [1, 0], [1, 0.07]]),
    ("  ...and a save without a stack order starts from depth, nearest on top", """(() => { const P = MV.params; const keep = MV.layers.order();
        P.dropOpt('scene.order'); P.apply('o1.z', 1); P.apply('o2.z', -1); const a = MV.layers.order();
        P.dropOpt('scene.order'); P.apply('o1.z', -1); P.apply('o2.z', 1); const b = MV.layers.order();
        P.setOpt('scene.order', keep); MV.clips.resetTransform('o1'); MV.clips.resetTransform('o2'); return [a, b, MV.layers.order()]; })()""",
     [["o2", "o1"], ["o1", "o2"], ["o1", "o2"]]),
    ("a frame is part of the object: twice as far, its border is half as thick on screen; turned, it stays on the edge", FRAMES % """(() => {
        MV.clips.hide('o2'); MV.clips.resetTransform('o1'); MV.layers.set3d('o1', true); MV.mixer.setValue('o1.scale', 0.5);
        ['frame.on', 'frame.style', 'frame.width', 'frame.px'].forEach((k, i) => MV.mixer.setValue('o1.' + k, [1, 0, 4, 4][i])); MV.mixer.tick();
        // Along the middle row from the left: black, then the frame, then red.
        const scan = () => { const px = MV.mixer.fx.pixels(); const row = 360 * 1280 * 4; let x = 0; const at = (x) => px.subarray(row + x * 4, row + x * 4 + 3);
          const black = (c) => c[0] + c[1] + c[2] < 30, red = (c) => c[0] > 200 && c[1] < 40 && c[2] < 40;
          while (x < 640 && black(at(x))) x++; const x0 = x; while (x < 640 && !red(at(x)) && !black(at(x))) x++; return [x - x0, red(at(x))]; };
        const near = scan(); MV.mixer.setValue('o1.z', -MV.space.DIST); MV.mixer.tick(); const far = scan();
        MV.mixer.setValue('o1.z', 0); MV.mixer.setValue('o1.ry', 40); MV.mixer.tick(); const turned = scan();
        ['frame.on', 'frame.style', 'frame.width', 'frame.px'].forEach(k => MV.params.reset('o1.' + k)); MV.clips.resetTransform('o1'); MV.layers.set3d('o1', false); MV.clips.show('o2'); MV.mixer.tick();
        return [near, Math.abs(far[0] * 2 - near[0]) <= 2, far[1], turned[0] > 0, turned[1]]; })()""", [[8, True], True, True, True, True]),
    ("the 3D switch is a learnable button, lit when on, and an arrangement lane", """(() => { const t = MV.params.target('o2.3d');
        return [t && t.type, MV.arr.label('o2.3d'), !!document.querySelector('.learn[data-learn="o2.3d"]'),
          Array.from(document.querySelectorAll('#arrange select option')).some(o => o.textContent === 'Object 2 3D')]; })()""",
     ["button", "Object 2 3D", True, True]),
]

# The output format (format.js) and Fit arrangement to screen (scene.js), with red (o1) and blue (o2) on pads 1 and 2.
FORMAT_HELPERS = """
window.fmtSnap = () => JSON.stringify(Object.keys(MV.mixer.values).filter(k => /^(o1|o2|cam)\\./.test(k)).sort().map(k => [k, MV.mixer.values[k]]));
window.fmtBox = (id) => { const c = MV.scene.corners(id); const r = document.getElementById('out').getBoundingClientRect(); if (!c) return null;
  const xs = c.map(p => p[0]), ys = c.map(p => p[1]);
  return { cx: (Math.min(...xs) + Math.max(...xs)) / 2 / r.width, cy: (Math.min(...ys) + Math.max(...ys)) / 2 / r.height, h: (Math.max(...ys) - Math.min(...ys)) / r.height }; };
window.fmtR = (x) => Math.round(x * 1000) / 1000;
window.fmtDims = (blob) => new Promise(r => { const v = document.createElement('video'); v.muted = true; let done = false;
  const fin = (x) => { if (!done) { done = true; r(x); } };
  v.onloadedmetadata = () => fin([v.videoWidth, v.videoHeight]); v.onerror = () => fin('could not read the video'); setTimeout(() => fin('timeout'), 8000);
  v.src = URL.createObjectURL(blob); });
"""
FORMAT_CHECKS = [
    ("output format: the Output card has the presets, the size menu and Fit", """(eval(%s), hideAll(), MV.mixer.select('mix'), MV.mixer.openCard('mix', 'output'),
        [Array.from(document.querySelectorAll('.format .seg .btn')).map(b => b.textContent), Array.from(document.querySelectorAll('.format select option')).map(o => o.textContent),
         !!document.getElementById('fitBtn'), MV.format.aspect, MV.format.res, document.getElementById('out').width, document.getElementById('out').height])""" % json.dumps(FORMAT_HELPERS),
     [["16:9", "9:16", "1:1", "4:5", "4:3", "21:9"], ["720", "1080", "4K"], True, "16:9", 720, 1280, 720]),
    ("  ...each preset sets the canvas (and the renderer) to its size, saved", FRAMES % """(() => { const c = document.getElementById('out'); const out = {};
        for (const a of MV.format.ASPECTS) { document.querySelector('.format .seg .btn[data-aspect="' + a + '"]').click(); MV.mixer.tick();
          out[a] = [c.width, c.height, MV.mixer.fx.width === c.width && MV.mixer.fx.height === c.height]; }
        MV.format.set('9:16', 1080); out['9:16 1080'] = [c.width, c.height]; MV.format.set('16:9', 2160); MV.mixer.tick(); out['16:9 4K'] = [c.width, c.height];
        MV.format.set('21:9', 2160); out['21:9 4K'] = [c.width, c.height]; out.saved = [MV.params.opt('out.aspect'), MV.params.opt('out.res')];
        MV.format.set('16:9', 720); MV.mixer.tick(); return [out, MV.mixer.fx.error()]; })()""",
     [{"16:9": [1280, 720, True], "9:16": [720, 1280, True], "1:1": [720, 720, True], "4:5": [720, 900, True], "4:3": [960, 720, True], "21:9": [1680, 720, True],
       "9:16 1080": [1080, 1920], "16:9 4K": [3840, 2160], "21:9 4K": [3840, 1646], "saved": ["21:9", 2160]}, 0]),
    ("  ...the stage shows the picture whole, in its own shape (9:16 pillarboxed)", FRAMES % """(() => { MV.format.set('9:16', 720); MV.mixer.tick(); const r = document.getElementById('out').getBoundingClientRect();
        const s = document.getElementById('stage').getBoundingClientRect(); const res = [Math.abs(r.width / r.height - 9 / 16) < 0.01 || r.width / r.height, r.height <= s.height + 1, r.width < s.width,
          Math.abs((r.left + r.right) / 2 - (s.left + s.right) / 2) < 2]; MV.format.set('16:9', 720); return res; })()""", [True, True, True, True]),
    ("  ...changing the format changes no object or camera value", FRAMES % """(() => { MV.clips.show('o1'); MV.clips.show('o2'); MV.layers.set3d('o2', true);
        MV.mixer.setValue('o1.x', 0.7); MV.mixer.setValue('o2.z', -3); MV.mixer.setValue('cam.yaw', 4); MV.mixer.tick(); const a = fmtSnap();
        for (const f of ['9:16', '1:1', '4:5', '4:3', '21:9', '16:9']) { MV.format.set(f, 1080); MV.mixer.tick(); }
        MV.format.set('16:9', 720); MV.mixer.tick(); const same = fmtSnap() === a; MV.clips.resetTransform('o1'); MV.clips.resetTransform('o2'); MV.params.reset('cam.yaw');
        MV.layers.set3d('o2', false); return same; })()""", True),
    ("  ...a centred object stays centred and keeps its height on the picture in every landscape format (2D, and 3D at z = -3)", FRAMES % """(() => { hideAll(); MV.clips.show('o1'); MV.mixer.tick();
        const out = []; for (const d3 of [false, true]) { MV.layers.set3d('o1', d3); MV.mixer.setValue('o1.z', d3 ? -3 : 0);
          for (const f of ['16:9', '4:3', '21:9', '1:1']) { MV.format.set(f, 720); MV.mixer.tick(); MV.mixer.tick(); const b = fmtBox('o1'); out.push([fmtR(b.cx), fmtR(b.cy), fmtR(b.h)]); } }
        MV.format.set('16:9', 720); MV.layers.set3d('o1', false); MV.clips.resetTransform('o1'); MV.mixer.tick();
        const h3 = 1 / (1 + 3 / MV.space.DIST);
        return out.every((x, i) => x[0] === 0.5 && x[1] === 0.5 && Math.abs(x[2] - (i < 4 ? 1 : h3)) < 0.003) || out; })()""", True),
    ("  ...in 9:16 the field of view goes to the width: the default layer spans the width, 9/16 of the height", FRAMES % """(() => { MV.format.set('9:16', 720); MV.mixer.tick(); MV.mixer.tick();
        const b = fmtBox('o1'); const c = document.getElementById('out'); const r = [Math.abs(b.h - 9 / 16) < 0.002 || b.h, rgbAt(c.width / 2, c.height / 2), rgbAt(c.width / 2, 20)];
        MV.format.set('16:9', 720); MV.mixer.tick(); return r; })()""", [True, [255, 0, 0], [0, 0, 0]]),
    ("  ...picking still hits objects in 9:16 (a 2D layer and a 3D one), by click too", FRAMES % """(() => { MV.format.set('9:16', 720); MV.clips.show('o2'); MV.layers.set3d('o2', true);
        MV.mixer.setValue('o1.x', 0.4); MV.mixer.setValue('o1.y', 1.2); MV.mixer.setValue('o1.scale', 0.25);
        MV.mixer.setValue('o2.x', -0.5); MV.mixer.setValue('o2.y', -1.6); MV.mixer.setValue('o2.z', -2); MV.mixer.setValue('o2.scale', 0.3);
        MV.mixer.tick(); MV.mixer.tick(); const r = document.getElementById('out').getBoundingClientRect();
        const at = (id) => { const p = MV.scene.screenOf(id); return MV.scene.pick(((p.x - r.left) / r.width) * 2 - 1, 1 - ((p.y - r.top) / r.height) * 2); };
        const res = [at('o1'), at('o2'), MV.scene.pick(0.95, 0)];
        const p = MV.scene.screenOf('o2'); sev('pointerdown', p.x, p.y); sev('pointerup', p.x, p.y); res.push(MV.clips.selectedObject); return res; })()""",
     ["o1", "o2", None, "o2"]),
    ("Fit arrangement to screen: an object off the picture comes back into it, filling it but for the margin", FRAMES % """(() => { MV.format.set('16:9', 720); hideAll();
        MV.clips.resetTransform('o1'); MV.clips.resetTransform('o2'); MV.layers.set3d('o2', false); MV.clips.show('o1'); MV.mixer.setValue('o1.x', 9); MV.mixer.tick(); MV.mixer.tick();
        const b0 = MV.scene.bounds(); P_fire('out.fit'); MV.mixer.tick(); const b = MV.scene.bounds().map(fmtR);
        return [b0[0] > 1, b, MV.mixer.values['o1.x'].toFixed(3), MV.mixer.values['o1.scale'].toFixed(3), /Fitted 1 object/.test(document.querySelector('.fmtnote').textContent)]; })()""",
     [True, [-0.95, 0.95, -0.95, 0.95], "0.000", "0.950", True]),
    ("  ...several, 2D and 3D, all fit; the camera does not move; Undo fit puts them back", FRAMES % """(() => { MV.clips.show('o2'); MV.layers.set3d('o2', true);
        MV.mixer.setValue('o1.x', -6); MV.mixer.setValue('o1.y', 3); MV.mixer.setValue('o1.scale', 0.6);
        MV.mixer.setValue('o2.x', 7); MV.mixer.setValue('o2.y', -2); MV.mixer.setValue('o2.z', -8); MV.mixer.setValue('o2.ry', 25); MV.mixer.tick(); MV.mixer.tick();
        const before = fmtSnap(); const cam = JSON.stringify(MV.scene.camera()); MV.format.fit(); MV.mixer.tick(); MV.mixer.tick(); const b = MV.scene.bounds();
        const inside = b.every(x => Math.abs(x) <= 0.951); const full = Math.max(b[1] - b[0], b[3] - b[2]) >= 1.89;
        const shown = ['o1', 'o2'].map(id => !!fmtBox(id)); const camSame = JSON.stringify(MV.scene.camera()) === cam;
        Array.from(document.querySelectorAll('.format button')).find(x => x.textContent === 'Undo fit').click(); return [inside || b, full || b, shown, camSame, fmtSnap() === before]; })()""",
     [True, True, [True, True], True, True]),
    ("  ...in 9:16 too; a 3D layer behind the camera is brought in front of it first", FRAMES % """(() => { MV.format.set('9:16', 720); MV.mixer.setValue('o2.z', 9); MV.mixer.tick();
        MV.format.fit(); MV.mixer.tick(); MV.mixer.tick(); const b = MV.scene.bounds(); const r = [b.every(x => Math.abs(x) <= 0.951) || b, MV.mixer.values['o2.z'] < MV.mixer.values['cam.z'] - 0.5, !!fmtBox('o2')];
        MV.format.set('16:9', 720); return r; })()""", [True, True, True]),
    ("translation limits: X and Y -16..16, Z -32..16, the default at the middle of the slider, travel near 0 as fine as the old -8..8 (0.032 of the slider for 0.1)", """[['x', 'y', 'z'].map(k => [MV.params.specs['o1.' + k].min, MV.params.specs['o1.' + k].max]),
        (MV.mixer.setValue('o1.x', 30), MV.mixer.values['o1.x']), (MV.mixer.setValue('o1.z', -50), MV.mixer.values['o1.z']), (MV.mixer.setValue('o1.z', 12), MV.mixer.values['o1.z']),
        fmtR(MV.params.norm('o1.x', 0)), fmtR(MV.params.norm('o1.z', 0)), MV.params.norm('o1.x', 0.1) - 0.5 > 0.032]""",
     [[[-16, 16], [-16, 16], [-32, 16]], 16, -32, 12, 0.5, 0.5, True]),
    ("a 3D layer behind the camera draws nothing and cannot be picked; one through the near plane draws without errors", FRAMES % """(() => { hideAll(); MV.clips.resetTransform('o1'); MV.clips.resetTransform('o2');
        MV.clips.show('o1'); MV.layers.set3d('o1', true); MV.mixer.setValue('o1.z', 10); MV.mixer.tick(); MV.mixer.tick();
        const behind = [rgb(), MV.scene.pick(0, 0), MV.scene.corners('o1'), MV.mixer.fx.error()];
        MV.mixer.setValue('o1.z', 2.2); MV.mixer.setValue('o1.ry', 70); MV.mixer.tick(); MV.mixer.tick(); const through = [MV.mixer.fx.error(), MV.mixer.fx.probe() >= 0];
        MV.mixer.setValue('o1.z', 15); MV.mixer.setValue('o1.ry', 0); MV.mixer.setValue('o1.scale', 8); MV.mixer.tick(); const big = MV.mixer.fx.error();
        MV.clips.resetTransform('o1'); MV.layers.set3d('o1', false); MV.layers.set3d('o2', false); hideAll(); MV.clips.launchScene(0); MV.mixer.tick();
        return [behind, through, big]; })()""", [[[0, 0, 0], None, None, 0], [0, True], 0]),
]


# Multi-select and groups (layers.js, groups.js, scene.js): red o1 and blue o2 small, apart.
# gpos() puts them back; sc(id) is an object's centre on screen; g2, g3 are groups made on the way.
GROUP_CHECKS = [
    ("multi-select: Shift-click on the picture adds a layer, again takes it away; Shift-click in the Layers list too; the inspector shows the Selection", FRAMES % """(() => {
        hideAll(); MV.mixer.tick(); MV.layers.select([]);
        for (const id of ['o1', 'o2']) { MV.clips.resetTransform(id); MV.layers.set3d(id, false); MV.params.setOpt(id + '.blend', 0); }
        MV.clips.show('o1'); MV.clips.show('o2');
        window.gpos = () => { for (const [id, x] of [['o1', -0.9], ['o2', 0.9]]) { MV.clips.resetTransform(id); MV.mixer.setValue(id + '.scale', 0.4); MV.mixer.setValue(id + '.x', x); } MV.mixer.tick(); };
        gpos();
        window.lrows = () => Array.from(document.querySelectorAll('#layers .lrow')).map(r => r.dataset.obj);
        window.lrow = (id) => document.querySelector('#layers .lrow[data-obj="' + id + '"]');
        window.key = window.key || ((k, o) => window.dispatchEvent(new KeyboardEvent('keydown', Object.assign({key: k, bubbles: true}, o))));
        window.clk = (x, y, o) => { sev('pointerdown', x, y, o); sev('pointerup', x, y, o); };
        window.sc = (id) => MV.scene.screenOf(id);
        window.kpx = () => document.getElementById('out').getBoundingClientRect().width / 1280;
        window.r2 = (x) => Math.round(x * 100) / 100;
        const a = sc('o1'), b = sc('o2');
        clk(a.x, a.y); const s1 = MV.layers.selection();
        clk(b.x, b.y, {shiftKey: true}); MV.mixer.tick(); const s2 = MV.layers.selection(); const tab = MV.mixer.selected; const name = document.getElementById('targetName').textContent;
        clk(a.x, a.y, {shiftKey: true}); const s3 = MV.layers.selection(); const tab3 = MV.mixer.selected;
        MV.mixer.tick(); lrow('o1').querySelector('.lname').dispatchEvent(new MouseEvent('click', {bubbles: true, shiftKey: true})); MV.mixer.tick();
        return [s1, s2, tab, name, s3, tab3, MV.layers.selection(), lrow('o1').classList.contains('picked') && lrow('o2').classList.contains('picked')]; })()""",
     [["o1"], ["o1", "o2"], "sel", "Selection · 2 layers", ["o2"], "o2", ["o2", "o1"], True]),
    ("  ...Esc lets it go; Shift-drag a box on empty space selects every layer it meets; a plain drag there still orbits the camera", FRAMES % """(() => {
        document.activeElement.blur(); key('Escape'); const s0 = MV.layers.selection();
        const r = document.getElementById('out').getBoundingClientRect();
        sev('pointerdown', r.left + 4, r.top + 4, {shiftKey: true}); sev('pointermove', r.right - 4, r.bottom - 4, {shiftKey: true}); MV.mixer.tick();
        const band = MV.scene.overlay.querySelector('.band').style.display !== 'none';
        sev('pointerup', r.right - 4, r.bottom - 4, {shiftKey: true}); const s1 = MV.layers.selection();
        const yaw = MV.mixer.values['cam.yaw']; sev('pointerdown', r.left + 4, r.top + 4); sev('pointermove', r.left + 60, r.top + 4); sev('pointerup', r.left + 60, r.top + 4);
        const orbited = MV.mixer.values['cam.yaw'] !== yaw; MV.scene.resetCamera(); MV.mixer.tick();
        return [s0, band, s1, orbited, MV.layers.selection()]; })()""", [[], True, ["o1", "o2"], True, ["o1", "o2"]]),
    ("  ...dragging one moves them all; each has its outline and a dashed box goes round them", FRAMES % """(() => { MV.mixer.tick(); const a = sc('o1'), b = sc('o2'), k = kpx();
        sev('pointerdown', a.x, a.y); sev('pointermove', a.x + 30 * k, a.y); sev('pointermove', a.x + 72 * k, a.y - 36 * k); sev('pointerup', a.x + 72 * k, a.y - 36 * k); MV.mixer.tick();
        const a2 = sc('o1'), b2 = sc('o2');
        const polys = Array.from(MV.scene.overlay.querySelectorAll('polygon')).filter(p => p.style.display !== 'none').map(p => p.getAttribute('class'));
        return [Math.round((a2.x - a.x) / k), Math.round((a2.y - a.y) / k), Math.round((b2.x - b.x) / k), Math.round((b2.y - b.y) / k), r2(MV.mixer.values['o1.x']), r2(MV.mixer.values['o2.y']),
          polys, MV.layers.selection()]; })()""", [72, -36, 72, -36, -0.7, 0.1, ["outline", "outline", "outline shared"], ["o1", "o2"]]),
    ("  ...Alt-drag turns them together about their shared centre", FRAMES % """(() => { gpos(); const c = MV.scene.centre(['o1', 'o2']);
        sev('pointerdown', c.x + 50, c.y, {altKey: true}); sev('pointermove', c.x + 35, c.y - 35, {altKey: true}); sev('pointermove', c.x, c.y - 50, {altKey: true}); sev('pointerup', c.x, c.y - 50, {altKey: true});
        const v = MV.mixer.values; return [r2(v['o1.rz']), r2(v['o2.rz']), r2(v['o1.x']), r2(v['o1.y']), r2(v['o2.x']), r2(v['o2.y'])]; })()""", [90, 90, 0, -0.9, 0, 0.9]),
    ("  ...mixed 2D and 3D: Alt-drag still turns them on the picture; all 3D: a trackball about their centre in the space", FRAMES % """(() => { gpos(); MV.layers.set3d('o1', true);
        let c = MV.scene.centre(['o1', 'o2']); sev('pointerdown', c.x + 50, c.y, {altKey: true}); sev('pointermove', c.x, c.y - 50, {altKey: true}); sev('pointerup', c.x, c.y - 50, {altKey: true});
        const v = MV.mixer.values; const mixed = [r2(v['o1.rz']), r2(v['o2.rz']), r2(v['o1.y']), r2(v['o2.y'])];
        gpos(); MV.layers.set3d('o2', true); c = sc('o1'); sev('pointerdown', c.x, c.y, {altKey: true}); sev('pointermove', c.x + 20, c.y, {altKey: true});
        sev('pointermove', c.x + 40, c.y, {altKey: true}); sev('pointerup', c.x + 40, c.y, {altKey: true});
        const ball = [r2(v['o1.ry']), r2(v['o2.ry']), r2(v['o1.x']), r2(v['o1.z']), r2(v['o2.z'])];
        MV.layers.set3d('o1', false); MV.layers.set3d('o2', false); gpos(); return [mixed, ball]; })()""", [[90, 90, -0.9, 0.9], [20, 20, -0.85, 0.31, -0.31]]),
    ("  ...a corner of the shared box scales them about it", FRAMES % """(() => { gpos(); MV.mixer.tick(); const c = MV.scene.centre(['o1', 'o2']);
        const h = MV.scene.overlay.querySelectorAll('.handle')[0]; const hr = h.getBoundingClientRect(); const hx = hr.left + hr.width / 2, hy = hr.top + hr.height / 2;
        sev('pointerdown', hx, hy, {}, h); sev('pointermove', c.x + 1.5 * (hx - c.x), c.y + 1.5 * (hy - c.y)); sev('pointermove', c.x + 2 * (hx - c.x), c.y + 2 * (hy - c.y));
        sev('pointerup', c.x + 2 * (hx - c.x), c.y + 2 * (hy - c.y)); const v = MV.mixer.values;
        return [r2(v['o1.scale']), r2(v['o2.scale']), r2(v['o1.x']), r2(v['o2.x']), r2(v['o1.y'])]; })()""", [0.8, 0.8, -1.8, 1.8, 0]),
    ("  ...arrow keys nudge them all, [ ] turn them about the centre", """(() => { gpos(); document.activeElement.blur(); key('ArrowUp'); key('ArrowRight', {shiftKey: true}); const v = MV.mixer.values;
        const a = [r2(v['o1.y']), r2(v['o2.y']), r2(v['o1.x']), r2(v['o2.x'])]; gpos(); key('['); return a.concat([r2(v['o1.rz']), r2(v['o2.rz']), r2(v['o1.y']), r2(v['o2.y'])]); })()""",
     [0.05, 0.05, -0.4, 1.4, 5, 5, -0.08, 0.08]),
    ("  ...the Selection tab shows what they share, '—' where they differ, and sets it on all", FRAMES % """(() => { gpos(); MV.mixer.setValue('o1.opacity', 0.5); MV.params.setOpt('o2.blend', 1); MV.mixer.tick();
        const g = document.querySelector('#groups .group[data-target=sel]'); const row = (l) => Array.from(g.querySelectorAll('.mrow')).find(r => r.querySelector('label').textContent === l);
        const op = row('Opacity'); const mixed = [op.querySelector('output').textContent, op.classList.contains('mixed'), g.querySelector('#sel-blend').value];
        const rng = op.querySelector('input'); rng.value = 0.75; rng.dispatchEvent(new Event('input'));
        const bs = g.querySelector('#sel-blend'); bs.value = '2'; bs.dispatchEvent(new Event('change'));
        const br = row('Brightness').querySelector('input'); br.value = 0.25; br.dispatchEvent(new Event('input'));
        Array.from(g.querySelectorAll('.d3row .btn'))[0].click(); const d3 = [MV.layers.is3d('o1'), MV.layers.is3d('o2')];
        g.querySelector('.selcard .fxhead .btn').click(); const fs = g.querySelector('#sel-frame\\\\.style'); fs.value = '0'; fs.dispatchEvent(new Event('change'));
        MV.mixer.tick(); const v = MV.mixer.values;
        const out = [mixed, [v['o1.opacity'], v['o2.opacity'], op.querySelector('output').textContent, op.classList.contains('mixed')], [MV.params.opt('o1.blend'), MV.params.opt('o2.blend'), bs.value],
          [v['o1.bright'], v['o2.bright']], d3, [v['o1.frame.on'], v['o2.frame.on'], v['o1.frame.style'], v['o2.frame.style']]];
        for (const id of ['o1', 'o2']) { for (const k of ['opacity', 'bright', 'frame.on', 'frame.style']) MV.params.reset(id + '.' + k); MV.params.setOpt(id + '.blend', 0); MV.layers.set3d(id, false); }
        return out; })()""",
     [["—", True, ""], [0.75, 0.75, "75%", False], [2, 2, "2"], [0.5, 0.5], [True, True], [1, 1, 0, 0]]),
    # groups (groups.js): g1 holds red and blue
    ("⌘G groups the selection: one layer in the stack, a folder in the Layers list with its members under it, the picture unchanged (pixels)", FRAMES % """(() => { gpos(); MV.mixer.tick(); const a = MV.mixer.fx.pixels();
        window.dispatchEvent(new KeyboardEvent('keydown', {key: 'g', metaKey: true, bubbles: true, cancelable: true})); MV.mixer.tick(); MV.mixer.tick(); const b = MV.mixer.fx.pixels();
        let d = 0; for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) d++;
        const out = [MV.layers.top(), MV.layers.members('g1'), MV.layers.order(), MV.layers.selection(), MV.mixer.selected, document.getElementById('targetName').textContent, d,
          lrows(), lrow('o1').style.marginLeft, MV.groups.flattened('g1'), MV.mixer.fx.drawn()];
        lrow('g1').querySelector('.lfold').click(); MV.mixer.tick(); out.push(lrows()); lrow('g1').querySelector('.lfold').click(); MV.mixer.tick(); out.push(lrows()); return out; })()""",
     [["g1"], ["o1", "o2"], ["o1", "o2"], ["g1"], "g1", "Group 1", 0, ["g1", "o2", "o1"], "14px", False, ["o1", "o2"], ["g1"], ["g1", "o2", "o1"]]),
    ("  ...its params are sliders (mappable, automatable, named); the inspector says it is not flattened", """(() => { const t = document.querySelector('#groups .group[data-target=g1]');
        return [MV.params.target('g1.x').type, MV.params.target('g1.3d').type, !!t.querySelector('[data-learn="g1.x"]'), !!t.querySelector('[id="p-g1.rz"]'), MV.arr.label('g1.x'), MV.arr.label('g1.opacity'),
          /drawn in the scene/.test(t.querySelector('.gnote').textContent), Array.from(t.querySelectorAll(':scope > .fxcard')).map(c => c.querySelector('.fxhead b').textContent)]; })()""",
     ["slider", "button", True, True, "Group 1 X", "Group 1 Opacity", True, ["Transform"]]),
    ("  ...moving the group moves its members on the picture, not their own params", FRAMES % """(() => { MV.mixer.tick(); const a = sc('o1'), b = sc('o2'), k = kpx();
        MV.mixer.setValue('g1.x', MV.mixer.values['g1.x'] + 0.5); MV.mixer.setValue('g1.y', MV.mixer.values['g1.y'] - 0.25); MV.mixer.tick();
        const out = [Math.round((sc('o1').x - a.x) / k), Math.round((sc('o2').y - b.y) / k), MV.mixer.values['o1.x'], MV.mixer.values['o2.x']];
        const c = sc('o1'); sev('pointerdown', c.x, c.y); sev('pointermove', c.x + 36 * k, c.y); sev('pointerup', c.x + 36 * k, c.y);
        return out.concat([MV.layers.selection(), r2(MV.mixer.values['g1.x']), MV.mixer.values['o1.x']]); })()""", [180, 90, -0.9, 0.9, ["g1"], 0.6, -0.9]),
    ("  ...a click picks the group; double-click goes in to the member, a click then picks among its members; Alt-click picks the object at once; Esc lets go", FRAMES % """(() => {
        MV.params.reset('g1.x'); MV.params.reset('g1.y'); MV.mixer.tick(); const a = sc('o1'), b = sc('o2'), k = kpx(); const out = [];
        MV.layers.select([]); clk(b.x, b.y); out.push(MV.layers.selection());
        clk(b.x, b.y); sev('dblclick', b.x, b.y); out.push(MV.layers.selection(), MV.mixer.selected, MV.mixer.values['o2.scale']);
        clk(a.x, a.y); out.push(MV.layers.selection());
        document.activeElement.blur(); key('Escape'); out.push(MV.layers.selection());
        clk(b.x, b.y, {altKey: true}); out.push(MV.layers.selection());
        sev('pointerdown', b.x, b.y); sev('pointermove', b.x + 36 * k, b.y); sev('pointerup', b.x + 36 * k, b.y);
        out.push(r2(MV.mixer.values['o2.x']), MV.mixer.values['o1.x'], r2(MV.mixer.values['g1.x']));
        MV.mixer.setValue('o2.x', 0.9); clk(b.x, b.y, {shiftKey: true}); out.push(MV.layers.selection()); MV.layers.select(['g1']); return out; })()""",
     [["g1"], ["o2"], "o2", 0.4, ["o1"], [], ["o2"], 1, -0.9, 0, []]),
    ("ungroup (⇧⌘G) bakes the group's transform into its members: the picture is the same (pixels)", FRAMES % """(() => {
        MV.mixer.setValue('g1.x', 0.3); MV.mixer.setValue('g1.y', -0.2); MV.mixer.setValue('g1.rz', 30); MV.mixer.setValue('g1.scale', 0.8); MV.mixer.tick(); MV.mixer.tick(); const a = MV.mixer.fx.pixels();
        MV.layers.select(['g1']); window.dispatchEvent(new KeyboardEvent('keydown', {key: 'G', shiftKey: true, metaKey: true, bubbles: true, cancelable: true})); MV.mixer.tick(); MV.mixer.tick(); const b = MV.mixer.fx.pixels();
        let d = 0; for (let i = 0; i < a.length; i += 4) if (Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]) > 30) d++;
        const v = MV.mixer.values; return [MV.layers.top(), MV.groups.ids(), MV.layers.selection(), d < 40, r2(v['o1.rz']), r2(v['o1.scale']), !!MV.params.specs['g1.x'], !document.querySelector('#groups .group[data-target=g1]')]; })()""",
     [["o1", "o2"], [], ["o1", "o2"], True, 30, 0.32, False, True]),
    ("an effect on a group flattens it and applies to its picture alone (pixels); the inspector says so", FRAMES % """(() => { gpos(); MV.layers.select(['o2']); P_fire('layer.group'); MV.mixer.tick();
        const g = MV.layers.selection()[0]; window.g2 = g; const before = [rgbAt(960, 360), rgbAt(320, 360), rgbAt(640, 360), rgbAt(640, 40)];
        const fx1 = MV.effects.add(g, 'colour'); MV.mixer.setValue(g + '.' + fx1.uid + '.invert', 1); MV.mixer.tick(); MV.mixer.tick();
        const t = document.querySelector('#groups .group[data-target=' + g + ']');
        return [g, MV.layers.top(), before, [rgbAt(960, 360), rgbAt(320, 360), rgbAt(640, 360), rgbAt(640, 40)], MV.groups.flattened(g), MV.mixer.fx.ran(g), MV.mixer.fx.error(),
          /Effects flatten this group/.test(t.querySelector('.gnote').textContent), MV.arr.label(g + '.' + fx1.uid + '.invert')]; })()""",
     ["g2", ["o1", "g2"], [[0, 0, 255], [255, 0, 0], [0, 0, 0], [0, 0, 0]], [[255, 255, 0], [255, 0, 0], [0, 0, 0], [0, 0, 0]], True, ["g2:colour1"], 0,
      True, "Group 2 Colour Invert"]),
    ("  ...its pad still hides its object, and a group with nothing showing draws nothing", FRAMES % """(() => { MV.clips.hide('o2'); MV.mixer.tick(); MV.mixer.tick();
        const out = [MV.mixer.fx.drawn(), rgbAt(960, 360), MV.mixer.fx.ran(g2), MV.scene.pick(0.5, 0)]; MV.clips.show('o2'); MV.mixer.tick(); MV.mixer.tick();
        return out.concat([MV.mixer.fx.drawn(), rgbAt(960, 360)]); })()""", [["o1"], [0, 0, 0], [], None, ["o1", "o2"], [255, 255, 0]]),
    ("  ...a 3D group's picture is a card in the space: the same with the camera untouched, moved by the camera", FRAMES % """(() => { MV.mixer.setValue('o2.y', 0.013); MV.mixer.tick(); const a = MV.mixer.fx.pixels();
        MV.layers.set3d(g2, true); MV.mixer.tick(); MV.mixer.tick(); const b = MV.mixer.fx.pixels(); let d = 0; for (let i = 0; i < a.length; i += 4) if (Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]) > 6) d++;
        MV.mixer.setValue('cam.yaw', 30); MV.mixer.tick(); MV.mixer.tick(); const moved = JSON.stringify(rgbAt(960, 360)) !== JSON.stringify([255, 255, 0]) || JSON.stringify(rgbAt(1180, 360)) !== JSON.stringify([255, 255, 0]);
        const red = rgbAt(320, 360); MV.scene.resetCamera(); MV.layers.set3d(g2, false); MV.params.reset('o2.y'); MV.mixer.tick(); return [d, moved, red, MV.mixer.fx.error()]; })()""", [0, True, [255, 0, 0], 0]),
    ("  ...group opacity: the group laid over what is under it at half", FRAMES % """(() => { MV.effects.remove(g2, 'colour1'); MV.mixer.setValue('o2.x', 0.2); MV.mixer.setValue(g2 + '.opacity', 0.5); MV.mixer.tick(); MV.mixer.tick();
        const over = rgbAt(560, 360), alone = rgbAt(760, 360); const out = [MV.groups.flattened(g2), over[0] > 100 && over[0] < 160 && over[2] > 100 && over[2] < 160, alone[2] > 100 && alone[2] < 160 && alone[0] === 0];
        MV.params.reset(g2 + '.opacity'); MV.mixer.tick(); return out.concat([MV.groups.flattened(g2), rgbAt(560, 360)]); })()""", [True, True, True, False, [0, 0, 255]]),
    ("  ...a group's blend works on the flattened picture too: Add over red gives magenta", FRAMES % """(() => { MV.params.setOpt(g2 + '.blend', 1); MV.mixer.tick(); const a = rgbAt(560, 360);
        MV.params.setOpt(g2 + '.blend', 0); MV.mixer.setValue('o2.x', 0.9); MV.mixer.tick(); return [a, MV.mixer.fx.error()]; })()""", [[255, 0, 255], 0]),
    ("nested groups: a group in a group; a click picks the outer one, double-clicks go in a level at a time; the picture unchanged", FRAMES % """(() => { MV.mixer.tick(); const a = MV.mixer.fx.pixels();
        MV.layers.select(['o1', g2]); P_fire('layer.group'); MV.mixer.tick(); MV.mixer.tick(); const b = MV.mixer.fx.pixels(); let d = 0; for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) d++;
        const g = MV.layers.selection()[0]; window.g3 = g; const out = [g, MV.layers.top(), MV.layers.members(g), MV.layers.members(g2), d, lrows()];
        const bb = sc('o2'); MV.layers.select([]); clk(bb.x, bb.y); out.push(MV.layers.selection()[0]); clk(bb.x, bb.y); sev('dblclick', bb.x, bb.y); out.push(MV.layers.selection()[0]);
        clk(bb.x, bb.y); sev('dblclick', bb.x, bb.y); out.push(MV.layers.selection()[0]);
        MV.mixer.setValue(g3 + '.x', MV.mixer.values[g3 + '.x'] + 0.5); MV.mixer.tick(); out.push(Math.round((sc('o2').x - bb.x) / kpx()));
        MV.params.reset(g3 + '.x'); return out; })()""",
     ["g3", ["g3"], ["o1", "g2"], ["o2"], 0, ["g3", "g2", "o2", "o1"], "g3", "g2", "o2", 180]),
    ("  ...groups go four deep at most", """(() => { let last = g3; const made = []; for (let i = 0; i < 4; i++) { MV.layers.select([last]); const g = MV.layers.group(); if (!g) break; made.push(g); last = g; }
        const out = [made.length, MV.groups.height(last)]; for (const g of made.reverse()) MV.layers.ungroup(g); return out.concat([MV.layers.top()]); })()""", [2, 4, ["g3"]]),
    ("a lane on a group's X plays back (the group's own lanes, named after it)", FRAMES % """(() => { MV.arr.load({blocks: [], lanes: {[g3 + '.x']: [[0, -0.5], [100, -0.5]]}}); MV.audio.seek(3); MV.mixer.tick(); MV.mixer.tick();
        const v = MV.mixer.values[g3 + '.x']; const names = Array.from(document.querySelectorAll('.arow.lane .aname')).map(e => e.textContent);
        MV.arr.load({blocks: [], lanes: {}}); MV.params.reset(g3 + '.x'); return [v, names]; })()""", [-0.5, ["Group 3 X"]]),
    ("the groups are saved: tree, params, chain", WAIT % """(() => { const o = JSON.parse(localStorage.getItem('mv.mixer.v1')); return JSON.stringify(o.opts['scene.order']) === JSON.stringify([g3])
        && JSON.stringify(o.opts['scene.groups'][g3].members) === JSON.stringify(['o1', g2]) && 'g3.x' in o.values && Array.isArray(o.opts['fx.chain.' + g2]); })()""", True),
    ("  ...tidy: ungroup everything", FRAMES % """(() => { MV.layers.ungroup(g3); MV.layers.ungroup(g2); MV.layers.select([]); gpos(); for (const id of ['o1', 'o2']) MV.clips.resetTransform(id); MV.mixer.tick();
        return [MV.layers.top(), MV.groups.ids(), MV.mixer.fx.drawn(), rgb()]; })()""", [["o1", "o2"], [], ["o1", "o2"], [0, 0, 255]]),
]


# Clip checks: two 2-second test videos (one red, one blue) loaded as if dropped on the page:
# pads 1 and 2, objects o1 and o2 in the 3D scene.
# Snapping while dragging objects (snap.js): two small 2D objects (and a generator
# for even spacing), Snap on (the rest of the run has it off, so drags are exact).
SNAP_CHECKS = [
    ("snap: setup (Snap on, two small objects)", FRAMES % """(() => { MV.mixer.setMode('perform'); window._snapWas = { vis: MV.clips.objectIds().filter(id => MV.clips.visible(id)), base: {} };
        for (const id of ['o1', 'o2']) for (const k of ['x', 'y', 'z', 'rx', 'ry', 'rz', 'scale']) _snapWas.base[id + '.' + k] = MV.params.base[id + '.' + k];
        _snapWas.d3 = ['o1', 'o2'].map(id => MV.layers.is3d(id));
        hideAll(); MV.layers.select([]); MV.params.setOpt('scene.snap', true); MV.params.setOpt('snap.dist', 4); MV.params.setOpt('snap.grid', 0); MV.params.setOpt('snap.gridShow', 'drag');
        window.cvr = () => document.getElementById('out').getBoundingClientRect();
        window.sbx = (ids) => MV.scene.box(typeof ids === 'string' ? [ids] : ids);
        window.scx = (ids) => { const b = sbx(ids); return (b[0] + b[2]) / 2; };
        window.spos = (id, x, y, s) => { MV.clips.show(id); MV.clips.resetTransform(id); MV.layers.set3d(id, false); MV.mixer.setValue(id + '.scale', s || 0.2); MV.mixer.setValue(id + '.x', x); MV.mixer.setValue(id + '.y', y || 0); MV.mixer.tick(); };
        window.sdrag = (id, dx, dy, o) => { const c = MV.scene.screenOf(id); sev('pointerdown', c.x, c.y); sev('pointermove', c.x + dx / 2, c.y + dy / 2, o); sev('pointermove', c.x + dx, c.y + dy, o);
          MV.mixer.tick(); const during = MV.snap.shown; sev('pointerup', c.x + dx, c.y + dy, o); MV.mixer.tick(); return [during, MV.snap.shown]; };
        window.s6 = (a, b) => Math.abs(a - b) < 0.6;
        window.key = window.key || ((k, o) => window.dispatchEvent(new KeyboardEvent('keydown', Object.assign({key: k, bubbles: true}, o))));
        spos('o1', -1.3, 0.6); spos('o2', 1, -0.6);
        return [MV.snap.on(), cvr().width > 300, !!document.querySelector('.viewbtns .snapbtn.on'), !!document.querySelector('.snaprow [data-learn="scene.snap"]')]; })()""", [True, True, True, True]),
    ("  ...both drawn", WAIT % "!!MV.scene.box(['o1']) && !!MV.scene.box(['o2'])", True),
    ("  ...dragged to 3 px from the picture's centre, its centre lands on it, with a guide that goes when you let go", """(() => { const W = cvr().width, x0 = scx('o2'), y0 = sbx('o2')[1];
        const [d, a] = sdrag('o2', W / 2 + 3 - x0, 0); return [s6(scx('o2'), W / 2), s6(sbx('o2')[1], y0), d.guides > 0, a.guides]; })()""", [True, True, True, 0]),
    ("  ...20 px away it does not snap (and shows no guide)", """(() => { const W = cvr().width; spos('o2', 1, -0.6); const x0 = scx('o2');
        const [d] = sdrag('o2', W / 2 + 20 - x0, 0); return [s6(scx('o2'), W / 2 + 20), d.guides]; })()""", [True, 0]),
    ("  ...holding ⌘ bypasses it", """(() => { const W = cvr().width; spos('o2', 1, -0.6); const x0 = scx('o2');
        const [d] = sdrag('o2', W / 2 + 3 - x0, 0, {metaKey: true}); return [s6(scx('o2'), W / 2 + 3), d.guides]; })()""", [True, 0]),
    ("  ...Snap off (scene.snap, MIDI-learnable): no snapping; on again", """(() => { const W = cvr().width; spos('o2', 1, -0.6); const x0 = scx('o2'); P_fire('scene.snap'); MV.mixer.tick();
        const off = [MV.snap.on(), !!document.querySelector('.viewbtns .snapbtn.on'), MV.params.target('scene.snap').type]; sdrag('o2', W / 2 + 3 - x0, 0); const moved = s6(scx('o2'), W / 2 + 3);
        P_fire('scene.snap'); MV.mixer.tick(); return off.concat([moved, MV.snap.on()]); })()""", [False, False, "button", True, True]),
    ("  ...its left edge snaps to the picture's left third, its right edge to the picture's edge", """(() => { const W = cvr().width; spos('o2', 1, -0.6);
        sdrag('o2', W / 3 + 3 - sbx('o2')[0], 0); const third = s6(sbx('o2')[0], W / 3); spos('o2', 1, -0.6); sdrag('o2', W - 3 - sbx('o2')[2], 0);
        return [third, s6(sbx('o2')[2], W)]; })()""", [True, True]),
    ("  ...its left edge snaps to another object's right edge", """(() => { spos('o1', -0.6, 0.6); spos('o2', 1, -0.6); const e = sbx('o1')[2];
        const [d] = sdrag('o2', e + 3 - sbx('o2')[0], 0); return [s6(sbx('o2')[0], e), d.guides > 0]; })()""", [True, True]),
    ("  ...between two objects in a row it snaps to equal gaps, showing them", FRAMES % """(() => { MV.clips.addGenerator(MV.plugins.generators()[0].id, 9); window._sg = oid(9);
        spos('o1', -1.2, 0); spos(_sg, 1.4, 0); spos('o2', 0.2, 0.25); MV.layers.select([]); MV.mixer.tick();
        const L = sbx('o1'), R = sbx(_sg), b = sbx('o2'); const x0 = (L[2] + R[0] - (b[2] - b[0])) / 2; const [d] = sdrag('o2', x0 + 3 - b[0], 0);
        const n = sbx('o2'); return [s6(n[0] - L[2], R[0] - n[2]), d.gaps >= 2]; })()""", [True, True]),
    ("  ...the grid: shown while dragging, the box snaps to its lines; 'always' shows it without a drag", FRAMES % """(() => { MV.clips.hide(_sg); MV.clips.hide('o1'); MV.clips.clearPad(9);
        MV.params.setOpt('snap.grid', 16); spos('o2', 1, -0.6); const r = cvr(), W = r.width, H = r.height, cell = Math.min(W, H) / 16;
        const [d, a] = sdrag('o2', W / 2 + 3 * cell + 3 - scx('o2'), 0); const b = sbx('o2'), lines = MV.snap.gridLines(W, W, H);
        const on = [b[0], (b[0] + b[2]) / 2, b[2]].some(x => lines.some(l => s6(l, x)));
        MV.params.setOpt('snap.gridShow', 'always'); MV.mixer.tick(); const always = MV.snap.shown.grid > 0;
        MV.params.setOpt('snap.gridShow', 'drag'); MV.params.setOpt('snap.grid', 0); MV.mixer.tick(); return [d.grid > 0, a.grid, on, always, MV.snap.shown.grid]; })()""", [True, 0, True, True, 0]),
    ("  ...Alt-drag turning snaps near 15° steps (88° → 90°, 80° stays, ⌘ 88° stays)", """(() => { const turn = (deg, o) => { spos('o2', 0, -0.2, 0.3); const c = MV.scene.screenOf('o2');
          sev('pointerdown', c.x + 50, c.y, Object.assign({altKey: true}, o)); const a = -deg * Math.PI / 180;
          sev('pointermove', c.x + 50 * Math.cos(a / 2), c.y + 50 * Math.sin(a / 2), Object.assign({altKey: true}, o)); sev('pointermove', c.x + 50 * Math.cos(a), c.y + 50 * Math.sin(a), Object.assign({altKey: true}, o));
          sev('pointerup', c.x + 50 * Math.cos(a), c.y + 50 * Math.sin(a), Object.assign({altKey: true}, o)); return Math.round(MV.mixer.values['o2.rz'] * 100) / 100; };
        return [turn(88), turn(80), turn(88, {metaKey: true})]; })()""", [90, 80, 88]),
    ("  ...a corner handle snaps the scale near 100 % (and not at 106 %)", FRAMES % """(() => { const sc = (t) => { spos('o2', 0, 0, 0.2); MV.layers.select(['o2']); MV.mixer.tick(); const c = MV.scene.screenOf('o2');
          const h = MV.scene.overlay.querySelectorAll('.handle')[1]; const hr = h.getBoundingClientRect(); const hx = hr.left + hr.width / 2, hy = hr.top + hr.height / 2, f = t / 0.2;
          sev('pointerdown', hx, hy, {}, h); sev('pointermove', c.x + (1 + f) / 2 * (hx - c.x), c.y + (1 + f) / 2 * (hy - c.y)); sev('pointermove', c.x + f * (hx - c.x), c.y + f * (hy - c.y));
          sev('pointerup', c.x + f * (hx - c.x), c.y + f * (hy - c.y)); return Math.round(MV.mixer.values['o2.scale'] * 1000) / 1000; };
        return [sc(0.995), sc(1.06)]; })()""", [1, 1.06]),
    ("  ...a multi-selection snaps by the box round it all", FRAMES % """(() => { const W = cvr().width; spos('o1', -0.9, 0.6); spos('o2', 0.5, -0.6); MV.layers.select(['o1', 'o2']); MV.mixer.tick();
        const x0 = scx(['o1', 'o2']), a = scx('o1'), b = scx('o2'); const [d] = sdrag('o1', W / 2 + 3 - x0, 0);
        return [s6(scx(['o1', 'o2']), W / 2), s6(scx('o1') - a, scx('o2') - b), d.guides > 0]; })()""", [True, True, True]),
    ("  ...so does a group", FRAMES % """(() => { const W = cvr().width; spos('o1', -0.9, 0.6); spos('o2', 0.5, -0.6); MV.layers.select(['o1', 'o2']); const g = MV.layers.group(); MV.mixer.tick();
        const x0 = scx(g); sdrag('o1', W / 2 + 3 - x0, 0); const r = [!!g, s6(scx(g), W / 2), s6(scx(['o1', 'o2']), W / 2)]; MV.layers.ungroup(g); MV.layers.select([]); MV.mixer.tick(); return r; })()""", [True, True, True]),
    ("  ...a turned 3D layer snaps on the screen at its depth: its projected box's centre lands on the centre line, its depth kept", FRAMES % """(() => { const W = cvr().width; MV.clips.hide('o1');
        spos('o2', 1.5, -1); MV.layers.set3d('o2', true); MV.mixer.setValue('o2.z', -3); MV.mixer.setValue('o2.ry', 30); MV.mixer.setValue('o2.scale', 0.4); MV.mixer.tick();
        const [d] = sdrag('o2', W / 2 + 3 - scx('o2'), 0); const r = [s6(scx('o2'), W / 2), Math.abs(MV.mixer.values['o2.z'] + 3) < 1e-6, d.guides > 0]; MV.layers.set3d('o2', false); return r; })()""", [True, True, True]),
    ("  ...arrow keys still nudge exactly", """(() => { spos('o2', 0.013, -0.6); MV.layers.select(['o2']); document.activeElement.blur(); key('ArrowRight'); key('ArrowUp');
        return [Math.round(MV.mixer.values['o2.x'] * 1e6) / 1e6, Math.round(MV.mixer.values['o2.y'] * 1e6) / 1e6]; })()""", [0.063, -0.55]),
    ("  ...in 9:16 the thirds follow the picture", FRAMES % """(() => { MV.layers.select([]); MV.format.set('9:16', 720); MV.mixer.tick(); spos('o2', 0.7, -0.6, 0.3); const W = cvr().width;
        const [d] = sdrag('o2', W / 3 + 2 - sbx('o2')[0], 0); const r = [W < cvr().height, s6(sbx('o2')[0], W / 3), d.guides > 0]; MV.format.set('16:9', 720); MV.mixer.tick(); return r; })()""", [True, True, True]),
    ("  ...tidy (Snap off again for the exact drag checks)", FRAMES % """(() => { MV.params.setOpt('scene.snap', false); hideAll(); MV.layers.select([]);
        for (const k in _snapWas.base) MV.params.set(k, _snapWas.base[k]); ['o1', 'o2'].forEach((id, i) => MV.layers.set3d(id, _snapWas.d3[i])); for (const id of _snapWas.vis) MV.clips.show(id);
        MV.mixer.tick(); return [MV.snap.on(), MV.clips.pads[9] || null]; })()""", [False, None]),
]

# Sets (src/sets.js): o1 and o2 small and 2D, side by side; the set's sliders add on
# top of their own values (P.base never moves until Apply).
SET_HELPERS = """
window.setpos = () => { MV.layers.select([]); MV.mixer.tick(); for (const [id, x, y] of [['o1', -1, 0], ['o2', 1, 0.5]]) { MV.clips.resetTransform(id); MV.layers.set3d(id, false);
  MV.mixer.setValue(id + '.scale', 0.4); MV.mixer.setValue(id + '.x', x); MV.mixer.setValue(id + '.y', y); } MV.mixer.tick(); };
window.r4 = (x) => Math.round(x * 1e4) / 1e4;
window.xf = (id) => ['x', 'y', 'rz', 'scale', 'opacity'].map(k => r4(MV.params.values[id + '.' + k]));
window.bf = (id) => ['x', 'y', 'rz', 'scale', 'opacity'].map(k => r4(MV.params.base[id + '.' + k]));
window.exact = () => ['o1', 'o2'].every(id => ['x', 'y', 'z', 'rx', 'ry', 'rz', 'scale', 'opacity'].every(k => MV.params.values[id + '.' + k] === MV.params.base[id + '.' + k]));
window.sv = (k, v) => MV.params.set('set0.' + k, v);
window.selTwo = () => { MV.layers.select(['o1', 'o2'], 'o2'); MV.mixer.tick(); };
window.setcard = () => document.querySelector('#groups .group[data-target=sel] .setcard');
true
"""
SET_CHECKS = [
    ("sets: ⌘A selects every layer showing, the Selection tab shows the Set card with its sliders, Esc lets go", FRAMES % ("""(() => { eval(%s); MV.mixer.setMode('perform'); hideAll(); MV.clips.show('o1'); MV.clips.show('o2'); setpos();
        document.activeElement.blur(); window.dispatchEvent(new KeyboardEvent('keydown', {key: 'a', metaKey: true, bubbles: true, cancelable: true})); MV.mixer.tick();
        const sel = MV.layers.selection().slice().sort(); const c = setcard(); const vis = !!c && !!c.offsetParent; const rows = c ? c.querySelectorAll('.setrows .row').length : 0;
        const a = [sel, MV.mixer.selected, vis, rows, MV.sets.active, MV.sets.temp.slice().sort()];
        key('Escape'); MV.mixer.tick(); return a.concat([MV.layers.selection(), MV.sets.temp]); })()""" % json.dumps(SET_HELPERS)),
     [["o1", "o2"], "sel", True, 12, "set0", ["o1", "o2"], [], []]),
    ("  ...Turn 90°: positions turn about the centre and each Rotate Z by 90; the layers' own values stay; back to 0 is exact", FRAMES % """(() => { setpos(); selTwo(); sv('turn', 90); MV.mixer.tick(); MV.mixer.tick();
        const a = [xf('o1'), xf('o2'), bf('o1'), bf('o2')]; sv('turn', 0); MV.mixer.tick(); return a.concat([exact()]); })()""",
     [[0.25, -0.75, 90, 0.4, 1], [-0.25, 1.25, 90, 0.4, 1], [-1, 0, 0, 0.4, 1], [1, 0.5, 0, 0.4, 1], True]),
    ("  ...Scale, Spread, Each size, Move, Opacity; Spin turns each in place", FRAMES % """(() => { setpos(); selTwo(); const out = [];
        for (const [k, v] of [['scale', 2], ['spread', 2], ['each', 2], ['mx', 0.5], ['opacity', 0.5], ['spin', 45]]) { sv(k, v); if (k === 'mx') sv('my', -0.5); MV.mixer.tick(); out.push(xf('o1')); MV.sets.reset('set0'); MV.mixer.tick(); }
        out.push(xf('o2'), exact()); return out; })()""",
     [[-2, -0.25, 0, 0.8, 1], [-2, -0.25, 0, 0.4, 1], [-1, 0, 0, 0.8, 1], [-0.5, -0.5, 0, 0.4, 1], [-1, 0, 0, 0.4, 0.5], [-1, 0, 45, 0.4, 1], [1, 0.5, 0, 0.4, 1], True]),
    ("  ...an LFO on a member's X and the set's Move add up; Stagger spreads an LFO on Turn across the members", FRAMES % """(() => { setpos(); selTwo(); MV.mod.manual = true;
        MV.params.set('lfo1.shape', 4); MV.mod.reset(1); MV.mod.addTarget(1, {k: 'id', v: 'o1.x', depth: 0.1, pol: 'c'}); MV.mod.step(0); const a = MV.params.values['o1.x'];
        sv('mx', 0.5); MV.mod.step(0); const b = MV.params.values['o1.x']; sv('mx', 0); MV.mod.removeTarget(1, 0); MV.params.reset('lfo1.shape');
        MV.mod.reset(1); MV.mod.addTarget(1, {k: 'id', v: 'set0.turn', depth: 0.2, pol: 'c'}); MV.mod.step(0); const same = [r4(MV.params.values['o1.rz']), r4(MV.params.values['o2.rz'])];
        sv('stagger', 0.5); MV.mod.step(0); const st = [r4(MV.params.values['o1.rz']), MV.params.values['o2.rz'] < -1];
        MV.mod.removeTarget(1, 0); MV.sets.reset('set0'); MV.mod.manual = false; MV.mixer.tick(); MV.mixer.tick();
        return [a !== MV.params.base['o1.x'], r4(b - a), MV.params.base['o1.x'], same, st, exact()]; })()""",
     [True, 0.5, -1, [0, 0], [0, True], True]),
    ("  ...Keep as set: Set 1, listed under Layers, nothing moves, the selection's set back at rest; picked again from the list", FRAMES % """(() => { setpos(); selTwo(); sv('turn', 30); MV.mixer.tick();
        const before = xf('o1'); setcard().querySelector('.fxhead .btn').click(); MV.mixer.tick(); MV.mixer.tick();
        const l = MV.sets.list; const a = [l.map(s => [s.id, s.name, s.members.slice().sort()]), MV.params.base['set1.turn'], MV.params.base['set0.turn'], JSON.stringify(xf('o1')) === JSON.stringify(before), MV.sets.active,
          document.querySelectorAll('#layers .setrow').length, setcard().querySelector('.fxhead b').textContent];
        MV.layers.select([]); MV.mixer.tick(); const gone = JSON.stringify(xf('o1')) === JSON.stringify(before); document.querySelector('#layers .setrow .setname').click(); MV.mixer.tick();
        return a.concat([gone, MV.layers.selection().slice().sort(), MV.sets.active]); })()""",
     [[["set1", "Set 1", ["o1", "o2"]]], 30, 0, True, "set1", 1, "Set 1 · 2 layers", True, ["o1", "o2"], "set1"]),
    ("  ...saved: the set and its slider", WAIT % """(() => { const o = JSON.parse(localStorage.getItem('mv.mixer.v1')); return o.opts.sets && o.opts.sets.list[0].id === 'set1' && o.values['set1.turn'] === 30; })()""", True),
    ("  ...Apply bakes it into the layers' own values and resets the set; Undo apply puts it back", FRAMES % """(() => { MV.mixer.tick(); const eff = xf('o1');
        Array.from(setcard().querySelectorAll('.fxhead .btn')).find(b => b.textContent === 'Apply').click(); MV.mixer.tick(); MV.mixer.tick();
        const a = [JSON.stringify(bf('o1')) === JSON.stringify(eff), JSON.stringify(xf('o1')) === JSON.stringify(eff), MV.params.base['set1.turn'], exact(), MV.sets.canUndo];
        MV.sets.undoApply(); MV.mixer.tick(); return a.concat([bf('o1'), MV.params.base['set1.turn']]); })()""",
     [True, True, 0, True, True, [-1, 0, 0, 0.4, 1], 30]),
    ("  ...an effect for the set: one on every member, its sliders on the set card move all the copies together", FRAMES % """(() => { MV.sets.reset('set1'); MV.mixer.tick();
        const f = MV.sets.linkEffect('set1', 'kaleido'); const cp = (id) => MV.effects.chain(id).find(x => x.type === 'kaleido'); const sid = MV.sets.fxId('set1', f.k, 'segments');
        MV.params.set(sid, 10); MV.mixer.tick(); const c1 = cp('o1').ids.param('segments'), c2 = cp('o2').ids.param('segments');
        const a = [!!cp('o1') && !!cp('o2'), !!document.getElementById('p-' + sid), MV.params.values[c1], MV.params.values[c2], MV.params.base[c1], MV.arr.label(sid)];
        MV.sets.unlinkEffect('set1', f.k); MV.mixer.tick(); return a.concat([!!cp('o1') || !!cp('o2'), !!MV.params.specs[sid]]); })()""",
     [True, True, 10, 10, 6, "Set 1 Kaleidoscope Segments", False, False]),
    ("  ...a set slider is MIDI-learnable", """(() => { MV.midi.toggleLearn('set1.turn'); MV.midi.inject('Test Knobs', [0xb0, 31, 64]); MV.midi.inject('Test Knobs', [0xb0, 31, 127]);
        const a = [MV.midi.describe('set1.turn'), MV.params.base['set1.turn']]; MV.midi.unmap('set1.turn'); MV.params.reset('set1.turn'); return a.concat([MV.midi.describe('set1.turn')]); })()""",
     ["Test Knobs: CC 31 (ch 1)", 360, ""]),
    ("  ...an armed arrangement records a set slider as a lane", WAIT % """(window._sr0 || (window._sr0 = (MV.arr.toggleRecord(), 1)), MV.arr.recording && MV.audio.time > 0.3
        && (window._srt || (window._srt = (MV.mixer.setValue('set1.turn', 45), MV.audio.time))) && MV.audio.time > _srt + 0.6)""", True),
    ("  ...the lane", """(() => { MV.arr.toggleRecord(); MV.audio.pause(); const a = [Object.keys(MV.arr.data.lanes).includes('set1.turn'), MV.arr.value('set1.turn', _srt + 0.3), MV.arr.label('set1.turn')];
        MV.arr.load({blocks: [], lanes: {}}); MV.audio.seek(0); MV.params.reset('set1.turn'); return a; })()""", [True, 45, "Set 1 Turn"]),
    ("  ...in arrangement files (save / load), renamed, members taken out and added", FRAMES % """(() => { MV.params.set('set1.spin', 20); const d = JSON.parse(JSON.stringify(MV.sets.save()));
        MV.params.reset('set1.spin'); MV.sets.load(d); MV.sets.rename('set1', 'Pair'); MV.sets.dropMembers('set1', ['o2']); const a = [MV.params.base['set1.spin'], MV.sets.list[0].name, MV.sets.list[0].members];
        MV.sets.addMembers('set1', ['o2']); MV.params.reset('set1.spin'); return a.concat([MV.sets.list[0].members.length, MV.arr.label('set1.turn')]); })()""", [20, "Pair", ["o1"], 2, "Pair Turn"]),
    ("  ...a moved selection set is kept when the selection changes (nothing jumps back); delete puts the layers back", FRAMES % """(() => { MV.layers.select(['o1'], 'o1'); MV.mixer.tick();
        MV.layers.select(['o2', 'o1'], 'o1'); MV.mixer.tick(); const a0 = MV.sets.active; MV.layers.select([]); MV.mixer.tick(); MV.layers.toggle('o1'); MV.layers.toggle('o2'); MV.mixer.tick();
        const act = MV.sets.active; MV.sets.dropMembers('set1', ['o2']); MV.mixer.tick(); const act2 = MV.sets.active; sv('turn', 90); MV.mixer.tick(); const moved = xf('o1');
        MV.layers.select(['o1'], 'o1'); MV.mixer.tick(); MV.mixer.tick();
        const l = MV.sets.list; const a = [a0, act, act2, l.length, JSON.stringify(xf('o1')) === JSON.stringify(moved), MV.params.base['set0.turn']];
        for (const s of l) MV.sets.remove(s.id); MV.mixer.tick(); MV.mixer.tick(); return a.concat([MV.sets.list.length, exact(), document.querySelectorAll('#layers .setrow').length]); })()""",
     ["set1", "set1", "set0", 2, True, 0, 0, True, 0]),
    ("  ...New clears sets (their opts are named in session.js's rules; their sliders go with the other values)", """[MV.session.keeps('sets'), MV.session.keeps('sets.next'), MV.session.keepsValue('set1.turn'),
        MV.session.rules.some(r => r.key instanceof RegExp && r.key.test('sets') && r.key.test('sets.next') && !r.keep)]""", [False, False, False, True]),
    ("  ...tidy", FRAMES % "(() => { MV.layers.select([]); setpos(); for (const id of ['o1', 'o2']) MV.clips.resetTransform(id); hideAll(); MV.mixer.tick(); return [MV.sets.list.length, MV.sets.temp.length]; })()", [0, 0]),
]
SET_RELOAD_CHECKS = [
    ("sets: a kept set lasts through a reload", WAIT % """(window._sk || (window._sk = MV.sets.create(['o1', 'o2'], 'Keepers'), MV.mixer.setValue(_sk + '.turn', 30), 1),
        (() => { const o = JSON.parse(localStorage.getItem('mv.mixer.v1')); return o.opts.sets && o.opts.sets.list.some(s => s.name === 'Keepers') && o.values[_sk + '.turn'] === 30; })())""", True),
    ("  ...reload", "RELOAD", True),
    ("  ...still there, its slider too; the selection's set at rest", """(() => { const s = MV.sets.list.find(x => x.name === 'Keepers'); const a = [!!s && s.members, s && MV.params.base[s.id + '.turn'], MV.params.base['set0.turn'], !!document.querySelector('#layers .setrow')];
        if (s) MV.sets.remove(s.id); return a; })()""", [["o1", "o2"], 30, 0, True]),
]

CLIP_CHECKS = [
    # Play / Pause above (with and without Live) leave the transport either way; clips run
    # while it plays (with no song, the silent clock), so start it.
    ("the transport plays", "(MV.params.setOpt('link.transport', false), MV.audio.play(), MV.audio.playing)", True),
    # pads are slots: each pad with a clip owns one object in the 3D scene
    ("two clips fill pads 1 and 2, each with an object; the first shows by itself", """(MV.params.setOpt('objs.next', 1), MV.mixer.takeFiles([vid('red')]), MV.mixer.takeFiles([vid('blue')]),
        [MV.clips.pads[0].clip, MV.clips.pads[1].clip, oid(0), oid(1), document.querySelectorAll('.pad.empty').length, MV.clips.shownIds(), MV.effects.targets])""",
     ["red.mp4", "blue.mp4", "o1", "o2", 14, ["o1"], ["mix", "o1", "o2"]]),
    ("clips decode and play", WAIT % "obj(0).video.currentTime > 0.1", True),
    ("pad thumbnails show their clips", WAIT % """[0, 1].every(i => { const c = pad(i).querySelector('canvas.thumb'); if (c.hidden) return false;
        const px = c.getContext('2d').getImageData(64, 36, 1, 1).data; return i ? px[2] > 200 && px[0] < 40 : px[0] > 200 && px[2] < 40; })""", True),
    ("pressing pad 2 shows its object, lights the pad and opens the Object tab", FRAMES % """(press(1), MV.mixer.tick(), [shownNow(1), pad(1).classList.contains('lit'),
        getComputedStyle(pad(1).querySelector('.peye')).display !== 'none', MV.mixer.selected, MV.clips.selectedPad, MV.clips.selectedObject,
        !!document.querySelector('#groups .group:not([hidden]) .padcard')])""",
     [True, True, True, "o2", 1, "o2", True]),
    ("  ...the Object tab: Pad, Transform, Frame, Look, then its (empty) chain; the breadcrumb names it", """(() => {
        const g = document.querySelector('#groups .group:not([hidden])');
        return [Array.from(g.querySelectorAll(':scope > .fxcard')).map(c => c.querySelector('.fxhead b').textContent), document.getElementById('targetName').textContent,
          document.getElementById('crumbCard').textContent, !!g.querySelector('[id="p-o2.z"]'), !!g.querySelector('.map canvas'), !!g.querySelector('[id="blend-o2"]'),
          document.querySelector('#targets [data-tab=obj]').classList.contains('on')]; })()""",
     [["Pad 2", "Transform", "Shape", "Frame", "Look"], "Object 2 · blue.mp4", "Transform", True, True, True, True]),
    ("  ...pressing it again hides it", FRAMES % "(press(1), MV.mixer.tick(), [shownNow(1), pad(1).classList.contains('lit'), shownNow(0)])", [False, False, True]),
    ("Shift-press starts a showing slot over without hiding it", """(() => { const o = obj(0); o.video.currentTime = 1.5; press(0, {shiftKey: true});
        return [shownNow(0), o.video.currentTime < 0.5]; })()""", [True, True]),
    ("clicking a pad's number selects it without showing or hiding", """(pad(1).querySelector('.pnum').dispatchEvent(new PointerEvent('pointerdown', {bubbles: true})),
        [MV.clips.selectedPad, shownNow(1), shownNow(0)])""", [1, False, True]),
    # the picture, with Feedback off everywhere: red is object 1, blue object 2, both 2D layers at z = 0 (blue shown later, so on top)
    ("one object at z = 0 fills the picture, as a clip did before", FRAMES % "(MV.params.setOpt('fx.master', false), MV.mixer.tick(), [rgb(), rgbAt(3, 3), rgbAt(1276, 716)])",
     [[255, 0, 0], [255, 0, 0], [255, 0, 0]]),
    ("a newly shown object goes on top: blue in front", FRAMES % "(MV.clips.show('o2'), MV.mixer.tick(), [MV.mixer.values['o2.z'], rgb(), MV.mixer.fx.drawn(), MV.layers.is3d('o2')])",
     [0, [0, 0, 255], ["o1", "o2"], False]),
    ("  ...as 3D layers, push blue behind red and red covers it, drawn back to front", FRAMES % "(MV.layers.set3d('o1', true), MV.layers.set3d('o2', true), MV.mixer.setValue('o2.z', -0.5), MV.mixer.tick(), [rgb(), MV.mixer.fx.drawn()])",
     [[255, 0, 0], ["o2", "o1"]]),
    ("  ...nearer but small, blue covers only its own part", FRAMES % """(MV.mixer.setValue('o2.z', 0.5), MV.mixer.setValue('o2.scale', 0.3), MV.mixer.tick(),
        [rgb(), rgbAt(40, 40)])""", [[0, 0, 255], [255, 0, 0]]),
    ("  ...tidy", "(MV.params.reset('o2.z'), MV.params.reset('o2.scale'), MV.layers.set3d('o1', false), MV.layers.set3d('o2', false), [MV.mixer.values['o2.z'], MV.mixer.values['o2.scale']])", [0, 1]),
    ("add blend gives magenta", FRAMES % """(document.getElementById('blend-o2').value = 1, document.getElementById('blend-o2').dispatchEvent(new Event('change')),
        MV.mixer.tick(), [MV.params.opt('o2.blend'), rgb()])""", [1, [255, 0, 255]]),
    ("  ...multiply gives black, lighten magenta again", FRAMES % """(MV.params.setOpt('o2.blend', 3), MV.mixer.tick(), (a => (MV.params.setOpt('o2.blend', 5), MV.mixer.tick(), [a, rgb()]))(rgb()))""",
     [[0, 0, 0], [255, 0, 255]]),
    ("brightness to zero blacks object 1 out", FRAMES % "(MV.params.setOpt('o2.blend', 1), MV.mixer.setValue('o1.bright', 0), MV.mixer.tick(), rgb())", [0, 0, 255]),
    ("saturation to zero greys object 2", FRAMES % "(MV.mixer.setValue('o2.sat', 0), MV.mixer.setValue('o2.bright', 2), MV.mixer.tick(), (c => c[0] === c[1] && c[1] === c[2] && c[0] > 5 && c[0] < 60)(rgb()))", True),
    ("  ...restore", "(['o1.bright', 'o2.bright', 'o2.sat'].forEach(id => MV.params.reset(id)), MV.params.setOpt('o2.blend', 0), null)", None),
    ("opacity: blue at half over red", FRAMES % "(MV.mixer.setValue('o2.opacity', 0.5), MV.mixer.tick(), (c => [c[0] > 100 && c[0] < 160, c[1], c[2] > 100 && c[2] < 160])(rgb()))",
     [True, 0, True]),
    ("  ...restore", "(MV.params.reset('o2.opacity'), MV.clips.hide('o2'), null)", None),
    # effects on real clips: red alone (object 1)
    ("transform on the mix moves the picture: a corner goes black", """(MV.effects.add('mix', 'transform'), MV.mixer.setValue('transform1.scale', 0.5), null)""", None),
    ("  ...corner black, centre red", FRAMES % "[rgbAt(4, 4), rgb()]", [[0, 0, 0], [255, 0, 0]]),
    ("  ...moved right, the centre is off its edge", FRAMES % "(MV.mixer.setValue('transform1.x', 0.5), MV.mixer.tick(), [rgb(), rgbAt(1120, 360)])", [[0, 0, 0], [255, 0, 0]]),
    ("  ...repeat edges fill it again", FRAMES % "(MV.mixer.setValue('transform1.tile', 1), MV.mixer.tick(), [rgb(), rgbAt(4, 4)])", [[255, 0, 0], [255, 0, 0]]),
    ("  ...tidy", "(MV.effects.remove('mix', 'transform1'), MV.effects.chain('mix').length)", 2),
    ("a luma key on object 2 shows object 1 behind it", FRAMES % "(MV.clips.show('o2'), MV.effects.add('o2', 'key'), MV.mixer.setValue('o2.key1.threshold', 0.9), MV.mixer.tick(), rgb())",
     [255, 0, 0]),
    ("  ...inverted it keeps the dark blue", FRAMES % "(MV.mixer.setValue('o2.key1.invert', 1), MV.mixer.tick(), rgb())", [0, 0, 255]),
    ("  ...on the mix a luma key shows black", FRAMES % "(MV.effects.remove('o2', 'key1'), MV.effects.add('mix', 'key'), MV.mixer.setValue('key1.threshold', 0.9), MV.mixer.tick(), rgb())", [0, 0, 0]),
    ("  ...tidy", "(MV.effects.remove('mix', 'key1'), [MV.effects.chain('mix').length, MV.effects.chain('o2').length])", [2, 0]),
    ("an object has its own chain, run before the composite", FRAMES % """(() => { MV.clips.selectPad(0); const k = MV.effects.add('o2', 'wave'); MV.mixer.tick();
        const g = document.querySelector('#groups .group[data-target=o2]');
        const r = [k.ids.param('amount'), Array.from(g.querySelectorAll(':scope > .fxcard')).map(c => c.querySelector('.fxhead b').textContent), MV.arr.label('o2.wave1.amount'),
          !!document.getElementById('p-o2.wave1.amount'), MV.mixer.fx.ran('o2')];
        MV.effects.remove('o2', 'wave1'); return r.concat([MV.effects.chain('o2').length]); })()""",
     ["o2.wave1.amount", ["Transform", "Shape", "Frame", "Look", "Wave"], "Object 2 Wave Amount", True, ["o2:wave1"], 0]),
    # feedback on one object only: decay 1 and mix 1 freeze that object's buffer at black
    ("feedback on object 1 only changes object 1", FRAMES % """(MV.params.setOpt('o2.blend', 1), MV.effects.add('o1', 'feedback'), MV.mixer.setValue('o1.feedback1.mix', 1),
        MV.mixer.tick(), [MV.params.opt('o1.feedback1.on'), rgb()])""", [True, [0, 0, 255]]),
    ("  ...off again: magenta", FRAMES % "(MV.effects.remove('o1', 'feedback1'), MV.mixer.tick(), rgb())", [255, 0, 255]),
    ("a fader maps to an object's opacity", """(MV.midi.toggleLearn('o1.opacity'), MV.midi.inject('Test Knobs', [0xb0, 2, 0]), MV.mixer.values['o1.opacity'])""", 0),
    ("tidy", "(MV.midi.inject('Test Knobs', [0xb0, 2, 127]), MV.midi.unmap('o1.opacity'), MV.params.setOpt('o2.blend', 0), MV.mixer.values['o1.opacity'])", 1),
    # pads on MIDI notes: pad k answers to note 36 + k until it learns its own
    ("note 37 shows pad 2's object", FRAMES % "(MV.clips.hide('o2'), MV.midi.inject('Test Keys', [0x90, 37, 100]), MV.mixer.tick(), [shownNow(1), pad(1).classList.contains('lit')])", [True, True]),
    ("  ...and again hides it", FRAMES % "(MV.midi.inject('Test Keys', [0x90, 37, 100]), MV.mixer.tick(), [shownNow(1), pad(1).classList.contains('lit')])", [False, False]),
    ("gate mode shows it while the note is held", """(MV.clips.selectPad(1), btn('Gate').click(), MV.midi.inject('Test Keys', [0x90, 37, 100]), [MV.clips.pads[1].mode, shownNow(1)])""", ["gate", True]),
    ("  ...and hides it on note off", "(MV.midi.inject('Test Keys', [0x80, 37, 0]), shownNow(1))", False),
    ("  ...note on with velocity 0 counts as off too", "(MV.midi.inject('Test Keys', [0x90, 37, 100]), MV.midi.inject('Test Keys', [0x90, 37, 0]), shownNow(1))", False),
    ("  ...and a held mouse press likewise", """(press(1), (l => (pad(1).dispatchEvent(new PointerEvent('pointerup', {bubbles: true})), [l, shownNow(1)]))(shownNow(1)))""", [True, False]),
    ("loop mode ignores note off", "(btn('Loop').click(), MV.midi.inject('Test Keys', [0x90, 37, 100]), MV.midi.inject('Test Keys', [0x80, 37, 0]), shownNow(1))", True),
    ("a pad learns its own note", """(MV.midi.toggleLearn('pad.2'), MV.midi.inject('Test Keys', [0x90, 50, 100]),
        [MV.midi.describe('pad.2'), document.querySelector('.padcard .pnote').textContent])""", ["Test Keys: note 50 (ch 1)", "note 50 (learned)"]),
    ("  ...which replaces the default", """(MV.clips.hide('o2'), MV.midi.inject('Test Keys', [0x90, 37, 100]), (a => (MV.midi.inject('Test Keys', [0x90, 50, 100]),
        [a, shownNow(1)]))(shownNow(1)))""", [False, True]),
    ("  ...until unmapped", "(MV.midi.toggleLearn('pad.2'), MV.clips.hide('o2'), MV.clips.note(37))", "pad.2"),
    # the region, set in the pad's card while it shows
    ("in / out on a showing pad", """(() => { const o = obj(0); MV.clips.selectPad(0); o.video.currentTime = 0.5; btn('In').click();
        o.video.currentTime = 1.0; btn('Out').click(); const p = MV.clips.pads[0]; return [p.in, p.out, o.in, o.out]; })()""", [0.5, 1, 0.5, 1]),
    ("playback stays inside the loop", """new Promise(r => { const o = obj(0); let n = 0, lo = 9, hi = 0;
        const id = setInterval(() => { MV.mixer.tick(); const t = o.video.currentTime; lo = Math.min(lo, t); hi = Math.max(hi, t);
          if (++n > 90) { clearInterval(id); r([lo >= 0.44, hi <= 1.15, hi - lo > 0.2]); } }, 20); })""", [True, True, True]),
    ("the region is drawn on the card and along the pad, and pad 1 is lit", FRAMES % """[!document.querySelector('.padcard .pview .region').hidden, pad(0).querySelector('.preg').classList.contains('part'),
        pad(0).classList.contains('lit')]""", [True, True, True]),
    ("one-shot plays once, then hides (End: hide)", """new Promise(r => { const o = obj(0); btn('One-shot').click(); press(0); let n = 0;
        const id = setInterval(() => { MV.mixer.tick();
          if (!shownNow(0) || ++n > 150) { clearInterval(id); r([shownNow(0), o.video.currentTime >= 0.95, MV.clips.pads[0].end]); } }, 20); })""", [False, True, "hide"]),
    ("  ...with End: hold it holds its last frame", """new Promise(r => { const o = obj(0); const e = document.getElementById('padEnd'); e.value = 'hold'; e.dispatchEvent(new Event('change'));
        press(0); let n = 0;
        const id = setInterval(() => { MV.mixer.tick();
          if (!o.playing || ++n > 150) { clearInterval(id); r([shownNow(0), o.holding, o.video.currentTime >= 0.95]); } }, 20); })""", [True, True, True]),
    ("  ...and a press then hides it", "(press(0), shownNow(0))", False),
    ("  ...a press while it plays starts it over", """(o => (press(0), o.video.currentTime = 0.8, press(0), [shownNow(0), o.playing, o.video.currentTime < 0.7]))(obj(0))""", [True, True, True]),
    ("speed", WAIT % "(MV.clips.show('o2'), MV.mixer.setValue('o2.speed', 1), obj(1).video.playbackRate === 2)", True),
    ("transport pause holds every clip", WAIT % "(window._p || (window._p = (MV.mixer.togglePlay(), 1)), obj(1).video.paused && obj(1).playing)", True),
    ("transport play releases them", WAIT % "(window._q || (window._q = (MV.mixer.togglePlay(), 1)), !obj(1).video.paused)", True),
    ("the same file dropped again goes back on its pad, and shows while nothing else does", """(MV.mixer.setValue('o2.speed', 0), hideAll(), MV.mixer.takeFiles([vid('blue')]),
        [MV.clips.pads.filter(Boolean).length, shownNow(1), oid(1)])""", [2, True, "o2"]),
    # saving: pads keep their object ids, objects keep their sliders
    ("pads are saved with their objects", WAIT % """(p => p && p[0].clip === 'red.mp4' && p[0].in === 0.5 && p[0].mode === 'oneshot' && p[0].end === 'hold' && p[1].mode === 'loop'
        && p[0].obj === 'o1' && p[1].obj === 'o2' && !('ch' in p[0]))(JSON.parse(localStorage.getItem('mv.mixer.v1')).opts.pads)""", True),
    ("  ...an object's sliders are saved", WAIT % "((window._sx || (window._sx = (MV.mixer.setValue('o2.x', 0.4), 1))), (JSON.parse(localStorage.getItem('mv.mixer.v1')).values || {})['o2.x'] === 0.4)", True),
    ("pad layout round trip", """(() => { MV.params.reset('o2.x'); const saved = JSON.stringify(MV.params.opt('pads')); MV.clips.restorePads(JSON.parse(saved));
        return [JSON.stringify(MV.clips.pads) === saved, MV.clips.pads.length, MV.clips.objectIds(), MV.params.opt('objs.next')]; })()""", [True, 16, ["o1", "o2"], 3]),
    ("pads saved by the layer version get objects, with no error", """(() => { window._keep = MV.clips.pads.slice(0, 2).map(p => Object.assign({}, p));
        MV.clips.restorePads([{clip: 'red.mp4', in: 0, out: null, mode: 'loop', ch: 2}, {clip: 'blue.mp4', in: 0.5, out: null, mode: 'gate', ch: 0}, {clip: 5}]);
        const r = [MV.clips.pads.slice(0, 3).map(p => p && p.obj), MV.clips.pads.some(p => p && 'ch' in p), MV.clips.objectIds().length, MV.clips.pads[1].mode];
        MV.clips.restorePads(_keep.map(p => Object.assign({}, p))); return r.concat([MV.clips.objectIds()]); })()""",
     [["o3", "o4", None], False, 2, "gate", ["o1", "o2"]]),
    ("a pad whose file is not loaded is missing", FRAMES % """(() => { const list = JSON.parse(JSON.stringify(MV.params.opt('pads')));
        list[2] = {clip: 'gone.mp4', in: 0, out: null, mode: 'loop'}; MV.clips.restorePads(list); MV.clips.show('o1'); MV.mixer.tick();
        return [document.querySelectorAll('.pad.missing').length, pad(2).textContent.includes('gone.mp4'), pad(0).classList.contains('lit'), !!oid(2)]; })()""", [1, True, True, True]),
    ("  ...and plays again when the file comes back", FRAMES % """(MV.mixer.takeFiles([new File([vid('red')], 'gone.mp4', {type: 'video/mp4'})], {pad: 2}),
        [document.querySelectorAll('.pad.missing').length, MV.clips.pads.filter(Boolean).length])""", [0, 3]),
    ("  ...clearing a pad forgets its object, its sliders, chain and group", """(() => { const id = oid(2); MV.effects.add(id, 'wave'); MV.mixer.setValue(id + '.x', 1); MV.clips.clearPad(2);
        return [MV.clips.pads.filter(Boolean).length, MV.clips.objectIds().includes(id), !!MV.params.specs[id + '.x'], MV.effects.targets.includes(id),
          !!document.querySelector('#groups .group[data-target="' + id + '"]'), !!MV.params.specs[id + '.wave1.amount']]; })()""", [2, False, False, False, False, False]),
    ("a full grid grows by a row", """(() => { const list = Array.from({length: 16}, (_, i) => i < 2 ? MV.params.opt('pads')[i] : {clip: 'f' + i + '.mp4', in: 0, out: null, mode: 'loop'});
        MV.clips.restorePads(list); MV.mixer.takeFiles([new File([vid('red')], 'extra.mp4', {type: 'video/mp4'})]);
        const n = [MV.clips.pads.length, document.querySelectorAll('#pads .pad').length, MV.clips.pads[16].clip, MV.clips.objectIds().length];
        hideAll(); MV.clips.restorePads(list.slice(0, 2)); return n.concat(MV.clips.pads.length, [MV.clips.objectIds()]); })()""", [20, 20, "extra.mp4", 17, 16, ["o1", "o2"]]),
    ("a batch fills empty pads in name order", """(() => { const keep = MV.clips.pads.slice(0, 2).map(p => Object.assign({}, p));
        const list = keep.concat([null, {clip: 'held.mp4', in: 0, out: null, mode: 'loop'}]); MV.clips.restorePads(list);
        MV.mixer.takeFiles(['b10', 'b2', 'b1'].map(n => new File([vid('red')], n + '.mp4', {type: 'video/mp4'})));
        const got = MV.clips.pads.slice(0, 6).map(p => p && p.clip);
        hideAll(); MV.clips.restorePads(keep); return got; })()""",
     ["red.mp4", "blue.mp4", "b1.mp4", "held.mp4", "b2.mp4", "b10.mp4"]),
    ("a batch dropped again comes back in name order, each pad keeping its settings, object and learned note", """(() => { window._keep = MV.clips.pads.slice(0, 2).map(p => Object.assign({}, p));
        const f = (n) => new File([vid('red')], n, {type: 'video/mp4'});
        MV.clips.restorePads(_keep.concat([{clip: 'k10.mp4', in: 0.5, out: 1.5, mode: 'oneshot', after: 'none', loops: 1, obj: 'o20'}, null,
          {clip: 'k2.mp4', in: 0, out: null, mode: 'loop', after: 'none', loops: 1, obj: 'o21'}, null, {clip: 'k1.mp4', in: 0, out: null, mode: 'gate', after: 'next', loops: 3, obj: 'o22'}]));
        MV.midi.toggleLearn('pad.7'); MV.midi.inject('Test Keys', [0x90, 60, 100]); MV.midi.inject('Test Keys', [0x80, 60, 0]);
        MV.mixer.takeFiles(['k10.mp4', 'k2.mp4', 'k1.mp4'].map(f)); const P = MV.clips.pads;
        const r = [P.slice(0, 7).map(p => p && p.clip), [P[2].mode, P[2].after, P[2].loops, P[2].obj], [P[4].in, P[4].out, P[4].mode, P[4].obj], P[3].obj,
          MV.midi.describe('pad.3'), MV.midi.describe('pad.7')];
        MV.midi.toggleLearn('pad.3'); hideAll(); MV.clips.restorePads(_keep); return r; })()""",
     [["red.mp4", "blue.mp4", "k1.mp4", "k2.mp4", "k10.mp4", None, None], ["gate", "next", 3, "o22"], [0.5, 1.5, "oneshot", "o20"], "o21", "Test Keys: note 60 (ch 1)", ""]),
    # pages: 32 pads (Push's eight rows) at a time; drops land from the top-most free pad and are scrolled to
    ("a batch with one file far down the grid lands from the first empty pad, that file's pad keeping its object", """(() => {
        const f = (n) => new File([vid('red')], n, {type: 'video/mp4'}); const none = Array(10).fill(null);
        MV.clips.restorePads(_keep.concat(none, [{clip: 'z3.mp4', in: 0.5, out: null, mode: 'oneshot', after: 'none', loops: 1, obj: 'o40'}]));
        MV.mixer.takeFiles(['z3.mp4', 'z1.mp4', 'z2.mp4'].map(f)); const P = MV.clips.pads;
        return [P.slice(0, 6).map(p => p && p.clip), [P[4].obj, P[4].in, P[4].mode], P[12], document.getElementById('clipsNote').textContent]; })()""",
     [["red.mp4", "blue.mp4", "z1.mp4", "z2.mp4", "z3.mp4", None], ["o40", 0.5, "oneshot"], None, "3 clips on pads 3–5"]),
    ("  ...a batch landing past the first page turns to its page and scrolls the session to it", """(() => {
        const f = (n) => new File([vid('red')], n, {type: 'video/mp4'});
        window._fill = _keep.concat(Array.from({length: 40}, (_, i) => ({clip: 'f' + i + '.mp4', in: 0, out: null, mode: 'loop', obj: 'o' + (50 + i)})));
        MV.clips.restorePads(_fill); MV.mixer.setMode('perform'); document.getElementById('session').scrollTop = 0;
        MV.mixer.takeFiles(['y1.mp4', 'y2.mp4'].map(f));
        window._inView = (i) => { const a = pad(i).getBoundingClientRect(), b = document.getElementById('session').getBoundingClientRect();
          return a.height > 0 && a.top >= b.top - 1 && a.bottom <= b.bottom + 1 && a.top >= -1 && a.bottom <= innerHeight + 1; };
        return [MV.clips.pads[42].clip, MV.clips.pads[43].clip, MV.clips.page, document.getElementById('padPage').textContent, _inView(42), _inView(0),
          document.getElementById('clipsNote').textContent]; })()""",
     ["y1.mp4", "y2.mp4", 1, "Pads 33–64", True, False, "2 clips on pads 43–44"]),
    ("  ...▲ / ▼ and PageUp / PageDown turn the page, at most one empty page past the last clip; the page shown keeps its rows", """(() => {
        window.key = window.key || ((k, o) => window.dispatchEvent(new KeyboardEvent('keydown', Object.assign({key: k, bubbles: true}, o))));
        const s = document.getElementById('session'); const top = (i) => Math.round(pad(i).getBoundingClientRect().top - s.getBoundingClientRect().top);
        document.getElementById('padPageUp').click(); const a = [MV.clips.page, document.getElementById('padPage').textContent, s.scrollTop, _inView(0)];
        key('PageDown'); const b = [MV.clips.page, top(32), _inView(32)];
        key('PageDown'); const c = [MV.clips.page, MV.clips.pads.length >= 80, _inView(64), MV.params.opt('ui.padPage')];
        document.getElementById('padPageDown').click(); key('PageDown'); const d = MV.clips.page;
        MV.clips.clearPad(43); const e = [MV.clips.pads.length >= 80, MV.clips.page];
        const r = document.querySelector('input[type=range]'); r.dispatchEvent(new KeyboardEvent('keydown', {key: 'PageUp', bubbles: true})); const g = MV.clips.page;
        key('PageUp'); return [a, b, c, d, e, g, MV.clips.page, document.getElementById('padPage').textContent, !!MV.params.target('clips.pageUp'), !!MV.params.target('clips.pageDown'),
          !!document.querySelector('#clips .learn[data-learn="clips.pageUp"]'), !!document.querySelector('#clips .learn[data-learn="clips.pageDown"]')]; })()""",
     [[0, "Pads 1–32", 0, True], [1, 0, True], [2, True, True, 2], 2, [True, 2], 2, 1, "Pads 33–64", True, True, True, True]),
    ("  ...Push plays the page shown (pads, scene buttons, the card's note, lights); other controllers keep notes 36 up", """(() => {
        const U = 'Ableton Push 2 User Port'; MV.clips.addFiles([new File([vid('red')], 'x33.mp4', {type: 'video/mp4'})], {pad: 32}); hideAll();
        const notes = [92, 85, 68, 40].map(n => MV.clips.note(n, U)).concat(MV.clips.note(40, 'Test Keys'), MV.clips.cc(43, U), MV.clips.cc(41, U));
        MV.midi.inject(U, [0x90, 92, 100]); MV.midi.inject(U, [0x80, 92, 0]); MV.mixer.tick(); const shown = [shownNow(32), shownNow(0)]; hideAll();
        MV.clips.selectPad(32, true); const t = document.querySelector('.padcard .pnote').title;
        const lo = MV.midi.fakeOutput(U); const at92 = () => { lo.sent.length = 0; MV.midi.tick(); const m = lo.sent.filter(x => (x[0] & 0xf0) === 0x90 && x[1] === 92); return m.length ? m[m.length - 1][2] : 'unsent'; };
        at92(); MV.clips.setPage(0); const l0 = at92(); MV.clips.setPage(2); const l2 = at92(); MV.clips.setPage(0); MV.midi.fakeOutput(U, false);
        const back = [MV.clips.note(92, U), MV.clips.cc(43, U)]; MV.clips.selectPad(32, true);
        return [notes, shown, /note 92 \\(row 1 from the top/.test(t), l0 > 0, l2, back, /Not on Push/.test(document.querySelector('.padcard .pnote').title),
          MV.push2.cc(46, U), MV.push2.cc(47, U)]; })()""",
     [["pad.33", "pad.38", "pad.45", None, "pad.5", "scene.9", "scene.11"], [True, False], True, True, 0, ["pad.1", "scene.1"], True, "clips.pageUp", "clips.pageDown"]),
    ("  ...tidy: page 1, sixteen pads", "(hideAll(), MV.clips.setPage(0), MV.clips.restorePads(_keep), MV.clips.selectPad(0, true), [MV.clips.page, MV.clips.pads.length, MV.params.opt('ui.padPage')])", [0, 16, 0]),
    ("a video dropped on a pad replaces its clip and keeps its object", """(() => { MV.mixer.takeFiles([new File([vid('blue')], 'col.mp4', {type: 'video/mp4'})], {pad: 1});
        const r = [MV.clips.pads[1].clip, MV.clips.pads[1].obj, obj(1).name || 'hidden'];
        hideAll(); MV.clips.restorePads(_keep); return r; })()""", ["col.mp4", "o2", "col.mp4"]),
    ("another video on a pad (Load…) keeps its region, mode, follow action and object settings", """(() => { const p = MV.clips.pads[1];
        Object.assign(p, {in: 0.5, out: 1.5, mode: 'pingpong', after: 'next', loops: 3}); MV.mixer.setValue('o2.x', 1.5); MV.mixer.setValue('o2.frame.on', 1);
        MV.clips.addFiles([new File([vid('ramp')], 'ramp2.mp4', {type: 'video/mp4'})], {pad: 1}); const q = MV.clips.pads[1];
        return [q.clip, q.in, q.out, q.mode, q.after, q.loops, q.obj, MV.mixer.values['o2.x'], MV.mixer.values['o2.frame.on'], JSON.parse(JSON.stringify(MV.params.opt('pads')[1])).mode]; })()""",
     ["ramp2.mp4", 0.5, 1.5, "pingpong", "next", 3, "o2", 1.5, 1, "pingpong"]),
    ("  ...a region past a shorter clip's end is fitted to it once its length is known", WAIT % """(window._fit || (window._fit = (Object.assign(MV.clips.pads[1], {in: 1, out: 3.5}),
        MV.clips.addFiles([new File([vid('red')], 'short.mp4', {type: 'video/mp4'})], {pad: 1}), 1)),
        MV.clips.pads[1].clip === 'short.mp4' && MV.clips.pads[1].in === 1 && MV.clips.pads[1].out === null && MV.params.opt('pads')[1].out === null)""", True),
    ("  ...and an in point past its end gives the whole clip", WAIT % """(window._fit2 || (window._fit2 = (Object.assign(MV.clips.pads[1], {in: 3, out: null}),
        MV.clips.addFiles([new File([vid('red')], 'short2.mp4', {type: 'video/mp4'})], {pad: 1}), 1)),
        MV.clips.pads[1].in === 0 && MV.clips.pads[1].out === null && MV.clips.pads[1].mode === 'pingpong')""", True),
    ("  ...tidy", "(hideAll(), MV.params.reset('o2.x'), MV.params.reset('o2.frame.on'), MV.clips.restorePads(_keep), MV.clips.pads[1].clip)", "blue.mp4"),
    # A seek the browser never finishes used to freeze an object until a loop point moved.
    ("a video stuck mid-seek is kicked and plays again", WAIT % """(window._st || (window._st = (() => {
        hideAll(); MV.clips.showPad(0); MV.mixer.tick();
        const o = MV.clips.object(MV.clips.pads[0].obj), v = o.video;
        Object.defineProperty(v, 'seeking', { get: () => true, configurable: true });
        return { v, n: MV.clips.stalls, t0: performance.now() }; })()),
        performance.now() - _st.t0 > 1500 && MV.clips.stalls > _st.n && (delete _st.v.seeking, true))""", True),
    ("  ...and then its time runs on", WAIT.replace("8000", "20000") % """(window._st2 || (window._st2 = { t: _st.v.currentTime, n: MV.clips.stalls }),
        Math.abs(_st.v.currentTime - _st2.t) > 0.05)""", True),
    ("  ...a normal playing video is never kicked", FRAMES % "(window._st3 = MV.clips.stalls, 0)", 0),
    ("  ...still none after 3 s", """new Promise(r => { const n = MV.clips.stalls; let k = 0; const id = setInterval(() => { MV.mixer.tick(); if (++k >= 150) { clearInterval(id); r(MV.clips.stalls - n); } }, 20); })""", 0),
    ("  ...tidy", "(hideAll(), delete window._st, delete window._st2, 1)", 1),
    ("Sort A–Z packs the pads in name order; objects travel with their pads, the selected pad follows its clip", FRAMES % """(() => {
        MV.clips.restorePads(_keep.map(p => Object.assign({}, p)).concat([null, {clip: 's10.mp4', in: 0.2, out: null, mode: 'oneshot', obj: 'o30'}, {clip: 's2.mp4', in: 0, out: null, mode: 'loop', obj: 'o31'},
          {clip: 'a.mp4', in: 0, out: null, mode: 'loop', obj: 'o32'}]));
        MV.clips.selectPad(3); document.getElementById('sortPads').click(); MV.mixer.tick(); const P = MV.clips.pads;
        const r = [P.slice(0, 6).map(p => p && p.clip), P.slice(0, 5).map(p => p.obj), [P[4].in, P[4].mode], MV.clips.selectedPad,
          pad(0).style.getPropertyValue('--c') === MV.colours.css(MV.colours.keyOf('o32'))];
        MV.clips.restorePads(_keep.map(p => Object.assign({}, p))); MV.clips.launchScene(0); MV.clips.selectPad(0); return r; })()""",
     [["a.mp4", "blue.mp4", "red.mp4", "s2.mp4", "s10.mp4", None], ["o32", "o2", "o1", "o31", "o30"], [0.2, "oneshot"], 4, True]),
    ("region grips: dragging In and Out sets a showing pad's region and its object's at once, with the time shown", """(() => {
        const p = MV.clips.pads[0]; p.in = 0; p.out = null; p.mode = 'loop'; MV.clips.selectPad(0); MV.clips.showPad(0); MV.mixer.tick();
        const view = document.querySelector('.padcard .pview'); const r = view.getBoundingClientRect(); const tip = document.querySelector('.padcard .rtip');
        const ev = (el, type, f) => el.dispatchEvent(new PointerEvent(type, {clientX: r.left + r.width * f, clientY: r.top + 10, pointerId: 1, bubbles: true}));
        const gi = document.querySelector('.padcard .rgrip.in'), go = document.querySelector('.padcard .rgrip.out');
        ev(gi, 'pointerdown', 0); ev(gi, 'pointermove', 0.25); const shown = [!tip.hidden, tip.textContent]; ev(gi, 'pointerup', 0.25);
        ev(go, 'pointerdown', 1); ev(go, 'pointermove', 0.75); ev(go, 'pointerup', 0.75); const c = obj(0);
        return [p.in.toFixed(2), p.out.toFixed(2), c.in.toFixed(2), c.out.toFixed(2), shown, tip.hidden, getComputedStyle(gi).cursor]; })()""",
     ["0.50", "1.50", "0.50", "1.50", [True, "0:00.5"], True, "ew-resize"]),
    ("  ...the bar under the preview moves the region whole, and the pad shows it along its bottom", """(() => {
        const bar = document.querySelector('.padcard .rbar'); const r = bar.getBoundingClientRect();
        const ev = (type, f) => bar.dispatchEvent(new PointerEvent(type, {clientX: r.left + r.width * f, clientY: r.top + 4, pointerId: 1, bubbles: true}));
        ev('pointerdown', 0.5); ev('pointermove', 0.6); ev('pointerup', 0.6); const p = MV.clips.pads[0], c = obj(0); const reg = pad(0).querySelector('.preg');
        const a = [p.in.toFixed(2), p.out.toFixed(2), c.in.toFixed(2), reg.classList.contains('part'), reg.style.left];
        ev('pointerdown', 0.5); ev('pointermove', 1.2); ev('pointerup', 1.2); a.push(p.in.toFixed(2), p.out);
        btn('All').click(); return a.concat(reg.classList.contains('part')); })()""",
     ["0.70", "1.70", "0.70", True, "35%", "1.00", None, False]),
    ("pads drag out to the arrangement: clip, region, mode, object", """(() => { const dt = new DataTransfer(); pad(0).dispatchEvent(new DragEvent('dragstart', {dataTransfer: dt, bubbles: true}));
        pad(0).dispatchEvent(new DragEvent('dragend', {bubbles: true})); const d = MV.clips.dragData(0); const got = JSON.parse(dt.getData('application/x-mv-clip') || 'null');
        const round = (o) => o && Object.assign({}, o, {out: Math.round(o.out * 10) / 10});
        return [round(d), JSON.stringify(round(got)) === JSON.stringify(round(d)), dt.getData('text/plain'), pad(0).draggable, pad(10).draggable, MV.clips.dragData(10)]; })()""",
     [{"clip": "red.mp4", "in": 0, "out": 2, "mode": "loop", "obj": "o1", "pad": 0}, True, "red.mp4", True, False, None]),
    ("  ...and the page ignores a drop that carries no files", """(() => { const dt = new DataTransfer(); dt.setData('application/x-mv-clip', JSON.stringify(MV.clips.dragData(0)));
        const before = JSON.stringify(MV.clips.pads); document.getElementById('stage').dispatchEvent(new DragEvent('drop', {dataTransfer: dt, bubbles: true, cancelable: true}));
        return JSON.stringify(MV.clips.pads) === before; })()""", True),
    # Push in User mode, scenes and the preview
    ("Push note 92 shows pad 1", FRAMES % """(MV.clips.hide('o1'), MV.midi.inject('Ableton Push 2 User Port', [0x90, 92, 100]), MV.midi.inject('Ableton Push 2 User Port', [0x80, 92, 0]),
        MV.mixer.tick(), [shownNow(0), pad(0).classList.contains('lit')])""", [True, True]),
    ("Push Live Port: a pad note plays only while the screen is held, lit in its slot's colour", """new Promise(r => { MV.midi.fakeSysex(true);
        const L = 'Ableton Push 2 Live Port'; const lo = MV.midi.fakeOutput(L); MV.clips.hide('o1'); MV.midi.inject(L, [0x90, 92, 100]); MV.midi.inject(L, [0x80, 92, 0]);
        const before = shownNow(0); const d = _usb(false);
        MV.push2.fake(d).then(() => { MV.midi.inject(L, [0x90, 92, 100]); MV.midi.inject(L, [0x80, 92, 0]); for (let i = 0; i < 12; i++) MV.mixer.tick();
          const last = {}; for (const m of lo.sent) if (m.length === 3) last[m[0] + ':' + m[1]] = m[2];
          const res = [before, shownNow(0), last['144:92'], MV.colours.pushSlots['0'].bright];
          MV.push2.disconnect().then(() => { MV.midi.fakeOutput(L, false); MV.midi.fakeSysex(null); r(res); }); }); })""",
     [False, True, 1, 1]),
    ("a scene button on every row", """(() => { const l = MV.clips.pads.slice(0, 2).map(p => Object.assign({}, p)); while (l.length < 4) l.push(null);
        l.push({clip: 'blue.mp4', in: 0, out: null, mode: 'gate'}); MV.clips.restorePads(l);
        return [document.querySelectorAll('#pads .scene').length, document.querySelectorAll('#pads .scene.empty').length, !!oid(4)]; })()""", [4, 2, True]),
    ("a scene shows its row and hides the slots showing from other rows", FRAMES % """(MV.clips.show('o1'), MV.clips.show('o2'), document.querySelector('.scene[data-row="1"] .slaunch').click(), MV.mixer.tick(),
        [shownNow(4), shownNow(0), shownNow(1), MV.clips.launched, document.querySelector('.scene[data-row="1"]').classList.contains('launched')])""", [True, False, False, 1, True]),
    ("  ...Shift-▶ adds a row without hiding the others", """(document.querySelector('.scene[data-row="0"] .slaunch').dispatchEvent(new MouseEvent('click', {shiftKey: true, bubbles: true})),
        [shownNow(0), shownNow(1), shownNow(4), MV.clips.launched])""", [True, True, True, 0]),
    ("Push scene button CC 43 launches scene 1", """(MV.midi.inject('Ableton Push 2 User Port', [0xb0, 43, 127]), MV.midi.inject('Ableton Push 2 User Port', [0xb0, 43, 0]),
        [shownNow(0), shownNow(1), shownNow(4), MV.clips.launched])""", [True, True, False, 0]),
    ("cueing a scene shows it in the preview", FRAMES % """(document.querySelector('.scene[data-row="1"] .sname').click(), MV.mixer.tick(),
        [MV.clips.cued, document.querySelector('.pvlabel').textContent, document.querySelector('.scene[data-row="1"]').classList.contains('cued')])""",
     [1, "Preview · scene 2 (flat, no effects)", True]),
    ("  ...with one player per clip in it", WAIT % "MV.clips.previewPlaying() === 1", True),
    ("Go launches the cued scene and cues the next", """(document.querySelectorAll('.pvbtns .btn')[0].click(),
        [shownNow(4), shownNow(0), MV.clips.launched, MV.clips.cued])""", [True, False, 1, 0]),
    ("Next goes on from the last launched", "(document.querySelectorAll('.pvbtns .btn')[1].click(), [shownNow(0), shownNow(1), shownNow(4), MV.clips.launched])",
     [True, True, False, 0]),
    ("Enter is Go", "(window.dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter'})), [MV.clips.launched, MV.clips.cued])", [0, 1]),
    ("uncueing stops the preview players", FRAMES % "(MV.clips.cue(null), MV.mixer.tick(), [MV.clips.previewPlaying(), /^Preview · pad \\d+ \\(no effects\\)$/.test(document.querySelector('.pvlabel').textContent)])",
     [0, True]),
    ("Push pads and scene buttons light by state: bright while their object shows", """(() => { window._fo = MV.midi.fakeOutput('Ableton Push 2 User Port'); MV.mixer.tick(); const last = {};
        for (const m of _fo.sent) last[m[0] + ':' + m[1]] = m[2];
        return ['144:92', '144:93', '144:94', '144:84', '176:43', '176:42', '176:41'].map(k => last[k]); })()""", [126, 126, 0, 124, 126, 124, 0]),
    ("  ...and only what changed is sent again", "(_fo.sent.length = 0, MV.mixer.tick(), MV.clips.hide('o2'), MV.mixer.tick(), _fo.sent)", [[144, 93, 124]]),
    ("  ...and all go dark when the page goes", "(_fo.sent.length = 0, MV.midi.blankLights(), [_fo.sent.length > 3, _fo.sent.every(m => m[2] === 0)])", [True, True]),
    ("Stop all hides every object", "(document.getElementById('stopAll').click(), [MV.clips.shownIds(), MV.clips.launched])", [[], None]),
    ("  ...tidy", """(MV.midi.fakeOutput('Ableton Push 2 User Port', false), MV.clips.restorePads(MV.clips.pads.slice(0, 2).map(p => Object.assign({}, p))),
        MV.clips.launchScene(0), [MV.clips.shownIds(), MV.clips.pads.length])""", [["o1", "o2"], 16]),
    # fades, on a frozen clock (MV.tempo.fakeNow) so the checks see an exact point in the ramp
    ("fade: showing ramps an object's opacity in over its fade time", """(() => { window._padsBefore = JSON.parse(JSON.stringify(MV.clips.pads.slice(0, 2)));
        hideAll(); MV.tempo.fakeNow(100000); MV.mixer.tick(); MV.mixer.setValue('o1.fade', 2); MV.clips.show('o1'); MV.tempo.fakeNow(101000);
        return [shownNow(0), MV.clips.state().find(s => s.id === 'o1').alpha]; })()""", [True, 0.5]),
    ("  ...half way red is half there", WAIT % "(c => c[0] > 60 && c[0] < 200 && c[1] === 0 && c[2] === 0)(rgb())", True),
    ("  ...and then full", FRAMES % "(MV.tempo.fakeNow(102100), MV.mixer.tick(), [rgb(), MV.clips.state().find(s => s.id === 'o1').alpha])", [[255, 0, 0], 1]),
    ("hiding fades out over the same time", "(MV.tempo.fakeNow(200000), MV.clips.hide('o1'), MV.tempo.fakeNow(201000), [shownNow(0), MV.clips.visible('o1')])", [False, True]),
    ("  ...half way it is dimmer", FRAMES % "(c => [c[0] > 60 && c[0] < 200, c[1], c[2]])(rgb())", [True, 0, 0]),
    ("  ...then gone", FRAMES % "(MV.tempo.fakeNow(202100), MV.mixer.tick(), [rgbAt(20, 20), MV.clips.visible('o1')])", [[0, 0, 0], False]),
    ("another clip on a showing slot (Load…) crossfades inside its object", """(() => { MV.tempo.fakeNow(300000); MV.clips.show('o1'); MV.tempo.fakeNow(302100); MV.mixer.tick();
        MV.tempo.fakeNow(310000); MV.mixer.takeFiles([new File([vid('blue')], 'blue2.mp4', {type: 'video/mp4'})], {pad: 0}); MV.tempo.fakeNow(311000);
        return [MV.clips.pads[0].clip, oid(0), MV.mixer.fx.fading('o1'), MV.clips.state().find(s => s.id === 'o1').fade]; })()""", ["blue2.mp4", "o1", True, 0.5]),
    ("  ...half way the picture has both colours", WAIT % "(c => c[0] > 60 && c[0] < 200 && c[1] === 0 && c[2] > 60 && c[2] < 200)(rgb())", True),
    ("  ...and at the end only the new one", FRAMES % "(MV.tempo.fakeNow(312100), MV.mixer.tick(), [rgb(), MV.mixer.fx.fading('o1')])", [[0, 0, 255], False]),
    ("fade at 0 cuts", "(MV.mixer.setValue('o1.fade', 0), MV.clips.hide('o1'), MV.clips.show('o1'), MV.clips.state().find(s => s.id === 'o1').alpha)", 1),
    ("  ...tidy", """(MV.tempo.fakeNow(null), MV.clips.restorePads(_padsBefore), MV.clips.launchScene(0),
        [MV.clips.pads[0].clip, MV.clips.shownIds(), MV.params.values['o1.fade']])""", ["red.mp4", ["o1", "o2"], 0]),
    # follow actions
    ("follow action: after one loop the next pad shows and this one hides", WAIT % """(window._fa || (window._fa = (() => { const l = [{clip: 'red.mp4', in: 0, out: 0.3, mode: 'loop', obj: 'o1'},
          Object.assign({}, MV.clips.pads[1]), null, null, {clip: 'blue.mp4', in: 0, out: null, mode: 'loop'}]; MV.clips.restorePads(l); MV.clips.selectPad(0);
          const a = document.getElementById('padAfter'); a.value = 'next'; a.dispatchEvent(new Event('change')); hideAll(); MV.clips.showPad(0); return 1; })()),
        shownNow(1) && !shownNow(0))""", True),
    ("  ...saved with the pad", "(p => [p.after, p.loops, MV.clips.pads[1].after])(MV.params.opt('pads')[0])", ["next", 1, "none"]),
    ("  ...a one-shot follows at its end, from a MIDI note too", WAIT % """(window._fb || (window._fb = (MV.clips.pads[0].mode = 'oneshot', MV.clips.pads[1].after = 'none', hideAll(),
          MV.midi.inject('Test Keys', [0x90, 36, 100]), 1)),
        (window._fbRed = window._fbRed || shownNow(0)) && shownNow(1) && !shownNow(0))""", True),
    ("follow targets go through the whole grid in reading order", """(() => { const l = Array(9).fill(null); l[0] = Object.assign({}, MV.clips.pads[0]); l[1] = Object.assign({}, MV.clips.pads[1]);
        l[4] = {clip: 'blue.mp4', in: 0, out: null, mode: 'loop'}; l[6] = {clip: 'red.mp4', in: 0, out: null, mode: 'loop'}; l[8] = {clip: 'red.mp4', in: 0, out: null, mode: 'loop'};
        MV.clips.restorePads(l); const T = MV.clips.followTarget; const rnd = new Set(Array.from({length: 60}, () => T(0, 'random')));
        return [T(0, 'next'), T(4, 'next'), T(8, 'next'), T(0, 'prev'), T(8, 'first'), Array.from(rnd).sort((a, b) => a - b), T(6, 'random') !== 6]; })()""",
     [1, 6, 0, 8, 0, [1, 4, 6, 8], True]),
    # autopilot, on the frozen clock
    ("autopilot: Next by itself every second", """(() => { const l = MV.clips.pads.slice(0, 2).map(p => Object.assign({}, p, {after: 'none', mode: 'loop'})); l.push(null, null, {clip: 'blue.mp4', in: 0, out: null, mode: 'loop'});
        MV.clips.restorePads(l); MV.clips.launchScene(0); MV.tempo.fakeNow(300000); MV.params.setOpt('scene.autoUnit', 'seconds'); MV.mixer.setValue('scene.autoEvery', 1);
        MV.params.target('scene.auto').fire(); MV.mixer.tick(); const cd = () => document.querySelector('.pvcount').textContent; const a = [MV.clips.launched, cd()];
        MV.tempo.fakeNow(300500); MV.mixer.tick(); const b = [MV.clips.launched, cd()];
        MV.tempo.fakeNow(301050); MV.mixer.tick(); const c = MV.clips.launched; MV.tempo.fakeNow(302100); MV.mixer.tick();
        return [a, b, c, MV.clips.launched, document.querySelector('.pvbtns .btn.on') && document.querySelector('.pvbtns .btn.on').textContent]; })()""",
     [[0, "1.0 s"], [0, "0.5 s"], 1, 0, "Auto"]),
    ("  ...lit on Push while on, a learnable switch", """(() => { const P2 = 'Ableton Push 2 User Port'; const fo = MV.midi.fakeOutput(P2); MV.midi.toggleLearn('scene.auto');
        MV.midi.inject(P2, [0xb0, 86, 127]); MV.midi.inject(P2, [0xb0, 86, 0]); MV.mixer.tick(); const on = fo.sent.filter(m => m[0] === 0xb0 && m[1] === 86).pop();
        MV.midi.inject(P2, [0xb0, 86, 127]); MV.midi.inject(P2, [0xb0, 86, 0]); MV.mixer.tick(); const off = fo.sent.filter(m => m[0] === 0xb0 && m[1] === 86).pop();
        MV.midi.toggleLearn('scene.auto'); MV.midi.fakeOutput(P2, false); MV.mixer.tick(); return [on, off, MV.params.opt('scene.auto'), document.querySelector('.pvcount').textContent]; })()""",
     [[176, 86, 127], [176, 86, 4], False, ""]),
    # launch quantise, on the frozen clock: 120 BPM, so a bar is 2 seconds
    ("launch quantise: a pressed pad waits for the next bar, blinking on Push", """(() => { MV.tempo.setBpm(120); MV.tempo.fakeNow(400000); MV.tempo.setOne(); MV.params.setOpt('launch.q', '4');
        MV.clips.hide('o2'); window._fo = MV.midi.fakeOutput('Ableton Push 2 User Port'); MV.mixer.tick(); _fo.sent.length = 0;
        MV.tempo.fakeNow(400100); press(1); MV.mixer.tick();
        return [shownNow(1), pad(1).classList.contains('queued'), MV.tempo.pending().map(e => [e.key, e.at]), _fo.sent.filter(m => (m[0] & 0xf0) === 0x90)]; })()""",
     [False, True, [["obj.o2", 4]], [[144, 93, 124], [157, 93, 126]]]),
    ("  ...and fires on it", """(MV.tempo.fakeNow(401900), MV.mixer.tick(), (a => (MV.tempo.fakeNow(402000), MV.mixer.tick(),
        [a, shownNow(1), pad(1).classList.contains('queued'), MV.tempo.pending().length, _fo.sent.slice(-1)[0]]))(shownNow(1)))""",
     [False, True, False, 0, [144, 93, 126]]),
    ("  ...a scene waits too", """(document.querySelector('.scene[data-row="1"] .slaunch').click(), MV.mixer.tick(), (a => (MV.tempo.fakeNow(404000), MV.mixer.tick(), a.concat(MV.clips.launched)))(
        [MV.clips.launched, document.querySelector('.scene[data-row="1"]').classList.contains('queued')]))""", [0, True, 1]),
    ("  ...gate pads play at once", """(MV.clips.pads[1].mode = 'gate', MV.clips.hide('o2'), press(1), (a => (pad(1).dispatchEvent(new PointerEvent('pointerup', {bubbles: true})),
        [a, shownNow(1), MV.tempo.pending().length]))(shownNow(1)))""", [True, False, 0]),
    ("  ...tidy", """(MV.clips.pads[1].mode = 'loop', MV.params.setOpt('launch.q', 'off'), MV.tempo.fakeNow(null), MV.midi.fakeOutput('Ableton Push 2 User Port', false),
        MV.clips.restorePads(_padsBefore), MV.clips.launchScene(0),
        [MV.clips.shownIds(), MV.clips.pads.length, JSON.stringify(MV.clips.pads.slice(0, 2)) === JSON.stringify(_padsBefore)])""",
     [["o1", "o2"], 16, True]),
    # frames: pixel art from the dither patterns, outside the clip. Red alone at half scale fills 320..960 x 180..540;
    # the frame is part of the object, so at half scale its 4 x 4 px border is 8 picture pixels wide.
    ("a frame draws a border outside the clip, its pixel size in the object's pixels", FRAMES % """(() => { MV.clips.hide('o2'); MV.mixer.setValue('o1.scale', 0.5);
        ['frame.on', 'frame.style', 'frame.width', 'frame.px', 'frame.light'].forEach((k, i) => MV.mixer.setValue('o1.' + k, [1, 0, 4, 4, 0.5][i])); MV.mixer.tick();
        const f = rgbAt(640, 720 - 545), out = rgbAt(640, 720 - 556), inside = rgbAt(640, 720 - 536);
        return [inside, f.some(v => v > 0) && f.join() !== '255,0,0', out, MV.mixer.fx.extent('o1').hh > 1]; })()""", [[255, 0, 0], True, [0, 0, 0], True]),
    ("  ...bevel: lit along the top, shadowed along the bottom", FRAMES % """(() => { MV.mixer.setValue('o1.frame.style', 1); MV.mixer.tick();
        // the average brightness of a band of picture rows (from the top), x 560..720
        const px = MV.mixer.fx.pixels(); const band = (r0, r1) => { let s = 0, n = 0; for (let r = r0; r < r1; r++) for (let x = 560; x < 720; x++) {
          const i = ((719 - r) * 1280 + x) * 4; s += px[i] + px[i + 1] + px[i + 2]; n++; } return s / n; };
        const top = band(172, 180), bot = band(540, 548); return [top > bot + 60, bot > 0]; })()""", [True, True]),
    ("  ...dither edge: frame cells and empty cells across the band, on a crisp grid", FRAMES % """(() => { MV.mixer.setValue('o1.frame.style', 2); MV.mixer.setValue('o1.frame.width', 8); MV.mixer.tick();
        const px = MV.mixer.fx.pixels(); let lit = 0, dark = 0;
        for (let y = 720 - 572; y < 720 - 542; y++) for (let x = 400; x < 880; x++) { const i = (y * 1280 + x) * 4; if (px[i] + px[i + 1] + px[i + 2] > 30) lit++; else dark++; }
        return [lit > 200, dark > 200]; })()""", [True, True]),
    ("  ...a dithered shadow down and to the right of it", FRAMES % """(() => { MV.mixer.setValue('o1.frame.style', 0); MV.mixer.setValue('o1.frame.width', 4); MV.mixer.setValue('o1.frame.shadow', 0.5);
        MV.clips.show('o2'); MV.layers.set3d('o1', true); MV.layers.set3d('o2', true); MV.mixer.setValue('o2.z', -1); MV.mixer.setValue('o2.scale', 2); MV.mixer.tick();
        const px = MV.mixer.fx.pixels(); let blue = 0, black = 0;
        for (let y = 300; y < 340; y++) for (let x = 969; x < 974; x++) { const i = (y * 1280 + x) * 4; if (px[i + 2] > 200) blue++; else if (px[i + 2] < 30) black++; }
        return [blue > 20, black > 20, rgbAt(1100, 360)]; })()""", [True, True, [0, 0, 255]]),
    ("  ...the frame is saved and has its own pattern", "(MV.params.setOpt('o1.frame.pat', 'bayer8'), MV.mixer.fillPatterns(), [MV.mixer.values['o1.frame.on'], document.querySelector('[data-target=o1] .patrow select').value])",
     [1, "bayer8"]),
    ("  ...tidy", """(['frame.on', 'frame.style', 'frame.width', 'frame.px', 'frame.light', 'frame.shadow', 'scale'].forEach(k => MV.params.reset('o1.' + k)),
        MV.params.reset('o2.z'), MV.params.reset('o2.scale'), MV.layers.set3d('o1', false), MV.layers.set3d('o2', false), MV.mixer.tick(), [MV.mixer.values['o1.frame.on'], MV.mixer.fx.extent('o1').hh])""", [0, 1]),
    # moving objects on the picture: two small objects, red on the left, blue on the right
    ("a click on an object's projected centre selects it", FRAMES % """(() => { MV.mixer.setMode('perform');
        MV.mixer.setValue('o1.x', -1); MV.mixer.setValue('o1.scale', 0.4); MV.mixer.setValue('o2.x', 1); MV.mixer.setValue('o2.scale', 0.4); MV.clips.selectObject(null); MV.mixer.tick();
        const c = MV.scene.screenOf('o2'); sev('pointerdown', c.x, c.y); sev('pointerup', c.x, c.y);
        return [MV.clips.selectedObject, MV.mixer.selected, MV.scene.pick(0, 0), MV.scene.pick(0.39, 0), MV.scene.pick(-0.39, 0), document.querySelector('.pad.picked').dataset.pad]; })()""",
     ["o2", "o2", None, "o2", "o1", "1"]),
    ("  ...the outline and handles are an overlay, never in the picture", FRAMES % """(() => { MV.mixer.tick(); const ov = MV.scene.overlay;
        const on = [ov.classList.contains('on'), ov.querySelector('.outline').getAttribute('points').split(' ').length, ov.querySelectorAll('.handle').length,
          !document.getElementById('out').contains(ov)];
        const a = MV.mixer.fx.probe(); MV.clips.selectObject(null); MV.mixer.tick(); const b = MV.mixer.fx.probe(); MV.clips.selectObject('o2'); MV.mixer.tick();
        return on.concat(Math.abs(a - b) < 1e-9, ov.classList.contains('on')); })()""", [True, 4, 4, True, True, True]),
    ("  ...a click on empty space lets it go and goes back to the Mix", """(() => { const r = document.getElementById('out').getBoundingClientRect();
        sev('pointerdown', r.left + r.width / 2, r.top + r.height * 0.1); sev('pointerup', r.left + r.width / 2, r.top + r.height * 0.1);
        const a = [MV.clips.selectedObject, MV.mixer.selected]; MV.clips.selectObject('o2'); return a; })()""", [None, "mix"]),
    ("dragging an object moves it in the screen plane, at its depth", """(() => { const c = MV.scene.screenOf('o2'); const z0 = MV.mixer.values['o2.z'], x0 = MV.mixer.values['o2.x'], y0 = MV.mixer.values['o2.y'];
        sev('pointerdown', c.x, c.y); sev('pointermove', c.x + 20, c.y - 10); sev('pointermove', c.x + 40, c.y - 20); sev('pointerup', c.x + 40, c.y - 20);
        const n = MV.scene.screenOf('o2');
        return [MV.mixer.values['o2.x'] > x0, MV.mixer.values['o2.y'] > y0, Math.abs(MV.mixer.values['o2.z'] - z0) < 1e-6, Math.abs(n.x - c.x - 40) < 1.5, Math.abs(n.y - c.y + 20) < 1.5]; })()""",
     [True, True, True, True, True]),
    ("  ...⌘ while dragging snaps to 0.25", """(() => { const c = MV.scene.screenOf('o2'); sev('pointerdown', c.x, c.y); sev('pointermove', c.x + 13, c.y + 7, {metaKey: true});
        sev('pointerup', c.x + 13, c.y + 7, {metaKey: true}); return ['x', 'y'].map(k => Math.abs(MV.mixer.values['o2.' + k] * 4 - Math.round(MV.mixer.values['o2.' + k] * 4)) < 1e-6); })()""", [True, True]),
    ("a 3D layer: the wheel over it pushes it away along the view", """(() => { MV.layers.set3d('o2', true); const c = MV.scene.screenOf('o2'); const z0 = MV.mixer.values['o2.z'], x0 = MV.mixer.values['o2.x'];
        sev('wheel', c.x, c.y, {deltaY: 100}); const a = MV.mixer.values['o2.z']; sev('wheel', c.x, c.y, {deltaY: -100});
        return [a < z0 - 0.1, Math.abs(MV.mixer.values['o2.x'] - x0) < 1e-6, Math.abs(MV.mixer.values['o2.z'] - z0) < 1e-4]; })()""", [True, True, True]),
    ("  ...Shift-drag up does depth too, Alt-drag turns it, Alt-wheel rolls it", """(() => { const c = MV.scene.screenOf('o2'); const z0 = MV.mixer.values['o2.z'];
        sev('pointerdown', c.x, c.y, {shiftKey: true}); sev('pointermove', c.x, c.y - 40, {shiftKey: true}); sev('pointerup', c.x, c.y - 40, {shiftKey: true});
        const z1 = MV.mixer.values['o2.z']; const c2 = MV.scene.screenOf('o2');
        sev('pointerdown', c2.x, c2.y, {altKey: true}); sev('pointermove', c2.x + 40, c2.y, {altKey: true}); sev('pointerup', c2.x + 40, c2.y, {altKey: true});
        sev('wheel', c2.x, c2.y, {deltaY: 100, altKey: true});
        return [z1 < z0, MV.mixer.values['o2.ry'], MV.mixer.values['o2.rx'], MV.mixer.values['o2.rz']]; })()""", [True, 20, 0, 10]),
    ("corner handles scale it", FRAMES % """(() => { MV.mixer.tick(); const h = MV.scene.overlay.querySelector('.handle'); const r = h.getBoundingClientRect();
        const c = MV.scene.screenOf('o2'); const s0 = MV.mixer.values['o2.scale']; const hx = r.left + r.width / 2, hy = r.top + r.height / 2;
        sev('pointerdown', hx, hy, {}, h); sev('pointermove', c.x + (hx - c.x) * 1.25, c.y + (hy - c.y) * 1.25); sev('pointermove', c.x + (hx - c.x) * 1.5, c.y + (hy - c.y) * 1.5);
        sev('pointerup', c.x + (hx - c.x) * 1.5, c.y + (hy - c.y) * 1.5);
        return Math.round(MV.mixer.values['o2.scale'] / s0 * 100) / 100; })()""", 1.5),
    ("double-clicking it puts its transform back", """(() => { const c = MV.scene.screenOf('o2');
        document.getElementById('stage').dispatchEvent(new MouseEvent('dblclick', {clientX: c.x, clientY: c.y, bubbles: true}));
        return ['x', 'y', 'z', 'rx', 'ry', 'rz', 'scale'].map(k => MV.mixer.values['o2.' + k]); })()""", [0, 0, 0, 0, 0, 0, 1]),
    ("arrow keys nudge it, Shift+arrows in depth, [ ] roll; Tab goes through the objects showing", """(() => { document.activeElement.blur(); MV.clips.selectObject('o2');
        key('ArrowRight'); key('ArrowUp'); key('ArrowUp', {shiftKey: true}); key(']');
        const r = ['x', 'y', 'z', 'rz'].map(k => Math.round(MV.mixer.values['o2.' + k] * 1000) / 1000);
        key('Tab'); const a = MV.clips.selectedObject; key('Tab'); const b = MV.clips.selectedObject; MV.clips.resetTransform('o2');
        return r.concat(a, b); })()""", [0.05, 0.05, -0.05, -5, "o1", "o2"]),
    ("dragging empty space orbits the camera and changes the picture (of a 3D layer)", FRAMES % """(() => { MV.layers.set3d('o1', true); MV.clips.resetTransform('o1'); MV.mixer.setValue('o1.scale', 0.5); MV.clips.hide('o2'); MV.mixer.tick();
        const a = rgbAt(900, 400); const r = document.getElementById('out').getBoundingClientRect(); const y = r.top + r.height * 0.05;
        sev('pointerdown', r.left + 20, y); sev('pointermove', r.left + 60, y); sev('pointermove', r.left + 160, y); sev('pointerup', r.left + 160, y); MV.mixer.tick();
        const v = MV.mixer.values; return [Math.round(v['cam.yaw']), Math.round(Math.hypot(v['cam.x'], v['cam.z']) * 1000) / 1000, a, rgbAt(900, 400)]; })()""",
     [-42, 2.747, [255, 0, 0], [0, 0, 0]]),
    ("  ...the view buttons: Top looks down, Front looks straight on (far enough back to see every object), Reset puts it back", """(() => { const b = (k) => document.querySelector('#stage .viewbtns [data-view=' + k + ']');
        b('top').click(); const v = MV.mixer.values; const top = [Math.round(v['cam.pitch']), Math.round(v['cam.y'] * 1000) / 1000];
        b('side').click(); const side = [Math.round(v['cam.yaw']), Math.round(v['cam.x'] * 1000) / 1000];
        b('front').click(); const front = [v['cam.yaw'], v['cam.pitch'], Math.round(v['cam.z'] * 1000) / 1000];
        b('reset').click(); return [top, side, front, [v['cam.x'], v['cam.z'].toFixed(3), v['cam.fov']]]; })()""",
     [[-90, 3.082], [90, 3.082], [0, 0, 3.082], [0, "2.747", 40]]),
    ("  ...right-drag pans, the wheel on empty space dollies", """(() => { const r = document.getElementById('out').getBoundingClientRect(); const x = r.left + 30, y = r.top + 30;
        sev('pointerdown', x, y, {button: 2}); sev('pointermove', x + 50, y, {button: 2}); sev('pointerup', x + 50, y, {button: 2}); const px = MV.mixer.values['cam.x'];
        sev('wheel', x, y, {deltaY: -100}); const z = MV.mixer.values['cam.z']; MV.scene.resetCamera(); return [px < -0.1, z < 2.6, MV.mixer.values['cam.z'].toFixed(3)]; })()""",
     [True, True, "2.747"]),
    ("the map in the Transform card: drag the object's line to move it in X and Z", FRAMES % """(() => { MV.clips.show('o2'); MV.clips.selectObject('o2'); MV.mixer.openCard('o2', 'transform'); MV.mixer.tick(); MV.mixer.tick();
        const c = document.querySelector('[data-target=o2] .map canvas'); const p = MV.scene.mapAt('o2', 0, 0);
        const ev = (type, x, y) => { try { c.dispatchEvent(new PointerEvent(type, {clientX: x, clientY: y, pointerId: 3, bubbles: true})); } catch (e) {} };
        ev('pointerdown', p.x, p.y); ev('pointermove', p.x + 10, p.y - 10); ev('pointermove', p.x + 20, p.y - 20); ev('pointerup', p.x + 20, p.y - 20);
        const r = [MV.mixer.values['o2.x'] > 0.1, MV.mixer.values['o2.z'] < -0.1, Math.abs(MV.mixer.values['o2.y']) < 1e-6, c.width > 0]; MV.clips.resetTransform('o2'); return r; })()""",
     [True, True, True, True]),
    ("  ...the map shows 3D layers only, 2D ones listed as flat", FRAMES % """(() => { MV.layers.set3d('o1', false); MV.mixer.tick(); MV.mixer.tick();
        const t = document.querySelector('[data-target=o2] .mapflat').textContent; MV.layers.set3d('o2', false); MV.mixer.tick(); MV.mixer.tick();
        return [t, document.querySelector('[data-target=o2] .mapflat').textContent]; })()""", ["Flat (2D, not on the map): 1", "Flat (2D, not on the map): 1, this one"]),
] + LAYER_CHECKS + FORMAT_CHECKS + GROUP_CHECKS + SNAP_CHECKS + SET_CHECKS + [
    ("every move is a slider: mappable, automatable, named", "[MV.params.target('o2.x').type, MV.arr.label('o2.ry'), MV.arr.label('o2.frame.width'), MV.arr.label('cam.fov'), !!document.querySelector('[data-learn=\"o2.z\"]')]",
     ["slider", "Object 2 Rotate Y", "Object 2 Frame Width", "Camera Field of view", True]),
    ("at most twelve objects show at once: the one shown longest ago hides, with a note", FRAMES % """(() => { const before = JSON.parse(JSON.stringify(MV.clips.pads.slice(0, 2)));
        const l = before.concat(Array.from({length: 12}, () => ({clip: 'red.mp4', in: 0, out: null, mode: 'loop'}))); MV.clips.restorePads(l);
        for (let i = 0; i < 14; i++) MV.clips.showPad(i); MV.mixer.tick();
        const r = [MV.clips.shownIds().length, shownNow(0), shownNow(13), /At most 12/.test(document.getElementById('clipsNote').textContent), MV.mixer.fx.drawn().length <= 13];
        hideAll(); MV.clips.restorePads(before); MV.clips.launchScene(0); MV.clips.resetTransform('o1'); return r.concat([MV.clips.objectIds()]); })()""",
     [12, False, True, True, True, ["o1", "o2"]]),
]


# Blend modes (Resolve's composite modes) and the chroma key. Three more clips on
# pads 5..7: an orange backdrop (_oD), a light blue layer (_oS) and a green screen
# with a red box in the middle and a pale green box on the left (_oG). Every mode is
# checked against the formulas (blendRef) on the colours as the page decodes them.
BLEND_HELPERS = r"""
window.rawAt = (x, y) => { const c = document.getElementById('out'); const gl = c.getContext('webgl2');
  MV.mixer.fx.draw(); const px = new Uint8Array(4); gl.readPixels(Math.round(x), Math.round(y), 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px); return [px[0], px[1], px[2]]; };
window.raw = () => rawAt(640, 360);
window.bl = (id, m) => { MV.params.setOpt(id + '.blend', m); MV.mixer.tick(); MV.mixer.tick(); };
window.lum = (c) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
const clipC = (c) => { const l = lum(c), n = Math.min(...c), x = Math.max(...c);
  if (n < 0) c = c.map(v => l + (v - l) * l / (l - n)); if (x > 1) c = c.map(v => l + (v - l) * (1 - l) / (x - l)); return c; };
const setLum = (c, l) => { const k = l - lum(c); return clipC(c.map(v => v + k)); };
const sat = (c) => Math.max(...c) - Math.min(...c);
const setSat = (c, s) => { const n = Math.min(...c), x = Math.max(...c); return x > n ? c.map(v => (v - n) * s / (x - n)) : [0, 0, 0]; };
const dodge = (d, s) => d <= 0 ? 0 : Math.min(1, d / Math.max(1 - s, 1e-6));
const burn = (d, s) => d >= 1 ? 1 : 1 - Math.min(1, (1 - d) / Math.max(s, 1e-6));
const hard = (d, s) => s < 0.5 ? 2 * d * s : 1 - 2 * (1 - d) * (1 - s);
const soft = (d, s) => s < 0.5 ? d - (1 - 2 * s) * d * (1 - d) : d + (2 * s - 1) * ((d < 0.25 ? ((16 * d - 12) * d + 4) * d : Math.sqrt(d)) - d);
const vivid = (d, s) => s < 0.5 ? burn(d, 2 * s) : dodge(d, 2 * s - 1);
const SEP = {1: (d, s) => d + s, 2: (d, s) => 1 - (1 - d) * (1 - s), 3: (d, s) => d * s, 4: (d, s) => Math.abs(d - s), 5: Math.max, 6: Math.min,
  8: dodge, 9: (d, s) => d + s, 11: burn, 12: (d, s) => d + s - 1, 13: (d, s) => hard(s, d), 14: soft, 15: hard, 16: vivid,
  17: (d, s) => d + 2 * s - 1, 18: (d, s) => s < 0.5 ? Math.min(d, 2 * s) : Math.max(d, 2 * s - 1), 19: (d, s) => d + s >= 1 ? 1 : 0,
  20: (d, s) => d + s - 2 * d * s, 21: (d, s) => d - s, 22: (d, s) => Math.min(1, d / Math.max(s, 1e-6))};
window.blendRef = (m, D, S, a) => { const d = D.map(v => v / 255), s = S.map(v => v / 255);
  let b = SEP[m] ? d.map((v, i) => SEP[m](v, s[i])) : m === 7 ? (lum(s) > lum(d) ? s : d) : m === 10 ? (lum(s) < lum(d) ? s : d)
    : m === 23 ? setLum(setSat(s, sat(d)), lum(d)) : m === 24 ? setLum(setSat(d, sat(s)), lum(d)) : m === 25 ? setLum(s, lum(d)) : m === 26 ? setLum(d, lum(s)) : s;
  a = a == null ? 1 : a; return b.map((v, i) => Math.round((d[i] + (Math.min(1, Math.max(0, v)) - d[i]) * a) * 255)); };
window.near = (a, b, t) => a.every((v, i) => Math.abs(v - b[i]) <= (t || 4));
window.keyset = (o) => { for (const k in o) MV.mixer.setValue(_oG + '.key.' + k, o[k]); MV.mixer.tick(); MV.mixer.tick(); };
window.optgroups = (sel) => Array.from(sel.querySelectorAll('optgroup')).map(g => g.label + ':' + Array.from(g.children).map(o => o.value).join(','));
window.stageAt = (x, yTop) => { const r = document.getElementById('out').getBoundingClientRect(); const k = r.width / 1280; return [r.left + x * k, r.top + yTop * k]; };
"""
BLEND_CHECKS = [
    ("blend modes: three more clips on pads 5..7", WAIT % """(window._bl || (window._bl = (eval(window._blendHelpers), hideAll(), MV.params.setOpt('fx.master', false),
        MV.mixer.takeFiles([vid('cdst')], {pad: 4}), MV.mixer.takeFiles([vid('csrc')], {pad: 5}), MV.mixer.takeFiles([vid('gscreen')], {pad: 6}),
        window._oD = oid(4), window._oS = oid(5), window._oG = oid(6), hideAll(), 1)),
        (MV.clips.show(_oD), MV.clips.show(_oS), MV.clips.hide(_oG), MV.mixer.tick(), MV.mixer.fx.drawn().join() === [_oD, _oS].join() && raw()[2] > 200))""", True),
    ("saved indices 0..6 keep their modes; the new ones are appended", "[MV.clips.blends.slice(0, 7), MV.clips.blends.length, MV.clips.blends[MV.clips.chromaKey]]",
     [["Normal", "Add", "Screen", "Multiply", "Difference", "Lighten", "Darken"], 33, "Chroma key"]),
    ("the blend menu is grouped as Resolve's, in the Layers list and the Object tab", FRAMES % """(() => { MV.clips.selectObject(_oS); MV.mixer.tick();
        const a = lrow(_oS).querySelector('select.lblend'), b = document.getElementById('blend-' + _oS);
        return [optgroups(a), optgroups(a).join() === optgroups(b).join(), a.options.length, b.options[0].text, b.options[0].parentElement === b]; })()""",
     [["Lighten:1,5,7,2,8,9", "Darken:6,10,3,11,12", "Contrast:13,14,15,16,17,18,19", "Difference:4,20,21,22", "Colour:23,24,25,26", "Matte:27,28,29,30,31", "Key:32"], True, 33, "Normal", True]),
    ("every mode matches its formula on known colours (orange under light blue)", FRAMES % """(() => { bl(_oS, 0); const s = raw(); MV.clips.hide(_oS); MV.mixer.tick(); MV.mixer.tick();
        const d = raw(); MV.clips.show(_oS); const bad = [];
        for (let m = 1; m <= 26; m++) { bl(_oS, m); const got = raw(), want = blendRef(m, d, s); if (!near(got, want)) bad.push(MV.clips.blends[m] + ' ' + got + ' wanted ' + want); }
        MV.mixer.setValue(_oS + '.opacity', 0.5); for (const m of [13, 23]) { bl(_oS, m); const got = raw(), want = blendRef(m, d, s, 0.5); if (!near(got, want, 5)) bad.push('half ' + MV.clips.blends[m] + ' ' + got + ' wanted ' + want); }
        MV.params.reset(_oS + '.opacity'); bl(_oS, 0); window._cd = d; window._cs = s; return [d[0] > 180 && d[2] < 80, s[2] > 200, bad]; })()""", [True, True, []]),
    ("the green screen clip shows on top", WAIT % "(MV.clips.show(_oG), MV.layers.order().slice(-1)[0] === _oG || MV.layers.toFront(_oG), near(raw(), [255, 0, 0], 12))", True),
    ("matte: a Foreground layer shows only through the Alpha layer under it; the matte layer itself is not drawn", FRAMES % """(() => {
        MV.clips.show(_oG); MV.layers.toFront(_oG); MV.mixer.setValue(_oS + '.scale', 0.5); bl(_oS, 28); bl(_oG, 27);
        const a = [near(raw(), [255, 0, 0], 12), near(rawAt(40, 40), _cd)];
        bl(_oS, 29); a.push(near(raw(), _cd), rawAt(40, 40)[1] > 200 && rawAt(40, 40)[0] < 40);
        bl(_oS, 30); const L = lum(_cs) / 255; a.push(near(raw(), _cd.map((v, i) => Math.round(v + ([255, 0, 0][i] - v) * L)), 10), near(rawAt(40, 40), _cd));
        bl(_oS, 31); a.push(near(raw(), _cd.map((v, i) => Math.round(v + ([255, 0, 0][i] - v) * (1 - L))), 10), rawAt(40, 40)[1] > 200);
        bl(_oS, 0); a.push(near(raw(), [255, 0, 0], 12), near(rawAt(40, 40), [0, 255, 0], 12));
        MV.clips.hide(_oS); bl(_oG, 27); a.push(near(rawAt(40, 40), [0, 255, 0], 12));
        MV.params.reset(_oS + '.scale'); return a; })()""", [True] * 11),
    ("chroma key: the green goes, the red box and the pale green box stay", FRAMES % """(() => { bl(_oG, 32); keyset({hue: 1 / 3, sat: 1, sim: 0.4, soft: 0.1, spill: 0});
        return [near(rawAt(1040, 640), _cd), near(raw(), [255, 0, 0], 12), rawAt(184, 360)[1] > 180, near(rawAt(40, 40), _cd)]; })()""", [True, True, True, True]),
    ("  ...softness: a hard key keeps the pale box whole, a soft one lets the backdrop into it", FRAMES % """(() => { keyset({sim: 0.6, soft: 0, spill: 0}); const hard = rawAt(184, 360);
        keyset({soft: 0.35}); const sf = rawAt(184, 360); MV.clips.hide(_oG); MV.mixer.tick(); MV.mixer.tick(); const d = rawAt(184, 360); MV.clips.show(_oG); MV.layers.toFront(_oG);
        keyset({sim: 0.4, soft: 0.1}); const f = (sf[1] - d[1]) / (hard[1] - d[1]); return [hard[1] > 180, f > 0.05 && f < 0.95 ? 'partial' : f]; })()""", [True, "partial"]),
    ("  ...spill removal takes the green cast out of the pale box", FRAMES % """(() => { keyset({spill: 0}); const a = rawAt(184, 360); keyset({spill: 1}); const b = rawAt(184, 360); keyset({spill: 0.5});
        return [a[1] > Math.max(a[0], a[2]) + 30, b[1] < a[1] - 12, b[1] <= Math.max(b[0], b[2]) + 8, Math.abs(lum(a) - lum(b)) < 12]; })()""", [True, True, True, True]),
    ("  ...its controls show only while the blend is Chroma key: the Object tab and the Layers list's Key button", FRAMES % """(() => { MV.clips.selectObject(_oG); MV.mixer.tick();
        const g = document.querySelector('#groups .group[data-target=' + _oG + ']'); const k = g.querySelector('.otop .okey');
        const a = [!k.hidden, !lrow(_oG).querySelector('.lkey').hidden, ['hue', 'sat', 'sim', 'soft', 'spill'].every(x => !!k.querySelector('[id="p-' + _oG + '.key.' + x + '"]')),
          MV.params.target(_oG + '.key.sim').type, / Spill removal$/.test(MV.arr.label(_oG + '.key.spill')), !!k.querySelector('.learn[data-learn="' + _oG + '.key.soft"]')];
        bl(_oG, 0); MV.layers.paint && MV.layers.paint(); a.push(k.hidden, lrow(_oG).querySelector('.lkey').hidden); bl(_oG, 32);
        MV.clips.selectObject(_oD); MV.mixer.tick(); lrow(_oG).querySelector('.lkey').click(); MV.mixer.tick(); a.push(MV.clips.selectedObject === _oG, MV.mixer.selected === _oG);
        return a; })()""", [True, True, True, "slider", True, True, True, True, True, True]),
    ("  ...the eyedropper on the object takes the key colour from its own picture (before the key)", FRAMES % """(() => { keyset({hue: 0, sat: 1}); const before = rawAt(1040, 640);
        const g = document.querySelector('#groups .group[data-target=' + _oG + '] .keypick'); g.click(); const armed = g.classList.contains('on');
        const [x, y] = stageAt(1040, 80); sev('pointerdown', x, y); sev('pointerup', x, y); MV.mixer.tick(); MV.mixer.tick();
        const v = MV.mixer.values; return [before[1] > 200, armed, Math.round(v[_oG + '.key.hue'] * 360), v[_oG + '.key.sat'] > 0.9, near(rawAt(1040, 640), _cd), g.classList.contains('on'), MV.clips.selectedObject === _oG]; })()""",
     [True, True, 120, True, True, False, True]),
    ("  ...and on the picture elsewhere, the colour there", FRAMES % """(() => { MV.mixer.setValue(_oG + '.scale', 0.5); MV.mixer.tick();
        document.querySelector('#groups .group[data-target=' + _oG + '] .keypick').click(); const [x, y] = stageAt(40, 680); sev('pointerdown', x, y); sev('pointerup', x, y);
        const h = Math.round(MV.mixer.values[_oG + '.key.hue'] * 360); keyset({hue: 1 / 3, sat: 1}); return h > 10 && h < 30 ? true : h; })()""", True),
    ("  ...keyed with a frame on, the frame stays on the clip's rectangle", FRAMES % """(() => { keyset({sim: 0.4, soft: 0.1, spill: 0.5}); MV.mixer.tick(); const off = rawAt(317, 360);
        MV.mixer.setValue(_oG + '.frame.on', 1); MV.mixer.tick(); MV.mixer.tick(); const on = rawAt(317, 360);
        const r = [near(off, _cd), !near(on, _cd, 10), near(rawAt(360, 500), _cd), near(raw(), [255, 0, 0], 12)];
        MV.params.reset(_oG + '.frame.on'); MV.params.reset(_oG + '.scale'); return r; })()""", [True, True, True, True]),
    ("  ...tidy", FRAMES % """(() => { for (const id of [_oD, _oS, _oG]) MV.params.setOpt(id + '.blend', 0); hideAll(); for (const i of [6, 5, 4]) MV.clips.clearPad(i);
        MV.clips.launchScene(0); MV.mixer.tick(); return [MV.clips.pads[4], MV.clips.shownIds()]; })()""", [None, ["o1", "o2"]]),
]


# Arrangement checks: a 40-second test song, the two clips from above still on pads 1 and 2 (objects o1 and o2).
ARR_CHECKS = [
    ("clip position maths", """[MV.arr.position({offset: 0.5, start: 10, rate: 1, loop: true, in: 0.5, out: 1.5}, 11.2).toFixed(2),
        MV.arr.position({offset: 0, start: 0, rate: 2, loop: false, in: 0, out: 1.5}, 3).toFixed(2),
        MV.arr.position({offset: 0.7, start: 0, rate: 0, loop: true, in: 0, out: 2}, 9).toFixed(2)]""", ["0.70", "1.50", "0.70"]),
    ("song loads", "(MV.clips.selectPad(0), btn('Loop').click(), MV.clips.showPad(0), MV.clips.show('o2'), MV.mixer.takeFiles([song()]), MV.clips.shownIds())", ["o1", "o2"]),
    ("  ...ready", WAIT % "MV.audio.duration > 7", True),
    # The headless browser is slow, so times are taken from the song as it runs (window._t1 ...), not assumed.
    ("record starts the song", WAIT % "(window._r || (window._r = (MV.arr.toggleRecord(), 1)), MV.arr.recording && MV.audio.time > 0.5)", True),
    ("moves are written down", """(window._t1 = MV.audio.time, MV.mixer.setValue('o1.opacity', 0.3), MV.mixer.setValue('o2.frame.on', 1),
        MV.midi.toggleLearn('mix'), MV.midi.inject('Test Knobs', [0xb0, 30, 64]), true)""", True),
    ("  ...keep going", WAIT % "MV.audio.time > _t1 + 1", True),
    ("a knob sweep is recorded", """(() => { window._t2 = MV.audio.time; for (let v = 64; v >= 0; v -= 4) MV.midi.inject('Test Knobs', [0xb0, 30, v]);
        return MV.mixer.values.mix; })()""", 0),
    # Wait on the recorder's own blocks, not on the song clock. A headless page can
    # stall for seconds, even inside one frame: the recorder writes the song time it
    # read at the start of that frame, while the song (and the clips) ran on, so
    # "song past _t2 + 1" can be true when the blocks only reach the time before the
    # stall, or when the frame after it has just (rightly) opened a new block that is
    # too short to keep. The recorder's promise is that a block it has been writing
    # for a while is extended frame by frame and kept to where the pass stops: so
    # wait (up to 20 s) until each channel's open block runs past _t2 + 1 and is over
    # 0.3 s long. A recorder that stopped extending blocks never gets there and fails.
    ("  ...and on", WAIT.replace("8000", "20000") % "Object.values(MV.arr.openBlocks).filter(b => b && b.end > _t2 + 1 && b.end - b.start > 0.3).length === 2", True),
    ("record stops", "(MV.arr.toggleRecord(), MV.audio.pause(), window._t3 = MV.audio.time, [MV.arr.recording, MV.arr.armed])", [False, False]),
    ("blocks for both objects", """(d => [d.blocks.filter(b => b.obj === 'o1').length > 0, d.blocks.filter(b => b.obj === 'o2').length > 0,
        d.blocks.every(b => b.end > b.start && b.start >= 0), d.blocks.some(b => b.clip === 'red.mp4'), d.blocks.some(b => b.clip === 'blue.mp4'),
        Math.max(...d.blocks.map(b => b.end)) > _t2 + 0.9])(MV.arr.data)""", [True, True, True, True, True, True]),
    ("lanes for what was moved", "Object.keys(MV.arr.data.lanes).sort().join()", "mix,o1.opacity,o2.frame.on"),
    ("  ...and a track for each object", FRAMES % "[MV.arr.tracks, Array.from(document.querySelectorAll('.arow.track .agut')).map(g => g.textContent)]",
     [["o1", "o2"], ["1 · red.mp4", "2 · blue.mp4", "+ track"]]),
    ("lane values", """[MV.arr.value('o1.opacity', _t1 + 0.5).toFixed(2), MV.arr.value('o2.frame.on', _t1 + 0.5), MV.arr.value('mix', (_t1 + _t2) / 2).toFixed(2),
        MV.arr.value('mix', _t2 + 0.5).toFixed(2)]""", ["0.30", 1, "0.50", "0.00"]),
    ("lane rows are drawn", FRAMES % "document.querySelectorAll('.arow.lane canvas').length", 3),
    ("hide a lane from its gutter", """(document.querySelector('.arow.lane .agut button[title^="Hide"]').click(),
        [document.querySelectorAll('.arow.lane:not([hidden])').length, document.querySelector('.abar .hint').textContent])""", [2, "2 of 3 lanes shown"]),
    ("lane picker brings it back", """(document.querySelector('.abar button[title^="Choose"]').click(),
        document.querySelector('.apicker button').click(),
        [document.querySelectorAll('.arow.lane:not([hidden])').length, document.querySelectorAll('.apick input:checked').length])""", [3, 3]),
    ("collapse and expand the automation", """(() => { const b = document.querySelector('.abar .atoggle'); b.click();
        const shut = document.querySelector('.alanes').hidden; b.click(); return [shut, document.querySelector('.alanes').hidden]; })()""", [True, False]),
    ("thin lanes", """(() => { const b = document.querySelector('.abar button[title^="Thin"]'); b.click();
        const h = document.querySelector('.arow.lane').getBoundingClientRect().height; b.click(); return h; })()""", 18),
    # playback: change things by hand while paused, then let the song run over the recording
    ("by hand while paused", """(MV.mixer.setValue('o1.opacity', 1), MV.mixer.setValue('mix', 0.85), MV.mixer.setValue('o2.frame.on', 0),
        MV.audio.seek(_t1 + 0.1), [MV.mixer.values['o1.opacity'], MV.mixer.values['o2.frame.on']])""", [1, 0]),
    ("automation plays back", WAIT % """(window._s || (window._s = (MV.audio.play(), 1)), MV.audio.time > _t2 + 0.3 &&
        Math.abs(MV.mixer.values['o1.opacity'] - 0.3) < 0.01 && MV.mixer.values['o2.frame.on'] === 1 && MV.mixer.values.mix < 0.2)""", True),
    ("switch is redrawn", FRAMES % "(MV.mixer.select('o2'), MV.mixer.tick(), document.querySelector('[data-target=o2] .fxhead [data-map=\"o2.frame.on\"]').classList.contains('on'))", True),
    ("objects follow their blocks", """['o1', 'o2'].map(id => !!MV.clips.object(id).follow)""", [True, True]),
    ("clip sits where the block says", WAIT % """(() => { window._c || (window._c = (MV.audio.pause(), MV.audio.seek(_t2), 1)); const t = MV.audio.time;
        const b = MV.arr.data.blocks.find(b => b.obj === 'o2' && b.start <= t && t < b.end); if (!b || obj(1).video.seeking) return false;
        const off = Math.abs(MV.arr.position(b, t) - obj(1).video.currentTime); return Math.min(off, 2 - off) < 0.1; })()""", True),
    ("nothing arranged there means the object is hidden", WAIT % "(MV.audio.seek(_t3 + 3), MV.mixer.tick(), MV.clips.object('o1').blank && MV.clips.object('o2').blank && !MV.clips.visible('o1'))", True),
    ("follow off hands the objects back", FRAMES % "(MV.arr.toggleFollow(), MV.mixer.tick(), [MV.arr.following, MV.clips.object('o1').follow])", [False, None]),
    ("follow on again", "(MV.arr.toggleFollow(), MV.arr.following)", True),
    # overdub: a second pass rewrites only what is touched
    ("second pass keeps untouched lanes", WAIT % """(window._o || (window._o = (MV.audio.seek(_t1 + 0.3), MV.arr.toggleRecord(), 1)),
        MV.arr.recording && MV.audio.time > _t1 + 0.6 && (window._t4 || (window._t4 = (MV.mixer.setValue('o1.opacity', 0.8), MV.audio.time))),
        window._t4 && MV.audio.time > _t4 + 0.6)""", True),
    ("  ...result", """(MV.arr.toggleRecord(), MV.audio.pause(), [MV.arr.value('o1.opacity', _t1 + 0.2).toFixed(2), MV.arr.value('o1.opacity', _t4 + 0.3).toFixed(2),
        MV.arr.value('mix', _t2 + 0.5).toFixed(2), MV.arr.value('o2.frame.on', _t2)])""", ["0.30", "0.80", "0.00", 1]),
    ("undo takes the second pass back", "(MV.arr.undo(), MV.arr.value('o1.opacity', _t4 + 0.3).toFixed(2))", "0.30"),
    ("arrangement file round trip", """(() => { const text = MV.arr.fileText(); const d = JSON.parse(text); const n = d.blocks.length;
        MV.arr.load({blocks: [], lanes: {}}); const ok = MV.arr.openText(text, 'x.json');
        return [d.version, d.song, n > 0, ok, MV.arr.data.blocks.length === n, Object.keys(MV.arr.data.lanes).sort().join(), MV.arr.openText('nope', 'y')]; })()""",
     [1, "song.wav", True, True, True, "mix,o1.opacity,o2.frame.on", False]),
    ("a layer breaks out into 3D at a point in the song: the 3D switch as a toggle lane", """(() => { MV.layers.set3d('o2', false);
        MV.arr.load({blocks: [], lanes: {'o2.3d': [[0, 0], [5, 1]]}}); MV.audio.seek(2); MV.mixer.tick(); const a = MV.layers.is3d('o2');
        MV.audio.seek(7); MV.mixer.tick(); const b = MV.layers.is3d('o2'); MV.audio.seek(1); MV.mixer.tick(); const c = MV.layers.is3d('o2');
        return [a, b, c, MV.arr.value('o2.3d', 6)]; })()""", [False, True, False, 1]),
    # moving a block takes its object's automation with it; other lanes stay put
    ("a moved block takes its automation along", """(() => { MV.arr.load({blocks: [{obj: 'o1', start: 10, end: 14, clip: 'red.mp4', offset: 0, rate: 1, loop: true, in: 0, out: 2}],
        lanes: {'o1.opacity': [[0, 1], [10, 0.2], [12, 0.8], [13.9, 0.2], [14, 1]], 'o2.opacity': [[11, 0.4], [12, 0.6]], zoom: [[11, 1], [12, 1.05]]}});
        MV.arr.move(0, 20); const v = (id, t) => MV.arr.value(id, t).toFixed(2);
        return [MV.arr.data.blocks[0].start, MV.arr.data.blocks[0].end, v('o1.opacity', 22), v('o1.opacity', 20.5), v('o1.opacity', 12), v('o1.opacity', 19), v('o1.opacity', 25),
          v('o2.opacity', 11.5), v('zoom', 11.5)]; })()""", [20, 24, "0.80", "0.35", "1.00", "1.00", "1.00", "0.50", "1.02"]),
    ("undo puts both back", "(MV.arr.undo(), [MV.arr.data.blocks[0].start, MV.arr.value('o1.opacity', 12).toFixed(2)])", [10, "0.80"]),
    ("alt-move leaves the automation", "(MV.arr.move(0, 20, true), [MV.arr.data.blocks[0].start, MV.arr.value('o1.opacity', 12).toFixed(2)])", [20, "0.80"]),
    # a selected part
    ("selecting a part", FRAMES % "(MV.arr.setRange(21, 23), MV.mixer.tick(), [MV.arr.range, !document.querySelector('.arange').hidden])", [[21, 23], True]),
    ("the part as its own arrangement", """(d => [d.blocks.length, d.blocks[0].start, d.blocks[0].end, d.blocks[0].offset, d.lanes['o1.opacity'][0], d.to - d.from])(MV.arr.slice(21, 23))""",
     [1, 0, 2, 1, [0, 1], 2]),
    ("video export of the part", WAIT.replace("8000", "60000") % """(window._x || (window._x = (MV.exporter.last = null, MV.arr.undo(), MV.arr.undo(), MV.arr.setRange(_t1, _t1 + 1), MV.arr.export('video-part'), 1)),
        !MV.exporter.active && !!MV.exporter.last)""", True),
    ("  ...made a video file", "[MV.exporter.last.size > 2000, /^video\\/(mp4|webm)$/.test(MV.exporter.last.type), /^song_\\d-\\d\\d_to_\\d-\\d\\d\\.(mp4|webm)$/.test(MV.exporter.last.name)]",
     [True, True, True]),
    ("  ...an MP4 (ftyp, H.264 and AAC) named .mp4", "mp4Of(MV.exporter.last)", [True, "video/mp4", "ftyp", True, True]),
    # Record output: the live picture, apart from the export
    ("Record output with no sound starts", FRAMES % "(MV.recorder.last = null, MV.params.setOpt('rec.audio', 'none'), document.getElementById('recOut').click(), MV.mixer.tick(), [MV.recorder.active, document.getElementById('recOut').classList.contains('on')])", [True, True]),
    ("  ...an export refuses meanwhile", "(MV.exporter.start(0, 1, 'x', false) ? 'started' : MV.exporter.error)", "Stop Record output first."),
    ("  ...records a while", WAIT % "(window._r0 || (window._r0 = performance.now()), performance.now() - _r0 > 1500)", True),
    # a second or more (a busy headless page can take a few seconds over the 1.5 s wait)
    ("  ...button shows the time", "(t => /^0:0[1-9]$/.test(t) || t)(document.querySelector('#recOut span').textContent)", True),
    ("  ...Shift-R stops it and saves", WAIT % "(window._r1 || (window._r1 = (window.dispatchEvent(new KeyboardEvent('keydown', {key: 'R', shiftKey: true})), 1)), !MV.recorder.active && !!MV.recorder.last)", True),
    ("  ...a picture-only file is named and kept, not empty (it gets a silent audio track)", "[MV.recorder.last.size > 0, /^song_live_\\d{4}-\\d\\d-\\d\\d_\\d\\d-\\d\\d-\\d\\d\\.(mp4|webm)$/.test(MV.recorder.last.name), document.getElementById('recOut').classList.contains('on')]", [True, True, False]),
    ("  ...an MP4 (ftyp, H.264, its silent track AAC) named .mp4", "mp4Of(MV.recorder.last)", [True, "video/mp4", "ftyp", True, True]),
    ("Record output with the song's sound", WAIT % "(window._r2 || (window._r2 = (MV.recorder.last = null, MV.params.setOpt('rec.audio', 'song'), MV.recorder.start(), 1)), MV.recorder.active && performance.now() - 0 > 0 && (window._r3 || (window._r3 = performance.now())) && performance.now() - _r3 > 1500)", True),
    ("  ...stops by button and has sound and picture", WAIT % "(window._r4 || (window._r4 = (document.getElementById('recOut').click(), 1)), !MV.recorder.active && !!MV.recorder.last)", True),
    ("  ...file", "[MV.recorder.last.size > 0, /^video\\/(mp4|webm)$/.test(MV.recorder.last.type), MV.params.opt('rec.audio')]", [True, True, "song"]),
    ("  ...an MP4 (ftyp, H.264 and AAC) named .mp4", "mp4Of(MV.recorder.last)", [True, "video/mp4", "ftyp", True, True]),
    ("Record output in 9:16 makes a 720 × 1280 video", WAIT % "(window._f1 || (window._f1 = (MV.format.set('9:16', 720), MV.recorder.last = null, MV.params.setOpt('rec.audio', 'song'), MV.audio.seek(0), MV.recorder.start(), performance.now())), performance.now() - _f1 > 1500)", True),
    ("  ...its file", WAIT % "(window._f2 || (window._f2 = (MV.recorder.stop(), 1)), !MV.recorder.active && !!MV.recorder.last)", True),
    ("  ...measured from the file", "fmtDims(MV.recorder.last.blob)", [720, 1280]),
    ("  ...an MP4 named .mp4", "mp4Of(MV.recorder.last)", [True, "video/mp4", "ftyp", True, True]),
    ("Export in 1:1 at 1080 makes a 1080 × 1080 video", WAIT.replace("8000", "30000") % "(window._f3 || (window._f3 = (MV.format.set('1:1', 1080), MV.exporter.last = null, MV.exporter.start(0, 1, 'square', false), 1)), !MV.exporter.active && !!MV.exporter.last)", True),
    ("  ...an MP4 named .mp4", "mp4Of(MV.exporter.last)", [True, "video/mp4", "ftyp", True, True]),
    ("  ...measured from the file, then back to 16:9", "fmtDims(MV.exporter.last.blob).then(d => (MV.format.set('16:9', 720), MV.mixer.tick(), [d, document.getElementById('out').width]))", [[1080, 1080], 1280]),
    ("saved under the song's name", WAIT % "!!localStorage.getItem('mv.arr.song.wav')", True),
    # editing
    ("thinning keeps the shape", """(MV.arr.load({blocks: [], lanes: {zoom: Array.from({length: 101}, (_, i) => [i / 10, 0.9 + i * 0.002])}}),
        MV.arr.thin('zoom', 0.01), [MV.arr.data.lanes.zoom.length, MV.arr.value('zoom', 5).toFixed(3)])""", [2, "1.000"]),
    ("click adds a point, double-click removes it", """(() => { const c = document.querySelector('.arow.lane canvas'); const r = c.getBoundingClientRect();
        const ev = (type, x, y, o) => c.dispatchEvent(new PointerEvent(type, Object.assign({clientX: r.left + x, clientY: r.top + y, pointerId: 1, bubbles: true}, o)));
        try { ev('pointerdown', r.width / 2, 6); } catch (e) {} ev('pointerup', r.width / 2, 6);
        const n = MV.arr.data.lanes.zoom.length; const top = MV.arr.data.lanes.zoom[1][1];
        c.dispatchEvent(new MouseEvent('dblclick', {clientX: r.left + r.width / 2, clientY: r.top + 6, bubbles: true}));
        return [n, top > 1.08, MV.arr.data.lanes.zoom.length]; })()""", [3, True, 2]),
    ("a block whose file is not loaded is skipped", FRAMES % """(MV.arr.load({blocks: [{obj: 'o1', start: 0, end: 7, clip: 'nope.mp4', offset: 0, rate: 1, loop: true, in: 0, out: 1}], lanes: {}}),
        MV.mixer.tick(), [MV.clips.object('o1').blank, document.querySelectorAll('.arow.lane').length])""", [True, 0]),
    ("an arrangement from the layer version loads: blocks go to their clip's object, layer lanes are dropped", """(() => {
        MV.arr.load({blocks: [{ch: 1, start: 0, end: 4, clip: 'blue.mp4', offset: 0, rate: 1, loop: true, in: 0, out: 2}, {ch: 3, start: 4, end: 6, clip: 'nowhere.mp4', offset: 0, rate: 1, loop: true, in: 0, out: 1}],
          lanes: {'c1.level': [[0, 1]], 'c2.fx': [[0, 1]], xfade: [[0, 0.5]], zoom: [[0, 1]]}});
        const d = MV.arr.data; return [d.blocks.map(b => b.obj), d.blocks.some(b => 'ch' in b), Object.keys(d.lanes), (MV.arr.redraw(), /layer version/.test(document.querySelector('#arrange .panehead .hint').textContent)),
          MV.arr.openText(JSON.stringify({version: 1, blocks: [{ch: 0, clip: 'red.mp4', start: 1, end: 2, offset: 0, rate: 1, loop: true, in: 0, out: 2}], lanes: {'c3.level': [[0, 1]]}}), 'old.json'),
          MV.arr.data.blocks.map(b => b.obj)]; })()""", [["o2"], False, ["zoom"], True, True, ["o1"]]),
    # dragging clips onto the tracks: 120 BPM from beat 1 at 0 s, so at this zoom drops snap to half seconds
    ("object tracks are named and coloured, with a row to drop a pad for a new track", """(window.trk = (i) => document.querySelectorAll('.arow.track canvas')[i],
        window.tx = (i, t) => { const r = trk(i).getBoundingClientRect(); const v = MV.arr.view; return r.left + (t - v.t0) / v.span * r.width; },
        window.tev = (i, type, t, o) => { const r = trk(i).getBoundingClientRect(); const e = new PointerEvent(type, Object.assign({clientX: tx(i, t), clientY: r.top + 10, pointerId: 1, bubbles: true}, o));
          try { trk(i).dispatchEvent(e); } catch (err) {} },
        window.clipDrag = (d) => { const dt = new DataTransfer(); dt.setData(MV.arr.clipType, JSON.stringify(d)); window.dispatchEvent(new DragEvent('dragstart', {dataTransfer: dt})); return dt; },
        window.dev = (i, type, t, dt, o) => { const r = trk(i).getBoundingClientRect();
          trk(i).dispatchEvent(new DragEvent(type, Object.assign({clientX: tx(i, t), clientY: r.top + 10, dataTransfer: dt, bubbles: true, cancelable: true}, o))); },
        (MV.arr.load({blocks: [], lanes: {}}), MV.clips.show('o1'), MV.clips.show('o2'), MV.mixer.tick(), Array.from(document.querySelectorAll('.arow.track .agut')).map(g => g.textContent + ' ' + !!(g.querySelector('.aswatch') || {style: {}}).style.background)))""",
     ["1 · red.mp4 true", "2 · blue.mp4 true", "+ track false"]),
    ("a pad dropped on its track: a ghost while over it, then a block that replaces what it lands on", """(() => { MV.tempo.setBpm(120);
        MV.arr.load({blocks: [{obj: 'o2', start: 0, end: 10, clip: 'blue.mp4', offset: 0, rate: 1, loop: true, in: 0, out: 2}], lanes: {}}); MV.arr.setView(0, 20); MV.mixer.tick();
        const dt = clipDrag({clip: 'red.mp4', in: 0.5, out: 1.5, mode: 'loop', obj: 'o2', pad: 1});
        dev(1, 'dragover', 4.1, dt); const g = MV.arr.ghost; const ghost = g && [g.ch, g.start, g.end, g.clip];
        dev(1, 'drop', 4.1, dt);
        const bs = MV.arr.data.blocks.filter(b => b.obj === 'o2').sort((a, b) => a.start - b.start).map(b => [b.clip, +b.start.toFixed(2), +b.end.toFixed(2), b.loop, +b.offset.toFixed(2), b.rate]);
        return [ghost, bs, MV.arr.selected && MV.arr.selected.clip, MV.arr.ghost]; })()""",
     [["o2", 4, 6, "red.mp4"], [["blue.mp4", 0, 4, True, 0, 1], ["red.mp4", 4, 6, True, 0.5, 1], ["blue.mp4", 6, 10, True, 0, 1]], "red.mp4", None]),
    ("  ...undo takes it back", "(MV.arr.undo(), MV.arr.data.blocks.length)", 1),
    ("  ...a pad lands on its own object's track whichever track it is dropped on", """(() => { const dt = clipDrag({clip: 'red.mp4', in: 0, out: 2, mode: 'loop', obj: 'o1', pad: 0});
        dev(1, 'dragover', 12, dt); const g = MV.arr.ghost.ch; dev(1, 'drop', 12, dt); const b = MV.arr.data.blocks.find(b => b.start === 12);
        const r = [g, b.obj]; MV.arr.undo(); return r; })()""", ["o1", "o1"]),
    ("  ...a one-shot is its region long; Alt does not snap", """(() => { const dt = clipDrag({clip: 'red.mp4', in: 0.2, out: 1.4, mode: 'oneshot', obj: 'o1', pad: 0});
        dev(0, 'drop', 4.1, dt, {altKey: true}); const b = MV.arr.data.blocks.find(b => b.obj === 'o1');
        return [Math.abs(b.start - 4.1) < 0.05 && b.start !== 4, +(b.end - b.start).toFixed(2), b.loop, b.in, b.out, b.offset]; })()""", [True, 1.2, False, 0.2, 1.4, 0.2]),
    ("  ...a gate pad dropped on the + track row loops on its own track", """(dev(2, 'drop', 14, clipDrag({clip: 'blue.mp4', in: 0, out: 0.5, mode: 'gate', obj: 'o2', pad: 1})),
        (b => [b.loop, b.start, b.end, b.obj])(MV.arr.data.blocks.find(b => b.start === 14)))""", [True, 14, 16, "o2"]),
    ("  ...saved", WAIT % "(localStorage.getItem('mv.arr.song.wav') || '').includes('\"in\":0.2,\"out\":1.4')", True),
    ("the clip bin has a chip per clip that carries the whole clip", """(() => { MV.arr.fillBin(); const chips = Array.from(document.querySelectorAll('#arrange .abin .achip'));
        const chip = chips.find(c => c.dataset.clip === 'red.mp4'); const dt = new DataTransfer(); chip.dispatchEvent(new DragEvent('dragstart', {dataTransfer: dt, bubbles: true}));
        const d = JSON.parse(dt.getData(MV.arr.clipType)); return [chips.length === MV.clips.pool.size, chip.draggable, d.clip, d.in, Math.round(d.out * 10) / 10, d.mode, d.pad]; })()""",
     [True, True, "red.mp4", 0, 2, "loop", None]),
    # trimming with the mouse
    ("hovering a block's edge shows the trim cursor", """(MV.arr.load({blocks: [{obj: 'o1', start: 4, end: 8, clip: 'red.mp4', offset: 0, rate: 1, loop: true, in: 0, out: 2},
        {obj: 'o1', start: 9, end: 12, clip: 'blue.mp4', offset: 0, rate: 1, loop: true, in: 0, out: 2}], lanes: {}}), MV.arr.setView(0, 20), MV.mixer.tick(),
        tev(0, 'pointermove', 7.95), [trk(0).style.cursor, (tev(0, 'pointermove', 6.5), trk(0).style.cursor)])""", ["ew-resize", ""]),
    ("dragging the right edge sets the end and cuts into the neighbour", """(tev(0, 'pointerdown', 8), tev(0, 'pointermove', 9), tev(0, 'pointermove', 10.1), tev(0, 'pointerup', 10.1),
        MV.arr.data.blocks.filter(b => b.obj === 'o1').sort((a, b) => a.start - b.start).map(b => [b.clip, b.start, b.end, b.offset]))""",
     [["red.mp4", 4, 10, 0], ["blue.mp4", 10, 12, 1]]),
    ("dragging the left edge moves the start and keeps the picture in place", """(tev(0, 'pointerdown', 4), tev(0, 'pointermove', 5.1), tev(0, 'pointerup', 5.1),
        (b => [b.start, b.end, b.offset, MV.arr.position(b, 6.3).toFixed(2)])(MV.arr.data.blocks.find(b => b.clip === 'red.mp4')))""", [5, 10, 1, "0.30"]),
    ("  ...out past where it began, wrapping round the loop", """(tev(0, 'pointerdown', 5), tev(0, 'pointermove', 3.1), tev(0, 'pointerup', 3.1),
        (b => [b.start, b.offset, MV.arr.position(b, 6.3).toFixed(2)])(MV.arr.data.blocks.find(b => b.clip === 'red.mp4')))""", [3, 1, "0.30"]),
    ("  ...each trim is one undo", "(MV.arr.undo(), MV.arr.undo(), MV.arr.undo(), MV.arr.data.blocks.map(b => [b.start, b.end]))", [[4, 8], [9, 12]]),
    ("  ...a one-shot cannot start before its in point", """(MV.arr.load({blocks: [{obj: 'o1', start: 4, end: 8, clip: 'red.mp4', offset: 0.5, rate: 1, loop: false, in: 0.5, out: 1.5}], lanes: {}}),
        tev(0, 'pointerdown', 4), tev(0, 'pointermove', 2), tev(0, 'pointerup', 2), tev(0, 'pointerdown', 8), tev(0, 'pointermove', 4.01), tev(0, 'pointerup', 4.01),
        (b => [b.start, b.offset, +b.end.toFixed(2)])(MV.arr.data.blocks[0]))""", [4, 0.5, 4.1]),
    ("the first loop line is a handle for the loop length", """(() => { MV.arr.load({blocks: [{obj: 'o2', start: 0, end: 8, clip: 'red.mp4', offset: 0, rate: 1, loop: true, in: 0, out: 1}], lanes: {}});
        MV.arr.setView(0, 20); MV.mixer.tick(); tev(1, 'pointermove', 1); const cur = trk(1).style.cursor;
        tev(1, 'pointerdown', 1); tev(1, 'pointermove', 1.3); tev(1, 'pointermove', 1.55); const b = MV.arr.data.blocks[0]; const mid = [b.in, b.out, MV.arr.readout];
        tev(1, 'pointermove', 3.4); const top = b.out; tev(1, 'pointerup', 3.4); MV.arr.redraw();
        return [cur, mid, top, MV.arr.readout, document.querySelector('#arrange .panehead .hint').textContent]; })()""",
     ["col-resize", [0, 1.5, "loop 1.50 s · 3 beats"], 2, None, "Loop length 2.00 s · 4 beats."]),
    ("  ...undo puts the loop back", "(MV.arr.undo(), MV.arr.data.blocks[0].out)", 1),
    ("clearing a pad takes its object's blocks and lanes; Undo brings them back", FRAMES % """(() => { MV.mixer.takeFiles([new File([vid('red')], 'tmp.mp4', {type: 'video/mp4'})]);
        const id = oid(2); MV.arr.load({blocks: [{obj: id, start: 1, end: 3, clip: 'tmp.mp4', offset: 0, rate: 1, loop: true, in: 0, out: 2}], lanes: {[id + '.x']: [[0, 1]]}});
        MV.mixer.tick(); const had = [MV.arr.tracks.includes(id), MV.arr.data.blocks.length];
        MV.clips.clearPad(2); MV.mixer.tick(); const gone = [MV.arr.tracks.includes(id), MV.arr.data.blocks.length, Object.keys(MV.arr.data.lanes).length];
        MV.arr.undo(); const back = [MV.arr.data.blocks.length, Object.keys(MV.arr.data.lanes).length]; MV.arr.load({blocks: [], lanes: {}});
        return [had, gone, back]; })()""", [[True, 1], [False, 0, 0], [1, 1]]),

    # resizable dividers between the panes
    ("dividers sit on the pane edges", """(MV.mixer.setMode('perform'), MV.mixer.togglePane('arrange', true), MV.mixer.togglePane('clips', true), MV.mixer.togglePane('inspector', true),
        window.dvd = (k) => document.querySelector('.divider[data-edge=' + k + ']'),
        window.dragDiv = (k, dx, dy) => { const d = dvd(k); const r = d.getBoundingClientRect(); const x = r.left + r.width / 2, y = r.top + r.height / 2;
          const ev = (type, x, y) => { try { d.dispatchEvent(new PointerEvent(type, {clientX: x, clientY: y, pointerId: 2, bubbles: true})); } catch (e) {} };
          ev('pointerdown', x, y); ev('pointermove', x + dx / 2, y + dy / 2); ev('pointermove', x + dx, y + dy); ev('pointerup', x + dx, y + dy); },
        window.box = (id) => document.getElementById(id).getBoundingClientRect(),
        ['clips', 'inspector', 'split'].map(k => !dvd(k).hidden && Math.abs((k === 'split' ? dvd(k).getBoundingClientRect().top + 3 - box('arrange').top
          : dvd(k).getBoundingClientRect().left + 3 - box(k === 'clips' ? 'clips' : 'console').right)) < 1.5))""", [True, True, True]),
    ("dragging them resizes the panes, within limits", """(() => { const c0 = box('clips').width, i0 = box('console').width, a0 = box('arrange').height;
        dragDiv('clips', 100, 0); dragDiv('inspector', 60, 0); dragDiv('split', 0, -50);
        const got = [Math.round(box('clips').width - c0), Math.round(box('console').width - i0), Math.round(box('arrange').height - a0)];
        dragDiv('inspector', -900, 0); got.push(Math.round(box('console').width)); dragDiv('inspector', 76, 0);
        return got.concat([MV.params.opt('ui.sizes.perform').clips - Math.round(c0), MV.params.opt('ui.sizes.perform').inspector]); })()""",
     [100, 60, 50, 220, 100, 296]),
    ("  ...saved per mode, so they come back", WAIT % "(JSON.parse(localStorage.getItem('mv.mixer.v1')).opts['ui.sizes.perform'] || {}).clips > 600", True),
    ("  ...each mode has its own", """(() => { const w = box('clips').width; MV.mixer.setMode('arrange'); MV.mixer.togglePane('clips', true);
        const there = box('clips').width; const s0 = box('stage').height; dragDiv('split', 0, 40); const s1 = box('stage').height;
        MV.mixer.togglePane('clips', false); MV.mixer.setMode('perform');
        return [Math.round(w - there), Math.round(s1 - s0), Math.round(box('clips').width) === Math.round(w)]; })()""", [100, 40, True]),
    ("  ...double-click puts one back", """(dvd('clips').dispatchEvent(new MouseEvent('dblclick', {bubbles: true})),
        [Math.round(box('clips').width), 'clips' in MV.params.opt('ui.sizes.perform')])""", [600, False]),
    ("  ...tidy", "(MV.params.setOpt('ui.sizes.perform', {}), MV.params.setOpt('ui.sizes.arrange', {}), MV.mixer.setMode('perform'), MV.mixer.togglePane('arrange', true), document.documentElement.style.getPropertyValue('--arr-h'))", ""),
]

# Ping-pong: the ramp clip's brightness rises with time (frame n is 2n of 255 at
# 30 a second, so the picture says where in the clip it is), so reading the centre
# pixel shows whether the picture really runs backwards on the way back.
# ppRun(secs, pick) runs frames for secs seconds, sampling [pos, dir, red, song time, from the cache]
# each frame (pick() gives { pos, dir }); ppFit checks the samples on the way back
# against a straight line fitted to the forward ones, and that they get darker.
# The first pass back may seek where the cache missed frames (a slow headless page
# hands out few video frames), so only its getting darker is checked; the rounds
# from a full cache are checked frame by frame.
PP_HELPERS = """
window.ppRun = (secs, pick) => new Promise(r => { const out = []; const t0 = performance.now(); const id = setInterval(() => { try {
    MV.mixer.tick(); const st = pick(); if (st) out.push([st.pos, st.dir, rgb()[0], MV.audio.time, MV.mixer.fx.ppFromCache(window._po) ? 1 : 0]);
    if (performance.now() - t0 > secs * 1000) { clearInterval(id); r(out); } } catch (e) { clearInterval(id); r('THREW ' + e); } }, 25); });
window.ppFit = (S) => { if (typeof S === 'string') return S;
  const fw = S.filter(x => x[1] > 0 && x[0] > 1.15 && x[0] < 2.85), bk = S.filter(x => x[1] < 0 && x[0] > 1.15 && x[0] < 2.85);
  if (fw.length < 5 || bk.length < 5) return ['few samples', fw.length, bk.length];
  const n = fw.length, mx = fw.reduce((a, x) => a + x[0], 0) / n, my = fw.reduce((a, x) => a + x[2], 0) / n;
  const k = fw.reduce((a, x) => a + (x[0] - mx) * (x[2] - my), 0) / fw.reduce((a, x) => a + (x[0] - mx) ** 2, 0);
  const err = bk.map(x => Math.abs(x[2] - (my + k * (x[0] - mx))));
  const good = err.filter(e => e < 18).length / err.length;
  const third = Math.max(1, Math.floor(bk.length / 3));
  const early = bk.slice(0, third).reduce((a, x) => a + x[2], 0) / third, late = bk.slice(-third).reduce((a, x) => a + x[2], 0) / third;
  return [k > 40, good >= 0.75 || ['off', good, k, err.map(Math.round)], early > late + 30]; };
"""
PP_CHECKS = [
    ("ping-pong: a ramp clip on a pad, the mode is a button in the pad card", """(eval(window._ppHelpers), MV.params.setOpt('fx.master', false), hideAll(), MV.audio.seek(0), MV.audio.play(), MV.arr.load({blocks: [], lanes: {}}),
        MV.mixer.takeFiles([vid('ramp')]), window._pi = MV.clips.pads.findIndex(p => p && p.clip === 'ramp.mp4'), MV.clips.selectPad(_pi),
        Array.from(document.querySelectorAll('.padcard .pmodes button')).map(b => b.textContent))""", ["Loop", "Ping-pong", "One-shot", "Gate"]),
    ("  ...Ping-pong is saved with the pad, the tile shows ⇄ and the card a note", FRAMES % """(btn('Ping-pong').click(), MV.clips.pads[_pi].in = 1, MV.clips.pads[_pi].out = 3, MV.mixer.tick(),
        [MV.params.opt('pads')[_pi].mode, pad(_pi).querySelector('.pname').textContent, btn('Ping-pong').classList.contains('on'),
         !document.querySelector('.padcard .ppnote').hidden, MV.clips.cued != null || /⇄/.test(document.querySelector('.pvlabel').textContent)])""",
     ["pingpong", "⇄ ramp.mp4", True, True, True]),
    # at half speed (a 2 s region takes 4 s each way), so a slow headless page still gets enough samples
    ("  ...the clip goes forward, then back: the picture gets darker again on the way back", """(window._po = oid(_pi), MV.mixer.setValue(_po + '.speed', -1), MV.audio.seek(1), MV.audio.play(), MV.clips.showPad(_pi),
        ppRun(9, () => MV.clips.ppState(_po)).then(S => (window._pp1 = S, (f => typeof f === 'string' || f[0] === 'few samples' ? f : f[2])(ppFit(S)))))""", True),
    ("  ...the pad's bar went up and came back down", "(_pp1.some(x => x[1] < 0 && x[0] < 1.5) && _pp1.some(x => x[0] > 2.8))", True),
    ("  ...one pass forward filled the cache, at reduced size within the budget", """(i => [i.mode, i.stride, i.n, i.filled >= 5, i.w, i.h, i.bytes <= MV.mixer.fx.ppBudget,
        MV.mixer.fx.ppBudget / 1048576, MV.clips.ppState(_po).full])(MV.mixer.fx.ppInfo(_po))""", ["cache", 1, 61, True, 64, 36, True, 150, True]),
    ("  ...the next round plays from the cache both ways, still going back", """(MV.audio.seek(1), MV.audio.play(), ppRun(8.5, () => MV.clips.ppState(_po))).then(S => [ppFit(S), MV.clips.object(_po).video.paused,
        S.filter(x => x[4]).length > S.length * 0.6 || S.map(x => x[4]).join('')])""", [[True, True, True], True, True]),
    ("  ...a new region frees the cache", FRAMES % """(MV.audio.seek(1), MV.audio.play(), MV.clips.pads[_pi].in = 0.5, MV.clips.showPad(_pi), MV.mixer.tick(),
        [MV.mixer.fx.ppInfo(_po).key.endsWith('0.500|3.000'), MV.mixer.fx.ppInfo(_po).filled < 30, MV.clips.ppState(_po).full])""", [True, True, False]),
    ("pos() folds ping-pong time into in..out..in", """(MV.audio.pause(), b => [0.5, 1.5, 2, 3, 4.5, 5].map(t => MV.arr.position(b, t).toFixed(2) + (MV.arr.direction(b, t) < 0 ? '<' : '>')))(
        {offset: 1, start: 0, rate: 1, loop: true, pp: true, in: 1, out: 3})""", ["1.50>", "2.50>", "3.00>", "2.00<", "1.50>", "2.00>"]),
    ("  ...an offset past out starts on the way back; at half speed too", """[MV.arr.position({offset: 4, start: 0, rate: 1, loop: true, pp: true, in: 1, out: 3}, 0.5).toFixed(2),
        MV.arr.position({offset: 1, start: 2, rate: 0.5, loop: true, pp: true, in: 1, out: 3}, 8).toFixed(2)]""", ["1.50", "2.00"]),
    ("  ...cut in two, the second half goes on the same way", """(MV.arr.load({blocks: [{obj: _po, start: 0, end: 8, clip: 'ramp.mp4', offset: 1, rate: 1, loop: true, pp: true, in: 1, out: 3}], lanes: {}}),
        (s => s.blocks.map(b => [b.start, b.offset.toFixed(2), MV.arr.position(b, 1).toFixed(2)]))(MV.arr.slice(3, 6)))""", [[0, "4.00", "1.00"]]),
    ("old arrangement files (no ping-pong flag) still load and loop; a stray flag is dropped", """(MV.arr.openText(JSON.stringify({version: 1, blocks: [
          {obj: _po, start: 0, end: 4, clip: 'ramp.mp4', offset: 1, rate: 1, loop: true, in: 1, out: 3},
          {obj: _po, start: 5, end: 6, clip: 'ramp.mp4', offset: 1, rate: 1, loop: false, pp: true, in: 1, out: 3}], lanes: {}}), 'old.arrangement.json'),
        MV.arr.data.blocks.map(b => ['pp' in b, MV.arr.position(b, b.start + 2.5).toFixed(2)]))""", [[False, "1.50"], [False, "3.00"]]),
    ("dragging a ping-pong pad to the timeline makes a ping-pong block, there and back long", """(MV.arr.load({blocks: [], lanes: {}}),
        (b => [b.pp, b.loop, b.in, b.out, b.end - b.start])(MV.arr.place(_po, 2, MV.clips.dragData(_pi))))""", [True, True, 0.5, 3, 5]),
    ("  ...its turns are drawn, and the first turn's handle sets one direction's length", """(() => { MV.arr.load({blocks: [{obj: _po, start: 0, end: 8, clip: 'ramp.mp4', offset: 1, rate: 1, loop: true, pp: true, in: 1, out: 2}], lanes: {}});
        MV.arr.setView(0, 20); MV.mixer.tick(); const i = MV.arr.tracks.indexOf(_po); tev(i, 'pointermove', 1); const cur = trk(i).style.cursor;
        const ro = MV.arr.readout; tev(i, 'pointerdown', 1); tev(i, 'pointermove', 1.3); tev(i, 'pointermove', 1.5); const b = MV.arr.data.blocks[0];
        const got = [cur, ro, b.in, b.out, b.offset, MV.arr.position(b, 2).toFixed(2), MV.arr.readout]; tev(i, 'pointerup', 1.5); MV.arr.redraw(); return got; })()""",
     ["col-resize", "ping-pong 1.00 s each way · 2 beats", 1, 2.5, 1, "2.00", "ping-pong 1.50 s each way · 3 beats"]),
    ("  ...starting on the way back, it keeps the picture at the start", """(() => { MV.arr.load({blocks: [{obj: _po, start: 0, end: 8, clip: 'ramp.mp4', offset: 2.5, rate: 1, loop: true, pp: true, in: 1, out: 2}], lanes: {}});
        MV.mixer.tick(); const i = MV.arr.tracks.indexOf(_po); const b = MV.arr.data.blocks[0]; const p0 = MV.arr.position(b, 0);
        tev(i, 'pointerdown', 1.5); tev(i, 'pointermove', 2); tev(i, 'pointermove', 2.5); tev(i, 'pointerup', 2.5);
        return [p0, MV.arr.position(b, 0), MV.arr.direction(b, 0), b.out, MV.arr.position(b, 2.5 - 1e-6).toFixed(2)]; })()""", [1.5, 1.5, -1, 3, "3.00"]),
    ("Rec records a ping-pong pad as ping-pong blocks", WAIT.replace("8000", "20000") % """(window._ppr || (window._ppr = (MV.arr.load({blocks: [], lanes: {}}), MV.clips.pads[_pi].in = 1,
        MV.clips.showPad(_pi), MV.audio.seek(10), MV.arr.toggleRecord(), window._ppT = MV.audio.time, 1)),
        MV.arr.recording && MV.audio.time > _ppT + 9)""", True),
    # (a busy page can see the song clock jump, which starts a fresh pass, so there may be several blocks)
    ("  ...the blocks: ping-pong, their region and speed, and one of them is on the way back", """(MV.arr.toggleRecord(), MV.audio.pause(), (bs => [bs.length >= 1, bs.every(b => b.pp === true && b.loop && b.in === 1 && b.out === 3),
        bs.some(b => b.offset > 3 || b.offset + (b.end - b.start) * b.rate > 3.1), bs[0].rate])(MV.arr.data.blocks.filter(b => b.obj === _po)))""", [True, True, True, 0.5]),
    ("following the song, a ping-pong block goes back with the right picture", """(MV.arr.load({blocks: [{obj: _po, start: 12, end: 30, clip: 'ramp.mp4', offset: 1, rate: 0.5, loop: true, pp: true, in: 1, out: 3}], lanes: {}}),
        MV.audio.seek(12), MV.audio.play(), ppRun(9, () => { const f = MV.clips.object(_po).follow; return f && !f.blank ? { pos: f.pos, dir: f.dir } : null; })
          .then(S => (MV.audio.pause(), ppFit(S))))""", [True, True, True]),
    ("  ...paused, it seeks to the frame", FRAMES % """(MV.audio.seek(12 + 5), MV.mixer.tick(), (f => [f.dir, f.pos.toFixed(2)])(MV.clips.object(_po).follow))""", [-1, "2.50"]),
    ("  ...tidy", "(MV.arr.load({blocks: [], lanes: {}}), MV.params.reset(_po + '.speed'), MV.clips.clearPad(_pi), MV.clips.pads[_pi])", None),
]

# Overdub modes: Latch / Touch, Punch in/out and Add, on the 40-second test song with
# red.mp4 and blue.mp4 still on pads 1 and 2. Times come from the song as it runs.
# _ovA / _ovB: the two objects; _ovL: a lane on A's opacity rising 0.2 -> 0.6 over the
# song (old(t) = 0.2 + 0.01 t); a block of blue.mp4 on B over the whole song;
# _ovPos(t): where the arranged blue block on B has its clip at t.
OV_SETUP = """(MV.audio.pause(), hideAll(), MV.arr.armed && MV.arr.toggleRecord(),
    window._ovA = oid(0), window._ovB = oid(1), window._ovL = _ovA + '.opacity', window._ovOld = (t) => 0.2 + 0.01 * t,
    window._ovNear = (a, b) => Math.abs(a - b) < 0.02,
    window._ovSplit = () => { const bs = MV.arr.data.blocks.filter(b => b.obj === _ovB).sort((a, b) => a.start - b.start); const f = bs[0], l = bs[bs.length - 1], mid = bs.slice(1, -1);
      return { n: bs.length, f, l, a: mid.length ? mid[0].start : null, b: mid.length ? mid[mid.length - 1].end : null, first: mid[0] || {},
        joined: bs.every((b, i) => i === 0 || Math.abs(b.start - bs[i - 1].end) < 1e-6) }; },
    window._ovPos = (t) => { const b = MV.arr.data.blocks.find(b => b.obj === _ovB && b.start <= t && t < b.end); return b ? MV.arr.position(b, t) : null; },
    MV.params.setOpt('arr.touch', %s), MV.params.setOpt('arr.punch', %s), MV.params.setOpt('arr.add', %s), MV.arr.setRange(%s),
    MV.arr.load({blocks: [{obj: _ovB, start: 0, end: 40, clip: 'blue.mp4', offset: 0, rate: 1, loop: true, in: 0, out: 2}], lanes: {[_ovL]: [[0, 0.2], [40, 0.6]]}}),
    window._ovBefore = JSON.stringify(MV.arr.data), MV.audio.seek(%s), true)"""
OV_CHECKS = [
    ("overdub: Latch is the default; the switch, Punch and Add sit by Rec with learn dots", FRAMES % """(MV.params.setOpt('arr.touch', false), MV.params.setOpt('arr.punch', false), MV.params.setOpt('arr.add', false), MV.mixer.tick(),
        [document.getElementById('arrTouch').textContent, MV.arr.touch, !!document.querySelector('[data-learn="arr.touch"]'), !!document.querySelector('[data-learn="arr.punch"]'),
         !!document.querySelector('[data-learn="arr.add"]'), ['arr.touch', 'arr.punch', 'arr.add'].every(id => MV.params.target(id) && MV.params.target(id).type === 'button')])""",
     ["Latch", False, True, True, True, True]),
    ("  ...a learned button toggles Touch, lights it, the label says Touch", FRAMES % """(() => { const P2 = 'Ableton Push 2 User Port'; window._fo2 = MV.midi.fakeOutput(P2); MV.midi.toggleLearn('arr.touch');
        MV.midi.inject(P2, [0xb0, 22, 127]); MV.midi.inject(P2, [0xb0, 22, 0]); MV.mixer.tick(); const off = MV.arr.touch; _fo2.sent.length = 0;
        MV.midi.inject(P2, [0xb0, 22, 127]); MV.midi.inject(P2, [0xb0, 22, 0]); MV.mixer.tick(); const lit = _fo2.sent.filter(m => m[0] === 0xb0 && m[1] === 22).length;
        const r = [off, MV.arr.touch, lit > 0, document.getElementById('arrTouch').textContent]; MV.midi.toggleLearn('arr.touch'); MV.midi.fakeOutput(P2, false); return r; })()""",
     [False, True, True, "Touch"]),
    ("  ...and it is saved", WAIT % "(JSON.parse(localStorage.getItem('mv.mixer.v1')).opts || {})['arr.touch'] === true", True),
    ("  ...all three are in the palette", """(() => { MV.params.setOpt('arr.touch', false); MV.palette.open(); const i = document.activeElement; i.value = 'arrangement'; i.dispatchEvent(new Event('input'));
        const l = MV.palette.labels(); MV.palette.close(); return ['Latch / Touch', 'Punch in/out', 'Add pads'].map(w => l.some(x => x.includes(w))); })()""", [True, True, True]),

    # Latch, as before: a slider moved once is held until Rec stops; a pad pressed then hidden leaves a gap.
    ("Latch: record", OV_SETUP % ("false", "false", "false", "null", "1"), True),
    ("  ...move a slider, press a pad, hide it", WAIT % """(window._la || (window._la = (MV.arr.toggleRecord(), 1)), MV.arr.recording && MV.audio.time > 2 &&
        (window._la1 || (window._la1 = (MV.mixer.setValue(_ovL, 0.9), MV.clips.show(_ovB), MV.audio.time))) && MV.audio.time > _la1 + 1 &&
        (window._la2 || (window._la2 = (MV.clips.hide(_ovB), MV.audio.time))) && MV.audio.time > _la2 + 1)""", True),
    ("  ...the lane holds to the end and the object stays hidden after the press", """(MV.arr.toggleRecord(), MV.audio.pause(), window._la3 = MV.audio.time,
        [_ovNear(MV.arr.value(_ovL, _la1 - 0.3), _ovOld(_la1 - 0.3)), MV.arr.value(_ovL, _la1 + 0.5).toFixed(2), MV.arr.value(_ovL, _la3 - 0.1).toFixed(2),
         _ovPos(_la2 + 0.5) === null, _ovPos(_la1 - 0.3) !== null])""", [True, "0.90", "0.90", True, True]),
    ("  ...undo takes the pass back", "(MV.arr.undo(), JSON.stringify(MV.arr.data) === _ovBefore)", True),

    # Touch, mouse: held from _tm1 to _tm2 (no input between), then the old curve is back after the ramp.
    ("Touch: record", OV_SETUP % ("true", "false", "false", "null", "1"), True),
    ("  ...hold a slider with the mouse in the middle of the lane, then let go", WAIT % """(window._tm || (window._tm = (MV.arr.toggleRecord(), 1)), MV.arr.recording && MV.audio.time > 2 &&
        (window._tm1 || (window._tm1 = (MV.arr.hold(_ovL, true), MV.mixer.setValue(_ovL, 0.9), MV.audio.time))) && MV.audio.time > _tm1 + 1 &&
        (window._tm2 || (window._tm2 = (window._tmHeld = MV.arr.latched.includes(_ovL), MV.arr.hold(_ovL, false), MV.audio.time))) && MV.audio.time > _tm2 + 1)""", True),
    ("  ...still written while held without moving; the old curve resumes after it, no jump", """(() => { const back = !MV.arr.latched.includes(_ovL) && _ovNear(MV.mixer.values[_ovL], _ovOld(MV.audio.time));
        MV.arr.toggleRecord(); MV.audio.pause(); const v = (t) => MV.arr.value(_ovL, t);
        const ramp = [0.05, 0.1, 0.15, 0.2].map(d => v(_tm2 + d)); const glide = ramp.every((x, i) => x < 0.9 + 1e-6 && x > _ovOld(_tm2 + 0.25) - 1e-6 && (i === 0 || x <= ramp[i - 1] + 1e-6));
        return [_tmHeld, back, _ovNear(v(_tm1 - 0.3), _ovOld(_tm1 - 0.3)), v(_tm1 + 0.5).toFixed(2), v(_tm2 - 0.05).toFixed(2), glide,
          _ovNear(v(_tm2 + 0.4), _ovOld(_tm2 + 0.4)), _ovNear(v(_tm2 + 0.9), _ovOld(_tm2 + 0.9))]; })()""", [True, True, True, "0.90", "0.90", True, True, True]),
    ("  ...undo takes the pass back", "(MV.arr.undo(), JSON.stringify(MV.arr.data) === _ovBefore)", True),

    # Touch, MIDI knob: written while it moves; let go 300 ms after its last message.
    ("Touch: a knob", "(" + OV_SETUP % ("true", "false", "false", "null", "1") + ", MV.midi.toggleLearn(_ovL), MV.midi.inject('Test Knobs', [0xb0, 41, 0]), MV.midi.describe(_ovL))", "Test Knobs: CC 41 (ch 1)"),
    ("  ...turned up while recording, then left alone", WAIT % """(window._tk || (window._tk = (MV.arr.toggleRecord(), 1)), MV.arr.recording && MV.audio.time > 2 &&
        (window._tk1 || (window._tk1 = (() => { for (let v = 0; v <= 127; v += 8) MV.midi.inject('Test Knobs', [0xb0, 41, v]); MV.midi.inject('Test Knobs', [0xb0, 41, 127]);
          window._tkNow = performance.now(); window._tkOn = MV.arr.latched.includes(_ovL); return MV.audio.time; })())) &&
        (window._tkOff || (!MV.arr.latched.includes(_ovL) && (window._tkOff = performance.now() - _tkNow))) && MV.audio.time > _tk1 + 1.2)""", True),
    ("  ...it was let go after the timeout, and the old curve came back", """(() => { MV.arr.toggleRecord(); MV.audio.pause(); const v = (t) => MV.arr.value(_ovL, t);
        const r = [_tkOn, _tkOff >= 300 && _tkOff < 3000, v(_tk1).toFixed(2), _ovNear(v(_tk1 + 0.3), _ovOld(_tk1 + 0.3)), _ovNear(v(_tk1 + 1), _ovOld(_tk1 + 1)),
          _ovNear(v(_tk1 - 0.3), _ovOld(_tk1 - 0.3))]; MV.midi.toggleLearn(_ovL); return r; })()""", [True, True, "1.00", True, True, True]),
    ("  ...undo", "(MV.arr.undo(), JSON.stringify(MV.arr.data) === _ovBefore)", True),

    # Touch, a pad: the press is written until it is hidden, then the old block plays on.
    ("Touch: a pad press", OV_SETUP % ("true", "false", "false", "null", "1"), True),
    ("  ...pressed over the arranged block, then hidden", WAIT % """(window._tp || (window._tp = (MV.arr.toggleRecord(), 1)), MV.arr.recording && MV.audio.time > 2 &&
        (window._tp1 || (window._tp1 = (MV.clips.show(_ovB), MV.audio.time))) && MV.audio.time > _tp1 + 1 &&
        (window._tp2 || (window._tp2 = (MV.clips.hide(_ovB), MV.audio.time))) &&
        (window._tpBack || (window._tpBack = !!MV.clips.object(_ovB).follow && MV.clips.shownIds().includes(_ovB))) && MV.audio.time > _tp2 + 1)""", True),
    ("  ...a block for the press, the old one before and after it, going on as before", """(() => { MV.arr.toggleRecord(); MV.audio.pause();
        const s = _ovSplit();
        return [_tpBack, s.n >= 3, s.f.start, Math.abs(s.a - _tp1) < 0.15, Math.abs(s.b - _tp2) < 0.15, s.first.offset < 0.3, s.joined, s.l.end,
          Math.abs(MV.arr.position(s.l, _tp2 + 0.5) - (_tp2 + 0.5) % 2) < 0.01]; })()""", [True, True, 0, True, True, True, True, 40, True]),
    ("  ...undo", "(MV.arr.undo(), JSON.stringify(MV.arr.data) === _ovBefore)", True),

    # Add (in Latch): presses add blocks; the old block is split, not lost.
    ("Add: a pad press", OV_SETUP % ("false", "false", "true", "null", "1"), True),
    ("  ...pressed over the arranged block, then hidden", WAIT % """(window._ta || (window._ta = (MV.arr.toggleRecord(), 1)), MV.arr.recording && MV.audio.time > 2 &&
        (window._ta1 || (window._ta1 = (MV.clips.show(_ovB), MV.audio.time))) && MV.audio.time > _ta1 + 1 &&
        (window._ta2 || (window._ta2 = (MV.clips.hide(_ovB), MV.audio.time))) && MV.audio.time > _ta2 + 1)""", True),
    ("  ...the old block is split around the new one and resumes after it", """(() => { MV.arr.toggleRecord(); MV.audio.pause();
        const s = _ovSplit();
        return [s.n >= 3, s.f.start, Math.abs(s.a - _ta1) < 0.15, Math.abs(s.b - _ta2) < 0.15, s.joined, s.l.end,
          Math.abs(MV.arr.position(s.l, _ta2 + 0.5) - (_ta2 + 0.5) % 2) < 0.01]; })()""", [True, 0, True, True, True, 40, True]),
    ("  ...undo", "(MV.arr.undo(), JSON.stringify(MV.arr.data) === _ovBefore)", True),

    # Punch 3..5 s, from 1 s: moves and a press in the pre-roll are played, not written;
    # what is held at the punch-in is written from 3 to 5; nothing after 5 changes.
    ("Punch: the selected part shows red punch markers", FRAMES % ("(" + OV_SETUP % ("false", "true", "false", "3, 5", "1") + ", MV.arr.setView(0, 20), MV.mixer.tick(), document.querySelector('.arange').classList.contains('punch') && !document.querySelector('.arange').hidden)"), True),
    ("  ...record from a pre-roll", WAIT.replace("8000", "15000") % """(window._pu || (window._pu = (MV.arr.toggleRecord(), 1)), MV.arr.recording && MV.audio.time > 1.6 &&
        (window._pu1 || (window._pu1 = (MV.mixer.setValue(_ovL, 0.9), MV.clips.show(_ovB), window._puPre = MV.arr.latched.length, MV.audio.time))) && MV.audio.time > 3.6 &&
        (window._pu2 || (window._pu2 = (MV.mixer.setValue(_ovL, 0.7), MV.audio.time))) && MV.audio.time > 5.3 &&
        (window._pu3 || (window._pu3 = (MV.mixer.setValue(_ovL, 0.1), MV.clips.hide(_ovB), window._puPost = MV.arr.latched.length, MV.audio.time))) && MV.audio.time > 6.2)""", True),
    ("  ...only 3..5 was written: the lane and the blocks outside it are as they were", """(() => { MV.arr.toggleRecord(); MV.audio.pause(); const v = (t) => MV.arr.value(_ovL, t);
        const s = _ovSplit();
        return [_pu1 < 3, _puPre, _puPost, [1.5, 2.5, 2.95].every(t => _ovNear(v(t), _ovOld(t))), _pu2 < 4.95, v((_pu2 + 5) / 2).toFixed(2), v(4.98).toFixed(2), [5.02, 5.5, 6.1, 10].every(t => _ovNear(v(t), _ovOld(t))),
          [s.f.start, s.f.end, s.a, s.b, s.l.start, s.l.end], s.joined, Math.abs(MV.arr.position(s.l, 6) - 0) < 0.01, Math.abs(MV.arr.position(s.first, 3.5) - ((3.5 - _pu1) % 2)) < 0.15]; })()""",
     [True, 0, 0, True, True, "0.70", "0.70", True, [0, 3, 3, 5, 5, 40], True, True, True]),
    ("  ...undo", "(MV.arr.undo(), JSON.stringify(MV.arr.data) === _ovBefore)", True),
    ("  ...tidy", "(MV.params.setOpt('arr.punch', false), MV.params.setOpt('arr.add', false), MV.params.setOpt('arr.touch', false), MV.arr.setRange(null), MV.arr.load({blocks: [], lanes: {}}), hideAll(), true)", True),
]

# Modulation (src/mod.js): LFOs and macros. The LFO clock is stopped (MV.mod.manual)
# and moved by MV.mod.step(dt), so each shape's values are known exactly; tempo-synced
# LFOs read MV.tempo.beat() on a frozen clock (MV.tempo.fakeNow).
MOD_HELPERS = """
window.mset = (n, o) => { for (const k in o) MV.params.set('lfo' + n + '.' + k, o[k]); };
window.mreset = (n) => { for (const p of MV.mod.LFO_PARAMS) MV.params.set(MV.mod.lid(n, p.id), p.def); MV.mod.setRetrig(n, 'free'); MV.mod.reset(n); };
window.mclear = () => { for (let n = 1; n <= 8; n++) while (MV.mod.config.lfos[n - 1].targets.length) MV.mod.removeTarget(n, 0);
  for (let n = 1; n <= 16; n++) for (const x of MV.mod.config.macros[n - 1].maps) MV.mod.unmapMacro(n, x.id); MV.mod.step(0); };
window.mnear = (a, b, e) => Math.abs(a - b) < (e || 1e-6);
window.mN = (id) => MV.params.norm(id, MV.params.values[id]);
window.mdown = (e, type, x, o) => { const r = e.getBoundingClientRect(); e.dispatchEvent(new PointerEvent(type, Object.assign({ bubbles: true, cancelable: true, pointerId: 1, button: 0, clientX: x != null ? x : r.left + r.width / 2, clientY: r.top + r.height / 2 }, o))); };
true
"""
MOD_CHECKS = [
    ("mod: helpers, the LFO clock stopped", "(eval(" + json.dumps(MOD_HELPERS) + "), MV.mod.manual = true, MV.audio.pause(), hideAll(), mclear(), true)", True),
    ("mod: 8 LFOs and 16 macros are sliders (mappable, automatable), not built until a pane opens",
     "[!!MV.params.specs['lfo1.rate'] && !!MV.params.specs['lfo8.amount'], !!MV.params.specs['macro16'], MV.params.target('lfo3.phase').type, MV.arr.label('lfo2.rate'), MV.arr.label('macro4')]",
     [True, True, "slider", "LFO 2 Rate", "Macro 4"]),
    ("mod: sine, triangle, saw up, saw down, square at 0, 1/4, 1/2, 3/4 of a cycle", """(() => { const out = []; for (let s = 0; s < 5; s++) { mreset(1); mset(1, {shape: s}); MV.mod.reset(1); const r = [];
        for (let k = 0; k < 4; k++) { MV.mod.step(k ? 0.25 : 0); r.push(+MV.mod.out(1).raw.toFixed(3) + 0); } out.push(MV.mod.SHAPES[s] + ' ' + r.join(' ')); } return out; })()""",
     ["Sine 0 1 0 -1", "Triangle 0 1 0 -1", "Saw up -1 -0.5 0 0.5", "Saw down 1 0.5 0 -0.5", "Square 1 1 -1 -1"]),
    ("  ...pulse width, phase, fade-in and smooth", """(() => { mreset(1); mset(1, {shape: 4, width: 0.3}); MV.mod.reset(1); MV.mod.step(0.25); const a = MV.mod.out(1).raw; MV.mod.step(0.1); const b = MV.mod.out(1).raw;
        mreset(1); mset(1, {phase: 0.25}); MV.mod.reset(1); MV.mod.step(0); const c = MV.mod.out(1).raw;
        mreset(1); mset(1, {fade: 1}); MV.mod.reset(1); MV.mod.step(0.5); const d = MV.mod.out(1).amp; MV.mod.step(0.6); const e = MV.mod.out(1).amp;
        mreset(1); mset(1, {shape: 4, smooth: 1}); MV.mod.reset(1); MV.mod.step(0); const f = MV.mod.out(1).out; MV.mod.step(0.6); const g = MV.mod.out(1).out;
        return [a, b, mnear(c, 1), mnear(d, 0.5), e, f, g > -0.9 && g < 0.9, MV.mod.out(1).raw]; })()""", [1, -1, True, True, 1, 1, True, -1]),
    ("  ...sample & hold holds a cycle; smooth random glides between the same values", """(() => { mreset(1); mset(1, {shape: 5}); MV.mod.reset(1);
        const a = (MV.mod.step(0.1), MV.mod.out(1).raw), b = (MV.mod.step(0.7), MV.mod.out(1).raw), c = (MV.mod.step(0.5), MV.mod.out(1).raw);
        mset(1, {shape: 6}); MV.mod.reset(1); const d = (MV.mod.step(1), MV.mod.out(1).raw), e = (MV.mod.step(0.5), MV.mod.out(1).raw);
        return [a === b, a !== c, [a, c, e].every(x => x >= -1 && x <= 1), mnear(d, c), mnear(e, (c + MV.mod.wave(5, 2, 0.5, 0)) / 2)]; })()""", [True, True, True, True, True]),
    ("  ...tempo-synced: the cycle is MV.tempo's beat over the length (1/4, 1 bar, 16 bars)", """(() => { mreset(1); mset(1, {sync: 1, div: 3}); MV.tempo.fakeNow(5e6);
        MV.mod.step(0); const b = MV.tempo.beat(), o = MV.mod.out(1); mset(1, {div: 5}); MV.mod.step(0); const o2 = MV.mod.out(1); mset(1, {div: 9}); MV.mod.step(0); const o3 = MV.mod.out(1);
        MV.tempo.fakeNow(null); return [mnear(o.x, b, 1e-3), mnear(o2.x, b / MV.tempo.bar, 1e-3), mnear(o3.x, b / (16 * MV.tempo.bar), 1e-3), mnear(o.raw, Math.sin(2 * Math.PI * o.x), 1e-9),
          MV.mod.DIVS.map(d => d[0]).join(' ')]; })()""", [True, True, True, True, "1/32 1/16 1/8 1/4 1/2 1 bar 2 bars 4 bars 8 bars 16 bars"]),
    ("  ...restarts on a pad press, on a scene launch and on the bar; free ones run on", """(() => { mreset(1); mreset(2); MV.mod.setRetrig(1, 'pad'); MV.mod.step(0.3); MV.mod.step(0.3);
        const a = MV.mod.out(1).x; MV.clips.showPad(0); MV.mod.step(0.1); const b = MV.mod.out(1).x, f = MV.mod.out(2).x;
        MV.mod.setRetrig(1, 'scene'); MV.mod.step(0.2); MV.clips.launchScene(0); MV.mod.step(0.1); const c = MV.mod.out(1).x;
        MV.mod.setRetrig(1, 'bar'); MV.tempo.fakeNow(7e6); MV.mod.step(0.3); const d = MV.mod.out(1).x;
        MV.tempo.fakeNow(7e6 + MV.tempo.bar * 60000 / MV.tempo.bpm * 1.01); MV.mod.step(0.1); const e = MV.mod.out(1).x; MV.tempo.fakeNow(null); hideAll(); mreset(1);
        return [mnear(a, 0.6, 1e-9), mnear(b, 0.1, 1e-9), mnear(f, 0.7, 1e-9), mnear(c, 0.1, 1e-9), MV.tempo.following || mnear(e, 0.1, 1e-9), d > 0.3]; })()""", [True, True, True, True, True, True]),
    ("mod: depth and polarity (centred, one-sided, negative); the base never moves", """(() => { mreset(1); mset(1, {shape: 4}); MV.params.set('mix', 0.5); MV.mod.addTarget(1, {k: 'id', v: 'mix', depth: 0.2});
        MV.mod.reset(1); MV.mod.step(0.25); const a = MV.params.values.mix; MV.mod.step(0.5); const b = MV.params.values.mix;
        MV.mod.setTarget(1, 0, {pol: 'u'}); MV.mod.step(0); const c = MV.params.values.mix; MV.mod.reset(1); MV.mod.step(0.25); const d = MV.params.values.mix;
        MV.mod.setTarget(1, 0, {depth: -0.2}); MV.mod.step(0); const e = MV.params.values.mix;
        return [a, b, c, d, e].map(x => x.toFixed(2)).concat([MV.params.base.mix]); })()""", ["0.70", "0.30", "0.50", "0.70", "0.30", 0.5]),
    ("  ...the slider sits at its base with a live marker at the effective value", """(() => { const r = MV.params.rowParts('mix'); MV.mod.setTarget(1, 0, {depth: 0.2, pol: 'c'}); MV.mod.reset(1); MV.mod.step(0.25);
        return [r.range.value, r.row.classList.contains('modded'), r.dot.style.left, r.out.textContent]; })()""", ["0.5", True, "70%", "0.70"]),
    ("  ...the page saves the base, not the modulated value", WAIT % "(JSON.parse(localStorage.getItem('mv.mixer.v1')).values || {}).mix === 0.5", True),
    ("  ...recording writes the hand's move, not the modulation", WAIT.replace("8000", "15000") % """(window._mr || (window._mr = (MV.audio.seek(1), MV.audio.play(), MV.arr.toggleRecord(), 1)), MV.arr.recording && MV.audio.time > 1.5 &&
        (window._mr1 || (window._mr1 = (MV.mixer.setValue('mix', 0.4), MV.audio.time))) && MV.audio.time > _mr1 + 0.5)""", True),
    ("  ...the lane holds 0.40 while the picture gets 0.60", "(MV.arr.toggleRecord(), MV.audio.pause(), [MV.arr.value('mix', _mr1 + 0.3).toFixed(2), MV.params.base.mix.toFixed(2), MV.params.values.mix.toFixed(2)])", ["0.40", "0.40", "0.60"]),
    ("  ...automation plays back into the base and the LFO still rides on it", "(MV.arr.undo(), MV.params.set('mix', 0.5), MV.mod.step(0), [MV.params.base.mix, MV.params.values.mix.toFixed(2)])", [0.5, "0.70"]),
    ("mod: group targets: every object's opacity, everything on an object, a card, every Feedback zoom", """(() => { mclear(); const ids = MV.clips.objectIds();
        const t = MV.mod.addTarget(1, {k: 'each', v: 'o|opacity', depth: 0.1}); MV.mod.step(0); const r = MV.mod.resolve(t);
        const o0 = ids[0] + '.', pre = MV.mod.resolve({k: 'pre', v: o0}), want = Object.keys(MV.params.specs).filter(id => id.startsWith(o0));
        const card = MV.mod.resolve({k: 'card', v: 'mix:feedback1'}), ty = MV.mod.resolve({k: 'type', v: 'feedback.zoom'});
        return [ids.length >= 2 && r.length === ids.length, r.every(id => /^o\\d+\\.opacity$/.test(id) && MV.mod.modded(id)), pre.length === want.length && pre.length > 10,
          card.length, card.includes('zoom') && card.includes('decay'), ty.includes('zoom'), MV.mod.describe(t)]; })()""", [True, True, True, 7, True, True, "Every object's opacity"]),
    ("  ...groups by id pattern: g<k>.* and every group's <param>", """(() => { const P = MV.params; for (const id of ['g1.x', 'g2.x', 'g1.y']) P.define({id, label: 'X', min: 0, max: 1, def: 0.5, fmt: String});
        const a = MV.mod.resolve({k: 'each', v: 'g|x'}).sort(), b = MV.mod.resolve({k: 'pre', v: 'g1.'}).sort(); for (const id of ['g1.x', 'g2.x', 'g1.y']) P.undefine(id);
        return [a, b, MV.mod.resolve({k: 'each', v: 'g|x'}).length]; })()""", [["g1.x", "g2.x"], ["g1.x", "g1.y"], 0]),
    ("mod: a macro drives several sliders, each with its own min / max (min > max inverts)", """(() => { mclear(); const P = MV.params; P.set('macro1', 0);
        MV.mod.mapMacro(1, 'mix', 0.2, 0.8); MV.mod.mapMacro(1, 'zoom', 1, 0); MV.mod.mapMacro(1, 'decay'); const r = [];
        for (const m of [0, 1, 0.5]) { P.set('macro1', m); MV.mod.step(0); r.push([P.values.mix, mN('zoom'), mN('decay')].map(x => x.toFixed(2)).join(' ')); } return r; })()""",
     ["0.20 1.00 0.00", "0.80 0.00 1.00", "0.50 0.50 0.50"]),
    ("  ...a slider it owns is locked: hands and MIDI leave it, it shows its owner", """(() => { const P = MV.params; P.set('mix', 0.9); P.target('mix').set(1); MV.mod.step(0); const r = P.rowParts('mix');
        return [P.base.mix, P.values.mix.toFixed(2), r.row.classList.contains('locked'), r.range.disabled, r.label.dataset.owner, MV.mod.ownerOf('mix')]; })()""", [0.5, "0.50", True, True, "M1", 1]),
    ("  ...given to another macro it moves there", "(MV.mod.mapMacro(2, 'mix'), MV.mod.step(0), [MV.mod.ownerOf('mix'), MV.mod.config.macros[0].maps.map(x => x.id).join(), MV.params.rowParts('mix').label.dataset.owner])", [2, "zoom,decay", "M2"]),
    ("  ...a macro modulated by an LFO: the macro's base stays, its sliders follow the sum", """(() => { const P = MV.params; P.set('macro1', 0.5); mreset(2); mset(2, {shape: 4});
        MV.mod.addTarget(2, {k: 'id', v: 'macro1', depth: 0.25}); MV.mod.reset(2); MV.mod.step(0.25);
        return [P.base.macro1, P.values.macro1.toFixed(2), mN('zoom').toFixed(2), mN('decay').toFixed(2)]; })()""", [0.5, "0.75", "0.25", "0.75"]),
    ("  ...unmapped, a slider goes back to its own value and unlocks", "(mclear(), [MV.params.values.mix, MV.params.rowParts('mix').row.classList.contains('locked'), MV.mod.ownerOf('mix'), MV.params.values.zoom === MV.params.base.zoom])", [0.5, False, 0, True]),
    ("mod: an LFO moves another LFO; loops are refused (LFO to LFO, to itself, through a macro)", """(() => { mclear(); mreset(1); mreset(2); mset(1, {shape: 4});
        const a = !!MV.mod.addTarget(1, {k: 'id', v: 'lfo2.rate', depth: 0.25}); const b = MV.mod.addTarget(2, {k: 'id', v: 'lfo1.rate'}); const note = MV.mod.note;
        const c = MV.mod.addTarget(1, {k: 'id', v: 'lfo1.phase'}); const d = MV.mod.mapMacro(1, 'lfo3.rate'); const e = MV.mod.addTarget(3, {k: 'id', v: 'macro1'});
        const f = MV.mod.mapMacro(1, 'macro1'); MV.mod.reset(1); MV.mod.step(0.1);
        return [a, b, /loop/.test(note), c, d, e, f, MV.params.values['lfo2.rate'] > MV.params.base['lfo2.rate'], MV.mod.resolve({k: 'pre', v: 'lfo'}).length]; })()""",
     [True, None, True, None, True, None, False, True, 0]),
    ("mod: saved with the page and in arrangement files", """(() => { mclear(); MV.mod.addTarget(4, {k: 'each', v: 'o|opacity', depth: -0.3, pol: 'u'}); MV.mod.mapMacro(5, 'decay', 0.9, 0.1); MV.mod.rename(5, 'Trails');
        MV.params.set('lfo4.rate', 3); const text = MV.arr.fileText(), f = JSON.parse(text);
        mclear(); MV.mod.rename(5, ''); MV.params.set('lfo4.rate', 1); const gone = MV.mod.config.lfos[3].targets.length; MV.arr.openText(text, 'test.json'); MV.arr.undo();
        const c = MV.mod.config; return [!!f.mod && f.mod.values['lfo4.rate'], gone, JSON.stringify(c.lfos[3].targets), JSON.stringify(c.macros[4]), MV.params.base['lfo4.rate'], MV.params.rowParts('macro5') ? MV.params.rowParts('macro5').label.textContent : 'Trails']; })()""",
     [3, 0, '[{"k":"each","v":"o|opacity","depth":-0.3,"pol":"u"}]', '{"name":"Trails","maps":[{"id":"decay","min":0.9,"max":0.1}]}', 3, "Trails"]),
    ("  ...and in the page's own save", WAIT % "((JSON.parse(localStorage.getItem('mv.mixer.v1')).opts || {}).mod || {macros: []}).macros.some(m => m.name === 'Trails')", True),
    ("mod: Push 2's Macro page shows the eight names and turns them; the other pages still work", """(() => { mclear(); MV.mod.rename(5, ''); MV.mod.rename(3, 'Wobble'); MV.mod.setPage(0); MV.params.set('macro1', 0.5);
        MV.push2.target('push.macros').fire(); const t = MV.push2.texts(); MV.push2.render(); MV.push2.target('push.enc.1').turn(10); const b1 = MV.params.base.macro1;
        MV.push2.target('push.pageNext').fire(); const t2 = MV.push2.texts(); MV.push2.target('push.tab.mix').fire(); const t3 = MV.push2.texts(); MV.mod.setPage(0);
        return [t.macros.map(x => x[0]).join(), mnear(b1, 0.55, 1e-6), t2.macros[0][0] + ' ' + t2.macroPage, t3.macros, t3.sliders.length, MV.push2.cc(22, 'Ableton Push 2 User Port'), MV.push2.light('push.macros')]; })()""",
     ["Macro 1,Macro 2,Wobble,Macro 4,Macro 5,Macro 6,Macro 7,Macro 8", True, "Macro 9 2/2", None, 4, "push.macros", "dim.mix"]),
    ("mod: the LFO and Macros panes open from the pane buttons", """(() => { MV.mixer.setMode('perform'); document.querySelector('#panes [data-pane="lfo"]').click(); document.querySelector('#panes [data-pane="macros"]').click();
        const vis = (s) => { const e = document.querySelector(s); return !!e && e.offsetParent !== null; };
        return [vis('#lfopane'), vis('#macropane'), document.querySelectorAll('#lfopane .lfotabs .btn').length, document.querySelectorAll('#lfopane .lfo').length, vis('#p-lfo1\\\\.rate'), !vis('#p-lfo1\\\\.div'),
          document.querySelectorAll('#macropane .macro').length, Array.from(document.querySelectorAll('#macropane .macro')).filter(e => !e.hidden).length, document.querySelector('#panes [data-pane="lfo"]').classList.contains('on')]; })()""",
     [True, True, 8, 8, True, True, 16, 8, True]),
    ("  ...Sync shows the length instead of the rate", WAIT % "(window._ms || (window._ms = (MV.params.set('lfo1.sync', 1), 1))) && document.querySelector('#p-lfo1\\\\.div').offsetParent !== null && document.querySelector('#p-lfo1\\\\.rate').offsetParent === null", True),
    ("mod: Modulate mode: a click on a slider adds it to the chosen LFO, again takes it off", """(() => { MV.params.set('lfo1.sync', 0); mclear(); MV.mod.selectLfo(1); MV.mixer.reveal('decay'); MV.mod.setModulate(true);
        const range = MV.params.rowParts('decay').range; const before = MV.params.base.decay; mdown(range, 'pointerdown'); mdown(range, 'pointerup'); const a = MV.mod.findTarget(2, {k: 'id', v: 'decay'});
        mdown(range, 'pointerdown'); mdown(range, 'pointerup'); const b = MV.mod.findTarget(2, {k: 'id', v: 'decay'});
        return [document.body.classList.contains('modulating'), a, b, MV.params.base.decay === before]; })()""", [True, 0, -1, True]),
    ("  ...dragging on a slider sets the depth", """(() => { const range = MV.params.rowParts('decay').range, r = range.getBoundingClientRect(); const at = MV.params.norm('decay', MV.params.base.decay);
        mdown(range, 'pointerdown', r.left + at * r.width); mdown(range, 'pointermove', r.left + r.width); mdown(range, 'pointerup', r.left + r.width);
        const t = MV.mod.config.lfos[1].targets[0]; return [t && t.v, t && mnear(t.depth, 1 - at, 0.02)]; })()""", ["decay", True]),
    ("  ...a pad adds its whole object; Esc leaves", """(() => { mdown(pad(0), 'pointerdown'); const t = MV.mod.config.lfos[1].targets[1];
        window.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true})); return [t && t.k, t && t.v === oid(0) + '.', MV.mod.modulating, document.body.classList.contains('modulating')]; })()""", ["pre", True, False, False]),
    ("mod: right-click a slider: Modulate with LFO n, Map to macro n", """(() => { mclear(); const row = MV.params.rowParts('rotate').row; row.dispatchEvent(new MouseEvent('contextmenu', {bubbles: true, cancelable: true, clientX: 300, clientY: 300}));
        const m = document.getElementById('modmenu'); const shown = !m.hidden; const nl = m.querySelectorAll('[data-lfo]').length, nm = m.querySelectorAll('[data-macro]').length;
        m.querySelector('[data-lfo="3"]').click(); const a = MV.mod.findTarget(3, {k: 'id', v: 'rotate'});
        row.dispatchEvent(new MouseEvent('contextmenu', {bubbles: true, cancelable: true, clientX: 300, clientY: 300})); m.querySelector('[data-macro="12"]').click();
        return [shown, nl, nm, a, MV.mod.ownerOf('rotate'), m.hidden, MV.mod.page]; })()""", [True, 8, 16, 0, 12, True, 1]),
    ("mod: Macro map mode: pick a macro, click sliders to give them to it", """(() => { mclear(); MV.mod.setPage(0); MV.mod.setMacroMap(true); mdown(document.querySelector('#macropane .macro[data-macro="2"]'), 'pointerdown');
        const armed = MV.mod.armed; mdown(MV.params.rowParts('decay').range, 'pointerdown'); mdown(MV.params.rowParts('zoom').range, 'pointerdown');
        const maps = document.querySelectorAll('#macropane .macro[data-macro="2"] .mmap').length; mdown(MV.params.rowParts('zoom').range, 'pointerdown');
        window.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true}));
        return [armed, MV.mod.ownerOf('decay'), MV.mod.ownerOf('zoom'), maps, MV.mod.macroMapping]; })()""", [2, 2, 0, 2, False]),
    ("  ...the macro's range sliders set min and max", """(() => { const c = document.querySelector('#macropane .macro[data-macro="2"]'); const lo = c.querySelector('.mlo'), hi = c.querySelector('.mhi');
        lo.value = 0.8; lo.dispatchEvent(new Event('input')); hi.value = 0.2; hi.dispatchEvent(new Event('input')); MV.params.set('macro2', 0); MV.mod.step(0);
        return [mN('decay').toFixed(2), JSON.stringify(MV.mod.config.macros[1].maps[0])]; })()""", ["0.80", '{"id":"decay","min":0.8,"max":0.2}']),
    ("mod: the audio bands are sources too: their settings show the marker", WAIT % "(window._mb || (window._mb = (mclear(), MV.mod.manual = false, 1))) && MV.params.rowParts('zoom').row.classList.contains('modded') && MV.mod.modded('zoom')", True),
    # Moves start from the sliders' own values (P.base), never from base + modulation:
    # an LFO's wobble must not be baked into a slider by a drag, a nudge, Fit or ungroup.
    ("base: helpers; one object showing, an LFO (square, +0.1 travel) on its X", FRAMES % """(() => { mclear(); mreset(1); MV.mixer.setMode('perform'); hideAll(); MV.clips.show(oid(0));
        window._bo = oid(0); MV.clips.resetTransform(_bo); MV.layers.select([_bo], _bo); MV.mixer.tick();
        window.bLfo = (on) => { mclear(); if (on) { mset(1, {shape: 4}); MV.mod.addTarget(1, {k: 'id', v: _bo + '.x', depth: 0.1}); MV.mod.reset(1); } MV.mod.step(0); MV.mixer.tick(); };
        window.bDrag = (dx) => { const c = MV.scene.screenOf(_bo); sev('pointerdown', c.x, c.y); sev('pointermove', c.x + dx / 2, c.y); sev('pointermove', c.x + dx, c.y); sev('pointerup', c.x + dx, c.y); MV.mixer.tick(); };
        window.bx = () => MV.params.base[_bo + '.x'];
        bLfo(true); return [MV.params.base[_bo + '.x'], MV.params.values[_bo + '.x'] > 0.01, MV.mod.modded(_bo + '.x')]; })()""", [0, True, True]),
    ("  ...a drag moves the base by the drag alone (the same as with no LFO)", FRAMES % """(() => { bLfo(false); MV.params.set(_bo + '.x', 0); MV.mixer.tick(); bDrag(60); const d0 = bx();
        MV.params.set(_bo + '.x', 0); bLfo(true); bDrag(60); const d1 = bx(); MV.mod.step(0);
        return [d0 > 0.05, mnear(d1, d0, 1e-3), MV.params.values[_bo + '.x'] > d1 + 0.01]; })()""", [True, True, True]),
    ("  ...an arrow-key nudge adds its step to the base", "(MV.params.set(_bo + '.x', 0.25), MV.mod.step(0), MV.mixer.tick(), key('ArrowRight'), [+bx().toFixed(4), MV.params.values[_bo + '.x'] > 0.31])", [0.3, True]),
    ("  ...Fit places the bases as it would with no LFO, and Undo fit puts the bases back", FRAMES % """(() => { const P = MV.params, k = (id) => [P.base[id + '.x'], P.base[id + '.y'], P.base[id + '.scale']].map(x => +x.toFixed(4));
        const start = () => { P.set(_bo + '.x', 0.6); P.set(_bo + '.y', 0.2); P.set(_bo + '.scale', 1.6); };
        bLfo(false); start(); MV.mixer.tick(); MV.scene.fit(); const a = k(_bo); MV.scene.undoFit(); const back = k(_bo);
        bLfo(true); start(); MV.mod.step(0); MV.mixer.tick(); MV.scene.fit(); const b = k(_bo); MV.scene.undoFit(); const back2 = k(_bo);
        return [JSON.stringify(a) === JSON.stringify(b), a[2] !== 1.6, back, back2]; })()""", [True, True, [0.6, 0.2, 1.6], [0.6, 0.2, 1.6]]),
    ("  ...ungroup bakes the group's own transform, not its LFO's (nor the member's)", FRAMES % """(() => { const P = MV.params; const run = (lfo) => { MV.clips.resetTransform(_bo); P.set(_bo + '.x', 0.2);
          MV.layers.select([_bo], _bo); P_fire('layer.group'); const g = MV.layers.selection()[0]; P.set(g + '.x', 0.3); P.set(g + '.rz', 20);
          mclear(); if (lfo) { mset(1, {shape: 4}); MV.mod.addTarget(1, {k: 'id', v: g + '.x', depth: 0.1}); MV.mod.addTarget(1, {k: 'id', v: g + '.rz', depth: 0.1}); MV.mod.addTarget(1, {k: 'id', v: _bo + '.x', depth: 0.1}); MV.mod.reset(1); }
          MV.mod.step(0); MV.mixer.tick(); const moved = P.values[g + '.x'] !== P.base[g + '.x']; MV.layers.ungroup(g); MV.mod.step(0); return [moved, [_bo + '.x', _bo + '.y', _bo + '.rz'].map(id => +P.base[id].toFixed(4))]; };
        const a = run(false), b = run(true); mclear(); MV.clips.resetTransform(_bo); MV.layers.select([]);
        return [a[0], b[0], JSON.stringify(a[1]) === JSON.stringify(b[1]), a[1][2]]; })()""", [False, True, True, 20]),
    ("mod: clean up (one harmless target and a name left, for the reload check)", """(() => { mclear(); for (let n = 1; n <= 8; n++) mreset(n); for (let n = 1; n <= 16; n++) { MV.mod.rename(n, ''); MV.params.set('macro' + n, 0); }
        MV.params.reset('mix'); MV.params.reset('decay'); MV.params.reset('zoom'); MV.params.reset('rotate'); MV.mod.addTarget(8, {k: 'id', v: 'lfo7.phase', depth: 0.1}); MV.mod.rename(16, 'Keep');
        MV.mixer.togglePane('lfo', false); MV.mixer.togglePane('macros', false); MV.mod.manual = false; return [MV.mod.modulating, MV.mod.macroMapping, document.getElementById('modpane').hidden]; })()""", [False, False, True]),
]

# Transients and pitch (src/analysis.js, src/analysis-dsp.js). Synthetic audio: the
# sums on the main thread (MV.analysis.offline) for exact onset times per band, and
# the real AudioWorklets fed by oscillators and buffers (MV.analysis.useNode).
AN_HELPERS = """
window.aSr = 48000;
window.aRnd = (seed) => () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296 * 2 - 1; };
window.aTrain = (times, kind, len) => { const x = new Float32Array(Math.round(len * aSr)); const r = aRnd(7);
  for (const t of times) { const s0 = Math.round(t * aSr);
    for (let i = 0; i < 0.25 * aSr && s0 + i < x.length; i++) { const tt = i / aSr;
      const env = Math.min(1, tt / (kind === 'kick' ? 0.005 : 0.002)) * Math.min(1, (0.25 - tt) / 0.08);
      const v = kind === 'kick' ? Math.sin(2 * Math.PI * 55 * tt) * Math.exp(-tt / 0.12) * 0.7 : kind === 'hat' ? r() * Math.exp(-tt / 0.02) * 0.6 : 0;
      x[s0 + i] += kind === 'click' ? (i < 2 ? 0.8 : 0) : v * env; } }
  if (kind === 'hat') { let a = 0, b = 0; for (let i = 0; i < x.length; i++) { const d = x[i] - a; a = x[i]; x[i] = d - b; b = d; } }
  return x; };
window.aBy = (ev) => { const o = {}; for (const e of ev) (o[e.band] = o[e.band] || []).push(e.t); return o; };
window.aNear = (got, want, tol) => !!got && got.length === want.length && want.every((t, i) => Math.abs(got[i] - t) < (tol || 0.012));
window.aTone = (f, len, amp) => { const x = new Float32Array(Math.round(len * aSr)); for (let i = 0; i < x.length; i++) x[i] = Math.sin(2 * Math.PI * f * i / aSr) * amp; return x; };
window.aNoise = (len, amp) => { const r = aRnd(3); const x = new Float32Array(Math.round(len * aSr)); for (let i = 0; i < x.length; i++) x[i] = r() * amp; return x; };
window.aBuf = (x, loop) => { const c = MV.audio.context(); const b = c.createBuffer(1, x.length, c.sampleRate); b.copyToChannel(x, 0);
  const n = c.createBufferSource(); n.buffer = b; n.loop = !!loop; n.start(); return n; };
true
"""
AN_CHECKS = [
    ("analysis: off by default, no worklet; Setup's box (made on first show) has four bands and the pitch", "(eval(" + json.dumps(AN_HELPERS) + "), MV.mixer.setMode('setup'), " + """[MV.analysis.on('onsets'), MV.analysis.on('pitch'),
        MV.analysis.node('onsets'), MV.analysis.node('pitch'), MV.analysis.connected, document.getElementById('anCost').hidden, document.querySelectorAll('#anSetup .anband').length,
        document.querySelectorAll('#anSetup .row input[type=range]').length, !!document.querySelector('#anSetup [data-learn="an.onsets"]') && !!document.querySelector('#anSetup [data-learn="an.pitch"]'),
        Array.from(document.getElementById('anSrc').options).map(o => o.value)])""",
     [False, False, None, None, False, True, 4, 20, True, ["song", "input", "live"]]),
    ("analysis: a click train: onsets at the clicks in every band (within 12 ms)", """(() => { const by = aBy(MV.analysis.offline('onsets', aTrain([0.5, 1, 1.5, 2, 2.5], 'click', 3), aSr));
        return MV.analysis.BANDS.map(b => b + ' ' + aNear(by[b], [0.5, 1, 1.5, 2, 2.5])); })()""", ["full true", "low true", "mid true", "high true"]),
    ("  ...kicks: the low band at each kick, the high band nothing; hats: the other way round", """(() => { const k = aBy(MV.analysis.offline('onsets', aTrain([0.5, 1.5, 2.5], 'kick', 3), aSr));
        const h = aBy(MV.analysis.offline('onsets', aTrain([0.75, 1.25, 1.75, 2.25], 'hat', 3), aSr));
        return [aNear(k.low, [0.5, 1.5, 2.5]), k.high || null, aNear(h.high, [0.75, 1.25, 1.75, 2.25]), h.low || null, aNear(k.full, [0.5, 1.5, 2.5])]; })()""", [True, None, True, None, True]),
    ("  ...the minimum gap and the sensitivity", """(() => { const x = aTrain([0.5, 0.55, 1, 1.05], 'click', 1.5);
        const a = aBy(MV.analysis.offline('onsets', x, aSr, {full: {gap: 0.02}})).full, b = aBy(MV.analysis.offline('onsets', x, aSr, {full: {gap: 0.1}})).full;
        const quiet = aTrain([0.5, 1], 'click', 1.5).map(v => v * 0.25); const lo = aBy(MV.analysis.offline('onsets', quiet, aSr, {full: {sens: 0}})).full, hi = aBy(MV.analysis.offline('onsets', quiet, aSr, {full: {sens: 1}})).full;
        return [a && a.length, b && b.length, lo || null, hi && hi.length]; })()""", [4, 2, None, 2]),
    ("analysis: pitch of a 220 Hz sine is A3, clear; noise has low confidence", """(() => { const t = MV.analysis.offline('pitch', aTone(220, 0.5, 0.5), aSr).pop();
        const n = MV.analysis.offline('pitch', aNoise(1, 0.3), aSr); const s = MV.analysis.offline('pitch', aTone(523.25, 0.5, 0.3), aSr).pop();
        return [Math.abs(t.hz - 220) < 0.2, MV.analysis.noteName(69 + 12 * Math.log2(t.hz / 440)), t.clarity > 0.95, Math.max(...n.map(e => e.clarity)) < 0.3, MV.analysis.noteName(69 + 12 * Math.log2(s.hz / 440))]; })()""",
     [True, "A3", True, True, "C5"]),
    ("analysis: Pitch on, through the real worklet: a 220 Hz oscillator reads A3 with high confidence", WAIT % """(window._an1 || (window._an1 = (MV.analysis.reset(), window._osc = MV.audio.context().createOscillator(), _osc.frequency.value = 220, window._og = MV.audio.context().createGain(),
        _og.gain.value = 0.5, _osc.connect(_og), _osc.start(), MV.analysis.useNode(_og), MV.analysis.setOn('pitch', true), 1))) && MV.analysis.pitch.name === 'A3' && MV.analysis.pitch.conf > 0.9""", True),
    ("  ...Setup shows the note; its cost shows by the load meter", WAIT % """/^A3 · \\d+%$/.test(document.querySelector('#anSetup .annote').textContent) && /^Pitch \\d+\\.\\d%$/.test(document.getElementById('anCost').textContent)
        && !document.getElementById('anCost').hidden && MV.analysis.blocks('pitch') > 0 && !!MV.analysis.node('pitch')""", True),
    ("  ...pitch and note are modulation sources: an LFO following them moves a slider", """(() => { mclear(); mreset(2); MV.params.set('mix', 0); MV.mod.setSource(2, 'pitch');
        MV.mod.addTarget(2, {k: 'id', v: 'mix', depth: 1, pol: 'u'}); MV.mixer.tick(); MV.mod.step(0); const a = MV.params.values.mix; MV.mod.setSource(2, 'note'); MV.mod.step(0); const b = MV.params.values.mix;
        MV.mod.setSource(2, 'conf'); MV.mod.step(0); const c = MV.params.values.mix; return [a.toFixed(2), b.toFixed(3), c > 0.85, MV.params.base.mix, MV.mod.config.lfos[1].src]; })()""",
     ["0.44", "0.750", True, 0, "conf"]),
    ("  ...noise: confidence drops, the note is held (the gate)", WAIT % """(window._an2 || (window._an2 = (window._nz = aBuf(aNoise(2, 0.3), true), MV.analysis.useNode(_nz), 1))) && MV.analysis.pitch.conf < 0.3 && MV.analysis.pitch.count > 5
        && MV.analysis.pitch.name === 'A3' && document.querySelector('#anSetup .annote').classList.contains('held')""", True),
    ("  ...off: its node is disconnected and stops working (no more reports from it)", """new Promise(r => { const n = MV.analysis.node('pitch'); MV.analysis.setOn('pitch', false); let late = 0;
        n.port.onmessage = () => late++; setTimeout(() => r([MV.analysis.node('pitch'), MV.analysis.connected, late, document.getElementById('anCost').hidden, MV.analysis.value('pitch')]), 700); })""",
     [None, False, 0, True, 0]),
    ("analysis: Transients on: a click every half second through the worklet, a pad fired by each", WAIT % """(window._an3 || (window._an3 = (hideAll(), MV.analysis.reset(), window._ck = aBuf(aTrain([0.1], 'click', 0.5), true),
        MV.analysis.useNode(_ck), MV.params.setOpt('onset.full.fire', 'pad.1'), MV.analysis.setOn('onsets', true), 1))) && MV.analysis.count('full') >= 3 && MV.analysis.count('high') >= 3""", True),
    ("  ...the pad shows its object (its press toggles it)", WAIT % "MV.clips.shownIds().includes(oid(0))", True),
    ("  ...the envelope modulates a slider (an LFO following it, one-sided)", WAIT % """(window._an4 || (window._an4 = (MV.params.setOpt('onset.full.fire', ''), mclear(), mreset(3), MV.mod.setSource(3, 'env.full'),
        MV.mod.addTarget(3, {k: 'id', v: 'decay', depth: 0.5, pol: 'u'}), 1))) && MV.analysis.env('full') > 0.5 && MV.params.values.decay > MV.params.base.decay + 0.01""", True),
    ("  ...flashes in Setup and on the top bar's beat dots", WAIT % "document.querySelector('#anSetup .anband[data-band=full] .anlamp').classList.contains('hit') && document.querySelector('#tempo .beats').classList.contains('hit')", True),
    ("  ...a band switched off stays quiet", WAIT % """(window._an5 || (window._an5 = (MV.params.setOpt('onset.high.on', false), MV.analysis.sync(), window._hc = MV.analysis.count('high'),
        window._fc = MV.analysis.count('full') + 2, 1))) && MV.analysis.count('full') >= _fc && MV.analysis.count('high') === _hc""", True),
    ("  ...settings are saved", WAIT % """(window._an6 || (window._an6 = (MV.params.setOpt('onset.high.on', true), MV.params.set('onset.low.sens', 0.7), MV.params.set('pitch.lo', 40), MV.params.setOpt('onset.mid.fire', 'clear'), MV.analysis.setSource('song'), 1))) &&
        (s => s.values['onset.low.sens'] === 0.7 && s.values['pitch.lo'] === 40 && s.opts['onset.mid.fire'] === 'clear' && s.opts['an.onsets'] === true && s.opts['an.src'] === 'song' && s.opts.mod.lfos[2].src === 'env.full')(JSON.parse(localStorage.getItem('mv.mixer.v1')))""", True),
    ("  ...off: disconnected, no more reports", """new Promise(r => { const n = MV.analysis.node('onsets'); MV.analysis.setOn('onsets', false); let late = 0;
        n.port.onmessage = () => late++; setTimeout(() => r([MV.analysis.node('onsets'), MV.analysis.connected, late, MV.analysis.env('full'), document.getElementById('anCost').hidden]), 700); })""",
     [None, False, 0, 0, True]),
    ("analysis: with the Live device as the source the browser runs nothing, even switched on", """(MV.analysis.setSource('live'), MV.analysis.setOn('onsets', true), MV.analysis.setOn('pitch', true),
        [MV.analysis.node('onsets'), MV.analysis.node('pitch'), MV.analysis.connected, /not connected/.test(document.querySelector('#anSetup .anlive').textContent)])""", [None, None, False, True]),
    ("analysis: the switches are buttons (MIDI-learnable, lit), in the palette with the sources", """(() => { MV.analysis.setSource('song'); MV.analysis.setOn('onsets', false); MV.analysis.setOn('pitch', false);
        MV.params.target('an.pitch').fire(); const a = MV.analysis.on('pitch'); MV.params.target('an.pitch').fire(); key('/'); const i = document.getElementById('palInput'); i.value = 'pitch detection'; i.dispatchEvent(new Event('input'));
        const l = MV.palette.labels(); i.value = 'listen to'; i.dispatchEvent(new Event('input')); const l2 = MV.palette.labels(); i.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true}));
        return [a, MV.analysis.on('pitch'), MV.params.target('an.onsets').type, l[0], l2.filter(x => /^Transients and pitch listen to/.test(x)).length,
          Array.from(document.querySelector('#anSetup .antrig').querySelectorAll('optgroup')).map(g => g.label)]; })()""",
     [True, False, "button", "Pitch detection on / off", 3, ["Pads", "Scenes", "LFOs", "Other"]]),
    ("analysis: tidy", """(() => { MV.analysis.useNode(null); for (const n of [_osc, _nz, _ck]) { try { n.stop(); } catch (e) {} } mclear(); for (let n = 1; n <= 8; n++) { MV.mod.setSource(n, 'wave'); mreset(n); }
        for (const b of MV.analysis.BANDS) { MV.params.setOpt('onset.' + b + '.fire', ''); MV.params.setOpt('onset.' + b + '.on', true); } MV.params.reset('onset.low.sens'); MV.params.reset('pitch.lo');
        MV.params.reset('mix'); MV.params.reset('decay'); MV.analysis.reset(); MV.mod.addTarget(8, {k: 'id', v: 'lfo7.phase', depth: 0.1}); MV.mixer.setMode('perform'); hideAll(); return [MV.analysis.on('onsets'), MV.analysis.on('pitch'), MV.analysis.connected]; })()""", [False, False, False]),
]

TRANSPORT_HELPERS = """
window.tk = (k, o, t) => (t || window).dispatchEvent(new KeyboardEvent('keydown', Object.assign({key: k, bubbles: true, cancelable: true}, o)));
window.tku = (k) => window.dispatchEvent(new KeyboardEvent('keyup', {key: k, bubbles: true}));
window.tsp = () => { MV.mixer.tick(); const s = document.getElementById('speed'); return s.hidden ? '' : s.textContent; };
window.tRate = (ms) => new Promise(r => { const t0 = MV.audio.time, p0 = performance.now(); const id = setInterval(() => MV.mixer.tick(), 20);
  setTimeout(() => { clearInterval(id); r((MV.audio.time - t0) / ((performance.now() - p0) / 1000)); }, ms); });
window.tBeat = () => Math.round((MV.audio.time - MV.tempo.one) * 1000) / 1000;
"""

# Transport keys (main.js, audio.js): J / K / L shuttle, [ ] \\ speed, Home / End,
# , . < > beats and bars, arrows a beat with no layer selected. With the song file loaded.
TRANSPORT_CHECKS = [
    ("transport keys: set up (song loaded, 120 BPM, nothing selected, not recording)", "(eval(" + json.dumps(TRANSPORT_HELPERS) + "), " + """MV.params.setOpt('link.transport', false),
        MV.arr.armed && MV.arr.toggleRecord(), MV.mixer.setMode('perform'), MV.layers.select([]), window._tb = MV.tempo.bpm, MV.tempo.setBpm(120),
        MV.audio.pause(), MV.audio.setSpeed(1), MV.audio.hasSong || MV.mixer.takeFiles([song()]), true)""", True),
    ("  ...the song is there", WAIT % "MV.audio.hasSong && MV.audio.duration > 30", True),
    ("] doubles the speed: the song plays at 2× at its own pitch; the top bar says 2×", "(tk(']'), [MV.audio.speed, MV.audio.el.playbackRate, MV.audio.el.preservesPitch, tsp()])", [2, 2, True, "2×"]),
    ("  ...] to 4× and no further, [ halves down to ½×, \\ back to 1× (no speed shown)", """(() => { const out = []; for (const k of [']', ']', '[', '[', '[']) { tk(k); out.push(MV.audio.speed); }
        out.push(tsp()); tk('\\\\'); return out.concat([MV.audio.speed, MV.audio.el.playbackRate, tsp()]); })()""", [4, 4, 2, 1, 0.5, "½×", 1, 1, ""]),
    ("  ...¼× is the slowest", "(() => { for (let i = 0; i < 5; i++) tk('['); const r = [MV.audio.speed, tsp()]; tk('\\\\'); return r; })()", [0.25, "¼×"]),
    ("  ...at 2× song time runs twice as fast", "(MV.audio.seek(5), MV.audio.setSpeed(2), MV.audio.play(), tRate(300).then(() => tRate(1200)).then(x => x > 1.5 && x < 2.5 ? true : x))", True),
    ("  ...and an arranged clip plays at 2× with it", WAIT % """(window._tbk || (window._tbk = (MV.arr.place(oid(0), 0, {clip: MV.clips.pads[0].clip, in: 0, out: 2, mode: 'loop', obj: oid(0)}), MV.audio.seek(0.2), 1)),
        Math.abs(obj(0).video.playbackRate - 2) < 0.01 && !obj(0).video.paused)""", True),
    ("  ...backwards, its clip is paused and seeks along with song time", WAIT % """(window._tbj || (window._tbj = (MV.audio.seek(1.8), MV.audio.reverse(), 1)),
        MV.audio.direction < 0 && obj(0).video.paused && MV.audio.time < 1.5 && Math.abs(obj(0).video.currentTime - MV.audio.time) < 0.35)""", True),
    ("  ...tidy: the block goes, paused at 1×", "(MV.audio.pause(), MV.audio.setSpeed(1), MV.arr.undo(), [MV.audio.playing, MV.audio.speed, MV.audio.direction])", [False, 1, 1]),
    ("L plays forward at 1×, each further L doubles (2×, 4×, stays 4×)", """(() => { const out = []; for (let i = 0; i < 4; i++) { tk('l'); out.push([MV.audio.playing, MV.audio.direction, MV.audio.speed]); } return out; })()""",
     [[True, 1, 1], [True, 1, 2], [True, 1, 4], [True, 1, 4]]),
    ("K pauses and puts the speed back to 1×", "(tk('k'), tku('k'), [MV.audio.playing, MV.audio.speed, MV.audio.el.playbackRate, tsp()])", [False, 1, 1, ""]),
    ("J plays backwards: song time goes back", WAIT % """(window._tj1 || (window._tj1 = (MV.audio.seek(20), tk('j'), 1)),
        MV.audio.playing && MV.audio.time < 19.5)""", True),
    ("  ...the song element is paused; the top bar says ◀ 1×", "[MV.audio.el.paused, MV.audio.direction, MV.audio.speed, tsp()]", [True, -1, 1, "◀ 1×"]),
    ("  ...J again: backwards at 2×", "(tk('j'), tRate(300).then(() => tRate(1000)).then(x => [MV.audio.direction, MV.audio.speed, tsp(), x < -1.5 && x > -2.5 ? true : x]))", [-1, 2, "◀ 2×", True]),
    ("  ...L while going back plays forward at 1×", "(tk('l'), [MV.audio.direction, MV.audio.speed, MV.audio.el.paused, MV.audio.playing])", [1, 1, False, True]),
    ("  ...backwards stops at 0:00", WAIT % "(window._tj2 || (window._tj2 = (tk('k'), tku('k'), MV.audio.seek(0.4), tk('j'), 1)), !MV.audio.playing && MV.audio.time === 0)", True),
    ("holding K, L and J step a frame (1/30 s) and stay paused; at 25 fps out, 1/25 s", """(() => { MV.audio.seek(10); tk('k'); tk('l'); const a = MV.audio.time; tk('l'); const b = MV.audio.time; tk('j'); const c = MV.audio.time;
        tku('k'); MV.mixer.setValue('out.fps', 25); MV.mixer.tick(); tk('k'); tk('l'); const d = MV.audio.time; tku('k'); MV.params.reset('out.fps');
        tk('l'); const e = MV.audio.playing; tk('k'); tku('k');
        return [[a, b, c].map(x => Math.round((x - 10) * 30 * 100) / 100), Math.round((d - c) * 25 * 100) / 100, e, MV.audio.playing]; })()""", [[1, 2, 1], 1, True, False]),
    ("Home goes to the start, End to the end of the song", "(MV.audio.seek(12), tk('Home'), window._th = MV.audio.time, tk('End'), [_th, Math.abs(MV.audio.time - MV.audio.duration) < 0.01])", [0, True]),
    (". and , step a beat, > and < (Shift) a bar, on the tempo's grid (120 BPM: 0.5 s, 2 s)", """(() => { MV.audio.seek(MV.tempo.one + 10.2); const out = [];
        for (const [k, o] of [['.'], ['.'], [','], ['>'], ['<'], ['.', {shiftKey: true}], [',', {shiftKey: true}], [',', {shiftKey: true}]]) { tk(k, o); out.push(tBeat()); } return out; })()""",
     [10.5, 11, 10.5, 12, 10, 12, 10, 8]),
    ("  ...← and → step a beat with no layer selected", "(MV.audio.seek(MV.tempo.one + 10.2), tk('ArrowRight'), window._ta = tBeat(), tk('ArrowLeft'), tk('ArrowLeft'), [_ta, tBeat()])", [10.5, 9.5]),
    ("  ...on a focused slider the keys are the slider's own", """(() => { const r = document.querySelector('[id="p-zoom"]'); r.focus(); const t = MV.audio.time;
        tk('Home', {}, r); tk('ArrowRight', {}, r); tk('End', {}, r); const same = MV.audio.time === t; r.blur(); return same; })()""", True),
    ("with a layer selected, arrows nudge it and [ ] turn it, as before; time and speed stay", """(() => { const id = oid(0); MV.layers.select([id], id); MV.mixer.tick();
        const x0 = MV.mixer.values[id + '.x'], r0 = MV.mixer.values[id + '.rz'], t = MV.audio.time;
        tk('ArrowRight'); tk(']'); MV.mixer.tick(); const dx = MV.mixer.values[id + '.x'] - x0, dr = MV.mixer.values[id + '.rz'] - r0;
        MV.params.set(id + '.x', x0); MV.params.set(id + '.rz', r0); MV.layers.select([]);
        return [Math.round(dx * 100) / 100, dr, MV.audio.time === t, MV.audio.speed]; })()""", [0.05, -5, True, 1]),
    ("typing in a text field: J L K ] [ \\ Home End . , < > ← → do nothing", """(() => { const i = document.createElement('input'); i.type = 'text'; document.body.append(i); i.focus();
        MV.audio.seek(10); for (const k of ['j', 'l', 'k', ']', '[', '\\\\', 'Home', 'End', '.', ',', '<', '>', 'ArrowLeft', 'ArrowRight']) tk(k, {}, i);
        const r = [MV.audio.playing, MV.audio.speed, MV.audio.time]; i.remove(); return r; })()""", [False, 1, 10]),
    ("the transport keys are buttons: learnable, fired as MIDI would, and in the palette with their keys", """(() => {
        const ids = ['back', 'stop', 'fwd', 'frameBack', 'frameFwd', 'faster', 'slower', 'speed1', 'start', 'end', 'beatBack', 'beatFwd', 'barBack', 'barFwd'].map(x => 'transport.' + x);
        const btns = ids.every(id => MV.params.target(id) && MV.params.target(id).type === 'button');
        MV.mixer.fire('transport.faster'); const sp = MV.audio.speed; MV.mixer.fire('transport.speed1');
        MV.palette.open(); const i = document.getElementById('palInput'); i.value = 'transport'; i.dispatchEvent(new Event('input'));
        const n = MV.palette.labels().filter(l => /^Transport: /.test(l)).length; i.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true}));
        return [btns, sp, MV.audio.speed, n, MV.palette.isOpen]; })()""", [True, 2, 1, 14, False]),
    ("an export runs at 1× and puts the speed back", "(MV.audio.setSpeed(2), window._te = MV.exporter.start(0, 1, 'speedtest'), window._ts = MV.audio.speed, MV.exporter.stop(), [_te, _ts, MV.audio.speed, (MV.audio.setSpeed(1), MV.audio.speed)])", [True, 1, 2, 1]),
    ("transport keys: tidy", "(MV.audio.pause(), MV.audio.setSpeed(1), MV.audio.seek(0), MV.tempo.setBpm(_tb), [MV.audio.playing, MV.audio.speed])", [False, 1]),
]

# The arrangement's loop brace (arrange.js, audio.js setLoop). With the song loaded,
# 120 BPM (a beat 0.5 s), the arrangement pane showing 16 s so the brace snaps to beats.
LOOP_HELPERS = TRANSPORT_HELPERS + r"""
window.lb = () => document.querySelector('#arrange .arow.loopbar canvas');
window.lx = (t) => { const r = lb().getBoundingClientRect(), v = MV.arr.view; return r.left + (t - v.t0) / v.span * r.width; };
window.lp = (type, t, o) => lb().dispatchEvent(new PointerEvent(type, Object.assign({clientX: lx(t), clientY: lb().getBoundingClientRect().top + 5, pointerId: 1, bubbles: true}, o)));
window.ldrag = (t0, t1, o) => { lp('pointerdown', t0, o); lp('pointermove', (t0 + t1) / 2, o); lp('pointermove', t1, o); lp('pointerup', t1, o); };
window.bs = (b) => MV.tempo.one + b * 0.5;   // beats from beat 1, in song time
window.lbeats = () => { const l = MV.arr.loop; return [l.start, l.end].map(x => Math.round((x - MV.tempo.one) / 0.5 * 10) / 10); };
// Run frames for ms, noting the song time each frame: { lo, hi, back } (back: it went down while playing forward).
window.lwatch = (ms) => new Promise(r => { let lo = 1e9, hi = -1e9, prev = null, back = false; const t0 = performance.now();
  const id = setInterval(() => { MV.mixer.tick(); const t = MV.audio.time; lo = Math.min(lo, t); hi = Math.max(hi, t);
    if (prev != null && t < prev - 0.2) back = true; prev = t;
    if (performance.now() - t0 > ms) { clearInterval(id); r({lo, hi, back}); } }, 15); });
"""
LOOP_CHECKS = [
    ("loop: set up (song loaded, 120 BPM, arrangement showing 0-16 s, nothing arranged)", "(eval(" + json.dumps(LOOP_HELPERS) + "), " + """MV.params.setOpt('link.transport', false),
        MV.arr.armed && MV.arr.toggleRecord(), MV.audio.pause(), MV.audio.setSpeed(1), MV.layers.select([]), window._lb = MV.tempo.bpm, MV.tempo.setBpm(120),
        MV.params.setOpt('arr.punch', false), MV.params.setOpt('arr.touch', false), MV.params.setOpt('arr.add', false), MV.arr.setRange(null), hideAll(),
        MV.arr.load({blocks: [], lanes: {}}), MV.arr.setLoop(null, null, false), MV.mixer.setMode('arrange'), MV.audio.hasSong || MV.mixer.takeFiles([song()]), true)""", True),
    ("  ...the song is there, the strip above the ruler is wide enough to aim at beats", WAIT % "MV.audio.hasSong && MV.audio.duration > 30 && (MV.arr.setView(0, 16), lb().clientWidth > 460)", True),
    ("dragging empty strip draws a brace on the beat grid and switches Loop on; the button lights", FRAMES % """(ldrag(bs(4.2), bs(12.1)),
        [lbeats(), MV.arr.loop.on, MV.audio.loop.on, document.getElementById('arrLoop').classList.contains('on')])""", [[4, 12], True, True, True]),
    ("  ...Alt: no snapping", "(ldrag(bs(20.3), bs(26.6), {altKey: true}), lbeats())", [20.3, 26.6]),
    ("  ...dragging its body moves it, start on the grid, same length", "(lp('pointerdown', bs(22)), lp('pointermove', bs(23)), lp('pointermove', bs(24.4)), lp('pointerup', bs(24.4)), lbeats())", [23, 29.3]),
    ("  ...dragging its ends resizes it", "(ldrag(bs(29.3), bs(31.8)), ldrag(bs(23), bs(20.9)), lbeats())", [21, 32]),
    ("  ...a click on it selects its span on the ruler", "(lp('pointerdown', bs(26)), lp('pointerup', bs(26)), (r => r && [Math.round((r[0] - MV.tempo.one) * 2), Math.round((r[1] - MV.tempo.one) * 2)])(MV.arr.range))", [21, 32]),
    ("  ...double-click switches Loop off (the brace stays) and on", """(MV.arr.setRange(null), lb().dispatchEvent(new MouseEvent('dblclick', {bubbles: true})), window._ld = [MV.arr.loop.on, MV.audio.loop.on, lbeats()],
        lb().dispatchEvent(new MouseEvent('dblclick', {bubbles: true})), _ld.concat(MV.arr.loop.on))""", [False, False, [21, 32], True]),
    ("the Loop button, Cmd-L and Ctrl-L switch it; a button with a learn dot, in the palette", """(() => { const b = document.getElementById('arrLoop'); b.click(); const a = MV.arr.loop.on; b.click(); const c = MV.arr.loop.on;
        tk('l', {metaKey: true}); const d = MV.arr.loop.on; tk('l', {ctrlKey: true}); const e = MV.arr.loop.on;
        MV.palette.open(); const i = document.getElementById('palInput'); i.value = 'loop'; i.dispatchEvent(new Event('input'));
        const l = MV.palette.labels(); i.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true}));
        return [a, c, d, e, MV.params.target('arr.loop').type, !!document.querySelector('#arrange [data-learn="arr.loop"]'), l.some(x => /Arrangement: Loop/.test(x))]; })()""",
     [False, True, False, True, "button", True, True]),
    ("  ...a learned MIDI button switches it and lights bright while on, dim while off", FRAMES % """(() => { const P2 = 'Ableton Push 2 User Port'; const fo = MV.midi.fakeOutput(P2); MV.midi.toggleLearn('arr.loop');
        MV.midi.inject(P2, [0xb0, 22, 127]); MV.midi.inject(P2, [0xb0, 22, 0]); MV.mixer.tick(); const learned = MV.midi.short('arr.loop') !== ''; const on0 = MV.arr.loop.on; fo.sent.length = 0;
        MV.midi.inject(P2, [0xb0, 22, 127]); MV.midi.inject(P2, [0xb0, 22, 0]); MV.mixer.tick(); const on1 = MV.arr.loop.on, l1 = MV.midi.light('arr.loop');
        MV.midi.inject(P2, [0xb0, 22, 127]); MV.midi.inject(P2, [0xb0, 22, 0]); MV.mixer.tick(); const on2 = MV.arr.loop.on, l2 = MV.midi.light('arr.loop');
        MV.midi.toggleLearn('arr.loop'); MV.midi.fakeOutput(P2, false); return [learned, on0, on1, l1, on2, l2]; })()""", [True, True, False, "dim", True, "on"]),
    ("Cmd-L with a ruler selection loops it (Loop on); with a selected block, the block's span", """(() => { MV.arr.setLoop(null, null, false); MV.arr.setRange(bs(8), bs(16));
        tk('l', {metaKey: true}); const a = [lbeats(), MV.arr.loop.on]; MV.arr.setRange(null);
        const b = MV.arr.place(oid(0), bs(2), {clip: MV.clips.pads[0].clip, in: 0, out: 1.5, mode: 'loop', obj: oid(0)}); const sel = MV.arr.selected === b;
        MV.arr.setLoop(null, null, false); tk('l', {metaKey: true}); const c = [Math.abs(MV.arr.loop.start - b.start) < 1e-9 && Math.abs(MV.arr.loop.end - b.end) < 1e-9, MV.arr.loop.on];
        MV.arr.undo(); return [a, sel, c]; })()""", [[[8, 16], True], True, [True, True]]),
    # Playback: a 1.5 s loop over a block of the red clip (looping 0..2, so each wrap has to move the clip).
    ("playback: at the loop's end song time goes back to its start, and keeps looping", """(MV.arr.load({blocks: [{obj: oid(0), start: 0, end: 30, clip: MV.clips.pads[0].clip, offset: 0, rate: 1, loop: true, in: 0, out: 2}], lanes: {}}),
        MV.arr.setLoop(bs(8), bs(11), true), window._lw0 = MV.audio.wraps, MV.audio.seek(bs(8) + 0.8), MV.audio.play(),
        lwatch(2600).then(w => [w.back, MV.audio.wraps - _lw0 >= 1, w.lo >= bs(8) - 0.01, w.hi < bs(11) + 0.05, MV.audio.lastWrap.from === bs(11), MV.audio.playing]))""",
     [True, True, True, True, True, True]),
    ("  ...the arranged clip is at its right frame after a wrap", WAIT % """(window._lc || (window._lc = MV.audio.wraps), MV.audio.wraps > _lc && (() => { const b = MV.arr.data.blocks[0], t = MV.audio.time;
        if (t > bs(8) + 0.6) return false; let off = Math.abs(obj(0).video.currentTime - MV.arr.position(b, t)); off = Math.min(off, 2 - off); return off < 0.2; })())""", True),
    ("  ...at 2× too", "(MV.audio.setSpeed(2), window._lw1 = MV.audio.wraps, lwatch(2000).then(w => [MV.audio.wraps - _lw1 >= 2, w.lo >= bs(8) - 0.01, w.hi < bs(11) + 0.08, (MV.audio.setSpeed(1), MV.audio.speed)]))",
     [True, True, True, 1]),
    ("  ...started after the loop's end, play runs on past it (as Live)", "(MV.audio.seek(bs(11) + 0.3), window._lw2 = MV.audio.wraps, lwatch(1000).then(w => [MV.audio.wraps === _lw2, w.hi > bs(11) + 0.9, w.back]))", [True, True, False]),
    ("  ...started before its start, it plays into the loop and then loops", "(MV.audio.seek(bs(8) - 0.5), window._lw3 = MV.audio.wraps, lwatch(2800).then(w => [MV.audio.wraps > _lw3, w.lo < bs(8), w.hi < bs(11) + 0.05, MV.audio.time >= bs(8) - 0.01]))", [True, True, True, True]),
    ("  ...J (backwards) wraps from its start to its end", "(MV.audio.pause(), MV.audio.seek(bs(8) + 0.5), window._lw4 = MV.audio.wraps, tk('j'), lwatch(1400).then(w => [MV.audio.wraps > _lw4, MV.audio.lastWrap.dir, MV.audio.lastWrap.from === bs(8), w.lo >= bs(8) - 0.05, w.hi <= bs(11) + 0.01, MV.audio.direction]))",
     [True, -1, True, True, True, -1]),
    ("  ...Home still goes to the song's start (as Live)", "(tk('k'), tku('k'), MV.audio.seek(bs(9)), tk('Home'), [MV.audio.time, MV.audio.playing])", [0, False]),
    # Recording across wraps (Latch): each pass is its own Undo step; what is touched in a pass is written over to the loop's end.
    ("recording across wraps: a pass per loop, written up to the loop's end", """(MV.arr.load({blocks: [], lanes: {}}), hideAll(), MV.clips.show(oid(0)), MV.arr.setLoop(bs(8), bs(11), true), MV.audio.seek(bs(8)),
        window._lid = oid(0) + '.opacity', window._lw5 = MV.audio.wraps, MV.arr.toggleRecord(),
        // (A busy headless page's timers can stall for many seconds while the song plays on: each step waits for the next pass
        // rather than counting on timing, and there is up to two minutes for it.)
        new Promise(r => { let step = 0, t2 = null, n1 = 0, n2 = 0, k = 0; const tr = []; const t0 = performance.now(); const id = setInterval(() => { MV.mixer.tick(); const t = MV.audio.time, n = MV.audio.wraps - _lw5;
          if (k++ % 40 === 0 && tr.length < 30) tr.push([Math.round(performance.now() - t0), Math.round(t * 100) / 100, n, MV.arr.recording, MV.arr.armed, MV.audio.playing]);
          const inside = MV.arr.recording && t > bs(8) + 0.1 && t < bs(11) - 0.3;
          if (step === 0 && inside) { MV.mixer.setValue(_lid, 0.3); n1 = n; step = 1; }
          else if (step === 1 && n > n1 && inside) { MV.mixer.setValue(_lid, 0.7); t2 = t; n2 = n; step = 2; }
          else if ((step === 2 && n > n2 && t > bs(8) + 0.1) || performance.now() - t0 > 120000) {
            clearInterval(id); const rec = MV.arr.recording; MV.arr.toggleRecord(); MV.audio.pause();
            const blk = MV.arr.data.blocks.filter(b => b.obj === oid(0)); const lane = MV.arr.data.lanes[_lid];
            const out = [rec, blk.some(b => Math.abs(b.end - bs(11)) < 0.03), lane ? Math.round(MV.arr.value(_lid, bs(11) - 0.05) * 10) / 10 : null,
              lane ? Math.round(MV.arr.value(_lid, bs(8) + 0.05) * 10) / 10 : null];
            r(out.join() === 'true,true,0.7,0.3' ? out : out.concat([step, n, t2, JSON.stringify(lane), MV.arr.undoDepth, JSON.stringify(tr)])); } }, 15); }))""", [True, True, 0.7, 0.3]),
    ("  ...Undo takes back one pass: the first pass's 0.3 is back at the loop's end", "(MV.arr.undo(), [Math.round(MV.arr.value(_lid, bs(11) - 0.05) * 10) / 10, MV.arr.data.blocks.some(b => b.obj === oid(0))])", [0.3, True]),
    ("  ...Punch with no ruler selection punches the brace: earlier is pre-roll", FRAMES % """(MV.params.setOpt('arr.punch', true), MV.arr.setRange(null), MV.audio.seek(bs(8) - 1.5), MV.arr.toggleRecord(), MV.mixer.tick(), MV.mixer.tick(),
        window._lpr = document.querySelector('#arrange .panehead .hint').textContent, MV.arr.toggleRecord(), MV.audio.pause(), MV.params.setOpt('arr.punch', false), /Pre-roll/.test(_lpr) || _lpr)""", True),
    ("save: the brace goes in the arrangement file and the browser's copy; opening a file brings its brace", WAIT.replace("8000", "30000") % """(window._ls || (window._ls = (MV.arr.setLoop(bs(4), bs(12), true), 1)),
        (() => { const f = JSON.parse(MV.arr.fileText()).loop; const st = (JSON.parse(localStorage.getItem('mv.arr.song.wav') || '{}').loop || {});
          return f && f.on === true && Math.abs(f.start - bs(4)) < 1e-9 && Math.abs(f.end - bs(12)) < 1e-9 && st.on === true && Math.abs(st.end - bs(12)) < 1e-9; })())""", True),
    ("  ...round trip: a file's brace (off) replaces it; a file without one has none", """(() => { const d = JSON.parse(MV.arr.fileText()); d.loop = {on: false, start: bs(2), end: bs(6)}; MV.arr.openText(JSON.stringify(d), 'x.json');
        const a = [MV.arr.loop.on, lbeats(), MV.audio.loop.on]; delete d.loop; MV.arr.openText(JSON.stringify(d), 'y.json'); const b = MV.arr.loop;
        MV.arr.undo(); MV.arr.undo(); return [a, b.on, b.start, MV.arr.loop.start]; })()""", [[False, [2, 6], False], False, None, None]),
    ("  ...Undo leaves the brace alone", "(MV.arr.setLoop(bs(4), bs(12), true), MV.arr.place(oid(0), bs(30), {clip: MV.clips.pads[0].clip, in: 0, out: 1, mode: 'loop', obj: oid(0)}), MV.arr.setLoop(bs(6), bs(10)), MV.arr.undo(), lbeats())", [6, 10]),
    ("export does not loop: song time runs straight through a..b with Loop on", WAIT.replace("8000", "30000") % """(window._le || (window._le = (MV.arr.setLoop(bs(8), bs(10), true), window._lw6 = MV.audio.wraps, window._lhi = 0,
        MV.exporter.start(bs(8), bs(13), 'looptest'), 1)), (window._lhi = Math.max(_lhi, MV.audio.time)), !MV.exporter.active && _lhi > bs(12.5) && MV.audio.wraps === _lw6)""", True),
    ("  ...the Export menu has Video: loop, the brace's span; off without a brace", FRAMES % """(() => { const opt = Array.from(document.querySelectorAll('#arrange .panehead select option')).find(o => o.value === 'video-loop'); const en = !opt.disabled;
        const ok = MV.arr.export('video-loop'); const j = MV.exporter.active; const r = [!!opt, en, ok, j && Math.abs(j.a - bs(8)) < 1e-9, j && Math.abs(j.b - bs(10)) < 1e-9];
        MV.exporter.stop(); MV.arr.load({blocks: [], lanes: {}}); MV.arr.openText(JSON.stringify({blocks: [], lanes: {}}), 'z.json'); MV.mixer.tick(); return r.concat(opt.disabled); })()""",
     [True, True, True, True, True, True]),
    ("loop: tidy", "(MV.audio.pause(), MV.audio.setSpeed(1), MV.audio.seek(0), MV.arr.setLoop(null, null, false), MV.tempo.setBpm(_lb), MV.mixer.setMode('perform'), [MV.audio.playing, MV.arr.loop.on, MV.audio.loop.on])", [False, False, False]),
]

# Shapes (src/mesh.js, docs/SCENE.md "Shapes"): an object's picture on a solid.
# Red on pad 1 and blue on pad 2; tiny models are made here, in the page.
SHAPE_HELPERS = r"""
window.near = window.near || ((a, b, t) => a.every((v, i) => Math.abs(v - b[i]) <= (t == null ? 8 : t)));
window.shx = {
  px: () => MV.mixer.fx.pixels(),
  W: () => MV.mixer.fx.width, H: () => MV.mixer.fx.height,
  count: (test) => { const p = MV.mixer.fx.pixels(); let n = 0; for (let i = 0; i < p.length; i += 4) if (test(p[i], p[i + 1], p[i + 2])) n++; return n; },
  lit: () => shx.count((r, g, b) => r + g + b > 60),
  red: () => shx.count((r, g, b) => r > 60 && r > 2 * g && r > 2 * b),
  row: (y) => { const p = MV.mixer.fx.pixels(), W = MV.mixer.fx.width; let n = 0; for (let x = 0; x < W; x++) { const i = (y * W + x) * 4; if (p[i] + p[i + 1] + p[i + 2] > 60) n++; } return n; },
  hash: () => { const p = MV.mixer.fx.pixels(); let h = 2166136261; for (let i = 0; i < p.length; i++) { h ^= p[i]; h = Math.imul(h, 16777619); } return (h >>> 0).toString(16); },
  at: (x, y) => { const p = MV.mixer.fx.pixels(); const i = (y * MV.mixer.fx.width + x) * 4; return [p[i], p[i + 1], p[i + 2]]; },
  set: (id, o) => { for (const k in o) MV.mixer.setValue(id + '.' + k, o[k]); },
  clean: (id) => { MV.clips.resetTransform(id); MV.params.setOpt(id + '.blend', 0); MV.params.setOpt(id + '.shape', 0); MV.params.reset(id + '.frame.on');
    for (const k of MV.mesh.ids) MV.params.reset(id + '.' + k); for (const x of MV.effects.chain(id).slice()) MV.effects.remove(id, x.uid); MV.layers.set3d(id, false); },
  solo: (i, d3) => { hideAll(); MV.mixer.tick(); const id = oid(i); shx.clean(id); MV.clips.show(id); if (d3) MV.layers.set3d(id, true); MV.mixer.tick(); MV.mixer.tick(); return id; },
  file: (name, data) => new File([data], name),
  objCube: (uv) => { let t = '# a cube, off centre and large: it is normalised\n';
    for (const z of [-1, 1]) for (const y of [-1, 1]) for (const x of [-1, 1]) t += 'v ' + (x * 3 + 5) + ' ' + (y * 3 + 5) + ' ' + (z * 3 + 5) + '\n';
    if (uv) t += 'vt 0 0\nvt 1 0\nvt 1 1\nvt 0 1\n';
    const f = [[1, 2, 4, 3], [5, 7, 8, 6], [1, 5, 6, 2], [3, 4, 8, 7], [1, 3, 7, 5], [2, 6, 8, 4]];
    for (const q of f) t += 'f ' + q.map((v, k) => uv ? v + '/' + (k + 1) : String(v)).join(' ') + '\n';
    return t; },
  stlBin: () => { const P = [[0, 0, 0], [1, 0, 0], [0, 1, 0], [0, 0, 1]], T = [[0, 2, 1], [0, 1, 3], [0, 3, 2], [1, 2, 3]];
    const b = new ArrayBuffer(84 + T.length * 50), d = new DataView(b); d.setUint32(80, T.length, true);
    T.forEach((t, i) => { t.forEach((v, j) => P[v].forEach((c, k) => d.setFloat32(84 + i * 50 + 12 + j * 12 + k * 4, c, true))); }); return b; },
  stlAscii: () => 'solid t\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 2 0 0\nvertex 0 2 0\nendloop\nendfacet\nendsolid t\n',
  gltfParts: () => { const pos = new Float32Array([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0]), uv = new Float32Array([0, 1, 1, 1, 1, 0, 0, 0]), idx = new Uint16Array([0, 1, 2, 0, 2, 3]);
    const bin = new Uint8Array(48 + 32 + 12); bin.set(new Uint8Array(pos.buffer), 0); bin.set(new Uint8Array(uv.buffer), 48); bin.set(new Uint8Array(idx.buffer), 80);
    const json = { asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0, scale: [3, 3, 3] }], meshes: [{ primitives: [{ attributes: { POSITION: 0, TEXCOORD_0: 1 }, indices: 2 }] }],
      buffers: [{ byteLength: 92 }], bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 48 }, { buffer: 0, byteOffset: 48, byteLength: 32 }, { buffer: 0, byteOffset: 80, byteLength: 12 }],
      accessors: [{ bufferView: 0, componentType: 5126, count: 4, type: 'VEC3', min: [-1, -1, 0], max: [1, 1, 0] }, { bufferView: 1, componentType: 5126, count: 4, type: 'VEC2' }, { bufferView: 2, componentType: 5123, count: 6, type: 'SCALAR' }] };
    return { json, bin }; },
  glb: () => { const { json, bin } = shx.gltfParts(); let js = new TextEncoder().encode(JSON.stringify(json)); const jl = Math.ceil(js.length / 4) * 4, bl = Math.ceil(bin.length / 4) * 4;
    const out = new Uint8Array(12 + 8 + jl + 8 + bl); const d = new DataView(out.buffer); d.setUint32(0, 0x46546c67, true); d.setUint32(4, 2, true); d.setUint32(8, out.length, true);
    d.setUint32(12, jl, true); d.setUint32(16, 0x4e4f534a, true); out.fill(32, 20, 20 + jl); out.set(js, 20);
    d.setUint32(20 + jl, bl, true); d.setUint32(24 + jl, 0x004e4942, true); out.set(bin, 28 + jl); return out.buffer; },
  gltfText: () => { const { json, bin } = shx.gltfParts(); json.buffers[0].uri = 'data:application/octet-stream;base64,' + btoa(String.fromCharCode(...bin)); return JSON.stringify(json); },
  enc: (t) => new TextEncoder().encode(t).buffer,
};
"""

SHAPE_CHECKS = [
    ("shapes: Flat is the default; a flat 2D object is not touched by the shapes code (same pixels after a Cube came and went)", FRAMES % ("""(eval(%s), sessionStorage.setItem('shx.fxm', JSON.stringify(MV.params.opt('fx.master', true))), MV.params.setOpt('fx.master', false), (() => {
        const id = shx.solo(0); MV.mixer.setValue(id + '.scale', 0.6); MV.mixer.setValue(id + '.rz', 10); MV.mixer.setValue(id + '.frame.on', 1); MV.mixer.tick(); MV.mixer.tick();
        const a = shx.hash(); MV.mesh.setShape(id, 1); MV.mixer.tick(); const cube = shx.hash(); MV.mesh.setShape(id, 0); MV.layers.set3d(id, false); MV.mixer.tick(); MV.mixer.tick();

        return [MV.params.opt(id + '.shape', 0), MV.mesh.state(id), a === shx.hash(), a !== cube, MV.mixer.fx.error()]; })())""" % json.dumps(SHAPE_HELPERS)),
     [0, None, True, True, 0]),
    ("  ...the Shape card: menu, learn dot (Next shape), its sliders; a shape turns the layer 3D; the Layers list shows its icon", FRAMES % """(() => { const id = oid(0); MV.clips.selectObject(id); MV.mixer.tick();
        const sel = document.getElementById('shape-' + id); const a = [!!sel, sel && sel.options.length, !!document.querySelector('.learn[data-learn="' + id + '.shape.next"]'), MV.params.target(id + '.shape.next').type,
          !!document.getElementById('p-' + id + '.shape.light'), MV.layers.is3d(id)];
        sel.value = '1'; sel.dispatchEvent(new Event('change')); MV.mixer.tick(); MV.mixer.tick();
        const row = document.querySelector('#layers .lrow[data-obj="' + id + '"]');
        a.push(MV.params.opt(id + '.shape'), MV.layers.is3d(id), row && row.querySelector('.lshape').textContent, row && row.querySelector('.lname').textContent.startsWith('1 · '),
          document.getElementById('p-' + id + '.shape.bend').closest('.row').hidden, MV.arr.label(id + '.shape') === 'Object ' + id.slice(1) + ' Shape');
        P_fire(id + '.shape.next'); a.push(MV.params.opt(id + '.shape')); MV.mesh.setShape(id, 0); return a; })()""",
     [True, 9, True, "button", True, False, 1, True, "▣", True, True, True, 2]),
    ("every primitive draws (3D, scale 0.5, turned): lit pixels, less than the whole picture, no GL error", FRAMES % """(() => { const id = shx.solo(0, true);
        shx.set(id, {scale: 0.5, rx: 20, ry: 30}); const out = {};
        for (let k = 1; k <= 7; k++) { MV.mesh.setShape(id, k); MV.mixer.tick(); MV.mixer.tick(); const n = shx.lit(); out[MV.mesh.KINDS[k]] = n > 20000 && n < 1280 * 720 * 0.9 && MV.mixer.fx.drawn().includes(id); }
        return [out, MV.mixer.fx.error(), MV.mixer.fx.meshCount >= 1]; })()""",
     [{"cube": True, "sphere": True, "cylinder": True, "cone": True, "torus": True, "curved": True, "grid": True}, 0, True]),
    ("a cube turned 45° is wider on the picture than facing; a flat card turned 45° narrower", FRAMES % """(() => { const id = shx.solo(0, true); shx.set(id, {scale: 0.5, 'shape.light': 0});
        MV.mesh.setShape(id, 1); MV.mixer.tick(); const c0 = shx.row(360); MV.mixer.setValue(id + '.ry', 45); MV.mixer.tick(); const c45 = shx.row(360);
        MV.mesh.setShape(id, 0); MV.mixer.setValue(id + '.ry', 0); MV.mixer.tick(); const f0 = shx.row(360); MV.mixer.setValue(id + '.ry', 45); MV.mixer.tick(); const f45 = shx.row(360);
        return [c0 > 400 && c0 < 480, c45 > c0 * 1.1, f45 < f0 * 0.8, [c0, c45, f0, f45].join() && true]; })()""", [True, True, True, True]),
    ("the texture is the pad's picture after its effect chain (red; the Colour effect's invert makes it cyan; blue's pad shows blue)", FRAMES % """(() => { const id = shx.solo(0, true); shx.set(id, {scale: 0.5, 'shape.light': 0});
        MV.mesh.setShape(id, 1); MV.mixer.tick(); const a = [rgb()]; const fx1 = MV.effects.add(id, 'colour'); MV.mixer.setValue(id + '.' + fx1.uid + '.invert', 1); MV.mixer.tick(); MV.mixer.tick(); a.push(rgb());
        MV.effects.remove(id, fx1.uid); return a; })()""",
     [[255, 0, 0], [0, 255, 255]]),
    ("  ...and blue's pad on a sphere shows blue", WAIT % """(window._bs || (window._bs = (shx.solo(1, true), shx.set(oid(1), {scale: 0.5, 'shape.light': 0}), MV.mesh.setShape(oid(1), 2), 1)),
        near(rgb(), [0, 0, 255], 3) && shx.lit() > 50000 && shx.lit() < 400000)""", True),
    ("lighting shades the faces: lit, a turned cube's two faces differ; unlit, they are the same red", FRAMES % """(() => { const id = shx.solo(0, true); shx.set(id, {scale: 0.5, ry: 45});
        MV.mesh.setShape(id, 1); MV.mixer.tick(); const L = shx.at(560, 360), R = shx.at(720, 360); MV.mixer.setValue(id + '.shape.light', 0); MV.mixer.tick();
        const l = shx.at(560, 360), r = shx.at(720, 360); MV.mixer.setValue(id + '.shape.lel', -60); MV.mixer.setValue(id + '.shape.light', 1); MV.mixer.tick(); const low = shx.at(560, 360);
        return [Math.abs(L[0] - R[0]) > 20, L[1] < 30 && R[1] < 30, l.join() === r.join(), l[0] > 240, low[0] !== L[0]]; })()""", [True, True, True, True, True]),
    ("wireframe: only the edges (the face's middle is black, far fewer pixels), crisp, thicker with Wire width", FRAMES % """(() => { const id = shx.solo(0, true); shx.set(id, {scale: 0.5, rx: 25, ry: 35, 'shape.light': 0});
        MV.mesh.setShape(id, 1); MV.mixer.tick(); const solid = shx.lit(); MV.mixer.setValue(id + '.shape.wire', 1); MV.mixer.tick(); const thin = shx.lit();
        MV.mixer.setValue(id + '.shape.wirew', 6); MV.mixer.tick(); const thick = shx.lit(); shx.set(id, {rx: 0, ry: 0}); MV.mixer.tick(); const mid = rgbAt(740, 400);
        MV.params.reset(id + '.shape.wire'); MV.params.reset(id + '.shape.wirew');
        return [thin > 500, thin < solid * 0.3, thick > thin * 2, mid, MV.mixer.fx.error()]; })()""", [True, True, True, [0, 0, 0], 0]),
    ("back faces: a curved screen seen from behind shows with Back faces on, nothing with them hidden", FRAMES % """(() => { const id = shx.solo(0, true); shx.set(id, {ry: 180, 'shape.light': 0});
        MV.mesh.setShape(id, 6); MV.mixer.tick(); const on = shx.lit(); MV.mixer.setValue(id + '.shape.back', 0); MV.mixer.tick(); const off = shx.lit(); MV.params.reset(id + '.shape.back');
        return [on > 100000, off]; })()""", [True, 0]),
    ("the plane grid waves", FRAMES % """(() => { const id = shx.solo(0, true); shx.set(id, {scale: 0.6, rx: -50, 'shape.light': 1});
        MV.mesh.setShape(id, 7); MV.mixer.tick(); const still = shx.hash(); MV.mixer.setValue(id + '.shape.wave', 0.6); MV.mixer.setValue(id + '.shape.wspeed', 2); MV.mixer.tick(); window._w1 = shx.hash();
        return still !== _w1; })()""", True),
    ("  ...and the wave moves with time", FRAMES % """(() => { const id = oid(0); const w2 = shx.hash(); MV.params.reset(id + '.shape.wave'); MV.params.reset(id + '.shape.wspeed'); return w2 !== _w1; })()""", True),
    ("the curved screen bends (bent away, it is narrower on the picture than the flat grid)", FRAMES % """(() => { const id = shx.solo(0, true); shx.set(id, {scale: 0.6, 'shape.light': 0});
        MV.mesh.setShape(id, 6); MV.mixer.setValue(id + '.shape.bend', -0.8); MV.mixer.tick(); const bent = shx.row(360);
        MV.mesh.setShape(id, 7); MV.mixer.tick(); const flat = shx.row(360); return [bent < flat * 0.9, bent > 100]; })()""", [True, True]),
    ("opacity acts on the whole shape once (a half-see-through cube over blue: half red, half blue, not its back faces too)", FRAMES % """(() => { const b = shx.solo(1); const id = oid(0); shx.clean(id); MV.clips.show(id); MV.layers.set3d(id, true);
        MV.layers.toFront(id); shx.set(id, {scale: 0.5, ry: 30, rx: 20, opacity: 0.5, 'shape.light': 0}); MV.mesh.setShape(id, 1); MV.mixer.tick(); MV.mixer.tick(); const c = shx.at(640, 360);
        MV.params.setOpt(id + '.blend', 1); MV.mixer.tick(); const add = shx.at(640, 360); MV.params.setOpt(id + '.blend', 0); MV.params.reset(id + '.opacity');
        return [Math.abs(c[0] - 128) < 8 && c[1] < 8 && Math.abs(c[2] - 127) < 8, Math.abs(add[0] - 128) < 8 && add[2] > 245]; })()""", [True, True]),
    ("depth across objects: a card through a cube's middle is hidden by the cube's front, and shows around it", FRAMES % """(() => { const id = shx.solo(0, true); const b = oid(1); shx.clean(b); MV.clips.show(b); MV.layers.set3d(b, true); MV.layers.toFront(b);
        shx.set(id, {scale: 0.5, 'shape.light': 0}); MV.mesh.setShape(id, 1); shx.set(b, {scale: 0.6, z: 0.2}); MV.mixer.tick(); MV.mixer.tick();
        const r = [MV.mixer.fx.drawn().join() === [id, b].join(), rgb(), rgbAt(640 + 300, 360)]; MV.mesh.setShape(id, 0); MV.mixer.tick(); r.push(rgb()); return r; })()""",
     [True, [255, 0, 0], [0, 0, 255], [0, 0, 255]]),
    ("frames are not drawn on shapes; a 2D layer with a shape is drawn facing the picture and the camera does not move it", FRAMES % """(() => { const id = shx.solo(0, true); shx.set(id, {scale: 0.5, 'shape.light': 0}); MV.mesh.setShape(id, 1); MV.mixer.tick();
        const n = shx.lit(); MV.mixer.setValue(id + '.frame.on', 1); MV.mixer.setValue(id + '.frame.width', 8); MV.mixer.tick(); const nf = shx.lit(); MV.params.reset(id + '.frame.on'); MV.params.reset(id + '.frame.width');
        MV.layers.set3d(id, false); MV.mixer.setValue(id + '.ry', 45); MV.mixer.tick(); const h2 = shx.hash(); const w2 = shx.row(360); MV.mixer.setValue('cam.yaw', 20); MV.mixer.tick(); const h3 = shx.hash(); MV.params.reset('cam.yaw');
        return [n === nf, w2 > 400 && w2 < 480, h2 === h3, MV.mesh.shapeOf(id), MV.mixer.fx.error()]; })()""", [True, True, True, 1, 0]),
    ("a shaped object in a flattened group (an effect on the group) still draws; ungrouping keeps it", FRAMES % """(() => { const id = shx.solo(0, true); shx.set(id, {scale: 0.5, ry: 30}); MV.mesh.setShape(id, 2);
        MV.layers.select([id]); P_fire('layer.group'); const g = MV.layers.selection()[0]; MV.mixer.tick(); const fx1 = MV.effects.add(g, 'colour'); MV.mixer.setValue(g + '.' + fx1.uid + '.invert', 1); MV.mixer.tick(); MV.mixer.tick();
        const r = [MV.groups.flattened(g), shx.lit() > 20000, MV.mixer.fx.error()]; MV.layers.select([g]); P_fire('layer.ungroup'); MV.mixer.tick(); r.push(MV.layers.top().includes(id)); return r; })()""",
     [True, True, 0, True]),
    ("models parse: OBJ (quads, with and without UVs), binary and ASCII STL, GLB and glTF (embedded buffer), normalised to the -1..1 box", """(() => { const M = MV.mesh;
        const o = M.parse('c.obj', shx.enc(shx.objCube(true))), o2 = M.parse('c2.obj', shx.enc(shx.objCube(false))), s = M.parse('t.stl', shx.stlBin()), a = M.parse('a.stl', shx.enc(shx.stlAscii()));
        const g = M.parse('q.glb', shx.glb()), t = M.parse('q.gltf', shx.enc(shx.gltfText()));
        const b = (m) => m.bounds.map(v => +v.toFixed(3)).join();
        return [[o.tris, o.hasUv, b(o)], [o2.tris, o2.hasUv], [s.tris, b(s)], [a.tris, a.hasUv], [g.tris, g.hasUv, b(g)], [t.tris, t.hasUv], Math.max(...Array.from(o.data).filter((v, i) => i % 9 < 3).map(Math.abs))]; })()""",
     [[12, True, "1,1,1"], [12, False], [4, "1,1,1"], [1, False], [2, True, "1,1,0.01"], [2, True], 1]),
    ("bad files are refused with a message; more than 200,000 triangles is refused with a clear one", """(() => { const msg = (n, b) => { try { MV.mesh.parse(n, b); return 'parsed'; } catch (e) { return e.message; } };
        const big = 'v 0 0 0\\nv 1 0 0\\nv 0 1 0\\n' + 'f 1 2 3\\n'.repeat(200001);
        return [msg('x.obj', shx.enc('# nothing')), msg('x.stl', shx.enc('hello')), msg('x.gltf', shx.enc('{"asset": {"version": "2.0"}, "buffers": [{"uri": "x.bin", "byteLength": 4}], "meshes": []}')).replace(/\\(.*?\\)/, '()'),
          msg('big.obj', shx.enc(big)), msg('x.ply', shx.enc('ply'))]; })()""",
     ["No triangles found in x.obj.", "x.stl is not an STL file this page can read.", "x.gltf keeps its data in a separate file (). Save it as one .glb (or a .gltf with embedded buffers) and load that.",
      "This model has 200,001 triangles; at most 200,000 can be loaded. Simplify it (for example with Blender's Decimate) and load it again.", "x.ply: models can be .obj, .stl, .glb or .gltf files."]),
    ("  ...dropping a too-big model on an object says so and leaves its shape alone", """(() => { const id = oid(0); const was = MV.params.opt(id + '.shape', 0); const big = 'v 0 0 0\\nv 1 0 0\\nv 0 1 0\\n' + 'f 1 2 3\\n'.repeat(200001);
        return MV.mixer.takeFiles([shx.file('big.obj', big)], {pad: 0}).then(() => [MV.params.opt(id + '.shape', 0) === was, /200,001 triangles/.test(MV.mesh.lastNote), MV.mesh.models.has('big.obj')]); })()""", [True, True, False]),
    ("a model dropped on a pad goes onto its object, is drawn with the pad's picture, and is listed in the Shape card", WAIT % """(window._md || (window._md = (MV.mixer.takeFiles([shx.file('cube.obj', shx.objCube(true))], {pad: 0}).then(() => { window._mdDone = 1; }), 1)),
        window._mdDone && (() => { const id = oid(0); if (!MV.clips.visible(id)) { shx.solo(0, true); MV.params.setOpt(id + '.shape', 8); } shx.set(id, {scale: 0.5, ry: 30, rx: 20, 'shape.light': 0});
          MV.clips.selectObject(id); MV.mixer.tick(); MV.mixer.tick();
          return MV.params.opt(id + '.shape') === 8 && MV.params.opt(id + '.shape.model') === 'cube.obj' && MV.mixer.fx.drawn().includes(id) && near(rgb(), [255, 0, 0], 3) && shx.lit() > 30000
            && Array.from(document.querySelectorAll('.shapemodel select option')).some(o => o.value === 'cube.obj'); })())""", True),
    ("  ...a model without UVs is projected (box, sphere, planar all draw); the STL and GLB draw too", FRAMES % """(() => { const id = oid(0); const out = [];
        return Promise.all([MV.mesh.addModel(shx.file('nouv.obj', shx.objCube(false))), MV.mesh.addModel(shx.file('t.stl', shx.stlBin())), MV.mesh.addModel(shx.file('q.glb', shx.glb()))]).then(() => {
          MV.mesh.setModel(id, 'nouv.obj'); for (let p = 0; p < 3; p++) { MV.params.setOpt(id + '.shape.proj', p); MV.mixer.tick(); out.push(near(rgb(), [255, 0, 0], 3)); }
          MV.mesh.setModel(id, 't.stl'); MV.mixer.tick(); out.push(shx.lit() > 5000); MV.mesh.setModel(id, 'q.glb'); MV.mixer.tick(); out.push(shx.lit() > 5000, MV.mixer.fx.error());
          MV.mesh.setModel(id, 'cube.obj'); MV.mixer.tick(); return out; }); })()""", [True, True, True, True, True, 0]),
    ("arrangement files name the models used; opening one that needs a missing model says so; Shape is a choice lane", """(() => { const id = oid(0); const keep = JSON.parse(JSON.stringify(MV.arr.data)); const d = JSON.parse(MV.arr.fileText());
        const opt = Array.from(document.querySelectorAll('#arrange select option')).some(o => o.textContent === 'Object ' + id.slice(1) + ' Shape');
        const t = JSON.parse(MV.arr.fileText()); t.models = ['cube.obj', 'gone.glb']; MV.arr.openText(JSON.stringify(t), 'x.json');
        const lane = {}; lane[id + '.shape'] = [[0, 0], [1, 1], [2, 8]]; MV.arr.load({blocks: [], lanes: lane});
        const r = [d.models, MV.mesh.missing(t.models), MV.arr.value(id + '.shape', 1.5), MV.arr.value(id + '.shape', 2.5), opt]; MV.arr.load(keep); return r; })()""",
     [["cube.obj"], ["gone.glb"], 1, 8, True]),
    ("  ...(the arrangement's own save has happened)", "new Promise(r => setTimeout(() => r(true), 700))", True),
    ("models are kept in IndexedDB: after a reload the object is still a cube.obj model", lambda: RELOAD[0](), True),
    ("  ...back after the reload", """MV.mesh.ready.then(() => { const id = oid(0); const s = MV.mesh.state(id);
        const r = [MV.mesh.models.has('cube.obj'), MV.params.opt(id + '.shape'), MV.params.opt(id + '.shape.model'), s && s.geo.tris, MV.mesh.models.has('big.obj')];
        for (const n of ['nouv.obj', 't.stl', 'q.glb']) MV.mesh.forgetModel(n); return r; })""", [True, 8, "cube.obj", 12, False]),
    ("  ...back to flat for what follows", """(() => { for (const id of MV.clips.objectIds()) { MV.params.setOpt(id + '.shape', 0); for (const k of MV.mesh.ids) MV.params.reset(id + '.' + k); }
        MV.params.setOpt('fx.master', JSON.parse(sessionStorage.getItem('shx.fxm') || 'true')); return MV.mesh.forgetModel('cube.obj').then(() => MV.mesh.models.size); })()""", 0),
]

# The performance panel (perf.js): opened by Shift-D, the palette and the load meter;
# closed it adds no instrumentation; open it shows the frame rate and a row per object
# with a shape's triangles; Copy report gives text with the key fields. And the
# catch-up fix in fx.frame(): a frame with several due steps gives the same pixels as
# running every step in full (fx.stepAll), with fewer draw calls. Time is faked there
# (performance.now) so both runs get exactly four steps.
PERF_HELPERS = r"""
window.perfSteps = () => { const fx = MV.mixer.fx; const real = performance.now.bind(performance); let fake = real(); performance.now = () => fake;
  const gl = document.getElementById('out').getContext('webgl2'); let draws = 0;
  gl.drawArrays = function () { draws++; return WebGL2RenderingContext.prototype.drawArrays.apply(gl, arguments); };
  const out = [];
  try { for (const all of [true, false, true, false]) { fx.stepAll = all; fake += 1; MV.mixer.tick(); fx.clear(); draws = 0; fake += 4000 / 60 + 0.01; MV.mixer.tick(); out.push([shx.hash(), draws]); } }
  finally { performance.now = real; delete gl.drawArrays; fx.stepAll = false; }
  return [out[0][0] === out[1][0] && out[1][0] === out[2][0] && out[2][0] === out[3][0], out[1][1] < out[0][1], out.map(x => x[1]).join(' ') && true]; };
window.perfKey = () => window.dispatchEvent(new KeyboardEvent('keydown', {key: 'D', code: 'KeyD', shiftKey: true, bubbles: true}));
"""
PERF_CHECKS = [
    ("performance panel: closed, it adds nothing to a frame (no instrumentation calls, no wrapped GL calls)", FRAMES % ("""(eval(%s), eval(%s), sessionStorage.setItem('pf.fxm', JSON.stringify(MV.params.opt('fx.master', true))), (() => {
        const id = shx.solo(0, true); shx.set(id, {scale: 0.45, rx: 20, ry: 30}); MV.mesh.setShape(id, 2); MV.mixer.tick(); window._pc = MV.perf.calls;
        const gl = document.getElementById('out').getContext('webgl2'); return [MV.perf.on, Object.prototype.hasOwnProperty.call(gl, 'drawArrays')]; })())""" % (json.dumps(SHAPE_HELPERS), json.dumps(PERF_HELPERS))) + ".then(a => a.concat(MV.perf.calls - _pc))",
     [False, False, 0]),
    ("  ...Shift-D opens and closes it; the palette has it; a click on the load meter opens it", """(() => { const a = []; perfKey(); a.push(MV.perf.on, !document.getElementById('perfpanel').hidden); perfKey(); a.push(MV.perf.on, document.getElementById('perfpanel').hidden);
        MV.palette.open(); const inp = document.getElementById('palInput'); inp.value = 'performance panel'; inp.dispatchEvent(new Event('input'));
        a.push(MV.palette.labels()[0]); inp.dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter', bubbles: true})); a.push(MV.perf.on, MV.palette.isOpen);
        MV.perf.toggle(false); document.getElementById('load').click(); a.push(MV.perf.on); return a; })()""",
     [True, True, False, True, "Performance panel (frame times, per-object cost, hints)", True, False, True]),
    ("  ...open: the frame rate from the display's frames, a row for the sphere with its triangles, per-stage times", """new Promise(r => { const t0 = performance.now(); (function f() {
        const S = MV.perf.snapshot(); if ((S.frame.rafFrames >= 3 && S.stages.length) || performance.now() - t0 > 8000) { MV.perf.render(); const o = S.objs.find(x => x.id === oid(0));
          const txt = document.getElementById('perfpanel').textContent;
          r([S.frame.fps > 0, !!o && o.kind.includes('sphere (9.2k tris)'), !!o && o.tris >= 9216 && o.draws >= 2, o && o.deep, S.stages.some(x => x.k === 'fx.composite'),
            txt.includes('fps shown') && txt.includes('9.2k tris'), MV.perf.calls > _pc]); } else requestAnimationFrame(f); })(); })""",
     [True, True, True, True, True, True, True]),
    ("  ...Copy report: plain text with the browser, GPU, output, frames, objects, memory and hints", """(document.getElementById('perfCopy').click(), (() => { const t = MV.perf.lastReport;
        return ['Browser: ', 'GPU: ', 'Output: 1280×720', 'GPU timing: ', 'fps presented', 'p95', 'JS TIME PER FRAME BY STAGE', 'fx: composite', 'OBJECTS', 'sphere (9.2k tris)', 'depth-tested run',
          'VIDEO DECODING', 'MEMORY (estimated GPU)', 'video elements alive', 'LONG FRAMES', 'HINTS'].filter(k => !t.includes(k)); })())""", []),
    ("  ...closed again: the GL calls are unwrapped and frames make no calls", FRAMES % """(MV.perf.toggle(false), window._pc = MV.perf.calls, 0)""" + """.then(() => { MV.mixer.tick(); const gl = document.getElementById('out').getContext('webgl2');
        return [MV.perf.on, Object.prototype.hasOwnProperty.call(gl, 'texImage2D'), MV.perf.calls - _pc]; })""", [False, False, 0]),
    ("catch-up: four due steps on two shapes give the same pixels as running each in full, with fewer draw calls (mix Feedback on)", """(() => { MV.params.setOpt('fx.master', true);
        const ids = [oid(0), oid(1)]; hideAll(); MV.mixer.tick(); ids.forEach((id, i) => { shx.clean(id); MV.clips.show(id); MV.layers.set3d(id, true); shx.set(id, {scale: 0.35, x: (i - 0.5) * 1.6, rx: 20, ry: 30}); });
        MV.mesh.setShape(ids[0], 2); MV.mesh.setShape(ids[1], 5); MV.mixer.tick(); MV.mixer.tick(); return perfSteps(); })()""", [True, True, True]),
    ("  ...and with the mix Feedback off", "(MV.params.setOpt('fx.master', false), MV.mesh.setShape(oid(1), 7), MV.mixer.tick(), perfSteps())", [True, True, True]),
    ("  ...an effect on a layer: every step composited, as before (same pixels, same draw calls)", """(() => { MV.params.setOpt('fx.master', true); const fx1 = MV.effects.add(oid(0), 'colour'); MV.mixer.tick();
        const r = perfSteps(); MV.effects.remove(oid(0), fx1.uid); return [r[0], r[1]]; })()""", [True, False]),
    ("  ...back to flat for what follows", """(() => { for (const id of MV.clips.objectIds()) shx.clean(id); MV.params.setOpt('fx.master', JSON.parse(sessionStorage.getItem('pf.fxm') || 'true'));
        MV.mixer.tick(); return MV.mixer.fx.error(); })()""", 0),
]

# Without a song file: the page is reloaded (so no song is loaded) and everything runs
# on the silent clock. RELOAD[0] is set once the browser is connected.
RELOAD = [None]
NOSONG_CHECKS = [
    ("keep no clips between reloads for these checks (STORE_CHECKS switches it on)", "(MV.params.setOpt('files.keep', false), true)", True),
    ("reload without a song", lambda: RELOAD[0](), True),
    ("no song: a 5-minute silent timeline", "[MV.audio.hasSong, MV.audio.duration, MV.audio.time, MV.audio.playing]", [False, 300, 0, False]),
    ("  ...Play advances time", WAIT % "(window._n1 || (window._n1 = (MV.mixer.togglePlay(), 1)), MV.audio.playing && MV.audio.time > 0.3)", True),
    ("  ...time display and seek bar", FRAMES % "(MV.audio.seek(65), MV.mixer.tick(), [/^1:0[5-7] \\/ 5:00$/.test(document.getElementById('time').textContent), Math.abs(document.getElementById('seek').value - 65 / 300) < 0.01])", [True, True]),
    ("  ...the seek bar moves it", "(() => { const s = document.getElementById('seek'); s.value = 0.5; s.dispatchEvent(new Event('change')); return Math.round(MV.audio.time); })()", 150),
    ("  ...Pause stops it", "(MV.mixer.togglePlay(), window._n2 = MV.audio.time, [MV.audio.playing, MV.audio.time === _n2])", [False, True]),
    ("  ...at 2× it runs twice as fast, J runs it back, K stops it at 1×", "(eval(" + json.dumps(TRANSPORT_HELPERS) + "), " + """MV.audio.seek(100), MV.audio.setSpeed(2), MV.audio.play(),
        tRate(800).then(a => (MV.audio.reverse(), tRate(800).then(b => (tk('k'), tku('k'), [a > 1.5 && a < 2.5 || a, b < -1.5 && b > -2.5 || b, MV.audio.playing, MV.audio.speed, MV.audio.direction])))))""", [True, True, False, 1, 1]),
    ("  ...a loop brace loops the silent clock too, forward and back", "(eval(" + json.dumps(LOOP_HELPERS) + "), " + """MV.arr.setLoop(10, 11, true), window._nw = MV.audio.wraps, MV.audio.seek(10.3), MV.audio.play(),
        lwatch(1500).then(a => (MV.audio.seek(10.5), MV.audio.reverse(), lwatch(1200).then(b => { const r = [a.back, a.lo >= 9.99, a.hi < 11.05, MV.audio.wraps - _nw >= 2, MV.audio.lastWrap.dir, b.lo >= 9.95, b.hi <= 11.01];
          tk('k'); tku('k'); MV.arr.setLoop(null, null, false); return r; }))))""", [True, True, True, True, -1, True, True]),
    ("  ...J runs it back to 0:00 and stops there", WAIT % "(window._nj || (window._nj = (MV.audio.seek(0.3), tk('j'), 1)), !MV.audio.playing && MV.audio.time === 0)", True),
    ("  ...running past the end makes it longer", WAIT % "(window._n3 || (window._n3 = (MV.audio.seek(299.5), MV.audio.play(), 1)), MV.audio.duration === 360 && MV.audio.time > 299.6)", True),
    ("  ...a clip for it", WAIT % "(window._n4 || (window._n4 = (MV.audio.pause(), MV.audio.seek(0), MV.clips.addFiles([vid('red')], {pad: 0}), 1)), !!MV.clips.pads[0] && MV.clips.pads[0].clip === 'red.mp4' && !!obj(0) && obj(0).video.readyState >= 2)", True),
    ("Rec without a song starts the clock", WAIT % "(window._n5 || (window._n5 = (MV.clips.showPad(0), MV.arr.toggleRecord(), 1)), MV.arr.recording && MV.audio.playing && MV.audio.time > 0.5)", True),
    ("  ...moves are written down", "(window._u1 = MV.audio.time, MV.mixer.setValue(oid(0) + '.opacity', 0.4), true)", True),
    ("  ...keeps going", WAIT.replace("8000", "20000") % "Object.values(MV.arr.openBlocks).some(b => b && b.end > _u1 + 1 && b.end - b.start > 0.3)", True),
    ("  ...stops with a block and a lane", "(MV.arr.toggleRecord(), MV.audio.pause(), [MV.arr.data.blocks.some(b => b.obj === oid(0) && b.clip === 'red.mp4' && b.end > b.start), Object.keys(MV.arr.data.lanes).includes(oid(0) + '.opacity')])", [True, True]),
    ("  ...End goes to where the arrangement ends, Home to 0:00", "(eval(" + json.dumps(TRANSPORT_HELPERS) + "), tk('End'), window._ne = MV.audio.time, tk('Home'), [MV.arr.end > 1, _ne === MV.arr.end, MV.audio.time])", [True, True, 0]),
    ("  ...undo and a dropped block", "(() => { const n = MV.arr.data.blocks.length; const b = MV.arr.place(oid(0), 20, {clip: 'red.mp4', in: 0, out: 2, mode: 'loop', obj: oid(0)}); const m = MV.arr.data.blocks.length; MV.arr.undo(); return [!!b, m === n + 1, MV.arr.data.blocks.length === n]; })()", [True, True, True]),
    ("  ...the file names no song", "(d => [d.song, MV.arr.fileText().length > 50])(JSON.parse(MV.arr.fileText()))", [None, True]),
    ("export of a part without a song", WAIT.replace("8000", "60000") % """(window._n6 || (window._n6 = (MV.exporter.last = null, MV.arr.setRange(_u1, _u1 + 1), MV.arr.export('video-part'), 1)),
        !MV.exporter.active && !!MV.exporter.last)""", True),
    ("  ...made a video file with silence", "[MV.exporter.last.size > 0, /^video\\/(mp4|webm)$/.test(MV.exporter.last.type), /^mixer_\\d-\\d\\d_to_\\d-\\d\\d\\.(mp4|webm)$/.test(MV.exporter.last.name)]", [True, True, True]),
    ("  ...an MP4 (ftyp, H.264 and AAC) named .mp4", "mp4Of(MV.exporter.last)", [True, "video/mp4", "ftyp", True, True]),
    ("Record output with no song and no sound", WAIT % "(window._n7 || (window._n7 = (MV.recorder.last = null, MV.params.setOpt('rec.audio', 'none'), MV.recorder.start(), window._n8 = performance.now(), 1)), MV.recorder.active && performance.now() - _n8 > 1500)", True),
    ("  ...stops and saves", WAIT % "(window._n9 || (window._n9 = (MV.recorder.stop(), 1)), !MV.recorder.active && !!MV.recorder.last)", True),
    ("  ...a file that is not empty", "[MV.recorder.last.size > 0, /^video\\/(mp4|webm)$/.test(MV.recorder.last.type), /^mixer_live_/.test(MV.recorder.last.name)]", [True, True, True]),
    ("  ...an MP4 named .mp4", "mp4Of(MV.recorder.last)", [True, "video/mp4", "ftyp", True, True]),
    # A stream with no audio track (no Web Audio): the video codec alone, still MP4 (its bytes, when
    # there are any: a headless canvas may send no frames, and a video-only recorder then writes
    # nothing, as record.js says); and a codec
    # string the browser claims but refuses at construction falls through to the next MP4 type.
    ("a picture-only recorder is MP4 without an audio codec; a refused codec string falls through to the next MP4 type", """(async () => {
        const pic = document.getElementById('out').captureStream(30); const v = MV.exporter.makeRecorder(new MediaStream(pic.getVideoTracks()), {});
        const chunks = []; v.rec.ondataavailable = (e) => e.data.size && chunks.push(e.data); const done = new Promise(r => v.rec.onstop = r);
        v.rec.start(200); const t = pic.getVideoTracks()[0]; for (let i = 0; i < 20; i++) { MV.mixer.tick(); t.requestFrame && t.requestFrame(); await new Promise(r => setTimeout(r, 30)); }
        v.rec.stop(); await done; pic.getTracks().forEach(x => x.stop());
        const head = String.fromCharCode(...new Uint8Array(await MV.exporter.finish(chunks, v).slice(4, 8).arrayBuffer()));
        const MR = window.MediaRecorder; const asked = [];
        window.MediaRecorder = class extends MR { constructor(s, o) { asked.push(o.mimeType); if (/avc1\\.640028/.test(o.mimeType)) throw new DOMException('no', 'NotSupportedError'); super(s, o); } };
        window.MediaRecorder.isTypeSupported = (x) => MR.isTypeSupported(x);
        let f; try { f = MV.exporter.makeRecorder(MV.audio.stream(), {}); } finally { window.MediaRecorder = MR; }
        return [/mp4a|opus/.test(v.mime), v.ext, MV.exporter.finish(chunks, v).type, head === 'ftyp' || head === '', asked[0], f.mime, f.ext]; })()""",
     [False, ".mp4", "video/mp4", True, "video/mp4;codecs=avc1.640028,mp4a.40.2", "video/mp4;codecs=avc1.4d002a,mp4a.40.2", ".mp4"]),
    ("  ...the arrangement is saved without a song", WAIT % "(JSON.parse(localStorage.getItem('mv.arr.(no song)') || '{}').blocks || []).length > 0", True),
    ("reload without a song again", lambda: RELOAD[0](), True),
    ("  ...the arrangement came back", "[MV.audio.hasSong, MV.arr.data.blocks.some(b => b.clip === 'red.mp4'), Object.keys(MV.arr.data.lanes).some(k => /\\.opacity$/.test(k))]", [False, True, True]),
    ("a song with no arrangement of its own takes it over", WAIT % "(window._na || (window._na = (MV.mixer.takeFiles([new File([song()], 'other.wav', {type: 'audio/wav'})]), 1)), MV.audio.hasSong && MV.audio.duration > 7)", True),
    ("  ...kept, saved under the song, and the no-song one starts empty", WAIT % "MV.arr.data.blocks.some(b => b.clip === 'red.mp4') && (localStorage.getItem('mv.arr.other.wav') || '').includes('red.mp4') && localStorage.getItem('mv.arr.(no song)') === null", True),
    ("  ...a song with its own arrangement keeps that one", "(window._nl = JSON.stringify(MV.arr.data), MV.mixer.takeFiles([song()]), [JSON.stringify(MV.arr.data) !== _nl, (localStorage.getItem('mv.arr.other.wav') || '').includes('red.mp4')])", [True, True]),
    ("the LFOs and macros came back after the reload", "[MV.mod.config.lfos[7].targets.map(t => t.v).join(), MV.mod.config.macros[15].name]", ["lfo7.phase", "Keep"]),
    ("groups come back after a reload: one with a turn, the 3D switch and an effect", FRAMES % """(() => { const ids = MV.clips.objectIds(); MV.layers.select(ids); window.gr = MV.layers.group();
        MV.mixer.setValue(gr + '.rz', 12); MV.effects.add(gr, 'mirror'); MV.layers.set3d(gr, true); return [!!gr, MV.layers.members(gr).length === ids.length, ids.length > 0]; })()""", [True, True, True]),
    ("  ...reload", lambda: RELOAD[0](), True),
    ("  ...the group, its members, params, 3D switch, chain and inspector are back", """(() => { const g = MV.groups.ids()[0];
        return [MV.groups.ids().length, MV.layers.top().length, MV.mixer.values[g + '.rz'], MV.layers.is3d(g), MV.effects.chain(g).map(x => x.type),
          !!document.querySelector('#groups .group[data-target=' + g + ']'), MV.layers.members(g).length === MV.clips.objectIds().length]; })()""", [1, 1, 12, True, ["mirror"], True, True]),
    ("  ...ungroup", "(MV.layers.ungroup(MV.groups.ids()[0]), [MV.groups.ids().length, MV.layers.top().length === MV.clips.objectIds().length])", [0, True]),
]

# Helpers defined in the page before the clip checks: vid(name) makes a File from the
# test videos, rgb() reads the centre pixel of the picture (rgbAt(x, y) any pixel,
# from the bottom left), pad(i) is pad i's element,
# press(i) presses it with the mouse, btn(label) is a button in the pad card.
HELPERS = """
window.vid = (name) => { const b = atob(window._vids[name]); const a = new Uint8Array(b.length);
  for (let i = 0; i < b.length; i++) a[i] = b.charCodeAt(i); return new File([a], name + '.mp4', { type: 'video/mp4' }); };
window.song = () => { const b = atob(window._vids.song); const a = new Uint8Array(b.length);
  for (let i = 0; i < b.length; i++) a[i] = b.charCodeAt(i); return new File([a], 'song.wav', { type: 'audio/wav' }); };
window.rgbAt = (x, y) => { const c = document.getElementById('out'); const gl = c.getContext('webgl2');
  MV.mixer.fx.draw(); const px = new Uint8Array(4); gl.readPixels(Math.round(x), Math.round(y), 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
  return [px[0], px[1], px[2]].map(v => v > 235 ? 255 : v < 20 ? 0 : v); };
window.rgb = () => rgbAt(640, 360);
window.pad = (i) => document.querySelector('#pads .pad[data-pad="' + i + '"]');
window.press = (i, o) => pad(i).dispatchEvent(new PointerEvent('pointerdown', Object.assign({bubbles: true}, o)));
window.btn = (label) => Array.from(document.querySelectorAll('.padcard button')).find(b => b.textContent === label);
window.oid = (i) => MV.clips.pads[i] ? MV.clips.pads[i].obj : null;
window.obj = (i) => MV.clips.objectAt(i);
window.shownNow = (i) => MV.clips.shownIds().includes(oid(i));
window.P_row = (id) => MV.params.rowParts(id).row;
window.P_fire = (id) => MV.params.target(id).fire();
window.hideAll = () => { for (const id of MV.clips.objectIds()) MV.clips.hide(id); };
window.sev = (type, x, y, o, target) => { const t = target || document.getElementById('out'); o = Object.assign({clientX: x, clientY: y, bubbles: true, cancelable: true}, o);
  const e = type === 'wheel' ? new WheelEvent('wheel', o) : new PointerEvent(type, Object.assign({pointerId: 1, button: 0}, o)); try { t.dispatchEvent(e); } catch (err) {} };
"""


# Plugins (src/plugins.js, docs/PLUGINS.md): the examples in plugins/examples are
# loaded from their text as dropped files would be (window._plug holds them, see
# PLUGIN_HELPERS). Two clips go on pads 9 and 10 for the blend and frame checks.
PLUGIN_DIR = os.path.join(ROOT, "plugins", "examples")
PLUGIN_SRC = {os.path.basename(f)[:-len(".mvplug.json")]: open(os.path.join(PLUGIN_DIR, f), encoding="utf-8").read()
              for f in sorted(os.listdir(PLUGIN_DIR)) if f.endswith(".mvplug.json")}
PLUGIN_HELPERS = "window._plug = " + json.dumps(PLUGIN_SRC) + ";" + r"""
window.plugFile = (name, text) => new File([text || _plug[name]], name + '.mvplug.json', { type: 'application/json' });
window.plugErr = (m) => { try { MV.plugins.load(typeof m === 'string' ? m : JSON.stringify(m)); return 'loaded'; } catch (e) { return e.message; } };
window.okPlug = (o) => Object.assign({ format: 1, id: 'xtest', name: 'X test', version: '1.0.0', kind: 'effect', glsl: 'vec4 effect(vec2 uv) { return texture(uSrc, uv); }' }, o);
window.pxAt = (x, y) => { const c = document.getElementById('out'); const gl = c.getContext('webgl2');
  MV.mixer.fx.draw(); const px = new Uint8Array(4); gl.readPixels(Math.round(x), Math.round(y), 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px); return [px[0], px[1], px[2]]; };
window.fxRun = (chain, passes) => { const fx = MV.mixer.fx; const objs = MV.clips.state().map(s => Object.assign({}, s, { chain: [], show: false }));
  fx.frame({ objects: objs, chain, order: [], beat: 0, bps: 2 }, passes == null ? 1 : passes, 3.3, 1 / 60); return fx.pixels(); };
window.close3 = (a, b, t) => a.every((v, i) => Math.abs(v - b[i]) <= (t || 3));
// What a saved video really is: [named .mp4, blob type, first box ('ftyp' for MP4; WebM starts with EBML 1a45dfa3),
// has an H.264 track (avc1/avc3 sample entry), has an AAC track (mp4a)].
window.mp4Of = (last) => last.blob.arrayBuffer().then(buf => { const b = new Uint8Array(buf); const text = String.fromCharCode(...b.slice(0, 4096));
  return [last.name.endsWith('.mp4'), last.type, String.fromCharCode(...b.slice(4, 8)), /avc[13]/.test(text), /mp4a/.test(text)]; });
"""
HELPERS += PLUGIN_HELPERS

PLUGIN_CHECKS = [
    ("plugins: Wave, Mirror and Tile (and the generators Shape, Gradient, Colour, Dither field) are built-in plugins, loaded through the plugin path", """(() => { const T = MV.effects.TYPES;
        return [MV.plugins.list().filter(p => p.builtin).map(p => p.id + '@' + p.major), ['wave', 'mirror', 'tile'].map(t => T[t].plugin), ['wave', 'mirror', 'tile'].every(t => MV.mixer.fx.hasPlugin(t)),
          MV.plugins.list().filter(p => p.error).length, MV.effects.MENU.slice(0, 6)]; })()""",
     [["dither_field@1", "gradient@1", "mirror@1", "shape@1", "solid@1", "tile@1", "wave@1"], ["wave@1", "mirror@1", "tile@1"], True, 0, ["transform", "feedback", "kaleido", "mirror", "tile", "wave"]]),
    ("  ...the bundle matches plugins/builtin/*.mvplug.json", lambda: subprocess.run([sys.executable, os.path.join(ROOT, "tools", "bundle_plugins.py"), "--check"], capture_output=True).returncode == 0, True),
    ("bad manifests are refused, each with a message saying why", """[
        plugErr('{not json'), plugErr(okPlug({format: 2})), plugErr(okPlug({id: 'Bad-Id'})), plugErr(okPlug({id: 'swirl2'})), plugErr(okPlug({extra: 1})),
        plugErr(okPlug({params: [{id: 'a', min: 0, max: 1, def: 2}]})), plugErr(okPlug({params: [{id: 'a', type: 'choice', choices: ['x']}]})),
        plugErr(okPlug({glsl: 'void main() { }'})), plugErr(okPlug({glsl: 'vec4 other(vec2 uv) { return vec4(1.0); }'})),
        plugErr(okPlug({glsl: '#version 300 es\\nvec4 effect(vec2 uv) { return vec4(1.0); }'})), plugErr(okPlug({id: 'blur'})), plugErr(okPlug({id: 'wave'})),
        plugErr(okPlug({glsl: 'x'.repeat(17000)})), plugErr('{"a": "' + 'x'.repeat(70000) + '"}'), plugErr(okPlug({kind: 'blend'})),
        plugErr(okPlug({feedback: true, kind: 'blend', glsl: 'vec3 blend(vec3 d, vec3 s, float a) { return s; }'})), plugErr(okPlug({params: [{id: 'a', min: 0, max: 1, def: 0, unit: 5}]})),
        MV.plugins.get('xtest')].map(m => m === null ? null : String(m).replace(/:.*$/s, ''))""",
     ["That file is not JSON", "\"format\" must be 1 (this page reads plugin format 1).", "\"id\" must be lowercase letters, digits and _, start with a letter, not end with a digit, at most 32 long.",
      "\"id\" must be lowercase letters, digits and _, start with a letter, not end with a digit, at most 32 long.", "The plugin", "params[0] (a)", "params[0] (a)", "\"glsl\"", "\"glsl\" must define vec4 effect(vec2 uv).",
      "\"glsl\"", "\"blur\" is a built-in effect's name; give your plugin another id.", "\"wave\" is a built-in plugin's id; give yours another.", "\"glsl\" is longer than 16000 characters.",
      "That file is larger than 64 KB", "\"glsl\" must define vec3 blend(vec3 d, vec3 s, float a).", "\"feedback\" is for effects and generators.", "params[0] (a)", None]),
    ("a GLSL error is reported with the line of the plugin's own code, and nothing is loaded", """(() => {
        const m = plugErr(okPlug({glsl: ['vec4 effect(vec2 uv) {', '  vec4 c = texture(uSrc, uv);', '  return c * nope;', '}']}));
        const m2 = plugErr(okPlug({glsl: undefined, passes: [['vec4 effect(vec2 uv) { return texture(uSrc, uv); }'], ['vec4 effect(vec2 uv) {', '  return vec3(1.0);', '}']]}));
        return [m.split('\\n')[0].replace(/ :.*$/, ''), /3 \\| return c \\* nope;/.test(m), /^GLSL error, pass 2, line 2/.test(m2), MV.plugins.get('xtest'), MV.effects.TYPES.xtest || null]; })()""",
     ["GLSL error, line 3: 'nope'", True, True, None, None]),
    ("dropping the example plugin files loads them all", WAIT % """(window._pl1 || (window._pl1 = (MV.mixer.takeFiles(['trails', 'plasma', 'soft_add', 'stripes', 'dot_screen'].map(n => plugFile(n))), 1)),
        MV.plugins.list().filter(p => !p.builtin).length === 5)""", True),
    ("  ...listed in Setup with name, kind, version, author and ×; the note says what came", """(() => { const rows = Array.from(document.querySelectorAll('#plugList .plugitem'));
        const t = rows.find(r => r.dataset.plugin === 'plasma'); return [rows.length, t.querySelector('.dname').textContent, t.querySelector('.hint').textContent, !!t.querySelector('button'),
          !rows.find(r => r.dataset.plugin === 'wave').querySelector('button'), /Plasma 1\\.0\\.0 loaded \\(generator\\)/.test(document.getElementById('plugNote').textContent),
          MV.plugins.list().filter(p => p.error).length, !!document.getElementById('p-plug.soft_add.gain')]; })()""",
     [12, "Plasma", "generator · 1.0.0 · Music Video Engine examples", True, True, True, 0, True]),
    ("an effect plugin draws what its shader says (an inverter: 255 minus the picture)", """(() => {
        MV.plugins.load(JSON.stringify(okPlug({id: 'xinv', name: 'X invert', params: [{id: 'k', min: 0, max: 1, def: 1}],
          glsl: ['vec4 effect(vec2 uv) {', '  vec4 c = texture(uSrc, uv);', '  return vec4(mix(c.rgb, 1.0 - c.rgb, p_k), c.a);', '}']})));
        const base = fxRun([]), inv = fxRun([{key: 't:xinv', type: 'xinv', on: true, p: {k: 1}}]), half = fxRun([{key: 't:xinv', type: 'xinv', on: true, p: {k: 0}}]);
        let bad = 0, bright = 0; for (let i = 0; i < base.length; i += 4 * 97) { if (base[i] > 100) bright++; for (let c = 0; c < 3; c++) { if (Math.abs(inv[i + c] - (255 - base[i + c])) > 2 || Math.abs(half[i + c] - base[i + c]) > 2) bad++; } }
        MV.mixer.fx.forget('t:xinv'); return [bad, bright > 10, MV.mixer.fx.error()]; })()""", [0, True, 0]),
    ("  ...a two-pass effect with the card's pattern runs (Dot screen), no WebGL errors", FRAMES % """(() => { const i = MV.effects.add('mix', 'dot_screen'); MV.mixer.tick();
        const r = [MV.mixer.fx.ran('mix').includes('mix:' + i.uid), !!i.patEl, MV.mixer.fx.error(), MV.mixer.fx.probe() > 0]; MV.effects.remove('mix', i.uid); return r; })()""", [True, True, 0, True]),
    ("a plugin's params are sliders like any effect's: card, MIDI learn, automation, audio bands, palette", """(() => { const i = MV.effects.add('mix', 'trails');
        MV.mixer.select('mix'); MV.mixer.openCard('mix', i.uid); MV.mixer.tick(); const id = 'trails1.decay';
        MV.midi.toggleLearn(id); MV.midi.inject('Test Knobs', [0xb0, 33, 64]); const map = MV.midi.describe(id); MV.midi.unmap(id);
        MV.palette.open(); const box = document.activeElement; box.value = 'trails decay'; box.dispatchEvent(new Event('input')); const pal = MV.palette.labels(); MV.palette.close();
        return [i.uid, !!document.getElementById('p-' + id), MV.params.target(id).type, map, MV.effects.kindOf(id), MV.arr.label(id), MV.effects.TYPES.trails.params.map(p => p.id),
          MV.params.specs['trails1.tint'].fmt(2), MV.params.specs['trails1.zoom'].fmt(1.01), Array.from(document.querySelectorAll('#bassTarget option')).some(o => o.value === 'trails.decay'),
          pal.includes('Mix Trails Decay'), Array.from(document.querySelector('#groups .group[data-target=mix] .addfx select').querySelectorAll('optgroup[label=Plugins] option')).map(o => o.value)]; })()""",
     ["trails1", True, "slider", "Test Knobs: CC 33 (ch 1)", "slider", "Mix Trails Decay", ["decay", "zoom", "tint", "pulse"], "cold", "×1.010", True, True,
      ["trails", "dot_screen", "xinv"]]),
    ("a feedback plugin keeps its picture from step to step (and starts from black when switched on)", """(() => {
        MV.plugins.load(JSON.stringify(okPlug({id: 'xcount', name: 'X count', feedback: true, glsl: 'vec4 effect(vec2 uv) { return vec4(texture(uPrev, uv).rgb + 0.1, 1.0); }'})));
        const e = {key: 't:xcount', type: 'xcount', on: true, p: {}}; const at = () => fxRun([e])[0];
        MV.mixer.fx.frame({objects: [], chain: [Object.assign({}, e, {on: false})], order: []}, 1, 0, 1 / 60);
        const a = at(), b = at(), c = at(); const held = fxRun([e], 0)[0];
        MV.mixer.fx.frame({objects: [], chain: [Object.assign({}, e, {on: false})], order: []}, 1, 0, 1 / 60); const again = at();
        const near = (v, w) => Math.abs(v - w) <= 2; MV.mixer.fx.forget('t:xcount'); MV.plugins.remove('xcount');
        return [near(a, 26), near(b, 51), near(c, 77), held === c, near(again, 26)] ; })()""", [True, True, True, True, True]),
    ("a generator goes on a pad from the pad card's Generator menu and shows as an object", WAIT % """(window._pg || (window._pg = (hideAll(), MV.clips.selectPad(8), (() => {
        const g = document.querySelector('.padcard select.genpick'); g.value = 'plasma'; g.dispatchEvent(new Event('change')); })(), 1)),
        MV.clips.pads[8] && MV.clips.pads[8].clip === 'gen:plasma' && MV.mixer.fx.drawn().includes(MV.clips.pads[8].obj) && MV.mixer.fx.probe() > 0.05)""", True),
    ("  ...its object, settings card, label, swatch thumbnail and length", FRAMES % """(() => { const o = oid(8); const a = pxAt(640, 360); MV.mixer.tick();
        const g = document.querySelector('#groups .group[data-target=' + o + ']'); const card = g && Array.from(g.querySelectorAll('.fxcard')).find(c => c.dataset.uid === 'gen');
        const modes = Array.from(document.querySelectorAll('.padcard [data-mode]')); window._pga = a;
        return [MV.clips.clipOf(o), !!card && card.querySelector('.fxhead b').textContent, MV.clips.genParams(o).map(x => x.split('.').pop()), MV.params.target(o + '.gen.speed').type, /^Object \\d+ Scale$/.test(MV.arr.label(o + '.gen.scale')),
          pad(8).querySelector('.pname').textContent, modes.find(b => b.dataset.mode === 'pingpong').disabled, modes.find(b => b.dataset.mode === 'loop').disabled,
          Math.round(MV.clips.pool.get('gen:plasma').dur), MV.clips.state().find(s => s.id === o).gen.p.palette, MV.mixer.fx.error()]; })()""",
     ["gen:plasma", "Generator: Plasma", ["speed", "scale", "palette", "bass", "beat"], "slider", True, "◇ Plasma", True, False, 16, 0, 0]),
    ("  ...its picture follows its own clock, and its settings change it", FRAMES % """(() => { const o = oid(8), v = obj(8).video; MV.params.setOpt('fx.master', false); MV.params.setOpt('trails1.on', false); MV.mixer.setValue(o + '.gen.beat', 0); const at = (t) => { v.currentTime = t; MV.mixer.tick(); MV.mixer.tick(); return pxAt(400, 300); };
        const a = at(0), b = at(5); MV.mixer.setValue(o + '.gen.palette', 3); const c = at(0);
        return [close3(a, b, 6), c[0] === c[1] && c[1] === c[2], !!v.mvGen, v.duration]; })()""", [False, True, True, 16]),
    ("built-in generators: Shape, Gradient, Colour and Dither field load, first in the Generator menu and the palette", """(() => { MV.palette.open(); const box = document.activeElement; box.value = 'add generator'; box.dispatchEvent(new Event('input'));
        const l = MV.palette.labels().filter(x => /^Add generator: /.test(x)).map(x => x.replace(/ to pad \\d+$/, '')).sort(); MV.palette.close();
        return [MV.plugins.generators().map(p => p.id), Array.from(document.querySelectorAll('.padcard select.genpick option')).map(o => o.value), l,
          ['shape', 'gradient', 'solid', 'dither_field'].map(id => MV.plugins.get(id).builtin && !MV.plugins.get(id).error && !!MV.clips.pool.get('gen:' + id))]; })()""",
     [["shape", "gradient", "solid", "dither_field", "plasma"], ["", "shape", "gradient", "solid", "dither_field", "plasma"],
      ["Add generator: Colour", "Add generator: Dither field", "Add generator: Gradient", "Add generator: Plasma", "Add generator: Shape"], [True, True, True, True]]),
    ("  ...each draws what it should: a filled circle lit in the middle and see-through outside, an outline see-through in the middle, thicker lights more", """(() => {
        window.gp = (id, over, w, h) => { const pl = MV.plugins.get(id); const p = {}; for (const s of pl.params) p[s.id] = s.def; Object.assign(p, over || {}); w = w || 320; h = h || 180;
          const px = MV.mixer.fx.genPicture(id, p, 1, w, h); const at = (x, y) => Array.from(px.slice((y * w + x) * 4, (y * w + x) * 4 + 4));
          let lit = 0; for (let i = 3; i < px.length; i += 4) if (px[i] > 127) lit++; return { at, lit, px }; };
        const fill = gp('shape'), ring = gp('shape', {thick: 6}), ring2 = gp('shape', {thick: 12}); const near = (a, b) => a.every((v, i) => Math.abs(v - b[i]) <= 3);
        const shapes = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(s => gp('shape', {shape: s}).lit);
        const tiles = gp('shape', {nx: 4, ny: 2, size: 0.5});
        const bg = gp('shape', {bg: 1, bg_col_v: 1, bg_col_s: 0});
        return [near(fill.at(160, 90), [255, 79, 163, 255]), fill.at(4, 4)[3], Math.abs(fill.lit - Math.PI * 45 * 45) < 150, ring.at(160, 90)[3], ring.at(160, 90 - 43)[3] > 200,
          ring.lit < fill.lit / 2 && ring2.lit > ring.lit * 1.6, shapes.every(n => n > 100), new Set(shapes).size === 11, tiles.at(40, 45)[3], tiles.at(80, 45)[3], near(bg.at(4, 4), [255, 255, 255, 255]), MV.mixer.fx.error()]; })()""",
     [True, 0, True, 0, True, True, True, True, 255, 0, True, 0]),
    ("  ...a gradient's ends are its colours (set by their sliders), three stops pass through the middle one, Colour is solid, bands dither", """(() => { const near = (a, b) => a.every((v, i) => Math.abs(v - b[i]) <= 4);
        const g = gp('gradient', {c1_h: 0, c1_s: 1, c1_v: 1, c2_h: 2 / 3, c2_s: 1, c2_v: 1}); const g3 = gp('gradient', {stops: 1, c3_h: 1 / 3, c3_s: 1, c3_v: 1});
        const v = gp('gradient', {angle: 90}); const s = gp('solid', {col_h: 1 / 3, col_s: 0.5, col_v: 0.5, opacity: 0.5});
        const hard = gp('gradient', {steps: 4, dither: 0}), dith = gp('gradient', {steps: 4, dither: 1});
        const colsOf = (r) => { const set = new Set(); for (let x = 0; x < 320; x++) set.add(r.at(x, 90).slice(0, 3).join()); return set.size; };
        const rowOf = (r) => { const out = []; for (let x = 0; x < 320; x++) out.push(r.at(x, 90).slice(0, 3).join()); return out.join('|'); };
        return [near(g.at(0, 90), [255, 0, 0, 255]), near(g.at(319, 90), [0, 0, 255, 255]), near(g3.at(160, 90), [43, 26, 255, 255]), near(g3.at(319, 90), [0, 255, 0, 255]),
          near(v.at(160, 179), [255, 79, 163, 255]) && near(v.at(160, 0), [43, 26, 255, 255]), near(s.at(10, 10), [64, 128, 64, 128]) && near(s.at(300, 170), [64, 128, 64, 128]),
          colsOf(hard), colsOf(dith) <= 4 && rowOf(hard) !== rowOf(dith) || [colsOf(dith)]]; })()""",
     [True, True, True, True, True, True, 4, True]),
    ("  ...a dither field lights its pattern between its two colours by the level", """(() => { const L = [255, 79, 163], D = [26, 16, 51];
        const count = (r) => { let l = 0, d = 0, o = 0; for (let i = 0; i < r.px.length; i += 4) { const c = [r.px[i], r.px[i + 1], r.px[i + 2]]; if (c.every((v, k) => Math.abs(v - L[k]) <= 2)) l++; else if (c.every((v, k) => Math.abs(v - D[k]) <= 2)) d++; else o++; } return [l, d, o]; };
        const half = count(gp('dither_field', {source: 0, level: 0.5})), none = count(gp('dither_field', {source: 0, level: 0})), all = count(gp('dither_field', {source: 0, level: 1}));
        const grad = gp('dither_field'); const lefty = count({px: grad.px.slice(0, 320 * 4)});
        return [half[0] > 20000 && half[1] > 20000, half[2], none[0], all[1], grad.at(2, 90).slice(0, 3).join() === D.join() && grad.at(317, 90).slice(0, 3).join() === L.join()]; })()""",
     [True, 0, 0, 0, True]),
    ("adding a generator from an empty pad: ◇ opens a menu of the generators, Shape goes on the pad and shows", WAIT % """(window._ge || (window._ge = (hideAll(), MV.mixer.tick(), (() => {
        const b = pad(11).querySelector('.pgen'); b.click(); const m = document.getElementById('genmenu');
        window._gem = [!!b && !MV.clips.pads[11], !m.hidden, Array.from(m.querySelectorAll('button')).map(x => x.dataset.gen)]; m.querySelector('[data-gen=shape]').click(); window._gem.push(m.hidden);
        pad(12).dispatchEvent(new MouseEvent('contextmenu', {bubbles: true, cancelable: true, clientX: 50, clientY: 50})); window._gem.push(!m.hidden, MV.clips.selectedPad);
        window.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true})); window._gem.push(m.hidden); MV.clips.selectPad(11); })(), 1)),
        MV.clips.pads[11] && MV.clips.pads[11].clip === 'gen:shape' && MV.mixer.fx.drawn().includes(oid(11)))""", True),
    ("  ...(the menu; right-click on an empty pad opens it too)", "window._gem", [True, True, ["shape", "gradient", "solid", "dither_field", "plasma"], True, True, 12, True]),
    ("a colour param is one row with a swatch over three MIDI-learnable sliders, and the shader gets it in RGB", FRAMES % """(() => { const o = oid(11); MV.params.setOpt('dither.on', false); MV.clips.selectObject(o); MV.mixer.select(o); MV.mixer.openCard(o, 'gen'); MV.mixer.tick();
        const ids = MV.clips.genParams(o); const g = document.querySelector('#groups .group[data-target=' + o + ']'); const card = Array.from(g.querySelectorAll('.fxcard')).find(c => c.dataset.uid === 'gen');
        const crow = card.querySelector('.crow'); const pick = crow && crow.querySelector('input[type=color]'); const before = pick && pick.value;
        const id = o + '.gen.col_a_h'; MV.midi.toggleLearn(id); MV.midi.inject('Test Knobs', [0xb0, 34, 64]); const map = MV.midi.describe(id); MV.midi.unmap(id);
        const subs = Array.from(crow.parentElement.querySelectorAll('.csub input[type=range]')).map(r => r.id.replace('p-' + o + '.gen.', ''));
        const learns = Array.from(crow.parentElement.querySelectorAll('.csub .learn')).length;
        pick.value = '#00ff00'; pick.dispatchEvent(new Event('input', {bubbles: true})); MV.mixer.tick(); MV.mixer.tick();
        const v = (k) => Math.round(MV.mixer.values[o + '.gen.col_a_' + k] * 1000) / 1000;
        crow.querySelector('.cmore').click(); const open = getComputedStyle(crow.parentElement.querySelector('.csub')).display !== 'none';
        return [['col_a_h', 'col_a_s', 'col_a_v', 'col_b_h', 'bg_col_v'].every(k => ids.includes(o + '.gen.' + k)), MV.params.target(id).type, before, crow.querySelector('label').textContent,
          map, subs, learns, [v('h'), v('s'), v('v')], close3(pxAt(640, 360), [0, 255, 0], 6) || pxAt(640, 360), pxAt(60, 60).every(x => x < 10), open, MV.arr.label(id).replace(/^Object \\d+ /, ''), MV.mixer.fx.error()]; })()""",
     [True, "slider", "#ff4fa3", "Colour", "Test Knobs: CC 34 (ch 1)", ["col_a_h", "col_a_s", "col_a_v"], 3, [0.333, 1, 1], True, True, True, "Colour hue", 0]),
    ("  ...thickness above 0 is an outline: the middle goes see-through and a thin edge stays lit", FRAMES % """(() => { const o = oid(11);
        const run = () => { MV.mixer.tick(); MV.mixer.tick(); let first = -1, n = 0; for (let y = 360; y < 640; y++) { const lit = pxAt(640, y)[1] > 128; if (lit) { if (first < 0) first = y; n++; } } return [first, n]; };
        const filled = run(); MV.mixer.setValue(o + '.gen.thick', 10); const thin = run(); MV.mixer.setValue(o + '.gen.thick', 30); const thick = run(); MV.mixer.setValue(o + '.gen.thick', 0);
        return [filled[0], filled[1] > 150, thin[0] > 500, thin[1] >= 7 && thin[1] <= 13 || thin, thick[1] >= 26 && thick[1] <= 34 || thick]; })()""",
     [360, True, True, True, True]),
    ("  ...its pattern menu picks the dither its fill uses", FRAMES % """(() => { const o = oid(11); MV.mixer.setValue(o + '.gen.fill', 2); MV.mixer.setValue(o + '.gen.level', 0.5);
        const g = document.querySelector('#groups .group[data-target=' + o + ']'); const card = Array.from(g.querySelectorAll('.fxcard')).find(c => c.dataset.uid === 'gen');
        const sel = card.querySelector('.patrow select'); const col = () => { MV.mixer.tick(); MV.mixer.tick(); const out = []; for (let y = 340; y < 372; y++) out.push(pxAt(641, y)[2] > 128 ? 1 : 0); return out.join(''); };
        const a = col(); const first = sel.value; sel.value = 'linesH'; sel.dispatchEvent(new Event('change')); const b = col();
        const r = [first, MV.params.opt(o + '.gen.pat'), MV.clips.state().find(s => s.id === o).gen.pat, /1/.test(a) && /0/.test(a) || a, a !== b || b, !!card.querySelector('.pathint').textContent, MV.mixer.fx.error()];
        MV.clips.hide(o); return r; })()""",
     ["bayer4", "linesH", "linesH", True, True, True, 0]),
    ("colour params, generators with a pattern, and their limits are checked", """(() => { const gen = (o) => okPlug(Object.assign({kind: 'generator', glsl: 'vec4 generate(vec2 uv) { return vec4(p_c, 1.0); }'}, o));
        const cols = (n) => Array.from({length: n}, (_, i) => ({id: 'c' + 'abcdefghijklmnop'[i], type: 'color'}));
        const errs = [plugErr(gen({params: [{id: 'c', type: 'color', def: '#12'}]})), plugErr(gen({params: [{id: 'c', type: 'color', min: 0}]})), plugErr(gen({params: cols(14)})),
          plugErr(gen({params: [{id: 'c', type: 'color'}, {id: 'c_h', min: 0, max: 1, def: 0}]})), plugErr(okPlug({kind: 'blend', pattern: true, glsl: 'vec3 blend(vec3 d, vec3 s, float a) { return s; }'}))].map(m => String(m).replace(/:.*$/s, ''));
        const ok = plugErr(gen({params: [{id: 'c', label: 'Tint', type: 'color', def: '#ff0000'}, {id: 'k', min: 0, max: 1, def: 1}], main: ['c'], pattern: true})); const pl = MV.plugins.get('xtest');
        const px = MV.mixer.fx.genPicture('xtest', {c_h: 2 / 3, c_s: 1, c_v: 1}, 1, 8, 8); const r = [ok, pl.params.map(s => s.id + ':' + s.label), pl.main, pl.colors.map(c => c.id + c.def), pl.pattern, Array.from(px.slice(0, 4))];
        MV.plugins.remove('xtest'); return errs.concat([r]); })()""",
     ["params[0] (c)", "params[0] (c)", "\"params\" make 42 sliders; at most 40 (a colour counts as three).", "Two params have the id \"c_h\".", "\"pattern\" is for effects and generators (a frame always has its object's pattern).",
      ["loaded", ["c_h:Tint hue", "c_s:Tint saturation", "c_v:Tint brightness", "k:k"], ["c_h", "c_s", "c_v"], ["c#ff0000"], True, [0, 0, 255, 255]]]),
    ("a blend plugin is in every blend menu under Plugins, and draws its formula (backdrop + layer × gain)", WAIT % """(window._pb || (window._pb = (MV.clips.hide(oid(8)), MV.params.setOpt('trails1.on', false), MV.mixer.takeFiles([vid('cdst')], {pad: 9}), MV.mixer.takeFiles([vid('csrc')], {pad: 10}), 1)),
        !!obj(9) && !!obj(10) && (shownNow(9) || MV.clips.show(oid(9)), shownNow(10) || (MV.clips.show(oid(10)), MV.layers.toFront(oid(10))), MV.mixer.tick(), obj(10).video.readyState >= 2 && obj(9).video.readyState >= 2 && MV.mixer.fx.drawn().join() === [oid(9), oid(10)].join()))""", True),
    ("  ...the pixels match", FRAMES % """(() => { const o = oid(10), d0 = oid(9); MV.params.setOpt('fx.master', false); MV.params.setOpt('dither.on', false);
        MV.clips.selectObject(o); MV.mixer.tick(); const sel = document.getElementById('blend-' + o);
        const opts = Array.from(sel.querySelectorAll('optgroup[label=Plugins] option')).map(x => x.value + ':' + x.textContent);
        const s = pxAt(640, 360); MV.clips.hide(o); MV.mixer.tick(); MV.mixer.tick(); const d = pxAt(640, 360); MV.clips.show(o);
        sel.value = 'plugin:soft_add'; sel.dispatchEvent(new Event('change')); MV.mixer.tick(); MV.mixer.tick(); const got = pxAt(640, 360);
        const want = d.map((v, i) => Math.min(255, Math.round(v + s[i] * 0.5)));
        MV.mixer.setValue('plug.soft_add.gain', 1); MV.mixer.tick(); const got1 = pxAt(640, 360); const want1 = d.map((v, i) => Math.min(255, v + s[i]));
        return [opts, MV.params.opt(o + '.blend'), close3(got, want, 4) || [got, want], close3(got1, want1, 4) || [got1, want1],
          Array.from(document.querySelector('#layers select.lblend').querySelectorAll('optgroup[label=Plugins] option')).length]; })()""",
     [["plugin:soft_add:Soft add"], "plugin:soft_add", True, True, 1]),
    ("a frame plugin is a style in the Frame card and draws its stripes in the border", FRAMES % """(() => { const o = oid(10);
        MV.mixer.setValue(o + '.scale', 0.5); MV.mixer.setValue(o + '.frame.on', 1); MV.mixer.setValue(o + '.frame.width', 6); MV.mixer.setValue(o + '.frame.style', 0); MV.mixer.tick(); MV.mixer.tick();
        const row = () => { const out = []; for (let x = 340; x < 940; x += 6) out.push(pxAt(x, 546).join()); return out; };
        const solid = new Set(row()); const g = document.querySelector('#groups .group[data-target=' + o + ']');
        const fs = Array.from(g.querySelectorAll('select')).find(s => Array.from(s.options).some(x => x.value === 'stripes'));
        fs.value = 'stripes'; fs.dispatchEvent(new Event('change')); MV.mixer.tick(); MV.mixer.tick(); const st = new Set(row());
        return [solid.size, st.size >= 2, MV.params.opt(o + '.frame.plugin'), MV.clips.state().find(s => s.id === o).frame.pp, MV.mixer.fx.error()]; })()""",
     [1, True, "stripes", {"count": 12, "march": 0}, 0]),
    ("a removed plugin leaves a placeholder card that keeps its settings and waiting lanes", """(() => { MV.mixer.setValue('trails1.decay', 0.95);
        MV.arr.load({blocks: [], lanes: {'trails1.decay': [[0, 0.9], [10, 0.95]]}});
        MV.plugins.remove('trails'); MV.mixer.tick(); const i = MV.effects.find('mix', 'trails1');
        const saved = MV.params.opt('fx.chain.mix').find(e => e.uid === 'trails1');
        return [!!i && i.missing, i && i.card.classList.contains('missing'), !!MV.params.specs['trails1.decay'], saved.plugin, saved.held.decay, MV.effects.live('trails1.decay'),
          !!MV.arr.data.lanes['trails1.decay'], MV.effects.kindOf('trails1.decay'), MV.effects.MENU.includes('trails'), /trails@1/.test(document.getElementById('plugList').textContent)]; })()""",
     [True, True, False, "trails@1", 0.95, False, True, "slider", False, True]),
    ("  ...and loading the plugin again brings the effect back with them", FRAMES % """(() => { MV.mixer.takeFiles([plugFile('trails')]); return 1; })()""", 1),
    ("  ...", WAIT % """(() => { const i = MV.effects.find('mix', 'trails1'); return !!i && !i.missing && MV.mixer.values['trails1.decay'] === 0.95 && MV.effects.live('trails1.decay') && !!document.getElementById('p-trails1.decay') && !!MV.arr.data.lanes['trails1.decay']; })()""", True),
    ("hot reload: the same id loaded again replaces it live and keeps the settings", FRAMES % """(() => { MV.arr.load({blocks: [], lanes: {}}); const m = JSON.parse(_plug.trails); m.version = '1.1.0'; m.name = 'Trails II';
        m.params.push({id: 'glow', label: 'Glow', min: 0, max: 1, def: 0.25, unit: '{pct}'}); MV.plugins.load(JSON.stringify(m)); MV.mixer.tick();
        const i = MV.effects.find('mix', 'trails1'); return [MV.plugins.get('trails').version, i.name, i.card.querySelector('.fxhead b').textContent, MV.mixer.values['trails1.decay'], MV.mixer.values['trails1.glow'],
          !!document.getElementById('p-trails1.glow'), MV.plugins.list().filter(p => p.id === 'trails').length, MV.mixer.fx.error()]; })()""",
     ["1.1.0", "Trails II", "Trails II", 0.95, 0.25, True, 1, 0]),
    ("  ...a version with a GLSL error is refused and the loaded one stays", """(() => { const m = JSON.parse(_plug.trails); m.glsl = ['vec4 effect(vec2 uv) { return oops; }'];
        return [/^GLSL error, line 1/.test(plugErr(m)), MV.plugins.get('trails').version, MV.mixer.values['trails1.decay']]; })()""", [True, "1.1.0", 0.95]),
    ("the palette has Reload plugins and Add generator; Reload keeps every setting", """(() => { MV.palette.open(); const box = document.activeElement; box.value = 'plugin'; box.dispatchEvent(new Event('input'));
        const l = MV.palette.labels(); box.value = 'generator'; box.dispatchEvent(new Event('input')); const g = MV.palette.labels(); MV.palette.close();
        const errs = MV.mixer.reloadPlugins(); return [l.includes('Reload plugins'), g.some(x => /^Add generator: Plasma to pad/.test(x)), errs, MV.mixer.values['trails1.decay'], MV.params.opt(oid(10) + '.frame.plugin')]; })()""",
     [True, True, [], 0.95, "stripes"]),
    ("an arrangement file lists the plugins it uses", "JSON.parse(MV.arr.fileText()).plugins.map(p => p.ref + ' ' + p.kind + ' ' + p.version)",
     ["plasma@1 generator 1.0.0", "soft_add@1 blend 1.0.0", "stripes@1 frame 1.0.0", "trails@1 effect 1.1.0"]),
    ("plugins and what uses them come back after a reload", lambda: RELOAD[0](), True),
    ("  ...the plugins, the effect and its settings, the generator pad, the blend and the frame style", WAIT % """(() => { const o = oid(10);
        const r = [MV.plugins.list().filter(p => !p.builtin).length === 6, MV.plugins.get('trails').version === '1.1.0', MV.mixer.values['trails1.decay'] === 0.95,
          !MV.effects.find('mix', 'trails1').missing, MV.clips.pads[8].clip === 'gen:plasma', MV.clips.pool.has('gen:plasma'), MV.params.opt(o + '.blend') === 'plugin:soft_add',
          MV.params.opt(o + '.frame.plugin') === 'stripes', MV.mixer.values[oid(8) + '.gen.palette'] === 3, MV.mixer.values['plug.soft_add.gain'] === 1]; window._prr = r; return r.every(x => x); })()""", True),
    ("  ...(which part)", "window._prr", [True] * 10),
    ("  ...the Shape pad keeps its generator, colour, fill and dither pattern", WAIT % """(() => { const o = oid(11); const v = (k) => MV.mixer.values[o + '.gen.' + k];
        return MV.clips.pads[11].clip === 'gen:shape' && Math.abs(v('col_a_h') - 1 / 3) < 1e-3 && v('col_a_s') === 1 && v('fill') === 2 && MV.params.opt(o + '.gen.pat') === 'linesH'
          && (() => { const g = document.querySelector('#groups .group[data-target=' + o + ']'); const c = g && Array.from(g.querySelectorAll('.fxcard')).find(c => c.dataset.uid === 'gen'); return !!c && c.querySelector('.patrow select').value === 'linesH' && c.querySelector('.crow input[type=color]').value === '#00ff00'; })(); })()""", True),
    ("  ...the generator plays after the reload", WAIT % """(window._pr || (window._pr = (hideAll(), MV.clips.showPad(8), 1)), MV.mixer.fx.drawn().includes(oid(8)) && MV.mixer.fx.probe() > 0.05)""", True),
    ("a plugin missing at load: its effect waits as a placeholder with its settings, and comes back when it is loaded", "(MV.clips.hide(oid(8)), MV.plugins.remove('trails'))", True),
    ("  ...reload", lambda: RELOAD[0](), True),
    ("  ...placeholder after the reload", """(() => { const i = MV.effects.find('mix', 'trails1'); return [!!i && i.missing, i && i.held.decay, !!MV.params.specs['trails1.decay'],
        MV.params.opt('fx.chain.mix').find(e => e.uid === 'trails1').held.decay, /trails@1/.test(document.getElementById('plugList').textContent)]; })()""", [True, 0.95, False, 0.95, True]),
    ("  ...loaded again", WAIT % """(window._pm || (window._pm = (MV.mixer.takeFiles([plugFile('trails')]), 1)), (() => { const i = MV.effects.find('mix', 'trails1'); return !!i && !i.missing && MV.mixer.values['trails1.decay'] === 0.95; })())""", True),
    ("  ...tidy", FRAMES % """(() => { for (const id of ['trails1', 'dot_screen1']) MV.effects.remove('mix', id); for (const i of [11, 10, 9, 8]) MV.clips.clearPad(i);
        for (const p of MV.plugins.list()) MV.plugins.remove(p.id); MV.params.setOpt('fx.master', true); MV.mixer.tick();
        return [MV.plugins.list().map(p => p.id), MV.effects.chain('mix').map(x => x.uid), JSON.parse(localStorage.getItem('mv.plugins.v1')), MV.mixer.fx.error()]; })()""",
     [["dither_field", "gradient", "mirror", "shape", "solid", "tile", "wave"], ["feedback1", "dither1"], [], 0]),
]


# Random layouts (src/randomize.js): red and blue on their pads (or the first empty
# ones), four generators on the next empty pads; the tidy-up clears what it added. rndRun(seed) lays one out and runs frames until it has settled
# (fitted again once every object drew); rndState(ids) is what a layout sets.
RAND_HELPERS = """
window.rndOpts = (o) => { const P = MV.params; const d = { n: 6, style: 'any', pp: false, d3: false, frames: false, blends: false, rot: false };
  for (const k in d) P.applyOpt('layout.' + k, o && k in o ? o[k] : d[k]); };
window.rndRun = (seed) => new Promise(r => { MV.randomize.randomize(seed); let n = 0, k = 0; const id = setInterval(() => { try { MV.mixer.tick();
  if (MV.randomize.settled) k++; if (k > 3 || ++n > 300) { clearInterval(id); r(MV.randomize.settled); } } catch (e) { clearInterval(id); r('THREW ' + e); } }, 20); });
window.rndState = (ids) => { const P = MV.params; ids = ids || MV.clips.objectIds(); return JSON.stringify({ shown: MV.clips.shownIds().filter(id => ids.includes(id)).sort(),
  base: Object.keys(P.base).filter(k => ids.includes(k.split('.')[0]) && /[.](x|y|z|rx|ry|rz|scale|frame[.]on|frame[.]style)$/.test(k)).sort().map(k => [k, P.base[k]]),
  opts: ids.map(id => [id, P.opt(id + '.blend', 0), MV.layers.is3d(id)]),
  pads: MV.clips.pads.map((p, i) => { const q = MV.clips.padInfo(i); return q && ids.includes(q.obj) ? [q.obj, q.in, q.out, q.mode] : null; }) }); };
window.rndPicked = () => MV.randomize.last.picks.map(p => p.obj);
// Every picked object's screen box inside the picture and inside its tile (px, 1.5 px slack).
window.rndInside = () => { const r = document.getElementById('out').getBoundingClientRect(); const bad = [];
  for (const p of MV.randomize.last.picks) { const b = MV.scene.box([p.obj]); if (!b) { bad.push(p.obj + ' no box'); continue; }
    const t = [p.tile[0] * r.width, p.tile[1] * r.height, p.tile[2] * r.width, p.tile[3] * r.height], e = 1.5;
    if (b[0] < -0.5 || b[1] < -0.5 || b[2] > r.width + 0.5 || b[3] > r.height + 0.5) bad.push(p.obj + ' off the picture ' + b.map(Math.round));
    else if (b[0] < t[0] - e || b[1] < t[1] - e || b[2] > t[2] + e || b[3] > t[3] + e) bad.push(p.obj + ' out of its tile ' + b.map(Math.round) + ' / ' + t.map(Math.round)); }
  return bad.length ? bad : true; };
"""
RAND_CHECKS = [
    ("Random layout: the 🎲, its seed and ▾ are in the Clips pane's head; in the palette", """(eval(%s), MV.audio.pause(), MV.arr.armed && MV.arr.toggleRecord(), MV.format.set('16:9', 720),
        (() => { window._rndN0 = MV.randomize.items().length; const empty = () => MV.clips.pads.map((p, i) => p ? -1 : i).filter(i => i >= 0);
        window._rndAdded = []; for (const c of ['red', 'blue']) { const was = MV.clips.pads.findIndex(p => p && p.clip === c + '.mp4');
          if (was >= 0) MV.clips.addFiles([vid(c)], { pad: was }); // its file again: earlier reloads may have left the name without it
          else { const i = empty()[0] != null ? empty()[0] : MV.clips.pads.length; MV.clips.addFiles([vid(c)], { pad: i }); _rndAdded.push(i); } }
        window._rndN0 = MV.randomize.items().length - _rndAdded.length; // what the tidy-up leaves: the pads given their file again stay
        const g = MV.plugins.generators()[0].id; for (let k = 0; k < 4; k++) { const i = empty()[0] != null ? empty()[0] : MV.clips.pads.length; MV.clips.addGenerator(g, i); _rndAdded.push(i); }
        rndOpts(); MV.tempo.setBpm(120);
        const h = document.querySelector('#clips .panehead'); return [!!h.querySelector('#layoutRandom'), !!h.querySelector('.rndseed'), !!h.querySelector('.rndmore'), !!h.querySelector('.learn[data-learn="layout.random"]'),
          MV.randomize.items().length >= _rndN0, MV.mixer.actionLabel('layout.random').length > 0, MV.mixer.actionLabel('layout.undo').length > 0]; })())""" % json.dumps(RAND_HELPERS),
     [True, True, True, True, True, True, True]),
    ("  ...the clips' lengths are known", WAIT % "MV.randomize.items().every(x => x.dur > 0)", True),
    ("  ...videos and generators to use", "(it => (it.length >= 5 && it.some(x => x.gen) && it.some(x => !x.gen)) || JSON.stringify([it, MV.clips.pads.map(p => p && p.clip)]))(MV.randomize.items())", True),
    ("  ...1 to N clips, never more than N or the render cap; all of 1..N happen", """(() => { const out = {};
        const have = MV.randomize.items().length;
        for (const n of [1, 2, 3, 6, 40]) { rndOpts({ n }); const seen = new Set(); let ok = true;
          for (let s = 1; s <= 80; s++) { const k = MV.randomize.planFor(s).picks.length; seen.add(k); if (k < 1 || k > Math.min(n, 12, have)) ok = false; }
          out[n] = [ok, seen.size === Math.min(n, 12, have) || seen.size]; } rndOpts(); return out; })()""", {"1": [True, True], "2": [True, True], "3": [True, True], "6": [True, True], "40": [True, True]}),
    ("  ...laid out: exactly the picked pads show, the rest hide; the seed is shown", """rndRun(4242).then(ok => [ok, JSON.stringify(MV.clips.shownIds().sort()) === JSON.stringify(rndPicked().sort()),
        document.querySelector('.rndseed').textContent])""", [True, True, "#4242"]),
    ("  ...the same seed makes the same layout again; another seed another", """(async () => { await rndRun(4242); const ids = rndPicked(); const a = rndState(ids);
        await rndRun(777); const other = JSON.stringify(MV.randomize.last.picks) !== JSON.stringify(MV.randomize.planFor(4242).picks); await rndRun(4242); return [rndState(ids) === a, other]; })()""", [True, True]),
    ("  ...the seed can be typed in", """(async () => { document.querySelector('.rndseed').click(); const f = document.querySelector('.rndfield'); f.value = '#31337';
        f.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' })); for (let i = 0; i < 20; i++) MV.mixer.tick(); return [MV.randomize.last.seed, document.querySelector('.rndseed').textContent, f.hidden]; })()""",
     [31337, "#31337", True]),
    ("  ...every style keeps every tile on the picture and in its tile, 16:9 and 9:16, tilted too", """(async () => { const bad = [];
        for (const f of ['16:9', '9:16']) { MV.format.set(f, 720); for (const style of MV.randomize.STYLES) for (const s of [11, 12]) {
          rndOpts({ style, rot: s === 12, d3: style === 'd3' }); const ok = await rndRun(s); const r = rndInside(); if (ok !== true || r !== true) bad.push([f, style, s, ok, r]); } }
        MV.format.set('16:9', 720); rndOpts(); return bad.length ? bad : true; })()""", True),
    ("  ...frames on: the fit allows for them", """(async () => { rndOpts({ frames: true, style: 'grid' }); const bad = [];
        for (const s of [21, 22, 23]) { await rndRun(s); const r = rndInside(); if (r !== true) bad.push(r); }
        const any = MV.randomize.last.picks.some(p => p.frame); rndOpts(); return [bad.length ? bad : true, any]; })()""", [True, True]),
    ("  ...regions lie inside the clips and are whole half beats at the tempo (120: quarter seconds), at least 0.25 s", """(() => { const bad = [];
        const dur = Object.fromEntries(MV.randomize.items().map(x => [x.pad, x.dur]));
        for (let s = 1; s <= 40; s++) for (const p of MV.randomize.planFor(s).picks) { const g = p.region; if (!g) { bad.push(['none', p.pad]); continue; }
          const out = g.out == null ? dur[p.pad] : g.out, L = out - g.in, b = L / 0.25;
          if (g.in < 0 || out > dur[p.pad] + 1e-6 || L < 0.25 || Math.abs(b - Math.round(b)) > 0.002) bad.push([s, p.pad, g.in, g.out, dur[p.pad]]); }
        MV.tempo.setBpm(90); const p90 = MV.randomize.planFor(5).picks.filter(p => p.region && p.region.out != null).map(p => ((p.region.out - p.region.in) / (60 / 90)));
        MV.tempo.setBpm(120); return [bad.length ? bad.slice(0, 5) : true, p90.every(b => Math.abs(b - Math.round(b * 2) / 2) < 0.003) || p90]; })()""", [True, True]),
    ("  ...the pads get their regions, looping", """rndRun(4242).then(() => MV.randomize.last.picks.every(p => { const q = MV.clips.padInfo(p.pad);
        return q.mode === p.mode && p.mode === 'loop' && (!p.region || (q.in === p.region.in && q.out === p.region.out)); }))""", True),
    ("  ...ping-pong only when allowed, never on a generator", """(async () => { const gen = new Set(MV.randomize.items().filter(x => x.gen).map(x => x.pad)); let off = 0, on = 0, onGen = 0;
        for (let s = 1; s <= 40; s++) for (const p of MV.randomize.planFor(s).picks) if (p.mode === 'pingpong') off++;
        rndOpts({ pp: true }); for (let s = 1; s <= 40; s++) for (const p of MV.randomize.planFor(s).picks) if (p.mode === 'pingpong') { on++; if (gen.has(p.pad)) onGen++; }
        let s = 1; while (s < 400 && !MV.randomize.planFor(s).picks.some(p => p.mode === 'pingpong')) s++; await rndRun(s);
        const pads = MV.randomize.last.picks.map(p => MV.clips.padInfo(p.pad)); rndOpts();
        return [off, on > 0, onGen, pads.some(q => q.mode === 'pingpong'), pads.filter(q => q.gen).every(q => q.mode !== 'pingpong')]; })()""", [0, True, 0, True, True]),
    ("  ...3D only when allowed: 3D spread turns the layers 3D, the other styles 2D", """(async () => { let d3 = 0;
        for (let s = 1; s <= 60; s++) { const pl = MV.randomize.planFor(s); if (pl.style === 'd3' || pl.picks.some(p => p.d3)) d3++; }
        rndOpts({ style: 'd3' }); const forced = MV.randomize.planFor(3).style; rndOpts({ d3: true, style: 'd3' }); await rndRun(3);
        const all3 = rndPicked().every(id => MV.layers.is3d(id)); rndOpts(); await rndRun(3); const all2 = rndPicked().every(id => !MV.layers.is3d(id));
        return [d3, forced !== 'd3', all3, all2]; })()""", [0, True, True, True]),
    ("  ...Undo layout puts back everything, two layouts deep", """(async () => { MV.clips.selectPad(0); rndOpts({ frames: true, blends: true, rot: true, pp: true });
        const s0 = rndState(); const d0 = MV.randomize.undoDepth; await rndRun(91); const s1 = rndState(); await rndRun(92); const changed = rndState() !== s1;
        MV.randomize.undo(); const back1 = rndState() === s1; document.querySelector('.rndmore').click(); document.getElementById('layoutUndo').click();
        for (let i = 0; i < 6; i++) MV.mixer.tick(); const back0 = rndState() === s0; document.querySelector('.rndmore').click(); rndOpts();
        return [changed, back1, back0, MV.randomize.undoDepth === Math.min(d0 + 2, 10) - 2]; })()""", [True, True, True, True]),
    ("  ...its moves go through P.set and P.setOpt, as an armed arrangement records them", """(async () => { const P = MV.params; const was = P.onSet, wasO = P.onOpt; const ids = new Set();
        P.onSet = (id, v) => { ids.add(id); if (was) was(id, v); }; P.onOpt = (k, v) => { ids.add(k); if (wasO) wasO(k, v); };
        for (const id of MV.clips.objectIds()) P.applyOpt(id + '.blend', 0); rndOpts({ blends: true, style: 'stack' }); try { await rndRun(55); } finally { P.onSet = was; P.onOpt = wasO; }
        const picks = MV.randomize.last.picks; rndOpts();
        return [picks.every(p => ids.has(p.obj + '.scale') && ids.has(p.obj + '.x')), picks.filter(p => p.blend).every(p => ids.has(p.obj + '.blend')), ids.has('layout.n')]; })()""",
     [True, True, False]),
    ("  ...a slider a macro owns is left alone", """(async () => { const o = MV.randomize.items()[0].obj, id = o + '.scale'; let s = 1; while (s < 400 && !MV.randomize.planFor(s).picks.some(p => p.obj === o)) s++;
        MV.mod.mapMacro(1, id); MV.mod.step(0); const before = MV.params.base[id]; await rndRun(s);
        const r = [MV.params.base[id] === before, rndPicked().includes(o)]; MV.mod.unmapMacro(1, id); MV.mod.step(0); return r; })()""", [True, True]),
    ("  ...a MIDI note and the palette's action fire it", """(async () => { const a = MV.randomize.last.seed; MV.midi.toggleLearn('layout.random'); MV.midi.inject('Test Pads', [0x99, 110, 100]);
        const learned = MV.midi.describe('layout.random'); MV.midi.inject('Test Pads', [0x99, 110, 100]); for (let i = 0; i < 6; i++) MV.mixer.tick(); const b = MV.randomize.last.seed;
        MV.mixer.fire('layout.random'); for (let i = 0; i < 6; i++) MV.mixer.tick(); const c = MV.randomize.last.seed;
        MV.midi.toggleLearn('layout.random'); return [learned, a !== b, b !== c]; })()""", ["Test Pads: note 110 (ch 10)", True, True]),
    ("  ...tidy", FRAMES % """(() => { while (MV.randomize.undoDepth) MV.randomize.undo(); for (const i of _rndAdded.slice().reverse()) MV.clips.clearPad(i);
        for (const x of MV.randomize.items()) { const id = x.obj; MV.clips.resetTransform(id); MV.layers.set3d(id, false); MV.params.setOpt(id + '.blend', 0); MV.params.set(id + '.frame.on', 0); MV.clips.setRegion(x.pad, 0, null, 'loop'); }
        MV.clips.stopAll(); MV.clips.launchScene(0); return [MV.randomize.items().length === _rndN0, MV.mixer.fx.error()]; })()""", [True, 0]),
]



# Stored clips (src/store.js): the clips and the song are kept in IndexedDB and come
# back after a reload, on the same pads with their settings, the song where it was,
# the arrangement's blocks no longer missing and the object that showed showing.
# The checks before switch it off (NOSONG_CHECKS) so their reloads start without files.
STORE_NAMES = "MV.store.idle().then(() => MV.store.list()).then(l => l.map(x => x.name).filter(n => /^(red|blue|song|gc|off|q)\\./.test(n)).sort())"
STORE_CHECKS = [
    ("stored clips: two clips on pads, a song, a pad setting, a transform, an arrangement block, the song at 3 s, one object showing", WAIT.replace("8000", "30000") % """(window._st || (window._st = (MV.params.setOpt('files.keep', true), MV.store.clear().then(() => {
        MV.mixer.setMode('perform'); MV.clips.addFiles([vid('red')], {pad: 0}); MV.clips.addFiles([vid('blue')], {pad: 1}); MV.mixer.takeFiles([song()]); window._st2 = 1; }), 1)),
        window._st2 && MV.audio.duration > 7 && (window._st3 || (window._st3 = (MV.clips.selectPad(1), btn('Gate').click(), MV.mixer.setValue(oid(0) + '.x', 1.5),
          MV.arr.place(oid(1), 10, {clip: 'blue.mp4', in: 0, out: 2, mode: 'loop', obj: oid(1)}), MV.audio.pause(), MV.audio.seek(3), hideAll(), MV.clips.showPad(0), 1)))
        && MV.params.opt('files.songAt') > 2.5 && MV.params.opt('files.shown', []).join() === oid(0) && (localStorage.getItem('mv.arr.song.wav') || '').includes('blue.mp4'))""", True),
    ("  ...stored, the song as the song", STORE_NAMES, ["blue.mp4", "red.mp4", "song.wav"]),
    ("  ...Setup shows the switch, the use and the files", "[document.getElementById('storeKeep').checked, /^Stored clips: [\\d.]+ (KB|MB) \\(\\d+ files?\\)$/.test(document.getElementById('storeUse').textContent), !!document.querySelector('#storeSetup [data-file=\"song.wav\"]'), MV.session.keeps('files.keep'), MV.session.keeps('files.song')]", [True, True, True, True, False]),
    ("  ...reload", "RELOAD", True),
    ("  ...all back: the song at 3 s, the clips on their pads with their settings, the block not missing, the object showing", WAIT.replace("8000", "20000") % """(window._sr || (window._sr = MV.store.ready.then(r => { window._srr = r; }), 1)) && window._srr !== undefined && (MV.clips.pool.get('red.mp4') || {}).dur > 0""", True),
    ("  ...(which part)", """(() => { const r = window._srr || {}; return [r.clips >= 2, r.song, MV.audio.hasSong && MV.audio.name, Math.abs(MV.audio.time - 3) < 0.3, MV.clips.pads[0].clip, MV.clips.pads[1].clip, MV.clips.pads[1].mode,
        MV.mixer.values[oid(0) + '.x'], MV.arr.data.blocks.some(b => b.clip === 'blue.mp4') && !!MV.clips.pool.get('blue.mp4') && !MV.clips.pool.get('blue.mp4').error, MV.clips.shownIds().join() === oid(0), /^Restored 2 clips and the song\\.$/.test(MV.store.note)]; })()""",
     [True, True, "song.wav", True, "red.mp4", "blue.mp4", "gate", 1.5, True, True, True]),
    ("  ...and the clips are moving, with the song paused (as before the reload, until the transport is used)", WAIT % "!MV.audio.playing && !obj(0).video.paused && obj(0).video.currentTime > 0.05", True),
    ("  ...the restored clip is drawn (the transport is stopped, so it holds its first frame)", WAIT % "obj(0).video.readyState >= 2 && MV.mixer.fx.drawn().includes(oid(0))", True),
    ("replacing a pad's clip replaces the stored copy", "(MV.clips.addFiles([new File([vid('ramp')], 'red.mp4', {type: 'video/mp4'})], {pad: 0}), MV.store.idle().then(() => MV.store.get('red.mp4')).then(f => [f.size === vid('ramp').size, f.name, f.type]))", [True, "red.mp4", "video/mp4"]),
    ("  ...put back", "(MV.clips.addFiles([vid('red')], {pad: 0}), MV.store.idle().then(() => MV.store.get('red.mp4')).then(f => f.size === vid('red').size))", True),
    ("a cleared pad's file leaves the store once nothing uses it", WAIT % """(window._sg || (window._sg = (window._sgp = MV.clips.pads.indexOf(null), MV.clips.addFiles([new File([vid('blue')], 'gc.mp4', {type: 'video/mp4'})], {pad: _sgp}),
        MV.store.idle().then(() => MV.store.has('gc.mp4')).then(h => { window._sgh = h; MV.clips.clearPad(_sgp); MV.store.idle().then(() => MV.store.has('gc.mp4')).then(h2 => { window._sgh2 = h2; }); }), 1)), window._sgh2 === true)""", True),
    ("  ...gone a few seconds later", WAIT % "(window._sgw || (window._sgw = setInterval(() => MV.store.has('gc.mp4').then(h => { window._sgn = h; }), 200)), window._sgn === false)", True),
    ("  ...the others stay", "(clearInterval(_sgw), " + STORE_NAMES + ")", ["blue.mp4", "red.mp4", "song.wav"]),
    ("a store that fails (the browser's storage is full) is said in the clips note; the clip plays", WAIT % """(window._sq || (window._sq = (window._sqp = IDBObjectStore.prototype.put, IDBObjectStore.prototype.put = function () { throw new DOMException('full', 'QuotaExceededError'); },
        window._sqi = MV.clips.pads.indexOf(null), MV.clips.addFiles([new File([vid('blue')], 'q.mp4', {type: 'video/mp4'})], {pad: _sqi}), 1)),
        /storage is full \\(q\\.mp4\\)/.test(MV.store.note) && MV.store.note === document.getElementById('clipsNote').textContent && (MV.clips.pool.get('q.mp4') || {}).dur > 0)""", True),
    ("  ...not stored; tidy", "(IDBObjectStore.prototype.put = _sqp, MV.clips.clearPad(_sqi), " + STORE_NAMES + ")", ["blue.mp4", "red.mp4", "song.wav"]),
    ("the switch off: nothing more is stored", "(document.getElementById('storeKeep').click(), MV.clips.addFiles([new File([vid('blue')], 'off.mp4', {type: 'video/mp4'})], {pad: (window._so = MV.clips.pads.indexOf(null))}), " + STORE_NAMES + ".then(n => [MV.params.opt('files.keep'), n]))", [False, ["blue.mp4", "red.mp4", "song.wav"]]),
    ("  ...reload", "RELOAD", True),
    ("  ...nor restored", "MV.store.ready.then(r => [r, MV.params.opt('files.keep'), document.getElementById('storeKeep').checked, MV.clips.pool.has('red.mp4'), MV.audio.hasSong, MV.clips.pads[0] && MV.clips.pads[0].clip])", [None, False, False, False, False, "red.mp4"]),
    ("  ...Forget clears the store", "(document.getElementById('storeKeep').click(), MV.clips.clearPad(MV.clips.pads.findIndex(p => p && p.clip === 'off.mp4')), document.getElementById('storeForget').click(), MV.store.idle().then(() => MV.store.list()).then(l => [MV.params.opt('files.keep'), l.length, MV.store.usage(), document.getElementById('storeUse').textContent]))", [True, 0, 0, "Stored clips: none"]),
    ("  ...tidy: the song's arrangement back, the two pads (and the block) go", WAIT % "(window._sx || (window._sx = (MV.mixer.takeFiles([song()]), 1)), MV.audio.duration > 7) && (MV.audio.pause(), MV.clips.clearPad(1), MV.clips.clearPad(0), MV.clips.pads.filter(Boolean).length === 0 && MV.arr.data.blocks.length === 0)", True),
]

# New (src/session.js): set up a session and some preferences, check New → Cancel
# leaves everything, then New → Start over: the page reloads blank but keeps the
# MIDI maps, plugins, dither patterns and preferences. Saves still pending when it
# starts over (a slider, an arrangement edit) must not bring the old session back.
# NEW_WAIT[0] (set once the browser is connected) waits for the page New reloaded.
NEW_WAIT = [None]
SESSION_SNAP = """(() => { const P = MV.params; return [MV.clips.pads.filter(Boolean).length, MV.clips.objectIds().length, MV.effects.chain('mix').map(x => x.type).includes('mirror'),
    MV.mixer.values['out.fps'], MV.arr.data.blocks.length, MV.mod.config.macros[1].name, MV.mod.config.lfos[3].targets.length, MV.tempo.bpm, MV.format.aspect, MV.audio.hasSong,
    MV.midi.describe('session.new'), !!MV.plugins.get('trails'), !!MV.dither.get('keep pat'), P.opt('rec.audio'), P.opt('arr.lanesSmall', false), P.opt('ui.sizes.test'), P.opt('link.port') > 0]; })()"""
SESSION_CHECKS = [
    ("New: set up pads, an effect, a slider, the arrangement, modulation, tempo, format, a song, a MIDI map, a plugin, a pattern and preferences", WAIT.replace("8000", "30000") % """(window._ns || (window._ns = (() => {
        MV.clips.pads.forEach((p, i) => { if (p) MV.clips.clearPad(i); }); // whatever earlier checks left on pads: this starts from one pad
        MV.clips.addFiles([vid('red')], {pad: 0}); MV.mixer.takeFiles([plugFile('trails'), song()]);
        const px = []; for (let i = 0; i < 16; i++) { const g = i * 17; px.push(g, g, g, 255); } MV.dither.addPixels('keep pat', 4, 4, px);
        MV.midi.toggleLearn('session.new'); MV.midi.inject('New Knobs', [0x90, 60, 127]); MV.midi.inject('New Knobs', [0x80, 60, 0]);
        MV.params.setOpt('rec.audio', 'none'); MV.params.setOpt('arr.lanesSmall', true); MV.params.setOpt('ui.sizes.test', 123);
        return 1; })()), !!MV.clips.pads[0] && !!oid(0) && !!MV.plugins.get('trails') && MV.audio.hasSong && MV.audio.duration > 7) && (window._ns2 || (window._ns2 = (() => {
        MV.effects.add('mix', 'mirror'); MV.mixer.setValue('out.fps', 30); MV.arr.place(oid(0), 2, {clip: 'red.mp4', in: 0, out: 2, mode: 'loop', obj: oid(0)});
        MV.mod.rename(2, 'Keepme'); MV.mod.addTarget(4, {k: 'each', v: 'o|opacity', depth: -0.3, pol: 'u'}); MV.tempo.setBpm(133); MV.format.set('1:1', null); return 1; })()))""", True),
    ("  ...all of it is there", SESSION_SNAP, [1, 1, True, 30, 1, "Keepme", 1, 133, "1:1", True, "New Knobs: note 60 (ch 1)", True, True, "none", True, 123, True]),
    ("New is in the ⋯ menu (with a learn dot), the palette and a MIDI button; the mapped note asks first", """(() => { MV.palette.open(); const box = document.activeElement; box.value = 'new (start'; box.dispatchEvent(new Event('input'));
        const l = MV.palette.labels(); MV.palette.close(); const item = document.getElementById('newSet');
        MV.midi.inject('New Knobs', [0x90, 60, 127]); MV.midi.inject('New Knobs', [0x80, 60, 0]); const asked = MV.session.open; MV.session.press('cancel');
        return [l.includes('New (start over)'), !!item && !!item.closest('#moreMenu'), !!document.querySelector('#moreMenu [data-learn="session.new"]'), MV.params.target('session.new').type, asked, MV.session.open]; })()""",
     [True, True, True, "button", True, False]),
    ("  ...the menu item opens the dialog: its text and three buttons", """(() => { document.getElementById('newSet').click(); const d = document.getElementById('newDlg');
        const r = [MV.session.open, /^Start over\\? This clears the pads, scene, arrangement, effects, modulation and song\\. Save the arrangement first\\?$/.test(d.querySelector('h2').textContent + ' ' + d.querySelector('p').textContent),
          Array.from(d.querySelectorAll('.dlgbtns button')).map(b => b.textContent), document.activeElement.textContent];
        return r; })()""", [True, True, ["Save first…", "Start over", "Cancel"], "Cancel"]),
    ("  ...Space in it does not play, Esc closes it", """(() => { const b = document.activeElement; b.dispatchEvent(new KeyboardEvent('keydown', {key: ' ', code: 'Space', bubbles: true}));
        const playing = MV.audio.playing; b.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true})); return [playing, MV.session.open, !!document.getElementById('newDlg')]; })()""", [False, False, False]),
    ("  ...⌥⌘N opens it, Cancel keeps everything", """(() => { window.dispatchEvent(new KeyboardEvent('keydown', {key: 'ñ', code: 'KeyN', metaKey: true, altKey: true, bubbles: true}));
        const asked = MV.session.open; MV.session.press('cancel'); return [asked, MV.session.open]; })()""", [True, False]),
    ("  ...still all there after Cancel", SESSION_SNAP, [1, 1, True, 30, 1, "Keepme", 1, 133, "1:1", True, "New Knobs: note 60 (ch 1)", True, True, "none", True, 123, True]),
    ("  ...Save first… that is not saved (cancelled) clears nothing", """new Promise(r => { const real = window.showSaveFilePicker; window.showSaveFilePicker = () => Promise.reject(new DOMException('no', 'AbortError'));
        MV.session.ask(); MV.session.press('save'); setTimeout(() => { const open = MV.session.open; const note = document.querySelector('#newDlg .hint[aria-live]').textContent; MV.session.press('cancel');
          if (real) window.showSaveFilePicker = real; else delete window.showSaveFilePicker; r([open, note, MV.clips.pads.filter(Boolean).length, MV.arr.data.blocks.length]); }, 300); })""",
     [True, "Not saved, nothing cleared.", 1, 1]),
    ("Start over, with a slider and an arrangement edit still waiting to be saved (the test holds back the page's own reload and loads it itself, after the pending saves had time to fire)", """(() => { MV.mixer.setValue('out.fps', 20); MV.arr.place(oid(0), 6, {clip: 'red.mp4', in: 0, out: 2, mode: 'loop', obj: oid(0)});
        MV.session.reloadPage = () => { window._reloadAsked = 1; }; MV.session.ask(); MV.session.press('go'); return [!!window._reloadAsked, MV.session.open]; })()""", [True, False]),
    ("  ...the page reloads", lambda: NEW_WAIT[0](), True),
    ("  ...a blank session: no pads or objects, default effects and sliders, empty arrangement, default modulation, tempo and format, no song",
     """(() => { const P = MV.params; return [MV.clips.pads.filter(Boolean).length, MV.clips.objectIds().length, MV.effects.chain('mix').map(x => x.uid), MV.mixer.values['out.fps'],
        MV.arr.data.blocks.length, Object.keys(MV.arr.data.lanes).length, MV.mod.config.macros[1].name !== 'Keepme', MV.mod.config.lfos[3].targets.length, MV.tempo.bpm, MV.format.aspect, MV.audio.hasSong,
        P.opt('pads', []).filter(Boolean).length, MV.clips.selectedPad, Object.keys(localStorage).filter(k => /^mv\\.arr\\./.test(k) && (JSON.parse(localStorage.getItem(k)).blocks || []).length).length]; })()""",
     [0, 0, ["feedback1", "dither1"], 60, 0, 0, True, 0, 120, "16:9", False, 0, 0, 0]),
    ("  ...the stored clips and song are gone", "MV.store.ready.then(() => MV.store.list()).then(l => l.map(x => x.name))", []),
    ("  ...kept: the MIDI map, the plugin, the pattern, Record output's sound, small lanes, pane sizes, the Live link's port", """(() => { const P = MV.params;
        return [MV.midi.describe('session.new'), !!MV.plugins.get('trails'), !!MV.dither.get('keep pat'), P.opt('rec.audio'), P.opt('arr.lanesSmall', false), P.opt('ui.sizes.test'), P.opt('link.port') > 0]; })()""",
     ["New Knobs: note 60 (ch 1)", True, True, "none", True, 123, True]),
    ("  ...nothing old was written back after the reload", """new Promise(r => setTimeout(() => { const m = JSON.parse(localStorage.getItem('mv.mixer.v1'));
        r([m.values['out.fps'] == null || m.values['out.fps'] === 60, (m.opts.pads || []).filter(Boolean).length, m.opts['tempo.bpm'] == null || m.opts['tempo.bpm'] === 120, MV.mixer.values['out.fps'], MV.arr.data.blocks.length]); }, 1200))""",
     [True, 0, True, 60, 0]),
    ("  ...every opt key is sorted: kept ones are preferences", """(() => { const S = MV.session; return [['ui.mode', 'ui.sizes.perform', 'link.code', 'rec.audio', 'an.onsets', 'onset.bass.on', 'push2.mirror', 'arr.punch'].every(S.keeps),
        ['pads', 'ui.pad', 'ui.padPage', 'o3.blend', 'g1.3d', 'fx.chain.mix', 'feedback2.on', 'dither.pat', 'mod', 'tempo.bpm', 'launch.q', 'out.aspect', 'bassTarget', 'onset.bass.fire', 'arr.hidden', 'some.new.key'].some(S.keeps)]; })()""",
     [True, False]),
    ("  ...tidy", """(() => { MV.midi.toggleLearn('session.new'); MV.plugins.remove('trails'); MV.dither.remove('keep pat'); MV.params.setOpt('rec.audio', 'song'); MV.params.setOpt('arr.lanesSmall', false); MV.params.dropOpt('ui.sizes.test');
        return [MV.midi.describe('session.new'), !!MV.plugins.get('trails'), !!MV.dither.get('keep pat')]; })()""", ["", False, False]),
]

# The media helper (tools/serve.py, src/helper.js): the page from http://127.0.0.1:<port>/,
# clips used from a media folder by URL instead of copied. It starts on the file://
# page, which finds the helper and hands its settings over (POST with CORS for a
# file:// page), then runs on the helper's page: the pad's clip found again by name,
# a dropped file in the folder referenced (nothing stored), one in no folder copied
# with a note, the song referenced, all back after a reload from their /media URLs,
# seeking (byte ranges), and Setup's Media folders box. HELPER_STEP[0] (set once the
# browser is connected) starts the helper, opens its page and stops it again.
PAGE = ["file://" + ROOT + "/index.html"]  # the page the checks load (reload() too)
HELPER_STEP = [None]
HELPER_JS = [""]  # set by the start step: injected after every load, as the helpers are
HELPER_CHECKS = [
    ("media helper: start tools/serve.py with a media folder", lambda: HELPER_STEP[0]("start"), True),
    ("  ...the file:// page finds it running: Setup offers to move there, a banner shows", WAIT % """(window._ha || (window._ha = (MV.helper.setHome('http://127.0.0.1:' + _hport + '/'), MV.helper.init({box: document.getElementById('helperSetup')}), 1)),
        !!document.getElementById('helperMove') && !!document.getElementById('helperBanner'))""", True),
    ("  ...red.mp4 on pad 0, then Open in the media helper: the settings go by POST, a token comes back", WAIT % """(window._hb || (window._hb = (MV.params.setOpt('files.keep', true), MV.clips.pads.forEach((p, i) => { if (p) MV.clips.clearPad(i); }),
        MV.clips.addFiles([vid('red')], {pad: 0}), localStorage.setItem('mv.test.handoff', 'yes'), MV.helper.navigate = (u) => { window._nav = u; },
        setTimeout(() => MV.helper.moveToHelper().catch(e => { window._nav = 'ERR ' + e.message; }), 400), 1)), !!window._nav)""", True),
    ("  ...(the address it opens)", "/^http:\\/\\/127\\.0\\.0\\.1:\\d+\\/#handoff=[\\w-]+$/.test(window._nav) || window._nav", True),
    ("  ...the helper's page opens with them", lambda: HELPER_STEP[0]("open"), True),
    ("  ...settings moved, the token gone from the address; a secure context with WebUSB and Web MIDI", "[MV.helper.on, MV.helper.moved > 0, location.hash, localStorage.getItem('mv.test.handoff'), location.protocol, isSecureContext, !!navigator.usb, typeof navigator.requestMIDIAccess]",
     [True, True, "", "yes", "http:", True, True, "function"]),
    ("  ...the pad's clip is found again by name (the copy cannot move) and comes back", WAIT.replace("8000", "20000") % """(window._hr || (window._hr = MV.store.ready.then(r => { window._hrr = r; }), 1)) && window._hrr !== undefined && (MV.clips.pool.get('red.mp4') || {}).dur > 0""", True),
    ("  ...(by reference, from its /media URL)", "[MV.clips.pads[0] && MV.clips.pads[0].clip, MV.clips.pool.get('red.mp4').url.startsWith('/media/'), !!MV.helper.refOf('red.mp4'), (window._hrr || {}).clips >= 1]", ["red.mp4", True, True, True]),
    ("a dropped file that is in a media folder is referenced", WAIT % """(window._hd || (window._hd = (MV.store.idle().then(() => MV.store.list()).then(l => { window._hd0 = l.map(x => x.name).sort().join();
        MV.clips.addFiles([new File([vid('blue')], 'ref.mp4', {type: 'video/mp4', lastModified: _hm['ref.mp4']})], {pad: MV.clips.pads.indexOf(null)}); }), 1)), !!MV.helper.refOf('ref.mp4'))""", True),
    ("  ...not copied: nothing new stored; the reference is saved", "MV.store.idle().then(() => MV.store.list()).then(l => [l.map(x => x.name).sort().join() === window._hd0, MV.helper.refOf('ref.mp4').url.startsWith('/media/'), MV.params.opt('files.refs')['ref.mp4'].size === vid('blue').size])", [True, True, True]),
    ("a file in no media folder: the clips note says so, and it is copied", WAIT % """(window._hn || (window._hn = (MV.clips.addFiles([new File([vid('csrc')], 'loose.mp4', {type: 'video/mp4'})], {pad: MV.clips.pads.indexOf(null)}), 1)),
        /^loose\\.mp4 isn't in a media folder — add its folder in Setup → Media folders, or it's kept as a copy\\.$/.test(MV.store.note))""", True),
    ("  ...stored, no reference", "MV.store.idle().then(() => MV.store.has('loose.mp4')).then(h => [h, MV.helper.refOf('loose.mp4')])", [True, None]),
    ("a song in a media folder is referenced", WAIT % """(window._hs || (window._hs = (MV.mixer.takeFiles([new File([song()], 'song.wav', {type: 'audio/wav', lastModified: _hm['song.wav']})]), 1)), !!MV.helper.refOf('song.wav') && MV.audio.duration > 7)""", True),
    ("  ...not copied", "MV.store.idle().then(() => MV.store.has('song.wav')).then(h => [h, MV.params.opt('files.song')])", [False, "song.wav"]),
    ("  ...reload", "RELOAD", True),
    ("  ...all back", WAIT.replace("8000", "20000") % """(window._hx || (window._hx = MV.store.ready.then(r => { window._hxr = r; }), 1)) && window._hxr !== undefined
        && (MV.clips.pool.get('ref.mp4') || {}).dur > 0 && (MV.clips.pool.get('loose.mp4') || {}).dur > 0 && MV.audio.duration > 7""", True),
    ("  ...the referenced clips and the song from /media URLs, the other from its copy", """(() => { const u = (n) => MV.clips.pool.get(n).url; return [MV.clips.pads.some(p => p && p.clip === 'ref.mp4'), u('ref.mp4').startsWith('/media/'), u('red.mp4').startsWith('/media/'),
        u('loose.mp4').startsWith('blob:'), MV.audio.name, /^http:\\/\\/127\\.0\\.0\\.1:\\d+\\/media\\/\\w+\\/song\\.wav$/.test(MV.audio.el.src), (window._hxr || {}).song]; })()""",
     [True, True, True, True, "song.wav", True, True]),
    ("  ...the referenced clip is drawn, its player on the /media URL", WAIT % """(() => { const i = MV.clips.pads.findIndex(p => p && p.clip === 'ref.mp4'); if (!window._hq) { window._hq = 1; hideAll(); MV.clips.showPad(i); }
        const o = obj(i); return !!o && !!o.video && o.video.readyState >= 2 && o.video.src.includes('/media/') && MV.mixer.fx.drawn().includes(oid(i)); })()""", True),
    ("seeking a /media video (byte ranges): seeked fires at the new time", """new Promise(r => { const v = document.createElement('video'); v.muted = true; v.preload = 'auto';
        v.addEventListener('loadedmetadata', () => { v.currentTime = 1.2; }); v.addEventListener('seeked', () => r([true, Math.abs(v.currentTime - 1.2) < 0.1]));
        v.addEventListener('error', () => r('error')); setTimeout(() => r('timeout'), 8000); v.src = MV.clips.pool.get('ref.mp4').url; })""", [True, True]),
    ("  ...and the song (audio.js) seeks", WAIT % "(window._hk || (window._hk = (MV.audio.seek(5), 1)), Math.abs(MV.audio.el.currentTime - 5) < 0.1 && !MV.audio.el.seeking)", True),
    ("Setup's Media folders: the folder is listed; click it: its folders and files", WAIT % """(() => { const b = document.querySelector('#helperRoots [data-root] .linkish'); if (b && !window._hu) { window._hu = 1; b.click(); }
        return !!document.querySelector('#helperFiles [data-dir="sub"]') && !!document.querySelector('#helperFiles [data-url$="/red.mp4"]') && !!document.querySelector('#helperFiles [data-url$="/song.wav"]'); })()""", True),
    ("  ...open sub and double-click green.mp4: it goes on the selected empty pad, by reference", WAIT % """(() => { if (!window._hg) { window._hg = 1; document.querySelector('#helperFiles [data-dir="sub"]').click(); }
        const row = document.querySelector('#helperFiles [data-url$="/green.mp4"]'); if (!row) return false;
        if (!window._hg2) { window._hg2 = 1; window._hgk = MV.clips.pads.indexOf(null); MV.clips.selectPad(_hgk); row.dispatchEvent(new MouseEvent('dblclick', {bubbles: true})); }
        const p = MV.clips.pads[_hgk]; return !!p && p.clip === 'green.mp4' && !!MV.helper.refOf('green.mp4') && MV.clips.pool.get('green.mp4').url.startsWith('/media/'); })()""", True),
    ("  ...drag drop.mp4 onto an empty pad: it lands there, by reference", WAIT % """(() => { if (!window._hp) { window._hp = 1; window._hpk = MV.clips.pads.indexOf(null); const row = document.querySelector('#helperFiles [data-url$="/drop.mp4"]');
          const dt = new DataTransfer(); row.dispatchEvent(new DragEvent('dragstart', {dataTransfer: dt, bubbles: true}));
          document.querySelector('.pad[data-pad="' + _hpk + '"]').dispatchEvent(new DragEvent('drop', {dataTransfer: dt, bubbles: true, cancelable: true})); }
        const p = MV.clips.pads[_hpk]; return !!p && p.clip === 'drop.mp4' && !!MV.helper.refOf('drop.mp4') && MV.clips.pool.get('drop.mp4').url.startsWith('/media/'); })()""", True),
    ("  ...Add folder… takes a path", WAIT % """(() => { if (!window._hf) { window._hf = 1; document.getElementById('helperAddPath').value = _hmore; document.getElementById('helperAdd').click(); }
        return MV.helper.roots().length === 2 && document.querySelectorAll('#helperRoots [data-root]').length === 2; })()""", True),
    ("  ...one that is not a folder is refused", WAIT % """(() => { if (!window._hf2) { window._hf2 = 1; document.getElementById('helperAddPath').value = _hmore + '/nope'; document.getElementById('helperAdd').click(); }
        const n = document.getElementById('helperNote'); return !!n && /^not a folder: /.test(n.textContent) && MV.helper.roots().length === 2; })()""", True),
    ("  ...× removes one", WAIT % """(() => { if (!window._hf3) { window._hf3 = 1; const r = MV.helper.roots().find(x => x.path.endsWith('/more')); document.querySelector('#helperRoots [data-root="' + r.id + '"] .mv').click(); }
        return MV.helper.roots().length === 1 && document.querySelectorAll('#helperRoots [data-root]').length === 1; })()""", True),
    ("the references are the session's: New clears them; Export / Import settings are in Setup", "[MV.session.keeps('files.refs'), !!document.getElementById('settingsExport'), !!document.getElementById('settingsImport')]", [False, True, True]),
    ("  ...tidy: the pads cleared, the helper stopped, back on the file:// page", lambda: HELPER_STEP[0]("stop"), True),
]

def make_videos(tmp):
    """Two tiny solid-colour clips, base64, or None without ffmpeg."""
    if not shutil.which("ffmpeg"):
        return None
    out = {}
    # A 4 s clip whose brightness rises with time, for ping-pong (long GOP, as a camera makes).
    path = os.path.join(tmp, "ramp.mp4")
    subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=c=black:s=64x36:r=30:d=4,format=yuv420p,geq=lum='60*T':cb=128:cr=128",
                    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-color_range", "pc", "-g", "60", path], check=True)
    out["ramp"] = base64.b64encode(open(path, "rb").read()).decode()
    for name, colour in (("red", "0xff0000"), ("blue", "0x0000ff"), ("cdst", "0xcc6633"), ("csrc", "0x4d99e6")):
        path = os.path.join(tmp, name + ".mp4")
        subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-f", "lavfi", "-i", f"color=c={colour}:s=64x36:r=30:d=2",
                        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-color_range", "pc", "-g", "5", path], check=True)
        out[name] = base64.b64encode(open(path, "rb").read()).decode()
    # A green screen (160x90) with a red box in the middle and a pale green box on the left.
    path = os.path.join(tmp, "gscreen.mp4")
    subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=c=0x00ff00:s=160x90:r=30:d=2",
                    "-vf", "drawbox=x=60:y=25:w=40:h=40:color=0xff0000:t=fill,drawbox=x=8:y=25:w=30:h=40:color=0x99cc80:t=fill",
                    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-color_range", "pc", "-g", "5", path], check=True)
    out["gscreen"] = base64.b64encode(open(path, "rb").read()).decode()
    path = os.path.join(tmp, "song.wav")
    subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=110:duration=40", "-ar", "8000", "-ac", "1", path], check=True)
    out["song"] = base64.b64encode(open(path, "rb").read()).decode()
    return out

prof = tempfile.mkdtemp(prefix="cdp-prof-")
proc = subprocess.Popen([B, "--headless=new", "--no-sandbox", "--use-angle=swiftshader", "--enable-unsafe-swiftshader",
                         "--autoplay-policy=no-user-gesture-required", "--mute-audio",
                         "--disable-background-timer-throttling", "--disable-renderer-backgrounding",
                         "--disable-backgrounding-occluded-windows",
                         f"--remote-debugging-port={PORT}", f"--user-data-dir={prof}", "--window-size=1300,800", "about:blank"],
                        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
failed = 0
try:
    page = None
    for _ in range(60):
        try:
            tabs = json.load(urllib.request.urlopen(f"http://127.0.0.1:{PORT}/json"))
            page = [t for t in tabs if t["type"] == "page"][0]
            break
        except Exception:
            time.sleep(0.5)
    if not page:
        sys.exit("browser did not start")
    path = page["webSocketDebuggerUrl"].split(str(PORT), 1)[1]
    s = socket.create_connection(("127.0.0.1", PORT))
    key = base64.b64encode(os.urandom(16)).decode()
    s.send(f"GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{PORT}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n".encode())
    buf = b""
    while b"\r\n\r\n" not in buf:
        buf += s.recv(4096)
    buf = [buf.split(b"\r\n\r\n", 1)[1]]

    def recv_exact(n):
        while len(buf[0]) < n:
            buf[0] += s.recv(65536)
        out, buf[0] = buf[0][:n], buf[0][n:]
        return out

    def send(obj):
        data = json.dumps(obj).encode()
        hdr = bytearray([0x81])
        mask = os.urandom(4)
        n = len(data)
        if n < 126: hdr.append(0x80 | n)
        elif n < 65536: hdr += bytes([0x80 | 126]) + n.to_bytes(2, "big")
        else: hdr += bytes([0x80 | 127]) + n.to_bytes(8, "big")
        s.send(bytes(hdr) + mask + bytes(b ^ mask[i % 4] for i, b in enumerate(data)))

    def recv():
        msg = b""
        while True:
            h = recv_exact(2)
            n = h[1] & 0x7F
            if n == 126: n = int.from_bytes(recv_exact(2), "big")
            elif n == 127: n = int.from_bytes(recv_exact(8), "big")
            msg += recv_exact(n)
            if h[0] & 0x80: return json.loads(msg)

    mid = [0]
    logs = []
    def call(method, params=None):
        mid[0] += 1
        send({"id": mid[0], "method": method, "params": params or {}})
        while True:
            r = recv()
            if r.get("method") == "Runtime.consoleAPICalled" and r["params"]["type"] in ("error", "warning"):
                logs.append(" ".join(str(a.get("value", a.get("description", ""))) for a in r["params"]["args"]))
            if r.get("method") == "Runtime.exceptionThrown":
                logs.append("EXCEPTION " + json.dumps(r["params"]["exceptionDetails"])[:600])
            if r.get("id") == mid[0]: return r

    call("Runtime.enable"); call("Page.enable")
    call("Page.addScriptToEvaluateOnNewDocument", {"source": "try { if (!localStorage.getItem('mv.mixer.v1')) localStorage.setItem('mv.mixer.v1', JSON.stringify({opts: {'link.port': %d, 'scene.snap': false, 'ui.idleDots': true}})); } catch (e) {}" % LINK_PORT})
    call("Emulation.setFocusEmulationEnabled", {"enabled": True})
    call("Page.navigate", {"url": PAGE[0]})
    time.sleep(4)
    vids = make_videos(prof)
    if vids:
        call("Runtime.evaluate", {"expression": "window._vids = " + json.dumps(vids) + ";" + HELPERS + "window._ppHelpers = " + json.dumps(PP_HELPERS) + ";" + "window._blendHelpers = " + json.dumps(BLEND_HELPERS) + ";"})
    else:
        print("skip  clip checks (no ffmpeg)")
    STORE = "Object.keys(localStorage).sort().join() + ' ' + localStorage.getItem('mv.arr.(no song)') + ' ' + JSON.stringify(((JSON.parse(localStorage.getItem('mv.mixer.v1') || '{}').opts || {}).pads || []).map(p => p && p.clip))"
    def value(js):
        return call("Runtime.evaluate", {"expression": js, "returnByValue": True}).get("result", {}).get("result", {}).get("value")
    def reload():
        """Load the page afresh and wait until the new one has started (not the old one still there).
        Headless Chrome now and then hands a reloaded file:// page an empty localStorage of
        its own (the next load sees the real one again), so a load whose storage does not
        match the page before it is tried again."""
        time.sleep(1)  # saves still pending (a pad given a file just now) are written first
        before = value(STORE)
        for attempt in range(6):
            value("window._old = 1")
            call("Page.navigate", {"url": PAGE[0]})
            ready = False
            for _ in range(60):
                time.sleep(0.5)
                if value("!window._old && document.readyState === 'complete' && !!(window.MV && MV.mixer && MV.arr)") is True:
                    ready = True
                    break
            time.sleep(1)
            after = value(STORE)
            if ready and after == before: break
        call("Runtime.evaluate", {"expression": "window._vids = " + json.dumps(vids) + ";" + HELPERS + HELPER_JS[0]})
        return ready and (after == before or "localStorage differs: " + str(before)[:200] + " -> " + str(after)[:200])
    RELOAD[0] = reload
    def new_wait():
        """New asked for a reload (held back by the test): give the old page's pending saves
        time to fire (they must write nothing), then load the page as reload() does. As there,
        a load that sees an empty localStorage of its own is tried again."""
        time.sleep(1.5)
        for attempt in range(6):
            value("window._old = 1")
            call("Page.navigate", {"url": PAGE[0]})
            ready = False
            for _ in range(60):
                time.sleep(0.5)
                if value("!window._old && document.readyState === 'complete' && !!(window.MV && MV.mixer && MV.arr)") is True:
                    ready = True
                    break
            time.sleep(1)
            if ready and value("!!localStorage.getItem('mv.plugins.v1')") is True: break
        call("Runtime.evaluate", {"expression": "window._vids = " + json.dumps(vids) + ";" + HELPERS})
        return ready
    NEW_WAIT[0] = new_wait
    helper = {}
    def goto(url):
        """Load another page (another origin: its own localStorage) and wait until it has started."""
        value("window._old = 1")
        call("Page.navigate", {"url": url})
        ready = False
        for _ in range(60):
            time.sleep(0.5)
            if value("!window._old && document.readyState === 'complete' && !!(window.MV && MV.mixer && MV.arr)") is True:
                ready = True
                break
        time.sleep(1)
        call("Runtime.evaluate", {"expression": "window._vids = " + json.dumps(vids) + ";" + HELPERS + HELPER_JS[0]})
        return ready
    def helper_step(what):
        if what == "start":
            d = tempfile.mkdtemp(prefix="helper-", dir=prof)
            media = os.path.join(d, "media")
            os.makedirs(os.path.join(media, "sub"))
            os.makedirs(os.path.join(d, "more"))
            files = {"red.mp4": "red", "ref.mp4": "blue", "sub/green.mp4": "gscreen", "sub/drop.mp4": "cdst", "song.wav": "song"}
            for rel, key in files.items():
                with open(os.path.join(media, rel), "wb") as f: f.write(base64.b64decode(vids[key]))
            port = free_port()
            helper["proc"] = subprocess.Popen([sys.executable, os.path.join(ROOT, "tools", "serve.py"), "--port", str(port), "--no-open",
                                               "--config", os.path.join(d, "cfg", "helper.json"), "--root", media] + (["--verbose"] if os.environ.get("HELPER_LOG") else []),
                                              stdout=subprocess.DEVNULL, stderr=open(os.environ["HELPER_LOG"], "w") if os.environ.get("HELPER_LOG") else subprocess.DEVNULL)  # HELPER_LOG=file: the helper's requests
            helper["port"] = port
            for _ in range(100):
                try:
                    with socket.create_connection(("127.0.0.1", port), timeout=0.2): break
                except OSError: time.sleep(0.05)
            mt = {rel: int(os.stat(os.path.join(media, rel)).st_mtime * 1000) for rel in files}
            HELPER_JS[0] = "window._hm = %s; window._hport = %d; window._hmore = %s;" % (json.dumps(mt), port, json.dumps(os.path.realpath(os.path.join(d, "more"))))
            call("Runtime.evaluate", {"expression": HELPER_JS[0]})
            return True
        if what == "open":
            nav = value("window._nav")
            PAGE[0] = "http://127.0.0.1:%d/index.html" % helper["port"]
            return goto(nav) if nav and nav.startswith("http://") else "no address: " + str(nav)
        if what == "stop":
            value("(MV.clips.pads.forEach((p, i) => { if (p) MV.clips.clearPad(i); }), MV.audio.pause(), true)")
            time.sleep(0.5)
            helper["proc"].terminate()
            helper["proc"].wait(timeout=5)
            PAGE[0] = "file://" + ROOT + "/index.html"
            HELPER_JS[0] = ""
            return goto(PAGE[0])
    HELPER_STEP[0] = helper_step
    checks = CHECKS + (CLIP_CHECKS + BLEND_CHECKS + ARR_CHECKS + PP_CHECKS + OV_CHECKS + MOD_CHECKS + AN_CHECKS + TRANSPORT_CHECKS + LOOP_CHECKS + SHAPE_CHECKS + PERF_CHECKS + NOSONG_CHECKS + PLUGIN_CHECKS + RAND_CHECKS + SET_RELOAD_CHECKS + STORE_CHECKS + SESSION_CHECKS + HELPER_CHECKS if vids else [])
    if os.environ.get("CHECK_GROUPS"):  # debugging aid: CHECK_GROUPS=PLUGIN_CHECKS runs just those lists, in order
        checks = [c for g in os.environ["CHECK_GROUPS"].split(",") for c in globals()[g.strip()]]
    if os.environ.get("CHECKS_FILE"):  # debugging aid: run a JSON list of [name, js, want] instead
        checks = [tuple(c) for c in json.load(open(os.environ["CHECKS_FILE"]))]
    if os.environ.get("CHECKS_RANGE"):  # debugging aid: "first|last;first|last…", name regexes; keeps the stand-in's steps
        keep = []
        for part in os.environ["CHECKS_RANGE"].split(";"):
            a, b = part.split("|")
            i = next(k for k, c in enumerate(checks) if re.search(a, c[0]))
            j = next(k for k, c in enumerate(checks) if k >= i and re.search(b, c[0]))
            keep += checks[i:j + 1]
        checks = keep
    checks = [(n, RELOAD[0] if js == "RELOAD" else js, w) for n, js, w in checks]  # "RELOAD" reloads the page
    for name, js, want in checks:
        if callable(js):  # a step on this side: the stand-in Live device
            got = js()
        else:
            r = call("Runtime.evaluate", {"expression": js, "awaitPromise": True, "returnByValue": True})
            res = r.get("result", {})
            got = res.get("result", {}).get("value")
            if "exceptionDetails" in res:
                got = "THREW " + json.dumps(res["exceptionDetails"])[:400]
        ok = got == want
        failed += not ok
        print(time.strftime("%M:%S ") + ("ok    " if ok else "FAIL  ") + name + ("" if ok else f"   got {got!r}, wanted {want!r}"))
    # The device's WebSocket server, in Node: node on the PATH, or the one Live bundles for Node for Max.
    node = shutil.which("node") or next((n for n in [
        "/Applications/Ableton Live 12 Suite.app/Contents/App-Resources/Max/Max.app/Contents/Resources/C74/packages/Node for Max/source/bin/osx/node/node",
        "/Applications/Ableton Live 12 Standard.app/Contents/App-Resources/Max/Max.app/Contents/Resources/C74/packages/Node for Max/source/bin/osx/node/node",
        "/Applications/Max.app/Contents/Resources/C74/packages/Node for Max/source/bin/osx/node/node"] if os.path.exists(n)), None)
    if node:
        r = subprocess.run([node, os.path.join(ROOT, "video-mixer-link", "tools", "test-server.js")], capture_output=True, text=True, timeout=60)
        ok = r.returncode == 0
        failed += not ok
        print(time.strftime("%M:%S ") + ("ok    " if ok else "FAIL  ") + "the Live device's WebSocket server (video-mixer-link/tools/test-server.js)" + ("" if ok else "\n" + r.stdout + r.stderr))
    else:
        print("skip  the Live device's WebSocket server (no node)")
    if not os.environ.get("CHECK_GROUPS") and not os.environ.get("CHECKS_FILE") and not os.environ.get("CHECKS_RANGE"):
        r = subprocess.run([sys.executable, os.path.join(ROOT, "tests", "helper_test.py")], capture_output=True, text=True, timeout=120)
        ok = r.returncode == 0
        failed += not ok
        print(time.strftime("%M:%S ") + ("ok    " if ok else "FAIL  ") + "the media helper on its own (tests/helper_test.py)" + ("" if ok else "\n" + r.stdout + r.stderr))
    for line in logs:
        failed += 1
        print("FAIL  page logged:", line)
finally:
    if "helper" in globals() and helper.get("proc") and helper["proc"].poll() is None: helper["proc"].kill()
    proc.terminate()
    try: proc.wait(timeout=5)
    except Exception: proc.kill()
    shutil.rmtree(prof, ignore_errors=True)
print("all passed" if not failed else f"{failed} failed")
sys.exit(1 if failed else 0)
