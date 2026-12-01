// P10 slice 2, lot S1: static checks of the section « P10 slice 2 — the server's access » of supabase/schema.sql (no
// database in CI). The SQL itself was run on a local Postgres (embedded, Supabase auth / storage stubbed) with the
// scenarios listed in the PR. Here: what must stay true of the text.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const sql = fs.readFileSync(path.join(__dirname, '../supabase/schema.sql'), 'utf8');
const start = sql.indexOf('-- P10 slice 2 — the server\'s access');
// the section ends where the next one starts (P10 S1b, the glossary write: tests/glossary-schema.test.cjs)
const next = sql.indexOf('-- P10 slice 2 — the glossary write in one piece');
const section = sql.slice(start, next > start ? next : undefined);
const code = section.split('\n').map(l => l.replace(/--.*$/, '')).join('\n');   // statements, comments out
const flat = code.replace(/\s+/g, ' ');
const fn = name => {   // one function, from its create to its closing $$;
  const i = flat.indexOf(`create or replace function public.${name}(`);
  assert.ok(i > -1, name);
  return flat.slice(i, flat.indexOf('$$;', flat.indexOf('$$', i) + 2) + 3);
};
const WORKER = {
  worker_claim: 'uuid, int, text[]',
  worker_heartbeat: 'uuid, uuid, int',
  worker_publish_begin: 'uuid, uuid, text[], bigint',
  worker_holds: 'text',
  worker_may_write: 'text',
  worker_publish: 'uuid, uuid, jsonb, jsonb',
  worker_settle: 'uuid, uuid, text, text, text, int, jsonb',
  worker_add_theme: 'uuid, uuid, jsonb',
};
const INTERNAL = {
  p10_worker_kid: '', served: 'uuid', p10_used: 'uuid', p10_limit: 'uuid', p10_slug_ok: 'text, text[]',
  p10_redo_own: 'uuid, text, text', p10_note: 'text, text',
  p10_answer: 'uuid', p10_ledger: 'uuid, uuid, uuid, text, text, boolean, jsonb, text', p10_expire: 'public.request_claims, jsonb',
  p10_sweep: '', p10_claim_payload: 'uuid, boolean', p10_can_claim: 'uuid, text, text, numeric', p10_host: 'text',
  p10_holds: 'uuid, uuid', p10_lose: 'uuid, uuid, jsonb', p10_taken: 'uuid, uuid, text[], text[], boolean',
  p10_page_hash: 'uuid, text[], text', p10_pair: 'uuid, uuid', p10_slugify: 'text',
  p10_library: '', p10_storage_ok: 'text', p10_video: 'jsonb', p10_source: 'jsonb, jsonb', p10_imgs: 'text',
  p10_redo_others: 'uuid, text, text', p10_to_computer: 'uuid',
  p10_month_spent: '', p10_day_capped: 'uuid, numeric', p10_waiting: 'uuid',   // S1c
};
const APP = {my_processing: '', send_feedback: 'text, text, jsonb'};
const ALL = {...WORKER, ...INTERNAL, ...APP};
const TABLES = ['worker_settings', 'worker_keys', 'request_claims', 'processing_ledger', 'feedback', 'worker_slugs'];

test('the section comes after the glossary (only S1b\'s follows it), and says what happens to current accounts', () => {
  assert.ok(start > sql.indexOf('-- Glossary (P11 G1)'));
  assert.ok(start > sql.indexOf('create table if not exists public.glossary_passes'));
  const head = section.slice(0, section.indexOf('alter table'));
  assert.match(head, /Current accounts: nothing changes/);
  assert.match(head, /re-run this whole file/);
});

