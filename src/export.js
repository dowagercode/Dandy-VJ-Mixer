// Video export: plays a stretch of the song (or of the silent clock, with no song) and records the picture and the
// sound into a video file as it goes. It runs in real time (a 3-minute song takes
// 3 minutes) and records what the screen shows, so the tab has to stay in front.
// A frame-exact offline render is a later step.
(function () {
  const MV = (window.MV = window.MV || {});

  // First one the browser can write wins. MP4 opens everywhere; WebM is the fallback.
  const TYPES = [
    ['video/mp4;codecs=avc1.640028,mp4a.40.2', '.mp4'],
    ['video/mp4', '.mp4'],
    ['video/webm;codecs=vp9,opus', '.webm'],
    ['video/webm', '.webm'],
  ];
  const PREROLL = 600; // ms for the clips to reach their starting frames before recording

  let job = null;

  // Shared with the live recorder (record.js).
  function pickType(canvas) {
    return window.MediaRecorder && canvas.captureStream && TYPES.find((t) => MediaRecorder.isTypeSupported(t[0]));
  }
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
    download,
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
      const rec = new MediaRecorder(stream, { mimeType: pick[0], videoBitsPerSecond: 16e6, audioBitsPerSecond: 256e3 });
      const chunks = [];
      const file = name + (whole ? '' : '_' + stamp(a) + '_to_' + stamp(b)) + pick[1];
      rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
      rec.onstop = () => {
        for (const t of picture.getTracks()) t.stop();
        const blob = new Blob(chunks, { type: pick[0].split(';')[0] });
        this.last = { name: file, type: blob.type, size: blob.size, blob };
        download(blob, file);
      };
      MV.audio.pause();
      MV.audio.seek(a);
      MV.mixer.fx.clear();
      // The file is the song at its own speed: the transport speed is 1× while exporting and comes back after.
      const speed = MV.audio.speed;
      MV.audio.setSpeed(1);
      job = { a, b, rec, file, speed, running: false, began: performance.now(), video: picture.getVideoTracks()[0] };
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
