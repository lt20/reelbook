"""The scenarios of tests/e2e-local/p10-served.sh, on the local stack it started (schema.sql already applied twice).

Every check reads the result twice: by SQL on the local database (docker exec psql) and through the APIs as the app
does (the anon key and the user's session). The worker is server/served.py itself (tests/e2e-local/run_worker.py), its
token signed here with the stack's JWT secret. Prints « ok » / « FAIL » lines, then « N ok, M failed »; exit 1 on a
failure. The JWT secret and the service key are read from the environment and never printed.
"""
import base64, hashlib, hmac, json, os, pathlib, re, subprocess, sys, time, urllib.error, urllib.request, uuid

E = os.environ
URL, ANON, SERVICE, SECRET = E["RB_E2E_API_URL"].rstrip("/"), E["RB_E2E_ANON_KEY"], E["RB_E2E_SERVICE_ROLE_KEY"], E["RB_E2E_JWT_SECRET"]
DB, WORK = E["RB_E2E_DB"], pathlib.Path(E["RB_E2E_WORK"])
HERE = pathlib.Path(__file__).resolve().parent
ROOT = HERE.parent.parent
KID = "e2e-local-2026-12"
IG = "https://www.instagram.com/" + "reel/{}/"           # codes EXAMPLE01xx: placeholders, never a real video
PASSWORD = "e2e-" + uuid.uuid4().hex                     # local accounts only, never shown
oks, fails = 0, []


def ok(cond, msg, extra=None):
    global oks
    if cond:
        oks += 1
        print("ok   " + msg)
    else:
        fails.append(msg)
        print("FAIL " + msg + ("" if extra is None else " -> " + json.dumps(extra, default=str)[:1500]))
    return cond


def section(title):
    print(f"\n== {title}")


# -- the local database ----------------------------------------------------------------------------------------------
def sql(q, user="postgres"):
    p = subprocess.run(["docker", "exec", "-i", DB, "psql", "-U", user, "-d", "postgres", "-X", "-At", "-v", "ON_ERROR_STOP=1"],
                       input=q, capture_output=True, text=True)
    if p.returncode:
        raise RuntimeError(f"psql: {p.stderr.strip()}")
    return p.stdout.strip()


def rows(q, user="postgres"):
    return json.loads(sql(f"select coalesce(json_agg(t), '[]'::json) from ({q}) t", user) or "[]")


def one(q):
    r = rows(q)
    return r[0] if r else None


# -- the APIs ----------------------------------------------------------------------------------------------------------
def http(method, path, body=None, token=None, headers=None, raw=False):
    h = {"apikey": ANON, "Authorization": f"Bearer {token or ANON}"}
    data = body
    if body is not None and not raw:
        data, h["Content-Type"] = json.dumps(body).encode(), "application/json"
    h.update(headers or {})
    req = urllib.request.Request(path if path.startswith("http") else URL + path, data=data, method=method, headers=h)
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            status, out = r.status, r.read()
    except urllib.error.HTTPError as e:
        status, out = e.code, e.read()
    try:
        return status, json.loads(out) if out else None
    except ValueError:
        return status, out


def admin_user(email):
    s, out = http("POST", "/auth/v1/admin/users", {"email": email, "password": PASSWORD, "email_confirm": True}, token=SERVICE,
                  headers={"apikey": SERVICE})
    assert s == 200, (s, out)
    return out["id"]


def login(email):
    s, out = http("POST", "/auth/v1/token?grant_type=password", {"email": email, "password": PASSWORD})
    assert s == 200, (s, out)
    return out["access_token"]


def add_link(tok, url, **extra):
    s, out = http("POST", "/rest/v1/requests", dict({"url": url}, **extra), token=tok, headers={"Prefer": "return=representation"})
    assert s == 201, (s, out)
    return out[0]["id"]


def my_requests(tok, rid):
    s, out = http("GET", f"/rest/v1/requests?select=id,status,reason,slug,note&id=eq.{rid}", token=tok)
    return out[0] if s == 200 and out else {"http": s, "body": out}


