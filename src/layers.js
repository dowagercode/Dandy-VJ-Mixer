// Layers: the stack order of the objects and groups, each one's 3D switch, the
// selection (one layer or several), as in After Effects (docs/SCENE.md, "Layers:
// 2D and 3D" and "Multi-select and groups").
//
//   order     opt 'scene.order': the top of the tree, bottom of the stack first:
//             object ids and group ids ('g2', groups.js); a group's members are its
//             own list (opt 'scene.groups'). order() is every object in drawing
//             order (the tree read depth first). An object that is shown goes on
//             top of its own list; restacking is a person's action (the Layers
//             list, the palette's Bring to front / Send backward…), always among
//             the layers next to it in the same list. A save without an order
//             starts from depth (nearest on top).
//   3D        opt '<id>.3d' (0/1), also a button of the same id (MIDI-learnable)
//             and an arrangement toggle lane. A 2D layer is flat on the picture:
//             X, Y, Scale, Rotate Z and Opacity only, never moved by the camera,
//             drawn exactly as a 3D layer at z = 0 facing the default camera.
//             New objects are 2D; a saved object without the switch is 3D if its
//             Z, Rotate X or Rotate Y were moved, else 2D.
//   selection the layers selected ({ ids, primary }): the primary one is what the
//             inspector shows while it is alone (an object is also the pad card's
//             selected object, clips.js). Shift-click adds or takes away; several
//             selected show the inspector's Selection tab.
//   panel     the Layers list under the pad grid (Perform): the layers showing
//             (and the selected ones if hidden), front on top, each with its colour,
//             pad and clip, eye, blend, opacity, 3D, ▲ ▼ and a grip to drag; a group
//             is a folder (▾ / ▸) with its members indented under it.
//
// fx.js composites in this order: 2D layers in place, each run of consecutive 3D
// layers sorted by depth among themselves through the camera.
(function () {
  const MV = window.MV;
  const P = MV.params;
  const S = MV.space;

  const ui = {};
  let builtKey = '';
  let drag = null;
  let onBuilt = () => {};

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  const ids = () => MV.clips.objectIds();
  const is3d = (id) => !!P.opt(id + '.3d', 0);
  const isGroup = (id) => /^g\d+$/.test(id || '');
  const G = () => MV.groups;
  const alive = (id) => (isGroup(id) ? G().exists(id) : !!P.specs[id + '.x'] && MV.clips.object(id) != null);

  // ---- 3D switch and migration ---------------------------------------------

  // A z the old default gave objects (0.02 for each object before, up to 0.5).
  function oldDefaultZ(z) {
    if (!(z >= -1e-9 && z <= 0.5 + 1e-9)) return false;
    return Math.abs(z / 0.02 - Math.round(z / 0.02)) < 1e-4;
  }

  // An object without a saved switch: 3D if it was moved in depth or turned
  // out of the picture's plane, else 2D (its old default depth goes back to 0, so
  // switching 3D on later does not jump).
  function ensure(id) {
    if (P.opt(id + '.3d', null) != null || !P.specs[id + '.z']) return;
    const v = P.base;
    const z = v[id + '.z'];
    const moved = !oldDefaultZ(z) || Math.abs(v[id + '.rx']) > 1e-6 || Math.abs(v[id + '.ry']) > 1e-6;
    P.applyOpt(id + '.3d', moved ? 1 : 0);
    if (!moved && z !== 0) P.apply(id + '.z', 0);
  }

  function set3d(id, on) {
    if (!P.specs[id + '.x']) return;
    P.setOpt(id + '.3d', on ? 1 : 0);
    if (MV.midi) MV.midi.touched(id + '.3d');
  }

  // ---- the tree ---------------------------------------------------------------

  // The saved tree, made to hold exactly the objects and groups there are, each
  // once: new objects on top. Returns the top list (bottom first).
  function top() {
    const have = ids();
    let o = P.opt('scene.order', null);
    if (!Array.isArray(o)) {
      o = initial(have);
      P.applyOpt('scene.order', o);
      return o.slice();
    }
    const objs = new Set(have);
    const seen = new Set();
    const gs = G() ? G().ids() : [];
    const groupsNow = {};
    const clean = (list, depth) => {
      const out = [];
      for (const id of Array.isArray(list) ? list : []) {
        if (seen.has(id)) continue;
        if (isGroup(id)) {
          if (!gs.includes(id) || depth > G().MAX_DEPTH) continue;
          seen.add(id);
          groupsNow[id] = clean(G().members(id), depth + 1);
          out.push(id);
        } else if (objs.has(id)) { seen.add(id); out.push(id); }
      }
      return out;
    };
    const out = clean(o, 1);
    for (const g of gs) if (!seen.has(g)) { seen.add(g); groupsNow[g] = clean(G().members(g), 2); out.push(g); }
    for (const id of have) if (!seen.has(id)) out.push(id);
    if (out.length !== o.length || out.some((x, i) => x !== o[i])) P.applyOpt('scene.order', out);
    for (const g in groupsNow) {
      const was = G().members(g);
      const now = groupsNow[g];
      if (was.length !== now.length || was.some((x, i) => x !== now[i])) G().setMembers(g, now);
    }
    return out.slice();
  }

  // A group's members, bottom first (after top() has tidied them).
  function members(g) { return G() ? G().members(g) : []; }

  // Every object in drawing order, bottom first (the tree read depth first).
  function order() {
    const out = [];
    const walk = (list) => { for (const id of list) { if (isGroup(id)) walk(members(id)); else out.push(id); } };
    walk(top());
    return out;
  }

  // From depth through the current camera: the farthest at the bottom.
  function initial(have) {
    const v = P.base;
    const cam = S.camera({ x: v['cam.x'] || 0, y: v['cam.y'] || 0, z: v['cam.z'] == null ? S.DIST : v['cam.z'], yaw: v['cam.yaw'] || 0,
      pitch: v['cam.pitch'] || 0, roll: v['cam.roll'] || 0, fov: v['cam.fov'] || S.FOV }, S.pic().w / S.pic().h);
    const d = (id) => S.depth(cam, [v[id + '.x'] || 0, v[id + '.y'] || 0, v[id + '.z'] || 0]);
    return have.map((id, i) => ({ id, i, d: d(id) })).sort((a, b) => b.d - a.d || a.i - b.i).map((x) => x.id);
  }

  // The group an id is in, or null at the top.
  function parentOf(id) {
    if (!G()) return null;
    for (const g of G().ids()) if (members(g).includes(id)) return g;
    return null;
  }
  function containerOf(parent) { return parent ? members(parent) : top(); }
  function setContainer(parent, list) {
    if (parent) G().setMembers(parent, list);
    else P.setOpt('scene.order', list);
  }
  // The ids from an item up to the top: [top-level ancestor, ..., id].
  function chain(id) {
    const out = [id];
    for (let p = parentOf(id); p; p = parentOf(p)) out.unshift(p);
    return out;
  }
  function inSubtree(g, id) { for (let p = parentOf(id); p; p = parentOf(p)) if (p === g) return true; return false; }
  // Every object in a group, however deep.
  function objectsOf(id) {
    if (!isGroup(id)) return [id];
    const out = [];
    for (const m of members(id)) out.push(...objectsOf(m));
    return out;
  }
  function anyVisible(id) { return objectsOf(id).some((o) => MV.clips.visible(o)); }

  // A new group takes the place of the topmost of its members in their list.
  function adopt(g, list, parent) {
    const c = containerOf(parent);
    const mine = c.filter((x) => list.includes(x));
    const last = mine[mine.length - 1];
    const out = [];
    for (const x of c) {
      if (x === last) out.push(g);
      if (!mine.includes(x)) out.push(x);
    }
    G().setMembers(g, mine);
    setContainer(parent, out);
    builtKey = '';
  }
  // A group is going: its members take its place.
  function release(g) {
    const parent = parentOf(g);
    const c = containerOf(parent);
    const mem = members(g);
    const out = [];
    for (const x of c) { if (x === g) out.push(...mem); else out.push(x); }
    G().setMembers(g, []);
    setContainer(parent, out);
    builtKey = '';
  }

  function save(o) { P.setOpt('scene.order', o); }

  // ---- what the list shows ------------------------------------------------------

  const selected = (id) => sel.ids.includes(id);
  function listedItem(id) {
    if (isGroup(id)) return selected(id) || members(id).some(listedItem);
    const shown = MV.clips.shownIds().includes(id);
    return shown || MV.clips.visible(id) || id === MV.clips.selectedObject || selected(id);
  }
  // The listed layers of a list, bottom first.
  function listedIn(parent) { return containerOf(parent).filter(listedItem); }
  // Every listed object, bottom first (as before groups).
  function listed() { return order().filter((id) => listedItem(id)); }

  // Put id at place j (0 = bottom) among the listed layers of its list.
  function place(id, j) {
    const parent = parentOf(id);
    const o = containerOf(parent).filter((x) => x !== id);
    const list = listedIn(parent).filter((x) => x !== id);
    j = P.clamp(j, 0, list.length);
    if (!list.length) o.push(id);
    else if (j >= list.length) o.splice(o.indexOf(list[list.length - 1]) + 1, 0, id);
    else o.splice(o.indexOf(list[j]), 0, id);
    setContainer(parent, o);
  }

  // One step up (+1) or down (-1) among the listed layers of its list.
  function step(id, d) {
    const parent = parentOf(id);
    const list = listedIn(parent);
    const i = list.indexOf(id);
    if (i < 0) {
      // Not listed (hidden): move it in the whole list.
      const o = containerOf(parent);
      const k = o.indexOf(id);
      if (k < 0) return;
      o.splice(k, 1);
      o.splice(P.clamp(k + d, 0, o.length), 0, id);
      setContainer(parent, o);
      return;
    }
    place(id, i + d);
  }

  function toFront(id) { const p = parentOf(id); const o = containerOf(p).filter((x) => x !== id); o.push(id); setContainer(p, o); }
  function toBack(id) { const p = parentOf(id); const o = containerOf(p).filter((x) => x !== id); o.unshift(id); setContainer(p, o); }

  // An object was shown: it goes on top (of its own list).
  function raise(id) {
    const o = containerOf(parentOf(id));
    if (o[o.length - 1] === id) return;
    toFront(id);
  }

  // ---- the selection ------------------------------------------------------------

  let sel = { ids: [], primary: null };
  // Keep it in step with the object selected elsewhere (a pad, Tab, a click on the picture).
  function sync() {
    sel.ids = sel.ids.filter(alive);
    if (sel.primary && !sel.ids.includes(sel.primary)) sel.primary = sel.ids[sel.ids.length - 1] || null;
    const so = MV.clips.selectedObject;
    if (so) {
      if (sel.primary !== so) sel = sel.ids.includes(so) ? { ids: sel.ids, primary: so } : { ids: [so], primary: so };
    } else if (sel.primary && !isGroup(sel.primary)) {
      sel = { ids: [], primary: null };
    }
  }
  function selection() { sync(); return sel.ids.slice(); }
  function primary() { sync(); return sel.primary; }

  // Select these layers; primary is the one the inspector shows when alone.
  function select(list, prim) {
    list = Array.from(new Set((list || []).filter(alive)));
    prim = list.includes(prim) ? prim : list[list.length - 1] || null;
    sel = { ids: list, primary: prim };
    if (!prim) { if (MV.clips.selectedObject) MV.clips.selectObject(null); else notify(); return; }
    if (isGroup(prim)) { MV.clips.selectObject(null, true); notify(); return; }
    if (MV.clips.selectedObject !== prim) MV.clips.selectObject(prim);
    else notify();
  }
  // Shift-click: in or out of the selection.
  function toggle(id) {
    sync();
    if (!alive(id)) return;
    const ids2 = sel.ids.includes(id) ? sel.ids.filter((x) => x !== id) : sel.ids.concat(id);
    const prim = sel.ids.includes(id) ? (sel.primary === id ? ids2[ids2.length - 1] : sel.primary) : id;
    select(ids2, prim);
  }
  function notify() { if (api.onSelection) api.onSelection(sel.ids.slice(), sel.primary); }

  // The layer a click on object id picks: in the list the selection is in (so a
  // click goes on picking among a group's members once one is selected), else at
  // the top. deep: the object itself (Alt-click).
  function levelOf(id, deep) {
    const c = chain(id);
    if (deep) return id;
    sync();
    const ctx = sel.primary ? parentOf(sel.primary) : null;
    if (ctx) for (const x of c) if (parentOf(x) === ctx) return x;
    return c[0];
  }
  // A double-click on object id: one level further in than the selection, or null
  // when the object itself is selected already.
  function diveOf(id) {
    const c = chain(id);
    sync();
    const i = c.indexOf(sel.primary);
    if (i >= 0 && i < c.length - 1) return c[i + 1];
    if (i < 0 && c.length > 1) return c[1];
    return null;
  }

  // The layers a move acts on: the selection, less anything inside a selected group.
  function movers() {
    const s = selection();
    return s.filter((id) => !s.some((g) => g !== id && isGroup(g) && inSubtree(g, id)));
  }

  // ---- the panel ------------------------------------------------------------

  function folded() { return new Set(P.opt('layers.fold', [])); }
  function fold(g, on) {
    const f = folded();
    if (on == null ? !f.has(g) : on) f.add(g); else f.delete(g);
    P.setOpt('layers.fold', Array.from(f).filter((x) => G().exists(x)));
    builtKey = '';
  }

  function groupNow() {
    const g = G().create(movers());
    if (!g) { if (MV.clips.say) MV.clips.say(G().why); return null; }
    select([g], g);
    return g;
  }
  function ungroupNow(g) {
    g = g || primary();
    if (!isGroup(g)) {
      // The selected layer's group, if it is in one.
      g = sel.primary ? parentOf(sel.primary) : null;
      if (!g) return null;
    }
    const mem = G().ungroup(g);
    select(mem.filter(alive), mem[mem.length - 1]);
    return mem;
  }

  function build(box) {
    ui.box = box;
    const head = el('div', 'panehead');
    const h = el('h2', '', 'Layers');
    h.title = 'The layers showing, front on top. 2D layers lie flat on the picture in this order, whatever their depth; 3D layers next to each other in the list are sorted by depth through the camera. Drag ⠿ or use ▲ ▼ to restack; a newly shown object goes on top. Shift-click rows to select several; Group (⌘G) puts them in a group, a folder that has its own transform, blend, opacity and effects.';
    const all2 = el('button', 'btn sm', 'All 2D');
    all2.title = 'Every object flat on the picture, in the list\'s order';
    all2.addEventListener('click', () => { for (const id of ids()) if (is3d(id)) set3d(id, false); });
    const all3 = el('button', 'btn sm', 'All 3D');
    all3.title = 'Every object in the 3D space, seen through the camera';
    all3.addEventListener('click', () => { for (const id of ids()) if (!is3d(id)) set3d(id, true); });
    const grp = (ui.group = el('button', 'btn sm lgroupbtn', 'Group'));
    grp.title = 'Put the selected layers in a group (⌘G / Ctrl-G). Shift-click layers to select several. A group with an effect, a blend or under 100% opacity is drawn as one picture.';
    grp.addEventListener('click', () => P.target('layer.group').fire());
    head.append(h, el('span', 'grow'), all2, all3, grp);
    ui.list = el('div', 'llist');
    ui.empty = el('p', 'hint lempty', 'Nothing showing. Press a pad to show its object here.');
    box.append(head, ui.list, ui.empty);
    if (MV.sets) box.append(MV.sets.listEl()); // the kept sets (sets.js)
  }

  function nameOf(id) { return isGroup(id) ? G().name(id) : MV.clips.objectName(id); }

  function row(id, depth, parent) {
    const grpRow = isGroup(id);
    const r = el('div', 'lrow' + (grpRow ? ' lgroup' : ''));
    r.dataset.obj = id;
    r.dataset.parent = parent || '';
    if (depth) r.style.marginLeft = depth * 14 + 'px';
    r.style.setProperty('--c', MV.colours.css(MV.colours.keyOf(id)));
    const grip = el('span', 'grip lgrip', '⠿');
    grip.title = 'Drag to restack (among the layers next to it)';
    grip.addEventListener('pointerdown', (e) => startDrag(e, id, r));
    const chip = el('i', 'lchip');
    // A small icon of its shape (mesh.js), empty while it is flat.
    const shp = el('span', 'lshape');
    const name = el('span', 'lname');
    let eye;
    if (grpRow) {
      eye = el('button', 'btn sm lfold', '▾');
      eye.title = 'Fold or unfold this group';
      eye.addEventListener('click', () => fold(id));
    } else {
      eye = el('button', 'btn sm leye', '◉');
      eye.title = 'Show or hide (as its pad does)';
      eye.dataset.map = id + '.show';
      eye.addEventListener('click', () => { MV.clips.selectObject(id); P.target(id + '.show').fire(); });
    }
    const blend = el('select', 'lblend');
    blend.setAttribute('aria-label', 'Blend of ' + nameOf(id));
    blend.title = grpRow ? 'How this group is laid over what is under it (any blend but Normal draws the group as one picture)' : 'How this layer is laid over what is under it';
    MV.clips.fillBlends(blend);
    blend.addEventListener('change', () => P.setOpt(id + '.blend', MV.clips.readBlend(blend.value)));
    // While the blend is Chroma key: a button to its key's controls (Object tab).
    const keyB = el('button', 'btn sm lkey', 'Key');
    keyB.title = 'The chroma key\'s colour, eyedropper, similarity, softness and spill (Object tab)';
    keyB.hidden = true;
    keyB.addEventListener('click', () => { MV.clips.selectObject(id); if (MV.mixer) MV.mixer.reveal(id + '.key.sim'); });
    const bwrap = el('span', 'lbwrap');
    bwrap.append(blend, keyB);
    const op = el('input', 'lop');
    op.type = 'range';
    op.min = 0; op.max = 1; op.step = 0.001;
    op.title = 'Opacity (double-click: 100%)';
    op.setAttribute('aria-label', 'Opacity of ' + nameOf(id));
    op.dataset.map = id + '.opacity';
    op.addEventListener('input', () => { P.set(id + '.opacity', P.denorm(id + '.opacity', parseFloat(op.value))); if (MV.midi) MV.midi.touched(id + '.opacity'); });
    op.addEventListener('dblclick', () => P.reset(id + '.opacity'));
    const opDot = P.learnDot(id + '.opacity', 'opacity of ' + nameOf(id).split(' · ')[0].toLowerCase());
    const d3 = el('button', 'btn sm l3d', '3D');
    d3.title = 'Off: flat on the picture (X, Y, scale, rotate Z), stacked by this list. On: in the 3D space, seen through the camera.';
    d3.dataset.map = id + '.3d';
    d3.addEventListener('click', () => set3d(id, !is3d(id)));
    const upB = el('button', 'btn sm lmv', '▲');
    upB.title = 'Bring forward';
    upB.addEventListener('click', () => step(id, 1));
    const dnB = el('button', 'btn sm lmv', '▼');
    dnB.title = 'Send backward';
    dnB.addEventListener('click', () => step(id, -1));
    const namew = el('span', 'lnamew');
    namew.append(shp, name);
    r.append(grip, chip, namew, eye, bwrap, op, opDot, d3, upB, dnB);
    r.addEventListener('click', (e) => {
      if (e.target.closest('button, select, input, .grip')) return;
      if (e.shiftKey) toggle(id);
      else select([id], id);
    });
    r._ui = { name, shp, eye, blend, keyB, op, d3, upB, dnB };
    return r;
  }

  function startDrag(e, id, r) {
    if (e.button) return;
    e.preventDefault();
    try { e.target.setPointerCapture(e.pointerId); } catch (err) { /* synthetic event */ }
    drag = { id, row: r, at: null };
    r.classList.add('dragging');
    // Only among the rows of the same list.
    const sibs = () => Array.from(ui.list.children).filter((x) => x !== r && x.dataset.parent === r.dataset.parent);
    const mv = (ev) => {
      // Where it would land: by the rows' middles, top of the list = front.
      const rows = sibs();
      let k = rows.length;
      for (let i = 0; i < rows.length; i++) {
        const b = rows[i].getBoundingClientRect();
        if (ev.clientY < b.top + b.height / 2) { k = i; break; }
      }
      drag.at = rows.length - k; // count from the bottom
      for (const x of ui.list.children) x.classList.remove('dropabove', 'dropbelow');
      if (rows[k]) rows[k].classList.add('dropabove');
      else if (rows.length) rows[rows.length - 1].classList.add('dropbelow');
    };
    const end = () => {
      e.target.removeEventListener('pointermove', mv);
      e.target.removeEventListener('pointerup', end);
      e.target.removeEventListener('pointercancel', end);
      for (const x of ui.list.children) x.classList.remove('dropabove', 'dropbelow', 'dragging');
      const d = drag;
      drag = null;
      if (d && d.at != null) place(d.id, d.at);
    };
    e.target.addEventListener('pointermove', mv);
    e.target.addEventListener('pointerup', end);
    e.target.addEventListener('pointercancel', end);
  }

  // The rows, front first: [id, depth, parent].
  function rows() {
    const out = [];
    const f = folded();
    const walk = (parent, depth) => {
      const list = listedIn(parent);
      for (let i = list.length - 1; i >= 0; i--) {
        out.push([list[i], depth, parent]);
        if (isGroup(list[i]) && !f.has(list[i])) walk(list[i], depth + 1);
      }
    };
    walk(null, 0);
    return out;
  }

  function paint() {
    if (!ui.box || drag) return;
    if (!ui.box.offsetParent && ui.list.children.length) return; // pane closed
    sync();
    const list = rows();
    const key = list.map((x) => x.join(':')).join(',') + '|' + Array.from(folded()).join();
    if (key !== builtKey) {
      builtKey = key;
      ui.list.textContent = '';
      for (const [id, depth, parent] of list) ui.list.append(row(id, depth, parent));
      ui.empty.hidden = list.length > 0;
      onBuilt();
    }
    const f = folded();
    const kids = Array.from(ui.list.children);
    kids.forEach((r) => {
      const id = r.dataset.obj;
      const u = r._ui;
      if (!P.specs[id + '.x']) return;
      const grp = isGroup(id);
      const shown = grp ? anyVisible(id) : MV.clips.visible(id);
      r.classList.toggle('picked', selected(id));
      r.classList.toggle('off', !shown);
      if (grp) {
        const t = (f.has(id) ? '▸' : '▾');
        if (u.eye.textContent !== t) u.eye.textContent = t;
        const n = members(id).length;
        const name = G().name(id) + ' · ' + n + (n === 1 ? ' layer' : ' layers') + (G().flattened(id) ? ' · flat' : '');
        if (u.name.textContent !== name) { u.name.textContent = name; u.name.title = G().flattened(id) ? 'Drawn as one picture (its effects, blend or opacity)' : 'Its layers are drawn in the scene, under the group\'s transform'; }
      } else {
        u.eye.classList.toggle('on', shown);
        const name = MV.clips.padOf(id) + 1 + ' · ' + (MV.clips.objectName(id).split(' · ')[1] || '');
        if (u.name.textContent !== name) { u.name.textContent = name; u.name.title = MV.clips.objectName(id); }
        const ic = MV.mesh.icon(id);
        if (u.shp.textContent !== ic) { u.shp.textContent = ic; u.shp.title = ic ? 'Shape: ' + MV.mesh.summary(id) : ''; }
      }
      const b = String(P.opt(id + '.blend', 0));
      if (u.blend.value !== b) MV.clips.setBlendMenu(u.blend, b);
      u.keyB.hidden = grp || b !== String(MV.clips.chromaKey);
      if (document.activeElement !== u.op) {
        const nv = String(P.norm(id + '.opacity', P.base[id + '.opacity'])); // where its own value is, like the slider rows
        if (u.op.value !== nv) u.op.value = nv;
      }
      u.d3.classList.toggle('on', is3d(id));
      const sib = kids.filter((x) => x.dataset.parent === r.dataset.parent);
      const k = sib.indexOf(r);
      u.upB.disabled = k === 0;
      u.dnB.disabled = k === sib.length - 1;
    });
    if (ui.group) ui.group.disabled = movers().length < 1;
  }

  const api = (MV.layers = {
    init(opts) {
      if (MV.groups) MV.groups.init({ fx: opts.fx });
      for (const id of ids()) ensure(id);
      top();
      for (const id of ids()) button(id);
      if (opts.box) build(opts.box);
      if (opts.onBuilt) onBuilt = opts.onBuilt;
      const one = () => { const id = primary(); return id && P.specs[id + '.x'] ? id : null; };
      P.button('layer.front', () => { const id = one(); if (id) toFront(id); });
      P.button('layer.forward', () => { const id = one(); if (id) step(id, 1); });
      P.button('layer.backward', () => { const id = one(); if (id) step(id, -1); });
      P.button('layer.back', () => { const id = one(); if (id) toBack(id); });
      P.button('layer.3d', () => { const id = one(); if (id) set3d(id, !is3d(id)); });
      P.button('layer.all2d', () => { for (const id of ids()) if (is3d(id)) set3d(id, false); });
      P.button('layer.all3d', () => { for (const id of ids()) if (!is3d(id)) set3d(id, true); });
      P.button('layer.group', () => groupNow());
      P.button('layer.ungroup', () => ungroupNow());
    },
    // Objects came or went (clips.onObjects).
    changed(what) {
      if (what.added) { ensure(what.added); button(what.added); }
      if (what.removed) { P.unbutton(what.removed + '.3d'); P.dropOpt(what.removed + '.3d'); }
      top();
      if (what.removed && MV.groups) MV.groups.prune();
      builtKey = '';
    },
    onSelection: null, // (ids, primary) the selection changed
    is3d,
    set3d,
    order,
    top,
    members,
    parentOf,
    chain,
    objectsOf,
    anyVisible,
    adopt,
    release,
    listed,
    listedIn,
    raise,
    step,
    place,
    toFront,
    toBack,
    paint,
    oldDefaultZ,
    selection,
    get primary() { return primary(); },
    select,
    toggle,
    levelOf,
    diveOf,
    movers,
    group: groupNow,
    ungroup: ungroupNow,
    fold,
    isGroup,
    nameOf,
  });

  function button(id) { P.button(id + '.3d', () => set3d(id, !is3d(id))); }
})();
