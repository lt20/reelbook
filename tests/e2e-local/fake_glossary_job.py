"""The model call of one glossary pass, faked for tests/e2e-local/p10-served.sh: same contract as
server/glossary_job.py (the job {"system", "user", "max_tokens"} on stdin, {"text", "usage", "model", "stop_reason"} as
one JSON document on stdout), no network, no model. Started by the real `server/glossary.py` (`run_job`), in the
environment `served.media_env` gives it.

The answer is what the skill's `glossary.md` would return for the sheets of the input: each word of WORDS whose phrase
is in a sheet's text, quoted in that sheet; every sheet given in `passed`. A sheet whose slug holds « reject » gets an
answer for another notebook, which `glossary.check` refuses (nothing is sent, the cost alone goes to the ledger).
The input is kept in $TMPDIR as gloss-in-<first slug>.json, so the test reads what the pass was given (the glossary
`worker_glossary_get` answered)."""
import json, os, pathlib, sys

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "server"))
from pipeline.rbcheck import rb as _rb  # noqa: E402  (the sheet's text as `rb.py glossary put` reads it)

WORDS = {"power zone": "The part of the wind window where the kite pulls hardest.",
         "heel edge": "Riding with the weight on the heels, so the board grips the water.",
         "bear away": "Turning the board downwind to slow down or to land."}
USAGE = {"input_tokens": 2000, "output_tokens": 400}


def answer(inp):
    terms = []
    for term, definition in WORDS.items():
        items = [{"slug": s["slug"], "quote": term, "where": "text"} for s in inp["sheets"]
                 if _rb._squash(term) in _rb._sheet_text(s["html"])[0]]
        if items:
            terms.append({"term": term, "sense": None, "forms": [term], "kind": "move", "definition": definition,
                          "confidence": "sure", "doubt": None, "spelling": None, "photo": None, "related": [],
                          "sheets": items})
    notebook = inp["notebook"]["id"]
    if any("reject" in s["slug"] for s in inp["sheets"]):
        notebook = "wingfoil"                                    # refused by glossary.check: another notebook
    return {"notebook": notebook, "language": "en", "terms": terms, "rejected": [],
            "passed": [{"slug": s["slug"], "updated_at": s["updated_at"]} for s in inp["sheets"]]}


def main():
    job = json.loads(sys.stdin.read())
    inp = json.loads(job["user"])
    hooks = pathlib.Path(os.environ.get("TMPDIR", "/tmp"))
    first = inp["sheets"][0]["slug"] if inp.get("sheets") else "none"
    (hooks / f"gloss-in-{first}.json").write_text(json.dumps(dict(inp, max_tokens=job["max_tokens"])), encoding="utf-8")
    sys.stdout.write(json.dumps({"text": json.dumps(answer(inp)), "usage": USAGE, "model": "claude-opus-5-5",
                                 "stop_reason": "end_turn"}) + "\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
