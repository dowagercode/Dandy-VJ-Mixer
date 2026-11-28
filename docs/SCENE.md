# Scene model: clips as objects in 3D space

Agreed with Dandy 2026-11-26. Replaces the four fixed channels.

## What the user asked for

- No channels: every clip plays in one video space.
- **Slots**: each pad owns exactly one object. Pressing a hidden slot shows it, playing from its region start. Pressing a showing slot hides it. Shift-press restarts it without hiding.
- **True 3D**: a perspective camera, objects as textured planes with position X/Y/Z, rotation X/Y/Z and scale. Depth decides what covers what.
- **Frames**: pixel-art borders around objects, *generated* from the dither styles: the same patterns and pixel size as the Dither effect, so they look native.
- **Record direct video out**: record the live output as you perform, separate from the arrangement export.
- **An intuitive way to move objects in the space.**

## Object (one per pad that has a clip)

- **Stable id:** `o<k>`, allocated once (a monotonic counter saved with the pads) and stored on the pad as `p.obj`. It travels with the pad's contents on Sort A–Z.
- **Param ids:** `o<k>.` + `x y z rx ry rz scale opacity` (sliders, MIDI-mappable, automatable).
- **Look:**
  - blend (choice)
  - `fade` (show/hide transition time, 0–4 s)
  - bright / contrast / sat / hue (the old clip-card controls)
  - `speed`
