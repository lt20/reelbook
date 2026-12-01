# End to end on a local Supabase (hosted worker, mode served)

`p10-served.sh` runs the hosted worker (`server/served.py`, mode `served`) against a fresh **local** Supabase: the real
Auth, PostgREST and Storage APIs, and the real Postgres role `reelbook_worker` with a token signed by the stack's own
JWT secret. It checks what the SQL bench (`tests/sql/p10-worker`) cannot: Storage switching to the worker's role, the
storage policies, PostgREST's answers to that role, and the app's reads with a user's session.

```bash
tests/e2e-local/p10-served.sh            # about 1 minute once the images are pulled; exit 0 = every check passed
RB_E2E_KEEP=1 tests/e2e-local/p10-served.sh   # keep the stack afterwards; remove it with: tests/e2e-local/p10-served.sh down
```

Needs Docker, the Supabase CLI and Python 3.11+. Pillow (the worker opens a Redo page's photos with it) is installed in
a venv of the scratch folder when the Python in use has none. Not run by CI.

- **Never the hosted project, no network call to a model or a video host.** The media part is
  `fake_media_job.py`: same contract as `server/media_job.py`, a ready-made sheet per link code (`EXAMPLE0101`…).
  The glossary pass's model is `fake_glossary_job.py`: same contract as `server/glossary_job.py`, an answer built from
  the sheets it is given (three kitesurf words); the real `server/glossary.py` runs it, checks it and sends it.
  `run_worker.py` starts `served.main("once")` with those two commands and a preflight that only reads the token.
- **Ports** 54660-54669 by default (`RB_E2E_PORTS=5466`), project `rb-p10e2e` (`RB_E2E_ID`), scratch folder
  `RB_E2E_DIR` (default under `$TMPDIR`). The stack is stopped and its volumes dropped at the end. No other stack is
  ever stopped.
- **Secrets.** The stack's JWT secret and service key stay in the process environment, never printed. The worker's
  token is written mode 600 in the scratch folder, removed with it.

What it does: `supabase/schema.sql` applied whole twice (no error, no `reelbook:` line); four confirmed accounts
(the owner with its override row, A on a beta seat, B admitted through a share, C exempt without override, so not
served); `beta_settings`; the key in `worker_keys`. Then, through the worker: A's Instagram link published with its
photos, B's link, C's link and A's YouTube link never taken, a video too long refused then handed to the computer and
never taken again, a Redo (kept photos under their old names, the new one under the attempt's prefix, free), a
`slug_taken` (the phone takes the slug while the video is made) and the rename, `paused` (nothing taken,
`my_processing().waiting = 'paused'`), and the key revoked (exit code 3). Each result is read by SQL and through the APIs
with the user's session: `my_processing()` for each account, a photo read by signed URL with A's session but not C's,
`send_feedback`. Last, what the worker's token cannot do: read `auth.users` or a user's tables, upload outside a
declared folder or over a photo, delete or list a photo, call a function that is not `worker_*` (except the three the
public key already calls, since the role is granted `anon`).

Then the server's glossary pass (lot S3, functions of S1d): A's sheet in the technique notebook `kitesurf` published,
the pass reads the glossary (`worker_glossary_get`), writes its words (`worker_glossary_put`): the words as the app
reads them with A's session, the sheet recorded as read, the cost in the ledger (`kind 'glossary'`) and the journal,
the same put and a cost sent again (replayed, no second word nor cost). A Redo of that sheet: the new word added, the
old links kept (one word is gone from the text), the sheet not marked read. A pass refused by the worker's own checks:
its cost alone by `worker_glossary_cost`, then a put for the same key answers `closed`. Last, S1c: a link queued with
`reason = 'needs_computer'` and no ledger row is never taken; `my_processing().waiting` is `day_cap`, then `month_cap`
(`worker_settings` lowered for the test, then put back).

Note for the accounts: with a `beta_settings` row, every confirmed account that is not exempt is served (`served()`);
an account the server does not serve is an exempt one without the override, or one with `account_quotas.served = false`.
