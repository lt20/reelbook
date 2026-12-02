// P10 S7 (docs/audit-design/P10-hosted.md, decision 21): the owner's server dashboard. owner_dashboard() answers
// {ok: false} to every account but the owner's; Settings › Reelbook shows « Server dashboard » only when it answered ok;
// #settings/server reads it every 15 s while the page is shown and visible. The SQL runs in the bench (tests/sql/p10-worker/run.mjs,
// section 22); here, what must stay true of its text, and the app against the fake backend.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {app, html, hostedUrl, ownUrl, ownKey} = require('./harness.cjs');

// ---- the SQL ---------------------------------------------------------------------------------------------------------
const sql = fs.readFileSync(path.join(__dirname, '../supabase/schema.sql'), 'utf8');
const HEAD = "-- P10 slice 2 — the owner's dashboard";
const raw = sql.slice(sql.indexOf(HEAD));
const flat = raw.split('\n').map(l => l.replace(/--.*$/, '')).join('\n').replace(/\s+/g, ' ');
const fn = flat.slice(flat.indexOf('create or replace function public.owner_dashboard('), flat.indexOf('end $$;') + 7);

test('S7 SQL: the last section, additive (one column, its index), says what happens to current accounts', () => {
  assert.ok(sql.indexOf(HEAD) > sql.indexOf('-- P10 slice 2 — the glossary pass of the server, read and cost'));
  assert.equal(sql.split(HEAD).length, 2);
  const head = raw.slice(0, raw.indexOf('create or replace'));
  assert.match(head, /re-run this whole file/);
  assert.match(head, /Current accounts: nothing changes/);
  assert.deepEqual([...flat.matchAll(/create or replace function public\.(\w+)\(/g)].map(m => m[1]), ['owner_dashboard']);
  // Codex pass 1, attention 3751: one owner, marked by the operator, and one at most
  assert.deepEqual([...flat.matchAll(/\balter table [^;]+;|create unique index [^;]+;/g)].map(m => m[0]), [
    'alter table public.account_quotas add column if not exists owner boolean not null default false;',
    'create unique index if not exists account_quotas_one_owner on public.account_quotas ((true)) where owner;']);
  const rest = flat.replace(/\balter table [^;]+;|create unique index [^;]+;/g, '');
  assert.doesNotMatch(rest, /\b(create table|alter table|create index|drop |delete from|insert into|update public|truncate)\b/i, 'reads only');
  // Codex pass 3, 3725: the operator's line works with or without an account_quotas row and says which account it marked
  const line = raw.slice(raw.indexOf('insert into public.account_quotas (user_id, owner)')).split('\n').slice(0, 4)
    .map(l => l.replace(/^--\s*/, '')).join(' ').replace(/\s+/g, ' ');
  assert.equal(line, "insert into public.account_quotas (user_id, owner) select id, true from auth.users where email = '<you>' "
    + 'on conflict (user_id) do update set owner = true returning user_id, owner;', 'the operator\'s line');
});

test('S7 SQL: security definer, empty search_path, stable; authenticated only (revoked from public, anon, service_role)', () => {
  assert.match(fn, /returns jsonb language plpgsql stable security definer set search_path = '' as \$\$/);
  assert.ok(flat.includes('revoke execute on function public.owner_dashboard() from public, anon, service_role;'));
  const grants = [...flat.matchAll(/grant execute on function public\.(\w+)\(([^)]*)\) to ([\w, ]+?);/g)].map(m => `${m[1]}(${m[2]}) ${m[3]}`);
  assert.deepEqual(grants, ['owner_dashboard() authenticated']);
});

test('S7 SQL: {ok: false} first, to every account but the one marked owner (Codex pass 1, attention 3751)', () => {
  const guard = fn.slice(fn.indexOf('begin'), fn.indexOf("return jsonb_build_object('ok', false);"));
  assert.match(guard, /if v_uid is null or not exists \(select 1 from public\.account_quotas q where q\.user_id = v_uid and q\.owner is true\) then/);
  assert.doesNotMatch(fn, /exempt|\.note\b/, 'no longer the note\'s marker');
  // nothing is read before the guard
  assert.doesNotMatch(guard, /processing_ledger|request_claims|worker_settings|auth\.users/);
});

