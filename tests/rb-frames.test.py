"""tools/frames.py: the receiver of exported YouTube frames accepts only its token, a YouTube origin and a JPEG,
never overwrites a file, and stops by itself (__done, max files, idle).

No browser: the requests are made with urllib against a server on 127.0.0.1.
Run: python3 -I tests/rb-frames.test.py
"""
import base64, importlib.util, os, pathlib, tempfile, threading, unittest, urllib.error, urllib.request

ROOT = pathlib.Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location("frames", ROOT / "tools" / "frames.py")
frames = importlib.util.module_from_spec(spec)
spec.loader.exec_module(frames)

JPEG = b"\xff\xd8\xff\xe0" + b"\x00" * 64 + b"\xff\xd9"
YT = "https://www.youtube.com"


def post(url, body, origin=YT):
    req = urllib.request.Request(url, data=body, method="POST")
    if origin:
        req.add_header("Origin", origin)
    try:
        with urllib.request.urlopen(req, timeout=5) as r:
            return r.status, r.headers.get("Access-Control-Allow-Origin")
    except urllib.error.HTTPError as e:
        return e.code, None


class Frames(unittest.TestCase):
    def start(self, **kw):
        self.dir = tempfile.mkdtemp()
        server, url = frames.make_server(self.dir, **kw)
        server.start_watch()
        t = threading.Thread(target=server.serve_forever, daemon=True)
        t.start()
        self.addCleanup(server.server_close)
        return server, url, t

    def test_accepts_a_jpeg_from_youtube(self):
        server, url, t = self.start()
        data_url = b"data:image/jpeg;base64," + base64.b64encode(JPEG)
        self.assertEqual(post(url + "f19_3.jpg", data_url), (200, YT))
        self.assertEqual(post(url + "f20_0.jpg", JPEG), (200, YT))
        with open(os.path.join(self.dir, "f19_3.jpg"), "rb") as f:
            self.assertEqual(f.read(), JPEG)
        post(url + "__done", b"")
        t.join(3)
        self.assertEqual(server.stop_reason, "done")

    def test_refuses_wrong_token_origin_name_and_content(self):
        server, url, t = self.start()
        base = url.rsplit("/", 2)[0] + "/"
        self.assertEqual(post(base + "wrongtoken/a.jpg", JPEG)[0], 403)
        self.assertEqual(post(url + "a.jpg", JPEG, origin="https://evil.example")[0], 403)
        self.assertEqual(post(url + "../a.jpg", JPEG)[0], 400)
        self.assertEqual(post(url + "a.png", JPEG)[0], 400)
        self.assertEqual(post(url + "a.jpg", b"<html>not a jpeg</html>")[0], 415)
        self.assertEqual(post(url + "b.jpg", JPEG)[0], 200)
        self.assertEqual(post(url + "b.jpg", JPEG)[0], 409)
        self.assertEqual(sorted(os.listdir(self.dir)), ["b.jpg"])
        post(url + "__done", b"")
        t.join(3)

    def test_stops_after_max_files(self):
        server, url, t = self.start(max_files=2)
        post(url + "a.jpg", JPEG)
        post(url + "b.jpg", JPEG)
        t.join(3)
        self.assertFalse(t.is_alive())
        self.assertEqual(server.stop_reason, "max files")

    def test_stops_when_idle(self):
        server, url, t = self.start(idle=0.5)
        t.join(5)
        self.assertFalse(t.is_alive())
        self.assertEqual(server.stop_reason, "idle")


if __name__ == "__main__":
    unittest.main()
