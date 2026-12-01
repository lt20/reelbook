"""The media part of one video, faked for tests/e2e-local/p10-served.sh: same contract as server/media_job.py (the job
on stdin, the `pipeline.Result` as one JSON line on stdout), no network, no model, no ffmpeg. The sheet it hands back
is chosen by the link's code (`/reel/<code>/`):

  EXAMPLE0101, EXAMPLE0102   a sheet `e2e-squat` (B: `e2e-row`) with a thumbnail and two photos
  EXAMPLE0105                a video over 3 minutes: `too_long`, refused before any spend
  EXAMPLE0106                a sheet `e2e-lunge`; it waits (30 s at most) for the file go-EXAMPLE0106 in $TMPDIR, after
                             writing making-EXAMPLE0106 there, so the test can take that slug meanwhile (`slug_taken`)
  EXAMPLE0110, EXAMPLE0112   a sheet of the technique notebook `kitesurf` (`e2e-waterstart`, `e2e-reject-jibe`) whose
                             text holds the words of tests/e2e-local/fake_glossary_job.py (the server's glossary pass)
  anything else              a sheet named after the code
  a « Redo »                 the page the claim handed (`redo.current`): its photos kept as they are (run.json `kept`),
                             one new photo `new.jpg`, its notebook kept (a `kitesurf` page gets a new text: one word
                             of the first one gone, one new); without `current` (the page's photos not read): an error, so the
                             test sees it
"""
import json, pathlib, os, re, shutil, sys, time

def JPEG(tag):
    """A real 64×48 JPEG (the worker opens a Redo page's photos with Pillow) carrying `tag` in its comment."""
    import io
    from PIL import Image
    buf = io.BytesIO()
    Image.new("RGB", (64, 48), (len(tag) * 7 % 255, 120, 200)).save(buf, "JPEG", comment=tag.encode())
    return buf.getvalue()


TEXTS = {"EXAMPLE0110": ("e2e-waterstart", "Keep the kite in the power zone and ride on your heel edge."),
         "EXAMPLE0112": ("e2e-reject-jibe", "Fly the kite through the power zone before the jibe.")}
REDO_TEXT = {"kitesurf": "Keep the kite in the power zone, then bear away to land."}


def sheet(out, slug, title, url, files, html_files=None, theme="strength", text=None):
    (out / "img").mkdir(parents=True, exist_ok=True)
    for f in files:
        if not (out / "img" / f).exists():
            (out / "img" / f).write_bytes(JPEG(f"{slug}/{f}"))
    imgs = "".join(f'<div class="step"><figure><img src="img/{f}" alt="step"></figure><h3>Step {i}</h3><p>Hold.</p></div>'
                   for i, f in enumerate(html_files or [f for f in files if f != "thumb.jpg"], 1))
    para = f"<p>{text}</p>" if text else ""
    (out / "index.html").write_text(f'<div class="wrap fiche"><header><h1>{title}</h1></header>{para}{imgs}</div>',
                                    encoding="utf-8")
    meta = {"slug": slug, "kind": "sheet", "theme": theme, "group": "Legs", "title": title, "summary": "An e2e sheet.",
            "duration": "3 min", "thumbnail": "img/thumb.jpg", "source": {"url": url, "platform": "instagram"}}
    (out / "meta.json").write_text(json.dumps(meta), encoding="utf-8")


def main():
    job = json.loads(sys.stdin.read())
    url, work = job["url"], pathlib.Path(job["work"])
    work.mkdir(parents=True, exist_ok=True)
    (work / ".reelbook-work").write_text("made by the e2e fake pipeline; removed by cleanup()\n")   # pipeline.core.MARKER
    out = work / "out"
    code = (re.search(r"/reels?/([A-Za-z0-9_-]+)", url) or re.search(r"([A-Za-z0-9_-]+)/?$", url)).group(1)
    base = dict(ok=True, kind="sheet", folder=str(out), usd=0.5, calls=3, seconds=4.0, duration_s=60.0, fetch="ok",
                served_by="fake-model", work_dir=str(work))
    redo = job.get("redo")
    if redo:
        cur = redo.get("current")
        if not cur or not (pathlib.Path(cur) / "index.html").is_file():
            print(json.dumps(dict(ok=False, reason="other", detail="fake: a Redo whose page was not read (no current)",
                                  retryable=False, usd=0.0, work_dir=str(work))))
            return 0
        cur = pathlib.Path(cur)
        meta = json.loads((cur / "meta.json").read_text())
        old = sorted(p.name for p in (cur / "img").iterdir()) if (cur / "img").is_dir() else []
        shutil.copytree(cur / "img", out / "img") if old else (out / "img").mkdir(parents=True)
        shown = [f for f in old if "thumb" not in f]
        theme = meta.get("theme") or "strength"
        sheet(out, meta["slug"], meta.get("title", "Redo"), (meta.get("source") or {}).get("url", url), old + ["new.jpg"],
              html_files=shown + ["new.jpg"], theme=theme, text=REDO_TEXT.get(theme))
        m = json.loads((out / "meta.json").read_text())
        m["thumbnail"] = meta.get("thumbnail") or m["thumbnail"]
        (out / "meta.json").write_text(json.dumps(m), encoding="utf-8")
        (work / "run.json").write_text(json.dumps({"kept": [f"{meta['slug']}/{f}" for f in old]}), encoding="utf-8")
        print(json.dumps(dict(base, slug=meta["slug"])))
        return 0
    if code == "EXAMPLE0105":
        print(json.dumps(dict(ok=False, reason="too_long", detail="a video of 6 min 40 s", retryable=False, usd=0.0,
                              duration_s=400.0, fetch="too_long", work_dir=str(work))))
        return 0
    slug = {"EXAMPLE0101": "e2e-squat", "EXAMPLE0102": "e2e-row", "EXAMPLE0106": "e2e-lunge"}.get(code, "e2e-" + code.lower())
    if code in TEXTS:
        slug, text = TEXTS[code]
        sheet(out, slug, slug.replace("e2e-", "").replace("-", " ").title(), url, ["thumb.jpg", "1.jpg", "2.jpg"],
              theme="kitesurf", text=text)
        print(json.dumps(dict(base, slug=slug)))
        return 0
    if code == "EXAMPLE0106":
        hooks = pathlib.Path(os.environ.get("TMPDIR", "/tmp"))
        (hooks / f"making-{code}").write_text("1")
        for _ in range(300):
            if (hooks / f"go-{code}").exists():
                break
            time.sleep(0.1)
    sheet(out, slug, slug.replace("e2e-", "").title(), url, ["thumb.jpg", "1.jpg", "2.jpg"])
    print(json.dumps(dict(base, slug=slug)))
    return 0


if __name__ == "__main__":
    sys.exit(main())
