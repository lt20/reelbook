// P10 A: the hosted mode per account (docs/audit-design/lots/P10-A.md, P10-hosted.md « Slice 1 »). Who turns the
// videos into sheets was one constant (« computer »). It is now the account's: « hosted » on the hosted backend for an
// account whose user_metadata carries reelbook_hosted_at (written by the server worker), « computer » for every other
// account and on every self-hosted backend. Each reader follows it (the queue's sentence, « We're retrying », « Back in
// line », the card under Session done, the first steps on home), and it is read again when the session changes.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {app, html, hostedUrl, ownUrl, ownKey} = require('./harness.cjs');

const FLAG = {reelbook_hosted_at: '2026-11-10T08:00:00Z'};
const person = (meta, id = 'u1') => ({id, email: id + '@example.test', ...(meta ? {user_metadata: meta} : {})});
const onHosted = (meta, id) => ({remembered: {mode: 'hosted'}, sessions: {[hostedUrl]: person(meta, id)}});
const onOwn = (meta, id) => ({remembered: {mode: 'own', url: ownUrl, key: ownKey}, sessions: {[ownUrl]: person(meta, id)}});
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };
const AT = '2026-11-10T09:00:00.000Z'; // fixed: the same rows draw the same characters in every account
const req = (id, status, extra = {}) => ({id, status, url: `https://www.instagram.com/reel/${id}/`, theme: null, slug: null, note: null, reason: null, created_at: AT, processed_at: null, ...extra});
const fail = (id, reason, extra = {}) => req(id, 'error', {reason, note: 'detail from the run', processed_at: AT, ...extra});
const themes = [{id: 'strength', title: 'Strength', groups: [], builtin: true, position: 0}];
const SHEET = {slug: 'curl', kind: 'sheet', theme: 'strength', group: 'Arms', title: 'Curl', summary: '', html: '<a href="#">Home</a>', exercises: [], source: {}, added_at: '2026-10-01T00:00:00Z'};
const tables = (requests, sheets = [SHEET]) => ({user_themes: themes, sheets, notes: [], practice_log: [], requests,
  sessions: sheets.length ? [{slug: 'routine', theme: 'strength', title: 'Routine', format: '30 s rest', items: [{slug: 'curl', dose: '3 × 10'}]}] : []});
// the queue of the screenshots: one failure per reason the server tries again, one being made, one not started, and
// one failure only the person can fix
const QUEUE = () => [fail('f', 'fetch_blocked', {theme: 'strength'}), fail('p', 'processing_failed'), fail('c', 'daily_cap'),
  req('m', 'processing', {theme: 'strength'}), req('q', 'queued'), fail('s', 'signin_required')];
