#!/usr/bin/env python3
"""Receive full-resolution video frames exported by a YouTube page, then stop.

    frames.py <out_dir> [--idle 90] [--max-files 60] [--max-seconds 900]

Used by the /reelbook skill on YouTube only: the page draws the paused <video> on a canvas, exports it with
toDataURL and POSTs it here, which gives the native frame (1080×1920 for a Short) instead of a screenshot.

Prints one line, then serves until it stops by itself:
    {"url": "http://127.0.0.1:<port>/<token>/"}

- Listens on 127.0.0.1 only, on a free port chosen by the system.
- Accepts only POST <url><name>.jpg, where <url> carries a random token printed once; any other path is refused.
- Refuses a request whose Origin is not https://www.youtube.com or https://m.youtube.com.
- The body is a JPEG, raw or as a data: URL; anything else, or more than 8 MB, is refused. Names are lower-case
  [a-z0-9_-] plus .jpg, and an existing file is never overwritten.
- Stops after --idle seconds without an accepted frame, after --max-files frames, after --max-seconds in all, or on
  POST <url>__done.
"""
import argparse, base64, http.server, json, os, re, secrets, sys, threading, time

ORIGINS = {"https://www.youtube.com", "https://m.youtube.com"}
MAX_BYTES = 8 * 1024 * 1024
NAME = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}\.jpg$")


def make_server(out_dir, idle=90.0, max_files=60, max_seconds=900.0, host="127.0.0.1", port=0):
    """Build the server (not started). Returns (server, url)."""
    os.makedirs(out_dir, exist_ok=True)
    token = secrets.token_urlsafe(24)
    prefix = "/" + token + "/"
    state = {"files": 0, "last": time.monotonic(), "start": time.monotonic()}

    class Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def _cors(self):
            origin = self.headers.get("Origin")
            if origin in ORIGINS:
                self.send_header("Access-Control-Allow-Origin", origin)
                self.send_header("Access-Control-Allow-Private-Network", "true")

        def _answer(self, code, text):
            data = text.encode()
            self.send_response(code)
            self._cors()
            self.send_header("Content-Type", "text/plain")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def _allowed(self):
            origin = self.headers.get("Origin")
            return self.path.startswith(prefix) and (origin is None or origin in ORIGINS)

        def do_OPTIONS(self):
            if not self._allowed():
                return self._answer(403, "refused")
            self.send_response(204)
            self._cors()
            self.send_header("Access-Control-Allow-Methods", "POST")
            self.send_header("Access-Control-Allow-Headers", "Content-Type")
            self.end_headers()

        def do_GET(self):
            self._answer(405, "POST only")

        def do_POST(self):
            if not self._allowed():
                return self._answer(403, "refused")
            name = self.path[len(prefix):]
            if name == "__done":
                self._answer(200, "stopping")
                return stop("done")
            length = int(self.headers.get("Content-Length") or 0)
            if not NAME.match(name):
                return self._answer(400, "bad name")
            if length <= 0 or length > MAX_BYTES * 2:
                return self._answer(413, "bad size")
            body = self.rfile.read(length)
            if body.startswith(b"data:"):
                try:
                    body = base64.b64decode(body.split(b",", 1)[1], validate=True)
                except Exception:
                    return self._answer(400, "bad data url")
            if not body.startswith(b"\xff\xd8") or len(body) > MAX_BYTES:
                return self._answer(415, "not a jpeg")
            path = os.path.join(out_dir, name)
            if os.path.exists(path):
                return self._answer(409, "exists")
            with open(path, "wb") as f:
                f.write(body)
            state["files"] += 1
            state["last"] = time.monotonic()
            self._answer(200, "ok")
            if state["files"] >= max_files:
                stop("max files")

    server = http.server.ThreadingHTTPServer((host, port), Handler)
    server.daemon_threads = True
    server.stop_reason = None

    def stop(reason):
        if server.stop_reason is None:
            server.stop_reason = reason
            threading.Thread(target=server.shutdown, daemon=True).start()

    def watch():
        while server.stop_reason is None:
            now = time.monotonic()
            if now - state["last"] > idle:
                stop("idle")
            elif now - state["start"] > max_seconds:
                stop("max seconds")
            time.sleep(0.2)

    server.start_watch = lambda: threading.Thread(target=watch, daemon=True).start()
    server.state = state
    return server, "http://%s:%d%s" % (host, server.server_address[1], prefix)


def main(argv):
    p = argparse.ArgumentParser(description="Receive exported YouTube frames, then stop.")
    p.add_argument("out_dir")
    p.add_argument("--idle", type=float, default=90.0)
    p.add_argument("--max-files", type=int, default=60)
    p.add_argument("--max-seconds", type=float, default=900.0)
    a = p.parse_args(argv)
    server, url = make_server(a.out_dir, a.idle, a.max_files, a.max_seconds)
    print(json.dumps({"url": url}), flush=True)
    server.start_watch()
    server.serve_forever()
    server.server_close()
    print("stopped (%s): %d frame(s) in %s" % (server.stop_reason, server.state["files"], a.out_dir), flush=True)


if __name__ == "__main__":
    main(sys.argv[1:])
