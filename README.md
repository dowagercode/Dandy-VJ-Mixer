# Music Video Engine

An engine for making music videos for Dandy's songs: a psychedelic feedback video mixer you can perform live, plus a story/scene builder that follows the music. Design agreed in the 2026-11-11 brainstorm. Built so far: the mixer page (step 1) and a first arrangement / automation pane (step 3). Not yet tried by Dandy with real controllers on the new parts.

## Running it

Open `index.html` in Chrome, Edge or Brave (double-click works, no server needed). Drop a song and video clips on the page. Until a clip is loaded, three coloured dots stand in as the picture.

**Layout.** The top bar switches modes: Stage (picture only, key 1), Perform (clip pads + inspector, key 2), Arrange (arrangement + inspector, key 3). The pane buttons next to it open or close Clips, Arrangement and Inspector inside a mode; each mode remembers its panes. Output window opens the picture in a window of its own (below). The load meter on the right shows how much of each frame the page's own work uses, and frames per second (a page cannot read whole-computer CPU).

**Clips.** A sampler-style grid of pads (4 across, 16 to start, a row more whenever it fills up) and four channels under it, stacked 1 (bottom) to 4 (top) until you restack them (below).

- Dropped videos go on the next empty pads; drop one on a pad to put it there instead (replacing what was on it), or on a channel strip for a new pad that plays on that channel. A file already on a pad goes back on that pad. A clip dropped while its pad's channel is empty starts playing straight away. Every loaded file also stays in a pool for the arrangement.
- Each pad loops a small flipbook of its clip's region. Press a pad (or hit its MIDI note) to play it on its channel from the start of its region; another pad on the same channel replaces it, and pressing a playing pad starts it over. A pad lights up (with a progress bar) while a channel shows its clip and region, whether you played it or the arrangement did.
- A pad has a mode: Loop (repeat the region), One-shot (play it once and hold the last frame) or Gate (play while held down, stop on release or note off). It plays on the channel of its column unless set otherwise.
- Pressing a pad also selects it; Shift-click or click its number to select without playing. The selected pad's card sits at the top of its channel's inspector tab.
- Pads are saved with the page. After a reload a pad whose file is not loaded shows its name as missing; drop the same file again and it is back.
- Channel strips: what is playing, a position bar (drag to scrub), Stop (the channel goes blank), blend mode, its Feedback switch (the switch of the clip's first Feedback; gone while that is out of its chain), B (bypass: the channel leaves the mix without its level moving) and S (solo: while any channel is soloed, only soloed ones show), layer order, level. Bypass and solo can be MIDI-mapped and automated like the Feedback switch. Stop all in the pane's head stops every channel (learnable).
- Fade (on each strip, 0 to 4 s, 0 = cut): when a pad or scene puts another clip on the channel, the old picture fades out while the new one fades in over that time, before the channel's effects. A different clip goes on playing through the fade; the same clip with another region, or a fade begun in the middle of another, fades from its last picture held still. Pressing the playing pad again starts it over without a fade. Stop fades out with the same time, and so does a block of another clip in the arrangement under Follow. Learnable and automatable.
- Crossfader (under the pane's head): each strip picks its side, A, B or — (not on it). At 0 only A shows, at 1 only B, in the middle both at full; each side falls away on a quarter cosine past the middle. It scales the channel's level as bypass and solo do. Learnable and automatable.
- Follow actions (the pad card's After): Next pad, Previous pad, Random pad, First pad (all from the pad's own column, among the pads with a clip that plays; Random picks one of the others), or Next scene, after the region has played a number of times (1 to 64); a one-shot does it when it reaches its out point. It plays the pad as a press would, so it waits for launch quantise, the arrangement records it, and it works for pads played from MIDI or Push. Saved with the pad. A whole clip with a follow action loops by seeking, so its loops can be counted.
- Layer order: the strips stand in stacking order, the back layer on the left (marked "back") and the front one on the right ("front"). ◀ sends a channel one layer back, ▶ one forward, Front brings it over all the others (learnable, and lit on Push like other one-press buttons); dragging a strip by its number restacks it too. Blend modes apply against whatever lies beneath. The order is saved with the page, and the preview monitor stacks in the same order.

**Scenes and preview.** Each row of pads is a scene, as in Live's Session view (Resolume's column). ▶ at the end of a row launches it: each pad in the row plays on its channel and a channel with nothing in that row stops. A pad set to another channel plays there; a gate pad loops, since nothing holds it. Clicking the row's number cues it (again to uncue): the preview monitor next to the grid then shows the cued scene, without effects, stacked with each channel's level and blend. With nothing cued it shows the selected pad. Go (Enter) launches the cued scene and cues the next row with clips in it; Next launches the row after the one launched last, going round to the top. Scene buttons, Go and Next have learn dots. Launches go through the pads, so the arrangement records them like any pad press. The preview's players only run while a scene is cued and the Clips pane is open.

**Autopilot.** Auto under the preview (learnable, lit on Push) does Next by itself every N bars of the tempo or N seconds (Every, 1 to 64, and the bars / seconds menu), with a countdown beside it. In bars it lands on bar lines, so it does not wait for launch quantise as well.

**Tempo and launch quantise.** Under the Clips pane's head: the tempo (40 to 240 BPM, typed), Tap (key T, learnable: the average of the last four taps, a gap of over two seconds starts again), Set 1 (learnable: this moment is beat 1 of a bar; with a song loaded, this point in the song, saved with the song's tempo per song file name), four dots for the beat in the bar, and Launch: off, 1 beat, 1 bar, 2 bars or 4 bars (bars are four beats). The beat clock runs on song time while the song plays and on the page's own clock otherwise. With Launch on, a pad press, a scene's ▶, Go, Next and a follow action wait for the next boundary and blink until then (one waiting pad per channel; a scene takes the place of pads waiting on its channels). Gate pads play at once. Stop all forgets what is waiting. Strobe has a Sync switch: on, its flashes lock to the beat, one every Division (1/16 note to 4 bars) instead of Rate.

