// Output window: the picture in a window of its own, to put fullscreen on a
// projector or second monitor while the mixer stays on this screen.
//
// The window is an empty popup filled in from here (an about:blank page shares
// this page's origin, even when the page is a file://). It shows a live stream of
// the main canvas, so the main picture keeps rendering: it is the source.
(function () {
  const MV = (window.MV = window.MV || {});
  const NAME = 'mv-output';
  const HINT = 'Double-click or F: fullscreen';

  let canvas = null;
  let stream = null;
  let win = null;
  let watch = 0;
  let details = null; // the Window Management API's screen list, once allowed
  let noteTimer = 0;
  const ui = {};

  // One capture of the canvas, shared by every opening of the window. Video export
  // makes its own, because it stops its tracks when it is done.
  function picture() {
    if (!stream || !stream.getVideoTracks().some((t) => t.readyState === 'live')) stream = canvas.captureStream(60);
    return stream;
  }

  function isOpen() { return !!win && !win.closed; }

  function say(text) {
    if (!ui.note) return;
    ui.note.textContent = text;
    clearTimeout(noteTimer);
    noteTimer = setTimeout(() => { ui.note.textContent = ''; }, 8000);
  }

  function paint() {
    if (ui.button) ui.button.classList.toggle('on', isOpen());
  }

  // Fill the popup: black, the picture filling it, a hint that fades.
  function build(w) {
    const d = w.document;
    d.title = 'Output';
    if (!d.head) d.documentElement.prepend(d.createElement('head'));
    if (!d.body) d.documentElement.append(d.createElement('body'));
    d.head.textContent = '';
    d.body.textContent = '';
    const style = d.createElement('style');
    style.textContent = [
      'html, body { margin: 0; height: 100%; background: #000; overflow: hidden; }',
      'video { width: 100%; height: 100%; object-fit: contain; display: block; background: #000; }',
      ':fullscreen, :fullscreen video { cursor: none; }',
      '.hint { position: fixed; left: 0; right: 0; bottom: 16px; text-align: center; color: #8d879b;',
      '  font: 13px/1.4 ui-monospace, "SF Mono", Menlo, monospace; transition: opacity .6s; pointer-events: none; }',
      '.hint.gone { opacity: 0; }',
    ].join('\n');
    d.head.append(style);
    const v = d.createElement('video');
    v.autoplay = true;
    v.muted = true;
    v.playsInline = true;
    v.setAttribute('playsinline', '');
    v.srcObject = picture();
    const hint = d.createElement('div');
    hint.className = 'hint';
    hint.textContent = HINT;
    d.body.append(v, hint);
    if (v.play) v.play().catch(() => {});

    const full = () => {
      if (d.fullscreenElement) d.exitFullscreen().catch(() => {});
      else d.documentElement.requestFullscreen().catch(() => {});
    };
    d.addEventListener('dblclick', full);
    d.addEventListener('keydown', (e) => { if (e.key === 'f' || e.key === 'F') full(); });
    let t = 0;
    const show = () => {
      hint.classList.remove('gone');
      w.clearTimeout(t);
      t = w.setTimeout(() => hint.classList.add('gone'), 2000);
    };
    d.addEventListener('mousemove', show);
    show();
    w._mvHint = hint;
  }

  function open() {
    if (isOpen()) { win.focus(); return win; }
    let w = null;
    try { w = window.open('', NAME, 'popup,width=960,height=540'); } catch (e) { w = null; }
    if (!w) {
      say('The browser blocked the output window: allow pop-ups for this page.');
      return null;
    }
    win = w;
    try { build(w); } catch (e) { say('Could not fill the output window: ' + e.message); }
    // Closing the window is only noticed by looking.
    clearInterval(watch);
    watch = setInterval(() => { if (!isOpen()) close(); }, 500);
    paint();
    return w;
  }

  function close() {
    clearInterval(watch);
    if (win && !win.closed) { try { win.close(); } catch (e) { /* not ours to close */ } }
    win = null;
    // Nobody is watching: stop capturing until the window opens again.
    if (stream) for (const t of stream.getTracks()) t.stop();
    stream = null;
    paint();
  }

  // ---- fullscreen on a chosen screen (Window Management API) ------------------

  function screenName(s, i) {
    return (s.label || 'Screen ' + (i + 1)) + ' ' + s.width + '×' + s.height + (s.isPrimary ? ' (main)' : '');
  }

  function fillScreens() {
    const sel = ui.screens;
    sel.textContent = '';
    sel.add(new Option('Fullscreen on…', ''));
    if (!details) sel.add(new Option('Find screens…', 'find'));
    else details.screens.forEach((s, i) => sel.add(new Option(screenName(s, i), String(i))));
    sel.value = '';
  }

  async function findScreens() {
    try {
      details = await window.getScreenDetails();
    } catch (e) {
      say('No permission to see the screens. Drag the output window there and double-click it.');
      return;
    }
    details.addEventListener('screenschange', fillScreens);
    fillScreens();
  }

  // Called straight from the menu choice, so the browser sees a user gesture. If it
  // still says no, the window is moved to that screen to be double-clicked there.
  async function fullscreenOn(i) {
    const s = details && details.screens[i];
    if (!s) return;
    const w = open();
    if (!w) return;
    const name = screenName(s, i);
    try {
      await w.document.documentElement.requestFullscreen({ screen: s });
      say('Fullscreen on ' + name + '. Esc in that window leaves it.');
    } catch (e) {
      try {
        w.moveTo(s.availLeft, s.availTop);
        w.resizeTo(s.availWidth, s.availHeight);
      } catch (err) { /* the browser may refuse to move it */ }
      say('Moved the output window to ' + name + ': double-click it to go fullscreen.');
    }
  }

  MV.output = {
    // opts: { canvas, button, screens (a select), note (a span for messages) }
    init(opts) {
      canvas = opts.canvas;
      Object.assign(ui, opts);
      if (ui.button) ui.button.addEventListener('click', () => this.toggle());
      if (ui.screens && 'getScreenDetails' in window) {
        ui.screens.hidden = false;
        fillScreens();
        ui.screens.addEventListener('change', () => {
          const v = ui.screens.value;
          ui.screens.value = '';
          if (v === 'find') findScreens();
          else if (v !== '') fullscreenOn(parseInt(v, 10));
        });
      }
      // The window outlives a reload of this page, but its picture stops: say so there.
      window.addEventListener('pagehide', () => {
        if (!isOpen()) return;
        try {
          const h = win._mvHint;
          h.textContent = 'The mixer page was closed or reloaded: press Output window there to reconnect.';
          h.classList.remove('gone');
        } catch (e) { /* already gone */ }
      });
      paint();
    },
    open,
    close,
    toggle() { if (isOpen()) close(); else open(); },
    get isOpen() { return isOpen(); },
    get window() { return isOpen() ? win : null; },
    stream: picture,
  };
})();
