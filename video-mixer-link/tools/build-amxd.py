#!/usr/bin/env python3
"""Write video-mixer-link.amxd (and the same patch as video-mixer-link.maxpat) from
the patch described below, so the device is plain text in the repository and can be
rebuilt: python3 tools/build-amxd.py

The .amxd container, as in Live 12's own 'Max Audio Effect.amxd' (checked byte for byte):
    'ampf'  uint32 LE 4  'aaaa'          (aaaa audio effect, mmmm MIDI effect, iiii instrument)
    'meta'  uint32 LE 4  00 00 00 00
    'ptch'  uint32 LE n  the patcher JSON, ending '\\n\\0' (n counts both)

What the patch does:
    plugin~ -> plugout~                      audio passes straight through, untouched
    plugin~ -> mono -> cross~ 150 -> bass    (below 150 Hz)
                       cross~ 2000 -> mid    (150 Hz - 2 kHz) and high (above 2 kHz)
    each band -> live.meter~ (on the device) and peakamp~ 16 -> 'level <band> <peak>' -> node
    live.thisdevice -> 'path live_set' -> live.path -> live.object
    metro 16  -> 'get current_song_time'                       -> live.object
    metro 100 -> 'get tempo', 'get is_playing', 'get signature_numerator/denominator'
    live.object answers ('tempo 120.') -> 'lom tempo 120.' -> node
    node 'lom call start_playing' etc. -> live.object (the same one, so play, stop and tempo work)
    node 'status …' -> the status line; node 'info …' -> the address line (where other
                       computers connect, and the pairing code)
    node 'ready' -> the code, levels, network and port sent again (right to left)
    Network switch -> 'network 0/1' -> node;  New code button -> 'newcode' -> node
    the pairing code lives in a hidden live.numbox (saved with the Live set): the patch
    sends it as 'code <n>'; node sends 'code <n>' back when it makes a new one
    mono -> fzero~ -> 'pitch <hz>' -> node   (the pitch, for pages that ask; node works
                       out the confidence and finds the onsets in the bands' peaks)
    Onsets and Pitch switches -> 'onsetsw 0/1', 'pitchsw 0/1' -> node (sent again on 'ready')
"""
import json, os, struct

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PORT = 49731

boxes, lines = [], []

def box(id, cls, rect, text=None, ins=1, outs=0, otypes=None, pres=None, **attrs):
    b = {"id": id, "maxclass": cls, "numinlets": ins, "numoutlets": outs, "patching_rect": [float(x) for x in rect]}
    if otypes is not None or outs:
        b["outlettype"] = otypes if otypes is not None else [""] * outs
    if text is not None:
        b["text"] = text
    if pres is not None:
        b["presentation"] = 1
        b["presentation_rect"] = [float(x) for x in pres]
    b.update(attrs)
    boxes.append({"box": b})
    return id

def obj(id, text, rect, ins, outs, otypes=None):
    return box(id, "newobj", rect, text, ins, outs, otypes)

def msg(id, text, rect):
    return box(id, "message", rect, text, 2, 1, [""])

def comment(id, text, rect, pres=None, **attrs):
    return box(id, "comment", rect, text, 1, 0, None, pres, **attrs)

def wire(src, so, dst, di):
    lines.append({"patchline": {"source": [src, so], "destination": [dst, di]}})

SIG2 = ["signal", "signal"]