test('S7 SQL: what it reads and gives — never an email, a URL, a note, a slug; the account as 8 characters', () => {
  for (const t of ['public.processing_ledger', 'public.request_claims', 'public.worker_settings']) assert.ok(fn.includes(t), t);
  assert.doesNotMatch(fn, /auth\.users|email|\burl\b|\.note\b|\.slug\b|public\.requests\b/);
  assert.equal((fn.match(/left\((y|r|c)\.user_id::text, 8\)/g) || []).length, 3, 'accounts, recent, leases');
  for (const k of ["'today_usd'", "'month_usd'", "'paused'", "'published'", "'failed'", "'in_progress'", "'video_usd'", "'with_failures_usd'",
    "'glossary_usd'", "'accounts'", "'recent'", "'leases'", "'last_at'", "'platform'", "'kind'", "'reason'", "'since'", "'until'"]) assert.ok(fn.includes(k), k);
  assert.match(fn, /limit 20\) r/, 'the last 20 rows');
  // Codex pass 1, 3793: the server's day cap is the worker's REELBOOK_DAY_CAP_USD (worker.env), which the base cannot read
  assert.doesNotMatch(fn, /'day_usd'/, 'never a day cap given as known');
  assert.match(fn, /date_trunc\('day', now\(\) at time zone 'utc'\)/);
  assert.match(fn, /date_trunc\('month', now\(\) at time zone 'utc'\)/);
});

test('S7 SQL (Codex pass 1, 8725 and 1942): « admin » is a slug like any other; the page lives under #settings', () => {
  assert.match(sql, /x not in \('settings', 'welcome', 'search', 'demo'\) and/);
  assert.doesNotMatch(sql, /'admin'/);
});

test('S7 SQL (Codex pass 1, 3785): platform and reason projected on closed lists, never the row\'s own text', () => {
  const recent = fn.slice(fn.indexOf("'reason', case"), fn.indexOf('into v_recent'));
  assert.match(recent, /'platform', case when nullif\(r\.platform, ''\) is null then null when r\.platform in \('instagram', 'tiktok', 'youtube', 'facebook'\) then r\.platform else 'other' end/);
  assert.match(recent, /'reason', case when nullif\(r\.reason, ''\) is null then null when r\.reason in \(([^)]*)\) then r\.reason else 'other' end/);
  const known = recent.match(/r\.reason in \(([^)]*)\)/)[1].split(',').map(x => x.trim().replace(/'/g, ''));
  // every value requests.reason allows is in it
  const check = sql.match(/add constraint requests_reason_check\s+check \(reason in \(([^)]*)\)\)/)[1].split(',').map(x => x.trim().replace(/'/g, ''));
  for (const r of check) assert.ok(known.includes(r), r);
  for (const r of ['lease_lost', 'not_sent']) assert.ok(known.includes(r), r);
  assert.ok(known.every(r => /^[a-z_]{1,32}$/.test(r)));
  assert.doesNotMatch(recent, /'reason', r\.reason|'platform', r\.platform/);
});

// ---- the app ---------------------------------------------------------------------------------------------------------
const person = (id = 'u1') => ({id, email: id + '@example.test', created_at: '2026-01-01T00:00:00Z'});
const onHosted = id => ({remembered: {mode: 'hosted'}, sessions: {[hostedUrl]: person(id)}});
const onOwn = id => ({remembered: {mode: 'own', url: ownUrl, key: ownKey}, sessions: {[ownUrl]: person(id)}});
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };
const themes = [{id: 'strength', title: 'Strength', groups: [], builtin: true, position: 0}];
const tables = () => ({user_themes: themes, sheets: [], notes: [], practice_log: [], requests: [], sessions: []});
const NOW = new Date().toISOString();
const DASH = (extra = {}) => ({ok: true, at: NOW, paused: true,
  caps: {month_usd: 780, account_day_usd: 3, video_usd: 1.5},
  spend: {today_usd: 1.2, month_usd: 214.5},
  videos: {today: {published: 2, failed: 1, in_progress: 1}, month: {published: 296, failed: 9, in_progress: 1}},
  average: {video_usd: 0.5312, with_failures_usd: 0.5604, glossary_usd: 0.1843},
  accounts: [{id: '3f2a9c1e', videos: 10, usd: 7.4, last_at: NOW}, {id: 'b71d04aa', videos: 1, usd: 0.61, last_at: NOW}],
  recent: [{at: NOW, account: '3f2a9c1e', outcome: 'published', reason: null, usd: 0.61, platform: 'instagram', kind: 'video'},
    {at: NOW, account: null, outcome: 'failed', reason: 'fetch_blocked', usd: 0.02, platform: 'tiktok', kind: 'video'},
    {at: NOW, account: '3f2a9c1e', outcome: 'published', reason: null, usd: 0.19, platform: null, kind: 'glossary'},
    {at: NOW, account: 'b71d04aa', outcome: 'too_long', reason: 'too_long', usd: 0, platform: 'youtube', kind: 'video'}],
  leases: [{account: 'b71d04aa', since: NOW, until: NOW}], ...extra});
