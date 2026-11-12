// Render graph for the mixer.
//
//   clip -> adjust (fit, colour) -> [feedback] -+
//   clip -> adjust (fit, colour) -> [feedback] -+-> mixer (blend modes, levels) -> [feedback] -> screen
//   ...                                         +
//
// Feedback is an effect that can sit on any clip, on the whole mix, or both. Each
// place has its own settings and its own pair of buffers that ping-pong through the
// feedback shader: every pass reads the previous output, nudges it (zoom, rotate,
// displace, hue drift, decay) and mixes the incoming picture back in. Passes run
// at a fixed rate so the look does not depend on the display's refresh rate.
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
${HUE}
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
  fb = clamp(hueShift(fb, uHue) * uDecay, 0.0, 1.0);

  vec3 src = texture(uSrc, vUv).rgb;
  outColor = vec4(mix(src, fb, uMix), 1.0);
}`;

  // Stacks the channels bottom to top. Blend modes must match BLENDS in clips.js.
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

vec3 layer(vec3 d, vec3 s, int i) {
  return mix(d, clamp(blend(d, s, uMode[i]), 0.0, 1.0), uLevel[i]);
}

void main() {
  vec3 c = vec3(0.0);
  if (uAny < 0.5) {
    c = pattern(vUv);
  } else {
    c = layer(c, texture(uCh0, vUv).rgb, 0);
    c = layer(c, texture(uCh1, vUv).rgb, 1);
    c = layer(c, texture(uCh2, vUv).rgb, 2);
    c = layer(c, texture(uCh3, vUv).rgb, 3);
  }
  outColor = vec4(c, 1.0);
}`;

  const COPY = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 outColor;
uniform sampler2D uTex;
void main() {
  outColor = vec4(texture(uTex, vUv).rgb, 1.0);
}`;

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

    const chans = [];
    for (let i = 0; i < CHANNELS; i++) {
      const srcTex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, srcTex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 255]));
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      chans.push({
        video: null,
        hasFrame: false,
        scale: [1, 1],
        srcTex,
        adj: makeTarget(false, gl.CLAMP_TO_EDGE),
        fb: null,       // made the first time feedback is switched on for this clip
        fbWasOn: false,
        live: false,
      });
    }
    const mix = makeTarget(false, gl.CLAMP_TO_EDGE);
    let master = null;
    let masterWasOn = false;
    let shown = mix.tex;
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
      pass(pair.back);
      const t = pair.front;
      pair.front = pair.back;
      pair.back = t;
    }

    return {
      float,
      channels: CHANNELS,

      // Wipe every feedback buffer.
      clear() {
        for (const c of chans) clearPair(c.fb);
        clearPair(master);
      },

      setVideo(i, el) {
        chans[i].video = el;
        chans[i].hasFrame = false;
      },

      // Copy each clip's current frame into its texture. Call once per display frame.
      uploadSources() {
        for (const c of chans) {
          const v = c.video;
          if (!v || v.readyState < 2 || !v.videoWidth) continue;
          gl.bindTexture(gl.TEXTURE_2D, c.srcTex);
          gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, v);
          gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
          c.hasFrame = true;
          // Fill the picture, cropping whichever side overhangs.
          const a = W / H;
          const r = v.videoWidth / v.videoHeight;
          c.scale[0] = r > a ? a / r : 1;
          c.scale[1] = r > a ? 1 : r / a;
        }
      },

      // One display frame.
      //   state.channels[i]: { level, mode, fx, bright, contrast, sat, hue, p }
      //   state.master:      feedback over the whole mix on / off
      //   state.p, channel.p: that feedback's own settings { zoom, rotate (degrees), hue, decay, displace, mix }
      //   passes:            how many fixed-rate feedback passes are due this frame
      frame(state, passes, time, stepLen) {
        let any = false;
        for (let i = 0; i < CHANNELS; i++) {
          const c = chans[i];
          const s = state.channels[i];
          c.live = !!(c.video && c.hasFrame);
          levels[i] = c.live ? s.level : 0;
          modes[i] = s.mode;
          const fxOn = c.live && s.fx;
          if (fxOn && !c.fbWasOn) {
            if (!c.fb) c.fb = makePair();
            else clearPair(c.fb); // no stale trails from last time it was on
          }
          c.fbWasOn = fxOn;
          if (!c.live) continue;
          any = true;
          const u = adjust.uniforms;
          gl.useProgram(adjust.prog);
          bind(0, c.srcTex);
          gl.uniform1i(u.uTex, 0);
          gl.uniform2f(u.uScale, c.scale[0], c.scale[1]);
          gl.uniform1f(u.uBright, s.bright);
          gl.uniform1f(u.uContrast, s.contrast);
          gl.uniform1f(u.uSat, s.sat);
          gl.uniform1f(u.uHue, s.hue);
          pass(c.adj);
        }
        if (state.master && !masterWasOn) {
          if (!master) master = makePair();
          else clearPair(master);
        }
        masterWasOn = !!state.master;

        for (let k = 0; k < passes; k++) {
          for (let i = 0; i < CHANNELS; i++) {
            const c = chans[i];
            if (c.fbWasOn) feedbackPass(c.fb, c.adj.tex, state.channels[i].p);
          }
          const u = mixer.uniforms;
          gl.useProgram(mixer.prog);
          for (let i = 0; i < CHANNELS; i++) {
            const c = chans[i];
            bind(i, c.fbWasOn ? c.fb.front.tex : c.adj.tex);
            gl.uniform1i(u['uCh' + i], i);
          }
          gl.uniform1fv(u.uLevel, levels);
          gl.uniform1iv(u.uMode, modes);
          gl.uniform1f(u.uAny, any ? 1 : 0);
          gl.uniform1f(u.uTime, time + k * stepLen);
          gl.uniform1f(u.uAspect, W / H);
          pass(mix);
          if (state.master) feedbackPass(master, mix.tex, state.p);
        }
        shown = state.master ? master.front.tex : mix.tex;
      },

      // Show the latest picture on the canvas.
      draw() {
        gl.useProgram(copy.prog);
        bind(0, shown);
        gl.uniform1i(copy.uniforms.uTex, 0);
        pass(null);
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
    };
  };
})();
