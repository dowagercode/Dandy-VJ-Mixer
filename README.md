# Music Video Engine

An engine for making music videos for Dandy's songs: a psychedelic feedback video mixer you can perform live, plus a story/scene builder that follows the music. Design agreed in the 2026-11-11 brainstorm. Built so far: the mixer page (step 1) and a first arrangement / automation pane (step 3). Not yet tried by Dandy with real controllers on the new parts.

## Running it

Open `index.html` in Chrome, Edge or Brave (double-click works, no server needed). Drop a song and video clips on the page. Until a clip is loaded, three coloured dots stand in as the picture.

**Layout.** The top bar switches modes: Stage (picture only, key 1), Perform (clip players + inspector, key 2), Arrange (arrangement + inspector, key 3). The pane buttons next to it open or close Clips, Arrangement and Inspector inside a mode; each mode remembers its panes. The load meter on the right shows how much of each frame the page's own work uses, and frames per second (a page cannot read whole-computer CPU).

**Clips.** Four channels, stacked 1 (bottom) to 4 (top). Each strip: Load, position bar (drag to scrub, Shift-drag to mark a loop), Play, Start, Loop (off = play once and hold), In / Out / All for the loop region, blend mode, its Feedback switch, level. Drop a video on a strip to load it there; other drops fill empty channels. Every loaded file stays in a pool for the arrangement.

**Inspector.** Tabs Mix, 1, 2, 3, 4 (or click a strip, or the picture for Mix). Shows that target's effects as cards. Feedback is the only effect so far; the mix and each clip have their own Feedback with their own six settings and their own buffers. A clip's tab also has its Clip card: speed, brightness, contrast, saturation, hue. The Mix tab has an Output card with Frame rate (1 to 60 pictures a second: lower is choppier and lighter on the computer; it can be MIDI-mapped and automated). New effects become new cards.

**Arrangement.** Runs on song time, so a song must be loaded. Four video tracks and automation lanes.

- Rec (key R) arms recording and starts the song. While it plays, what you do is written down: which clip is on which channel and how it plays (blocks), and every slider or switch you move (lanes).
- Only what you touch is rewritten. A channel that already has blocks keeps playing them until you operate its player; a lane keeps playing until you move its control. Undo takes back the last pass or edit.
- Follow on: the arrangement drives the clip players and controls. A channel with blocks is blank where it has none. While paused you can try values by hand; they snap back when the song moves.
- Tracks: click a block to select, drag to move, Delete to remove. A dragged block takes its channel's automation (the `Clip N …` lanes under it) along; Alt-drag moves the block alone. Ruler: click or drag to move through the song; Shift-drag selects a part, double-click clears it.
- Export… menu: "Video: whole song" or "Video: selected part" plays that stretch and records picture and sound into an MP4 (WebM if the browser cannot write MP4) in the downloads folder. It runs in real time and records what the screen shows, so keep the tab in front; Stop export keeps what was recorded so far. "Arrangement file: selected part" saves just that stretch as its own arrangement starting at zero.
- Lanes: click to add a point, drag to move, double-click to delete, Shift-drag to draw, Alt-drag to erase a range, `~` to smooth, `×` to delete the lane. "Add lane…" makes an empty one.
- Scroll to pan, Ctrl/Cmd-scroll or − / + to zoom, Fit for the whole song.
- Saved automatically per song file name. Save / Save as… / Open… write and read an arrangement file (`.arrangement.json`); Save goes back to the same file. Browsers without a save dialog (Brave by default, Firefox) put it in the downloads folder instead. Blocks refer to clips by file name, so load the same video files again after a reload ("missing" blocks light up once the file is back).

**MIDI.** Click the dot next to a control, then move a knob or fader (or hit a pad for buttons). Click a lit dot to unmap. Mappings are saved per controller. Pickup: a knob takes over only once it passes the slider's value.

**MIDI monitor** (top bar, or key M). For every control: a trace of recent values, range, biggest step, jump count, what it is mapped to, and a verdict on the cause of jumps: relative-mode knob, two controls on one CC, the same message on two ports, 14-bit pairs, held for pickup, or the page handling messages late. The log shows each message with what the engine did. "Copy report" puts it all on the clipboard as text. It records from page load, so it can be opened after the jump happened.

Other keys: Space play / pause, F or double-click the picture fullscreen, C clear feedback buffers, Esc cancel MIDI learn. Double-click a slider to reset it.

The browser asks for MIDI permission on the first visit. If it asks every time from a double-clicked file, run `python3 -m http.server 8123` in this folder and open `http://localhost:8123`.

Files in `src/`: `fx.js` (render graph and shaders), `audio.js` (song transport, bass follower), `params.js` (slider registry, saving), `midi.js` (devices, learn, pickup), `mididebug.js` (monitor), `clips.js` (clip players and pool), `arrange.js` (arrangement, recording, lanes), `main.js` (layout, inspector, frame loop). Test: `python3 tests/smoke.py` (headless browser, no controller needed; clip and arrangement checks need ffmpeg).

Known limits: clip speed is stored in blocks, not as a lane. Feedback depends on its own history, so jumping around the song does not reproduce the exact trails. Blocks can be moved and deleted but not yet trimmed by dragging an edge. HTML video seeks are not frame-exact; the offline render (step 5) will need its own decoder.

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
| Ableton Push 2 | Live has preference | Ignored by the engine by default |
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

1. **Feedback mixer page** (built 2026-11-11; grown 2026-11-12 into a four-channel clip mixer with per-clip and mix Feedback, an inspector, layout modes, a MIDI monitor and a load meter).
2. Song map and clock driving beat and section modulation.
3. Automation record and playback, then the lane editor. (First version built 2026-11-12 as the Arrangement pane, ahead of step 2: timed in seconds, not yet in bars and beats.)
4. Story layer: storyboard file, low-res 2D stage, shots on the timeline, per-scene effects.
5. Offline render to a video file.
6. Live add-ons.

Working notes: no screenshots unless Dandy asks; Dandy tests the controllers by hand.