const MISSING = {data: null, error: {code: 'PGRST202', message: 'Could not find the function public.owner_dashboard without parameters in the schema cache'}, status: 404};
// the backend's functions: owner_dashboard (an answer, or a function of the call number); every other one is missing
const backend = (dash = {data: DASH(), error: null}) => {
  const calls = [];
  const rpc = async name => {
    calls.push(name);
    if (name === 'owner_dashboard') return typeof dash === 'function' ? dash(calls.filter(c => c === name).length) : dash;
    return {data: null, error: {code: 'PGRST202', message: `Could not find the function public.${name}`}, status: 404};
  };
  return {rpc, count: () => calls.filter(c => c === 'owner_dashboard').length};
};
const open = async (who, opts = {}) => { const page = await app({...who, stored: {'rb.welcome.u1': '1'}, tables: tables(), timerCap: 4000, ...opts}); await settle(); return page; };
const visit = async (page, h) => { page.go(h); await settle(); };
const timers = page => page.timers.filter(t => t.ms === 15000 && !t.cleared);

test('S7: « Server dashboard » in Settings › Reelbook, a link to #settings/server, hidden in the markup', () => {
  const row = html.match(/<a class="rb-row" id="s-admin"[^>]*>/);
  assert.ok(row, 'the row');
  assert.match(row[0], /href="#settings\/server"/); assert.match(row[0], /\bhidden\b/);
  const section = html.match(/<section class="panel" id="s-reelbook"[\s\S]*?<\/section>/)[0];
  assert.ok(section.includes('id="s-admin"'), 'inside Settings › Reelbook');
  assert.match(html, /<div id="admin" class="wrap" hidden>\s*<h1 id="adm-h">Server dashboard<\/h1>/);
});

test('S7: visible for the owner only', async () => {
  let b = backend();
  let page = await open(onHosted(), {rpc: b.rpc});
  await visit(page, '#settings');
  assert.ok(b.count() >= 1, 'asked on the visit of Settings');
  assert.equal(page.element('s-admin').hidden, false, 'the owner: shown');
  // {ok: false}: every other account
  b = backend({data: {ok: false}, error: null});
  page = await open(onHosted(), {rpc: b.rpc});
  await visit(page, '#settings');
  assert.equal(b.count(), 1);
  assert.equal(page.element('s-admin').hidden, true, 'not the owner: hidden');
  // the answer changes: the owner's row removed → hidden at the next visit
  b = backend(n => ({data: n === 1 ? DASH() : {ok: false}, error: null}));
  page = await open(onHosted(), {rpc: b.rpc});
  await visit(page, '#settings'); assert.equal(page.element('s-admin').hidden, false);
  await visit(page, '#'); await visit(page, '#settings');
  assert.equal(page.element('s-admin').hidden, true, 'asked again; no longer the owner');
  // a self-hosted backend is never asked
  b = backend();
  page = await open(onOwn(), {rpc: b.rpc});
  await visit(page, '#settings');
  assert.equal(b.count(), 0); assert.equal(page.element('s-admin').hidden, true);
});

