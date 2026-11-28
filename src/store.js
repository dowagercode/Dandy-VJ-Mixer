// Clips and the song kept between reloads: a copy of every video file put in the
// pool and of the song, in IndexedDB (database 'mv.files'), so a reload brings
// them back without dropping them in again.
//
//   MV.store.put(name, file, meta)  store a File or Blob as it is (IndexedDB keeps
//                                   blobs natively: nothing is read into memory);
//                                   meta { type, size, lastModified, kind: 'clip'|'song' }
//   MV.store.get(name)              the stored File (with its name and type), or null
//   MV.store.has(name), list(), delete(name), clear(), usage() (bytes)
//   MV.store.idle()                 resolves when every store and delete under way is done
//
// What is stored: clips.js calls keepClip(file) for each file put in the pool
// (drops on the page, on a pad, the arrangement's bin, the file picker), and
// main.js calls keepSong(file) when a song is loaded. A file is stored once:
// the same name, size and date again is skipped; the same name with another
// file replaces the stored copy. Generators are not files and are never stored.
//
// Startup (init, after the pads and the arrangement are back): the last song is
// loaded from the store (and put back where it was), then every clip that the
// pads, the arrangement shown, the one made without a song and the last song's
// one name, the same way a drop would put it in the pool, so the pads keep their
// settings and objects their transforms. Objects that were showing show again.
// A clip not in the store stays "missing" as before.
//
// Garbage: a stored file that no pad, no saved arrangement ('mv.arr.*') and not
// the last song names is deleted after the startup restore, and a few seconds
// after the pads change (a pad cleared or given another file).
//
// The switch 'files.keep' (Setup, "Keep clips between reloads", on by default, a
// preference New keeps) turns storing and restoring off; what is stored stays
// until Forget. New clears the store (session.js); 'files.cleared', set by New in
// the state it leaves, makes the next page clear it too, in case the reload cut
// the clearing short. A store that fails (the browser's storage is full: a
// QuotaExceededError) is said in the clips note; the clip plays as ever.
//
// With the media helper (helper.js, MV.helper.on) a file is first looked up in
// the media folders (name, size, date): found, its reference is kept (opt
// 'files.refs') instead of a copy, and a stored copy of that name goes; not found,
// the clips note says so and the copy is made. A helper reference put in the pool
// (Setup's Media folders) is kept as a reference. On startup references come back
// first (by URL: nothing is downloaded), then copies, then what has neither is
// looked up by name alone (one match only), as after moving from a file:// page.
// The garbage collection drops references nothing uses too.
//
// Opts are written with applyOpt, not setOpt: setOpt is what a person does, and
// the arrangement records it as a lane while recording.
// Opts (session, cleared by New): 'files.song' the last song's name,
// 'files.songAt' where it was, 'files.shown' the objects showing.
(function () {
  const MV = window.MV;
  const DB = 'mv.files';
  const OS = 'files';
  const GC_MS = 3000;

  // Was a session saved when this page loaded? A page that finds none (a first
  // visit, or a browser handing a reloaded page an empty localStorage for a
  // moment) must not take that as "nothing is used" and delete everything.
  let trusted = false;
  try {
    const m = JSON.parse(localStorage.getItem('mv.mixer.v1'));
    trusted = !!(m && m.opts && Array.isArray(m.opts.pads));
  } catch (e) { /* none */ }

  const P = () => MV.params;
  const keepOn = () => P().opt('files.keep', true) !== false;

  // ---- the database -----------------------------------------------------------

  let dbp = null;
  function db() {
    if (!dbp) {
      dbp = new Promise((resolve, reject) => {
        let q;
        try { q = indexedDB.open(DB, 1); } catch (e) { reject(e); return; }
        q.onupgradeneeded = () => q.result.createObjectStore(OS, { keyPath: 'name' });
        q.onsuccess = () => resolve(q.result);
        q.onerror = () => reject(q.error);
        q.onblocked = () => reject(new Error('blocked'));
      });
      dbp.catch(() => { dbp = null; });
    }
    return dbp;
  }

  // One request in a transaction; resolves with its result once the transaction is done.
  function run(mode, fn) {
    return db().then((d) => new Promise((resolve, reject) => {
      let out;
      let tx;
      try {
        tx = d.transaction(OS, mode);
        const q = fn(tx.objectStore(OS));
        if (q) q.onsuccess = () => { out = q.result; };
      } catch (e) { reject(e); return; }
      tx.oncomplete = () => resolve(out);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error('aborted'));
    }));
  }

  const meta = new Map(); // name -> { name, size, type, lastModified, kind, at }
  let metaReady = null;
  function loadMeta() {
    if (!metaReady) {
      metaReady = run('readonly', (s) => s.getAll()).then((rows) => {
        meta.clear();
        for (const r of rows || []) meta.set(r.name, info(r));
      }).catch(() => {});
    }
    return metaReady;
  }
  function info(r) { return { name: r.name, size: r.size, type: r.type, lastModified: r.lastModified, kind: r.kind, at: r.at }; }

  // Writes go one after another, so idle() can wait for them.
  let queue = Promise.resolve();
  function enqueue(fn) {
    const p = queue.then(fn);
    queue = p.catch(() => {});
    return p;
  }

  function put(name, file, m) {
    m = m || {};
    const rec = {
      name,
      file,
      size: m.size != null ? m.size : file.size,
      type: m.type != null ? m.type : file.type || '',
      lastModified: m.lastModified != null ? m.lastModified : file.lastModified || 0,
      kind: m.kind === 'song' ? 'song' : 'clip',
      at: Date.now(),
    };
    return enqueue(() => run('readwrite', (s) => s.put(rec))).then(() => {
      meta.set(name, info(rec));
      paint();
      return true;
    });
  }

  function get(name) {
    return run('readonly', (s) => s.get(name)).then((r) => {
      if (!r || !r.file) return null;
      const f = r.file;
      // A File comes back as a File; a Blob is given its name and type again.
      return f instanceof File && f.name === name ? f : new File([f], name, { type: r.type || f.type || '', lastModified: r.lastModified || 0 });
    }).catch(() => null);
  }

  function remove(name) {
    return enqueue(() => run('readwrite', (s) => s.delete(name))).then(() => {
      meta.delete(name);
      paint();
      return true;
    }).catch(() => false);
  }

  function clear() {
    return enqueue(() => run('readwrite', (s) => s.clear())).then(() => {
      meta.clear();
      paint();
      return true;
    }).catch(() => false);
  }

  function usage() {
    let n = 0;
    for (const m of meta.values()) n += m.size || 0;
    return n;
  }

  // ---- storing what is loaded ---------------------------------------------------

  let restoring = false; // the files coming back are not stored again
  let persisted = null;  // navigator.storage.persisted(), once asked

  function askPersist() {
    if (persisted !== null || !(navigator.storage && navigator.storage.persist)) return;
    persisted = false;
    navigator.storage.persist().then((p) => { persisted = !!p; paint(); }).catch(() => {});
  }

  let said = ''; // the last thing said in the clips note (for tests)
  function say(text) { said = text; if (MV.clips && MV.clips.say) MV.clips.say(text); }

  const H = () => (MV.helper && MV.helper.on ? MV.helper : null);
  // A copy of a file now known by reference is not needed.
  function dropCopy(name) { return loadMeta().then(() => (meta.has(name) ? remove(name) : false)); }

  function keep(file, kind) {
    if (restoring || !keepOn() || !file || !file.name) return Promise.resolve(false);
    if (file.ref) { // a media helper reference (helper.js): kept as one, never copied
      if (H()) { H().setRef(file.name, file); return track(dropCopy(file.name).then(() => 'ref')); }
      return Promise.resolve(false);
    }
    if (!(file instanceof Blob)) return Promise.resolve(false);
    if (H()) {
      return track(H().resolve(file).then((ref) => {
        if (ref) { H().setRef(file.name, ref); return dropCopy(file.name).then(() => 'ref'); }
        H().dropRef(file.name); // the name is now this file, which is in no media folder
        say(H().notFound(file.name));
        return copy(file, kind);
      }));
    }
    return track(copy(file, kind));
  }

  function copy(file, kind) {
    askPersist();
    return (loadMeta().then(() => {
      const had = meta.get(file.name);
      if (had && had.size === file.size && had.lastModified === file.lastModified && had.kind === kind) return false;
      return put(file.name, file, { kind });
    }).catch((e) => {
      const full = e && (e.name === 'QuotaExceededError' || /quota/i.test(String(e.message || e)));
      say(full
        ? 'Not stored for the next reload: the browser\'s storage is full (' + file.name + '). It plays now; Setup, Stored clips, frees space.'
        : 'Could not store ' + file.name + ' for the next reload' + (e && e.name ? ' (' + e.name + ')' : '') + '. It plays now.');
      return false;
    }));
  }

  // Stores under way (idle() waits for them).
  const inflight = new Set();
  function track(p) {
    inflight.add(p);
    p.finally(() => inflight.delete(p));
    return p;
  }

  // ---- what is used -------------------------------------------------------------

  function clipsOf(data, out) {
    for (const b of (data && Array.isArray(data.blocks) ? data.blocks : [])) if (b && typeof b.clip === 'string') out.add(b.clip);
  }

  // Every file name a pad, an arrangement (shown, or saved for any song) or the last song uses.
  function used() {
    const out = new Set();
    for (const p of MV.clips ? MV.clips.pads : []) if (p && p.clip) out.add(p.clip);
    if (MV.arr && MV.arr.data) clipsOf(MV.arr.data, out);
    try {
      for (const k of Object.keys(localStorage)) {
        if (!k.startsWith('mv.arr.')) continue;
        try { clipsOf(JSON.parse(localStorage.getItem(k)), out); } catch (e) { /* not ours */ }
      }
    } catch (e) { /* private window */ }
    const song = P().opt('files.song', '');
    if (song) out.add(song);
    return out;
  }

  let gcTimer = 0;
  function gc() {
    if (restoring || !keepOn()) return Promise.resolve([]);
    return loadMeta().then(() => {
      const u = used();
      if (MV.helper) MV.helper.prune(u);
      const gone = Array.from(meta.keys()).filter((n) => !u.has(n));
      return Promise.all(gone.map(remove)).then(() => gone);
    });
  }
  function gcSoon() {
    clearTimeout(gcTimer);
    gcTimer = setTimeout(gc, GC_MS);
  }

  // ---- startup --------------------------------------------------------------------

  // Wait (up to secs) until test() holds.
  function until(test, secs) {
    return new Promise((resolve) => {
      const t0 = performance.now();
      const id = setInterval(() => {
        let ok = false;
        try { ok = test(); } catch (e) { ok = false; }
        if (ok || performance.now() - t0 > secs * 1000) { clearInterval(id); resolve(ok); }
      }, 50);
    });
  }

  // A file to bring back: by its helper reference (a URL), else the stored copy, else
  // (with the helper) the one file of that name in the media folders.
  async function fileFor(name) {
    const h = H();
    const ref = h && h.refOf(name);
    if (ref) return h.refFile(name, ref);
    if (meta.has(name)) { const f = await get(name); if (f) return f; }
    if (!h) return null;
    const found = await h.findByName(name);
    if (!found) return null;
    h.setRef(name, found);
    return h.refFile(name, found);
  }

  let watching = false;
  async function restore() {
    await loadMeta();
    const P_ = P();
    // The song first: it brings its own arrangement back, whose clips are wanted too.
    const songName = P_.opt('files.song', '');
    let song = false;
    let seek = Promise.resolve();
    if (songName && !(MV.audio.hasSong && MV.audio.name === songName) && (meta.has(songName) || H())) {
      const f = await fileFor(songName);
      if (f) {
        MV.mixer.takeFiles([f]);
        song = true;
        // Back where it was once it has loaded (the clips do not wait for that).
        const at = Number(P_.opt('files.songAt', 0)) || 0;
        if (at > 0) seek = until(() => MV.audio.duration > 0, 15).then((ok) => { if (ok && MV.audio.name === songName && MV.audio.time < 0.01) MV.audio.seek(at); });
      }
    }
    const want = new Set();
    for (const p of MV.clips.pads) if (p && p.clip && !MV.clips.isGenerator(p.clip)) want.add(p.clip);
    clipsOf(MV.arr.data, want);
    for (const k of ['mv.arr.(no song)', songName ? 'mv.arr.' + songName : '']) {
      if (!k) continue;
      try { clipsOf(JSON.parse(localStorage.getItem(k)), want); } catch (e) { /* none */ }
    }
    const names = Array.from(want).filter((n) => !MV.clips.pool.has(n) && !MV.clips.isGenerator(n));
    const stored = names.filter((n) => meta.has(n) || H());
    let back = 0;
    if (stored.length) {
      say('Restoring ' + stored.length + (stored.length === 1 ? ' clip…' : ' clips…'));
      const files = [];
      for (const n of stored) {
        const f = await fileFor(n);
        if (f) files.push(f);
      }
      if (files.length) MV.clips.restoreFiles(files);
      back = files.length;
      // Objects that were showing show again.
      const shown = P_.opt('files.shown', []);
      if (Array.isArray(shown) && MV.mixer.mode !== 'arrange') {
        for (const id of shown) if (MV.clips.objectIds().includes(id) && !MV.clips.shownIds().includes(id)) MV.clips.show(id);
      }
      if (MV.arr.redraw) MV.arr.redraw();
    }
    const missing = names.length - back;
    if (back || song) {
      say('Restored ' + (back ? back + (back === 1 ? ' clip' : ' clips') : '') + (back && song ? ' and ' : '') + (song ? 'the song' : '')
        + (missing > 0 ? '; ' + missing + (H() ? ' not found in the media folders: add ' + (missing === 1 ? 'its folder' : 'their folders') + ' in Setup → Media folders.' : ' not stored: load ' + (missing === 1 ? 'it' : 'them') + ' again.') : '.'));
    } else if (missing > 0 && H()) {
      say(missing + (missing === 1 ? ' clip' : ' clips') + ' not found in the media folders: add ' + (missing === 1 ? 'its folder' : 'their folders') + ' in Setup → Media folders.');
    }
    return { clips: back, song, missing, seek };
  }

  // Where the song is and what shows, saved now and then for the next restore.
  function watch() {
    if (watching) return;
    watching = true;
    let lastAt = 0;
    const tick = () => {
      if (restoring || !keepOn()) return;
      const P_ = P();
      if (MV.audio && MV.audio.hasSong && MV.audio.name === P_.opt('files.song', '')) {
        const t = Math.round(MV.audio.time * 100) / 100;
        const was = Number(P_.opt('files.songAt', 0)) || 0;
        if (Math.abs(t - was) > 0.25 && (!MV.audio.playing || performance.now() - lastAt > 5000)) {
          P_.applyOpt('files.songAt', t);
          lastAt = performance.now();
        }
      }
      const ids = MV.clips ? MV.clips.shownIds() : [];
      if (JSON.stringify(ids) !== JSON.stringify(P_.opt('files.shown', []))) P_.applyOpt('files.shown', ids);
    };
    setInterval(tick, 1000);
  }

  // ---- Setup's box ------------------------------------------------------------------

  let box = null;
  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  function size(n) {
    if (n >= 1e9) return (n / 1e9).toFixed(1) + ' GB';
    if (n >= 1e6) return (n / 1e6).toFixed(1) + ' MB';
    if (n >= 1e3) return Math.round(n / 1e3) + ' KB';
    return n + ' bytes';
  }

  function paint() {
    if (!box) return;
    box.textContent = '';
    const row = el('label', 'device anon');
    row.title = 'Keep a copy of every clip and the song in the browser, so a reload brings them back. Off: nothing more is stored or restored (what is stored stays until Forget).';
    const sw = el('input');
    sw.type = 'checkbox';
    sw.id = 'storeKeep';
    sw.checked = keepOn();
    sw.addEventListener('change', () => {
      P().applyOpt('files.keep', sw.checked);
      if (sw.checked) askPersist();
      paint();
    });
    row.append(sw, el('span', 'dname', 'Keep clips between reloads'));
    box.append(row);
    const n = meta.size;
    const use = el('p', 'hint', n ? 'Stored clips: ' + size(usage()) + ' (' + n + (n === 1 ? ' file' : ' files') + ')' : 'Stored clips: none');
    use.id = 'storeUse';
    if (n && persisted === false) use.title = 'The browser may clear them when the disk is short of space.';
    const forget = el('button', 'btn sm', 'Forget stored clips');
    forget.id = 'storeForget';
    forget.disabled = !n;
    forget.title = 'Delete every stored copy. What is loaded now plays on; after a reload, load the files again.';
    forget.addEventListener('click', () => clear());
    const acts = el('div', 'actions');
    acts.append(forget);
    box.append(use, acts);
    const list = el('div', 'storelist');
    for (const m of Array.from(meta.values()).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))) {
      const r = el('div', 'patitem');
      r.dataset.file = m.name;
      r.append(el('span', 'dname', m.name), el('span', 'hint', (m.kind === 'song' ? 'song · ' : '') + size(m.size || 0)));
      const del = el('button', 'btn sm mv', '×');
      del.title = 'Delete this stored copy (it plays on now; after a reload it is missing until loaded again)';
      del.addEventListener('click', () => remove(m.name));
      r.append(del);
      list.append(r);
    }
    box.append(list);
  }

  // ---- init -------------------------------------------------------------------------

  let ready = Promise.resolve(null);
  MV.store = {
    put, get, list: () => loadMeta().then(() => Array.from(meta.values())),
    has: (name) => loadMeta().then(() => meta.has(name)),
    delete: remove, clear, usage, gc,
    get restoring() { return restoring; }, // the startup restore is running (main.js: a song it brings back leaves the clips running)
    idle: () => Promise.all(Array.from(inflight)).then(() => queue).then(() => true),
    get ready() { return ready; },  // the startup restore: { clips, song, missing } or null
    get keep() { return keepOn(); },
    get note() { return said; },

    // A video file went in the pool (clips.js addToPool).
    keepClip(file) { return keep(file, 'clip'); },
    // A song was loaded (main.js loadSong): stored, and remembered as the last song.
    keepSong(file) {
      if (restoring || !keepOn() || !file || !file.name) return Promise.resolve(false);
      if (P().opt('files.song', '') !== file.name) { P().applyOpt('files.song', file.name); P().applyOpt('files.songAt', 0); }
      return keep(file, 'song');
    },
    // The pads changed (clips.js savePads): what nothing uses any more goes, soon.
    padsChanged() { if (!restoring && keepOn() && (meta.size || (MV.helper && MV.helper.count()))) gcSoon(); },

    // Called once by main.js when everything else has started.
    init(opts) {
      box = (opts && opts.box) || null;
      paint();
      const cleared = P().opt('files.cleared', false);
      if (cleared) P().dropOpt('files.cleared');
      if (typeof indexedDB === 'undefined') { ready = Promise.resolve(null); return ready; }
      ready = (async () => {
        if (cleared) await clear();
        await loadMeta();
        paint();
        if (!keepOn()) { watch(); return null; }
        askPersist();
        restoring = true;
        let r = null;
        const t0 = performance.now();
        try { r = await restore(); } catch (e) { r = null; } finally { restoring = false; }
        if (r) {
          r.ms = Math.round(performance.now() - t0); // the files back in the pool
          await r.seek;
          delete r.seek;
        }
        watch(); // from now on the song's place and what shows are saved
        if (trusted) await gc();
        return r;
      })();
      return ready;
    },
  };

  // Write the song's place and what shows as the page goes (a pending save would be lost).
  window.addEventListener('pagehide', () => {
    try {
      if (restoring || !keepOn() || !MV.audio || !MV.audio.hasSong) return;
      const t = Math.round(MV.audio.time * 100) / 100;
      if (MV.audio.name !== P().opt('files.song', '') || Math.abs(t - (Number(P().opt('files.songAt', 0)) || 0)) < 0.01) return;
      P().applyOpt('files.songAt', t);
      localStorage.setItem('mv.mixer.v1', JSON.stringify(P().snapshot())); // the debounced save would not fire now
    } catch (e) { /* leaving anyway */ }
  });
})();
