#!/usr/bin/env python3
"""Dev server that serves the repo with cross-origin isolation ENABLED.

This sets the COOP/COEP response headers directly, which is the robust "set headers at the
server" path from src/js/runtime/coop-coep/README.md. Use this (instead of plain
`python -m http.server` + coi-serviceworker.js) when you want to exercise the engine's
SharedArrayBuffer fast path locally — it's deterministic and avoids the service-worker
quirks that block Workers under SW-synthesized COEP in some browsers (notably Firefox).

Because every response (the page, the bundle, the physics Worker, the AudioWorklet) carries
the headers, the whole threaded pipeline gets a properly isolated, COEP-compatible context.

Usage:
    python3 src/python/serve.py [port]      # default 8000
    # then open http://127.0.0.1:8000/examples/

Dev-only. The runtime itself never needs a server (it's client-pull from static files); this
is purely an author/test convenience.
"""
import functools
import http.server
import os
import socketserver
import sys

PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8000
# Anchor to the repo root (two levels up from this file) so it works from any CWD.
ROOT = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))


class COIRequestHandler(http.server.SimpleHTTPRequestHandler):
    """SimpleHTTPRequestHandler + cross-origin-isolation headers on every response."""

    def end_headers(self):
        # The two headers that grant crossOriginIsolated (and thus SharedArrayBuffer).
        self.send_header('Cross-Origin-Opener-Policy', 'same-origin')
        self.send_header('Cross-Origin-Embedder-Policy', 'require-corp')
        # CORP on every resource so all our same-origin files satisfy require-corp cleanly
        # (and any cross-origin asset you add can be loaded if it sends its own CORP/CORS).
        self.send_header('Cross-Origin-Resource-Policy', 'cross-origin')
        # No caching during dev so edits to dist/ and examples/ are picked up immediately.
        self.send_header('Cache-Control', 'no-store')
        super().end_headers()


def main():
    handler = functools.partial(COIRequestHandler, directory=ROOT)
    socketserver.TCPServer.allow_reuse_address = True
    with socketserver.TCPServer(('127.0.0.1', PORT), handler) as httpd:
        print('echo-engine dev server — CROSS-ORIGIN ISOLATED (SharedArrayBuffer enabled)')
        print('  COOP: same-origin  ·  COEP: require-corp  ·  CORP: cross-origin')
        print('  serving: ' + ROOT)
        print('  open:    http://127.0.0.1:%d/examples/' % PORT)
        print('  (Ctrl+C to stop)')
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            print('\nstopped.')


if __name__ == '__main__':
    main()
