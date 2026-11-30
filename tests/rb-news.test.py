"""News of a newer version (rb.py news, rb.py update, app/releases.json, the night's night_news).

A newer version of the computer's side is announced, never installed alone: the user runs rb.py update and says yes.
No network: the published list is a file:// URL. Run: python3 -I tests/rb-news.test.py
"""
import contextlib, datetime, importlib.util, io, json, os, pathlib, re, subprocess, tempfile, unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location("rb", ROOT / "tools" / "rb.py")
rb = importlib.util.module_from_spec(spec)
spec.loader.exec_module(rb)
NIGHTLY = ROOT / "tools" / "nightly.sh"


def rel(*versions):
    return {"releases": [{"version": v, "date": "2026-11-1%d" % (v % 10), "notes": [f"Note A of {v}.", f"Note B of {v}."]}
                         for v in sorted(versions, reverse=True)]}


class News(unittest.TestCase):
    def setUp(self):
        self.tmp = pathlib.Path(tempfile.mkdtemp(prefix="rb-news-"))
        self.local, self.published = self.tmp / "local.json", self.tmp / "published.json"
        saved = (rb.RELEASES_FILE, rb.RELEASES_URL, rb.NEWS_PATH, rb.subprocess.run, rb.sys.stdin, rb.input
                 if hasattr(rb, "input") else None)
        rb.RELEASES_FILE, rb.RELEASES_URL, rb.NEWS_PATH = self.local, self.published.as_uri(), self.tmp / "news.json"
        self.git = []
        rb.subprocess.run = lambda cmd, **kw: self.git.append(cmd) or subprocess.CompletedProcess(cmd, self.git_code, "", self.git_err)
        self.git_code, self.git_err = 0, ""

        def restore():
            rb.RELEASES_FILE, rb.RELEASES_URL, rb.NEWS_PATH, rb.subprocess.run, rb.sys.stdin = saved[:5]
            if saved[5] is None and hasattr(rb, "input"):
                del rb.input
        self.addCleanup(restore)

    def have(self, *versions):
        self.local.write_text(json.dumps(rel(*versions)))

    def publish(self, *versions):
        self.published.write_text(json.dumps(rel(*versions)))

    def call(self, fn, *args, answer=None, tty=True):
        class In(io.StringIO):
            def isatty(self): return tty
        rb.sys.stdin = In("")
        rb.input = lambda prompt="": (self.prompts.append(prompt), answer)[1] if answer is not None else (_ for _ in ()).throw(EOFError())
        self.prompts = []
        out, err, code = io.StringIO(), io.StringIO(), 0
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            try:
                fn(list(args))
            except SystemExit as e:
                code = e.code
        return out.getvalue(), err.getvalue(), code

    # ---- news
    def test_a_newer_version_says_what_it_brings_oldest_first_then_how_to_update(self):
        self.have(1); self.publish(1, 2, 3)
        out, _, code = self.call(rb.cmd_news)
        self.assertEqual(code, 0)
        lines = out.splitlines()
        self.assertEqual(lines[0], "Reelbook 3 is out (this computer has 1). What it brings:")
        self.assertEqual(lines[1:5], ["- Note A of 2.", "- Note B of 2.", "- Note A of 3.", "- Note B of 3."])
        self.assertRegex(lines[5], r"^Update when you want, in a terminal: python3 \S*tools/rb\.py update$")
        self.assertEqual(self.git, [], "news never touches the folder")

    def test_up_to_date_or_past_the_published_list_says_nothing(self):
        self.have(1, 2); self.publish(1, 2)
        self.assertEqual(self.call(rb.cmd_news)[0], "")
        self.have(1, 2, 3)                                           # a folder pulled by hand before the page is live
        self.assertEqual(self.call(rb.cmd_news)[0], "")

    def test_offline_or_a_bad_published_list_never_fails_a_run(self):
        self.have(1)
        out, err, code = self.call(rb.cmd_news)                      # published.json does not exist
        self.assertEqual((out, code), ("", 0))
        self.assertIn("could not read the published versions", err)
        self.published.write_text("<html>404</html>")
        self.assertEqual(self.call(rb.cmd_news)[:1] + (self.call(rb.cmd_news)[2],), ("", 0))

    def test_a_folder_without_the_list_counts_as_version_0(self):
        self.publish(1)
        self.assertIn("Reelbook 1 is out (this computer has 0)", self.call(rb.cmd_news)[0])

    def test_once_announces_each_version_a_single_time(self):
        self.have(1); self.publish(1, 2)
        self.assertIn("Reelbook 2 is out", self.call(rb.cmd_news, "--once")[0])
        self.assertEqual(self.call(rb.cmd_news, "--once")[0], "")
        self.assertIn("Reelbook 2 is out", self.call(rb.cmd_news)[0], "without --once it is said every time")
        self.publish(1, 2, 3)
        out = self.call(rb.cmd_news, "--once")[0]
        self.assertIn("Reelbook 3 is out (this computer has 1)", out)
        self.assertIn("- Note A of 2.", out)

    def test_bad_arguments_are_refused(self):
        self.assertEqual(self.call(rb.cmd_news, "--all")[2] is not None, True)
        self.assertNotEqual(self.call(rb.cmd_update, "--yes")[2], 0)

    # ---- update
    def test_update_asks_and_does_nothing_without_a_yes(self):
        self.have(1); self.publish(1, 2)
        for answer in ("", "n", "no", "non", "whatever"):
            out, _, code = self.call(rb.cmd_update, answer=answer)
            self.assertIn("- Note A of 2.", out)
            self.assertIn("Nothing changed.", out)
            self.assertEqual(self.prompts, ["Update now? [y/N] "])
        self.assertEqual(self.git, [])

    def test_update_without_a_terminal_is_refused_so_no_run_can_update_alone(self):
        self.have(1); self.publish(1, 2)
        out, err, code = self.call(rb.cmd_update, answer="y", tty=False)
        self.assertNotEqual(code, 0)
        self.assertIn("run it yourself in a terminal", err)
        self.assertEqual((self.git, self.prompts), ([], []))

    def test_update_with_a_yes_pulls_this_folder_fast_forward_only(self):
        self.have(1); self.publish(1, 2)
        out, _, code = self.call(rb.cmd_update, answer="y")
        self.assertEqual(code, 0)
        self.assertEqual(self.git, [["git", "-C", str(rb.ROOT), "pull", "--ff-only", "-q"]])
        self.assertIn("Updated: this computer has version", out)
        self.assertEqual(self.call(rb.cmd_update, answer="oui")[2], 0)

    def test_a_failed_pull_says_why_and_points_to_the_installer(self):
        self.have(1); self.publish(1, 2)
        self.git_code, self.git_err = 1, "fatal: Not possible to fast-forward, aborting."
        _, err, code = self.call(rb.cmd_update, answer="y")
        self.assertNotEqual(code, 0)
        self.assertIn("Not possible to fast-forward", err)
        self.assertIn("install command of the app's Settings page", err)

    def test_update_when_up_to_date_or_offline(self):
        self.have(1, 2); self.publish(1, 2)
        self.assertEqual(self.call(rb.cmd_update)[0], "Up to date: version 2.\n")
        self.published.unlink()
        self.assertNotEqual(self.call(rb.cmd_update)[2], 0)
        self.assertEqual(self.git, [])


