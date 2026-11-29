#!/usr/bin/env python3
"""The media helper: serves the mixer at http://127.0.0.1:8173/ and the video and
sound files in the folders you choose (the media folders), so clips are used from
where they are on disk instead of copied into the browser.

    python3 tools/serve.py                      # macOS / Linux (or double-click "Start Mixer.command")
    py tools\\serve.py                           # Windows (or double-click "Start Mixer.bat")

Options:
    --port N        another port (default 8173; the browser keeps settings per port)
    --root PATH     a media folder for this run only (repeatable; Setup can add saved ones)
    --no-open       do not open the browser
    --config FILE   where the saved media folders are (default below)

The saved media folders live in a small JSON file outside the repository:
    macOS / Linux  ~/.config/dandy-vj-mixer/helper.json  ($XDG_CONFIG_HOME if set)
    Windows        %APPDATA%\\dandy-vj-mixer\\helper.json
(or $MV_HELPER_CONFIG; a file left at the old ~/.config/music-video/ place is moved over on first start). It is {"roots": ["/path/one", "/path/two"]}.

What is served, and nothing else:
    /                       the app directory (no hidden files or folders)
    /media/<root id>/<path> a file in a media folder, with byte ranges (video seeking)
    /api/...                the JSON API (see API below)
A root id is a short hash of the folder's path, so a link stays good when other
folders are added or removed. Paths are resolved (symlinks too) and must stay
inside the app directory or the root they name.

Only 127.0.0.1 is listened on. Requests must name this server in Host (no DNS
rebinding). POSTs need the header "X-MV: 1" and, when the browser sends an Origin,
this server's own origin; the browser only sends such a header across origins
after a preflight, which is answered only for Origin "null" (a file:// page) on
/api/ping and /api/handoff. So another web site cannot add folders or read files.

API (JSON):
    GET  /api/ping                  {"app": "dandy-vj-mixer", "version": N, "port": P}
    GET  /api/roots                 {"roots": [{id, path, exists, saved}]}
    POST /api/roots {"path": P}     add a saved media folder (an existing directory)
    POST /api/roots/remove {"id": I} remove one
    GET  /api/list?root=I&path=REL  {"dirs": [{name}], "files": [{name, size, mtime, url}]}
    GET  /api/find?name=N[&size=S][&mtime=MS]
                                    {"matches": [{url, root, path, size, mtime}], "exact": bool}
                                    by name; with size (and mtime, ms, within 2 s) the best
                                    level that matches; the index is rebuilt when a
                                    search misses and it is older than 20 s, or on ?refresh=1
    POST /api/handoff {"keys": {...}}  a file:// page's settings, kept 10 minutes: {"token": T}
    GET  /api/handoff?token=T       those settings, once (then they are deleted; same origin only)
"""
import argparse, hashlib, json, os, posixpath, re, secrets, sys, threading, time, urllib.parse, webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