const open = async (who, opts = {}) => { const page = await app({...who, stored: {'rb.welcome.u1': '1'}, tables: tables(QUEUE()), timerCap: 4000, ...opts}); await settle(); return page; };
const tap = async (page, id, sel, dataset = {}) => { await page.element(id).listeners.click({target: {closest: s => s === sel ? {dataset, disabled: false} : null}}); await settle(); };
const sections = page => [...page.element('queue').innerHTML.matchAll(/<h3 class="otw-sec[^"]*">([^<]+?) <span class="n">(\d+)<\/span>/g)].map(m => `${m[1]} ${m[2]}`);
const modeLine = page => page.element('otw-mode').textContent;
const COMPUTER = 'Your computer picks these up on its next run.', HOSTED = 'Reelbook is preparing these.';
const fire = async (page, ev, user, token = 't') => { page.clients.at(-1).authListener(ev, user ? {user, access_token: token} : null); await settle(); };
// #welcome's getUser(): what the server says of u1 now (`at.meta`, which a test changes), and how many times it was asked
const server = meta => { const at = {meta, reads: 0}; at.getUser = async () => { at.reads++; return {data: {user: person(at.meta, 'u1')}, error: null}; }; return at; };
const welcomeRead = async (who, at) => { const page = await open(who, {hash: '#welcome', getUser: at.getUser}); page.go(''); await settle(); await page.fire('otw-band'); return page; };
const detail = async (page, row) => { await tap(page, 'queue', '[data-row]', {row}); return page.element('otw-row').innerHTML; };

test('P10 A: the mode is the account’s: hosted backend with the flag only', async () => {
  const cases = [['hosted backend, flag', onHosted(FLAG), HOSTED], ['hosted backend, no flag', onHosted(null), COMPUTER],
    ['hosted backend, empty flag', onHosted({reelbook_hosted_at: ''}), COMPUTER], ['hosted backend, another key', onHosted({reelbook_cli_at: FLAG.reelbook_hosted_at}), COMPUTER],
    ['self-hosted, flag', onOwn(FLAG), COMPUTER], ['self-hosted, no flag', onOwn(null), COMPUTER]];
  for (const [name, who, line] of cases) {
    const page = await open(who); await page.fire('otw-band');
    assert.equal(modeLine(page), line, name);
    assert.deepEqual(sections(page), line === HOSTED ? ['Needs you 1', "We're retrying 3", 'Being made 1', 'Not started 1'] : ['Needs you 4', 'Being made 1', 'Not started 1'], name);
  }
  assert.doesNotMatch(html, /\bOTW_MODE\b(?!_LINE)/, 'no constant left: every reader asks otwMode()');
});

test('P10 A: without the flag nothing changes, character for character (hosted backend without it, self-hosted with it)', async () => {
  const shots = [];
  for (const who of [onOwn(null), onHosted(null), onOwn(FLAG)]) {
    const page = await open(who), s = {band: page.element('otw-band').innerHTML};
    await page.fire('otw-band');
    s.queue = page.element('queue').innerHTML; s.mode = modeLine(page);
    await tap(page, 'queue', '[data-row]', {row: 'f'}); s.row = page.element('otw-row').innerHTML;
    shots.push(s);
  }
  assert.deepEqual(shots[1], shots[0], 'the hosted backend without the flag is the computer mode');
  assert.deepEqual(shots[2], shots[0], 'a self-hosted backend never shows the hosted mode');
  // and that mode is the one of before P10: its words, as they were
  assert.equal(shots[0].mode, 'Your computer picks these up on its next run.');
  assert.match(shots[0].band, /<span class="cnt">6 on the way<\/span><span class="sep" aria-hidden="true">·<\/span><span class="red">4 needs you<\/span>/);
  assert.doesNotMatch(shots[0].queue + shots[0].row, /We(&#39;|')re retrying|We(&#39;|')ll try again/);
  assert.match(shots[0].row, /data-fixdone>Try again</, 'a failure the computer did not retry opens its fix');
});

test('P10 A: « We’re retrying » for the three reasons the server tries again, hosted account only; no red, no action', async () => {
  const page = await open(onHosted(FLAG));
  assert.match(page.element('otw-band').innerHTML, /<span class="cnt">6 on the way<\/span><span class="sep" aria-hidden="true">·<\/span><span class="red">1 needs you<\/span>/, 'the retries need nobody');
  await page.fire('otw-band');
  const q = page.element('queue').innerHTML, row = id => q.split('<button type="button" class="q qrow"').find(r => r.startsWith(` data-row="${id}"`)) || '';
  for (const id of ['f', 'p', 'c']) { assert.match(row(id), /We(&#39;|')re retrying/, id); assert.doesNotMatch(row(id), /class="st fail"/, id); }
  assert.match(row('f'), /Instagram didn(&#39;|')t let us in this time\. We(&#39;|')ll try again: nothing to do on your side\./);
  assert.match(row('m'), /Being made/); assert.match(row('q'), /Not started/);
  assert.match(row('s'), /Needs you/, 'a failure the person fixes still needs them');
  await tap(page, 'queue', '[data-row]', {row: 'p'});
  const d = page.element('otw-row').innerHTML;
  assert.match(d, /We(&#39;|')ll try again: nothing to do on your side\./);
  assert.doesNotMatch(d, /data-fixdone|data-rdel|data-move|Open the video/);
});

test('P10 A: « Back in line »: with the computer’s next run for a computer account, alone for a hosted one', async () => {
  for (const [who, said] of [[onHosted(FLAG), 'Back in line'], [onHosted(null), 'Back in line · your computer tries it on its next run'], [onOwn(FLAG), 'Back in line · your computer tries it on its next run']]) {
    const page = await open(who); await page.fire('otw-band');
    await tap(page, 'queue', '[data-row]', {row: 's'}); await tap(page, 'otw-row', '[data-fixdone]');
    assert.equal(page.element('otw-said').textContent, said);
  }
});

test('P10 A: the card under Session done: « Share Reelbook » for a hosted account, « Star on GitHub » for the others', async () => {
  const finish = async who => {
    const page = await open(who, {dom: true, stored: {'rb.welcome.u1': '1', 'rb.star.u1': '1'}});
    page.go('#session/routine/play'); await settle();
    await page.fire('play-finish'); await settle();
    return page.element('view').innerHTML;
  };
  const hosted = await finish(onHosted(FLAG));
  assert.match(hosted, /Know someone who saves workout reels\?[\s\S]*id="end-share">[\s\S]*Share Reelbook<\/button>/); assert.doesNotMatch(hosted, /A star on GitHub/);
  for (const who of [onHosted(null), onOwn(FLAG), onOwn(null)]) {
    const v = await finish(who);
    assert.match(v, /Reelbook is open source\. A star on GitHub helps others find it\./); assert.doesNotMatch(v, /id="end-share"/);
  }
});

test('P10 A: first steps on home: a hosted account has no computer step; a computer account keeps its three, as before', async () => {
  const first = async who => { const page = await app({...who, tables: tables([req('a', 'queued'), req('b', 'queued')], [])}); await settle(); return page; };
  const computer = await first(onHosted(null)), c = computer.element('first-steps');
  assert.equal(c.hidden, false);
  assert.match(c.innerHTML, /<h2 id="first-h">Get your first sheet<\/h2><span class="meta">2 of 3 done<\/span>/);
  assert.match(c.innerHTML, /<span class="ck n" aria-hidden="true">3<\/span><div><div class="t1">Turn them into sheets<\/div><div class="t2">Your computer builds the sheets\. Set it up once\.<\/div><a class="btn" href="#welcome"><svg[^>]*>[\s\S]*?<\/svg>Set up my computer<\/a><\/div><\/li><\/ol>$/);
  assert.equal((await first(onOwn(null))).element('first-steps').innerHTML, c.innerHTML, 'the same card on a self-hosted backend');
  assert.equal((await first(onOwn(FLAG))).element('first-steps').innerHTML, c.innerHTML, 'and with the flag there');
  const hosted = await first(onHosted(FLAG)), h = hosted.element('first-steps');
  assert.equal(hosted.location.hash, '', 'home, not #welcome');
  assert.equal(h.hidden, false);
  assert.match(h.innerHTML, /<h2 id="first-h">Get your first sheet<\/h2><\/div>/);
  assert.match(h.innerHTML, /<div class="t1">Account<\/div>[\s\S]*<div class="t1">2 videos sent<\/div><\/div><\/li><\/ol>$/);
  assert.equal((h.innerHTML.match(/<li>/g) || []).length, 2);
  assert.doesNotMatch(h.innerHTML, /Turn them into sheets|computer|#welcome|of 3 done/i);
  assert.equal(hosted.element('otw-band').hidden, false, 'the band still says what is on the way');
});

test('P10 A: the mode follows the session: another account, the same user refreshed, sign-out', async () => {
  const page = await open(onHosted(FLAG)); await page.fire('otw-band');
  assert.equal(modeLine(page), HOSTED);
  // another account signs in on this device, without the flag
  await fire(page, 'SIGNED_IN', person(null, 'u2')); await page.fire('otw-band');
  assert.equal(modeLine(page), COMPUTER);
  assert.deepEqual(sections(page), ['Needs you 4', 'Being made 1', 'Not started 1']);
  // its user comes back refreshed with the flag (the worker started for it): drawn again at once, no read needed
  const reads = page.clients.at(-1).selects.length;
  await page.clients.at(-1).authListener('TOKEN_REFRESHED', {user: person(FLAG, 'u2'), access_token: 't2'});
  assert.equal(modeLine(page), HOSTED);
  assert.deepEqual(sections(page), ['Needs you 1', "We're retrying 3", 'Being made 1', 'Not started 1']);
  assert.match(page.element('otw-band').innerHTML, /<span class="red">1 needs you<\/span>/);
  assert.equal(page.clients.at(-1).selects.length, reads, 'drawn from what is known');
  // and without it again (USER_UPDATED)
  await fire(page, 'USER_UPDATED', person({}, 'u2'));
  assert.equal(modeLine(page), COMPUTER);
  assert.match(page.element('otw-band').innerHTML, /<span class="red">4 needs you<\/span>/);
  // signed out, then the first account again
  await fire(page, 'SIGNED_OUT', null);
  assert.equal(page.element('otw-band').hidden, true);
  await fire(page, 'SIGNED_IN', person(FLAG, 'u1')); await page.fire('otw-band');
  assert.equal(modeLine(page), HOSTED);
});

test('P10 A: a refreshed user without the flag draws nothing again (a computer account is left alone)', async () => {
  const page = await open(onHosted(null)); await page.fire('otw-band');
  const q = page.element('queue');
  q.innerHTML = 'untouched';
  await fire(page, 'TOKEN_REFRESHED', person(null, 'u1'));
  await fire(page, 'USER_UPDATED', person({share_name: 'Sam'}, 'u1'));
  assert.equal(q.innerHTML, 'untouched');
  assert.equal(modeLine(page), COMPUTER);
});

test('P10 A: getUser() on #welcome reads the flag too (as reelbook_cli_at), for that account only and on the hosted backend only', async () => {
  const fresh = id => async () => ({data: {user: person(FLAG, id)}, error: null});
  let page = await open(onHosted(null), {hash: '#welcome', getUser: fresh('u1'), stored: {}});
  page.go(''); await settle(); await page.fire('otw-band');
  assert.equal(modeLine(page), HOSTED, 'the session is older than the flag: the read knows');
  await fire(page, 'SIGNED_IN', person(null, 'u2')); await page.fire('otw-band');
  assert.equal(modeLine(page), COMPUTER, 'a read of one account says nothing of the next');
  page = await open(onHosted(null), {hash: '#welcome', getUser: fresh('u9'), stored: {}});
  page.go(''); await settle(); await page.fire('otw-band');
  assert.equal(modeLine(page), COMPUTER, 'another user in the answer: ignored');
  page = await open(onOwn(null), {hash: '#welcome', getUser: fresh('u1'), stored: {}});
  page.go(''); await settle(); await page.fire('otw-band');
  assert.equal(modeLine(page), COMPUTER, 'self-hosted: never');
});

// Codex pass 1: the getUser() read is not kept against a newer session. The server stopped for the account (the flag
// removed): the app is on the computer mode again, and a failure has its « Try again » back.
test('P10 A: the flag read on #welcome, then removed: the refreshed session says « computer », and « Try again » is back', async () => {
  const at = server(FLAG), page = await welcomeRead(onHosted(null), at), reads = at.reads;
  assert.equal(modeLine(page), HOSTED, 'the read knows the flag');
  assert.match(await detail(page, 'p'), /We(&#39;|')ll try again: nothing to do on your side\./);
  at.meta = null; // the server stopped for this account
  await fire(page, 'TOKEN_REFRESHED', person(null, 'u1'), 't2');
  assert.equal(modeLine(page), COMPUTER, 'the session is newer than the read');
  assert.deepEqual(sections(page), ['Needs you 4', 'Being made 1', 'Not started 1']);
  assert.match(page.element('otw-band').innerHTML, /<span class="red">4 needs you<\/span>/);
  const d = await detail(page, 'p');
  assert.match(d, /data-fixdone>Try again</); assert.doesNotMatch(d, /We(&#39;|')ll try again/);
  assert.equal(at.reads, reads, 'no other read: the session said it');
});

test('P10 A: the flag read on #welcome, then removed: signed out and in again, the same account is « computer »', async () => {
  const at = server(FLAG), page = await welcomeRead(onHosted(null), at), reads = at.reads;
  assert.equal(modeLine(page), HOSTED);
  at.meta = null;
  await fire(page, 'SIGNED_OUT', null);
  await fire(page, 'SIGNED_IN', person(null, 'u1'), 't2'); await page.fire('otw-band');
  assert.equal(modeLine(page), COMPUTER);
  assert.deepEqual(sections(page), ['Needs you 4', 'Being made 1', 'Not started 1']);
  assert.match(await detail(page, 'p'), /data-fixdone>Try again</);
  assert.equal(at.reads, reads, 'no other read: the session said it');
});

test('P10 A: the most recent source says the mode, both ways: a read without the flag, then a session with it', async () => {
  // the session still carries the flag, the server no longer does: the read is the newer one
  const at = server(null), page = await welcomeRead(onHosted(FLAG), at), reads = at.reads;
  assert.ok(reads > 0);
  assert.equal(modeLine(page), COMPUTER, 'the flag removed, read on #welcome before any refresh');
  assert.match(await detail(page, 'p'), /data-fixdone>Try again</);
  // the worker starts for it again: the refreshed session is newer than that read
  await fire(page, 'TOKEN_REFRESHED', person(FLAG, 'u1'), 't2');
  assert.equal(modeLine(page), HOSTED, 'the flag set after a read without it');
  assert.deepEqual(sections(page), ['Needs you 1', "We're retrying 3", 'Being made 1', 'Not started 1']);
  await fire(page, 'USER_UPDATED', person({}, 'u1'), 't2');
  assert.equal(modeLine(page), COMPUTER);
  assert.equal(at.reads, reads, 'no other read: the sessions said it');
});

test('P10 A: the same session given again (the tab comes back) keeps the read; any newer one ends it', async () => {
  // supabase-js says SIGNED_IN with its stored copy of the session each time the tab is visible again: the same
  // token, a user older than the read. A hosted account whose device has not refreshed yet must not go back and forth.
  const at = server(FLAG), page = await open(onHosted(null), {getUser: at.getUser});
  await fire(page, 'SIGNED_IN', person(null, 'u1'), 't1'); // a session with its token, before the flag
  page.go('#welcome'); await settle(); page.go(''); await settle(); await page.fire('otw-band');
  assert.equal(at.reads, 1);
  assert.equal(modeLine(page), HOSTED, 'the read knows the flag');
  await fire(page, 'SIGNED_IN', person(null, 'u1'), 't1');
  assert.equal(modeLine(page), HOSTED, 'the stored copy again: not newer than the read');
  at.meta = null;
  await fire(page, 'USER_UPDATED', person({share_name: 'Sam'}, 'u1'), 't1');
  assert.equal(modeLine(page), COMPUTER, 'a saved user is a fresh one, whatever its token');
  // and a real sign-in (another token) after a read
  at.meta = FLAG;
  page.go('#welcome'); await settle(); page.go(''); await settle();
  assert.equal(at.reads, 2);
  assert.equal(modeLine(page), HOSTED);
  await fire(page, 'SIGNED_IN', person(null, 'u1'), 't2');
  assert.equal(modeLine(page), COMPUTER, 'another token: a newer session');
  assert.equal(at.reads, 2);
});