def my_processing(tok):
    return http("POST", "/rest/v1/rpc/my_processing", {}, token=tok)[1]


def signed_get(tok, name):
    """As the app: a signed URL of the photo (createSignedUrl), then the GET. (status of the sign, bytes or None)."""
    s, out = http("POST", f"/storage/v1/object/sign/sheets/{name}", {"expiresIn": 60}, token=tok)
    if s != 200 or not isinstance(out, dict) or not (out.get("signedURL") or out.get("signedUrl")):
        return s, None
    u = out.get("signedURL") or out.get("signedUrl")
    with urllib.request.urlopen(URL + "/storage/v1" + u if u.startswith("/") else u, timeout=30) as r:
        return s, r.read()


# -- the worker --------------------------------------------------------------------------------------------------------
def b64(d):
    return base64.urlsafe_b64encode(d).rstrip(b"=").decode()


def sign_token(path):
    """The token of PR #158 « Laurent's part », point 4, signed with the local stack's secret (from the environment)."""
    now = int(time.time())
    h = b64(json.dumps({"alg": "HS256", "typ": "JWT"}).encode())
    p = b64(json.dumps({"role": "reelbook_worker", "kid": KID, "iat": now, "exp": now + 3600}).encode())
    s = b64(hmac.new(SECRET.encode(), f"{h}.{p}".encode(), hashlib.sha256).digest())
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    os.write(fd, f"{h}.{p}.{s}\n".encode())
    os.close(fd)
    return f"{h}.{p}.{s}"


HOOKS = WORK / "hooks"
WENV = {"PATH": E.get("PATH", ""), "LANG": "C.UTF-8", "HOME": str(WORK / "home"), "TMPDIR": str(HOOKS),
        "REELBOOK_WORKER_MODE": "served", "REELBOOK_WORKER_TOKEN_FILE": str(WORK / "worker.token"),
        "REELBOOK_SUPABASE_URL": URL, "REELBOOK_ANON_KEY": ANON, "REELBOOK_WORKER_HOME": str(WORK / "worker-home"),
        "REELBOOK_FETCH_GAP_SECONDS": "0", "REELBOOK_POLL_SECONDS": "1"}


