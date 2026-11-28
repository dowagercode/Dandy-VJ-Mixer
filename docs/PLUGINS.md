# Writing plugins

A plugin adds an effect, a generator, a blend mode or a frame style to the Music Video Engine. It is one file, `something.mvplug.json`: a short manifest and some GLSL (the shading language WebGL runs on the graphics card). You can share it like a preset.

**Safe to share.** A plugin is data, not a program for the page. The page never runs JavaScript from it, only your GLSL, on the graphics card, inside the page's own templates. A plugin can change how the picture looks and nothing else: no files, no network, no access to the page. The page checks every manifest strictly before using it (known fields only, sizes capped) and refuses anything odd, saying why.

## Trying one

1. Open the mixer (`index.html`) and drop a `.mvplug.json` file anywhere on the page, or use Setup (key 4), **Plugins**, **Load…**.
2. It appears in Setup's Plugins list with its name, kind, version and author. A GLSL error shows there too, with the line of your code it is on.
3. Find it where its kind goes:
   - **effect**: every **+ Add effect** menu, under *Plugins*.
   - **generator**: the pad card's **◇ Generator…** menu (Object tab, with a pad selected), the **◇** that shows on an empty pad under the pointer (or a right-click on an empty pad), and the palette's *Add generator: …*. It goes on the pad like a video.
   - **blend**: every blend menu (Object tab, Layers list), under *Plugins*.
   - **frame**: the Frame card's style menu (Object tab), *Plugin: …*.