# ---- audio through, and the three bands -------------------------------------
obj("in", "plugin~", [20, 20, 53, 20], 2, 2, SIG2)
obj("out", "plugout~", [20, 420, 53, 20], 2, 2, SIG2)
wire("in", 0, "out", 0)
wire("in", 1, "out", 1)
obj("sum", "+~", [120, 50, 30, 20], 2, 1, ["signal"])
obj("half", "*~ 0.5", [120, 80, 42, 20], 2, 1, ["signal"])
wire("in", 0, "sum", 0)
wire("in", 1, "sum", 1)
wire("sum", 0, "half", 0)
obj("x1", "cross~ 150", [120, 110, 66, 20], 2, 2, SIG2)    # left: below 150 Hz, right: above
obj("x2", "cross~ 2000", [220, 140, 72, 20], 2, 2, SIG2)   # left: 150 Hz - 2 kHz, right: above
wire("half", 0, "x1", 0)
wire("x1", 1, "x2", 0)
bands = [("bass", "x1", 0), ("mid", "x2", 0), ("high", "x2", 1)]
for k, (name, src, so) in enumerate(bands):
    x = 120 + k * 110
    obj("pk_" + name, "peakamp~ 16", [x, 200, 74, 20], 2, 1, ["float"])
    obj("pl_" + name, "prepend level " + name, [x, 230, 104, 20], 1, 1)
    wire(src, so, "pk_" + name, 0)
    wire("pk_" + name, 0, "pl_" + name, 0)
    # the meters on the device
    box("mt_" + name, "live.meter~", [460 + k * 20, 200, 10, 80], None, 1, 2, ["float", "int"],
        [214 + k * 22, 28, 10, 112])
    wire(src, so, "mt_" + name, 0)
    comment("ml_" + name, name[0].upper(), [458 + k * 20, 284, 16, 18], [211 + k * 22, 144, 16, 18])

# ---- the pitch: fzero~ on the mono sum -----------------------------------------
# Only its left outlet (the frequency, a float) is used, so nothing depends on how
# many outlets this version of fzero~ has. The script works out the confidence.
obj("fz", "fzero~", [20, 140, 46, 20], 1, 3, ["float", "float", "bang"])
obj("pfz", "prepend pitch", [20, 230, 78, 20], 1, 1)
wire("half", 0, "fz", 0)
wire("fz", 0, "pfz", 0)

# ---- the node script and what comes back from it ----------------------------
obj("node", "node.script video-mixer-link.js @autostart 1", [120, 300, 250, 20], 1, 2)
wire("pfz", 0, "node", 0)
for name, *_ in bands:
    wire("pl_" + name, 0, "node", 0)
obj("route", "route lom status ready info code", [120, 330, 170, 20], 1, 6)
wire("node", 0, "route", 0)
obj("setst", "prepend set", [240, 360, 70, 20], 1, 1)
wire("route", 1, "setst", 0)
comment("status", "starting…", [240, 390, 190, 31], [8, 22, 196, 31], presentation_linecount=2, linecount=2)
wire("setst", 0, "status", 0)

# The port number box and the levels switch. Each goes through an [i], which
# keeps its value, so 'ready' from the script can have it sent again (Max drops
# messages that reach node.script before the script runs).
box("port", "live.numbox", [520, 330, 56, 15], None, 1, 2, ["", "float"], [36, 58, 52, 15],
    parameter_enable=1, varname="Port",
    saved_attribute_attributes={"valueof": {
        # Float: Live's Int type only goes to 255. Shown as a whole number.
        "parameter_type": 0, "parameter_unitstyle": 0, "parameter_mmin": 1024.0, "parameter_mmax": 65535.0,
        "parameter_initial_enable": 1, "parameter_initial": [float(PORT)],
        "parameter_longname": "Port", "parameter_shortname": "Port", "parameter_invisible": 1,
        "parameter_info": "The port the mixer page connects to. Set the same port in the mixer's Setup."}})
comment("portl", "Port", [490, 330, 30, 18], [6, 56, 30, 18])
obj("iport", "i %d" % PORT, [520, 360, 50, 20], 2, 1, ["int"])
obj("pport", "prepend port", [520, 390, 76, 20], 1, 1)
wire("port", 0, "iport", 0)
wire("iport", 0, "pport", 0)
wire("pport", 0, "node", 0)

