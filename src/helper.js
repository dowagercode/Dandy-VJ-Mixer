// The media helper (tools/serve.py): with the page opened from it
// (http://127.0.0.1:8173/), clips and the song are used from where they are on
// disk, by URL, instead of copied into the browser (store.js).
//
//   MV.helper.on                 the page came from the helper and it answers (/api/ping)
//   MV.helper.resolve(file)      Promise: the helper's match for a loaded File (name, size,
//                                date) under the media folders, { url, size, lastModified } or null
//   MV.helper.findByName(name)   Promise: the one file of that name in the media folders, or null
//   MV.helper.refFile(name, ref) a stand-in for a File that plays from ref.url: { name, url,
//                                type, size, lastModified, ref: true } (clips.js addToPool and
//                                audio.js load use the url as it is; store.js never copies it)
//   MV.helper.refOf(name), setRef(name, ref), dropRef(name), prune(usedNames), count()
//   MV.helper.dump() / importSettings(obj)   every mv.* localStorage key, out and back in
//   MV.helper.moveToHelper()     file:// only: hand the settings to the helper, open it there
//
// References are the opt 'files.refs', { name: { url, size, lastModified } }: part of
// the session, so New clears them (session.js clears every 'files.*'). store.js
// keeps them: a file put in the pool or loaded as the song is looked up by name,
// size and date (/api/find); found, its reference is kept and no copy is made; not
// found, the clips note says so and the copy is made as before. On startup store.js
// brings referenced clips and the song back from their URLs, then copies from
// IndexedDB, then (here) looks up by name alone what has neither.
//
// The handoff: localStorage is per origin, so the helper's page starts empty. A
// file:// page that finds the helper running (CORS allows Origin null on ping and
// handoff) offers "Open in the media helper": it POSTs its mv.* keys to
// /api/handoff, gets a one-time token and opens http://127.0.0.1:8173/#handoff=<token>.
// This script runs before every other one, so there it fetches the keys
// (synchronously, from its own server), writes them over the page's own and lets
// the page start with them. Copies in IndexedDB cannot move across origins; the
// clips are found again by name in the media folders.
//
// Setup's "Media folders" box: the folders (× removes one, Add folder… takes a
// path: a browser cannot hand a page a folder's path), and a browser of them:
// click a folder to open it; drag a file onto a pad or the arrangement, or
// double-click it to put it on the selected pad (or the next empty one). Without the
// helper the box says how to start it. Export settings… / Import settings… work
// either way.
(function () {
  const MV = (window.MV = window.MV || {});
  const PORT = 8173;
  const APPS = ['dandy-vj-mixer', 'music-video']; // the helper's ping id, and its old name
  let HOME = 'http://127.0.0.1:' + PORT + '/'; // where a file:// page looks for the helper (tests: setHome)
  const MEDIA = 'application/x-mv-media';
  const httpPage = /^https?:$/.test(location.protocol);

  const TYPES = {
    mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', mkv: 'video/x-matroska',
    wav: 'audio/wav', mp3: 'audio/mpeg', aif: 'audio/aiff', aiff: 'audio/aiff', flac: 'audio/flac', ogg: 'audio/ogg', m4a: 'audio/mp4', aac: 'audio/aac',
    glb: 'model/gltf-binary', gltf: 'model/gltf+json', obj: 'model/obj', stl: 'model/stl',
  };
  const ext = (name) => (/\.([^.]+)$/.exec(name || '') || [])[1] || '';
  const typeOf = (name) => TYPES[ext(name).toLowerCase()] || '';
  const isModel = (name) => /^model\//.test(typeOf(name));

  function syncGet(url) {
    try {
      const x = new XMLHttpRequest();
      x.open('GET', url, false);
      x.send();
      return x.status === 200 ? JSON.parse(x.responseText) : null;
    } catch (e) { return null; }
  }

  function mvKeys() {
    const out = {};
    try { for (const k of Object.keys(localStorage)) if (k.startsWith('mv.')) out[k] = localStorage.getItem(k); } catch (e) { /* none */ }
    return out;
  }
  function validKeys(keys) {
    return !!keys && typeof keys === 'object' && Object.keys(keys).every((k) => k.startsWith('mv.') && typeof keys[k] === 'string');
  }
  // The page's mv.* keys become these.
  function writeKeys(keys) {
    let n = 0;
    try {
      for (const k of Object.keys(localStorage)) if (k.startsWith('mv.')) localStorage.removeItem(k);
      for (const k of Object.keys(keys)) { localStorage.setItem(k, keys[k]); n++; }
    } catch (e) { /* full or private: what fit */ }
    return n;
  }

  // ---- before anything else reads localStorage: the handoff, and is the helper there?
  let moved = 0;
  let info = null;
  if (httpPage) {
    const m = /[#&]handoff=([\w-]+)/.exec(location.hash);
    if (m) {
      const d = syncGet('/api/handoff?token=' + encodeURIComponent(m[1]));
      if (d && validKeys(d.keys)) moved = writeKeys(d.keys);
      try { history.replaceState(null, '', location.pathname + location.search); } catch (e) { /* stays */ }
    }
    info = syncGet('/api/ping');
  }
  const on = !!(info && APPS.includes(info.app));

  // ---- references --------------------------------------------------------------

  const P = () => MV.params;
  function refs() {
    const r = P() ? P().opt('files.refs', {}) : {};
    return r && typeof r === 'object' && !Array.isArray(r) ? r : {};
  }
  function writeRefs(r) { P().applyOpt('files.refs', r); }
  function refOf(name) { const r = refs()[name]; return r && typeof r.url === 'string' ? r : null; }
  function setRef(name, ref) {
    const r = Object.assign({}, refs());
    const was = r[name];
    const now = { url: ref.url, size: ref.size || 0, lastModified: ref.lastModified || ref.mtime || 0 };
    if (was && was.url === now.url && was.size === now.size && was.lastModified === now.lastModified) return;
    r[name] = now;
    writeRefs(r);
  }
  function dropRef(name) {
    const r = refs();
    if (!(name in r)) return;
    const n = Object.assign({}, r);
    delete n[name];
    writeRefs(n);
  }
  function prune(used) {
    const r = refs();
    const gone = Object.keys(r).filter((n) => !used.has(n));
    if (!gone.length) return [];
    const n = Object.assign({}, r);
    for (const k of gone) delete n[k];
    writeRefs(n);
    return gone;
  }
  function refFile(name, ref) {
    return { name, url: ref.url, type: typeOf(name), size: ref.size || 0, lastModified: ref.lastModified || ref.mtime || 0, ref: true };
  }

  function api(path, body) {
    const o = body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-MV': '1' }, body: JSON.stringify(body) };
    return fetch(path, o).then((r) => r.json().then((d) => { if (!r.ok) throw new Error(d.error || r.status); return d; }));
  }
  const q = (o) => Object.keys(o).filter((k) => o[k] != null).map((k) => k + '=' + encodeURIComponent(o[k])).join('&');

  // The media folders' file that is this File, or null.
  function resolve(file) {
    if (!on || !file || !file.name) return Promise.resolve(null);
    return api('/api/find?' + q({ name: file.name, size: file.size, mtime: file.lastModified || null })).then((d) => {
      const m = d.matches || [];
      // Exact (name, size, date): the first; the date differs (a copy): only if just one has the size.
      const hit = d.exact ? m[0] : m.length === 1 ? m[0] : null;
      return hit ? { url: hit.url, size: hit.size, lastModified: hit.mtime } : null;
    }).catch(() => null);
  }
  function findByName(name) {
    if (!on) return Promise.resolve(null);
    return api('/api/find?' + q({ name })).then((d) => {
      const m = d.matches || [];
      return m.length === 1 ? { url: m[0].url, size: m[0].size, lastModified: m[0].mtime } : null;
    }).catch(() => null);
  }
  const notFound = (name) => name + ' isn\'t in a media folder — add its folder in Setup → Media folders, or it\'s kept as a copy.';

  // ---- drops and double-clicks from the browser ----------------------------------

  const isMediaDrag = (e) => !!(e.dataTransfer && Array.from(e.dataTransfer.types || []).includes(MEDIA));
  function dragItem(e) {
    try { return JSON.parse(e.dataTransfer.getData(MEDIA)); } catch (err) { return null; }
  }
  // Videos and songs as stand-ins (they play from the URL); models are fetched (mesh.js reads them).
  function take(item, at) {
    if (!item || !item.url || !item.name) return false;
    if (isModel(item.name)) {
      fetch(item.url).then((r) => r.blob()).then((b) => {
        MV.mixer.takeFiles([new File([b], item.name, { type: typeOf(item.name), lastModified: item.mtime || 0 })], at);
      }).catch(() => say('Could not read ' + item.name + ' from the media folder.'));
      return true;
    }
    MV.mixer.takeFiles([refFile(item.name, item)], at);
    return true;
  }
  // A drop on the page (main.js) or a track (arrange.js, which wants the files).
  function takeDrop(e, at) { return take(dragItem(e), at); }
  function dropFiles(e) {
    const it = dragItem(e);
    return it && it.url && !isModel(it.name) ? [refFile(it.name, it)] : [];
  }
  // Double-click: the selected pad if it is empty, else the next empty pad.
  function place(item) {
    if (isModel(item.name) || /^audio\//.test(typeOf(item.name))) return take(item, null);
    const pads = MV.clips.pads;
    let i = MV.clips.selectedPad;
    if (i == null || i < 0 || pads[i]) {
      i = -1;
      for (let k = Math.max(0, MV.clips.selectedPad || 0); k < pads.length; k++) if (!pads[k]) { i = k; break; }
      if (i < 0) i = pads.indexOf(null);
    }
    return take(item, i >= 0 ? { pad: i } : null);
  }

  function say(text) { if (MV.clips && MV.clips.say) MV.clips.say(text); }

  // ---- settings out and in --------------------------------------------------------

  function flush() {
    try { if (P()) localStorage.setItem('mv.mixer.v1', JSON.stringify(P().snapshot())); } catch (e) { /* as it is */ }
  }
  function dump() { flush(); return mvKeys(); }
  function exportSettings() {
    const text = JSON.stringify({ app: 'dandy-vj-mixer', settings: 1, at: new Date().toISOString(), keys: dump() }, null, 1);
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
    a.download = 'dandy-vj-mixer-settings.json';
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }
  // Replace every mv.* key with the file's, then reload (nothing of this page is saved after).
  function importSettings(obj, opts) {
    const keys = obj && obj.keys;
    if (!validKeys(keys) || !Object.keys(keys).length) return 'That is not a settings file (Export settings… makes one).';
    if (P()) P().stopSaving();
    writeKeys(keys);
    const off = function () {};
    Storage.prototype.setItem = off;
    Storage.prototype.removeItem = off;
    if (!(opts && opts.noReload)) location.reload();
    return '';
  }
  function pickImport(note) {
    const inp = document.createElement('input');
    inp.type = 'file';
    inp.accept = '.json,application/json';
    inp.addEventListener('change', () => {
      const f = inp.files && inp.files[0];
      if (!f) return;
      f.text().then((t) => {
        let o = null;
        try { o = JSON.parse(t); } catch (e) { o = null; }
        if (!o || !validKeys(o.keys)) { note.textContent = 'That is not a settings file (Export settings… makes one).'; return; }
        if (!window.confirm('Replace this page\'s settings, pads and arrangements with the ones in ' + f.name + '? The page reloads.')) return;
        const err = importSettings(o);
        if (err) note.textContent = err;
      });
    });
    inp.click();
  }

  // file:// → the helper, with the settings.
  function moveToHelper() {
    const keys = dump();
    return fetch(HOME + 'api/handoff', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-MV': '1' }, body: JSON.stringify({ keys }) })
      .then((r) => r.json())
      .then((d) => {
        if (!d.token) throw new Error(d.error || 'no token');
        MV.helper.navigate(HOME + '#handoff=' + d.token);
        return d.token;
      });
  }

  // ---- Setup's box ----------------------------------------------------------------

  let box = null;
  let roots = [];
  let at = null;      // { root, path } being browsed
  let listing = null;
  let note = '';
  let helperUp = false; // file:// page: the helper answers at HOME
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

  function loadRoots() {
    return api('/api/roots').then((d) => { roots = d.roots || []; paint(); return roots; }).catch(() => roots);
  }
  function browse(root, path) {
    at = { root, path: path || '' };
    return api('/api/list?' + q({ root, path: at.path })).then((d) => { listing = d; paint(); return d; })
      .catch((e) => { listing = null; note = 'Cannot list that folder (' + e.message + ').'; paint(); return null; });
  }
  function addRoot(path) {
    return api('/api/roots', { path }).then((d) => { roots = d.roots || []; note = ''; paint(); return true; })
      .catch((e) => { note = String(e.message || e); paint(); return false; });
  }
  function removeRoot(id) {
    return api('/api/roots/remove', { id }).then((d) => {
      roots = d.roots || [];
      if (at && at.root === id) { at = null; listing = null; }
      paint();
      return true;
    }).catch((e) => { note = String(e.message || e); paint(); return false; });
  }

  function settingsRow() {
    const acts = el('div', 'actions');
    const ex = el('button', 'btn sm', 'Export settings…');
    ex.id = 'settingsExport';
    ex.title = 'Save every setting, the pads and the arrangements (not the clips themselves) as a file, to move them to another browser or page';
    ex.addEventListener('click', exportSettings);
    const im = el('button', 'btn sm', 'Import settings…');
    im.id = 'settingsImport';
    im.title = 'Replace this page\'s settings with a file Export settings… made; the page reloads';
    const n = el('p', 'hint');
    im.addEventListener('click', () => pickImport(n));
    acts.append(ex, im);
    return [acts, n];
  }

  function paint() {
    if (!box) return;
    box.textContent = '';
    if (!on) {
      const h = el('p', 'hint', 'Start the media helper to use clips from their folders instead of keeping copies in the browser: double-click "Start Mixer.command" (Windows: "Start Mixer.bat"), or run python3 tools/serve.py, then use the mixer at ' + HOME + '.');
      h.id = 'helperHow';
      box.append(h);
      if (helperUp) {
        const b = el('button', 'btn sm', 'Open in the media helper (moves your settings)');
        b.id = 'helperMove';
        b.addEventListener('click', () => moveToHelper().catch((e) => { note = 'Could not hand over: ' + e.message; paint(); }));
        box.append(el('div', 'actions'));
        box.lastChild.append(b);
      }
    } else {
      if (moved) box.append(el('p', 'hint', 'Settings moved here from the file:// page (' + moved + ' items). Clips are found again by name in the media folders.'));
      const list = el('div', 'storelist');
      list.id = 'helperRoots';
      for (const r of roots) {
        const row = el('div', 'patitem' + (at && at.root === r.id ? ' on' : ''));
        row.dataset.root = r.id;
        const name = el('button', 'dname linkish', r.path);
        name.title = r.exists ? 'Show what is in it' : 'This folder is not there now';
        name.addEventListener('click', () => browse(r.id, ''));
        row.append(name, el('span', 'hint', r.exists ? (r.saved ? '' : 'this run') : 'missing'));
        const del = el('button', 'btn sm mv', '×');
        del.title = 'Stop using this folder (nothing on disk is touched)';
        del.addEventListener('click', () => removeRoot(r.id));
        row.append(del);
        list.append(row);
      }
      if (!roots.length) list.append(el('p', 'hint', 'No media folders yet.'));
      box.append(list);
      const add = el('div', 'actions');
      const inp = el('input');
      inp.type = 'text';
      inp.id = 'helperAddPath';
      inp.placeholder = '/Users/you/Movies/clips';
      inp.spellcheck = false;
      const go = el('button', 'btn sm', 'Add folder…');
      go.id = 'helperAdd';
      go.title = 'Type or paste a folder\'s path (in the Finder: ⌥⌘C copies it), then Add';
      const doAdd = () => { if (inp.value.trim()) addRoot(inp.value.trim()); };
      go.addEventListener('click', doAdd);
      inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); doAdd(); } e.stopPropagation(); });
      add.append(inp, go);
      box.append(add);
      if (at && listing) {
        const r = roots.find((x) => x.id === at.root);
        const head = el('p', 'hint', (r ? r.path : '') + (at.path ? '/' + at.path : ''));
        head.id = 'helperAt';
        box.append(head);
        const files = el('div', 'storelist helperfiles');
        files.id = 'helperFiles';
        if (at.path) {
          const up = el('div', 'patitem dir');
          up.append(el('span', 'dname', '..'));
          up.addEventListener('click', () => browse(at.root, at.path.split('/').slice(0, -1).join('/')));
          files.append(up);
        }
        for (const d of listing.dirs || []) {
          const row = el('div', 'patitem dir');
          row.dataset.dir = d.path;
          row.append(el('span', 'dname', d.name + '/'));
          row.addEventListener('click', () => browse(at.root, d.path));
          files.append(row);
        }
        for (const f of listing.files || []) {
          const row = el('div', 'patitem');
          row.dataset.url = f.url;
          row.draggable = true;
          row.title = 'Drag onto a pad or the arrangement, or double-click to put it on the selected pad';
          row.append(el('span', 'dname', f.name), el('span', 'hint', size(f.size)));
          row.addEventListener('dragstart', (e) => {
            e.dataTransfer.effectAllowed = 'copy';
            e.dataTransfer.setData(MEDIA, JSON.stringify(f));
            e.dataTransfer.setData('text/uri-list', new URL(f.url, location.href).href);
          });
          row.addEventListener('dblclick', () => place(f));
          files.append(row);
        }
        if (!(listing.dirs || []).length && !(listing.files || []).length) files.append(el('p', 'hint', 'No folders or media files here.'));
        box.append(files);
      }
    }
    if (note) { const n = el('p', 'hint', note); n.id = 'helperNote'; box.append(n); }
    box.append(...settingsRow());
  }

  // file:// page: a small banner when the helper is running.
  function banner() {
    try { if (sessionStorage.getItem('mv.helperBanner') === 'off') return; } catch (e) { /* show it */ }
    const b = el('div', 'helperbanner');
    b.id = 'helperBanner';
    b.append(el('span', null, 'The media helper is running.'));
    const go = el('button', 'btn sm', 'Open in the media helper (moves your settings)');
    go.addEventListener('click', () => moveToHelper().catch((e) => { b.firstChild.textContent = 'Could not hand over: ' + e.message; }));
    const x = el('button', 'btn sm mv', '×');
    x.title = 'Not now';
    x.addEventListener('click', () => { b.remove(); try { sessionStorage.setItem('mv.helperBanner', 'off'); } catch (e) { /* gone anyway */ } });
    b.append(go, x);
    document.body.append(b);
  }

  function init(opts) {
    box = (opts && opts.box) || null;
    paint();
    if (on) return loadRoots();
    if (location.protocol === 'file:' && !MV.helper.noProbe) {
      return fetch(HOME + 'api/ping').then((r) => r.json()).then((d) => {
        if (d && APPS.includes(d.app)) { helperUp = true; paint(); banner(); }
      }).catch(() => {});
    }
    return Promise.resolve();
  }

  MV.helper = {
    on, info, MEDIA, get HOME() { return HOME; }, setHome(url) { HOME = url; }, get moved() { return moved; },
    resolve, findByName, refFile, refOf, setRef, dropRef, prune, count: () => Object.keys(refs()).length, refs,
    notFound, isMediaDrag, takeDrop, dropFiles, place, typeOf,
    dump, exportSettings, importSettings, moveToHelper,
    navigate(url) { location.href = url; },
    roots: () => roots, loadRoots, browse, addRoot, removeRoot, get listing() { return listing; },
    init, paint,
  };
})();
