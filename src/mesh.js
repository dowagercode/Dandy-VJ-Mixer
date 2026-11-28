// Shapes: an object's picture mapped onto a solid instead of a flat card
// (docs/SCENE.md, "Shapes"). This file holds everything about them that is not
// drawing: the primitives' geometry, the model file parsers (.obj, .stl, .glb /
// .gltf), the stored models (IndexedDB), each object's Shape settings and the
// Shape card in the Object tab. fx.js draws what state() hands it.
//
//   Per object o<k>:
//     opt   'o<k>.shape'        index into SHAPES (0 Flat, the default: the old flat card)
//     opt   'o<k>.shape.model'  the model's file name, while the shape is Model
//     opt   'o<k>.shape.proj'   a model without UVs: 0 box, 1 sphere, 2 planar projection
//     sliders 'o<k>.shape.*'    bend, wave, wfreq, wspeed, light, laz, lel, amb, shine,
//                               back, wire, wirew (learnable, automatable, modulated)
//     button 'o<k>.shape.next'  the next shape (MIDI-learnable)
//
// Geometry: every shape fits the box -1..1 each way (2 units, as a flat object is
// 2 units high at scale 1), centred. A geometry is
//   { data: Float32Array, count, tris, bounds: [bx, by, bz], hasUv, grid, name }
// with 9 floats a vertex: position (3), normal (3), uv (2), crop (1: the uv is of a
// square face, which the picture is centre-cropped to, so it is never stretched).
// Triangles are not indexed (fx.js finds each corner's barycentric coordinate
// from gl_VertexID for the wireframe). The grid (Curved screen, Plane grid) is
// -1..1 in x too; fx.js stretches it to the picture's aspect and bends and waves
// it in the vertex shader, so moving those sliders costs nothing on the CPU.
(function () {
  const MV = (window.MV = window.MV || {});
  const P = MV.params;

  const SHAPES = ['Flat', 'Cube', 'Sphere', 'Cylinder', 'Cone', 'Torus', 'Curved screen', 'Plane grid', 'Model'];
  const KINDS = ['flat', 'cube', 'sphere', 'cylinder', 'cone', 'torus', 'curved', 'grid', 'model'];
  const ICONS = ['', '▣', '●', '▮', '▲', '◎', '◠', '▦', '◆'];
  const MODEL = 8;
  const PROJ = ['Box', 'Sphere', 'Planar'];
  const MAX_TRIS = 200000;
  const MAX_BYTES = 64 * 1024 * 1024;
  const EXT = /\.(obj|stl|glb|gltf)$/i;

  // ---- building geometry ----------------------------------------------------

  // Triangles go in as three corners [px, py, pz, nx, ny, nz, u, v, crop] each.
  function builder() {
    const out = [];
    let tris = 0;
    return {
      tri(a, b, c, fix) {
        if (fix) {
          // Wind it counter-clockwise seen from outside: against its corners' normals.
          const e1 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], e2 = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
          const f = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
          const n = [a[3] + b[3] + c[3], a[4] + b[4] + c[4], a[5] + b[5] + c[5]];
          if (f[0] * n[0] + f[1] * n[1] + f[2] * n[2] < 0) { const t = b; b = c; c = t; }
        }
        for (const v of [a, b, c]) for (let i = 0; i < 9; i++) out.push(v[i]);
        tris++;
      },
      done(extra) {
        return Object.assign({ data: new Float32Array(out), count: tris * 3, tris, bounds: [1, 1, 1], hasUv: true, grid: false }, extra);
      },
    };
  }

  // A surface fn(u, v) -> corner over a nu x nv grid of quads.
  function surface(b, nu, nv, fn) {
    const row = [];
    for (let j = 0; j <= nv; j++) { const r = []; for (let i = 0; i <= nu; i++) r.push(fn(i / nu, j / nv)); row.push(r); }
    for (let j = 0; j < nv; j++) {
      for (let i = 0; i < nu; i++) {
        const A = row[j][i], B = row[j][i + 1], C = row[j + 1][i + 1], D = row[j + 1][i];
        b.tri(A, B, C, true);
        b.tri(A, C, D, true);
      }
    }
  }

  const TAU = Math.PI * 2;
  function cube() {
    const b = builder();
    // Each face: its normal, then its across and up axes as seen from outside.
    const faces = [
      [[0, 0, 1], [1, 0, 0], [0, 1, 0]], [[0, 0, -1], [-1, 0, 0], [0, 1, 0]],
      [[1, 0, 0], [0, 0, -1], [0, 1, 0]], [[-1, 0, 0], [0, 0, 1], [0, 1, 0]],
      [[0, 1, 0], [1, 0, 0], [0, 0, -1]], [[0, -1, 0], [1, 0, 0], [0, 0, 1]],
    ];
    for (const [n, U, V] of faces) {
      surface(b, 1, 1, (s, t) => {
        const x = 2 * s - 1, y = 2 * t - 1;
        return [n[0] + U[0] * x + V[0] * y, n[1] + U[1] * x + V[1] * y, n[2] + U[2] * x + V[2] * y, n[0], n[1], n[2], s, t, 1];
      });
    }
    return b.done();
  }
  function sphere() {
    const b = builder();
    surface(b, 96, 48, (u, v) => {
      const ph = (u - 0.5) * TAU, th = (v - 0.5) * Math.PI;
      const x = Math.sin(ph) * Math.cos(th), y = Math.sin(th), z = Math.cos(ph) * Math.cos(th);
      return [x, y, z, x, y, z, u, v, 0];
    });
    return b.done();
  }
  // A disc at height y facing ny (+1 up, -1 down), uv planar (cropped square).
  function disc(b, y, ny, r) {
    surface(b, 64, 1, (u, v) => {
      const ph = (u - 0.5) * TAU, x = v * r * Math.sin(ph), z = v * r * Math.cos(ph);
      return [x, y, z, 0, ny, 0, x * 0.5 + 0.5, (ny > 0 ? -z : z) * 0.5 + 0.5, 1];
    });
  }
  // Round shapes wrap the picture twice around (once would stretch a 16:9 picture
  // about 1.8 times), the middle of the picture at the front.
  function cylinder() {
    const b = builder();
    surface(b, 64, 1, (u, v) => {
      const ph = (u - 0.5) * TAU, s = Math.sin(ph), c = Math.cos(ph);
      return [s, 2 * v - 1, c, s, 0, c, 2 * u - 0.5, v, 0];
    });
    disc(b, 1, 1, 1);
    disc(b, -1, -1, 1);
    return b.done();
  }
  function cone() {
    const b = builder();
    surface(b, 64, 16, (u, v) => {
      const ph = (u - 0.5) * TAU, s = Math.sin(ph), c = Math.cos(ph), r = 1 - v, k = 1 / Math.sqrt(5);
      return [r * s, 2 * v - 1, r * c, 2 * s * k, k, 2 * c * k, 2 * u - 0.5, v, 0];
    });
    disc(b, -1, -1, 1);
    return b.done();
  }
  function torus() {
    const b = builder();
    const R = 0.7, r = 0.3;
    surface(b, 96, 32, (u, v) => {
      const a = Math.PI / 2 - (u - 0.5) * TAU, be = Math.PI / 2 - (v - 0.5) * TAU;
      const ca = Math.cos(a), sa = Math.sin(a), cb = Math.cos(be), sb = Math.sin(be);
      return [(R + r * cb) * ca, (R + r * cb) * sa, r * sb, cb * ca, cb * sa, sb, 2 * u - 0.5, v, 0];
    });
    return b.done({ bounds: [1, 1, r] });
  }
  function grid() {
    const b = builder();
    surface(b, 96, 54, (u, v) => [2 * u - 1, 2 * v - 1, 0, 0, 0, 1, u, v, 0]);
    return b.done({ grid: true, bounds: [1, 1, 0] });
  }
  const BUILD = { cube, sphere, cylinder, cone, torus, curved: grid, grid };
  const prims = {};
  function primitive(kind) {
    if (!BUILD[kind]) return null;
    if (!prims[kind]) { prims[kind] = BUILD[kind](); prims[kind].name = kind; }
    return prims[kind];
  }

  // ---- models ---------------------------------------------------------------

  function tooMany(n) {
    const e = new Error('This model has ' + n.toLocaleString('en') + ' triangles; at most ' + MAX_TRIS.toLocaleString('en') +
      ' can be loaded. Simplify it (for example with Blender\'s Decimate) and load it again.');
    e.tooMany = true;
    return e;
  }

  // A model as triangles over shared corners: pos (xyz per corner), nrm (or null:
  // made here, smooth over the corners the triangles share), uv (or null), idx.
  // Normalised: centred, the longest side 2 (it fits the shapes' -1..1 box).
  function finish(m, name) {
    const nV = m.pos.length / 3, nT = m.idx.length / 3;
    if (!nT) throw new Error('No triangles found in ' + name + '.');
    if (nT > MAX_TRIS) throw tooMany(nT);
    const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
    for (const i of m.idx) for (let k = 0; k < 3; k++) { const v = m.pos[i * 3 + k]; if (v < lo[k]) lo[k] = v; if (v > hi[k]) hi[k] = v; }
    if (!isFinite(lo[0])) throw new Error('No usable corners in ' + name + '.');
    const c = [0, 1, 2].map((k) => (lo[k] + hi[k]) / 2);
    const big = Math.max(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]) || 1;
    const s = 2 / big;
    let nrm = m.nrm;
    if (!nrm) {
      nrm = new Float32Array(nV * 3);
      for (let t = 0; t < nT; t++) {
        const a = m.idx[t * 3], b = m.idx[t * 3 + 1], d = m.idx[t * 3 + 2];
        const p = (i, k) => m.pos[i * 3 + k];
        const e1 = [p(b, 0) - p(a, 0), p(b, 1) - p(a, 1), p(b, 2) - p(a, 2)], e2 = [p(d, 0) - p(a, 0), p(d, 1) - p(a, 1), p(d, 2) - p(a, 2)];
        const f = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]]; // area-weighted
        for (const i of [a, b, d]) for (let k = 0; k < 3; k++) nrm[i * 3 + k] += f[k];
      }
    }
    const out = new Float32Array(nT * 27);
    let o = 0;
    for (let t = 0; t < nT; t++) {
      for (let j = 0; j < 3; j++) {
        const i = m.idx[t * 3 + j];
        out[o++] = (m.pos[i * 3] - c[0]) * s; out[o++] = (m.pos[i * 3 + 1] - c[1]) * s; out[o++] = (m.pos[i * 3 + 2] - c[2]) * s;
        let nx = nrm[i * 3], ny = nrm[i * 3 + 1], nz = nrm[i * 3 + 2];
        const l = Math.hypot(nx, ny, nz) || 1;
        out[o++] = nx / l; out[o++] = ny / l; out[o++] = nz / l;
        out[o++] = m.uv ? m.uv[i * 2] : 0; out[o++] = m.uv ? m.uv[i * 2 + 1] : 0; out[o++] = 0;
      }
    }
    const bounds = [0, 1, 2].map((k) => Math.max(0.01, ((hi[k] - lo[k]) * s) / 2));
    return { data: out, count: nT * 3, tris: nT, bounds, hasUv: !!m.uv, grid: false, name };
  }

  // Wavefront .obj: v, vt, vn and f (polygons fanned into triangles; v, v/vt,
  // v//vn, v/vt/vn; negative indices count back). Materials, groups and the rest
  // are ignored. A corner is each distinct v/vt/vn triple.
  function parseOBJ(text, name) {
    const V = [], T = [], N = [];
    const pos = [], uv = [], nrm = [], idx = [];
    const seen = new Map();
    let anyUv = false, anyN = false, allN = true, tris = 0;
    const lines = text.split(/\r?\n/);
    for (let li = 0; li < lines.length; li++) {
      let line = lines[li];
      while (line.endsWith('\\') && li + 1 < lines.length) line = line.slice(0, -1) + ' ' + lines[++li];
      const p = line.trim().split(/\s+/);
      const k = p[0];
      if (k === 'v') V.push(+p[1], +p[2], +p[3]);
      else if (k === 'vt') T.push(+p[1], p.length > 2 ? +p[2] : 0);
      else if (k === 'vn') N.push(+p[1], +p[2], +p[3]);
      else if (k === 'f') {
        const corners = [];
        for (let j = 1; j < p.length; j++) {
          if (!p[j]) continue;
          const key = p[j];
          if (seen.has(key)) { corners.push(seen.get(key)); continue; }
          const q = key.split('/');
          const fix = (s, n) => { if (!s) return -1; const i = parseInt(s, 10); return i < 0 ? n + i : i - 1; };
          const vi = fix(q[0], V.length / 3), ti = fix(q[1], T.length / 2), ni = fix(q[2], N.length / 3);
          if (vi < 0 || vi * 3 >= V.length) throw new Error(name + ': a face uses a corner that does not exist (line ' + (li + 1) + ').');
          const at = pos.length / 3;
          pos.push(V[vi * 3], V[vi * 3 + 1], V[vi * 3 + 2]);
          if (ti >= 0 && ti * 2 < T.length) { uv.push(T[ti * 2], T[ti * 2 + 1]); anyUv = true; } else uv.push(0, 0);
          if (ni >= 0 && ni * 3 < N.length) { nrm.push(N[ni * 3], N[ni * 3 + 1], N[ni * 3 + 2]); anyN = true; } else { nrm.push(0, 0, 0); allN = false; }
          seen.set(key, at);
          corners.push(at);
        }
        for (let j = 1; j + 1 < corners.length; j++) {
          idx.push(corners[0], corners[j], corners[j + 1]);
          if (++tris > MAX_TRIS) throw tooMany(countOBJ(lines));
        }
      }
    }
    // Without normals for every corner, they are made smooth over the shared v's.
    let n = anyN && allN ? new Float32Array(nrm) : null;
    if (!n) {
      // Weld corners by their v (position) so the smooth normals reach across uv seams.
      const byPos = new Map();
      const acc = new Float32Array(pos.length);
      const keyOf = (i) => pos[i * 3] + ',' + pos[i * 3 + 1] + ',' + pos[i * 3 + 2];
      for (let t = 0; t < idx.length; t += 3) {
        const a = idx[t], b = idx[t + 1], c = idx[t + 2];
        const e1 = [pos[b * 3] - pos[a * 3], pos[b * 3 + 1] - pos[a * 3 + 1], pos[b * 3 + 2] - pos[a * 3 + 2]];
        const e2 = [pos[c * 3] - pos[a * 3], pos[c * 3 + 1] - pos[a * 3 + 1], pos[c * 3 + 2] - pos[a * 3 + 2]];
        const f = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
        for (const i of [a, b, c]) {
          const kk = keyOf(i);
          let s = byPos.get(kk);
          if (!s) byPos.set(kk, (s = [0, 0, 0]));
          s[0] += f[0]; s[1] += f[1]; s[2] += f[2];
        }
      }
      for (let i = 0; i < pos.length / 3; i++) { const s = byPos.get(keyOf(i)) || [0, 0, 1]; acc[i * 3] = s[0]; acc[i * 3 + 1] = s[1]; acc[i * 3 + 2] = s[2]; }
      n = acc;
    }
    return finish({ pos, nrm: n, uv: anyUv ? uv : null, idx }, name);
  }
  function countOBJ(lines) {
    let n = 0;
    for (const l of lines) if (/^\s*f\s/.test(l)) n += Math.max(0, l.trim().split(/\s+/).length - 3);
    return n;
  }

  // STL, binary (an 80-byte header, a count, 50 bytes a triangle) or ASCII.
  // Faceted: each triangle gets its own flat normal (made from its corners; the
  // file's are often zero).
  function parseSTL(buf, name) {
    const dv = new DataView(buf);
    const pos = [];
    if (buf.byteLength >= 84) {
      const n = dv.getUint32(80, true);
      if (84 + n * 50 === buf.byteLength) {
        if (n > MAX_TRIS) throw tooMany(n);
        for (let t = 0; t < n; t++) {
          const at = 84 + t * 50 + 12;
          for (let k = 0; k < 9; k++) pos.push(dv.getFloat32(at + k * 4, true));
        }
        return flatSTL(pos, name);
      }
    }
    const text = new TextDecoder().decode(new Uint8Array(buf));
    if (!/^\s*solid/.test(text) || !/facet/.test(text)) throw new Error(name + ' is not an STL file this page can read.');
    const re = /vertex\s+(\S+)\s+(\S+)\s+(\S+)/g;
    let m;
    while ((m = re.exec(text))) {
      pos.push(+m[1], +m[2], +m[3]);
      if (pos.length / 9 > MAX_TRIS) throw tooMany((text.match(/endfacet/g) || []).length);
    }
    return flatSTL(pos, name);
  }
  function flatSTL(pos, name) {
    const nT = Math.floor(pos.length / 9);
    const nrm = new Float32Array(nT * 9);
    const idx = [];
    for (let t = 0; t < nT; t++) {
      const p = (j, k) => pos[t * 9 + j * 3 + k];
      const e1 = [p(1, 0) - p(0, 0), p(1, 1) - p(0, 1), p(1, 2) - p(0, 2)], e2 = [p(2, 0) - p(0, 0), p(2, 1) - p(0, 1), p(2, 2) - p(0, 2)];
      const f = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
      for (let j = 0; j < 3; j++) { nrm[t * 9 + j * 3] = f[0]; nrm[t * 9 + j * 3 + 1] = f[1]; nrm[t * 9 + j * 3 + 2] = f[2]; idx.push(t * 3 + j); }
    }
    return finish({ pos, nrm, uv: null, idx }, name);
  }

  // glTF 2.0, binary (.glb) or text (.gltf with its buffers embedded as data:
  // URIs). Static meshes: every triangle primitive (mode 4) of the default scene's
  // nodes, each through its node's transform: POSITION, NORMAL, TEXCOORD_0,
  // indices. Skins, morph targets, animation, cameras and materials are ignored.
  function parseGLTF(buf, name) {
    const u8 = new Uint8Array(buf);
    let json, bin = null;
    if (u8.length >= 12 && new DataView(buf).getUint32(0, true) === 0x46546c67) {
      const dv = new DataView(buf);
      if (dv.getUint32(4, true) !== 2) throw new Error(name + ': only glTF 2.0 is supported.');
      let at = 12;
      while (at + 8 <= buf.byteLength) {
        const len = dv.getUint32(at, true), type = dv.getUint32(at + 4, true);
        const body = u8.subarray(at + 8, at + 8 + len);
        if (type === 0x4e4f534a) json = JSON.parse(new TextDecoder().decode(body));
        else if (type === 0x004e4942) bin = body;
        at += 8 + len;
      }
    } else {
      try { json = JSON.parse(new TextDecoder().decode(u8)); } catch (e) { throw new Error(name + ' is not a glTF file this page can read.'); }
    }
    if (!json || !json.asset) throw new Error(name + ' is not a glTF file this page can read.');
    const buffers = (json.buffers || []).map((b, i) => {
      if (b.uri == null) { if (!bin) throw new Error(name + ': buffer ' + i + ' is missing.'); return bin; }
      const m = /^data:[^;,]*(;base64)?,(.*)$/s.exec(b.uri);
      if (!m) throw new Error(name + ' keeps its data in a separate file (' + b.uri + '). Save it as one .glb (or a .gltf with embedded buffers) and load that.');
      if (m[1]) { const s = atob(m[2]); const a = new Uint8Array(s.length); for (let k = 0; k < s.length; k++) a[k] = s.charCodeAt(k); return a; }
      return new TextEncoder().encode(decodeURIComponent(m[2]));
    });
    const SIZE = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 };
    function accessor(i) {
      const a = json.accessors[i];
      const n = SIZE[a.type] || 1;
      const out = new Float32Array(a.count * n);
      if (a.bufferView == null) return out;
      const bv = json.bufferViews[a.bufferView];
      const src = buffers[bv.buffer];
      const dv = new DataView(src.buffer, src.byteOffset + (bv.byteOffset || 0) + (a.byteOffset || 0));
      const ct = a.componentType;
      const bytes = ct === 5126 || ct === 5125 ? 4 : ct === 5123 || ct === 5122 ? 2 : 1;
      const stride = bv.byteStride || n * bytes;
      const read = (o) => ct === 5126 ? dv.getFloat32(o, true) : ct === 5125 ? dv.getUint32(o, true) : ct === 5123 ? dv.getUint16(o, true)
        : ct === 5122 ? dv.getInt16(o, true) : ct === 5121 ? dv.getUint8(o) : dv.getInt8(o);
      const norm = a.normalized ? (ct === 5121 ? 255 : ct === 5123 ? 65535 : ct === 5120 ? 127 : ct === 5122 ? 32767 : 1) : 1;
      for (let k = 0; k < a.count; k++) for (let c = 0; c < n; c++) out[k * n + c] = read(k * stride + c * bytes) / norm;
      return out;
    }
    const mul = MV.space.mul;
    function local(node) {
      if (node.matrix) return new Float32Array(node.matrix);
      const t = node.translation || [0, 0, 0], r = node.rotation || [0, 0, 0, 1], s = node.scale || [1, 1, 1];
      const [x, y, z, w] = r;
      const m = new Float32Array(16);
      m[0] = (1 - 2 * (y * y + z * z)) * s[0]; m[1] = 2 * (x * y + z * w) * s[0]; m[2] = 2 * (x * z - y * w) * s[0];
      m[4] = 2 * (x * y - z * w) * s[1]; m[5] = (1 - 2 * (x * x + z * z)) * s[1]; m[6] = 2 * (y * z + x * w) * s[1];
      m[8] = 2 * (x * z + y * w) * s[2]; m[9] = 2 * (y * z - x * w) * s[2]; m[10] = (1 - 2 * (x * x + y * y)) * s[2];
      m[12] = t[0]; m[13] = t[1]; m[14] = t[2]; m[15] = 1;
      return m;
    }
    const pos = [], nrm = [], uv = [], idx = [];
    let anyUv = false, allN = true, tris = 0;
    const meshes = json.meshes || [];
    function addMesh(mi, M) {
      for (const pr of (meshes[mi] && meshes[mi].primitives) || []) {
        if ((pr.mode == null ? 4 : pr.mode) !== 4 || pr.attributes.POSITION == null) continue;
        const P3 = accessor(pr.attributes.POSITION);
        const N3 = pr.attributes.NORMAL != null ? accessor(pr.attributes.NORMAL) : null;
        const T2 = pr.attributes.TEXCOORD_0 != null ? accessor(pr.attributes.TEXCOORD_0) : null;
        const I = pr.indices != null ? accessor(pr.indices) : null;
        const nT = I ? Math.floor(I.length / 3) : Math.floor(P3.length / 9);
        tris += nT;
        if (tris > MAX_TRIS) throw tooMany(countGLTF());
        const base = pos.length / 3;
        for (let k = 0; k < P3.length / 3; k++) {
          const x = P3[k * 3], y = P3[k * 3 + 1], z = P3[k * 3 + 2];
          pos.push(M[0] * x + M[4] * y + M[8] * z + M[12], M[1] * x + M[5] * y + M[9] * z + M[13], M[2] * x + M[6] * y + M[10] * z + M[14]);
          if (N3) { const a = N3[k * 3], b = N3[k * 3 + 1], c = N3[k * 3 + 2]; nrm.push(M[0] * a + M[4] * b + M[8] * c, M[1] * a + M[5] * b + M[9] * c, M[2] * a + M[6] * b + M[10] * c); }
          else { nrm.push(0, 0, 0); allN = false; }
          // glTF's v runs down the picture; the page's textures run up.
          if (T2) { uv.push(T2[k * 2], 1 - T2[k * 2 + 1]); anyUv = true; } else uv.push(0, 0);
        }
        if (I) for (let k = 0; k < nT * 3; k++) idx.push(base + I[k]);
        else for (let k = 0; k < nT * 3; k++) idx.push(base + k);
      }
    }
    function countGLTF() {
      let n = 0;
      for (const m of meshes) for (const pr of m.primitives || []) {
        const a = pr.indices != null ? json.accessors[pr.indices] : json.accessors[pr.attributes.POSITION];
        if (a) n += Math.floor(a.count / 3);
      }
      return n;
    }
    const nodes = json.nodes || [];
    function walk(ni, parent, depth) {
      const node = nodes[ni];
      if (!node || depth > 64) return;
      const M = mul(parent, local(node));
      if (node.mesh != null) addMesh(node.mesh, M);
      for (const c of node.children || []) walk(c, M, depth + 1);
    }
    const scene = json.scenes && json.scenes[json.scene || 0];
    const I4 = MV.space.ident();
    if (scene && scene.nodes) for (const ni of scene.nodes) walk(ni, I4, 0);
    else meshes.forEach((m, i) => addMesh(i, I4));
    if (!pos.length) throw new Error('No triangle meshes found in ' + name + '.');
    return finish({ pos, nrm: allN ? new Float32Array(nrm) : null, uv: anyUv ? uv : null, idx }, name);
  }

  // A model file's bytes -> its geometry (throws with a message for people).
  function parse(name, buf) {
    if (buf.byteLength > MAX_BYTES) throw new Error(name + ' is larger than 64 MB.');
    const ext = (EXT.exec(name) || [])[1];
    if (!ext) throw new Error(name + ': models can be .obj, .stl, .glb or .gltf files.');
    const e = ext.toLowerCase();
    if (e === 'obj') return parseOBJ(new TextDecoder().decode(new Uint8Array(buf)), name);
    if (e === 'stl') return parseSTL(buf, name);
    return parseGLTF(buf, name);
  }

  // ---- stored models (IndexedDB: localStorage is far too small for them) ----

  const models = new Map(); // name -> { name, geo, size } (or { name, error })
  const DB = 'mv.models';
  let dbP = null;
  function db() {
    if (!dbP) {
      dbP = new Promise((res, rej) => {
        let r;
        try { r = indexedDB.open(DB, 1); } catch (e) { rej(e); return; }
        r.onupgradeneeded = () => r.result.createObjectStore('models', { keyPath: 'name' });
        r.onsuccess = () => res(r.result);
        r.onerror = () => rej(r.error);
      });
    }
    return dbP;
  }
  function tx(mode, fn) {
    return db().then((d) => new Promise((res, rej) => {
      const t = d.transaction('models', mode);
      const out = fn(t.objectStore('models'));
      t.oncomplete = () => res(out && out.result !== undefined ? out.result : undefined);
      t.onerror = () => rej(t.error);
      t.onabort = () => rej(t.error);
    }));
  }
  // The storage on its own, a small API (so it can move into a shared file store):
  // records { name, data: ArrayBuffer, added }. DB 'mv.models', object store 'models'.
  const store = {
    put: (name, data) => tx('readwrite', (s) => s.put({ name, data, added: Date.now() })),
    get: (name) => tx('readonly', (s) => s.get(name)),
    list: () => tx('readonly', (s) => s.getAll()),
    delete: (name) => tx('readwrite', (s) => s.delete(name)),
  };
  let changed = 0; // goes up when the stored list changes (the cards' menus follow)
  const ready = store.list().then((list) => {
    for (const rec of list || []) {
      try { models.set(rec.name, { name: rec.name, geo: parse(rec.name, rec.data), size: rec.data.byteLength }); }
      catch (e) { models.set(rec.name, { name: rec.name, error: e.message }); }
    }
    changed++;
  }).catch(() => { /* no IndexedDB (a private window): models last until the page reloads */ });

  // Load a model file: parse it (refused with a message if it cannot be), keep it
  // in IndexedDB under its file name (a file of the same name replaces it).
  function addModel(file) {
    return file.arrayBuffer().then((buf) => {
      const geo = parse(file.name, buf);
      models.set(file.name, { name: file.name, geo, size: buf.byteLength });
      changed++;
      return store.put(file.name, buf).catch(() => null).then(() => models.get(file.name));
    });
  }
  function forgetModel(name) {
    models.delete(name);
    changed++;
    return store.delete(name).catch(() => null);
  }

  // ---- each object's settings ----------------------------------------------

  const pct = (v) => Math.round(v * 100) + '%';
  const onOff = (v) => (v >= 0.5 ? 'on' : 'off');
  const deg = (v) => Math.round(v) + '°';
  const SLIDERS = [
    { id: 'shape.bend', label: 'Bend', min: -1, max: 1, def: 0.35, fmt: (v) => Math.round(v * 180) + '°' },
    { id: 'shape.wave', label: 'Wave', min: 0, max: 1, def: 0, fmt: pct },
    { id: 'shape.wfreq', label: 'Wave size', min: 0.25, max: 8, def: 2, anchor: 2, curve: 1.6, fmt: (v) => v.toFixed(2) },
    { id: 'shape.wspeed', label: 'Wave speed', min: -4, max: 4, def: 0.5, anchor: 0, curve: 1.6, fmt: (v) => v.toFixed(2) + ' /s' },
    { id: 'shape.light', label: 'Lighting', min: 0, max: 1, def: 1, fmt: onOff },
    { id: 'shape.laz', label: 'Light across', min: -180, max: 180, def: -35, fmt: deg },
    { id: 'shape.lel', label: 'Light height', min: -90, max: 90, def: 35, fmt: deg },
    { id: 'shape.amb', label: 'Ambient', min: 0, max: 1, def: 0.4, fmt: pct },
    { id: 'shape.shine', label: 'Shininess', min: 0, max: 1, def: 0.25, fmt: pct },
    { id: 'shape.back', label: 'Back faces', min: 0, max: 1, def: 1, fmt: (v) => (v >= 0.5 ? 'show' : 'hide') },
    { id: 'shape.wire', label: 'Wireframe', min: 0, max: 1, def: 0, fmt: onOff },
    { id: 'shape.wirew', label: 'Wire width', min: 0.5, max: 8, def: 1.5, fmt: (v) => v.toFixed(1) + ' px' },
  ];
  const IDS = SLIDERS.map((s) => s.id);
  const LIGHT = ['shape.light', 'shape.laz', 'shape.lel', 'shape.amb', 'shape.shine'];
  const ROWS_FOR = {
    curved: ['shape.bend'],
    grid: ['shape.wave', 'shape.wfreq', 'shape.wspeed'],
  };

  // makeObject (clips.js) calls this: the sliders (saved values come back) and the button.
  function define(id) {
    for (const s of SLIDERS) P.define(Object.assign({}, s, { id: id + '.' + s.id }));
    P.button(id + '.shape.next', () => {
      const k = shapeOf(id);
      const top = P.opt(id + '.shape.model', null) ? MODEL : MODEL - 1;
      setShape(id, k >= top ? 0 : k + 1);
    });
  }
  // forgetObject (clips.js): its pad was cleared.
  function forget(id) {
    for (const k of IDS) P.undefine(id + '.' + k);
    P.unbutton(id + '.shape.next');
    for (const k of ['shape', 'shape.model', 'shape.proj']) P.dropOpt(id + '.' + k);
    states.delete(id);
  }

  function shapeOf(id) {
    const k = P.opt(id + '.shape', 0);
    return Number.isInteger(k) && k >= 0 && k < SHAPES.length ? k : 0;
  }
  // A person (or a controller) chose a shape: any but Flat makes the layer 3D,
  // since a solid is made to be turned (docs/SCENE.md, "Shapes"); a 2D layer can
  // still hold one (switch 3D off again): it is then drawn facing the picture.
  function setShape(id, k) {
    P.setOpt(id + '.shape', k);
    if (k && MV.layers && !MV.layers.is3d(id)) MV.layers.set3d(id, true);
  }
  function setModel(id, name) {
    P.setOpt(id + '.shape.model', name);
    setShape(id, MODEL);
  }

  // What fx.js draws for object id, or null for Flat (and for a model not loaded
  // here: drawn flat, with the card saying so).
  const states = new Map();
  function state(id) {
    const k = shapeOf(id);
    if (!k) return null;
    let geo;
    if (k === MODEL) {
      const m = models.get(P.opt(id + '.shape.model', ''));
      geo = m && m.geo;
    } else geo = primitive(KINDS[k]);
    if (!geo) return null;
    const v = P.values;
    const g = (s) => v[id + '.' + s];
    let s = states.get(id);
    if (!s) states.set(id, (s = { light: [0, 0, 1] }));
    s.kind = KINDS[k];
    s.geo = geo;
    s.bend = s.kind === 'curved' ? g('shape.bend') : 0;
    s.wave = s.kind === 'grid' ? g('shape.wave') : 0;
    s.wfreq = g('shape.wfreq');
    s.wspeed = g('shape.wspeed');
    s.lit = g('shape.light') >= 0.5;
    const az = g('shape.laz') * Math.PI / 180, el = g('shape.lel') * Math.PI / 180;
    s.light[0] = Math.sin(az) * Math.cos(el); s.light[1] = Math.sin(el); s.light[2] = Math.cos(az) * Math.cos(el);
    s.amb = g('shape.amb');
    s.shine = g('shape.shine');
    s.back = g('shape.back') >= 0.5;
    s.wire = g('shape.wire') >= 0.5;
    s.wirew = g('shape.wirew');
    // A model with UVs uses them; without, the projection chosen.
    s.proj = k === MODEL && !geo.hasUv ? P.opt(id + '.shape.proj', 0) | 0 : -1;
    return s;
  }

  // ---- the Shape card (Object tab) -----------------------------------------

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  let pickFor = null;
  let fileIn = null;
  function chooseFile(id) {
    if (!fileIn) {
      fileIn = el('input');
      fileIn.type = 'file';
      fileIn.accept = '.obj,.stl,.glb,.gltf';
      fileIn.hidden = true;
      document.body.append(fileIn);
      fileIn.addEventListener('change', () => { const f = Array.from(fileIn.files); fileIn.value = ''; if (f.length && pickFor) takeFiles(f, pickFor); });
    }
    pickFor = id;
    fileIn.click();
  }

  const notes = new Map(); // object id -> the last word about its model
  function tell(id, text) {
    if (id) notes.set(id, text);
    api.lastNote = text;
    if (MV.clips && MV.clips.say) MV.clips.say(text);
  }

  // Model files dropped (on a pad, on the picture, or the page) or chosen with
  // Load model…: each is loaded and stored; the first goes onto object id.
  function takeFiles(files, id) {
    const list = files.filter(isModelFile);
    let first = true;
    return Promise.all(list.map((f) => addModel(f).then((m) => {
      if (first && id) { first = false; setModel(id, f.name); }
      tell(id, 'Model ' + f.name + ': ' + m.geo.tris.toLocaleString('en') + ' triangles' + (m.geo.hasUv ? ', with its own UVs' : ', no UVs: the picture is projected onto it') + '.');
      return m;
    }, (e) => { tell(id, e.message); return { name: f.name, error: e.message }; })));
  }
  function isModelFile(f) { return !!f && EXT.test(f.name || ''); }

  // Fill a card made by main.js (plainCard with the slider rows): the shape menu,
  // its learn dot, the model row and the projection menu go on top.
  function card(t, id, box) {
    const top = el('div', 'shapetop');
    const row = el('div', 'prow');
    const lab = el('label', '', 'Shape');
    const sel = el('select');
    sel.id = 'shape-' + id;
    lab.htmlFor = sel.id;
    sel.title = 'Map this object\'s picture onto a solid. Any shape but Flat turns the layer 3D.';
    SHAPES.forEach((n, i) => sel.append(new Option(n, String(i))));
    sel.addEventListener('change', () => {
      const k = parseInt(sel.value, 10);
      if (k === MODEL && !P.opt(id + '.shape.model', null)) { sel.value = String(shapeOf(id)); chooseFile(id); return; }
      setShape(id, k);
    });
    row.append(lab, sel, P.learnDot(id + '.shape.next', 'next shape for ' + id));
    const mrow = el('div', 'prow shapemodel');
    const msel = el('select');
    msel.setAttribute('aria-label', 'Model for ' + id);
    msel.title = 'The models loaded (kept in this browser\'s storage)';
    msel.addEventListener('change', () => { if (msel.value) setModel(id, msel.value); });
    const load = el('button', 'btn sm', 'Load model…');
    load.title = 'Load an .obj, .stl, .glb or .gltf file (or drop one on the pad or the picture). At most ' + MAX_TRIS.toLocaleString('en') + ' triangles.';
    load.addEventListener('click', () => chooseFile(id));
    const del = el('button', 'btn sm', 'Forget');
    del.title = 'Remove this model from the browser\'s storage (objects using it draw flat until it is loaded again)';
    del.addEventListener('click', () => { const n = P.opt(id + '.shape.model', null); if (n) forgetModel(n).then(() => tell(id, 'Forgot ' + n + '.')); });
    mrow.append(msel, load, del);
    const prow = el('div', 'prow shapeproj');
    const plab = el('label', '', 'Projection');
    const psel = el('select');
    psel.id = 'shapeproj-' + id;
    plab.htmlFor = psel.id;
    psel.title = 'A model without UVs: how the picture is laid onto it';
    PROJ.forEach((n, i) => psel.append(new Option(n, String(i))));
    psel.addEventListener('change', () => P.setOpt(id + '.shape.proj', parseInt(psel.value, 10)));
    prow.append(plab, psel);
    const note = el('div', 'hint shapenote');
    top.append(row, mrow, prow, note);
    box.insertBefore(top, box.children[1]);
    t.shape = { box, sel, msel, mrow, prow, psel, note, sig: '' };
  }

  // Keep the card in step (every frame while its object is selected).
  function paint(t) {
    const u = t.shape;
    if (!u) return;
    const id = t.key;
    const k = shapeOf(id);
    const name = P.opt(id + '.shape.model', null);
    const m = name ? models.get(name) : null;
    const sig = k + '|' + name + '|' + changed + '|' + (notes.get(id) || '') + '|' + P.opt(id + '.shape.proj', 0);
    if (u.sig === sig) return;
    u.sig = sig;
    if (u.sel.value !== String(k)) u.sel.value = String(k);
    u.msel.textContent = '';
    u.msel.append(new Option(models.size ? 'Choose a model…' : 'No models loaded', ''));
    for (const n of Array.from(models.keys()).sort()) u.msel.append(new Option(n, n));
    if (name && !models.has(name)) u.msel.append(new Option(name + ' (not loaded here)', name));
    u.msel.value = name || '';
    u.mrow.hidden = k !== MODEL;
    u.prow.hidden = !(k === MODEL && m && m.geo && !m.geo.hasUv);
    u.psel.value = String(P.opt(id + '.shape.proj', 0));
    const kind = KINDS[k];
    for (const s of IDS) {
      const r = P.rowParts(id + '.' + s);
      if (!r) continue;
      r.row.hidden = !k || (ROWS_FOR.curved.includes(s) && kind !== 'curved') || (ROWS_FOR.grid.includes(s) && kind !== 'grid');
    }
    let text = '';
    if (!k) text = 'Flat: the picture as a flat card (frames work on it).';
    else if (k === MODEL && !name) text = 'Load a model, or drop one on this object\'s pad or on the picture.';
    else if (k === MODEL && !m) text = name + ' is not loaded in this browser: drawn flat until it is (Load model…).';
    else if (k === MODEL && m.error) text = m.error;
    else text = (notes.get(id) || (k === MODEL ? name + ': ' + m.geo.tris.toLocaleString('en') + ' triangles' : '')) + (k ? ' Frames are not drawn on shapes.' : '');
    u.note.textContent = text.trim();
  }
  // The card's summary while it is folded.
  function summary(id) {
    const k = shapeOf(id);
    if (k !== MODEL) return SHAPES[k];
    return 'Model' + (P.opt(id + '.shape.model', null) ? ' · ' + P.opt(id + '.shape.model', null) : '');
  }

  // The models an arrangement's objects use (arrange.js writes them into its file).
  function used() {
    const out = new Set();
    for (const id of MV.clips ? MV.clips.objectIds() : []) if (shapeOf(id) === MODEL && P.opt(id + '.shape.model', null)) out.add(P.opt(id + '.shape.model', null));
    return Array.from(out).sort();
  }

  const api = (MV.mesh = {
    SHAPES, KINDS, ICONS, MODEL, PROJ, MAX_TRIS,
    ids: IDS,
    lightIds: LIGHT,
    define, forget, state, shapeOf, setShape, setModel,
    primitive, parse, parseOBJ, parseSTL, parseGLTF,
    models, addModel, forgetModel, takeFiles, isModelFile, ready, used, store,
    card, paint, summary,
    icon: (id) => ICONS[shapeOf(id)],
    lastNote: '',
    missing(names) { return (names || []).filter((n) => typeof n === 'string' && !models.has(n)); },
  });
})();