**Output window.** The Output window button (or key O) opens the picture in a window of its own; drag it to the projector or second monitor and double-click it (or press F in it) for fullscreen. Press the button again to close it. Where the browser can see the screens (Chrome's window management permission), a "Fullscreen on…" menu next to the button lists them: choosing one puts the window fullscreen there, or, if the browser will not do that from here, moves it there to be double-clicked. The main picture keeps running, as it is the source. After a reload of the mixer, press Output window again to reconnect the window that is already open.

**Inspector.** Tabs Mix, 1, 2, 3, 4 (or select a pad, click a channel strip, or the picture for Mix). Shows that target's cards: on a clip's tab the Pad card (when a pad is selected), the Clip card, then its effect chain; on Mix, its effect chain and Output. Selecting a pad opens its channel with the Pad card on top: clip name, a preview with the region (drag to scrub, Shift-drag to mark the region; scrubbing a playing pad scrubs its channel too), Play, In / Out / All (they mark at the playing channel's position, or the preview's), Load… (another video for this pad), Loop / One-shot / Gate, Channel, Clear, and the MIDI note it answers to with its learn dot. Changing the region or mode of a playing pad changes the channel at once. A clip's Clip card holds speed, brightness, contrast, saturation, hue. The Mix tab has an Output card with Frame rate (1 to 60 pictures a second: lower is choppier and lighter on the computer; it can be MIDI-mapped and automated).

**Effects.** The mix and each clip have an effect chain of their own: a card per effect, and the picture goes through them from top to bottom. Every tab starts with Feedback then Dither.

- Order: drag a card by its grip (⠿), or use ↑ / ↓ in its head. Transform before Feedback makes the trails follow the moved clip; after it, the whole result moves.
- "+ Add effect" at the end of the chain adds one there, switched on. The same effect can go in any number of times; each one has its own settings, buffers, MIDI mappings and automation lanes (the second Wave on the mix is "Mix Wave 2 …"). × takes an effect out; its sliders are forgotten, but its lanes and MIDI mappings wait, hidden, and work again when an effect of that kind is added back in the same place.
- Click a card's head to select it (outlined). Delete or Backspace puts its sliders back to their defaults; it stays in the chain and its On switch is left as it is. Esc lets it go.
- Every slider can be MIDI-mapped and automated, and every On switch too. Switch-like settings (Flip, Invert, Mirror alternate) are sliders: off below the middle, on above. The chains are saved with the page.
- Feedback: the picture fed back into itself through zoom, rotate, hue drift, decay / gain, displacement and edge, with its own buffers (ranges below).
- Dither: pixel art from a pattern (below).
- Transform: position, scale, rotate, flip horizontally or vertically, crop the edges in; Edges says what is outside the picture: clear (on a clip the layers beneath show, on the mix black), stretched edge pixels, or the picture repeated.
- Kaleidoscope: mirrored slices (2 to 16) around a centre you can move, with rotate and zoom.
- Mirror: the left half onto the right, the top onto the bottom, or a quarter onto all four; Offset moves the mirror line.
- RGB split: red and blue pulled apart from green, along an angle or (Radial) out from the centre.
- Wave: a moving sine ripple: amount, frequency, speed, direction.
- Glow: the parts above a brightness threshold bleed light around them.
- Blur: soft focus, one radius.
- Edge: neon outlines where the picture changes (Sobel), alone on black or over the original.
- Tile: the picture repeated across and down (1 to 16 each), every other one mirrored if wanted.
- Strobe: flashes to black, white or a grey between, at a rate in Hz with a duty and an amount; with Sync on, once every division of the beat clock (1/16 note to 4 bars).
- VHS: scanlines, line jitter, colour bleed, noise and a rolling picture. The noise follows the time, so the same moment looks the same twice.
- Luma key: cuts out the dark parts (inverted, the bright ones), so the layers beneath a clip show through; on the mix the cut parts go black.
- Colour: invert, posterize (2 to 31 levels; 32 is off), threshold to black and white, hue rotate.
- Wave, Strobe and VHS move on song time while the song plays (so an export shows them where the song is), and on the page's own clock otherwise.

**Dither.** Turns the picture into pixel art: big pixels, a few brightness steps, and a repeating pattern filling the gaps between steps. It starts after Feedback, on each clip and on the whole mix, and can be moved or added again like any effect.

- Pattern menu: nine built in (Bayer 2×2 / 4×4 / 8×8, blue noise, white noise, halftone dots, lines in three directions), then whatever you have loaded.
- Load… (or drop image files on the page) adds PNG or BMP patterns and gives the last one to that Dither (dropped files: the selected Dither card, or else the first Dither of whatever the inspector is showing). Loaded patterns are remembered by the browser. Three kinds are recognised, and the line under the menu says which one it took:
  - a greyscale image is a threshold matrix. Aseprite dithering matrices work as they are (`patterns/bay_d17_m.bmp` came from the Dithering Generator extension).
  - a black-and-white square tile is a brush. Its shape shows at its own coverage, thins out towards black and fills in towards white.
  - a black-and-white image several tiles wide is a dithering strip: the first tile is the darkest step, the last the brightest.
- Sliders: Pixel size (1 to 16 picture pixels; 4 gives 320×180), Levels (2 = two tones, up to 8), Colour (0% = grey tones, 100% = each of red, green and blue dithered on its own), Brightness (shifts where the steps fall), Motif (100% = each repeat of the tile takes one brightness, so a brush sprite is drawn whole, bolder or thinner with the picture, and a strip picks one tile per repeat; 0% = every pixel decides on its own, classic dither), Amount (blend with the plain picture). All can be MIDI-mapped and automated; the On switch too. The pattern choice is saved but not automated.
- `patterns/licensed/` holds tiles exported from the paid Brush Manager PRO extension (15 starter brushes and its starter dither strip). They are for use on this computer and are kept out of git.

**Feedback ranges.** The sliders go to extremes, like an analogue loop with the gain cranked. Near their resting values (zoom ×1, rotate 0°, decay 1) travel is fine; it gets coarse towards the ends. Decay / gain above 1 makes the loop feed itself: the picture blooms and runs hot into soft clipping instead of fading. Edge sharpens what goes round the loop, so it rings into contour lines (the classic camera-at-monitor resonance); below 0 it smears like a soft lens. Gain plus Edge plus a little Zoom or Rotate makes the unstable, self-sustaining patterns. With Mix at 1 the loop runs on its own.

**Audio.** Three bands, each with a level meter, the setting it pushes and an Amount (−1 to 1, in slider travel): Bass (below 150 Hz), Mid (150 Hz to 2 kHz), High (2 to 12 kHz, falls back fastest). The setting menu lists every effect's settings by effect; a band pushes that setting on every effect of that kind, on the mix and on every clip. Bands aimed at the same setting add up. Amounts can be MIDI-mapped and automated.

**Arrangement.** Runs on song time, so a song must be loaded. Four video tracks and automation lanes.

- Rec (key R) arms recording and starts the song. While it plays, what you do is written down: which clip is on which channel and how it plays (blocks), and every slider or switch you move (lanes).
- Only what you touch is rewritten. A channel that already has blocks keeps playing them until you operate its player; a lane keeps playing until you move its control. Undo takes back the last pass or edit.
- Follow on: the arrangement drives the clip players and controls. A channel with blocks is blank where it has none. While paused you can try values by hand; they snap back when the song moves.
- Tracks: click a block to select, drag to move, Delete to remove. A dragged block takes its channel's automation (the `Clip N …` lanes under it) along; Alt-drag moves the block alone. Ruler: click or drag to move through the song; Shift-drag selects a part, double-click clears it.
- Export… menu: "Video: whole song" or "Video: selected part" plays that stretch and records picture and sound into an MP4 (WebM if the browser cannot write MP4) in the downloads folder. It runs in real time and records what the screen shows, so keep the tab in front; Stop export keeps what was recorded so far. "Arrangement file: selected part" saves just that stretch as its own arrangement starting at zero.
- Lanes: click to add a point, drag to move, double-click to delete, Shift-drag to draw, Alt-drag to erase a range, `~` to smooth, `–` to hide it (it still plays), `×` to delete the lane. "Add lane…" makes an empty one. The Automation bar above the lanes collapses them all (▾), makes them thin, and Lanes… picks which ones are shown.
- Scroll to pan, Ctrl/Cmd-scroll or − / + to zoom, Fit for the whole song.
- Saved automatically per song file name. Save / Save as… / Open… write and read an arrangement file (`.arrangement.json`); Save goes back to the same file. Browsers without a save dialog (Brave by default, Firefox) put it in the downloads folder instead. Blocks refer to clips by file name, so load the same video files again after a reload ("missing" blocks light up once the file is back).

**MIDI.** Click the dot next to a control, then move a knob or fader (or hit a pad for buttons). Click a lit dot to unmap. Mappings are saved per controller. Pickup: a knob takes over only once it passes the slider's value. Clip pads play from notes without any learning: pad 1 is note 36 (C1), pad 2 note 37 and so on across each row from the top left, as the MPC sends, on any MIDI channel. A note learned on a pad's card replaces its default; a note already mapped to another control keeps doing that instead. Move, and Push's Live Port (Live's), are ignored until ticked in the device list.

