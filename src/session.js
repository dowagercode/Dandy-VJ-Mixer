// New: start over completely, like Live's New Live Set.
//
//   MV.session.ask()        the confirm dialog (the ⋯ menu's New…, the palette's
//                           "New (start over)", button 'session.new', ⌥⌘N)
//   MV.session.startOver()  clear the session now, without asking, and reload
//   MV.session.keeps(key)   is a saved switch or choice (opt) a preference New keeps
//
// The session (pads and the clip pool, objects, layers and groups, effect chains
// and every slider, blends, frames, chroma, LFOs and macros, the arrangement, the
// song, the tempo, launch quantise, the output format, the selection, the pad page,
// undo, the clips and song stored for reloads (store.js)) goes; the preferences
// and the library stay: MIDI mappings and the controllers' listen and lights boxes,
// plugins, 3D models (IndexedDB, mesh.js: New
// never touches it), dither patterns, the Live link and its pairing, Record output's sound,
// the analysers' settings, the Push screen switches, Keep clips between reloads and
// the layout of the panes.
//
// How: what is kept is written back, everything else of the session is removed
// from localStorage, and the page reloads, so every part starts from its defaults
// the way it does on a first visit. From then until the reload nothing may save:
// params.js stops its timer, and localStorage writes are switched off for this
// page, so a debounced save (the arrangement's, a slider's) cannot put the old
// session back. The Push screen and the Live device connect again after the reload
// as they do after any reload.
//
// Arrangements: every 'mv.arr.<song>' goes, not just the current song's. They are
// kept per song file name, but what they play is the session's pads and objects
// ('o1', 'o2'…), which New clears; another song's arrangement would come back
// pointing at objects that no longer exist, or at new ones that reuse the names.
// Saved arrangement files are untouched (Save first… makes one). The tempo and
// beat 1 saved for the current song go too ('mv.tempo.<song>'); other songs' stay,
// as they describe those song files, not this session.
(function () {
  const MV = window.MV;
  const P = MV.params;

  const MIXER = 'mv.mixer.v1';
  const ARR = 'mv.arr.';
  const TEMPO = 'mv.tempo.';

  // Every saved switch or choice (P.opt key), sorted: keep: true stays through New.
  // The first rule that matches decides. A key no rule names is cleared: list a
  // new key here if it is a preference.
  const OPT_RULES = [
    // -- kept: preferences --
    { key: 'ui.mode', keep: true },                    // Stage / Perform / Arrange / Setup
    { key: /^ui\.(panes|sizes)\./, keep: true },       // which panes show, their sizes, per mode
    { key: /^link\./, keep: true },                    // Live link: on, port, host, recent hosts, pairing code, follow, transport, audio
    { key: /^rec\.(audio|device)$/, keep: true },      // Record output's sound and input
    { key: /^an\./, keep: true },                      // transients / pitch on or off, what they listen to, the input
    { key: /^onset\.[^.]+\.on$/, keep: true },         // each transient band's switch
    { key: /^push2\./, keep: true },                   // Push screen: Picture on Push, Mirror
    { key: /^arr\.(touch|punch|add|lanesSmall)$/, keep: true }, // how you record (Latch/Touch, Punch, Add) and small lanes
    { key: 'files.keep', keep: true },                 // Keep clips between reloads (store.js)
    // -- cleared: the session (named so the list is complete; unnamed keys go too) --
    { key: /^(pads|objs\.next)$/, keep: false },       // the pads and the objects' numbering
    { key: /^ui\.(pad|padPage|selected|open\..*|more)$/, keep: false }, // selected pad, pad page, inspector tab, open cards, 'more'
    { key: /^[og]\d+\./, keep: false },                // per object / group: blend, frame style and pattern, 3D
    { key: /^(scene\.(order|groups|auto|autoUnit)|groups\.next|layers\.fold)$/, keep: false }, // stack order, groups, autopilot
    { key: /^fx\./, keep: false },                     // effect chains, the first Feedback's switch
    { key: /\.(on|pat)$/, keep: false },               // effects' On switches and patterns ('dither.pat', 'feedback2.on')
    { key: /^mod(\.|$)/, keep: false },                // LFOs and macros, the LFO page
    { key: /^sets(\.|$)/, keep: false },               // sets and their numbering (sets.js); their sliders go with the other values
    { key: /^(tempo\.bpm|launch\.q)$/, keep: false },  // tempo and launch quantise
    { key: 'cam.target', keep: false },                // the camera
    { key: /^out\./, keep: false },                    // output format (aspect, resolution)
    { key: /^(bass|mid|high)Target$/, keep: false },   // what the audio bands push
    { key: /^onset\.[^.]+\.fire$/, keep: false },      // what a transient band fires (pads, scenes)
    { key: /^arr\./, keep: false },                    // arrangement lanes hidden / open, loop and the like
    { key: /^files\./, keep: false },                  // the last song, where it was, what showed (store.js)
  ];
  // Slider values kept: the analysers' tuning (Setup). Every other slider goes back
  // to its default (the mix, effects, objects, the camera, the macros, the bands).
  const VALUE_RULES = [/^onset\./, /^pitch\./];

  function ruleFor(key) {
    return OPT_RULES.find((r) => (typeof r.key === 'string' ? r.key === key : r.key.test(key))) || null;
  }
  function keeps(key) { const r = ruleFor(key); return !!r && r.keep; }
  const keepsValue = (id) => VALUE_RULES.some((re) => re.test(id));

  // What stays of the mixer's save.
  function kept(now) {
    const values = {}, opts = {};
    for (const id in now.values) if (keepsValue(id)) values[id] = now.values[id];
    for (const k in now.opts) if (keeps(k)) opts[k] = now.opts[k];
    return { values, opts };
  }

  let leaving = false;
  function startOver() {
    if (leaving) return;
    leaving = true;
    try { if (MV.audio && MV.audio.playing) MV.audio.pause(); } catch (e) { /* carry on */ }
    const fresh = kept(P.snapshot());
    // The stored clips and song go too (store.js); the next page finishes it if the reload cuts it short.
    if (MV.store) { MV.store.clear(); fresh.opts['files.cleared'] = true; }
    P.stopSaving();
    const ls = window.localStorage;
    try {
      const song = MV.audio && MV.audio.hasSong ? MV.audio.name : '';
      for (const k of Object.keys(ls)) {
        if (k.startsWith(ARR) || (song && k === TEMPO + song)) ls.removeItem(k);
      }
      ls.setItem(MIXER, JSON.stringify(fresh));
    } catch (e) { /* private window: the reload starts fresh anyway */ }
    // Nothing more is written by this page: a pending save would bring the old session back.
    const off = function () {};
    Storage.prototype.setItem = off;
    Storage.prototype.removeItem = off;
    Storage.prototype.clear = off;
    MV.session.reloadPage();
  }

  // ---- the dialog --------------------------------------------------------------

  let dlg = null;
  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function close() {
    if (!dlg) return;
    const back = dlg.back;
    dlg.root.remove();
    dlg = null;
    if (back && back.focus && document.contains(back)) back.focus({ preventScroll: true });
  }

  function ask() {
    if (dlg || leaving) return;
    const root = el('div', 'dlgback');
    root.id = 'newDlg';
    const box = el('div', 'dlgbox');
    box.setAttribute('role', 'alertdialog');
    box.setAttribute('aria-modal', 'true');
    box.setAttribute('aria-labelledby', 'newDlgTitle');
    const title = el('h2', '', 'Start over?');
    title.id = 'newDlgTitle';
    const text = el('p', '', 'This clears the pads, scene, arrangement, effects, modulation and song. Save the arrangement first?');
    const note = el('p', 'hint');
    note.setAttribute('aria-live', 'polite');
    const busy = [];
    if (MV.recorder && MV.recorder.active) busy.push('Record output is running: it stops without saving.');
    if (MV.exporter && MV.exporter.active) busy.push('An export is running: it stops.');
    if (MV.arr && MV.arr.recording) busy.push('The arrangement is recording: stop it to save it first.');
    note.textContent = busy.join(' ');
    const keep = el('p', 'hint', 'MIDI mappings, plugins, dither patterns, the Live link and your settings stay.');
    const row = el('div', 'dlgbtns');
    const save = el('button', 'btn sm', 'Save first…');
    const go = el('button', 'btn sm danger', 'Start over');
    const cancel = el('button', 'btn sm', 'Cancel');
    save.dataset.act = 'save';
    go.dataset.act = 'go';
    cancel.dataset.act = 'cancel';
    row.append(save, go, cancel);
    box.append(title, text, keep, note, row);
    root.append(box);
    document.body.append(root);
    dlg = { root, back: document.activeElement };

    cancel.addEventListener('click', close);
    go.addEventListener('click', () => { close(); startOver(); });
    save.addEventListener('click', async () => {
      save.disabled = go.disabled = true;
      let r = false;
      try { r = await MV.arr.saveFile(); } catch (e) { r = false; }
      if (!dlg) return;
      if (!r) {
        save.disabled = go.disabled = false;
        note.textContent = MV.arr.recording ? 'Not saved: the arrangement is recording. Stop it first.' : 'Not saved, nothing cleared.';
        save.focus();
        return;
      }
      note.textContent = r === 'download' ? 'Saved to your downloads folder. Starting over…' : 'Saved. Starting over…';
      // A download needs a moment to leave the page before the reload.
      setTimeout(() => { close(); startOver(); }, r === 'download' ? 1500 : 200);
    });
    root.addEventListener('pointerdown', (e) => { if (e.target === root) close(); });
    // Keys stay in the dialog: Space or Enter press the focused button, not Play or Go.
    root.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Escape') { e.preventDefault(); close(); return; }
      if (e.key === 'Tab') {
        const b = Array.from(row.querySelectorAll('button:not(:disabled)'));
        const i = b.indexOf(document.activeElement);
        e.preventDefault();
        b[(i + (e.shiftKey ? b.length - 1 : 1)) % b.length].focus();
      }
    });
    root.addEventListener('keyup', (e) => e.stopPropagation());
    cancel.focus(); // the safe choice is the one Return presses
  }

  function typing(e) {
    const t = e.target, tag = t && t.tagName;
    return tag === 'SELECT' || tag === 'TEXTAREA' || (tag === 'INPUT' && t.type !== 'range') || !!(t && t.isContentEditable);
  }

  MV.session = {
    ask,
    startOver,
    keeps,
    keepsValue,
    rules: OPT_RULES,
    get open() { return !!dlg; },
    // How the page reloads (tests hold it back and load the page themselves).
    reloadPage() { location.reload(); },
    // For tests: press one of the dialog's buttons ('save', 'go', 'cancel').
    press(act) { const b = dlg && dlg.root.querySelector('[data-act="' + act + '"]'); if (b) b.click(); return !!b; },
  };

  P.button('session.new', ask);
  function wire() {
    const item = document.getElementById('newSet');
    if (item) item.addEventListener('click', ask);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', wire);
  else wire();
  // ⌥⌘N (Ctrl-Alt-N): ⌘N stays the browser's new window.
  window.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.altKey && !e.shiftKey && e.code === 'KeyN' && !typing(e)) {
      e.preventDefault();
      ask();
    }
  });
})();