box("lev", "live.toggle", [620, 330, 15, 15], None, 1, 1, [""], [100, 58, 15, 15],
    parameter_enable=1, varname="Send Levels",
    saved_attribute_attributes={"valueof": {
        "parameter_type": 2, "parameter_enum": ["off", "on"], "parameter_mmax": 1.0,
        "parameter_initial_enable": 1, "parameter_initial": [1.0],
        "parameter_longname": "Send Levels", "parameter_shortname": "Levels", "parameter_invisible": 1,
        "parameter_info": "Send the bass, mid and high levels of this track to the mixer."}})
comment("levl", "Send levels", [640, 328, 70, 18], [118, 56, 80, 18])
obj("ilev", "i 1", [620, 360, 30, 20], 2, 1, ["int"])
obj("plev", "prepend levels", [620, 390, 86, 20], 1, 1)
wire("lev", 0, "ilev", 0)
wire("ilev", 0, "plev", 0)
wire("plev", 0, "node", 0)

# The Network switch: off, the server listens on 127.0.0.1 only; on, on every
# network interface, and pages from other computers need the pairing code.
box("net", "live.toggle", [720, 330, 15, 15], None, 1, 1, [""], [8, 78, 15, 15],
    parameter_enable=1, varname="Network",
    saved_attribute_attributes={"valueof": {
        "parameter_type": 2, "parameter_enum": ["off", "on"], "parameter_mmax": 1.0,
        "parameter_initial_enable": 1, "parameter_initial": [0.0],
        "parameter_longname": "Network", "parameter_shortname": "Network", "parameter_invisible": 1,
        "parameter_info": "Let mixer pages on other computers of this network connect, with the pairing code shown."}})
comment("netl", "Network", [740, 328, 60, 18], [26, 76, 60, 18])
obj("inet", "i 0", [720, 360, 30, 20], 2, 1, ["int"])
obj("pnet", "prepend network", [720, 390, 92, 20], 1, 1)
wire("net", 0, "inet", 0)
wire("inet", 0, "pnet", 0)
wire("pnet", 0, "node", 0)

# The pairing code: kept in a hidden number box so it is saved with the Live set.
# The script sends 'code <n>' when it makes one; the box keeps it and sends it back.
box("code", "live.numbox", [520, 440, 60, 15], None, 1, 2, ["", "float"], None,
    parameter_enable=1, varname="Pairing Code",
    saved_attribute_attributes={"valueof": {
        "parameter_type": 0, "parameter_unitstyle": 0, "parameter_mmin": 0.0, "parameter_mmax": 999999.0,
        "parameter_initial_enable": 1, "parameter_initial": [0.0],
        "parameter_longname": "Pairing Code", "parameter_shortname": "Code", "parameter_invisible": 1,
        "parameter_info": "The code a mixer on another computer must send (0: none made yet)."}})
obj("icode", "i 0", [520, 470, 50, 20], 2, 1, ["int"])
obj("pcode", "prepend code", [520, 500, 76, 20], 1, 1)
wire("route", 4, "code", 0)
wire("code", 0, "icode", 0)
wire("icode", 0, "pcode", 0)
wire("pcode", 0, "node", 0)

# New code: a plain button (not a Live parameter, so it sends nothing as the set loads).
box("renew", "live.text", [620, 440, 64, 16], "New code", 1, 2, ["", ""], [100, 77, 64, 16],
    texton="New code", mode=0, parameter_enable=0)
obj("trenew", "t b", [620, 470, 24, 20], 1, 1, ["bang"])
msg("mrenew", "newcode", [620, 500, 54, 20])
wire("renew", 0, "trenew", 0)
wire("trenew", 0, "mrenew", 0)
wire("mrenew", 0, "node", 0)

# Where other computers connect: the addresses, the name, the port and the code.
obj("setinfo", "prepend set", [340, 360, 70, 20], 1, 1)
wire("route", 3, "setinfo", 0)
comment("info", "Network off: pages on this computer only.", [340, 390, 200, 56], [8, 96, 200, 54],
        presentation_linecount=4, linecount=4)
wire("setinfo", 0, "info", 0)

