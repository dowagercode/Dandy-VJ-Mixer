// Render graph for the mixer.
//
//   clip -> adjust (fit, colour) -> clip 1's effect chain -+
//   clip -> adjust (fit, colour) -> clip 2's effect chain -+-> mixer (layer order, blend modes, levels) -> the mix's effect chain -> screen
//   ...                                                    +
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
// Pictures carry alpha from the clip chains into the mixer, so a clip cut out by
// Luma key (or moved off its edges by Transform) shows the layers beneath.
//
// A channel can crossfade: when its clip is replaced (or stopped) with a fade time
// set, the outgoing picture is kept for that long and mixed with the incoming one
// before the channel's effect chain. The outgoing picture is the old clip still
// playing when it was a different clip, or else (the same clip, another region, or
// a fade started in the middle of another) the last picture, held still.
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
void main() {
  vec3 c = texture(uTex, (vUv - 0.5) * uScale + 0.5).rgb;
  c = hueShift(c, uHue);
  float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
  c = mix(vec3(l), c, uSat);
  c = (c - 0.5) * uContrast + 0.5;
  c *= uBright;
  outColor = vec4(clamp(c, 0.0, 1.0), 1.0);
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

  // Stacks the channels bottom to top: uCh0 is the bottom layer, whichever channel
// that is (fx.frame binds them in layer order). A layer's alpha (Luma key,
// Transform's clear edges) lets what is beneath show through. Blend modes must
// match BLENDS in clips.js.
  const MIXER = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 outColor;
uniform sampler2D uCh0;
uniform sampler2D uCh1;
uniform sampler2D uCh2;
uniform sampler2D uCh3;
uniform float uLevel[4];
uniform int uMode[4];
uniform float uAny;
uniform float uTime;
uniform float uAspect;

// Stand-in picture until a clip is loaded: three coloured dots on black.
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

vec3 blend(vec3 d, vec3 s, int m) {
  if (m == 1) return d + s;                          // add
  if (m == 2) return 1.0 - (1.0 - d) * (1.0 - s);    // screen
  if (m == 3) return d * s;                          // multiply
  if (m == 4) return abs(d - s);                     // difference
  if (m == 5) return max(d, s);                      // lighten
  if (m == 6) return min(d, s);                      // darken
  return s;                                          // normal
}

vec3 layer(vec3 d, vec4 s, int i) {
  return mix(d, clamp(blend(d, s.rgb, uMode[i]), 0.0, 1.0), uLevel[i] * s.a);
}

void main() {
  vec3 c = vec3(0.0);
  if (uAny < 0.5) {
    c = pattern(vUv);
  } else {
    c = layer(c, texture(uCh0, vUv), 0);
    c = layer(c, texture(uCh1, vUv), 1);
    c = layer(c, texture(uCh2, vUv), 2);
    c = layer(c, texture(uCh3, vUv), 3);
  }
  outColor = vec4(c, 1.0);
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
    mirror: {
      frag: fxShader(`uniform float uMode; uniform float uOffset;`, `
  vec2 uv = vUv;
  float m = 0.5 + uOffset;
  if (uMode != 1.0 && uv.x > m) uv.x = 2.0 * m - uv.x;   // the left side reflected onto the right
  if (uMode != 0.0 && uv.y < m) uv.y = 2.0 * m - uv.y;   // the top reflected onto the bottom
  outColor = texture(uSrc, fold(uv));`),
      set(f, p) {
        f('uMode', Math.round(p.mode));
        f('uOffset', p.offset);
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
    wave: {
      frag: fxShader(`uniform float uAmount; uniform float uFreq; uniform float uSpeed; uniform float uAngle;`, `
  vec2 d = vec2(cos(uAngle), sin(uAngle));    // which way the picture is pushed
  vec2 n = vec2(-d.y, d.x);                   // the wave runs across that
  vec2 p = vUv;
  p.x *= uAspect;
  float ph = (dot(p, n) * uFreq + uTime * uSpeed) * 6.2831853;
  vec2 o = d * uAmount * sin(ph);
  o.x /= uAspect;
  outColor = texture(uSrc, fold(vUv + o));`),
      set(f, p) {
        f('uAmount', p.amount);
        f('uFreq', p.freq);
        f('uSpeed', p.speed);
        f('uAngle', p.angle * RAD);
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
    tile: {
      frag: fxShader(`uniform vec2 uCount; uniform float uMirror;`, `
  vec2 g = vUv * uCount;
  vec2 cell = floor(g);
  vec2 f = fract(g);
  if (uMirror > 0.5) f = mix(f, 1.0 - f, mod(cell, 2.0));
  outColor = texture(uSrc, f);`),
      set(f, p) {
        f('uCount', Math.round(p.nx), Math.round(p.ny));
        f('uMirror', p.mirror);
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

  const CHANNELS = 4;

  function compile(gl, type, src) {
    const sh = gl.createShader(type);
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      throw new Error('Shader compile failed: ' + gl.getShaderInfoLog(sh));
    }
    return sh;
  }

  function program(gl, fragSrc) {
    const prog = gl.createProgram();
    gl.attachShader(prog, compile(gl, gl.VERTEX_SHADER, VERT));
    gl.attachShader(prog, compile(gl, gl.FRAGMENT_SHADER, fragSrc));
    gl.bindAttribLocation(prog, 0, 'aPos');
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

    const W = canvas.width;
    const H = canvas.height;
    // Float buffers keep slow decays smooth; 8-bit ones leave faint trails that never fade.
    const float = !!gl.getExtension('EXT_color_buffer_float');

    const quad = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, quad);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    const adjust = program(gl, ADJUST);
    const feedback = program(gl, FEEDBACK);
    const mixer = program(gl, MIXER);
    const copy = program(gl, COPY);
    const dither = program(gl, DITHER);
    const fade = program(gl, FADE);
    const keepProg = program(gl, KEEP);
    // The other effects' shaders are compiled the first time one is used.
    const progs = {};
    function effectProgram(type) {
      return progs[type] || (progs[type] = program(gl, EFFECTS[type].frag));
    }

    function makeTarget(useFloat, wrap) {
      const tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      if (useFloat) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, W, H, 0, gl.RGBA, gl.HALF_FLOAT, null);
      else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, W, H, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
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
      return { tex, fbo };
    }

    function dropTarget(t) {
      if (!t) return;
      gl.deleteTexture(t.tex);
      gl.deleteFramebuffer(t.fbo);
    }

    // One feedback instance: two buffers that swap roles every pass.
    function makePair() {
      return { front: makeTarget(float, gl.MIRRORED_REPEAT), back: makeTarget(float, gl.MIRRORED_REPEAT) };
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

    const chans = [];
    for (let i = 0; i < CHANNELS; i++) {
      chans.push({
        video: null,
        hasFrame: false,
        scale: [1, 1],
        srcTex: sourceTexture(),
        adj: makeTarget(false, gl.CLAMP_TO_EDGE),
        scratch: scratch(),
        out: null,      // what this clip's chain made this pass
        live: false,
        pic: null,      // what goes into the chain: adj, or mixd while fading
        // crossfade: the outgoing picture (prev), the old clip if it still plays
        // (fadeVideo, uploaded into fadeTex), and the mixed result (mixd). Made on the first fade.
        fading: false,
        fadeVideo: null,
        fadeHasFrame: false,
        fadeScale: [1, 1],
        fadeTex: null,
        prev: null,
        mixd: null,
      });
    }
    const mix = makeTarget(false, gl.CLAMP_TO_EDGE);
    const mixScratch = scratch();

    // What each effect instance keeps between frames, by its key ('mix:feedback1',
    // 'c2:dither1'): a Feedback its buffer pair (made the first time it is switched
    // on) and whether it was on last frame; a Dither its pattern.
    const kept = new Map();
    function keep(key) {
      let k = kept.get(key);
      if (!k) kept.set(key, (k = { pair: null, wasOn: false, pat: null }));
      return k;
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
    const ran = {};   // for tests: the keys of the effects each chain ran last frame
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);

    const levels = new Float32Array(CHANNELS);
    const modes = new Int32Array(CHANNELS);

    function pass(target) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, target ? target.fbo : null);
      gl.viewport(0, 0, W, H);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }

    function bind(unit, tex) {
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, tex);
    }

    function upload(tex, v, scale) {
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, v);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      // Fill the picture, cropping whichever side overhangs.
      const a = W / H;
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
      gl.uniform1f(u.uAspect, W / H);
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
      gl.uniform2f(u.uRes, W, H);
      gl.uniform2f(u.uPatSize, pat.w, pat.h);
      gl.uniform1f(u.uTiles, pat.tiles);
      gl.uniform1f(u.uCell, Math.max(1, Math.round(d.cell)));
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
      f('uRes', W, H);
      f('uTime', time);
      f('uAspect', W / H);
      EFFECTS[type].set(f, p, W / H, beat);
      pass(target);
    }

    // Run one chain over a picture and return the texture it ends with.
    //   chain: [{ key, type, on, p }] in order (see main.js)
    //   hold:  this frame has no feedback pass due: Feedback shows what it has
    //          without stepping, everything else still answers its sliders at once
    //   beat:  the beat clock (for Strobe's sync), or null
    function runChain(chain, src, sc, time, hold, log, beat) {
      let cur = src;
      for (const e of chain) {
        if (!e.on) continue;
        log.push(e.key);
        const k = keep(e.key);
        if (e.type === 'feedback') {
          if (!hold) feedbackPass(k.pair, cur, e.p);
          cur = k.pair.front.tex;
          continue;
        }
        // Write into whichever scratch buffer is not being read.
        if (!sc.a) { sc.a = makeTarget(false, gl.CLAMP_TO_EDGE); sc.b = makeTarget(false, gl.CLAMP_TO_EDGE); }
        const dst = sc.a.tex === cur ? sc.b : sc.a;
        if (e.type === 'dither') ditherPass(dst, cur, k.pat || (k.pat = makePattern()), e.p);
        else if (EFFECTS[e.type]) effectPass(e.type, dst, cur, e.p, time, beat);
        else continue;
        cur = dst.tex;
      }
      return cur;
    }

    // A Feedback that has just been switched on starts from black, with no stale
    // trails from the last time it was on.
    function wake(chain, live) {
      for (const e of chain) {
        if (e.type !== 'feedback') continue;
        const k = keep(e.key);
        const on = live && e.on;
        if (on && !k.wasOn) {
          if (!k.pair) k.pair = makePair();
          else clearPair(k.pair);
        }
        k.wasOn = on;
      }
    }

    return {
      float,
      channels: CHANNELS,
      effects: Object.keys(EFFECTS).concat('feedback', 'dither'),

      // Give a Dither instance its pattern. key: the instance's key ('mix:dither1').
      // pat: { w, h, tiles, data } with one byte per pixel, tiles side by side.
      setPattern(key, pat) {
        const k = keep(key);
        const p = k.pat || (k.pat = makePattern());
        gl.bindTexture(gl.TEXTURE_2D, p.tex);
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, pat.w * pat.tiles, pat.h, 0, gl.RED, gl.UNSIGNED_BYTE, pat.data);
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
        p.w = pat.w;
        p.h = pat.h;
        p.tiles = pat.tiles;
      },

      // An effect instance was removed: let its buffers and pattern go.
      forget(key) {
        const k = kept.get(key);
        if (!k) return;
        if (k.pair) { dropTarget(k.pair.front); dropTarget(k.pair.back); }
        if (k.pat) gl.deleteTexture(k.pat.tex);
        kept.delete(key);
      },

      // Wipe every feedback buffer.
      clear() {
        for (const k of kept.values()) clearPair(k.pair);
      },

      setVideo(i, el) {
        chans[i].video = el;
        chans[i].hasFrame = false;
      },

      // A crossfade starts on channel i: hold what it shows now as the outgoing
      // picture. old: the outgoing clip's player, if it goes on playing during the
      // fade (a different clip); null to hold the last picture still. Call it
      // before setVideo() hands the channel its new clip. It runs until frame() is
      // given a fade of 1 for the channel, or endFade().
      beginFade(i, old) {
        const c = chans[i];
        if (!c.prev) {
          c.prev = makeTarget(false, gl.CLAMP_TO_EDGE);
          c.mixd = makeTarget(false, gl.CLAMP_TO_EDGE);
          c.fadeTex = sourceTexture();
        }
        if (c.live) {
          gl.useProgram(keepProg.prog);
          bind(0, c.fading ? c.mixd.tex : c.adj.tex);
          gl.uniform1i(keepProg.uniforms.uTex, 0);
          pass(c.prev);
        } else {
          gl.bindFramebuffer(gl.FRAMEBUFFER, c.prev.fbo);
          gl.clearColor(0, 0, 0, 0);
          gl.clear(gl.COLOR_BUFFER_BIT);
          gl.clearColor(0, 0, 0, 1);
        }
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        // A fade begun in the middle of another holds the mixed picture still.
        c.fadeVideo = c.fading ? null : old || null;
        c.fadeHasFrame = false;
        c.fading = true;
      },

      endFade(i) {
        chans[i].fading = false;
        chans[i].fadeVideo = null;
      },

      // For tests: is channel i crossfading.
      fading(i) { return chans[i].fading; },

      // Copy each clip's current frame into its texture. Call once per display frame.
      uploadSources() {
        for (const c of chans) {
          const v = c.video;
          if (v && v.readyState >= 2 && v.videoWidth) {
            upload(c.srcTex, v, c.scale);
            c.hasFrame = true;
          }
          const o = c.fading ? c.fadeVideo : null;
          if (o && o.readyState >= 2 && o.videoWidth) {
            upload(c.fadeTex, o, c.fadeScale);
            c.fadeHasFrame = true;
          }
        }
      },

      // One display frame.
      //   state.channels[i]: { level, mode, bright, contrast, sat, hue, chain }
      //   state.chain:       the mix's chain
      //     a chain is [{ key, type, on, p }]: p holds that instance's settings by
      //     slider id (Feedback: zoom, rotate (degrees), hue, decay, displace, edge, mix)
      //   state.channels[i].fade: how far a crossfade is, 0..1 (1 or missing: none)
      //   state.order:       channel indices bottom to top (default 0, 1, 2, 3)
      //   state.beat, bps:   the beat clock and beats a second (Strobe's sync)
      //   passes:            how many fixed-rate feedback passes are due this frame
      //   time:              seconds, for effects that move by themselves (song time while the song plays)
      frame(state, passes, time, stepLen) {
        let any = false;
        for (let i = 0; i < CHANNELS; i++) {
          const c = chans[i];
          const s = state.channels[i];
          const t = s.fade == null ? 1 : s.fade;
          if (c.fading && t >= 1) { c.fading = false; c.fadeVideo = null; }
          const has = !!(c.video && c.hasFrame);
          c.live = has || c.fading;
          wake(s.chain || [], c.live);
          if (!c.live) continue;
          any = true;
          if (has) adjustPass(c.adj, c.srcTex, c.scale, s);
          c.pic = c.adj.tex;
          if (c.fading) {
            if (c.fadeVideo && c.fadeHasFrame) adjustPass(c.prev, c.fadeTex, c.fadeScale, s);
            const u = fade.uniforms;
            gl.useProgram(fade.prog);
            bind(0, c.adj.tex);
            bind(1, c.prev.tex);
            gl.uniform1i(u.uNew, 0);
            gl.uniform1i(u.uOld, 1);
            gl.uniform1f(u.uT, t);
            gl.uniform1f(u.uHasNew, has ? 1 : 0);
            pass(c.mixd);
            c.pic = c.mixd.tex;
          }
        }
        const mixChain = state.chain || [];
        wake(mixChain, true);
        const order = state.order || [0, 1, 2, 3];
        for (let k = 0; k < order.length; k++) {
          const i = order[k];
          levels[k] = chans[i].live ? state.channels[i].level : 0;
          modes[k] = state.channels[i].mode;
        }

        // With no feedback pass due (a display faster than 60 Hz), the chains still
        // run once, so every slider answers at once, but Feedback does not step.
        const runs = Math.max(passes, 1);
        for (let k = 0; k < runs; k++) {
          const t = time + k * stepLen;
          const beat = state.beat == null ? null : state.beat + k * stepLen * (state.bps || 2);
          const hold = passes === 0;
          for (let i = 0; i < CHANNELS; i++) {
            const c = chans[i];
            const log = (ran['c' + (i + 1)] = []);
            c.out = c.live ? runChain(state.channels[i].chain || [], c.pic, c.scratch, t, hold, log, beat) : c.adj.tex;
          }
          const u = mixer.uniforms;
          gl.useProgram(mixer.prog);
          for (let n = 0; n < order.length; n++) {
            bind(n, chans[order[n]].out);
            gl.uniform1i(u['uCh' + n], n);
          }
          gl.uniform1fv(u.uLevel, levels);
          gl.uniform1iv(u.uMode, modes);
          gl.uniform1f(u.uAny, any ? 1 : 0);
          gl.uniform1f(u.uTime, t);
          gl.uniform1f(u.uAspect, W / H);
          pass(mix);
          shown = runChain(mixChain, mix.tex, mixScratch, t, hold, (ran.mix = []), beat);
        }
      },

      // For tests: the keys of the effects a chain ran in the last frame, in order.
      ran(target) { return (ran[target] || []).slice(); },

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

      // For tests: WebGL's error flag (0 when all is well).
      error() { return gl.getError(); },
    };
  };
})();
