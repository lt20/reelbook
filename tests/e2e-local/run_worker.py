"""`server/worker.py once` in mode served, as the service runs it (served.main: the same exit codes), with three changes
for tests/e2e-local/p10-served.sh only: the media process is tests/e2e-local/fake_media_job.py and the glossary pass's
model process is tests/e2e-local/fake_glossary_job.py (no network, no model; the real `server/glossary.py` runs them),
and the preflight reads the token file only (no ffmpeg, no Claude key, no media package needed on this machine).

    python -I tests/e2e-local/run_worker.py once
"""
import pathlib, sys

HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent.parent / "server"))
import served  # noqa: E402

_init = served.Served.__init__


def _init_fake(self, cfg, api=None):
    _init(self, cfg, api)
    self.media_command = [sys.executable, "-I", str(HERE / "fake_media_job.py")]
    self.glossary_command = [sys.executable, "-I", str(HERE / "fake_glossary_job.py")]


served.Served.__init__ = _init_fake
served.preflight = lambda cfg, env=None: served.read_token(cfg["token_file"])

if __name__ == "__main__":
    sys.exit(served.main(sys.argv[1] if len(sys.argv) > 1 else "once"))