**Push in User mode.** Press User on Push 2 (on Push 3, switch it to User mode); Live can stay open, as the engine listens on Push's User Port only. The grid sits on Push's pads as in Live's Session view: the top row of pads is the grid's first row, its left four columns are the grid's four. The buttons right of the pads launch the scenes (the top one scene 1). Push's right four pad columns do nothing yet: free for later. Learning works on Push too, and a learned note or button replaces the default.

**Lights.** Push gets lights back: an empty pad is dark, a loaded one grey, a playing one green, a missing one red; a scene button is dark for an empty row, grey for a row with clips, blue when cued, green when launched last. Every other control mapped on it lights too: a switch (any effect's On, bypass, solo, Rec, Follow, Play) bright when on and dim when off, a one-press action (Go, Next, Stop all, Clear, Tap, Set 1, a channel's Stop or Front) dim, flashing bright when fired. Autopilot is a switch. A pad or scene waiting for launch quantise blinks: on Push's colour pads and buttons by Push itself (the grey sent on MIDI channel 1, then green on channel 14, which the Push 2 spec gives as blinking in eighth notes, timed by Push's own clock), on other controllers and Push's white buttons in software, four times a second. Only changes are sent; everything is sent again when Push is plugged in or a mapping changes, and the lights go off when the page closes. Another controller with an output of the same name can get on/off lights too: tick its "lights" box in the MIDI list. The Push colour values and the blinking channel come from its MIDI spec and have not been checked on hardware yet.

