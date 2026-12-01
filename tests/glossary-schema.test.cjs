// P11 G1: static checks of the glossary section of supabase/schema.sql (no database in CI). The section was run three
// times on a throwaway Postgres, with the checks listed in progress/2026-11-10-P11-G1.md.
// Contract: docs/audit-design/P11-glossary.md › Data contract.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const sql = fs.readFileSync(path.join(__dirname, '../supabase/schema.sql'), 'utf8');
const flat = sql.split('\n').map(l => l.replace(/--.*$/, '')).join('\n').replace(/\s+/g, ' ');
const at = s => { const i = flat.indexOf(s); assert.ok(i >= 0, s); return i; };
const start = at('create table if not exists public.glossary_words (');
// the section ends with its grant: what a later lot appends to the file is not part of it
const GRANT = 'grant select, insert, update, delete on public.glossary_words to authenticated;';
const section = flat.slice(start, at(GRANT) + GRANT.length);
const table = section.slice(0, section.indexOf(');') + 2);

test('the table: one row per entry, the columns of the data contract and no other', () => {
  const columns = table.slice(table.indexOf('(') + 1, table.lastIndexOf(')')).split(/,\s(?=[a-z_]+ (?:uuid|text|jsonb|timestamptz))/).map(c => c.trim());
  assert.deepEqual(columns, [
    'id uuid primary key default gen_random_uuid()',
    'user_id uuid not null default auth.uid() references auth.users (id) on delete cascade',
    'theme text not null',
    'term text not null',
    'sense text',
    "forms jsonb not null default '[]'::jsonb",
    'kind text',
    'definition text not null',
    "confidence text not null check (confidence in ('sure', 'unsure'))",
    'doubt text',
    'spelling text',
    'photo jsonb',
    "related jsonb not null default '[]'::jsonb",
    "sheets jsonb not null default '[]'::jsonb",
    'created_at timestamptz not null default now()',
    'updated_at timestamptz not null default now()',
  ]);
});