test('additive and idempotent: no drop but the worker\'s own policies, no delete, no update, the one insert is the settings row', () => {
  assert.doesNotMatch(flat, /\bdrop\s+(table|column|function|index|schema|trigger|role)\b/i);
  assert.doesNotMatch(flat, /\b(truncate|alter\s+table\s+\S+\s+drop)\b/i);
  assert.deepEqual([...flat.matchAll(/drop policy if exists "([^"]+)"/g)].map(m => m[1]),
    ['worker sheet files read', 'worker sheet files insert', 'worker sheet files update']);
  assert.doesNotMatch(flat, /\bdelete from\b/i);
  assert.deepEqual([...flat.matchAll(/insert into (public\.\w+)/g)].map(m => m[1]).filter(t => t !== 'public.processing_ledger'
    && t !== 'public.sheets' && t !== 'public.sessions' && t !== 'public.request_claims' && t !== 'public.feedback'
    && t !== 'public.worker_slugs' && t !== 'public.user_themes'), ['public.worker_settings']);   // user_themes: worker_add_theme, at run time
  assert.doesNotMatch(flat, /on conflict \(id\) do update/, 'a replay never touches the settings row (paused stays)');
  assert.match(flat, /insert into public\.worker_settings \(id, paused\) values \(true, true\) on conflict \(id\) do nothing;/);
  for (const t of TABLES) assert.match(flat, new RegExp(`create table if not exists public\\.${t} \\(`), t);
  for (const m of code.matchAll(/create (?:unique )?index (\S+ \S+ \S+)/g)) assert.match(m[1], /^if not exists\b/, m[0]);
  for (const m of code.matchAll(/create (or replace )?function (\S+?)\(/g)) assert.ok(m[1], `${m[2]}: create or replace`);
  for (const col of ['max_videos_per_month int default 10 check (max_videos_per_month >= 0)', 'served boolean'])
    assert.ok(flat.includes(`alter table public.account_quotas add column if not exists ${col};`), col);
});

test('requests: no new column, no trigger; the reason check gains too_long in its one place', () => {
  assert.doesNotMatch(flat, /alter table public\.requests\b/);
  assert.doesNotMatch(flat, /create trigger/);
  const check = sql.split('add constraint requests_reason_check')[1].split(';')[0];
  assert.match(check, /'too_long'/);
  assert.equal(sql.split('add constraint requests_reason_check').length, 2, 'one check, not a second one later');
});

test('the tables: RLS on, every client right revoked, no policy and no grant (the functions reach them as definer)', () => {
  for (const t of TABLES) {
    assert.ok(flat.includes(`alter table public.${t} enable row level security;`), t);
    assert.ok(flat.includes(`revoke all on public.${t} from anon, authenticated, service_role;`), t);
    assert.doesNotMatch(flat, new RegExp(`create policy "[^"]+" on public\\.${t}\\b`), t);
    assert.doesNotMatch(flat, new RegExp(`grant [^;]* on (table )?public\\.${t}\\b`), t);
  }
});

test('the tables hold what the decisions say', () => {
  assert.match(fn('worker_claim'), /for update of r skip locked/);
  const t = name => flat.slice(flat.indexOf(`create table if not exists public.${name} (`), flat.indexOf(' );', flat.indexOf(`create table if not exists public.${name} (`)));
  assert.match(t('worker_keys'), /kid text primary key/);
  assert.match(t('worker_keys'), /revoked_at timestamptz/);
  assert.match(t('request_claims'), /request_id uuid primary key,/, 'no foreign key to requests: the attempt keeps its account');
  for (const c of ['user_id uuid not null', 'attempt uuid not null unique', 'claimed_at timestamptz not null', 'lease_until timestamptz',
    'attempts int not null', 'not_before timestamptz', 'slugs text[] not null', 'errored boolean not null',
    'manual_retries int not null default 0 check (manual_retries between 0 and 2)']) assert.ok(t('request_claims').includes(c), c);
  assert.match(t('worker_slugs'), /primary key \(user_id, slug\)/);
  for (const c of ['request_id uuid not null', 'attempt uuid not null']) assert.ok(t('worker_slugs').includes(c), c);
  for (const c of ['cost_reported boolean not null default false', 'answer jsonb']) assert.ok(t('processing_ledger').includes(c), c);
  assert.match(t('worker_settings'), /paused boolean not null default false/);
  assert.match(t('processing_ledger'), /attempt uuid primary key/);
  assert.match(t('processing_ledger'), /request_id uuid,/, 'no foreign key to requests: the cost stays');
  for (const c of ['user_id', 'at', 'outcome', 'reason', 'counted', 'usd', 'calls', 'seconds', 'duration_s', 'platform', 'kind', 'redo', 'prompt'])
    assert.match(t('processing_ledger'), new RegExp(`\\b${c} (uuid|timestamptz|text|boolean|numeric|int)\\b`), c);
  for (const c of ['id uuid primary key', 'user_id uuid not null', 'body text not null', 'shot text', 'context jsonb', 'created_at timestamptz'])
    assert.ok(t('feedback').includes(c), c);
  assert.match(t('worker_settings'), /month_cap_usd numeric\(10, 2\) not null default 780/, 'decision 25: 780 $, a value the owner changes');
});

test('every new function: security definer, search_path empty', () => {
  const made = [...flat.matchAll(/create or replace function public\.(\w+)\(/g)].map(m => m[1]).sort();
  assert.deepEqual(made, Object.keys(ALL).sort());
  for (const name of made) assert.match(fn(name), /security definer set search_path = ''/, name);
});

test('revocations: nobody but the owner runs the internal ones; the worker\'s, only its role; the app\'s, only authenticated', () => {
  for (const [name, args] of Object.entries({...WORKER, ...INTERNAL}))
    assert.ok(flat.includes(`revoke execute on function public.${name}(${args}) from public, anon, authenticated, service_role;`), name);
  for (const [name, args] of Object.entries(APP)) {
    assert.ok(flat.includes(`revoke execute on function public.${name}(${args}) from public, anon, service_role;`), name);
    assert.ok(flat.includes(`grant execute on function public.${name}(${args}) to authenticated;`), name);
  }
  const grants = [...flat.matchAll(/grant execute on function public\.(\w+)\(([^)]*)\) to ([\w, ]+?)['; ]/g)].map(m => `${m[1]}(${m[2]}) ${m[3]}`);
  assert.deepEqual(grants.sort(), [
    ...Object.entries(WORKER).map(([n, a]) => `${n}(${a}) reelbook_worker`),
    ...Object.entries(APP).map(([n, a]) => `${n}(${a}) authenticated`)].sort());
});

test('the role: made once in a guarded block, nologin, granted to authenticator, anon granted to it', () => {
  const block = flat.slice(flat.lastIndexOf('do $$'));
  assert.match(block, /if not exists \(select 1 from pg_roles where rolname = 'reelbook_worker'\) then begin create role reelbook_worker nologin;/);
  assert.match(block, /exception when insufficient_privilege then raise warning/);
  assert.match(block, /grant reelbook_worker to authenticator/);
  assert.match(block, /grant anon to reelbook_worker/);
  assert.doesNotMatch(block, /create role reelbook_worker login/);
  assert.doesNotMatch(flat, /create role reelbook_worker [^;]*(bypassrls|superuser|createrole|login password)/i);
});

test('storage: the worker selects, inserts and updates only what worker_holds allows in the sheets bucket, and never deletes', () => {
  for (const op of ['select', 'insert', 'update']) {
    assert.match(flat, new RegExp(`create policy "worker sheet files ${op === 'select' ? 'read' : op}" on storage\\.objects for ${op} to reelbook_worker`), op);
  }
  assert.equal([...flat.matchAll(/bucket_id = 'sheets' and public\.worker_holds\(name\)/g)].length, 1, 'read');
  assert.equal([...flat.matchAll(/bucket_id = 'sheets' and public\.worker_may_write\(name\)/g)].length, 3, 'insert, update');
  assert.doesNotMatch(flat, /for delete to reelbook_worker/);
  const holds = fn('worker_holds');
  const write = fn('worker_may_write');
  for (const f of [holds, write]) {
    assert.match(f, /\/img\/\[A-Za-z0-9_-\]\[A-Za-z0-9\._-\]\*\$/, 'only <uid>/<slug>/img/<file>');
    assert.match(f, /k\.lease_until > now\(\)/, 'a live lease');
    assert.match(f, /r\.processed_at = k\.claimed_at/);
    assert.match(f, /public\.p10_slug_ok\(v_slug, o\.sheets\)/);
  }
  assert.match(holds, /v_slug = any \(k\.slugs\)/, 'read: the Redo page and the declared folders');
  assert.match(write, /w\.request_id = k\.request_id and w\.attempt = k\.attempt/, 'write: declared by this attempt (accepted begin)');
  assert.match(write, /left\(v_file, 37\) = k\.attempt::text \|\| '-'/, 'every folder: names of this attempt only, its whole uuid (Codex 2253)');
  assert.doesNotMatch(write, /left\(k\.attempt::text, 8\)/);
});

test('every worker_* function checks the key first; the key is a live worker_keys row for the reelbook_worker role', () => {
  for (const name of Object.keys(WORKER)) {
    assert.match(fn(name), /\$\$ (declare [^$]*? )?begin (begin )?perform public\.p10_worker_kid\(\);/, name);
  }
  const kid = fn('p10_worker_kid');
  assert.match(kid, /auth\.jwt\(\)/);
  assert.match(kid, /'reelbook_worker'/);
  assert.match(kid, /w\.kid = c->>'kid' and w\.revoked_at is null/);
  assert.match(kid, /errcode = '42501'/);
});

test('served(): the beta rules, the admitted accounts, the override; nobody else without beta_settings', () => {
  const s = fn('served');
  assert.match(s, /coalesce\(q\.served, exists \(select 1 from public\.beta_settings b where b\.id\)/, 'the override decides first');
  assert.match(s, /u\.email_confirmed_at is not null or u\.phone_confirmed_at is not null/);
  assert.match(s, /not like 'exempt%'/);
  assert.doesNotMatch(s, /share_admissions/, 'admitted accounts are not left out (beta_accounts leaves them out of the seats only)');
});

test('worker_claim: replay, one claim at a time, the sweep, the caps, round robin, quota with live leases', () => {
  const c = fn('worker_claim');
  assert.ok(c.indexOf('k.attempt = p_attempt') > c.indexOf('pg_advisory_xact_lock'), 'the replay is read under the lock (Codex 1944)');
  assert.match(c, /v_stop := public\.p10_waiting\(null\); if v_stop = 'paused' then/, 'S1c: the stop is my_processing\'s waiting');
  assert.match(c, /k\.manual_retries < 2/, 'Try again: two new rounds at most');
  assert.match(c, /pg_advisory_xact_lock\(hashtext\('reelbook worker'\), hashtext\('claim'\)\)/);
  assert.ok(c.indexOf('p10_sweep()') < c.indexOf('month_cap'));
  assert.match(c, /if v_stop = 'month_cap' then/);
  const wt = fn('p10_waiting');
  assert.match(wt, /if not found or s\.paused then return 'paused'/);
  assert.match(wt, /if spent >= s\.month_cap_usd or s\.month_cap_usd - spent < s\.video_cap_usd then return 'month_cap'/, 'S1c: room for one more video');
  assert.match(wt, /if uid is not null and public\.p10_day_capped\(uid, s\.account_day_cap_usd\) then return 'day_cap'/);
  assert.ok(wt.indexOf("'paused'") < wt.indexOf("'month_cap'") && wt.indexOf("'month_cap'") < wt.indexOf("'day_cap'"), 'the widest first');
  assert.match(c, /and not public\.p10_to_computer\(r\.id\) and public\.p10_can_claim/, 'S1c (Codex 4770 on #160): a link left to the computer is never taken');
  assert.match(c, /order by \(select max\(k2\.claimed_at\) from public\.request_claims k2 where k2\.user_id = r\.user_id\) asc nulls first/);
  assert.match(c, /update public\.requests r set status = 'processing', processed_at = now_ts where r\.id = rid;/);
  const can = fn('p10_can_claim');
  assert.match(can, /public\.served\(uid\)/);
  assert.match(can, /exists \(select 1 from public\.request_claims k where k\.user_id = uid and k\.lease_until > now\(\)\) then return false/,
    'one live lease per account');
  assert.match(can, /if public\.p10_day_capped\(uid, day_cap\) then return false/);
  assert.match(fn('p10_day_capped'), />= day_cap/);
});

test('the sweep gives a link back only when the request still shows the claim', () => {
  assert.match(fn('p10_expire'), /r\.status = 'processing' and r\.processed_at = c\.claimed_at/);
  assert.match(fn('p10_sweep'), /for update skip locked/);
  assert.match(fn('p10_sweep'), /public\.p10_expire\(c, null\)/);
  const h = fn('p10_holds');
  assert.ok(h.indexOf('from public.requests q') < h.indexOf('from public.request_claims k'), 'the request locked first, then its claim');
  assert.match(h, /c\.lease_until <= clock_timestamp\(\)/, 'an ended lease never comes back');
  assert.match(fn('p10_holds'), /r\.processed_at is distinct from c\.claimed_at then return null/);
});

test('worker_publish: the account\'s quota lock, insert only but the Redo\'s page, slug_taken, the ledger; Redo counting', () => {
  const p = fn('worker_publish');
  assert.match(p, /pg_advisory_xact_lock\(hashtext\('reelbook quota'\), hashtext\(c\.user_id::text\)\)/, 'the lock of enforce_sheet_quota');
  assert.ok(p.indexOf("'slug_taken'") > -1 && p.indexOf("'slug_taken'") < p.indexOf('insert into public.sheets'));
  assert.match(p, /public\.p10_taken\(c\.user_id, p_request, slugs, o\.sheets, false\)/);
  assert.match(p, /l\.redo = v_redo and l\.outcome = 'published'/, 'decision 26: the first Redo of a page is free');
  assert.match(p, /on conflict \(user_id, slug\) do nothing/, 'a new sheet never written over (Codex 2175)');
  assert.match(p, /errcode = 'RB409'/);
  assert.ok(p.indexOf('processing_ledger l where l.attempt = p_attempt') < p.indexOf('p10_holds'), 'replay first');
  assert.match(fn('worker_publish_begin'), /perform public\.beta_upload_ok\(c\.user_id\)/);
  assert.match(fn('worker_publish_begin'), /max_storage_mb::bigint \* 1048576/);
});

test('S1c: a session\'s Redo may publish the session alone, its items written or read-only (Codex pass 3 on #162)', () => {
  const p = fn('worker_publish');
  assert.match(p, /jsonb_array_length\(sh\) not between \(case when o\.session is not null and ses->>'slug' is not distinct from o\.session then 0 else 1 end\) and 30/);
  assert.match(p, /select coalesce\(array_agg\(x->>'slug'\), '\{\}'\) into slugs/, 'no sheet: an empty array, never null');
  assert.match(p, /not \(\(i->>'slug'\) = any \(slugs \|\| v_ro\)\)/, 'every item written by this publish or read-only');
  // S1c-fix2 (Codex 2722, pass 2 on #163): a thumbnail sent replaces; left out, the cover is kept unless it is a photo of a
  // rewritten sheet that its new version (html or card) no longer shows; S1c-fix3 (Codex 2727, pass 3): sent as "" empties it
  assert.match(p, /thumbnail = case when thumb <> '' then thumb\s+when ses->>'thumbnail' = '' then ''\s+when exists \(select 1 from jsonb_array_elements\(sh\) e\s+where \(e->>'slug'\) = any \(o\.sheets\)/);
  assert.match(p, /= any \(public\.p10_imgs\(e->>'html'\)[\s\S]{0,200}then ''\s+else s\.thumbnail end/);
});

test('my_processing and send_feedback: what the app reads and writes', () => {
  const m = fn('my_processing');
  for (const k of ["'served'", "'used'", "'limit'", "'resets_at'"]) assert.ok(m.includes(k), k);
  assert.match(m, /where auth\.uid\(\) is not null/);
  assert.match(m, /'waiting', public\.p10_waiting\(auth\.uid\(\)\), 'caps', jsonb_build_array\('too_long_handover'\)/, 'S1c');
  const f = fn('send_feedback');
  assert.match(f, /between 1 and 4000/);
  assert.match(f, />= 3/);
  assert.match(f, />= 10/);
  assert.match(f, /pg_advisory_xact_lock/);
  assert.match(f, /hint = 'Thanks, we have your recent messages\. You can send more later\.'/, 'S1c');
});

test('Codex pass 2: the account lock in claim and heartbeat, the pair, the version of a Redo page, the final reasons', () => {
  const c = fn('worker_claim');
  assert.match(c, /if pg_try_advisory_xact_lock\(hashtext\('reelbook quota'\), hashtext\(uid::text\)\) then/, 'the claim tries the account\'s lock (2003)');
  assert.match(c, /public\.p10_can_claim\(uid, q\.note, q\.slug, s\.account_day_cap_usd\)/, 'and checks again once it holds it');
  assert.equal([...c.matchAll(/and public\.served\(k\.user_id\);/g)].length, 2, 'the rounds of a link: served accounts only (2062)');
  const hb = fn('worker_heartbeat');
  assert.ok(hb.indexOf("pg_advisory_xact_lock(hashtext('reelbook quota'), hashtext(c.user_id::text))") > hb.indexOf('p10_holds'), 'heartbeat: the account\'s lock after the rows');
  assert.match(hb, /if c\.lease_until <= clock_timestamp\(\) then return/, 'the lease checked again under the lock');
  for (const name of ['worker_publish', 'worker_settle', 'worker_publish_begin', 'worker_add_theme']) {
    const f = fn(name);
    assert.ok(f.indexOf('p10_pair(p_request, p_attempt)') > -1 && f.indexOf('p10_pair(p_request, p_attempt)') < f.search(/processing_ledger|p10_holds/), name + ': the pair first (2122)');
  }
  const p = fn('worker_publish');
  assert.match(p, /public\.p10_page_hash\(c\.user_id, o\.sheets, o\.session\) is distinct from c\.page_hash then return jsonb_build_object\('ok', false, 'error', 'stale_page'\)/);
  assert.ok(p.indexOf("'stale_page'") < p.indexOf('insert into public.sheets'), 'stale_page before any write (2339)');
  assert.match(fn('worker_settle'), /v_reason in \('fetch_blocked', 'processing_failed', 'daily_cap'\) then 'other'/, 'a final error never reads « We\'re retrying » (2428)');
  const app = fs.readFileSync(path.join(__dirname, '../app/index.html'), 'utf8');
  assert.match(app, /RETRYING = new Set\(\['fetch_blocked', 'processing_failed', 'daily_cap'\]\)/, 'the app\'s retry reasons are the ones the schema maps to other');
});

test('Codex pass 2: new slugs never take a route the app reads before a sheet (2147); a Redo keeps safe older slugs (1854)', () => {
  const s = fn('p10_slug_ok');
  assert.match(s, /x not in \('settings', 'welcome', 'search', 'demo'\) and x !~ '\^s-\[A-Za-z0-9_-\]\{22\}\$'/);
  const app = fs.readFileSync(path.join(__dirname, '../app/index.html'), 'utf8');
  for (const r of ["settingsSubOf = tok => tok === 'settings'", "if (tok === 'welcome')", "tok !== 'search' && bySlug.has(tok)", "const DEMO = 'demo'"]) assert.ok(app.includes(r), r);
  assert.match(fs.readFileSync(path.join(__dirname, '../app/sessions.js'), 'utf8'), /SHARE_TOKEN = \/\^s-\(\[A-Za-z0-9_-\]\{22\}\)\$\//);
  assert.match(s, /strpos\(x, '\/'\) = 0/);
  assert.match(s, /x !~ '\[\[:cntrl:\]\]'/);
  assert.match(s, /strpos\(x, '\.\.'\) = 0/);
});

test('Codex pass 2: worker_add_theme copies the library of app/config.js as rb.py reads it (2317)', () => {
  const src = fs.readFileSync(path.join(__dirname, '../app/config.js'), 'utf8').replace(/(^|\s)\/\/.*$/gm, '$1');
  const lib = [...src.matchAll(/\{\s*id:\s*'([^']+)'([^{}]*)\}/g)].map(m => {
    const g = /\bgroups:\s*\[([^\]]*)\]/.exec(m[2]);
    return {id: m[1], title: (/\btitle:\s*'([^']*)'/.exec(m[2]) || [])[1] || '', groups: g ? [...g[1].matchAll(/'([^']*)'/g)].map(x => x[1]) : []};
  });
  const f = section.slice(section.indexOf('create or replace function public.p10_library('));   // pass 3: p10_taken reads it too
  const copy = JSON.parse(/select '(\[[\s\S]*?\])'::jsonb/.exec(f)[1].replace(/''/g, "'"));
  assert.match(fn('worker_add_theme'), /lib jsonb := public\.p10_library\(\);/);
  assert.ok(lib.length > 20);
  assert.deepEqual(copy, lib, 'the copy in worker_add_theme equals app/config.js (regenerate it when the library changes)');
  assert.match(fn('worker_add_theme'), /char_length\(v_desc\) < 30/);
  assert.match(fn('worker_add_theme'), /'custom-' \|\| coalesce\(nullif\(v_slug, ''\)/);
});

test('Codex pass 3: a deleted Redo page, the session\'s other videos, share marks, notebook ids, used slugs, cards, Storage keys, needs_computer', () => {
  const p = fn('worker_publish'), b = fn('worker_publish_begin');
  assert.match(p, /if c\.page_hash is not null and o\.redo is null then return jsonb_build_object\('ok', false, 'error', 'stale_page'\)/, '2339');
  assert.ok(p.indexOf('c.page_hash is not null and o.redo is null') < p.indexOf('insert into public.sheets'), '2339: before any write');
  assert.match(b, /c\.page_hash is not null and \(o\.redo is null or/, '2339: begin too');
  assert.match(fn('p10_redo_own'), /public\.p10_video\(h\.source\) = public\.p10_video\(s\.source\)/, '1903: same video only');
  assert.match(p, /\(x->>'slug'\) = any \(v_ro\)\) then return jsonb_build_object\('ok', false, 'error', 'bad_doc'/, '1903: read-only sheets');
  assert.match(fn('p10_claim_payload'), /'read_only'/, '1903: given to the worker');
  assert.match(fn('p10_source'), /e\.key not like 'share%'/, '2422');
  assert.match(p, /source = public\.p10_source\(excluded\.source, s\.source\)/, '2422: the sheet of a Redo');
  assert.match(p, /source = case when jsonb_typeof\(s\.source\) = 'object' then s\.source else '\{\}'::jsonb end\s+\|\| public\.p10_source\(ses->'source', s\.source\)/,
    '2422, 2717 and 2721 (#163): the session of a Redo keeps its source keys, an old source not an object read as {}');
  const t = fn('p10_taken');
  for (const r of [/from public\.user_themes t where t\.user_id = uid and t\.id = x/, /public\.p10_library\(\)/,
                   /from public\.practice_log p where p\.user_id = uid and p\.slug = x/, /i->>'slug' = x/]) assert.match(t, r, '2385, 2192');
  assert.match(p, /from public\.practice_log l where l\.user_id = c\.user_id/, '2192: a session slug');
  assert.match(p, /coalesce\(e->>'thumbnail', ''\) !~ v_mine/, '2412: a new sheet\'s card');
  assert.match(fn('p10_storage_ok'), /x ~ '\^\[A-Za-z0-9_!\.\*''\(\) &\$=@;:\+,\?-\]\+\$'/, '1865: VALID_OBJECT_KEY of supabase/storage, one folder');
  assert.match(section, /const VALID_OBJECT_KEY = \/\^\[A-Za-z0-9_\/!\.\*'\(\) &\$=@;:\+,\?-\]\*\$\//, '1865: the rule quoted');
  assert.match(b, /'error', 'bad_slug'/, '1865');
  assert.equal([...fn('worker_claim').matchAll(/and not public\.p10_to_computer\(k\.request_id\) and public\.served\(k\.user_id\);/g)].length, 2, '2087');
  assert.match(fn('p10_to_computer'), /l\.outcome = 'too_long' or \(l\.outcome = 'failed' and l\.reason in \('needs_computer', 'too_long'\)\)/, '2087, S1c, 2260 on #163: too_long by itself');
  assert.match(fn('p10_to_computer'), /r\.status = 'queued' and r\.reason in \('needs_computer', 'too_long'\) from public\.requests r/, 'S1c, Codex 4770 on #160');
});