**MIDI monitor** (top bar, or key M). For every control: a trace of recent values, range, biggest step, jump count, what it is mapped to, and a verdict on the cause of jumps: relative-mode knob, two controls on one CC, the same message on two ports, 14-bit pairs, held for pickup, or the page handling messages late. The log shows each message with what the engine did. "Copy report" puts it all on the clipboard as text. It records from page load, so it can be opened after the jump happened.

Other keys: Space play / pause, Enter Go (launch the cued scene, waiting for launch quantise), T tap tempo, O output window, F or double-click the picture fullscreen, C clear feedback buffers, Delete / Backspace reset the selected effect card (or, with no card selected, delete the selected arrangement block), Esc cancel MIDI learn and let a selected card go. Double-click a slider to reset it.

The browser asks for MIDI permission on the first visit. If it asks every time from a double-clicked file, run `python3 -m http.server 8123` in this folder and open `http://localhost:8123`.

Files in `src/`: `fx.js` (render graph, effect chain runner and shaders), `effects.js` (effect types, their sliders, the chain of each target and its ids), `dither.js` (dither patterns: built-in ones and reading loaded images), `audio.js` (song transport, bass/mid/high follower), `params.js` (slider registry, saving), `midi.js` (devices, learn, pickup, lights back to the controller), `mididebug.js` (monitor), `clips.js` (clip pads, scenes, preview, channel players, layer order, fades, crossfader, follow actions, autopilot, pad card and pool), `tempo.js` (tempo, tap, beat clock, launch quantise queue), `output.js` (output window), `arrange.js` (arrangement, recording, lanes), `main.js` (layout, inspector and its effect cards, frame loop). Test: `python3 tests/smoke.py` (headless browser, no controller needed; clip and arrangement checks need ffmpeg).