The page remembers loaded plugins across reloads (in the browser's storage, like dither patterns). Drop a new version of the same file (same `id`) and it replaces the old one at once, keeping every setting: edit, save, drop, look. The palette (⌘K) has **Reload plugins**. × in the Plugins list removes one.

`plugins/examples/` has one of each kind to copy from: `trails` (effect with feedback), `dot_screen` (two passes and a dither pattern), `plasma` (generator), `soft_add` (blend), `stripes` (frame). `plugins/builtin/` holds the effects Wave, Mirror and Tile and the generators Shape, Gradient, Colour (`solid`) and Dither field, which are built into the page through this same format: read them for colour params, a generator with a pattern, crisp outlines and pixel-sized settings.

## Template

```json
{
  "format": 1,
  "id": "my_swirl",
  "name": "Swirl",
  "version": "1.0.0",
  "author": "Your name",
  "kind": "effect",
  "about": "Twists the picture around its centre.",
  "params": [
    { "id": "amount", "label": "Amount", "min": -10, "max": 10, "def": 2, "anchor": 0, "curve": 2, "unit": "{+v:1}" },
    { "id": "radius", "label": "Radius", "min": 0.05, "max": 1.5, "def": 0.6, "unit": "{pct}" }
  ],
  "main": ["amount", "radius"],
  "glsl": [
    "vec4 effect(vec2 uv) {",
    "  vec2 p = (uv - 0.5) * vec2(uAspect, 1.0);",
    "  float r = length(p);",
    "  float a = p_amount * max(0.0, 1.0 - r / p_radius);",
    "  float c = cos(a), s = sin(a);",
    "  p = mat2(c, s, -s, c) * p;",
    "  return texture(uSrc, fold(p / vec2(uAspect, 1.0) + 0.5));",
    "}"
  ]
}
```

`glsl` can be one string or a list of lines (easier to read and to compare versions).

## Manifest fields

| field | | |
|---|---|---|
| `format` | required | `1`. |
| `id` | required | Lowercase letters, digits and `_`, starting with a letter and not ending with a digit, at most 32 long. It is what settings, chains, lanes and MIDI mappings are saved under, so keep it once people use your plugin. Prefix it with your name to avoid clashes (`dandy_swirl`). It cannot be the name of a built-in effect (`blur`, `wave`, …). |
| `name` | required | What menus and cards show. |
| `version` | required | `major.minor.patch`. Saved chains and arrangements name the plugin as `id@major`. Change the major number when settings no longer mean what they meant. |
| `kind` | required | `effect`, `generator`, `blend` or `frame`. |
| `author`, `about`, `license`, `url` | optional | Text (at most 300 characters). `about` is the card's tooltip. |
| `params` | optional | Up to 40 sliders (below); a colour counts as three. |
| `main` | optional | Up to 4 param ids the effect card shows when open; the rest sit behind its *more*. Default: the first three. A colour counts as one. |
| `glsl` | one of these | Your shader (one pass). |
| `passes` | | Effects and generators: a list of 1 to 4 shaders, run in turn. |
| `feedback` | optional | Effects and generators: `true` gives the plugin a memory, `uPrev` (below). |
| `pattern` | optional | Effects and generators: `true` gives the card (an effect's, or the object's *Generator* card) a dither pattern menu and the shader `uPattern`. |
| `length` | optional | Generators: the clip's length in seconds (1 to 600, default 16): what the pad's region, loops and one-shots count. |

Any other field is refused.

## Params

Each param is a slider in the page: it can be typed into, reset with a double-click, MIDI-mapped (MIDI map mode, M), automated in the arrangement, pushed by an audio band and modulated, all exactly like the built-in sliders. Your shader gets it as a `float` uniform named `p_<id>`.

| field | | |
|---|---|---|
| `id` | required | Lowercase letters, digits and `_`, starting with a letter, at most 24 (`on` and `pat` are taken). |
| `label` | optional | The slider's name (default: the id). |
| `type` | optional | `slider` (default), `switch`, `choice` or `color`. |
| `min`, `max`, `def` | sliders: required | Numbers, `min < max`, `def` between them. |
| `curve`, `anchor` | optional | A curve (1 to 8) makes the travel fine near `anchor` and coarse towards the ends, so a wide range can stay gentle around its resting value (zoom near 1, rotation near 0). The anchor sits at the slider's end if it is `min` or `max`, else in the middle. |
| `integer` | optional | `true`: the shader gets the value rounded. |
| `unit` | optional | How the value reads (below). |
| `def` | switches | `0` / `1` (or `false` / `true`). The shader gets 0.0 or 1.0; the slider reads *on* / *off*. |
| `choices`, `def` | choices | 2 to 16 names, and the index of the default. The shader gets the index as a float (0.0, 1.0, …): compare with `p_mode == 1.0`. |
| `def` | colours | A hex colour, `"#ff8800"` (or `"#f80"`); default white. A colour takes only `id` (at most 22 long), `label`, `type` and `def`. |

**Colours.** `{ "id": "tint", "label": "Tint", "type": "color", "def": "#ff4fa3" }` is one row on the card: its name, its value and a swatch that opens the browser's colour picker. It is kept as three ordinary sliders, `tint_h` (hue, 0..1 shown in degrees), `tint_s` (saturation) and `tint_v` (brightness), labelled *Tint hue*, *Tint saturation* and *Tint brightness*, so each can be MIDI-mapped, automated, pushed by a band and modulated (**HSV** on the row shows them; MIDI map mode and modulate mode always do). Picking a colour sets the three. Your shader gets the colour in RGB, `uniform vec3 p_tint`, and the three floats too (`p_tint_h`, …). The three ids are taken, so no other param can be called `tint_h`.

**Unit formats.** Text with placeholders:

| | shows 0.5 as | |
|---|---|---|
| `{v}` | `0.50` | two decimals |
| `{v:N}` | `{v:1}` → `0.5` | N decimals (0 to 9) |
| `{+v:N}` | `+0.50` | with a sign |
| `{x:N}` | `×0.50` | a factor |
| `{int}` | `1` (rounded) | |
| `{pct}` | `50%` | |
| `{deg}` | `1°` (rounded) | for values in degrees |

Anything else is shown as written: `"{v:1} px"`, `"{v:2} Hz"`, `"{int} steps"`. Typing a value into a slider uses the same units: typing `50` into a `{pct}` slider sets 0.5.

## What your GLSL gets

The page writes `#version`, the precision, the inputs and output, the declarations below and `main()`. You write the function your kind needs (and any helper functions above it). Do not write `main()`, `#version`, `#extension`, `#line` or `#pragma`; keep the code plain ASCII outside comments. GLSL ES 3.00 (WebGL 2): `texture()`, not `texture2D()`; floats need a point (`1.0`, not `1`).

### The function per kind

| kind | you write | |
|---|---|---|
| effect | `vec4 effect(vec2 uv)` | The pixel at `uv` (0..1 across the picture, 0,0 bottom left), from `uSrc`. Keep the alpha (`c.a`) unless you mean to cut the picture out: an object's picture is cut out where alpha is 0, and what is beneath shows. Colour is straight (not premultiplied), 0..1. |
| generator | `vec4 generate(vec2 uv)` | The pixel at `uv`. There is no input. Alpha below 1 lets what is under the object show through. |
| blend | `vec3 blend(vec3 d, vec3 s, float a)` | `d` is what is under the layer, `s` the layer, both straight colour 0..1; `a` the layer's coverage times its opacity. Return the blended colour; the page clamps it and mixes it in by `a` (so `return s;` is Normal). The page's own helpers are there: `lum()`, `setLum()`, `sat()`, `setSat()`, `clipColor()`, `dodge()`, `burn()`, `hardLight()`, `softLight()`, `vivid()`. |
| frame | `vec2 frameStyle(float f, vec2 side, vec2 pos)` | For each cell of the border: `f` is 0 at the clip's edge and 1 at the border's outer edge; `side` is `(-1, 0)` left, `(1, 0)` right, `(0, -1)` top, `(0, 1)` bottom; `pos` is where along the clip the cell is, 0..1 from the top left. Return `(tone, coverage)`: tone 0 is dark, 0.5 the frame's colour, 1 light; coverage 0..1. Both are quantised with the object's frame pattern, so the border stays pixel art like the built-in styles. Frame width, pixel size, colour and shadow are the Frame card's. |

### Standard uniforms

| | type | |
|---|---|---|
| `uSrc` | sampler2D | Effects: the picture coming in (in a later pass: the pass before's output). |
| `uInput` | sampler2D | Effects: the picture the effect was given, in every pass. |
| `uPrev` | sampler2D | With `"feedback": true`: what this plugin's last pass made the step before (black when it is switched on). |
| `uPattern` | sampler2D | With `"pattern": true`: the card's dither pattern (an effect's card's, or a generator's object's). Use `patternLit()` below rather than reading it. |
| `uPatternSize`, `uPatternTiles` | vec2, float | The pattern's tile size in pixels, and its number of tiles (a strip has more than one). |
| `uResolution` | vec2 | The picture's size in pixels of the default 1280 × 720 format, so pixel-sized settings look the same at any output size. |
| `uAspect` | float | Width over height. |
| `uTime` | float | Seconds: the song's time while it plays, a running clock otherwise. |
| `uClipTime` | float | Generators: the time in the clip (the pad's region, speed and loops move it). |
| `uBeat` | float | The beat clock: beats since beat 1, with a fraction (`fract(uBeat)` goes 0 to 1 every beat). |
| `uBar` | float | The same in bars. |
| `uBpm` | float | The tempo. |
| `uBass`, `uMid`, `uHigh` | float | The audio bands' levels, 0..1 (Setup's Audio bands). |
| `p_<id>` | float | One per param (a colour's three: `p_<id>_h`, `_s`, `_v`). |
| `p_<id>` | vec3 | One per colour param: the colour in RGB, 0..1. |

Effects and generators also get these helpers: `luma(vec3)`, `hash(vec2)` (repeatable noise), `fold(vec2)` (folds a coordinate back into 0..1 like a mirror, so nothing smears at the edges), `hueShift(vec3 c, float turns)` and `patternLit(float v, vec2 cell)` (1 where brightness `v` lights at this pattern cell, counted in whole pixels, else 0).

### Feedback

With `"feedback": true` the plugin keeps a picture of its own between frames (float precision): its last pass writes it and every pass can read the one from the step before as `uPrev`. It steps at a fixed 60 a second whatever the display does, as the built-in Feedback does, and starts from black when the effect is switched on. See `plugins/examples/trails.mvplug.json`.

### Passes

`"passes"` is a list of shaders run in turn; each defines `vec4 effect(vec2 uv)` (or `generate`). Pass 2 reads pass 1's output as `uSrc` and the effect's own input as `uInput`. Each pass costs a full-picture draw, so keep it to what you need. See `plugins/examples/dot_screen.mvplug.json`.

## Generators on pads

A generator is a video-free clip. Put it on a pad with the pad card's **◇ Generator…** menu (or the palette's *Add generator*); the pad's object is then like a video's: position, 3D, blend, opacity, look, frame and its own effect chain all work, and so do the region (In / Out on its `length`), Loop, One-shot, Gate, Speed, follow actions, fades and the arrangement. **Ping-pong is not offered** for a generator (it has no frames to cache; a generator can run its clock backwards itself if you want that look). Its settings are the object's own (`o<k>.gen.<param>`), in a *Generator* card on the Object tab: two pads can run the same generator with different settings. With `"pattern": true` that card has a dither pattern menu too (saved as `o<k>.gen.pat`). Pads, the preview and the arrangement show a still of it at 1 s with its default settings, laid over the pads' dark ground (a see-through background shows dark).

**Built-in generators** (`plugins/builtin/`):

- **Shape**: circle, square, rectangle (*Aspect*), triangle, polygon (*Sides / points* 3 to 12), star (points, *Inner* radius), ring (*Inner* is the hole), cross, line, diamond or heart. *Size*; *Thickness* in pixels of the 720 format (0 fills it, above 0 draws an outline inwards from the edge, crisp at any output size); *Rounding*, *Rotation*, *Spin*, *Softness*. *Fill*: one colour, a gradient between *Colour* and *Second colour* (linear at an angle, or radial), a dither between them at a *Dither level*, or a dithered gradient, through the card's pattern in *Dither pixel*-sized pixels. The background is see-through unless *Background* is on (*Background colour*). *Tiles across* / *down* repeat it in a grid (*Stagger rows* offsets every other row); *Move X / Y* slide it (and the grid, wrapping round); *Bass push* swells it with the bass.
- **Gradient**: linear, radial, angular, diamond or reflected, two or three colours (*Middle at* places the second of three), *Angle*, *Centre*, *Scale*, *Scroll* (cycles a second; *Beyond the ends* holds, repeats or mirrors), *Bands* (0 is smooth) stepped hard or dithered through the pattern like pixel art, *Opacity*.
- **Colour** (`solid`): one colour, *Hue cycle* turns it round the colour wheel, *Opacity*.
- **Dither field**: the pattern in big pixels (*Pixel size*) between *Dark* and *Light*, lit by a *Level*, a linear or radial gradient, noise or waves (*Angle*, *Scale*, *Scroll*, *Animate*, *Contrast*, *Bass push*); the level lifts or lowers the others.

## Saving and sharing

- **Chains** save a plugin effect as `{ uid, type, plugin: "id@major" }`. If the plugin is not loaded (removed, or the chain came from another computer), its card stays as a placeholder: *Missing plugin*, holding the effect's place and its settings. Its automation lanes and MIDI mappings wait, hidden and silent, as a removed effect's do. Load the plugin and the effect comes back with all of them.
- **Blend** settings save as `"plugin:<id>"`, never as a number, so they survive other plugins coming and going. While the plugin is missing the layer draws as Normal and its menu says *(not loaded)*.
- **Frame** styles save per object as `o<k>.frame.plugin`; while missing, the built-in style shows.
- **Arrangement files** list the plugins they use (`"plugins": [{ "ref": "trails@1", "kind": "effect", "name": "Trails", "version": "1.1.0" }]`). Opening one with plugins you do not have says which; their lanes wait for them.
- Blend and frame plugins' params are one set for the whole page (`plug.<id>.<param>`), under the plugin in Setup's list.

## Limits

| | |
|---|---|
| file | 64 KB |
| GLSL | 16 000 characters per pass, at most 4 passes |
| params | 40 sliders (a colour is three), choices 16 names (40 characters each), `main` 4 |
| text fields | 300 characters |
| plugins loaded | 48 (besides the built-in ones) |

## Testing tips

- Keep Setup open in one window and the picture in another (Output window, key O): drop the file, see the result, fix, drop again. Settings stay across reloads of the same id, so you can tune one slider while you edit.
- A compile error names the line of *your* code (`GLSL error, line 7: 'p_amout' : undeclared identifier`) and shows that line. Errors after your last line usually mean the required function is missing or has the wrong signature.
- Check edges: `uv` outside 0..1 reads whatever the texture's edge mode gives; `fold()` keeps it mirrored and seamless.
- Check alpha: an effect on an object that returns `vec4(c.rgb, 1.0)` fills in a clip that was cut out.
- Map a knob to a param (MIDI map mode, M, then click the slider and turn) to find the ranges that feel right, then put them in `min` / `max` / `curve`.
- The page's tests load every example as a dropped file and check its pixels (`tests/smoke.py`, `PLUGIN_CHECKS`); with Chrome and ffmpeg installed, `CHECK_GROUPS=PLUGIN_CHECKS python3 tests/smoke.py` runs just those.
- Built-in plugins live in `plugins/builtin/`. After editing one, run `python3 tools/bundle_plugins.py` (a page opened from a file cannot read JSON files by itself, so they reach it bundled in a script).
