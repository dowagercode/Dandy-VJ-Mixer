# video-mixer-link

A Max for Live audio effect that links Ableton Live to the browser video mixer (`../index.html`). Put it on Live's master track and the mixer, open in Brave, follows Live's tempo, time signature and beat, and can take its bass / mid / high bands from Live's audio. The mixer can also start and stop Live and set its tempo. It can also do the mixer's transient and pitch detection in Max and send the results (the mixer's Setup, Transients and pitch, Listen to: Live device), so nothing of that runs in the browser.

The audio passes through the device untouched. It works on any track; on the master the levels are the whole mix.

The mixer can run on the same computer as Live, or on another computer of the same network (switch on the device's **Network**; see [From another computer](#from-another-computer)).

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

- **Status line**: `starting…`, then `listening on <port> · <n> clients` (with Network on: `listening on <port> for the network · <n> clients`), or `port <port> is busy: choose another`.
- **Port**: the port the server listens on. Default **49731**, picked to stay clear of the usual OSC ports (57120 is SuperCollider's, 9000 and 8000 are common OSC defaults) and of web dev servers. Click the number and type a new one; set the same in the mixer's Setup. Saved with the Live set.
- **Send levels**: on, the bass / mid / high peak levels of the track go to the mixer with each message. Saved with the Live set.
- **Network**: off (the default), the server listens on 127.0.0.1 only: pages on this computer, nothing else can reach it. On, it listens on every network interface (IPv4), so a mixer on another computer of the same network can connect, with the pairing code. Saved with the Live set.
- **Address line** (under the switches): with Network off, `Network off: pages on this computer only.` With it on, what to type on the other computer: `Other computers: 192.168.1.20 or MacBook-Air.local · port 49731 · code 123456`. The addresses are this computer's IPv4 addresses (Wi-Fi, Ethernet; not loopback, link-local 169.254.x.x or virtual adapters), checked every 10 seconds, so a new Wi-Fi network shows. The name is the Mac's Bonjour name (System Settings > General > Sharing > Local hostname), or on Windows the computer name. The Max window gets the same line.
- **Pairing code**: six digits, made the first time Network is switched on and saved with the Live set (in a hidden parameter), so it stays the same from one session to the next. **New code** makes another one; pages paired with the old one are disconnected (a way to send another computer away).
- **Meters B M H**: the three bands, as split: bass below 150 Hz, mid 150 Hz to 2 kHz, high above 2 kHz (two `cross~` crossovers, the same split as the mixer's own bands).
- **Onsets** and **Pitch** (along the bottom): on (the default), the device sends transients and the track's pitch to mixer pages that ask for them (a page asks only while its own switches are on and its source is the Live device). Off, it sends none and tells the pages so; their Setup says "switched off on the device". Saved with the Live set.

## Protocol

JSON text messages over a WebSocket at `ws://127.0.0.1:<port>`, or, with Network on, `ws://<the computer's address>:<port>`. Any number of pages can connect at once.

Device to page:

```
{"type":"hello","device":"video-mixer-link","version":2,"port":49731,"levels":true,"network":false,"name":"MacBook-Air.local","analysis":true}
{"type":"state","t":81234.5,"playing":true,"tempo":120,"num":4,"den":4,"beat":12.3456,"levels":[0.42,0.18,0.05]}
```

- `hello` once on connecting (a page from another computer: once its own hello had the right code), and again when Send levels changes.
- `state` each time the device reads Live's song position, about 60 times a second (never closer than 12 ms apart). `beat` is Live's song position in beats (quarter notes, from the song start); `tempo` in BPM; `num`/`den` the time signature; `t` the device's clock in ms at the moment the beat was read, so the page can tell how far apart readings really were, whatever its own delays. `levels` is `[bass, mid, high]`, each band's peak over the last 16 ms, linear (0 to 1, 1 = full scale), only when Send levels is on.

- `time`: the answer to a time ping, `{"type":"time","id":3,"t0":1234.5,"t1":81234.567}`: the page's `t0` back, and `t1` the device's clock when it answered.
- `who`: the answer to "who are you", `{"type":"who","device":"video-mixer-link","name":"MacBook-Air.local","code":true}`: the name and whether this page needs a code. That is all a page without the code can learn.
- `hello` has `"analysis":true` from a device that can send transients and pitch (older ones leave it out, and the mixer says so).
- `analyse`: the answer to the page's `analyse` (below), and again when the device's Onsets or Pitch switch changes: what this page will get. `{"type":"analyse","onsets":["full","low"],"pitch":true,"off":{"onsets":false,"pitch":false}}`; `off` says which the device's switches keep back.
- `onset`: `{"type":"onset","t":81234.5,"band":"low","strength":1.4}` for each onset in a band the page asked for. `t` is the device's clock when the peak that made it was read, as in `state`, so the page places it with the same offset (an onset reaches the page a little after it happened; the envelope it starts is drawn from when it happened). `strength` is how far over the threshold (1 = just over).
- `pitch`: `{"type":"pitch","t":81234.5,"hz":220.13,"conf":0.93}` at most every 20 ms while a page asked for pitch, `hz` 0 when fzero~ found none. `conf` (0 to 1) is how steady the last 150 ms of estimates are times how loud the track is.

Page to device:

```
{"type":"hello","client":"video-mixer","version":2,"code":"123456"}   first; the code only needed from another computer
{"type":"time","id":3,"t0":1234.5}                                    every 2 s (faster just after connecting)
{"type":"who"}                                                        Find: who are you?
{"type":"play"}               Live: start_playing
{"type":"stop"}               Live: stop_playing
{"type":"tempo","bpm":128}    Live: tempo (20 to 999)
{"type":"analyse","onsets":{"low":{"sens":0.5,"gap":100},"high":{"sens":0.7,"gap":60}},"pitch":true}
                              transients for these bands (sensitivity 0 to 1, minimum gap in ms) and pitch;
                              "onsets":null and "pitch":false for none. Sent on connecting and when it changes
```

Plain text `play`, `stop` and `tempo 128` work too, for trying it by hand (for example with `websocat ws://127.0.0.1:49731`). Anything else is ignored.

**Who may connect.** A page opened as a file (its Origin is `null`), or served from `localhost` / `127.0.0.1`. A web site in another tab gets 403, so it cannot start or stop Live. With Network on, a page served by a computer of the local network (`http://192.168.x.x…`, `http://name.local…`) is let in too, but always with the code. Connections from addresses outside the local network (anything not 10.x, 172.16–31.x, 192.168.x, 169.254.x) are cut, even with the right code.

**Pairing.** A page on Live's own computer (connecting from 127.0.0.1 or one of this computer's addresses, from a file or localhost page) is let in at once, as before. Any other page gets nothing until its `hello` has the code; a page that sends none within 5 seconds, or a wrong one, is closed with a reason the mixer shows:

| Close code | Reason |
| --- | --- |
| 4001 | `pairing code needed: type the code shown on the device` |
| 4003 | `wrong pairing code`, or `the pairing code was changed on the device` (New code) |
| 4029 | `too many wrong pairing codes: wait a minute`: five wrong codes from one address within a minute, or twenty from all addresses together, lock pairing for a minute (the right code too) |

**The clocks.** Each `state` is stamped with the device's clock. On one computer the page and the device share a clock rate, and the smallest gap seen between `t` and the arrival time is their offset. Across computers the clocks differ and the network adds delay, so the page pings: it sends its time `t0`, the device answers with its own `t1`, and on the answer at `t2` the round trip is `t2 − t0` and the offset `(t0 + t2) / 2 − t1` (the device answered about half way through). Of the last 16 answers (at most a minute old), the one with the quickest round trip is trusted, since it was held up least; Live's beat is then placed at `t + offset` on the page's clock. The status line shows that round trip (`Connected to Live on 192.168.1.20, port 49731 · 3 ms · …`), and the Live light's tooltip the last one and the offset.

**Security.** This is for a local network you trust (a home or studio Wi-Fi, a cable between two computers), not for the internet: the messages are not encrypted (`ws://`, not `wss://`), so anyone on the same network can read the tempo and levels going by; the code only keeps others from connecting and starting or stopping Live. Do not forward the port on your router. Switch Network off when you do not need it.

## From another computer

Live runs on a Mac or Windows computer; the mixer can be on a Mac, Windows or Linux computer, in Chrome, Edge or Brave. Both on the same network (the same Wi-Fi or wired network; not a guest Wi-Fi, which usually keeps devices apart).

**On the computer with Live:**

1. Put the device on the master track as above.
2. Switch on **Network** on the device. The address line shows the address(es), the name, the port and the pairing code, for example `Other computers: 192.168.1.20 or MacBook-Air.local · port 49731 · code 482915`.
3. The first time, the operating system asks whether Live (macOS) or Node for Max's `node` (Windows) may accept incoming network connections: **Allow** (Windows: tick **Private networks**). See [Firewall](#firewall) if it did not ask, or if you said no.

**On the computer with the mixer:**

1. Copy the mixer's folder (the whole repository folder, with `index.html` and `src/`) to it and open `index.html` in Chrome, Edge or Brave.
2. Setup (key 4), the **Video mixer link** box: type the address in **Host** (`192.168.1.20`; on a Mac or Linux computer the name works too, `MacBook-Air.local`), check the **Port** is the device's, and type the **Code**. Or press **Find**: the mixer tries the recent hosts, then the usual home subnets (192.168.0.x, 192.168.1.x, 10.0.0.x, 10.0.1.x, 172.16.0.x, and those of hosts used before), in under ten seconds, and lists the devices it finds by name; click one to put it in Host, then type the code. Cancel stops it.
3. The status line says `Connected to Live on 192.168.1.20, port 49731 · 3 ms · 120 BPM · 4/4 · stopped`, and the Live light goes green. Host, port and code are saved; the Host field's menu has the recent hosts.
4. The browser may ask to let the page reach devices on the local network: allow it.

Everything else works as on one computer: tempo, beat, levels, transport.

### Finding the address

The device shows it. If you need it anyway:

- **Mac**: System Settings > Wi-Fi (or Network) > Details next to the network: *IP address*. The name: System Settings > General > Sharing, *Local hostname* (`MacBook-Air.local`). In Terminal: `ipconfig getifaddr en0` (Wi-Fi on most Macs).
- **Windows**: Settings > Network & internet > Wi-Fi (or Ethernet) > the network's properties: *IPv4 address*. Or in a Command Prompt: `ipconfig`, the *IPv4 Address* of the Wi-Fi or Ethernet adapter (not a vEthernet / WSL one). The device shows the computer name as `NAME.local`, but whether that resolves depends on the other computer and the network: **on Windows, type the IP address.**
- **Linux** (the mixer's computer): `ip addr` (the `inet` line of `wlan0` / `wlp…` or `eth0` / `enp…`), or `hostname -I`. A `name.local` is resolved by Avahi, which most desktop Linuxes have running (`avahi-daemon`); without it, type the IP address.

A home router may give a computer a new address now and then; the device's address line follows, and the mixer's Host field needs the new one (or press Find). Fixing it in the router (a DHCP reservation) stops that.

### Firewall

- **macOS**: with the firewall on (System Settings > Network > Firewall), the first time the device listens on the network macOS asks "Do you want the application Live.app to accept incoming network connections?": **Allow**. If you clicked Deny: Firewall > Options…, find Ableton Live, set it to *Allow incoming connections*. With the firewall off (the default), nothing asks.
- **Windows**: Windows Defender Firewall asks for `node.exe` (Node for Max, inside Live) or Live: tick **Private networks** and Allow. The network must be set to **Private**, not Public (Settings > Network & internet > Wi-Fi > the network > Network profile type: Private); on a Public network Windows blocks it whatever you allowed. If you said no: Control Panel > Windows Defender Firewall > Allow an app through Windows Firewall > Change settings, tick *Private* for node.exe / Ableton Live (or Allow another app…).
- **Linux** (the mixer's computer only connects out, so nothing to open there).
- Other security software (third-party firewalls, a VPN that isolates the network) may need the same allowance.

## How it works

- `plugin~` goes straight to `plugout~`: nothing touches the audio.
- A mono copy is split by `cross~ 150` and `cross~ 2000` into three bands; each goes to a meter and to `peakamp~ 16`, which reports its peak every 16 ms to the script.
- `live.thisdevice` points a `live.path` at `live_set`; a `live.object` is asked `get current_song_time` every 16 ms and `get tempo`, `get is_playing`, `get signature_numerator`, `get signature_denominator` every 100 ms. live.object answers with the property's name and value (`tempo 120.`), so the script knows what each answer is without depending on the order of an object's outlets. The same live.object takes `call start_playing`, `call stop_playing` and `set tempo …` from the script.
- `node.script video-mixer-link.js @autostart 1` runs the server: Node's own `http`, `crypto` and `os` modules, no npm packages, so there is nothing to install. On a Mac it asks `scutil` for the Bonjour name (run directly, not through a shell); elsewhere it uses the computer name. It answers the WebSocket handshake, reads and writes text frames, answers pings and closes, pings each page every 15 seconds and drops one that has stopped answering.
- The Network switch, the hidden Pairing Code number box and the New code button go to the script as `network 0/1`, `code <n>` and `newcode`; the script sends `code <n>` back to the box when it makes a code, so Live saves it with the set, and `info …` to the address line. When the script starts it sends `ready`, and the patch answers with the code, the switches and then the port, right to left from one trigger.
- **Transients**, in the script: each band's peak from `peakamp~ 16` (and the three together for the full band), in dB, has a slow mean and mean deviation (an envelope follower, about 0.3 s). An onset is a jump of more than 2 dB since the last reading, to above that mean by a threshold the page's sensitivity sets (4 to 14 dB, plus some of the deviation), louder than -60 dBFS, at least the page's minimum gap after the last one in that band. Each page has its own settings and gaps. Nothing is worked out while no page is connected, or with Onsets off.
- **Pitch**: `fzero~` on the mono sum sends its frequency (its left outlet only) as `pitch <hz>` to the script, which keeps the last 150 ms of them for the confidence and sends at most one `pitch` message every 20 ms to the pages that asked. `fzero~` itself always runs (it is cheap); the Pitch switch stops the messages.
- The Onsets and Pitch switches go to the script as `onsetsw 0/1` and `pitchsw 0/1`, and again on `ready`.
- Why live.object and not `[transport]` or `[plugsync~]`: its answers carry their names, it is the same object that sets Live's tempo and transport, and `current_song_time` is exactly Live's position. Its answers come on Max's main thread, which can be a few milliseconds late when Live's screen is busy; the timestamp is taken when each answer reaches the script, and the mixer smooths what is left.

## Troubleshooting

- **Status line stays at `starting…`** or the Max window says `node.script: can't find file video-mixer-link.js`: the `.js` is not next to the `.amxd`. Put them in the same folder and load the device again. Node for Max comes with Max 8.2 and later; Live 12 includes Max 9.
- **`port 49731 is busy: choose another`**: another program (or a second copy of this device) uses that port. Type another port in the device and the same in the mixer's Setup. Only one copy of the device can listen on one port: use one device per Live set.
- **The mixer's Live light stays grey**: check the device says `listening on`, that the mixer's port (Setup, Video mixer link) is the same, and that "Look for the Live device" is on. Visit http://127.0.0.1:49731 to see the device answer. Brave may ask to let the page reach "devices on your local network" or localhost: allow it. Shields do not block it.
- **No firewall question** with Network off: the server listens on 127.0.0.1 only, which never leaves the computer, so the firewall is not involved. With Network on, see [Firewall](#firewall).

### Another computer cannot connect

Go through these in order; the mixer's status line says which it is.

1. **Network is on** on the device, and its address line shows an address (not `no network address yet`).
2. **Same network**: both computers on the same Wi-Fi or wired network, not one on a guest network or a phone hotspot and the other at home. Some Wi-Fi networks (hotels, offices, "client isolation" on routers) keep devices from reaching each other: use another network, or a cable between the two computers.
3. **Host and port**: the Host field has the address the device shows (on Windows, the IP rather than a `.local` name), and Port is the device's port. Status `Not connected. Looking for the device on …` means nothing answered there.
4. **Firewall**: the computer with Live lets Live / node in (see [Firewall](#firewall); on Windows the network must be Private). A quick check: on the mixer's computer, visit `http://<address>:49731` in the browser. *video-mixer-link is running … Connect with the pairing code shown on the device* means the network and the firewall are fine. A page that never loads means they are not (or the address is wrong).
5. **Code**: status `Refused by the device on …: wrong pairing code` or `pairing code needed`: type the code the device shows (spaces do not matter) and press Connect. `too many wrong pairing codes`: wait a minute, then type it carefully. `the pairing code was changed on the device`: someone pressed New code; type the new one.
6. **The browser**: allow the page to reach devices on the local network if it asks (Chrome, Edge and Brave may). A Brave Shields setting does not block it.
7. **Find finds nothing** while typing the address works: the network uses a subnet Find does not try (it tries 192.168.0/1.x, 10.0.0/1.x, 172.16.0.x and recent hosts' subnets). Typing the address is the sure way; once it worked, Find tries that subnet first.
- **The browser's developer console shows "WebSocket connection to 'ws://127.0.0.1:49731/' failed"** while the device is not running: that is the browser noting each try, and a page cannot hide it. The mixer tries after 1, 2 and 4 seconds and then every 5 seconds. To stop it, switch off "Look for the Live device" in Setup.
- **Transients from Live fire too often or too seldom**: the mixer's Setup sensitivity and minimum gap for each band go to the device, so set them there. The device works from 16 ms peaks, so two hits closer than about 30 ms count as one. **The note jumps about**: pitch detection wants one voice or instrument; on the master of a full mix fzero~ finds whatever is loudest. Put the device on the track with the voice instead (tempo and beat are Live's whichever track it is on; the levels and transients are then that track's), or raise the mixer's confidence gate.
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
