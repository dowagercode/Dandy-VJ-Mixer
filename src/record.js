// Record output: records the live picture (the main canvas) as you perform, with the
// song, an audio input or no sound. Independent of the arrangement export (export.js),
// and the two refuse to run together. Press once to start, again to stop and download.
(function () {
  const MV = (window.MV = window.MV || {});
  const P = { opt: (k, d) => MV.params.opt(k, d), setOpt: (k, v) => MV.params.setOpt(k, v), button: (id, f) => MV.params.button(id, f) };

  let job = null;     // { rec, picture, extra (stream of an audio input), file, began }
  let ui = null;
  let note = '';      // the last problem, shown in Setup and as the button's title
  let paintedAt = '';

  const pad = (n) => String(n).padStart(2, '0');
  function fileName() {
    const d = new Date();
    const base = (MV.audio.name || '').replace(/\.[^.\/]+$/, '') || 'mixer';
    return base + '_live_' + d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + '_' + pad(d.getHours()) + '-' + pad(d.getMinutes()) + '-' + pad(d.getSeconds());
  }
  function mode() { return P.opt('rec.audio', MV.audio.hasSong ? 'song' : 'none'); }
  function m_ss(ms) { const s = Math.floor(ms / 1000); return Math.floor(s / 60) + ':' + pad(s % 60); }

  function say(text) {
    note = text;
    if (ui) ui.note.textContent = text;
  }

  // Fill a menu with the audio inputs (Default first), choosing `want` if it is
  // there. Shared with the transient and pitch analysers' input (analysis.js).
  async function fillInputs(select, want) {
    if (!select || !navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return;
    let list = [];
    try { list = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput'); } catch (e) { return; }
    select.textContent = '';
    select.add(new Option('Default input', ''));
    list.forEach((d, i) => select.add(new Option(d.label || 'Input ' + (i + 1), d.deviceId)));
    select.value = list.some((d) => d.deviceId === want) ? want : '';
  }
  // The stream of an audio input as recorded: no echo cancelling, noise suppression
  // or gain riding. '' is the default input.
  function openInput(dev) {
    return navigator.mediaDevices.getUserMedia({
      audio: Object.assign({ echoCancellation: false, noiseSuppression: false, autoGainControl: false }, dev ? { deviceId: { exact: dev } } : {}),
    });
  }
  function fillDevices() { if (ui) return fillInputs(ui.device, P.opt('rec.device', '')); }

  function syncSetup() {
    if (!ui) return;
    ui.mode.value = mode();
    ui.device.hidden = ui.mode.value !== 'input';
  }

  function release(picture, extra) {
    for (const t of picture.getTracks()) t.stop();
    if (extra) for (const t of extra.getTracks()) t.stop();
  }

  MV.recorder = {
    get active() { return !!job; },
    last: null,   // { name, type, size, blob } of the newest recording
    get error() { return note; },
    fillInputs,
    openInput,

    init(o) {
      ui = o;
      if (!window.MediaRecorder) say('This browser cannot record video.');
      ui.mode.addEventListener('change', () => { P.setOpt('rec.audio', ui.mode.value); syncSetup(); if (ui.mode.value === 'input') fillDevices(); });
      ui.device.addEventListener('change', () => P.setOpt('rec.device', ui.device.value));
      if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) navigator.mediaDevices.addEventListener('devicechange', fillDevices);
      P.button('rec.out', () => this.toggle());
      syncSetup();
      fillDevices();
      this.paint(true);
    },

    toggle() { return job ? this.stop() : this.start(); },

    async start() {
      if (job) return false;
      say('');
      if (MV.exporter.active) { say('Stop the export first.'); this.paint(true); return false; }
      const canvas = document.getElementById('out');
      const pick = MV.exporter.pickType(canvas);
      if (!pick) { say('This browser cannot record video.'); this.paint(true); return false; }
      const j = (job = { began: performance.now(), file: fileName() + pick[1] }); // claimed at once, so a second press stops it
      const picture = canvas.captureStream(60);
      const tracks = [...picture.getVideoTracks()];
      let extra = null;
      this.paint(true);
      try {
        const m = mode();
        if (m === 'input') {
          extra = await openInput(P.opt('rec.device', ''));
          tracks.push(...extra.getAudioTracks());
          fillDevices(); // labels appear once the browser has allowed the input
        } else if (m === 'song' && MV.audio.hasSong) {
          tracks.push(...MV.audio.stream().getAudioTracks());
        }
        if (job !== j) { release(picture, extra); return false; } // stopped while waiting for the input
        // No sound (None, or Song with no song file): a silent audio track all the same.
        // A video-only MediaRecorder writes nothing until the canvas sends frames, and a
        // canvas that is not being composited (a headless browser, a covered window)
        // sends none, so the file came out empty; with audio it always has data.
        if (tracks.length === picture.getVideoTracks().length) {
          try { tracks.push(...MV.audio.silence().getAudioTracks()); } catch (e) { /* no Web Audio: picture only */ }
        }
        // MP4 if the browser can write it in any of export.js's types (no audio track: the video codec alone).
        const made = MV.exporter.makeRecorder(new MediaStream(tracks), { videoBitsPerSecond: 16e6, audioBitsPerSecond: 256e3 });
        const rec = made.rec;
        j.file = j.file.replace(/\.(mp4|webm)$/, '') + made.ext;
        if (made.webm) say(MV.exporter.WEBM_NOTE);
        const chunks = [];
        rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
        rec.onstop = () => {
          release(picture, extra);
          const blob = MV.exporter.finish(chunks, made);
          const saved = MV.exporter.named(j.file, blob);
          this.last = { name: saved, type: blob.type, size: blob.size, blob };
          MV.exporter.download(blob, saved);
        };
        j.rec = rec;
        j.video = picture.getVideoTracks()[0];
        rec.start(1000);
        return true;
      } catch (e) {
        if (job === j) job = null;
        release(picture, extra);
        say(e && e.name === 'NotAllowedError' ? 'Permission to use the audio input was denied.' : 'Could not record: ' + ((e && e.message) || e));
        this.paint(true);
        return false;
      }
    },

    stop() {
      if (!job) return;
      const j = job;
      job = null;
      if (j.rec && j.rec.state !== 'inactive') j.rec.stop();
      this.paint(true);
    },

    // Once per display frame: the button's look and elapsed time.
    // A still picture sends no frames by itself; ask for one each time so the file never comes out empty.
    tick() {
      if (job && job.video && job.video.requestFrame) job.video.requestFrame();
      this.paint(false);
    },

    paint(force) {
      if (!ui) return;
      const text = job ? m_ss(performance.now() - job.began) : 'Rec out';
      const key = (job ? 'on ' : 'off ') + text + note;
      if (!force && key === paintedAt) return;
      paintedAt = key;
      ui.button.classList.toggle('on', !!job);
      ui.button.lastElementChild.textContent = text;
      ui.button.title = job ? 'Recording ' + job.file + ': click to stop and save (Shift-R)'
        : note || 'Record output: record the picture as you perform (Shift-R)';
    },
  };
})();