def worker_once(background=False):
    cmd = [sys.executable, "-I", str(HERE / "run_worker.py"), "once"]
    if background:
        return subprocess.Popen(cmd, env=WENV, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    p = subprocess.run(cmd, env=WENV, capture_output=True, text=True, timeout=180)
    show(p.stdout + p.stderr)
    return p.returncode


def show(text):
    for line in (text or "").strip().splitlines():
        print("     worker | " + line[:300])


def claim_of(rid):
    return one(f"select attempt, attempts, errored, slugs from public.request_claims where request_id = '{rid}'")


def ledger_of(rid):
    return rows(f"select outcome, reason, counted, usd::float as usd, redo from public.processing_ledger where request_id = '{rid}' order by at")


def objects(uid, slug):
    return [r["name"] for r in rows(f"select name from storage.objects where bucket_id = 'sheets' and name like '{uid}/{slug}/%' order by name")]


def main():
    for d in (HOOKS, WORK / "home"):
        d.mkdir(parents=True, exist_ok=True)
    section("1-2. accounts, beta_settings, the owner's override, the worker's key")
    U = {k: admin_user(f"{k}@e2e.test") for k in ("owner", "a", "b", "c")}
    T = {k: login(f"{k}@e2e.test") for k in U}
    sql("insert into public.beta_settings default values on conflict (id) do nothing")
    sql(f"""insert into public.account_quotas (user_id, note, served, max_videos_per_month)
            values ((select id from auth.users where email = 'owner@e2e.test'), 'exempt: maintainer', true, 1000)
            on conflict (user_id) do update set served = true, max_videos_per_month = 1000""")
    # C: not served. With a beta_settings row every confirmed account that is not exempt is served (served(), decision
    # 25), so an account the server does not serve is an exempt one without the override (as the owner's before it).
    sql(f"insert into public.account_quotas (user_id, note) values ('{U['c']}', 'exempt: e2e not served')")
    sql(f"insert into public.share_admissions (account, owner, token) values ('{U['b']}', '{U['a']}', 'E2eInviteToken00000001')")
    served = {k: sql(f"select public.served('{U[k]}')") for k in U}
    ok(served == {"owner": "t", "a": "t", "b": "t", "c": "f"}, "served(): owner, A (seat), B (share) served; C not", served)
    sign_token(WORK / "worker.token")
    sql(f"insert into public.worker_keys (kid, note) values ('{KID}', 'e2e local')")
    tok_w = (WORK / "worker.token").read_text().strip()

    section("4. links queued from the start: C's (not served) and A's YouTube (the computer's)")
    rid_c = add_link(T["c"], IG.format("EXAMPLE0103"))
    rid_yt = add_link(T["a"], "https://www.youtube.com/watch?v=e2eYouTube01")

    section("4a. A's Instagram link: published, photos through the real Storage API")
    rid1 = add_link(T["a"], IG.format("EXAMPLE0101"))
    code = worker_once()
    ok(code == 0, "worker once: exit 0", code)
    r = one(f"select status, reason, slug from public.requests where id = '{rid1}'")
    ok(r == {"status": "done", "reason": None, "slug": "e2e-squat"}, "SQL: A's request done, slug e2e-squat", r)
    api = my_requests(T["a"], rid1)
    ok(api.get("status") == "done" and api.get("slug") == "e2e-squat", "API (A's session): the request is done", api)
    s, sh = http("GET", "/rest/v1/sheets?select=slug,html,thumbnail&slug=eq.e2e-squat", token=T["a"])
    ok(s == 200 and len(sh) == 1, "API (A's session): the sheet e2e-squat is in A's library", [s, sh])
    html1 = sh[0]["html"] if sh else ""
    a1 = (re.search(r"img/([0-9a-f-]{36})-", html1) or [None, None])[1]
    objs = objects(U["a"], "e2e-squat")
    ok(a1 and sorted(objs) == sorted(f"{U['a']}/e2e-squat/img/{a1}-{f}" for f in ("thumb.jpg", "1.jpg", "2.jpg")),
       "SQL storage.objects: the 3 photos under <A>/e2e-squat/img/<attempt>-<file>", objs)
    ok(sh and sh[0]["thumbnail"] == f"img/{a1}-thumb.jpg", "the sheet's thumbnail is the attempt's", sh and sh[0]["thumbnail"])
    led = ledger_of(rid1)
    ok(len(led) == 1 and led[0]["outcome"] == "published" and led[0]["counted"] and led[0]["usd"] == 0.5,
       "SQL processing_ledger: published, counted, 0.5 $", led)
    photo = f"{U['a']}/e2e-squat/img/{a1}-1.jpg"
    s, data = signed_get(T["a"], photo)
    ok(s == 200 and data and data.startswith(b"\xff\xd8") and b"e2e-squat/1.jpg" in data,
       "Storage (A's session): the photo reads through a signed URL, the bytes the worker sent", [s, (data or b"")[:40]])
    s, data = signed_get(T["c"], photo)
    ok(data is None and s in (400, 403, 404), "Storage (C's session): no signed URL for A's photo", [s, data])

    # a note on the published sheet (a note's slug is taken for a new video, p10_taken: so written after it)
    s, out = http("POST", "/rest/v1/notes", {"slug": "e2e-squat", "body": "A's private note"}, token=T["a"])
    ok(s == 201, "API (A's session): A writes a note on the sheet (the app's own write)", [s, out])

    section("4b. B's link (admitted through a share): published")
    rid2 = add_link(T["b"], IG.format("EXAMPLE0102"))
    code = worker_once()
    ok(code == 0, "worker once: exit 0", code)
    r = one(f"select status, slug, user_id from public.requests where id = '{rid2}'")
    ok(r and r["status"] == "done" and r["slug"] == "e2e-row", "SQL: B's request done, slug e2e-row", r)
    api = my_requests(T["b"], rid2)
    ok(api.get("status") == "done", "API (B's session): the request is done", api)
    objs = objects(U["b"], "e2e-row")
    ok(len(objs) == 3, "SQL storage.objects: 3 photos under <B>/e2e-row/img/", objs)
    s, sh = http("GET", "/rest/v1/sheets?select=slug&slug=eq.e2e-row", token=T["a"])
    ok(s == 200 and sh == [], "API (A's session): B's sheet is not A's to read", [s, sh])

    section("4e. too long: refused, not counted; handed to the computer, never taken again")
    rid5 = add_link(T["a"], IG.format("EXAMPLE0105"))
    code = worker_once()
    ok(code == 0, "worker once: exit 0", code)
    r = one(f"select status, reason, left(note, 40) as note from public.requests where id = '{rid5}'")
    ok(r and r["status"] == "error" and r["reason"] == "too_long" and (r["note"] or "").startswith("During the beta"),
       "SQL: error, reason too_long, the beta's note", r)
    api = my_requests(T["a"], rid5)
    ok(api.get("reason") == "too_long", "API (A's session): reason too_long", api)
    led = ledger_of(rid5)
    ok(len(led) == 1 and led[0]["outcome"] == "too_long" and not led[0]["counted"] and led[0]["usd"] == 0,
       "SQL processing_ledger: too_long, not counted, 0 $", led)
    # the app's « Make it on your computer » (retryRow, served + too_long_handover): back in line, reason kept
    s, out = http("PATCH", f"/rest/v1/requests?id=eq.{rid5}&status=in.(error)",
                  {"status": "queued", "note": None, "processed_at": None, "reason": "too_long"}, token=T["a"],
                  headers={"Prefer": "return=representation"})
    ok(s == 200 and len(out or []) == 1, "API (A's session): the link handed to the computer (queued, too_long)", [s, out])
    before = claim_of(rid5)
    code = worker_once()
    ok(code == 0, "worker once: exit 0", code)
    r = one(f"select status, reason from public.requests where id = '{rid5}'")
    ok(r == {"status": "queued", "reason": "too_long"} and claim_of(rid5) == before and len(ledger_of(rid5)) == 1,
       "SQL: the handed link stays queued, never claimed again", [r, claim_of(rid5), before])

    section("4f. Redo of A's sheet: the page's photos kept, the new one under the attempt's prefix")
    rid6 = add_link(T["a"], IG.format("EXAMPLE0101"), theme="strength", note="Redo: shorter steps", slug="e2e-squat")
    code = worker_once()
    ok(code == 0, "worker once: exit 0", code)
    r = one(f"select status, reason, slug, note from public.requests where id = '{rid6}'")
    ok(r and r["status"] == "done" and r["slug"] == "e2e-squat", "SQL: the Redo is done, same slug", r)
    a2 = (claim_of(rid6) or {}).get("attempt")
    s, sh = http("GET", "/rest/v1/sheets?select=slug,html,thumbnail&slug=eq.e2e-squat", token=T["a"])
    html2 = sh[0]["html"] if s == 200 and sh else ""
    ok(f"img/{a1}-1.jpg" in html2 and f"img/{a1}-2.jpg" in html2 and f"img/{a2}-new.jpg" in html2,
       "API (A's session): the new HTML shows the kept photos (first attempt's names) and the new one (this attempt's)",
       {"a1": a1, "a2": a2, "imgs": re.findall(r"img/[^\"]+", html2)})
    objs = objects(U["a"], "e2e-squat")
    ok(all(f"{U['a']}/e2e-squat/img/{a1}-{f}" in objs for f in ("thumb.jpg", "1.jpg", "2.jpg"))
       and f"{U['a']}/e2e-squat/img/{a2}-new.jpg" in objs and not [o for o in objs if f"{a2}-{a1}-1.jpg" in o or f"{a2}-{a1}-2.jpg" in o],
       "SQL storage.objects: old photos still there, the new one under <attempt>-new.jpg, the kept ones not sent again", objs)
    s, data = signed_get(T["a"], f"{U['a']}/e2e-squat/img/{a2}-new.jpg")
    ok(s == 200 and data and b"e2e-squat/new.jpg" in data, "Storage (A's session): the Redo's new photo reads", [s, (data or b"")[:30]])
    led = ledger_of(rid6)
    ok(len(led) == 1 and led[0]["outcome"] == "published" and not led[0]["counted"], "SQL processing_ledger: the first Redo is free", led)

    section("4g. slug_taken: the phone takes the slug while the worker makes the video, the worker renames")
    rid7 = add_link(T["a"], IG.format("EXAMPLE0106"))
    p = worker_once(background=True)
    for _ in range(300):
        if (HOOKS / "making-EXAMPLE0106").exists():
            break
        time.sleep(0.1)
    s, out = http("POST", "/rest/v1/sheets", {"slug": "e2e-lunge", "theme": "strength", "group": "Legs", "title": "Lunge (phone)",
                                              "html": "<p>made on the phone</p>"}, token=T["a"], headers={"Prefer": "return=minimal"})
    ok(s == 201, "API (A's session): a sheet e2e-lunge written meanwhile", [s, out])
    (HOOKS / "go-EXAMPLE0106").write_text("1")
    out, _ = p.communicate(timeout=180)
    show(out)
    ok(p.returncode == 0, "worker once: exit 0", p.returncode)
    r = one(f"select status, slug, reason, note from public.requests where id = '{rid7}'")
    new_slug = (r or {}).get("slug") or ""
    # the claim's `taken` was read before the phone's write: served.py renames only on a `slug_taken` answer
    ok(r and r["status"] == "done" and new_slug.startswith("e2e-lunge") and new_slug != "e2e-lunge",
       "SQL: slug_taken answered, published under a new slug", r)
    phone = one("select html from public.sheets where slug = 'e2e-lunge'")
    ok(phone == {"html": "<p>made on the phone</p>"}, "SQL: the phone's sheet e2e-lunge is untouched", phone)
    s, sh = http("GET", f"/rest/v1/sheets?select=slug&slug=eq.{new_slug}", token=T["a"])
    ok(s == 200 and len(sh) == 1, f"API (A's session): the renamed sheet {new_slug} is there", [s, sh])
    objs = objects(U["a"], new_slug)
    ok(len(objs) == 3, f"SQL storage.objects: 3 photos under <A>/{new_slug}/img/", objs)
    ok(objects(U["a"], "e2e-lunge") == [], "SQL storage.objects: nothing written in the phone's folder e2e-lunge", objects(U["a"], "e2e-lunge"))

    section("4h. paused: nothing taken, my_processing says why; then resumed")
    sql("update public.worker_settings set paused = true")
    rid8 = add_link(T["a"], IG.format("EXAMPLE0107"))
    code = worker_once()
    ok(code == 0, "worker once (paused): exit 0", code)
    ok(one(f"select status from public.requests where id = '{rid8}'") == {"status": "queued"} and claim_of(rid8) is None,
       "SQL: the link stays queued, no claim", claim_of(rid8))
    mp = my_processing(T["a"])
    ok(isinstance(mp, dict) and mp.get("waiting") == "paused", "API my_processing() (A): waiting 'paused'", mp)
    sql("update public.worker_settings set paused = false")
    mp = my_processing(T["a"])
    ok(isinstance(mp, dict) and mp.get("waiting") is None, "API my_processing() (A): waiting null once resumed", mp)
    code = worker_once()
    r = one(f"select status, slug from public.requests where id = '{rid8}'")
    ok(code == 0 and r and r["status"] == "done", "resumed: the link is published", [code, r])

    section("5. my_processing() for each account, as the app reads it")
    exp = {"a": (True, 3, 10), "b": (True, 1, 10), "c": (False, 0, 10), "owner": (True, 0, 1000)}
    for k, (srv, used, lim) in exp.items():
        mp = my_processing(T[k])
        ok(isinstance(mp, dict) and (mp.get("served"), mp.get("used"), mp.get("limit")) == (srv, used, lim)
           and mp.get("waiting") is None and mp.get("caps") == ["too_long_handover"] and mp.get("resets_at"),
           f"my_processing() ({k}): served {srv}, used {used}, limit {lim}, waiting null, caps [too_long_handover]", mp)
    s, out = http("POST", "/rest/v1/rpc/send_feedback", {"p_body": "e2e: the sheet came out well", "p_shot": None,
                                                        "p_context": {"screen": "e2e", "w": 390}}, token=T["a"])
    fb = rows(f"select body, context from public.feedback where user_id = '{U['a']}'")
    ok(s == 200 and isinstance(out, str) and len(fb) == 1 and fb[0]["body"] == "e2e: the sheet came out well",
       "send_feedback (A's session): a row in feedback", [s, out, fb])
    s, out = http("POST", "/rest/v1/rpc/send_feedback", {"p_body": "anon"})
    ok(s in (401, 403), "send_feedback with the anon key alone: refused", [s, out])

    section("6. what the worker's role cannot do (its real token, PostgREST and Storage)")
    s, out = http("GET", "/rest/v1/users?select=id", token=tok_w, headers={"Accept-Profile": "auth"})
    ok(s >= 400, "PostgREST: auth.users is not reachable (Accept-Profile: auth)", [s, out])
    try:
        sql("begin; set local role reelbook_worker; select count(*) from auth.users; rollback;", user="supabase_admin")
        ok(False, "SQL as reelbook_worker: select auth.users is refused", "it was allowed")
    except RuntimeError as e:
        ok("permission denied" in str(e), "SQL as reelbook_worker: select auth.users is refused", str(e)[:200])
    for table in ("notes", "requests", "sheets", "feedback", "request_claims", "processing_ledger", "worker_keys"):
        s, out = http("GET", f"/rest/v1/{table}?select=*", token=tok_w)
        ok(s >= 400 or out == [], f"PostgREST: {table} gives the worker nothing", [s, str(out)[:200]])
    s, out = http("PATCH", f"/rest/v1/requests?id=eq.{rid_c}", {"status": "done"}, token=tok_w, headers={"Prefer": "return=representation"})
    ok((s >= 400 or out == []) and one(f"select status from public.requests where id = '{rid_c}'") == {"status": "queued"},
       "PostgREST: the worker cannot update a request directly", [s, out])
    s, out = http("POST", f"/storage/v1/object/sheets/{U['a']}/e2e-elsewhere/img/x.jpg", b"\xff\xd8x\xff\xd9", token=tok_w, raw=True,
                  headers={"Content-Type": "image/jpeg", "x-upsert": "false"})
    ok(s >= 400 and objects(U["a"], "e2e-elsewhere") == [], "Storage: no upload outside a declared folder", [s, out])
    s, out = http("POST", f"/storage/v1/object/sheets/{U['a']}/e2e-squat/img/{a2}-late.jpg", b"\xff\xd8x\xff\xd9", token=tok_w, raw=True,
                  headers={"Content-Type": "image/jpeg", "x-upsert": "false"})
    ok(s >= 400 and f"{U['a']}/e2e-squat/img/{a2}-late.jpg" not in objects(U["a"], "e2e-squat"),
       "Storage: no upload in a published page's folder once its lease is over", [s, out])
    s, out = http("POST", f"/storage/v1/object/sheets/{photo}", b"\xff\xd8x\xff\xd9", token=tok_w, raw=True,
                  headers={"Content-Type": "image/jpeg", "x-upsert": "true"})
    s2, data = signed_get(T["a"], photo)
    ok(s >= 400 and data and b"e2e-squat/1.jpg" in data, "Storage: no overwrite of a published photo (x-upsert)", [s, out])
    s, out = http("DELETE", f"/storage/v1/object/sheets/{photo}", token=tok_w)
    ok(photo in objects(U["a"], "e2e-squat"), "Storage: the worker cannot delete a photo (DELETE one object)", [s, out])
    s, out = http("DELETE", "/storage/v1/object/sheets", {"prefixes": [photo]}, token=tok_w)
    ok(photo in objects(U["a"], "e2e-squat"), "Storage: the worker cannot delete a photo (DELETE prefixes)", [s, out])
    s, out = http("POST", "/storage/v1/object/list/sheets", {"prefix": f"{U['a']}/e2e-squat/img/", "limit": 100}, token=tok_w)
    ok(s >= 400 or out == [], "Storage: the worker lists nothing of a page without a lease", [s, str(out)[:200]])
    s, data = signed_get(tok_w, photo)
    ok(data is None, "Storage: the worker signs no URL of a page without a lease", s)
    for fn, args in (("my_processing", {}), ("send_feedback", {"p_body": "x"}), ("served", {"uid": U["a"]}),
                     ("glossary_put", {}), ("share_files", {}), ("my_quota", {}), ("p10_sweep", {}), ("worker_glossary_put", {})):
        s, out = http("POST", f"/rest/v1/rpc/{fn}", args, token=tok_w)
        if fn == "worker_glossary_put":
            ok(s != 200, f"PostgREST rpc/{fn} (a worker_* function, S1b) answers without a lease: refused", [s, str(out)[:160]])
            continue
        ok(s in (401, 403, 404), f"PostgREST: rpc/{fn} refused to the worker", [s, str(out)[:200]])
    anon_fns = [r["f"] for r in rows("""select p.proname as f from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and p.proname not like 'worker\\_%' and has_function_privilege('reelbook_worker', p.oid, 'execute')
        order by 1""")]
    ok(set(anon_fns) <= {"beta_seats", "join_waitlist", "share_invites", "touch_updated_at"},
       "the only functions of public outside worker_* the role may execute are the public key's (granted anon)", anon_fns)
    s, out = http("POST", "/rest/v1/rpc/beta_seats", {}, token=tok_w)
    print(f"note rpc/beta_seats with the worker's token: HTTP {s} (the role is granted anon, decision 24: it gets what the "
          "public key already gets: beta_seats, share_invites, join_waitlist)")

    section("4c-4d. still never taken: C's link, A's YouTube link")
    for rid, who in ((rid_c, "C's link (not served)"), (rid_yt, "A's YouTube link")):
        r = one(f"select status, reason from public.requests where id = '{rid}'")
        ok(r == {"status": "queued", "reason": None} and claim_of(rid) is None and ledger_of(rid) == [],
           f"SQL: {who} queued, never claimed, no ledger row", [r, claim_of(rid), ledger_of(rid)])
    api = my_requests(T["c"], rid_c)
    ok(api.get("status") == "queued", "API (C's session): C's link still Not started", api)

    section("4i. the key revoked: the worker is refused and stops with code 3")
    sql(f"update public.worker_keys set revoked_at = now() where kid = '{KID}'")
    rid9 = add_link(T["a"], IG.format("EXAMPLE0108"))
    code = worker_once()
    ok(code == 3, "worker once: exit 3 (token refused)", code)
    ok(one(f"select status from public.requests where id = '{rid9}'") == {"status": "queued"} and claim_of(rid9) is None,
       "SQL: the link stays queued, never claimed", claim_of(rid9))
    s, out = http("POST", "/rest/v1/rpc/worker_claim", {"p_attempt": str(uuid.uuid4()), "p_lease_s": 600, "p_skip_hosts": []}, token=tok_w)
    ok(s in (401, 403), "PostgREST rpc/worker_claim with the revoked key: refused", [s, out])

    section("the user owns what the worker wrote: A deletes a published sheet's photos (as the app's « Delete »)")
    gone = objects(U["a"], new_slug)
    print("info storage.objects owner_id of the worker's uploads: " +
          json.dumps(rows(f"select distinct owner_id from storage.objects where name like '{U['a']}/{new_slug}/%'")))
    s, out = http("DELETE", "/storage/v1/object/sheets", {"prefixes": gone}, token=T["a"])
    ok(s == 200 and objects(U["a"], new_slug) == [], f"Storage (A's session): the worker's photos of {new_slug} deleted by A",
       [s, objects(U["a"], new_slug)])

    section("7. glossary pass on the server")
    print("skip the lot S3 (« P10 S3 — the server runs the glossary pass ») is not on main: to replay after S3")

    print(f"\n{oks} ok, {len(fails)} failed")
    for f in fails:
        print("  failed: " + f)
    return 1 if fails else 0


if __name__ == "__main__":
    sys.exit(main())