class ReleasesFile(unittest.TestCase):
    """app/releases.json, the list the app publishes: the one users' computers compare with."""

    def test_the_published_list_is_well_formed(self):
        d = json.loads((ROOT / "app" / "releases.json").read_text(encoding="utf-8"))
        r = d["releases"]
        self.assertEqual(rb._releases(json.dumps(d)), r, "newest first, as written")
        versions = [x["version"] for x in r]
        self.assertEqual(versions, sorted(set(versions), reverse=True), "versions unique, newest first")
        self.assertEqual(versions[-1], 1)
        for x in r:
            datetime.date.fromisoformat(x["date"])
            self.assertTrue(1 <= len(x["notes"]) <= 4, x)
            for n in x["notes"]:
                self.assertLessEqual(len(n), 240, n)
        dates = [x["date"] for x in r]
        self.assertEqual(dates, sorted(dates, reverse=True))

    def test_malformed_lists_are_refused(self):
        for bad in ('{}', '[]', '{"releases": [{"version": 0, "notes": ["x"]}]}',
                    '{"releases": [{"version": true, "notes": ["x"]}]}', '{"releases": [{"version": 2, "notes": []}]}',
                    '{"releases": [{"version": 2, "notes": [" "]}]}', '{"releases": ["x"]}'):
            with self.assertRaises(ValueError, msg=bad):
                rb._releases(bad)


class NightNews(unittest.TestCase):
    """night_news in tools/nightly.sh: a log line each night, the phone once (rb.py news --once)."""

    def run_night(self, plain, once):
        with tempfile.TemporaryDirectory() as tmp:
            script = r'''
src="$1"; shift; source "$src"; REPO="$TMP"; out="$TMP/calls"
python3() { case "$*" in *"news --once"*) printf '%s' "$ONCE" ;; *news*) printf '%s' "$PLAIN" ;; esac; }
log() { echo "log $*" >> "$out"; }
notify() { echo "notify $1" >> "$out"; }
night_news; echo "exit $?" >> "$out"
'''
            env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "HOME": tmp, "TMP": tmp, "PLAIN": plain, "ONCE": once}
            subprocess.run(["bash", "-c", script, "bash", str(NIGHTLY)], env=env, check=True)
            return pathlib.Path(tmp, "calls").read_text()

    NEWS = "Reelbook 2 is out (this computer has 1). What it brings:\n- Note.\nUpdate when you want, in a terminal: python3 ~/reelbook/tools/rb.py update"

    def test_a_waiting_version_is_logged_and_sent_to_the_phone_once(self):
        calls = self.run_night(self.NEWS, self.NEWS)
        self.assertIn("log news: Reelbook 2 is out (this computer has 1). What it brings: Update when you want", calls)
        self.assertIn("notify Reelbook 2 is out", calls)
        self.assertIn("- Note.", calls)
        calls = self.run_night(self.NEWS, "")                       # already announced: the log only
        self.assertIn("log news:", calls)
        self.assertNotIn("notify", calls)

    def test_nothing_new_says_nothing_and_never_fails(self):
        self.assertEqual(self.run_night("", ""), "exit 0\n")

    def test_the_night_announces_and_never_updates(self):
        src = NIGHTLY.read_text(encoding="utf-8")
        body = re.search(r"^night_news\(\) \{\n(.*?)^\}", src, flags=re.S | re.M).group(1)
        self.assertNotIn("update", body.replace("rb.py update", ""))
        self.assertNotRegex(src, r"git\s+(-C\s+\S+\s+)?(pull|fetch|merge|reset|checkout)")
        self.assertIn("  night_news\n", src)


if __name__ == "__main__":
    unittest.main()
