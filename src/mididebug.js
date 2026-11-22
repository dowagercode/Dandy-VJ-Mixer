// MIDI monitor: shows exactly what each controller sends and what the engine did
// with it, so a jumpy knob can be traced to its cause.
//
// For every control it keeps a trace of recent values, counts jumps (a step of
// "jump size" or more in one message), and works out a likely cause:
//   - the knob sends "one step up / down" instead of a position (relative mode)
//   - two things send the same CC and fight
//   - the same message arrives on two ports
//   - the raw values are smooth and the engine is holding them for pickup
//   - the page is handling messages late
// "Copy report" puts the whole lot on the clipboard as text.
(function () {
  const MV = window.MV;

  const MAX_LOG = 2000;   // messages kept
  const SHOW_LOG = 300;   // lines on screen
  const HIST = 160;       // values per trace
  const NAMES = {
    cc: 'CC', note: 'note', noteoff: 'note off', bend: 'pitch bend', touch: 'pressure',
    polytouch: 'key pressure', prog: 'program', sys: 'sysex', other: 'other',
  };
  const ACTIONS = {
    unused: 'not used', ignored: 'device ignored', unmapped: 'not mapped', learned: 'learned',
    pickup: 'waiting for pickup', set: 'set', fired: 'fired', released: 'released', held: 'no action',
  };

  let tracks = new Map();
  let log = [];
  let clockCount = 0;
  let t0 = null;
  let lastTime = null;
  let paused = false;
  let open = false;
  let dirty = false;
  let jumpSize = 12;
  let fps = 0;
  let ui = null;

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function controlName(r) {
    let s = NAMES[r.kind] || r.kind;
    if (r.num != null) s += ' ' + r.num;
    if (r.ch != null) s += ' ch ' + r.ch;
    return s;
  }

  function hex(bytes) {
    return bytes.slice(0, 8).map((b) => b.toString(16).toUpperCase().padStart(2, '0')).join(' ') + (bytes.length > 8 ? ' …' : '');
  }

  // ---- recording ------------------------------------------------------------

  function record(r) {
    if (paused) return;
    if (r.kind === 'rt') { clockCount++; return; }
    if (t0 == null) t0 = r.time;

    const kind = r.kind === 'noteoff' ? 'note' : r.kind;
    const key = r.port + '|' + kind + ':' + r.ch + ':' + r.num;
    let t = tracks.get(key);
    if (!t) {
      t = {
        key, port: r.port, kind, ch: r.ch, num: r.num, name: controlName({ kind, ch: r.ch, num: r.num }),
        scale: kind === 'bend' ? 16383 : 127,
        continuous: kind === 'cc' || kind === 'bend' || kind === 'touch' || kind === 'polytouch',
        n: 0, last: null, prev: null, prevD: 0, prevJump: false,
        min: Infinity, max: -Infinity, maxStep: 0, jumps: 0, flips: 0, repeats: 0,
        seen: new Set(), hist: [], maxLag: 0, sets: 0, waits: 0, target: null, listened: r.listened, row: null,
      };
      tracks.set(key, t);
    }

    const entry = { r, gap: lastTime == null ? 0 : r.time - lastTime, delta: null, jump: false, lag: null };
    lastTime = r.time;

    t.n++;
    t.listened = r.listened;
    if (r.target) t.target = r.target;
    if (r.action === 'set' || r.action === 'learned') t.sets++;
    if (r.action === 'pickup') t.waits++;
    const lag = r.now - r.time;
    if (lag >= 0 && lag < 60000) {
      entry.lag = lag;
      if (lag > t.maxLag) t.maxLag = lag;
    }

    if (t.continuous && r.val != null) {
      const v = r.val;
      if (t.last != null) {
        const d = v - t.last;
        const step = (Math.abs(d) / t.scale) * 127;
        entry.delta = d;
        if (d === 0) t.repeats++;
        if (step > t.maxStep) t.maxStep = step;
        const jump = step >= jumpSize;
        if (jump) {
          t.jumps++;
          // A jump straight back to where it was two messages ago: something else is pulling the value.
          if (t.prevJump && d * t.prevD < 0 && (Math.abs(v - t.prev) / t.scale) * 127 <= 4) t.flips++;
        }
        entry.jump = jump;
        t.prevJump = jump;
        t.prevD = d;
        t.prev = t.last;
      }
      t.last = v;
      if (v < t.min) t.min = v;
      if (v > t.max) t.max = v;
      if (t.seen.size < 40) t.seen.add(v);
      t.hist.push(v, entry.jump ? 1 : 0);
      if (t.hist.length > HIST * 2) t.hist.splice(0, 2);
    }

    log.push(entry);
    if (log.length > MAX_LOG) log.shift();
    dirty = true;
    if (open) appendLine(entry);
  }

  // ---- working out what is wrong ----------------------------------------------

  function looksRelative(t) {
    // An absolute knob never sends the same value twice running and sweeps through
    // many values. A relative one repeats a handful: 1 and 127, 1 and 65, or 63 and 65.
    if (t.kind !== 'cc' || t.n < 8 || t.seen.size > 8) return false;
    if (t.repeats / t.n < 0.3) return false;
    for (const v of t.seen) {
      const nearEdge = v <= 8 || v >= 120;
      const nearMid = v >= 56 && v <= 72;
      if (!nearEdge && !nearMid) return false;
    }
    return true;
  }

  function verdict(t) {
    const out = [];
    if (!t.continuous) return out;
    if (t.n < 4) { out.push(['', 'Keep turning: not enough messages yet.']); return out; }

    const twins = [];
    for (const o of tracks.values()) {
      if (o !== t && o.kind === t.kind && o.ch === t.ch && o.num === t.num) twins.push(o.port);
    }

    if (looksRelative(t)) {
      out.push(['bad', 'Relative knob: it sends "one step up / down" (' + Array.from(t.seen).sort((a, b) => a - b).join(', ') +
        ') instead of a position, so the slider leaps between the ends. This control is not in plain CC (absolute) mode on the controller.']);
    } else if (t.flips >= 2) {
      out.push(['bad', 'The value flips back and forth between two positions (' + t.flips + ' times). Two things are sending this same CC: ' +
        'another knob or fader set to the same CC number and channel, or the controller arriving twice.']);
    } else if (t.jumps > 0) {
      out.push(['warn', t.jumps + ' jump' + (t.jumps > 1 ? 's' : '') + ', biggest ' + Math.round(t.maxStep) +
        ' of 127 in one message. If you were turning slowly, the controller itself is skipping values for this control.']);
    } else {
      out.push(['good', 'Smooth from the controller: biggest step ' + Math.round(t.maxStep) + ' of 127.']);
    }

    if (twins.length) out.push(['bad', 'The same control also arrives on ' + twins.join(', ') + '. Untick one of them in the MIDI list.']);
    if (t.kind === 'cc' && t.num < 32) {
      for (const o of tracks.values()) {
        if (o.port === t.port && o.kind === 'cc' && o.ch === t.ch && o.num === t.num + 32 && o.n > 4) {
          out.push(['warn', 'CC ' + o.num + ' moves along with it: the controller is sending high-resolution (14-bit) pairs. Map CC ' + t.num + ', not CC ' + o.num + '.']);
        }
      }
    }
    if (!t.listened) out.push(['warn', 'The engine is ignoring this device (unticked in the MIDI list).']);
    else if (t.target && t.waits && !t.sets) {
      out.push(['warn', 'Mapped to ' + t.target + ' but held for pickup: turn the knob through the slider\'s current position to take over.']);
    } else if (t.target && t.waits) {
      out.push(['', t.waits + ' message' + (t.waits > 1 ? 's were' : ' was') + ' held for pickup before the knob took over ' + t.target + '.']);
    }
    if (t.maxLag > 50) {
      out.push(['warn', 'The page handled messages up to ' + Math.round(t.maxLag) + ' ms late. That is the browser being busy, not the controller: the slider moves in bursts.']);
    }
    return out;
  }

  // ---- drawing --------------------------------------------------------------

  function build() {
    const root = el('div');
    root.id = 'mididebug';
    root.hidden = true;

    const bar = el('div', 'mdbar');
    bar.append(el('h2', '', 'MIDI monitor'));
    bar.append(el('span', 'hint', 'Turn one knob slowly end to end. A healthy knob moves in steps of 1 to 3.'));
    const spacer = el('span', 'grow');
    const jl = el('label', 'hint', 'Jump size ');
    const jin = el('input');
    jin.type = 'number';
    jin.min = 2;
    jin.max = 127;
    jin.value = jumpSize;
    jin.title = 'A change this big in one message counts as a jump (out of 127)';
    jin.addEventListener('change', () => { jumpSize = Math.max(2, Math.min(127, parseInt(jin.value, 10) || 12)); jin.value = jumpSize; });
    jl.append(jin);
    const fpsEl = el('span', 'hint');
    const pause = el('button', 'btn sm', 'Pause');
    pause.addEventListener('click', () => {
      paused = !paused;
      pause.textContent = paused ? 'Resume' : 'Pause';
      pause.classList.toggle('on', paused);
    });
    const clear = el('button', 'btn sm', 'Clear');
    clear.addEventListener('click', reset);
    const copy = el('button', 'btn sm', 'Copy report');
    copy.title = 'Copy everything the monitor has seen, as text';
    copy.addEventListener('click', () => {
      const text = report();
      const done = () => { copy.textContent = 'Copied'; setTimeout(() => { copy.textContent = 'Copy report'; }, 1200); };
      const fallback = () => {
        const ta = el('textarea');
        ta.value = text;
        document.body.append(ta);
        ta.select();
        try { document.execCommand('copy'); done(); } catch (e) { /* nothing more to try */ }
        ta.remove();
      };
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(done, fallback);
      else fallback();
    });
    const close = el('button', 'btn sm', 'Close');
    close.addEventListener('click', () => MV.midiDebug.toggle(false));
    bar.append(spacer, fpsEl, jl, pause, clear, copy, close);

    const body = el('div', 'mdbody');
    const controls = el('div', 'mdcontrols');
    const empty = el('p', 'hint', 'Nothing received yet. Move a knob, fader or pad.');
    controls.append(empty);
    const logBox = el('div', 'mdlog');
    body.append(controls, logBox);

    root.append(bar, body);
    document.body.append(root);
    ui = { root, controls, logBox, empty, fpsEl };
  }

  function makeRow(t) {
    const row = el('div', 'mdrow');
    const name = el('div', 'mdname');
    name.append(el('b', '', t.name), el('span', '', t.port));
    const canvas = el('canvas');
    canvas.width = 320;
    canvas.height = 56;
    const stats = el('div', 'mdstats');
    const why = el('div', 'mdwhy');
    row.append(name, canvas, stats, why);
    ui.controls.append(row);
    t.row = { row, canvas, stats, why };
  }

  function drawTrace(t) {
    const c = t.row.canvas;
    const g = c.getContext('2d');
    const w = c.width;
    const h = c.height;
    g.clearRect(0, 0, w, h);
    const n = t.hist.length / 2;
    if (!n) return;
    const css = getComputedStyle(document.documentElement);
    const good = css.getPropertyValue('--accent2').trim() || '#3ff0d0';
    const bad = css.getPropertyValue('--accent').trim() || '#ff4fa3';
    const x = (i) => (n < 2 ? w / 2 : (i / (HIST - 1)) * (w - 4) + 2);
    const y = (v) => h - 3 - (v / t.scale) * (h - 6);
    g.lineWidth = 2;
    for (let i = 1; i < n; i++) {
      g.strokeStyle = t.hist[i * 2 + 1] ? bad : good;
      g.beginPath();
      g.moveTo(x(i - 1), y(t.hist[(i - 1) * 2]));
      g.lineTo(x(i), y(t.hist[i * 2]));
      g.stroke();
    }
    g.fillStyle = good;
    g.fillRect(x(n - 1) - 2, y(t.hist[(n - 1) * 2]) - 2, 4, 4);
  }

  function drawRow(t) {
    if (!t.row) makeRow(t);
    const r = t.row;
    let s = t.n + ' msg';
    if (t.continuous && t.last != null) {
      s = 'now ' + t.last + '   range ' + t.min + '–' + t.max + '   ' + t.n + ' msg   biggest step ' + Math.round(t.maxStep) +
        '   jumps ' + t.jumps + (t.repeats ? '   repeats ' + t.repeats : '');
    }
    // The control's name as the arrangement's lanes call it ('Mix Wave 2 Amount'), then its id.
    if (t.target) {
      const name = MV.arr && MV.arr.label ? MV.arr.label(t.target) : t.target;
      s += '   → ' + (name && name !== t.target ? name + ' (' + t.target + ')' : t.target);
    }
    r.stats.textContent = s;
    r.row.classList.toggle('jumpy', t.jumps > 0);
    r.why.textContent = '';
    for (const [cls, text] of verdict(t)) r.why.append(el('p', cls, text));
    if (t.continuous) drawTrace(t);
    else r.canvas.hidden = true;
  }

  function lineText(e) {
    const r = e.r;
    let s = ((r.time - t0) / 1000).toFixed(3).padStart(8) + '  ' + ('+' + Math.round(e.gap) + 'ms').padStart(8) + '  ' +
      r.port + '  ' + hex(r.bytes).padEnd(9) + ' ' + controlName(r);
    if (r.val != null) s += ' = ' + r.val;
    if (e.delta != null) s += '  (' + (e.delta > 0 ? '+' : '') + e.delta + ')';
    s += '  ' + ACTIONS[r.action];
    if (r.target && r.action !== 'unmapped') s += ' ' + r.target;
    if (r.out != null) s += ' ' + Math.round(r.out * 100) + '%';
    if (e.lag != null && e.lag > 20) s += '  late ' + Math.round(e.lag) + 'ms';
    if (e.jump) s += '  JUMP';
    return s;
  }

  function appendLine(e) {
    const box = ui.logBox;
    const stick = box.scrollTop + box.clientHeight >= box.scrollHeight - 30;
    box.append(el('div', e.jump ? 'jump' : '', lineText(e)));
    while (box.childElementCount > SHOW_LOG) box.firstElementChild.remove();
    if (stick) box.scrollTop = box.scrollHeight;
  }

  function reset() {
    tracks = new Map();
    log = [];
    clockCount = 0;
    t0 = null;
    lastTime = null;
    if (ui) {
      ui.logBox.textContent = '';
      ui.controls.textContent = '';
      ui.controls.append(ui.empty);
    }
  }

  let lastFrame = 0;
  function loop(now) {
    if (!open) return;
    if (lastFrame) fps += (1000 / Math.max(1, now - lastFrame) - fps) * 0.05;
    lastFrame = now;
    ui.fpsEl.textContent = Math.round(fps) + ' frames/s';
    redraw();
    requestAnimationFrame(loop);
  }

  function redraw() {
    if (!dirty || !ui) return;
    dirty = false;
    if (tracks.size) ui.empty.remove();
    // Every row is redrawn because one control's verdict can depend on another's.
    for (const t of tracks.values()) drawRow(t);
  }

  function report() {
    const lines = ['MIDI monitor report  ' + new Date().toISOString()];
    lines.push('Jump size ' + jumpSize + ' of 127. Page speed about ' + Math.round(fps) + ' frames/s. Clock messages: ' + clockCount + '.');
    lines.push('', 'INPUTS');
    for (const p of MV.midi.ports()) lines.push('  ' + p.port + (p.maker ? ' (' + p.maker + ')' : '') + (p.listen ? '' : '  [ignored]'));
    lines.push('', 'MAPPINGS');
    for (const m of MV.midi.mappings()) lines.push('  ' + m);
    lines.push('', 'CONTROLS');
    for (const t of tracks.values()) {
      let s = '  ' + t.port + ' · ' + t.name + ': ' + t.n + ' msg';
      if (t.continuous && t.last != null) {
        s += ', range ' + t.min + '-' + t.max + ', biggest step ' + Math.round(t.maxStep) + ', jumps ' + t.jumps + ', flips ' + t.flips +
          ', repeats ' + t.repeats + ', values seen ' + (t.seen.size >= 40 ? '40+' : Array.from(t.seen).sort((a, b) => a - b).join(' ')) +
          ', latest ' + Math.round(t.maxLag) + ' ms';
      }
      if (t.target) s += ', mapped to ' + t.target + ' (set ' + t.sets + ', held for pickup ' + t.waits + ')';
      lines.push(s);
      for (const [, text] of verdict(t)) lines.push('      ' + text);
    }
    lines.push('', 'LOG (last ' + Math.min(log.length, 400) + ' of ' + log.length + ')');
    lines.push('    time       gap  port  bytes  message  (change)  what the engine did');
    for (const e of log.slice(-400)) lines.push(lineText(e));
    return lines.join('\n');
  }

  MV.midiDebug = {
    get open() { return open; },

    toggle(on) {
      if (!ui) build();
      open = on == null ? !open : !!on;
      ui.root.hidden = !open;
      document.body.classList.toggle('monitor-open', open);
      if (open) {
        ui.logBox.textContent = '';
        for (const e of log.slice(-SHOW_LOG)) appendLine(e);
        ui.logBox.scrollTop = ui.logBox.scrollHeight;
        dirty = true;
        lastFrame = 0;
        requestAnimationFrame(loop);
      }
    },

    report,
    reset,
    redraw,

    // For tests: [{ name, jumps, flips, maxStep, verdicts: [text] }]
    summary() {
      return Array.from(tracks.values()).map((t) => ({
        name: t.port + ' ' + t.name, n: t.n, jumps: t.jumps, flips: t.flips, maxStep: Math.round(t.maxStep),
        verdicts: verdict(t).map((v) => v[1]),
      }));
    },
  };

  // Recording runs from page load, so the monitor can be opened after a jump happened.
  MV.midi.tap(record);
})();