VERSION = 1
APP = "dandy-vj-mixer"  # ping id; "music-video" was the old name, still recognised
DEFAULT_PORT = 8173
APP_DIR = os.path.realpath(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

TYPES = {
    ".mp4": "video/mp4", ".m4v": "video/mp4", ".mov": "video/quicktime", ".webm": "video/webm", ".mkv": "video/x-matroska",
    ".wav": "audio/wav", ".mp3": "audio/mpeg", ".aif": "audio/aiff", ".aiff": "audio/aiff", ".flac": "audio/flac",
    ".ogg": "audio/ogg", ".m4a": "audio/mp4", ".aac": "audio/aac",
    ".glb": "model/gltf-binary", ".gltf": "model/gltf+json", ".obj": "model/obj", ".stl": "model/stl",
    ".png": "image/png", ".gif": "image/gif", ".bmp": "image/bmp", ".webp": "image/webp", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".svg": "image/svg+xml",
    ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8", ".json": "application/json", ".txt": "text/plain; charset=utf-8", ".md": "text/plain; charset=utf-8",
    ".mvplug": "application/json", ".ico": "image/x-icon", ".woff2": "font/woff2",
}
MEDIA = {".mp4", ".m4v", ".mov", ".webm", ".mkv", ".wav", ".mp3", ".aif", ".aiff", ".flac", ".ogg", ".m4a", ".aac", ".glb", ".gltf", ".obj", ".stl"}
SKIP_DIRS = {"node_modules", "__pycache__", "$RECYCLE.BIN", "System Volume Information", "Library", "Applications", "System", "proc", "dev"}
INDEX_CAP = 200000          # files indexed at most
INDEX_STALE = 20            # seconds: a missed search rebuilds an index older than this
HANDOFF_TTL = 600           # seconds a handoff waits
HANDOFF_MAX = 32 * 1024 * 1024
BODY_MAX = 64 * 1024


def config_path():
    if os.environ.get("MV_HELPER_CONFIG"):
        return os.environ["MV_HELPER_CONFIG"]
    if os.name == "nt":
        base = os.environ.get("APPDATA") or os.path.expanduser("~")
    else:
        base = os.environ.get("XDG_CONFIG_HOME") or os.path.join(os.path.expanduser("~"), ".config")
    new = os.path.join(base, "dandy-vj-mixer", "helper.json")
    old = os.path.join(base, "music-video", "helper.json")
    if not os.path.exists(new) and os.path.exists(old):
        try:
            os.makedirs(os.path.dirname(new), exist_ok=True)
            os.replace(old, new)
            try: os.rmdir(os.path.dirname(old))
            except OSError: pass
        except OSError:
            return old
    return new


def root_id(path):
    return hashlib.sha1(path.encode("utf-8", "surrogateescape")).hexdigest()[:8]


def inside(path, base):
    """Is the resolved path the base or under it?"""
    try:
        return os.path.commonpath([path, base]) == base
    except ValueError:  # another drive (Windows)
        return False


def hidden(name):
    return name.startswith(".") or name in ("Thumbs.db", "desktop.ini")


class Helper:
    def __init__(self, config, cli_roots):
        self.config = config
        self.lock = threading.Lock()
        self.saved = []
        try:
            with open(config) as f:
                self.saved = [os.path.realpath(os.path.expanduser(p)) for p in json.load(f).get("roots", []) if isinstance(p, str)]
        except (OSError, ValueError, AttributeError):
            self.saved = []
        self.cli = [os.path.realpath(os.path.expanduser(p)) for p in cli_roots]
        self.index = {}          # name -> [(rid, rel, size, mtime_ms)]
        self.indexed_at = 0
        self.index_lock = threading.Lock()
        self.handoffs = {}       # token -> (time, keys)

    # ---- roots
    def roots(self):
        out, seen = [], set()
        for p, saved in [(p, True) for p in self.saved] + [(p, False) for p in self.cli]:
            if p in seen: continue
            seen.add(p)
            out.append({"id": root_id(p), "path": p, "exists": os.path.isdir(p), "saved": saved})
        return out

    def root_path(self, rid):
        for r in self.roots():
            if r["id"] == rid: return r["path"]
        return None

    def save(self):
        os.makedirs(os.path.dirname(self.config), exist_ok=True)
        tmp = self.config + ".tmp"
        with open(tmp, "w") as f:
            json.dump({"roots": self.saved}, f, indent=1)
        os.replace(tmp, self.config)

    def add_root(self, path):
        if not isinstance(path, str) or not path.strip():
            return "give a folder's path"
        p = os.path.realpath(os.path.expanduser(path.strip()))
        if not os.path.isdir(p):
            return "not a folder: " + path
        with self.lock:
            if p not in self.saved:
                self.saved.append(p)
                self.save()
        self.indexed_at = 0
        threading.Thread(target=self.build, daemon=True).start()
        return None

    def remove_root(self, rid):
        with self.lock:
            before = len(self.saved) + len(self.cli)
            self.saved = [p for p in self.saved if root_id(p) != rid]
            self.cli = [p for p in self.cli if root_id(p) != rid]
            if len(self.saved) + len(self.cli) == before: return "no such folder"
            self.save()
        self.indexed_at = 0
        return None

    def resolve(self, rid, rel):
        """The real path of rel under root rid, or None if it is not inside it."""
        base = self.root_path(rid)
        if not base: return None
        parts = [x for x in rel.replace("\\", "/").split("/") if x not in ("", ".")]
        if any(x == ".." for x in parts): return None
        p = os.path.realpath(os.path.join(base, *parts))
        return p if inside(p, base) else None

    def url(self, rid, rel):
        return "/media/" + rid + "/" + urllib.parse.quote(rel.replace(os.sep, "/"))

    # ---- the index
    def build(self):
        with self.index_lock:
            idx, n = {}, 0
            for r in self.roots():
                if not r["exists"]: continue
                base = r["path"]
                for dirpath, dirs, files in os.walk(base, followlinks=False):
                    dirs[:] = sorted(d for d in dirs if not hidden(d) and d not in SKIP_DIRS)
                    for name in files:
                        if hidden(name) or os.path.splitext(name)[1].lower() not in MEDIA: continue
                        full = os.path.join(dirpath, name)
                        try: st = os.stat(full)
                        except OSError: continue
                        if not inside(os.path.realpath(full), base): continue
                        rel = os.path.relpath(full, base)
                        idx.setdefault(name, []).append((r["id"], rel, st.st_size, int(st.st_mtime * 1000)))
                        n += 1
                        if n >= INDEX_CAP: break
                    if n >= INDEX_CAP: break
            self.index = idx
            self.indexed_at = time.time()
            return n

    def find(self, name, size=None, mtime=None, refresh=False):
        if refresh or not self.indexed_at: self.build()
        res = self._find(name, size, mtime)
        if not res[0] and time.time() - self.indexed_at > INDEX_STALE:
            self.build()
            res = self._find(name, size, mtime)
        matches, exact = res
        return {"matches": [{"url": self.url(rid, rel), "root": rid, "path": rel.replace(os.sep, "/"), "size": s, "mtime": m} for rid, rel, s, m in matches], "exact": exact}

    def _find(self, name, size, mtime):
        cands = [c for c in self.index.get(name, []) if os.path.isfile(self.resolve(c[0], c[1]) or "")]
        if size is None: return cands, False
        same = [c for c in cands if c[2] == size]
        if mtime is not None:
            exact = [c for c in same if abs(c[3] - mtime) <= 2000]
            if exact: return exact, True
        return same, size is not None and mtime is None and bool(same)

    # ---- handoff
    def put_handoff(self, keys):
        now = time.time()
        with self.lock:
            for t in [t for t, (at, _) in self.handoffs.items() if now - at > HANDOFF_TTL]: del self.handoffs[t]
            token = secrets.token_urlsafe(12)
            self.handoffs[token] = (now, keys)
        return token

    def take_handoff(self, token):
        with self.lock:
            v = self.handoffs.pop(token, None)
        if not v or time.time() - v[0] > HANDOFF_TTL: return None
        return v[1]


class Handler(BaseHTTPRequestHandler):
    server_version = "dandy-vj-mixer-helper/" + str(VERSION)
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        if self.server.verbose: sys.stderr.write("%s %s\n" % (self.log_date_time_string(), fmt % args))

    @property
    def H(self):
        return self.server.helper

    # ---- replies
    def own_origins(self):
        p = self.server.server_address[1]
        return {"http://127.0.0.1:%d" % p, "http://localhost:%d" % p}

    def cors(self, path):
        """CORS headers: only for a file:// page (Origin null) on ping and handoff."""
        if self.headers.get("Origin") == "null" and path in ("/api/ping", "/api/handoff"):
            return [("Access-Control-Allow-Origin", "null"), ("Vary", "Origin")]
        return []

    def reply(self, code, body=b"", ctype="application/json", extra=()):
        if isinstance(body, (dict, list)): body = json.dumps(body).encode()
        elif isinstance(body, str): body = body.encode()
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        for k, v in extra: self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD": self.wfile.write(body)

    def fail(self, code, msg, path=""):
        self.reply(code, {"error": msg}, extra=self.cors(path))

    def host_ok(self):
        h = (self.headers.get("Host") or "").lower()
        p = self.server.server_address[1]
        return h in ("127.0.0.1:%d" % p, "localhost:%d" % p)

    # ---- methods
    def do_OPTIONS(self):
        path = urllib.parse.urlsplit(self.path).path
        if not self.host_ok(): return self.fail(403, "wrong host")
        if self.headers.get("Origin") == "null" and path in ("/api/ping", "/api/handoff"):
            self.send_response(204)
            self.send_header("Access-Control-Allow-Origin", "null")
            self.send_header("Access-Control-Allow-Methods", "GET, POST")
            self.send_header("Access-Control-Allow-Headers", "Content-Type, X-MV")
            self.send_header("Access-Control-Max-Age", "600")
            self.send_header("Vary", "Origin")
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        self.fail(403, "not allowed")

    def do_HEAD(self):
        self.do_GET()

    def do_GET(self):
        u = urllib.parse.urlsplit(self.path)
        path = urllib.parse.unquote(u.path)
        if not self.host_ok(): return self.fail(403, "wrong host")
        q = {k: v[-1] for k, v in urllib.parse.parse_qs(u.query).items()}
        try:
            if path.startswith("/api/"): return self.api_get(path, q)
            if path.startswith("/media/"):
                rid, _, rel = path[len("/media/"):].partition("/")
                p = self.H.resolve(rid, rel)
                if not p or not os.path.isfile(p) or any(hidden(x) for x in rel.split("/")): return self.fail(404, "not found")
                return self.send_file(p, media=True)
            return self.send_app(path)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def do_POST(self):
        u = urllib.parse.urlsplit(self.path)
        path = u.path
        if not self.host_ok(): return self.fail(403, "wrong host")
        origin = self.headers.get("Origin")
        null_ok = path == "/api/handoff"
        if self.headers.get("X-MV") != "1": return self.fail(403, "missing X-MV header", path)
        if origin is not None and origin not in self.own_origins() and not (null_ok and origin == "null"):
            return self.fail(403, "cross-origin request refused", path)
        n = int(self.headers.get("Content-Length") or 0)
        if n > (HANDOFF_MAX if null_ok else BODY_MAX): return self.fail(413, "too large", path)
        try:
            body = json.loads(self.rfile.read(n) or b"{}")
        except ValueError:
            return self.fail(400, "not JSON", path)
        if not isinstance(body, dict): return self.fail(400, "not an object", path)
        if path == "/api/roots":
            err = self.H.add_root(body.get("path"))
            return self.fail(400, err) if err else self.reply(200, {"roots": self.H.roots()})
        if path == "/api/roots/remove":
            err = self.H.remove_root(body.get("id"))
            return self.fail(404, err) if err else self.reply(200, {"roots": self.H.roots()})
        if path == "/api/handoff":
            keys = body.get("keys")
            if not isinstance(keys, dict) or not all(isinstance(k, str) and k.startswith("mv.") and isinstance(v, str) for k, v in keys.items()):
                return self.fail(400, "keys: an object of mv.* strings", path)
            return self.reply(200, {"token": self.H.put_handoff(keys)}, extra=self.cors(path))
        return self.fail(404, "no such call", path)

    # ---- API
    def api_get(self, path, q):
        H = self.H
        if path == "/api/ping":
            return self.reply(200, {"app": APP, "version": VERSION, "port": self.server.server_address[1]}, extra=self.cors(path))
        if path == "/api/roots":
            return self.reply(200, {"roots": H.roots()})
        if path == "/api/list":
            rid, rel = q.get("root", ""), q.get("path", "")
            p = H.resolve(rid, rel)
            if not p or not os.path.isdir(p): return self.fail(404, "no such folder")
            dirs, files = [], []
            try: names = sorted(os.listdir(p), key=lambda s: s.lower())
            except OSError as e: return self.fail(403, str(e))
            for name in names:
                if hidden(name): continue
                full = os.path.join(p, name)
                if not inside(os.path.realpath(full), H.root_path(rid)): continue
                sub = posixpath.join(rel.strip("/"), name) if rel.strip("/") else name
                if os.path.isdir(full):
                    dirs.append({"name": name, "path": sub})
                elif os.path.splitext(name)[1].lower() in MEDIA:
                    try: st = os.stat(full)
                    except OSError: continue
                    files.append({"name": name, "path": sub, "size": st.st_size, "mtime": int(st.st_mtime * 1000), "url": H.url(rid, sub)})
            return self.reply(200, {"root": rid, "path": rel.strip("/"), "dirs": dirs, "files": files})
        if path == "/api/find":
            name = q.get("name", "")
            if not name: return self.fail(400, "name wanted")
            try:
                size = int(q["size"]) if q.get("size") not in (None, "") else None
                mtime = int(float(q["mtime"])) if q.get("mtime") not in (None, "") else None
            except ValueError:
                return self.fail(400, "size and mtime are numbers")
            return self.reply(200, H.find(name, size, mtime, refresh=q.get("refresh") == "1"))
        if path == "/api/handoff":
            keys = H.take_handoff(q.get("token", ""))
            if keys is None: return self.fail(404, "no such handoff")
            return self.reply(200, {"keys": keys})  # read by the helper's own page: no CORS
        return self.fail(404, "no such call")

    # ---- files
    def send_app(self, path):
        rel = path.lstrip("/") or "index.html"
        parts = [x for x in rel.split("/") if x not in ("", ".")]
        if any(x == ".." or hidden(x) for x in parts): return self.fail(404, "not found")
        p = os.path.realpath(os.path.join(APP_DIR, *parts))
        if not inside(p, APP_DIR): return self.fail(404, "not found")
        if os.path.isdir(p): p = os.path.join(p, "index.html")
        if not os.path.isfile(p): return self.fail(404, "not found")
        self.send_file(p, media=False)

    def send_file(self, p, media):
        ext = os.path.splitext(p)[1].lower()
        ctype = TYPES.get(ext, "application/octet-stream")
        st = os.stat(p)
        size = st.st_size
        start, end, code = 0, size - 1, 200
        rng = self.headers.get("Range")
        if rng:
            m = re.match(r"\s*bytes\s*=\s*(\d*)\s*-\s*(\d*)", rng)
            if m and (m.group(1) or m.group(2)):
                if m.group(1):
                    start = int(m.group(1))
                    end = min(int(m.group(2)), size - 1) if m.group(2) else size - 1
                else:
                    start = max(0, size - int(m.group(2)))
                if start >= size or start > end:
                    self.send_response(416)
                    self.send_header("Content-Range", "bytes */%d" % size)
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                code = 206
        n = end - start + 1 if size else 0
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(n))
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Last-Modified", self.date_time_string(st.st_mtime))
        self.send_header("Cache-Control", "no-cache")
        if code == 206: self.send_header("Content-Range", "bytes %d-%d/%d" % (start, end, size))
        self.end_headers()
        if self.command == "HEAD" or not n: return
        with open(p, "rb") as f:
            f.seek(start)
            left = n
            while left > 0:
                chunk = f.read(min(256 * 1024, left))
                if not chunk: break
                self.wfile.write(chunk)
                left -= len(chunk)