# The Onsets and Pitch switches: whether the device sends transients and pitch to
# the pages that ask for them (on by default; a page asks only for what it wants).
for k, (sid, label, msgname, info, x) in enumerate([
        ("ons", "Onsets", "onsetsw", "Send transients (onsets in the full, low, mid and high bands) to mixer pages that ask.", 8),
        ("pit", "Pitch", "pitchsw", "Send the track's pitch (fzero~) to mixer pages that ask.", 90)]):
    px = 520 + k * 100
    box(sid, "live.toggle", [px, 540, 15, 15], None, 1, 1, [""], [x, 153, 15, 15],
        parameter_enable=1, varname=label,
        saved_attribute_attributes={"valueof": {
            "parameter_type": 2, "parameter_enum": ["off", "on"], "parameter_mmax": 1.0,
            "parameter_initial_enable": 1, "parameter_initial": [1.0],
            "parameter_longname": label, "parameter_shortname": label, "parameter_invisible": 1,
            "parameter_info": info}})
    comment(sid + "l", label, [px + 20, 538, 50, 18], [x + 18, 151, 56, 18])
    obj("i" + sid, "i 1", [px, 570, 30, 20], 2, 1, ["int"])
    obj("p" + sid, "prepend " + msgname, [px, 600, 92, 20], 1, 1)
    wire(sid, 0, "i" + sid, 0)
    wire("i" + sid, 0, "p" + sid, 0)
    wire("p" + sid, 0, "node", 0)

# 'ready': trigger sends right to left, so the code and the switches come before
# the port (which starts the server on it).
obj("tready", "t b b b b b b", [120, 360, 80, 20], 1, 6, ["bang"] * 6)
wire("route", 2, "tready", 0)
wire("tready", 0, "iport", 0)
wire("tready", 1, "inet", 0)
wire("tready", 2, "ilev", 0)
wire("tready", 3, "icode", 0)
wire("tready", 4, "ions", 0)
wire("tready", 5, "ipit", 0)

# ---- Live's transport through the Live API ----------------------------------
# live.object answers 'get tempo' with 'tempo 120.': the name comes with the value,
# so nothing depends on the order of an object's outlets.
obj("dev", "live.thisdevice", [800, 20, 85, 20], 1, 3, ["bang", "int", "int"])
obj("tdev", "t 1 b", [800, 50, 40, 20], 1, 2, ["int", "bang"])
wire("dev", 0, "tdev", 0)
msg("path", "path live_set", [860, 80, 80, 20])
obj("lpath", "live.path", [860, 110, 60, 20], 1, 3)
obj("lobj", "live.object", [800, 260, 70, 20], 2, 1)
wire("tdev", 1, "path", 0)      # first the Live set (t sends right to left)...
wire("path", 0, "lpath", 0)
wire("lpath", 1, "lobj", 1)     # the middle outlet, as Live's own transport snippets use
obj("m16", "metro 16", [800, 140, 54, 20], 2, 1, ["bang"])
obj("m100", "metro 100", [960, 140, 60, 20], 2, 1, ["bang"])
wire("tdev", 0, "m16", 0)       # ...then the metros start
wire("tdev", 0, "m100", 0)
msg("gsong", "get current_song_time", [800, 170, 124, 20])
wire("m16", 0, "gsong", 0)
wire("gsong", 0, "lobj", 0)
obj("t4", "t b b b b", [960, 170, 60, 20], 1, 4, ["bang"] * 4)
wire("m100", 0, "t4", 0)
for k, prop in enumerate(["tempo", "is_playing", "signature_numerator", "signature_denominator"]):
    mid = "g_" + prop
    msg(mid, "get " + prop, [960 + k * 130, 210, 124, 20])
    wire("t4", k, mid, 0)
    wire(mid, 0, "lobj", 0)