test('one entry per word and sense in a notebook of an account, the term and the sense whatever their case, as rb.py', () => {
  // Codex pass 2 on #138: the index compared the sense as written, rb.py's _glossary_key ignores its case; Codex 3228
  // on #161: lower() depended on the database's collation, the key is now Python's (trimmed, ICU's lower case)
  const NEW = 'create unique index glossary_words_one_entry_key on public.glossary_words (user_id, theme, public.p10_gl_key(term), public.p10_gl_key(sense));';
  const CI = "create unique index if not exists glossary_words_one_entry_ci on public.glossary_words (user_id, theme, lower(term), lower(coalesce(sense, '')));";
  const DROP = 'drop index if exists public.glossary_words_one_entry;';
  // a backend that has an earlier index gets the new one, then loses the old: never a moment without the rule; two
  // rows the new key finds equal: the new one is not made, the previous one stays (or is made), with a warning
  assert.ok(at(NEW) < at('drop index if exists public.glossary_words_one_entry_ci;') && at(NEW) < at(DROP));
  assert.match(section, /if to_regclass\('public\.glossary_words_one_entry_key'\) is null then begin create unique index glossary_words_one_entry_key [^;]*; exception when unique_violation then raise warning 'reelbook: /);
  assert.match(section, /if to_regclass\('public\.glossary_words_one_entry_key'\) is not null then drop index if exists public\.glossary_words_one_entry_ci; else create unique index if not exists glossary_words_one_entry_ci /);
  assert.ok(section.includes(CI));
  assert.equal([...section.matchAll(/create unique index/g)].length, 2);
  assert.doesNotMatch(section, /create unique index if not exists glossary_words_one_entry /);
  // the key, made before the table: Python's strip(), then ICU's lower case whatever the database's collation
  const key = flat.slice(at('create or replace function public.p10_gl_key('), start);
  assert.match(key, /select public\.p10_gl_lower\(coalesce\(public\.p10_gl_clean\(x\), ''\)\)/);
  const lower = flat.slice(at("if exists (select 1 from pg_catalog.pg_collation where collname = 'und-x-icu' and collprovider = 'i') then"), start);
  assert.match(lower, /^[^;]* then execute \$f\$create or replace function public\.p10_gl_lower\(x text\) returns text language sql immutable security definer set search_path = '' as \$b\$ select lower\(x collate pg_catalog\."und-x-icu"\) \$b\$ \$f\$;/);
  assert.match(lower, /else execute [^;]*translate\(x, 'ÀÁÂÃÄÅÆÇÈÉÊËÌÍÎÏÑÒÓÔÕÖØŒÙÚÛÜÝŸ', 'àáâãäåæçèéêëìíîïñòóôõöøœùúûüýÿ'\)[^;]*; raise warning 'reelbook: this PostgreSQL has no ICU collation/, 'the fallback says so');
  for (const f of ['p10_gl_clean', 'p10_gl_lower', 'p10_gl_key']) {
    // run by the index on every write: the roles that write the table run them, not anon
    assert.ok(flat.includes(`revoke execute on function public.${f}(text) from public, anon;`), f);
    assert.ok(flat.includes(`grant execute on function public.${f}(text) to authenticated, service_role;`), f);
    assert.ok(at(`grant execute on function public.${f}(text)`) < start, f);
  }
  // the same identity as the command's
  const rb = fs.readFileSync(path.join(__dirname, '../tools/rb.py'), 'utf8');
  assert.ok(rb.includes('return (e["term"].strip().lower(), (e.get("sense") or "").strip().lower())'), '_glossary_key');
});

test('RLS: own rows only, as user_themes; one policy, for authenticated', () => {
  at('alter table public.glossary_words enable row level security;');
  at('create policy "own glossary words" on public.glossary_words for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());');
  // the same shape as the notebooks' policy
  at('create policy "own themes" on public.user_themes for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());');
  assert.equal([...flat.matchAll(/create policy "[^"]+" on public\.glossary_words /g)].length, 1);
});

// P11 G5: the Edge Function share copies the words of the sheets it copies (supabase/functions/share/words.ts), with
// the service role: it reads, inserts and updates, it never deletes.
test('grants: select, insert, update, delete to authenticated; select, insert, update to service_role (share, P11 G5); nothing to anon', () => {
  const grants = [...flat.matchAll(/ grant ([^;]+?) on (?:table )?public\.glossary_words to ([^;]+);/g)].map(m => [m[1], m[2]]);
  assert.deepEqual(grants, [['select, insert, update, delete', 'authenticated'], ['select, insert, update', 'service_role']]);
});

test('updated_at follows a change, with the trigger function of the other tables', () => {
  at('create trigger glossary_words_touch before update on public.glossary_words for each row execute function public.touch_updated_at();');
});

test('idempotent and additive: every statement of the section can run again, and none touches another table', () => {
  // the index's do block (Codex 3228 on #161), checked by the test above, counts as one statement here
  const DO = section.match(/ do \$\$ begin if to_regclass\('public\.glossary_words_one_entry_key'\).*? end \$\$;/)[0];
  const statements = section.replace(DO, ' ').split(';').map(s => s.trim()).filter(Boolean);
  assert.equal(statements.length, 8);
  assert.doesNotMatch(DO, /\b(drop table|drop column|truncate|delete from|update public|insert into)\b/);
  const OLD_INDEX = 'drop index if exists public.glossary_words_one_entry';   // the first version of this table's unique index
  assert.equal(statements.filter(s => s === OLD_INDEX).length, 1);
  for (const s of statements.filter(s => s !== OLD_INDEX)) {
    assert.match(s, /^(create table if not exists|create unique index if not exists|drop trigger if exists|create trigger|alter table|drop policy if exists|create policy|grant) /, s);
    assert.match(s, /public\.glossary_words\b/, s);
    assert.deepEqual((s.match(/public\.[a-z_]+/g) || []).filter(n => !['public.glossary_words', 'public.touch_updated_at'].includes(n)), [], s);
    assert.doesNotMatch(s, /\b(drop table|drop column|truncate|delete from|update public|insert into)\b/, s);
  }
  // what is created without « if not exists » is dropped first
  assert.ok(at('drop trigger if exists glossary_words_touch on public.glossary_words;') < at('create trigger glossary_words_touch'));
  assert.ok(at('drop policy if exists "own glossary words" on public.glossary_words;') < at('create policy "own glossary words"'));
  assert.equal([...flat.matchAll(/create table if not exists public\.glossary_words/g)].length, 1);
});

test('no foreign key on the notebook or the sheets: a slug that no longer exists is ignored by the readers, nothing cascades', () => {
  assert.deepEqual(table.match(/references [a-z_.]+/g), ['references auth.users']);
});

test('the section comes after the function its trigger calls, and says who writes and who reads', () => {
  assert.ok(start > at('create or replace function public.touch_updated_at()'));
  // appended after the attribution, as every lot appended its own section; it defines no function (attribution-schema.test.cjs)
  assert.ok(sql.indexOf('-- Glossary (P11 G1)') > sql.indexOf('-- Attribution (P8 R13)'));
  assert.doesNotMatch(section, /function public\.(?!touch_updated_at\(\))/);
  const head = sql.slice(sql.indexOf('-- Glossary (P11 G1)'), sql.indexOf('create table if not exists public.glossary_words'));
  for (const s of ['Written by tools/rb.py signed in as the account', 'Read only by the app', 're-run this whole file to create it (idempotent, additive: nothing else changes)',
    'Current accounts: nothing changes', 'A backend without it keeps working'])
    assert.ok(head.includes(s), s);
});

// P11 G2a: which sheets the glossary pass has read (table glossary_passes), in the block of the glossary, after the
// words. The statements were run twice on a throwaway Postgres: progress/2026-11-10-P11-G2a.md.
const P_START = at('create table if not exists public.glossary_passes (');
const P_GRANT = 'grant select, insert, update, delete on public.glossary_passes to authenticated;';
const passes = flat.slice(P_START, at(P_GRANT) + P_GRANT.length);
const passesTable = passes.slice(0, passes.indexOf(');') + 2);

test('glossary_passes: one row per sheet the pass read, the columns of the data contract and no other', () => {
  const body = passesTable.slice(passesTable.indexOf('(') + 1, passesTable.lastIndexOf(')'));
  const columns = body.split(/,\s(?=[a-z_]+ (?:uuid|text|timestamptz)|primary key)/).map(c => c.trim());
  assert.deepEqual(columns, [
    'user_id uuid not null default auth.uid() references auth.users (id) on delete cascade',
    'theme text not null',
    'slug text not null',
    'sheet_updated_at timestamptz not null',
    'passed_at timestamptz not null default now()',
    'primary key (user_id, theme, slug)',   // what `rb.py glossary put` upserts on: two commands at once leave one row
  ]);
  // the insert of rb.py names the same key and leaves an existing row alone; that row is then updated only where its
  // date is not later than the one sent: it never moves back
  const rb = fs.readFileSync(path.join(__dirname, '../tools/rb.py'), 'utf8');
  assert.ok(rb.includes('params={"on_conflict": "user_id,theme,slug", "select": "slug"}'), 'the insert of _glossary_record');
  assert.ok(rb.includes('prefer="resolution=ignore-duplicates,return=representation"'), 'the insert of _glossary_record');
  assert.ok(rb.includes(`"sheet_updated_at": f"lte.{row['sheet_updated_at']}"`), 'the conditional update of _glossary_record');
});

// P11 G5 (Codex pass 1 on #145): the share writes no row here and reads none, so service_role has no grant on this table.
test('glossary_passes: RLS own rows, one policy for authenticated; select, insert, update, delete; nothing to service_role (the share leaves this table alone, P11 G5); nothing to anon', () => {
  at('alter table public.glossary_passes enable row level security;');
  at('create policy "own glossary passes" on public.glossary_passes for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());');
  assert.equal([...flat.matchAll(/create policy "[^"]+" on public\.glossary_passes /g)].length, 1);
  const grants = [...flat.matchAll(/ grant ([^;]+?) on (?:table )?public\.glossary_passes to ([^;]+);/g)].map(m => [m[1], m[2]]);
  assert.deepEqual(grants, [['select, insert, update, delete', 'authenticated']]);
});

test('glossary_passes: idempotent and additive, every statement can run again and none touches another table', () => {
  const statements = passes.split(';').map(s => s.trim()).filter(Boolean);
  assert.equal(statements.length, 5);
  for (const s of statements) {
    assert.match(s, /^(create table if not exists|alter table|drop policy if exists|create policy|grant) /, s);
    assert.deepEqual([...new Set(s.match(/public\.[a-z_]+/g))], ['public.glossary_passes'], s);
    assert.doesNotMatch(s, /\b(drop table|drop column|add column|truncate|delete from|update public|insert into|function|trigger)\b/, s);
  }
  assert.ok(at('drop policy if exists "own glossary passes" on public.glossary_passes;') < at('create policy "own glossary passes"'));
  assert.equal([...flat.matchAll(/create table if not exists public\.glossary_passes/g)].length, 1);
  // nothing in sheets changes (the contract): no statement of the glossary's block names that table
  // (up to the next section, P10 slice 2, whose worker_publish writes sheets on the worker's behalf)
  const p10 = flat.indexOf('alter table public.account_quotas add column if not exists max_videos_per_month');
  assert.doesNotMatch(flat.slice(start, p10 > start ? p10 : undefined), /public\.sheets\b/);
});

test('glossary_passes: in the block of the glossary, after the words; no foreign key but the account; says what happens to current accounts', () => {
  assert.ok(P_START > at(GRANT));
  assert.deepEqual(passesTable.match(/references [a-z_.]+/g), ['references auth.users']);
  const head = sql.slice(sql.indexOf('-- Which sheets the glossary pass has read (P11 G2a'), sql.indexOf('create table if not exists public.glossary_passes'));
  for (const s of ['Written by tools/rb.py signed in as the account', 'the app does not use this table', 'Re-run this whole file to create it (idempotent, additive: nothing else changes)',
    'Current accounts: nothing changes', 'A backend without it keeps working', 'nothing in sheets or in `rb.py publish` changes'])
    assert.ok(head.includes(s), s);
});

// ---- P10 S1b: the glossary write in one piece (glossary_put, worker_glossary_put). The SQL itself runs in the bench
// tests/sql/p10-worker/run.mjs (section 19); here, what must stay true of the text.
const S1B_HEAD = '-- P10 slice 2 — the glossary write in one piece';
const S1D_HEAD = '-- P10 slice 2 — the glossary pass of the server, read and cost';
// the section ends where the next one starts (P10 S1d, the worker's read and cost: tests below)
const s1bRaw = sql.slice(sql.indexOf(S1B_HEAD), sql.indexOf(S1D_HEAD) > sql.indexOf(S1B_HEAD) ? sql.indexOf(S1D_HEAD) : undefined);
const s1b = s1bRaw.split('\n').map(l => l.replace(/--.*$/, '')).join('\n').replace(/\s+/g, ' ');
const s1bFn = name => {
  const i = s1b.indexOf(`create or replace function public.${name}(`);
  assert.ok(i > -1, name);
  return s1b.slice(i, s1b.indexOf('$$;', s1b.indexOf('$$', i) + 2) + 3);
};
const S1B_INTERNAL = {p10_gl_squash: 'text', p10_gl_items: 'jsonb, jsonb', p10_gl_write: 'uuid, text, jsonb, jsonb'};   // p10_gl_clean: with the key, before the table

test('S1b: a section after P10 slice 2, says what happens to current accounts and to rb.py', () => {
  assert.ok(sql.indexOf(S1B_HEAD) > sql.indexOf('-- P10 slice 2 — the server\'s access'));
  assert.equal(sql.split(S1B_HEAD).length, 2);
  const head = s1bRaw.slice(0, s1bRaw.indexOf('create or replace'));
  assert.match(head, /re-run this whole file/);
  assert.match(head, /Current accounts: nothing changes/);
  assert.match(head, /rb\.py glossary put` uses glossary_put once it exists/);
});

test('S1b: additive and idempotent: functions made or replaced, no table, no drop, no delete', () => {
  assert.doesNotMatch(s1b, /\b(create|alter|drop) table\b/i);
  assert.doesNotMatch(s1b, /\bdrop\s+(function|index|policy|trigger|role|schema)\b/i);
  assert.doesNotMatch(s1b, /\b(delete from|truncate)\b/i);
  const made = [...s1b.matchAll(/create (or replace )?function public\.(\w+)\(/g)];
  assert.ok(made.every(m => m[1]), 'create or replace');
  assert.deepEqual(made.map(m => m[2]).sort(), ['glossary_put', 'p10_gl_items', 'p10_gl_squash', 'p10_gl_write', 'worker_glossary_put']);
  assert.deepEqual([...s1b.matchAll(/insert into (public\.\w+)/g)].map(m => m[1]).sort(), ['public.glossary_passes', 'public.glossary_words']);
});

test('S1b: every function security definer with an empty search_path', () => {
  for (const name of ['glossary_put', 'worker_glossary_put', ...Object.keys(S1B_INTERNAL)])
    assert.match(s1bFn(name), /security definer set search_path = ''/, name);
});

test('S1b: grants: glossary_put to authenticated only, worker_glossary_put to reelbook_worker only, the rest to nobody; nothing to anon or service_role', () => {
  for (const [name, args] of Object.entries(S1B_INTERNAL))
    assert.ok(s1b.includes(`revoke execute on function public.${name}(${args}) from public, anon, authenticated, service_role;`), name);
  assert.ok(s1b.includes('revoke execute on function public.glossary_put(text, jsonb) from public, anon, service_role;'));
  assert.ok(s1b.includes('revoke execute on function public.worker_glossary_put(uuid, uuid, text, jsonb, jsonb) from public, anon, authenticated, service_role;'));
  const grants = [...s1b.matchAll(/grant execute on function public\.(\w+)\(([^)]*)\) to ([\w, ]+?)['; ]/g)].map(m => `${m[1]}(${m[2]}) ${m[3]}`);
  assert.deepEqual(grants.sort(), ['glossary_put(text, jsonb) authenticated', 'worker_glossary_put(uuid, uuid, text, jsonb, jsonb) reelbook_worker']);
  assert.doesNotMatch(s1b, /grant [^;]* to [^;]*\b(anon|service_role|public)\b/);
  // the worker's grant only where the role exists (an own backend may not have it)
  assert.match(s1b, /if exists \(select 1 from pg_roles where rolname = 'reelbook_worker'\) then execute 'grant execute on function public\.worker_glossary_put/);
});

test('S1b glossary_put: the caller\'s account, never another', () => {
  const f = s1bFn('glossary_put');
  assert.match(f, /if auth\.uid\(\) is null then raise exception using errcode = '42501'/);
  assert.match(f, /return public\.p10_gl_write\(auth\.uid\(\), p_theme, p_doc, null\);/);
});

test('S1b p10_gl_write: one lock per notebook, the named sheets for share, stale sheets left alone, a record never moves back', () => {
  const f = s1bFn('p10_gl_write');
  assert.match(f, /pg_advisory_xact_lock\(hashtext\('reelbook glossary'\), hashtext\(uid::text \|\| '\/' \|\| p_theme\)\)/);
  assert.ok(f.indexOf('pg_advisory_xact_lock') < f.indexOf('for share'), 'the notebook first, then the sheets');
  assert.match(f, /from public\.sheets h where h\.user_id = uid and h\.theme = p_theme and h\.kind = 'sheet' and h\.slug = any \(v_named\) and \(p_allowed is null or \(p_allowed \? h\.slug and h\.id::text = p_allowed->h\.slug->>'id'\)\) order by h\.slug for share/, 'Codex 3002 (#161): the sheet by its identity');
  assert.match(f, /from public\.user_themes t where t\.user_id = uid and t\.id = p_theme/);
  assert.match(f, /where not \(x->>'slug' = any \(v_drop\)\)/, 'no item for a stale sheet (of passed or of checked)');
  assert.match(f, /v_drop := v_stale;/, 'Codex 1644 (#161): checked adds to the stale sheets');
  assert.match(f, /v_fresh := array\(select x from unnest\(v_fresh\) x where not x = any \(v_drop\)\);/);
  assert.match(f, /'photo_stale', coalesce\(v_photo->>'slug' = any \(v_drop\), false\)/, 'Codex 3120 (#161): the photo too');
  assert.match(f, /v_sheets := \(e->'sheets'\) \|\| v_kept;/, 'Codex 3149 (#161): replace keeps the stored items of stale sheets');
  assert.match(f, /v_ph := case when coalesce\(w\.photo->>'slug' = any \(v_drop\), false\) or \(e->>'photo_stale'\)::boolean then w\.photo else/, 'Codex 3201 (#161): the stored photo of a stale sheet first');
  assert.match(f, /if p_allowed is not null then for v_slug in select x from unnest\(v_named\) x where v_dates \? x and not x = any \(v_seen\) order by 1 loop probs := probs \|\| format\('checked: ''%s'' is missing/, 'Codex 3023 (#161): the worker gives checked for every sheet it names');
  assert.match(f, /if jsonb_array_length\(v_terms\) > 10000 or octet_length\(p_doc::text\) > 16000000 then/, 'Codex 2979 (#161)');
  assert.match(f, /splits it itself, with or without/, 'Codex 2979, 3001 (#161): the refusal says what to do, safe with --replace');
  assert.match(f, /never one entry in two parts/, 'Codex 3001 (#161)');
  assert.doesNotMatch(f, /v_rows := v_rows \|\||v_rows := array_append|v_keys/, 'a file of 10 000 entries stays linear (attention on run.mjs:1386)');
  assert.match(f, /v_rows\[cardinality\(v_rows\) \+ 1\] := v_row;/);
  assert.match(f, /public\.p10_gl_key\(g\.term\) = public\.p10_gl_key\(e->>'term'\) and public\.p10_gl_key\(g\.sense\) = public\.p10_gl_key\(e->>'sense'\)/, 'Codex 3228 (#161): the index\'s key');
  assert.doesNotMatch(f, /\blower\(/, 'Codex 3228 (#161): no lower() under the database\'s collation');
  assert.match(f, /v_pics := v_pics \|\| jsonb_build_object\(s\.slug, to_jsonb\(public\.p10_imgs\(s\.html\) \|\| case when s\.thumbnail like 'img\/%' then array\[substr\(s\.thumbnail, 5\)\]/, 'Codex 3197 (#161): the photos of the published version');
  assert.match(f, /if not \(v_photo->>'slug' = any \(v_drop\)\) and not coalesce\(v_pics->\(v_photo->>'slug'\) \? \(v_photo->>'file'\), false\) then/, 'Codex 3197 (#161)');
  assert.match(f, /where p\.sheet_updated_at <= excluded\.sheet_updated_at/);
  for (const m of f.matchAll(/(update|from) public\.glossary_words g (set|where)[^;]*/g))
    assert.match(m[0], /g\.user_id = uid|g\.id = w\.id/, m[0]);
  assert.match(f, /when sqlstate 'RBGL1' then return jsonb_build_object\('ok', false, 'error', 'bad_merge'/);
});

test('S1b worker_glossary_put: the key first, the pair, its attempt\'s publish within 30 minutes, the sheets of that publish, the ledger kind glossary never counted', () => {
  const f = s1bFn('worker_glossary_put');
  const body = f.slice(f.indexOf(' begin ') + 7);
  assert.match(body, /^perform public\.p10_worker_kid\(\);/);
  assert.match(f, /if not public\.p10_pair\(p_request, p_attempt\) then return jsonb_build_object\('ok', false, 'error', 'bad_attempt'\)/);
  assert.match(f, /'\{"kind": "glossary"\}'::jsonb/);
  assert.match(f, /l\.outcome is distinct from 'published' or l\.wrote_sheets is null or c\.attempt is distinct from p_attempt/);
  assert.match(f, /g := md5\('reelbook glossary ' \|\| p_attempt::text \|\| '\/' \|\| case when l\.wrote_themes is not null then p_theme else '' end\)::uuid;/, 'Codex 3236, 3338 (#161): one row per attempt and accepted notebook');
  assert.ok(f.indexOf("pg_advisory_xact_lock(hashtext('reelbook glossary attempt'), hashtext(g::text))") > -1
    && f.indexOf('pg_advisory_xact_lock') < f.indexOf('from public.processing_ledger y where y.attempt = g'), 'Codex 3242 (#161): the attempt locked, then the ledger read');
  assert.match(f, /if x\.kind is distinct from 'glossary' or x\.glossary_of is distinct from p_attempt or x\.request_id is distinct from p_request then return jsonb_build_object\('ok', false, 'error', 'bad_attempt'\); end if; perform public\.p10_ledger\(g, null/, 'Codex 3310 (#161): only this pass\'s own row is replayed or charged');
  assert.ok(f.indexOf('not (p_theme = any (l.wrote_themes))') < f.indexOf('g := md5('), 'Codex 3338 (#161): a refused notebook keeps no cost');
  assert.match(f, /r\.status = 'processing' and r\.processed_at is not distinct from c\.claimed_at then return jsonb_build_object\('ok', false, 'error', 'not_published'\)/, 'Codex 3248 (#161)');
  assert.match(f, /if l\.wrote_themes is not null and \(p_theme is null or not \(p_theme = any \(l\.wrote_themes\)\)\) then return jsonb_build_object\('ok', false, 'error', 'bad_doc'/, 'Codex 3264 (#161)');
  assert.match(f, /set answer = v, glossary_of = p_attempt where y\.attempt = g;/);
  assert.match(f, /r\.status is distinct from 'done'/);
  assert.match(f, /l\.at < clock_timestamp\(\) - interval '30 minutes'/);
  assert.match(f, /from public\.requests q where q\.id = p_request for share; select \* into c from public\.request_claims k where k\.request_id = p_request for share;/,
    'lock order of the other worker_* functions: the request, then its claim');
  assert.match(f, /perform public\.p10_ledger\(g, c\.user_id, p_request, case [^;]*, v->>'error', false, v_cost, null\);/, 'never counted');
  assert.match(f, /return public\.p10_answer\(g\);/, 'a replay answers what the first call got');
  assert.match(f, /public\.p10_gl_write\(c\.user_id, p_theme, case when jsonb_typeof\(p_doc\) = 'object' then p_doc - 'replace' else p_doc end, l\.wrote_sheets\)/, 'Codex 3259, 3002 (#161): the sheets the publish wrote');
  // Codex 3373 (#161): a file refused keeps nothing, so the corrected pass of the same attempt is read
  assert.match(f, /if v->>'error' in \('busy', 'bad_doc', 'bad_merge'\) then return v; end if;/);
  assert.ok(f.indexOf("if v->>'error' in ('busy', 'bad_doc', 'bad_merge')") < f.indexOf('perform public.p10_ledger(g, c.user_id'), 'before the ledger row');
});

test('S1b (Codex pass 1 on #161): a glossary row is never an attempt, the routing reads the video, a publish keeps what it wrote', () => {
  const flat = sql.split('\n').map(l => l.replace(/--.*$/, '')).join('\n').replace(/\s+/g, ' ');
  const fn = name => { const i = flat.indexOf(`create or replace function public.${name}(`); assert.ok(i > -1, name); return flat.slice(i, flat.indexOf('$$;', flat.indexOf('$$', i) + 2)); };
  for (const c of ['wrote_sheets jsonb', 'wrote_themes text[]', 'glossary_of uuid'])
    assert.ok(flat.includes(`alter table public.processing_ledger add column if not exists ${c};`), c);
  assert.ok(flat.indexOf('add column if not exists glossary_of uuid') < flat.indexOf('create or replace function public.p10_pair('), 'the column before the functions that read it');
  assert.match(fn('p10_pair'), /l\.request_id = p_request and l\.glossary_of is null\)/, '3235');
  assert.match(fn('p10_to_computer'), /where l\.request_id = rid and l\.glossary_of is null order by/, '3267');
  assert.match(fn('worker_publish'), /set answer = v_ans, wrote_sheets = v_wrote, wrote_themes = array\(select distinct e->>'theme' from jsonb_array_elements\(sh\) e order by 1\) where l\.attempt = p_attempt;/, '3259, 3264');
  assert.match(fn('worker_publish'), /v_wrote := \(select coalesce\(jsonb_object_agg\(s\.slug, jsonb_build_object\('id', s\.id, 'updated_at', s\.updated_at\)\), '\{\}'\) from public\.sheets s where s\.user_id = c\.user_id and s\.slug = any \(slugs\)\);/, 'Codex 3002, 3023 (#161)');
  assert.match(fn('worker_publish'), /'sheets', \(select coalesce\(jsonb_agg\(jsonb_build_object\('slug', x\.key, 'updated_at', x\.value->'updated_at'\)/, 'Codex 3023 (#161): the versions go back to the worker');
});

test('S1b (Codex pass 2 on #161, attention 2926; pass 3, 2938): the normalization does not depend on the database\'s locale', () => {
  const W = String.raw`[\s\u001c-\u001f\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]`;
  assert.ok(s1bFn('p10_gl_squash').includes(`select public.p10_gl_lower(btrim(regexp_replace(coalesce(x, ''), '${W}+', ' ', 'g')))`), 'ICU\'s lower case, no table of capitals');
  const clean = flat.slice(at('create or replace function public.p10_gl_clean('), start);
  assert.ok(clean.includes(`'^${W}+|${W}+$'`));
  assert.equal([...flat.matchAll(/create or replace function public\.p10_gl_clean\(/g)].length, 1);
});

// ---- P10 S1d: the worker reads a notebook's glossary and records a pass that wrote nothing (worker_glossary_get,
// worker_glossary_cost). The SQL itself runs in the bench tests/sql/p10-worker/run.mjs (section 21).
// the section ends where the next one starts (P10 S7, the owner's dashboard: tests/p10-s7.test.cjs)
const S7_HEAD = '-- P10 slice 2 — the owner\'s dashboard';
const s1dRaw = sql.slice(sql.indexOf(S1D_HEAD), sql.indexOf(S7_HEAD) > sql.indexOf(S1D_HEAD) ? sql.indexOf(S7_HEAD) : undefined);
const s1d = s1dRaw.split('\n').map(l => l.replace(/--.*$/, '')).join('\n').replace(/\s+/g, ' ');
const s1dFn = name => {
  const i = s1d.indexOf(`create or replace function public.${name}(`);
  assert.ok(i > -1, name);
  return s1d.slice(i, s1d.indexOf('$$;', s1d.indexOf('$$', i) + 2) + 3);
};
const S1D = {worker_glossary_get: 'uuid, uuid, text', worker_glossary_cost: 'uuid, uuid, text, jsonb'};

test('S1d: a section after S1b, says what happens to current accounts', () => {
  assert.ok(sql.indexOf(S1D_HEAD) > sql.indexOf(S1B_HEAD));
  assert.equal(sql.split(S1D_HEAD).length, 2);
  const head = s1dRaw.slice(0, s1dRaw.indexOf('create or replace'));
  assert.match(head, /re-run this whole file/);
  assert.match(head, /Current accounts: nothing changes/);
});

test('S1d: additive and idempotent: two functions made or replaced, no table, no drop, no delete, no glossary write', () => {
  assert.doesNotMatch(s1d, /\b(create|alter|drop) table\b/i);
  assert.doesNotMatch(s1d, /\bdrop\s+(function|index|policy|trigger|role|schema)\b/i);
  assert.doesNotMatch(s1d, /\b(delete from|truncate|insert into)\b/i);
  assert.doesNotMatch(s1d, /\b(update|into) public\.(glossary_words|glossary_passes|sheets)\b/);
  const made = [...s1d.matchAll(/create (or replace )?function public\.(\w+)\(/g)];
  assert.ok(made.every(m => m[1]), 'create or replace');
  assert.deepEqual(made.map(m => m[2]).sort(), Object.keys(S1D).sort());
});

test('S1d: security definer, empty search_path; grants to reelbook_worker only, revoked from public, anon, authenticated and service_role', () => {
  for (const [name, args] of Object.entries(S1D)) {
    assert.match(s1dFn(name), /security definer set search_path = ''/, name);
    assert.ok(s1d.includes(`revoke execute on function public.${name}(${args}) from public, anon, authenticated, service_role;`), name);
  }
  const grants = [...s1d.matchAll(/grant execute on function public\.(\w+)\(([^)]*)\) to ([\w, ]+?)['; ]/g)].map(m => `${m[1]}(${m[2]}) ${m[3]}`);
  assert.deepEqual(grants.sort(), Object.entries(S1D).map(([n, a]) => `${n}(${a}) reelbook_worker`).sort());
  assert.doesNotMatch(s1d, /grant [^;]* to [^;]*\b(anon|authenticated|service_role|public)\b/);
  assert.match(s1d, /if exists \(select 1 from pg_roles where rolname = 'reelbook_worker'\) then execute 'grant execute on function public\.worker_glossary_get/);
});

test('S1d: both functions: the key first, the pair, the publish within 30 minutes, the request still done', () => {
  for (const name of Object.keys(S1D)) {
    const f = s1dFn(name);
    assert.match(f.slice(f.indexOf(' begin ') + 7), /^perform public\.p10_worker_kid\(\);/, name);
    assert.match(f, /if not public\.p10_pair\(p_request, p_attempt\) then return jsonb_build_object\('ok', false, 'error', 'bad_attempt'\)/, name);
    // the cost keeps a publish before S1b in lease_lost; the read answers bad_theme for it (Codex 3618 on #166)
    if (name === 'worker_glossary_cost') assert.match(f, /l\.outcome is distinct from 'published' or l\.wrote_sheets is null or c\.attempt is distinct from p_attempt/, name);
    else assert.match(f, /l\.outcome is distinct from 'published' or c\.attempt is distinct from p_attempt/, name);
    assert.match(f, /r\.status is distinct from 'done'/, name);
    assert.match(f, /l\.at < clock_timestamp\(\) - interval '30 minutes'/, name);
    assert.match(f, /r\.status = 'processing' and r\.processed_at is not distinct from c\.claimed_at then return jsonb_build_object\('ok', false, 'error', 'not_published'\)/, name);
    assert.match(f, /from public\.processing_ledger y where y\.attempt = p_attempt and y\.glossary_of is null;/, name);
  }
});

test('S1d worker_glossary_get: a notebook the publish named, that account\'s only, rb.py\'s shape and order, bounded, read only', () => {
  const f = s1dFn('worker_glossary_get');
  assert.match(f, /language plpgsql stable/);
  assert.doesNotMatch(f, /for (share|update)|pg_advisory|p10_ledger/);
  assert.match(f, /if l\.wrote_sheets is null or l\.wrote_themes is null or p_theme is null or not \(p_theme = any \(l\.wrote_themes\)\) then return jsonb_build_object\('ok', false, 'error', 'bad_theme'\)/);
  assert.ok(f.indexOf("'lease_lost'") < f.indexOf("'bad_theme'"), 'the window first, then the notebook (a publish before S1b: bad_theme)');
  assert.ok(f.indexOf("'bad_theme'") < f.indexOf('from public.glossary_words'), 'the notebook checked before any read');
  for (const m of f.matchAll(/from public\.glossary_words g where [^;]*/g))
    assert.match(m[0], /where g\.user_id = c\.user_id and g\.theme = p_theme/, m[0]);
  // rb.py's GLOSSARY_SHORT and the order of _glossary_get / _glossary_dump_pending
  assert.match(f, /jsonb_build_object\('term', g\.term, 'sense', g\.sense, 'forms', g\.forms, 'definition', g\.definition\)/);
  assert.match(f, /order by case when jsonb_typeof\(g\.sheets\) = 'array' then jsonb_array_length\(g\.sheets\) else 0 end desc, public\.p10_gl_key\(g\.term\) collate pg_catalog\."C", public\.p10_gl_key\(g\.sense\) collate pg_catalog\."C", g\.id\)/);
  assert.match(f, /if v_n > 2000 then return jsonb_build_object\('ok', false, 'error', 'too_large'/);
  assert.match(f, /if v_bytes > 200000 then return jsonb_build_object\('ok', false, 'error', 'too_large'/);
  // (Codex 3631 on #166) the size bounded before the list is built: lengths of the stored fields, forms rendered entry by entry
  assert.match(f, /sum\(octet_length\(g\.term\)::bigint \+ coalesce\(octet_length\(g\.sense\), 0\) \+ octet_length\(g\.definition\) \+ coalesce\(octet_length\(g\.forms::text\), 0\)\)/);
  assert.match(f, /if v_low > 200000 then return jsonb_build_object\('ok', false, 'error', 'too_large', 'entries', v_n, 'bytes', v_low\)/);
  assert.ok(f.indexOf('v_low > 200000') < f.indexOf('jsonb_agg('), 'the measure before the list');
  const rb = fs.readFileSync(path.join(__dirname, '../tools/rb.py'), 'utf8');
  assert.match(rb, /GLOSSARY_SHORT = \("term", "sense", "forms", "definition"\)/, 'the shape of rb.py this function copies');
  assert.match(rb, /have\.sort\(key=lambda r: \(-len\(r\.get\("sheets"\) or \[\]\), _glossary_key\(r\)\)\)/, 'the order of rb.py this function copies');
});

test('S1d worker_glossary_cost: dollars required, the notebook checked, the key and lock of worker_glossary_put, one cost per key, never counted', () => {
  const f = s1dFn('worker_glossary_cost');
  const put = s1bFn('worker_glossary_put');
  assert.match(f, /if not coalesce\(v_cost->>'usd' ~ '\^\[0-9\]\+\(\\\.\[0-9\]\+\)\?\$', false\) then return jsonb_build_object\('ok', false, 'error', 'bad_cost'\)/);
  assert.match(f, /'\{"kind": "glossary"\}'::jsonb/);
  assert.match(f, /if l\.wrote_themes is not null and \(p_theme is null or not \(p_theme = any \(l\.wrote_themes\)\)\) then return jsonb_build_object\('ok', false, 'error', 'bad_theme'\)/);
  const key = "g := md5('reelbook glossary ' || p_attempt::text || '/' || case when l.wrote_themes is not null then p_theme else '' end)::uuid;";
  const lock = "perform pg_advisory_xact_lock(hashtext('reelbook glossary attempt'), hashtext(g::text));";
  for (const x of [key, lock]) { assert.ok(f.includes(x), x); assert.ok(put.includes(x), 'the same in worker_glossary_put: ' + x); }
  assert.ok(f.indexOf("'bad_theme'") < f.indexOf('g := md5(') && f.indexOf("'bad_cost'") < f.indexOf('g := md5('), 'a refused call keeps no cost');
  assert.match(f, /if x\.kind is distinct from 'glossary' or x\.glossary_of is distinct from p_attempt or x\.request_id is distinct from p_request then return jsonb_build_object\('ok', false, 'error', 'bad_attempt'\); end if; perform public\.p10_ledger\(g, null, p_request, 'lost', null, false, v_cost, null\); return jsonb_build_object\('ok', true, 'kept', not x\.cost_reported, 'replay', true/);
  assert.match(f, /v_ans := jsonb_build_object\('ok', false, 'error', 'closed', 'reason', v_reason\)/, 'what a later put of the key replays');
  assert.match(f, /perform public\.p10_ledger\(g, c\.user_id, p_request, v_out, [^;]*, false, v_cost, null\);/, 'never counted');
  assert.match(f, /set answer = v_ans, glossary_of = p_attempt where y\.attempt = g;/);
  // a put after the cost replays the row and takes no second cost (p10_ledger: a cost already reported is never replaced)
  assert.match(put, /perform public\.p10_ledger\(g, null, p_request, 'lost', null, false, v_cost, null\); return public\.p10_answer\(g\);/);
});
