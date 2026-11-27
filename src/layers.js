// Layers: the stack order of the objects and each one's 3D switch, as in After
// Effects (docs/SCENE.md, "Layers: 2D and 3D").
//
//   order     opt 'scene.order': every object's id, the bottom of the stack first.
//             An object that is shown goes on top; restacking is a person's
//             action (the Layers list, the palette's Bring to front / Send
//             backward…). A save without one starts from depth (nearest on top).
//   3D        opt 'o<k>.3d' (0/1), also a button of the same id (MIDI-learnable)
//             and an arrangement toggle lane. A 2D layer is flat on the picture:
//             X, Y, Scale, Rotate Z and Opacity only, never moved by the camera,
//             drawn exactly as a 3D layer at z = 0 facing the default camera.
//             New objects are 2D; a saved object without the switch is 3D if its
//             Z, Rotate X or Rotate Y were moved, else 2D.
//   panel     the Layers list under the pad grid (Perform): the objects showing
//             (and the selected one if hidden), front on top, each with its colour,
//             pad and clip, eye, blend, opacity, 3D, ▲ ▼ and a grip to drag.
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
    const v = P.values;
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

  // ---- order ----------------------------------------------------------------

  // The saved order, made to hold exactly the objects there are: new ones on top.
  function order() {
    const have = ids();
    let o = P.opt('scene.order', null);
    if (!Array.isArray(o)) {
      o = initial(have);
      P.applyOpt('scene.order', o);
      return o.slice();
    }
    const set = new Set(have);
    const out = o.filter((id, i) => set.has(id) && o.indexOf(id) === i);
    for (const id of have) if (!out.includes(id)) out.push(id);
    if (out.length !== o.length || out.some((x, i) => x !== o[i])) P.applyOpt('scene.order', out);
    return out.slice();
  }

  // From depth through the current camera: the farthest at the bottom.
  function initial(have) {
    const v = P.values;
    const cam = S.camera({ x: v['cam.x'] || 0, y: v['cam.y'] || 0, z: v['cam.z'] == null ? S.DIST : v['cam.z'], yaw: v['cam.yaw'] || 0,
      pitch: v['cam.pitch'] || 0, roll: v['cam.roll'] || 0, fov: v['cam.fov'] || S.FOV }, S.pic().w / S.pic().h);
    const d = (id) => S.depth(cam, [v[id + '.x'] || 0, v[id + '.y'] || 0, v[id + '.z'] || 0]);
    return have.map((id, i) => ({ id, i, d: d(id) })).sort((a, b) => b.d - a.d || a.i - b.i).map((x) => x.id);
  }

  function save(o) { P.setOpt('scene.order', o); }

  // What the list shows, bottom first: the objects showing, and the selected one.
  function listed() {
    const sel = MV.clips.selectedObject;
    const shown = new Set(MV.clips.shownIds());
    return order().filter((id) => shown.has(id) || MV.clips.visible(id) || id === sel);
  }

  // Put id at place j (0 = bottom) among the listed objects, keeping the others' order.
  function place(id, j) {
    const o = order().filter((x) => x !== id);
    const list = listed().filter((x) => x !== id);
    j = P.clamp(j, 0, list.length);
    if (!list.length) o.push(id);
    else if (j >= list.length) o.splice(o.indexOf(list[list.length - 1]) + 1, 0, id);
    else o.splice(o.indexOf(list[j]), 0, id);
    save(o);
  }

  // One step up (+1) or down (-1) among the listed objects.
  function step(id, d) {
    const list = listed();
    const i = list.indexOf(id);
    if (i < 0) {
      // Not listed (hidden): move it in the whole order.
      const o = order();
      const k = o.indexOf(id);
      if (k < 0) return;
      o.splice(k, 1);
      o.splice(P.clamp(k + d, 0, o.length), 0, id);
      save(o);
      return;
    }
    place(id, i + d);
  }

  function toFront(id) { const o = order().filter((x) => x !== id); o.push(id); save(o); }
  function toBack(id) { const o = order().filter((x) => x !== id); o.unshift(id); save(o); }

  // An object was shown: it goes on top.
  function raise(id) {
    const o = order();
    if (o[o.length - 1] === id) return;
    toFront(id);
  }

  const sel = () => {
    const id = MV.clips.selectedObject;
    return id && P.specs[id + '.x'] ? id : null;
  };

  // ---- the panel ------------------------------------------------------------

  function build(box) {
    ui.box = box;
    const head = el('div', 'panehead');
    const h = el('h2', '', 'Layers');
    h.title = 'The objects showing, front on top. 2D layers lie flat on the picture in this order, whatever their depth; 3D layers next to each other in the list are sorted by depth through the camera. Drag ⠿ or use ▲ ▼ to restack; a newly shown object goes on top.';
    const all2 = el('button', 'btn sm', 'All 2D');
    all2.title = 'Every object flat on the picture, in the list\'s order';
    all2.addEventListener('click', () => { for (const id of ids()) if (is3d(id)) set3d(id, false); });
    const all3 = el('button', 'btn sm', 'All 3D');
    all3.title = 'Every object in the 3D space, seen through the camera';
    all3.addEventListener('click', () => { for (const id of ids()) if (!is3d(id)) set3d(id, true); });
    head.append(h, el('span', 'grow'), all2, all3);
    ui.list = el('div', 'llist');
    ui.empty = el('p', 'hint lempty', 'Nothing showing. Press a pad to show its object here.');
    box.append(head, ui.list, ui.empty);
  }

  function row(id) {
    const r = el('div', 'lrow');
    r.dataset.obj = id;
    r.style.setProperty('--c', MV.colours.css(MV.colours.keyOf(id)));
    const grip = el('span', 'grip lgrip', '⠿');
    grip.title = 'Drag to restack';
    grip.addEventListener('pointerdown', (e) => startDrag(e, id, r));
    const chip = el('i', 'lchip');
    const name = el('span', 'lname');
    const eye = el('button', 'btn sm leye', '◉');
    eye.title = 'Show or hide (as its pad does)';
    eye.dataset.map = id + '.show';
    eye.addEventListener('click', () => { MV.clips.selectObject(id); P.target(id + '.show').fire(); });
    const blend = el('select', 'lblend');
    blend.setAttribute('aria-label', 'Blend of ' + MV.clips.objectName(id));
    blend.title = 'How this layer is laid over what is under it';
    MV.clips.fillBlends(blend);
    blend.addEventListener('change', () => P.setOpt(id + '.blend', parseInt(blend.value, 10)));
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
    op.setAttribute('aria-label', 'Opacity of ' + MV.clips.objectName(id));
    op.dataset.map = id + '.opacity';
    op.addEventListener('input', () => { P.set(id + '.opacity', P.denorm(id + '.opacity', parseFloat(op.value))); if (MV.midi) MV.midi.touched(id + '.opacity'); });
    op.addEventListener('dblclick', () => P.reset(id + '.opacity'));
    const opDot = P.learnDot(id + '.opacity', 'opacity of object ' + id.slice(1));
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
    r.append(grip, chip, name, eye, bwrap, op, opDot, d3, upB, dnB);
    r.addEventListener('click', (e) => {
      if (e.target.closest('button, select, input, .grip')) return;
      MV.clips.selectObject(id);
    });
    r._ui = { name, eye, blend, keyB, op, d3, upB, dnB };
    return r;
  }

  function startDrag(e, id, r) {
    if (e.button) return;
    e.preventDefault();
    try { e.target.setPointerCapture(e.pointerId); } catch (err) { /* synthetic event */ }
    drag = { id, row: r, at: null };
    r.classList.add('dragging');
    const mv = (ev) => {
      // Where it would land: by the rows' middles, top of the list = front.
      const rows = Array.from(ui.list.children).filter((x) => x !== r);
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

  function paint() {
    if (!ui.box || drag) return;
    if (!ui.box.offsetParent && ui.list.children.length) return; // pane closed
    const list = listed();
    const key = list.join(',');
    if (key !== builtKey) {
      builtKey = key;
      ui.list.textContent = '';
      for (let i = list.length - 1; i >= 0; i--) ui.list.append(row(list[i]));
      ui.empty.hidden = list.length > 0;
      onBuilt();
    }
    const selId = MV.clips.selectedObject;
    const n = list.length;
    Array.from(ui.list.children).forEach((r, k) => {
      const id = r.dataset.obj;
      const u = r._ui;
      if (!P.specs[id + '.x']) return;
      const shown = MV.clips.visible(id);
      r.classList.toggle('picked', id === selId);
      r.classList.toggle('off', !shown);
      u.eye.classList.toggle('on', shown);
      const name = MV.clips.padOf(id) + 1 + ' · ' + (MV.clips.objectName(id).split(' · ')[1] || '');
      if (u.name.textContent !== name) { u.name.textContent = name; u.name.title = MV.clips.objectName(id); }
      const b = String(P.opt(id + '.blend', 0));
      if (u.blend.value !== b) u.blend.value = b;
      u.keyB.hidden = b !== String(MV.clips.chromaKey);
      if (document.activeElement !== u.op) {
        const nv = String(P.norm(id + '.opacity', P.values[id + '.opacity']));
        if (u.op.value !== nv) u.op.value = nv;
      }
      u.d3.classList.toggle('on', is3d(id));
      u.upB.disabled = k === 0;
      u.dnB.disabled = k === n - 1;
    });
  }

  MV.layers = {
    init(opts) {
      for (const id of ids()) ensure(id);
      order();
      for (const id of ids()) button(id);
      if (opts.box) build(opts.box);
      if (opts.onBuilt) onBuilt = opts.onBuilt;
      P.button('layer.front', () => { const id = sel(); if (id) toFront(id); });
      P.button('layer.forward', () => { const id = sel(); if (id) step(id, 1); });
      P.button('layer.backward', () => { const id = sel(); if (id) step(id, -1); });
      P.button('layer.back', () => { const id = sel(); if (id) toBack(id); });
      P.button('layer.3d', () => { const id = sel(); if (id) set3d(id, !is3d(id)); });
      P.button('layer.all2d', () => { for (const id of ids()) if (is3d(id)) set3d(id, false); });
      P.button('layer.all3d', () => { for (const id of ids()) if (!is3d(id)) set3d(id, true); });
    },
    // Objects came or went (clips.onObjects).
    changed(what) {
      if (what.added) { ensure(what.added); button(what.added); }
      if (what.removed) { P.unbutton(what.removed + '.3d'); P.dropOpt(what.removed + '.3d'); }
      order();
      builtKey = '';
    },
    is3d,
    set3d,
    order,
    listed,
    raise,
    step,
    place,
    toFront,
    toBack,
    paint,
    oldDefaultZ,
  };

  function button(id) { P.button(id + '.3d', () => set3d(id, !is3d(id))); }
})();
