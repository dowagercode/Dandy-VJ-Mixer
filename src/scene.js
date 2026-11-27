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
//   ⌘ / Ctrl while dragging snap: 0.25 units, 15°, scale in quarters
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

  const v = (id) => P.values[id];
  function setv(id, x) {
    if (!P.specs[id]) return;
    P.set(id, x);
    if (MV.midi) MV.midi.touched(id);
  }
  const snapTo = (x, step) => Math.round(x / step) * step;

  // ---- camera ---------------------------------------------------------------

  function camera() {
    cam.x = v('cam.x'); cam.y = v('cam.y'); cam.z = v('cam.z');
    cam.yaw = v('cam.yaw'); cam.pitch = v('cam.pitch'); cam.roll = v('cam.roll');
    cam.fov = v('cam.fov');
    return cam;
  }
  function camNow() { return S.camera(camera(), canvas.width / canvas.height); }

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
    setv('cam.yaw', yaw);
    setv('cam.pitch', pitch);
    if (roll != null) setv('cam.roll', roll);
    setv('cam.x', pos[0]);
    setv('cam.y', pos[1]);
    setv('cam.z', pos[2]);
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
      if (!MV.clips.visible(id) || !is3d(id)) continue; // the camera moves 3D layers only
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
    const pos = S.add(d0.c.pos, move);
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
    const pos = S.add(c.pos, S.scl(c.fwd, step));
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
  const FLAT = { x: 0, y: 0, z: S.DIST, yaw: 0, pitch: 0, roll: 0, fov: S.FOV };
  // The camera 2D layers are seen through: the default one, always.
  function flatCam() { return S.camera(FLAT, canvas.width / canvas.height); }
  // The camera an object is seen through.
  function camOf(id) { return is3d(id) ? camNow() : flatCam(); }

  // Where an object is as it is drawn: a 2D layer at z = 0, facing the picture.
  function objState(id) {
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
  // layers next to each other is one group, where the nearest hit along the ray wins.
  function pick(nx, ny) {
    const r3 = S.ray(camNow(), nx, ny);
    const r2 = S.ray(flatCam(), nx, ny);
    const hit = (id, r) => {
      const o = objState(id);
      const [hw, hh] = half(id, o);
      const h = S.hitQuad(r, o, hw, hh);
      return h ? Object.assign({ id }, h) : null;
    };
    const list = MV.layers.order().filter((id) => MV.clips.visible(id) && fx.extent(id));
    let best = null; // the nearest hit in the 3D group being looked at
    for (let i = list.length - 1; i >= 0; i--) {
      const id = list[i];
      if (is3d(id)) {
        const h = hit(id, r3);
        if (h && (!best || h.t < best.t)) best = h;
        continue;
      }
      if (best) return best; // the group above this 2D layer had a hit
      const h = hit(id, r2);
      if (h) return h;
    }
    return best;
  }

  // An object's corners on the screen, in px relative to the canvas, or null.
  function corners(id) {
    if (!MV.clips.visible(id) || !fx.extent(id)) return null;
    const c = camOf(id);
    const o = objState(id);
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

  // An object's centre on the screen, in client px (for tests), or null.
  function screenOf(id) {
    const c = camOf(id);
    const o = objState(id);
    const q = S.project(c, [o.x, o.y, o.z]);
    if (!q) return null;
    const r = rect();
    return { x: r.left + ((q[0] + 1) / 2) * r.width, y: r.top + ((1 - q[1]) / 2) * r.height };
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

  function fitItems() {
    return MV.clips.objectIds().filter((id) => MV.clips.visible(id) && P.specs[id + '.x']).map((id) => {
      const ext = fx.extent(id);
      const o = objState(id);
      return { id, d3: is3d(id), o, hw: ext ? ext.hw : 16 / 9, hh: ext ? ext.hh : 1 };
    });
  }

  // The picture box (-1..1 each way) the items cover, or null if none can be seen.
  function fitBounds(items, c3, c2) {
    let b = null;
    for (const it of items) {
      const c = it.d3 ? c3 : c2;
      const a = S.axes(it.o);
      const hw = it.hw * it.o.scale, hh = it.hh * it.o.scale;
      for (const [sx, sy] of [[-1, 1], [1, 1], [1, -1], [-1, -1]]) {
        const p = S.add([it.o.x, it.o.y, it.o.z], S.add(S.scl(a.x, sx * hw), S.scl(a.y, sy * hh)));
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
    const c3 = camNow();
    const c2 = flatCam();
    const lim = (id, k, x) => { const sp = P.specs[id + '.' + k]; return sp ? P.clamp(x, sp.min, sp.max) : x; };
    const before = {};
    for (const it of items) before[it.id] = { x: v(it.id + '.x'), y: v(it.id + '.y'), z: v(it.id + '.z'), scale: v(it.id + '.scale') };
    // A 3D layer with a corner behind the camera comes to the default distance in front of it.
    for (const it of items) {
      if (!it.d3) continue;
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
      for (const k of ['x', 'y', 'z', 'scale']) if (v(id + '.' + k) !== was[id][k]) setv(id + '.' + k, was[id][k]);
    }
    return true;
  }

  // ---- the mouse on the picture ---------------------------------------------

  function active() {
    const m = MV.mixer && MV.mixer.mode;
    return (m === 'perform' || m === 'arrange') && !document.fullscreenElement;
  }

  function select(id) {
    if (id && id === MV.clips.selectedObject) return;
    MV.clips.selectObject(id);
  }

  // Where the ray through (nx, ny) meets the plane through p facing the camera.
  function onPlane(c, nx, ny, p) {
    const r = S.ray(c, nx, ny);
    const t = S.hitPlane(r, p, S.scl(c.fwd, -1));
    return t == null ? null : S.add(r.o, S.scl(r.d, t));
  }

  function down(e) {
    if (!active() || e.target.closest('.viewbtns')) return;
    const handle = e.target.closest && e.target.closest('.handle');
    const [nx, ny] = ndc(e);
    const c = camNow();
    const base = { x: e.clientX, y: e.clientY, moved: false, pid: e.pointerId };
    if (handle && MV.clips.selectedObject) {
      const id = MV.clips.selectedObject;
      const ctr = screenOf(id);
      drag = Object.assign(base, { mode: 'scale', id, s0: v(id + '.scale'), ctr, r0: Math.hypot(e.clientX - ctr.x, e.clientY - ctr.y) || 1 });
    } else if (e.button === 2 || e.button === 1) {
      const t = target(c);
      drag = Object.assign(base, { mode: 'pan', c, t, dist: S.len(S.sub(t, c.pos)) });
    } else if (e.button === 0) {
      const hit = pick(nx, ny);
      if (hit) {
        select(hit.id);
        const o = objState(hit.id);
        const ctr = [o.x, o.y, o.z];
        const flat = !is3d(hit.id);
        const oc = flat ? flatCam() : c;
        // A 2D layer: drag moves it (Shift too: it has no depth), Alt-drag turns it about its centre.
        const mode = e.altKey ? (flat ? 'spin' : 'rotate') : e.shiftKey && !flat ? 'depth' : 'move';
        const sc = screenOf(hit.id);
        drag = Object.assign(base, { mode, id: hit.id, o, c: oc, ctr, flat, hit0: onPlane(oc, nx, ny, ctr), dist: Math.max(0.5, S.depth(oc, ctr)),
          sc, a0: sc ? Math.atan2(e.clientY - sc.y, e.clientX - sc.x) : 0 });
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
    const snap = e.metaKey || e.ctrlKey;
    const id = drag.id;
    if (drag.mode === 'orbit') orbit(drag, dx, dy);
    else if (drag.mode === 'pan') pan(drag, dx, dy);
    else if (drag.mode === 'move') {
      const [nx, ny] = ndc(e);
      const p = drag.hit0 && onPlane(drag.c, nx, ny, drag.ctr);
      if (!p) return;
      let pos = S.add([drag.o.x, drag.o.y, drag.o.z], S.sub(p, drag.hit0));
      if (snap) pos = pos.map((x) => snapTo(x, SNAP));
      setv(id + '.x', pos[0]);
      setv(id + '.y', pos[1]);
      if (!drag.flat) setv(id + '.z', pos[2]);
    } else if (drag.mode === 'spin') {
      // Turn a 2D layer about its centre on the screen (the screen's y runs down).
      if (!drag.sc) return;
      const a = Math.atan2(e.clientY - drag.sc.y, e.clientX - drag.sc.x);
      let rz = drag.o.rz - ((a - drag.a0) * 180) / Math.PI;
      if (snap) rz = snapTo(rz, SNAP_DEG);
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
      setv(id + '.ry', wrap(ry));
      setv(id + '.rx', wrap(rx));
    } else if (drag.mode === 'scale') {
      let s = drag.s0 * (Math.hypot(e.clientX - drag.ctr.x, e.clientY - drag.ctr.y) / drag.r0);
      if (snap) s = Math.max(SNAP, snapTo(s, SNAP));
      setv(id + '.scale', s);
    }
  }

  const wrap = (a) => ((((a + 180) % 360) + 360) % 360) - 180;

  function up(e) {
    if (!drag) return;
    const d = drag;
    drag = null;
    // A click on empty space (no drag) lets the selected object go.
    if (!d.moved && d.mode === 'orbit') select(null);
    if (e && e.type === 'pointerup') { try { stage.releasePointerCapture(d.pid); } catch (err) { /* synthetic */ } }
  }

  function wheel(e) {
    if (!active() || e.target.closest('.viewbtns')) return;
    e.preventDefault();
    const d = e.deltaY || e.deltaX || 0;
    if (!d) return;
    const [nx, ny] = ndc(e);
    const hit = pick(nx, ny);
    if (!hit) { dolly(-d * 0.0015); return; }
    select(hit.id);
    const id = hit.id;
    if (e.altKey) {
      setv(id + '.rz', wrap(v(id + '.rz') + d * 0.1));
      return;
    }
    if (!is3d(id)) {
      // A 2D layer has no depth: Shift-wheel scales it, the plain wheel leaves it be.
      if (e.shiftKey) setv(id + '.scale', v(id + '.scale') * Math.exp(-d * 0.0015));
      return;
    }
    const c = camNow();
    const o = objState(id);
    const dist = Math.max(0.5, S.depth(c, [o.x, o.y, o.z]));
    // In steps that multiply its distance, so a notch away and a notch back cancel.
    const pos = S.add([o.x, o.y, o.z], S.scl(c.fwd, dist * (Math.exp(d * 0.0015) - 1)));
    setv(id + '.x', pos[0]);
    setv(id + '.y', pos[1]);
    setv(id + '.z', pos[2]);
  }

  function dblclick(e) {
    if (e.target.closest('.viewbtns')) return;
    if (!active()) { fullscreen(); return; }
    const [nx, ny] = ndc(e);
    const hit = pick(nx, ny);
    if (hit) { select(hit.id); MV.clips.resetTransform(hit.id); }
    else fullscreen();
  }

  // Keys for the selected object, when nothing else wants them (a field, a slider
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
    const id = MV.clips.selectedObject;
    if (!id || !P.specs[id + '.x']) return;
    if (e.key === 'Escape') { select(null); return; }
    const step = 0.05;
    const nudge = (k, d) => { e.preventDefault(); setv(id + '.' + k, v(id + '.' + k) + d); };
    if (!is3d(id) && e.key.startsWith('Arrow')) {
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
    o.append(ui.outline);
    ui.handles = [];
    for (let k = 0; k < 4; k++) {
      const h = svg('rect', { class: 'handle', width: 9, height: 9 });
      h.dataset.corner = k;
      const tip = svg('title', {});
      tip.textContent = 'Drag to scale (⌘ snaps to quarters)';
      h.append(tip);
      ui.handles.push(h);
      o.append(h);
    }
    stage.append(o);
    const views = el('div', 'viewbtns');
    views.append(viewButtons(true));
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
  function paint() {
    if (!ui.svg) return;
    paintMaps();
    const id = MV.clips.selectedObject;
    const on = active() && id && MV.clips.visible(id);
    ui.views.hidden = !active();
    const pts = on ? corners(id) : null;
    if (!pts) {
      if (shownKey !== '') { shownKey = ''; ui.svg.classList.remove('on'); }
      return;
    }
    // The overlay covers the canvas exactly.
    const r = rect();
    const sr = stage.getBoundingClientRect();
    const box = [r.left - sr.left, r.top - sr.top, r.width, r.height].map((x) => Math.round(x * 10) / 10);
    const key = box.join(',') + '|' + pts.map((p) => p[0].toFixed(1) + ',' + p[1].toFixed(1)).join(' ') + '|' + id;
    if (key === shownKey) return;
    shownKey = key;
    ui.svg.classList.add('on');
    Object.assign(ui.svg.style, { left: box[0] + 'px', top: box[1] + 'px', width: box[2] + 'px', height: box[3] + 'px' });
    ui.svg.setAttribute('viewBox', '0 0 ' + box[2] + ' ' + box[3]);
    ui.svg.style.setProperty('--c', MV.colours.css(MV.colours.keyOf(id)));
    ui.outline.setAttribute('points', pts.map((p) => p[0].toFixed(1) + ',' + p[1].toFixed(1)).join(' '));
    pts.forEach((p, k) => {
      ui.handles[k].setAttribute('x', (p[0] - 4.5).toFixed(1));
      ui.handles[k].setAttribute('y', (p[1] - 4.5).toFixed(1));
    });
  }

  // ---- the top-down map -----------------------------------------------------

  // A small map from above for an object's Transform card: X across, depth up the
  // card (further away is higher), each showing object a line (its width = scale,
  // its angle = Rotate Y) in its colour, this card's object bold, the camera a
  // wedge. Drag this object's line to move it in X and Z; drag its end to turn it.
  function mapFor(id) {
    const box = el('div', 'map');
    const c = el('canvas');
    c.title = 'From above: X across, further away up. Drag the bold line to move this object, its end to turn it.';
    const flat = el('div', 'mapflat hint');
    box.append(c, flat);
    const m = { canvas: c, view: null, id, drag: null, key: '', flat, flatText: null };
    maps.set(id, m);
    const at = (e) => {
      const r = c.getBoundingClientRect();
      return [e.clientX - r.left, e.clientY - r.top];
    };
    c.addEventListener('pointerdown', (e) => {
      if (e.button || !m.view || !P.specs[id + '.x'] || !is3d(id)) return;
      const [px, py] = at(e);
      const seg = segment(id);
      const W2 = m.view;
      const a = W2.to(seg.a), b = W2.to(seg.b), mid = W2.to(seg.c);
      const nearEnd = Math.min(Math.hypot(px - a[0], py - a[1]), Math.hypot(px - b[0], py - b[1])) < 9;
      const dLine = distSeg([px, py], a, b);
      if (!nearEnd && dLine > 10) return;
      e.preventDefault();
      try { c.setPointerCapture(e.pointerId); } catch (err) { /* synthetic event */ }
      m.drag = nearEnd ? { mode: 'turn', mid } : { mode: 'move', p0: [px, py], x0: v(id + '.x'), z0: v(id + '.z') };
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
      } else {
        const mid = m.view.to([v(id + '.x'), v(id + '.z')]);
        // The object's X axis seen from above is (cos ry, -sin ry) in X, Z, and the
        // map draws Z downwards, so the pointer's angle on the map is -ry.
        let ry = (-Math.atan2(py - mid[1], px - mid[0]) * 180) / Math.PI;
        // Either end works: keep the turn nearest the current one.
        const cur = v(id + '.ry');
        if (Math.abs(wrap(ry + 180 - cur)) < Math.abs(wrap(ry - cur))) ry = wrap(ry + 180);
        if (snap) ry = snapTo(ry, SNAP_DEG);
        setv(id + '.ry', wrap(ry));
      }
    });
    const end = () => { m.drag = null; m.view = null; m.key = ''; };
    c.addEventListener('pointerup', end);
    c.addEventListener('pointercancel', end);
    return box;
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
    const hw = (ext ? ext.hw : 16 / 9) * v(id + '.scale');
    const ry = v(id + '.ry') * S.RAD;
    const x = v(id + '.x'), z = v(id + '.z');
    // The object's own X axis seen from above: (cos ry, -sin ry) in X, Z.
    const ax = [Math.cos(ry), -Math.sin(ry)];
    return { c: [x, z], a: [x - ax[0] * hw, z - ax[1] * hw], b: [x + ax[0] * hw, z + ax[1] * hw] };
  }

  function paintMaps() {
    for (const m of maps.values()) {
      if (!P.specs[m.id + '.x']) { maps.delete(m.id); continue; }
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
    const all = MV.clips.objectIds().filter((id) => id === m.id || MV.clips.visible(id));
    const ids = all.filter(is3d);
    const flatText = all.filter((id) => !is3d(id)).map((id) => (id === m.id ? 'this one' : String(MV.clips.padOf(id) + 1))).join(', ');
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
      const mine = x.id === m.id;
      g.strokeStyle = MV.colours.css(MV.colours.keyOf(x.id), mine ? 1 : 0.6);
      g.globalAlpha = mine ? 1 : 0.7;
      g.lineWidth = mine ? 3 : 1.5;
      g.beginPath();
      g.moveTo(a[0], a[1]);
      g.lineTo(b[0], b[1]);
      g.stroke();
      if (mine) {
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
    bounds: () => fitBounds(fitItems(), camNow(), flatCam()),
    viewButtons,
    mapFor,
    paint,
    // For tests and other panes.
    pick: (nx, ny) => { const h = pick(nx, ny); return h ? h.id : null; },
    // The object under (nx, ny) and where on its quad: { id, u, v } (-1..1), or null.
    hit: (nx, ny) => { const h = pick(nx, ny); return h ? { id: h.id, u: h.u, v: h.v } : null; },
    screenOf,
    corners,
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
