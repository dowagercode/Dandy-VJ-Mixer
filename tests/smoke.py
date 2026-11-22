"""Smoke test: open the mixer in a headless browser and check that the picture
renders, the sliders exist, MIDI learn / pickup / ignore rules work, the MIDI
monitor spots jumpy knobs, clips land on pads, pads play by click and MIDI note,
and clips loop, mix and take Feedback.
The clip checks need ffmpeg (to make two tiny test videos) and are skipped without it.
usage: python3 tests/smoke.py
"""
import base64, json, os, shutil, socket, subprocess, sys, tempfile, time, urllib.request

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
    ("page started", "!!(window.MV && MV.mixer)", True),
    ("float buffers", "MV.mixer.fx.float", True),
    # a headless browser only draws frames when asked, so wait for 30 of them
    ("feedback loop runs", """new Promise(r => { let n = 0; (function f() {
        if (++n < 30) requestAnimationFrame(f); else r(MV.mixer.steps > 20); })(); })""", True),
    ("picture is not black", "MV.mixer.fx.probe() > 0.005", True),
    ("sliders: 19 + 20 per clip", "document.querySelectorAll('.row input[type=range]').length", 99),
    ("learn dots: 31 + 26 per clip + the pad card's + one per scene row", "document.querySelectorAll('.learn').length", 140),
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
     ["mix", 1, "Whole mix"]),
    ("clicking a channel strip opens that clip", FRAMES % """(document.querySelectorAll('.chan')[1].dispatchEvent(new PointerEvent('pointerdown', {bubbles: true})), MV.mixer.tick(),
        [MV.mixer.selected, document.getElementById('targetName').textContent, !!document.querySelector('#groups .group:not([hidden]) [id="p-c2.fb.zoom"]'),
         !!document.querySelector('#groups .group:not([hidden]) [id="p-c2.speed"]'), document.querySelectorAll('.chan.selected').length])""",
     ["c2", "Clip 2: empty", True, True, 1]),
    ("each clip has its own feedback settings", """(MV.mixer.setValue('c2.fb.zoom', 0.95), [MV.mixer.values.zoom.toFixed(2), MV.mixer.values['c1.fb.zoom'].toFixed(2),
        MV.mixer.values['c2.fb.zoom'].toFixed(2)])""", ["1.02", "1.02", "0.95"]),
    ("reset only touches what is shown", "(document.getElementById('reset').click(), MV.mixer.values['c2.fb.zoom'].toFixed(2))", "1.02"),
    ("clicking the picture goes back to the mix", "(document.getElementById('stage').click(), MV.mixer.selected)", "mix"),
    ("load meter shows", FRAMES % "(MV.mixer.tick(), /\\d+%\\s+\\d+ fps/.test(document.getElementById('cpuText').textContent) || document.getElementById('cpuText').textContent)", True),
    ("sixteen empty pads, four empty channels", "[document.querySelectorAll('#pads .pad').length, document.querySelectorAll('.pad.empty').length, document.querySelectorAll('.chan.empty').length]",
     [16, 16, 4]),
    ("a pad's card shows its default note", "(MV.clips.selectPad(5), document.querySelector('.padcard .pnote').textContent)", "note 41 · F1"),
    # Push in User mode: the grid sits on its pads as in Live's Session view
    ("Push notes map like Session view", "[92, 85, 68, 40, 60].map(n => MV.clips.note(n, 'Ableton Push 2 User Port')).concat(MV.clips.note(40, 'Test Keys'))",
     ["pad.1", "pad.6", "pad.13", None, None, "pad.5"]),
    ("Push scene buttons launch scenes", "[43, 40, 36].map(n => MV.clips.cc(n, 'Ableton Push 2 User Port')).concat(MV.clips.cc(43, 'Test Knobs'))",
     ["scene.1", "scene.4", None, None]),
    ("Push User Port is listened to, Live Port and Move are not", """['Ableton Push 2 User Port', 'Ableton Push User Port', 'Ableton Push 2 Live Port', 'Ableton Move']
        .map(n => MV.midi.listening(n))""", [True, True, False, False]),
    ("a clip tab goes Pad, Clip, Feedback, Dither", """(MV.clips.selectPad(0), (r => (MV.mixer.select('mix'), r))(
        Array.from(document.querySelectorAll('#groups .group:not([hidden]) > .fxcard')).map(c => c.querySelector('.fxhead b').textContent)))""",
     ["Pad 1", "Clip", "Feedback", "Dither"]),
    ("the mix tab is unchanged", "Array.from(document.querySelectorAll('#groups .group:first-child > .fxcard')).map(c => c.querySelector('.fxhead b').textContent)",
     ["Feedback", "Dither", "Output"]),
    # bypass and solo only change the level fx.js is sent
    ("bypass takes a channel out without moving its level", "(MV.clips.channel(0).ui.bypass.click(), [MV.clips.state()[0].level, MV.mixer.values['c1.level'], MV.params.opt('c1.bypass')])",
     [0, 1, True]),
    ("solo shows only soloed channels", "(MV.clips.channel(0).ui.bypass.click(), MV.clips.channel(1).ui.solo.click(), MV.clips.state().map(s => s.level))", [0, 0.5, 0, 0]),
    ("  ...and lifting it brings them back", "(MV.clips.channel(1).ui.solo.click(), MV.clips.state().map(s => s.level))", [1, 0.5, 0.5, 0.5]),
    # the crossfader: side A full from 0 to the middle, B from the middle to 1, unassigned always full
    ("tempo, launch quantise and the crossfader are in the Clips pane, a fade on every strip", """[!!document.querySelector('#tempo .bpm'), document.querySelectorAll('#tempo .beats i').length,
        Array.from(document.getElementById('launchQ').options).map(o => o.textContent), !!document.querySelector('#xfade [id="p-xfade"]'),
        document.querySelectorAll('.chan .sxf .btn').length, [1, 2, 3, 4].every(n => !!document.getElementById('p-c' + n + '.fade'))]""",
     [True, 4, ["Off", "1 beat", "1 bar", "2 bars", "4 bars"], True, 12, True]),
    ("crossfader levels for A, B and unassigned at 0, 0.5 and 1", """(() => { const ch = (i) => MV.clips.channel(i).ui.xf.children;
        ch(0)[0].click(); ch(1)[1].click(); const shown = document.querySelectorAll('.chan .sxf .btn.on').length;
        ['c1', 'c2', 'c3'].forEach(c => MV.mixer.setValue(c + '.level', 1));
        const at = (x) => (MV.mixer.setValue('xfade', x), MV.clips.state().slice(0, 3).map(s => Math.round(s.level * 100) / 100));
        const r = [at(0), at(0.5), at(1), at(0.25), shown, MV.params.opt('c1.xf'), MV.params.opt('c2.xf')];
        MV.mixer.setValue('xfade', 0.5); ch(0)[2].click(); ch(1)[2].click(); MV.mixer.setValue('c2.level', 0.5); MV.mixer.setValue('c3.level', 0.5);
        return r.concat(MV.clips.state().map(s => s.level)); })()""",
     [[1, 0, 1], [1, 1, 1], [0, 1, 1], [1, 0.71, 1], 4, "A", "B", 1, 0.5, 0.5, 0.5]),
    # tempo: tap with given times (ms)
    ("tap tempo averages the last four taps", """(MV.tempo.resetTaps(), MV.tempo.setBpm(120), [MV.tempo.tap(10000), MV.tempo.tap(10500), MV.tempo.tap(11000), MV.tempo.tap(11500),
        MV.tempo.tap(12100), document.querySelector('#tempo .bpm').value])""", [120, 120, 120, 120, 112.5, "112.5"]),
    ("  ...a gap of over two seconds starts the count again", "[MV.tempo.tap(15000), MV.tempo.tap(15600), MV.tempo.bpm]", [112.5, 100, 100]),
    ("  ...Tap and Set 1 are learnable", "(MV.tempo.setBpm(120), ['tempo.tap', 'tempo.one'].map(id => !!document.querySelector('[data-learn=\"' + id + '\"]') && MV.params.target(id).type))",
     ["button", "button"]),
    ("strobe sync locks the flashes to the beat", """(() => { const fx = MV.mixer.fx; const chs = MV.clips.state().map(s => Object.assign({}, s, {chain: []}));
        const p = {}; for (const s of MV.effects.TYPES.strobe.params) p[s.id] = s.def; Object.assign(p, {sync: 1, div: 2, duty: 0.5, colour: 1, amount: 1, rate: 30});
        const run = (beat) => { fx.frame({channels: chs, chain: [{key: 'test:strobe', type: 'strobe', on: true, p}], order: [0, 1, 2, 3], beat, bps: 2}, 1, 3.3, 1 / 60);
          return fx.probe() > 0.9; };
        const r = [run(0.1), run(0.6), run(1.2), run(1.7)]; fx.forget('test:strobe'); return r.concat(fx.error()); })()""", [True, False, True, False, 0]),
    ("bypass and solo can be automated", "['Clip 1 Bypass', 'Clip 4 Solo'].map(t => Array.from(document.querySelectorAll('#arrange select option')).some(o => o.textContent === t))",
     [True, True]),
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
    ("Push lights: every default light is sent once", """(() => { window._fo = MV.midi.fakeOutput('Ableton Push 2 User Port'); MV.mixer.tick(); const s = _fo.sent;
        return [s.length, s.every(m => m[2] === 0), s.some(m => m[0] === 0x90 && m[1] === 92), s.some(m => m[0] === 0xb0 && m[1] === 43)]; })()""",
     [20, True, True, True]),
    ("  ...then only changes", "(_fo.sent.length = 0, MV.mixer.tick(), MV.mixer.tick(), _fo.sent.length)", 0),
    ("a learned Push button lights its switch", """(() => { const P2 = 'Ableton Push 2 User Port'; MV.midi.toggleLearn('c3.fx');
        MV.midi.inject(P2, [0xb0, 20, 127]); MV.midi.inject(P2, [0xb0, 20, 0]); MV.mixer.tick(); const dim = _fo.sent.filter(m => m[1] === 20 && m[0] === 0xb0);
        _fo.sent.length = 0; MV.midi.inject(P2, [0xb0, 20, 127]); MV.midi.inject(P2, [0xb0, 20, 0]); MV.mixer.tick();
        return [dim, MV.params.opt('c3.fx'), _fo.sent]; })()""", [[[176, 20, 124]], True, [[176, 20, 122]]]),
    ("  ...dim again when off", """(_fo.sent.length = 0, MV.midi.inject('Ableton Push 2 User Port', [0xb0, 20, 127]), MV.midi.inject('Ableton Push 2 User Port', [0xb0, 20, 0]),
        MV.mixer.tick(), [MV.params.opt('c3.fx'), _fo.sent])""", [False, [[176, 20, 124]]]),
    ("  ...and dark once unmapped", "(_fo.sent.length = 0, MV.midi.toggleLearn('c3.fx'), MV.mixer.tick(), _fo.sent.filter(m => m[0] === 0xb0 && m[1] === 20))", [[176, 20, 0]]),
    ("a one-press button flashes when fired", """new Promise(r => { const P2 = 'Ableton Push 2 User Port'; MV.midi.toggleLearn('scene.next');
        MV.midi.inject(P2, [0xb0, 85, 127]); MV.midi.inject(P2, [0xb0, 85, 0]); MV.mixer.tick(); _fo.sent.length = 0;
        MV.midi.inject(P2, [0xb0, 85, 127]); MV.midi.inject(P2, [0xb0, 85, 0]); MV.mixer.tick(); const a = _fo.sent.slice();
        setTimeout(() => { MV.mixer.tick(); const b = _fo.sent.slice(a.length); MV.midi.toggleLearn('scene.next'); r([a, b]); }, 250); })""",
     [[[176, 85, 127]], [[176, 85, 4]]]),
    ("  ...tidy", "(MV.midi.fakeOutput('Ableton Push 2 User Port', false), MV.midi.describe('c3.fx') + MV.midi.describe('scene.next'))", ""),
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
    ("dither card on every tab", "[document.querySelectorAll('#groups .patrow select').length, !!document.getElementById('p-dither.cell'), !!document.getElementById('p-c3.dither.levels')]", [5, True, True]),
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
    ("dither lanes can be automated", "Array.from(document.querySelectorAll('#arrange select option')).filter(o => /Dither/.test(o.textContent)).length", 35),
    ("dither off again", FRAMES % """(MV.params.setOpt('dither.on', false), MV.params.setOpt('dither.pat', 'bayer4'), MV.mixer.fillPatterns(), MV.mixer.setValue('dither.cell', 4),
        MV.dither.remove('test matrix'), MV.dither.remove('test brush'), MV.dither.remove('test strip'), MV.mixer.fillPatterns(),
        [MV.params.opt('dither.on'), MV.dither.list().length])""", [False, 9]),
    # effect chains: order, adding, the same effect twice, removing, Delete resets, saving
    ("default chain is Feedback, Dither on every tab, with the old ids", """MV.effects.targets.map(t => { const c = MV.effects.chain(t);
        return [c.map(x => x.type).join(), c[0].ids.on, c[0].ids.param('zoom'), c[1].ids.on, c[1].ids.param('cell'), c[1].ids.pat]; })""",
     [["feedback,dither", "fx.master", "zoom", "dither.on", "dither.cell", "dither.pat"]] +
     [["feedback,dither", f"c{n}.fx", f"c{n}.fb.zoom", f"c{n}.dither.on", f"c{n}.dither.cell", f"c{n}.dither.pat"] for n in range(1, 5)]),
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
        return [k.uid, MV.mixer.values['kaleido1.segments'], MV.mixer.values['kaleido2.segments'], MV.arr.label('kaleido2.segments'), MV.arr.label('c3.kaleido1.segments'),
          cards(0)]; })()""",
     ["kaleido2", 6, 12, "Mix Kaleidoscope 2 Segments", "Clip 3 Kaleidoscope Segments", ["Kaleidoscope", "Feedback", "Dither", "Kaleidoscope 2", "Output"]]),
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
    ("a clip tab has its own chain", """(() => { const k = MV.effects.add('c2', 'wave'); const r = [k.ids.param('amount'), cards(2), MV.arr.label('c2.wave1.amount'), !!document.getElementById('p-c2.wave1.amount')];
        MV.effects.remove('c2', 'wave1'); return r.concat([cards(2)]); })()""",
     ["c2.wave1.amount", ["Clip", "Feedback", "Dither", "Wave"], "Clip 2 Wave Amount", True, ["Clip", "Feedback", "Dither"]]),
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
]

# Clip checks: two 2-second test videos (one red, one blue) loaded as if dropped on the page.
CLIP_CHECKS = [
    ("two clips fill pads 1 and 2 and start on channels 1 and 2", """(MV.mixer.takeFiles([vid('red'), vid('blue')]),
        [MV.clips.pads[0].clip, MV.clips.pads[1].clip, MV.clips.pads[1].ch, document.querySelectorAll('.pad.empty').length,
         MV.clips.channel(0).name, MV.clips.channel(1).name, document.querySelectorAll('.chan.empty').length])""",
     ["red.mp4", "blue.mp4", 1, 14, "red.mp4", "blue.mp4", 2]),
    ("clips decode and play", WAIT % "MV.clips.channel(0).video.currentTime > 0.1 && MV.clips.channel(1).video.currentTime > 0.1", True),
    ("pad thumbnails show their clips", WAIT % """[0, 1].every(i => { const c = pad(i).querySelector('canvas.thumb'); if (c.hidden) return false;
        const px = c.getContext('2d').getImageData(64, 36, 1, 1).data; return i ? px[2] > 200 && px[0] < 40 : px[0] > 200 && px[2] < 40; })""", True),
    ("stopping channel 2 blanks it and unlights pad 2", FRAMES % "(MV.clips.eject(1), MV.mixer.tick(), [MV.clips.channel(1).loaded, pad(1).classList.contains('lit'), pad(0).classList.contains('lit')])",
     [False, False, True]),
    ("clicking pad 2 plays it on channel 2 and lights it", FRAMES % """(press(1), MV.mixer.tick(), [MV.clips.channel(1).name, MV.clips.channel(1).playing,
        pad(1).classList.contains('lit'), MV.mixer.selected, MV.clips.selectedPad, !!document.querySelector('#groups .group:not([hidden]) .padcard')])""",
     ["blue.mp4", True, True, "c2", 1, True]),
    ("shift-click selects a pad without playing it", """(() => { const c = MV.clips.channel(0); c.video.currentTime = 1.5; press(0, {shiftKey: true});
        return [MV.clips.selectedPad, MV.mixer.selected, c.video.currentTime > 1.2]; })()""", [0, "c1", True]),
    # feedback off everywhere: the mix is exactly the two clips
    ("clip 1 alone is red", """(MV.params.setOpt('fx.master', false), MV.mixer.setValue('c2.level', 0), null)""", None),
    ("  ...red", FRAMES % "rgb()", [255, 0, 0]),
    ("clip 2 over it at full level is blue", "(MV.mixer.setValue('c2.level', 1), null)", None),
    ("  ...blue", FRAMES % "rgb()", [0, 0, 255]),
    ("add blend gives magenta", """(MV.clips.channel(1).ui.blend.value = 1,
        MV.clips.channel(1).ui.blend.dispatchEvent(new Event('change')), null)""", None),
    ("  ...magenta", FRAMES % "rgb()", [255, 0, 255]),
    ("brightness to zero blacks clip 1 out", "(MV.mixer.setValue('c1.bright', 0), null)", None),
    ("  ...blue only", FRAMES % "rgb()", [0, 0, 255]),
    ("saturation to zero greys clip 2", "(MV.mixer.setValue('c2.sat', 0), MV.mixer.setValue('c2.bright', 2), null)", None),
    ("  ...grey", FRAMES % "(c => c[0] === c[1] && c[1] === c[2] && c[0] > 5 && c[0] < 60)(rgb())", True),
    ("restore", "(MV.mixer.setValue('c1.bright', 1), MV.mixer.setValue('c2.bright', 1), MV.mixer.setValue('c2.sat', 1), MV.mixer.setValue('c2.level', 0), null)", None),
    # effects and layer order on real clips: red on channel 1, blue on channel 2
    ("transform moves the picture: a corner goes black", """(MV.effects.add('mix', 'transform'), MV.mixer.setValue('transform1.scale', 0.5), null)""", None),
    ("  ...corner black, centre red", FRAMES % "[rgbAt(4, 4), rgb()]", [[0, 0, 0], [255, 0, 0]]),
    ("  ...moved right, the centre is off its edge", FRAMES % "(MV.mixer.setValue('transform1.x', 0.5), MV.mixer.tick(), [rgb(), rgbAt(1120, 360)])", [[0, 0, 0], [255, 0, 0]]),
    ("  ...repeat edges fill it again", FRAMES % "(MV.mixer.setValue('transform1.tile', 1), MV.mixer.tick(), [rgb(), rgbAt(4, 4)])", [[255, 0, 0], [255, 0, 0]]),
    ("  ...tidy", "(MV.effects.remove('mix', 'transform1'), MV.effects.chain('mix').length)", 2),
    ("clip 2 over clip 1, normal blend", "(MV.params.setOpt('c2.blend', 0), MV.mixer.setValue('c2.level', 1), null)", None),
    ("  ...blue", FRAMES % "rgb()", [0, 0, 255]),
    ("a luma key on clip 2 shows clip 1 beneath", "(MV.effects.add('c2', 'key'), MV.mixer.setValue('c2.key1.threshold', 0.9), null)", None),
    ("  ...red", FRAMES % "rgb()", [255, 0, 0]),
    ("  ...inverted it keeps the dark blue", FRAMES % "(MV.mixer.setValue('c2.key1.invert', 1), MV.mixer.tick(), rgb())", [0, 0, 255]),
    ("  ...on the mix a luma key shows black", FRAMES % "(MV.effects.remove('c2', 'key1'), MV.effects.add('mix', 'key'), MV.mixer.setValue('key1.threshold', 0.9), MV.mixer.tick(), rgb())", [0, 0, 0]),
    ("  ...tidy", "(MV.effects.remove('mix', 'key1'), [MV.effects.chain('mix').length, MV.effects.chain('c2').length])", [2, 2]),
    ("layer order: channel 2 to the back puts red on top", FRAMES % """(MV.clips.restack(1, 0), MV.mixer.tick(), [MV.clips.order(), Array.from(document.querySelectorAll('#chans .chan')).map(c => c.dataset.ch),
        document.querySelector('#chans .chan .splace').textContent, MV.params.opt('layers.order'), rgb()])""",
     [[1, 0, 2, 3], ["1", "0", "2", "3"], "back", [1, 0, 2, 3], [255, 0, 0]]),
    ("  ...bring to front (learnable) puts it back on top", FRAMES % """(MV.params.target('c2.front').fire(), MV.mixer.tick(), [MV.clips.order(), !!document.querySelector('[data-learn="c2.front"]'),
        document.querySelectorAll('#chans .chan')[3].dataset.ch, document.querySelectorAll('#chans .chan')[3].querySelector('.splace').textContent, rgb()])""",
     [[0, 2, 3, 1], True, "1", "front", [0, 0, 255]]),
    ("  ...◀ moves it back one", "(MV.clips.channel(1).ui.back.click(), MV.clips.order())", [0, 2, 1, 3]),
    ("  ...the order is saved", WAIT % "JSON.stringify(JSON.parse(localStorage.getItem('mv.mixer.v1')).opts['layers.order']) === '[0,2,1,3]'", True),
    ("  ...tidy", "(MV.params.setOpt('layers.order', [0, 1, 2, 3]), MV.clips.repaint(), MV.params.setOpt('c2.blend', 1), MV.mixer.setValue('c2.level', 0), MV.clips.order())", [0, 1, 2, 3]),
    # feedback on one clip only: decay 1 and mix 1 would freeze that clip's buffer at black
    ("feedback on clip 1 only changes clip 1", """(MV.mixer.setValue('c1.fb.mix', 1), MV.mixer.setValue('c2.fb.mix', 1), MV.mixer.setValue('c2.level', 1),
        MV.clips.channel(0).ui.fx.click(), MV.params.opt('c1.fx'))""", True),
    ("  ...clip 1 gone, clip 2 untouched", FRAMES % "rgb()", [0, 0, 255]),
    ("feedback off again", "(MV.clips.channel(0).ui.fx.click(), MV.params.opt('c1.fx'))", False),
    ("  ...magenta again", FRAMES % "rgb()", [255, 0, 255]),
    ("pad toggles a clip's feedback", """(MV.midi.toggleLearn('c2.fx'), MV.midi.inject('Test Pads', [0x99, 38, 100]),
        MV.midi.inject('Test Pads', [0x99, 38, 100]), MV.params.opt('c2.fx'))""", True),
    ("  ...clip 2 gone", FRAMES % "rgb()", [255, 0, 0]),
    ("fader maps to a clip level", """(MV.midi.toggleLearn('c1.level'), MV.midi.inject('Test Knobs', [0xb0, 2, 0]),
        MV.mixer.values['c1.level'])""", 0),
    ("tidy", """(MV.midi.inject('Test Knobs', [0xb0, 2, 127]), MV.midi.inject('Test Pads', [0x99, 38, 100]),
        MV.mixer.setValue('c1.fb.mix', 0.85), MV.mixer.setValue('c2.fb.mix', 0.85), null)""", None),
    # pads on MIDI notes: pad k answers to note 36 + k until it learns its own
    ("note 37 plays pad 2", FRAMES % """(MV.clips.eject(1), MV.midi.inject('Test Keys', [0x90, 37, 100]), MV.mixer.tick(),
        [MV.clips.channel(1).name, MV.clips.channel(1).playing, pad(1).classList.contains('lit')])""", ["blue.mp4", True, True]),
    ("gate mode plays while the note is held", """(MV.clips.selectPad(1), btn('Gate').click(), MV.clips.eject(1),
        MV.midi.inject('Test Keys', [0x90, 37, 100]), [MV.clips.pads[1].mode, MV.clips.channel(1).loaded])""", ["gate", True]),
    ("  ...and stops on note off", "(MV.midi.inject('Test Keys', [0x80, 37, 0]), MV.clips.channel(1).loaded)", False),
    ("  ...note on with velocity 0 counts as off too", """(MV.midi.inject('Test Keys', [0x90, 37, 100]), MV.midi.inject('Test Keys', [0x90, 37, 0]),
        MV.clips.channel(1).loaded)""", False),
    ("  ...and a held mouse press likewise", """(press(1), (l => (pad(1).dispatchEvent(new PointerEvent('pointerup', {bubbles: true})), [l, MV.clips.channel(1).loaded]))(MV.clips.channel(1).loaded))""",
     [True, False]),
    ("loop mode ignores note off", """(btn('Loop').click(), MV.midi.inject('Test Keys', [0x90, 37, 100]), MV.midi.inject('Test Keys', [0x80, 37, 0]),
        MV.clips.channel(1).loaded)""", True),
    ("a pad learns its own note", """(MV.midi.toggleLearn('pad.2'), MV.midi.inject('Test Keys', [0x90, 50, 100]),
        [MV.midi.describe('pad.2'), document.querySelector('.padcard .pnote').textContent])""", ["Test Keys: note 50 (ch 1)", "note 50 (learned)"]),
    ("  ...which replaces the default", """(MV.clips.eject(1), MV.midi.inject('Test Keys', [0x90, 37, 100]), (a => (MV.midi.inject('Test Keys', [0x90, 50, 100]),
        [a, MV.clips.channel(1).loaded]))(MV.clips.channel(1).loaded))""", [False, True]),
    ("  ...until unmapped", "(MV.midi.toggleLearn('pad.2'), MV.clips.note(37))", "pad.2"),
    # the region, set in the pad's card while it plays
    ("in / out on a playing pad", """(() => { const c = MV.clips.channel(0); MV.clips.selectPad(0); c.video.currentTime = 0.5; btn('In').click();
        c.video.currentTime = 1.0; btn('Out').click(); const p = MV.clips.pads[0]; return [p.in, p.out, c.in, c.out]; })()""", [0.5, 1, 0.5, 1]),
    ("playback stays inside the loop", """new Promise(r => { const c = MV.clips.channel(0); let n = 0, lo = 9, hi = 0;
        const id = setInterval(() => { MV.mixer.tick(); const t = c.video.currentTime; lo = Math.min(lo, t); hi = Math.max(hi, t);
          if (++n > 90) { clearInterval(id); r([lo >= 0.44, hi <= 1.15, hi - lo > 0.2]); } }, 20); })""", [True, True, True]),
    ("region is drawn on the channel and the card, and pad 1 is lit", FRAMES % """[!MV.clips.channel(0).ui.region.hidden, !document.querySelector('.padcard .pview .region').hidden,
        pad(0).classList.contains('lit')]""", [True, True, True]),
    ("one-shot plays once and holds", """new Promise(r => { const c = MV.clips.channel(0); btn('One-shot').click(); let n = 0;
        const id = setInterval(() => { MV.mixer.tick();
          if (!c.playing || ++n > 150) { clearInterval(id); r([c.playing, c.video.currentTime >= 0.95]); } }, 20); })""", [False, True]),
    ("pressing the pad starts it over", """(c => (press(0), [c.playing, c.video.currentTime < 0.7]))(MV.clips.channel(0))""", [True, True]),
    ("speed", WAIT % "(MV.mixer.setValue('c2.speed', 1), MV.clips.channel(1).video.playbackRate === 2)", True),
    ("transport pause holds every clip", WAIT % "(window._p || (window._p = (MV.mixer.togglePlay(), 1)), MV.clips.channel(1).video.paused && MV.clips.channel(1).playing)", True),
    ("transport play releases them", WAIT % "(window._q || (window._q = (MV.mixer.togglePlay(), 1)), !MV.clips.channel(1).video.paused)", True),
    ("stop a channel", "(MV.clips.eject(1), [MV.clips.channel(1).loaded, document.querySelectorAll('.chan.empty').length])", [False, 3]),
    ("the same file dropped again goes back on its pad", "(MV.mixer.takeFiles([vid('blue')]), [MV.clips.channel(1).name, MV.clips.pads.filter(Boolean).length])",
     ["blue.mp4", 2]),
    # the pad layout is saved, and a pad whose file is not loaded shows as missing
    ("pads are saved", WAIT % """(p => p && p[0].clip === 'red.mp4' && p[0].in === 0.5 && p[0].mode === 'oneshot' && p[1].mode === 'loop' && p[1].ch === 1)
        (JSON.parse(localStorage.getItem('mv.mixer.v1')).opts.pads)""", True),
    ("pad layout round trip", """(() => { const saved = JSON.stringify(MV.params.opt('pads')); MV.clips.restorePads(JSON.parse(saved));
        return [JSON.stringify(MV.clips.pads) === saved, MV.clips.pads.length]; })()""", [True, 16]),
    ("a pad whose file is not loaded is missing", FRAMES % """(() => { const list = JSON.parse(JSON.stringify(MV.params.opt('pads')));
        list[2] = {clip: 'gone.mp4', in: 0, out: null, mode: 'loop', ch: 2}; MV.clips.restorePads(list); MV.mixer.tick();
        return [document.querySelectorAll('.pad.missing').length, pad(2).textContent.includes('gone.mp4'), pad(0).classList.contains('lit')]; })()""", [1, True, True]),
    ("  ...and lights up when the file comes back", FRAMES % """(MV.mixer.takeFiles([new File([vid('red')], 'gone.mp4', {type: 'video/mp4'})]),
        [document.querySelectorAll('.pad.missing').length, MV.clips.channel(2).name, MV.clips.pads.filter(Boolean).length])""", [0, "gone.mp4", 3]),
    ("  ...tidy", "(MV.clips.eject(2), MV.clips.clearPad(2), [MV.clips.pads.filter(Boolean).length, MV.clips.channel(2).loaded])", [2, False]),
    ("a full grid grows by a row", """(() => { const list = Array.from({length: 16}, (_, i) => i < 2 ? MV.params.opt('pads')[i] : {clip: 'f' + i + '.mp4', in: 0, out: null, mode: 'loop', ch: i % 4});
        MV.clips.restorePads(list); MV.mixer.takeFiles([new File([vid('red')], 'extra.mp4', {type: 'video/mp4'})]);
        const n = [MV.clips.pads.length, document.querySelectorAll('#pads .pad').length, MV.clips.pads[16].clip];
        MV.clips.eject(0); MV.clips.restorePads(list.slice(0, 2)); return n.concat(MV.clips.pads.length); })()""", [20, 20, "extra.mp4", 16]),
    # Push in User mode, scenes and the preview
    ("Push note 92 plays pad 1", FRAMES % """(MV.clips.eject(0), MV.midi.inject('Ableton Push 2 User Port', [0x90, 92, 100]), MV.midi.inject('Ableton Push 2 User Port', [0x80, 92, 0]),
        MV.mixer.tick(), [MV.clips.channel(0).name, pad(0).classList.contains('lit')])""", ["red.mp4", True]),
    ("a scene button on every row", """(() => { const l = MV.clips.pads.slice(0, 2).map(p => Object.assign({}, p)); while (l.length < 4) l.push(null);
        l.push({clip: 'blue.mp4', in: 0, out: null, mode: 'gate', ch: 0}); MV.clips.restorePads(l);
        return [document.querySelectorAll('#pads .scene').length, document.querySelectorAll('#pads .scene.empty').length]; })()""", [4, 2]),
    ("a scene stops the channels it has nothing for", FRAMES % """(document.querySelector('.scene[data-row="1"] .slaunch').click(), MV.mixer.tick(),
        [MV.clips.channel(0).name, MV.clips.channel(0).playing, MV.clips.channel(1).loaded, MV.clips.launched,
         document.querySelector('.scene[data-row="1"]').classList.contains('launched')])""", ["blue.mp4", True, False, 1, True]),
    ("Push scene button CC 43 launches scene 1", """(MV.midi.inject('Ableton Push 2 User Port', [0xb0, 43, 127]), MV.midi.inject('Ableton Push 2 User Port', [0xb0, 43, 0]),
        [MV.clips.channel(0).name, MV.clips.channel(1).name, MV.clips.launched])""", ["red.mp4", "blue.mp4", 0]),
    ("cueing a scene shows it in the preview", FRAMES % """(document.querySelector('.scene[data-row="1"] .sname').click(), MV.mixer.tick(),
        [MV.clips.cued, document.querySelector('.pvlabel').textContent, document.querySelector('.scene[data-row="1"]').classList.contains('cued')])""",
     [1, "Preview · scene 2 (no effects)", True]),
    ("  ...with one player per clip in it", WAIT % "MV.clips.previewPlaying() === 1", True),
    ("Go launches the cued scene and cues the next", """(document.querySelectorAll('.pvbtns .btn')[0].click(),
        [MV.clips.channel(0).name, MV.clips.channel(1).loaded, MV.clips.launched, MV.clips.cued])""", ["blue.mp4", False, 1, 0]),
    ("Next goes on from the last launched", "(document.querySelectorAll('.pvbtns .btn')[1].click(), [MV.clips.channel(0).name, MV.clips.channel(1).name, MV.clips.launched])",
     ["red.mp4", "blue.mp4", 0]),
    ("Enter is Go", "(window.dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter'})), [MV.clips.launched, MV.clips.cued])", [0, 1]),
    ("uncueing stops the preview players", FRAMES % "(MV.clips.cue(null), MV.mixer.tick(), [MV.clips.previewPlaying(), /^Preview · pad \\d+ \\(no effects\\)$/.test(document.querySelector('.pvlabel').textContent)])",
     [0, True]),
    ("Push pads and scene buttons light by state", """(() => { window._fo = MV.midi.fakeOutput('Ableton Push 2 User Port'); MV.mixer.tick(); const last = {};
        for (const m of _fo.sent) last[m[0] + ':' + m[1]] = m[2];
        return ['144:92', '144:93', '144:94', '144:84', '176:43', '176:42', '176:41'].map(k => last[k]); })()""", [126, 126, 0, 124, 126, 124, 0]),
    ("  ...and only what changed is sent again", "(_fo.sent.length = 0, MV.mixer.tick(), MV.clips.eject(1), MV.mixer.tick(), _fo.sent)", [[144, 93, 124]]),
    ("  ...and all go dark when the page goes", "(_fo.sent.length = 0, MV.midi.blankLights(), [_fo.sent.length > 3, _fo.sent.every(m => m[2] === 0)])", [True, True]),
    ("stop all", "(document.getElementById('stopAll').click(), [0, 1, 2, 3].map(i => MV.clips.channel(i).loaded).concat(MV.clips.launched))", [False, False, False, False, None]),
    ("  ...tidy", """(MV.midi.fakeOutput('Ableton Push 2 User Port', false), MV.clips.restorePads(MV.clips.pads.slice(0, 2).map(p => Object.assign({}, p))),
        MV.clips.launchScene(0), [MV.clips.channel(0).name, MV.clips.channel(1).name, MV.clips.pads.length])""", ["red.mp4", "blue.mp4", 16]),
    # crossfades, on a frozen clock (MV.tempo.fakeNow) so the checks see an exact point in the fade
    ("crossfade: a new pad fades in over the old clip", """(() => { window._padsBefore = JSON.parse(JSON.stringify(MV.clips.pads.slice(0, 2)));
        const l = MV.clips.pads.slice(0, 2).map(p => Object.assign({}, p)); l.push(null, null, {clip: 'blue.mp4', in: 0, out: null, mode: 'loop', ch: 0});
        MV.clips.restorePads(l); MV.clips.launchScene(0); MV.mixer.setValue('c2.level', 0); MV.mixer.setValue('c1.level', 1);
        MV.tempo.fakeNow(100000); MV.mixer.setValue('c1.fade', 2); MV.clips.trigger(4); MV.tempo.fakeNow(101000);
        return [MV.clips.channel(0).name, MV.mixer.fx.fading(0), MV.clips.state()[0].fade]; })()""", ["blue.mp4", True, 0.5]),
    ("  ...half way the picture has both colours", WAIT % "(c => c[0] > 60 && c[0] < 200 && c[1] === 0 && c[2] > 60 && c[2] < 200)(rgb())", True),
    ("  ...and at the end only the new one", FRAMES % "(MV.tempo.fakeNow(102100), MV.mixer.tick(), [rgb(), MV.mixer.fx.fading(0), MV.clips.state()[0].fade])", [[0, 0, 255], False, 1]),
    ("stop fades out with the same time", "(MV.tempo.fakeNow(200000), MV.clips.eject(0), MV.tempo.fakeNow(201000), [MV.clips.channel(0).loaded, MV.mixer.fx.fading(0)])", [False, True]),
    ("  ...half way it is dimmer", FRAMES % "(c => [c[0], c[1], c[2] > 60 && c[2] < 200])(rgb())", [0, 0, True]),
    ("  ...then gone", FRAMES % "(MV.tempo.fakeNow(202100), MV.mixer.tick(), [rgb(), MV.mixer.fx.fading(0)])", [[0, 0, 0], False]),
    ("fade at 0 cuts, as before", "(MV.mixer.setValue('c1.fade', 0), MV.clips.trigger(0), [MV.clips.state()[0].fade, MV.mixer.fx.fading(0)])", [1, False]),
    ("  ...red without waiting on the (frozen) clock", WAIT % "(c => c[0] === 255 && c[2] === 0)(rgb())", True),
    ("  ...tidy", "(MV.tempo.fakeNow(null), MV.params.values['c1.fade'])", 0),
    # follow actions
    ("follow action: the next pad after one loop", WAIT % """(window._fa || (window._fa = (() => { const l = [{clip: 'red.mp4', in: 0, out: 0.3, mode: 'loop', ch: 0}, Object.assign({}, MV.clips.pads[1]), null, null,
          {clip: 'blue.mp4', in: 0, out: null, mode: 'loop', ch: 0}]; MV.clips.restorePads(l); MV.clips.selectPad(0);
          const a = document.getElementById('padAfter'); a.value = 'next'; a.dispatchEvent(new Event('change')); MV.clips.trigger(0); return 1; })()),
        MV.clips.channel(0).pad === MV.clips.pads[4] && MV.clips.channel(0).name === 'blue.mp4')""", True),
    ("  ...saved with the pad", "(p => [p.after, p.loops, MV.clips.pads[4].after])(MV.params.opt('pads')[0])", ["next", 1, "none"]),
    ("  ...a one-shot follows at its end, from a MIDI note too", WAIT % """(window._fb || (window._fb = (MV.clips.pads[0].mode = 'oneshot', MV.clips.eject(0), MV.midi.inject('Test Keys', [0x90, 36, 100]), 1)),
        (window._fbRed = window._fbRed || MV.clips.channel(0).name === 'red.mp4') && MV.clips.channel(0).pad === MV.clips.pads[4])""", True),
    ("follow targets stay in the pad's column", """(() => { const l = Array(9).fill(null); l[0] = Object.assign({}, MV.clips.pads[0]); l[1] = Object.assign({}, MV.clips.pads[1]);
        l[4] = {clip: 'blue.mp4', in: 0, out: null, mode: 'loop', ch: 0}; l[6] = {clip: 'red.mp4', in: 0, out: null, mode: 'loop', ch: 2}; l[8] = {clip: 'red.mp4', in: 0, out: null, mode: 'loop', ch: 0};
        MV.clips.restorePads(l); const T = MV.clips.followTarget; const rnd = new Set(Array.from({length: 40}, () => T(0, 'random')));
        return [T(0, 'next'), T(4, 'next'), T(8, 'next'), T(0, 'prev'), T(8, 'first'), Array.from(rnd).sort((a, b) => a - b), T(6, 'random')]; })()""",
     [4, 8, 0, 8, 0, [4, 8], 6]),
    # autopilot, on the frozen clock
    ("autopilot: Next by itself every second", """(() => { const l = MV.clips.pads.slice(0, 2).map(p => Object.assign({}, p, {after: 'none', mode: 'loop'})); l.push(null, null, {clip: 'blue.mp4', in: 0, out: null, mode: 'loop', ch: 0});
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
        MV.clips.eject(1); window._fo = MV.midi.fakeOutput('Ableton Push 2 User Port'); MV.mixer.tick(); _fo.sent.length = 0;
        MV.tempo.fakeNow(400100); press(1); MV.mixer.tick();
        return [MV.clips.channel(1).loaded, pad(1).classList.contains('queued'), MV.tempo.pending().map(e => [e.key, e.at]), _fo.sent]; })()""",
     [False, True, [["ch1", 4]], [[144, 93, 124], [157, 93, 126]]]),
    ("  ...and fires on it", """(MV.tempo.fakeNow(401900), MV.mixer.tick(), (a => (MV.tempo.fakeNow(402000), MV.mixer.tick(),
        [a, MV.clips.channel(1).name, pad(1).classList.contains('queued'), MV.tempo.pending().length, _fo.sent.slice(-1)[0]]))(MV.clips.channel(1).loaded))""",
     [False, "blue.mp4", False, 0, [144, 93, 126]]),
    ("  ...a scene waits too", """(document.querySelector('.scene[data-row="1"] .slaunch').click(), MV.mixer.tick(), (a => (MV.tempo.fakeNow(404000), MV.mixer.tick(), a.concat(MV.clips.launched)))(
        [MV.clips.launched, document.querySelector('.scene[data-row="1"]').classList.contains('queued')]))""", [0, True, 1]),
    ("  ...gate pads play at once", """(MV.clips.pads[1].mode = 'gate', MV.clips.eject(1), press(1), (a => (pad(1).dispatchEvent(new PointerEvent('pointerup', {bubbles: true})),
        [a, MV.clips.channel(1).loaded, MV.tempo.pending().length]))(MV.clips.channel(1).loaded))""", [True, False, 0]),
    ("  ...tidy", """(MV.clips.pads[1].mode = 'loop', MV.params.setOpt('launch.q', 'off'), MV.tempo.fakeNow(null), MV.midi.fakeOutput('Ableton Push 2 User Port', false),
        MV.clips.restorePads(_padsBefore), MV.clips.launchScene(0),
        [MV.clips.channel(0).name, MV.clips.channel(1).name, MV.clips.pads.length, JSON.stringify(MV.clips.pads.slice(0, 2)) === JSON.stringify(_padsBefore)])""",
     ["red.mp4", "blue.mp4", 16, True]),
]

# Arrangement checks: a 40-second test song, the two clips from above still on channels 1 and 2.
ARR_CHECKS = [
    ("clip position maths", """[MV.arr.position({offset: 0.5, start: 10, rate: 1, loop: true, in: 0.5, out: 1.5}, 11.2).toFixed(2),
        MV.arr.position({offset: 0, start: 0, rate: 2, loop: false, in: 0, out: 1.5}, 3).toFixed(2),
        MV.arr.position({offset: 0.7, start: 0, rate: 0, loop: true, in: 0, out: 2}, 9).toFixed(2)]""", ["0.70", "1.50", "0.70"]),
    ("song loads", "(MV.clips.selectPad(0), btn('Loop').click(), MV.clips.trigger(0), MV.mixer.takeFiles([song()]), true)", True),
    ("  ...ready", WAIT % "MV.audio.duration > 7", True),
    # The headless browser is slow, so times are taken from the song as it runs (window._t1 ...), not assumed.
    ("record starts the song", WAIT % "(window._r || (window._r = (MV.arr.toggleRecord(), 1)), MV.arr.recording && MV.audio.time > 0.5)", True),
    ("moves are written down", """(window._t1 = MV.audio.time, MV.mixer.setValue('c1.level', 0.3), MV.clips.channel(1).ui.fx.click(),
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
    ("  ...and on", WAIT.replace("8000", "20000") % "MV.arr.openBlocks.filter(b => b && b.end > _t2 + 1 && b.end - b.start > 0.3).length === 2", True),
    ("record stops", "(MV.arr.toggleRecord(), MV.audio.pause(), window._t3 = MV.audio.time, [MV.arr.recording, MV.arr.armed])", [False, False]),
    ("blocks for both channels", """(d => [d.blocks.filter(b => b.ch === 0).length > 0, d.blocks.filter(b => b.ch === 1).length > 0,
        d.blocks.every(b => b.end > b.start && b.start >= 0), d.blocks.some(b => b.clip === 'red.mp4'), d.blocks.some(b => b.clip === 'blue.mp4'),
        Math.max(...d.blocks.map(b => b.end)) > _t2 + 0.9])(MV.arr.data)""", [True, True, True, True, True, True]),
    ("lanes for what was moved", "Object.keys(MV.arr.data.lanes).sort().join()", "c1.level,c2.fx,mix"),
    ("lane values", """[MV.arr.value('c1.level', _t1 + 0.5).toFixed(2), MV.arr.value('c2.fx', _t1 + 0.5), MV.arr.value('mix', (_t1 + _t2) / 2).toFixed(2),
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
    ("by hand while paused", """(MV.mixer.setValue('c1.level', 1), MV.mixer.setValue('mix', 0.85), MV.clips.channel(1).ui.fx.click(),
        MV.audio.seek(_t1 + 0.1), [MV.mixer.values['c1.level'], MV.params.opt('c2.fx')])""", [1, False]),
    ("automation plays back", WAIT % """(window._s || (window._s = (MV.audio.play(), 1)), MV.audio.time > _t2 + 0.3 &&
        Math.abs(MV.mixer.values['c1.level'] - 0.3) < 0.01 && MV.params.opt('c2.fx') === true && MV.mixer.values.mix < 0.2)""", True),
    ("switch is redrawn", "MV.clips.channel(1).ui.fx.classList.contains('on')", True),
    ("channels follow their blocks", """[0, 1].map(i => MV.clips.channel(i).ui.strip.classList.contains('following'))""", [True, True]),
    ("clip sits where the block says", WAIT % """(() => { window._c || (window._c = (MV.audio.pause(), MV.audio.seek(_t2), 1)); const t = MV.audio.time;
        const b = MV.arr.data.blocks.find(b => b.ch === 1 && b.start <= t && t < b.end); if (!b || MV.clips.channel(1).video.seeking) return false;
        const off = Math.abs(MV.arr.position(b, t) - MV.clips.channel(1).video.currentTime); return Math.min(off, 2 - off) < 0.1; })()""", True),
    ("nothing arranged there means a blank channel", WAIT % "(MV.audio.seek(_t3 + 3), MV.mixer.tick(), MV.clips.channel(0).blank && MV.clips.channel(1).blank)", True),
    ("follow off hands the channels back", FRAMES % "(MV.arr.toggleFollow(), MV.mixer.tick(), [MV.arr.following, MV.clips.channel(0).follow])", [False, None]),
    ("follow on again", "(MV.arr.toggleFollow(), MV.arr.following)", True),
    # overdub: a second pass rewrites only what is touched
    ("second pass keeps untouched lanes", WAIT % """(window._o || (window._o = (MV.audio.seek(_t1 + 0.3), MV.arr.toggleRecord(), 1)),
        MV.arr.recording && MV.audio.time > _t1 + 0.6 && (window._t4 || (window._t4 = (MV.mixer.setValue('c1.level', 0.8), MV.audio.time))),
        window._t4 && MV.audio.time > _t4 + 0.6)""", True),
    ("  ...result", """(MV.arr.toggleRecord(), MV.audio.pause(), [MV.arr.value('c1.level', _t1 + 0.2).toFixed(2), MV.arr.value('c1.level', _t4 + 0.3).toFixed(2),
        MV.arr.value('mix', _t2 + 0.5).toFixed(2), MV.arr.value('c2.fx', _t2)])""", ["0.30", "0.80", "0.00", 1]),
    ("undo takes the second pass back", "(MV.arr.undo(), MV.arr.value('c1.level', _t4 + 0.3).toFixed(2))", "0.30"),
    ("arrangement file round trip", """(() => { const text = MV.arr.fileText(); const d = JSON.parse(text); const n = d.blocks.length;
        MV.arr.load({blocks: [], lanes: {}}); const ok = MV.arr.openText(text, 'x.json');
        return [d.version, d.song, n > 0, ok, MV.arr.data.blocks.length === n, Object.keys(MV.arr.data.lanes).sort().join(), MV.arr.openText('nope', 'y')]; })()""",
     [1, "song.wav", True, True, True, "c1.level,c2.fx,mix", False]),
    # moving a block takes its channel's automation with it; other lanes stay put
    ("a moved block takes its automation along", """(() => { MV.arr.load({blocks: [{ch: 0, start: 10, end: 14, clip: 'red.mp4', offset: 0, rate: 1, loop: true, in: 0, out: 2}],
        lanes: {'c1.level': [[0, 1], [10, 0.2], [12, 0.8], [13.9, 0.2], [14, 1]], 'c2.level': [[11, 0.4], [12, 0.6]], zoom: [[11, 1], [12, 1.05]]}});
        MV.arr.move(0, 20); const v = (id, t) => MV.arr.value(id, t).toFixed(2);
        return [MV.arr.data.blocks[0].start, MV.arr.data.blocks[0].end, v('c1.level', 22), v('c1.level', 20.5), v('c1.level', 12), v('c1.level', 19), v('c1.level', 25),
          v('c2.level', 11.5), v('zoom', 11.5)]; })()""", [20, 24, "0.80", "0.35", "1.00", "1.00", "1.00", "0.50", "1.02"]),
    ("undo puts both back", "(MV.arr.undo(), [MV.arr.data.blocks[0].start, MV.arr.value('c1.level', 12).toFixed(2)])", [10, "0.80"]),
    ("alt-move leaves the automation", "(MV.arr.move(0, 20, true), [MV.arr.data.blocks[0].start, MV.arr.value('c1.level', 12).toFixed(2)])", [20, "0.80"]),
    # a selected part
    ("selecting a part", FRAMES % "(MV.arr.setRange(21, 23), MV.mixer.tick(), [MV.arr.range, !document.querySelector('.arange').hidden])", [[21, 23], True]),
    ("the part as its own arrangement", """(d => [d.blocks.length, d.blocks[0].start, d.blocks[0].end, d.blocks[0].offset, d.lanes['c1.level'][0], d.to - d.from])(MV.arr.slice(21, 23))""",
     [1, 0, 2, 1, [0, 1], 2]),
    ("video export of the part", WAIT.replace("8000", "60000") % """(window._x || (window._x = (MV.exporter.last = null, MV.arr.undo(), MV.arr.undo(), MV.arr.setRange(_t1, _t1 + 1), MV.arr.export('video-part'), 1)),
        !MV.exporter.active && !!MV.exporter.last)""", True),
    ("  ...made a video file", "[MV.exporter.last.size > 2000, /^video\\/(mp4|webm)$/.test(MV.exporter.last.type), /^song_\\d-\\d\\d_to_\\d-\\d\\d\\.(mp4|webm)$/.test(MV.exporter.last.name)]",
     [True, True, True]),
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
    ("a block whose file is not loaded is skipped", FRAMES % """(MV.arr.load({blocks: [{ch: 0, start: 0, end: 7, clip: 'nope.mp4', offset: 0, rate: 1, loop: true, in: 0, out: 1}], lanes: {}}),
        MV.mixer.tick(), [MV.clips.channel(0).blank, document.querySelectorAll('.arow.lane').length])""", [True, 0]),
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
"""


def make_videos(tmp):
    """Two tiny solid-colour clips, base64, or None without ffmpeg."""
    if not shutil.which("ffmpeg"):
        return None
    out = {}
    for name, colour in (("red", "0xff0000"), ("blue", "0x0000ff")):
        path = os.path.join(tmp, name + ".mp4")
        subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-f", "lavfi", "-i", f"color=c={colour}:s=64x36:r=30:d=2",
                        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-color_range", "pc", "-g", "5", path], check=True)
        out[name] = base64.b64encode(open(path, "rb").read()).decode()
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
    call("Emulation.setFocusEmulationEnabled", {"enabled": True})
    call("Page.navigate", {"url": "file://" + ROOT + "/index.html"})
    time.sleep(4)
    vids = make_videos(prof)
    if vids:
        call("Runtime.evaluate", {"expression": "window._vids = " + json.dumps(vids) + ";" + HELPERS})
    else:
        print("skip  clip checks (no ffmpeg)")
    checks = CHECKS + (CLIP_CHECKS + ARR_CHECKS if vids else [])
    if os.environ.get("CHECKS_FILE"):  # debugging aid: run a JSON list of [name, js, want] instead
        checks = [tuple(c) for c in json.load(open(os.environ["CHECKS_FILE"]))]
    for name, js, want in checks:
        r = call("Runtime.evaluate", {"expression": js, "awaitPromise": True, "returnByValue": True})
        res = r.get("result", {})
        got = res.get("result", {}).get("value")
        if "exceptionDetails" in res:
            got = "THREW " + json.dumps(res["exceptionDetails"])[:400]
        ok = got == want
        failed += not ok
        print(time.strftime("%M:%S ") + ("ok    " if ok else "FAIL  ") + name + ("" if ok else f"   got {got!r}, wanted {want!r}"))
    for line in logs:
        failed += 1
        print("FAIL  page logged:", line)
finally:
    proc.terminate()
    try: proc.wait(timeout=5)
    except Exception: proc.kill()
    shutil.rmtree(prof, ignore_errors=True)
print("all passed" if not failed else f"{failed} failed")
sys.exit(1 if failed else 0)