Known limits: clip speed is stored in blocks, not as a lane. Pads ignore velocity. Push mapping and colours follow the Push 2 MIDI spec but are untested on the hardware. Feedback depends on its own history, so jumping around the song does not reproduce the exact trails. Blocks can be moved and deleted but not yet trimmed by dragging an edge. The layer order and the effect chains (which effects, in which order) are not recorded in the arrangement; only the effects' sliders and On switches are. An effect taken out and added back starts from its defaults. Dragging cards and strips is tried by hand only (the test uses the buttons). HTML video seeks are not frame-exact; the offline render (step 5) will need its own decoder. Fades run on the clock, not on song time, so an export shows them as they happen but scrubbing the song does not; a channel going blank or coming back under Follow cuts. The crossfader sides, the tempo, beat 1 and launch quantise are not recorded in the arrangement (the crossfader and fade sliders are, as lanes) and are not in the arrangement file. The beat clock is four beats to the bar only; there is no MIDI clock or Link yet. A whole clip with a follow action loops by seeking, which can hitch at the loop point.

## Core idea

One pipeline, everything a function of song time plus parameter values:

    story scenes / footage / generative shaders -> mixer + feedback FX -> output

- Jam live to find looks, record the knob moves, edit them, then render the video offline, frame-exact.
- Borrowed ideas: Pd/GEM (chains of small objects, any number can be modulated by anything), Processing (a scene is one small file), analog feedback rigs (output fed back into input with a slight transform each pass = two textures ping-ponging through a shader), Hydra (few sources, few buffers, chainable transforms).

## Platform

- Browser page with WebGL shaders. No build step. Chrome/Edge/Firefox (Safari has no Web MIDI).
- **Live is optional.** The engine stands alone: own transport (plays the song file), own automation, own MIDI mapping. Ableton Live is a later add-on.

## Parts

1. **Sources**: video clips, images, camera, generative shaders, text/lyrics, story scenes.
2. **Effects**: shaders with named parameters (feedback, kaleidoscope, displacement, colour cycling, key, blur).
3. **Mixer**: 2-4 channels, blend modes, crossfader; any buffer including the output can be routed back in.
4. **Modulators**: LFOs, audio analysis (bass/mids/highs/onsets), beat clock; patchable to any parameter.
5. **Console**: auto-generated sliders for every parameter, MIDI-learn, presets.
6. **Automation**: knob moves recorded against song time into a file per song; overdub one parameter, re-record a section; lane editor (redraw, smooth, delete range).
7. **Story layer**: see below.
8. **Offline render**: frame-by-frame, encoded with ffmpeg with the song's audio.

