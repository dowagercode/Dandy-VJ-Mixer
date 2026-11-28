#!/bin/sh
# Double-click in the Finder: starts the media helper (tools/serve.py) and opens
# the mixer at http://127.0.0.1:8173/. Close this window (or Ctrl-C) to stop it.
cd "$(dirname "$0")" || exit 1
exec /usr/bin/env python3 tools/serve.py "$@"