wire("route", 0, "lobj", 0)     # play, stop and tempo from the mixer
obj("plom", "prepend lom", [800, 290, 70, 20], 1, 1)
wire("lobj", 0, "plom", 0)
wire("plom", 0, "node", 0)

# ---- the face of the device --------------------------------------------------
comment("title", "Video mixer link", [20, 460, 120, 20], [6, 2, 160, 20], fontsize=12.0)

patcher = {
    "fileversion": 1,
    "appversion": {"major": 8, "minor": 6, "revision": 0, "architecture": "x64", "modernui": 1},
    "classnamespace": "box",
    "rect": [100.0, 100.0, 1100.0, 600.0],
    "openrect": [0.0, 0.0, 0.0, 169.0],
    "bglocked": 0,
    "openinpresentation": 1,
    "default_fontsize": 10.0,
    "default_fontface": 0,
    "default_fontname": "Arial Bold",
    "gridonopen": 1,
    "gridsize": [8.0, 8.0],
    "gridsnaponopen": 1,
    "objectsnaponopen": 1,
    "statusbarvisible": 2,
    "toolbarvisible": 1,
    "boxanimatetime": 500,
    "enablehscroll": 1,
    "enablevscroll": 1,
    "devicewidth": 290.0,
    "description": "Links Live's tempo, beat and levels to the browser video mixer over a WebSocket: on this computer, or with Network on and a pairing code, from another computer of the local network. Sends transients and pitch to mixer pages that ask.",
    "digest": "",
    "tags": "",
    "style": "",
    "subpatcher_template": "",
    "boxes": boxes,
    "lines": lines,
    "dependency_cache": [],
    "latency": 0,
    "autosave": 0,
}

# The project block as Live's own unfrozen audio effect has it; amxdtype is 'aaaa'.
project = {
    "version": 1, "creationdate": 3590052493, "modificationdate": 3590052493,
    "viewrect": [0.0, 0.0, 300.0, 500.0], "autoorganize": 1, "hideprojectwindow": 1, "showdependencies": 1,
    "autolocalize": 0, "contents": {"patchers": {}}, "layout": {}, "searchpath": {}, "detailsvisible": 0,
    "amxdtype": struct.unpack(">I", b"aaaa")[0], "readonly": 0, "devpathtype": 0, "devpath": ".", "sortmode": 0, "viewmode": 0,
}

def check():
    ids = {b["box"]["id"]: b["box"] for b in boxes}
    assert len(ids) == len(boxes), "two boxes with one id"
    for l in lines:
        s, d = l["patchline"]["source"], l["patchline"]["destination"]
        assert s[0] in ids and d[0] in ids, l
        assert s[1] < ids[s[0]]["numoutlets"], ("no such outlet", l)
        assert d[1] < ids[d[0]]["numinlets"], ("no such inlet", l)
    for b in boxes:
        r = b["box"].get("presentation_rect")
        if r:
            assert r[0] >= 0 and r[0] + r[2] <= patcher["devicewidth"] and r[1] >= 0 and r[1] + r[3] <= 169, ("off the device", b["box"]["id"])

def main():
    check()
    amxd = dict(patcher, project=project)
    text = json.dumps({"patcher": amxd}, indent="\t", ensure_ascii=False).encode("utf-8") + b"\n\0"
    data = b"ampf" + struct.pack("<I", 4) + b"aaaa" + b"meta" + struct.pack("<I", 4) + b"\0\0\0\0" + b"ptch" + struct.pack("<I", len(text)) + text
    with open(os.path.join(HERE, "video-mixer-link.amxd"), "wb") as f:
        f.write(data)
    with open(os.path.join(HERE, "video-mixer-link.maxpat"), "w", encoding="utf-8") as f:
        json.dump({"patcher": patcher}, f, indent="\t", ensure_ascii=False)
        f.write("\n")
    print("wrote video-mixer-link.amxd (%d bytes) and video-mixer-link.maxpat: %d boxes, %d lines" % (len(data), len(boxes), len(lines)))

if __name__ == "__main__":
    main()