test('S7: a backend without the function, or a read that fails: the row stays hidden, nothing shown as an error', async () => {
  for (const answer of [MISSING, {data: null, error: {code: 'PGRST202', message: 'Could not find the function public.owner_dashboard'}}]) {
    const b = backend(answer);
    const page = await open(onHosted(), {rpc: b.rpc});
    await visit(page, '#settings');
    assert.equal(page.element('s-admin').hidden, true);
  }
  const off = backend(async () => { throw new Error('offline'); });
  const page = await open(onHosted(), {rpc: off.rpc});
  await visit(page, '#settings');
  assert.equal(page.element('s-admin').hidden, true, 'offline: not shown on a guess');
});

test('S7: #settings/server for the owner — three figures, the bar to the cap, Paused, the videos, the accounts, the latest lines', async () => {
  const page = await open(onHosted(), {rpc: backend().rpc});
  await visit(page, '#settings/server');
  assert.equal(page.element('admin').hidden, false);
  const h = page.element('adm-body').innerHTML;
  assert.match(h, /<span class="adm-badge">Paused<\/span>The server takes no new link\./);
  assert.match(h, /<b>\$1\.20<\/b><small>Today<\/small>/);
  assert.match(h, /<b>\$214\.50<\/b><small>This month<\/small>/);
  assert.match(h, /<b>\$780<\/b><small>Monthly cap \(set in the database\)<\/small>/, 'the database\'s value (Codex pass 2, 7681)');
  assert.match(h, /role="progressbar" aria-label="Spent this month" aria-valuemin="0" aria-valuemax="780" aria-valuenow="214\.5" aria-valuetext="28 % of the monthly cap"><span style="width:27\.5%"><\/span>/);
  assert.match(h, /28 % of the monthly cap\. Server day cap: set on the server \(default \$20\) · \$3 a day per account · \$1\.50 kept for one video\./);
  assert.match(h, /Published<\/span><span class="s-v">2 today · 296 this month/);
  assert.match(h, /Failed<\/span><span class="s-v">1 today · 9 this month/);
  assert.match(h, /In progress<\/span><span class="s-v">1 today · 1 this month/);
  assert.match(h, /Video<\/span><span class="s-v">\$0\.53/); assert.match(h, /With failures<\/span><span class="s-v">\$0\.56/);
  assert.match(h, /Glossary pass<\/span><span class="s-v">\$0\.18/);
  assert.match(h, /<span class="adm-id">3f2a9c1e<\/span><small>Last \d\d:\d\d<\/small><\/span><span class="s-v">10 videos · \$7\.40/);
  assert.match(h, /<span class="adm-id">b71d04aa<\/span><small>Last \d\d:\d\d<\/small><\/span><span class="s-v">1 video · \$0\.61/);
  assert.match(h, /Working now[\s\S]*b71d04aa[\s\S]*Since \d\d:\d\d · lease until \d\d:\d\d/);
  assert.match(h, /<b>Published<\/b> · Instagram<small>\d\d:\d\d · 3f2a9c1e<\/small><\/span><span class="s-v">\$0\.61/);
  assert.match(h, /<b>Failed<\/b> · TikTok<small>\d\d:\d\d · deleted account · fetch_blocked<\/small>/);
  assert.match(h, /<b>Published<\/b> · Glossary pass/);
  assert.match(h, /<b>Too long<\/b> · YouTube<small>\d\d:\d\d · b71d04aa<\/small><\/span><span class="s-v">\$0\.00/, 'the reason said once');
  assert.doesNotMatch(h, /@/, 'no email');
  assert.match(page.element('adm-foot').textContent, /^Updated \d\d:\d\d:\d\d\. Refreshes every 15 s while open\.$/);
  // not paused, nothing this month
  const quiet = await open(onHosted(), {rpc: backend({data: DASH({paused: false, accounts: [], recent: [], leases: [], spend: {today_usd: 0, month_usd: 0}, videos: {today: {published: 0, failed: 0, in_progress: 0}, month: {published: 0, failed: 0, in_progress: 0}}}), error: null}).rpc});
  await visit(quiet, '#settings/server');
  const q = quiet.element('adm-body').innerHTML;
  assert.doesNotMatch(q, /Paused/); assert.doesNotMatch(q, /Working now/);
  assert.match(q, /No video this month\./); assert.match(q, /Nothing yet\./);
  assert.match(q, /0\.0 % of the monthly cap/);
});