- **Frame:**
  - `o<k>.frame.on`
  - `frame.style` (choice: Solid, Bevel, Dither edge, Glow edge, Double)
  - `frame.width` (in frame pixels)
  - `frame.px` (pixel size; default = the mix Dither's pixel size)
  - `frame.pat` (a dither pattern: built-in or loaded, as in Dither)
  - `frame.hue` / `frame.light` (colour)
  - `frame.shadow` (dithered drop shadow amount)
- **Effect chain:** each object has its own chain, effects target key `o<k>` (generalise effects.js's `c\d` target regex to `c\d|o\d+`). New objects start with an empty chain, unlike the old channels' Feedback + Dither, so a fresh clip looks clean. "+ Add effect" works as now.
- **Defaults:** the clip's aspect is kept. A new object appears at the centre, z = 0, scale 1, filling the frame height exactly with the default camera, so one clip alone looks like it does today. Each new object shown gets a small z offset (−0.02·n) so new ones land in front and nothing z-fights. *(Superseded 2026-11-27 by Layers below: every object starts at z = 0 and the layer order decides.)*
- **Saving:** pads already save region, mode, after, loops and note. The object's sliders live in params (saved). Clearing a pad forgets its object's params, chain and lanes (with undo for lanes).

## Rendering (fx.js)

- **Per visible object:** video → adjust → object chain → **frame pass** → object texture (RGBA, premultiplied).
  - The object buffer is sized to the clip's aspect, capped at about 960 px on the long side, to keep the GPU cost in check with many objects.
  - Cap how many objects render at once, for example 12; the oldest beyond that are hidden with a status note.
- **Frame pass:** extends the texture outward by `width` frame-pixels on a pixel grid of size `px`. Inside the border band it computes a style value (bevel: lit top-left / shadowed bottom-right; Dither edge: a gradient from the frame colour to transparent across the band; Glow edge: brightness falling off). It then quantises that value with the chosen dither pattern's threshold matrix (reuse dither.js's pattern textures), so the border is crisp pixel art with no smoothing. A shadow is a dithered dark copy offset down-right on the back.
- **Composite:**
  - Sort objects back to front by view-space depth (centre point).
  - Draw each as a quad (two triangles, or a subdivided grid only if needed) with an MVP matrix into the mix buffer.
  - Normal blend uses GL premultiplied alpha blending. The other blend modes (Resolve's composite modes: README, "Blend modes"; `QUADBLEND` in fx.js, one branch per mode) use a ping-pong: copy the current composite, then draw the quad with a shader that reads the destination at gl_FragCoord. That costs one copy per non-normal object only. Matte layers (Alpha, Inverted Alpha, Lum, Inverted Lum) draw into a matte buffer instead of the mix (cleared to 0, or 1 when inverted, then the quad); Foreground layers above draw with normal blending, their coverage times the matte at the pixel (no copy). Chroma key (mode 32) keys the object's chain output into its own buffer before the frame pass, then draws normally. Saved indices: 0..6 as before, the new modes appended (clips.js `BLENDS`).
  - The background is black (later: a pattern or the old three-dots idle picture when nothing is shown).
  - The mix chain then runs over the composite as now (Feedback on the mix gives 3D trails).
- **Camera:** params `cam.x cam.y cam.z cam.yaw cam.pitch cam.roll cam.fov` (all mappable and automatable), plus orbit-around-target state. The default looks straight down −Z, positioned so a z = 0 plane of height 2 units exactly fills the frame at the default FOV (40°). Near/far planes are generous (0.05–2000; see "Output format and Fit").
- **Fades:** show and hide use the object's fade time as an opacity ramp (it can be a scale or "drop-in" later). Clip replacement on the same slot (Load…) cross-dissolves inside the object as the old fade code did.
- **Picking:** CPU-side ray versus quad for every visible object, from the camera matrices, for clicks on the picture. The result is the nearest hit plus UV.

## Moving objects (the "intuitive" part)

On the picture (Perform and Arrange modes):

- **Select:**
  - Click an object to select it. It gets a thin outline in a selection colour, drawn as an overlay, never into the output, the Output window or recordings.
  - Click empty space to deselect.
  - Tab / Shift-Tab cycles through visible objects.
- **Drag** moves the object in the plane facing the camera (screen X/Y), staying at its depth. It's the most natural.
- **Depth:**
  - Scroll wheel over the selected object pushes it away or pulls it closer (z along the camera's view axis).
  - Shift-drag up/down also does depth.
- **Rotate:**
  - Alt-drag rotates like a trackball (horizontal → yaw / ry, vertical → pitch / rx).
  - Alt-scroll does roll (rz).
- **Scale:** corner handles on the selected object's outline (drawn in screen space at the projected corners); drag to scale uniformly.
- **Snapping and keys:**
  - Snapping (src/snap.js, README "Snapping"): the selection's screen box snaps to the picture, other objects, equal gaps and the grid; turns near 15°, scales near round factors. ⌘/Ctrl while dragging bypasses it; with Snap off, ⌘ snaps to a grid of 0.25 units and 15°.
  - Double-click an object to reset its transform.
  - Arrow keys nudge X/Y, Shift+arrows nudge Z, [ ] roll.
- **Camera:**
  - Drag on empty space orbits the camera around the scene centre.
  - Right-drag or two-finger-drag pans.
  - Wheel on empty space dollies.
  - A "Camera" reset button.
  - A small view cube or "Front / Top / Side / Reset" buttons in a corner overlay.
- **Overview map:** in the inspector's Object card, a small top-down **map** (X across, Z up the card) shows every visible object as a coloured line (its width = scale, angle = ry) and the camera as a wedge. Drag a line to move it in X/Z, drag its end to rotate. That makes depth easy without fighting perspective.
- **Push 2:** with an object selected, the encoders over the screen are X, Y, Z, RX, RY, RZ, Scale, Opacity, and the Push screen shows those eight. The current encoder layout moves to a "Scene" page: upper buttons 7/8 switch pages. Pads are slots (Session layout, as now). Lights: a showing slot is bright in its object's colour; a hidden one with a clip is dim.
- **All moves are param changes**, so MIDI-map, automation recording and pickup work for free. Arrangement recording writes them while armed.

## Pads, scenes, inspector

- **Pad modes, reinterpreted for slots:**
  - Loop: shows and loops; another press hides.
  - Ping-pong: shows and plays the region forward, then backward, then forward…; another press hides. The backward half is drawn from a GPU frame cache filled while it plays forward (fx.js: 150 MB across objects, up to 300 frames each, scaled to fit); a region too long for it seeks back instead. Follow actions count one there-and-back as one loop.
  - One-shot: shows, plays once, then hides (or holds the last frame; a pad option "End: hide / hold").
  - Gate: shows while held, hides on release.
  - Follow actions stay ("after N loops: show next pad (and hide this)…").
- **Scene ▶** shows every slot in the row and hides slots showing from other rows (Live-like); a modifier adds without hiding.
- **Stop all** hides everything.
- **Gone:** the 4 channel strips, the crossfader, Bypass and Solo. Layer order is gone too, since depth replaces it.
- **The inspector's tabs** become **Mix · Object · Camera**:
  - Mix: the mix chain and Output.
  - Object: the selected object, holding the Pad card (region handles etc.), a Transform card (X Y Z RX RY RZ Scale Opacity plus the map), a Frame card, a Look card (blend, fade, colour, speed) and then its effect chain.
  - Camera: the camera sliders and view buttons.
- **The breadcrumb** reads "Object 3 · clipname.mp4 › Frame".
- **Colours:** each object gets a colour from colours.js by slot (cycled), used on its pad, its outline, its map line and its arrangement track.

## Arrangement

- **Tracks:** one per object that has blocks, or is visible, or was ever recorded, in pad order, named "<pad number> · clip name" with the object colour.
- **Blocks** (they keep `{ ch→obj, start, end, clip, offset, rate, loop, in, out }`, with `obj` replacing `ch`) = when the object is shown and what its clip does. Gaps are hidden. A ping-pong block adds `pp: true`: pos() folds its time into in..out..in, and its offset is a phase along that there-and-back (in .. in + 2L), so cutting a block keeps its direction.
- **Lanes:** `o<k>.*` and `cam.*` are lanes as now. A dragged block takes its object's lanes along, as it takes channel lanes now.
- **Drag to timeline** (built earlier): dropping a pad on a track or on empty space below the tracks puts its block on that pad's object track (creating the track).
- **Migration:** arrangements and saved state from the channel version load best-effort. Old `ch` blocks go to the object of the first pad holding that clip; old `cN.*` lanes are dropped with a status note. Saved pads get objects allocated.

## Record output

- A **● Rec out** button in the top bar (and key Shift-R, palette "Record output", MIDI-learnable) records the main canvas live via MediaRecorder at 60 fps (reuse export.js's type list and download code), until pressed again.
- **Audio:** a Setup choice:
  - Song file (as export does), the default when a song is loaded.
  - An audio input device (getUserMedia with a deviceId list), for recording Live's output through BlackHole / an interface loopback.
  - None.
- **While recording:** a red blinking light with the elapsed time. The selection outline and handles are never in the canvas (they're DOM/SVG overlays or a separate canvas), so recordings are clean.
- **Output:** files named `<song or "mixer">_live_<yyyy-mm-dd_hh-mm>.mp4`.

## Layers: 2D and 3D (2026-11-27)

Asked for: "use the 3D layout in a 2D restricted mode, working the same as before in terms of layers, then able to break out into 3D", and blend modes no longer buried. Built as After Effects' per-layer 3D switch (`src/layers.js`).

- **Stack order:** opt `scene.order`, every object id, bottom first. A newly shown object goes on top; restacking is a person's action: the Layers list (▲ ▼, drag ⠿) or the palette / MIDI buttons `layer.front`, `layer.forward`, `layer.backward`, `layer.back` for the selected object. Not recorded in the arrangement.
- **3D switch:** opt `o<k>.3d` (0/1), also a button of the same id (learnable, lit when on) and an arrangement toggle lane ("Object 3 3D"), so a layer can break out into 3D at a point in the song. `layer.3d`, `layer.all2d`, `layer.all3d` act on the selected / every object.
- **2D layer:** drawn with X, Y, Scale, Rotate Z and Opacity only, through the *default* camera at z = 0 facing it, whatever the camera does. So it is pixel-identical to a 3D layer at z = 0, rx = ry = 0 under the default camera, and flipping 3D on with the camera untouched does not move it. Its Z, Rotate X and Rotate Y are kept, unused (greyed in the Transform card: "turn on 3D to use").
- **Composite (fx.js `stack()`):** the stack back to front; each run of consecutive 3D layers is one group, sorted by centre depth through the camera (ties keep the stack order) and drawn at the group's place. Blends, frames and shadows work the same for both (a 2D layer's frame cells use the default camera's depth).
- **Picking (scene.js):** from the top of the stack down. A 2D layer hit wins at once; a 3D group's hits are compared by ray distance, nearest wins; nothing in a group, go on down.
- **Moving a 2D layer:** drag moves X / Y (Shift-drag too, there is no depth), Alt-drag turns it about its centre (Rotate Z, ⌘ snaps 15°), corner handles scale, **Shift-wheel scales** (the plain wheel does nothing to it, so scrolling over the picture never moves a flat layer in depth), arrow keys nudge X / Y and Shift+arrows nudge ten times as far (never Z). Outline and handles are the flat quad.
- **Map:** shows 3D layers only; 2D ones are listed under it as "Flat (2D, not on the map): 1, 3". The Camera card says the camera moves 3D layers only; Front / Top / Side frame the 3D layers only.
- **Object tab:** Blend and Opacity sit above the cards, always open. Transform starts with the 3D switch. Look keeps Fade, colour and speed.
- **Layers list** (Clips pane, under the grid): the objects showing plus the selected one if hidden (dimmed, so its eye brings it back), front on top: colour chip, pad · clip, eye (= the slot toggle), blend, opacity (the same `o<k>.opacity`, learnable in map mode), 3D, ▲ ▼, grip. A row click selects its object. Head: All 2D, All 3D.
- **Defaults and migration:** new objects are 2D at z = 0. A saved object without the switch becomes 3D if its Z, Rotate X or Rotate Y differ from the defaults (a Z the old default gave, 0.02·n up to 0.5, counts as default and goes back to 0), else 2D. A save without `scene.order` starts from depth through the current camera, nearest on top.

## Output format and Fit (2026-11-27)

Asked for: "allow output window controls (16:9, 9:16, square, etc, that also save file in that format) When altered, don't change anything about the clip arrangement. But also allow a 'fit arrangement to screen' option. And make the limits for translation tools to extend farther in both directions."

- **Format** (`src/format.js`, the Mix tab's Output card): aspect 16:9, 9:16, 1:1, 4:5, 4:3, 21:9 and size 720 / 1080 / 4K on the short side, the long side capped at 3840 (21:9 4K is 3840 × 1646), even numbers. Opts `out.aspect`, `out.res`; the default 16:9 720 is the old 1280 × 720. `fx.resize(w, h)` resizes the canvas, the mix buffer, its copy and scratch buffers; Feedback pairs follow on their next pass (pairFor checks the size); object buffers follow on their next upload (`bufferSize` is as high as the picture's short side, at most 1440, the long side capped at the picture's). The Output window (object-fit: contain), Record output and Export capture the canvas, so they follow; the Push screen's picture is letterboxed into its 240 × 135.
- **Stage:** the canvas is sized in CSS to fit the stage (letterbox / pillarbox, never stretched); the stage is very dark grey around it (black in fullscreen), so the picture's edge shows. Picking and the overlay work from the canvas rectangle and its real aspect.
- **Projection rule: the field of view covers the short side.** `space.halfTan(fov, aspect)` is tan(fov/2) for aspect ≥ 1 and tan(fov/2) / aspect below 1. So landscape formats keep the vertical field of view (a centred object keeps its centre and its height on the picture, a 2D layer at default fills the height), and portrait formats give it to the width. Then the square in the middle of the picture shows the same part of the world in every format, and nothing jumps in scale when switching: 16:9 → 1:1 crops the sides, 1:1 → 9:16 adds above and below. Keeping the vertical angle in portrait instead would blow everything up 3.2× when going 16:9 → 9:16 and show a sliver of a 16:9 clip. In 9:16 a default 16:9 layer spans the width, a little over half the height (9/16); Fit fills the frame with it if wanted.
- **Nothing in the scene changes** with the format: no object, layer, camera or opt value is touched (tested). 2D layers keep "a default layer is 2 units high at z = 0 through the default camera"; it fills the short side's square.
- **Pixel units:** pixel sizes stay in pixels of the 720 format: the Dither's cell and a frame's Pixel size are multiplied by short side / 720, and effects get `uRes` divided by it (blur radii, edge widths, scanlines), so 1080 and 4K look like 720, only sharper.
- **Fit arrangement to screen** (`scene.fit()`; the card's button, palette action, button id `out.fit`): everything showing, 2D and 3D, is projected (all four corners of each, frame included) and the picture box they cover is mapped onto the picture less a 5% margin each side by one screen-space scale k about one point plus a shift. A 2D layer: x, y moved and scale × k on the flat camera. A 3D layer: in camera space it keeps its depth d; its centre's across and up coordinates go to k·(a − cx·d·tan·aspect) and k·(b − cy·d·tan), scale × k. That is exact for centres and for layers facing the camera, close for turned ones, so the pass repeats (up to 6 times) until the box fits. The camera never moves (it would not move 2D layers, and moving objects keeps "a person's move of the object params"). A 3D layer with a corner behind the camera is first brought along the view axis to the default distance (or its own size) in front. Values are clamped to the sliders' ranges. All of it is P.set, so an armed arrangement records it, as any hand on the sliders; **Undo fit** puts back the last Fit's values (one step; there is no general undo for sliders).
- **Translation limits:** object X, Y −16..16 (curve 2), Z −32..16 (curve 2.2); the anchor stays 0 at the middle of the slider and the travel near 0 is as fine as before or finer. Values are saved as values (params and lanes), so saved ones mean the same. Camera X, Y ±50 (curve 2.2), Z ±100 (curve 2.6, anchored at the default distance), so Top / Side, which back off to see every 3D layer (by the narrower way across the picture), can reach the larger space. The map already fits whatever is showing.
- **Behind the camera:** near plane 0.05, far 2000; the GPU clips quads in homogeneous space, so an object crossing the near plane is cut cleanly and one behind draws nothing. Picking only takes hits in front (t > 0); the outline is hidden while any corner is behind.

## Multi-select and groups (2026-11-27)

Asked for: "allow for multi select (shift click) that can move entire groups, or even cast a 'group objects' to a sub group that can have its own effects, translation, etc".

**Selection** (`layers.js`: `selection()`, `select(ids, primary)`, `toggle`, `movers()`):

- `{ ids, primary }`. The primary layer is what the inspector shows while it is alone; an object as primary is also clips.js's selected object (its pad card), and the selection follows clips.js whenever a pad, Tab or a row selects an object there.
- Shift-click on the picture or on a Layers row adds or takes away (on release; a Shift-drag on a 3D layer is still depth). Shift-drag on empty picture space draws a rubber band: every top-level layer whose box on the picture meets it joins the selection. A plain drag there still orbits. Esc or a click on empty space empties it.
- A press on a layer that is in the selection drags the selection; on one that is not, it selects that one alone first (as before). A click without a drag on one of several selected selects it alone.
- **Moves act on the movers** (the selection less anything inside a selected group), each on the picture as its own transform allows, then put back into its own params through its parents (`compose(inverse(parent), T)`), so the same gesture works at any depth of groups:
  - drag: each follows the pointer at its own depth (2D on the picture, 3D in the plane facing the camera), ⌘ snaps each one's move to 0.25;
  - handles (on the dashed box round the selection), Shift-wheel: a scale about the box's middle on the picture, each 3D layer keeping its depth (Fit's screen scaling), exact for 2D layers and for 3D layers' centres;
  - Alt-drag, Alt-wheel, [ ]: a turn about the box's middle on the picture (each one's place turned in the plane at its depth, its orientation about the view axis). **Mixed selections** turn this way too. When every mover is 3D, Alt-drag is a trackball instead (across: about the camera's up axis, up / down: about its right axis), about the movers' centre in the space;
  - Shift-drag and the wheel: depth for the 3D ones, the 2D ones stay;
  - arrows: X / Y for all (2D ones ×10 with Shift, 3D ones in Z with Shift+↑ ↓).
- One top-level layer alone keeps the one-object code exactly as it was (Euler adds for its trackball, its own centre), so nothing changes for anyone who never selects several.
- **The Selection tab** (inspector target `sel`, under the Object tab): names, Group, Select none; Blend, Opacity, 3D (lit all 3D, dashed some), Frame On and Style, Fade / Brightness / Contrast / Saturation / Hue / Speed; frame and look act on the objects in the selection (inside selected groups too). A setting where the layers differ shows "—" (a menu's "—" entry, a slider's value) until it is set; setting it sets every one. A map of the selection: drag a bold line to move them all in X / Z, an end to turn them about their centre.

**Groups** (`groups.js`):

- Id `g<k>` from opt `groups.next`. Saved as opt `scene.groups`: `{ g1: { members: [ids, bottom first], anchor: [x, y, z] } }`; opt `scene.order` is now the top of the tree (objects and groups). Old saves have no groups and an order of objects only, which is a tree of one level: they load unchanged.
- Params `g<k>.x y z rx ry rz scale opacity` (sliders with the objects' ranges; X, Y, Z default to the anchor), opt `g<k>.blend`, opt and button `g<k>.3d`, button `g<k>.reset`, effect target `g<k>` (effects.js's target pattern is now `[og]\d+`). All learnable and automatable; their lanes are named "Group k X". A group has no clip, so no block track in the arrangement: it is automated by its lanes.
- **Making one** (⌘G / Ctrl-G, the Layers head's Group, palette "Group objects", button `layer.group`): the movers that share the primary's list; the group takes the place of the topmost of them. Its anchor is the middle of their X, Y (Z of the 3D ones); it is 3D if they all are. Nothing else is written, so the picture does not change (tested pixel for pixel). At most 4 deep (a group of groups of groups of groups).
- **Transform:** members' world = T(x, y, z) · R(ry, rx, rz) · S(scale) · T(−anchor) · member. A 2D group uses its X, Y, Rotate Z, Scale only. A 2D member takes only the group's 2D part (it has no depth); a 3D member the full one (a 2D group's 2D part is applied in world space).
- **Rule: pass-through vs flattened.** Flattened when an effect in its chain is on, or its blend is not Normal, or its opacity is under 100% (99.9%): those need the members as one picture. Otherwise pass-through: the members are inlined into the stack at the group's place, each with its composed transform, and take part in depth sorting with the layers around (a run of 3D layers can go across the group's edge).
- **Flattened** (After Effects' pre-compose, `fx.js` `composite()`): a picture-sized buffer per group, cleared to transparent; the members (and nested flattened groups, first) are composited into it with the same code as the mix (stack order, 2D in place, 3D runs sorted, blends over a premultiplied backdrop, mattes scoped to it). With an effect on, it is unpremultiplied and goes through the group's chain as an object's picture does; then it is drawn as one quad, a card exactly the size of the picture at z = 0 through the default camera, moved by the group's transform (with the anchor taken out), with its blend and opacity. So a flattened 2D group at rest is pixel-identical to its members drawn in the scene. Inside a 2D flattened group 3D members are seen through the real camera; inside a 3D one, through the default camera, and the card is then in the space (switching a group's 3D on with the camera untouched moves nothing). The non-normal blend shader now composites over a backdrop with alpha (W3C: the layer as it is where the backdrop is empty), identical to before over the opaque mix.
- **Picking and outlines** use where each object ends up on the picture (`resolve().eff`); a flattened group is one layer in the stack for picking (what is hit inside it is the answer, a 3D group's competing by distance). A group's outline is the box round its objects showing (their quads faint inside it). Approximation: a 3D member inside a flattened group whose transform is not at rest is outlined as if its transform applied in the space.
- **Selecting inside groups** (the convention of Figma and Illustrator): a click picks the top-level layer the object is in; once something inside a group is selected, clicks pick among that group's members (the level of the selection). Double-click goes in one level (the member under the pointer); on an object already selected, it resets its transform as before. Alt-click (no drag) selects the object itself at once; Alt-drag still turns.
- **Ungroup** (⇧⌘G, the group's Ungroup, palette, `layer.ungroup`): the members take the group's place in its list; for each, own params := the group's part for it composed with them (a flattened 3D group's 2D members become 3D, since they were on its card in the space); its opacity is multiplied into theirs. The group's params, chain, buttons and inspector go. With the group at rest that is exact; otherwise the same up to rounding (tested on a moved, turned and scaled group).
- **Pads still show / hide their own objects.** A group with nothing showing draws nothing (and is not drawn as an empty picture). A group left empty (its pads cleared) goes.
- **Layers list:** a folder row (bold, ▾ / ▸ folds, saved as opt `layers.fold`) with its blend, opacity, 3D and ▲ ▼; its members indented under it. Restacking (▲ ▼, the grip, the palette's layer actions) moves a layer among the layers of its own list.
- **Fit** treats each top-level layer as one (a group about its pivot, scaled as a whole); the bounds are of every object showing, through its groups. Undo fit as before.
- **Cropped to the frame:** a flattened group's picture is the size of the output, so what of its members lies outside the frame is cut off at the card's edge (as a pre-comp is cropped to its comp); turning or shrinking the group shows that edge. Pass-through groups are not cropped.
- **Not done:** a group's own frame (the spec made it optional), Chroma key as a group's blend (draws as Normal), dragging a row into or out of a group in the Layers list (group / ungroup instead).

## Shapes: 3D canvases and imported models (2026-11-27)

Asked for: "also ability to do 3d canvases and import simple 3d shapes". Built as: an object's picture (video or generator, after its own effect chain) can be mapped onto a real solid instead of the flat card (`src/mesh.js`; drawing in `fx.js`).

- **Per object:** opt `o<k>.shape`, an index into Flat (0, default), Cube, Sphere, Cylinder, Cone, Torus, Curved screen, Plane grid, Model (8). Opt `o<k>.shape.model` (the model's file name) and `o<k>.shape.proj` (a model without UVs: 0 box, 1 sphere, 2 planar). Sliders `o<k>.shape.` `bend wave wfreq wspeed light laz lel amb shine back wire wirew` (learnable, automatable, modulated). Button `o<k>.shape.next` (learnable: the next shape; Model only once one is set). The shape is a choice lane in the arrangement (arrange.js `kind`), recorded as the blend is. Clearing a pad forgets them all.
- **Geometry:** every shape fits the box −1..1 (2 units, as a card is 2 high at scale 1), centred; a mesh is non-indexed triangles, 9 floats a corner (position, normal, uv, a crop flag), built once and kept in a VBO + VAO per geometry on the GPU (dropped after 15 s unused). Cube faces and caps show the picture's middle square (the crop flag: never stretched); cylinder, cone and torus wrap it twice around (once would stretch a 16:9 picture ~1.8×), the sphere once (equirectangular). Curved screen and Plane grid share a 96 × 54 grid stretched to the picture's aspect, waved and bent in the vertex shader (Bend: the arc's angle, up to ±180°; positive brings the edges towards the camera), so their sliders cost no CPU. Winding is made counter-clockwise from outside when the primitives are built.
- **Drawing (fx.js `drawMesh`):** the object's picture (o.out: frames are skipped) is sampled at the surface's uv; lit with Lambert + ambient and Blinn-Phong highlights from a world-space direction (Light across / height), back faces lit from their own side; then the same blend code as a card: Normal / Foreground / Chroma key through GL blending, the other modes through a copy of the composite and the blend shader (plugins too: a mesh variant of each blend program is compiled on first use), matte modes into the matte. The picture shaders are reused by text: `meshify()` swaps `texture(uTex, vUv)` for `meshTex()`.
- **Depth:** one depth renderbuffer (the picture's size) is attached to whatever is being composited into (the mix, or a flattened group's picture). A shape draws a depth-only pass, then its colour where it is nearest (LEQUAL), so each pixel is written once: self-occlusion is right and opacity and every blend act on the whole solid as on a card. The wireframe skips the depth-only pass (its far edges show through) and discards everything off the edges (barycentrics from `gl_VertexID % 3`, `fwidth`, so lines are crisp at any distance; Wire width in 720-format pixels). Back faces hidden = GL face culling.
- **Across objects:** the stack's 3D runs are still sorted back to front by centre depth. A run that holds a shape clears the depth buffer as it starts and every layer in it is depth tested and written, cards too (their fully clear pixels discarded, so a card's transparent parts do not hide what is behind; each card gets a growing polygon offset so cards at the same depth still stack in the run's order instead of fighting). So a card through a cube, or two intersecting solids, cut through each other correctly. Runs without a shape never touch the depth buffer and draw exactly as before (tested: hashes of 2D, 3D, blended and matte scenes are identical to the commit before shapes). **Limits:** half-transparent pixels of a card or solid write depth like opaque ones, so something drawn after it and behind it is hidden there; a see-through solid shows the backdrop through its front, not its own far side; a matte-mode solid has no depth (its coverage is the most of its front faces, MAX blending, MIN when inverted).
- **2D and 3D:** choosing a shape (the menu or Next) switches the layer's 3D on, since a solid is made to be turned. Switched back to 2D, it is still drawn as a solid, through the default camera at z = 0 facing the picture (a 2D layer's Rotate X / Y wait as always), its depth cleared just before it, and it stacks by the layer order like any 2D layer.
- **Frames:** not drawn on shapes (hidden, the simpler choice; the frame card stays and comes back with Flat). The card says so.
- **Picking and handles** use the shape's box: its half width and height (the grid's at the picture's aspect) on the plane through its centre, as for a card. A good approximation for clicks; the outline is that rectangle, not the solid's silhouette.
- **Models (mesh.js parsers, no libraries):** `.obj` (v / vt / vn / f, polygons fanned, negative indices; missing normals made smooth over shared positions), `.stl` (binary by its exact size, else ASCII; faceted normals), `.glb` and `.gltf` with embedded (data: URI) buffers (the default scene's nodes with their transforms, triangle primitives: POSITION, NORMAL, TEXCOORD_0 (v flipped), indices of any type; normals through the node matrix, renormalised). Ignored: materials and textures (also glTF's base colour texture), skins, morphs, animation, cameras, external .bin files (refused with a message). At most 200,000 triangles and 64 MB; over that the file is refused with "This model has N triangles; at most 200,000 …". Centred and scaled so its longest side is 2. With UVs they are used (wrapping); without, Box (per face by the dominant normal axis, square-cropped), Sphere (from its centre) or Planar (front) projection, computed per pixel from the object-space position so there is no seam smear.
- **Storage:** models are kept in IndexedDB (`mv.models`, by file name; a file of the same name replaces it), loaded and parsed at start (`MV.mesh.ready`). Video files are not stored at all (they must be loaded again after a reload); models, being small enough, are. New keeps them (like plugins). The Shape card lists them, Load model… adds one, Forget removes one. Dropped files: on a pad → its object; on the picture → the object under the pointer; elsewhere → the selected object. A missing model (another computer) draws the object flat, and the card says "not loaded here".
- **Arrangement files** carry `models: [names]` (the ones the objects use), as blocks name clips; opening one with models not loaded here says which.
- **Not done:** Push 2 has no Shape control (MIDI learn on Next and the sliders covers controllers); the Selection tab has no Shape row; glTF base-colour textures; mipmaps (a far solid's picture can shimmer, as a far card's can); per-object anti-aliasing of the solid's silhouette (the canvas has no MSAA).

## Order of work

1. Record output (small, independent).
2. Object model + 3D compositor + frames, replacing channels (fx.js, clips.js, effects.js targets, params).
3. Moving objects: picture interaction, overlay, Object/Camera inspector, map.
4. Arrangement on objects + migration; Push/MIDI pages.
5. README and tests throughout: smoke tests must pass with no page errors at every step.

## Status (2026-11-26, steps 2 and 3)

**Done.**

- Step 2: the four channels are gone. Pads are slots, each with one object (`src/clips.js`); objects are drawn by a WebGL 3D compositor (`src/fx.js`) with the camera and matrices in `src/space.js`. Per object: adjust, its own effect chain (target `o<k>` in `effects.js`, empty to start), the frame pass, then a textured quad through the perspective camera, sorted back to front, premultiplied; non-normal blends ping-pong through a copy. Frames are generated in the frame pass from the dither patterns (five styles, pixel grid, dithered shadow). The mix chain runs after the composite. Render cap 12.
- Step 3: `src/scene.js` holds the camera sliders, picking, the mouse and keys on the picture, the SVG overlay (outline and corner handles, never in the canvas), the Front / Top / Side / Reset buttons (on the picture and in the Camera card) and each object's top-down map. The inspector's tabs are Mix · Object · Camera.
- Arrangement (part of step 4, kept working): blocks are keyed by `obj`; a track per object (has blocks, is showing, or had a track this session), in pad order, named "<pad> · <clip>" in the object's colour, plus a "+ track" row to drop a pad on; lanes `o<k>.*` and `cam.*`; a dragged block takes its object's lanes; old `ch` blocks and `cN.*` lanes are migrated / dropped with a note. Clearing a pad removes its blocks and lanes (Undo brings them back; the lanes then wait hidden, as an effect's do).
- Push 2: pads are slots (Session layout as before), lit bright in their slot's colour while their object shows, dim while hidden. The lower buttons are OBJECT (1), CAMERA (2) and MIX (5).

**Decisions where the spec was silent.**

- Object buffers are as high as the picture (720 px), long side capped at 1280, instead of "about 960": then one 16:9 object filling the picture is drawn pixel for pixel, exactly as a clip was. A buffer only exists while needed (one per object, plus scratch buffers once it has effects, plus the frame buffer while a frame or shadow is on).
- New objects land *in front*: object n gets z = +0.02·n (capped at 0.5) when created, not −0.02·n; with the camera on +Z, a larger z is nearer. Double-click / Reset puts z back to that value.
- The frame is part of the object (changed 2026-11-27, "frames should keep their size and shape when translating in 3 space"): its Width, Pixel size and shadow offset are in the object's own pixels, so a frame shrinks with distance and scale and foreshortens when turned exactly as the clip inside it, keeping its proportions. Pixel size is set so that at scale 1, z = 0 and the default camera (and so on any 2D layer at scale 1) frame pixels are the same size on screen as the mix Dither's, as before. The framed texture is sampled nearest, so cells stay crisp (no mipmaps; far away they can alias). Default frame: off; style Bevel, width 3, pixel size = the mix Dither's, colour = the slot's colour.
- Colours: an object takes its pad slot's colour (the four colours cycled by grid column), so it changes colour if Sort A–Z moves it to another column.
- A first clip dropped shows by itself only while nothing else is showing (so a first drop shows something, but a batch does not fill the picture).
- One-shot: a press while it plays starts it over; a press while it holds its last frame (End: hold) hides it. End: hide is the default.
- Follow actions pick among all pads in reading order (there are no columns any more); "show the next pad and hide this one".
- Launch quantise: a press waits as before, one per object (`obj.<id>`); whether it shows or hides is decided when it fires.
- Shift-press on a pad restarts it (the spec), so "select without playing" moved to the pad's number corner only.
- Scene ▶ restarts the slots of its row that already show; Shift-▶ adds the row without hiding the others.
- Show and hide under the arrangement cut (no fade), as layers going blank did.
- Front / Top / Side look at the orbit point from the current distance, or further back if needed to see every object showing (from right above at the same distance, objects stand edge on and spread in depth, so the view would mostly be empty).
- The wheel over any object (not only the selected one) moves it in depth, and selects it. Overlay and view buttons show in Perform and Arrange only (not Stage or fullscreen).
- The map moves only its own card's object (others are drawn faint), so the card never switches under the hand.
- Tab / Shift-Tab cycle objects only when the focus is on the page or the picture, so Tab still moves between controls.
- The idle three-dots picture still shows whenever no object is drawn.

**TODO.**

- Push 2 encoder page for the selected object (X Y Z RX RY RZ Scale Opacity) with upper buttons 7/8 switching to a "Scene" page; the screen still shows the old Scene / Pad / Tempo / Beat page.
- Arrangement step 4 proper: block colours per object (blocks still use the clip's hue), "ever recorded" tracks kept in the saved arrangement, moving a block between tracks.
- Two-finger trackpad pan (right-drag and middle-drag pan now), a view cube.
- Frame styles are drawn with a rectangle silhouette: a frame and shadow ignore a Luma-keyed object's cut-out shape.
- Mipmaps for far-away objects (they can shimmer when small).
