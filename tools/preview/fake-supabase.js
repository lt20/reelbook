// Fake supabase-js for the Reelbook preview (tools/preview/build.sh). Never shipped in app/.
// Data: window.__FAKE (vendor/fake-data.js) = {user_themes, sheets, sessions, notes, requests, ...}.
// Writes stay in memory (a reload starts again from fake-data.js).
// Query options:
//   ?noauth                         no session: the app shows the sign-in screen
//   ?missing=sessions,practice_log  those tables answer like a backend without them
//                                   (PostgREST PGRST205, HTTP 404); a table.column entry
//                                   (?missing=sheets.search_text): a read selecting that column answers
//                                   42703 « column … does not exist » (HTTP 400), and the rows lose it
//                                   ?missing=glossary_words: a backend before P11 (no underline, no word list)
//   ?empty=sheets,sessions,...      those tables start with no row (an empty account: ?empty=all)
//   ?links=2                        requests: only the first 2 not done, queued (P8 R1: a new account with 2 links sent)
//   ?fixes=2                        requests: adds that many « Something wrong? » fixes (P8 R20: note « Redo: … », slug the sheet)
//   ?more                           P9 H: 8 notebooks, 5 sessions, videos on the way for every tile badge
//   ?nbs=1                          P9 H: only the first n notebooks and what is theirs
//   ?quota                          my_quota() answers (L29: the usage line of Settings); without it, PGRST202
//   ?nb=cook                        adds that library notebook, empty (P9 S: Delete notebook); ?sckey: an iPhone shortcut key
//   ?quota=full                     and a new link is refused: « quota: 10 links per day » (P0001, HTTP 400)
//   ?confirm=off                    signUp gives a session at once (email confirmation off, today's hosted project)
//   ?own                            nothing here: pick an own backend in the app; a code may be longer than 6 digits
//   ?served=<used>                  P10 S4: my_processing() says the server serves this account, <used> of 10 this month;
//                                   send_feedback() answers (nothing kept); without it, both PGRST202
//   &waiting=paused|month_cap|day_cap  and my_processing() says why the server takes nothing now (lot S1c's field)
//   &limit=<n>                      its monthly limit (10 by default; 0: the server makes nothing for this account)
//   &caps=too_long_handover         lot S1c's `caps`: the server leaves a too-long video handed to the computer
//   &fb=empty|gone                  send_feedback() answers nothing (a 404 with an empty body), or is missing (PGRST202)
//   ?owner[=paused|quiet|over]      P10 S7: owner_dashboard() answers as to the owner (a month under way; paused: the
//                                   server stopped, near the cap; quiet: the 1st of a month, nothing yet; over: 120 %
//                                   of a cap lowered to 600 $ after the spend); without it
//                                   {ok: false}, as to every other account
//   ?hosted                         P10 A: the server works for this account (user_metadata.reelbook_hosted_at): on the
//                                   hosted backend (the preview's default) the app is in its hosted mode
//   ?resend=soon|hour|offline       resend and resetPasswordForEmail answer that (L41); ?net=off: every auth call fails
// Auth (L41), the answers measured on a real Auth (progress/2026-11-07-L41.md), by address (signUp, signIn):
//   exists@…  HTTP 422 user_already_exists · oldexists@…  a user without identities · pending@…  sign-in: email_not_confirmed
//   soon@…  sign-up: « after 42 seconds » · hour@…  sign-up: email rate limit · wrong@…  sign-in: invalid_credentials
// Codes: 123456 good; 111111 otp_expired (HTTP 403, wrong and expired alike); 999999 HTTP 429 over_request_rate_limit;
//   a password « same-password-1 » answers same_password; window.__fakeLink() is the session of an email's link.
// Storage: a signed URL for <user id>/<slug>/<rel> is the local file files/<slug>/<rel>.
// R11, the Edge Function share (functions.invoke('share')) and session_shares: ?share&#s-PREVIEWshareToken00001 is a session
//   « Shadow boxing du mardi » sent by Laurent (3 exercises; the account already has jab-cross by the same video).
//   ?share       (needed for the incoming share) · ?share=gone  the link is revoked · ?share=quota  the copy is refused: « quota: 200 MB of photos »
//   ?share=own   the link is one of this account's own · ?share=done  already copied once
//   ?missing=session_shares  a backend without the table and the function (the share row says « Coming soon »)
//   ?name        the account already has its share name (user_metadata.share_name = Laurent)
// P12, a link to one sheet: #s-PREVIEWsheetToken00001 (with ?share) is the first of the two sheets above, alone (GET and
//   dry run answer kind 'sheet'); ?share=have keeps that sheet in the account (« You already have it »);
//   ?missing=session_shares.sheet_slug  a backend before P12 (the sheet's Share says « Coming soon on this Reelbook »)
// R12, the same link signed out (?noauth&share&#s-PREVIEWshareToken00001): the GET (functions.invoke('share?token=…'))
//   answers the title only; ?invites=<n>  share_invites and my_invites answer {left: n} (absent: PGRST202, no invite line);
//   with ?seats=50 the beta is full (the invite line, or the waiting list with ?invites=0)
(function () {
  const D = window.__FAKE || {};
  const U = {id: 'u1', email: 'demo@reelbook.test'};
  // ?cli: rb.py login has run (#welcome, L43); ?new: an account made a minute ago
  if (new URLSearchParams(location.search).has('cli')) U.user_metadata = {reelbook_cli_at: new Date().toISOString()};
  // ?hosted (P10 A): the server worker has started for this account, as it writes it
  if (new URLSearchParams(location.search).has('hosted')) U.user_metadata = {...(U.user_metadata || {}), reelbook_hosted_at: new Date().toISOString()};
  if (new URLSearchParams(location.search).has('new')) U.created_at = new Date(Date.now() - 60000).toISOString();
  const params = new URLSearchParams(location.search);
  // A session the fake gave survives a reload, as a real one (the resume of L41).
  const fakeStore = {get() { try { return sessionStorage.getItem('fake.signedIn') === '1'; } catch { return false; } }, set(v) { try { if (v) sessionStorage.setItem('fake.signedIn', '1'); else sessionStorage.removeItem('fake.signedIn'); } catch { /* preview only */ } }};
  let signedIn = !params.has('noauth') || fakeStore.get();
  const missing = new Set((params.get('missing') || '').split(',').map(s => s.trim()).filter(Boolean));
  const allSheets = (D.sheets || []).map(r => ({...r})); // R12: the sender's sheets, also for an empty account (?empty=all)
  for (const t of (params.get('empty') || '').split(',').map(s => s.trim()).filter(Boolean)) {
    if (t === 'all') { for (const k of Object.keys(D)) if (k !== 'user_themes') D[k] = []; } else D[t] = [];
  }
  if (params.has('name')) U.user_metadata = {...(U.user_metadata || {}), share_name: 'Laurent'};
  // P9 S: ?nb=cook adds that empty notebook (Notebook ⋯ › Delete notebook, active); ?sckey: an iPhone shortcut key
  // made on 1 Nov, last used on 7 Nov (the line of Settings › iPhone shortcut)
  if (params.get('nb')) D.user_themes = [...(D.user_themes || []), {id: params.get('nb'), title: null, description: '', groups: [], builtin: true, position: 9, created_at: '2026-11-08T10:00:00Z'}];
  if (params.has('sckey')) D.capture_tokens = [{id: 'k1', label: 'iPhone', created_at: '2026-11-01T10:00:00Z', last_used_at: '2026-11-07T18:00:00Z', revoked_at: null}];
  // R11: the sender's side of the incoming share. Its two new sheets are taken out of this account (their photos stay
  // in files/, so the copy shows them under the same slugs); the session that held them goes too.
  const SHARE_TOKEN = 'PREVIEWshareToken00001', SENT = ['session-shadow-garde', 'session-shadow-esquives'];
  const pool = allSheets.filter(r => SENT.includes(r.slug));
  const SHEET_TOKEN = 'PREVIEWsheetToken00001'; // P12
  if (params.has('share') && params.get('share') !== 'have') { // without it, the account's data stay as the other lots' captures know them
    D.sheets = (D.sheets || []).filter(r => !SENT.includes(r.slug));
    D.sessions = (D.sessions || []).filter(s => !(s.items || []).some(i => SENT.includes(i.slug)));
  }
  const jab = allSheets.find(r => r.slug === 'jab-cross');
  const sent = {title: 'Shadow boxing du mardi', notebook: {id: 'fight', title: 'Fight techniques'}, sender: 'Laurent',
    items: [[jab, '3 × 1 min'], [pool[0], '3 × 8'], [pool[1], '2 × 10']].filter(x => x[0])};
  let copied = params.get('share') === 'done' ? 'shadow-boxing-du-mardi' : null;
  const fnAnswer = (status, body) => ({data: null, error: Object.assign(new Error('Edge Function returned a non-2xx status code'), {name: 'FunctionsHttpError', context: new Response(JSON.stringify(body), {status})})});
  // P12: the one sheet of SHEET_TOKEN (dry run, copy, « existing » when the account has it)
  const invokeSheet = async body => {
    const one = pool[0], mine = D.sheets.find(x => x.slug === one.slug);
    if (!signedIn) return fnAnswer(401, {error: 'signin', message: 'Sign in to Reelbook to add this session.'});
    if (body.dry_run) return {data: {kind: 'sheet', sender_name: sent.sender, title: one.title, count: 1, notebook: sent.notebook,
      items: [{title: one.title, dose: '', author: (one.source || {}).author || '', have: !!mine, mine: mine ? mine.title : null}],
      copy: mine ? {slug: mine.slug, notebook: mine.theme} : null}, error: null};
    if (mine) return {data: {kind: 'sheet', slug: mine.slug, notebook: sent.notebook, existing: true}, error: null};
    const nb = body.notebook || 'fight';
    if (!(D.user_themes || []).some(t => t.id === nb)) D.user_themes.push({id: nb, title: sent.notebook.title, description: '', groups: [], builtin: true, position: 9, created_at: now()});
    D.sheets.push({...clone(one), theme: nb, source: {...(one.source || {}), share: SHEET_TOKEN, shared_by: sent.sender}, added_at: now()});
    return {data: {kind: 'sheet', slug: one.slug, notebook: {id: nb, title: ((D.user_themes || []).find(t => t.id === nb) || {}).title || sent.notebook.title}, existing: false, kept: 0, copied: 1}, error: null};
  };
  const invokeShare = async body => {
    await new Promise(r => setTimeout(r, 150));
    if (missing.has('session_shares')) return fnAnswer(404, {code: 'NOT_FOUND', message: 'Requested function was not found'});
    if (body && body.token === SHEET_TOKEN && params.has('share') && pool[0]) return invokeSheet(body);
    if (!body || body.token !== SHARE_TOKEN || params.get('share') === 'gone') return fnAnswer(404, {error: 'not_found', message: 'This link no longer works. Ask for a new one.'});
    if (!signedIn) return fnAnswer(401, {error: 'signin', message: 'Sign in to Reelbook to add this session.'});
    if (params.get('share') === 'own') return fnAnswer(409, {error: 'own', message: 'This session is already yours.'});
    if (body.dry_run) {
      return {data: {sender_name: sent.sender, title: sent.title, count: sent.items.length, notebook: sent.notebook,
        items: sent.items.map(([r, dose]) => ({title: r.title, dose, author: (r.source || {}).author || '', have: D.sheets.some(x => x.slug === r.slug), mine: D.sheets.some(x => x.slug === r.slug) ? r.title : null})),
        copy: copied ? {slug: copied, notebook: 'fight'} : null}, error: null};
    }
    if (copied) return {data: {slug: copied, notebook: sent.notebook, existing: true}, error: null};
    if (params.get('share') === 'quota') return fnAnswer(403, {error: 'quota', message: 'Not enough room in your Reelbook for this session (200 MB of photos). Delete sheets you no longer need, or ask whoever runs this backend for more.'});
    const nb = body.notebook || 'fight';
    if (!(D.user_themes || []).some(t => t.id === nb)) D.user_themes.push({id: nb, title: sent.notebook.title, description: '', groups: [], builtin: true, position: 9, created_at: now()});
    for (const [r] of sent.items) if (!D.sheets.some(x => x.slug === r.slug)) D.sheets.push({...clone(r), theme: nb, added_at: now()});
    copied = 'shadow-boxing-du-mardi';
    D.sessions.push({id: uid(), slug: copied, theme: nb, title: sent.title, format: '', why: '', key_points: [], source: {share: SHARE_TOKEN, shared_by: sent.sender}, origin: 'user', thumbnail: '',
      items: sent.items.map(([r, dose]) => ({slug: r.slug, dose})), created_at: now(), updated_at: now()});
    return {data: {slug: copied, notebook: {id: nb, title: ((D.user_themes || []).find(t => t.id === nb) || {}).title || sent.notebook.title}, existing: false, kept: 1, copied: pool.length}, error: null};
  };
  // R12: the GET of a link's page, to anybody: the sender, the title, the notebook's title and the count only
  const previewShare = async token => {
    await new Promise(r => setTimeout(r, 150));
    if (missing.has('session_shares')) return fnAnswer(404, {code: 'NOT_FOUND', message: 'Requested function was not found'});
    if (token === SHEET_TOKEN && params.has('share') && pool[0]) return {data: {kind: 'sheet', sender_name: sent.sender, title: pool[0].title, notebook_title: sent.notebook.title, count: 1}, error: null}; // P12
    if (token !== SHARE_TOKEN || params.get('share') === 'gone') return fnAnswer(404, {error: 'not_found', message: 'This link no longer works. Ask for a new one.'});
    return {data: {kind: 'session', sender_name: sent.sender, title: sent.title, notebook_title: sent.notebook.title, count: sent.items.length}, error: null};
  };
  if (params.has('links')) D.requests = (D.requests || []).filter(r => r.status !== 'done').slice(0, Number(params.get('links')) || 0).map(r => ({...r, status: 'queued', note: null, processed_at: null}));
  // P8 R20: fixes of two sheets of the fixtures (pompes-inclinees, jab-cross), queued an hour ago
  if (params.has('fixes')) {
    const FIX = [['pompes-inclinees', 'The hands should be under the shoulders, not wider'], ['jab-cross', 'The cross turns the back foot: add it to the key points']];
    for (const [slug, text] of FIX.slice(0, Number(params.get('fixes')) || 1)) {
      const s = (D.sheets || []).find(x => x.slug === slug); if (!s) continue;
      (D.requests = D.requests || []).push({id: 'fix-' + slug, url: (s.source || {}).url, status: 'queued', theme: s.theme, slug, note: 'Redo: ' + text, created_at: new Date(Date.now() - 3600e3).toISOString(), processed_at: null});
    }
  }
  // P9 H: ?more, a fuller account for the home page: 4 more notebooks (8 in all, one with a long name), 1 more session
  // (5) made of sheets already there, and videos on the way for every badge (a count, a red dot); ?nbs=<n> keeps the
  // first n notebooks and what belongs to them (an account with one notebook).
  if (params.has('more')) {
    const ago = h => new Date(Date.now() - h * 3600e3).toISOString();
    for (const id of ['mobility', 'run', 'climb', 'cook']) (D.user_themes = D.user_themes || []).push({id, title: null, description: '', groups: null, builtin: true, position: D.user_themes.length});
    const base = (D.sessions || []).find(x => x.theme === 'strength');
    if (base) for (const [slug, title, d] of [['session-haut-du-corps', 'Haut du corps express', 9]]) D.sessions.push({...base, id: 'ses-' + slug, slug, title, origin: 'user', created_at: `2026-10-0${d}T08:00:00Z`, updated_at: `2026-10-0${d}T08:00:00Z`});
    const r = (id, url, status, theme, h, note = null) => (D.requests = D.requests || []).push({id, url, status, theme, slug: null, note, created_at: ago(h), processed_at: null});
    r('more-1', 'https://www.instagram.com/reel/PREVIEW0901/', 'queued', 'strength', 5);
    r('more-2', 'https://www.tiktok.com/@coach.demo/video/7400000000000000201', 'queued', 'strength', 4);
    r('more-3', 'https://www.instagram.com/reel/PREVIEW0903/', 'error', 'fight', 6, 'Video unavailable: the post is private or was deleted.');
    r('more-4', 'https://www.youtube.com/shorts/PREVIEW0904', 'queued', 'mobility', 3);
    r('more-5', 'https://www.instagram.com/reel/PREVIEW0905/', 'error', 'mobility', 2, 'Video unavailable: the post is private or was deleted.');
    r('more-6', 'https://www.instagram.com/reel/PREVIEW0906/', 'queued', 'run', 1);
  }
  if (params.has('nbs')) {
    const keep = new Set((D.user_themes || []).slice(0, Number(params.get('nbs')) || 1).map(t => t.id));
    D.user_themes = D.user_themes.filter(t => keep.has(t.id));
    for (const k of ['sheets', 'sessions', 'requests']) D[k] = (D[k] || []).filter(x => !x.theme || keep.has(x.theme));
  }
  const local = p => 'files/' + String(p).replace(/^u1\//, '');
  const uid = () => 'fake-' + Math.random().toString(36).slice(2, 10);
  const now = () => new Date().toISOString();
  const DEFAULTS = {
    requests: () => ({id: uid(), status: 'queued', theme: null, slug: null, note: null, created_at: now(), processed_at: null}),
    sessions: () => ({id: uid(), format: '', why: '', key_points: [], source: {}, origin: 'user', thumbnail: '', items: [], created_at: now(), updated_at: now()}),
    sheets: () => ({id: uid(), kind: 'sheet', summary: '', duration: '', thumbnail: '', source: {}, html: '', added_at: now()}),
    notes: () => ({body: '', updated_at: now()}),
    user_themes: () => ({description: '', groups: [], builtin: false, position: 0, created_at: now()}),
    capture_tokens: () => ({id: uid(), created_at: now(), last_used_at: null, revoked_at: null}), // L28
    session_shares: () => ({token: 'PREVIEWmine' + Math.random().toString(36).slice(2, 13).padEnd(11, '0'), owner: U.id, created_at: now(), revoked_at: null}) // R11
  };
  const KEYS = {notes: ['slug'], user_themes: ['id'], sheets: ['slug'], sessions: ['slug']};
  const clone = v => JSON.parse(JSON.stringify(v));
  const cmp = (a, b) => (a == null) - (b == null) || (a < b ? -1 : a > b ? 1 : 0);

  class Query {
    constructor(table) { this.t = table; this.f = []; this.op = 'select'; this.one = 0; this.sorts = []; this.max = null; this.opts = {}; }
    select(cols) { this.cols = String(cols || '').split(',').map(c => c.trim().replace(/"/g, '')); return this; }
    order(col, {ascending = true} = {}) { this.sorts.push([col, ascending]); return this; }
    limit(n) { this.max = n; return this; }
    range(from, to) { this.from = from; this.max = to - from + 1; return this; }
    eq(k, v) { this.f.push(r => r[k] === v); return this; }
    neq(k, v) { this.f.push(r => r[k] !== v); return this; }
    in(k, vs) { this.f.push(r => vs.includes(r[k])); return this; }
    gte(k, v) { this.f.push(r => r[k] != null && r[k] >= v); return this; }
    lte(k, v) { this.f.push(r => r[k] != null && r[k] <= v); return this; }
    gt(k, v) { this.f.push(r => r[k] != null && r[k] > v); return this; }
    lt(k, v) { this.f.push(r => r[k] != null && r[k] < v); return this; }
    // P8 R19: .like('slug', 'session/%') (PostgREST like: % any run, _ one character, case-sensitive)
    like(k, pat) { const re = new RegExp('^' + String(pat).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*').replace(/_/g, '.') + '$'); this.f.push(r => typeof r[k] === 'string' && re.test(r[k])); return this; }
    is(k, v) { this.f.push(r => (v === null ? r[k] == null : r[k] === v)); return this; }
    not(k, op, v) { this.f.push(op === 'is' ? (r => (v === null ? r[k] != null : r[k] !== v)) : (r => r[k] !== v)); return this; } // P8 R14: .not('level', 'is', null)
    match(o) { for (const k in o) this.eq(k, o[k]); return this; }
    single() { this.one = 1; return this; }
    maybeSingle() { this.one = 2; return this; }
    insert(r) { this.op = 'insert'; this.row = r; return this; }
    upsert(r, opts = {}) { this.op = 'upsert'; this.row = r; this.opts = opts; return this; }
    update(r) { this.op = 'update'; this.row = r; return this; }
    delete() { this.op = 'delete'; return this; }
    run() {
      if (missing.has(this.t)) {
        return {data: null, status: 404, statusText: 'Not Found', error: {code: 'PGRST205', details: null, hint: null,
          message: `Could not find the table 'public.${this.t}' in the schema cache`}};
      }
      const gone = [...missing].filter(m => m.startsWith(this.t + '.')).map(m => m.slice(this.t.length + 1));
      const asked = gone.find(c => (this.cols || []).includes(c));
      if (asked) {
        return {data: null, status: 400, statusText: 'Bad Request', error: {code: '42703', details: null, hint: null,
          message: `column ${this.t}.${asked} does not exist`}};
      }
      if (this.t === 'requests' && this.op === 'insert' && params.get('quota') === 'full') {
        return {data: null, status: 400, statusText: 'Bad Request', error: {code: 'P0001', details: null,
          hint: 'The count starts again at midnight UTC. For more, ask whoever runs this backend.', message: 'quota: 10 links per day'}};
      }
      const rows = D[this.t] = D[this.t] || [];
      for (const r of rows) for (const c of gone) delete r[c];
      const fresh = r => Object.assign((DEFAULTS[this.t] || (() => ({})))(), clone(r));
      let out;
      if (this.op === 'insert') {
        out = [].concat(this.row).map(fresh);
        rows.push(...out);
      } else if (this.op === 'upsert') {
        const keys = this.opts.onConflict ? this.opts.onConflict.split(',') : (KEYS[this.t] || ['id']);
        out = [].concat(this.row).map(r => {
          const hit = rows.find(x => keys.every(k => x[k] === r[k]));
          if (hit) return Object.assign(hit, clone(r));
          const n = fresh(r); rows.push(n); return n;
        });
      } else {
        out = rows.filter(r => this.f.every(f => f(r)));
        if (this.op === 'update') out.forEach(r => Object.assign(r, clone(this.row)));
        if (this.op === 'delete') D[this.t] = rows.filter(r => !out.includes(r));
        if (this.op === 'select') {
          for (const [col, asc] of [...this.sorts].reverse()) out = [...out].sort((a, b) => (asc ? 1 : -1) * cmp(a[col], b[col]));
          if (this.from) out = out.slice(this.from);
          if (this.max != null) out = out.slice(0, this.max);
        }
      }
      let data = clone(out);
      if (this.one) {
        if (data.length > 1 || (this.one === 1 && !data.length)) {
          return {data: null, status: 406, error: {code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned', details: null, hint: null}};
        }
        data = data[0] || null;
      }
      return {data, error: null, status: this.op === 'insert' ? 201 : 200};
    }
    then(ok, ko) { return Promise.resolve().then(() => this.run()).then(ok, ko); }
  }

  let seatReads = 0;
  // P10 S7: owner_dashboard() as the owner sees it (?owner); the times are minutes before now
  const fakeDashboard = mode => {
    const ago = m => new Date(Date.now() - m * 60000).toISOString();
    if (mode === 'quiet') return {ok: true, at: ago(0), paused: false, caps: {month_usd: 780, account_day_usd: 3, video_usd: 1.5},
      spend: {today_usd: 0, month_usd: 0}, videos: {today: {published: 0, failed: 0, in_progress: 0}, month: {published: 0, failed: 0, in_progress: 0}},
      average: {video_usd: null, with_failures_usd: null, glossary_usd: null}, accounts: [], recent: [], leases: []};
    const over = mode === 'over', hot = mode === 'paused' || over;
    return {ok: true, at: ago(0), paused: hot, caps: {month_usd: over ? 600 : 780, account_day_usd: 3, video_usd: 1.5},
      spend: {today_usd: hot ? 19.42 : 6.37, month_usd: over ? 720 : hot ? 702.15 : 214.5},
      videos: {today: {published: hot ? 31 : 9, failed: hot ? 2 : 1, in_progress: hot ? 0 : 1}, month: {published: hot ? 1004 : 296, failed: hot ? 23 : 9, in_progress: hot ? 0 : 1}},
      average: {video_usd: 0.5312, with_failures_usd: 0.5604, glossary_usd: 0.1843},
      accounts: [{id: '3f2a9c1e', videos: 10, usd: 7.4, last_at: ago(4)}, {id: 'b71d04aa', videos: 8, usd: 5.92, last_at: ago(38)},
        {id: '0c95e6d2', videos: 6, usd: 3.81, last_at: ago(190)}, {id: 'e4410f7b', videos: 2, usd: 1.33, last_at: ago(60 * 26)}],
      recent: [{at: ago(4), account: '3f2a9c1e', outcome: 'published', reason: null, usd: 0.19, platform: 'instagram', kind: 'glossary'},
        {at: ago(5), account: '3f2a9c1e', outcome: 'published', reason: null, usd: 0.61, platform: 'instagram', kind: 'video'},
        {at: ago(21), account: '0c95e6d2', outcome: 'failed', reason: 'fetch_blocked', usd: 0.02, platform: 'tiktok', kind: 'video'},
        {at: ago(38), account: 'b71d04aa', outcome: 'published', reason: null, usd: 0.48, platform: 'tiktok', kind: 'video'},
        {at: ago(52), account: 'b71d04aa', outcome: 'too_long', reason: 'too_long', usd: 0, platform: 'youtube', kind: 'video'},
        {at: ago(95), account: null, outcome: 'published', reason: null, usd: 0.57, platform: 'instagram', kind: 'video'}],
      leases: hot ? [] : [{account: 'e4410f7b', since: ago(1), until: new Date(Date.now() + 9 * 60000).toISOString()}]};
  };
  const fakeSeats = () => {
    const v = params.get('seats'); seatReads++;
    const taken = v === 'closed' ? 14 : v === 'last' ? (seatReads > 1 ? 50 : 49) : +v;
    return {taken, total: 50, open: v !== 'closed' && taken < 50, today_left: 7};
  };

  window.supabase = {
    createClient() {
      const subs = [];
      const emit = (event, session) => subs.forEach(cb => setTimeout(() => cb(event, session), 0));
      const session = () => (signedIn ? {user: U, access_token: 'fake'} : null);
      const fakeError = o => Object.assign(new Error(o.message), {name: 'AuthApiError'}, o);
      const SOON = {status: 429, code: 'over_email_send_rate_limit', message: 'For security purposes, you can only request this after 42 seconds.'};
      const HOUR = {status: 429, code: 'over_email_send_rate_limit', message: 'email rate limit exceeded'};
      const signIn = (event, email) => { signedIn = true; fakeStore.set(true); if (email) U.email = email; U.created_at = now(); emit(event, session()); };
      window.__fakeLink = email => signIn('SIGNED_IN', email);
      const mailAnswer = async () => {
        const r = params.get('resend');
        if (params.get('net') === 'off' || r === 'offline') throw fakeError({name: 'AuthRetryableFetchError', status: 0, message: 'Failed to fetch'});
        return {data: {}, error: r === 'soon' ? fakeError(SOON) : r === 'hour' ? fakeError(HOUR) : null};
      };
      return {
        from: t => new Query(t),
        functions: {invoke: async (name, {body} = {}) => name === 'share' ? invokeShare(body)
          : String(name).startsWith('share?token=') ? previewShare(decodeURIComponent(String(name).slice(12)))
          : fnAnswer(404, {code: 'NOT_FOUND', message: 'Requested function was not found'})},
        // L31: ?seats=<taken> of 50, ?seats=closed, ?seats=last (the last seat, then taken when asked again, before a sign-up)
        rpc: async name => name === 'beta_seats' && params.has('seats') ? {data: fakeSeats(), error: null, status: 200}
          : (name === 'share_invites' || name === 'my_invites') && params.has('invites') ? {data: {left: +params.get('invites'), total: 2}, error: null, status: 200}
          : name === 'pending_share_invite' || name === 'ack_share_invite' ? {data: null, error: null, status: 200}
          : name === 'join_waitlist' && params.has('seats') ? {data: 'ok', error: null, status: 200}
          // P10 S7: ?owner[=paused|quiet]: the owner's dashboard; else {ok: false}, as to any other account
          : name === 'owner_dashboard' ? {data: params.has('owner') ? fakeDashboard(params.get('owner')) : {ok: false}, error: null, status: 200}
          // P10 S4: ?served=<used> (of 10, from 1 December): my_processing() serves this account; send_feedback() keeps nothing
          : name === 'my_processing' && params.has('served') ? {data: {served: true, used: +params.get('served') || 0, limit: params.has('limit') ? +params.get('limit') : 10, resets_at: '2026-12-01T00:00:00Z', ...(params.has('waiting') ? {waiting: params.get('waiting')} : {}), ...(params.has('caps') ? {caps: params.get('caps').split(',')} : {})}, error: null, status: 200}
          // the id of the row kept (the app says « Sent » on it only); &fb=empty: a 404 with an empty body as supabase-js
          // gives it (204, nothing); &fb=gone: the function missing (PGRST202)
          : name === 'send_feedback' && params.has('served') ? (params.get('fb') === 'empty' ? {data: null, error: null, status: 204}
            : params.get('fb') === 'gone' ? {data: null, error: {code: 'PGRST202', message: 'Could not find the function public.send_feedback(p_body, p_context, p_shot) in the schema cache'}, status: 404}
            : {data: '00000000-0000-4000-8000-000000000f1b', error: null, status: 200})
          : name === 'my_quota' && params.has('quota')
          ? {data: {requests_today: params.get('quota') === 'full' ? 10 : (D.requests || []).filter(r => String(r.created_at || '').slice(0, 10) === now().slice(0, 10)).length,
              max_requests_per_day: 10, sheets: (D.sheets || []).length, max_sheets: 300, storage_bytes: 80 * 1048576, max_storage_mb: 200}, error: null, status: 200}
          : {data: null, status: 404, error: {code: 'PGRST202', message: `Could not find the function public.${name} in the schema cache (preview)`}},
        storage: {
          from: () => ({
            createSignedUrls: async paths => ({data: paths.map(p => ({path: p, signedUrl: local(p), error: null})), error: null}),
            createSignedUrl: async p => ({data: {signedUrl: local(p)}, error: null}),
            list: async () => ({data: [], error: null}),
            remove: async paths => ({data: paths.map(name => ({name})), error: null}),
            upload: async p => ({data: {path: p}, error: null})
          })
        },
        auth: {
          onAuthStateChange(cb) { subs.push(cb); setTimeout(() => cb('INITIAL_SESSION', session()), 0); return {data: {subscription: {unsubscribe() {}}}}; },
          getSession: async () => ({data: {session: session()}, error: null}),
          getUser: async () => ({data: {user: signedIn ? U : null}, error: null}),
          signInWithPassword: async ({email}) => {
            if (params.get('net') === 'off') throw fakeError({name: 'AuthRetryableFetchError', status: 0, message: 'Failed to fetch'});
            if (/^wrong@/.test(email)) return {data: {}, error: fakeError({status: 400, code: 'invalid_credentials', message: 'Invalid login credentials'})};
            if (/^pending@/.test(email)) return {data: {}, error: fakeError({status: 400, code: 'email_not_confirmed', message: 'Email not confirmed'})};
            signIn('SIGNED_IN', email); return {data: {session: session(), user: U}, error: null};
          },
          signUp: async ({email}) => {
            if (params.get('net') === 'off') throw fakeError({name: 'AuthRetryableFetchError', status: 0, message: 'Failed to fetch'});
            if (/^exists@/.test(email)) return {data: {}, error: fakeError({status: 422, code: 'user_already_exists', message: 'User already registered'})};
            if (/^oldexists@/.test(email)) return {data: {session: null, user: {id: 'x', identities: []}}, error: null};
            if (/^soon@/.test(email)) return {data: {}, error: fakeError(SOON)};
            if (/^hour@/.test(email)) return {data: {}, error: fakeError(HOUR)};
            if (params.get('confirm') === 'off') { signIn('SIGNED_IN', email); return {data: {session: session(), user: U}, error: null}; }
            return {data: {session: null, user: {id: 'new', email, identities: [{}]}}, error: null};
          },
          resend: () => mailAnswer(),
          resetPasswordForEmail: () => mailAnswer(),
          verifyOtp: async ({email, token, type}) => {
            if (params.get('net') === 'off') throw fakeError({name: 'AuthRetryableFetchError', status: 0, message: 'Failed to fetch'});
            if (token === '999999') return {data: {}, error: fakeError({status: 429, code: 'over_request_rate_limit', message: 'Request rate limit reached'})};
            if (token === '111111') return {data: {}, error: fakeError({status: 403, code: 'otp_expired', message: 'Token has expired or is invalid'})};
            signIn(type === 'recovery' ? 'PASSWORD_RECOVERY' : 'SIGNED_IN', email); return {data: {session: session(), user: U}, error: null};
          },
          updateUser: async ({password, data}) => {
            if (data) { U.user_metadata = {...(U.user_metadata || {}), ...data}; emit('USER_UPDATED', session()); return {data: {user: U}, error: null}; }
            if (password === 'same-password-1') return {data: {}, error: fakeError({status: 422, code: 'same_password', message: 'New password should be different from the old password.'})};
            emit('USER_UPDATED', session()); return {data: {user: U}, error: null};
          },
          signOut: async () => { signedIn = false; fakeStore.set(false); emit('SIGNED_OUT', null); return {error: null}; }
        }
      };
    }
  };
})();
