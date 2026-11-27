// The 3D space the clips play in: small matrix helpers shared by the renderer
// (fx.js), the picture's mouse handling and the top-down map (scene.js).
//
// World units: an object at scale 1 is 2 units high (its width follows its clip's
// aspect). The default camera sits on +Z looking down -Z, far enough that a z = 0
// object of height 2 exactly fills the picture's height at the default 40° field
// of view, so one clip alone looks as it did before there was a 3D space.
//
// The picture's format (format.js: 16:9, 9:16, 1:1 ...) never moves anything in
// the world. The field of view covers the picture's SHORT side: a landscape
// picture keeps the vertical field of view, a portrait one gives it to the
// width. So the square in the middle of the picture always shows the same part
// of the world, and changing the format only reveals or hides what is around it.
//
// Matrices are column-major Float32Array(16), as WebGL wants them.
//
//   camera(c, aspect)       { view, proj, viewProj, pos, right, up, fwd, tan }
//   model(o, sx, sy)        an object's matrix; its quad's corners are (±1, ±1, 0)
//   axes(o)                 the object's own x, y and z axes in the world
//   ray(cam, nx, ny)        the ray through a point of the picture (-1..1 each way)
//   hitQuad(ray, o, hw, hh) where the ray meets an object's rectangle, or null
//   project(cam, p)         a world point to the picture (-1..1), or null if behind
//   bufferSize(aspect)      the size of an object's picture buffer (fx.js) in px
//   setPicture(w, h)        the picture's size in px (format.js); pic() reads it back
//   halfTan(fov, aspect)    tan of half the vertical view angle for that picture
(function () {
  const MV = (window.MV = window.MV || {});
  const RAD = Math.PI / 180;
  const FOV = 40;
  // How far the default camera stands from z = 0: a plane 2 high fills the view.
  const DIST = 1 / Math.tan((FOV / 2) * RAD);
  // The picture's size at the default format (16:9, 720), and the size now.
  const PIC_W = 1280;
  const PIC_H = 720;
  const pic = { w: PIC_W, h: PIC_H };
  // Near and far planes: anything nearer than NEAR (or behind the camera) is
  // clipped by the GPU, cleanly, part way across an object if need be.
  const NEAR = 0.05;
  const FAR = 2000;

  // tan of half the vertical view angle: the field of view goes to the short side.
  function halfTan(fovDeg, aspect) {
    const t = Math.tan((fovDeg / 2) * RAD);
    return aspect < 1 ? t / aspect : t;
  }

  function ident() {
    const m = new Float32Array(16);
    m[0] = m[5] = m[10] = m[15] = 1;
    return m;
  }

  function mul(a, b) {
    const o = new Float32Array(16);
    for (let c = 0; c < 4; c++) {
      for (let r = 0; r < 4; r++) {
        let s = 0;
        for (let k = 0; k < 4; k++) s += a[k * 4 + r] * b[c * 4 + k];
        o[c * 4 + r] = s;
      }
    }
    return o;
  }

  function perspective(fovDeg, aspect, near, far) {
    const f = 1 / halfTan(fovDeg, aspect);
    const m = new Float32Array(16);
    m[0] = f / aspect;
    m[5] = f;
    m[10] = (far + near) / (near - far);
    m[11] = -1;
    m[14] = (2 * far * near) / (near - far);
    return m;
  }

  // A rotation as a 3x3 (row-major array of 9), applied as Ry(yaw) · Rx(pitch) · Rz(roll).
  function rot3(yaw, pitch, roll) {
    const cy = Math.cos(yaw), sy = Math.sin(yaw);
    const cp = Math.cos(pitch), sp = Math.sin(pitch);
    const cr = Math.cos(roll), sr = Math.sin(roll);
    // Ry
    const Y = [cy, 0, sy, 0, 1, 0, -sy, 0, cy];
    const X = [1, 0, 0, 0, cp, -sp, 0, sp, cp];
    const Z = [cr, -sr, 0, sr, cr, 0, 0, 0, 1];
    return m3(m3(Y, X), Z);
  }
  function m3(a, b) {
    const o = new Array(9);
    for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) o[r * 3 + c] = a[r * 3] * b[c] + a[r * 3 + 1] * b[3 + c] + a[r * 3 + 2] * b[6 + c];
    return o;
  }
  const col = (R, c) => [R[c], R[3 + c], R[6 + c]];

  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
  const scl = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
  const len = (a) => Math.hypot(a[0], a[1], a[2]);
  const norm = (a) => { const l = len(a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };

  // c: { x, y, z, yaw, pitch, roll (degrees), fov (degrees) }
  function camera(c, aspect) {
    const R = rot3(c.yaw * RAD, c.pitch * RAD, c.roll * RAD);
    const right = col(R, 0), up = col(R, 1), back = col(R, 2);
    const pos = [c.x, c.y, c.z];
    // view = inverse of [R | pos]: R transposed, then minus R^T pos.
    const v = new Float32Array(16);
    v[0] = right[0]; v[4] = right[1]; v[8] = right[2];
    v[1] = up[0]; v[5] = up[1]; v[9] = up[2];
    v[2] = back[0]; v[6] = back[1]; v[10] = back[2];
    v[12] = -dot(right, pos); v[13] = -dot(up, pos); v[14] = -dot(back, pos);
    v[15] = 1;
    const fov = Math.max(5, Math.min(150, c.fov || FOV));
    const proj = perspective(fov, aspect, NEAR, FAR);
    return { view: v, proj, viewProj: mul(proj, v), pos, right, up, fwd: scl(back, -1), tan: halfTan(fov, aspect), aspect };
  }

  // o: { x, y, z, rx, ry, rz (degrees), scale }. sx, sy: half width and height of the quad.
  function model(o, sx, sy) {
    const R = rot3(o.ry * RAD, o.rx * RAD, o.rz * RAD);
    const m = new Float32Array(16);
    m[0] = R[0] * sx; m[1] = R[3] * sx; m[2] = R[6] * sx;
    m[4] = R[1] * sy; m[5] = R[4] * sy; m[6] = R[7] * sy;
    m[8] = R[2]; m[9] = R[5]; m[10] = R[8];
    m[12] = o.x; m[13] = o.y; m[14] = o.z; m[15] = 1;
    return m;
  }

  function axes(o) {
    const R = rot3(o.ry * RAD, o.rx * RAD, o.rz * RAD);
    return { x: col(R, 0), y: col(R, 1), z: col(R, 2) };
  }

  // nx, ny: -1..1 across the picture, up positive.
  function ray(cam, nx, ny) {
    const d = add(add(scl(cam.right, nx * cam.tan * cam.aspect), scl(cam.up, ny * cam.tan)), cam.fwd);
    return { o: cam.pos.slice(), d: norm(d) };
  }

  // Where ray r meets the plane through point p with normal n: the distance along it.
  function hitPlane(r, p, n) {
    const den = dot(r.d, n);
    if (Math.abs(den) < 1e-6) return null;
    const t = dot(sub(p, r.o), n) / den;
    return t > 0 ? t : null;
  }

  // An object's rectangle (half width hw, half height hh): the hit and where on it
  // (u, v from -1 to 1 across its width and height), or null.
  function hitQuad(r, o, hw, hh) {
    const a = axes(o);
    const c = [o.x, o.y, o.z];
    const t = hitPlane(r, c, a.z);
    if (t == null) return null;
    const p = add(r.o, scl(r.d, t));
    const q = sub(p, c);
    const u = dot(q, a.x) / hw;
    const v = dot(q, a.y) / hh;
    if (Math.abs(u) > 1 || Math.abs(v) > 1) return null;
    return { t, u, v, p };
  }

  function project(cam, p) {
    const m = cam.viewProj;
    const x = m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12];
    const y = m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13];
    const w = m[3] * p[0] + m[7] * p[1] + m[11] * p[2] + m[15];
    if (w <= 0.01) return null;
    return [x / w, y / w, w];
  }

  // How far in front of the camera a point is (along its view axis).
  function depth(cam, p) { return dot(sub(p, cam.pos), cam.fwd); }

  // An object's picture buffer: as high as the picture's short side (what an
  // object at scale 1, z = 0 covers on screen with the default camera, so it is
  // drawn pixel for pixel), at most 1440, the long side capped at the picture's.
  function bufferSize(aspect) {
    const a = aspect > 0 && isFinite(aspect) ? aspect : PIC_W / PIC_H;
    const long = Math.max(pic.w, pic.h, PIC_W);
    let h = Math.min(Math.min(pic.w, pic.h), 1440);
    let w = Math.round(h * a);
    if (w > long) { w = long; h = Math.max(2, Math.round(long / a)); }
    return { w: Math.max(2, w), h };
  }

  function setPicture(w, h) { pic.w = w; pic.h = h; }

  MV.space = {
    FOV, DIST, PIC_W, PIC_H, RAD, NEAR, FAR,
    pic: () => ({ w: pic.w, h: pic.h }), setPicture, halfTan,
    ident, mul, perspective, camera, model, axes, ray, hitPlane, hitQuad, project, depth, bufferSize,
    dot, sub, add, scl, len, norm, rot3,
  };
})();
