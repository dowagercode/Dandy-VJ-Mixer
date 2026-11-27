"""Bundle plugins/builtin/*.mvplug.json into plugins/builtin/bundle.js.

A page opened straight from a file (file://) cannot fetch JSON, so the built-in
plugins reach it as a script that holds each file's text, unchanged. The page
then reads them exactly as it reads a plugin someone drops on it (src/plugins.js).
Run this after editing a built-in plugin: python3 tools/bundle_plugins.py
(tests/smoke.py checks the bundle is up to date: --check).
"""
import glob, json, os, sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DIR = os.path.join(ROOT, "plugins", "builtin")
OUT = os.path.join(DIR, "bundle.js")


def build():
    files = sorted(glob.glob(os.path.join(DIR, "*.mvplug.json")))
    texts = [open(f, encoding="utf-8").read() for f in files]
    for f, t in zip(files, texts):
        json.loads(t)  # fails loudly on a broken file
    body = ",\n".join("  " + json.dumps(t, ensure_ascii=False) for t in texts)
    return ("// Made by tools/bundle_plugins.py from plugins/builtin/*.mvplug.json: edit those, then run it.\n"
            "(window.MV = window.MV || {}).pluginBundle = [\n" + body + ",\n];\n")


if __name__ == "__main__":
    js = build()
    if "--check" in sys.argv:
        ok = os.path.exists(OUT) and open(OUT, encoding="utf-8").read() == js
        print("bundle up to date" if ok else "plugins/builtin/bundle.js is out of date: run python3 tools/bundle_plugins.py")
        sys.exit(0 if ok else 1)
    open(OUT, "w", encoding="utf-8").write(js)
    print("wrote", os.path.relpath(OUT, ROOT))
