"""The media helper (tools/serve.py) on its own: ping, media folders, listing, find,
byte ranges, what it refuses (paths outside, POSTs without the header or from
another site, wrong Host) and its CORS rules. Needs ffmpeg for the tiny video
(the range checks fall back to a few bytes of noise without it).
usage: python3 tests/helper_test.py
"""
import http.client, json, os, shutil, socket, subprocess, sys, tempfile, time, urllib.parse

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def start(port, roots, config, extra=()):
    args = [sys.executable, os.path.join(ROOT, "tools", "serve.py"), "--port", str(port), "--no-open", "--config", config] + sum((["--root", r] for r in roots), []) + list(extra)
    p = subprocess.Popen(args, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    for _ in range(100):
        try:
            with socket.create_connection(("127.0.0.1", port), timeout=0.2): return p
        except OSError: time.sleep(0.05)
    p.kill()
    raise SystemExit("the helper did not start")


def make_media(d):
    os.makedirs(os.path.join(d, "sub"), exist_ok=True)
    os.makedirs(os.path.join(d, ".hidden"), exist_ok=True)
    vid = os.path.join(d, "sub", "tiny.mp4")
    if shutil.which("ffmpeg"):
        subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=c=red:s=64x36:r=30:d=1", "-c:v", "libx264", "-pix_fmt", "yuv420p", vid], check=True)
    else:
        open(vid, "wb").write(os.urandom(5000))
    open(os.path.join(d, "song.wav"), "wb").write(b"RIFF" + os.urandom(100))
    open(os.path.join(d, "notes.txt"), "w").write("not media")
    open(os.path.join(d, ".hidden", "secret.mp4"), "wb").write(b"x")
    return vid


def main():
    tmp = tempfile.mkdtemp(prefix="mv-helper-test-")
    media = os.path.join(tmp, "media")
    vid = make_media(media)
    other = os.path.join(tmp, "other")
    os.makedirs(other)
    open(os.path.join(tmp, "outside.mp4"), "wb").write(b"outside")
    os.symlink(os.path.join(tmp, "outside.mp4"), os.path.join(media, "escape.mp4"))
    config = os.path.join(tmp, "cfg", "helper.json")
    port = free_port()
    proc = start(port, [media], config)
    failed = []

    def req(method, path, body=None, headers=None):
        c = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
        h = {"Host": "127.0.0.1:%d" % port}
        h.update(headers or {})
        if body is not None and not isinstance(body, bytes): body = json.dumps(body).encode(); h.setdefault("Content-Type", "application/json")
        c.request(method, path, body=body, headers=h)
        r = c.getresponse()
        data = r.read()
        c.close()
        return r, data

    def js(path, **kw):
        r, d = req("GET", path, **kw)
        return r.status, (json.loads(d) if d and r.getheader("Content-Type", "").startswith("application/json") else d)

    def check(name, got, want):
        ok = got == want
        print(("ok    " if ok else "FAIL  ") + name + ("" if ok else "   got %r, wanted %r" % (got, want)))
        if not ok: failed.append(name)

    try:
        st, d = js("/api/ping")
        check("ping", (st, d.get("app"), d.get("version") >= 1, d.get("port")), (200, "dandy-vj-mixer", True, port))
        r, _ = req("GET", "/api/ping", headers={"Origin": "null"})
        check("ping: CORS for a file:// page (Origin null)", r.getheader("Access-Control-Allow-Origin"), "null")
        r, _ = req("GET", "/api/ping", headers={"Origin": "https://evil.example"})
        check("ping: no CORS for another site", r.getheader("Access-Control-Allow-Origin"), None)
        r, _ = req("GET", "/api/roots", headers={"Origin": "null"})
        check("roots: no CORS even for Origin null", r.getheader("Access-Control-Allow-Origin"), None)
        r, _ = req("OPTIONS", "/api/handoff", headers={"Origin": "null", "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "x-mv,content-type"})
        check("preflight: handoff from Origin null allowed", (r.status, r.getheader("Access-Control-Allow-Origin"), "X-MV" in (r.getheader("Access-Control-Allow-Headers") or "")), (204, "null", True))
        r, _ = req("OPTIONS", "/api/roots", headers={"Origin": "null", "Access-Control-Request-Method": "POST"})
        check("preflight: roots refused", (r.status, r.getheader("Access-Control-Allow-Origin")), (403, None))
        r, _ = req("OPTIONS", "/api/handoff", headers={"Origin": "https://evil.example", "Access-Control-Request-Method": "POST"})
        check("preflight: another site refused", (r.status, r.getheader("Access-Control-Allow-Origin")), (403, None))

        st, d = js("/api/roots")
        rid = d["roots"][0]["id"] if d.get("roots") else None
        check("roots: the --root folder", (st, [(x["path"], x["exists"], x["saved"]) for x in d["roots"]]), (200, [(os.path.realpath(media), True, False)]))

        st, d = js("/api/list?" + urllib.parse.urlencode({"root": rid, "path": ""}))
        check("list: folders and media files, no hidden or other files, no symlink escape", (st, [x["name"] for x in d["dirs"]], [x["name"] for x in d["files"]]), (200, ["sub"], ["song.wav"]))
        st, d = js("/api/list?" + urllib.parse.urlencode({"root": rid, "path": "sub"}))
        f = d["files"][0] if d.get("files") else {}
        check("list: a sub folder's file with size, mtime and url", (f.get("name"), f.get("size"), abs(f.get("mtime", 0) - os.stat(vid).st_mtime * 1000) < 2, f.get("url")), ("tiny.mp4", os.path.getsize(vid), True, "/media/%s/sub/tiny.mp4" % rid))
        st, _ = js("/api/list?" + urllib.parse.urlencode({"root": rid, "path": "../"}))
        check("list: .. refused", st, 404)

        size, mt = os.path.getsize(vid), int(os.stat(vid).st_mtime * 1000)
        st, d = js("/api/find?" + urllib.parse.urlencode({"name": "tiny.mp4", "size": size, "mtime": mt}))
        check("find: by name, size and date", (st, [m["url"] for m in d["matches"]], d["exact"]), (200, ["/media/%s/sub/tiny.mp4" % rid], True))
        st, d = js("/api/find?" + urllib.parse.urlencode({"name": "tiny.mp4"}))
        check("find: by name alone", ([m["url"] for m in d["matches"]], d["exact"]), (["/media/%s/sub/tiny.mp4" % rid], False))
        st, d = js("/api/find?" + urllib.parse.urlencode({"name": "tiny.mp4", "size": size + 1}))
        check("find: another size is not it", d["matches"], [])
        st, d = js("/api/find?" + urllib.parse.urlencode({"name": "secret.mp4"}))
        check("find: hidden folders are not indexed", d["matches"], [])
        shutil.copy(vid, os.path.join(media, "late.mp4"))
        st, d = js("/api/find?" + urllib.parse.urlencode({"name": "late.mp4", "refresh": "1"}))
        check("find: a file added later, after a refresh", len(d["matches"]), 1)

        url = "/media/%s/sub/tiny.mp4" % rid
        whole = open(vid, "rb").read()
        r, data = req("GET", url)
        check("media: whole file, Accept-Ranges, type", (r.status, data == whole, r.getheader("Accept-Ranges"), r.getheader("Content-Type"), r.getheader("Content-Length")), (200, True, "bytes", "video/mp4", str(len(whole))))
        r, data = req("GET", url, headers={"Range": "bytes=10-109"})
        check("media: Range 10-109 gives 206 and those 100 bytes", (r.status, data == whole[10:110], r.getheader("Content-Range"), r.getheader("Content-Length")), (206, True, "bytes 10-109/%d" % len(whole), "100"))
        r, data = req("GET", url, headers={"Range": "bytes=100-"})
        check("media: open-ended range", (r.status, data == whole[100:]), (206, True))
        r, data = req("GET", url, headers={"Range": "bytes=-50"})
        check("media: suffix range", (r.status, data == whole[-50:]), (206, True))
        r, data = req("GET", url, headers={"Range": "bytes=%d-" % (len(whole) + 5)})
        check("media: a range past the end is 416", (r.status, r.getheader("Content-Range")), (416, "bytes */%d" % len(whole)))
        r, _ = req("HEAD", url)
        check("media: HEAD", (r.status, r.getheader("Content-Length")), (200, str(len(whole))))
        r, _ = req("GET", "/media/%s/song.wav" % rid)
        check("media: wav type", r.getheader("Content-Type"), "audio/wav")
        if shutil.which("curl"):
            out = subprocess.run(["curl", "-s", "-r", "0-99", "-o", "/dev/null", "-w", "%{http_code} %{size_download}", "http://127.0.0.1:%d%s" % (port, url)], capture_output=True, text=True).stdout
            check("media: curl -r 0-99", out, "206 100")

        for bad in ["/media/%s/../outside.mp4" % rid, "/media/%s/%%2e%%2e/outside.mp4" % rid, "/media/%s/escape.mp4" % rid, "/media/%s/.hidden/secret.mp4" % rid,
                    "/media/ffffffff/song.wav", "/../../etc/passwd", "/%2e%2e/%2e%2e/etc/passwd", "/.git/config", "/.gitignore"]:
            r, _ = req("GET", bad)
            check("refused: " + bad, r.status, 404)
        r, data = req("GET", "/index.html")
        check("the app: index.html", (r.status, b"src/helper.js" in data, r.getheader("Content-Type")), (200, True, "text/html; charset=utf-8"))
        r, _ = req("GET", "/src/clips.js")
        check("the app: a script", (r.status, r.getheader("Content-Type")), (200, "text/javascript; charset=utf-8"))
        r, _ = req("GET", "/api/ping", headers={"Host": "evil.example:%d" % port})
        check("another Host (DNS rebinding) refused", r.status, 403)

        r, _ = req("POST", "/api/roots", {"path": other})
        check("POST without X-MV refused", r.status, 403)
        r, _ = req("POST", "/api/roots", {"path": other}, {"X-MV": "1", "Origin": "https://evil.example"})
        check("POST from another site refused", r.status, 403)
        r, _ = req("POST", "/api/roots", {"path": other}, {"X-MV": "1", "Origin": "null"})
        check("POST roots from Origin null refused", r.status, 403)
        r, _ = req("POST", "/api/roots", {"path": os.path.join(tmp, "nope")}, {"X-MV": "1"})
        check("POST roots: not a folder refused", r.status, 400)
        r, d = req("POST", "/api/roots", {"path": other}, {"X-MV": "1", "Origin": "http://127.0.0.1:%d" % port})
        check("POST roots: a folder added and saved", (r.status, os.path.realpath(other) in json.load(open(config))["roots"]), (200, True))
        oid = [x["id"] for x in json.loads(d)["roots"] if x["path"] == os.path.realpath(other)][0]
        r, _ = req("POST", "/api/roots/remove", {"id": oid}, {"X-MV": "1"})
        check("POST roots/remove: gone from the config", (r.status, json.load(open(config))["roots"]), (200, []))

        r, d = req("POST", "/api/handoff", {"keys": {"mv.mixer.v1": "{}", "mv.x": "1"}}, {"X-MV": "1", "Origin": "null"})
        token = json.loads(d).get("token")
        check("handoff: POST from a file:// page, with CORS", (r.status, bool(token), r.getheader("Access-Control-Allow-Origin")), (200, True, "null"))
        r, _ = req("POST", "/api/handoff", {"keys": {"evil": "1"}}, {"X-MV": "1"})
        check("handoff: only mv.* keys", r.status, 400)
        r, _ = req("GET", "/api/handoff?token=nope", headers={"Origin": "null"})
        check("handoff: reading it back has no CORS (the helper's own page reads it)", (r.status, r.getheader("Access-Control-Allow-Origin")), (404, None))
        st, d = js("/api/handoff?token=" + token)
        check("handoff: GET once", (st, d.get("keys")), (200, {"mv.mixer.v1": "{}", "mv.x": "1"}))
        st, _ = js("/api/handoff?token=" + token)
        check("handoff: then it is gone", st, 404)

        # Another start on the same port: says it is running and leaves.
        r2 = subprocess.run([sys.executable, os.path.join(ROOT, "tools", "serve.py"), "--port", str(port), "--no-open", "--config", config], capture_output=True, text=True, timeout=10)
        check("a second start finds it running", (r2.returncode, "already running" in r2.stdout), (0, True))
    finally:
        proc.terminate()
        try: proc.wait(timeout=5)
        except Exception: proc.kill()
        shutil.rmtree(tmp, ignore_errors=True)
    print("all passed" if not failed else "%d failed" % len(failed))
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
