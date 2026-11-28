// Render graph for the mixer: clips as objects in a 3D space (docs/SCENE.md).
//
//   per object:  clip -> adjust (colour) -> the object's effect chain -> frame pass -> its texture
//   composite:   every object a textured quad, drawn back to front through a
//                perspective camera into the mix buffer (black, or the idle dots)
//   then:        the mix's effect chain -> screen
//
// Each chain is a list of effects run in order (src/effects.js keeps the lists and
// their settings). Every effect is a small fragment shader: it reads the picture
// so far and writes the next one into one of two scratch buffers the chain
// ping-pongs between. An effect that is off is skipped and costs nothing.
//
// Feedback is the one effect with a memory: each Feedback instance has its own
// pair of buffers that ping-pong through the feedback shader: every pass reads the
// previous output, nudges it (zoom, rotate, displace, hue drift, decay) and mixes
// the incoming picture back in. Passes run at a fixed rate so the look does not
// depend on the display's refresh rate.
//
// An object's buffers are sized to its clip's aspect (MV.space.bufferSize: as high
// as the picture, the long side at most the picture's width). Its picture carries
// alpha through its chain (Luma key, Transform's clear edges), so what is behind
// shows through. The frame pass grows the texture outward by the frame's width on
// a pixel grid and draws the border as pixel art, quantised with a dither
// pattern; a dithered drop shadow sits behind it. Its output is premultiplied.
//
// Layers: objects are drawn in the layer stack's order (state.order, layers.js).
// A 2D layer (s.d3 false) is flat on the picture: drawn through the default
// camera at z = 0 facing it, so the camera never moves it. Each run of
// consecutive 3D layers in the stack is sorted by depth through the camera.
//
// Composite: normal blend is GL's premultiplied blending; the other modes copy the
// composite so far and draw the quad with a shader that reads it (one copy per
// such object). The blend modes follow DaVinci Resolve's composite modes (see
// QUADBLEND). Matte layers (Alpha, Inverted Alpha, Lum, Inverted Lum) draw no
// colour: they write a matte, and the Foreground layers above them are drawn
// normally with that matte as their transparency (no copy). Chroma key keys the
// object's picture before its frame pass and then draws it normally.
//
// An object can crossfade inside itself: when its clip is replaced with a fade
// time set, the outgoing picture is kept for that long and mixed with the incoming
// one before the object's effect chain. The outgoing picture is the old clip still
// playing when it was a different clip, or else the last picture, held still.
(function () {
  const MV = (window.MV = window.MV || {});

  const VERT = `#version 300 es
in vec2 aPos;
out vec2 vUv;
void main() {
  vUv = aPos * 0.5 + 0.5;
  gl_Position = vec4(aPos, 0.0, 1.0);
}`;

  const HUE = `
vec3 hueShift(vec3 c, float turns) {
  float a = turns * 6.2831853;
  vec3 k = vec3(0.57735);
  float ca = cos(a);
  float sa = sin(a);
  return c * ca + cross(k, c) * sa + k * dot(k, c) * (1.0 - ca);
}`;

  // A clip frame, cropped to fill the picture, with the clip's colour adjustments.
  const ADJUST = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 outColor;
uniform sampler2D uTex;
uniform vec2 uScale;
uniform float uBright;
uniform float uContrast;
uniform float uSat;
uniform float uHue;
${HUE}
// The alpha is kept: a video's is 1, a generator plugin's (plugins.js) may not be.
void main() {
  vec4 src = texture(uTex, (vUv - 0.5) * uScale + 0.5);
  vec3 c = hueShift(src.rgb, uHue);
  float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
  c = mix(vec3(l), c, uSat);
  c = (c - 0.5) * uContrast + 0.5;
  c *= uBright;
  outColor = vec4(clamp(c, 0.0, 1.0), src.a);
}`;

  const FEEDBACK = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 outColor;
uniform sampler2D uPrev;
uniform sampler2D uSrc;
uniform float uAspect;
uniform float uZoom;
uniform float uRotate;
uniform float uHue;
uniform float uDecay;
uniform float uDisplace;
uniform float uMix;
uniform float uEdge;
${HUE}
// Like an overdriven video amp: untouched up to white, then rolling off into a
// little headroom (the buffers are float), so loop gain above 1 runs hot and
// saturates instead of every pixel slamming flat white at once.
vec3 softClip(vec3 x) {
  vec3 over = max(x - 1.0, 0.0) * 2.0;
  return min(x, 1.0) + 0.5 * (over / (1.0 + over));
}
void main() {
  vec2 p = vUv - 0.5;
  p.x *= uAspect;
  float c = cos(uRotate);
  float s = sin(uRotate);
  p = mat2(c, -s, s, c) * p / uZoom;
  p.x /= uAspect;
  vec2 fuv = p + 0.5;

  vec3 here = texture(uPrev, vUv).rgb;
  fuv += (here.rg - here.gb) * uDisplace;

  vec3 fb = texture(uPrev, fuv).rgb;
  // Edge: boost (or, below 0, cut) what differs from the neighbours. Fed round
  // the loop, a boost rings into contour lines; a cut smears.
  if (uEdge != 0.0) {
    vec2 px = 1.5 / vec2(textureSize(uPrev, 0));
    vec3 around = 0.25 * (texture(uPrev, fuv + vec2(px.x, 0.0)).rgb + texture(uPrev, fuv - vec2(px.x, 0.0)).rgb
                        + texture(uPrev, fuv + vec2(0.0, px.y)).rgb + texture(uPrev, fuv - vec2(0.0, px.y)).rgb);
    fb += (fb - around) * uEdge;
  }
  fb = softClip(max(hueShift(fb, uHue) * uDecay, 0.0));

  vec4 src = texture(uSrc, vUv);
  float a = mix(src.a, texture(uPrev, fuv).a, uMix);
  outColor = vec4(mix(src.rgb, fb, uMix), a);
}`;

  // The background under the objects: black, or (only with opt 'ui.idleDots', which
  // the tests use as something to look at) the idle picture, three coloured dots.
  const BACK = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 outColor;
uniform float uAny;
uniform float uTime;
uniform float uAspect;
vec3 pattern(vec2 uv) {
  vec2 p = uv - 0.5;
  p.x *= uAspect;
  vec3 col = vec3(0.0);
  for (int i = 0; i < 3; i++) {
    float fi = float(i);
    vec2 c = 0.32 * vec2(cos(uTime * (0.7 + fi * 0.31) + fi * 2.1),
                         sin(uTime * (0.9 + fi * 0.23) + fi * 1.3));
    float d = length(p - c);
    vec3 tint = 0.5 + 0.5 * cos(6.2831853 * (fi / 3.0 + vec3(0.0, 0.33, 0.67)));
    col += smoothstep(0.06, 0.035, d) * tint;
  }
  return col;
}
void main() {
  outColor = vec4(uAny < 0.5 ? pattern(vUv) : vec3(0.0), 1.0);
}`;

  // An object's quad in the space: the corners (±1, ±1) through its MVP.
  const VERT3D = `#version 300 es
in vec2 aPos;
uniform mat4 uMVP;
out vec2 vUv;
void main() {
  vUv = aPos * 0.5 + 0.5;
  gl_Position = uMVP * vec4(aPos, 0.0, 1.0);
}`;

  // Normal blend: the texture (premultiplied, or made so here) times the
  // object's opacity, into GL's ONE, ONE_MINUS_SRC_ALPHA blending. A Foreground
  // layer is drawn the same way, its coverage times the matte (uMatte, read at the
  // pixel) the nearest matte layer under it left.
  const QUAD = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 outColor;
uniform sampler2D uTex;
uniform sampler2D uMatte;
uniform vec2 uRes;
uniform float uAlpha;
uniform float uPremul;
uniform float uUseMatte;
uniform float uCut;
void main() {
  vec4 c = texture(uTex, vUv);
  if (c.a < uCut) discard; // only in a 3D run with shapes (depth): clear pixels leave the depth alone
  if (uPremul < 0.5) c.rgb *= c.a;
  float m = uUseMatte > 0.5 ? texture(uMatte, gl_FragCoord.xy / uRes).r : 1.0;
  outColor = c * (uAlpha * m);
}`;

  // The other blend modes: what is under the quad (a copy of the composite so
  // far, read at the pixel) blended with the object, then mixed in by the
  // object's coverage times its opacity. d is the backdrop, s the object (both
  // straight colour, 0..1). Separable modes are the usual formulas (as in Resolve,
  // Photoshop and the W3C compositing spec); Hue, Saturation, Color and
  // Luminosity are the W3C non-separable ones (Rec. 709 luma). The numbers are
  // the saved indices: BLENDS in clips.js.
  const BLEND_HEAD = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 outColor;
uniform sampler2D uTex;
uniform sampler2D uDst;
uniform vec2 uRes;
uniform float uAlpha;
uniform float uPremul;
uniform int uMode;
float lum(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
vec3 clipColor(vec3 c) {
  float l = lum(c), n = min(min(c.r, c.g), c.b), x = max(max(c.r, c.g), c.b);
  if (n < 0.0) c = l + (c - l) * l / max(l - n, 1e-6);
  if (x > 1.0) c = l + (c - l) * (1.0 - l) / max(x - l, 1e-6);
  return c;
}
vec3 setLum(vec3 c, float l) { return clipColor(c + (l - lum(c))); }
float sat(vec3 c) { return max(max(c.r, c.g), c.b) - min(min(c.r, c.g), c.b); }
vec3 setSat(vec3 c, float s) {
  float n = min(min(c.r, c.g), c.b), x = max(max(c.r, c.g), c.b);
  return x > n ? (c - n) * s / (x - n) : vec3(0.0);
}
vec3 dodge(vec3 d, vec3 s) { return mix(min(vec3(1.0), d / max(1.0 - s, 1e-6)), vec3(0.0), step(d, vec3(0.0))); }
vec3 burn(vec3 d, vec3 s) { return mix(1.0 - min(vec3(1.0), (1.0 - d) / max(s, 1e-6)), vec3(1.0), step(1.0, d)); }
vec3 hardLight(vec3 d, vec3 s) { return mix(2.0 * d * s, 1.0 - 2.0 * (1.0 - d) * (1.0 - s), step(0.5, s)); }
vec3 softLight(vec3 d, vec3 s) {
  vec3 g = mix(((16.0 * d - 12.0) * d + 4.0) * d, sqrt(d), step(0.25, d));
  return mix(d - (1.0 - 2.0 * s) * d * (1.0 - d), d + (2.0 * s - 1.0) * (g - d), step(0.5, s));
}
vec3 vivid(vec3 d, vec3 s) { return mix(burn(d, 2.0 * s), dodge(d, 2.0 * s - 1.0), step(0.5, s)); }
`;
  const BLEND_BUILTIN = `
vec3 blend(vec3 d, vec3 s, int m) {
  if (m == 1 || m == 9) return d + s;                     // add, linear dodge (the same sum)
  if (m == 2) return 1.0 - (1.0 - d) * (1.0 - s);         // screen
  if (m == 3) return d * s;                               // multiply
  if (m == 4) return abs(d - s);                          // difference
  if (m == 5) return max(d, s);                           // lighten
  if (m == 6) return min(d, s);                           // darken
  if (m == 7) return lum(s) > lum(d) ? s : d;             // lighter color (whole colour)
  if (m == 8) return dodge(d, s);                         // color dodge
  if (m == 10) return lum(s) < lum(d) ? s : d;            // darker color
  if (m == 11) return burn(d, s);                         // color burn
  if (m == 12) return d + s - 1.0;                        // linear burn
  if (m == 13) return hardLight(s, d);                    // overlay (hard light, swapped)
  if (m == 14) return softLight(d, s);                    // soft light (W3C)
  if (m == 15) return hardLight(d, s);                    // hard light
  if (m == 16) return vivid(d, s);                        // vivid light
  if (m == 17) return d + 2.0 * s - 1.0;                  // linear light
  if (m == 18) return mix(min(d, 2.0 * s), max(d, 2.0 * s - 1.0), step(0.5, s)); // pin light
  if (m == 19) return step(1.0, d + s);                   // hard mix
  if (m == 20) return d + s - 2.0 * d * s;                // exclusion
  if (m == 21) return d - s;                              // subtract (backdrop minus layer)
  if (m == 22) return min(vec3(1.0), d / max(s, 1e-6));   // divide (backdrop by layer)
  if (m == 23) return setLum(setSat(s, sat(d)), lum(d));  // hue
  if (m == 24) return setLum(setSat(d, sat(s)), lum(d));  // saturation
  if (m == 25) return setLum(s, lum(d));                  // color
  if (m == 26) return setLum(d, lum(s));                  // luminosity
  return s;                                               // normal
}
`;
  const BLEND_MAIN = `
// The backdrop is premultiplied: opaque in the mix, perhaps not in a flattened
// group's own picture (groups.js). Where it is transparent the layer shows as it
// is (W3C compositing: Cs' = (1 - ab) Cs + ab B(Cb, Cs), then source-over); over
// the opaque mix that is exactly mix(d, B, a).
uniform float uCut;
void main() {
  vec4 c = texture(uTex, vUv);
  if (c.a < uCut) discard;
  if (uPremul < 0.5) c.rgb *= c.a;
  vec4 D = texture(uDst, gl_FragCoord.xy / uRes);
  vec3 d = D.a > 0.0 ? D.rgb / D.a : vec3(0.0);
  float a = c.a * uAlpha;
  vec3 s = c.a > 0.0 ? c.rgb / c.a : vec3(0.0);
  vec3 b = clamp(BLEND_CALL, 0.0, 1.0);
  vec3 x = D.a >= 1.0 ? b : mix(s, b, D.a);
  outColor = vec4(mix(D.rgb, x, a), a + D.a * (1.0 - a));
}
`;
  // A blend plugin (plugins.js) replaces blend() with its own vec3 blend(vec3 d, vec3 s, float a).
  const QUADBLEND = BLEND_HEAD + BLEND_BUILTIN + '#define BLEND_CALL blend(d, s, uMode)\n' + BLEND_MAIN;
  function blendSource(user) {
    return BLEND_HEAD + user + '\n#define BLEND_CALL blend(d, s, a)\n' + BLEND_MAIN;
  }

  // Shapes (mesh.js, docs/SCENE.md "Shapes"): an object's picture on a solid.
  // Corners: position, normal and uv (its third part: 1 for a square face, whose
  // uv the picture is centre-cropped to). The grid (Curved screen, Plane grid) is
  // stretched to the picture's aspect (uGrid.x), waved (uGrid.z, size uGrid.w,
  // phase uPhase) and bent round the vertical axis (uGrid.y: 1 is half a turn)
  // here, so those sliders cost nothing on the CPU. invariant: the depth pre-pass
  // and the colour pass give the very same depths.
  const MESH_VERT = `#version 300 es
in vec3 aPos;
in vec3 aNrm;
in vec3 aUv;
uniform mat4 uMVP;
uniform mat4 uModel;
uniform vec4 uGrid;
uniform float uPhase;
out vec3 vUv;
out vec3 vN;
out vec3 vObj;
out vec3 vObjN;
out vec3 vWorld;
out vec3 vBary;
invariant gl_Position;
void main() {
  vec3 p = aPos;
  vec3 n = aNrm;
  if (uGrid.x > 0.0) {
    p.x *= uGrid.x;
    float A = uGrid.z * 0.3;
    if (A > 0.0) {
      float k = uGrid.w * 1.5707963;
      float a = k * p.x + uPhase, b = 0.8 * k * p.y + 0.7 * uPhase;
      p.z += A * sin(a) * cos(b);
      n = normalize(vec3(-A * k * cos(a) * cos(b), A * 0.8 * k * sin(a) * sin(b), 1.0));
    }
    float th = uGrid.y * 3.14159265;
    if (abs(th) > 1e-3) {
      float R = 2.0 * uGrid.x / th;
      float ph = p.x / R;
      float s = sin(ph), c = cos(ph);
      p = vec3(R * s, p.y, R * (1.0 - c)) + vec3(-s, 0.0, c) * p.z;
      n = vec3(n.x * c - n.z * s, n.y, n.x * s + n.z * c);
    }
  }
  int k3 = gl_VertexID % 3;
  vBary = vec3(k3 == 0 ? 1.0 : 0.0, k3 == 1 ? 1.0 : 0.0, k3 == 2 ? 1.0 : 0.0);
  vUv = aUv;
  vObj = p;
  vObjN = n;
  vN = mat3(uModel) * n;
  vWorld = (uModel * vec4(p, 1.0)).xyz;
  gl_Position = uMVP * vec4(p, 1.0);
}`;
  // What the picture shaders (QUAD, the blends, MATTE) read in place of
  // texture(uTex, vUv) on a shape: the picture at the surface's uv (a model without
  // UVs: a box, sphere or planar projection, uProj 0..2), lit (Lambert with
  // ambient, Blinn-Phong highlights; back faces lit from their own side), and for
  // the wireframe only the triangles' edges (crisp: barycentrics, fwidth).
  const MESH_FRAG = `
in vec3 vN;
in vec3 vObj;
in vec3 vObjN;
in vec3 vWorld;
in vec3 vBary;
uniform vec2 uCrop;
uniform int uProj;
uniform float uLit;
uniform vec3 uLight;
uniform vec3 uEye;
uniform float uAmb;
uniform float uShine;
uniform float uWire;
uniform float uWireW;
vec4 meshTex() {
  vec2 uv = vUv.xy;
  float crop = vUv.z;
  if (uProj >= 0) {
    vec3 p = vObj, n = abs(vObjN);
    crop = 1.0;
    if (uProj == 1) {
      uv = vec2(atan(p.x, p.z) / 6.2831853 + 0.5, asin(clamp(p.y / max(length(p), 1e-5), -1.0, 1.0)) / 3.14159265 + 0.5);
      crop = 0.0;
    } else if (uProj == 2) uv = p.xy * 0.5 + 0.5;
    else {
      if (n.x >= n.y && n.x >= n.z) uv = vec2(vObjN.x > 0.0 ? -p.z : p.z, p.y);
      else if (n.y >= n.z) uv = vec2(p.x, vObjN.y > 0.0 ? -p.z : p.z);
      else uv = vec2(vObjN.z > 0.0 ? p.x : -p.x, p.y);
      uv = uv * 0.5 + 0.5;
    }
  }
  if (uv.x < 0.0 || uv.x > 1.0) uv.x = fract(uv.x);
  if (uv.y < 0.0 || uv.y > 1.0) uv.y = fract(uv.y);
  if (crop > 0.5) uv = 0.5 + (uv - 0.5) * uCrop;
  vec4 c = texture(uTex, uv);
  if (uLit > 0.5) {
    vec3 N = normalize(gl_FrontFacing ? vN : -vN);
    float d = uAmb + (1.0 - uAmb) * max(dot(N, uLight), 0.0);
    vec3 H = normalize(uLight + normalize(uEye - vWorld));
    float s = uShine * pow(max(dot(N, H), 0.0), mix(8.0, 96.0, uShine));
    c.rgb = c.rgb * d + s * (uPremul > 0.5 ? c.a : 1.0);
  }
  if (uWire > 0.5) {
    vec3 w = fwidth(vBary) * uWireW;
    vec3 a = smoothstep(w * 0.5, w, vBary);
    float e = 1.0 - min(min(a.x, a.y), a.z);
    if (e < 0.01) discard;
    if (uPremul > 0.5) c *= e; else c.a *= e;
  }
  return c;
}
`;
  function meshify(src) {
    const i = src.indexOf('void main(');
    return src.slice(0, i).replace('in vec2 vUv;', 'in vec3 vUv;') + MESH_FRAG + src.slice(i).replace('texture(uTex, vUv)', 'meshTex()');
  }
  const MESH_DEPTH = `#version 300 es
precision highp float;
out vec4 outColor;
void main() { outColor = vec4(0.0); }`;

  // Matte layers (Resolve's Alpha, Inverted Alpha, Lum, Inverted Lum): the layer
  // is not drawn; its quad writes a matte instead, which the Foreground layers
  // above it use as their transparency. uKind: 0 alpha, 1 inverted alpha, 2 lum,
  // 3 inverted lum. The value is the layer's coverage times its opacity (times its
  // luma for Lum); inverted is one minus that, and the target is cleared to what
  // an empty pixel gives (0, or 1 when inverted) before the quad.
  const MATTE = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 outColor;
uniform sampler2D uTex;
uniform float uAlpha;
uniform float uPremul;
uniform int uKind;
void main() {
  vec4 c = texture(uTex, vUv);
  vec3 s = uPremul > 0.5 ? (c.a > 0.0 ? c.rgb / c.a : vec3(0.0)) : c.rgb;
  float v = c.a * uAlpha;
  if (uKind >= 2) v *= dot(clamp(s, 0.0, 1.0), vec3(0.2126, 0.7152, 0.0722));
  if (uKind == 1 || uKind == 3) v = 1.0 - v;
  outColor = vec4(v);
}`;

  // Chroma key, on an object's picture after its chain and before the frame pass
  // (so a frame stays on the clip's rectangle). Colours are compared in the
  // Rec. 709 CbCr plane, each pixel's chroma taken relative to its brightest
  // channel (so a shaded green screen matches the key as well as a lit one), the
  // distance in units of the key's own chroma: 0 is the key colour, 1 as far as
  // grey. Alpha is 0 up to uSim and ramps to 1 over uSoft. Spill removal takes
  // the key's direction out of what chroma is left, uSpill of it, keeping luma.
  const CKEY = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 outColor;
uniform sampler2D uSrc;
uniform vec3 uKey;
uniform float uSim;
uniform float uSoft;
uniform float uSpill;
vec3 ycc(vec3 c) {
  float y = dot(c, vec3(0.2126, 0.7152, 0.0722));
  return vec3(y, (c.b - y) / 1.8556, (c.r - y) / 1.5748);
}
void main() {
  vec4 c = texture(uSrc, vUv);
  vec3 k = ycc(uKey);
  vec3 p = ycc(c.rgb);
  vec2 kn = k.yz / max(max(max(uKey.r, uKey.g), uKey.b), 0.15);
  float kl = length(kn);
  if (kl < 1e-4) { outColor = c; return; }
  vec2 kd = kn / kl;
  vec2 pn = p.yz / max(max(max(c.r, c.g), c.b), 0.15);
  float dist = length(pn - kn) / kl;
  float a = smoothstep(uSim, uSim + max(uSoft, 0.0005), dist);
  float along = max(dot(p.yz, kd), 0.0);
  vec2 cc = p.yz - kd * along * uSpill;
  float r = p.x + 1.5748 * cc.y;
  float b = p.x + 1.8556 * cc.x;
  float g = (p.x - 0.2126 * r - 0.0722 * b) / 0.7152;
  outColor = vec4(clamp(vec3(r, g, b), 0.0, 1.0), c.a * a);
}`;

  // One texel of a texture at uAt (0..1), for the eyedropper.
  const SAMPLE = `#version 300 es
precision highp float;
out vec4 outColor;
uniform sampler2D uTex;
uniform vec2 uAt;
void main() { outColor = texture(uTex, uAt); }`;

  // The frame pass. The output is the object's picture with uPad pixels added on
  // every side. Inside the clip's own rectangle the picture is kept as it is.
  // Around it, a border uB pixels wide on a grid of uCell pixels (the frame's
  // Pixel size in the object's own pixels, as many as picture pixels it covers at
  // scale 1 facing the default camera at z = 0; anchored at the
  // border's outer corner, so the clip's edge is a grid line): each cell works out
  // a value for its style and quantises it with the dither pattern's threshold at
  // that cell, so the border is crisp pixel art. Behind it all, a drop shadow: the
  // object's outline moved uShadowOff pixels down and right, as black cells in the
  // pattern at uShadow coverage. Premultiplied out.
  //   styles: 0 Solid, 1 Bevel (lit top-left, shadowed bottom-right), 2 Dither edge
  //   (the colour thinning out to nothing across the band), 3 Glow edge (bright at
  //   the clip, falling off), 4 Double (two lines).
  const FRAME_SRC = (plugin) => `#version 300 es
precision highp float;
out vec4 outColor;
uniform sampler2D uSrc;
uniform sampler2D uPat;
uniform vec2 uPatSize;
uniform float uTiles;
uniform vec2 uIn;
uniform float uPad;
uniform float uB;
uniform float uCell;
uniform float uStyle;
uniform vec3 uCol;
uniform float uShadow;
uniform float uShadowOff;
float lit(float f, vec2 t) {
  if (uTiles > 1.5) {
    float i = min(floor(f * uTiles), uTiles - 1.0);
    return step(0.5, texture(uPat, vec2((i + t.x) / uTiles, t.y)).r);
  }
  return step(texture(uPat, t).r, clamp(f, 0.0, 1.0) * 0.999 + 0.0005);
}
// 0 below 0, 1 above 1; between, the pattern decides per cell.
float dith(float f, vec2 t) { return f <= 0.0 ? 0.0 : f >= 1.0 ? 1.0 : lit(f, t); }
// Three tones (dark, the colour, light) with dithered steps between them.
vec3 tone(float v, vec2 t) {
  float x = clamp(v, 0.0, 1.0) * 2.0;
  float b = min(floor(x), 1.0);
  float k = b + dith(x - b, t);
  vec3 dark = uCol * 0.42;
  vec3 light = min(uCol * 1.35 + 0.18, 1.0);
  return k < 0.5 ? dark : k < 1.5 ? uCol : light;
}
${plugin || ''}
void main() {
  // Pixels from the clip's top-left corner (y down).
  vec2 full = uIn + 2.0 * uPad;
  vec2 q = vec2(gl_FragCoord.x - uPad, full.y - gl_FragCoord.y - uPad);
  if (q.x >= 0.0 && q.y >= 0.0 && q.x < uIn.x && q.y < uIn.y) {
    vec4 c = texture(uSrc, vec2(q.x, uIn.y - q.y) / uIn);
    outColor = vec4(c.rgb * c.a, c.a);
    return;
  }
  vec2 cell = floor((q + uB) / uCell);
  vec2 cq = (cell + 0.5) * uCell - uB;
  vec2 t = (mod(cell, uPatSize) + 0.5) / uPatSize;
  vec4 col = vec4(0.0);
  if (uB > 0.0) {
    vec2 o = max(max(-cq, cq - uIn), 0.0);
    float dist = max(o.x, o.y);
    if (dist > 0.0 && dist < uB) {
      float f = dist / uB;   // 0 at the clip's edge, 1 at the border's outer edge
${plugin ? `
      // A frame plugin: its frameStyle() gives a tone (0 dark, 0.5 the colour, 1
      // light) and a coverage for the cell, both quantised by the pattern.
      vec2 side = o.y >= o.x ? vec2(0.0, cq.y < 0.0 ? -1.0 : 1.0) : vec2(cq.x < 0.0 ? -1.0 : 1.0, 0.0);
      vec2 r = frameStyle(f, side, clamp(cq / uIn, 0.0, 1.0));
      col = vec4(tone(r.x, t), 1.0) * dith(r.y, t);` : `
      int s = int(uStyle + 0.5);
      if (s == 0) col = vec4(uCol, 1.0);
      else if (s == 1) {
        // Which side the cell is on: the top and left bands are lit, the bottom and
        // right in shadow; corners split on the diagonal.
        bool topLeft = (o.y >= o.x) ? (cq.y < 0.0) : (cq.x < 0.0);
        float v = topLeft ? 1.0 - 0.45 * f : 0.05 + 0.4 * f;
        col = vec4(tone(v, t), 1.0);
      } else if (s == 2) {
        col = vec4(uCol, 1.0) * dith(1.0 - f, t);
      } else if (s == 3) {
        float a = dith(pow(1.0 - f, 1.4), t);
        col = vec4(min(uCol * (1.0 + 0.8 * (1.0 - f)) + 0.1 * (1.0 - f), 1.0), 1.0) * a;
      } else {
        col = (f < 0.34 || f > 0.66) ? vec4(uCol, 1.0) : vec4(0.0);
      }`}
    }
  }
  if (col.a < 1.0 && uShadow > 0.0) {
    // The outline (clip plus border) moved down-right: is this cell under it?
    vec2 sq = cq - uShadowOff;
    bool under = sq.x >= -uB && sq.y >= -uB && sq.x < uIn.x + uB && sq.y < uIn.y + uB;
    if (under) {
      float a = dith(uShadow, t);
      col = col + vec4(0.0, 0.0, 0.0, a) * (1.0 - col.a);
    }
  }
  outColor = col;
}`;

  // Pixel-art dither. The picture is cut into cells of uCell screen pixels; each
  // cell takes one colour and one pixel of the pattern. A brightness between two
  // steps rounds up where the pattern says so: for a matrix, where the leftover
  // passes that pixel's threshold; for a strip, where the tile picked by the
  // leftover is white.
  const DITHER = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 outColor;
uniform sampler2D uSrc;
uniform sampler2D uPat;
uniform vec2 uRes;
uniform vec2 uPatSize;
uniform float uTiles;
uniform float uCell;
uniform float uLevels;
uniform float uColour;
uniform float uBias;
uniform float uAmount;
uniform float uMotif;

float lit(float f, vec2 t) {
  if (uTiles > 1.5) {
    float i = min(floor(f * uTiles), uTiles - 1.0);
    return step(0.5, texture(uPat, vec2((i + t.x) / uTiles, t.y)).r);
  }
  return step(texture(uPat, t).r, f);
}

vec3 quantise(vec3 v, vec2 t) {
  float n = uLevels - 1.0;
  vec3 x = clamp(v + uBias, 0.0, 1.0) * n;
  vec3 base = min(floor(x), n - 1.0);
  vec3 f = x - base;
  return (base + vec3(lit(f.r, t), lit(f.g, t), lit(f.b, t))) / n;
}

void main() {
  // Count cells from the top left, so a pattern sits the way it was drawn.
  vec2 px = vec2(gl_FragCoord.x, uRes.y - gl_FragCoord.y);
  vec2 cell = floor(px / uCell);
  // Motif: at 1 every repeat of the tile takes one brightness (averaged over the
  // tile), so the whole sprite is drawn as a unit, thinner or bolder with the
  // picture. At 0 each cell takes its own, the classic dither.
  vec2 tileMid = (floor(cell / uPatSize) + 0.5) * uPatSize;
  vec2 at = mix(cell + 0.5, tileMid, uMotif);
  vec2 spread = 0.3 * uPatSize * uMotif;
  vec3 c = vec3(0.0);
  vec4 here = texture(uSrc, vUv);
  for (int i = 0; i < 5; i++) {
    vec2 o = i == 0 ? vec2(0.0) : vec2(i == 1 ? -1.0 : i == 2 ? 1.0 : 0.0, i == 3 ? -1.0 : i == 4 ? 1.0 : 0.0) * spread;
    vec2 uv = (at + o) * uCell / uRes;
    uv.y = 1.0 - uv.y;
    c += texture(uSrc, clamp(uv, 0.0, 1.0)).rgb;
  }
  c *= 0.2;
  vec2 t = (mod(cell, uPatSize) + 0.5) / uPatSize;
  float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
  vec3 d = mix(vec3(quantise(vec3(l), t).r), quantise(c, t), uColour);
  outColor = vec4(mix(here.rgb, d, uAmount), here.a);
}`;

  // Crossfade on a channel: the incoming picture by uT over the outgoing one. Alpha
  // is mixed too, so fading in from an empty channel (or out to one) shows what
  // lies beneath instead of black.
  const FADE = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 outColor;
uniform sampler2D uNew;
uniform sampler2D uOld;
uniform float uT;
uniform float uHasNew;
void main() {
  vec4 n = texture(uNew, vUv);
  vec4 o = texture(uOld, vUv);
  float wn = n.a * uHasNew * uT;
  float wo = o.a * (1.0 - uT);
  float a = wn + wo;
  vec3 c = a > 0.0 ? (n.rgb * wn + o.rgb * wo) / a : vec3(0.0);
  outColor = vec4(c, a);
}`;

  // A plain copy, alpha and all (holding a channel's last picture for a fade).
  const KEEP = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 outColor;
uniform sampler2D uTex;
void main() { outColor = texture(uTex, vUv); }`;

  // A flattened group's picture (premultiplied) to straight colour, as an
  // object's chain gets it, for the group's own chain.
  const UNPREMUL = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 outColor;
uniform sampler2D uTex;
void main() {
  vec4 c = texture(uTex, vUv);
  outColor = c.a > 0.0 ? vec4(c.rgb / c.a, c.a) : vec4(0.0);
}`;

  const COPY = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 outColor;
uniform sampler2D uTex;
// Whatever the mix's own chain cut out (Luma key, Transform's clear edges) is black.
void main() {
  vec4 c = texture(uTex, vUv);
  outColor = vec4(c.rgb * c.a, 1.0);
}`;

  // ---- chain effects -------------------------------------------------------
  //
  // Each is a fragment shader reading the picture so far (uSrc) and a set(f, p)
  // that hands it the instance's settings: f(name, ...values) sets a float
  // uniform, p holds the sliders by their ids in src/effects.js, aspect is the
  // picture's width over height. Every shader
  // keeps the picture's alpha, so a cut-out clip stays cut out further down its chain.
  const fxShader = (decl, body) => `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 outColor;
uniform sampler2D uSrc;
uniform vec2 uRes;
uniform float uTime;
uniform float uAspect;
${HUE}
float luma(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
// Noise that depends only on where and when, so the same moment looks the same twice.
float hash(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
// Fold a coordinate back into 0..1 as a mirror would, so nothing smears off the edge.
vec2 fold(vec2 uv) { return 1.0 - abs(1.0 - mod(uv, 2.0)); }
${decl}
void main() {
${body}
}`;
  const RAD = Math.PI / 180;
  // Strobe's synced divisions in beats: 1/16, 1/8, 1/4 note, half a bar, 1, 2 and 4 bars.
  // The labels are in effects.js, in the same order.
  const DIVS = [0.25, 0.5, 1, 2, 4, 8, 16];
  const divIndex = (v) => Math.max(0, Math.min(DIVS.length - 1, Math.round(v)));

  // Wave, Mirror and Tile are plugins now (plugins/builtin), drawn by the plugin path below.
  const EFFECTS = {
    // Inverse mapping: for each screen pixel, where in the source it comes from.
    transform: {
      frag: fxShader(`uniform vec2 uPos; uniform float uScale; uniform float uRot; uniform vec2 uFlip; uniform float uCrop; uniform float uTile;`, `
  vec2 p = vUv - 0.5 - uPos;
  p.x *= uAspect;
  float c = cos(uRot), s = sin(uRot);
  p = vec2(c * p.x + s * p.y, -s * p.x + c * p.y) / uScale;
  p.x /= uAspect;
  vec2 q = p * uFlip + 0.5;
  // Crop: the inset part of the source is the picture; the edge mode says what lies outside it.
  float span = 1.0 - 2.0 * uCrop;
  vec2 r = (q - uCrop) / span;
  float inside = step(0.0, r.x) * step(r.x, 1.0) * step(0.0, r.y) * step(r.y, 1.0);
  if (uTile > 0.6667) r = fract(r);
  else r = clamp(r, 0.0, 1.0);
  vec4 col = texture(uSrc, uCrop + r * span);
  outColor = uTile < 0.3333 ? col * inside : col;`),
      set(f, p) {
        f('uPos', p.x, p.y);
        f('uScale', p.scale);
        f('uRot', p.rotate * RAD);
        f('uFlip', p.flipx >= 0.5 ? -1 : 1, p.flipy >= 0.5 ? -1 : 1);
        f('uCrop', p.crop);
        f('uTile', p.tile);
      },
    },
    kaleido: {
      frag: fxShader(`uniform float uSeg; uniform float uRot; uniform vec2 uCentre; uniform float uZoom;`, `
  vec2 p = vUv - 0.5 - uCentre;
  p.x *= uAspect;
  float r = length(p) / uZoom;
  float seg = 6.2831853 / uSeg;
  float a = mod(atan(p.y, p.x) - uRot, seg);
  a = abs(a - seg * 0.5); // every other slice mirrored, so the seams match
  vec2 q = vec2(cos(a), sin(a)) * r;
  q.x /= uAspect;
  outColor = texture(uSrc, fold(q + 0.5 + uCentre));`),
      set(f, p) {
        f('uSeg', Math.round(p.segments));
        f('uRot', p.rotate * RAD);
        f('uCentre', p.cx, p.cy);
        f('uZoom', p.zoom);
      },
    },
    split: {
      frag: fxShader(`uniform vec2 uDir; uniform float uRadial;`, `
  vec2 o = mix(uDir, (vUv - 0.5) * 2.0 * length(uDir), uRadial);
  vec4 g = texture(uSrc, vUv);
  outColor = vec4(texture(uSrc, fold(vUv + o)).r, g.g, texture(uSrc, fold(vUv - o)).b, g.a);`),
      set(f, p, aspect) {
        // Equal in screen pixels whichever way it points.
        f('uDir', p.amount * Math.cos(p.angle * RAD), p.amount * Math.sin(p.angle * RAD) * aspect);
        f('uRadial', p.radial);
      },
    },
    // Glow and Blur sample a disc of taps on a golden-angle spiral: one pass, no
    // banding, cheap enough at these radii.
    glow: {
      frag: fxShader(`uniform float uTh; uniform float uAmount; uniform float uRadius;`, `
  vec4 c = texture(uSrc, vUv);
  vec3 sum = vec3(0.0);
  for (int i = 0; i < 24; i++) {
    float fi = float(i);
    float r = sqrt((fi + 0.5) / 24.0) * uRadius;
    float a = fi * 2.3999632;
    vec3 s = texture(uSrc, clamp(vUv + vec2(cos(a), sin(a)) * r / uRes, 0.0, 1.0)).rgb;
    sum += s * max(luma(s) - uTh, 0.0) / max(1.0 - uTh, 0.05);
  }
  outColor = vec4(c.rgb + sum / 24.0 * uAmount, c.a);`),
      set(f, p) {
        f('uTh', p.threshold);
        f('uAmount', p.amount);
        f('uRadius', p.radius);
      },
    },
    blur: {
      frag: fxShader(`uniform float uRadius;`, `
  vec4 sum = texture(uSrc, vUv);
  for (int i = 0; i < 32; i++) {
    float fi = float(i);
    float r = sqrt((fi + 0.5) / 32.0) * uRadius;
    float a = fi * 2.3999632;
    sum += texture(uSrc, clamp(vUv + vec2(cos(a), sin(a)) * r / uRes, 0.0, 1.0));
  }
  outColor = sum / 33.0;`),
      set(f, p) { f('uRadius', p.radius); },
    },
    edge: {
      frag: fxShader(`uniform float uAmount; uniform float uTh; uniform float uMix;`, `
  vec2 px = 1.0 / uRes;
  float k[9];
  for (int y = 0; y < 3; y++) for (int x = 0; x < 3; x++)
    k[y * 3 + x] = luma(texture(uSrc, vUv + vec2(float(x - 1), float(y - 1)) * px).rgb);
  float gx = (k[2] + 2.0 * k[5] + k[8]) - (k[0] + 2.0 * k[3] + k[6]);
  float gy = (k[6] + 2.0 * k[7] + k[8]) - (k[0] + 2.0 * k[1] + k[2]);
  float e = max(length(vec2(gx, gy)) - uTh, 0.0) * uAmount;
  vec4 c = texture(uSrc, vUv);
  // Lines take the picture's own colour, pushed bright, as on a neon sign.
  vec3 tint = normalize(c.rgb + 0.08) * 1.7;
  outColor = vec4(c.rgb * uMix + e * tint, c.a);`),
      set(f, p) {
        f('uAmount', p.amount);
        f('uTh', p.threshold);
        f('uMix', p.mix);
      },
    },
    strobe: {
      frag: fxShader(`uniform float uRate; uniform float uDuty; uniform float uColour; uniform float uAmount;`, `
  vec4 c = texture(uSrc, vUv);
  float flash = step(fract(uTime * uRate), uDuty);
  outColor = vec4(mix(c.rgb, vec3(uColour), uAmount * flash), c.a);`),
      // Sync on: the flashes lock to the beat clock, one every division (see DIVS).
      set(f, p, aspect, beat) {
        if (p.sync >= 0.5 && beat != null) {
          f('uTime', beat);
          f('uRate', 1 / DIVS[divIndex(p.div)]);
        } else {
          f('uRate', p.rate);
        }
        f('uDuty', p.duty);
        f('uColour', p.colour);
        f('uAmount', p.amount);
      },
    },
    vhs: {
      frag: fxShader(`uniform float uScan; uniform float uJitter; uniform float uBleed; uniform float uNoise; uniform float uRoll;`, `
  vec2 uv = vUv;
  uv.y = fract(uv.y + uTime * uRoll);
  float frame = floor(uTime * 30.0);
  float line = floor(uv.y * uRes.y / 2.0);
  // Each pair of lines wobbles sideways on its own, plus a slow bend down the picture.
  float j = (hash(vec2(line, frame)) - 0.5) * 2.0 + 0.4 * sin(uv.y * 30.0 + uTime * 2.7);
  uv.x += j * uJitter;
  vec4 g = texture(uSrc, fold(uv));
  vec3 c = vec3(texture(uSrc, fold(uv + vec2(uBleed, 0.0))).r, g.g, texture(uSrc, fold(uv - vec2(uBleed * 1.5, 0.0))).b);
  c *= 1.0 - uScan * step(mod(gl_FragCoord.y, 3.0), 1.0);
  c += (hash(gl_FragCoord.xy + frame * 17.0) - 0.5) * uNoise * 0.6;
  outColor = vec4(c, g.a);`),
      set(f, p) {
        f('uScan', p.scan);
        f('uJitter', p.jitter);
        f('uBleed', p.bleed);
        f('uNoise', p.noise);
        f('uRoll', p.roll);
      },
    },
    key: {
      frag: fxShader(`uniform float uTh; uniform float uSoft; uniform float uInvert;`, `
  vec4 c = texture(uSrc, vUv);
  float k = smoothstep(uTh - uSoft, uTh + uSoft + 0.0001, luma(c.rgb));
  if (uInvert > 0.5) k = 1.0 - k;
  outColor = vec4(c.rgb, c.a * k);`),
      set(f, p) {
        f('uTh', p.threshold);
        f('uSoft', p.soft);
        f('uInvert', p.invert);
      },
    },
    colour: {
      frag: fxShader(`uniform float uInvert; uniform float uLevels; uniform float uTh; uniform float uHue;`, `
  vec4 c = texture(uSrc, vUv);
  vec3 x = hueShift(c.rgb, uHue);
  if (uLevels < 31.5) x = floor(clamp(x, 0.0, 1.0) * (uLevels - 1.0) + 0.5) / (uLevels - 1.0);
  x = mix(x, vec3(step(0.5, luma(x))), uTh);
  x = mix(x, 1.0 - x, uInvert);
  outColor = vec4(x, c.a);`),
      set(f, p) {
        f('uInvert', p.invert);
        f('uLevels', Math.round(p.posterize));
        f('uTh', p.threshold);
        f('uHue', p.hue / 360);
      },
    },
  };

  // ---- plugins (src/plugins.js, docs/PLUGINS.md) ------------------------------
  //
  // A plugin is GLSL only: the page wraps the author's code in one of these
  // templates. Every template declares the standard uniforms and one float
  // uniform p_<id> per param, then '#line 1' so a compile error names the line of
  // the author's own code.
  const PLUG_ENV = `uniform vec2 uResolution;
uniform float uAspect;
uniform float uTime;
uniform float uBeat;
uniform float uBar;
uniform float uBpm;
uniform float uBass;
uniform float uMid;
uniform float uHigh;
`;
  function plugDecls(def) {
    return PLUG_ENV + (def.params || []).map((p) => 'uniform float p_' + p.id + ';\n').join('')
      + (def.colors || []).map((c) => 'uniform vec3 p_' + c.id + ';\n').join('');
  }
  const PLUG_FX_HEAD = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 outColor;
uniform sampler2D uSrc;
uniform sampler2D uInput;
uniform sampler2D uPrev;
uniform sampler2D uPattern;
uniform vec2 uPatternSize;
uniform float uPatternTiles;
uniform float uClipTime;
`;
  const PLUG_HELPERS = `${HUE}
float luma(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
float hash(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
vec2 fold(vec2 uv) { return 1.0 - abs(1.0 - mod(uv, 2.0)); }
// 1 where brightness v lights at this cell of the pattern (cell: whole pixels), else 0.
float patternLit(float v, vec2 cell) {
  vec2 t = (mod(floor(cell), uPatternSize) + 0.5) / uPatternSize;
  if (uPatternTiles > 1.5) {
    float i = min(floor(clamp(v, 0.0, 1.0) * uPatternTiles), uPatternTiles - 1.0);
    return step(0.5, texture(uPattern, vec2((i + t.x) / uPatternTiles, t.y)).r);
  }
  return step(texture(uPattern, t).r, v);
}
`;
  // The full fragment source of pass i of a plugin (def: { kind, params, glsl: [..] }).
  function pluginSource(def, i) {
    const user = '#line 1\n' + def.glsl[i] + '\n';
    if (def.kind === 'blend') return blendSource(plugDecls(def) + user);
    if (def.kind === 'frame') return FRAME_SRC(plugDecls(def) + user);
    const call = def.kind === 'generator' ? 'generate(vUv)' : 'effect(vUv)';
    return PLUG_FX_HEAD + plugDecls(def) + PLUG_HELPERS + user + 'void main() { outColor = ' + call + '; }\n';
  }
  MV.pluginSource = pluginSource;

  function compile(gl, type, src) {
    const sh = gl.createShader(type);
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(sh);
      gl.deleteShader(sh);
      const err = new Error('Shader compile failed: ' + log);
      err.log = log;
      throw err;
    }
    return sh;
  }

  function program(gl, fragSrc, vertSrc) {
    const prog = gl.createProgram();
    gl.attachShader(prog, compile(gl, gl.VERTEX_SHADER, vertSrc || VERT));
    gl.attachShader(prog, compile(gl, gl.FRAGMENT_SHADER, fragSrc));
    gl.bindAttribLocation(prog, 0, 'aPos');
    gl.bindAttribLocation(prog, 1, 'aNrm'); // shapes' meshes (MESH_VERT)
    gl.bindAttribLocation(prog, 2, 'aUv');
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      throw new Error('Shader link failed: ' + gl.getProgramInfoLog(prog));
    }
    const uniforms = {};
    const n = gl.getProgramParameter(prog, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < n; i++) {
      const name = gl.getActiveUniform(prog, i).name.replace(/\[0\]$/, '');
      uniforms[name] = gl.getUniformLocation(prog, name);
    }
    return { prog, uniforms };
  }

  MV.createFx = function (canvas) {
    const gl = canvas.getContext('webgl2', { alpha: false, antialias: false, preserveDrawingBuffer: false });
    if (!gl) throw new Error('This browser has no WebGL2.');
    const S = MV.space;

    // The picture's size: the output format (format.js), changed by resize().
    let W = canvas.width;
    let H = canvas.height;
    // Picture pixels per pixel of the default 720 format's short side: pixel
    // sizes (Dither, frames) and pixel-sized effects scale by it, so a format
    // at another resolution looks the same, only sharper.
    let PX = Math.min(W, H) / 720;
    S.setPicture(W, H);
    // The default camera, which 2D layers are always drawn through.
    const FLAT_CAM = { x: 0, y: 0, z: S.DIST, yaw: 0, pitch: 0, roll: 0, fov: S.FOV };
    let flatCam = S.camera(FLAT_CAM, W / H);
    // Float buffers keep slow decays smooth; 8-bit ones leave faint trails that never fade.
    const float = !!gl.getExtension('EXT_color_buffer_float');

    const quad = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, quad);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    const adjust = program(gl, ADJUST);
    const feedback = program(gl, FEEDBACK);
    const back = program(gl, BACK);
    const copy = program(gl, COPY);
    const dither = program(gl, DITHER);
    const fade = program(gl, FADE);
    const keepProg = program(gl, KEEP);
    const unpremul = program(gl, UNPREMUL);
    const frameProg = program(gl, FRAME_SRC(null));
    const quadProg = program(gl, QUAD, VERT3D);
    const quadBlend = program(gl, QUADBLEND, VERT3D);
    const matteProg = program(gl, MATTE, VERT3D);
    const ckeyProg = program(gl, CKEY);
    const sampleProg = program(gl, SAMPLE);
    // The other effects' shaders are compiled the first time one is used.
    const progs = {};
    function effectProgram(type) {
      return progs[type] || (progs[type] = program(gl, EFFECTS[type].frag));
    }

    // Plugins by id: { def, progs: [one program per pass] } (see plugin() below).
    // env: what the standard uniforms say this frame (set in frame()).
    const plugs = new Map();
    const env = { time: 0, beat: 0, bar: 0, bpm: 120, bass: 0, mid: 0, high: 0 };
    let blackTex = null;
    function dropProgram(pr) {
      if (!pr) return;
      for (const sh of gl.getAttachedShaders(pr.prog) || []) gl.deleteShader(sh);
      gl.deleteProgram(pr.prog);
    }
    // A param's value as its uniform takes it: switches 0 or 1, choices and
    // whole-number sliders rounded.
    function plugValue(spec, v) {
      if (typeof v !== 'number' || !isFinite(v)) v = spec.def;
      if (spec.type === 'switch') return v >= 0.5 ? 1 : 0;
      if (spec.type === 'choice' || spec.integer) return Math.round(v);
      return v;
    }
    function plugUniforms(pl, pr, w, h, p, clipTime) {
      const u = pr.uniforms;
      const f = (name, a) => { if (u[name]) gl.uniform1f(u[name], a); };
      if (u.uResolution) gl.uniform2f(u.uResolution, w / PX, h / PX);
      f('uAspect', w / h);
      f('uTime', env.time);
      f('uBeat', env.beat);
      f('uBar', env.bar);
      f('uBpm', env.bpm);
      f('uBass', env.bass);
      f('uMid', env.mid);
      f('uHigh', env.high);
      f('uClipTime', clipTime || 0);
      for (const s of pl.def.params) f('p_' + s.id, plugValue(s, p ? p[s.id] : s.def));
      // A colour param: its hue, saturation and brightness sliders as one RGB vec3.
      for (const c of pl.def.colors || []) {
        const loc = u['p_' + c.id];
        if (!loc) continue;
        const part = (k) => { const s = pl.def.params.find((x) => x.id === c.id + '_' + k); return plugValue(s, p ? p[s.id] : s.def); };
        const rgb = MV.plugins.hsv2rgb(part('h'), Math.max(0, Math.min(1, part('s'))), Math.max(0, Math.min(1, part('v'))));
        gl.uniform3f(loc, rgb[0], rgb[1], rgb[2]);
      }
    }
    // A generator's dither pattern by name (dither.js): sent to its buffers when it
    // changes (or after they were let go).
    function plugPattern(key, name) {
      const pat = (MV.dither && (MV.dither.get(name) || MV.dither.get(MV.dither.fallback))) || null;
      if (!pat) return;
      const k = keep(key);
      if (k.pat && k.patOf === pat) return;
      setPat(key, pat);
      k.patOf = pat;
    }
    function setPat(key, pat) {
      const k = keep(key);
      const p = k.pat || (k.pat = makePattern());
      k.patOf = null;
      gl.bindTexture(gl.TEXTURE_2D, p.tex);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, pat.w * pat.tiles, pat.h, 0, gl.RED, gl.UNSIGNED_BYTE, pat.data);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
      p.w = pat.w;
      p.h = pat.h;
      p.tiles = pat.tiles;
    }
    // Run an effect or generator plugin: its passes in turn, each reading the
    // last (uSrc), the input (uInput) and, with feedback, its own output from the
    // previous step (uPrev). Writes into dst (or, with feedback, its buffer pair)
    // and returns the texture it ended with. hold: no feedback step is due.
    function plugRun(pl, key, src, size, dst, p, hold, clipTime) {
      const k = keep(key);
      const fb = !!pl.def.feedback;
      if (fb) {
        pairFor(k, size);
        if (hold) return k.pair.front.tex;
      }
      const n = pl.progs.length;
      if (n > 1 && (!k.tmp || k.tmp[0].w !== size.w || k.tmp[0].h !== size.h)) {
        if (k.tmp) k.tmp.forEach(dropTarget);
        k.tmp = [makeTarget(false, gl.CLAMP_TO_EDGE, size.w, size.h), makeTarget(false, gl.CLAMP_TO_EDGE, size.w, size.h)];
      }
      if (!blackTex) blackTex = sourceTexture();
      const pat = k.pat || (k.pat = makePattern()); // made before the units are bound: making one binds it
      let cur = src || blackTex;
      for (let i = 0; i < n; i++) {
        const last = i === n - 1;
        const out = last ? (fb ? k.pair.back : dst) : k.tmp[i % 2];
        const pr = pl.progs[i];
        const u = pr.uniforms;
        gl.useProgram(pr.prog);
        bind(0, cur);
        bind(1, src || blackTex);
        bind(2, fb ? k.pair.front.tex : blackTex);
        bind(3, pat.tex);
        if (u.uSrc) gl.uniform1i(u.uSrc, 0);
        if (u.uInput) gl.uniform1i(u.uInput, 1);
        if (u.uPrev) gl.uniform1i(u.uPrev, 2);
        if (u.uPattern) gl.uniform1i(u.uPattern, 3);
        if (u.uPatternSize) gl.uniform2f(u.uPatternSize, pat.w, pat.h);
        if (u.uPatternTiles) gl.uniform1f(u.uPatternTiles, pat.tiles);
        plugUniforms(pl, pr, out.w, out.h, p, clipTime);
        pass(out);
        if (last && fb) {
          const t = k.pair.front;
          k.pair.front = k.pair.back;
          k.pair.back = t;
          cur = k.pair.front.tex;
        } else cur = out.tex;
      }
      return cur;
    }

    function makeTarget(useFloat, wrap, w, h) {
      w = w || W;
      h = h || H;
      const tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      if (useFloat) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, w, h, 0, gl.RGBA, gl.HALF_FLOAT, null);
      else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrap);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, wrap);
      const fbo = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
        throw new Error('Could not create a render buffer.');
      }
      gl.clearColor(0, 0, 0, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
      return { tex, fbo, w, h, f: useFloat }; // f: 8 bytes a pixel (half float), else 4
    }

    function dropTarget(t) {
      if (!t) return;
      gl.deleteTexture(t.tex);
      gl.deleteFramebuffer(t.fbo);
    }

    // One feedback instance: two buffers that swap roles every pass.
    function makePair(w, h) {
      return { front: makeTarget(float, gl.MIRRORED_REPEAT, w, h), back: makeTarget(float, gl.MIRRORED_REPEAT, w, h), w, h };
    }
    function dropPair(pair) {
      if (!pair) return;
      dropTarget(pair.front);
      dropTarget(pair.back);
    }

    function clearPair(pair) {
      if (!pair) return;
      gl.clearColor(0, 0, 0, 1);
      for (const t of [pair.front, pair.back]) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, t.fbo);
        gl.clear(gl.COLOR_BUFFER_BIT);
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    }

    // A chain's two scratch buffers, made the first time the chain runs an effect.
    function scratch() { return { a: null, b: null }; }
    function dropScratch(sc) { dropTarget(sc.a); dropTarget(sc.b); sc.a = sc.b = null; }

    function sourceTexture() {
      const tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 255]));
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      return tex;
    }

    // The objects' GPU side, by object id ('o3'), made when first needed.
    //   size      its buffers' size, from its clip's aspect (MV.space.bufferSize)
    //   adj       the clip after colour adjust; pic what goes into the chain (adj,
    //             or mixd while crossfading); out what the chain made
    //   framed    the frame pass's output (only while a frame or shadow is on)
    //   tex       what its quad shows: framed, or out (then not premultiplied)
    const objs = new Map();
    function obj(id) {
      let o = objs.get(id);
      if (!o) {
        o = {
          id, video: null, hasFrame: false, scale: [1, 1], srcTex: sourceTexture(), size: null, adj: null,
          scratch: scratch(), out: null, live: false, pic: null,
          fading: false, fadeVideo: null, fadeHasFrame: false, fadeScale: [1, 1], fadeTex: null, prev: null, mixd: null,
          framed: null, tex: null, premul: false, pad: 0, border: 0, ext: null, keyed: null, unkeyed: null,
        };
        objs.set(id, o);
      }
      return o;
    }

    // Size an object's buffers for a picture of this aspect (again when it changes).
    function sizeObj(o, aspect) {
      const sz = S.bufferSize(aspect);
      if (o.size && o.size.w === sz.w && o.size.h === sz.h) return;
      o.size = sz;
      ppFree(o);
      dropTarget(o.adj);
      o.adj = makeTarget(false, gl.CLAMP_TO_EDGE, sz.w, sz.h);
      dropScratch(o.scratch);
      dropTarget(o.keyed);
      o.keyed = null;
      if (o.prev) {
        dropTarget(o.prev);
        dropTarget(o.mixd);
        o.prev = makeTarget(false, gl.CLAMP_TO_EDGE, sz.w, sz.h);
        o.mixd = makeTarget(false, gl.CLAMP_TO_EDGE, sz.w, sz.h);
        o.fading = false;
      }
    }

    function dropObj(id) {
      const o = objs.get(id);
      if (!o) return;
      ppFree(o);
      gl.deleteTexture(o.srcTex);
      if (o.fadeTex) gl.deleteTexture(o.fadeTex);
      for (const t of [o.adj, o.prev, o.mixd, o.framed, o.keyed, o.genT]) dropTarget(t);
      o.genT = null;
      forgetKey(id + ':gen');
      dropScratch(o.scratch);
      objs.delete(id);
    }


    // ---- the ping-pong frame cache (see the top of the file) ----------------
    const PP_BUDGET = 150 * 1024 * 1024; // bytes, across every object
    const PP_FPS = 30;      // slots a second of the region (stride 1)
    const PP_MAX = 300;     // slots an object may have
    const PP_MIN_W = 256;   // narrower than this, try every other frame, then give up
    const PP_IDLE = 20000;  // ms unasked-for before a cache is freed
    const PP_TOL = 4;       // a slot this many slots away still stands in for a missing one
    const NEUTRAL = { bright: 1, contrast: 1, sat: 1, hue: 0 };
    const NOFRAME = { on: false, shadow: 0 };
    const ONE = [1, 1];
    let ppBytes = 0;
    let ppAsked = new Set(); // the objects that asked for a cache last frame

    function ppFree(o) {
      const c = o.pp;
      if (!c) return;
      for (const f of c.slots) if (f) dropTarget(f);
      ppBytes -= c.bytes;
      o.pp = null;
    }

    // How a region a..b gets cached in `share` bytes at the object's buffer size:
    // { stride, n, w, h }, or null (too long: seek instead).
    function ppPlan(o, a, b, share) {
      // No bigger than the object's buffer, nor than the video itself.
      const vw = o.video && o.video.videoWidth;
      const W0 = vw && vw < o.size.w ? vw : o.size.w;
      const H0 = Math.max(2, Math.round((W0 * o.size.h) / o.size.w));
      for (const stride of [1, 2]) {
        const n = Math.floor((Math.max(0, b - a) * PP_FPS) / stride) + 1;
        if (n > PP_MAX) continue;
        const k = Math.min(1, Math.sqrt(share / (n * W0 * H0 * 4)));
        const w = Math.max(2, Math.round(W0 * k));
        const h = Math.max(2, Math.round(H0 * k));
        if (w >= Math.min(PP_MIN_W, W0)) return { stride, n, w, h };
      }
      return null;
    }

    // The object's cache for this frame's request (s.pp), made or remade as needed.
    function ppCache(o, req, share, now) {
      let c = o.pp;
      if (c && (c.key !== req.key || c.share > share * 1.01)) { ppFree(o); c = null; }
      if (!c) {
        if (!o.size) return null;
        const plan = ppPlan(o, req.a, req.b, share);
        c = o.pp = { key: req.key, a: req.a, b: req.b, share, plan, slots: plan ? new Array(plan.n).fill(null) : [],
          filled: 0, bytes: 0, used: now, last: null };
      }
      c.used = now;
      return c;
    }

    // The slot nearest time t that holds a frame (within PP_TOL slots, or any
    // distance when wide), or null.
    function ppNearest(c, t, wide) {
      if (!c || !c.plan || !c.filled) return null;
      const k0 = Math.round(((t - c.a) * PP_FPS) / c.plan.stride);
      const n = c.plan.n;
      const tol = wide ? n : PP_TOL;
      for (let d = 0; d <= tol; d++) {
        const lo = P_clamp(k0 - d, 0, n - 1);
        const hi = P_clamp(k0 + d, 0, n - 1);
        if (c.slots[lo]) return c.slots[lo];
        if (c.slots[hi]) return c.slots[hi];
      }
      return null;
    }
    function P_clamp(v, a, b) { return v < a ? a : v > b ? b : v; }

    // Room for `bytes` more: free other objects' caches, those not asked for this
    // frame first, then the least recently used.
    function ppRoom(keep, bytes, asked) {
      while (ppBytes + bytes > PP_BUDGET) {
        let worst = null;
        for (const o of objs.values()) {
          if (o === keep || !o.pp) continue;
          const score = (asked.has(o.id) ? 1e15 : 0) + o.pp.used;
          if (!worst || score < worst.score) worst = { o, score };
        }
        if (!worst) return false;
        ppFree(worst.o);
      }
      return true;
    }

    function watchFrames(v) {
      if (!v || v._rvfc || !v.requestVideoFrameCallback) return;
      v._rvfc = true;
      const cb = (when, meta) => {
        v._mt = meta.mediaTime;
        v._mtWall = performance.now();
        ppOnFrame(v, meta.mediaTime);
        v.requestVideoFrameCallback(cb);
      };
      v.requestVideoFrameCallback(cb);
    }

    // A new video frame (requestVideoFrameCallback): an object filling its
    // ping-pong cache keeps it at once, so no frame is missed between display frames.
    function ppOnFrame(v, t) {
      for (const o of objs.values()) {
        if (o.video !== v || !o.ppCap || !o.pp || !o.pp.plan || !o.size || v.seeking || v.readyState < 2) continue;
        upload(o.srcTex, v, o.scale, o.size.w / o.size.h);
        o.hasFrame = true;
        ppCapture(o, o.pp, t, ppAsked);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      }
    }

    // Keep the frame just uploaded to o.srcTex (video time t), if its slot is empty.
    function ppCapture(o, c, t, asked) {
      if (!c.plan) return;
      if (t === c.last) return;
      c.last = t;
      if (t < c.a - 0.02 || t > c.b + 0.02) return;
      const k = Math.round(((t - c.a) * PP_FPS) / c.plan.stride);
      if (k < 0 || k >= c.plan.n || c.slots[k]) return;
      const bytes = c.plan.w * c.plan.h * 4;
      if (!ppRoom(o, bytes, asked)) return;
      const tgt = makeTarget(false, gl.CLAMP_TO_EDGE, c.plan.w, c.plan.h);
      adjustPass(tgt, o.srcTex, o.scale, NEUTRAL);
      c.slots[k] = tgt;
      c.filled++;
      c.bytes += bytes;
      ppBytes += bytes;
    }

    let mix = makeTarget(false, gl.CLAMP_TO_EDGE);
    let mixCopy = null;
    // Matte layers (blend modes 28..31) leave their matte here for the Foreground
    // layers above them (mode 27); matteLive: one has been drawn this composite.
    let matte = null;
    let matteLive = false;
    const BL = { FOREGROUND: 27, MATTE0: 28, MATTE1: 31, CHROMA: 32 };
    const mixScratch = scratch();
    const MIX_SIZE = { w: W, h: H };

    // What each effect instance keeps between frames, by its key ('mix:feedback1',
    // 'o2:dither1'): a Feedback its buffer pair (made the first time it is switched
    // on) and whether it was on last frame; a Dither its pattern. An object's frame
    // keeps its pattern under 'o2:frame'.
    const kept = new Map();
    function keep(key) {
      let k = kept.get(key);
      if (!k) kept.set(key, (k = { pair: null, wasOn: false, pat: null }));
      return k;
    }

    function forgetKey(key) {
      const k = kept.get(key);
      if (!k) return;
      dropPair(k.pair);
      if (k.pat) gl.deleteTexture(k.pat.tex);
      if (k.tmp) k.tmp.forEach(dropTarget);
      kept.delete(key);
    }

    function makePattern() {
      const tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, 1, 1, 0, gl.RED, gl.UNSIGNED_BYTE, new Uint8Array([128]));
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
      return { tex, w: 1, h: 1, tiles: 1 };
    }

    let shown = mix.tex;
    // The performance panel (perf.js) while it is open, else null: its go(stage, id)
    // says where the time from now on goes. Set at the start of each frame().
    let pf = null;
    const ran = {};    // for tests: the keys of the effects each chain ran last frame
    let drawnIds = []; // for tests: the objects drawn last frame, back to front
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);

    function pass(target) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, target ? target.fbo : null);
      gl.viewport(0, 0, target ? target.w : W, target ? target.h : H);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }

    function bind(unit, tex) {
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, tex);
    }

    // Copy a video frame into a texture. scale: how much of it to show to fill a
    // buffer of aspect a, cropping whichever side overhangs.
    function upload(tex, v, scale, a) {
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, v);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      const r = v.videoWidth / v.videoHeight;
      scale[0] = r > a ? a / r : 1;
      scale[1] = r > a ? 1 : r / a;
    }

    function adjustPass(target, tex, scale, s) {
      const u = adjust.uniforms;
      gl.useProgram(adjust.prog);
      bind(0, tex);
      gl.uniform1i(u.uTex, 0);
      gl.uniform2f(u.uScale, scale[0], scale[1]);
      gl.uniform1f(u.uBright, s.bright);
      gl.uniform1f(u.uContrast, s.contrast);
      gl.uniform1f(u.uSat, s.sat);
      gl.uniform1f(u.uHue, s.hue);
      pass(target);
    }

    function feedbackPass(pair, srcTex, p) {
      const u = feedback.uniforms;
      gl.useProgram(feedback.prog);
      bind(0, pair.front.tex);
      bind(1, srcTex);
      gl.uniform1i(u.uPrev, 0);
      gl.uniform1i(u.uSrc, 1);
      gl.uniform1f(u.uAspect, pair.w / pair.h);
      gl.uniform1f(u.uZoom, p.zoom);
      gl.uniform1f(u.uRotate, (p.rotate * Math.PI) / 180);
      gl.uniform1f(u.uHue, p.hue);
      gl.uniform1f(u.uDecay, p.decay);
      gl.uniform1f(u.uDisplace, p.displace);
      gl.uniform1f(u.uMix, p.mix);
      gl.uniform1f(u.uEdge, p.edge || 0);
      pass(pair.back);
      const t = pair.front;
      pair.front = pair.back;
      pair.back = t;
    }

    // d: { cell, levels, colour, bias, amount, motif }
    function ditherPass(target, srcTex, pat, d) {
      const u = dither.uniforms;
      gl.useProgram(dither.prog);
      bind(0, srcTex);
      bind(1, pat.tex);
      gl.uniform1i(u.uSrc, 0);
      gl.uniform1i(u.uPat, 1);
      gl.uniform2f(u.uRes, target.w, target.h);
      gl.uniform2f(u.uPatSize, pat.w, pat.h);
      gl.uniform1f(u.uTiles, pat.tiles);
      gl.uniform1f(u.uCell, Math.max(1, Math.round(d.cell * PX)));
      gl.uniform1f(u.uLevels, Math.max(2, Math.round(d.levels)));
      gl.uniform1f(u.uColour, d.colour);
      gl.uniform1f(u.uBias, d.bias);
      gl.uniform1f(u.uAmount, d.amount);
      gl.uniform1f(u.uMotif, d.motif == null ? 1 : d.motif);
      pass(target);
    }

    function effectPass(type, target, srcTex, p, time, beat) {
      const pr = effectProgram(type);
      const u = pr.uniforms;
      gl.useProgram(pr.prog);
      bind(0, srcTex);
      gl.uniform1i(u.uSrc, 0);
      const f = (name, a, b) => {
        const loc = u[name];
        if (!loc) return; // the shader did not need it
        if (b === undefined) gl.uniform1f(loc, a);
        else gl.uniform2f(loc, a, b);
      };
      const aspect = target.w / target.h;
      // In pixels of the default format, so pixel-sized settings look the same at any resolution.
      f('uRes', target.w / PX, target.h / PX);
      f('uTime', time);
      f('uAspect', aspect);
      EFFECTS[type].set(f, p, aspect, beat);
      pass(target);
    }

    // A Feedback pair the right size for a chain's pictures.
    function pairFor(k, size) {
      if (!k.pair || k.pair.w !== size.w || k.pair.h !== size.h) {
        dropPair(k.pair);
        k.pair = makePair(size.w, size.h);
        return true;
      }
      return false;
    }

    // Run one chain over a picture and return the texture it ends with.
    //   chain: [{ key, type, on, p }] in order (see main.js)
    //   hold:  this frame has no feedback pass due: Feedback shows what it has
    //          without stepping, everything else still answers its sliders at once
    //   beat:  the beat clock (for Strobe's sync), or null
    //   size:  { w, h } of the pictures it works on
    function runChain(chain, src, sc, time, hold, log, beat, size) {
      let cur = src;
      for (const e of chain) {
        if (!e.on) continue;
        log.push(e.key);
        const k = keep(e.key);
        if (e.type === 'feedback') {
          pairFor(k, size);
          if (!hold) feedbackPass(k.pair, cur, e.p);
          cur = k.pair.front.tex;
          continue;
        }
        const pl = plugs.get(e.type);
        if (pl && pl.def.kind === 'effect' && pl.def.feedback) {
          cur = plugRun(pl, e.key, cur, size, null, e.p, hold);
          continue;
        }
        // Write into whichever scratch buffer is not being read.
        if (!sc.a) { sc.a = makeTarget(false, gl.CLAMP_TO_EDGE, size.w, size.h); sc.b = makeTarget(false, gl.CLAMP_TO_EDGE, size.w, size.h); }
        const dst = sc.a.tex === cur ? sc.b : sc.a;
        if (pl && pl.def.kind === 'effect') plugRun(pl, e.key, cur, size, dst, e.p, hold);
        else if (e.type === 'dither') ditherPass(dst, cur, k.pat || (k.pat = makePattern()), e.p);
        else if (EFFECTS[e.type]) effectPass(e.type, dst, cur, e.p, time, beat);
        else continue;
        cur = dst.tex;
      }
      return cur;
    }

    // A Feedback that has just been switched on (or whose object has just come
    // back) starts from black, with no stale trails from the last time it was on.
    function wake(chain, live, size) {
      for (const e of chain) {
        const pl = plugs.get(e.type);
        if (e.type !== 'feedback' && !(pl && pl.def.feedback)) continue;
        const k = keep(e.key);
        const on = live && e.on;
        if (on && !k.wasOn && !pairFor(k, size)) clearPair(k.pair);
        k.wasOn = on;
      }
    }

    // Does a chain hold a Feedback that is on (built in, or a feedback plugin): one
    // that keeps a picture from step to step.
    function stepsFeedback(chain) {
      for (const e of chain) {
        if (!e.on) continue;
        if (e.type === 'feedback') return true;
        const pl = plugs.get(e.type);
        if (pl && pl.def.kind === 'effect' && pl.def.feedback) return true;
      }
      return false;
    }
    // ... in a flattened group's chain anywhere in the tree (groups.js).
    function treeFeedback(entries) {
      for (const e of entries || []) {
        if (typeof e === 'string') continue;
        if (stepsFeedback(e.chain || []) || treeFeedback(e.children)) return true;
      }
      return false;
    }

    // Is the composite the same picture at every step of a frame: nothing in it
    // runs on time (see frame(), 'first').
    function timeFree(list, tree, any) {
      if (!any && MV.params.opt('ui.idleDots', false)) return false;
      for (const { s, sh } of list) {
        if ((s.chain || []).some((e) => e.on)) return false;
        if (typeof s.mode === 'string') return false; // a blend plugin
        if (s.frame && s.frame.on && s.frame.plugin && !sh) return false;
        if (sh && sh.geo.grid && sh.wave && sh.wspeed) return false;
      }
      const groups = (entries) => (entries || []).every((e) => typeof e === 'string' ||
        (!(e.chain || []).some((x) => x.on) && typeof e.mode !== 'string' && groups(e.children)));
      return groups(tree);
    }

    // The frame pass for an object (f: its frame settings), or its chain's picture
    // as it is when it has neither frame nor shadow. Sets o.tex, o.premul, o.pad
    // (pixels added on each side) and o.border (the frame's width in pixels).
    // perPx: the object's buffer pixels per picture pixel at scale 1, z = 0 and
    // the default camera. The frame is part of the object: its width, pixel grid and
    // shadow offset are in the object's own pixels, so it grows and shrinks with
    // distance and scale and foreshortens when turned, exactly as the clip inside it;
    // at the default framing its pixels are the mix Dither's size on screen. The
    // framed texture is sampled nearest, so the cells stay crisp.
    function framePass(o, f, patKey, perPx) {
      const shadow = f.shadow > 0.004;
      if (!(f.on || shadow)) {
        o.tex = o.out;
        o.premul = false;
        o.pad = o.border = 0;
        return;
      }
      const cell = Math.max(0.5, Math.max(1, Math.round(f.px)) * PX * Math.min(40, perPx || 1));
      const width = Math.max(1, Math.round(f.width));
      const B = f.on ? width * cell : 0;
      const off = shadow ? Math.max(2, Math.round(width / 2) + 1) * cell : 0;
      const P = Math.ceil(B + off);
      const w = o.size.w + 2 * P;
      const h = o.size.h + 2 * P;
      if (!o.framed || o.framed.w !== w || o.framed.h !== h) {
        dropTarget(o.framed);
        o.framed = makeTarget(false, gl.CLAMP_TO_EDGE, w, h);
        gl.bindTexture(gl.TEXTURE_2D, o.framed.tex);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      }
      const k = keep(patKey);
      const pat = k.pat || (k.pat = makePattern());
      // A frame plugin's style (f.plugin: its id, f.pp: its settings) when it is loaded.
      const fp = f.on && f.plugin ? plugs.get(f.plugin) : null;
      const prog = fp && fp.def.kind === 'frame' ? fp.progs[0] : frameProg;
      const u = prog.uniforms;
      gl.useProgram(prog.prog);
      if (prog !== frameProg) plugUniforms(fp, prog, w, h, f.pp);
      bind(0, o.out);
      bind(1, pat.tex);
      gl.uniform1i(u.uSrc, 0);
      gl.uniform1i(u.uPat, 1);
      gl.uniform2f(u.uPatSize, pat.w, pat.h);
      gl.uniform1f(u.uTiles, pat.tiles);
      gl.uniform2f(u.uIn, o.size.w, o.size.h);
      gl.uniform1f(u.uPad, P);
      gl.uniform1f(u.uB, B);
      gl.uniform1f(u.uCell, cell);
      gl.uniform1f(u.uStyle, Math.round(f.style || 0));
      const c = f.col || [1, 1, 1];
      gl.uniform3f(u.uCol, c[0], c[1], c[2]);
      gl.uniform1f(u.uShadow, shadow ? f.shadow : 0);
      gl.uniform1f(u.uShadowOff, off);
      pass(o.framed);
      o.tex = o.framed.tex;
      o.premul = true;
      o.pad = P;
      o.border = B;
    }

    // Chroma key (blend mode Chroma key, k: { col, sim, soft, spill }): the chain's
    // picture keyed into o.keyed, which then goes on to the frame pass as o.out.
    // o.unkeyed keeps the picture before it, for the eyedropper.
    function keyPass(o, k) {
      if (!o.keyed) o.keyed = makeTarget(false, gl.CLAMP_TO_EDGE, o.size.w, o.size.h);
      const u = ckeyProg.uniforms;
      gl.useProgram(ckeyProg.prog);
      bind(0, o.out);
      gl.uniform1i(u.uSrc, 0);
      const c = k.col || [0, 1, 0];
      gl.uniform3f(u.uKey, c[0], c[1], c[2]);
      gl.uniform1f(u.uSim, k.sim);
      gl.uniform1f(u.uSoft, k.soft);
      gl.uniform1f(u.uSpill, k.spill);
      pass(o.keyed);
      o.unkeyed = o.out;
      o.out = o.keyed.tex;
    }

    // Read one texel of tex at (x, y) in 0..1: [r, g, b] 0..1.
    let sampleT = null;
    function sampleTex(tex, x, y) {
      if (!sampleT) sampleT = makeTarget(false, gl.CLAMP_TO_EDGE, 1, 1);
      gl.useProgram(sampleProg.prog);
      bind(0, tex);
      gl.uniform1i(sampleProg.uniforms.uTex, 0);
      gl.uniform2f(sampleProg.uniforms.uAt, x, y);
      pass(sampleT);
      const px = new Uint8Array(4);
      gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      return [px[0] / 255, px[1] / 255, px[2] / 255];
    }

    // The draw order (docs/SCENE.md, "Layers"): the layer stack, bottom first
    // (order: ids; any not in it go on top), then each run of consecutive 3D
    // layers sorted back to front by the depth of its centres through the camera
    // (ties keep the stack's order). A 2D layer is drawn through the default
    // camera at z = 0 facing it, whatever the camera does, so it looks exactly
    // as a 3D layer there would with the camera untouched. Sets each item's
    // t (what its quad is drawn with), c (its camera) and d (its depth).
    function stack(list, order, cam) {
      const rank = new Map((order || []).map((id, i) => [id, i]));
      const r = (it) => (rank.has(it.s.id) ? rank.get(it.s.id) : 1e6);
      list.forEach((it, i) => { it.i = i; });
      list.sort((a, b) => r(a) - r(b) || a.i - b.i);
      const out = [];
      let run = [];
      let runs = 0; // each run's number (it.run; -1 on a 2D layer), for the shapes' depth buffer
      const flush = () => { if (run.length) runs++; run.sort((a, b) => b.d - a.d); out.push(...run); run = []; };
      for (const it of list) {
        const s = it.s;
        if (s.d3) {
          it.t = s;
          it.c = cam;
          it.d = S.depth(cam, [s.x, s.y, s.z]);
          it.run = runs;
          run.push(it);
          continue;
        }
        flush();
        it.run = -1;
        const f = it.o.flat || (it.o.flat = {});
        f.x = s.x; f.y = s.y; f.z = 0; f.rx = 0; f.ry = 0; f.rz = s.rz;
        f.scale = s.scale; f.alpha = s.alpha; f.mode = s.mode; f.bpp = s.bpp;
        it.t = f;
        it.c = flatCam;
        it.d = S.DIST;
        out.push(it);
      }
      flush();
      for (let i = 0; i < out.length; i++) list[i] = out[i];
    }

    // Draw one object's quad into the mix: normal blend straight in (Foreground and
    // Chroma key too: the key was done before the frame pass), a matte layer into
    // the matte, the other modes through a copy of what is there.
    // dk: drawn in a 3D run that holds a shape (its k-th flat layer): depth tested
    // and written, so shapes and cards cut through each other (see drawMesh).
    function drawQuad(o, s, vp, dst, dk) {
      dst = dst || mix;
      const ax = o.size.w / o.size.h;
      const k = o.base || 1; // a group's card: the picture's own size at z = 0
      const sx = s.scale * (ax + (2 * o.pad) / o.size.h) * k;
      const sy = s.scale * (1 + (2 * o.pad) / o.size.h) * k;
      const mvp = S.mul(vp, S.model(s, sx, sy));
      // A blend plugin is saved by name ('plugin:<id>'); while it is not loaded the layer draws as Normal.
      const bp = typeof s.mode === 'string' && s.mode.startsWith('plugin:') ? plugs.get(s.mode.slice(7)) : null;
      const mode = bp && bp.def.kind === 'blend' ? -1 : s.mode | 0;
      if (mode >= BL.MATTE0 && mode <= BL.MATTE1) {
        // Resolve: a matte layer is not seen; the Foreground layers above it take
        // its alpha (or luma, or their inverse) as their transparency.
        const kind = mode - BL.MATTE0;
        if (!matte) matte = makeTarget(false, gl.CLAMP_TO_EDGE);
        gl.bindFramebuffer(gl.FRAMEBUFFER, matte.fbo);
        const inv = kind === 1 || kind === 3 ? 1 : 0;
        gl.clearColor(inv, inv, inv, inv);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.clearColor(0, 0, 0, 1);
        const u = matteProg.uniforms;
        gl.useProgram(matteProg.prog);
        bind(0, o.tex);
        gl.uniform1i(u.uTex, 0);
        gl.uniform1f(u.uAlpha, s.alpha);
        gl.uniform1f(u.uPremul, o.premul ? 1 : 0);
        gl.uniform1i(u.uKind, kind);
        gl.uniformMatrix4fv(u.uMVP, false, mvp);
        pass(matte);
        matteLive = true;
        return;
      }
      if (mode === 0 || mode === BL.FOREGROUND || mode >= BL.CHROMA) {
        const u = quadProg.uniforms;
        const useMatte = mode === BL.FOREGROUND && matteLive;
        gl.useProgram(quadProg.prog);
        bind(0, o.tex);
        bind(1, useMatte ? matte.tex : o.srcTex); // never the mix being drawn into
        gl.uniform1i(u.uTex, 0);
        gl.uniform1i(u.uMatte, 1);
        gl.uniform2f(u.uRes, W, H);
        gl.uniform1f(u.uUseMatte, useMatte ? 1 : 0);
        gl.uniform1f(u.uAlpha, s.alpha);
        gl.uniform1f(u.uPremul, o.premul ? 1 : 0);
        gl.uniformMatrix4fv(u.uMVP, false, mvp);
        gl.uniform1f(u.uCut, dk ? 1 / 255 : 0);
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
        if (dk) depthBegin(dst, dk);
        pass(dst);
        if (dk) depthEnd();
        gl.disable(gl.BLEND);
        return;
      }
      if (!mixCopy) mixCopy = makeTarget(false, gl.CLAMP_TO_EDGE);
      gl.useProgram(keepProg.prog);
      bind(0, dst.tex);
      gl.uniform1i(keepProg.uniforms.uTex, 0);
      pass(mixCopy);
      const prog = bp ? bp.progs[0] : quadBlend;
      const u = prog.uniforms;
      gl.useProgram(prog.prog);
      if (bp) plugUniforms(bp, prog, W, H, s.bpp);
      bind(0, o.tex);
      bind(1, mixCopy.tex);
      gl.uniform1i(u.uTex, 0);
      gl.uniform1i(u.uDst, 1);
      gl.uniform2f(u.uRes, W, H);
      gl.uniform1f(u.uAlpha, s.alpha);
      gl.uniform1f(u.uPremul, o.premul ? 1 : 0);
      gl.uniform1i(u.uMode, mode);
      gl.uniformMatrix4fv(u.uMVP, false, mvp);
      if (u.uCut) gl.uniform1f(u.uCut, dk ? 1 / 255 : 0);
      if (dk) depthBegin(dst, dk);
      pass(dst);
      if (dk) depthEnd();
    }

    // ---- shapes (mesh.js) -----------------------------------------------------
    // One depth buffer the size of the picture, attached to whatever is being
    // composited into (the mix, a flattened group's picture) while a shape is
    // drawn there; cleared at the start of each 3D run that holds a shape and
    // before each 2D layer with one. Runs without shapes never touch it, so they
    // draw exactly as before.
    let depthRb = null;
    let depthW = 0;
    let depthH = 0;
    function depthOn(t) {
      if (!depthRb || depthW !== W || depthH !== H) {
        if (depthRb) gl.deleteRenderbuffer(depthRb);
        depthRb = gl.createRenderbuffer();
        gl.bindRenderbuffer(gl.RENDERBUFFER, depthRb);
        gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, W, H);
        gl.bindRenderbuffer(gl.RENDERBUFFER, null);
        depthW = W;
        depthH = H;
      }
      if (t.depth !== depthRb) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, t.fbo);
        gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, depthRb);
        t.depth = depthRb;
      }
    }
    function clearDepth(t) {
      depthOn(t);
      gl.bindFramebuffer(gl.FRAMEBUFFER, t.fbo);
      gl.depthMask(true);
      gl.clearDepth(1);
      gl.clear(gl.DEPTH_BUFFER_BIT);
    }
    // A flat card in such a run: tested and written, each one a little nearer than
    // the last at the same depth (polygon offset), so cards at one depth still stack
    // in the run's order instead of fighting.
    function depthBegin(t, k) {
      depthOn(t);
      gl.enable(gl.DEPTH_TEST);
      gl.depthFunc(gl.LEQUAL);
      gl.depthMask(true);
      gl.enable(gl.POLYGON_OFFSET_FILL);
      gl.polygonOffset(0, -2 * k);
    }
    function depthEnd() {
      gl.disable(gl.DEPTH_TEST);
      gl.disable(gl.POLYGON_OFFSET_FILL);
      gl.polygonOffset(0, 0);
    }

    // Meshes on the GPU, by geometry (mesh.js makes each once): a vertex array
    // with its buffer. Ones not drawn for a while go.
    const meshes = new Map();
    function gpuMesh(geo) {
      let m = meshes.get(geo);
      if (!m) {
        const vao = gl.createVertexArray();
        gl.bindVertexArray(vao);
        const buf = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, buf);
        gl.bufferData(gl.ARRAY_BUFFER, geo.data, gl.STATIC_DRAW);
        for (let i = 0; i < 3; i++) {
          gl.enableVertexAttribArray(i);
          gl.vertexAttribPointer(i, 3, gl.FLOAT, false, 36, i * 12);
        }
        gl.bindVertexArray(null);
        gl.bindBuffer(gl.ARRAY_BUFFER, quad);
        m = { vao, buf, count: geo.count, used: 0 };
        meshes.set(geo, m);
      }
      m.used = performance.now();
      return m;
    }
    function pruneMeshes(now) {
      for (const [geo, m] of meshes) {
        if (now - m.used < 15000) continue;
        gl.deleteVertexArray(m.vao);
        gl.deleteBuffer(m.buf);
        meshes.delete(geo);
      }
    }
    // The shapes' programs, compiled the first time a shape is drawn; a blend
    // plugin's when a shape first uses it.
    let meshProgs = null;
    const meshPlugs = new Map();
    function meshProg(kind, bp) {
      if (!meshProgs) {
        meshProgs = { quad: program(gl, meshify(QUAD), MESH_VERT), blend: program(gl, meshify(QUADBLEND), MESH_VERT),
          matte: program(gl, meshify(MATTE), MESH_VERT), depth: program(gl, MESH_DEPTH, MESH_VERT) };
      }
      if (!bp) return meshProgs[kind];
      let pr = meshPlugs.get(bp.def.id);
      if (!pr || pr.def !== bp.def) {
        if (pr) dropProgram(pr.prog);
        // A plugin's code that does not compile on a shape (it used vUv, say) draws it as Normal.
        let prog = null;
        try { prog = program(gl, meshify(pluginSource(bp.def, 0)), MESH_VERT); } catch (e) { prog = null; }
        pr = { def: bp.def, prog };
        meshPlugs.set(bp.def.id, pr);
      }
      return pr.prog;
    }
    // The uniforms every shape program shares: where its corners go, and how it is lit.
    function meshUniforms(pr, o, s, sh, cam, mvp, M) {
      const u = pr.uniforms;
      const ax = o.size.w / o.size.h;
      gl.uniformMatrix4fv(u.uMVP, false, mvp);
      if (u.uModel) gl.uniformMatrix4fv(u.uModel, false, M);
      if (u.uGrid) gl.uniform4f(u.uGrid, sh.geo.grid ? ax : 0, sh.bend || 0, sh.wave || 0, sh.wfreq || 1);
      if (u.uPhase) gl.uniform1f(u.uPhase, (env.time * (sh.wspeed || 0) * Math.PI * 2) % (Math.PI * 2000));
      if (!u.uTex) return;
      gl.uniform2f(u.uCrop, ax >= 1 ? 1 / ax : 1, ax >= 1 ? 1 : ax);
      gl.uniform1i(u.uProj, sh.proj == null ? -1 : sh.proj);
      gl.uniform1f(u.uLit, sh.lit ? 1 : 0);
      gl.uniform3f(u.uLight, sh.light[0], sh.light[1], sh.light[2]);
      gl.uniform3f(u.uEye, cam.pos[0], cam.pos[1], cam.pos[2]);
      gl.uniform1f(u.uAmb, sh.amb);
      gl.uniform1f(u.uShine, sh.shine);
      gl.uniform1f(u.uWire, sh.wire ? 1 : 0);
      gl.uniform1f(u.uWireW, Math.max(0.5, sh.wirew * PX));
    }
    // Draw one shaped object into dst with its blend and opacity. Its own surfaces
    // hide each other through the depth buffer: a depth-only pass first, then the
    // colour pass where it is nearest (each pixel once, so opacity and every blend
    // act on the whole object as on a card). The wireframe skips the first pass
    // (the far edges show through). A matte layer has no depth: the nearest-facing
    // coverage is taken (blending MAX, MIN when inverted), back faces culled.
    function drawMesh(o, s, sh, cam, dst) {
      dst = dst || mix;
      const g = gpuMesh(sh.geo);
      const M = S.model(s, s.scale, s.scale);
      M[8] *= s.scale; M[9] *= s.scale; M[10] *= s.scale;
      const mvp = S.mul(cam.viewProj, M);
      const bp = typeof s.mode === 'string' && s.mode.startsWith('plugin:') ? plugs.get(s.mode.slice(7)) : null;
      const plug = bp && bp.def.kind === 'blend' && meshProg('blend', bp) ? bp : null;
      const mode = plug ? -1 : s.mode | 0;
      const isMatte = mode >= BL.MATTE0 && mode <= BL.MATTE1;
      const plain = mode === 0 || mode === BL.FOREGROUND || mode >= BL.CHROMA;
      let target = dst;
      let pr;
      if (isMatte) {
        const kind = mode - BL.MATTE0;
        if (!matte) matte = makeTarget(false, gl.CLAMP_TO_EDGE);
        gl.bindFramebuffer(gl.FRAMEBUFFER, matte.fbo);
        const inv = kind === 1 || kind === 3 ? 1 : 0;
        gl.clearColor(inv, inv, inv, inv);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.clearColor(0, 0, 0, 1);
        target = matte;
        pr = meshProg('matte');
        gl.useProgram(pr.prog);
        gl.uniform1i(pr.uniforms.uKind, kind);
        matteLive = true;
      } else if (plain) {
        pr = meshProg('quad');
        const useMatte = mode === BL.FOREGROUND && matteLive;
        gl.useProgram(pr.prog);
        bind(1, useMatte ? matte.tex : o.srcTex);
        gl.uniform1i(pr.uniforms.uMatte, 1);
        gl.uniform2f(pr.uniforms.uRes, W, H);
        gl.uniform1f(pr.uniforms.uUseMatte, useMatte ? 1 : 0);
        gl.uniform1f(pr.uniforms.uCut, 0);
      } else {
        if (!mixCopy) mixCopy = makeTarget(false, gl.CLAMP_TO_EDGE);
        gl.useProgram(keepProg.prog);
        bind(0, dst.tex);
        gl.uniform1i(keepProg.uniforms.uTex, 0);
        pass(mixCopy);
        pr = meshProg('blend', plug);
        gl.useProgram(pr.prog);
        if (plug) plugUniforms(plug, pr, W, H, s.bpp);
        bind(1, mixCopy.tex);
        gl.uniform1i(pr.uniforms.uDst, 1);
        gl.uniform2f(pr.uniforms.uRes, W, H);
        if (pr.uniforms.uMode) gl.uniform1i(pr.uniforms.uMode, mode);
        if (pr.uniforms.uCut) gl.uniform1f(pr.uniforms.uCut, 0);
      }
      bind(0, o.tex);
      gl.uniform1i(pr.uniforms.uTex, 0);
      gl.uniform1f(pr.uniforms.uAlpha, s.alpha);
      gl.uniform1f(pr.uniforms.uPremul, o.premul ? 1 : 0);
      meshUniforms(pr, o, s, sh, cam, mvp, M);

      gl.bindFramebuffer(gl.FRAMEBUFFER, target.fbo);
      gl.viewport(0, 0, target.w, target.h);
      gl.bindVertexArray(g.vao);
      if (!sh.back || isMatte) { gl.enable(gl.CULL_FACE); gl.cullFace(gl.BACK); }
      if (isMatte) {
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.ONE, gl.ONE);
        const k = mode - BL.MATTE0;
        gl.blendEquation(k === 1 || k === 3 ? gl.MIN : gl.MAX);
        gl.drawArrays(gl.TRIANGLES, 0, g.count);
        gl.blendEquation(gl.FUNC_ADD);
        gl.disable(gl.BLEND);
      } else {
        depthOn(target);
        gl.bindFramebuffer(gl.FRAMEBUFFER, target.fbo);
        gl.enable(gl.DEPTH_TEST);
        if (!sh.wire) {
          const dp = meshProg('depth');
          gl.useProgram(dp.prog);
          meshUniforms(dp, o, s, sh, cam, mvp, M);
          gl.colorMask(false, false, false, false);
          gl.depthMask(true);
          gl.depthFunc(gl.LESS);
          gl.drawArrays(gl.TRIANGLES, 0, g.count);
          gl.colorMask(true, true, true, true);
          gl.useProgram(pr.prog);
          gl.depthMask(false);
          gl.depthFunc(gl.LEQUAL);
        } else {
          gl.depthMask(true);
          gl.depthFunc(gl.LESS);
        }
        if (plain) { gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA); }
        gl.drawArrays(gl.TRIANGLES, 0, g.count);
        gl.disable(gl.BLEND);
        gl.disable(gl.DEPTH_TEST);
        gl.depthMask(true);
      }
      gl.disable(gl.CULL_FACE);
      gl.bindVertexArray(null);
    }

    // ---- groups (groups.js) ---------------------------------------------------
    // A flattened group: a picture-sized buffer its members are composited into
    // (cleared to transparent), its chain's scratch buffers, and what its card is
    // drawn with (premultiplied).
    const groupBufs = new Map();
    let groupDummy = null;
    function groupBuf(id) {
      let g = groupBufs.get(id);
      if (!g) {
        if (!groupDummy) groupDummy = sourceTexture();
        g = { buf: null, scratch: scratch(), o: { group: id, size: { w: W, h: H }, pad: 0, border: 0, premul: true, tex: null, srcTex: groupDummy, base: 1 }, drawn: [] };
        groupBufs.set(id, g);
      }
      if (!g.buf || g.buf.w !== W || g.buf.h !== H) {
        dropTarget(g.buf);
        dropScratch(g.scratch);
        g.buf = makeTarget(false, gl.CLAMP_TO_EDGE);
      }
      g.o.size.w = W;
      g.o.size.h = H;
      g.o.base = 1 / Math.min(1, W / H);
      return g;
    }
    function dropGroup(id) {
      const g = groupBufs.get(id);
      if (!g) return;
      dropTarget(g.straight);
      dropTarget(g.buf);
      dropScratch(g.scratch);
      groupBufs.delete(id);
    }

    // Composite a list (the tree's, bottom first: object ids and flattened group
    // nodes) into dst: the mix (over the background) or a group's buffer (over
    // transparent). cam3: the camera its 3D layers are seen through. Returns the
    // objects drawn, back to front.
    function composite(dst, entries, cam3, isMix, run, byId, order) {
      const items = [];
      const ids = [];
      for (const e of entries) {
        if (typeof e === 'string') { const it = byId.get(e); if (it) { items.push(it); ids.push(e); } continue; }
        const g = groupBuf(e.group);
        // A 3D group's card is in the space; its contents are seen from the front.
        g.drawn = composite(g.buf, e.children, e.d3 ? flatCam : cam3, false, run, byId, null);
        if (!g.drawn.length) continue;
        if (pf) pf.go('fx.group', e.group);
        const chain = e.chain || [];
        if (run.k === 0) wake(chain, true, MIX_SIZE);
        if (chain.some((x) => x.on)) {
          // Effects work on straight colour; what they make is drawn as an object's is.
          if (!g.straight || g.straight.w !== W || g.straight.h !== H) { dropTarget(g.straight); g.straight = makeTarget(false, gl.CLAMP_TO_EDGE); }
          gl.useProgram(unpremul.prog);
          bind(0, g.buf.tex);
          gl.uniform1i(unpremul.uniforms.uTex, 0);
          pass(g.straight);
          g.o.tex = runChain(chain, g.straight.tex, g.scratch, run.t, run.hold, (ran[e.group] = []), run.beat, MIX_SIZE);
          g.o.premul = false;
        } else {
          ran[e.group] = [];
          g.o.tex = g.buf.tex;
          g.o.premul = true;
        }
        const st = e.state;
        g.s = Object.assign(g.s || {}, { id: e.group, d3: !!e.d3, x: st.x, y: st.y, z: st.z, rx: st.rx, ry: st.ry, rz: st.rz, scale: st.scale, alpha: e.alpha, mode: e.mode, bpp: e.bpp });
        items.push({ o: g.o, s: g.s, d: 0, g });
        ids.push(e.group);
      }
      stack(items, order || ids, cam3);
      if (pf) pf.go('fx.composite', null);
      if (isMix) {
        const u = back.uniforms;
        gl.useProgram(back.prog);
        // The idle dots are off unless asked for (opt 'ui.idleDots'): a blank canvas is black.
        gl.uniform1f(u.uAny, run.any || !MV.params.opt('ui.idleDots', false) ? 1 : 0);
        gl.uniform1f(u.uTime, run.t);
        gl.uniform1f(u.uAspect, W / H);
        pass(mix);
      } else {
        gl.bindFramebuffer(gl.FRAMEBUFFER, dst.fbo);
        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.clearColor(0, 0, 0, 1);
      }
      matteLive = false;
      const drawn = [];
      // Shapes: the 3D runs holding one share a depth buffer, cleared as each starts.
      const deep = new Set();
      for (const it of items) if (it.sh && it.run >= 0) deep.add(it.run);
      let runNow = -1;
      let k = 0;
      for (const it of items) {
        const { o, s, t, c } = it;
        if (it.g) drawn.push(...it.g.drawn); else drawn.push(s.id);
        const isMatte = (s.mode | 0) >= BL.MATTE0 && (s.mode | 0) <= BL.MATTE1;
        if (!((s.alpha > 0.001 || isMatte) && s.scale > 0)) continue;
        if (pf) { pf.go('fx.composite', s.id); o.pfDeep = deep.has(it.run); }
        if (deep.has(it.run) && it.run !== runNow) { clearDepth(dst); runNow = it.run; k = 0; }
        if (it.sh) {
          if (it.run < 0) clearDepth(dst);
          drawMesh(o, t, it.sh, c, dst);
        } else drawQuad(o, t, c.viewProj, dst, deep.has(it.run) ? ++k : 0);
      }
      return drawn;
    }

    return {
      float,
      get width() { return W; },
      get height() { return H; },

      // The output format changed (format.js): the canvas and every buffer the
      // size of the picture follow; objects' buffers follow on their next frame.
      resize(w, h) {
        w = Math.max(16, Math.round(w));
        h = Math.max(16, Math.round(h));
        if (w === W && h === H) return false;
        W = canvas.width = w;
        H = canvas.height = h;
        PX = Math.min(W, H) / 720;
        S.setPicture(W, H);
        flatCam = S.camera(FLAT_CAM, W / H);
        dropTarget(mix);
        mix = makeTarget(false, gl.CLAMP_TO_EDGE);
        dropTarget(mixCopy);
        mixCopy = null;
        dropScratch(mixScratch);
        MIX_SIZE.w = W;
        MIX_SIZE.h = H;
        // Feedback buffers made for the old size are remade at the new one (pairFor) as they run.
        shown = mix.tex;
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        return true;
      },
      // The effect types it can draw: built in, and plugins compiled (plugins.js).
      get effects() { return Object.keys(EFFECTS).concat('feedback', 'dither', Array.from(plugs.keys()).filter((id) => plugs.get(id).def.kind === 'effect')); },

      // Compile a plugin (plugins.js) and use it from now on, in place of any
      // earlier one with its id. def: { id, kind, glsl: [one per pass], params,
      // feedback }. Throws on a compile error, with err.pass (which pass) and
      // err.log (the compiler's words); the old one, if any, stays then.
      plugin(def) {
        const progs = [];
        try {
          def.glsl.forEach((g, i) => {
            try {
              progs.push(program(gl, pluginSource(def, i), def.kind === 'blend' ? VERT3D : null));
            } catch (e) { e.pass = i; throw e; }
          });
        } catch (e) {
          progs.forEach(dropProgram);
          throw e;
        }
        const old = plugs.get(def.id);
        if (old) old.progs.forEach(dropProgram);
        plugs.set(def.id, { def, progs });
        return true;
      },
      // A plugin was removed: its programs go (layers using it draw as without it).
      unplugin(id) {
        const mp = meshPlugs.get(id);
        if (mp) { dropProgram(mp.prog); meshPlugs.delete(id); }
        const old = plugs.get(id);
        if (!old) return;
        old.progs.forEach(dropProgram);
        plugs.delete(id);
      },
      hasPlugin(id) { return plugs.has(id); },

      // One picture of a generator plugin at clip time t, w × h, as RGBA bytes
      // top row first (for pad thumbnails), or null.
      genPicture(id, p, t, w, h) {
        const gp = plugs.get(id);
        if (!gp || gp.def.kind !== 'generator') return null;
        const T = makeTarget(false, gl.CLAMP_TO_EDGE, w, h);
        const key = '\u0000thumb';
        const sz = { w, h };
        const saved = Object.assign({}, env);
        env.time = t; env.beat = t * 2; env.bar = t / 2; env.bass = env.mid = env.high = 0;
        let out;
        try {
          if (gp.def.pattern) plugPattern(key, null);
          out = plugRun(gp, key, null, sz, T, p, false, t);
        } finally {
          Object.assign(env, saved);
        }
        // Into an 8-bit buffer the size asked (a feedback generator ends in its float pair).
        const R = out === T.tex ? T : makeTarget(false, gl.CLAMP_TO_EDGE, w, h);
        if (R !== T) {
          gl.useProgram(keepProg.prog);
          bind(0, out);
          gl.uniform1i(keepProg.uniforms.uTex, 0);
          pass(R);
        }
        gl.bindFramebuffer(gl.FRAMEBUFFER, R.fbo);
        const px = new Uint8Array(w * h * 4);
        gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        forgetKey(key);
        dropTarget(T);
        if (R !== T) dropTarget(R);
        // Flip to top row first.
        const row = w * 4;
        const flip = new Uint8Array(px.length);
        for (let y = 0; y < h; y++) flip.set(px.subarray((h - 1 - y) * row, (h - y) * row), y * row);
        return flip;
      },

      // Give a Dither instance (or an object's frame, 'o2:frame') its pattern.
      // pat: { w, h, tiles, data } with one byte per pixel, tiles side by side.
      setPattern(key, pat) { setPat(key, pat); },

      // An effect instance was removed: let its buffers and pattern go.
      forget(key) { forgetKey(key); },

      // Wipe every feedback buffer.
      clear() {
        for (const k of kept.values()) clearPair(k.pair);
      },

      // An object's video player (or null).
      setVideo(id, el) {
        const o = obj(id);
        o.video = el;
        o.hasFrame = false;
        watchFrames(el);
      },

      // The ping-pong cache of object id: { key, mode: 'cache'|'seek', filled, n,
      // stride, w, h, bytes }, or null if it has none.
      ppInfo(id) {
        const o = objs.get(id);
        const c = o && o.pp;
        if (!c) return null;
        return { key: c.key, mode: c.plan ? 'cache' : 'seek', filled: c.filled, n: c.plan ? c.plan.n : 0,
          stride: c.plan ? c.plan.stride : 0, w: c.plan ? c.plan.w : 0, h: c.plan ? c.plan.h : 0, bytes: c.bytes };
      },
      // Can object id's cache (with this key) show time t: a frame within a few
      // slots of it, or with wide (a full cache) the nearest one at all.
      ppHas(id, key, t, wide) {
        const o = objs.get(id);
        return !!(o && o.pp && o.pp.key === key && ppNearest(o.pp, t, wide));
      },
      // For tests and the docs: the budget, and the bytes held now.
      get ppBudget() { return PP_BUDGET; },
      get ppBytes() { return ppBytes; },

      // For tests: did object id show a cached frame last frame.
      ppFromCache(id) { const o = objs.get(id); return !!(o && o.fromCache); },

      // An object is gone (its pad was cleared): let its buffers go.
      drop(id) { dropObj(id); },
      // A group is gone (ungrouped): its buffers go.
      dropGroup(id) { dropGroup(id); },

      // A crossfade starts on object id: hold what it shows now as the outgoing
      // picture. old: the outgoing clip's player, if it goes on playing during the
      // fade (a different clip); null to hold the last picture still. Call it
      // before setVideo() hands the object its new clip. It runs until frame() is
      // given a fade of 1 for the object, or endFade().
      beginFade(id, old) {
        const o = obj(id);
        if (!o.size) sizeObj(o, 16 / 9);
        if (!o.prev) {
          o.prev = makeTarget(false, gl.CLAMP_TO_EDGE, o.size.w, o.size.h);
          o.mixd = makeTarget(false, gl.CLAMP_TO_EDGE, o.size.w, o.size.h);
        }
        if (!o.fadeTex) o.fadeTex = sourceTexture();
        if (o.live) {
          gl.useProgram(keepProg.prog);
          bind(0, o.fading ? o.mixd.tex : o.adj.tex);
          gl.uniform1i(keepProg.uniforms.uTex, 0);
          pass(o.prev);
        } else {
          gl.bindFramebuffer(gl.FRAMEBUFFER, o.prev.fbo);
          gl.clearColor(0, 0, 0, 0);
          gl.clear(gl.COLOR_BUFFER_BIT);
          gl.clearColor(0, 0, 0, 1);
        }
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        // A fade begun in the middle of another holds the mixed picture still.
        o.fadeVideo = o.fading ? null : old || null;
        o.fadeHasFrame = false;
        o.fading = true;
      },

      endFade(id) {
        const o = objs.get(id);
        if (!o) return;
        o.fading = false;
        o.fadeVideo = null;
      },

      // For tests: is object id crossfading.
      fading(id) { const o = objs.get(id); return !!o && o.fading; },

      // For tests: true runs every due step in full, as before the composite was
      // made once a frame (to check that both give the same picture).
      stepAll: false,

      // Kept for main.js: frame() uploads the frames of the objects it draws.
      uploadSources() {},

      // An object's size on its quad, for picking and handles (scene.js): half its
      // width and height (border included) per unit of scale, or null if it was
      // not drawn last frame.
      extent(id) { const o = objs.get(id); return o && o.ext ? Object.assign({}, o.ext) : null; },

      // One display frame.
      //   state.objects: every object, [{ id, show, alpha, mode, bright, contrast,
      //                  sat, hue, chain, fade, x, y, z, rx, ry, rz, scale,
      //                  frame: { on, style, width, px, col: [r, g, b], shadow } }]
      //     show: drawn at all (shown, or fading out); alpha: its opacity now
      //     fade: how far a crossfade inside it is, 0..1 (1 or missing: none)
      //     a chain is [{ key, type, on, p }]: p holds that instance's settings by
      //     slider id (Feedback: zoom, rotate (degrees), hue, decay, displace, edge, mix)
      //     d3: a 3D layer (else 2D: x, y, rz, scale only, the default camera's view)
      //   state.order:   the layer stack, object ids bottom first (layers.js)
      //   state.camera:  { x, y, z, yaw, pitch, roll, fov } (degrees)
      //   state.chain:   the mix's chain
      //   state.beat, bps: the beat clock and beats a second (Strobe's sync)
      //   passes:        how many fixed-rate feedback passes are due this frame
      //   time:          seconds, for effects that move by themselves (song time while the song plays)
      frame(state, passes, time, stepLen) {
        pf = MV.perf && MV.perf.on ? MV.perf : null;
        let any = false;
        // The plugins' standard uniforms (see setEnv).
        const bpb = state.bpb || 4;
        const bands = state.bands || {};
        env.bpm = (state.bps || 2) * 60;
        env.bass = bands.bass || 0;
        env.mid = bands.mid || 0;
        env.high = bands.high || 0;
        const setEnv = (t, beat) => { env.time = t; env.beat = beat == null ? 0 : beat; env.bar = env.beat / bpb; };
        setEnv(time, state.beat);
        const list = [];
        // Ping-pong: who asks for a cache this frame (they share the budget), and
        // caches nobody has asked for in a while go.
        const nowMs = performance.now();
        const asked = new Set();
        for (const s of state.objects || []) if (s.pp) asked.add(s.id);
        ppAsked = asked;
        const share = PP_BUDGET / Math.max(1, asked.size);
        for (const o of objs.values()) if (o.pp && !asked.has(o.id) && nowMs - o.pp.used > PP_IDLE) ppFree(o);
        for (const s of state.objects || []) {
          if (pf) pf.go('fx.source', s.id);
          const o = obj(s.id);
          const t = s.fade == null ? 1 : s.fade;
          if (o.fading && t >= 1) { o.fading = false; o.fadeVideo = null; }
          const v = s.show ? o.video : null;
          // A ping-pong object going backwards (or forwards from a full cache) shows
          // a cached frame instead of its player's.
          const c = s.pp ? ppCache(o, s.pp, share, nowMs) : null;
          o.ppCap = !!(c && s.show && s.pp.capture);
          const cached = c && s.show && s.pp.show != null ? ppNearest(c, s.pp.show, true) : null;
          o.fromCache = !!cached;
          o.genNow = false;
          if (cached) {
            adjustPass(o.adj, cached.tex, ONE, s);
          } else if (v && v.mvGen) {
            // A generator plugin on the pad (plugins.js): its shader is the picture.
            sizeObj(o, v.videoWidth / v.videoHeight);
            const gp = plugs.get(v.mvGen);
            if (gp && gp.def.kind === 'generator') {
              if (!o.genT || o.genT.w !== o.size.w || o.genT.h !== o.size.h) { dropTarget(o.genT); o.genT = makeTarget(false, gl.CLAMP_TO_EDGE, o.size.w, o.size.h); }
              if (gp.def.pattern) plugPattern(o.id + ':gen', s.gen && s.gen.pat);
              o.genTex = plugRun(gp, o.id + ':gen', null, o.size, o.genT, s.gen ? s.gen.p : null, passes === 0, v.currentTime);
              o.hasFrame = true;
              o.genNow = true;
            }
          } else if (v && v.readyState >= 2 && v.videoWidth) {
            sizeObj(o, v.videoWidth / v.videoHeight);
            upload(o.srcTex, v, o.scale, o.size.w / o.size.h);
            o.hasFrame = true;
            const c2 = c || (s.pp ? ppCache(o, s.pp, share, nowMs) : null); // the size may only now be known
            // Keep what was uploaded too, at the player's time (requestVideoFrameCallback,
            // ppOnFrame, keeps each frame as it comes; this fills in where it is missing
            // or slow, as in a busy headless browser).
            if (c2 && s.pp.capture && !v.seeking) ppCapture(o, c2, v.currentTime, asked);
          }
          const fv = s.show && o.fading ? o.fadeVideo : null;
          if (fv && !fv.mvGen && fv.readyState >= 2 && fv.videoWidth && o.size) {
            if (!o.fadeTex) o.fadeTex = sourceTexture();
            upload(o.fadeTex, fv, o.fadeScale, o.size.w / o.size.h);
            o.fadeHasFrame = true;
          }
          const has = !!(o.video && o.hasFrame && o.size);
          o.live = !!s.show && (has || (o.fading && !!o.size));
          wake(s.chain || [], o.live, o.size || MIX_SIZE);
          if (!o.live) { o.ext = null; ran[s.id] = []; continue; }
          any = true;
          if (has && !cached) adjustPass(o.adj, o.genNow ? o.genTex : o.srcTex, o.genNow ? ONE : o.scale, s);
          o.pic = o.adj.tex;
          if (o.fading) {
            if (o.fadeVideo && o.fadeHasFrame) adjustPass(o.prev, o.fadeTex, o.fadeScale, s);
            const u = fade.uniforms;
            gl.useProgram(fade.prog);
            bind(0, o.adj.tex);
            bind(1, o.prev.tex);
            gl.uniform1i(u.uNew, 0);
            gl.uniform1i(u.uOld, 1);
            gl.uniform1f(u.uT, t);
            gl.uniform1f(u.uHasNew, has ? 1 : 0);
            pass(o.mixd);
            o.pic = o.mixd.tex;
          }
          // A shape (mesh.js) while its geometry is there; else the flat card.
          list.push({ o, s, d: 0, sh: s.shape && s.shape.geo ? s.shape : null });
        }
        if (meshes.size) pruneMeshes(nowMs);
        const mixChain = state.chain || [];
        wake(mixChain, true, MIX_SIZE);
        const cam = S.camera(state.camera || FLAT_CAM, W / H);
        const byId = new Map(list.map((it) => [it.s.id, it]));
        // The tree (groups.js) when there is one; else every object in the stack's order.
        const entries = state.tree || list.map((it) => it.s.id);
        for (const k in ran) if (k[0] === 'g') ran[k] = []; // a group not drawn this frame ran nothing

        // With no feedback pass due (a display faster than 60 Hz), the chains still
        // run once, so every slider answers at once, but Feedback does not step.
        // Several passes due (a late frame). The steps before the last matter only
        // through a Feedback, so they are cut down where the picture stays the same:
        //   'last'  no Feedback after the composite (the mix's, a flattened group's):
        //           those steps run just the chains that step a Feedback of their own,
        //           and the layers are composited once, for the last step
        //   'first' a Feedback after it, but nothing in the composite moves with time
        //           (no effects on the objects or groups, no wave, no plugin blends or
        //           frames, no idle dots): composited once, and the mix's chain steps
        //           over that picture each time
        // Before, a late frame cost up to MAX_PASSES full composites, which made the
        // next frame late too.
        const runs = Math.max(passes, 1);
        let once = null;
        if (!this.stepAll && runs > 1) {
          if (!stepsFeedback(mixChain) && !treeFeedback(state.tree)) once = 'last';
          else if (timeFree(list, state.tree, any)) once = 'first';
        }
        for (const it of list) it.fb = stepsFeedback(it.s.chain || []);
        for (let k = 0; k < runs; k++) {
          const t = time + k * stepLen;
          const beat = state.beat == null ? null : state.beat + k * stepLen * (state.bps || 2);
          const hold = passes === 0;
          const draw = !once || (once === 'last' ? k === runs - 1 : k === 0);
          setEnv(t, beat);
          if (!draw && once === 'first') {
            if (pf) pf.go('fx.mix', 'mix');
            shown = runChain(mixChain, mix.tex, mixScratch, t, hold, (ran.mix = []), beat, MIX_SIZE);
            continue;
          }
          for (const { o, s, fb } of list) {
            if (!draw && !fb) continue;
            if (pf) pf.go('fx.chain', s.id);
            o.out = runChain(s.chain || [], o.pic, o.scratch, t, hold, (ran[s.id] = []), beat, o.size);
          }
          if (!draw) continue;
          // Each object's own picture: its key, then its frame.
          for (const { o, s, sh } of list) {
            if (pf) pf.go('fx.own', s.id);
            o.unkeyed = null;
            if (s.key && (s.mode | 0) === BL.CHROMA) keyPass(o, s.key);
            // Frames are not drawn on shapes (docs/SCENE.md, "Shapes").
            framePass(o, sh ? NOFRAME : s.frame || {}, s.id + ':frame', o.size.h / Math.min(W, H));
            const ax = o.size.w / o.size.h;
            // A shape's extent (picking, handles) is its box's front: the grid's at the picture's aspect.
            o.ext = sh ? { hw: sh.geo.grid ? ax : sh.geo.bounds[0], hh: sh.geo.bounds[1], aspect: ax, shape: true }
              : { hw: ax + (2 * o.border) / o.size.h, hh: 1 + (2 * o.border) / o.size.h, aspect: ax };
          }
          // The background, then every layer over it, back to front.
          const run = { k: once ? 0 : k, t, beat, hold, any }; // k 0: a group's Feedback wakes (once a frame)
          drawnIds = composite(mix, entries, cam, true, run, byId, state.tree ? null : state.order);
          if (pf) pf.go('fx.mix', 'mix');
          shown = runChain(mixChain, mix.tex, mixScratch, t, hold, (ran.mix = []), beat, MIX_SIZE);
        }
      },

      // The eyedropper: the colour of object id's own picture (before its chroma
      // key) at (u, v), -1..1 across its quad with the frame (scene.js's pick()),
      // or null off the clip. [r, g, b] 0..1.
      sampleObject(id, u, v) {
        const o = objs.get(id);
        if (!o || !o.ext || !o.out) return null;
        const x = (u * o.ext.hw / o.ext.aspect + 1) / 2;
        const y = (v * o.ext.hh + 1) / 2;
        if (x < 0 || x > 1 || y < 0 || y > 1) return null;
        return sampleTex(o.unkeyed || o.out, x, y);
      },
      // The eyedropper on the picture: its colour at (nx, ny), -1..1 (up positive).
      samplePicture(nx, ny) { return sampleTex(shown, (nx + 1) / 2, (ny + 1) / 2); },

      // For tests: the keys of the effects a chain ran in the last frame, in order.
      ran(target) { return (ran[target] || []).slice(); },
      // For tests: the objects drawn last frame, back to front.
      drawn() { return drawnIds.slice(); },

      // Show the latest picture on the canvas.
      draw() {
        gl.useProgram(copy.prog);
        bind(0, shown);
        gl.uniform1i(copy.uniforms.uTex, 0);
        pass(null);
      },

      // Every pixel of the canvas as RGBA bytes, bottom row first. For tests only (slow).
      pixels() {
        this.draw();
        const px = new Uint8Array(W * H * 4);
        gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, px);
        return px;
      },

      // Average brightness of the canvas, 0..1. For tests only (slow).
      probe() {
        this.draw();
        const px = new Uint8Array(W * H * 4);
        gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, px);
        let sum = 0;
        for (let i = 0; i < px.length; i += 4) sum += px[i] + px[i + 1] + px[i + 2];
        return sum / (W * H * 3 * 255);
      },

      // For the performance panel (perf.js): what each object, group and the mix
      // hold on the GPU and did last frame, and the estimated GPU memory (bytes) in all.
      perfInfo() {
        const tb = (t) => (t ? t.w * t.h * (t.f ? 8 : 4) : 0);
        const pb = (pr) => (pr ? tb(pr.front) + tb(pr.back) : 0);
        const kb = (key) => { const k = kept.get(key); return k ? pb(k.pair) + (k.tmp ? k.tmp.reduce((n, t) => n + tb(t), 0) : 0) + (k.pat ? k.pat.w * k.pat.tiles * k.pat.h : 0) : 0; };
        const fxBytes = (id) => { let n = 0; for (const key of kept.keys()) if (key.startsWith(id + ':')) n += kb(key); return n; };
        const sc = (x) => tb(x.a) + tb(x.b);
        const mem = { objects: 0, sources: 0, groups: 0, mix: 0, depth: 0, meshes: 0, pp: ppBytes, canvas: W * H * 4 * 2, effects: 0 };
        const out = { W, H, float, objects: [], groups: [], mem, meshCount: meshes.size, programs: Object.keys(progs).length + plugs.size };
        for (const o of objs.values()) {
          const v = o.video;
          const src = v && !v.mvGen && v.videoWidth ? v.videoWidth * v.videoHeight * 4 : 4;
          const bufs = tb(o.adj) + sc(o.scratch) + tb(o.framed) + tb(o.keyed) + tb(o.prev) + tb(o.mixd) + tb(o.genT);
          const own = fxBytes(o.id);
          mem.objects += bufs;
          mem.sources += src + (o.fadeTex && o.fadeVideo && o.fadeVideo.videoWidth ? o.fadeVideo.videoWidth * o.fadeVideo.videoHeight * 4 : 0);
          out.objects.push({ id: o.id, live: o.live, video: v, size: o.size ? [o.size.w, o.size.h] : null, bufBytes: bufs, fxBytes: own,
            ppBytes: o.pp ? o.pp.bytes : 0, ppMode: o.pp ? (o.pp.plan ? 'cache' : 'seek') : '', fromCache: !!o.fromCache,
            chain: (ran[o.id] || []).length, framed: !!(o.framed && o.tex === o.framed.tex), keyed: !!o.unkeyed, fading: !!o.fading, deep: !!o.pfDeep });
        }
        for (const [id, g] of groupBufs) {
          const n = tb(g.buf) + tb(g.straight) + sc(g.scratch);
          mem.groups += n;
          out.groups.push({ id, bytes: n + fxBytes(id), chain: (ran[id] || []).length, members: g.drawn.length });
        }
        mem.mix = tb(mix) + tb(mixCopy) + sc(mixScratch) + tb(matte);
        mem.effects = 0; // every effect's own buffers (Feedback pairs, plugin passes, patterns), whoever runs it
        for (const key of kept.keys()) mem.effects += kb(key);
        mem.depth = depthRb ? depthW * depthH * 4 : 0;
        for (const geo of meshes.keys()) mem.meshes += geo.data.byteLength;
        out.mixChain = (ran.mix || []).length;
        out.total = mem.objects + mem.sources + mem.groups + mem.mix + mem.depth + mem.meshes + mem.pp + mem.canvas + mem.effects;
        return out;
      },

      // For tests: the shapes' meshes on the GPU now.
      get meshCount() { return meshes.size; },

      // For tests: WebGL's error flag (0 when all is well).
      error() { return gl.getError(); },
    };
  };
})();
