# video-mixer-link

A Max for Live audio effect that links Ableton Live to the browser video mixer (`../index.html`). Put it on Live's master track and the mixer, open in Brave, follows Live's tempo, time signature and beat, and can take its bass / mid / high bands from Live's audio. The mixer can also start and stop Live and set its tempo.

The audio passes through the device untouched. It works on any track; on the master the levels are the whole mix.

## Files

| File | What it is |
| --- | --- |
| `video-mixer-link.amxd` | The device. Drop it on a track. |
| `video-mixer-link.js` | The device's WebSocket server, run by Node for Max inside it. **Keep it next to the `.amxd`** (an unfrozen device finds it there). |
| `video-mixer-link.maxpat` | The same patch as a plain Max patch: the fallback if the `.amxd` will not open (below). |
| `tools/build-amxd.py` | Writes the `.amxd` and the `.maxpat` from the patch described in it: `python3 tools/build-amxd.py`. |
| `tools/test-server.js` | Test of the server without Max: `node tools/test-server.js` (the main smoke test runs it, with Live's own bundled `node` if there is no other). |

## Install and try it

1. Copy the whole `video-mixer-link` folder somewhere that stays, for example `~/Music/Ableton/User Library/Presets/Audio Effects/Max Audio Effect/video-mixer-link/`, or leave it here. The `.amxd` and the `.js` must stay together.
2. In Live, drag `video-mixer-link.amxd` from Finder (or from Live's browser, Places, if you added the folder) onto the **master track**.
3. The device's status line should say `listening on 49731 · 0 clients` within a second or two.
4. Open the mixer page (`index.html`) in Brave. The **Live** light in the top bar goes green and the status line on the device says `1 client`.
5. Press Play in Live: the beat dots in the mixer's top bar follow Live's beat, and the tempo shown is Live's.
6. In the mixer's Setup (key 4), the **Video mixer link** box has the switches: Follow Live tempo & beat, Use Live audio for bands, Mixer transport controls Live (off until you turn it on), and Look for the Live device.

To check the device without the mixer, visit http://127.0.0.1:49731 in any browser: it answers "video-mixer-link is running on port 49731 with 0 mixer page(s) connected."

## The device

- **Status line**: `starting…`, then `listening on <port> · <n> clients`, or `port <port> is busy: choose another`.
- **Port**: the port the server listens on, on 127.0.0.1 only. Default **49731**, picked to stay clear of the usual OSC ports (57120 is SuperCollider's, 9000 and 8000 are common OSC defaults) and of web dev servers. Click the number and type a new one; set the same in the mixer's Setup. Saved with the Live set.
- **Send levels**: on, the bass / mid / high peak levels of the track go to the mixer with each message. Saved with the Live set.
- **Meters B M H**: the three bands, as split: bass below 150 Hz, mid 150 Hz to 2 kHz, high above 2 kHz (two `cross~` crossovers, the same split as the mixer's own bands).

## Protocol

JSON text messages over a WebSocket at `ws://127.0.0.1:<port>`. Any number of pages can connect at once.

Device to page:

```
{"type":"hello","device":"video-mixer-link","version":1,"port":49731,"levels":true}
{"type":"state","t":81234.5,"playing":true,"tempo":120,"num":4,"den":4,"beat":12.3456,"levels":[0.42,0.18,0.05]}
```

- `hello` once on connecting (and again when Send levels changes).
- `state` each time the device reads Live's song position, about 60 times a second (never closer than 12 ms apart). `beat` is Live's song position in beats (quarter notes, from the song start); `tempo` in BPM; `num`/`den` the time signature; `t` the device's clock in ms at the moment the beat was read, so the page can tell how far apart readings really were, whatever its own delays. `levels` is `[bass, mid, high]`, each band's peak over the last 16 ms, linear (0 to 1, 1 = full scale), only when Send levels is on.

Page to device:

```
{"type":"play"}               Live: start_playing
{"type":"stop"}               Live: stop_playing
{"type":"tempo","bpm":128}    Live: tempo (20 to 999)
```

Plain text `play`, `stop` and `tempo 128` work too, for trying it by hand (for example with `websocat ws://127.0.0.1:49731`). Anything else is ignored.

Only pages on this computer may connect: a page opened as a file, or served from `localhost` / `127.0.0.1`. A web site in another tab gets 403, so it cannot start or stop Live.

## How it works

- `plugin~` goes straight to `plugout~`: nothing touches the audio.
- A mono copy is split by `cross~ 150` and `cross~ 2000` into three bands; each goes to a meter and to `peakamp~ 16`, which reports its peak every 16 ms to the script.
- `live.thisdevice` points a `live.path` at `live_set`; a `live.object` is asked `get current_song_time` every 16 ms and `get tempo`, `get is_playing`, `get signature_numerator`, `get signature_denominator` every 100 ms. live.object answers with the property's name and value (`tempo 120.`), so the script knows what each answer is without depending on the order of an object's outlets. The same live.object takes `call start_playing`, `call stop_playing` and `set tempo …` from the script.
- `node.script video-mixer-link.js @autostart 1` runs the server: Node's own `http` and `crypto` modules, no npm packages, so there is nothing to install. It answers the WebSocket handshake, reads and writes text frames, answers pings and closes, pings each page every 15 seconds and drops one that has stopped answering.
- Why live.object and not `[transport]` or `[plugsync~]`: its answers carry their names, it is the same object that sets Live's tempo and transport, and `current_song_time` is exactly Live's position. Its answers come on Max's main thread, which can be a few milliseconds late when Live's screen is busy; the timestamp is taken when each answer reaches the script, and the mixer smooths what is left.

## Troubleshooting

- **Status line stays at `starting…`** or the Max window says `node.script: can't find file video-mixer-link.js`: the `.js` is not next to the `.amxd`. Put them in the same folder and load the device again. Node for Max comes with Max 8.2 and later; Live 12 includes Max 9.
- **`port 49731 is busy: choose another`**: another program (or a second copy of this device) uses that port. Type another port in the device and the same in the mixer's Setup. Only one copy of the device can listen on one port: use one device per Live set.
- **The mixer's Live light stays grey**: check the device says `listening on`, that the mixer's port (Setup, Video mixer link) is the same, and that "Look for the Live device" is on. Visit http://127.0.0.1:49731 to see the device answer. Brave may ask to let the page reach "devices on your local network" or localhost: allow it. Shields do not block it.
- **No firewall question**: the server listens on 127.0.0.1 only, which never leaves the computer, so macOS's firewall is not involved.
- **The browser's developer console shows "WebSocket connection to 'ws://127.0.0.1:49731/' failed"** while the device is not running: that is the browser noting each try, and a page cannot hide it. The mixer tries after 1, 2 and 4 seconds and then every 5 seconds. To stop it, switch off "Look for the Live device" in Setup.
- **The bands feel too strong or too weak from Live**: the mixer reads -50 dBFS as nothing and -6 dBFS as full (`LIVE_FLOOR` and `LIVE_TOP` in `src/audio.js`). The Bass / Mid / High amounts in Perform still scale them.
- The Max window (in Live: the device's title bar menu, or Max's Window menu once the device is open for editing) shows anything the script reports.

## If the .amxd does not open

The `.amxd` is written by `tools/build-amxd.py` in the same container Live's own `Max Audio Effect.amxd` uses (checked byte for byte: `ampf`, `aaaa`, a `meta` chunk, then the patch as JSON in a `ptch` chunk). It has not been opened in Live from here. If Live will not load it, or the device shows up empty:

1. In Live's browser, under Max for Live, drag **Max Audio Effect** onto the master track.
2. Click the device's **Edit** button (the small square in its title bar). The Max editor opens with `plugin~` and `plugout~`.
3. In Max, File > Open… `video-mixer-link.maxpat` (from this folder). In that window: Edit > Select All, Edit > Copy.
4. Back in the device's window: Edit > Select All, Delete, then Edit > Paste.
5. Open the Patcher Inspector (View > Inspector Window with nothing selected, or right-click the background > Inspector) and tick **Open in Presentation**, so the device shows its face and not the patch.
6. File > Save As… and save it as `video-mixer-link.amxd` **in this folder, next to `video-mixer-link.js`**. Close the editor. The device reloads and the status line says `listening on 49731 · 0 clients`.

## Sharing it: Freeze

An unfrozen device finds `video-mixer-link.js` because it sits beside it. To give the device to someone else as one file, open it for editing and press **Freeze Device** (the snowflake in the editor's toolbar), then save. A frozen device carries the script inside it. Edit the script later only in an unfrozen copy (Unfreeze, edit, Freeze again).
