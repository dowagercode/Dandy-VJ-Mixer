// Moving things in the 3D scene by hand (docs/SCENE.md, "Moving objects"): the
// camera's sliders, the mouse on the picture, the selection overlay, the view
// buttons and each object's top-down map.
//
// On the picture (Perform and Arrange):
//   click an object         select it (click empty space to let it go; Tab /
//                           Shift-Tab go through the objects showing)
//   drag it                 move it in the plane facing the camera, at its depth
//   wheel / Shift-drag      push it away or pull it closer, along the view
//   Alt-drag / Alt-wheel    turn it like a trackball (Y and X) / roll it (Z)
//   corner handles          scale it
//   snapping (snap.js)      a move snaps the selection's screen box to the picture's
//                           edges, centre and thirds, other objects, even spacing and
//                           the grid, showing guides; turning snaps near 15°, scaling
//                           near round factors. ⌘ / Ctrl while dragging: no snapping
//                           (with Snap off, ⌘ gives fixed steps: 0.25 units, 15°,
//                           scale in quarters)
//   double-click it         put its transform back (double-click empty space: fullscreen)
//   arrow keys              nudge X / Y; Shift+arrows nudge Z; [ ] roll
//   drag empty space        orbit the camera round the scene's centre
//   right-drag              pan the camera (and the centre it orbits)
//   wheel on empty space    dolly the camera in and out
// A 2D layer (layers.js) lies flat on the picture and the camera does not move
// it: dragging moves X / Y, the handles scale, Alt-drag turns it about its centre
// (Rotate Z), Shift-wheel scales it, the plain wheel and Shift+arrows leave its
// depth alone (Shift+arrows nudge it ten times further). Picking goes down the
// layer stack from the top: a 2D layer under the pointer wins over everything
// below it; among a run of 3D layers next to each other in the stack the nearest
// along the ray wins.
// Every move is a slider change (P.set), so MIDI mapping, the arrangement's
// recording and pickup work as for any slider.
//
// The outline and handles are an SVG laid over the canvas: they are never drawn
// into the picture, the Output window or a recording.
//
// Camera: sliders cam.x, cam.y, cam.z (position), cam.yaw, cam.pitch, cam.roll
// (degrees) and cam.fov, plus the point it orbits round (opt 'cam.target'). The
// default looks down -Z at a z = 0 object of height 2 filling the picture.
(function () {
  const MV = window.MV;
  const P = MV.params;
  const S = MV.space;
  const SVG = 'http://www.w3.org/2000/svg';

  const CAM = [
    { id: 'cam.x', label: 'X', min: -50, max: 50, def: 0, anchor: 0, curve: 2.2, fmt: (v) => v.toFixed(2) },
    { id: 'cam.y', label: 'Y', min: -50, max: 50, def: 0, anchor: 0, curve: 2.2, fmt: (v) => v.toFixed(2) },
    { id: 'cam.z', label: 'Z', min: -100, max: 100, def: S.DIST, anchor: S.DIST, curve: 2.6, fmt: (v) => v.toFixed(2) },
    { id: 'cam.yaw', label: 'Yaw', min: -180, max: 180, def: 0, anchor: 0, curve: 1.3, fmt: (v) => v.toFixed(1) + '°' },
    { id: 'cam.pitch', label: 'Pitch', min: -90, max: 90, def: 0, anchor: 0, curve: 1.3, fmt: (v) => v.toFixed(1) + '°' },
    { id: 'cam.roll', label: 'Roll', min: -180, max: 180, def: 0, anchor: 0, curve: 1.3, fmt: (v) => v.toFixed(1) + '°' },
    { id: 'cam.fov', label: 'Field of view', min: 10, max: 120, def: S.FOV, anchor: S.FOV, curve: 1.5, fmt: (v) => Math.round(v) + '°' },
  ];
  const SNAP = 0.25;
  const SNAP_DEG = 15;

  let fx = null;
  let stage = null;
  let canvas = null;
  let fullscreen = () => {};
  const cam = { x: 0, y: 0, z: S.DIST, yaw: 0, pitch: 0, roll: 0, fov: S.FOV };
  const ui = {};
  let drag = null;
  const maps = new Map(); // object id -> { canvas, view (frozen while dragging) }

  // v: the effective value (base + modulation: what is on the picture), for
  // geometry, picking and the overlay. b: the slider's own value, which every
  // move starts from and writes, so a move never bakes an LFO's wobble into it.
  const v = (id) => P.values[id];
  const b = (id) => P.base[id];
  function setv(id, x) {
    if (!P.specs[id]) return;
    P.set(id, x);
    if (MV.midi) MV.midi.touched(id);
  }
  // Modulation's share of an id now (effective minus base).
  const offOf = (id) => (P.specs[id] ? P.values[id] - P.base[id] : 0);
  // x is where the id should be on the picture: its base goes there less the
  // modulation it has now (for placements worked out from what is on screen).
  function setEffv(id, x) { setv(id, x - offOf(id)); }
  const snapTo = (x, step) => Math.round(x / step) * step;

  // ---- camera ---------------------------------------------------------------

  // The camera on the picture (the shared object, refilled each call), or, with
  // get, a new one from those values.
  function camera(get) {
    const c = get ? {} : cam;
    get = get || v;
    c.x = get('cam.x'); c.y = get('cam.y'); c.z = get('cam.z');
    c.yaw = get('cam.yaw'); c.pitch = get('cam.pitch'); c.roll = get('cam.roll');
    c.fov = get('cam.fov');
    return c;
  }
  function camNow() { return S.camera(camera(), canvas.width / canvas.height); }
  // The camera as the sliders' own values put it (Fit works there).
  function camBase() { return S.camera(camera(b), canvas.width / canvas.height); }

  // The point the camera orbits round: the one saved, if it is in front of the
  // camera; otherwise a point straight ahead at the default distance.
  function target(c) {
    const t = P.opt('cam.target', null);
    const T = Array.isArray(t) && t.length === 3 && t.every((x) => typeof x === 'number' && isFinite(x)) ? t : [0, 0, 0];
    const d = S.depth(c, T);
    if (d > 0.1) {
      // Keep the target on the view axis, at its distance (automation may have turned the camera).
      return S.add(c.pos, S.scl(c.fwd, d));
    }
    return S.add(c.pos, S.scl(c.fwd, S.DIST));
  }

  // Put the camera at yaw, pitch (degrees), dist from point t, looking at it.
  function lookAt(t, yaw, pitch, dist, roll) {
    pitch = P.clamp(pitch, -90, 90);
    yaw = ((((yaw + 180) % 360) + 360) % 360) - 180;
    const R = S.rot3(yaw * S.RAD, pitch * S.RAD, 0);
    const back = [R[2], R[5], R[8]];
    const pos = S.add(t, S.scl(back, dist));
    setEffv('cam.yaw', yaw);
    setEffv('cam.pitch', pitch);
    if (roll != null) setEffv('cam.roll', roll);
    setEffv('cam.x', pos[0]);
    setEffv('cam.y', pos[1]);
    setEffv('cam.z', pos[2]);
    P.setOpt('cam.target', t.map((x) => Math.round(x * 1e4) / 1e4));
  }

  // The view buttons: Front, Top, Side, Reset. Front, Top and Side look at the
  // point the camera orbits from the same distance.
  function view(which) {
    const c = camNow();
    const t = target(c);
    if (which === 'reset') { resetCamera(); return; }
    // From the same distance, or further back if that is what it takes to see
    // every object showing (from above, objects stand edge on and spread in depth).
    let reach = 0;
    for (const id of MV.clips.objectIds()) {
      if (!MV.clips.visible(id) || !real(id)) continue; // the camera moves 3D layers only
      const o = objState(id);
      const [hw, hh] = half(id, o);
      reach = Math.max(reach, S.len(S.sub([o.x, o.y, o.z], t)) + Math.hypot(hw, hh));
    }
    // The narrower way across the picture decides (a portrait picture's width).
    const dist = Math.max(0.5, S.len(S.sub(t, c.pos)), (reach * 1.1) / (c.tan * Math.min(1, c.aspect)));
    if (which === 'front') lookAt(t, 0, 0, dist, 0);
    else if (which === 'top') lookAt(t, 0, -90, dist, 0);
    else if (which === 'side') lookAt(t, 90, 0, dist, 0);
  }

  function resetCamera() {
    for (const s of CAM) { P.reset(s.id); }
    P.setOpt('cam.target', [0, 0, 0]);
  }

  function orbit(d0, dx, dy) {
    lookAt(d0.t, d0.yaw - dx * 0.3, d0.pitch - dy * 0.3, d0.dist);
  }

  function pan(d0, dx, dy) {
    const k = (d0.dist * 2 * d0.c.tan) / (rect().height || 1);
    const move = S.add(S.scl(d0.c.right, -dx * k), S.scl(d0.c.up, dy * k));
    // From the camera's own values at the start of the drag.
    const pos = S.add(d0.cb, move);
    setv('cam.x', pos[0]);
    setv('cam.y', pos[1]);
    setv('cam.z', pos[2]);
    P.setOpt('cam.target', S.add(d0.t, move).map((x) => Math.round(x * 1e4) / 1e4));
  }

  function dolly(amount) {
    const c = camNow();
    const t = target(c);
    const dist = S.len(S.sub(t, c.pos));
    const step = P.clamp(amount * Math.max(dist, 0.5), -dist + 0.3, 50);
    const pos = S.add([b('cam.x'), b('cam.y'), b('cam.z')], S.scl(c.fwd, step));
    setv('cam.x', pos[0]);
    setv('cam.y', pos[1]);
    setv('cam.z', pos[2]);
    P.setOpt('cam.target', t.map((x) => Math.round(x * 1e4) / 1e4));
  }

  // ---- picking --------------------------------------------------------------

  function rect() { return canvas.getBoundingClientRect(); }

  // Client px to the picture's -1..1 (up positive).
  function ndc(e) {
    const r = rect();
    return [((e.clientX - r.left) / r.width) * 2 - 1, 1 - ((e.clientY - r.top) / r.height) * 2];
  }

  const is3d = (id) => MV.layers.is3d(id);
  const isGroup = (id) => /^g\d+$/.test(id || '');
  const GR = () => MV.groups;
  const FLAT = { x: 0, y: 0, z: S.DIST, yaw: 0, pitch: 0, roll: 0, fov: S.FOV };
  // The camera 2D layers are seen through: the default one, always.
  function flatCam() { return S.camera(FLAT, canvas.width / canvas.height); }
  // Where everything is on the picture, through the groups (groups.js resolve).
  function res() { return GR().resolve(); }
  // An item's place on the picture: { T, s, cam, parent, d3 } (groups.js), or null.
  function effOf(id, R) { return (R || res()).eff.get(id) || null; }
  // Is it seen through the real camera (a 3D layer, or inside a 3D group's card).
  function real(id, R) { const e = effOf(id, R); return e ? e.cam === 'real' : is3d(id); }
  // The camera an object is seen through.
  function camOf(id, R) { return real(id, R) ? camNow() : flatCam(); }
  const visibleItem = (id) => (isGroup(id) ? MV.layers.anyVisible(id) : MV.clips.visible(id));

  // Where an object is as it is drawn: a 2D layer at z = 0, facing the picture;
  // inside groups, with their transforms.
  function objState(id, R) {
    const e = effOf(id, R);
    if (e) return Object.assign({}, e.s);
    const d3 = is3d(id);
    return {
      x: v(id + '.x'), y: v(id + '.y'), z: d3 ? v(id + '.z') : 0,
      rx: d3 ? v(id + '.rx') : 0, ry: d3 ? v(id + '.ry') : 0, rz: v(id + '.rz'), scale: v(id + '.scale'),
    };
  }

  // Half width and height of an object on its quad (its frame included).
  function half(id, o) {
    const ext = fx.extent(id);
    const hw = ext ? ext.hw : 16 / 9;
    const hh = ext ? ext.hh : 1;
    return [hw * o.scale, hh * o.scale];
  }

  // The object showing under the point (nx, ny): { id, t, u, v, p } or null.
  // Down the layer stack from the top: a 2D layer hit is the answer; a run of 3D
  // layers next to each other is one group, where the nearest hit along the ray
  // wins. A flattened group (groups.js) is one layer: what is hit in it is
  // the answer (a 3D group's, as a 3D layer).
  function pick(nx, ny) {
    const R = res();
    const r3 = S.ray(camNow(), nx, ny);
    const r2 = S.ray(flatCam(), nx, ny);
    const hit = (id) => {
      const e = R.eff.get(id);
      if (!e) return null;
      const o = e.s;
      const [hw, hh] = half(id, o);
      const h = S.hitQuad(e.cam === 'real' ? r3 : r2, o, hw, hh);
      return h ? Object.assign({ id }, h) : null;
    };
    const inList = (list) => {
      let best = null; // the nearest hit in the 3D run being looked at
      for (let i = list.length - 1; i >= 0; i--) {
        const e = list[i];
        let h, d3;
        if (typeof e === 'string') {
          if (!MV.clips.visible(e) || !fx.extent(e)) continue;
          h = hit(e);
          const L = R.local.get(e);
          d3 = L ? L.d3 : is3d(e);
        } else {
          h = inList(e.children);
          d3 = e.d3;
        }
        if (d3) { if (h && (!best || h.t < best.t)) best = h; continue; }
        if (best) return best; // the run above this 2D layer had a hit
        if (h) return h;
      }
      return best;
    };
    return inList(R.tree);
  }

  // An object's corners on the screen, in px relative to the canvas, or null. A
  // group's: the box round its objects showing.
  function corners(id, R) {
    R = R || res();
    if (isGroup(id)) {
      const b = boxOf(MV.layers.objectsOf(id), R);
      return b ? [[b[0], b[1]], [b[2], b[1]], [b[2], b[3]], [b[0], b[3]]] : null;
    }
    if (!MV.clips.visible(id) || !fx.extent(id)) return null;
    const c = camOf(id, R);
    const o = objState(id, R);
    const [hw, hh] = half(id, o);
    const a = S.axes(o);
    const ctr = [o.x, o.y, o.z];
    const r = rect();
    const out = [];
    for (const [sx, sy] of [[-1, 1], [1, 1], [1, -1], [-1, -1]]) {
      const p = S.add(ctr, S.add(S.scl(a.x, sx * hw), S.scl(a.y, sy * hh)));
      const q = S.project(c, p);
      if (!q) return null;
      out.push([((q[0] + 1) / 2) * r.width, ((1 - q[1]) / 2) * r.height]);
    }
    return out;
  }
  // The box [x0, y0, x1, y1] (px on the canvas) round these items' corners, or null.
  function boxOf(list, R) {
    let b = null;
    for (const id of list) {
      const pts = corners(id, R);
      if (!pts) continue;
      for (const p of pts) {
        if (!b) b = [p[0], p[1], p[0], p[1]];
        else { b[0] = Math.min(b[0], p[0]); b[1] = Math.min(b[1], p[1]); b[2] = Math.max(b[2], p[0]); b[3] = Math.max(b[3], p[1]); }
      }
    }
    return b;
  }

  // An object's centre on the screen, in client px (for tests), or null. A
  // group's: its pivot (where its X, Y, Z put its anchor).
  function screenOf(id, R) {
    const c = camOf(id, R);
    const o = objState(id, R);
    const q = S.project(c, [o.x, o.y, o.z]);
    if (!q) return null;
    const r = rect();
    return { x: r.left + ((q[0] + 1) / 2) * r.width, y: r.top + ((1 - q[1]) / 2) * r.height };
  }

  // ---- moving the selection (several layers, or one inside a group) ------------
  //
  // Each layer moves on the picture as its own transform allows and the change is
  // put back into its own params through its parents (groups.js), so a move is
  // the same whatever groups it is in. Moves: each follows the pointer at its own
  // depth (a 2D one on the picture, a 3D one in the plane facing the camera).
  // Scale and Alt-drag turn: about the selection's shared centre on the picture
  // (the middle of the box round it), each 3D layer keeping its depth; when every
  // layer is 3D, Alt-drag is a trackball about their shared centre in the space.

  // Does a gesture on these need the general path (else the one-object code below).
  function general(list) { return list.length > 1 || list.some((id) => MV.layers.parentOf(id)); }

  function moverState(list, R) {
    R = R || res();
    const c3 = camNow(), c2 = flatCam();
    return list.map((id) => {
      const e = R.eff.get(id);
      if (!e) return null;
      return { id, T: e.T, parent: e.parent, d3: e.d3, real: e.cam === 'real', cam: e.cam === 'real' ? c3 : c2, off: offsets(id) };
    }).filter(Boolean);
  }
  // What modulation adds to an item's transform params when a gesture starts:
  // the gesture is worked out on the picture (effective values) and its result
  // written less these, so the base moves by the gesture alone. Scale as a ratio.
  const XKEYS = ['x', 'y', 'z', 'rx', 'ry', 'rz', 'scale'];
  function offsets(id) {
    const o = {};
    for (const k of XKEYS) {
      const key = id + '.' + k;
      if (!P.specs[key]) continue;
      o[k] = k === 'scale' ? (P.values[key] ? P.base[key] / P.values[key] : 1) : P.values[key] - P.base[key];
    }
    return o;
  }
  // Put an item at world transform T: its own params through its parent.
  function setEff(it, T, what) {
    const L = GR().stateOf(GR().compose(GR().inverse(it.parent), T));
    const off = it.off || {};
    const put = (k, x, w) => { const d = off[k] || 0; setv(it.id + '.' + k, w ? wrap(x - d) : x - d); };
    if (what.pos) {
      put('x', L.x);
      put('y', L.y);
      if (it.d3) put('z', L.z);
    }
    if (what.rot) {
      if (it.d3) { put('rx', L.rx, true); put('ry', L.ry, true); }
      put('rz', L.rz, true);
    }
    if (what.scale) setv(it.id + '.scale', L.scale * (off.scale == null ? 1 : off.scale));
  }
  // Scale by k and turn by th (radians, anticlockwise on the picture) about the
  // picture point cn (-1..1), keeping each one's depth.
  function screenMove(it, cn, th, k) {
    const c = it.cam;
    const q = S.sub(it.T.t, c.pos);
    const d = S.dot(q, c.fwd), a = S.dot(q, c.right), b = S.dot(q, c.up);
    const ca = cn[0] * d * c.tan * c.aspect, cb = cn[1] * d * c.tan;
    const co = Math.cos(th), si = Math.sin(th);
    const a2 = ca + k * (co * (a - ca) - si * (b - cb));
    const b2 = cb + k * (si * (a - ca) + co * (b - cb));
    const t = S.add(c.pos, S.add(S.add(S.scl(c.right, a2), S.scl(c.up, b2)), S.scl(c.fwd, d)));
    const R = th ? GR().compose({ R: GR().rotAxis(S.scl(c.fwd, -1), th), s: 1, t: [0, 0, 0] }, { R: it.T.R, s: 1, t: [0, 0, 0] }).R : it.T.R;
    setEff(it, { R, s: it.T.s * k, t }, { pos: true, rot: !!th, scale: k !== 1 });
  }
  // The selection's shared centre: on the canvas (px) and on the picture (-1..1).
  function sharedCentre(list, R) {
    const b = boxOf(list, R);
    if (!b) return null;
    const r = rect();
    const x = (b[0] + b[2]) / 2, y = (b[1] + b[3]) / 2;
    return { px: [r.left + x, r.top + y], n: [(x / r.width) * 2 - 1, 1 - (y / r.height) * 2], box: b };
  }
  // A trackball turn Rd (from a drag of dx, dy px) about the 3D items' centre.
  function trackball(items, dx, dy, snap) {
    const c = camNow();
    let ay = dx * 0.5, ax = dy * 0.5;
    if (snap) { ay = snap(ay); ax = snap(ax); }
    const Rd = GR().compose({ R: GR().rotAxis(c.up, ay * S.RAD), s: 1, t: [0, 0, 0] }, { R: GR().rotAxis(c.right, ax * S.RAD), s: 1, t: [0, 0, 0] }).R;
    turnAbout(items, Rd);
  }
  function turnAbout(items, Rd) {
    let C = [0, 0, 0];
    for (const it of items) C = S.add(C, it.T.t);
    C = S.scl(C, 1 / Math.max(1, items.length));
    for (const it of items) {
      const t = S.add(C, GR().mv(Rd, S.sub(it.T.t, C)));
      const R = GR().compose({ R: Rd, s: 1, t: [0, 0, 0] }, { R: it.T.R, s: 1, t: [0, 0, 0] }).R;
      setEff(it, { R, s: it.T.s, t }, { pos: true, rot: true });
    }
  }
  function shift(it, d) { setEff(it, { R: it.T.R, s: it.T.s, t: S.add(it.T.t, d) }, { pos: true }); }

  // ---- snapping (snap.js) ---------------------------------------------------------

  // The world move, in the plane facing camera c at point p's depth, that moves p
  // by (dx, dy) px on the screen.
  function screenDelta(c, p, dx, dy) {
    const k = (2 * Math.max(0.05, S.depth(c, p)) * c.tan) / (rect().height || 1);
    return S.add(S.scl(c.right, dx * k), S.scl(c.up, -dy * k));
  }
  // The px (dx, dy) that snaps the box round these moving layers, or null; the drag
  // keeps its snapping (the other objects' boxes, from when it started) in d.snapS.
  function snapDelta(d, list) {
    if (!d.snapS) {
      const R = res();
      const moving = new Set(list.flatMap((id) => (isGroup(id) ? MV.layers.objectsOf(id) : [id])));
      const others = MV.clips.objectIds().filter((id) => !moving.has(id) && MV.clips.visible(id)).map((id) => boxOf([id], R));
      const r = rect();
      d.snapS = MV.snap.begin(others, r.width, r.height);
    }
    const bx = boxOf(list);
    if (!bx) { d.snapS.guides = []; return null; }
    const c = MV.snap.fit(d.snapS, bx);
    return c[0] || c[1] ? c : null;
  }

  // ---- Fit arrangement to screen ------------------------------------------------

  // Scale and move everything showing so that, together, it fits the picture with a
  // small margin (docs/SCENE.md, "Output format and Fit"). The camera stays where it
  // is: 2D layers are scaled and moved on the picture; each 3D layer keeps its depth
  // from the camera and is moved across the view and scaled by the same amount, so
  // the whole picture is scaled about one point, as if it were one flat layer. A 3D
  // layer partly behind the camera is first brought in front of it, to the default
  // distance. Every change is a slider change (P.set): an armed arrangement records it.
  // Returns how many objects it fitted.
  const FIT_MARGIN = 0.05; // of the picture's half width / height on each side
  let lastFit = null;      // { id: { x, y, z, scale } } before the last Fit, for Undo fit

  // The layers Fit moves: those at the top of the tree that show (a group as one,
  // about its pivot), with their own params in o.
  function fitItems() {
    return MV.layers.top().filter((id) => P.specs[id + '.x'] && visibleItem(id)).map((id) => {
      const ext = isGroup(id) ? null : fx.extent(id);
      const o = GR().own(id, b);
      return { id, d3: is3d(id), group: isGroup(id), o, hw: ext ? ext.hw : 16 / 9, hh: ext ? ext.hh : 1 };
    });
  }

  // The picture box (-1..1 each way) every object showing covers, with the items'
  // params as they are in o (not yet set), or null if none can be seen.
  function fitBounds(items, c3, c2) {
    const ov = new Map(items.map((it) => [it.id, it.o]));
    const get = (k) => {
      const i = k.indexOf('.');
      const o = ov.get(k.slice(0, i));
      const key = k.slice(i + 1);
      return o && key in o ? o[key] : P.base[k];
    };
    const R = GR().resolve(get);
    let b = null;
    for (const id of MV.clips.objectIds()) {
      if (!MV.clips.visible(id)) continue;
      const e = R.eff.get(id);
      if (!e) continue;
      const ext = fx.extent(id);
      const c = e.cam === 'real' ? c3 : c2;
      const o = e.s;
      const a = S.axes(o);
      const hw = (ext ? ext.hw : 16 / 9) * o.scale, hh = (ext ? ext.hh : 1) * o.scale;
      for (const [sx, sy] of [[-1, 1], [1, 1], [1, -1], [-1, -1]]) {
        const p = S.add([o.x, o.y, o.z], S.add(S.scl(a.x, sx * hw), S.scl(a.y, sy * hh)));
        const q = S.project(c, p);
        if (!q) continue;
        if (!b) b = [q[0], q[0], q[1], q[1]];
        else { b[0] = Math.min(b[0], q[0]); b[1] = Math.max(b[1], q[0]); b[2] = Math.min(b[2], q[1]); b[3] = Math.max(b[3], q[1]); }
      }
    }
    return b;
  }

  function fit() {
    const items = fitItems();
    if (!items.length) return 0;
    // In the sliders' own values: Fit places the bases, whatever modulation adds on top.
    const c3 = camBase();
    const c2 = flatCam();
    const lim = (id, k, x) => { const sp = P.specs[id + '.' + k]; return sp ? P.clamp(x, sp.min, sp.max) : x; };
    const before = {};
    for (const it of items) before[it.id] = { x: b(it.id + '.x'), y: b(it.id + '.y'), z: b(it.id + '.z'), scale: b(it.id + '.scale') };
    // A 3D layer with a corner behind the camera comes to the default distance in front of it.
    for (const it of items) {
      if (!it.d3 || it.group) continue;
      const a = S.axes(it.o);
      const r = Math.hypot(it.hw, it.hh) * it.o.scale;
      const ctr = [it.o.x, it.o.y, it.o.z];
      const d = S.depth(c3, ctr);
      const near = [-1, 1].some((sx) => [-1, 1].some((sy) =>
        S.depth(c3, S.add(ctr, S.add(S.scl(a.x, sx * it.hw * it.o.scale), S.scl(a.y, sy * it.hh * it.o.scale)))) < 0.1));
      if (!near) continue;
      const p = S.add(ctr, S.scl(c3.fwd, Math.max(S.DIST, r + 0.3) - d));
      it.o.x = lim(it.id, 'x', p[0]); it.o.y = lim(it.id, 'y', p[1]); it.o.z = lim(it.id, 'z', p[2]);
    }
    const usable = 2 * (1 - FIT_MARGIN);
    for (let pass = 0; pass < 6; pass++) {
      const b = fitBounds(items, c3, c2);
      if (!b) break;
      const k = Math.min(usable / Math.max(1e-6, b[1] - b[0]), usable / Math.max(1e-6, b[3] - b[2]));
      const cx = (b[0] + b[1]) / 2, cy = (b[2] + b[3]) / 2;
      if (Math.abs(k - 1) < 1e-4 && Math.abs(cx) < 1e-4 && Math.abs(cy) < 1e-4) break;
      for (const it of items) {
        const c = it.d3 ? c3 : c2;
        const q = S.sub([it.o.x, it.o.y, it.o.z], c.pos);
        const d = S.dot(q, c.fwd);
        const ax = (S.dot(q, c.right) - cx * d * c.tan * c.aspect) * k;
        const ay = (S.dot(q, c.up) - cy * d * c.tan) * k;
        const p = S.add(c.pos, S.add(S.add(S.scl(c.right, ax), S.scl(c.up, ay)), S.scl(c.fwd, d)));
        it.o.x = lim(it.id, 'x', p[0]);
        it.o.y = lim(it.id, 'y', p[1]);
        if (it.d3) it.o.z = lim(it.id, 'z', p[2]);
        it.o.scale = lim(it.id, 'scale', it.o.scale * k);
      }
    }
    const r4 = (x) => Math.round(x * 1e4) / 1e4;
    for (const it of items) {
      setv(it.id + '.x', r4(it.o.x));
      setv(it.id + '.y', r4(it.o.y));
      if (it.d3) setv(it.id + '.z', r4(it.o.z));
      setv(it.id + '.scale', r4(it.o.scale));
    }
    lastFit = before;
    return items.length;
  }

  // Put back what the last Fit changed (one step).
  function undoFit() {
    if (!lastFit) return false;
    const was = lastFit;
    lastFit = null;
    for (const id in was) {
      if (!P.specs[id + '.x']) continue;
      for (const k of ['x', 'y', 'z', 'scale']) if (b(id + '.' + k) !== was[id][k]) setv(id + '.' + k, was[id][k]);
    }
    return true;
  }

  // ---- the mouse on the picture ---------------------------------------------

  function active() {
    const m = MV.mixer && MV.mixer.mode;
    return (m === 'perform' || m === 'arrange') && !document.fullscreenElement;
  }

  // Select one layer (null: none), as a click does.
  function select(id) {
    if (id && MV.layers.selection().length === 1 && MV.layers.primary === id) return;
    MV.layers.select(id ? [id] : [], id);
  }
  const inSel = (id) => MV.layers.selection().includes(id);

  // Where the ray through (nx, ny) meets the plane through p facing the camera.
  function onPlane(c, nx, ny, p) {
    const r = S.ray(c, nx, ny);
    const t = S.hitPlane(r, p, S.scl(c.fwd, -1));
    return t == null ? null : S.add(r.o, S.scl(r.d, t));
  }

  // The drag of one top-level layer (as it always was): d gets mode, o, c, ctr...
  function setupOne(d, id, nx, ny, alt, shift) {
    const c = camNow();
    const o = objState(id);
    const ctr = [o.x, o.y, o.z];
    const flat = !real(id);
    const oc = flat ? flatCam() : c;
    // A 2D layer: drag moves it (Shift too: it has no depth), Alt-drag turns it about its centre.
    const mode = alt ? (flat ? 'spin' : 'rotate') : shift && !flat ? 'depth' : 'move';
    const sc = screenOf(id);
    // The move starts from the sliders' own values; the plane it follows is the one on screen.
    const ob = { x: b(id + '.x'), y: b(id + '.y'), z: P.specs[id + '.z'] ? b(id + '.z') : 0, rx: P.specs[id + '.rx'] ? b(id + '.rx') : 0, ry: P.specs[id + '.ry'] ? b(id + '.ry') : 0, rz: b(id + '.rz'), scale: b(id + '.scale') };
    Object.assign(d, { mode, id, o: ob, c: oc, ctr, flat, hit0: onPlane(oc, nx, ny, ctr), dist: Math.max(0.5, S.depth(oc, ctr)),
      sc, a0: sc ? Math.atan2(d.y - sc.y, d.x - sc.x) : 0 });
  }
  // The drag of the selection (several, or one inside a group).
  function setupAll(d, grabbed, nx, ny, alt, shift) {
    const list = MV.layers.movers();
    const items = moverState(list);
    const sh = sharedCentre(list);
    for (const it of items) {
      it.hit0 = onPlane(it.cam, nx, ny, it.T.t);
      it.dist = Math.max(0.5, S.depth(it.cam, it.T.t));
    }
    const grab3d = real(grabbed);
    const mode = alt ? (items.every((it) => it.real) ? 'trackball' : 'spinall') : shift && grab3d ? 'depthall' : 'moveall';
    Object.assign(d, { mode, items, sh, a0: sh ? Math.atan2(d.y - sh.px[1], d.x - sh.px[0]) : 0 });
  }

  function down(e) {
    if (!active() || e.target.closest('.viewbtns')) return;
    const handle = e.target.closest && e.target.closest('.handle');
    const [nx, ny] = ndc(e);
    const c = camNow();
    const base = { x: e.clientX, y: e.clientY, moved: false, pid: e.pointerId, nx, ny };
    const sel = MV.layers.movers();
    if (handle && sel.length) {
      if (!general(sel)) {
        const id = sel[0];
        const ctr = screenOf(id);
        drag = Object.assign(base, { mode: 'scale', id, s0: b(id + '.scale'), ctr, r0: Math.hypot(e.clientX - ctr.x, e.clientY - ctr.y) || 1 });
      } else {
        const sh = sharedCentre(sel);
        if (!sh) return;
        drag = Object.assign(base, { mode: 'scaleall', items: moverState(sel), sh, r0: Math.hypot(e.clientX - sh.px[0], e.clientY - sh.px[1]) || 1 });
      }
    } else if (e.button === 2 || e.button === 1) {
      const t = target(c);
      drag = Object.assign(base, { mode: 'pan', c, t, dist: S.len(S.sub(t, c.pos)), cb: [b('cam.x'), b('cam.y'), b('cam.z')] });
    } else if (e.button === 0) {
      const hit = pick(nx, ny);
      if (hit) {
        const item = MV.layers.levelOf(hit.id, false);
        // Shift-click adds or takes away and Alt-click picks the object itself,
        // both on release; a drag moves the selection (or this layer, if it is not in it).
        if (!e.shiftKey && !e.altKey && !inSel(item)) select(item);
        drag = Object.assign(base, { mode: 'pending', item, hitId: hit.id, alt: e.altKey, shift: e.shiftKey });
      } else if (e.shiftKey) {
        drag = Object.assign(base, { mode: 'box', box: null });
      } else {
        const t = target(c);
        drag = Object.assign(base, { mode: 'orbit', c, t, dist: Math.max(0.3, S.len(S.sub(t, c.pos))), yaw: v('cam.yaw'), pitch: v('cam.pitch') });
      }
    } else return;
    e.preventDefault();
    try { stage.setPointerCapture(e.pointerId); } catch (err) { /* synthetic event */ }
  }

  function move(e) {
    if (!drag || (e.pointerId != null && drag.pid != null && e.pointerId !== drag.pid)) return;
    const dx = e.clientX - drag.x;
    const dy = e.clientY - drag.y;
    if (!drag.moved && Math.hypot(dx, dy) < 3) return;
    drag.moved = true;
    // Snapping (snap.js) unless ⌘ / Ctrl bypasses it; with Snap off, ⌘ gives fixed steps.
    const smart = MV.snap.live(e);
    const snap = (e.metaKey || e.ctrlKey) && !MV.snap.on();
    if (!smart && drag.snapS) drag.snapS.guides = [];
    if (drag.mode === 'pending') {
      // The drag starts: on the selection if the layer is in it, else on the layer alone.
      if (!inSel(drag.item)) select(drag.item);
      const list = MV.layers.movers();
      if (general(list)) setupAll(drag, drag.item, drag.nx, drag.ny, drag.alt, drag.shift);
      else setupOne(drag, list[0] || drag.item, drag.nx, drag.ny, drag.alt, drag.shift);
    }
    const id = drag.id;
    if (drag.mode === 'orbit') orbit(drag, dx, dy);
    else if (drag.mode === 'pan') pan(drag, dx, dy);
    else if (drag.mode === 'box') {
      const r = rect();
      drag.box = [drag.x - r.left, drag.y - r.top, e.clientX - r.left, e.clientY - r.top];
    } else if (drag.mode === 'move') {
      const [nx, ny] = ndc(e);
      const p = drag.hit0 && onPlane(drag.c, nx, ny, drag.ctr);
      if (!p) return;
      let pos = S.add([drag.o.x, drag.o.y, drag.o.z], S.sub(p, drag.hit0));
      if (snap) pos = pos.map((x) => snapTo(x, SNAP));
      const put = () => { setv(id + '.x', pos[0]); setv(id + '.y', pos[1]); if (!drag.flat) setv(id + '.z', pos[2]); };
      put();
      // Snap the box on the screen, then move that far at its depth (twice: a turned
      // 3D layer's box does not quite shift as its centre does).
      for (let k = 0; smart && k < 2; k++) {
        const c = snapDelta(drag, [id]);
        if (!c) break;
        pos = S.add(pos, screenDelta(drag.c, drag.ctr, c[0], c[1]));
        put();
      }
    } else if (drag.mode === 'spin') {
      // Turn a 2D layer about its centre on the screen (the screen's y runs down).
      if (!drag.sc) return;
      const a = Math.atan2(e.clientY - drag.sc.y, e.clientX - drag.sc.x);
      let rz = drag.o.rz - ((a - drag.a0) * 180) / Math.PI;
      if (snap) rz = snapTo(rz, SNAP_DEG);
      else if (smart) rz = MV.snap.angle(rz);
      setv(id + '.rz', wrap(rz));
    } else if (drag.mode === 'depth') {
      // Up pushes it away, down pulls it nearer, faster the further it is.
      const k = drag.dist * 0.006;
      let pos = S.add([drag.o.x, drag.o.y, drag.o.z], S.scl(drag.c.fwd, -dy * k));
      if (snap) pos = pos.map((x) => snapTo(x, SNAP));
      setv(id + '.x', pos[0]);
      setv(id + '.y', pos[1]);
      setv(id + '.z', pos[2]);
    } else if (drag.mode === 'rotate') {
      let ry = drag.o.ry + dx * 0.5;
      let rx = drag.o.rx + dy * 0.5;
      if (snap) { ry = snapTo(ry, SNAP_DEG); rx = snapTo(rx, SNAP_DEG); }
      else if (smart) { ry = MV.snap.angle(ry); rx = MV.snap.angle(rx); }
      setv(id + '.ry', wrap(ry));
      setv(id + '.rx', wrap(rx));
    } else if (drag.mode === 'scale') {
      const r = Math.hypot(e.clientX - drag.ctr.x, e.clientY - drag.ctr.y);
      let s = drag.s0 * (r / drag.r0);
      if (snap) s = Math.max(SNAP, snapTo(s, SNAP));
      else if (smart) s = MV.snap.factor(s, r, drag.r0, drag.s0);
      setv(id + '.scale', s);
    } else if (drag.mode === 'moveall') {
      const [nx, ny] = ndc(e);
      // Each follows the pointer at its own depth (Snap off, ⌘: the move in steps of 0.25).
      const moved = [];
      for (const it of drag.items) {
        const p = it.hit0 && onPlane(it.cam, nx, ny, it.T.t);
        if (!p) continue;
        let d = S.sub(p, it.hit0);
        if (snap) d = d.map((x) => snapTo(x, SNAP));
        if (!it.d3) d[2] = 0;
        shift(it, d);
        moved.push([it, d]);
      }
      // The box round them all snaps; each moves that far on the screen at its own depth.
      for (let k = 0; smart && k < 2; k++) {
        const c = snapDelta(drag, drag.items.map((it) => it.id));
        if (!c) break;
        for (const m of moved) {
          const [it, d] = m;
          const d2 = S.add(d, screenDelta(it.cam, S.add(it.T.t, d), c[0], c[1]));
          if (!it.d3) d2[2] = 0;
          m[1] = d2;
          shift(it, d2);
        }
      }
    } else if (drag.mode === 'depthall') {
      for (const it of drag.items) if (it.real) shift(it, S.scl(it.cam.fwd, -dy * it.dist * 0.006));
    } else if (drag.mode === 'spinall') {
      if (!drag.sh) return;
      const a = Math.atan2(e.clientY - drag.sh.px[1], e.clientX - drag.sh.px[0]);
      let th = -(a - drag.a0);
      if (snap) th = snapTo(th / S.RAD, SNAP_DEG) * S.RAD;
      else if (smart) th = MV.snap.angle(th / S.RAD) * S.RAD;
      for (const it of drag.items) screenMove(it, drag.sh.n, th, 1);
    } else if (drag.mode === 'trackball') {
      trackball(drag.items, dx, dy, snap ? (a) => snapTo(a, SNAP_DEG) : smart ? MV.snap.angle : null);
    } else if (drag.mode === 'scaleall') {
      const r = Math.hypot(e.clientX - drag.sh.px[0], e.clientY - drag.sh.px[1]);
      let k = r / drag.r0;
      if (snap) k = Math.max(SNAP, snapTo(k, SNAP));
      else if (smart) k = MV.snap.factor(k, r, drag.r0, 1);
      for (const it of drag.items) screenMove(it, drag.sh.n, 0, k);
    }
  }

  const wrap = (a) => ((((a + 180) % 360) + 360) % 360) - 180;

  function up(e) {
    if (!drag) return;
    const d = drag;
    drag = null;
    // A click on empty space (no drag) lets the selection go.
    if (!d.moved && d.mode === 'orbit') select(null);
    if (!d.moved && d.mode === 'pending') {
      if (d.shift) MV.layers.toggle(d.item);
      else if (d.alt) select(MV.layers.levelOf(d.hitId, true));
      else if (MV.layers.selection().length > 1) select(d.item);
    }
    if (d.mode === 'box' && d.box) boxSelect(d.box);
    if (e && e.type === 'pointerup') { try { stage.releasePointerCapture(d.pid); } catch (err) { /* synthetic */ } }
  }

  // Shift-drag on empty space: every layer at the top level whose box meets the
  // rubber band joins the selection.
  function boxSelect(bx) {
    const [x0, x1] = [Math.min(bx[0], bx[2]), Math.max(bx[0], bx[2])];
    const [y0, y1] = [Math.min(bx[1], bx[3]), Math.max(bx[1], bx[3])];
    const R = res();
    const got = MV.layers.top().filter((id) => {
      if (!visibleItem(id)) return false;
      const b = boxOf([id], R);
      return b && b[0] <= x1 && b[2] >= x0 && b[1] <= y1 && b[3] >= y0;
    });
    if (!got.length) return;
    const now = MV.layers.selection();
    MV.layers.select(now.concat(got.filter((id) => !now.includes(id))), got[got.length - 1]);
  }

  function wheel(e) {
    if (!active() || e.target.closest('.viewbtns')) return;
    e.preventDefault();
    const d = e.deltaY || e.deltaX || 0;
    if (!d) return;
    const [nx, ny] = ndc(e);
    const hit = pick(nx, ny);
    if (!hit) { dolly(-d * 0.0015); return; }
    const item = MV.layers.levelOf(hit.id, false);
    if (!inSel(item)) select(item);
    const list = MV.layers.movers();
    if (general(list)) {
      const items = moverState(list);
      if (e.altKey) { const sh = sharedCentre(list); if (sh) for (const it of items) screenMove(it, sh.n, d * 0.1 * S.RAD, 1); return; }
      if (e.shiftKey) { const sh = sharedCentre(list); if (sh) for (const it of items) screenMove(it, sh.n, 0, Math.exp(-d * 0.0015)); return; }
      for (const it of items) {
        if (!it.real) continue; // a 2D layer has no depth
        const dist = Math.max(0.5, S.depth(it.cam, it.T.t));
        shift(it, S.scl(it.cam.fwd, dist * (Math.exp(d * 0.0015) - 1)));
      }
      return;
    }
    const id = list[0] || item;
    if (e.altKey) {
      setv(id + '.rz', wrap(b(id + '.rz') + d * 0.1));
      return;
    }
    if (!real(id)) {
      // A 2D layer has no depth: Shift-wheel scales it, the plain wheel leaves it be.
      if (e.shiftKey) setv(id + '.scale', b(id + '.scale') * Math.exp(-d * 0.0015));
      return;
    }
    const c = camNow();
    const o = objState(id);
    const dist = Math.max(0.5, S.depth(c, [o.x, o.y, o.z]));
    // In steps that multiply its distance, so a notch away and a notch back cancel.
    const pos = S.add([b(id + '.x'), b(id + '.y'), b(id + '.z')], S.scl(c.fwd, dist * (Math.exp(d * 0.0015) - 1)));
    setv(id + '.x', pos[0]);
    setv(id + '.y', pos[1]);
    setv(id + '.z', pos[2]);
  }

  // Double-click: into a group (its member under the pointer, one level in);
  // on an object already selected, its transform back to the defaults.
  function dblclick(e) {
    if (e.target.closest('.viewbtns')) return;
    if (!active()) { fullscreen(); return; }
    const [nx, ny] = ndc(e);
    const hit = pick(nx, ny);
    if (!hit) { fullscreen(); return; }
    const dive = MV.layers.diveOf(hit.id);
    if (dive) { select(dive); return; }
    select(hit.id);
    MV.clips.resetTransform(hit.id);
  }

  // Keys for the selection, when nothing else wants them (a field, a slider
  // with focus, the palette).
  function key(e) {
    if (e.metaKey || e.ctrlKey || e.altKey || !active()) return;
    const t = e.target;
    const tag = t.tagName;
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA' || t.isContentEditable) return;
    if (e.key === 'Tab') {
      // Only from the page itself or the picture, so Tab still moves between controls.
      if (t !== document.body && t !== window && !(t.nodeType && stage.contains(t))) return;
      const list = MV.clips.objectIds().filter((id) => MV.clips.visible(id));
      if (!list.length) return;
      e.preventDefault();
      const i = list.indexOf(MV.clips.selectedObject);
      const n = list.length;
      select(list[i < 0 ? (e.shiftKey ? n - 1 : 0) : (i + (e.shiftKey ? -1 : 1) + n) % n]);
      return;
    }
    const sel = MV.layers.movers();
    if (!sel.length) return;
    if (e.key === 'Escape') { select(null); return; }
    const step = 0.05;
    if (general(sel)) {
      const items = moverState(sel);
      const go = (f) => { e.preventDefault(); for (const it of items) f(it); };
      const k2 = e.shiftKey ? step * 10 : step;
      const nudge = (it, dx, dy, dz) => shift(it, it.d3 ? [dx, dy, dz] : [dx, dy, 0]);
      if (e.key === 'ArrowLeft') go((it) => nudge(it, -(it.d3 ? step : k2), 0, 0));
      else if (e.key === 'ArrowRight') go((it) => nudge(it, it.d3 ? step : k2, 0, 0));
      else if (e.key === 'ArrowUp') go((it) => (it.d3 && e.shiftKey ? nudge(it, 0, 0, -step) : nudge(it, 0, it.d3 ? step : k2, 0)));
      else if (e.key === 'ArrowDown') go((it) => (it.d3 && e.shiftKey ? nudge(it, 0, 0, step) : nudge(it, 0, -(it.d3 ? step : k2), 0)));
      else if (e.key === '[' || e.key === ']') {
        const sh = sharedCentre(sel);
        if (sh) go((it) => screenMove(it, sh.n, (e.key === '[' ? 5 : -5) * S.RAD, 1));
      }
      return;
    }
    const id = sel[0];
    if (!P.specs[id + '.x']) return;
    const nudge = (k, d) => { e.preventDefault(); setv(id + '.' + k, b(id + '.' + k) + d); };
    if (!real(id) && e.key.startsWith('Arrow')) {
      // A 2D layer has no depth: Shift+arrows nudge it further instead.
      const k = e.shiftKey ? step * 10 : step;
      if (e.key === 'ArrowLeft') nudge('x', -k);
      else if (e.key === 'ArrowRight') nudge('x', k);
      else if (e.key === 'ArrowUp') nudge('y', k);
      else if (e.key === 'ArrowDown') nudge('y', -k);
      return;
    }
    if (e.key === 'ArrowLeft' && !e.shiftKey) nudge('x', -step);
    else if (e.key === 'ArrowRight' && !e.shiftKey) nudge('x', step);
    else if (e.key === 'ArrowUp') nudge(e.shiftKey ? 'z' : 'y', e.shiftKey ? -step : step);
    else if (e.key === 'ArrowDown') nudge(e.shiftKey ? 'z' : 'y', e.shiftKey ? step : -step);
    else if (e.key === '[') nudge('rz', 5);
    else if (e.key === ']') nudge('rz', -5);
  }

  // ---- the overlay ----------------------------------------------------------

  function svg(tag, attrs) {
    const e = document.createElementNS(SVG, tag);
    for (const k in attrs) e.setAttribute(k, attrs[k]);
    return e;
  }

  function buildOverlay() {
    const o = (ui.svg = svg('svg', { class: 'overlay', 'aria-hidden': 'true' }));
    ui.outline = svg('polygon', { class: 'outline', points: '' });
    ui.polys = [ui.outline];
    // Shift-drag on empty space: the rubber band.
    ui.band = svg('rect', { class: 'band', x: 0, y: 0, width: 0, height: 0 });
    o.append(ui.outline);
    ui.handles = [];
    for (let k = 0; k < 4; k++) {
      const h = svg('rect', { class: 'handle', width: 9, height: 9 });
      h.dataset.corner = k;
      const tip = svg('title', {});
      tip.textContent = 'Drag to scale (snaps near 50 %, 100 %, 200 % …; ⌘: no snapping)';
      h.append(tip);
      ui.handles.push(h);
      o.append(h);
    }
    o.append(ui.band);
    stage.append(o);
    const views = el('div', 'viewbtns');
    views.append(viewButtons(true), MV.snap.button());
    stage.append(views);
    ui.views = views;
  }

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  // Front / Top / Side / Reset, for the picture's corner and the Camera card.
  function viewButtons(small) {
    const row = el('div', 'seg views');
    for (const [k, name, tip] of [['front', 'Front', 'Look at the scene from the front'], ['top', 'Top', 'Look down on the scene from above'],
      ['side', 'Side', 'Look at the scene from the right'], ['reset', 'Reset', 'The camera back where it starts: one object at z = 0 fills the picture']]) {
      const b = el('button', 'btn sm', small ? name : name);
      b.dataset.view = k;
      b.title = tip;
      b.addEventListener('click', (e) => { e.stopPropagation(); view(k); });
      row.append(b);
    }
    return row;
  }

  let shownKey = '';
  // The outline over the picture: one selected object, its quad with a handle at
  // each corner (as always). Several, or a group: each one's outline (a group's,
  // the box round its objects, its objects' quads faint inside) and a dashed box
  // round them all, with the handles on its corners.
  function paint() {
    if (!ui.svg) return;
    paintMaps();
    ui.views.hidden = !active();
    paintSnap();
    const R = res();
    const sel = active() ? MV.layers.selection().filter((id) => visibleItem(id)) : [];
    const one = sel.length === 1 && !isGroup(sel[0]);
    const polys = []; // [points, class]
    let handles = null;
    if (one) {
      const pts = corners(sel[0], R);
      if (pts) { polys.push([pts, 'outline']); handles = pts; }
    } else if (sel.length) {
      for (const id of sel) {
        if (isGroup(id)) for (const o of MV.layers.objectsOf(id)) { const p = corners(o, R); if (p) polys.push([p, 'outline member']); }
        const p = corners(id, R);
        if (p) polys.push([p, 'outline', id]);
      }
      const b = boxOf(sel, R);
      if (b && (sel.length > 1)) {
        const pts = [[b[0], b[1]], [b[2], b[1]], [b[2], b[3]], [b[0], b[3]]];
        polys.push([pts, 'outline shared']);
        handles = pts;
      } else if (b) handles = [[b[0], b[1]], [b[2], b[1]], [b[2], b[3]], [b[0], b[3]]];
    }
    const box = drag && drag.mode === 'box' && drag.box;
    if (!polys.length && !box) {
      if (shownKey !== '') { shownKey = ''; ui.svg.classList.remove('on'); }
      return;
    }
    // The overlay covers the canvas exactly.
    const r = rect();
    const sr = stage.getBoundingClientRect();
    const frame = [r.left - sr.left, r.top - sr.top, r.width, r.height].map((x) => Math.round(x * 10) / 10);
    const txt = (pts) => pts.map((p) => p[0].toFixed(1) + ',' + p[1].toFixed(1)).join(' ');
    const key = frame.join(',') + '|' + polys.map((x) => x[1] + ':' + txt(x[0])).join(';') + '|' + sel.join() + '|' + (box ? box.map((q) => q.toFixed(0)).join() : '');
    if (key === shownKey) return;
    shownKey = key;
    ui.svg.classList.add('on');
    Object.assign(ui.svg.style, { left: frame[0] + 'px', top: frame[1] + 'px', width: frame[2] + 'px', height: frame[3] + 'px' });
    ui.svg.setAttribute('viewBox', '0 0 ' + frame[2] + ' ' + frame[3]);
    ui.svg.style.setProperty('--c', MV.colours.css(MV.colours.keyOf(sel[sel.length - 1] || '')));
    while (ui.polys.length < polys.length) {
      const p = svg('polygon', { class: 'outline', points: '' });
      ui.svg.insertBefore(p, ui.handles[0]);
      ui.polys.push(p);
    }
    ui.polys.forEach((p, k) => {
      const x = polys[k];
      p.style.display = x ? '' : 'none';
      if (!x) return;
      p.setAttribute('class', x[1]);
      p.setAttribute('points', txt(x[0]));
      const id = x[2] || null;
      if (id) p.style.setProperty('--c', MV.colours.css(MV.colours.keyOf(id)));
      else p.style.removeProperty('--c');
    });
    ui.handles.forEach((h, k) => {
      h.style.display = handles ? '' : 'none';
      if (!handles) return;
      h.setAttribute('x', (handles[k][0] - 4.5).toFixed(1));
      h.setAttribute('y', (handles[k][1] - 4.5).toFixed(1));
    });
    ui.band.style.display = box ? '' : 'none';
    if (box) {
      ui.band.setAttribute('x', Math.min(box[0], box[2]).toFixed(1));
      ui.band.setAttribute('y', Math.min(box[1], box[3]).toFixed(1));
      ui.band.setAttribute('width', Math.abs(box[2] - box[0]).toFixed(1));
      ui.band.setAttribute('height', Math.abs(box[3] - box[1]).toFixed(1));
    }
  }

  // The snapping guides and grid (snap.js), over the canvas as the outline is.
  function paintSnap() {
    MV.snap.paintButtons();
    let frame = null;
    if (active()) {
      const r = rect();
      const sr = stage.getBoundingClientRect();
      frame = [r.left - sr.left, r.top - sr.top, r.width, r.height].map((x) => Math.round(x * 10) / 10);
    }
    const moving = !!drag && /^move/.test(drag.mode);
    MV.snap.paint(stage, frame, moving && drag.snapS ? drag.snapS.guides : null, moving);
  }

  // ---- the top-down map -----------------------------------------------------

  // A small map from above for an object's Transform card: X across, depth up the
  // card (further away is higher), each showing object a line (its width = scale,
  // its angle = Rotate Y) in its colour, this card's object bold, the camera a
  // wedge. Drag this object's line to move it in X and Z; drag its end to turn it.
  function mapFor(id) {
    const box = el('div', 'map');
    const c = el('canvas');
    const multi = id === 'sel';
    c.title = multi ? 'From above: X across, further away up. Drag a bold line to move the selection, an end to turn it about its centre.'
      : 'From above: X across, further away up. Drag the bold line to move this object, its end to turn it.';
    const flat = el('div', 'mapflat hint');
    box.append(c, flat);
    const m = { canvas: c, view: null, id, drag: null, key: '', flat, flatText: null };
    maps.set(id, m);
    const at = (e) => {
      const r = c.getBoundingClientRect();
      return [e.clientX - r.left, e.clientY - r.top];
    };
    c.addEventListener('pointerdown', (e) => {
      if (e.button || !m.view) return;
      const mine = mineOf(m).filter((x) => real(x));
      if (!mine.length) return;
      const [px, py] = at(e);
      const W2 = m.view;
      let nearEnd = false, onLine = false;
      for (const o of mine) {
        const seg = segment(o);
        const a = W2.to(seg.a), b = W2.to(seg.b);
        if (Math.min(Math.hypot(px - a[0], py - a[1]), Math.hypot(px - b[0], py - b[1])) < 9) nearEnd = true;
        else if (distSeg([px, py], a, b) <= 10) onLine = true;
      }
      if (!nearEnd && !onLine) return;
      e.preventDefault();
      try { c.setPointerCapture(e.pointerId); } catch (err) { /* synthetic event */ }
      const list = multi ? MV.layers.movers() : [id];
      if (!multi && !general(list)) {
        const seg = segment(id);
        m.drag = nearEnd ? { mode: 'turn', mid: W2.to(seg.c) } : { mode: 'move', p0: [px, py], x0: b(id + '.x'), z0: b(id + '.z') };
        return;
      }
      // The selection, or an object inside a group: moved in the space, through its groups.
      const items = moverState(list).filter((it) => it.real);
      let cx = 0, cz = 0;
      for (const it of items) { cx += it.T.t[0]; cz += it.T.t[2]; }
      const mid = W2.to([cx / Math.max(1, items.length), cz / Math.max(1, items.length)]);
      m.drag = { mode: nearEnd ? 'turnall' : 'moveall', items, p0: [px, py], mid, a0: Math.atan2(py - mid[1], px - mid[0]) };
    });
    c.addEventListener('pointermove', (e) => {
      if (!m.drag) return;
      const [px, py] = at(e);
      const snap = e.metaKey || e.ctrlKey;
      if (m.drag.mode === 'move') {
        const k = 1 / m.view.s;
        let x = m.drag.x0 + (px - m.drag.p0[0]) * k;
        let z = m.drag.z0 + (py - m.drag.p0[1]) * k;
        if (snap) { x = snapTo(x, SNAP); z = snapTo(z, SNAP); }
        setv(id + '.x', x);
        setv(id + '.z', z);
      } else if (m.drag.mode === 'turn') {
        const mid = m.view.to([v(id + '.x'), v(id + '.z')]);
        // The object's X axis seen from above is (cos ry, -sin ry) in X, Z, and the
        // map draws Z downwards, so the pointer's angle on the map is -ry.
        let ry = (-Math.atan2(py - mid[1], px - mid[0]) * 180) / Math.PI;
        // Either end works: keep the turn nearest the current one.
        const cur = v(id + '.ry');
        if (Math.abs(wrap(ry + 180 - cur)) < Math.abs(wrap(ry - cur))) ry = wrap(ry + 180);
        if (snap) ry = snapTo(ry, SNAP_DEG);
        setv(id + '.ry', wrap(ry - offOf(id + '.ry')));
      } else if (m.drag.mode === 'moveall') {
        const k = 1 / m.view.s;
        let dx = (px - m.drag.p0[0]) * k, dz = (py - m.drag.p0[1]) * k;
        if (snap) { dx = snapTo(dx, SNAP); dz = snapTo(dz, SNAP); }
        for (const it of m.drag.items) shift(it, [dx, 0, dz]);
      } else {
        let d = -(Math.atan2(py - m.drag.mid[1], px - m.drag.mid[0]) - m.drag.a0) / S.RAD;
        if (snap) d = snapTo(d, SNAP_DEG);
        turnAbout(m.drag.items, S.rot3(d * S.RAD, 0, 0));
      }
    });
    const end = () => { m.drag = null; m.view = null; m.key = ''; };
    c.addEventListener('pointerup', end);
    c.addEventListener('pointercancel', end);
    return box;
  }

  // The objects a map draws bold: its card's object, or for the Selection card
  // every object in the selection.
  function mineOf(m) {
    if (m.id !== 'sel') return [m.id];
    const out = [];
    for (const id of MV.layers.selection()) out.push(...MV.layers.objectsOf(id));
    return out;
  }

  function distSeg(p, a, b) {
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const L = dx * dx + dy * dy || 1;
    const t = P.clamp(((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / L, 0, 1);
    return Math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy);
  }

  // An object's line on the map, in world X and Z: centre c, ends a and b.
  function segment(id) {
    const ext = fx.extent(id);
    const o = objState(id);
    const hw = (ext ? ext.hw : 16 / 9) * o.scale;
    // The object's own X axis seen from above.
    const ax = S.axes(o).x;
    const x = o.x, z = o.z;
    return { c: [x, z], a: [x - ax[0] * hw, z - ax[2] * hw], b: [x + ax[0] * hw, z + ax[2] * hw] };
  }

  function paintMaps() {
    for (const m of maps.values()) {
      if (m.id !== 'sel' && !P.specs[m.id + '.x']) { maps.delete(m.id); continue; }
      if (!m.canvas.offsetParent) continue; // not on screen
      paintMap(m);
    }
  }

  function paintMap(m) {
    const c = m.canvas;
    const w = c.clientWidth;
    const h = c.clientHeight;
    if (!w || !h) return;
    // 3D layers only: a 2D layer is flat on the picture, listed under the map.
    const mine = new Set(mineOf(m));
    const all = MV.clips.objectIds().filter((id) => mine.has(id) || MV.clips.visible(id));
    const R = res();
    const ids = all.filter((id) => real(id, R));
    const flatText = all.filter((id) => !real(id, R)).map((id) => (id === m.id ? 'this one' : String(MV.clips.padOf(id) + 1))).join(', ');
    if (flatText !== m.flatText) {
      m.flatText = flatText;
      m.flat.textContent = flatText ? 'Flat (2D, not on the map): ' + flatText : '';
      m.flat.title = 'Layers that are 2D, by pad number. Turn 3D on to place them in depth.';
    }
    const segs = ids.map((id) => ({ id, s: segment(id) }));
    const cm = camera();
    // What is drawn, as text: redraw only when it changed.
    const key = w + 'x' + h + '|' + segs.map((x) => x.id + x.s.a.concat(x.s.b).map((q) => q.toFixed(3)).join(',')).join(';')
      + '|' + [cm.x, cm.z, cm.yaw, cm.fov].map((q) => q.toFixed(2)).join(',') + (m.drag ? 'd' : '');
    if (key === m.key) return;
    m.key = key;
    // The view: fit everything (kept still while dragging, so the line follows the hand).
    if (!m.view || !m.drag) {
      let x0 = -2, x1 = 2, z0 = -2, z1 = 2;
      const grow = (p) => { x0 = Math.min(x0, p[0]); x1 = Math.max(x1, p[0]); z0 = Math.min(z0, p[1]); z1 = Math.max(z1, p[1]); };
      for (const x of segs) { grow(x.s.a); grow(x.s.b); }
      grow([cm.x, cm.z]);
      const pad = 0.6;
      x0 -= pad; x1 += pad; z0 -= pad; z1 += pad;
      const s = Math.min(w / (x1 - x0), h / (z1 - z0));
      const cx = (x0 + x1) / 2, cz = (z0 + z1) / 2;
      // Further away (smaller z) is higher up the map.
      m.view = { s, to: (p) => [w / 2 + (p[0] - cx) * s, h / 2 + (p[1] - cz) * s] };
    }
    const dpr = window.devicePixelRatio || 1;
    if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) { c.width = Math.round(w * dpr); c.height = Math.round(h * dpr); }
    const g = c.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);
    const V = m.view;
    // A faint grid of whole units.
    g.strokeStyle = 'rgba(255,255,255,.06)';
    g.lineWidth = 1;
    const unit = V.s;
    if (unit > 6) {
      const o = V.to([0, 0]);
      for (let x = o[0] % unit; x < w; x += unit) { g.beginPath(); g.moveTo(Math.round(x) + 0.5, 0); g.lineTo(Math.round(x) + 0.5, h); g.stroke(); }
      for (let y = o[1] % unit; y < h; y += unit) { g.beginPath(); g.moveTo(0, Math.round(y) + 0.5); g.lineTo(w, Math.round(y) + 0.5); g.stroke(); }
    }
    // The camera: a wedge of its field of view.
    const cp = V.to([cm.x, cm.z]);
    const yaw = cm.yaw * S.RAD;
    const f = [-Math.sin(yaw), -Math.cos(yaw)]; // forward in X, Z
    const asp = canvas.width / canvas.height;
    const half = Math.atan(S.halfTan(cm.fov || S.FOV, asp) * asp); // across the picture
    const L = 22;
    const dir = Math.atan2(f[1], f[0]);
    g.fillStyle = 'rgba(255,255,255,.12)';
    g.strokeStyle = 'rgba(255,255,255,.55)';
    g.beginPath();
    g.moveTo(cp[0], cp[1]);
    g.lineTo(cp[0] + Math.cos(dir - half) * L, cp[1] + Math.sin(dir - half) * L);
    g.lineTo(cp[0] + Math.cos(dir + half) * L, cp[1] + Math.sin(dir + half) * L);

    g.closePath();
    g.fill();
    g.stroke();
    for (const x of segs) {
      const a = V.to(x.s.a), b = V.to(x.s.b);
      const bold = mine.has(x.id);
      g.strokeStyle = MV.colours.css(MV.colours.keyOf(x.id), bold ? 1 : 0.6);
      g.globalAlpha = bold ? 1 : 0.7;
      g.lineWidth = bold ? 3 : 1.5;
      g.beginPath();
      g.moveTo(a[0], a[1]);
      g.lineTo(b[0], b[1]);
      g.stroke();
      if (bold) {
        g.fillStyle = g.strokeStyle;
        for (const p of [a, b]) g.fillRect(p[0] - 3, p[1] - 3, 6, 6);
      }
      g.globalAlpha = 1;
    }
  }

  // ---- start ----------------------------------------------------------------

  MV.scene = {
    camIds: CAM.map((s) => s.id),
    init(opts) {
      fx = opts.fx;
      stage = opts.stage;
      canvas = opts.canvas;
      fullscreen = opts.fullscreen || fullscreen;
      for (const s of CAM) P.define(s);
      buildOverlay();
      stage.addEventListener('pointerdown', down);
      stage.addEventListener('pointermove', move);
      stage.addEventListener('pointerup', up);
      stage.addEventListener('pointercancel', up);
      stage.addEventListener('wheel', wheel, { passive: false });
      stage.addEventListener('dblclick', dblclick);
      stage.addEventListener('contextmenu', (e) => { if (active()) e.preventDefault(); });
      window.addEventListener('keydown', key);
    },
    camera,
    view,
    resetCamera,
    fit,
    undoFit,
    get canUndoFit() { return !!lastFit; },
    // For tests: the picture box (-1..1) everything showing covers now, [x0, x1, y0, y1].
    bounds: () => fitBounds(fitItems(), camBase(), flatCam()),
    viewButtons,
    mapFor,
    paint,
    // For tests and other panes.
    pick: (nx, ny) => { const h = pick(nx, ny); return h ? h.id : null; },
    // The object under (nx, ny) and where on its quad: { id, u, v } (-1..1), or null.
    hit: (nx, ny) => { const h = pick(nx, ny); return h ? { id: h.id, u: h.u, v: h.v } : null; },
    screenOf,
    corners,
    // For tests: the box round these layers on the canvas [x0, y0, x1, y1] (px), and its centre in client px.
    box: (list) => boxOf(list),
    centre: (list) => { const c = sharedCentre(list); return c ? { x: c.px[0], y: c.px[1] } : null; },
    // For tests: where world point (x, z) is on an object's map, in client px (null before it is drawn).
    mapAt(id, x, z) {
      const m = maps.get(id);
      if (!m || !m.view) return null;
      const p = m.view.to([x, z]);
      const r = m.canvas.getBoundingClientRect();
      return { x: r.left + p[0], y: r.top + p[1] };
    },
    get overlay() { return ui.svg; },
    get dragging() { return drag ? drag.mode : null; },
  };
})();
