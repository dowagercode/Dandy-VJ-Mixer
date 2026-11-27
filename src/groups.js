// Groups of layers (docs/SCENE.md, "Multi-select and groups"): a group g<k> is one
// layer in the stack with layers inside it (objects or other groups, at most
// MAX_DEPTH deep), like a folder in After Effects or Photoshop.
//
//   saved     opt 'scene.groups': { g1: { members: [ids, bottom first], anchor: [x, y, z] } },
//             opt 'groups.next' (the id counter). layers.js keeps the members' order.
//   params    g<k>.x y z rx ry rz scale opacity (sliders: mappable, automatable),
//             opt g<k>.blend, opt and button g<k>.3d, its own effect chain (target g<k>).
//   transform a parent transform about its anchor: members' world = T(x, y, z) · R · S ·
//             T(-anchor) · member. The anchor is where the members' centre was when the
//             group was made, and x, y, z start there, so making a group moves nothing.
//             A 2D group uses only X, Y, Rotate Z and Scale. A 2D member only ever takes
//             the group's X, Y, Rotate Z and Scale (it has no depth).
//   rendering pass-through (no effect on, Normal blend, opacity 100%): the members stay
//             real layers in the scene, each under the group's transform, sorted in depth
//             with everything else. Otherwise flattened (pre-composed): the members are
//             composited into a picture of their own (their 2D / 3D, blends and mattes
//             among themselves), the group's chain runs on it, and it is laid over what
//             is under it as one layer with the group's blend and opacity; the picture is
//             a card the size of the frame, moved by the group's transform (a 3D group's
//             card is in the space, its contents seen from the front).
//
//   resolve(get)  everything the renderer and the picture need, worked out from the tree:
//                 tree   what fx.js draws, bottom first: object ids, pass-through groups'
//                        members in their place, flattened groups as nodes
//                        { group, d3, state, alpha, mode, children }
//                 local  object id -> { state, d3 }: its transform inside the picture it is
//                        drawn into (the scene, or a flattened group's)
//                 eff    id (object or group) -> { T, s, cam, parent, d3 }: where it is on
//                        the picture, as a transform and as params (s), seen through cam
//                        ('real' camera or 'flat', the default one); parent maps its own
//                        params to that (for moving it by hand)
(function () {
  const MV = window.MV;
  const P = MV.params;
  const S = MV.space;
  const RAD = Math.PI / 180;
  const MAX_DEPTH = 4;
  const XF = ['x', 'y', 'z', 'rx', 'ry', 'rz', 'scale', 'opacity'];

  // ---- similarity transforms { R: 3x3 row-major, s: uniform scale, t: [x, y, z] } ----

  const I = () => ({ R: [1, 0, 0, 0, 1, 0, 0, 0, 1], s: 1, t: [0, 0, 0] });
  function m3(a, b) {
    const o = new Array(9);
    for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) o[r * 3 + c] = a[r * 3] * b[c] + a[r * 3 + 1] * b[3 + c] + a[r * 3 + 2] * b[6 + c];
    return o;
  }
  const mv = (R, v) => [R[0] * v[0] + R[1] * v[1] + R[2] * v[2], R[3] * v[0] + R[4] * v[1] + R[5] * v[2], R[6] * v[0] + R[7] * v[1] + R[8] * v[2]];
  const tr = (R) => [R[0], R[3], R[6], R[1], R[4], R[7], R[2], R[5], R[8]];
  function simOf(o) { return { R: S.rot3((o.ry || 0) * RAD, (o.rx || 0) * RAD, (o.rz || 0) * RAD), s: o.scale, t: [o.x, o.y, o.z || 0] }; }
  function compose(A, B) { return { R: m3(A.R, B.R), s: A.s * B.s, t: S.add(A.t, S.scl(mv(A.R, B.t), A.s)) }; }
  function inverse(A) { const Rt = tr(A.R); return { R: Rt, s: 1 / A.s, t: S.scl(mv(Rt, A.t), -1 / A.s) }; }
  // A rotation by a (radians) about a unit axis (Rodrigues), row-major.
  function rotAxis(n, a) {
    const c = Math.cos(a), s = Math.sin(a), k = 1 - c, [x, y, z] = n;
    return [c + x * x * k, x * y * k - z * s, x * z * k + y * s, y * x * k + z * s, c + y * y * k, y * z * k - x * s, z * x * k - y * s, z * y * k + x * s, c + z * z * k];
  }
  // Back to params: R = Ry(ry) · Rx(rx) · Rz(rz) (space.js rot3), angles in degrees.
  // A group's blend: a mode's index, or a blend plugin's 'plugin:<id>' (and its settings).
  function blendOf(id) { const b = P.opt(id + '.blend', 0); return typeof b === 'string' ? b : b | 0; }
  function blendPlug(id) { const b = P.opt(id + '.blend', 0); return typeof b === 'string' && MV.plugins ? MV.plugins.values(b.slice(7)) : null; }

  function stateOf(T) {
    const R = T.R;
    const sp = P.clamp(-R[5], -1, 1);
    const rx = Math.asin(sp);
    let ry, rz;
    if (Math.abs(sp) < 0.999999) { ry = Math.atan2(R[2], R[8]); rz = Math.atan2(R[3], R[4]); }
    else { ry = Math.atan2(-R[6], R[0]); rz = 0; }
    const d = (a) => { const v = a / RAD; return Math.abs(v) < 1e-9 ? 0 : v; };
    return { x: T.t[0], y: T.t[1], z: T.t[2], rx: d(rx), ry: d(ry), rz: d(rz), scale: T.s };
  }

  // ---- the model ------------------------------------------------------------

  const isGroup = (id) => /^g\d+$/.test(id || '');
  function all() { const g = P.opt('scene.groups', null); return g && typeof g === 'object' && !Array.isArray(g) ? g : {}; }
  function ids() { return Object.keys(all()).filter((g) => isGroup(g) && P.specs[g + '.x']); }
  function exists(g) { return isGroup(g) && !!all()[g] && !!P.specs[g + '.x']; }
  function members(g) { const e = all()[g]; return e && Array.isArray(e.members) ? e.members.slice() : []; }
  function anchor(g) {
    const a = (all()[g] || {}).anchor;
    return Array.isArray(a) && a.length === 3 && a.every((x) => typeof x === 'number' && isFinite(x)) ? a : [0, 0, 0];
  }
  function write(map) { P.setOpt('scene.groups', map); }
  function setMembers(g, list) {
    const map = Object.assign({}, all());
    map[g] = Object.assign({}, map[g] || {}, { members: list.slice() });
    write(map);
  }
  function name(g) { return 'Group ' + String(g).slice(1); }
  const is3d = (id) => !!P.opt(id + '.3d', 0);

  // A group's params: as an object's transform, x, y, z starting at its anchor.
  function define(g) {
    if (P.specs[g + '.x']) return;
    const a = anchor(g);
    const units = (v) => (v > 0 ? '+' : '') + v.toFixed(2);
    const deg = (v) => v.toFixed(1) + '°';
    const def = (s) => P.define(Object.assign({}, s, { id: g + '.' + s.id }));
    def({ id: 'x', label: 'X', min: -16, max: 16, def: a[0], anchor: 0, curve: 2, fmt: units });
    def({ id: 'y', label: 'Y', min: -16, max: 16, def: a[1], anchor: 0, curve: 2, fmt: units });
    def({ id: 'z', label: 'Z (depth)', min: -32, max: 16, def: a[2], anchor: 0, curve: 2.2, fmt: units });
    def({ id: 'rx', label: 'Rotate X', min: -180, max: 180, def: 0, anchor: 0, curve: 1.4, fmt: deg });
    def({ id: 'ry', label: 'Rotate Y', min: -180, max: 180, def: 0, anchor: 0, curve: 1.4, fmt: deg });
    def({ id: 'rz', label: 'Rotate Z', min: -180, max: 180, def: 0, anchor: 0, curve: 1.4, fmt: deg });
    def({ id: 'scale', label: 'Scale', min: 0.05, max: 8, def: 1, anchor: 1, curve: 2, fmt: (v) => '×' + v.toFixed(2) });
    def({ id: 'opacity', label: 'Opacity', min: 0, max: 1, def: 1, fmt: (v) => Math.round(v * 100) + '%' });
    P.button(g + '.3d', () => MV.layers.set3d(g, !is3d(g)));
    P.button(g + '.reset', () => { for (const k of XF) if (k !== 'opacity') P.reset(g + '.' + k); });
    MV.effects.addTarget(g);
    if (api.onGroups) api.onGroups({ added: g });
  }

  function undefine(g) {
    for (const k of XF) P.undefine(g + '.' + k);
    P.unbutton(g + '.3d');
    P.unbutton(g + '.reset');
    P.dropOpt(g + '.3d');
    P.dropOpt(g + '.blend');
    MV.effects.removeTarget(g);
    if (api.fx) api.fx.dropGroup(g);
    const map = Object.assign({}, all());
    delete map[g];
    write(map);
    if (api.onGroups) api.onGroups({ removed: g });
  }

  // Does the group render as one picture: an effect on, a blend other than Normal,
  // or opacity under 100%.
  function flattened(g, get) {
    get = get || ((id) => P.values[id]);
    if (P.opt(g + '.blend', 0) !== 0) return true; // any mode but Normal, a plugin's too
    if (get(g + '.opacity') < 0.999) return true;
    return MV.effects.chain(g).some((x) => MV.effects.isOn(x));
  }
  // Why, for the inspector's note (null while it is pass-through).
  function flattenWhy(g) {
    const why = [];
    if (MV.effects.chain(g).some((x) => MV.effects.isOn(x))) why.push('effects');
    if (P.opt(g + '.blend', 0) !== 0) why.push('its blend');
    if (P.values[g + '.opacity'] < 0.999) why.push('its opacity');
    return why.length ? why : null;
  }

  // An item's own transform params, as drawn: a 2D one at z = 0 facing the picture.
  function own(id, get) {
    const d3 = is3d(id);
    const g = (k) => get(id + '.' + k);
    return { x: g('x'), y: g('y'), z: d3 ? g('z') : 0, rx: d3 ? g('rx') : 0, ry: d3 ? g('ry') : 0, rz: g('rz'), scale: g('scale') };
  }
  // The group's transform on its members: its full one (use3d, a 3D group) or its 2D part.
  function part(g, use3d, get) {
    const o = own(g, get);
    if (!use3d) { o.z = 0; o.rx = 0; o.ry = 0; }
    const T = simOf(o);
    const a = anchor(g);
    T.t = S.sub(T.t, S.scl(mv(T.R, [a[0], a[1], use3d ? a[2] : 0]), T.s));
    return T;
  }

  // ---- resolve ------------------------------------------------------------------

  function resolve(get) {
    get = get || ((id) => P.values[id]);
    const out = { tree: [], local: new Map(), eff: new Map() };
    const top = MV.layers.top();
    const ctx0 = { P2: I(), P3: I(), cam2: 'flat', cam3: 'real', L2: I(), L3: I(), top: true, depth: 0 };
    walk(top, ctx0, out.tree, out, get);
    return out;
  }

  // Returns whether anything visible was put in list.
  function walk(list, ctx, into, out, get) {
    let any = false;
    for (const id of list) {
      if (isGroup(id)) {
        if (!exists(id) || ctx.depth >= MAX_DEPTH + 1) continue;
        const d3g = is3d(id);
        const parent = d3g ? ctx.P3 : ctx.P2;
        const ownS = own(id, get);
        const T = ctx.top ? simOf(ownS) : compose(parent, simOf(ownS));
        out.eff.set(id, { T, s: ctx.top ? ownS : stateOf(T), cam: d3g ? ctx.cam3 : ctx.cam2, parent, d3: d3g, group: true });
        const G2 = part(id, false, get);
        const G3 = d3g ? part(id, true, get) : G2;
        const mem = MV.layers.members(id);
        if (!flattened(id, get)) {
          const c = { P2: compose(ctx.P2, G2), P3: compose(ctx.P3, G3), cam2: ctx.cam2, cam3: ctx.cam3,
            L2: compose(ctx.L2, G2), L3: compose(ctx.L3, G3), top: false, depth: ctx.depth + 1 };
          if (walk(mem, c, into, out, get)) any = true;
        } else {
          const card = d3g ? compose(ctx.L3, G3) : compose(ctx.L2, G2);
          const node = { group: id, d3: d3g, state: stateOf(card), alpha: get(id + '.opacity'), mode: blendOf(id), bpp: blendPlug(id), children: [] };
          const c = d3g
            ? { P2: compose(ctx.P3, G3), P3: compose(ctx.P3, G3), cam2: ctx.cam3, cam3: ctx.cam3, L2: I(), L3: I(), top: false, depth: ctx.depth + 1 }
            : { P2: compose(ctx.P2, G2), P3: compose(ctx.P3, G2), cam2: ctx.cam2, cam3: ctx.cam3, L2: I(), L3: I(), top: false, depth: ctx.depth + 1 };
          if (walk(mem, c, node.children, out, get)) { into.push(node); any = true; }
        }
        continue;
      }
      if (!P.specs[id + '.x']) continue;
      const d3 = is3d(id);
      const o = own(id, get);
      const M = simOf(o);
      const parent = d3 ? ctx.P3 : ctx.P2;
      const T = ctx.top ? M : compose(parent, M);
      out.eff.set(id, { T, s: ctx.top ? o : stateOf(T), cam: d3 ? ctx.cam3 : ctx.cam2, parent, d3 });
      const L = d3 ? ctx.L3 : ctx.L2;
      out.local.set(id, { state: ctx.top ? o : stateOf(compose(L, M)), d3 });
      into.push(id);
      if (MV.clips.visible(id)) any = true;
    }
    return any;
  }

  // ---- making and unmaking --------------------------------------------------

  // How deep the groups go below an item (an object 0, a group of objects 1).
  function height(id) {
    if (!isGroup(id)) return 0;
    return 1 + Math.max(0, ...MV.layers.members(id).map(height));
  }
  function depthOf(id) { let d = 0; for (let p = MV.layers.parentOf(id); p; p = MV.layers.parentOf(p)) d++; return d; }

  // Group these layers (they must share a parent; the others are left out). Returns
  // the new group's id, or null with api.why saying why not.
  function create(list) {
    api.why = '';
    const have = (id) => (isGroup(id) ? exists(id) : !!P.specs[id + '.x']);
    list = Array.from(new Set(list)).filter(have);
    if (!list.length) { api.why = 'Select layers to group first.'; return null; }
    const parent = MV.layers.parentOf(list[list.length - 1]);
    list = list.filter((id) => MV.layers.parentOf(id) === parent);
    const deep = (parent ? depthOf(parent) + 1 : 0) + 1 + Math.max(0, ...list.map(height));
    if (deep > MAX_DEPTH) { api.why = 'Groups go ' + MAX_DEPTH + ' deep at most.'; return null; }
    // Its anchor: the middle of the members' places (depth from the 3D ones), from
    // the sliders' own values, so an LFO moving a member does not move the anchor.
    const v = P.base;
    let x = 0, y = 0, z = 0, nz = 0;
    for (const id of list) { x += v[id + '.x']; y += v[id + '.y']; if (is3d(id)) { z += v[id + '.z']; nz++; } }
    const r4 = (q) => Math.round(q * 1e4) / 1e4;
    const a = [r4(x / list.length), r4(y / list.length), nz ? r4(z / nz) : 0];
    let n = P.opt('groups.next', 1);
    if (!Number.isInteger(n) || n < 1) n = 1;
    while (all()['g' + n] || P.specs['g' + n + '.x']) n++;
    P.setOpt('groups.next', n + 1);
    const g = 'g' + n;
    const map = Object.assign({}, all());
    map[g] = { members: [], anchor: a };
    write(map);
    P.applyOpt(g + '.3d', list.every(is3d) ? 1 : 0);
    define(g);
    MV.layers.adopt(g, list, parent);
    return g;
  }

  // Ungroup: the members take the group's place in the stack and its transform is
  // baked into theirs (and its opacity into their opacity), so they stay where
  // they were on the picture. Returns the members. The sliders' own values are
  // baked, not what modulation adds this frame: an LFO on the group or a member
  // is not frozen into the members' sliders.
  function ungroup(g) {
    if (!exists(g)) return [];
    const get = (id) => P.base[id];
    const mem = MV.layers.members(g);
    const d3g = is3d(g);
    const flat = flattened(g, get);
    const G2 = part(g, false, get);
    const G3 = d3g ? part(g, true, get) : G2;
    const op = get(g + '.opacity');
    const lim = (id, x) => { const sp = P.specs[id]; return sp ? P.clamp(x, sp.min, sp.max) : x; };
    const r = (q) => Math.round(q * 1e6) / 1e6;
    for (const m of mem) {
      if (!P.specs[m + '.x']) continue;
      const d3m = is3d(m);
      const lift = flat && d3g && !d3m; // on a 3D card, a 2D member was in the space
      const G = lift || d3m ? G3 : G2;
      const st = stateOf(compose(G, simOf(own(m, get))));
      const keys = d3m || lift ? ['x', 'y', 'z', 'rx', 'ry', 'rz', 'scale'] : ['x', 'y', 'rz', 'scale'];
      if (lift) P.setOpt(m + '.3d', 1);
      for (const k of keys) P.set(m + '.' + k, lim(m + '.' + k, r(st[k])));
      if (op < 0.999 && P.specs[m + '.opacity']) P.set(m + '.opacity', lim(m + '.opacity', r(get(m + '.opacity') * op)));
    }
    MV.layers.release(g);
    undefine(g);
    return mem;
  }

  // Groups left with nothing in them go.
  function prune() {
    // Again while one goes: a group holding only an empty group is empty next.
    for (let again = true, n = 0; again && n < MAX_DEPTH + 1; n++) {
      again = false;
      MV.layers.top();
      for (const g of Object.keys(all())) {
        if (members(g).length && P.specs[g + '.x']) continue;
        again = true;
        MV.layers.release(g);
        if (P.specs[g + '.x']) undefine(g);
        else { const m = Object.assign({}, all()); delete m[g]; write(m); }
      }
    }
  }

  const api = (MV.groups = {
    MAX_DEPTH,
    fx: null,
    why: '',
    onGroups: null, // ({ added | removed: id }) a group came or went
    init(opts) {
      api.fx = opts.fx || null;
      for (const g of Object.keys(all())) if (isGroup(g)) define(g);
    },
    isGroup, ids, exists, members, setMembers, anchor, name, flattened, flattenWhy,
    create, ungroup, prune, resolve, height, depthOf,
    // Math, for scene.js.
    simOf, compose, inverse, stateOf, rotAxis, mv, own,
  });
})();