test('S7: #settings/server for another account, or on a backend without the function, goes back to Settings', async () => {
  for (const answer of [{data: {ok: false}, error: null}, MISSING]) {
    const page = await open(onHosted(), {rpc: backend(answer).rpc});
    await visit(page, '#settings/server');
    assert.equal(page.location.hash, '#settings');
    assert.equal(page.element('admin').hidden, true);
    assert.equal(page.element('adm-body').innerHTML, '', 'nothing of the dashboard drawn');
  }
});

test('S7: read every 15 s while #settings/server is shown and visible; one timer; stopped when hidden or left', async () => {
  const b = backend();
  const page = await open(onHosted(), {rpc: b.rpc});
  await visit(page, '#settings/server');
  assert.equal(timers(page).length, 0, 'the page’s visibility not known yet: no timer');
  await page.doc('visibilitychange', {visibilityState: 'visible'}); await settle();
  assert.equal(timers(page).length, 1);
  const before = b.count();
  await page.doc('visibilitychange', {visibilityState: 'visible'}); await settle();
  assert.equal(timers(page).length, 1, 'never two');
  assert.equal(b.count(), before, 'a timer running: no extra read');
  const t = timers(page)[0]; t.cleared = true; await t.fn(); await settle();
  assert.equal(b.count(), before + 1, 'read again after 15 s');
  assert.equal(timers(page).length, 1, 'and the next one set');
  await page.doc('visibilitychange', {visibilityState: 'hidden'}); await settle();
  assert.equal(timers(page).length, 0, 'hidden: stopped');
  await page.doc('visibilitychange', {visibilityState: 'visible'}); await settle();
  assert.equal(b.count(), before + 2, 'back in front: read at once');
  assert.equal(timers(page).length, 1);
  await visit(page, '#settings');
  assert.equal(timers(page).length, 0, 'another page: stopped');
  // a refresh that fails keeps what is shown and says so
  const flaky = backend(n => n === 1 ? {data: DASH(), error: null} : {data: null, error: {code: '57014', message: 'timeout'}});
  const p2 = await open(onHosted(), {rpc: flaky.rpc});
  await visit(p2, '#settings/server'); await p2.doc('visibilitychange', {visibilityState: 'visible'}); await settle();
  const t2 = timers(p2)[0]; t2.cleared = true; await t2.fn(); await settle();
  assert.match(p2.element('adm-body').innerHTML, /\$214\.50/, 'the last answer stays');
  assert.match(p2.element('adm-foot').textContent, /^Couldn't refresh\. Shown: \d\d:\d\d:\d\d\.$/);
  assert.equal(p2.location.hash, '#settings/server');
  // no longer the owner while it is open: back to Settings, and the reads stop
  let owner = true;
  const gone = backend(() => ({data: owner ? DASH() : {ok: false}, error: null}));
  const p3 = await open(onHosted(), {rpc: gone.rpc});
  await visit(p3, '#settings/server'); await p3.doc('visibilitychange', {visibilityState: 'visible'}); await settle();
  owner = false;
  const t3 = timers(p3)[0]; t3.cleared = true; await t3.fn(); await settle();
  assert.equal(p3.location.hash, '#settings');
  assert.equal(timers(p3).length, 0);
});

// ---- Codex pass 1 ------------------------------------------------------------------------------------------------------
const sheetRow = slug => ({slug, kind: 'sheet', theme: 'strength', group: 'Arms', title: 'Admin drill', summary: '', html: '<p>Hold.</p>', source: {}, exercises: []});

test('S7 (Codex pass 1, 8725): a sheet « admin » opens from its link, as before the dashboard', async () => {
  const b = backend();
  const page = await open(onHosted(), {rpc: b.rpc, tables: {...tables(), sheets: [sheetRow('admin')]}});
  await visit(page, '#admin');
  assert.equal(page.element('view').hidden, false, 'the sheet');
  assert.equal(page.element('admin').hidden, true, 'not the dashboard');
  assert.equal(page.location.hash, '#admin');
  assert.equal(b.count(), 0, 'nothing asked of the dashboard');
  assert.ok(!/tok === 'admin'/.test(html), 'no #admin route');
});

test('S7 (Codex pass 1, 7614): #settings/server opened directly on a self-hosted backend goes to Settings, nothing asked', async () => {
  // the owner on the hosted backend: the same link opens the dashboard
  const host = await open(onHosted(), {rpc: backend().rpc});
  await visit(host, '#settings/server');
  assert.equal(host.location.hash, '#settings/server'); assert.equal(host.element('admin').hidden, false);
  const b = backend();
  const page = await open(onOwn(), {rpc: b.rpc});
  await visit(page, '#settings/server');
  assert.equal(page.location.hash, '#settings');
  assert.equal(page.element('admin').hidden, true);
  assert.equal(page.element('settings').hidden, false);
  assert.equal(b.count(), 0, 'zero call');
  assert.equal(page.element('adm-foot').textContent, '', 'no « Loading… »');
  await page.doc('visibilitychange', {visibilityState: 'visible'}); await settle();
  assert.equal(timers(page).length, 0, 'no timer');
  // the same on a hosted backend for another account: back to Settings
  const other = await open(onHosted(), {rpc: backend({data: {ok: false}, error: null}).rpc});
  await visit(other, '#settings/server');
  assert.equal(other.location.hash, '#settings');
  assert.notEqual(other.element('adm-foot').textContent, 'Loading…');
});

test('S7 (Codex pass 1, 7608): signed out, or another account, the dashboard leaves the page and its reads stop', async () => {
  const b = backend();
  const page = await open(onHosted(), {rpc: b.rpc});
  await visit(page, '#settings/server'); await page.doc('visibilitychange', {visibilityState: 'visible'}); await settle();
  assert.match(page.element('adm-body').innerHTML, /3f2a9c1e/);
  assert.equal(timers(page).length, 1);
  await visit(page, '#settings');
  assert.equal(page.element('s-admin').hidden, false);
  page.clients[0].authListener('SIGNED_OUT', null); await settle();
  assert.equal(page.element('adm-body').innerHTML, '', 'nothing of the dashboard in the page');
  assert.equal(page.element('adm-foot').textContent, '');
  assert.equal(page.element('s-admin').hidden, true);
  assert.equal(timers(page).length, 0);
  // a read in flight when the account changes is dropped (Codex pass 2, test 299): reads 1 (the route) and 2 (back in
  // front) answer the owner's figures, read 3 (the timer's) is the late one and the last launched; u2 is not the owner
  let release; const late = new Promise(resolve => { release = resolve; });
  const slow = backend(n => n <= 2 ? {data: DASH(), error: null} : n === 3 ? late.then(() => ({data: DASH(), error: null})) : {data: {ok: false}, error: null});
  const p2 = await open(onHosted(), {rpc: slow.rpc});
  await visit(p2, '#settings/server'); await p2.doc('visibilitychange', {visibilityState: 'visible'}); await settle();
  assert.equal(slow.count(), 2);
  const t = timers(p2)[0]; t.cleared = true; const reading = t.fn(); await settle();
  assert.equal(slow.count(), 3, 'the late read is the last launched');
  assert.match(p2.element('adm-body').innerHTML, /3f2a9c1e/, 'the owner\'s figures shown just before the change');
  assert.equal(p2.location.hash, '#settings/server');
  p2.clients[0].authListener('SIGNED_IN', {user: person('u2')}); await settle();
  assert.equal(p2.element('adm-body').innerHTML, '', 'emptied at the change');
  release(); await reading; await settle();
  assert.doesNotMatch(p2.element('adm-body').innerHTML, /3f2a9c1e/, 'the late answer is not drawn for the new account');
  assert.equal(timers(p2).length, 0);
  // the access withdrawn while the page is open: emptied, back to Settings
  let owner = true;
  const gone = backend(() => ({data: owner ? DASH() : {ok: false}, error: null}));
  const p3 = await open(onHosted(), {rpc: gone.rpc});
  await visit(p3, '#settings/server'); await p3.doc('visibilitychange', {visibilityState: 'visible'}); await settle();
  owner = false;
  const t3 = timers(p3)[0]; t3.cleared = true; await t3.fn(); await settle();
  assert.equal(p3.element('adm-body').innerHTML, '');
});

test('S7 (Codex pass 1, attention 7653): the real share in the text, the bar and aria-valuenow within the cap; a cap of 0', async () => {
  const over = await open(onHosted(), {rpc: backend({data: DASH({spend: {today_usd: 0, month_usd: 120}, caps: {month_usd: 100, account_day_usd: 3, video_usd: 1.5}}), error: null}).rpc});
  await visit(over, '#settings/server');
  const h = over.element('adm-body').innerHTML;
  assert.match(h, /120 % of the monthly cap\./);
  assert.match(h, /class="adm-bar full" role="progressbar" aria-label="Spent this month" aria-valuemin="0" aria-valuemax="100" aria-valuenow="100" aria-valuetext="120 % of the monthly cap"><span style="width:100\.0%">/);
  const zero = await open(onHosted(), {rpc: backend({data: DASH({caps: {month_usd: 0, account_day_usd: 3, video_usd: 1.5}}), error: null}).rpc});
  await visit(zero, '#settings/server');
  const z = zero.element('adm-body').innerHTML;
  assert.match(z, /<span class="adm-badge">Cap \$0<\/span>The monthly cap is \$0: the server makes no video\./);
  assert.doesNotMatch(z, /progressbar|of the monthly cap|Infinity|NaN/);
  const none = await open(onHosted(), {rpc: backend({data: DASH({caps: {month_usd: null, account_day_usd: null, video_usd: null}}), error: null}).rpc});
  await visit(none, '#settings/server');
  const u = none.element('adm-body').innerHTML;
  assert.doesNotMatch(u, /progressbar|of the monthly cap|Cap \$0/);
  assert.match(u, /Server day cap: set on the server \(default \$20\) · — a day per account/);
});

test('S7 (Codex pass 1, 3785): the app draws platform and reason as codes only', async () => {
  const odd = DASH({recent: [{at: NOW, account: 'b71d04aa', outcome: 'failed', reason: 'see https://t.co/x', usd: 0.1, platform: 'https://t.co/x', kind: 'video'}]});
  const page = await open(onHosted(), {rpc: backend({data: odd, error: null}).rpc});
  await visit(page, '#settings/server');
  const h = page.element('adm-body').innerHTML;
  assert.match(h, /<b>Failed<\/b> · Video<small>\d\d:\d\d · b71d04aa · other<\/small>/);
  assert.doesNotMatch(h, /t\.co|https/);
});

// ---- Codex pass 2 ------------------------------------------------------------------------------------------------------
// 7627: a refusal of the right to run the function is the access withdrawn; a passing failure keeps the last answer.
const openThen = async second => {
  const b = backend(n => n <= 2 ? {data: DASH(), error: null} : second()); // 1: the route, 2: back in front, 3: the timer's
  const page = await open(onHosted(), {rpc: b.rpc});
  await visit(page, '#settings/server'); await page.doc('visibilitychange', {visibilityState: 'visible'}); await settle();
  assert.match(page.element('adm-body').innerHTML, /3f2a9c1e/, 'the owner\'s figures first');
  assert.equal(b.count(), 2);
  const t = timers(page)[0]; t.cleared = true; await t.fn(); await settle();
  assert.ok(b.count() >= 3, 'the timer read (and Settings asks again once it is back there)');
  return {page, b};
};
const DENIED = {
  'HTTP 401': () => ({data: null, error: {code: 'PGRST301', message: 'JWT expired'}, status: 401}),
  'HTTP 403, 42501': () => ({data: null, error: {code: '42501', message: 'permission denied for function owner_dashboard'}, status: 403}),
  '42501 alone': () => ({data: null, error: {code: '42501', message: 'permission denied for function owner_dashboard'}}),
  'PGRST202 alone': () => ({data: null, error: {code: 'PGRST202', message: 'Could not find the function'}}),
  'HTTP 404': () => ({data: null, error: {message: 'Not found'}, status: 404}),
  // Codex pass 3 (7621): a 404 with an empty body, as the embedded Supabase client hands it to the app
  'HTTP 404 with an empty body (204, data null, no error)': () => ({data: null, error: null, status: 204, statusText: 'No Content'}),
};
for (const [name, answer] of Object.entries(DENIED)) {
  test(`S7 (Codex pass 2, 7627): ${name} while the page is open = the access withdrawn: emptied, forgotten, back to Settings`, async () => {
    const {page} = await openThen(answer);
    assert.equal(page.location.hash, '#settings');
    assert.equal(page.element('admin').hidden, true);
    assert.equal(page.element('adm-body').innerHTML, '', 'nothing drawn');
    assert.equal(page.element('adm-foot').textContent, '');
    assert.equal(page.element('s-admin').hidden, true, 'the link hidden');
    assert.equal(timers(page).length, 0, 'no more reads');
    // forgotten in memory too: opened again while the backend answers nothing, nothing of the last answer comes back
    page.clients[0].rpc = async () => { throw new Error('offline'); };
    await visit(page, '#settings/server');
    assert.doesNotMatch(page.element('adm-body').innerHTML, /3f2a9c1e|214/);
  });
}
const PASSING = {
  'offline (a thrown error)': () => { throw new Error('Failed to fetch'); },
  'HTTP 500': () => ({data: null, error: {message: 'Internal Server Error'}, status: 500}),
  'HTTP 503': () => ({data: null, error: {code: 'PGRST000', message: 'Could not connect'}, status: 503}),
};
for (const [name, answer] of Object.entries(PASSING)) {
  test(`S7 (Codex pass 2, 7627): ${name} = a passing failure: the last answer kept, « Couldn't refresh »`, async () => {
    const {page} = await openThen(answer);
    assert.equal(page.location.hash, '#settings/server');
    assert.match(page.element('adm-body').innerHTML, /3f2a9c1e/);
    assert.match(page.element('adm-foot').textContent, /^Couldn't refresh\. Shown: \d\d:\d\d:\d\d\.$/);
    assert.equal(timers(page).length, 1, 'tried again in 15 s');
  });
}

test('S7 (Codex pass 2, 8742): #settings/server opened in a background tab asks nothing until the app comes to the front', async () => {
  const b = backend();
  const page = await open(onHosted(), {rpc: b.rpc});
  await page.doc('visibilitychange', {visibilityState: 'hidden'}); await settle();
  const before = b.count();
  await visit(page, '#settings/server');
  assert.equal(b.count(), before, 'hidden: no call');
  assert.equal(timers(page).length, 0);
  assert.equal(page.element('adm-foot').textContent, 'Loading…');
  await page.doc('visibilitychange', {visibilityState: 'visible'}); await settle();
  assert.equal(b.count(), before + 1, 'in front: read once');
  assert.match(page.element('adm-body').innerHTML, /3f2a9c1e/);
  assert.equal(timers(page).length, 1);
});

test('S7 (Codex pass 2, 7688): videos this month but no account row (deleted accounts): « No accounts to show. »', async () => {
  const page = await open(onHosted(), {rpc: backend({data: DASH({accounts: []}), error: null}).rpc});
  await visit(page, '#settings/server');
  const h = page.element('adm-body').innerHTML;
  assert.match(h, /No accounts to show\./); assert.doesNotMatch(h, /No video this month/);
});

test('S7: the service worker serves the new shell', () => {
  assert.match(fs.readFileSync(path.join(__dirname, '../app/sw.js'), 'utf8'), /const VERSION = 'rb-shell-8[2-9]';/);
});