class Server(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = False


def already_running(port):
    import urllib.request
    try:
        with urllib.request.urlopen("http://127.0.0.1:%d/api/ping" % port, timeout=1) as r:
            return json.load(r).get("app") in (APP, "music-video")
    except Exception:
        return False


def main(argv=None):
    ap = argparse.ArgumentParser(description="The Dandy VJ Mixer's media helper.")
    ap.add_argument("--port", type=int, default=DEFAULT_PORT)
    ap.add_argument("--root", action="append", default=[], help="a media folder for this run (repeatable)")
    ap.add_argument("--no-open", action="store_true", help="do not open the browser")
    ap.add_argument("--config", default=None, help="the saved media folders' file")
    ap.add_argument("--verbose", action="store_true", help="log every request")
    a = ap.parse_args(argv)
    for r in a.root:
        if not os.path.isdir(os.path.expanduser(r)): ap.error("not a folder: " + r)
    url = "http://127.0.0.1:%d/" % a.port
    try:
        srv = Server(("127.0.0.1", a.port), Handler)
    except OSError as e:
        if already_running(a.port):
            print("The media helper is already running at " + url)
            if not a.no_open: webbrowser.open(url)
            return 0
        print("Cannot listen on 127.0.0.1:%d (%s). Try --port." % (a.port, e), file=sys.stderr)
        return 1
    srv.helper = Helper(a.config or config_path(), a.root)
    srv.verbose = a.verbose
    threading.Thread(target=srv.helper.build, daemon=True).start()
    roots = srv.helper.roots()
    print("Dandy VJ Mixer: " + url)
    print("Media folders (" + srv.helper.config + "):" + ("" if roots else " none yet; add them in Setup -> Media folders"))
    for r in roots: print("  " + r["path"] + ("" if r["exists"] else "  (missing)"))
    print("Leave this window open while you use the mixer; Ctrl-C stops it.")
    sys.stdout.flush()
    if not a.no_open: threading.Timer(0.3, lambda: webbrowser.open(url)).start()
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        srv.server_close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