## MIDI

Plug-and-play over USB (Web MIDI), easy mapping:

- Auto-detect on plug-in; replug works without reload.
- Learn: click a slider's learn dot, wiggle a knob. Click again to unmap.
- Mappings saved per controller name.
- Pickup: a knob takes control only once it passes the current value.
- Per-mapping range and curve; pads/buttons as toggle, momentary or trigger; bank pages.
- Per-device switch: engine listens / engine ignores.

Dandy's controllers:

| Controller | Belongs to | Role |
|---|---|---|
| Korg nanoKONTROL Studio | Engine first, shareable with Live | Main console: 8 faders (mixer), 8 knobs (FX), transport, jog to scrub. May need its assignable mode to send plain CCs. |
| Novation Launchkey Mini MK3 | Engine first, shareable with Live | 16 pads for triggers (shots, flashes, freeze), 8 knobs as second bank, keys |
| Ableton Push 2 | Live has preference | Live Port ignored by the engine; in User mode the engine plays the pad grid and scenes from it, with lights |
| Ableton Move | Live has preference | Ignored by the engine by default |

## Story layer

Generalises Hill Dwarf (`~/Code/hill-dwarf`): reuse `tools/song_maps.py` (librosa: beats, hits, swells, sections, energy) and the `onBeat` / `onHit` / `onRise` / `onSection` / timed-cue hooks. Do not reuse the point-and-click engine; here the song drives the story, not a player.

- **Storyboard**: one file per song, shots in order. Each shot: start and length in bars (or a section name), a scene, a transition. Shot timing lives in this file (importing Live locators could come later).
- **Scene**: layered stage: backdrops, parallax, sprites/actors, footage clips, text, camera pan/zoom. One file per scene.
- **Look**: low-res video-game graphics for now (about 320x180, scaled up with hard pixel edges), used to mock up scenes quickly; placeholder blocks are fine. Art from code-drawn textures, PNG sprites, scanned drawings. Mix of drawn and filmed; footage can be pixelated to match or kept full-res. Start with a flat 2D layered stage; Hill Dwarf-style 3D rooms later.
- **Actions**: timed to bars, beats or song-map events.
- **Builder view**: waveform with sections, shots as blocks, automation lanes underneath; click to preview, drag to retime, scrub.

### Effects per scene

Settings stack, most specific wins:

1. Song default
2. Shot: effect layer on/off, preset, amount
3. Sub-section inside a shot (a bar range or "from the swell")
4. Live knobs and recorded automation on top

Also: per-layer effect sends (background melts, character stays crisp), and a switch to run an effect at low-res (chunky) or full-res (smooth).

## Live add-ons (later)

A small local bridge process (a browser can't speak Link or OSC): Ableton Link for tempo/beat, OSC in/out with every parameter addressable (e.g. `/fx/feedback/zoom`), song position and the Live Object Model via AbletonOSC (`~/Code/Other/ableton-osc`, untested), and a Max for Live device with automatable dials. Link alone gives tempo and phase, not song position. To test: whether Live records automation from dial values set by the engine.

## Build order

1. **Feedback mixer page** (built 2026-11-11; grown 2026-11-12 into a four-channel clip mixer with per-clip and mix Feedback, an inspector, layout modes, a MIDI monitor and a load meter; 2026-11-22 effect chains with fifteen effects, and a layer order; then channel fades, an A/B crossfader, follow actions, scene autopilot, a tempo with tap and launch quantise).
2. Song map and clock driving beat and section modulation. (A plain tempo and beat clock exists for launch quantise, autopilot and Strobe's sync; no song map yet.)
3. Automation record and playback, then the lane editor. (First version built 2026-11-12 as the Arrangement pane, ahead of step 2: timed in seconds, not yet in bars and beats.)
4. Story layer: storyboard file, low-res 2D stage, shots on the timeline, per-scene effects.
5. Offline render to a video file.
6. Live add-ons.

Working notes: no screenshots unless Dandy asks; Dandy tests the controllers by hand.
