"""Smoke test: open the mixer in a headless browser and check that the picture
renders, the sliders exist, MIDI learn / pickup / ignore rules work, the MIDI
monitor spots jumpy knobs, and clips load, loop, mix and take Feedback.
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
    ("sliders: 8 + 12 per clip", "document.querySelectorAll('.row input[type=range]').length", 56),
    ("learn dots: 13 + 16 per clip", "document.querySelectorAll('.learn').length", 77),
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
    ("clicking a strip opens that clip", FRAMES % """(document.querySelectorAll('.strip')[1].dispatchEvent(new PointerEvent('pointerdown', {bubbles: true})), MV.mixer.tick(),
        [MV.mixer.selected, document.getElementById('targetName').textContent, !!document.querySelector('#groups .group:not([hidden]) [id="p-c2.fb.zoom"]'),
         !!document.querySelector('#groups .group:not([hidden]) [id="p-c2.speed"]'), document.querySelectorAll('.strip.selected').length])""",
     ["c2", "Clip 2: empty", True, True, 1]),
    ("each clip has its own feedback settings", """(MV.mixer.setValue('c2.fb.zoom', 0.95), [MV.mixer.values.zoom.toFixed(2), MV.mixer.values['c1.fb.zoom'].toFixed(2),
        MV.mixer.values['c2.fb.zoom'].toFixed(2)])""", ["1.02", "1.02", "0.95"]),
    ("reset only touches what is shown", "(document.getElementById('reset').click(), MV.mixer.values['c2.fb.zoom'].toFixed(2))", "1.02"),
    ("clicking the picture goes back to the mix", "(document.getElementById('stage').click(), MV.mixer.selected)", "mix"),
    ("load meter shows", FRAMES % "(MV.mixer.tick(), /\\d+%\\s+\\d+ fps/.test(document.getElementById('cpuText').textContent) || document.getElementById('cpuText').textContent)", True),
    ("four clip strips", "document.querySelectorAll('.strip.empty').length", 4),
    ("clear wipes the buffer", "(MV.mixer.fx.clear(), MV.mixer.fx.probe())", 0),
    # learn: click the zoom dot, wiggle CC 14 on a made-up controller
    ("learn takes the knob", """(MV.midi.toggleLearn('zoom'),
        MV.midi.inject('Test Knobs', [0xb0, 14, 127]),
        [MV.midi.learning, MV.mixer.values.zoom.toFixed(3), MV.midi.describe('zoom')])""",
     [None, "1.100", "Test Knobs: CC 14 (ch 1)"]),
    ("dot shows mapped", "document.querySelector('[data-learn=zoom]').classList.contains('mapped')", True),
    ("knob moves the slider", "(MV.midi.inject('Test Knobs', [0xb0, 14, 0]), MV.mixer.values.zoom.toFixed(3))", "0.900"),
    ("slider element follows", "document.getElementById('p-zoom').value", "0"),
    # pickup: move the slider by hand, the knob must reach it before it takes over
    ("pickup waits", """(MV.mixer.setValue('zoom', 1.0), MV.midi.touched('zoom'),
        MV.midi.inject('Test Knobs', [0xb0, 14, 10]), MV.mixer.values.zoom.toFixed(3))""", "1.000"),
    ("pickup catches on crossing", "(MV.midi.inject('Test Knobs', [0xb0, 14, 100]), MV.mixer.values.zoom.toFixed(3))", "1.057"),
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
    ("bass idles at zero without a song", "MV.audio.bass(0.016)", 0),
    # feedback over the whole mix can be switched off: the dots show with no trails
    ("master feedback switch", "(document.getElementById('fxMaster').click(), MV.params.opt('fx.master'))", False),
    ("  ...button and tab show it", FRAMES % "[document.getElementById('fxMaster').classList.contains('on'), document.querySelector('#targets .btn').classList.contains('lit')]", [False, False]),
    ("picture still drawn without feedback", FRAMES % "MV.mixer.fx.probe() > 0.001", True),
    ("pad can switch it back on", """(MV.midi.toggleLearn('fx.master'), MV.midi.inject('Test Pads', [0x99, 37, 100]),
        MV.midi.inject('Test Pads', [0x99, 37, 100]), MV.params.opt('fx.master'))""", True),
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
    ("two clips land on channels 1 and 2", """(MV.mixer.takeFiles([vid('red'), vid('blue')]),
        [MV.clips.channel(0).name, MV.clips.channel(1).name, document.querySelectorAll('.strip.empty').length])""",
     ["red.mp4", "blue.mp4", 2]),
    ("clips decode and play", WAIT % "MV.clips.channel(0).video.currentTime > 0.1 && MV.clips.channel(1).video.currentTime > 0.1", True),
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
    # loop region
    ("loop in / out", """(() => { const c = MV.clips.channel(0); c.video.currentTime = 0.5; MV.clips.setIn(0);
        c.video.currentTime = 1.0; MV.clips.setOut(0); return [c.in, c.out]; })()""", [0.5, 1]),
    ("playback stays inside the loop", """new Promise(r => { const c = MV.clips.channel(0); let n = 0, lo = 9, hi = 0;
        const id = setInterval(() => { MV.mixer.tick(); const t = c.video.currentTime; lo = Math.min(lo, t); hi = Math.max(hi, t);
          if (++n > 90) { clearInterval(id); r([lo >= 0.44, hi <= 1.15, hi - lo > 0.2]); } }, 20); })""", [True, True, True]),
    ("region is drawn", "!MV.clips.channel(0).ui.region.hidden", True),
    ("loop off plays once and holds", """new Promise(r => { const c = MV.clips.channel(0); c.ui.loop.click(); let n = 0;
        const id = setInterval(() => { MV.mixer.tick();
          if (!c.playing || ++n > 150) { clearInterval(id); r([c.playing, c.video.currentTime >= 0.95]); } }, 20); })""", [False, True]),
    ("play starts it over", """(c => (c.ui.play.click(), [c.playing, c.video.currentTime < 0.7]))(MV.clips.channel(0))""", [True, True]),
    ("speed", WAIT % "(MV.mixer.setValue('c2.speed', 1), MV.clips.channel(1).video.playbackRate === 2)", True),
    ("transport pause holds every clip", WAIT % "(window._p || (window._p = (MV.mixer.togglePlay(), 1)), MV.clips.channel(1).video.paused && MV.clips.channel(1).playing)", True),
    ("transport play releases them", WAIT % "(window._q || (window._q = (MV.mixer.togglePlay(), 1)), !MV.clips.channel(1).video.paused)", True),
    ("remove a clip", "(MV.clips.eject(1), [MV.clips.channel(1).loaded, document.querySelectorAll('.strip.empty').length])", [False, 3]),
    ("a third clip takes the free channel", "(MV.mixer.takeFiles([vid('blue')]), MV.clips.channel(1).name)", "blue.mp4"),
]

# Arrangement checks: a 40-second test song, the two clips from above still on channels 1 and 2.
ARR_CHECKS = [
    ("clip position maths", """[MV.arr.position({offset: 0.5, start: 10, rate: 1, loop: true, in: 0.5, out: 1.5}, 11.2).toFixed(2),
        MV.arr.position({offset: 0, start: 0, rate: 2, loop: false, in: 0, out: 1.5}, 3).toFixed(2),
        MV.arr.position({offset: 0.7, start: 0, rate: 0, loop: true, in: 0, out: 2}, 9).toFixed(2)]""", ["0.70", "1.50", "0.70"]),
    ("song loads", "(MV.clips.channel(0).ui.loop.click(), MV.clips.channel(0).ui.play.click(), MV.mixer.takeFiles([song()]), true)", True),
    ("  ...ready", WAIT % "MV.audio.duration > 7", True),
    # The headless browser is slow, so times are taken from the song as it runs (window._t1 ...), not assumed.
    ("record starts the song", WAIT % "(window._r || (window._r = (MV.arr.toggleRecord(), 1)), MV.arr.recording && MV.audio.time > 0.5)", True),
    ("moves are written down", """(window._t1 = MV.audio.time, MV.mixer.setValue('c1.level', 0.3), MV.clips.channel(1).ui.fx.click(),
        MV.midi.toggleLearn('mix'), MV.midi.inject('Test Knobs', [0xb0, 30, 64]), true)""", True),
    ("  ...keep going", WAIT % "MV.audio.time > _t1 + 1", True),
    ("a knob sweep is recorded", """(() => { window._t2 = MV.audio.time; for (let v = 64; v >= 0; v -= 4) MV.midi.inject('Test Knobs', [0xb0, 30, v]);
        return MV.mixer.values.mix; })()""", 0),
    ("  ...and on", WAIT % "MV.audio.time > _t2 + 1", True),
    ("record stops", "(MV.arr.toggleRecord(), MV.audio.pause(), window._t3 = MV.audio.time, [MV.arr.recording, MV.arr.armed])", [False, False]),
    ("blocks for both channels", """(d => [d.blocks.filter(b => b.ch === 0).length > 0, d.blocks.filter(b => b.ch === 1).length > 0,
        d.blocks.every(b => b.end > b.start && b.start >= 0), d.blocks.some(b => b.clip === 'red.mp4'), d.blocks.some(b => b.clip === 'blue.mp4'),
        Math.max(...d.blocks.map(b => b.end)) > _t2 + 0.9])(MV.arr.data)""", [True, True, True, True, True, True]),
    ("lanes for what was moved", "Object.keys(MV.arr.data.lanes).sort().join()", "c1.level,c2.fx,mix"),
    ("lane values", """[MV.arr.value('c1.level', _t1 + 0.5).toFixed(2), MV.arr.value('c2.fx', _t1 + 0.5), MV.arr.value('mix', (_t1 + _t2) / 2).toFixed(2),
        MV.arr.value('mix', _t2 + 0.5).toFixed(2)]""", ["0.30", 1, "0.50", "0.00"]),
    ("lane rows are drawn", FRAMES % "document.querySelectorAll('.arow.lane canvas').length", 3),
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
# test videos, rgb() reads the centre pixel of the picture.
HELPERS = """
window.vid = (name) => { const b = atob(window._vids[name]); const a = new Uint8Array(b.length);
  for (let i = 0; i < b.length; i++) a[i] = b.charCodeAt(i); return new File([a], name + '.mp4', { type: 'video/mp4' }); };
window.song = () => { const b = atob(window._vids.song); const a = new Uint8Array(b.length);
  for (let i = 0; i < b.length; i++) a[i] = b.charCodeAt(i); return new File([a], 'song.wav', { type: 'audio/wav' }); };
window.rgb = () => { const c = document.getElementById('out'); const gl = c.getContext('webgl2');
  MV.mixer.fx.draw(); const px = new Uint8Array(4); gl.readPixels(c.width / 2, c.height / 2, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
  return [px[0], px[1], px[2]].map(v => v > 235 ? 255 : v < 20 ? 0 : v); };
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
