// Video export: plays a stretch of the song (or of the silent clock, with no song) and records the picture and the
// sound into a video file as it goes. It runs in real time (a 3-minute song takes
// 3 minutes) and records what the screen shows, so the tab has to stay in front.
// A frame-exact offline render is a later step.
(function () {
  const MV = (window.MV = window.MV || {});

  // What MediaRecorder is asked to write, best first. MP4 (H.264 + AAC) opens everywhere,
  // QuickTime included: a few H.264 profiles (High, Main, Baseline, then in-band avc3) in
  // case a browser takes one and not another, then Opus in MP4, then whatever MP4 the
  // browser chooses. WebM only if no MP4 works at all (the UI says so then).
  const TYPES = [
    'video/mp4;codecs=avc1.640028,mp4a.40.2',
    'video/mp4;codecs=avc1.4d002a,mp4a.40.2',
    'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
    'video/mp4;codecs=avc3.640028,mp4a.40.2',
    'video/mp4;codecs=avc1.640028,opus',
    'video/mp4;codecs=avc1,opus',
    'video/mp4',
    'video/webm;codecs=vp9,opus',
    'video/webm',
  ];
  const extOf = (mime) => (/^video\/webm/i.test(mime) ? '.webm' : '.mp4');
  const containerOf = (mime) => (extOf(mime) === '.mp4' ? 'video/mp4' : 'video/webm');
  const videoOnly = (mime) => mime.replace(/,\s*(mp4a[^,;]*|opus)/i, '');
  const supported = () => (window.MediaRecorder ? TYPES.filter((t) => MediaRecorder.isTypeSupported(t)) : []);

  // The type it would write: [mime, '.mp4' | '.webm'], or nothing if the browser cannot record.
  function pickType(canvas) {
    const t = canvas && canvas.captureStream && supported()[0];
    return t && [t, extOf(t)];
  }
  // A MediaRecorder for stream: each type the browser claims in turn, until one
  // constructs (a codec string can pass isTypeSupported and still be refused here).
  // With no audio track the audio codec is left out. Gives { rec, mime, ext, webm }.
  function makeRecorder(stream, opts) {
    const audio = stream.getAudioTracks().length > 0;
    let err = null;
    for (const t of supported()) {
      const mime = audio ? t : videoOnly(t);
      try {
        const rec = new MediaRecorder(stream, Object.assign({ mimeType: mime }, opts));
        return { rec, mime, ext: extOf(mime), webm: extOf(mime) === '.webm' };
      } catch (e) { err = e; }
    }
    throw err || new Error('This browser cannot record video.');
  }
  // The finished file: typed by the container MediaRecorder actually wrote (its mimeType
  // once started, else what was asked), so a .mp4 name is never given WebM bytes unnoticed.
  function finish(chunks, r) {
    return new Blob(chunks, { type: containerOf(r.rec.mimeType || r.mime) });
  }
  // file with the extension of what blob really is.
  const named = (file, blob) => file.replace(/\.(mp4|webm)$/, '') + extOf(blob.type);
  const WEBM_NOTE = 'This browser cannot write MP4, so the file is WebM.';

  const PREROLL = 600; // ms for the clips to reach their starting frames before recording

  let job = null;

  // Shared with the live recorder (record.js), as are pickType, makeRecorder, finish and named.
  function download(blob, file) {
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = file;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 10000);
  }

  function stamp(t) {
    return Math.floor(t / 60) + '-' + String(Math.floor(t % 60)).padStart(2, '0');
  }

  MV.exporter = {
    pickType,
    makeRecorder,
    finish,
    named,
    download,
    WEBM_NOTE,
    get active() { return job; },
    last: null,   // { name, type, size, blob } of the newest export
    error: '',

    // Record song time a..b. name: file name without extension.
    start(a, b, name, whole) {
      this.error = '';
      if (job || !(b > a)) return false; // with no song file, on the silent clock with silence
      if (MV.recorder && MV.recorder.active) { this.error = 'Stop Record output first.'; return false; }
      const canvas = document.getElementById('out');
      const pick = pickType(canvas);
      if (!pick) { this.error = 'This browser cannot record video.'; return false; }
      const picture = canvas.captureStream(60);
      const stream = new MediaStream([...picture.getVideoTracks(), ...MV.audio.stream().getAudioTracks()]);
      let made;
      try { made = makeRecorder(stream, { videoBitsPerSecond: 16e6, audioBitsPerSecond: 256e3 }); } catch (e) {
        for (const t of picture.getTracks()) t.stop();
        this.error = 'Could not record: ' + ((e && e.message) || e);
        return false;
      }
      const rec = made.rec;
      const chunks = [];
      const file = name + (whole ? '' : '_' + stamp(a) + '_to_' + stamp(b)) + made.ext;
      rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
      rec.onstop = () => {
        for (const t of picture.getTracks()) t.stop();
        const blob = finish(chunks, made);
        const saved = named(file, blob);
        this.last = { name: saved, type: blob.type, size: blob.size, blob };
        download(blob, saved);
      };
      MV.audio.pause();
      MV.audio.seek(a);
      MV.mixer.fx.clear();
      // The file is the song at its own speed: the transport speed is 1× while exporting and comes back after.
      const speed = MV.audio.speed;
      MV.audio.setSpeed(1);
      job = { a, b, rec, file, speed, webm: made.webm, running: false, began: performance.now(), video: picture.getVideoTracks()[0] };
      return true;
    },

    stop() {
      if (!job) return;
      const j = job;
      job = null;
      MV.audio.pause();
      MV.audio.setSpeed(j.speed);
      if (j.running) j.rec.stop();
    },

    // Once per display frame.
    tick() {
      if (!job) return;
      // As in record.js: a still picture sends no frames by itself, so ask for one each frame.
      if (job.running && job.video && job.video.requestFrame) job.video.requestFrame();
      if (!job.running) {
        if (performance.now() - job.began < PREROLL) return;
        job.rec.start(1000);
        job.running = true;
        MV.audio.play();
        return;
      }
      // Done at the end of the stretch, at the end of the song, or if someone pressed pause.
      if (MV.audio.time >= job.b - 0.005 || !MV.audio.playing) this.stop();
    },
  };
})();
