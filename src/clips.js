// Clip players: four channels, each with its own video, loop region, speed,
// colour adjustments, level, blend mode and effects. The strips under the picture
// are built here; a clip's effect and colour sliders live in the inspector
// (main.js); fx.js does the drawing.
//
// Every video file that has been loaded stays in a pool, keyed by file name, so the
// arrangement (arrange.js) can put any of them on any channel at any point in the
// song. A channel is either played by hand, or told what to show by the arrangement
// through ch.follow.
(function () {
  const MV = window.MV;
  const P = MV.params;

  const N = 4;
  // Order must match the blend() function in fx.js.
  const BLENDS = ['Normal', 'Add', 'Screen', 'Multiply', 'Difference', 'Lighten', 'Darken'];
  const MIN_LOOP = 0.1; // seconds

  const chans = [];
  const pool = new Map(); // file name -> { name, url, error, videos: [one per channel, made when needed] }
  const blank = document.createElement('video');
  let fx = null;
  let running = () => true;

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function stamp(t) {
    if (!isFinite(t) || t < 0) t = 0;
    const m = Math.floor(t / 60);
    const s = t - m * 60;
    return m + ':' + (s < 10 ? '0' : '') + s.toFixed(1);
  }

  function dur(ch) {
    const d = ch.video.duration;
    return ch.clip && isFinite(d) && d > 0 ? d : 0;
  }

  function outPoint(ch) { return ch.out == null ? dur(ch) : ch.out; }

  // ---- the pool -------------------------------------------------------------

  // Each channel gets its own player for a clip, so one clip can sit on two
  // channels at different positions.
  function videoFor(entry, i) {
    if (entry.videos[i]) return entry.videos[i];
    const v = document.createElement('video');
    v.muted = true;
    v.playsInline = true;
    v.preload = 'auto';
    v.addEventListener('loadedmetadata', () => MV.clips.repaint());
    v.addEventListener('error', () => {
      entry.error = 'cannot play ' + entry.name;
      MV.clips.repaint();
    });
    v.src = entry.url;
    entry.videos[i] = v;
    return v;
  }

  function addToPool(file) {
    let entry = pool.get(file.name);
    if (entry) {
      // Same name loaded again: the new file replaces the old one everywhere.
      for (const v of entry.videos) if (v) { v.pause(); v.removeAttribute('src'); v.load(); }
      URL.revokeObjectURL(entry.url);
      entry.url = URL.createObjectURL(file);
      entry.error = '';
      entry.videos = [];
      for (const ch of chans) {
        if (ch.clip === entry) { ch.clip = null; show(ch, entry); }
      }
    } else {
      entry = { name: file.name, url: URL.createObjectURL(file), error: '', videos: [] };
      pool.set(file.name, entry);
    }
    return entry;
  }

  // Put a pool clip (or nothing) on a channel.
  function show(ch, entry) {
    if (ch.clip === entry) return;
    if (ch.clip) ch.video.pause();
    ch.clip = entry;
    ch.video = entry ? videoFor(entry, ch.i) : blank;
    fx.setVideo(ch.i, entry ? ch.video : null);
    paint(ch);
  }

  // ---- actions --------------------------------------------------------------

  // A person did something to this clip player; the arrangement records from here on.
  function touch(ch) {
    if (MV.clips.onTouch) MV.clips.onTouch(ch.i);
  }

  function load(ch, file) {
    const entry = addToPool(file);
    show(ch, entry);
    ch.playing = true;
    ch.in = 0;
    ch.out = null;
    touch(ch);
    paint(ch);
  }

  function eject(ch) {
    show(ch, null);
    ch.playing = false;
    ch.in = 0;
    ch.out = null;
    touch(ch);
    paint(ch);
  }

  function restart(ch) {
    if (!dur(ch)) return;
    ch.video.currentTime = ch.in;
    touch(ch);
  }

  function togglePlay(ch) {
    if (!ch.clip) return;
    ch.playing = !ch.playing;
    // Pressing Play on a clip that ran to its end starts it over.
    if (ch.playing && dur(ch) && (ch.video.ended || ch.video.currentTime >= outPoint(ch) - 0.02)) ch.video.currentTime = ch.in;
    touch(ch);
    paint(ch);
  }

  function toggleOpt(ch, name, def) {
    P.setOpt(ch.id + '.' + name, !P.opt(ch.id + '.' + name, def));
    if (name === 'loop') touch(ch);
    paint(ch);
  }

  function setIn(ch) {
    const d = dur(ch);
    if (!d) return;
    ch.in = Math.min(ch.video.currentTime, d - MIN_LOOP);
    if (outPoint(ch) < ch.in + MIN_LOOP) ch.out = null;
    touch(ch);
    paint(ch);
  }

  function setOut(ch) {
    const d = dur(ch);
    if (!d) return;
    const t = ch.video.currentTime;
    ch.out = t >= d - 0.02 ? null : t;
    if (outPoint(ch) < ch.in + MIN_LOOP) ch.in = 0;
    if (outPoint(ch) < MIN_LOOP) ch.out = null;
    touch(ch);
    paint(ch);
  }

  function wholeClip(ch) {
    ch.in = 0;
    ch.out = null;
    touch(ch);
    paint(ch);
  }

  function rate(ch) { return Math.pow(2, P.values[ch.id + '.speed']); }

  // ---- once per display frame -----------------------------------------------

  function tick(ch) {
    ch.blank = false;
    if (ch.follow) { followTick(ch, ch.follow); return; }
    if (!ch.clip) return;
    const v = ch.video;
    const d = dur(ch);
    const loop = P.opt(ch.id + '.loop', true);

    if (d) {
      const a = ch.in;
      const b = outPoint(ch);
      const whole = a <= 0 && ch.out == null;
      // The browser loops a whole clip more smoothly than a seek can.
      v.loop = loop && whole;
      const t = v.currentTime;
      if (loop && !whole) {
        if (!v.seeking && (t >= b || t < a - 0.05 || v.ended)) v.currentTime = a;
      } else if (!loop && ch.playing && !v.seeking && (v.ended || (ch.out != null && t >= b))) {
        ch.playing = false; // played through once: hold the last frame
        paint(ch);
      }
    }

    const r = rate(ch);
    if (Math.abs(v.playbackRate - r) > 0.001) v.playbackRate = r;

    const want = ch.playing && running();
    if (want && v.paused) {
      if (v.ended) v.currentTime = ch.in;
      v.play().catch(() => {});
    } else if (!want && !v.paused) {
      v.pause();
    }

    ch.ui.strip.classList.toggle('held', ch.playing && !running());
    ch.ui.strip.classList.remove('following');
    paintHead(ch);
  }

  // The arrangement says what this channel shows right now:
  //   { blank } or { entry, in, out, loop, rate, pos, run }
  function followTick(ch, f) {
    ch.ui.strip.classList.add('following');
    ch.ui.strip.classList.remove('held');
    if (f.blank) {
      ch.blank = true;
      if (ch.clip && !ch.video.paused) ch.video.pause();
      return;
    }
    show(ch, f.entry);
    const v = ch.video;
    const d = dur(ch);
    if (!d) return;
    const out = f.out >= d - 0.02 ? null : f.out;
    if (ch.in !== f.in || ch.out !== out) {
      ch.in = f.in;
      ch.out = out;
      paint(ch);
    }
    const whole = f.loop && f.in <= 0 && out == null;
    v.loop = whole;
    const want = f.run && f.rate > 0;
    if (f.rate > 0 && Math.abs(v.playbackRate - f.rate) > 0.001) v.playbackRate = f.rate;
    let off = Math.abs(v.currentTime - f.pos);
    if (f.loop) off = Math.min(off, Math.abs(f.out - f.in - off)); // just either side of the loop point is not "off"
    if (!v.seeking && off > (want ? 0.15 : 0.03)) v.currentTime = f.pos;
    if (want && v.paused) v.play().catch(() => {});
    else if (!want && !v.paused) v.pause();
    paintHead(ch);
  }

  function paintHead(ch) {
    const d = dur(ch);
    if (!d) return;
    ch.ui.head.style.left = (ch.video.currentTime / d) * 100 + '%';
    ch.ui.time.textContent = stamp(ch.video.currentTime) + ' / ' + stamp(d);
  }

  // Redraw the parts of a strip that only change on a click.
  function paint(ch) {
    const ui = ch.ui;
    const d = dur(ch);
    ui.strip.classList.toggle('empty', !ch.clip);
    ui.name.textContent = ch.error || ch.name || 'empty';
    ui.name.title = ch.error || ch.name || '';
    ui.name.classList.toggle('err', !!ch.error);
    ui.play.textContent = ch.playing ? 'Pause' : 'Play';
    ui.play.classList.toggle('on', ch.playing);
    ui.loop.classList.toggle('on', P.opt(ch.id + '.loop', true));
    ui.fx.classList.toggle('on', P.opt(ch.id + '.fx', false));
    ui.blend.value = P.opt(ch.id + '.blend', 0);
    const whole = ch.in <= 0 && ch.out == null;
    ui.region.hidden = whole || !d;
    if (d && !whole) {
      ui.region.style.left = (ch.in / d) * 100 + '%';
      ui.region.style.width = ((outPoint(ch) - ch.in) / d) * 100 + '%';
    }
    ui.setIn.classList.toggle('on', ch.in > 0);
    ui.setOut.classList.toggle('on', ch.out != null);
    ui.setIn.title = 'Start the loop here' + (ch.in > 0 ? ' (now ' + stamp(ch.in) + ')' : '');
    ui.setOut.title = 'End the loop here' + (ch.out != null ? ' (now ' + stamp(ch.out) + ')' : '');
    if (!d) {
      ui.head.style.left = '0%';
      ui.time.textContent = ch.clip && !ch.error ? 'loading…' : '–';
    }
  }

  // ---- strips ---------------------------------------------------------------

  function build(i, pane) {
    const n = i + 1;
    const id = 'c' + n;

    const ch = {
      i, id, clip: null, video: blank, playing: false, in: 0, out: null, follow: null, blank: false, ui: {}, state: {},
      get loaded() { return !!this.clip; },
      get name() { return this.clip ? this.clip.name : ''; },
      get error() { return this.clip ? this.clip.error : ''; },
    };

    const pct = (v) => Math.round(v * 100) + '%';
    P.define({ id: id + '.level', label: 'Level', min: 0, max: 1, def: n === 1 ? 1 : 0.5, fmt: pct });
    P.define({ id: id + '.speed', label: 'Speed', min: -2, max: 2, def: 0, fmt: (v) => '×' + Math.pow(2, v).toFixed(2) });
    P.define({ id: id + '.bright', label: 'Brightness', min: 0, max: 2, def: 1, fmt: pct });
    P.define({ id: id + '.contrast', label: 'Contrast', min: 0, max: 2, def: 1, fmt: pct });
    P.define({ id: id + '.sat', label: 'Saturation', min: 0, max: 2, def: 1, fmt: pct });
    P.define({ id: id + '.hue', label: 'Hue', min: -0.5, max: 0.5, def: 0, fmt: (v) => Math.round(v * 360) + '°' });

    P.button(id + '.play', () => togglePlay(ch));
    P.button(id + '.restart', () => restart(ch));
    P.button(id + '.loop', () => toggleOpt(ch, 'loop', true));
    P.button(id + '.fx', () => toggleOpt(ch, 'fx', false));

    const ui = ch.ui;
    const strip = (ui.strip = el('div', 'strip empty'));
    strip.dataset.ch = i;

    // name, load, remove
    const head = el('div', 'shead');
    ui.name = el('span', 'name', 'empty');
    const loadBtn = el('button', 'btn sm', 'Load…');
    const file = el('input');
    file.type = 'file';
    file.accept = 'video/*';
    file.multiple = true;
    file.hidden = true;
    loadBtn.addEventListener('click', () => file.click());
    file.addEventListener('change', () => {
      MV.clips.addFiles(Array.from(file.files), i);
      file.value = '';
    });
    const ejectBtn = el('button', 'btn sm eject', '×');
    ejectBtn.title = 'Take this clip off the channel';
    ejectBtn.setAttribute('aria-label', 'Remove clip ' + n);
    ejectBtn.addEventListener('click', () => eject(ch));
    head.append(el('span', 'num', String(n)), ui.name, loadBtn, ejectBtn, file);

    // position bar with the loop region
    const scrub = el('div', 'scrub');
    scrub.title = 'Drag to move through the clip. Shift-drag to mark a loop.';
    ui.region = el('i', 'region');
    ui.region.hidden = true;
    ui.head = el('i', 'head');
    scrub.append(ui.region, ui.head);
    let drag = null;
    const frac = (e) => {
      const r = scrub.getBoundingClientRect();
      return P.clamp((e.clientX - r.left) / r.width, 0, 1);
    };
    const move = (e) => {
      const d = dur(ch);
      if (!d) return;
      const f = frac(e);
      if (drag.shift) {
        const a = Math.min(drag.f0, f) * d;
        const b = Math.max(drag.f0, f) * d;
        if (b - a >= MIN_LOOP) {
          ch.in = a;
          ch.out = b >= d - 0.02 ? null : b;
          paint(ch);
        }
      } else {
        ch.video.currentTime = f * d;
      }
      touch(ch);
    };
    scrub.addEventListener('pointerdown', (e) => {
      if (!dur(ch)) return;
      scrub.setPointerCapture(e.pointerId);
      drag = { shift: e.shiftKey, f0: frac(e) };
      move(e);
    });
    scrub.addEventListener('pointermove', (e) => { if (drag) move(e); });
    scrub.addEventListener('pointerup', () => { drag = null; });
    scrub.addEventListener('pointercancel', () => { drag = null; });
    ui.time = el('div', 'stime', '–');

    // player buttons
    const btns = el('div', 'sbtns');
    const button = (label, title, fn, learnId) => {
      const b = el('button', 'btn sm', label);
      b.title = title;
      b.addEventListener('click', fn);
      btns.append(b);
      if (learnId) btns.append(P.learnDot(learnId, 'clip ' + n + ' ' + label.toLowerCase()));
      return b;
    };
    ui.play = button('Play', 'Play / pause this clip', () => togglePlay(ch), id + '.play');
    button('Start', 'Jump back to the start of the loop', () => restart(ch), id + '.restart');
    ui.loop = button('Loop', 'Loop on: repeat. Loop off: play once and hold the last frame.', () => toggleOpt(ch, 'loop', true), id + '.loop');
    ui.setIn = button('In', 'Start the loop here', () => setIn(ch));
    ui.setOut = button('Out', 'End the loop here', () => setOut(ch));
    button('All', 'Loop the whole clip again', () => wholeClip(ch));

    // into the mix
    const route = el('div', 'sroute');
    const blend = el('select');
    blend.title = 'How this clip is laid over the clips before it';
    blend.setAttribute('aria-label', 'Clip ' + n + ' blend mode');
    BLENDS.forEach((name, k) => blend.add(new Option(name, k)));
    blend.addEventListener('change', () => P.setOpt(id + '.blend', parseInt(blend.value, 10)));
    ui.blend = blend;
    ui.fx = el('button', 'btn sm fxbtn', 'Feedback');
    ui.fx.title = 'Switch this clip\'s own Feedback effect on or off. Its settings are in the inspector.';
    ui.fx.addEventListener('click', () => toggleOpt(ch, 'fx', false));
    route.append(blend, ui.fx, P.learnDot(id + '.fx', 'clip ' + n + ' feedback'));

    strip.append(head, scrub, ui.time, btns, route, P.row(id + '.level'));
    pane.append(strip);
    // Clicking anywhere on a strip opens that clip's effects in the inspector.
    strip.addEventListener('pointerdown', () => { if (MV.clips.onSelect) MV.clips.onSelect(i); }, true);

    paint(ch);
    return ch;
  }

  MV.clips = {
    count: N,
    blends: BLENDS,
    pool,
    onTouch: null,  // (channel index) a person operated that clip player
    onSelect: null, // (channel index) a strip was clicked

    // opts: { fx, pane, running() } — running() says whether the transport lets clips run.
    init(opts) {
      fx = opts.fx;
      running = opts.running;
      for (let i = 0; i < N; i++) chans.push(build(i, opts.pane));
    },

    any() { return chans.some((c) => c.clip); },

    // Put video files on channels: the first on `start` if given, the rest (or all)
    // on empty channels. When every channel is full the last one is replaced.
    addFiles(files, start) {
      let first = true;
      for (const file of files) {
        let ch = null;
        if (first && start != null) ch = chans[start];
        if (!ch) ch = chans.find((c) => !c.clip) || chans[N - 1];
        first = false;
        load(ch, file);
      }
    },

    tick() { for (const ch of chans) tick(ch); },

    // What fx.frame() needs for each channel.
    state() {
      return chans.map((ch) => {
        const s = ch.state;
        const v = P.values;
        s.level = ch.blank ? 0 : v[ch.id + '.level'];
        s.mode = P.opt(ch.id + '.blend', 0);
        s.fx = P.opt(ch.id + '.fx', false);
        s.bright = v[ch.id + '.bright'];
        s.contrast = v[ch.id + '.contrast'];
        s.sat = v[ch.id + '.sat'];
        s.hue = v[ch.id + '.hue'];
        return s;
      });
    },

    // What a channel is doing right now, in the terms the arrangement records.
    // rate 0 means paused. ready is false until the clip's length is known.
    describe(i) {
      const ch = chans[i];
      const d = dur(ch);
      if (!d || ch.error) return { ready: false };
      return {
        ready: true,
        clip: ch.name,
        rate: ch.playing ? rate(ch) : 0,
        loop: !!P.opt(ch.id + '.loop', true),
        in: ch.in,
        out: outPoint(ch),
        time: ch.video.currentTime,
        seeking: ch.video.seeking,
      };
    },

    // Get a clip's player for a channel loading ahead of the moment it is needed.
    prepare(name, i, time) {
      const entry = pool.get(name);
      if (!entry || entry.error || entry.videos[i]) return;
      videoFor(entry, i).currentTime = time;
    },

    repaint() { for (const ch of chans) paint(ch); },

    channel(i) { return chans[i]; },
    // For tests.
    setIn(i) { setIn(chans[i]); },
    setOut(i) { setOut(chans[i]); },
    eject(i) { eject(chans[i]); },
  };
})();
