// P10 S1: supabase/schema.sql on a real local Postgres (embedded-postgres: real server binaries, several connections, so
// the two-workers and skip-locked scenarios are real), Supabase auth / storage / roles stubbed by stubs.sql with the
// hosted default privileges. Not run by CI (no dependency in the repo). To run it, outside the repo:
//   D=$(mktemp -d) && cp tests/sql/p10-worker/* "$D" && (cd "$D" && npm init -y >/dev/null && npm i embedded-postgres pg) \
//     && node "$D/run.mjs" supabase/schema.sql
// It starts its own server on port 55991 in a temporary folder and removes it at the end. Expected: « N ok, 0 failed » (N in the PR).
import EmbeddedPostgres from 'embedded-postgres';
import pgpkg from 'pg';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const here = path.dirname(new URL(import.meta.url).pathname);
const schema = fs.readFileSync(process.argv[2], 'utf8');
const stubs = fs.readFileSync(path.join(here, 'stubs.sql'), 'utf8');
const PORT = 55991;
const dir = path.join(here, 'data-' + Date.now());
const pg = new EmbeddedPostgres({ databaseDir: dir, user: 'postgres', password: 'pw', port: PORT, persistent: false, onLog: () => {} });
await pg.initialise(); await pg.start();
let fails = 0, oks = 0;
const ok = (cond, msg, extra) => { if (cond) { oks++; console.log('ok   ' + msg); } else { fails++; console.log('FAIL ' + msg + (extra !== undefined ? ' → ' + JSON.stringify(extra) : '')); } };
const conn = async (user = 'postgres') => { const c = new pgpkg.Client({ host: 'localhost', port: PORT, user, password: 'pw', database: 'reelbook' }); c.on('error', () => {}); clients.push(c); await c.connect(); return c; };
const clients = [];
try {
  const boot = pg.getPgClient(); await boot.connect(); await boot.query(`create database reelbook template template0 encoding 'UTF8' lc_collate 'C' lc_ctype 'C'`);   // "C": the hardest case for lower() (Codex 3228 on #161) await boot.end();
  const su = await conn();
  await su.query(stubs);
  const warn = []; su.on('notice', n => warn.push(n.message));
  await su.query(schema); ok(true, 'schema.sql, first run');
  await su.query(schema); ok(true, 'schema.sql, second run (replayed whole)');
  ok(warn.filter(w => /^reelbook:/.test(w)).length === 0, 'no reelbook warning (the role and its grants were made)', warn);
  ok((await su.query(`select paused from public.worker_settings`)).rows[0]?.paused === true,
    'a new base: worker_settings is born paused (Codex 3743 on #168: a replay never starts the server)');
  await su.query(`update public.worker_settings set paused = false`);   // the owner starts the server

  // ---- data -------------------------------------------------------------------------------------------------
  const U = {};
  for (const [k, confirmed] of [['owner', 1], ['a', 1], ['b', 1], ['c', 0], ['d', 1], ['e', 1], ['q', 1], ['s', 1]]) {
    U[k] = (await su.query(`insert into auth.users (email, email_confirmed_at, created_at) values ($1, $2, now() - interval '2 days') returning id`,
      [k + '@x.test', confirmed ? new Date() : null])).rows[0].id;
  }
  await su.query(`insert into public.account_quotas (user_id, note, served, max_videos_per_month, max_requests_per_day)
                  values ($1, 'exempt: maintainer', true, 1000, 1000)`, [U.owner]);
  await su.query(`insert into public.account_quotas (user_id, served) values ($1, false)`, [U.e]);
  await su.query(`insert into public.account_quotas (user_id, max_requests_per_day) values ($1, 100)`, [U.q]);
  await su.query(`insert into public.share_admissions (account, owner, token) values ($1, $2, 'AAAAAAAAAAAAAAAAAAAAAA')`, [U.d, U.a]);
  for (const k of Object.keys(U)) await su.query(`insert into public.user_themes (user_id, id, title) values ($1, 'strength', 'Strength')`, [U[k]]);
  await su.query(`insert into public.worker_keys (kid, note) values ('key-hostinger-1', 'test')`);
  await su.query(`insert into storage.buckets (id, name, public) values ('sheets', 'sheets', false) on conflict do nothing`);
  const addReq = async (uid, url, extra = {}) => (await su.query(
    `insert into public.requests (user_id, url, note, slug, created_at) values ($1, $2, $3, $4, now()) returning id`,
    [uid, url, extra.note ?? null, extra.slug ?? null])).rows[0].id;

  const W = { role: 'reelbook_worker', kid: 'key-hostinger-1' };
  const as = async (c, claims, role, sql, params = []) => {
    await c.query('begin');
    try {
      await c.query(`set local role ${role}`);
      await c.query(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify(claims)]);
      const r = await c.query(sql, params);
      await c.query('commit');
      return r.rows;
    } catch (e) { await c.query('rollback'); throw e; }
  };
  const w = await conn('authenticator');
  // Codex 2412 (pass 3): a new sheet needs a card of its attempt. A bench sheet with no thumbnail key gets
  // img/<attempt>-thumb.jpg; a scenario that tests the card sets the key (null: none).
  const withThumb = (fn, args) => {
    if (fn !== 'worker_publish' || !Array.isArray(args[2]?.sheets)) return args;
    const d = { ...args[2], sheets: args[2].sheets.map(s => s && typeof s === 'object' && !('thumbnail' in s) ? { ...s, thumbnail: `img/${args[1]}-thumb.jpg` } : s) };
    return [args[0], args[1], d, ...args.slice(3)];
  };
  const worker = async (fn, args, claims = W) => {
    args = withThumb(fn, args);
    const ph = args.map((_, i) => '$' + (i + 1)).join(', ');
    return (await as(w, claims, 'reelbook_worker', `select public.${fn}(${ph}) as r`, args))[0].r;
  };
  const user = (k, sql, params) => as(w, { sub: U[k], role: 'authenticated' }, 'authenticated', sql, params);
  const reqRow = async id => (await su.query('select status, slug, reason, note, processed_at from public.requests where id = $1', [id])).rows[0];
  const uuid = () => crypto.randomUUID();
  const doc = (slug, extra = {}) => ({ sheets: [{ slug, theme: 'strength', group: 'Legs', title: 'T ' + slug, html: '<p>x</p>', ...extra }] });
  const cost = { usd: 0.5, calls: 3, seconds: 90, duration_s: 40, platform: 'tiktok', prompt: 'v1' };
  const make = async (lease = 300) => {   // claim + begin + publish; returns the claim
    const a = uuid(); const c = await worker('worker_claim', [a, lease, ['youtube.com']]);
    if (!c.request) return c;
    const slug = 'auto-' + a.slice(0, 8);
    const b = await worker('worker_publish_begin', [c.request.id, a, [slug], 1000]);
    const p = await worker('worker_publish', [c.request.id, a, doc(slug), cost]);
    return { ...c, b, p, a, slug };
  };

  // ---- 1. served ------------------------------------------------------------------------------------------------
  const served = async k => (await su.query('select public.served($1) as s', [U[k]])).rows[0].s;
  ok(!(await served('a')) && await served('owner'), 'no beta_settings row: nobody served but the override (owner)');
  await su.query(`insert into public.beta_settings (seats_total) values (50)`);
  const sv = {}; for (const k of Object.keys(U)) sv[k] = await served(k);
  ok(sv.owner && sv.a && sv.b && sv.d && sv.q && !sv.c && !sv.e,
    'with beta_settings: seat holders (a, b, q) + admitted (d) + owner override; not the unconfirmed (c) nor served=false (e)', sv);

  // ---- 2. keys and roles ------------------------------------------------------------------------------------------
  const err = async f => { try { await f(); return null; } catch (e) { return e.code + ' ' + e.message; } };
  ok(/^42501 worker: unknown or revoked key/.test(await err(() => worker('worker_claim', [uuid(), 60, []], { role: 'reelbook_worker', kid: 'nope-nope-1' }))), 'unknown kid: 42501');
  ok(/^42501 permission denied/.test(await err(() => user('a', 'select public.worker_claim($1, 60, $2)', [uuid(), []]))), 'authenticated cannot call worker_claim');
  ok(/^42501 permission denied/.test(await err(() => as(w, {}, 'anon', 'select public.worker_claim($1, 60, $2)', [uuid(), []]))), 'anon cannot call worker_claim');
  ok(/^42501 permission denied/.test(await err(() => as(w, W, 'reelbook_worker', 'select public.served($1)', [U.a]))), 'the worker cannot call served() directly');
  ok(/^42501 permission denied/.test(await err(() => as(w, W, 'reelbook_worker', 'select * from public.requests'))) ||
     (await as(w, W, 'reelbook_worker', 'select count(*)::int n from public.requests'))[0].n === 0, 'the worker reads no request row directly');
  ok(/^42501 permission denied/.test(await err(() => as(w, W, 'reelbook_worker', 'select * from public.processing_ledger'))) ||
     (await as(w, W, 'reelbook_worker', 'select count(*)::int n from public.processing_ledger'))[0].n === 0, 'the worker reads no ledger row directly');
  ok(/^42501 permission denied/.test(await err(() => user('a', 'select * from public.request_claims'))) ||
     (await user('a', 'select count(*)::int n from public.request_claims'))[0].n === 0, 'a user reads no claim');

  // ---- 3. claim / publish / settle and their replays ------------------------------------------------------------
  const r1 = await addReq(U.a, 'https://www.tiktok.com/@x/video/1');
  const a1 = uuid();
  const c1 = await worker('worker_claim', [a1, 300, []]);
  ok(c1.ok && c1.request?.id === r1 && c1.attempts === 1 && !c1.replay, 'claim: the queued link of a, lease and attempt', c1);
  const row1 = await reqRow(r1);
  const claimRow = (await su.query('select claimed_at from public.request_claims where request_id = $1', [r1])).rows[0];
  ok(row1.status === 'processing' && +row1.processed_at === +claimRow.claimed_at, 'request: processing, processed_at = claimed_at');
  const c1b = await worker('worker_claim', [a1, 300, []]);
  ok(c1b.ok && c1b.replay === true && c1b.request.id === r1, 'claim replayed with the same attempt: the same request, replay true');
  ok(Array.isArray(c1.account?.themes) && c1.account.used === 0 && c1.account.limit === 10, 'claim payload: the account\'s notebooks, used 0 of 10', c1.account);
  const nb = await worker('worker_claim', [uuid(), 300, []]);
  ok(nb.ok && nb.request === null, 'nothing else queued: request null');
  ok((await worker('worker_publish_begin', [r1, a1, ['Bad Slug'], 10])).error === 'bad_slugs', 'begin: a slug outside [a-z0-9-] refused');
  const b1 = await worker('worker_publish_begin', [r1, a1, ['squat-a'], 2000]);
  ok(b1.ok, 'begin: slug declared', b1);
  const put = (name, claims = W) => as(w, claims, 'reelbook_worker',
    `insert into storage.objects (bucket_id, name, metadata) values ('sheets', $1, '{"size": "1000"}') returning name`, [name]);
  ok((await put(`${U.a}/squat-a/img/${a1}-1.jpg`)).length === 1, 'storage: the worker writes <a>/squat-a/img/<attempt>-1.jpg (declared slug, live lease)');
  ok(/42501|row-level security/.test(await err(() => put(`${U.a}/other/img/${a1}-1.jpg`))), 'storage: an undeclared slug refused');
  ok(/42501|row-level security/.test(await err(() => put(`${U.b}/squat-a/img/${a1}-1.jpg`))), 'storage: another account\'s folder refused');
  ok(/42501|row-level security/.test(await err(() => put(`${U.a}/squat-a/meta.json`))), 'storage: outside img/ refused');
  ok(/42501|row-level security/.test(await err(() => put(`${U.a}/squat-a/img/${a1}-2.jpg`, { role: 'reelbook_worker', kid: 'nope-nope-1' }))), 'storage: unknown kid refused');
  ok((await as(w, W, 'reelbook_worker', `select name from storage.objects where bucket_id = 'sheets'`)).length === 1, 'storage: the worker sees the declared folder only');
  ok((await as(w, W, 'reelbook_worker', `delete from storage.objects where bucket_id = 'sheets' returning name`)).length === 0, 'storage: the worker deletes nothing');
  const p1 = await worker('worker_publish', [r1, a1, doc('squat-a'), cost]);
  ok(p1.ok && p1.outcome === 'published' && p1.counted === true && p1.used === 1, 'publish: the sheet written, counted, used 1', p1);
  const row1b = await reqRow(r1);
  ok(row1b.status === 'done' && row1b.slug === 'squat-a', 'request: done, slug squat-a');
  const p1b = await worker('worker_publish', [r1, a1, doc('squat-a'), cost]);
  ok(p1b.ok && p1b.replay === true && p1b.outcome === 'published' && p1b.counted === true, 'publish replayed: the stored answer, nothing written twice', p1b);
  ok((await su.query(`select count(*)::int n from public.processing_ledger where attempt = $1`, [a1])).rows[0].n === 1, 'ledger: one row for the attempt');
  ok(/42501|row-level security/.test(await err(() => put(`${U.a}/squat-a/img/${a1}-3.jpg`))), 'storage: refused once the lease ended');

  const r2 = await addReq(U.a, 'https://www.instagram.com/reel/EXAMPLE0002');
  const a2 = uuid(); await worker('worker_claim', [a2, 300, []]);
  const s2 = await worker('worker_settle', [r2, a2, 'error', 'private', 'Private account', null, { usd: 0.02 }]);
  ok(s2.ok && s2.outcome === 'failed' && s2.counted === false, 'settle error: failed, not counted', s2);
  const row2 = await reqRow(r2);
  ok(row2.status === 'error' && row2.reason === 'private' && row2.note === 'Private account', 'request: error, reason private, the note');
  const s2b = await worker('worker_settle', [r2, a2, 'error', 'other', 'again', null, {}]);
  ok(s2b.replay === true && s2b.outcome === 'failed' && (await reqRow(r2)).reason === 'private', 'settle replayed: the stored answer, the request untouched');

  const r3 = await addReq(U.a, 'https://www.tiktok.com/@x/video/3', { note: 'Redo: the knees', slug: 'squat-a' });
  const a3 = uuid(); await worker('worker_claim', [a3, 300, []]);
  await worker('worker_settle', [r3, a3, 'retry', 'fetch_blocked', 'blocked', 120, {}]);
  const row3 = await reqRow(r3);
  ok(row3.status === 'queued' && row3.reason === 'fetch_blocked' && row3.note === 'Redo: the knees\nblocked', 'settle retry: queued, reason kept, the « Redo: » line first', row3);
  ok((await worker('worker_claim', [uuid(), 300, []])).request === null, 'retry: not claimed again before p_retry_s');
  await su.query(`update public.request_claims set not_before = now() - interval '1 s' where request_id = $1`, [r3]);
  const a3b = uuid(); const c3 = await worker('worker_claim', [a3b, 300, []]);
  ok(c3.request?.id === r3 && c3.attempts === 2, 'after the wait: claimed again, attempts 2');
  ok(c3.redo === 'squat-a' && c3.page?.sheets?.[0]?.slug === 'squat-a', 'a « Redo »: the page as published comes with the claim', c3.page);
  ok(c3.page.sheets[0].user_id === undefined, 'the page rows carry no user_id');
  const r4 = await addReq(U.b, 'https://www.tiktok.com/@x/video/4');
  const a4 = uuid(); await worker('worker_claim', [a4, 300, []]);
  await worker('worker_settle', [r4, a4, 'too_long', null, 'Over 3 minutes', null, { usd: 0 }]);
  ok((await reqRow(r4)).reason === 'too_long' && (await reqRow(r4)).status === 'error', 'settle too_long: error, reason too_long');
  // finish r3 (a free first Redo of squat-a)
  await worker('worker_publish_begin', [r3, a3b, ['squat-a'], 0]);
  const p3 = await worker('worker_publish', [r3, a3b, doc('squat-a', { title: 'Squat fixed' }), cost]);
  ok(p3.ok && p3.counted === false, 'first Redo of squat-a: published over it, not counted', p3);
  ok((await su.query(`select title from public.sheets where user_id = $1 and slug = 'squat-a'`, [U.a])).rows[0].title === 'Squat fixed', 'the Redo wrote over its own page');

  // ---- 4. the slug guard --------------------------------------------------------------------------------------
  const r5 = await addReq(U.a, 'https://www.tiktok.com/@x/video/5');
  const a5 = uuid(); await worker('worker_claim', [a5, 300, []]);
  const b5 = await worker('worker_publish_begin', [r5, a5, ['squat-a'], 0]);
  ok(b5.error === 'slug_taken' && b5.slugs[0] === 'squat-a', 'begin: a slug the account has → slug_taken', b5);
  await worker('worker_publish_begin', [r5, a5, ['lunge-a'], 0]);
  await su.query(`insert into public.sheets (user_id, slug, theme, "group", title, html) values ($1, 'lunge-a', 'strength', 'Legs', 'Mac', '<p>mac</p>')`, [U.a]);
  const p5 = await worker('worker_publish', [r5, a5, doc('lunge-a'), cost]);
  ok(p5.error === 'slug_taken', 'publish: the Mac took the slug meanwhile → slug_taken, nothing overwritten', p5);
  ok((await su.query(`select title from public.sheets where user_id = $1 and slug = 'lunge-a'`, [U.a])).rows[0].title === 'Mac', 'the Mac\'s sheet is intact');
  ok(/42501|row-level security/.test(await err(() => put(`${U.a}/lunge-a/img/${a5}-1.jpg`))), 'storage: the taken slug\'s folder is refused to the worker');
  await worker('worker_publish_begin', [r5, a5, ['lunge-a-2'], 0]);
  ok((await worker('worker_publish', [r5, a5, doc('lunge-a-2'), cost])).ok, 'the same attempt publishes under another slug');

  // ---- 5. the Mac on the same row --------------------------------------------------------------------------------
  const mac = (k, id) => user(k, `update public.requests set status = 'processing', processed_at = now() where id = $1 and status = 'queued' returning id`, [id]);
  const r6 = await addReq(U.b, 'https://www.tiktok.com/@x/video/6');
  const a6 = uuid(); await worker('worker_claim', [a6, 300, []]);
  ok((await mac('b', r6)).length === 0, 'Mac claim (rb.py claim: status=eq.queued) on a row the worker holds: 0 rows, the Mac skips it');
  const r7 = await addReq(U.b, 'https://www.tiktok.com/@x/video/7');
  ok((await mac('b', r7)).length === 1, 'the Mac claims r7 first');
  ok((await worker('worker_claim', [uuid(), 300, []])).request === null, 'the worker does not take the row the Mac holds');
  // requeue-stuck of the Mac on the worker's row, then the worker publishes
  await user('b', `update public.requests set status = 'queued', processed_at = null where id = $1 and status = 'processing'`, [r6]);
  await worker('worker_publish_begin', [r6, a6, ['x-six'], 0]).then(v => ok(v.error === 'lease_lost', 'begin after the Mac requeued the row: lease_lost', v));
  const p6 = await worker('worker_publish', [r6, a6, doc('x-six'), cost]);
  ok(p6.error === 'lease_lost', 'publish after the Mac requeued the row: lease_lost, nothing written', p6);
  const l6 = (await su.query('select outcome, usd from public.processing_ledger where attempt = $1', [a6])).rows[0];
  ok(l6?.outcome === 'lost' && Number(l6.usd) === 0.5, 'ledger: the attempt is « lost » with its cost', l6);
  ok((await worker('worker_publish', [r6, a6, doc('x-six'), cost])).replay === true, 'publish replayed after lease_lost: the stored answer');

  // ---- 6. sweep: an ended lease ---------------------------------------------------------------------------------
  const a8 = uuid(); const c8 = await worker('worker_claim', [a8, 30, []]);
  const r8 = c8.request.id;   // r6, queued again by the Mac
  await su.query(`update public.request_claims set lease_until = now() - interval '1 s' where request_id = $1`, [r8]);
  const r9 = await addReq(U.d, 'https://www.tiktok.com/@x/video/9');
  const a9 = uuid(); const c9 = await worker('worker_claim', [a9, 30, []]);
  ok((await reqRow(r8)).status === 'queued' || c9.request.id === r8, 'sweep: a lease that ended, request untouched → back to the queue');
  ok((await su.query('select outcome from public.processing_ledger where attempt = $1', [a8])).rows[0]?.outcome === 'expired', 'sweep: the attempt is « expired » in the ledger');
  const lateP = await worker('worker_publish', [r8, a8, doc('late'), { usd: 0.4, calls: 2 }]);
  ok(lateP.error === 'lease_lost' && lateP.replay === true, 'a late publish of the expired attempt: lease_lost', lateP);
  ok(Number((await su.query('select usd from public.processing_ledger where attempt = $1', [a8])).rows[0].usd) === 0.4, 'its late cost is written to the expired row');
  const claimed9 = c9.request.id;
  await su.query(`update public.request_claims set lease_until = now() - interval '1 s' where request_id = $1`, [claimed9]);
  await su.query(`update public.requests set processed_at = now() + interval '1 minute' where id = $1`, [claimed9]);   // someone else wrote it
  await worker('worker_claim', [uuid(), 30, ['tiktok.com']]);
  ok((await reqRow(claimed9)).status === 'processing', 'sweep: a request changed meanwhile (processed_at ≠ claimed_at) is left alone');
  await su.query(`update public.requests set status = 'done' where status in ('queued', 'processing')`);
  await su.query(`update public.request_claims set lease_until = null`);

  // ---- 7. two workers at once -------------------------------------------------------------------------------------
  const rx = await addReq(U.b, 'https://www.tiktok.com/@x/video/x');
  const ry = await addReq(U.d, 'https://www.tiktok.com/@x/video/y');
  const w2 = await conn('authenticator');
  const begin = async (c) => { await c.query('begin'); await c.query('set local role reelbook_worker'); await c.query(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify(W)]); };
  await begin(w); await begin(w2);
  const first = (await w.query('select public.worker_claim($1, 300, $2) r', [uuid(), []])).rows[0].r;   // holds the claim lock
  let secondDone = false;
  const second = w2.query('select public.worker_claim($1, 300, $2) r', [uuid(), []]).then(v => { secondDone = true; return v.rows[0].r; });
  await new Promise(r => setTimeout(r, 300));
  ok(!secondDone, 'two workers: the second claim waits for the first one\'s commit');
  await w.query('commit');
  const sec = await second; await w2.query('commit');
  ok(first.request && sec.request && first.request.id !== sec.request.id && [rx, ry].includes(first.request.id) && [rx, ry].includes(sec.request.id),
    'two workers: two different links, never the same', [first.request?.id, sec.request?.id]);
  // skip locked: a row locked by another writer (the Mac's PATCH in flight) is passed over
  await su.query(`update public.requests set status = 'done' where status in ('queued', 'processing')`);
  await su.query(`update public.request_claims set lease_until = null`);
  const rl = await addReq(U.b, 'https://www.tiktok.com/@x/video/locked');
  const rf = await addReq(U.d, 'https://www.tiktok.com/@x/video/free');
  const macTx = await conn();
  await macTx.query('begin'); await macTx.query('select 1 from public.requests where id = $1 for update', [rl]);
  const cs = await worker('worker_claim', [uuid(), 300, []]);
  ok(cs.request?.id === rf, 'skip locked: the row another writer holds is passed over, the next one taken', cs.request?.id);
  await macTx.query('rollback'); await macTx.end();
  await su.query(`update public.requests set status = 'done' where status in ('queued', 'processing')`);
  await su.query(`update public.request_claims set lease_until = null`);

  // ---- 8. round robin --------------------------------------------------------------------------------------------
  const rb1 = await addReq(U.b, 'https://www.tiktok.com/@x/video/rb1');
  const rb2 = await addReq(U.b, 'https://www.tiktok.com/@x/video/rb2');
  const rd1 = await addReq(U.s, 'https://www.tiktok.com/@x/video/rd1');
  const order = [];
  for (let i = 0; i < 3; i++) {   // each lease ended before the next claim: one live lease per account
    const c = await worker('worker_claim', [uuid(), 300, []]); order.push(c.request?.id);
    if (c.request) await su.query(`update public.request_claims set lease_until = null where request_id = $1`, [c.request.id]);
  }
  ok(order[0] === rd1 && order[1] === rb1 && order[2] === rb2, 'round robin: the account never served first (s), then b\'s links oldest first', order);
  await su.query(`update public.requests set status = 'done' where status in ('queued', 'processing')`);
  await su.query(`update public.request_claims set lease_until = null`);
  const yt = await addReq(U.b, 'https://youtu.be/abc');
  const yt2 = await addReq(U.b, 'https://m.youtube.com/watch?v=abc');
  ok((await worker('worker_claim', [uuid(), 300, ['youtube.com', 'youtu.be']])).request === null, 'p_skip_hosts: youtu.be and m.youtube.com skipped');
  await su.query(`update public.requests set status = 'done' where id in ($1, $2)`, [yt, yt2]);

  // ---- 9. quota 10 a month, Redo free then paid -----------------------------------------------------------------
  await su.query(`update public.worker_settings set account_day_cap_usd = 100`);   // the day cap is scenario 10
  for (let i = 0; i < 11; i++) await addReq(U.q, 'https://www.tiktok.com/@q/video/' + i);
  let made = 0, last;
  for (let i = 0; i < 12; i++) { last = await make(); if (last.request) made++; else break; }
  ok(made === 10 && last.request === null, 'quota: 10 videos made for q, the 11th link waits', { made });
  const mp = (await user('q', 'select public.my_processing() r'))[0].r;
  ok(mp.served === true && mp.used === 10 && mp.limit === 10 && /^\d{4}-\d{2}-01T00:00:00Z$/.test(mp.resets_at), 'my_processing: served, 10 of 10, resets on the 1st (UTC)', mp);
  const qslug = (await su.query(`select slug from public.sheets where user_id = $1 order by slug limit 1`, [U.q])).rows[0].slug;
  const redo1 = await addReq(U.q, 'https://www.tiktok.com/@q/video/0', { note: 'Redo: fix 1', slug: qslug });
  const cr1 = await worker('worker_claim', [uuid(), 300, []]);
  ok(cr1.request?.id === redo1, 'at 10 of 10, a first Redo is still claimed (it is free)', cr1.request?.id);
  await worker('worker_publish_begin', [redo1, cr1.attempt, [qslug], 0]);
  const pr1 = await worker('worker_publish', [redo1, cr1.attempt, doc(qslug), cost]);
  ok(pr1.ok && pr1.counted === false && pr1.used === 10, 'first Redo: published, not counted (10 of 10)', pr1);
  const redo2 = await addReq(U.q, 'https://www.tiktok.com/@q/video/0', { note: 'Redo: fix 2', slug: qslug });
  ok((await worker('worker_claim', [uuid(), 300, []])).request === null, 'second Redo at 10 of 10: waits (it would count)');
  await su.query(`update public.account_quotas set max_videos_per_month = 12 where user_id = $1`, [U.q]);
  const cr2 = await worker('worker_claim', [uuid(), 300, []]);
  const rid2 = cr2.request?.id === redo2 ? redo2 : cr2.request?.id;
  if (cr2.request?.id !== redo2) {   // the 11th link came first (older): make it, then the Redo
    await worker('worker_publish_begin', [rid2, cr2.attempt, ['q-eleven'], 0]);
    await worker('worker_publish', [rid2, cr2.attempt, doc('q-eleven'), cost]);
  }
  const cr3 = cr2.request?.id === redo2 ? cr2 : await worker('worker_claim', [uuid(), 300, []]);
  ok(cr3.request?.id === redo2, 'with the limit raised, the second Redo is claimed', cr3.request?.id);
  await worker('worker_publish_begin', [redo2, cr3.attempt, [qslug], 0]);
  const pr2 = await worker('worker_publish', [redo2, cr3.attempt, doc(qslug), cost]);
  ok(pr2.ok && pr2.counted === true, 'second Redo of the same page: counted as a video', pr2);

  // ---- 10. spend caps -------------------------------------------------------------------------------------------
  await su.query(`update public.requests set status = 'done' where status in ('queued', 'processing')`);
  await su.query(`update public.request_claims set lease_until = null`);
  await su.query(`update public.worker_settings set account_day_cap_usd = 3`);
  await addReq(U.b, 'https://www.tiktok.com/@x/video/day');
  await su.query(`insert into public.processing_ledger (attempt, user_id, outcome, usd) values ($1, $2, 'failed', 3)`, [uuid(), U.b]);
  ok((await worker('worker_claim', [uuid(), 300, []])).request === null, 'account day cap: b spent 3 $ today, its link waits');
  await su.query(`update public.worker_settings set account_day_cap_usd = 10`);
  const spent = Number((await su.query(`select sum(usd) s from public.processing_ledger`)).rows[0].s);
  await su.query(`update public.worker_settings set month_cap_usd = $1`, [spent]);
  const mc = await worker('worker_claim', [uuid(), 300, []]);
  ok(mc.request === null && mc.stop === 'month_cap' && Number(mc.cap_usd) === spent, 'month cap reached: nothing claimed, stop month_cap', mc);
  await su.query(`update public.worker_settings set month_cap_usd = 780`);
  ok((await worker('worker_claim', [uuid(), 300, []])).request !== null, 'cap raised back to 780 $: claimed again');
  await su.query(`delete from public.worker_settings`);
  ok((await worker('worker_claim', [uuid(), 300, []])).stop === 'no_settings', 'no worker_settings row: the server makes nothing');
  await su.query(`insert into public.worker_settings (id) values (true)`);
  await su.query(`update public.requests set status = 'done' where status in ('queued', 'processing')`);
  await su.query(`update public.request_claims set lease_until = null`);

  // ---- 11. accounts not served -------------------------------------------------------------------------------------
  await addReq(U.c, 'https://www.tiktok.com/@c/video/1');
  await addReq(U.e, 'https://www.tiktok.com/@e/video/1');
  ok((await worker('worker_claim', [uuid(), 300, []])).request === null, 'unconfirmed (c) and served=false (e): never claimed');
  ok((await user('e', 'select public.my_processing() r'))[0].r.served === false, 'my_processing: served false for e');
  await su.query(`delete from public.beta_settings`);
  await addReq(U.a, 'https://www.tiktok.com/@a/video/nob');
  const ow = await addReq(U.owner, 'https://www.tiktok.com/@o/video/1');
  const co = await worker('worker_claim', [uuid(), 300, []]);
  ok(co.request?.id === ow, 'no beta_settings row: only the owner (override) is claimed', co.request?.id);
  ok((await worker('worker_claim', [uuid(), 300, []])).request === null, 'no beta_settings row: a\'s link waits');

  // ---- 12. revoked key ----------------------------------------------------------------------------------------------
  await su.query(`update public.worker_keys set revoked_at = now()`);
  ok(/^42501 worker: unknown or revoked key/.test(await err(() => worker('worker_claim', [uuid(), 60, []]))), 'revoked key: worker_claim 42501');
  ok(/^42501/.test(await err(() => worker('worker_settle', [ow, co.attempt, 'release', null, null, 0, {}]))), 'revoked key: worker_settle 42501');
  ok(/42501|row-level security/.test(await err(() => put(`${U.owner}/anything/img/1.jpg`))), 'revoked key: storage refused');
  await su.query(`update public.worker_keys set revoked_at = null`);
  const rel = await worker('worker_settle', [ow, co.attempt, 'release', null, null, 0, {}]);
  ok(rel.outcome === 'released' && (await reqRow(ow)).status === 'queued', 'release: back to the queue');
  ok((await su.query('select attempts from public.request_claims where request_id = $1', [ow])).rows[0].attempts === 0, 'release: not counted as a claim');

  // ---- 13. feedback ---------------------------------------------------------------------------------------------
  const fid = (await user('a', `select public.send_feedback('The timer is too small', 'data:image/png;base64,iVBORw0KGgo=', '{"page":"sheet"}') r`))[0].r;
  ok(/^[0-9a-f-]{36}$/.test(fid), 'send_feedback: a row, its id');
  await user('a', `select public.send_feedback('two')`); await user('a', `select public.send_feedback('three')`);
  ok(/feedback: too many/.test(await err(() => user('a', `select public.send_feedback('four')`))), 'send_feedback: the 4th within the hour refused');
  ok(/feedback: screenshot/.test(await err(() => user('b', `select public.send_feedback('x', 'javascript:alert(1)')`))), 'send_feedback: a screenshot that is no image data refused');
  ok(/permission denied/.test(await err(() => as(w, {}, 'anon', `select public.send_feedback('x')`))), 'send_feedback: anon refused');
  ok((await user('a', 'select count(*)::int n from public.feedback').catch(() => [{ n: 0 }]))[0].n === 0, 'feedback: a user reads no row');

  // ---- 16. Codex pass 1 (PR #158): one live lease per account, and the points it found -----------------------------
  // Each scenario runs on its own account (served by its override); each check fails on the schema of 9a69d63.
  const t = async (name, f) => { try { await f(); } catch (e) { fails++; console.log('FAIL (exception) ' + name + ': ' + (e.code || '') + ' ' + e.message); } };
  const clean = async () => {
    await su.query(`update public.requests set status = 'done' where status in ('queued', 'processing')`);
    await su.query(`update public.request_claims set lease_until = null`);
  };
  await su.query(`update public.worker_settings set account_day_cap_usd = 100, month_cap_usd = 780, max_attempts = 4`);
  const fresh = async (k, extra = {}) => {
    U[k] = (await su.query(`insert into auth.users (email, email_confirmed_at, created_at) values ($1, now(), now() - interval '2 days') returning id`, [k + '@x.test'])).rows[0].id;
    await su.query(`insert into public.account_quotas (user_id, served, max_requests_per_day, max_videos_per_month, max_storage_mb)
                    values ($1, true, 1000, $2, $3)`, [U[k], extra.videos ?? 100, extra.mb ?? 200]);
    await su.query(`insert into public.user_themes (user_id, id, title) values ($1, 'strength', 'Strength')`, [U[k]]);
    return U[k];
  };
  const claimOne = async (lease = 300) => { const a = uuid(); const c = await worker('worker_claim', [a, lease, []]); return { ...c, a }; };
  const putAs = (name, size = 1000) => as(w, W, 'reelbook_worker',
    `insert into storage.objects (bucket_id, name, metadata) values ('sheets', $1, jsonb_build_object('size', $2::text)) returning name`, [name, size]);
  const updAs = name => as(w, W, 'reelbook_worker', `update storage.objects set metadata = '{"size": "7"}' where bucket_id = 'sheets' and name = $1 returning name`, [name]);
  const readAs = name => as(w, W, 'reelbook_worker', `select name from storage.objects where bucket_id = 'sheets' and name = $1`, [name]);
  const sesDoc = (sheet, ses) => ({ ...doc(sheet), session: { slug: ses, theme: 'strength', title: 'S ' + ses, items: [{ slug: sheet, dose: '3 x 10' }] } });
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const begin2 = async c => { await c.query('begin'); await c.query('set local role reelbook_worker'); await c.query(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify(W)]); };
  const raw = (c, fn, args) => (args = withThumb(fn, args), c.query(`select public.${fn}(${args.map((_, i) => '$' + (i + 1)).join(', ')}) r`, args)).then(v => v.rows[0].r);

  // A. at most one live lease per account
  await t('A 2059', async () => {
    await clean(); const uid = await fresh('fa');
    const r1 = await addReq(uid, 'https://www.tiktok.com/@fa/video/1'); const r2 = await addReq(uid, 'https://www.tiktok.com/@fa/video/2');
    const c1 = await claimOne(); const c2 = await claimOne();
    ok(c1.request?.id === r1 && c2.request === null, 'A (2059): while fa\'s first link is made, its second waits (no two leases of one account)', [c1.request?.id, c2.request?.id]);
    if (c2.request) await worker('worker_settle', [c2.request.id, c2.a, 'release', null, null, 0, {}]);
    await worker('worker_publish_begin', [r1, c1.a, ['same-slug'], 0]);
    await putAs(`${uid}/same-slug/img/${c1.a}-1.jpg`);
    ok((await worker('worker_publish', [r1, c1.a, doc('same-slug'), cost])).ok, 'A (2059): the first link published same-slug');
    const c3 = await claimOne();
    ok(c3.request?.id === r2 && (await worker('worker_publish_begin', [r2, c3.a, ['same-slug'], 0])).error === 'slug_taken',
      'A (2059): the second link, claimed after, cannot declare same-slug (slug_taken): never two links in one folder');
    if (c3.request) await worker('worker_settle', [c3.request.id, c3.a, 'release', null, null, 0, {}]);
  });
  await t('A 2050', async () => {
    await clean(); const uid = await fresh('fb', { mb: 1 });
    const r1 = await addReq(uid, 'https://www.tiktok.com/@fb/video/1'); const r2 = await addReq(uid, 'https://www.tiktok.com/@fb/video/2');
    const c1 = await claimOne();
    ok((await worker('worker_publish_begin', [r1, c1.a, ['fb-one'], 600000])).ok, 'A (2050): fb declares 600 kB of its 1 MB');
    const cx = await claimOne();
    ok(cx.request === null, 'A (2050): fb\'s second link is not claimed meanwhile: no second room check on the same free bytes', cx.request?.id);
    if (cx.request) await worker('worker_settle', [cx.request.id, cx.a, 'release', null, null, 0, {}]);
    await putAs(`${uid}/fb-one/img/${c1.a}-1.jpg`, 600000);
    await worker('worker_publish', [r1, c1.a, doc('fb-one'), cost]);
    const c2 = await claimOne();
    const b2 = await worker('worker_publish_begin', [r2, c2.a, ['fb-two'], 600000]);
    ok(c2.request?.id === r2 && b2.error === 'quota', 'A (2050): claimed after, the second link sees the photos of the first: quota', b2);
    if (c2.request) await worker('worker_settle', [c2.request.id, c2.a, 'release', null, null, 0, {}]);
  });
  await t('A 1922', async () => {
    await clean(); const uid = await fresh('fc', { videos: 1 });
    await addReq(uid, 'https://www.tiktok.com/@fc/video/1');
    const m = await make(); ok(m.p?.ok && m.p.used === 1, 'A (1922): fc made its one video of the month', m.p);
    const d1 = await addReq(uid, 'https://www.tiktok.com/@fc/video/1', { note: 'Redo: one', slug: m.slug });
    const d2 = await addReq(uid, 'https://www.tiktok.com/@fc/video/1', { note: 'Redo: two', slug: m.slug });
    const c1 = await claimOne(); const c2 = await claimOne();
    ok(c1.request?.id === d1 && c2.request === null, 'A (1922): two Redo of one page at 1 of 1: only the first is claimed', [c1.request?.id, c2.request?.id]);
    await worker('worker_publish_begin', [d1, c1.a, [m.slug], 0]);
    const p1 = await worker('worker_publish', [d1, c1.a, doc(m.slug), cost]);
    const c3 = await claimOne();
    ok(p1.counted === false && c3.request === null && (await reqRow(d2)).status === 'queued',
      'A (1922): the first is free; the second Redo would count and waits (the account stays at 1 of 1)', [p1, c3.request?.id]);
  });

  // B1. a new sheet or session never written over (2175)
  await t('B1 2175', async () => {
    await clean(); const uid = await fresh('g1');
    const r = await addReq(uid, 'https://www.tiktok.com/@g1/video/1'); const c = await claimOne();
    await worker('worker_publish_begin', [r, c.a, ['g1-sheet'], 0]);
    const phone = await conn(); await phone.query('begin');
    await phone.query(`insert into public.sessions (user_id, slug, theme, title, items) values ($1, 'leg-day', 'strength', 'Mine', '[]')`, [uid]);
    await begin2(w2);
    const pub = raw(w2, 'worker_publish', [r, c.a, sesDoc('g1-sheet', 'leg-day'), cost]).catch(e => ({ exception: e.message }));
    await wait(300); await phone.query('commit'); await phone.end();
    const p = await pub; await w2.query(p.exception ? 'rollback' : 'commit');
    const ses = (await su.query(`select title, origin from public.sessions where user_id = $1 and slug = 'leg-day'`, [uid])).rows[0];
    const sheet = (await su.query(`select count(*)::int n from public.sheets where user_id = $1 and slug = 'g1-sheet'`, [uid])).rows[0].n;
    ok(p.error === 'slug_taken' && ses.title === 'Mine' && ses.origin === 'user' && sheet === 0 && (await reqRow(r)).status === 'processing',
      'B1 (2175): the phone makes session leg-day during the publish → slug_taken, its session intact, nothing of the publish kept', { p, ses, sheet });
    await worker('worker_settle', [r, c.a, 'release', null, null, 0, {}]);
  });

  // B2 and B3. a « Redo »: its folders readable from the claim, writable after an accepted begin, only under new names
  await t('B2 B3 2347 1974', async () => {
    await clean(); const uid = await fresh('g2');
    const r0 = await addReq(uid, 'https://www.tiktok.com/@g2/video/1'); const c0 = await claimOne();
    await worker('worker_publish_begin', [r0, c0.a, ['g2-page'], 0]);
    await putAs(`${uid}/g2-page/img/${c0.a}-1.jpg`);
    await worker('worker_publish', [r0, c0.a, doc('g2-page'), cost]);
    const rr = await addReq(uid, 'https://www.tiktok.com/@g2/video/1', { note: 'Redo: the knees', slug: 'g2-page' });
    const c = await claimOne(); const tag = c.a;
    ok((await readAs(`${uid}/g2-page/img/${c0.a}-1.jpg`)).length === 1, 'B3 (1974): from the claim, the worker reads the Redo page\'s photos');
    ok(/42501|row-level security/.test(await err(() => putAs(`${uid}/g2-page/img/${tag}-1.jpg`))), 'B3 (1974): before worker_publish_begin, no write in the Redo page\'s folder');
    await su.query(`insert into public.beta_settings (seats_total, uploads_open) values (50, false)`);
    const bl = await worker('worker_publish_begin', [rr, c.a, ['g2-page'], 0]);
    ok(bl.error === 'photo_lock' && /42501|row-level security/.test(await err(() => putAs(`${uid}/g2-page/img/${tag}-2.jpg`))),
      'B3 (1974): begin refused by the photo lock → still no write', bl);
    await su.query(`delete from public.beta_settings`);
    ok((await worker('worker_publish_begin', [rr, c.a, ['g2-page'], 0])).ok, 'B2: begin accepted for the Redo page');
    ok((await updAs(`${uid}/g2-page/img/${c0.a}-1.jpg`)).length === 0, 'B2 (2347): a photo the page shows is never written over (update refused)');
    ok(/42501|row-level security/.test(await err(() => putAs(`${uid}/g2-page/img/2.jpg`))), 'B2 (2347): a name without the attempt\'s mark refused in a published folder');
    ok((await putAs(`${uid}/g2-page/img/${tag}-1.jpg`)).length === 1, 'B2 (2347): a new name « <attempt>-1.jpg » written beside the old photos');
    ok((await updAs(`${uid}/g2-page/img/${tag}-1.jpg`)).length === 1, 'B2: the attempt may write its own new name again');
    const p = await worker('worker_publish', [rr, c.a, doc('g2-page', { html: `<img src="img/${tag}-1.jpg">` }), cost]);
    const html = (await su.query(`select html from public.sheets where user_id = $1 and slug = 'g2-page'`, [uid])).rows[0].html;
    ok(p.ok && p.counted === false && html.includes(tag), 'B2 (2347): worker_publish switches the page to the new names, in one piece', p);
  });

  // B4. publish and settle lock the request and check it under that lock (1990)
  await t('B4 1990', async () => {
    await clean(); const uid = await fresh('g4');
    for (const fn of ['worker_publish', 'worker_settle']) {
      await clean();
      const r = await addReq(uid, 'https://www.tiktok.com/@g4/video/' + fn); const c = await claimOne();
      await worker('worker_publish_begin', [r, c.a, ['g4-' + fn.slice(7)], 0]);
      const mac = await conn(); await mac.query('begin');
      await mac.query(`update public.requests set status = 'queued', processed_at = null where id = $1`, [r]);
      await begin2(w2);
      const args = fn === 'worker_publish' ? [r, c.a, doc('g4-' + fn.slice(7)), cost] : [r, c.a, 'error', 'other', 'x', null, {}];
      const pr = raw(w2, fn, args).catch(e => ({ exception: e.message }));
      await wait(300); await mac.query('commit'); await mac.end();
      const v = await pr; await w2.query(v.exception ? 'rollback' : 'commit');
      ok(v.error === 'lease_lost' && (await reqRow(r)).status === 'queued',
        `B4 (1990): the computer requeues the link while ${fn} runs → it waits for the row, then lease_lost; the link stays queued`, v);
    }
  });

  // B5. an ended lease never comes back (1989, 1945)
  await t('B5 1989 1945', async () => {
    await clean(); const uid = await fresh('g5');
    const r = await addReq(uid, 'https://www.tiktok.com/@g5/video/1'); const c = await claimOne();
    await worker('worker_publish_begin', [r, c.a, ['g5-a'], 0]);
    await su.query(`update public.request_claims set lease_until = now() - interval '1 s' where request_id = $1`, [r]);
    const hb = await worker('worker_heartbeat', [r, c.a, 300]);
    const lu = (await su.query(`select lease_until < now() past from public.request_claims where request_id = $1`, [r])).rows[0].past;
    ok(hb.error === 'lease_lost' && lu, 'B5 (1989): a heartbeat after the lease ended: lease_lost, the lease not extended', hb);
    const rp = await worker('worker_claim', [c.a, 300, []]);
    ok(rp.ok === false && rp.error === 'lease_lost' && !rp.request, 'B5 (1945): the claim replayed after the lease ended: lease_lost, no data', rp);
    const p = await worker('worker_publish', [r, c.a, doc('g5-a'), cost]);
    const l = (await su.query(`select outcome, usd from public.processing_ledger where attempt = $1`, [c.a])).rows[0];
    const n = (await su.query(`select count(*)::int n from public.sheets where user_id = $1`, [uid])).rows[0].n;
    ok(p.error === 'lease_lost' && n === 0 && (await reqRow(r)).status === 'queued' && l?.outcome === 'expired' && Number(l.usd) === 0.5,
      'B5 (1989): publish after the lease ended, before any sweep: lease_lost, nothing written, the link back in the queue, the cost kept', { p, n, l });
  });

  // B6. a spent round shows an error; « Try again » opens a new round, twice at most (1964)
  await t('B6 1964', async () => {
    await clean(); const uid = await fresh('g6');
    await su.query(`update public.worker_settings set max_attempts = 2`);
    const r = await addReq(uid, 'https://www.tiktok.com/@g6/video/1');
    const c1 = await claimOne(); await worker('worker_settle', [r, c1.a, 'retry', 'fetch_blocked', 'blocked', 0, {}]);
    const c2 = await claimOne(); const s2 = await worker('worker_settle', [r, c2.a, 'retry', 'fetch_blocked', 'blocked', 0, {}]);
    const row = await reqRow(r);
    ok(c2.request?.id === r && row.status === 'error' && row.reason === 'other' && /tried several times/.test(row.note) && s2.outcome === 'failed',
      'B6 (1964): the second claim of a round of 2 ends in retry → the link shows an error (other, a clear note), not a silent queue', { row, s2 });
    const tryAgain = () => su.query(`update public.requests set status = 'queued', note = null, processed_at = null where id = $1`, [r]);
    let rounds = 0;
    for (let i = 0; i < 3; i++) {
      await tryAgain(); const c = await claimOne();
      if (c.request?.id !== r) break;
      rounds++; await worker('worker_settle', [r, c.a, 'error', 'fetch_blocked', 'blocked', null, {}]);
    }
    const end = await reqRow(r);
    const mr = (await su.query(`select manual_retries from public.request_claims where request_id = $1`, [r])).rows[0]?.manual_retries;
    ok(rounds === 2 && mr === 2 && end.status === 'error' && /will not try again/.test(end.note),
      'B6 (1964): « Try again » twice gives a new round each time; the third shows the error again (counted on the server)', { rounds, mr, end });
    await su.query(`update public.worker_settings set max_attempts = 1`);
    const r2 = await addReq(uid, 'https://www.tiktok.com/@g6/video/2'); const c3 = await claimOne();
    await su.query(`update public.request_claims set lease_until = now() - interval '1 s' where request_id = $1`, [r2]);
    await claimOne();
    const row2 = await reqRow(r2);
    ok(c3.request?.id === r2 && row2.status === 'error' && row2.reason === 'other', 'B6 (1964): a lease that ends a spent round: the error too, not the queue', row2);
    await su.query(`update public.worker_settings set max_attempts = 4`);
  });

  // B7. the older slugs of a page being redone (2035)
  await t('B7 2035', async () => {
    await clean(); const uid = await fresh('g7');
    // the session and its sheets come from one video (pass 3, 1903: only those are the Redo's to rewrite)
    const src = JSON.stringify({ url: 'https://www.tiktok.com/@g7/video/1' });
    for (const s of ['old_squat', 'Ex.Two']) await su.query(`insert into public.sheets (user_id, slug, theme, "group", title, html, source) values ($1, $2, 'strength', 'Legs', $2, '<p>old</p>', $3)`, [uid, s, src]);
    await su.query(`insert into public.sessions (user_id, slug, theme, title, items, origin, source, format, why, key_points) values ($1, 'leg-day', 'strength', 'Leg day', '[{"slug": "old_squat"}, {"slug": "Ex.Two"}]', 'video', $2, '3 rounds', 'Legs first', '["Knees out"]')`,
      [uid, JSON.stringify({ url: 'https://www.tiktok.com/@g7/video/1', author: '@g7', platform: 'tiktok' })]);
    const r = await addReq(uid, 'https://www.tiktok.com/@g7/video/1', { note: 'Redo: fix', slug: 'session/leg-day' });
    const c = await claimOne(); const tag = c.a;
    const b = await worker('worker_publish_begin', [r, c.a, ['old_squat', 'Ex.Two', 'new-squat'], 0]);
    ok(c.request?.id === r && b.ok, 'B7 (2035): begin accepts old_squat and Ex.Two, slugs of the session being redone', b);
    ok((await putAs(`${uid}/Ex.Two/img/${tag}-1.jpg`)).length === 1, 'B7 (2035): storage takes Ex.Two/img/<new name>');
    const d = { sheets: ['old_squat', 'Ex.Two', 'new-squat'].map(s => doc(s).sheets[0]),
                session: { slug: 'leg-day', theme: 'strength', title: 'Leg day 2', items: [{ slug: 'old_squat' }, { slug: 'Ex.Two' }, { slug: 'new-squat' }] } };
    const p = await worker('worker_publish', [r, c.a, d, cost]);
    ok(p.ok && p.slug === 'leg-day' && p.counted === false, 'B7 (2035): published under the old slugs (the notes keep their sheets), a free first Redo', p);
    const ld = (await su.query(`select title, format, why, key_points, source, origin from public.sessions where user_id = $1 and slug = 'leg-day'`, [uid])).rows[0];
    ok(ld.title === 'Leg day 2' && ld.format === '3 rounds' && ld.why === 'Legs first' && JSON.stringify(ld.key_points) === '["Knees out"]'
       && JSON.stringify(Object.entries(ld.source).sort()) === JSON.stringify(Object.entries({ url: 'https://www.tiktok.com/@g7/video/1', author: '@g7', platform: 'tiktok' }).sort()) && ld.origin === 'video',
      'S1c-fix (Codex 2717 on #163): a session\'s Redo with its sheets keeps what the document leaves out (source, format, why, key_points)', ld);
    const r2 = await addReq(uid, 'https://www.tiktok.com/@g7/video/2'); const c2 = await claimOne();
    const bad = [];
    for (const s of ['Bad_Slug', '../x', 'a/b', '/abs', 'old..x', 'old_squat']) bad.push((await worker('worker_publish_begin', [r2, c2.a, [s], 0])).error);
    ok(bad.every(e => e === 'bad_slugs'), 'B7 (2035): outside a Redo, the strict rule; never « .. », « / » nor an absolute path', bad);
    await worker('worker_settle', [r2, c2.a, 'release', null, null, 0, {}]);
  });

  // B8. a restart finds its own files; an orphan folder is traced (2041)
  await t('B8 2041', async () => {
    await clean(); const uid = await fresh('g8');
    const r = await addReq(uid, 'https://www.tiktok.com/@g8/video/1'); const c1 = await claimOne();
    await worker('worker_publish_begin', [r, c1.a, ['fresh-p'], 0]);
    await putAs(`${uid}/fresh-p/img/${c1.a}-1.jpg`);
    await su.query(`update public.request_claims set lease_until = now() - interval '1 s' where request_id = $1`, [r]);
    const c2 = await claimOne();
    const b2 = await worker('worker_publish_begin', [r, c2.a, ['fresh-p'], 0]);
    ok(c2.request?.id === r && b2.ok, 'B8 (2041): after a restart, the next attempt of the same link declares its own folder again', b2);
    ok((await updAs(`${uid}/fresh-p/img/${c1.a}-1.jpg`)).length === 0 && (await putAs(`${uid}/fresh-p/img/${c2.a}-1.jpg`)).length === 1,
      'B8 (2041): and writes its own new names there (the earlier attempt\'s files are never written over)');
    ok((await worker('worker_publish', [r, c2.a, doc('fresh-p'), cost])).ok, 'B8 (2041): then publishes it');
    const ro = await addReq(uid, 'https://www.tiktok.com/@g8/video/2'); const c3 = await claimOne();
    await worker('worker_publish_begin', [ro, c3.a, ['orphan-p'], 0]);
    await putAs(`${uid}/orphan-p/img/${c3.a}-1.jpg`);
    await worker('worker_settle', [ro, c3.a, 'error', 'processing_failed', 'x', null, {}]);
    const prov = (await su.query(`select request_id, attempt from public.worker_slugs where user_id = $1 and slug = 'orphan-p'`, [uid])).rows[0];
    ok(prov?.request_id === ro && prov.attempt === c3.a, 'B8 (2041): the orphan folder is traced to its link and attempt (worker_slugs)', prov);
    const rn = await addReq(uid, 'https://www.tiktok.com/@g8/video/3'); const c4 = await claimOne();
    ok((await worker('worker_publish_begin', [rn, c4.a, ['orphan-p'], 0])).error === 'slug_taken', 'B8: another link may not take that folder');
    await worker('worker_settle', [rn, c4.a, 'release', null, null, 0, {}]);
  });

  // B9. a free Redo needs its page, and the publish over that page (1820)
  await t('B9 1820', async () => {
    await clean(); const uid = await fresh('g9', { videos: 1 });
    await addReq(uid, 'https://www.tiktok.com/@g9/video/1'); const m = await make();
    await su.query(`delete from public.sheets where user_id = $1 and slug = $2`, [uid, m.slug]);
    const rd = await addReq(uid, 'https://www.tiktok.com/@g9/video/1', { note: 'Redo: gone', slug: m.slug });
    const cg = await claimOne();
    ok(cg.request === null, 'B9 (1820): at 1 of 1, a Redo of a removed page is no free Redo: it waits', cg.request?.id);
    if (cg.request) await worker('worker_settle', [cg.request.id, cg.a, 'release', null, null, 0, {}]);
    await su.query(`update public.account_quotas set max_videos_per_month = 5 where user_id = $1`, [uid]);
    await su.query(`update public.requests set status = 'done' where id = $1`, [rd]);
    await addReq(uid, 'https://www.tiktok.com/@g9/video/2'); const m2 = await make();
    const r2 = await addReq(uid, 'https://www.tiktok.com/@g9/video/2', { note: 'Redo: elsewhere', slug: m2.slug });
    const c = await claimOne();
    await worker('worker_publish_begin', [r2, c.a, ['g9-other'], 0]);
    const p = await worker('worker_publish', [r2, c.a, doc('g9-other'), cost]);
    const l = (await su.query(`select redo from public.processing_ledger where attempt = $1`, [c.a])).rows[0];
    ok(c.request?.id === r2 && p.ok && p.counted === true && l.redo === null, 'B9 (1820): a Redo published under another slug leaves its page as it was: counted', { p, l });
  });

  // B10 and B11. the late cost, usd alone, once (1861); the attempt keeps its account (1724)
  await t('B10 1861', async () => {
    await clean(); const uid = await fresh('h10');
    const r = await addReq(uid, 'https://www.tiktok.com/@h10/video/1'); const c = await claimOne();
    await su.query(`update public.request_claims set lease_until = now() - interval '1 s' where request_id = $1`, [r]);
    const c2 = await claimOne();   // the sweep writes « expired », without a cost; the link is claimed again
    await worker('worker_publish', [r, c.a, doc('late-x'), { usd: 0.4 }]);
    await worker('worker_settle', [r, c.a, 'error', 'other', 'x', null, { usd: 0.9, calls: 3 }]);
    const l = (await su.query(`select outcome, usd from public.processing_ledger where attempt = $1`, [c.a])).rows[0];
    ok(l.outcome === 'expired' && Number(l.usd) === 0.4, 'B10 (1861): a late cost with usd alone is written, once', l);
    if (c2.request) await worker('worker_settle', [c2.request.id, c2.a, 'release', null, null, 0, {}]);
  });
  await t('B11 1724', async () => {
    await clean(); const uid = await fresh('h11');
    const r = await addReq(uid, 'https://www.tiktok.com/@h11/video/1'); const c = await claimOne();
    await worker('worker_publish_begin', [r, c.a, ['h11-a'], 0]);
    await su.query(`delete from public.requests where id = $1`, [r]);
    const p = await worker('worker_publish', [r, c.a, doc('h11-a'), cost]);
    const l = (await su.query(`select outcome, user_id, usd from public.processing_ledger where attempt = $1`, [c.a])).rows[0];
    ok(p.error === 'lease_lost' && l?.user_id === uid && Number(l.usd) === 0.5, 'B11 (1724): the link removed while it was made: its cost stays with its account', l);
  });

  // B12, B13, B14. the session (2137, 2154, 2183)
  await t('B12 B13 B14', async () => {
    await clean(); const uid = await fresh('h12');
    await su.query(`insert into public.notes (user_id, slug, body) values ($1, 'session/jambes/1', 'old note')`, [uid]);
    await su.query(`insert into public.sheets (user_id, slug, theme, "group", title, html) values ($1, 'mobilite', 'strength', 'Legs', 'Mobilité', '<p>x</p>')`, [uid]);
    await su.query(`insert into public.sessions (user_id, slug, theme, title, items) values ($1, 'leg-day', 'strength', 'Mine', '[]')`, [uid]);
    const r = await addReq(uid, 'https://www.tiktok.com/@h12/video/1'); const c = await claimOne();
    ok((await worker('worker_publish_begin', [r, c.a, ['leg-day'], 0])).error === 'slug_taken', 'B14 (2183): a sheet slug that is a session of the account: slug_taken');
    await worker('worker_publish_begin', [r, c.a, ['h12-a'], 0]);
    const bad = [];
    for (const items of [[{}], [{ slug: 5 }], [{ slug: null }], [{ slug: 'nope' }]])
      bad.push((await worker('worker_publish', [r, c.a, { ...doc('h12-a'), session: { slug: 'h12-ses', theme: 'strength', title: 'S', items } }, cost])).error);
    ok(bad.every(e => e === 'bad_doc'), 'B12 (2137): a session item without a string slug of the published sheets: bad_doc', bad);
    ok((await worker('worker_publish', [r, c.a, sesDoc('h12-a', 'jambes'), cost])).error === 'slug_taken', 'B13 (2154): « session/jambes/1 », a numbered note, keeps jambes: slug_taken');
    ok((await worker('worker_publish', [r, c.a, sesDoc('h12-a', 'mobilite'), cost])).error === 'slug_taken', 'B14 (2183): a session slug that is a sheet of the account: slug_taken');
    ok((await worker('worker_publish', [r, c.a, sesDoc('h12-a', 'h12-ses'), cost])).ok, 'B12-14: the same publish under a free session slug');
  });

  // B15. two calls of one claim at once: the second gets the first one's request (1944)
  await t('B15 1944', async () => {
    await clean(); const u1 = await fresh('h15'); const u2 = await fresh('h15b');
    await addReq(u1, 'https://www.tiktok.com/@h15/video/1'); await addReq(u2, 'https://www.tiktok.com/@h15b/video/1');
    const A = uuid(); await begin2(w); await begin2(w2);
    const first = await raw(w, 'worker_claim', [A, 300, []]);
    const second = raw(w2, 'worker_claim', [A, 300, []]).catch(e => ({ exception: e.message }));
    await wait(300); await w.query('commit');
    const sec = await second; await w2.query(sec.exception ? 'rollback' : 'commit');
    ok(first.request && sec.replay === true && sec.request?.id === first.request.id, 'B15 (1944): a replay sent while the claim was open waits, then gets that same request', sec);
  });

  // B16. the replay of a publish answers in full (1834)
  await t('B16 1834', async () => {
    await clean(); const uid = await fresh('h16');
    await addReq(uid, 'https://www.tiktok.com/@h16/video/1'); const m = await make();
    const again = await worker('worker_publish', [m.request.id, m.a, doc(m.slug), cost]);
    ok(again.replay === true && again.slug === m.p.slug && again.used === m.p.used && again.limit === m.p.limit && again.counted === m.p.counted,
      'B16 (1834): publish replayed: slug, used, limit as the first answer', [m.p, again]);
  });

  // B17. the owner's stop switch (1708)
  await t('B17 1708', async () => {
    await clean(); const uid = await fresh('h17');
    await addReq(uid, 'https://www.tiktok.com/@h17/video/1');
    await su.query(`update public.worker_settings set paused = true`);
    const c = await claimOne();
    ok(c.request === null && c.stop === 'paused', 'B17 (1708): paused: nothing claimed, stop paused', c);
  });
  await clean();

  // ---- 17. Codex pass 2 (PR #158) ---------------------------------------------------------------------------------
  // Each scenario fails on the schema of 054b924 (the bench before and after is in the PR's comments).
  await su.query(`update public.worker_settings set paused = false`);   // B17 paused the server; section 14 checks it is kept
  const ledgerOf = async a => (await su.query('select outcome, usd, cost_reported, reason, user_id from public.processing_ledger where attempt = $1', [a])).rows[0];

  // C1. a « Redo » never replaces a newer version of its page than the one handed to the worker (2339)
  await t('C1 2339', async () => {
    await clean(); const uid = await fresh('k1');
    await addReq(uid, 'https://www.tiktok.com/@k1/video/1'); const m = await make();
    const rr = await addReq(uid, 'https://www.tiktok.com/@k1/video/1', { note: 'Redo: the knees', slug: m.slug });
    const c = await claimOne();
    ok(c.request?.id === rr && typeof c.page_version === 'string' && c.page_version.length === 32, 'C1 (2339): the claim of a Redo gives the page\'s version', c.page_version);
    await worker('worker_publish_begin', [rr, c.a, [m.slug], 0]);
    await su.query(`update public.sheets set title = 'Mac fixed' where user_id = $1 and slug = $2`, [uid, m.slug]);   // the computer republishes
    const p = await worker('worker_publish', [rr, c.a, doc(m.slug, { title: 'Worker' }), cost]);
    const title = (await su.query(`select title from public.sheets where user_id = $1 and slug = $2`, [uid, m.slug])).rows[0].title;
    ok(p.error === 'stale_page' && title === 'Mac fixed' && (await reqRow(rr)).status === 'processing' && !(await ledgerOf(c.a)),
      'C1 (2339): the sheet changed after the claim → stale_page, the newer version kept, nothing written', { p, title });
    await worker('worker_settle', [rr, c.a, 'release', null, null, 0, {}]);
    await su.query(`update public.requests set status = 'done' where id = $1`, [rr]);
    // the same for a session
    await su.query(`insert into public.sessions (user_id, slug, theme, title, items, origin) values ($1, 'k1-day', 'strength', 'Day', $2, 'video')`,
      [uid, JSON.stringify([{ slug: m.slug }])]);
    const rs = await addReq(uid, 'https://www.tiktok.com/@k1/video/2', { note: 'Redo: order', slug: 'session/k1-day' });
    const cs = await claimOne();
    await worker('worker_publish_begin', [rs, cs.a, [m.slug], 0]);
    await su.query(`update public.sessions set title = 'Phone renamed' where user_id = $1 and slug = 'k1-day'`, [uid]);
    const ps = await worker('worker_publish', [rs, cs.a, sesDoc(m.slug, 'k1-day'), cost]);
    const st = (await su.query(`select title from public.sessions where user_id = $1 and slug = 'k1-day'`, [uid])).rows[0].title;
    ok(cs.request?.id === rs && ps.error === 'stale_page' && st === 'Phone renamed', 'C1 (2339): the session changed after the claim → stale_page, the session kept', { ps, st });
    await worker('worker_settle', [rs, cs.a, 'release', null, null, 0, {}]);
  });

  // C2. every file the worker writes carries its attempt's whole uuid: a file of the computer is never replaced (2253)
  await t('C2 2253', async () => {
    await clean(); const uid = await fresh('k2');
    const r = await addReq(uid, 'https://www.tiktok.com/@k2/video/1'); const c = await claimOne();
    ok((await worker('worker_publish_begin', [r, c.a, ['k2-free'], 0])).ok, 'C2 (2253): begin accepted on a free folder');
    await su.query(`insert into storage.objects (bucket_id, name, metadata) values ('sheets', $1, '{"size": "5"}')`, [`${uid}/k2-free/img/1.jpg`]);   // rb.py publish uploads first
    ok((await updAs(`${uid}/k2-free/img/1.jpg`)).length === 0, 'C2 (2253): the computer\'s img/1.jpg in a declared folder is never written over (update refused)');
    ok(/42501|row-level security/.test(await err(() => putAs(`${uid}/k2-free/img/2.jpg`))), 'C2 (2253): a name without the attempt\'s uuid refused, even in a free folder');
    ok(/42501|row-level security/.test(await err(() => putAs(`${uid}/k2-free/img/${c.a.slice(0, 8)}-1.jpg`))), 'C2 (2253): eight characters of the attempt are not enough');
    ok((await putAs(`${uid}/k2-free/img/${c.a}-1.jpg`)).length === 1, 'C2 (2253): « <attempt uuid>-1.jpg » written');
    const bad = await worker('worker_publish', [r, c.a, doc('k2-free', { html: '<img src="img/1.jpg">' }), cost]);
    const badT = await worker('worker_publish', [r, c.a, doc('k2-free', { thumbnail: 'img/1.jpg' }), cost]);
    ok(bad.error === 'bad_doc' && badT.error === 'bad_doc', 'C2 (2253): a page pointing to a photo that is not this attempt\'s: bad_doc', [bad, badT]);
    const p = await worker('worker_publish', [r, c.a, doc('k2-free', { html: `<img src="img/${c.a}-1.jpg">`, thumbnail: `img/${c.a}-1.jpg` }), cost]);
    ok(p.ok, 'C2 (2253): published with its own names', p);
  });

  // C3. a renewal still open and a claim at once: never two live leases of one account (2003)
  await t('C3 2003', async () => {
    await clean(); const uid = await fresh('k3');
    const r1 = await addReq(uid, 'https://www.tiktok.com/@k3/video/1'); const c1 = await claimOne();
    const r2 = await addReq(uid, 'https://www.tiktok.com/@k3/video/2');
    await su.query(`update public.request_claims set lease_until = clock_timestamp() + interval '1 s' where request_id = $1`, [r1]);
    await begin2(w2);
    const hb = await raw(w2, 'worker_heartbeat', [r1, c1.a, 300]);   // renewed, not committed yet
    await wait(1300);   // the lease as committed has ended
    const c2 = await claimOne();
    await w2.query('commit');
    const live = (await su.query(`select count(*)::int n from public.request_claims where user_id = $1 and lease_until > now()`, [uid])).rows[0].n;
    ok(c1.request?.id === r1 && hb.ok && c2.request === null && live === 1,
      'C3 (2003): a claim while a heartbeat of the account is open takes nothing of that account; one live lease after both', { hb, c2: c2.request?.id, live });
    if (c2.request) await worker('worker_settle', [c2.request.id, c2.a, 'release', null, null, 0, {}]);
    await worker('worker_settle', [r1, c1.a, 'release', null, null, 0, {}]);
    void r2;
  });

  // C4. a request with another request's attempt: an error, nothing written (2122)
  await t('C4 2122', async () => {
    await clean(); const ua = await fresh('k4a'); const ub = await fresh('k4b');
    const ra = await addReq(ua, 'https://www.tiktok.com/@k4a/video/1'); const rb = await addReq(ub, 'https://www.tiktok.com/@k4b/video/1');
    const ca = await claimOne(); const cb = await claimOne();
    const pw = await worker('worker_publish', [rb, ca.a, doc('k4-x'), cost]);
    const sw = await worker('worker_settle', [rb, ca.a, 'error', 'other', 'x', null, cost]);
    const none = !(await ledgerOf(ca.a));
    await worker('worker_publish_begin', [ra, ca.a, ['k4-a'], 0]);
    const pa = await worker('worker_publish', [ra, ca.a, doc('k4-a'), cost]);
    ok(ca.request?.id === ra && cb.request?.id === rb && pw.error === 'bad_attempt' && sw.error === 'bad_attempt' && none && pa.ok && !pa.replay,
      'C4 (2122): publish and settle with B\'s request and A\'s attempt: bad_attempt, no ledger row; A then publishes', { pw, sw, none, pa });
    await worker('worker_settle', [rb, cb.a, 'release', null, null, 0, {}]);
  });

  // C5. a late publish that waited while the sweep ended its lease: its cost is written (2279)
  await t('C5 2279', async () => {
    await clean(); const uid = await fresh('k5');
    const r = await addReq(uid, 'https://www.tiktok.com/@k5/video/1'); const c = await claimOne();
    await su.query(`update public.request_claims set lease_until = now() - interval '1 s' where request_id = $1`, [r]);
    await begin2(w2);
    const cl = await raw(w2, 'worker_claim', [uuid(), 300, []]);   // its sweep ends c's lease (the row locked) and claims the link again
    const late = worker('worker_publish', [r, c.a, doc('k5-late'), cost]).catch(e => ({ exception: e.message }));
    await wait(300); await w2.query('commit');
    const p = await late; const l = await ledgerOf(c.a);
    ok(p.error === 'lease_lost' && l?.outcome === 'expired' && Number(l.usd) === 0.5 && l.cost_reported,
      'C5 (2279): the publish woke after the sweep: lease_lost, and its cost is in the ledger', { p, l });
    const again = await worker('worker_settle', [r, c.a, 'release', null, null, 0, { usd: 0 }]);
    ok(again.replay === true && Number((await ledgerOf(c.a)).usd) === 0.5, 'C5 (2279): a later call never replaces the known cost by zero');
    if (cl.request) await worker('worker_settle', [cl.request.id, cl.attempt, 'release', null, null, 0, {}]);
  });

  // C6. « Do it on my computer » on an account the server no longer serves: the link stays for the computer (2062)
  await t('C6 2062', async () => {
    await clean(); const uid = await fresh('k6');
    await su.query(`update public.worker_settings set max_attempts = 1`);
    const r = await addReq(uid, 'https://www.tiktok.com/@k6/video/1'); const c = await claimOne();
    const s = await worker('worker_settle', [r, c.a, 'retry', 'fetch_blocked', 'blocked', 0, {}]);
    await su.query(`update public.worker_settings set max_attempts = 4`);
    await su.query(`update public.request_claims set manual_retries = 2 where request_id = $1`, [r]);
    await su.query(`update public.account_quotas set served = false where user_id = $1`, [uid]);
    await su.query(`update public.requests set status = 'queued', reason = null where id = $1`, [r]);
    const cx = await claimOne(); const row = await reqRow(r);
    ok(s.spent === true && cx.request === null && row.status === 'queued',
      'C6 (2062): not served any more, the link put back in the queue stays queued for the computer (no error written by the server)', { s, row });
    await su.query(`update public.account_quotas set served = true where user_id = $1`, [uid]);
  });

  // C7. a final error never shows « We're retrying » (2428)
  await t('C7 2428', async () => {
    await clean(); const uid = await fresh('k7');
    const got = [];
    for (const reason of ['processing_failed', 'fetch_blocked', 'daily_cap', 'private']) {
      const r = await addReq(uid, 'https://www.tiktok.com/@k7/video/' + reason); const c = await claimOne();
      await worker('worker_settle', [r, c.a, 'error', reason, 'It went wrong', null, {}]);
      const row = await reqRow(r);
      got.push([row.status, row.reason, (await ledgerOf(c.a)).reason]);
    }
    ok(JSON.stringify(got) === JSON.stringify([['error', 'other', 'processing_failed'], ['error', 'other', 'fetch_blocked'], ['error', 'other', 'daily_cap'], ['error', 'private', 'private']]),
      'C7 (2428): a final error with a retry reason shows other (« Try again »); the ledger keeps the worker\'s reason', got);
  });

  // C8. worker_add_theme: the notebook a video needs, as rb.py add-theme (2317)
  await t('C8 2317', async () => {
    await clean(); const uid = await fresh('k8');
    const r = await addReq(uid, 'https://www.tiktok.com/@k8/video/1'); const c = await claimOne();
    const add = th => worker('worker_add_theme', [r, c.a, th]);
    const desc = 'Vaults, precision jumps, wall runs and rolls.';
    const kite = await add({ id: 'kitesurf' });
    const pk = await add({ title: 'Parkour', description: desc });
    const pk2 = await add({ title: ' Parkour ', description: desc });
    const eq = await add({ title: 'Équilibre avancé', description: desc });
    const errs = [await add({ title: 'Yoga & Stretching', description: desc }), await add({ title: 'Kitesurf', description: desc }),
                  await add({ title: 'Short', description: 'too short' }), await add({ id: 'nope' }), await add({ id: 'kitesurf', title: 'x', description: desc })];
    ok(kite.ok && kite.added && kite.theme.builtin && kite.theme.title === 'Kitesurf' && kite.theme.groups.length === 6, 'C8 (2317): a built-in notebook, from the library', kite);
    ok(pk.ok && pk.added && pk.theme.id === 'custom-parkour' && !pk.theme.builtin && pk.theme.description === desc && pk2.ok && pk2.added === false,
      'C8 (2317): a notebook of the account\'s own: custom-parkour; again: answered as it is', [pk, pk2]);
    ok(eq.theme?.id === 'custom-equilibre-avance', 'C8 (2317): its id slugified as rb.py does', eq);
    ok(JSON.stringify(errs.map(e => [e.error, e.id])) === JSON.stringify([['builtin', 'yoga'], ['builtin', 'kitesurf'], ['bad_theme', undefined], ['bad_theme', undefined], ['bad_theme', undefined]]),
      'C8 (2317): a built-in title → builtin (+id); a short description, an unknown id, a mixed shape → bad_theme', errs);
    const pos = (await su.query(`select id, position from public.user_themes where user_id = $1 order by position`, [uid])).rows.map(x => x.id);
    ok(JSON.stringify(pos) === JSON.stringify(['strength', 'kitesurf', 'custom-parkour', 'custom-equilibre-avance']), 'C8: each one after the last', pos);
    await worker('worker_publish_begin', [r, c.a, ['k8-vault'], 0]);
    const p = await worker('worker_publish', [r, c.a, { sheets: [{ ...doc('k8-vault').sheets[0], theme: 'custom-parkour' }] }, cost]);
    ok(p.ok, 'C8 (2317): the sheet published in the new notebook (no unknown_theme)', p);
    ok((await add({ id: 'golf' })).error === 'lease_lost', 'C8: once the lease ended, nothing added');
    const o = await fresh('k8b'); await su.query(`delete from public.user_themes where user_id = $1`, [o]);
    const ro = await addReq(o, 'https://www.tiktok.com/@k8b/video/1'); const co = await claimOne();
    ok((await worker('worker_add_theme', [ro, co.a, { id: 'golf' }])).error === 'no_themes' && (await worker('worker_add_theme', [r, co.a, { id: 'golf' }])).error === 'bad_attempt',
      'C8: an account with no notebook yet gets none (no_themes); another request\'s attempt: bad_attempt');
    await worker('worker_settle', [ro, co.a, 'release', null, null, 0, {}]);
    ok(/^42501/.test(await err(() => user('a', 'select public.worker_add_theme($1, $2, $3)', [r, c.a, { id: 'golf' }]))), 'C8: a user cannot call worker_add_theme');
  });

  // C9. a Redo keeps the page's older slugs, accents included, when they are a safe path component (1854)
  await t('C9 1854', async () => {
    await clean(); const uid = await fresh('k9');
    const src = JSON.stringify({ url: 'https://www.tiktok.com/@k9/video/1' });   // one video (pass 3, 1903)
    for (const s of ['équilibre', 'k9-two']) await su.query(`insert into public.sheets (user_id, slug, theme, "group", title, html, source) values ($1, $2, 'strength', 'Legs', $2, '<p>old</p>', $3)`, [uid, s, src]);
    await su.query(`insert into public.sessions (user_id, slug, theme, title, items, origin, source) values ($1, 'k9-day', 'strength', 'Day', $2, 'video', $3)`,
      [uid, JSON.stringify([{ slug: 'équilibre' }, { slug: 'k9-two' }, { slug: '../x' }, { slug: 'a/b' }, { slug: 'tab\tx' }]), src]);
    const r = await addReq(uid, 'https://www.tiktok.com/@k9/video/1', { note: 'Redo: x', slug: 'session/k9-day' });
    const c = await claimOne();
    const pageSlugs = (c.page?.sheets || []).map(s => s.slug);
    const bad = [];
    for (const s of ['../x', 'a/b', 'tab\tx', '.', '']) bad.push((await worker('worker_publish_begin', [r, c.a, [s], 0])).error);
    // pass 3 (1865): « équilibre » is no Storage key, so no photo goes there (S1-fix3 scenario D7); its text can be redone
    const b = await worker('worker_publish_begin', [r, c.a, ['k9-two'], 0]);
    ok(pageSlugs.includes('équilibre') && b.ok, 'C9 (1854): the page comes with « équilibre », and begin accepts the folder k9-two', { pageSlugs, b });
    ok(bad.every(e => e === 'bad_slugs'), 'C9 (1854): never « / », « .. », a control character, « . » nor an empty slug', bad);
    ok((await putAs(`${uid}/k9-two/img/${c.a}-1.jpg`)).length === 1, 'C9 (1854): storage takes k9-two/img/<new name>');
    const d = { sheets: [{ ...doc('équilibre').sheets[0], thumbnail: null }, doc('k9-two').sheets[0]],
                session: { slug: 'k9-day', theme: 'strength', title: 'Day 2', items: [{ slug: 'équilibre' }, { slug: 'k9-two' }] } };
    const p = await worker('worker_publish', [r, c.a, d, cost]);
    ok(p.ok && p.counted === false, 'C9 (1854): published under its old slugs, the link with its notes kept', p);
  });

  // C10. a new slug never takes a route of the app (2147)
  await t('C10 2147', async () => {
    await clean(); const uid = await fresh('k10');
    const r = await addReq(uid, 'https://www.tiktok.com/@k10/video/1'); const c = await claimOne();
    const res = [];
    for (const s of ['settings', 'welcome', 'search', 'demo', 's-abcdefghijklmnopqrstuv']) res.push((await worker('worker_publish_begin', [r, c.a, [s], 0])).error);
    ok(res.every(e => e === 'bad_slugs'), 'C10 (2147): settings, welcome, search, demo and a share token (#s-<22>) refused as new slugs', res);
    await worker('worker_publish_begin', [r, c.a, ['k10-a'], 0]);
    const ps = await worker('worker_publish', [r, c.a, sesDoc('k10-a', 'welcome'), cost]);
    ok(ps.error === 'bad_doc', 'C10 (2147): nor as a new session slug', ps);
    ok((await worker('worker_publish', [r, c.a, sesDoc('k10-a', 'k10-day'), cost])).ok, 'C10: the same publish under a free slug');
  });

  // ---- 18. Codex pass 3 (PR #158) ---------------------------------------------------------------------------------
  // Each scenario fails on the schema of 4c2027c (the bench before and after is in the PR's comments).
  const sheetOf = async (uid, slug) => (await su.query('select title, html, thumbnail, source from public.sheets where user_id = $1 and slug = $2', [uid, slug])).rows[0];
  const sheetRow = (uid, slug, extra = {}) => su.query(
    `insert into public.sheets (user_id, slug, theme, "group", title, html, thumbnail, source) values ($1, $2, 'strength', 'Legs', $3, $4, $5, $6)`,
    [uid, slug, extra.title ?? slug, extra.html ?? '<p>old</p>', extra.thumbnail ?? '', JSON.stringify(extra.source ?? {})]);
  const sessionRow = (uid, slug, items, source = {}, origin = 'video') => su.query(
    `insert into public.sessions (user_id, slug, theme, title, items, origin, source) values ($1, $2, 'strength', 'Day', $3, $4, $5)`,
    [uid, slug, JSON.stringify(items.map(s => ({ slug: s }))), origin, JSON.stringify(source)]);

  // D1. a Redo whose page is deleted after the claim recreates nothing (2339)
  await t('D1 2339', async () => {
    await clean(); const uid = await fresh('d1');
    await addReq(uid, 'https://www.tiktok.com/@d1/video/1'); const m = await make();
    const rr = await addReq(uid, 'https://www.tiktok.com/@d1/video/1', { note: 'Redo: the knees', slug: m.slug });
    const c = await claimOne();
    ok(c.request?.id === rr && typeof c.page_version === 'string', 'D1 (2339): the Redo is claimed with its page\'s version', c.page_version);
    ok((await worker('worker_publish_begin', [rr, c.a, [m.slug], 0])).ok, 'D1: begin accepted while the page is there');
    await su.query(`delete from public.sheets where user_id = $1 and slug = $2`, [uid, m.slug]);   // deleted on the iPhone
    const p = await worker('worker_publish', [rr, c.a, doc(m.slug, { title: 'Worker' }), cost]);
    ok(p.error === 'stale_page' && !(await sheetOf(uid, m.slug)) && (await reqRow(rr)).status === 'processing' && !(await ledgerOf(c.a)),
      'D1 (2339): the sheet deleted after the claim → stale_page, nothing made again, nothing counted', p);
    await worker('worker_settle', [rr, c.a, 'release', null, null, 0, {}]);
    await su.query(`update public.requests set status = 'done' where id = $1`, [rr]);
    // a session: deleted after the claim, before the begin
    await sheetRow(uid, 'd1-a', { source: { url: 'https://www.tiktok.com/@d1/video/2' } });
    await sessionRow(uid, 'd1-day', ['d1-a'], { url: 'https://www.tiktok.com/@d1/video/2' });
    const rs = await addReq(uid, 'https://www.tiktok.com/@d1/video/2', { note: 'Redo: order', slug: 'session/d1-day' });
    const cs = await claimOne();
    await su.query(`delete from public.sessions where user_id = $1 and slug = 'd1-day'`, [uid]);
    const bs = await worker('worker_publish_begin', [rs, cs.a, ['d1-a'], 0]);
    const ps = await worker('worker_publish', [rs, cs.a, sesDoc('d1-a', 'd1-day'), cost]);
    const back = (await su.query(`select count(*)::int n from public.sessions where user_id = $1 and slug = 'd1-day'`, [uid])).rows[0].n;
    ok(cs.request?.id === rs && bs.error === 'stale_page' && ps.error === 'stale_page' && back === 0,
      'D1 (2339): the session deleted after the claim → begin and publish answer stale_page, the session is not made again', { bs, ps, back });
    await worker('worker_settle', [rs, cs.a, 'release', null, null, 0, {}]);
  });

  // D2. a session's Redo rewrites only the sheets of the session's own video (1903)
  await t('D2 1903', async () => {
    await clean(); const uid = await fresh('d2');
    await sheetRow(uid, 'd2-a', { source: { url: 'https://www.tiktok.com/@d2/video/1' } });
    await sheetRow(uid, 'd2-other', { title: 'From elsewhere', source: { url: 'https://www.tiktok.com/@d2/video/9' } });
    await sessionRow(uid, 'd2-day', ['d2-a', 'd2-other'], { url: ' https://www.tiktok.com/@d2/video/1/' });   // as rb.py compares: trimmed, no trailing /
    const r = await addReq(uid, 'https://www.tiktok.com/@d2/video/1', { note: 'Redo: x', slug: 'session/d2-day' });
    const c = await claimOne();
    const mine = (c.page?.sheets || []).map(s => s.slug), ro = (c.page?.read_only || []).map(s => s.slug);
    ok(JSON.stringify(mine) === '["d2-a"]' && JSON.stringify(ro) === '["d2-other"]',
      'D2 (1903): the claim gives d2-a to rewrite and d2-other (« Add to session » from another video) read-only', { mine, ro });
    const b1 = await worker('worker_publish_begin', [r, c.a, ['d2-a', 'd2-other'], 0]);
    ok(b1.error === 'slug_taken' && JSON.stringify(b1.slugs) === '["d2-other"]', 'D2 (1903): begin refuses the other video\'s folder', b1);
    ok((await worker('worker_publish_begin', [r, c.a, ['d2-a'], 0])).ok, 'D2: begin takes the session\'s own sheet');
    const items = { slug: 'd2-day', theme: 'strength', title: 'Day 2', items: [{ slug: 'd2-a' }, { slug: 'd2-other' }] };
    const p1 = await worker('worker_publish', [r, c.a, { sheets: [doc('d2-a').sheets[0], doc('d2-other', { title: 'Rewritten' }).sheets[0]], session: items }, cost]);
    ok(p1.error === 'bad_doc' && (await sheetOf(uid, 'd2-other')).title === 'From elsewhere',
      'D2 (1903): a publish that rewrites the other video\'s sheet → bad_doc, the sheet untouched', p1);
    const p2 = await worker('worker_publish', [r, c.a, { sheets: [doc('d2-a').sheets[0]], session: items }, cost]);
    const st = (await su.query(`select items from public.sessions where user_id = $1 and slug = 'd2-day'`, [uid])).rows[0].items.map(i => i.slug);
    ok(p2.ok && (await sheetOf(uid, 'd2-other')).title === 'From elsewhere' && JSON.stringify(st) === '["d2-a","d2-other"]',
      'D2 (1903): the Redo rewrites d2-a and keeps d2-other in the items, read-only', { p2, st });
  });

  // D3. a Redo keeps the share marks the backend wrote in source (2422)
  await t('D3 2422', async () => {
    await clean(); const uid = await fresh('d3');
    const url = 'https://www.tiktok.com/@d3/video/1';
    await sheetRow(uid, 'd3-s', { source: { url, share: 'S'.repeat(22), shared_by: 'Ann' } });
    await sessionRow(uid, 'd3-day', ['d3-s'], { url, share: 'T'.repeat(22), share_state: 'done', share_kind: 'session' });
    const r = await addReq(uid, url, { note: 'Redo: x', slug: 'session/d3-day' });
    const c = await claimOne();
    await worker('worker_publish_begin', [r, c.a, ['d3-s', 'd3-new'], 0]);
    const p = await worker('worker_publish', [r, c.a, {
      sheets: [doc('d3-s', { source: { url, author: 'X' } }).sheets[0], doc('d3-new', { source: { url, share: 'evil' } }).sheets[0]],
      session: { slug: 'd3-day', theme: 'strength', title: 'Day 2', source: { url, platform: 'tiktok', share: 'evil', share_state: 'copying' },
                 items: [{ slug: 'd3-s' }, { slug: 'd3-new' }] } }, cost]);
    const ss = (await su.query(`select source from public.sessions where user_id = $1 and slug = 'd3-day'`, [uid])).rows[0].source;
    const s1 = (await sheetOf(uid, 'd3-s')).source, s2 = (await sheetOf(uid, 'd3-new'))?.source;
    ok(p.ok && ss.share === 'T'.repeat(22) && ss.share_state === 'done' && ss.share_kind === 'session' && ss.platform === 'tiktok',
      'D3 (2422): the session keeps share, share_state and share_kind; the worker\'s other keys are written', { p, ss });
    ok(s1?.share === 'S'.repeat(22) && s1?.shared_by === 'Ann' && s1?.author === 'X', 'D3 (2422): the sheet keeps share and shared_by', s1);
    ok(s2 && !('share' in s2) && s2.url === url, 'D3 (2422): a new sheet never takes a share mark from the worker', s2);
  });

  // D4. a new slug is never a notebook's id, the account's or a built-in one (2385)
  await t('D4 2385', async () => {
    await clean(); const uid = await fresh('d4');
    await su.query(`insert into public.user_themes (user_id, id, title) values ($1, 'custom-legs', 'Legs')`, [uid]);
    const r = await addReq(uid, 'https://www.tiktok.com/@d4/video/1'); const c = await claimOne();
    const res = [];
    for (const s of ['strength', 'custom-legs', 'yoga', 'kitesurf']) res.push((await worker('worker_publish_begin', [r, c.a, [s], 0])).error);
    ok(res.every(e => e === 'slug_taken'), 'D4 (2385): begin refuses strength, custom-legs (the account\'s) and yoga, kitesurf (built-in)', res);
    ok((await worker('worker_publish_begin', [r, c.a, ['d4-ok'], 0])).ok, 'D4: a free slug accepted');
    const ps = [];
    for (const s of ['custom-legs', 'strength', 'golf']) ps.push((await worker('worker_publish', [r, c.a, sesDoc('d4-ok', s), cost])).error);
    ok(ps.every(e => e === 'slug_taken'), 'D4 (2385): nor as a new session slug', ps);
    ok((await worker('worker_publish', [r, c.a, sesDoc('d4-ok', 'd4-day'), cost])).ok, 'D4: the same publish under a free session slug');
  });

  // D5. a slug still used in practice_log or in a session's items is taken (2192)
  await t('D5 2192', async () => {
    await clean(); const uid = await fresh('d5');
    await su.query(`insert into public.practice_log (user_id, slug, text) values ($1, 'd5-gone', '12 kg'), ($1, 'session/d5-old', '')`, [uid]);
    await sessionRow(uid, 'd5-mine', ['d5-item'], {}, 'user');   // the sheet d5-item was deleted, the session still lists it
    const r = await addReq(uid, 'https://www.tiktok.com/@d5/video/1'); const c = await claimOne();
    const res = [];
    for (const s of ['d5-gone', 'd5-item']) res.push((await worker('worker_publish_begin', [r, c.a, [s], 0])).error);
    ok(res.every(e => e === 'slug_taken'), 'D5 (2192): begin refuses a slug with practice dates, and one a session still lists', res);
    await worker('worker_publish_begin', [r, c.a, ['d5-new'], 0]);
    const p1 = await worker('worker_publish', [r, c.a, sesDoc('d5-new', 'd5-old'), cost]);
    ok(p1.error === 'slug_taken', 'D5 (2192): a session slug with practice dates (session/d5-old) is taken', p1);
    ok((await worker('worker_publish', [r, c.a, sesDoc('d5-new', 'd5-s'), cost])).ok, 'D5: the same publish under a free session slug');
  });

  // D6. a sheet's card is a photo of the version published (2412)
  await t('D6 2412', async () => {
    await clean(); const uid = await fresh('d6');
    const r = await addReq(uid, 'https://www.tiktok.com/@d6/video/1'); const c = await claimOne();
    await worker('worker_publish_begin', [r, c.a, ['d6-a'], 0]);
    const html = `<p><img src="img/${c.a}-1.jpg"></p>`;
    const n1 = await worker('worker_publish', [r, c.a, doc('d6-a', { html, thumbnail: null }), cost]);
    const n2 = await worker('worker_publish', [r, c.a, doc('d6-a', { html, thumbnail: 'img/thumb.jpg' }), cost]);
    ok(n1.error === 'bad_doc' && n2.error === 'bad_doc', 'D6 (2412): a new sheet with no card, or img/thumb.jpg, → bad_doc', { n1, n2 });
    const n3 = await worker('worker_publish', [r, c.a, doc('d6-a', { html, thumbnail: `img/${c.a}-1.jpg` }), cost]);
    ok(n3.ok && (await sheetOf(uid, 'd6-a')).thumbnail === `img/${c.a}-1.jpg`, 'D6 (2412): with a card of its attempt, published', n3);
    // a Redo whose photos change
    await sheetRow(uid, 'd6-r', { html: '<img src="img/1.jpg"><img src="img/2.jpg">', thumbnail: 'img/1.jpg', source: { url: 'https://www.tiktok.com/@d6/video/2' } });
    const rr = await addReq(uid, 'https://www.tiktok.com/@d6/video/2', { note: 'Redo: x', slug: 'd6-r' });
    const cr = await claimOne();
    await worker('worker_publish_begin', [rr, cr.a, ['d6-r'], 0]);
    const nw = `<img src="img/2.jpg"><img src="img/${cr.a}-1.jpg">`;
    const r1 = await worker('worker_publish', [rr, cr.a, doc('d6-r', { html: `<img src="img/${cr.a}-1.jpg">`, thumbnail: null }), cost]);
    const r2 = await worker('worker_publish', [rr, cr.a, doc('d6-r', { html: nw, thumbnail: 'img/1.jpg' }), cost]);
    const r3 = await worker('worker_publish', [rr, cr.a, doc('d6-r', { html: nw + '<img src="img/9.jpg">', thumbnail: 'img/2.jpg' }), cost]);
    ok(r1.error === 'bad_doc' && r2.error === 'bad_doc' && r3.error === 'bad_doc' && (await sheetOf(uid, 'd6-r')).thumbnail === 'img/1.jpg',
      'D6 (2412): Redo, photos changed: the old card no longer shown (left out, or named) → bad_doc; a photo the page never had → bad_doc', { r1, r2, r3 });
    const r4 = await worker('worker_publish', [rr, cr.a, doc('d6-r', { html: nw, thumbnail: 'img/2.jpg' }), cost]);
    const s4 = await sheetOf(uid, 'd6-r');
    ok(r4.ok && s4.thumbnail === 'img/2.jpg' && s4.html === nw, 'D6 (2412): Redo: the card is an old photo still shown → published', { r4, s4 });
  });

  // D7. a folder Storage refuses as a key: begin answers bad_slug; the text can still be redone (1865)
  await t('D7 1865', async () => {
    await clean(); const uid = await fresh('d7');
    await sheetRow(uid, 'équilibre', { html: '<p><img src="img/1.jpg"></p>', thumbnail: 'img/1.jpg', source: { url: 'https://www.tiktok.com/@d7/video/1' } });
    const r = await addReq(uid, 'https://www.tiktok.com/@d7/video/1', { note: 'Redo: words', slug: 'équilibre' });
    const c = await claimOne();
    const b = await worker('worker_publish_begin', [r, c.a, ['équilibre'], 1000]);
    ok(c.request?.id === r && b.error === 'bad_slug' && JSON.stringify(b.slugs) === '["équilibre"]', 'D7 (1865): begin on « équilibre » → bad_slug', b);
    const p1 = await worker('worker_publish', [r, c.a, doc('équilibre', { html: `<p><img src="img/${c.a}-1.jpg"></p>`, thumbnail: null }), cost]);
    ok(p1.error === 'bad_doc', 'D7: no new photo in a folder no begin accepted', p1);
    const p2 = await worker('worker_publish', [r, c.a, doc('équilibre', { html: '<p>New words <img src="img/1.jpg"></p>', thumbnail: null }), cost]);
    const s = await sheetOf(uid, 'équilibre');
    ok(p2.ok && p2.counted === false && s.html === '<p>New words <img src="img/1.jpg"></p>' && s.thumbnail === 'img/1.jpg',
      'D7 (1865): the Redo of the text alone, with no begin, is published (its photo and card kept, free)', { p2, s });
    const okKey = (await su.query(`select array_agg(public.p10_storage_ok(x) order by i) a from unnest($1::text[]) with ordinality u(x, i)`,
      [['Ex.Two', "it's (1)", 'a&b=c;d:e+f,g?h@i$j*k!l', 'équilibre', 'a%b', 'a#b', 'a[b]', '']])).rows[0].a;
    ok(JSON.stringify(okKey) === '[true,true,true,false,false,false,false,false]', 'D7 (1865): the Storage key rule of limits.ts (VALID_OBJECT_KEY), one folder', okKey);
  });

  // D8. « Do it on my computer » after needs_computer leaves the link to the Mac; « Try again » after another reason does not (2087)
  await t('D8 2087', async () => {
    await clean(); const uid = await fresh('d8');
    const r = await addReq(uid, 'https://www.instagram.com/reel/EXAMPLE0081');
    const c = await claimOne();
    await worker('worker_settle', [r, c.a, 'error', 'needs_computer', 'Instagram asked for a sign-in', null, { usd: 0.01 }]);
    await su.query(`update public.requests set status = 'queued', reason = null where id = $1`, [r]);   // the app: « Do it on my computer »
    const c2 = await claimOne();
    ok(c.request?.id === r && c2.request === null && (await reqRow(r)).status === 'queued',
      'D8 (2087): requeued after needs_computer → the server leaves it queued for the Mac', { c2: c2.request?.id, row: await reqRow(r) });
    await su.query(`update public.request_claims set manual_retries = 2 where request_id = $1`, [r]);
    const c3 = await claimOne();
    ok(c3.request === null && (await reqRow(r)).status === 'queued', 'D8 (2087): nor shown as an error after two rounds: it stays for rb.py claim', await reqRow(r));
    const r2 = await addReq(uid, 'https://www.instagram.com/reel/EXAMPLE0082');
    const d = await claimOne();
    await worker('worker_settle', [r2, d.a, 'error', 'private', 'Private account', null, {}]);
    await su.query(`update public.requests set status = 'queued', reason = null where id = $1`, [r2]);   // « Try again »
    const d2 = await claimOne();
    ok(d.request?.id === r2 && d2.request?.id === r2, 'D8 (2087): « Try again » after another reason: the server takes it again', d2.request?.id);
    await worker('worker_settle', [r2, d2.a, 'release', null, null, 0, {}]);
    await su.query(`update public.requests set status = 'done' where id = $1`, [r]);
  });
  await clean();
  await su.query(`update public.worker_settings set paused = true`);

  // ---- 14. the file replayed with data, too_long rows included --------------------------------------------------------
  await su.query(schema);
  ok((await su.query(`select count(*)::int n from public.requests where reason = 'too_long'`)).rows[0].n === 1, 'schema.sql replayed a third time over the data (a too_long row in requests): no error');
  ok((await su.query(`select count(*)::int n from public.worker_settings`)).rows[0].n === 1 &&
     Number((await su.query(`select month_cap_usd from public.worker_settings`)).rows[0].month_cap_usd) === 780, 'replay: worker_settings kept, one row');
  ok((await su.query(`select paused from public.worker_settings`)).rows[0]?.paused === true, 'B17 (1708): replay: the owner\'s stop (paused) is kept');
  await su.query(`update public.worker_settings set paused = false`);
  {   // Codex 3743 on #168: a whole replay never restarts a stopped server nor overwrites a setting
    const cols = `paused, month_cap_usd::text m, account_day_cap_usd::text d, video_cap_usd::text v, max_attempts`;
    const kept = (await su.query(`select * from public.worker_settings`)).rows[0];   // put back at the end
    await su.query(`update public.worker_settings set paused = true, month_cap_usd = 300, account_day_cap_usd = 2.5,
                    video_cap_usd = 1.25, max_attempts = 3`);
    const before = (await su.query(`select ${cols} from public.worker_settings`)).rows;
    await su.query(schema);
    const after = (await su.query(`select ${cols} from public.worker_settings`)).rows;
    ok(JSON.stringify(after) === JSON.stringify(before) && after[0].paused === true && after[0].m === '300.00',
      'replay over a stopped server with its own caps (300 / 2.50 / 1.25 / 3): row unchanged, still paused', { before, after });
    await su.query(`delete from public.worker_settings`);   // a base without the row: the server makes nothing
    await su.query(schema);
    const born = (await su.query(`select ${cols} from public.worker_settings`)).rows;
    ok(born.length === 1 && born[0].paused === true && born[0].m === '780.00',
      'replay over a base without the row: the row comes back paused (the stopped server stays stopped)', born);
    await su.query(`update public.worker_settings set paused = $1, month_cap_usd = $2, account_day_cap_usd = $3,
                    video_cap_usd = $4, max_attempts = $5`, [kept.paused, kept.month_cap_usd, kept.account_day_cap_usd, kept.video_cap_usd, kept.max_attempts]);
  }

  // ---- 19. S1b: the glossary write in one piece (glossary_put, worker_glossary_put) ---------------------------------
  {   // a block: its names are its own
  await clean();
  await su.query(`update public.worker_settings set paused = false`);
  const G = await fresh('g1');
  const gput = async (k, theme, d) => (await user(k, 'select public.glossary_put($1, $2::jsonb) as r', [theme, JSON.stringify(d)]))[0].r;
  const wput = (req, att, theme, d, c = {}, claims = W) => worker('worker_glossary_put', [req, att, theme, JSON.stringify(d), JSON.stringify(c)], claims);
  const at = async slug => (await su.query(`select to_jsonb(updated_at) #>> '{}' t from public.sheets where user_id = $1 and slug = $2`, [G, slug])).rows[0]?.t;
  const republish = (slug, html) => su.query(`update public.sheets set html = $3 where user_id = $1 and slug = $2`, [G, slug, html]);
  const words = async () => (await su.query(`select term, forms, sheets from public.glossary_words where user_id = $1 order by lower(term)`, [G])).rows;
  const linked = async slug => (await words()).filter(x => x.sheets.some(i => i.slug === slug)).map(x => x.term);
  const passAt = async slug => (await su.query(`select to_jsonb(sheet_updated_at) #>> '{}' t from public.glossary_passes where user_id = $1 and slug = $2`, [G, slug])).rows[0]?.t;
  const term = (t, slug, quote, extra = {}) => ({ term: t, sense: null, forms: [t], definition: 'A word of ' + t + '.', confidence: 'sure', sheets: [{ slug, quote, where: 'text' }], ...extra });
  const gmake = async html => {   // one video of g1 published by the worker: its request, attempt and sheet
    const req = await addReq(G, 'https://www.tiktok.com/@g/video/' + uuid().slice(0, 8));
    const a = uuid(); const c = await worker('worker_claim', [a, 300, []]);
    const slug = 'kite-' + a.slice(0, 8);
    await worker('worker_publish_begin', [req, a, [slug], 1000]);
    const p = await worker('worker_publish', [req, a, doc(slug, { html }), cost]);
    return { req, a, slug, c, p };
  };
  const v1 = await gmake('<p>Il faut border fort avant le saut.</p>');
  ok(v1.c.request?.id === v1.req && v1.p.ok, 'S1b: the worker published a sheet of g1', v1.p);

  // the Mac alone: insert, record, replay unchanged
  const t1 = await at(v1.slug);
  const m1 = await gput('g1', 'strength', { notebook: 'strength', terms: [term('border', v1.slug, 'border fort')], passed: [{ slug: v1.slug, updated_at: t1 }] });
  ok(m1.ok && m1.inserted === 1 && m1.recorded === 1 && m1.stale.length === 0, 'S1b glossary_put: a new entry inserted, the sheet recorded as read', m1);
  ok(await passAt(v1.slug) === t1, 'S1b glossary_put: glossary_passes holds the date given');
  const m1b = await gput('g1', 'strength', { notebook: 'strength', terms: [term('border', v1.slug, 'border fort')], passed: [{ slug: v1.slug, updated_at: t1 }] });
  ok(m1b.ok && m1b.inserted === 0 && m1b.unchanged === 1 && m1b.removed === 0, 'S1b glossary_put replayed: unchanged, nothing written twice', m1b);

  // two passes (the Mac and the worker) with a republication between them, Mac first: the worker's reconciles
  await republish(v1.slug, '<p>Choquer vite pour ralentir.</p>');
  const t2 = await at(v1.slug);
  const s1 = await wput(v1.req, v1.a, 'strength', { notebook: 'strength', terms: [term('choquer', v1.slug, 'Choquer vite')], passed: [{ slug: v1.slug, updated_at: t2 }], checked: [{ slug: v1.slug, updated_at: t2 }] }, { usd: 0.3, calls: 1 });
  ok(s1.ok && s1.inserted === 1 && s1.removed === 1 && s1.recorded === 1, 'S1b Mac then republish then worker: the worker\'s pass takes the old word off the sheet', s1);
  ok(JSON.stringify(await linked(v1.slug)) === '["choquer"]' && await passAt(v1.slug) === t2, 'S1b: no wrong link (border off the new text), recorded at the new date', await linked(v1.slug));

  // the other order: the worker's pass on the new text first, then the Mac's pass of the old text lands: stale
  const v2 = await gmake('<p>Garde le crantage.</p>');
  const u1 = await at(v2.slug);   // the Mac reads v1 of the sheet here
  await republish(v2.slug, '<p>Le bord de fuite mord.</p>');
  const u2 = await at(v2.slug);
  const s2 = await wput(v2.req, v2.a, 'strength', { terms: [term('bord de fuite', v2.slug, 'bord de fuite mord')], passed: [{ slug: v2.slug, updated_at: u2 }], checked: [{ slug: v2.slug, updated_at: u2 }] }, { usd: 0.2 });
  ok(s2.ok && s2.inserted === 1 && s2.recorded === 1, 'S1b worker first, on the new text', s2);
  const m2 = await gput('g1', 'strength', { terms: [term('crantage', v2.slug, 'Garde le crantage')], passed: [{ slug: v2.slug, updated_at: u1 }] });
  ok(m2.ok && JSON.stringify(m2.stale) === JSON.stringify([v2.slug]) && m2.skipped === 1 && m2.inserted === 0 && m2.recorded === 0 && m2.removed === 0,
    'S1b then the Mac\'s pass of the old text: the sheet is stale, its word skipped, nothing reconciled nor recorded', m2);
  ok(JSON.stringify(await linked(v2.slug)) === '["bord de fuite"]' && await passAt(v2.slug) === u2 && !(await words()).some(x => x.term === 'crantage'),
    'S1b: no wrong link, the newer record kept', await linked(v2.slug));

  // true concurrency: a put holds its notebook; the other put and a republication of a named sheet wait for it
  const v3 = await gmake('<p>Le waterstart demande du calme.</p>');
  const x1 = await at(v3.slug);
  const mac = await conn('authenticator');
  await mac.query('begin'); await mac.query('set local role authenticated');
  await mac.query(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: G, role: 'authenticated' })]);
  const mx = (await mac.query('select public.glossary_put($1, $2::jsonb) as r', ['strength',
    JSON.stringify({ terms: [term('waterstart', v3.slug, 'Le waterstart')], passed: [{ slug: v3.slug, updated_at: x1 }] })])).rows[0].r;
  let wDone = false;
  const wBusy = wput(v3.req, v3.a, 'strength', { terms: [term('calme', v3.slug, 'du calme')], passed: [{ slug: v3.slug, updated_at: x1 }], checked: [{ slug: v3.slug, updated_at: x1 }] }, { usd: 0.1 }).then(r => { wDone = true; return r; });
  await new Promise(res => setTimeout(res, 400));
  ok(mx.ok && !wDone, 'S1b at once: while the Mac\'s put is open, the worker\'s put on the same notebook waits', { mx, wDone });
  await mac.query('commit');
  const wx = await wBusy;
  ok(wx.ok && wx.inserted === 1 && wx.recorded === 1, 'S1b at once: the worker\'s put runs after the Mac\'s commit (same text, both recorded)', wx);
  await mac.query('begin'); await mac.query('set local role authenticated');
  await mac.query(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: G, role: 'authenticated' })]);
  const my = (await mac.query('select public.glossary_put($1, $2::jsonb) as r', ['strength',
    JSON.stringify({ terms: [], passed: [{ slug: v3.slug, updated_at: x1 }] })])).rows[0].r;
  let pDone = false;
  const pub = await conn();
  const pBusy = pub.query(`update public.sheets set html = '<p>Nouveau texte.</p>' where user_id = $1 and slug = $2`, [G, v3.slug]).then(r => { pDone = true; return r; });
  await new Promise(res => setTimeout(res, 400));
  ok(my.ok && my.recorded === 1 && !pDone, 'S1b at once: while a put is open, a republication of a sheet it names waits', { my, pDone });
  await mac.query('commit'); await pBusy;
  const x2 = await at(v3.slug);
  ok(new Date(x2) > new Date(x1) && await passAt(v3.slug) === x1, 'S1b at once: the republication lands after the put: the sheet needs the pass again', { x1, x2 });

  // replay of the worker's call: the answer kept, the cost taken once, never a video
  const s1r = await wput(v1.req, v1.a, 'strength', { terms: [] }, { usd: 9 });
  ok(s1r.ok && s1r.replay === true && s1r.inserted === 1 && s1r.removed === 1, 'S1b worker_glossary_put replayed: the first answer, replay true, nothing written', s1r);
  const gl = (await su.query(`select kind, counted, usd::float u, outcome, request_id from public.processing_ledger where request_id = $1 order by kind`, [v1.req])).rows;
  ok(gl.length === 2 && gl[0].kind === 'glossary' && !gl[0].counted && gl[0].u === 0.3 && gl[0].outcome === 'published' && gl[1].kind === 'video',
    'S1b ledger: one glossary row next to the video\'s, not counted, its cost kept (not the replay\'s)', gl);
  ok((await su.query('select public.p10_used($1) n', [G])).rows[0].n === 3, 'S1b: the glossary passes count no video (3 videos, 3 counted)');
  const spend = (await su.query(`select sum(usd)::float s from public.processing_ledger where user_id = $1 and kind = 'glossary'`, [G])).rows[0].s;
  ok(Math.abs(spend - 0.6) < 1e-9, 'S1b: the passes\' cost is in the ledger, so in the month\'s spend', spend);

  // the worker before its publish, after its window, on a sheet it did not publish
  const reqE = await addReq(G, 'https://www.tiktok.com/@g/video/early');
  const aE = uuid(); await worker('worker_claim', [aE, 300, []]);
  const early = await wput(reqE, aE, 'strength', { terms: [] }, { usd: 0.1 });
  ok(early.ok === false && early.error === 'not_published' && !(await su.query(`select 1 from public.processing_ledger where request_id = $1`, [reqE])).rows.length,
    'S1b before the publish: not_published, nothing kept', early);
  const slugE = 'kite-' + aE.slice(0, 8);
  await worker('worker_publish_begin', [reqE, aE, [slugE], 1000]);
  await worker('worker_publish', [reqE, aE, doc(slugE, { html: '<p>Choquer encore.</p>' }), cost]);
  const other = await wput(reqE, aE, 'strength', { terms: [term('choquer', v1.slug, 'Choquer vite')] }, { usd: 0.1 });
  ok(other.ok === false && other.error === 'bad_doc' && /that this publish wrote/.test(other.problems.join(' ')), 'S1b: a sheet another publish wrote: bad_doc, nothing written', other);
  const v4 = await gmake('<p>Le kite à midi.</p>');
  await su.query(`update public.processing_ledger set at = now() - interval '31 minutes' where attempt = $1`, [v4.a]);
  const late = await wput(v4.req, v4.a, 'strength', { terms: [term('midi', v4.slug, 'kite à midi')], passed: [v4.slug] }, { usd: 0.15 });
  ok(late.ok === false && late.error === 'lease_lost' && !(await words()).some(x => x.term === 'midi') && !(await passAt(v4.slug)),
    'S1b expired: 30 minutes after the publish, lease_lost, nothing written, the sheet left to read', late);
  const lateRow = (await su.query(`select outcome, kind, usd::float u from public.processing_ledger where request_id = $1 and kind = 'glossary'`, [v4.req])).rows;
  ok(lateRow.length === 1 && lateRow[0].outcome === 'lost' && lateRow[0].u === 0.15, 'S1b expired: its cost still in the ledger (lost)', lateRow);
  const v5 = await gmake('<p>Le kite à midi.</p>');
  await su.query(`update public.requests set status = 'queued' where id = $1`, [v5.req]);
  const moved = await wput(v5.req, v5.a, 'strength', { terms: [term('midi', v5.slug, 'kite à midi')] }, {});
  ok(moved.ok === false && moved.error === 'lease_lost', 'S1b: a request no longer done (queued again by its user): lease_lost', moved);
  await su.query(`update public.requests set status = 'done' where id in ($1, $2)`, [v4.req, v5.req]);

  // keys and roles
  ok(/^42501 worker: unknown or revoked key/.test(await err(() => wput(v1.req, v1.a, 'strength', { terms: [] }, {}, { role: 'reelbook_worker', kid: 'nope-nope-1' }))),
    'S1b worker_glossary_put with an unknown kid: 42501');
  ok((await wput(v1.req, uuid(), 'strength', { terms: [] })).error === 'bad_attempt', 'S1b worker_glossary_put: an attempt that is not the request\'s: bad_attempt');
  ok(/^42501 permission denied/.test(await err(() => user('g1', 'select public.worker_glossary_put($1, $2, $3, $4)', [v1.req, v1.a, 'strength', '{}']))), 'S1b authenticated cannot call worker_glossary_put');
  ok(/^42501 permission denied/.test(await err(() => as(w, {}, 'anon', `select public.glossary_put('strength', '{}')`))), 'S1b anon cannot call glossary_put');
  ok(/^42501 permission denied/.test(await err(() => as(w, W, 'reelbook_worker', `select public.glossary_put('strength', '{}')`))), 'S1b the worker cannot call glossary_put');
  ok(/^42501 permission denied/.test(await err(() => as(w, W, 'reelbook_worker', `select public.p10_gl_write($1, 'strength', '{}', null)`, [G]))), 'S1b the worker cannot call p10_gl_write');

  // the account's own notebook and sheets only; the checks; a merge that would store a quote without a form
  ok((await gput('a', 'nope', { terms: [] })).error === 'no_notebook', 'S1b glossary_put: a notebook that is not the account\'s: no_notebook');
  const foreign = await gput('a', 'strength', { terms: [term('border', v1.slug, 'border fort')] });
  ok(foreign.error === 'bad_doc' && /is not a sheet of this notebook/.test(foreign.problems[0]), 'S1b glossary_put: another account\'s sheet: bad_doc', foreign);
  const bad = await gput('g1', 'strength', { terms: [{ term: ' ', forms: [], confidence: 'maybe', doubt: 'x', sheets: [{ slug: v1.slug, quote: 'zzz', where: 'nowhere' }] }],
    passed: [{ slug: v1.slug, updated_at: '2026-01-01' }] });
  ok(bad.error === 'bad_doc' && bad.problems.length >= 5, 'S1b glossary_put: every problem at once, nothing written', bad.problems);
  await su.query(`insert into public.glossary_words (user_id, theme, term, forms, definition, confidence, sheets)
                  values ($1, 'strength', 'bord', '["bord"]', 'x', 'sure', $2)`, [G, JSON.stringify([{ slug: v2.slug, quote: 'zzz', where: 'text' }])]);
  const before = JSON.stringify(await words());
  const merge = await gput('g1', 'strength', { terms: [term('bord', v3.slug, 'Nouveau', { forms: ['nouveau'] })] });
  ok(merge.error === 'bad_merge' && JSON.stringify(await words()) === before, 'S1b glossary_put: a merge that would keep a quote without a form: bad_merge, nothing written', merge);
  const rep = await gput('g1', 'strength', { replace: true, terms: [term('bord', v3.slug, 'Nouveau', { forms: ['nouveau'] })] });
  ok(rep.ok && rep.updated === 1 && JSON.stringify((await words()).find(x => x.term === 'bord').sheets) === JSON.stringify([{ slug: v3.slug, quote: 'Nouveau', where: 'text' }]),
    'S1b glossary_put with replace: the entry overwritten', rep);

  // ---- 19b. Codex pass 1 (PR #161) --------------------------------------------------------------------------------
  const ledgerOf = async req => (await su.query(`select attempt, kind, outcome, reason, usd::float u, answer from public.processing_ledger
                                                  where request_id = $1 order by kind, at`, [req])).rows;
  const word = async t => (await su.query(`select term, forms, sheets, photo from public.glossary_words where user_id = $1 and theme = 'strength' and term = $2`, [G, t])).rows[0];
  // 3149: an old --replace, its sheet A stale and B fresh, keeps the association a newer pass stored for A
  const pA = await gmake('<p>Le lof avant tout.</p>'), pB = await gmake('<p>Encore du lof ici.</p>');
  const a0 = await at(pA.slug), b0 = await at(pB.slug);
  await republish(pA.slug, '<p>Lofer doucement : le lof revient.</p>');
  const a1 = await at(pA.slug);
  const recent = await gput('g1', 'strength', { terms: [term('lof', pA.slug, 'le lof revient')], passed: [{ slug: pA.slug, updated_at: a1 }] });
  const oldRep = await gput('g1', 'strength', { replace: true, terms: [term('lof', pA.slug, 'Le lof avant', { sheets: [{ slug: pA.slug, quote: 'Le lof avant', where: 'text' }, { slug: pB.slug, quote: 'du lof ici', where: 'text' }] })],
    passed: [{ slug: pA.slug, updated_at: a0 }, { slug: pB.slug, updated_at: b0 }] });
  const lof = await word('lof');
  ok(recent.ok && oldRep.ok && JSON.stringify(oldRep.stale) === JSON.stringify([pA.slug]) && lof.sheets.length === 2
     && lof.sheets.some(i => i.slug === pA.slug && i.quote === 'le lof revient') && lof.sheets.some(i => i.slug === pB.slug && i.quote === 'du lof ici'),
    'S1b Codex 3149: an old --replace with A stale keeps the item a newer pass stored for A (and writes B\'s)', { oldRep, lof });
  // 3120: a new word's photo from a stale sheet is not written; with --replace the stored photo is kept
  const ph = await gput('g1', 'strength', { terms: [term('aileron', pA.slug, 'Le lof avant', { forms: ['lof'], sheets: [{ slug: pA.slug, quote: 'Le lof avant', where: 'text' }, { slug: pB.slug, quote: 'du lof ici', where: 'text' }],
    photo: { slug: pA.slug, file: 'img/01-old.jpg' } })], passed: [{ slug: pA.slug, updated_at: a0 }, { slug: pB.slug, updated_at: b0 }] });
  ok(ph.ok && ph.inserted === 1 && (await word('aileron')).photo === null, 'S1b Codex 3120: a new word\'s photo from a stale sheet: not written', { ph, w: await word('aileron') });
  await su.query(`update public.glossary_words set photo = $2 where user_id = $1 and term = 'aileron'`, [G, JSON.stringify({ slug: pB.slug, file: '01-b.jpg' })]);
  const phr = await gput('g1', 'strength', { replace: true, terms: [term('aileron', pB.slug, 'du lof ici', { forms: ['lof'], photo: { slug: pA.slug, file: 'img/01-old.jpg' } })],
    passed: [{ slug: pA.slug, updated_at: a0 }, { slug: pB.slug, updated_at: b0 }] });
  ok(phr.ok && (await word('aileron')).photo?.slug === pB.slug && (await word('aileron')).photo?.file === '01-b.jpg',
    'S1b Codex 3120: --replace with a photo from a stale sheet keeps the stored photo', { phr, w: await word('aileron') });
  const lofNow = JSON.stringify(await word('lof'));
  const keptBad = await gput('g1', 'strength', { replace: true, terms: [term('lof', pB.slug, 'du lof ici', { forms: ['du lof'] })],
    passed: [{ slug: pA.slug, updated_at: a0 }, { slug: pB.slug, updated_at: b0 }] });
  ok(keptBad.error === 'bad_merge' && /published again since the pass read it, so kept/.test(keptBad.problems.join(' ')) && JSON.stringify(await word('lof')) === lofNow,
    'S1b Codex 3149: --replace whose new forms are not in the item kept for a stale sheet: bad_merge, nothing written', keptBad);
  // 1644 (the function's side): "checked", the versions the quotes were checked on, even without "passed"
  const chk = await gput('g1', 'strength', { terms: [term('lofer', pA.slug, 'Le lof avant', { forms: ['lof'] })], checked: [{ slug: pA.slug, updated_at: a0 }] });
  ok(chk.ok && chk.inserted === 0 && chk.skipped === 1 && JSON.stringify(chk.stale) === JSON.stringify([pA.slug]) && !(await word('lofer')),
    'S1b Codex 1644: without passed, an item checked on an older version of its sheet is not written', chk);
  const chk2 = await gput('g1', 'strength', { terms: [term('lofer', pA.slug, 'Lofer doucement')], checked: [{ slug: pA.slug, updated_at: a1 }] });
  ok(chk2.ok && chk2.inserted === 1 && chk2.recorded === 0, 'S1b Codex 1644: checked on the current version: written, nothing recorded', chk2);
  const chk3 = await gput('g1', 'strength', { terms: [], checked: [{ slug: pA.slug, updated_at: '2099-01-01T00:00:00Z' }, { slug: 'nope', updated_at: a1 }, 7] });
  ok(chk3.error === 'bad_doc' && chk3.problems.length === 3, 'S1b: checked is checked as passed is (shape, sheet, date)', chk3);

  // 3242: the same attempt sent twice at once: the second waits, then gets the first's answer; the pass runs once
  const pC = await gmake('<p>Un jibe propre.</p>');
  const wk = await conn('authenticator');
  await wk.query('begin'); await wk.query('set local role reelbook_worker');
  await wk.query(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify(W)]);
  const jdoc = { terms: [term('jibe', pC.slug, 'Un jibe')], passed: [{ slug: pC.slug, updated_at: await at(pC.slug) }], checked: [{ slug: pC.slug, updated_at: await at(pC.slug) }] };
  const j1 = (await wk.query('select public.worker_glossary_put($1, $2, $3, $4, $5) as r', [pC.req, pC.a, 'strength', JSON.stringify(jdoc), JSON.stringify({ usd: 0.2 })])).rows[0].r;
  let j2Done = false;
  const j2p = wput(pC.req, pC.a, 'strength', jdoc, { usd: 0.7 }).then(r => { j2Done = true; return r; });
  await new Promise(res => setTimeout(res, 400));
  const j2Early = j2Done;
  await wk.query('commit');
  const j2 = await j2p;
  const jl = (await ledgerOf(pC.req)).filter(x => x.kind === 'glossary');
  ok(j1.inserted === 1 && !j2Early && j2.replay === true && j2.inserted === 1 && jl.length === 1 && jl[0].answer.inserted === 1 && jl[0].u === 0.2,
    'S1b Codex 3242: a concurrent replay of the attempt waits, then gets the first answer (the pass ran once, its cost once)', { j1, j2, j2Early, jl });

  // 3259: only the sheets this publish wrote: never an exercise added to its session after the publish
  const reqS = await addReq(G, 'https://www.tiktok.com/@g/video/' + uuid().slice(0, 8));
  const aS = uuid(); await worker('worker_claim', [aS, 300, []]);
  const slugS = 'kite-' + aS.slice(0, 8);
  await worker('worker_publish_begin', [reqS, aS, [slugS], 1000]);
  const pubS = await worker('worker_publish', [reqS, aS, { ...doc(slugS, { html: '<p>Un saut.</p>' }), session: { slug: 'ses-' + aS.slice(0, 8), theme: 'strength', title: 'S', items: [{ slug: slugS }] } }, cost]);
  await su.query(`update public.sessions set items = items || $3::jsonb where user_id = $1 and slug = $2`, [G, 'ses-' + aS.slice(0, 8), JSON.stringify([{ slug: v1.slug }])]);
  const v1Before = JSON.stringify(await linked(v1.slug));
  const added = await wput(reqS, aS, 'strength', { terms: [], passed: [{ slug: v1.slug, updated_at: await at(v1.slug) }] });
  ok(pubS.ok && added.error === 'bad_doc' && JSON.stringify(await linked(v1.slug)) === v1Before,
    'S1b Codex 3259: an exercise added to the session after the publish is not this publish\'s: bad_doc, nothing reconciled', { pubS, added });

  // 3264: the notebook must be one this publish wrote in, a term without sheets included
  await su.query(`insert into public.user_themes (user_id, id, title) values ($1, 'kitesurf', 'Kitesurf') on conflict do nothing`, [G]);
  const nb = await wput(pC.req, pC.a, 'kitesurf', { terms: [{ ...term('hors', pC.slug, 'x'), sheets: [] }] });
  ok(nb.ok === false && nb.error === 'bad_doc' && !(await su.query(`select 1 from public.glossary_words where user_id = $1 and theme = 'kitesurf'`, [G])).rows.length,
    'S1b Codex 3264: a notebook this publish did not write in: bad_doc, no word inserted there', nb);

  // 3236: one publish in two technique notebooks: one pass per notebook (the replay key is the attempt and the notebook)
  const req2 = await addReq(G, 'https://www.tiktok.com/@g/video/' + uuid().slice(0, 8));
  const a2 = uuid(); await worker('worker_claim', [a2, 300, []]);
  const s2a = 'kite-a' + a2.slice(0, 6), s2b = 'kite-b' + a2.slice(0, 6);
  await worker('worker_publish_begin', [req2, a2, [s2a, s2b], 1000]);
  const pub2 = await worker('worker_publish', [req2, a2, { sheets: [doc(s2a, { html: '<p>Un squat.</p>' }).sheets[0], doc(s2b, { theme: 'kitesurf', html: '<p>Un bord.</p>' }).sheets[0]] }, cost]);
  const n1 = await wput(req2, a2, 'strength', { terms: [term('squat', s2a, 'Un squat')], passed: [s2a], checked: (pub2.sheets || []).filter(x => x.slug === s2a) }, { usd: 0.1 });
  const n2 = await wput(req2, a2, 'kitesurf', { terms: [term('bord', s2b, 'Un bord')], passed: [s2b], checked: (pub2.sheets || []).filter(x => x.slug === s2b) }, { usd: 0.1 });
  const n2r = await wput(req2, a2, 'kitesurf', { terms: [] }, { usd: 0.1 });
  ok(pub2.ok && n1.ok && n1.inserted === 1 && n2.ok && !n2.replay && n2.inserted === 1 && n2r.replay === true && n2r.inserted === 1
     && (await ledgerOf(req2)).filter(x => x.kind === 'glossary').length === 2,
    'S1b Codex 3236: a publish in two notebooks takes one pass per notebook, each replayed on its own', { pub2, n1, n2, n2r });

  // 3235: a glossary row of the ledger is not an attempt of the request
  const gRow = (await ledgerOf(v1.req)).find(x => x.kind === 'glossary').attempt;
  const nRows = (await ledgerOf(v1.req)).length;
  const fake = await wput(v1.req, gRow, 'strength', { terms: [] }, { usd: 5 });
  ok(fake.error === 'bad_attempt' && (await ledgerOf(v1.req)).length === nRows, 'S1b Codex 3235: a glossary row\'s id as the attempt: bad_attempt, no row, no cost', fake);

  // 3267: a late glossary call after needs_computer: the Mac still gets the link
  const reqM = await addReq(G, 'https://www.instagram.com/reel/' + uuid().slice(0, 8));
  const aM = uuid(); await worker('worker_claim', [aM, 300, []]);
  await worker('worker_settle', [reqM, aM, 'error', 'needs_computer', 'Instagram asked for a sign-in', null, { usd: 0.01 }]);
  await new Promise(res => setTimeout(res, 20));
  const lateM = await wput(reqM, aM, 'strength', { terms: [] }, { usd: 0.05 });
  ok(lateM.error === 'lease_lost' && (await su.query('select public.p10_to_computer($1) b', [reqM])).rows[0].b === true,
    'S1b Codex 3267: a glossary row after needs_computer: the routing still reads the video\'s outcome', { lateM, rows: await ledgerOf(reqM) });

  // 3248: the request deleted while its lease is live: lease_lost, the cost kept
  const reqD = await addReq(G, 'https://www.tiktok.com/@g/video/' + uuid().slice(0, 8));
  const aD = uuid(); await worker('worker_claim', [aD, 300, []]);
  await su.query('delete from public.requests where id = $1', [reqD]);
  const del = await wput(reqD, aD, 'strength', { terms: [] }, { usd: 0.25 });
  const delRow = (await ledgerOf(reqD)).filter(x => x.kind === 'glossary');
  ok(del.error === 'lease_lost' && delRow.length === 1 && delRow[0].outcome === 'lost' && delRow[0].u === 0.25,
    'S1b Codex 3248: the request deleted during its lease: lease_lost, the cost kept (lost)', { del, delRow });
  await su.query('update public.request_claims set lease_until = null where request_id = $1', [reqD]);

  // ---- 19c. Codex pass 2 (PR #161) --------------------------------------------------------------------------------
  // 3023: the worker reads A at T1, the Mac publishes A again at T2 and records its word, then the worker's pass of T1
  // lands with passed and no checked (it found no word on A): before, A was taken as read at T2 and the Mac's word removed
  const q1 = await gmake('<p>Un saut regulier.</p>');
  ok(q1.p.sheets?.length === 1 && q1.p.sheets[0].slug === q1.slug && q1.p.sheets[0].updated_at === await at(q1.slug),
    'S1b Codex 3023: worker_publish answers the version of each sheet it wrote', q1.p);
  await republish(q1.slug, '<p>Un saut avec du pop.</p>');
  const q1t2 = await at(q1.slug);
  const qm = await gput('g1', 'strength', { terms: [term('pop', q1.slug, 'du pop')], passed: [{ slug: q1.slug, updated_at: q1t2 }] });
  const qNo = await wput(q1.req, q1.a, 'strength', { terms: [], passed: [q1.slug] }, { usd: 0.1 });
  ok(qm.ok && qNo.ok === false && qNo.error === 'bad_doc' && /checked: '[^']+' is missing/.test((qNo.problems || []).join(' '))
     && JSON.stringify(await linked(q1.slug)) === '["pop"]' && await passAt(q1.slug) === q1t2,
    'S1b Codex 3023: a worker pass without checked for a sheet of passed: bad_doc, the Mac\'s word and record kept', { qm, qNo });
  const q2 = await gmake('<p>Un saut regulier.</p>');
  const q2t1 = await at(q2.slug);
  await republish(q2.slug, '<p>Un saut avec du pop.</p>');
  const q2t2 = await at(q2.slug);
  await gput('g1', 'strength', { terms: [term('pop', q2.slug, 'du pop')], passed: [{ slug: q2.slug, updated_at: q2t2 }] });
  const qOk = await wput(q2.req, q2.a, 'strength', { terms: [term('regulier', q2.slug, 'saut regulier')], passed: [q2.slug], checked: [{ slug: q2.slug, updated_at: q2t1 }] }, { usd: 0.1 });
  ok(qOk.ok && JSON.stringify(qOk.stale) === JSON.stringify([q2.slug]) && qOk.skipped === 1 && qOk.recorded === 0 && qOk.removed === 0
     && await passAt(q2.slug) === q2t2 && JSON.stringify(await linked(q2.slug)) === '["pop"]',
    'S1b Codex 3023: with checked at the version it read, the sheet is stale: nothing written, reconciled nor recorded', qOk);
  const q6 = await gmake('<p>Un carve net.</p>');
  const q6n = await wput(q6.req, q6.a, 'strength', { terms: [term('carve', q6.slug, 'Un carve')] }, { usd: 0.1 });
  ok(q6n.error === 'bad_doc' && /checked: '[^']+' is missing/.test(q6n.problems.join(' ')) && !(await linked(q6.slug)).length,
    'S1b Codex 3023: a sheet an item names, without its checked: bad_doc', q6n);

  // 3002: the sheet deleted then made again under the same slug: not the sheet this publish wrote
  const q3 = await gmake('<p>Une transition.</p>');
  await su.query('delete from public.sheets where user_id = $1 and slug = $2', [G, q3.slug]);
  await su.query(`insert into public.sheets (user_id, slug, theme, "group", title, html) values ($1, $2, 'strength', 'Legs', 'New', '<p>Une transition neuve.</p>')`, [G, q3.slug]);
  const q3t = await at(q3.slug);
  const q3w = await wput(q3.req, q3.a, 'strength', { terms: [term('transition', q3.slug, 'Une transition')], passed: [q3.slug], checked: [{ slug: q3.slug, updated_at: q3t }] }, { usd: 0.1 });
  ok(q3w.error === 'bad_doc' && /that this publish wrote/.test(q3w.problems.join(' ')) && !(await linked(q3.slug)).length && !(await passAt(q3.slug)),
    'S1b Codex 3002: a sheet deleted then made again under the same slug: bad_doc, nothing written nor recorded', q3w);

  // 3201: --replace, the stored photo from A (stale), the file's photo from B (fresh): the stored one stays
  await su.query(`update public.glossary_words set photo = $2 where user_id = $1 and term = 'aileron'`, [G, JSON.stringify({ slug: pA.slug, file: '01-a.jpg' })]);
  // (the file's photo is B's card: a photo of B's published version, Codex 3197)
  const bCard = (await su.query(`select thumbnail from public.sheets where user_id = $1 and slug = $2`, [G, pB.slug])).rows[0].thumbnail;
  const ph2 = await gput('g1', 'strength', { replace: true, terms: [term('aileron', pB.slug, 'du lof ici', { forms: ['lof'], photo: { slug: pB.slug, file: bCard } })],
    passed: [{ slug: pA.slug, updated_at: a0 }, { slug: pB.slug, updated_at: b0 }] });
  const ail = await word('aileron');
  ok(ph2.ok && ail.photo?.slug === pA.slug && ail.photo?.file === '01-a.jpg',
    'S1b Codex 3201: --replace with A stale keeps A\'s stored photo over the photo the file gives from B', { ph2, ail });

  // 3310: the glossary key of an attempt taken by a video attempt: never replayed nor charged
  const q4 = await gmake('<p>Un bord.</p>');
  const gid = (await su.query(`select md5('reelbook glossary ' || $1 || '/strength')::uuid::text g`, [q4.a])).rows[0].g;
  const reqV = await addReq(G, 'https://www.tiktok.com/@g/video/' + uuid().slice(0, 8));
  const cV = await worker('worker_claim', [gid, 300, []]);
  const sV = 'kite-' + gid.slice(0, 8);
  await worker('worker_publish_begin', [reqV, gid, [sV], 1000]);
  const pV = await worker('worker_publish', [reqV, gid, doc(sV, { html: '<p>Une video.</p>' }), cost]);
  const vRow = JSON.stringify(await ledgerOf(reqV));
  const q4w = await wput(q4.req, q4.a, 'strength', { terms: [], passed: [q4.slug], checked: q4.p.sheets || [] }, { usd: 3 });
  ok(cV.request?.id === reqV && pV.ok && q4w.ok === false && q4w.error === 'bad_attempt' && !q4w.replay && JSON.stringify(await ledgerOf(reqV)) === vRow
     && !(await ledgerOf(q4.req)).some(x => x.kind === 'glossary'),
    'S1b Codex 3310: a video row under the pass\'s key: bad_attempt, its answer never sent back, its cost untouched', { q4w, pV });

  // 3338: notebooks the publish did not write in: refused with no cost, whatever the name; a lost window keeps one cost
  const q5 = await gmake('<p>Un carve propre.</p>');
  const r1 = await wput(q5.req, q5.a, 'yoga', { terms: [] }, { usd: 0.5 });
  const r2 = await wput(q5.req, q5.a, 'nope-x', { terms: [] }, { usd: 0.5 });
  ok(r1.error === 'bad_doc' && r2.error === 'bad_doc' && !(await ledgerOf(q5.req)).some(x => x.kind === 'glossary'),
    'S1b Codex 3338: two wrong notebook names: bad_doc, no glossary row, no cost', { r1, r2 });
  const reqD2 = await addReq(G, 'https://www.tiktok.com/@g/video/' + uuid().slice(0, 8));
  const aD2 = uuid(); await worker('worker_claim', [aD2, 300, []]);
  await su.query('delete from public.requests where id = $1', [reqD2]);
  const d1 = await wput(reqD2, aD2, 'strength', { terms: [] }, { usd: 0.25 });
  const d2 = await wput(reqD2, aD2, 'kitesurf', { terms: [] }, { usd: 0.25 });
  const dRows = (await ledgerOf(reqD2)).filter(x => x.kind === 'glossary');
  ok(d1.error === 'lease_lost' && d2.error === 'lease_lost' && dRows.length === 1 && dRows[0].u === 0.25,
    'S1b Codex 3338: a lost window, its notebooks unknown: one cost kept whatever the names', { d1, d2, dRows });
  await su.query('update public.request_claims set lease_until = null where request_id = $1', [reqD2]);

  // 2979: 10 000 entries at most, and the refusal says what to do
  const many = n => Array.from({ length: n }, (_, k) => ({ ...term('mot' + k, v1.slug, 'x'), sheets: [] }));
  const t0 = Date.now();
  const b1 = await gput('g1', 'kitesurf', { terms: many(10000) });
  const ms = Date.now() - t0;
  ok(b1.ok && b1.inserted === 10000 && ms < 8000, 'S1b Codex 2979: a file of 10 000 new entries (the old CLI took 2 000 and more) goes through, well within the 8 s of a signed-in call', { b1, ms });
  const dup = await gput('g1', 'kitesurf', { terms: [...many(3), { ...term('MOT1', v1.slug, 'x'), sheets: [] }, { ...term('mot0', v1.slug, 'x'), sheets: [] }] });
  ok(dup.error === 'bad_doc' && JSON.stringify(dup.problems) === JSON.stringify(['terms[3] « MOT1 »: same term and sense as terms[1]', 'terms[4] « mot0 »: same term and sense as terms[0]']),
    'S1b: an entry with the term and sense of an earlier one (case ignored) is said with the earlier one\'s index', dup);
  const b2 = await gput('g1', 'kitesurf', { terms: many(10001) });
  ok(b2.error === 'bad_doc' && /10001 entries.*10 000 entries .*splits it itself, with or without --replace.*never one entry in two parts/.test(b2.problems[0]),
    'S1b Codex 2979: 10 001 entries: refused, with what to do', b2);
  await su.query(`delete from public.glossary_words where user_id = $1 and theme = 'kitesurf' and term like 'mot%'`, [G]);

  // attention 2926: the SQL normalization against rb.py's _squash (Python's Unicode rules) on a French case with
  // no-break spaces; the expected string is what rb.py's _squash gives (tests/rb-glossary.test.py checks the same)
  // under the database's collation, and under "C" (a hosted database may have no Unicode rules: the function's input
  // collation is the caller's, so "C" stands for it here)
  const SQ = '  Le Bord\u00a0de\u202ffuite\u2009mord ÉTARQUER\u3000';
  const sq = (await su.query('select public.p10_gl_squash($1) s, public.p10_gl_squash($1 collate "C") c, public.p10_gl_clean($1 collate "C") k', [SQ])).rows[0];
  ok(sq.s === 'le bord de fuite mord étarquer' && sq.c === sq.s, 'S1b Codex 2926: the SQL normalization is rb.py\'s on no-break spaces and accented capitals, whatever the collation', sq);
  ok(sq.k === 'Le Bord\u00a0de\u202ffuite\u2009mord ÉTARQUER', 'S1b Codex 2926: p10_gl_clean strips Unicode spaces as Python\'s strip(), whatever the collation', sq.k);
  const nbsp = await gput('g1', 'strength', { terms: [term('bord de fuite', v2.slug, 'Le bord\u00a0de\u202ffuite mord'), term('Étarquer', v2.slug, 'ÉTARQUER la voile', { forms: ['étarquer'] })] });
  ok(nbsp.ok, 'S1b Codex 2926: a quote with no-break spaces holds the form « bord de fuite »', nbsp);

  // ---- 19d. Codex pass 3 (PR #161) --------------------------------------------------------------------------------
  // 3228, 2938: this database is under "C" (made so at the top), where lower() leaves « É » and « Č » as they are; the
  // keys and the forms are compared with ICU's lower case (und-x-icu), as rb.py's Python
  const coll = (await su.query(`select datcollate c, lower('ÉČ') l, public.p10_gl_squash('La ČINKA') sq,
       (select count(*)::int from pg_collation where collname = 'und-x-icu' and collprovider = 'i') icu
     from pg_database where datname = current_database()`)).rows[0];
  ok(coll.c === 'C' && coll.l === 'ÉČ' && coll.icu === 1 && coll.sq === 'la činka',
    'S1b Codex 3228: the bench runs under "C" (lower() leaves É and Č), und-x-icu is there and p10_gl_squash uses it', coll);
  const ec = await gmake('<p>Une étrave qui mord. La ČINKA du pied.</p>');
  const ect = await at(ec.slug);
  // an older rb.py wrote « Étrave » itself (a no-break space after it), as the account: the index runs as that role
  await user('g1', `insert into public.glossary_words (user_id, theme, term, forms, definition, confidence, sheets)
                    values ($1, 'strength', $2, '["Étrave"]', 'La proue.', 'sure', '[]')`, [G, 'Étrave ']);
  const et = await gput('g1', 'strength', { terms: [term('étrave', ec.slug, 'Une étrave qui mord')], passed: [{ slug: ec.slug, updated_at: ect }] });
  const etRows = (await su.query(`select term, sheets from public.glossary_words where user_id = $1 and theme = 'strength'
                                    and public.p10_gl_key(term) = 'étrave'`, [G])).rows;
  ok(et.ok && et.inserted === 0 && et.updated === 1 && etRows.length === 1 && etRows[0].sheets.length === 1,
    'S1b Codex 3228: « Étrave\\u00a0 » stored, « étrave » sent under "C": the same entry, merged, one row', { et, etRows });
  const etDup = await err(() => user('g1', `insert into public.glossary_words (user_id, theme, term, forms, definition, confidence)
                                             values ($1, 'strength', 'ÉTRAVE', '[]', 'x', 'sure')`, [G]));
  ok(/^23505 /.test(etDup || ''), 'S1b Codex 3228: an older rb.py inserting « ÉTRAVE » itself under "C": refused by the index (23505)', etDup);
  const ck = await gput('g1', 'strength', { terms: [term('činka', ec.slug, 'La ČINKA du pied')] });
  ok(ck.ok && ck.inserted === 1, 'S1b Codex 2938: the form « činka » in the quote « La ČINKA du pied » under "C": written', ck);
  const ckDup = await gput('g1', 'strength', { terms: [term('ČINKA', ec.slug, 'ČINKA'), term('činka ', ec.slug, 'činka')] });
  ok(ckDup.error === 'bad_doc' && /terms\[1\].*same term and sense as terms\[0\]/.test(ckDup.problems.join(' ')),
    'S1b Codex 3228: « ČINKA » and « činka » in one file: the same word twice', ckDup);

  // 3197: a word's photo is a file of its sheet's published version, its html or its card; else bad_doc
  await su.query(`insert into public.sheets (user_id, slug, theme, "group", title, html, thumbnail) values ($1, 'ph-sheet', 'strength', 'Legs', 'Ph',
     '<p>Le pied avant.</p><figure><img src="img/02-new.jpg" alt="Le pied"></figure>', 'img/thumb.jpg')`, [G]);
  const phOld = await gput('g1', 'strength', { terms: [term('pied', 'ph-sheet', 'Le pied avant', { photo: { slug: 'ph-sheet', file: 'img/01-old.jpg' } })] });
  ok(phOld.error === 'bad_doc' && /'01-old\.jpg' is not a photo of the published version of sheet 'ph-sheet'/.test(phOld.problems.join(' ')) && !(await word('pied')),
    'S1b Codex 3197: an old photo left in the sheet\'s folder, out of its html: bad_doc, nothing written', phOld);
  const phNew = await gput('g1', 'strength', { terms: [term('pied', 'ph-sheet', 'Le pied avant', { photo: { slug: 'ph-sheet', file: 'img/02-new.jpg' } })] });
  ok(phNew.ok && (await word('pied')).photo?.file === '02-new.jpg', 'S1b Codex 3197: a photo its html shows: written', phNew);
  const phCard = await gput('g1', 'strength', { replace: true, terms: [term('pied', 'ph-sheet', 'Le pied avant', { photo: { slug: 'ph-sheet', file: 'thumb.jpg' } })] });
  ok(phCard.ok && (await word('pied')).photo?.file === 'thumb.jpg', 'S1b Codex 3197: its card (thumbnail): written', phCard);

  // 3373: a worker's pass refused for its file (too large, or wrong) keeps nothing: the corrected pass of the same
  // attempt and notebook is read; its cost is kept once, with the pass accepted
  const rf = await gmake('<p>Un largue rapide.</p>');
  const rft = await at(rf.slug);
  const rfBig = await wput(rf.req, rf.a, 'strength', { terms: many(10001) }, { usd: 0.2 });
  const rfBad = await wput(rf.req, rf.a, 'strength', { terms: [term('largue', rf.slug, 'Un largue', { photo: { slug: rf.slug, file: 'img/zz-old.jpg' } })],
    passed: [rf.slug], checked: [{ slug: rf.slug, updated_at: rft }] }, { usd: 0.2 });
  const rfRows0 = (await ledgerOf(rf.req)).filter(r => r.kind === 'glossary');
  const rfOk = await wput(rf.req, rf.a, 'strength', { terms: [term('largue', rf.slug, 'Un largue')], passed: [rf.slug], checked: [{ slug: rf.slug, updated_at: rft }] }, { usd: 0.2 });
  const rfRe = await wput(rf.req, rf.a, 'strength', { terms: [] }, { usd: 0.2 });
  const rfRows = (await ledgerOf(rf.req)).filter(r => r.kind === 'glossary');
  ok(rfBig.error === 'bad_doc' && rfBad.error === 'bad_doc' && /not a photo of the published version/.test(rfBad.problems.join(' ')) && rfRows0.length === 0
     && rfOk.ok && rfOk.inserted === 1 && rfOk.recorded === 1 && rfRe.replay === true && rfRe.inserted === 1
     && rfRows.length === 1 && rfRows[0].u === 0.2 && rfRows[0].outcome === 'published',
    'S1b Codex 3373: too large, then wrong (bad_doc, no row, no cost), then the corrected pass of the same attempt: written, its cost once, replayed after',
    { rfBig: rfBig.error, rfBad, rfRows0, rfOk, rfRe, rfRows });

  // attention (run.mjs:1386): 10 000 entries, each already on 10 sheets of 200 and given again on 10 (5 of them new),
  // every sheet in "passed" and "checked" (200 reconciled): the merge of the item lists and the reconciliation, timed
  await su.query(`insert into public.user_themes (user_id, id, title) values ($1, 'perf', 'Perf')`, [G]);
  await su.query(`insert into public.sheets (user_id, slug, theme, "group", title, html)
                  select $1, 'pf-' || n, 'perf', 'G', 'P' || n, '<p>x</p>' from generate_series(0, 199) n`, [G]);
  await su.query(`insert into public.glossary_words (user_id, theme, term, forms, definition, confidence, sheets)
     select $1, 'perf', 'mot' || k, jsonb_build_array('mot' || k), 'A word.', 'sure',
            (select jsonb_agg(jsonb_build_object('slug', 'pf-' || ((k + j) % 200), 'quote', 'le mot' || k || ' ici', 'where', 'text') order by j)
               from generate_series(0, 9) j)
       from generate_series(0, 9999) k`, [G]);
  const pfAt = (await su.query(`select slug, to_jsonb(updated_at) #>> '{}' t from public.sheets where user_id = $1 and theme = 'perf' order by slug`, [G])).rows;
  const pfDoc = { terms: Array.from({ length: 10000 }, (_, k) => ({ term: 'mot' + k, sense: null, forms: ['mot' + k], definition: 'A word.', confidence: 'sure',
      sheets: Array.from({ length: 10 }, (_, j) => ({ slug: 'pf-' + ((k + 5 + j) % 200), quote: 'le mot' + k + ' là', where: 'text' })) })),
    passed: pfAt.map(r => ({ slug: r.slug, updated_at: r.t })), checked: pfAt.map(r => ({ slug: r.slug, updated_at: r.t })) };
  const pt0 = Date.now();
  const pf = await gput('g1', 'perf', pfDoc);
  const pms = Date.now() - pt0;
  const pfOne = (await su.query(`select sheets from public.glossary_words where user_id = $1 and theme = 'perf' and term = 'mot0'`, [G])).rows[0].sheets;
  console.log(`     perf: 10 000 entries × 10 items over 10 000 stored × 10 items, 200 sheets reconciled: ${pms} ms`);
  ok(pf.ok && pf.updated === 10000 && pf.removed === 50000 && pf.recorded === 200 && pfOne.length === 10
     && JSON.stringify(pfOne.map(i => i.slug)) === JSON.stringify(Array.from({ length: 10 }, (_, j) => 'pf-' + (5 + j))) && pms < 8000,
    'S1b Codex attention 1386: 10 000 entries already on 10 sheets each, merged with 10 items each (5 new), 200 sheets reconciled, within the 8 s of a signed-in call',
    { pf, pms, pfOne: pfOne.map(i => i.slug) });
  await su.query(`delete from public.glossary_words where user_id = $1 and theme = 'perf'`, [G]);
  await su.query(`delete from public.glossary_passes where user_id = $1 and theme = 'perf'`, [G]);
  await su.query(`delete from public.sheets where user_id = $1 and theme = 'perf'`, [G]);

  // the file replayed three times over the glossary data: nothing moves, both functions still answer
  const snap = JSON.stringify(await words());
  for (let n = 1; n <= 3; n++) await su.query(schema);
  ok(JSON.stringify(await words()) === snap, 'S1b: schema.sql replayed 3 times over the glossary: the entries untouched');
  const s1rr = await wput(v1.req, v1.a, 'strength', { terms: [] });
  ok(s1rr.replay === true && s1rr.inserted === 1, 'S1b after the replays: the worker\'s answer still replayed', s1rr);
  const m3 = await gput('g1', 'strength', { terms: [] });
  ok(m3.ok === true && m3.inserted === 0, 'S1b after the replays: glossary_put still answers the account', m3);
  await su.query(`update public.worker_settings set paused = true`);
  }

  // ---- 20. S1c: my_processing says why a link waits; a too-long link handed to the computer stays there -------------
  // Each check fails on the schema of 8b3b191 (before S1c).
  {   // a block: its names are its own
  await clean();
  await su.query(`update public.worker_settings set paused = false, month_cap_usd = 780, account_day_cap_usd = 100`);
  const mpOf = async k => (await user(k, 'select public.my_processing() r'))[0].r;
  const monthSpent = async () => Number((await su.query(`select coalesce(sum(usd), 0) s from public.processing_ledger
     where at >= date_trunc('month', now() at time zone 'utc') at time zone 'utc'`)).rows[0].s);

  // 1, 2. waiting and caps: the same answer as worker_claim's (one function for both)
  await t('S1c waiting', async () => {
    const w1 = await fresh('w1'); await fresh('w2');
    const m0 = await mpOf('w1');
    ok(m0.served === true && m0.waiting === null && JSON.stringify(m0.caps) === '["too_long_handover"]',
      'S1c: my_processing: waiting null when nothing stops the server, caps ["too_long_handover"]', m0);
    await su.query(`update public.worker_settings set paused = true`);
    const cp = await claimOne();
    const mp = await mpOf('w1');
    ok(cp.request === null && cp.stop === 'paused' && mp.waiting === 'paused', 'S1c: paused: worker_claim stops, my_processing says paused', { cp, mp });
    await su.query(`update public.worker_settings set paused = false`);
    const r1 = await addReq(w1, 'https://www.tiktok.com/@w1/video/1');
    const m = await monthSpent();
    await su.query(`update public.worker_settings set month_cap_usd = $1`, [m + 1]);   // 1 $ left, under the 1.50 $ a video may cost
    const cm = await claimOne(); const mm = await mpOf('w2');
    ok(cm.request === null && cm.stop === 'month_cap' && mm.waiting === 'month_cap',
      'S1c: 1 $ left this month, under the per-video cap: worker_claim stops month_cap, my_processing says month_cap', { cm, mm });
    await su.query(`update public.worker_settings set month_cap_usd = $1`, [m]);
    ok((await mpOf('w1')).waiting === 'month_cap', 'S1c: the month\'s cap reached: month_cap');
    await su.query(`update public.worker_settings set month_cap_usd = $1`, [m + 2]);
    ok((await mpOf('w1')).waiting === null, 'S1c: 2 $ left (a video\'s 1.50 $ fits): nothing said');
    await su.query(`update public.worker_settings set month_cap_usd = 780, account_day_cap_usd = 3`);
    await su.query(`insert into public.processing_ledger (attempt, user_id, outcome, usd) values ($1, $2, 'failed', 3)`, [uuid(), w1]);
    const cd = await claimOne(); const d1 = await mpOf('w1'); const d2 = await mpOf('w2');
    ok(cd.request === null && d1.waiting === 'day_cap' && d2.waiting === null,
      'S1c: w1 spent its 3 $ of the day: its link waits, day_cap for w1 only (w2: null)', { cd: cd.request?.id, d1: d1.waiting, d2: d2.waiting });
    await su.query(`update public.worker_settings set month_cap_usd = 0`);
    const p1 = (await mpOf('w1')).waiting;
    await su.query(`update public.worker_settings set paused = true`);
    const p2 = (await mpOf('w1')).waiting;
    ok(p1 === 'month_cap' && p2 === 'paused', 'S1c: one reason, the widest first: paused, then month_cap, then day_cap', [p1, p2]);
    await su.query(`update public.worker_settings set paused = false, month_cap_usd = 780, account_day_cap_usd = 100`);
    await su.query(`update public.requests set status = 'done' where id = $1`, [r1]);
  });

  // 3. a too_long link handed to the computer by the app (back in the queue, its reason kept)
  await t('S1c too_long handover', async () => {
    await clean(); const uid = await fresh('tl');
    const r = await addReq(uid, 'https://www.tiktok.com/@tl/video/1');
    const c = await claimOne();
    await worker('worker_settle', [r, c.a, 'too_long', null, 'The video is 7 minutes long.', null, { usd: 0 }]);
    await su.query(`update public.requests set status = 'queued', processed_at = null where id = $1`, [r]);   // the app: « Do it on my computer »
    const c2 = await claimOne(); const row = await reqRow(r);
    ok(c.request?.id === r && c2.request === null && row.status === 'queued' && row.reason === 'too_long',
      'S1c: too_long handed to the computer (queued, reason too_long): the server never takes it again', { c2: c2.request?.id, row });
    await su.query(`update public.request_claims set manual_retries = 2 where request_id = $1`, [r]);
    const c3 = await claimOne();
    ok(c3.request === null && (await reqRow(r)).status === 'queued', 'S1c: nor shown as an error after two rounds: it stays for rb.py claim', await reqRow(r));
    await su.query(`update public.request_claims set manual_retries = 0 where request_id = $1`, [r]);
    await su.query(`update public.requests set reason = null where id = $1`, [r]);   // its reason cleared: the ledger still says too_long
    const c4 = await claimOne();
    ok(c4.request === null && (await su.query('select public.p10_to_computer($1) b', [r])).rows[0].b === true,
      'S1c: p10_to_computer reads a too_long end in the ledger as it reads needs_computer', c4.request?.id);
    await su.query(`update public.processing_ledger set reason = null where request_id = $1`, [r]);   // the ledger row: outcome too_long, reason null
    const c5 = await claimOne();
    ok(c5.request === null && (await su.query('select public.p10_to_computer($1) b', [r])).rows[0].b === true,
      'S1c-fix (Codex 2260 on #163): a last end too_long with a null reason (in the ledger and in the request) is still left to the computer', c5.request?.id);
    await su.query(`update public.requests set status = 'done' where id = $1`, [r]);
  });

  // 4. an older link the Mac's CLI marked needs_computer (or too_long), queued, with no claim: left to the computer
  await t('S1c 4770', async () => {
    await clean(); const uid = await fresh('ol');
    const a = await addReq(uid, 'https://www.instagram.com/reel/EXAMPLE4770');
    const b = await addReq(uid, 'https://www.instagram.com/reel/EXAMPLE4771');
    await su.query(`update public.requests set reason = 'needs_computer' where id = $1`, [a]);
    await su.query(`update public.requests set reason = 'too_long' where id = $1`, [b]);
    const c = await claimOne();
    const claims = (await su.query('select count(*)::int n from public.request_claims where request_id = any($1)', [[a, b]])).rows[0].n;
    ok(c.request === null && claims === 0 && (await reqRow(a)).status === 'queued' && (await reqRow(b)).status === 'queued',
      'S1c (Codex 4770 on #160): queued with reason needs_computer or too_long and no claim: never taken', { c: c.request?.id, claims });
    const seen = (await user('ol', `select id from public.requests where status = 'queued' order by created_at, id`)).map(x => x.id);
    ok(seen.includes(a) && seen.includes(b), 'S1c (4770): both still listed by rb.py queue (status queued, read by the account)', seen);
    const n = await addReq(uid, 'https://www.instagram.com/reel/EXAMPLE4772');
    const d = await claimOne();
    ok(d.request?.id === n, 'S1c (4770): the account\'s other link is taken', d.request?.id);
    if (d.request) await worker('worker_settle', [d.request.id, d.a, 'release', null, null, 0, {}]);
    await su.query(`update public.requests set status = 'done' where id = any($1)`, [[a, b, n]]);
  });

  // 5. send_feedback's hint when there are too many messages
  await t('S1c feedback hint', async () => {
    await fresh('fh');
    for (const x of ['one', 'two', 'three']) await user('fh', 'select public.send_feedback($1)', [x]);
    let e4 = null; try { await user('fh', `select public.send_feedback('four')`); } catch (e) { e4 = e; }
    ok(e4 && /feedback: too many/.test(e4.message) && e4.hint === 'Thanks, we have your recent messages. You can send more later.',
      'S1c: send_feedback, too many: the hint is « Thanks, we have your recent messages. You can send more later. »', e4 && e4.hint);
  });

  // 6. a session's Redo whose items all come from other videos (read_only): the session alone (Codex pass 3 on #162)
  await t('S1c session only', async () => {
    await clean(); const uid = await fresh('so');
    await sheetRow(uid, 'so-x', { title: 'X', source: { url: 'https://www.tiktok.com/@so/video/8' } });
    await sheetRow(uid, 'so-y', { title: 'Y', source: { url: 'https://www.tiktok.com/@so/video/9' } });
    const soSrc = { url: 'https://www.tiktok.com/@so/video/1', author: '@so', platform: 'tiktok', share: 'kept', shared_by: 'x@y.z' };
    await sessionRow(uid, 'so-day', ['so-x', 'so-y'], soSrc);
    await su.query(`update public.sessions set thumbnail = $2, format = '5 rounds', why = 'Whole body', key_points = '["Slow down", "Breathe"]'
       where user_id = $1 and slug = 'so-day'`, [uid, uid + '/so-x/img/1.jpg']);
    const r = await addReq(uid, 'https://www.tiktok.com/@so/video/1', { note: 'Redo: new order', slug: 'session/so-day' });
    const c = await claimOne();
    const mine = (c.page?.sheets || []).map(s => s.slug), ro = (c.page?.read_only || []).map(s => s.slug);
    ok(c.request?.id === r && JSON.stringify(mine) === '[]' && JSON.stringify(ro) === '["so-x","so-y"]',
      'S1c (#162 pass 3): the claim of so-day\'s Redo: no sheet to rewrite, so-x and so-y read-only', { mine, ro });
    const ses = { slug: 'so-day', theme: 'strength', title: 'Day, new order', items: [{ slug: 'so-y', dose: '3 x 10' }, { slug: 'so-x' }] };
    const bad = [
      await worker('worker_publish', [r, c.a, { sheets: [], session: { ...ses, items: [{ slug: 'so-y' }, { slug: 'so-z' }] } }, cost]),
      await worker('worker_publish', [r, c.a, { sheets: [], session: { ...ses, slug: 'so-new' } }, cost]),
      await worker('worker_publish', [r, c.a, { sheets: [] }, cost]),
    ];
    ok(bad.every(b => b.error === 'bad_doc'), 'S1c (#162): no sheet but an item neither written nor read-only, another session, or no session: bad_doc', bad);
    const p = await worker('worker_publish', [r, c.a, { sheets: [], session: ses }, cost]);
    const row = (await su.query(`select title, items, thumbnail, format, why, key_points, source, origin from public.sessions where user_id = $1 and slug = 'so-day'`, [uid])).rows[0];
    ok(p.ok && p.counted === false && p.slug === 'so-day' && JSON.stringify(p.sheets) === '[]' && row.title === 'Day, new order'
       && JSON.stringify(row.items) === '[{"dose":"3 x 10","slug":"so-y"},{"slug":"so-x"}]' && row.thumbnail === uid + '/so-x/img/1.jpg'
       && (await sheetOf(uid, 'so-x')).title === 'X' && (await sheetOf(uid, 'so-y')).title === 'Y' && (await reqRow(r)).status === 'done',
      'S1c (#162): the session alone is published (title, order, doses; its thumbnail kept), no sheet written, the first Redo free', { p, row });
    ok(row.format === '5 rounds' && row.why === 'Whole body' && JSON.stringify(row.key_points) === '["Slow down","Breathe"]'
       && JSON.stringify(Object.entries(row.source).sort()) === JSON.stringify(Object.entries(soSrc).sort()) && row.origin === 'video',
      'S1c-fix (Codex 2717 on #163): the session alone, no source sent: source.url and every source key, format, why, key_points kept', row);
  });

  // 7. S1c-fix2 (Codex pass 2 on #163): the session's cover on a Redo with sheets (2722), an old source that is not an
  // object (2721), a user session's Redo that sends source.author alone. The first two cover checks and the three source
  // checks fail on the schema of 69e6014; the others guard what it already did (before and after: the PR's comments).
  const sesRow = async (uid, slug) => (await su.query(`select thumbnail, source, origin, title from public.sessions where user_id = $1 and slug = $2`, [uid, slug])).rows[0];
  // a Redo of <pre>-day (its sheets <pre>-a of video 1, with a1.jpg, and <pre>-b of video 8, read-only, with b1.jpg) that
  // rewrites <pre>-a with html `html`
  const coverRedo = async (pre, cover, html, sesExtra = {}) => {
    await clean(); const uid = await fresh(pre);
    const url = `https://www.tiktok.com/@${pre}/video/1`;
    await sheetRow(uid, pre + '-a', { html: '<img src="img/a1.jpg">', thumbnail: 'img/a1.jpg', source: { url } });
    await sheetRow(uid, pre + '-b', { html: '<img src="img/b1.jpg">', thumbnail: 'img/b1.jpg', source: { url: url.replace(/1$/, '8') } });
    await sessionRow(uid, pre + '-day', [pre + '-a', pre + '-b'], { url });
    await su.query(`update public.sessions set thumbnail = $3 where user_id = $1 and slug = $2`, [uid, pre + '-day', uid + '/' + cover]);
    const r = await addReq(uid, url, { note: 'Redo: x', slug: 'session/' + pre + '-day' });
    const c = await claimOne();
    await worker('worker_publish_begin', [r, c.a, [pre + '-a'], 0]);
    const h = html(c.a);
    const p = await worker('worker_publish', [r, c.a, {
      sheets: [doc(pre + '-a', { html: h, thumbnail: `img/${c.a}-1.jpg` }).sheets[0]],
      session: { slug: pre + '-day', theme: 'strength', title: 'Day 2', items: [{ slug: pre + '-a' }, { slug: pre + '-b' }], ...(typeof sesExtra === 'function' ? sesExtra(c.a) : sesExtra) } }, cost]);
    return { p, uid, a: c.a, row: await sesRow(uid, pre + '-day') };
  };
  await t('S1c-fix2 cover', async () => {
    const k1 = await coverRedo('cv1', 'cv1-b/img/b1.jpg', a => `<img src="img/${a}-1.jpg">`);
    ok(k1.p.ok && k1.row.thumbnail === k1.uid + '/cv1-b/img/b1.jpg',
      'S1c-fix2 (Codex 2722 on #163): a Redo with sheets that leaves session.thumbnail out keeps a cover from a sheet it does not rewrite', k1);
    const k2 = await coverRedo('cv2', 'cv2-a/img/a1.jpg', a => `<img src="img/a1.jpg"><img src="img/${a}-1.jpg">`);
    ok(k2.p.ok && k2.row.thumbnail === k2.uid + '/cv2-a/img/a1.jpg',
      'S1c-fix2 (2722): ... and a cover from a sheet it rewrites whose new version still shows that photo', k2);
    const k3 = await coverRedo('cv3', 'cv3-a/img/a1.jpg', a => `<img src="img/${a}-1.jpg">`);
    ok(k3.p.ok && k3.row.thumbnail === '',
      'S1c-fix2 (2722): a cover from a sheet it rewrites whose new version no longer shows that photo: emptied', k3);
    const k4 = await coverRedo('cv4', 'cv4-b/img/b1.jpg', a => `<img src="img/${a}-1.jpg">`, a => ({ thumbnail: `cv4-a/img/${a}-1.jpg` }));
    ok(k4.p.ok && k4.row.thumbnail === `${k4.uid}/cv4-a/img/${k4.a}-1.jpg`,
      'S1c-fix2 (2722): a thumbnail in the document always replaces the cover', k4);
    // S1c-fix3 (Codex 2727, pass 3): a key present with "" empties the cover (back to the first exercise's photo); fails
    // on the schema of 5998b40, which kept the cover of a sheet it does not rewrite
    const k5 = await coverRedo('cv5', 'cv5-b/img/b1.jpg', a => `<img src="img/${a}-1.jpg">`, { thumbnail: '' });
    ok(k5.p.ok && k5.row.thumbnail === '',
      'S1c-fix3 (Codex 2727 on #163): a Redo that sends session.thumbnail "" empties the cover', k5);
  });
  // a Redo of the session alone (its item from another video, read-only) whose session sends `source`
  const sourceRedo = async (pre, oldSource, source, origin = 'video') => {
    await clean(); const uid = await fresh(pre);
    const url = `https://www.tiktok.com/@${pre}/video/1`;
    await sheetRow(uid, pre + '-x', { title: 'X', source: { url: `https://www.tiktok.com/@${pre}/video/8` } });
    await sessionRow(uid, pre + '-day', [pre + '-x'], oldSource, origin);
    const r = await addReq(uid, url, { note: 'Redo: x', slug: 'session/' + pre + '-day' });
    const c = await claimOne();
    const p = await worker('worker_publish', [r, c.a, { sheets: [], session: { slug: pre + '-day', theme: 'strength', title: 'Day 2', items: [{ slug: pre + '-x' }], source } }, cost]);
    return { p, row: await sesRow(uid, pre + '-day') };
  };
  await t('S1c-fix2 source', async () => {
    const src = { url: 'https://www.tiktok.com/@new/video/1', author: '@new' };
    for (const [pre, old] of [['sa', []], ['sn', 3], ['ss', 'x']]) {
      const k = await sourceRedo(pre, old, src);
      ok(k.p.ok && k.row.source && !Array.isArray(k.row.source) && typeof k.row.source === 'object' && k.row.source.url === src.url && k.row.source.author === '@new',
        `S1c-fix2 (Codex 2721 on #163): an old source ${JSON.stringify(old)} (not an object) is read as {}: the new source is an object, its url readable`, k);
    }
    const old = { url: 'https://www.tiktok.com/@us/video/1', platform: 'tiktok', author: '@old', share: 'U'.repeat(22), share_state: 'done', share_kind: 'session' };
    const u = await sourceRedo('us', old, { author: '@new' }, 'user');
    ok(u.p.ok && u.row.origin === 'user' && JSON.stringify(Object.entries(u.row.source).sort()) === JSON.stringify(Object.entries({ ...old, author: '@new' }).sort()),
      'S1c-fix2 (Codex remark 1635 on #163): a user session\'s Redo that sends source.author alone: the author changes; origin, url and share marks stay', u);
  });
  await clean();
  await su.query(`update public.worker_settings set paused = true`);
  }

  // ---- 21. S1d: the worker reads a notebook's glossary and records a pass that wrote nothing -------------------------
  // Each check fails on the schema of fa4de72 (before S1d: neither function exists).
  {   // a block: its names are its own
  await clean();
  await su.query(`update public.worker_settings set paused = false`);
  const G = await fresh('gd'), H = await fresh('gh');
  await su.query(`insert into public.user_themes (user_id, id, title) values ($1, 'kite', 'Kite')`, [G]);
  const wget = (req, att, theme, claims = W) => worker('worker_glossary_get', [req, att, theme], claims);
  const wcost = (req, att, theme, c, claims = W) => worker('worker_glossary_cost', [req, att, theme, JSON.stringify(c)], claims);
  const wput = (req, att, theme, d, c = {}) => worker('worker_glossary_put', [req, att, theme, JSON.stringify(d), JSON.stringify(c)]);
  const at = async (uid, slug) => (await su.query(`select to_jsonb(updated_at) #>> '{}' t from public.sheets where user_id = $1 and slug = $2`, [uid, slug])).rows[0]?.t;
  const term = (t, slug, quote) => ({ term: t, sense: null, forms: [t], definition: 'A word of ' + t + '.', confidence: 'sure', sheets: [{ slug, quote, where: 'text' }] });
  const gw = (uid, theme, t, sense, n, extra = {}) => su.query(`insert into public.glossary_words (user_id, theme, term, sense, forms, definition, confidence, sheets)
      values ($1, $2, $3, $4, $5, $6, 'sure', $7)`, [uid, theme, t, sense, JSON.stringify(extra.forms ?? [t.toLowerCase()]), extra.definition ?? 'About ' + t + '.',
      JSON.stringify(Array.from({ length: n }, (_, i) => ({ slug: 'x' + i, quote: t, where: 'text' })))]);
  const glRows = async a => (await su.query(`select kind, outcome, reason, counted, usd::float u, cost_reported, glossary_of, answer from public.processing_ledger
                                              where glossary_of = $1 or (kind = 'glossary' and request_id in (select request_id from public.processing_ledger where attempt = $1))`, [a])).rows;
  const publish = async (uid, sheets) => {   // one video of uid published by the worker on these sheets ([{theme, html}])
    const req = await addReq(uid, 'https://www.tiktok.com/@d/video/' + uuid().slice(0, 8));
    const a = uuid(); const c = await worker('worker_claim', [a, 300, []]);
    const s = sheets.map((x, i) => ({ slug: 'd' + i + '-' + a.slice(0, 8), theme: x.theme, group: 'G', title: 'T', html: x.html }));
    await worker('worker_publish_begin', [req, a, s.map(x => x.slug), 1000]);
    const p = await worker('worker_publish', [req, a, { sheets: s }, cost]);
    return { req, a, c, p, slugs: s.map(x => x.slug) };
  };

  // the glossary: G's notebook strength (its order), its notebook kite, and another account's strength
  for (const [t, sense, n] of [['gamma', null, 0], ['Éclair', null, 1], ['beta', 'b', 1], ['  Beta ', null, 1], ['alpha', null, 1], ['Zeta', null, 2]]) await gw(G, 'strength', t, sense, n);
  await gw(G, 'kite', 'border', null, 3); await gw(H, 'strength', 'secret', null, 5);
  const v1 = await publish(G, [{ theme: 'strength', html: '<p>Un squat lent.</p>' }]);
  ok(v1.c.request?.id === v1.req && v1.p.ok, 'S1d: the worker published a sheet of gd in strength', v1.p);
  const g1 = await wget(v1.req, v1.a, 'strength');
  ok(g1.ok === true && g1.notebook === 'strength' && g1.entries === 6 && JSON.stringify(Object.keys(g1).sort()) === JSON.stringify(['bytes', 'entries', 'glossary', 'notebook', 'ok']),
    'S1d worker_glossary_get: the notebook, its entries, nothing else', g1);
  // rb.py's order (_glossary_get, _glossary_dump_pending): by sheets, then (term, sense) trimmed and in lower case, compared as
  // Python compares strings (« é » after « z » under "C"); a missing sense sorts first ('')
  ok(JSON.stringify(g1.glossary.map(e => [e.term, e.sense])) === JSON.stringify([['Zeta', null], ['alpha', null], ['  Beta ', null], ['beta', 'b'], ['Éclair', null], ['gamma', null]]),
    'S1d get: rb.py\'s order (sheets, then term and sense as _glossary_key, code points)', g1.glossary.map(e => [e.term, e.sense]));
  ok(g1.glossary.every(e => JSON.stringify(Object.keys(e).sort()) === JSON.stringify(['definition', 'forms', 'sense', 'term']))
     && g1.glossary[0].definition === 'About Zeta.' && JSON.stringify(g1.glossary[0].forms) === '["zeta"]' && g1.glossary[0].sense === null && g1.glossary[2].term === '  Beta ',
    'S1d get: each entry as GLOSSARY_SHORT gives it (term, sense, forms, definition, as stored; sense null kept), no sheets, no id', g1.glossary[0]);
  ok(!JSON.stringify(g1).includes('secret') && !JSON.stringify(g1).includes('border') && g1.bytes > 0,
    'S1d get: nothing of the account\'s other notebook, nothing of another account', g1);
  ok((await wget(v1.req, v1.a, 'kite')).error === 'bad_theme', 'S1d get: a notebook of the account the publish did not write in: bad_theme');
  ok((await wget(v1.req, v1.a, null)).error === 'bad_theme', 'S1d get: no notebook named: bad_theme');
  ok((await wget(v1.req, v1.a, 'nope')).error === 'bad_theme', 'S1d get: a notebook that does not exist: bad_theme');
  // an empty glossary: an empty list
  const v0 = await publish(H, [{ theme: 'strength', html: '<p>x</p>' }]);
  await su.query(`delete from public.glossary_words where user_id = $1`, [H]);
  const g0 = await wget(v0.req, v0.a, 'strength');
  ok(g0.ok && JSON.stringify(g0.glossary) === '[]' && g0.entries === 0, 'S1d get: an empty glossary: []', g0);
  // two notebooks written by one publish: each one readable, each one alone
  const v2 = await publish(G, [{ theme: 'strength', html: '<p>a</p>' }, { theme: 'kite', html: '<p>b</p>' }]);
  const g2k = await wget(v2.req, v2.a, 'kite');
  ok(v2.p.ok && g2k.ok && JSON.stringify(g2k.glossary.map(e => e.term)) === '["border"]', 'S1d get: a publish in two notebooks: kite\'s glossary alone', g2k);

  // the guards: before the publish, past the window, the request moved, a wrong attempt, the key, the roles
  const reqE = await addReq(G, 'https://www.tiktok.com/@d/video/early');
  const aE = uuid(); await worker('worker_claim', [aE, 300, []]);
  ok((await wget(reqE, aE, 'strength')).error === 'not_published', 'S1d get before the publish: not_published');
  const cE = await wcost(reqE, aE, 'strength', { usd: 0.1 });
  ok(cE.error === 'not_published' && (await glRows(aE)).length === 0, 'S1d cost before the publish: not_published, nothing kept', cE);
  await su.query(`update public.request_claims set lease_until = null where attempt = $1`, [aE]);
  await su.query(`update public.requests set status = 'done' where id = $1`, [reqE]);
  const v3 = await publish(G, [{ theme: 'strength', html: '<p>c</p>' }]);
  await su.query(`update public.processing_ledger set at = now() - interval '31 minutes' where attempt = $1`, [v3.a]);
  ok((await wget(v3.req, v3.a, 'strength')).error === 'lease_lost', 'S1d get: 30 minutes after the publish: lease_lost');
  const v4 = await publish(G, [{ theme: 'strength', html: '<p>d</p>' }]);
  await su.query(`update public.requests set status = 'queued' where id = $1`, [v4.req]);
  ok((await wget(v4.req, v4.a, 'strength')).error === 'lease_lost', 'S1d get: a request no longer done: lease_lost');
  await su.query(`update public.requests set status = 'done' where id = $1`, [v4.req]);
  ok((await wget(v1.req, uuid(), 'strength')).error === 'bad_attempt', 'S1d get: an attempt that is not the request\'s: bad_attempt');
  ok((await wget(v2.req, v1.a, 'strength')).error === 'bad_attempt', 'S1d get: another request\'s attempt: bad_attempt');
  ok(/^42501 worker: unknown or revoked key/.test(await err(() => wget(v1.req, v1.a, 'strength', { role: 'reelbook_worker', kid: 'nope-nope-1' }))), 'S1d get with an unknown kid: 42501');
  ok(/^42501 worker: unknown or revoked key/.test(await err(() => wcost(v1.req, v1.a, 'strength', { usd: 1 }, { role: 'reelbook_worker', kid: 'nope-nope-1' }))), 'S1d cost with an unknown kid: 42501');
  ok(/^22023/.test(await err(() => wget(null, v1.a, 'strength'))) && /^22023/.test(await err(() => wcost(v1.req, null, 'strength', { usd: 1 }))), 'S1d: request and attempt required (22023)');
  for (const [role, claims] of [['authenticated', { sub: G, role: 'authenticated' }], ['anon', {}], ['service_role', { role: 'service_role' }]]) {
    ok(/^42501 permission denied/.test(await err(() => as(w, claims, role, 'select public.worker_glossary_get($1, $2, $3)', [v1.req, v1.a, 'strength']))), `S1d ${role} cannot call worker_glossary_get`);
    ok(/^42501 permission denied/.test(await err(() => as(w, claims, role, 'select public.worker_glossary_cost($1, $2, $3, $4)', [v1.req, v1.a, 'strength', '{"usd": 1}']))), `S1d ${role} cannot call worker_glossary_cost`);
  }

  // the bound: 2 000 entries, 200 000 bytes; above, too_large and no entry
  const v5 = await publish(H, [{ theme: 'strength', html: '<p>e</p>' }]);
  await su.query(`insert into public.glossary_words (user_id, theme, term, forms, definition, confidence)
                  select $1, 'strength', 'w' || i, '[]', 'd', 'sure' from generate_series(1, 2001) i`, [H]);
  const big = await wget(v5.req, v5.a, 'strength');
  ok(big.ok === false && big.error === 'too_large' && big.entries === 2001 && !('glossary' in big), 'S1d get: 2 001 entries: too_large, no entry', big);
  await su.query(`delete from public.glossary_words where user_id = $1 and term <> 'w1'`, [H]);
  await su.query(`update public.glossary_words set definition = repeat('é', 100000) where user_id = $1`, [H]);
  const heavy = await wget(v5.req, v5.a, 'strength');
  ok(heavy.error === 'too_large' && heavy.entries === 1 && heavy.bytes > 200000, 'S1d get: one entry over 200 000 bytes (UTF-8): too_large', heavy);
  await su.query(`update public.glossary_words set definition = repeat('é', 99000) where user_id = $1`, [H]);
  const fits = await wget(v5.req, v5.a, 'strength');
  ok(fits.ok && fits.entries === 1 && fits.bytes <= 200000 && fits.bytes > 198000, 'S1d get: just under the bound: the glossary', { ok: fits.ok, bytes: fits.bytes });
  // (Codex pass 1 on #166, 3631) the size measured before the list is built: 260 definitions of 1 MiB under 2 000 entries
  // would make a list past jsonb's limit (256 MiB), an error instead of too_large; a lower bound of the size answers first
  await su.query(`delete from public.glossary_words where user_id = $1`, [H]);
  await su.query(`insert into public.glossary_words (user_id, theme, term, forms, definition, confidence)
                  select $1, 'strength', 'h' || i, '[]', repeat('x', 1048576), 'sure' from generate_series(1, 260) i`, [H]);
  let huge; try { huge = await wget(v5.req, v5.a, 'strength'); } catch (e) { huge = { thrown: String(e.message).slice(0, 120) }; }
  ok(huge.ok === false && huge.error === 'too_large' && huge.entries === 260 && huge.bytes >= 260 * 1048576 && !('glossary' in huge),
    'S1d get: 260 definitions of 1 MiB: too_large from the measure, the list never built (Codex 3631)', huge);
  await su.query(`delete from public.glossary_words where user_id = $1`, [H]);
  // (Codex pass 1 on #166, attention 3618) a publish before S1b (wrote_sheets and wrote_themes null), still done and recent:
  // bad_theme, the answer lot S3 codes against (the notebooks it wrote are not known: none is read); past the window, lease_lost
  const vOld = await publish(H, [{ theme: 'strength', html: '<p>g</p>' }]);
  await su.query(`update public.processing_ledger set wrote_sheets = null, wrote_themes = null where attempt = $1`, [vOld.a]);
  const gOld = await wget(vOld.req, vOld.a, 'strength');
  ok(gOld.ok === false && gOld.error === 'bad_theme' && JSON.stringify(Object.keys(gOld).sort()) === '["error","ok"]', 'S1d get: a publish before S1b, done and recent: bad_theme (Codex 3618)', gOld);
  await su.query(`update public.processing_ledger set at = now() - interval '31 minutes' where attempt = $1`, [vOld.a]);
  ok((await wget(vOld.req, vOld.a, 'strength')).error === 'lease_lost', 'S1d get: a publish before S1b past the window: lease_lost');

  // the cost of a pass that wrote nothing: once per (attempt, notebook), kind glossary, never a video
  ok((await wcost(v1.req, v1.a, 'strength', { calls: 1 })).error === 'bad_cost' && (await wcost(v1.req, v1.a, 'strength', { usd: -1 })).error === 'bad_cost'
     && (await wcost(v1.req, v1.a, 'strength', 'nope')).error === 'bad_cost' && (await glRows(v1.a)).length === 0, 'S1d cost without dollars: bad_cost, nothing kept');
  const ck = await wcost(v1.req, v1.a, 'kite', { usd: 0.4 });
  ok(ck.error === 'bad_theme' && (await glRows(v1.a)).length === 0, 'S1d cost on a notebook the publish did not write in: bad_theme, nothing kept', ck);
  const usedBefore = (await su.query('select public.p10_used($1) n', [G])).rows[0].n;
  const c1 = await wcost(v1.req, v1.a, 'strength', { usd: 0.4, calls: 1, seconds: 30, prompt: 'glossary', reason: 'max_tokens' });
  const r1 = await glRows(v1.a);
  ok(c1.ok && c1.kept === true && c1.outcome === 'failed' && r1.length === 1 && r1[0].kind === 'glossary' && r1[0].outcome === 'failed' && r1[0].reason === 'max_tokens'
     && r1[0].u === 0.4 && !r1[0].counted && r1[0].glossary_of === v1.a && r1[0].answer.error === 'closed',
    'S1d cost: one glossary row, failed, its reason, its dollars, never counted, glossary_of the attempt', { c1, r1 });
  ok((await su.query('select public.p10_used($1) n', [G])).rows[0].n === usedBefore, 'S1d cost: no video counted');
  const c1r = await wcost(v1.req, v1.a, 'strength', { usd: 0.9, reason: 'rejected' });
  const r1r = await glRows(v1.a);
  ok(c1r.ok && c1r.kept === false && c1r.replay === true && r1r.length === 1 && r1r[0].u === 0.4 && r1r[0].reason === 'max_tokens', 'S1d cost sent again: replay, not kept twice', { c1r, r1r });
  // a put after the cost: the key is closed, nothing written, its cost not taken
  const before = (await su.query(`select count(*)::int n from public.glossary_words where user_id = $1`, [G])).rows[0].n;
  const t1 = await at(G, v1.slugs[0]);
  const p1 = await wput(v1.req, v1.a, 'strength', { terms: [term('squat', v1.slugs[0], 'Un squat')], passed: [{ slug: v1.slugs[0], updated_at: t1 }], checked: [{ slug: v1.slugs[0], updated_at: t1 }] }, { usd: 0.3, kind: 'glossary' });
  const r1p = await glRows(v1.a);
  ok(p1.ok === false && p1.error === 'closed' && p1.replay === true && (await su.query(`select count(*)::int n from public.glossary_words where user_id = $1`, [G])).rows[0].n === before
     && r1p.length === 1 && r1p[0].u === 0.4, 'S1d put after a cost of the same key: closed (replayed), nothing written, one cost (0.4, not 0.7)', { p1, r1p });
  ok(!(await su.query(`select 1 from public.glossary_passes where user_id = $1 and slug = $2`, [G, v1.slugs[0]])).rows.length, 'S1d: the sheet stays to read (the computer\'s pass)');
  // a cost after a put that was taken: the put's row, not a second cost
  const t2 = await at(G, v2.slugs[0]);
  const p2 = await wput(v2.req, v2.a, 'strength', { terms: [term('squat', v2.slugs[0], 'zzz')], passed: [{ slug: v2.slugs[0], updated_at: t2 }], checked: [{ slug: v2.slugs[0], updated_at: t2 }] }, { usd: 0.3 });
  ok(p2.ok === false && p2.error === 'bad_doc', 'S1d (setup): a pass whose quote is not in the sheet: bad_doc, the key free', p2);
  const p2b = await wput(v2.req, v2.a, 'strength', { terms: [], passed: [{ slug: v2.slugs[0], updated_at: t2 }], checked: [{ slug: v2.slugs[0], updated_at: t2 }] }, { usd: 0.3 });
  const c2 = await wcost(v2.req, v2.a, 'strength', { usd: 0.5 });
  const r2 = (await glRows(v2.a)).filter(x => x.kind === 'glossary');
  ok(p2b.ok && c2.ok && c2.kept === false && c2.replay === true && c2.outcome === 'published' && r2.length === 1 && r2[0].u === 0.3 && r2[0].outcome === 'published',
    'S1d cost after an accepted put of the same key: replay, the put\'s cost alone', { c2, r2 });
  // the other notebook of the same publish: its own key
  const c2k = await wcost(v2.req, v2.a, 'kite', { usd: 0.2, reason: 'Not Valid!' });
  const r2b = (await glRows(v2.a)).filter(x => x.kind === 'glossary').sort((a, b) => a.u - b.u);
  ok(c2k.ok && c2k.kept === true && r2b.length === 2 && r2b[0].u === 0.2 && r2b[0].reason === 'not_sent', 'S1d cost on the publish\'s other notebook: its own row; a reason not [a-z_]: not_sent', r2b);
  // a put that sent no cost, then the cost: taken once (the late cost of p10_ledger)
  const v6 = await publish(G, [{ theme: 'strength', html: '<p>f</p>' }]);
  const t6 = await at(G, v6.slugs[0]);
  const p6 = await wput(v6.req, v6.a, 'strength', { terms: [], passed: [{ slug: v6.slugs[0], updated_at: t6 }], checked: [{ slug: v6.slugs[0], updated_at: t6 }] }, {});
  const c6 = await wcost(v6.req, v6.a, 'strength', { usd: 0.25 });
  const c6b = await wcost(v6.req, v6.a, 'strength', { usd: 0.6 });
  const r6 = await glRows(v6.a);
  ok(p6.ok && c6.kept === true && c6b.kept === false && r6.length === 1 && r6[0].u === 0.25 && r6[0].outcome === 'published', 'S1d a put without its cost, then the cost: taken once', { c6, c6b, r6 });
  // past the window: the cost kept all the same (lost), once
  const c3 = await wcost(v3.req, v3.a, 'strength', { usd: 0.15 });
  const r3 = await glRows(v3.a);
  ok(c3.ok && c3.kept && c3.outcome === 'lost' && r3.length === 1 && r3[0].outcome === 'lost' && r3[0].u === 0.15 && r3[0].answer.error === 'lease_lost',
    'S1d cost past the window: kept, lost (as a late put\'s cost)', { c3, r3 });
  const p3 = await wput(v3.req, v3.a, 'strength', { terms: [] }, { usd: 0.2 });
  ok(p3.error === 'lease_lost' && p3.replay === true && (await glRows(v3.a))[0].u === 0.15, 'S1d then a put of that key: lease_lost replayed, one cost', p3);
  // a glossary row's id is never an attempt
  const gid = (await su.query(`select attempt from public.processing_ledger where glossary_of = $1 limit 1`, [v1.a])).rows[0].attempt;
  ok((await wget(v1.req, gid, 'strength')).error === 'bad_attempt' && (await wcost(v1.req, gid, 'strength', { usd: 1 })).error === 'bad_attempt',
    'S1d: a glossary row\'s id as the attempt: bad_attempt (get and cost)');
  const spend = (await su.query(`select sum(usd)::float s from public.processing_ledger where user_id = $1 and kind = 'glossary'`, [G])).rows[0].s;
  ok(Math.abs(spend - (0.4 + 0.3 + 0.2 + 0.25 + 0.15)) < 1e-9, 'S1d: the costs are in the ledger once each, so in the month\'s spend', spend);

  // at once: a cost holds the key; a put of that key waits, then gets « closed »
  const v7 = await publish(G, [{ theme: 'strength', html: '<p>Un squat ici.</p>' }]);
  const t7 = await at(G, v7.slugs[0]);
  const wk = await conn('authenticator');
  await wk.query('begin'); await wk.query('set local role reelbook_worker');
  await wk.query(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify(W)]);
  const k1 = (await wk.query('select public.worker_glossary_cost($1, $2, $3, $4) as r', [v7.req, v7.a, 'strength', JSON.stringify({ usd: 0.1 })])).rows[0].r;
  let pDone = false;
  const pp = wput(v7.req, v7.a, 'strength', { terms: [term('squat', v7.slugs[0], 'Un squat')], passed: [{ slug: v7.slugs[0], updated_at: t7 }], checked: [{ slug: v7.slugs[0], updated_at: t7 }] }, { usd: 0.3 })
    .then(r => { pDone = true; return r; });
  await new Promise(res => setTimeout(res, 400));
  const early = pDone;
  await wk.query('commit');
  const k2 = await pp;
  const r7 = await glRows(v7.a);
  ok(k1.kept && !early && k2.error === 'closed' && r7.length === 1 && r7[0].u === 0.1 && !(await su.query(`select 1 from public.glossary_words where user_id = $1 and term = 'squat'`, [G])).rows.length,
    'S1d at once: a put of the key waits for the cost, then gets closed: nothing written, one cost', { k1, k2, early, r7 });

  // the file replayed three times: both still answer, the rows untouched
  const snap = JSON.stringify(await glRows(v1.a));
  for (let n = 1; n <= 3; n++) await su.query(schema);
  ok(JSON.stringify(await glRows(v1.a)) === snap && (await wget(v1.req, v1.a, 'strength')).entries === 6 && (await wcost(v1.req, v1.a, 'strength', { usd: 1 })).replay === true,
    'S1d: schema.sql replayed 3 times: rows untouched, get and cost still answer');
  await clean();
  await su.query(`update public.worker_settings set paused = true`);
  }

  // ---- 15. the role's rights -------------------------------------------------------------------------------------
  const direct = (await su.query(`select p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public' and exists (select 1 from aclexplode(p.proacl) a where a.grantee = 'reelbook_worker'::regrole and a.privilege_type = 'EXECUTE') order by 1`)).rows.map(r => r.proname);
  ok(JSON.stringify(direct) === JSON.stringify(['worker_add_theme', 'worker_claim', 'worker_glossary_cost', 'worker_glossary_get', 'worker_glossary_put', 'worker_heartbeat', 'worker_holds', 'worker_may_write', 'worker_publish', 'worker_publish_begin', 'worker_settle']),
    'reelbook_worker: EXECUTE granted on the eleven worker_* functions only (S1b: worker_glossary_put; S1d: worker_glossary_get, worker_glossary_cost)', direct);
  const anonExec = (await su.query(`select p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public' and (p.proname like 'worker\\_%' or p.proname like 'p10\\_%' or p.proname in ('served', 'my_processing', 'send_feedback', 'glossary_put'))
       and (has_function_privilege('anon', p.oid, 'EXECUTE') or has_function_privilege('service_role', p.oid, 'EXECUTE'))
     order by 1`)).rows.map(r => r.proname);
  // but the three of the glossary's unique index (S1b, Codex 3228): every role that writes glossary_words runs them
  ok(JSON.stringify(anonExec) === JSON.stringify(['p10_gl_clean', 'p10_gl_key', 'p10_gl_lower']),
    'anon and service_role execute none of the new functions (hosted default privileges revoked), service_role only the glossary index\'s three', anonExec);
  const keyExec = (await su.query(`select p.proname, has_function_privilege('anon', p.oid, 'EXECUTE') a, has_function_privilege('authenticated', p.oid, 'EXECUTE') u,
       has_function_privilege('service_role', p.oid, 'EXECUTE') s from pg_proc p where p.pronamespace = 'public'::regnamespace
       and p.proname in ('p10_gl_clean', 'p10_gl_key', 'p10_gl_lower')`)).rows;
  ok(keyExec.length === 3 && keyExec.every(r => !r.a && r.u && r.s), 'S1b: the glossary index\'s functions: authenticated and service_role (who write the table), not anon', keyExec);
  const tbl = (await su.query(`select c.relname, has_table_privilege('authenticated', c.oid, 'SELECT') a, has_table_privilege('anon', c.oid, 'SELECT') b, c.relrowsecurity rls
     from pg_class c where c.relnamespace = 'public'::regnamespace and c.relname in ('worker_keys', 'request_claims', 'processing_ledger', 'feedback', 'worker_settings', 'worker_slugs')`)).rows;
  ok(tbl.length === 6 && tbl.every(t => !t.a && !t.b && t.rls), 'the six new tables: RLS on, no select for anon or authenticated', tbl);
  // B18 (1774): the effective rights of anon, authenticated and service_role (stubs: Supabase's default privileges)
  const eff = (await su.query(`select c.relname, r.rolname, p.priv from pg_class c
       cross join (values ('anon'), ('authenticated'), ('service_role')) r(rolname)
       cross join (values ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE'), ('TRUNCATE'), ('REFERENCES'), ('TRIGGER')) p(priv)
     where c.relnamespace = 'public'::regnamespace
       and c.relname in ('worker_keys', 'request_claims', 'processing_ledger', 'feedback', 'worker_settings', 'worker_slugs')
       and has_table_privilege(r.rolname, c.oid, p.priv)`)).rows;
  ok(eff.length === 0, 'B18 (1774): anon, authenticated and service_role hold no right on the six new tables', eff);
  const svc = await conn('authenticator');
  const svcRead = await (async () => { await svc.query('begin'); await svc.query('set local role service_role');
    try { await svc.query('select * from public.worker_keys'); return 'read'; } catch (e) { return e.code; } finally { await svc.query('rollback'); } })();
  ok(svcRead === '42501', 'B18 (1774): service_role reading worker_keys: 42501', svcRead);
  const sd = (await su.query(`select p.proname, p.prosecdef, p.proconfig from pg_proc p where p.pronamespace = 'public'::regnamespace
     and (p.proname like 'worker\\_%' or p.proname like 'p10\\_%' or p.proname in ('served', 'my_processing', 'send_feedback', 'glossary_put'))`)).rows;
  ok(sd.length === 50 && sd.every(f => f.prosecdef && (f.proconfig || []).includes('search_path=""')), 'all 50 new functions (S1b: eight more, S1c: three, S1d: two): security definer, search_path empty', sd.filter(f => !f.prosecdef || !(f.proconfig || []).includes('search_path=""')).map(f => f.proname).concat([sd.length]));
  // ---- 22. S7: the owner's dashboard (owner_dashboard) ------------------------------------------------------------
  // One transaction on its own connection, rolled back at the end: the ledger and the claims emptied, a known set of
  // rows, the function called as the owner, as other accounts, as anon, service_role and the worker. Days and months in
  // UTC; on the 1st of a month the rows « earlier this month » are today's too (the expected figures follow). Every row
  // is strictly before the owner's at now(), whatever the hour (Codex pass 1 of #168, run.mjs:1971): the month's rows
  // sit between the month's start and now(), today's between the day's start and now(), and the transaction never
  // starts in the first two seconds of a day (it waits them out).
  {
    const d = await conn();
    const early = (await d.query(`select now() - (date_trunc('day', now() at time zone 'utc') at time zone 'utc') < interval '2 seconds' e`)).rows[0].e;
    if (early) await d.query('select pg_sleep(2.5)');
    const call = async (claims, role = 'authenticated') => {
      await d.query('savepoint s7');
      try {
        await d.query(`set local role ${role}`);
        await d.query(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify(claims)]);
        const r = (await d.query('select public.owner_dashboard() r')).rows[0].r;
        await d.query('release savepoint s7'); await d.query('reset role');
        return r;
      } catch (e) { await d.query('rollback to savepoint s7'); await d.query('reset role'); return { code: e.code }; }
    };
    const no = r => JSON.stringify(r) === '{"ok":false}';
    await d.query('begin');
    await d.query('delete from public.processing_ledger'); await d.query('delete from public.request_claims');
    // Codex pass 1 of #168, attention 3751: the owner is the row marked owner, not the note « exempt: maintainer »
    const owner0 = (await d.query(`select owner from public.account_quotas where user_id = $1`, [U.owner])).rows[0].owner;
    ok(owner0 === false, 'S7 account_quotas.owner: false on every row the column was added to', owner0);
    ok(no(await call({ sub: U.owner, role: 'authenticated' })), 'S7 « exempt: maintainer » alone (served true): {ok: false}');
    // the operator's line, as documented (schema.sql, PR « Laurent's part »; Codex pass 3 of #168, 3725): it works with
    // or without an account_quotas row and keeps the quotas, served and the note
    const OWN = `insert into public.account_quotas (user_id, owner) select id, true from auth.users where email = $1 on conflict (user_id) do update set owner = true returning user_id, owner`;
    const own = (await d.query(OWN, ['owner@x.test'])).rows;
    const kept = (await d.query(`select note, served, max_videos_per_month m, max_requests_per_day r from public.account_quotas where user_id = $1`, [U.owner])).rows[0];
    ok(own.length === 1 && own[0].user_id === U.owner && own[0].owner === true
       && kept.note === 'exempt: maintainer' && kept.served === true && kept.m === 1000 && kept.r === 1000,
      'S7 the owner\'s line on an existing row: one row back (user_id, owner true), its quotas, served and note kept', [own, kept]);
    await d.query('savepoint norow');
    await d.query(`update public.account_quotas set owner = false where user_id = $1`, [U.owner]);
    await d.query(`delete from public.account_quotas where user_id = $1`, [U.s]);
    const own2 = (await d.query(OWN, ['s@x.test'])).rows;
    const made = (await d.query(`select owner, note, served, max_videos_per_month m, max_requests_per_day r, max_sheets ms, max_storage_mb mb
       from public.account_quotas where user_id = $1`, [U.s])).rows[0];
    ok(own2.length === 1 && own2[0].user_id === U.s && own2[0].owner === true && made.owner === true && made.note === null
       && made.served === null && made.m === 10 && made.r === null && made.ms === null && made.mb === null,
      'S7 the owner\'s line on an account without a row: one row back, the defaults kept (10 videos a month, served by the rule)', [own2, made]);
    ok((await call({ sub: U.s, role: 'authenticated' })).ok === true, 'S7 an owner without a quota row before: ok');
    ok((await d.query(OWN, ['nobody@x.test'])).rows.length === 0, 'S7 the owner\'s line with an unknown email: no row back');
    await d.query('rollback to savepoint norow');
    await d.query(`update public.worker_settings set month_cap_usd = 780, account_day_cap_usd = 3, video_cap_usd = 1.50, paused = true`);
    const first = (await d.query(`select date_trunc('day', now() at time zone 'utc') = date_trunc('month', now() at time zone 'utc') f`)).rows[0].f;
    const D = `(date_trunc('day', now() at time zone 'utc') at time zone 'utc')`, M = `(date_trunc('month', now() at time zone 'utc') at time zone 'utc')`;
    const today = k => `greatest(${D}, now() - interval '${k} minutes')`;
    const led = (uid, at, outcome, usd, extra = {}) => d.query(
      `insert into public.processing_ledger (attempt, user_id, request_id, at, outcome, reason, usd, platform, kind)
       values (gen_random_uuid(), $1, gen_random_uuid(), ${at}, $2, $3, $4, $5, $6)`,
      [uid, outcome, extra.reason ?? null, usd, extra.platform ?? 'instagram', extra.kind ?? 'video']);
    await led(U.a, today(4), 'published', 0.50);
    await led(U.a, `(${M} + (now() - ${M}) / 3)`, 'published', 0.70);           // earlier this month (today on the 1st)
    await led(U.a, today(3), 'published', 0.20, { kind: 'glossary' });
    await led(U.b, today(2), 'failed', 0.30, { reason: 'processing_failed', platform: 'tiktok' });
    await led(U.b, `${M} - interval '1 day'`, 'published', 0.60);                    // last month
    await led(null, `(${M} + (now() - ${M}) / 2)`, 'published', 1.00);              // a deleted account
    // Codex pass 1 of #168, 3785: a row holding free text in platform and reason (last month: no figure changes)
    await led(U.b, `${M} - interval '2 days'`, 'failed', 0, { reason: 'see https://t.co/x', platform: 'https://t.co/x' });
    await led(U.owner, 'now()', 'too_long', 0, { reason: 'too_long', platform: 'youtube' });
    const claim = (uid, at, until) => d.query(`insert into public.request_claims (request_id, user_id, attempt, claimed_at, lease_until)
       values (gen_random_uuid(), $1, gen_random_uuid(), ${at}, ${until})`, [uid]);
    await claim(U.a, today(1), `now() + interval '5 minutes'`);                     // live, today
    await claim(U.owner, `${M} - interval '2 days'`, `now() + interval '1 minute'`); // live, claimed last month
    await claim(U.b, today(5), 'null');                                              // ended
    await claim(U.e, today(6), `now() - interval '1 second'`);                       // run out

    const r = await call({ sub: U.owner, role: 'authenticated' });
    const n = x => x === null || x === undefined ? x : Number(x);
    ok(r.ok === true && r.paused === true, 'S7 owner: ok, paused', r);
    ok(n(r.caps.month_usd) === 780 && !('day_usd' in r.caps) && n(r.caps.account_day_usd) === 3 && n(r.caps.video_usd) === 1.5,
      'S7 owner: caps 780 / 3 / 1.50; no server day cap (worker.env, unknown to the base: Codex 3793)', r.caps);
    ok(n(r.spend.today_usd) === (first ? 2.7 : 1.0) && n(r.spend.month_usd) === 2.7,
      `S7 owner: spend today ${first ? '2.70 (the 1st of the month)' : '1.00'}, month 2.70 (glossary and failures in, last month out)`, r.spend);
    const vv = p => [r.videos[p].published, r.videos[p].failed, r.videos[p].in_progress].join('/');
    ok(vv('today') === `${first ? 3 : 1}/1/1` && vv('month') === '3/1/1',
      'S7 owner: videos published / failed / in progress, today and this month (glossary rows, too_long and ended leases out)', r.videos);
    ok(n(r.average.video_usd) === 0.7333 && n(r.average.with_failures_usd) === 0.8333 && n(r.average.glossary_usd) === 0.0667,
      'S7 owner: per published video 0.7333, with failures 0.8333, glossary apart 0.0667', r.average);
    const s8 = k => String(U[k]).slice(0, 8);
    ok(JSON.stringify(r.accounts.map(a => [a.id, a.videos, n(a.usd)])) === JSON.stringify([[s8('a'), 2, 1.4], [s8('b'), 0, 0.3], [s8('owner'), 0, 0]]),
      'S7 owner: the month\'s accounts, the most spent first, 8 characters each', r.accounts);
    ok(r.accounts.every(a => typeof a.last_at === 'string'), 'S7 owner: each account has its last passage');
    ok(r.recent.length === 8 && r.recent[0].account === s8('owner') && r.recent[0].outcome === 'too_long' && r.recent[0].platform === 'youtube'
       && r.recent.some(x => x.account === null && n(x.usd) === 1)
       && r.recent.every(x => ['at', 'account', 'outcome', 'reason', 'usd', 'platform', 'kind'].every(k => k in x))
       && r.recent.every((x, i, a) => i === 0 || new Date(a[i - 1].at) >= new Date(x.at)),
      'S7 owner: the last ledger rows, newest first, with their seven fields (a deleted account: null)', r.recent);
    const odd = r.recent[r.recent.length - 1];
    ok(odd.platform === 'other' && odd.reason === 'other' && odd.outcome === 'failed',
      'S7 owner: a platform or a reason outside the known codes is « other » (Codex 3785)', odd);
    ok(r.recent.every(x => x.platform === null || ['instagram', 'tiktok', 'youtube', 'facebook', 'other'].includes(x.platform)),
      'S7 owner: every platform in the closed list', r.recent.map(x => x.platform));
    ok(r.recent.some(x => x.reason === 'processing_failed') && r.recent.some(x => x.reason === 'too_long'),
      'S7 owner: known reasons kept as they are', r.recent.map(x => x.reason));
    ok(JSON.stringify(r.leases.map(l => l.account)) === JSON.stringify([s8('owner'), s8('a')]) && r.leases.every(l => l.since && l.until),
      'S7 owner: the live leases only, the oldest first', r.leases);
    const txt = JSON.stringify(r);
    ok(!txt.includes('@') && !txt.includes(String(U.a)) && !/https?:/.test(txt), 'S7 owner: no email, no whole uuid, no URL in the answer');
    for (let i = 0; i < 25; i++) await led(U.a, `now() - interval '${10 + i} seconds'`, 'retry', 0.01);
    ok((await call({ sub: U.owner, role: 'authenticated' })).recent.length === 20, 'S7 owner: 20 recent rows at most');
    // Codex pass 2 of #168, 3767: « Video » as `reelbook-ctl report` (avg_usd_published): every attempt of a request
    // that published, grouped by request; a « Redo » is no video. One request: a 0.20 attempt, then published at 0.50
    // (0.70 for that video); a Redo published at 0.40 (left out). (0.50 + 0.70 + 1.00 + 0.70) / 4 = 0.725.
    await d.query(`insert into public.processing_ledger (attempt, user_id, request_id, at, outcome, usd, kind, redo) values
       (gen_random_uuid(), $1, $2, ${M} + (now() - ${M}) * 0.97, 'retry', 0.20, 'video', null),
       (gen_random_uuid(), $1, $2, ${M} + (now() - ${M}) * 0.98, 'published', 0.50, 'video', null),
       (gen_random_uuid(), $1, gen_random_uuid(), ${M} + (now() - ${M}) * 0.99, 'published', 0.40, 'video', 'squat')`, [U.a, crypto.randomUUID()]);
    // (between the month's start and now(), as the other rows: never last month, even the 1st at 00:00; Codex pass 3, 2051)
    const av = (await call({ sub: U.owner, role: 'authenticated' })).average;
    ok(n(av.video_usd) === 0.725,
      'S7 owner: « Video » = a published request\'s attempts together (0.20 + 0.50), a Redo left out: 0.725, as report.py (Codex 3767)', av);
    // Codex pass 3 of #168, 3777: one definition of a published video for every figure. Published at 1.00 $, then a
    // Redo at 0.20 $: Published 1, Video 1.00, With failures 1.20 (the Redo's dollars), spend 1.20, the account 1 video.
    await d.query('delete from public.processing_ledger');
    const R = crypto.randomUUID();
    const vid = (rid, k, outcome, usd, redo) => d.query(`insert into public.processing_ledger (attempt, user_id, request_id, at, outcome, usd, kind, redo)
       values (gen_random_uuid(), $1, $2, ${today(k)}, $3, $4, 'video', $5)`, [U.a, rid, outcome, usd, redo]);
    await vid(R, 3, 'published', 1.00, null);
    await vid(crypto.randomUUID(), 2, 'published', 0.20, 'squat');
    const rr = await call({ sub: U.owner, role: 'authenticated' });
    const vr = p => [rr.videos[p].published, rr.videos[p].failed].join('/');
    ok(vr('today') === '1/0' && vr('month') === '1/0' && n(rr.average.video_usd) === 1 && n(rr.average.with_failures_usd) === 1.2
       && n(rr.average.glossary_usd) === 0 && n(rr.spend.month_usd) === 1.2
       && JSON.stringify(rr.accounts.map(a => [a.id, a.videos, n(a.usd)])) === JSON.stringify([[s8('a'), 1, 1.2]]),
      'S7 owner: published 1.00 then a Redo 0.20: Published 1, Video 1.00, With failures 1.20, spend 1.20, the account 1 video', rr);
    // a second Redo that fails, and the video's published row replayed under another attempt: still one video, no failure
    await vid(crypto.randomUUID(), 1, 'failed', 0.10, 'squat');
    await vid(R, 1, 'published', 0, null);
    const r3 = await call({ sub: U.owner, role: 'authenticated' });
    ok([r3.videos.month.published, r3.videos.month.failed].join('/') === '1/0' && n(r3.average.video_usd) === 1
       && n(r3.average.with_failures_usd) === 1.3 && n(r3.spend.month_usd) === 1.3 && r3.accounts[0].videos === 1,
      'S7 owner: a failed Redo is no failed video, a request published twice one video (with failures 1.30)', r3);

    for (const k of ['a', 'b', 'q', 'e']) ok(no(await call({ sub: U[k], role: 'authenticated' })), `S7 not the owner (${k}): {ok: false}`);
    ok(no(await call({ role: 'authenticated' })), 'S7 no account (no sub): {ok: false}');
    // one owner at most (account_quotas_one_owner): a second row marked owner is refused
    await d.query(`insert into public.account_quotas (user_id) values ($1) on conflict (user_id) do nothing`, [U.a]);
    await d.query('savepoint two');
    let dup = null; try { await d.query(`update public.account_quotas set owner = true where user_id = $1`, [U.a]); } catch (e) { dup = e.code; }
    await d.query('rollback to savepoint two');
    ok(dup === '23505', 'S7 a second owner: 23505 (one owner at most)', dup);
    ok(no(await call({ sub: U.a, role: 'authenticated' })), 'S7 after the refused second owner, a: still {ok: false}');
    await d.query(`update public.account_quotas set served = null, note = null where user_id = $1`, [U.owner]);
    ok((await call({ sub: U.owner, role: 'authenticated' })).ok === true, 'S7 owner true, whatever served and the note: the owner');
    await d.query(`update public.account_quotas set owner = false, served = true, note = 'exempt: maintainer' where user_id = $1`, [U.owner]);
    ok(no(await call({ sub: U.owner, role: 'authenticated' })), 'S7 owner false again: {ok: false}');
    await d.query(`update public.account_quotas set owner = true where user_id = $1`, [U.owner]);
    await d.query(`delete from public.worker_settings`);
    const nr = await call({ sub: U.owner, role: 'authenticated' });
    ok(nr.ok === true && nr.paused === true && nr.caps.month_usd === null, 'S7 no worker_settings row: paused, caps unknown', nr.caps);
    ok((await call({ sub: U.owner, role: 'anon' }, 'anon')).code === '42501', 'S7 anon: 42501');
    ok((await call({ sub: U.owner, role: 'service_role' }, 'service_role')).code === '42501', 'S7 service_role: 42501');
    ok((await call({ role: 'reelbook_worker', kid: 'key-hostinger-1' }, 'reelbook_worker')).code === '42501', 'S7 the worker\'s role: 42501');
    await d.query('rollback');
    const g = (await su.query(`select p.prosecdef, p.proconfig, p.provolatile,
        has_function_privilege('authenticated', p.oid, 'execute') au, has_function_privilege('anon', p.oid, 'execute') an,
        has_function_privilege('service_role', p.oid, 'execute') sr, has_function_privilege('reelbook_worker', p.oid, 'execute') wk
        from pg_proc p where p.oid = 'public.owner_dashboard()'::regprocedure`)).rows[0];
    ok(g.prosecdef && (g.proconfig || []).includes('search_path=""') && g.provolatile === 's' && g.au && !g.an && !g.sr && !g.wk,
      'S7 owner_dashboard: security definer, search_path empty, stable, authenticated only', g);
    ok((await su.query(`select count(*)::int n from public.worker_settings`)).rows[0].n === 1, 'S7 rolled back: worker_settings has its row again');
  }
  const mem = (await su.query(`select pg_has_role('authenticator', 'reelbook_worker', 'member') a, pg_has_role('reelbook_worker', 'anon', 'member') b,
     (select rolcanlogin from pg_roles where rolname = 'reelbook_worker') l`)).rows[0];
  ok(mem.a && mem.b && !mem.l, 'role: nologin, granted to authenticator, member of anon', mem);
  await su.end(); await w.end(); await w2.end(); clients.length = 0;
} catch (e) {
  fails++; console.log('FAIL (exception) ' + (e.code || '') + ' ' + e.message + (e.where ? '\n  where: ' + e.where : '') + (e.position ? ' pos ' + e.position : ''));
} finally {
  for (const c of clients) { try { await c.end(); } catch {} }
  await pg.stop();
  fs.rmSync(dir, { recursive: true, force: true });
  console.log(`\n${oks} ok, ${fails} failed`);
  process.exitCode = fails ? 1 : 0;
}
