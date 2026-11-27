// Keeps the picture running while the tab is hidden or its window covered.
//
// The browser stops requestAnimationFrame in a hidden tab, so the frame loop,
// the Output window's stream, recordings and the Push screen would all freeze.
// Timers on the page are throttled there too (to once a second, then less), but
// a worker's timers are not, so a small worker ticks about 60 times a second and,
// whenever the page is hidden and the browser's own frames have stopped coming,
// the page draws a frame on that tick instead. When the tab is shown again requestAnimationFrame takes
// over by itself.
(function () {
  const MV = (window.MV = window.MV || {});
  const GAP_MS = 50; // no browser frame for this long: the worker's ticks draw

  let lastFrame = performance.now();
  let worker = null;
  let ticks = 0;

  MV.keepalive = {
    // The frame loop calls this on every frame the browser gives it.
    frame() { lastFrame = performance.now(); },

    // tick(now) draws one frame without scheduling another.
    start(tick) {
      if (worker || !window.Worker) return;
      const code = 'setInterval(function () { postMessage(0); }, 1000 / 60);';
      try {
        // A blob worker, so it also starts from a page opened as a file.
        const url = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
        worker = new Worker(url);
        URL.revokeObjectURL(url);
      } catch (e) {
        worker = null;
        return;
      }
      worker.onmessage = () => {
        // Only for a hidden tab or covered window: a visible page that is merely
        // slow must not get extra frames on top of its own (that only adds load).
        if (document.visibilityState === 'visible') return;
        const now = performance.now();
        if (now - lastFrame < GAP_MS) return;
        ticks++;
        tick(now);
      };
    },

    // For tests: frames drawn by the worker so far.
    get ticks() { return ticks; },
    get running() { return !!worker; },
  };
})();
