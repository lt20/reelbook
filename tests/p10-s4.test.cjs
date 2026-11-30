// P10 S4 (docs/audit-design/P10-hosted.md, slice 2): the app for the accounts the server serves. The served flag comes
// from my_processing() (not user_metadata, which the user can write); its answer is dropped when an auth event came
// after the read started (debt A, and #welcome's getUser() too). A served account: the month's count (Settings, the
// Add sheet), « Waits for next month » and « Too long » with the open-source sentence, the queue read every 25 s while
// a link is on its way and the page is visible, « Send feedback ». An account the server does not serve sees nothing
// change.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {app, html, hostedUrl, ownUrl, ownKey} = require('./harness.cjs');

const FLAG = {reelbook_hosted_at: '2026-11-10T08:00:00Z'};
const person = (meta, id = 'u1') => ({id, email: id + '@example.test', created_at: '2026-01-01T00:00:00Z', ...(meta ? {user_metadata: meta} : {})});
const onHosted = (meta, id) => ({remembered: {mode: 'hosted'}, sessions: {[hostedUrl]: person(meta, id)}});
const onOwn = (meta, id) => ({remembered: {mode: 'own', url: ownUrl, key: ownKey}, sessions: {[ownUrl]: person(meta, id)}});
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };
const AT = '2026-11-28T09:00:00.000Z';
const req = (id, status, extra = {}) => ({id, status, url: `https://www.instagram.com/reel/${id}/`, theme: null, slug: null, note: null, reason: null, created_at: AT, processed_at: null, ...extra});
const themes = [{id: 'strength', title: 'Strength', groups: [], builtin: true, position: 0}];
const SHEET = {slug: 'curl', kind: 'sheet', theme: 'strength', group: 'Arms', title: 'Curl', summary: '', html: '<a href="#">Home</a>', exercises: [], source: {}, added_at: '2026-10-01T00:00:00Z'};
const tables = (requests, sheets = [SHEET]) => ({user_themes: themes, sheets, notes: [], practice_log: [], requests, sessions: []});
const QUOTA = {requests_today: 2, max_requests_per_day: 10, sheets: 12, max_sheets: 300, storage_bytes: 0, max_storage_mb: 200};
const FB_ID = '6f1c2a5e-4b7d-4e8a-9c3f-2d1e0b9a8c7d'; // send_feedback returns the id of the row kept
const PROC = (extra = {}) => ({served: true, used: 7, limit: 10, resets_at: '2026-12-01T00:00:00Z', ...extra});
// the backend's functions: my_processing (an answer, or a function of the call), my_quota, send_feedback
const backend = ({proc = {data: PROC(), error: null}, feedback = () => ({data: FB_ID, error: null}), quota = () => ({data: QUOTA, error: null})} = {}) => {
  const calls = [];
  const rpc = async (name, args) => {
    calls.push([name, args]);
    if (name === 'my_processing') return typeof proc === 'function' ? proc(calls.filter(c => c[0] === name).length) : proc;
    if (name === 'my_quota') return quota();
    if (name === 'send_feedback') return feedback(args);
    return {data: null, error: {code: 'PGRST202', message: 'not found'}, status: 404};
  };
  return {rpc, calls, count: name => calls.filter(c => c[0] === name).length};
};
const MISSING = {data: null, error: {code: 'PGRST202', message: 'Could not find the function public.my_processing'}, status: 404};
const open = async (who, opts = {}) => { const page = await app({...who, stored: {'rb.welcome.u1': '1', 'rb.welcome.u2': '1'}, tables: tables(opts.requests || [req('q', 'queued')]), timerCap: 4000, ...opts}); await settle(); return page; };
const modeLine = page => page.element('otw-mode').textContent;
const COMPUTER = 'Your computer picks these up on its next run.', HOSTED = 'Reelbook is preparing these.';
const fire = async (page, ev, user, token = 't') => { page.clients.at(-1).authListener(ev, user ? {user, access_token: token} : null); await settle(); };
const row = (page, id) => { const m = new RegExp(`<button[^>]*data-row="${id}"[\\s\\S]*?</button>`).exec(page.element('queue').innerHTML); return m ? m[0] : ''; };
const detail = async (page, id) => {
  await page.element('queue').listeners.click({target: {closest: s => s === '[data-row]' ? {dataset: {row: id}, disabled: false} : null}}); await settle();
  return page.element('otw-row').innerHTML;
};
const OSS = 'Reelbook is open source. Run it yourself, on your own computer with your own Claude subscription, and these limits don&#39;t apply.';
const LEARN = /<a href="https:\/\/github\.com\/lt20\/reelbook#run-reelbook-yourself" target="_blank" rel="noopener">Learn how<\/a>/;

test('S4: the served flag is my_processing()’s answer, not user_metadata', async () => {
  let b = backend();
  let page = await open(onHosted(null), {rpc: b.rpc}); await page.fire('otw-band');
  assert.equal(modeLine(page), HOSTED, 'served, no flag in user_metadata');
  assert.ok(b.count('my_processing') >= 1, 'read at start');
  b = backend({proc: {data: PROC({served: false}), error: null}});
  page = await open(onHosted(FLAG), {rpc: b.rpc}); await page.fire('otw-band');
  assert.equal(modeLine(page), COMPUTER, 'a flag written in user_metadata does not serve an account');
  // a backend without the function: slice 1 as it was (the flag), with no error shown
  for (const missing of [MISSING, {data: null, error: {code: 'PGRST202', message: 'Could not find the function public.my_processing without parameters in the schema cache'}}]) {
    b = backend({proc: missing});
    page = await open(onHosted(FLAG), {rpc: b.rpc}); await page.fire('otw-band');
    assert.equal(modeLine(page), HOSTED);
    page = await open(onHosted(null), {rpc: b.rpc}); await page.fire('otw-band');
    assert.equal(modeLine(page), COMPUTER);
    assert.equal(page.element('otw-band').classList.fail, undefined);
  }
  // a self-hosted backend never asks
  b = backend();
  page = await open(onOwn(FLAG), {rpc: b.rpc}); await page.fire('otw-band');
  assert.equal(modeLine(page), COMPUTER);
  assert.equal(b.count('my_processing'), 0);
});

test('S4: read again on each auth event; the answer is kept on the device for the next start', async () => {
  const b = backend({proc: n => ({data: PROC({served: n !== 2}), error: null})});
  const page = await open(onHosted(null), {rpc: b.rpc});
  assert.equal(b.count('my_processing'), 1);
  await fire(page, 'TOKEN_REFRESHED', person(null), 't2'); await page.fire('otw-band');
  assert.equal(b.count('my_processing'), 2);
  assert.equal(modeLine(page), COMPUTER, 'the second answer: not served any more');
  assert.equal(JSON.parse(page.storage.get('rb.proc.u1')).served, false);
  await fire(page, 'USER_UPDATED', person(null), 't2');
  assert.equal(modeLine(page), HOSTED);
  // the next start, before any answer (a read still on its way): the answer kept
  const never = new Promise(() => {});
  const next = await app({...onHosted(null), stored: {'rb.welcome.u1': '1', 'rb.proc.u1': page.storage.get('rb.proc.u1')}, tables: tables([req('q', 'queued')]), timerCap: 4000, rpc: async () => never});
  await settle(); await next.fire('otw-band');
  assert.equal(modeLine(next), HOSTED);
});

test('S4, debt A: a my_processing() answer that arrives after an auth event is dropped', async () => {
  let release = null;
  const b = backend({proc: n => n === 1 ? new Promise(r => { release = r; }) : {data: PROC({served: false}), error: null}});
  const page = await open(onHosted(null), {rpc: b.rpc});
  await fire(page, 'TOKEN_REFRESHED', person(null), 't2'); // a second read answers « not served » first
  release({data: PROC({served: true}), error: null}); await settle();
  await page.fire('otw-band');
  assert.equal(modeLine(page), COMPUTER, 'the older answer does not come back over the newer one');
});

test('S4, debt A: #welcome’s getUser() answered after a token refresh does not bring the slice-1 flag back', async () => {
  let release = null;
  const getUser = () => new Promise(r => { release = r; });
  const page = await open(onHosted(null), {hash: '#welcome', getUser, stored: {}});
  assert.ok(release, 'the read is on its way');
  await fire(page, 'TOKEN_REFRESHED', person(null), 't2');
  release({data: {user: person(FLAG)}, error: null}); await settle();
  page.go(''); await settle(); await page.fire('otw-band');
  assert.equal(modeLine(page), COMPUTER, 'the read started before the refresh: dropped');
});

test('S4: the month’s count in Settings and in the Add sheet; nothing for an account not served', async () => {
  const page = await open(onHosted(null), {rpc: backend().rpc});
  page.go('#settings/account'); await settle();
  assert.match(page.element('s-usage-rows').innerHTML, /<span class="rb-t">Videos this month<\/span><span class="s-v">7 of 10<\/span>/);
  assert.equal(page.element('s-usage-month').textContent, "Reelbook's server makes sheets from 10 of your videos a month. The count starts again on 1 December. YouTube videos made on your computer don't count.");
  assert.equal(page.element('f-month').textContent, 'Videos this month: 7 of 10.');
  assert.equal(page.element('f-month').hidden, false);
  for (const proc of [{data: PROC({served: false}), error: null}, MISSING]) {
    const other = await open(onHosted(null), {rpc: backend({proc}).rpc});
    other.go('#settings/account'); await settle();
    assert.doesNotMatch(other.element('s-usage-rows').innerHTML, /Videos this month/);
    assert.equal(other.element('s-usage-month').hidden, true);
    assert.equal(other.element('f-month').hidden, true);
  }
});

test('S4: at 10 of 10, a link not started waits for next month, with the open-source sentence', async () => {
  const requests = [req('q', 'queued'), req('y', 'queued', {url: 'https://youtu.be/EXAMPLE'}), req('m', 'processing'), req('x', 'queued', {note: 'Redo: hands', slug: 'curl'})];
  const page = await open(onHosted(null), {rpc: backend({proc: {data: PROC({used: 10}), error: null}}).rpc, requests});
  await page.fire('otw-band');
  assert.match(row(page, 'q'), /<small class="why">Monthly limit reached · waits until 1 December<\/small>/);
  assert.match(row(page, 'q'), /Not started/);
  assert.doesNotMatch(row(page, 'y'), /Waits/, 'a YouTube link waits for the computer, not for the month');
  assert.doesNotMatch(row(page, 'm'), /Waits/);
  assert.doesNotMatch(row(page, 'x'), /Waits/, 'a fix: its first Redo is free, the app cannot tell');
  assert.equal(page.element('f-month').textContent, 'Videos this month: 10 of 10. New links wait until 1 December.');
  const d = await detail(page, 'q');
  assert.match(d, /<b>Waits until 1 December\.<\/b> You(&#39;|')ve used your 10 videos this month\. Reelbook makes this one from 1 December, or sooner on your computer if you set one up\./);
  assert.ok(d.includes(OSS)); assert.match(d, LEARN);
  assert.match(d, /data-move/); assert.match(d, /data-rdel/);
  // under the limit: as before
  const under = await open(onHosted(null), {rpc: backend().rpc, requests}); await under.fire('otw-band');
  assert.doesNotMatch(under.element('queue').innerHTML, /Waits/);
});

test('S4: too long has its line and its detail, with the open-source sentence and the link', async () => {
  const long = req('l', 'error', {reason: 'too_long', processed_at: AT, note: 'The video is 7 minutes long.'});
  for (const who of [onHosted(null)]) { // a served account (another one: the generic detail, Codex pass 2)
    const page = await open(who, {rpc: backend().rpc, requests: [long]}); await page.fire('otw-band');
    assert.match(row(page, 'l'), /<small class="why">Over 3 minutes: too long during the beta\.<\/small>/);
    const d = await detail(page, 'l');
    // Laurent's wording (30 Nov 2026): why, then the way out, then the open-source line
    assert.match(d, /This video is too long<\/p><p class="fx-sub">During the beta, Reelbook's server makes sheets from videos of up to 3 minutes\. This one is longer, so it was not made, and it doesn't count in your videos this month\. Your own computer has no length limit: add this link there with \/reelbook\.<\/p>/);
    assert.ok(d.includes(OSS)); assert.match(d, LEARN);
    assert.match(d, /data-rdel/); assert.doesNotMatch(d, /Report this/);
  }
  assert.equal((html.match(/Reelbook is open source\. Run it yourself/g) || []).length, 1, 'one constant');
});

test('S4: « Do it on my computer » keeps the link the computer’s; a computer account’s retry is as before', async () => {
  const nc = () => req('n', 'error', {reason: 'needs_computer', processed_at: AT, note: 'Login wall'});
  const page = await open(onHosted(null), {rpc: backend().rpc, requests: [nc()]}); await page.fire('otw-band');
  let d = await detail(page, 'n');
  assert.match(d, /Reelbook(&#39;|')s server could not open this video\. Your computer can, in Chrome; until then, it stays in your list\./);
  await page.element('otw-row').listeners.click({target: {closest: s => s === '[data-fixdone]' ? {dataset: {}, disabled: false} : null}}); await settle();
  const up = page.clients.at(-1).calls.find(c => c[0] === 'update' && c[1] === 'requests');
  assert.equal(up[2].reason, 'needs_computer');
  assert.equal(page.element('otw-said').textContent, 'Back in line · your computer tries it on its next run');
  assert.match(row(page, 'n'), /<small class="why">This one waits for your computer\.<\/small>/);
  d = await detail(page, 'n');
  assert.match(d, /Make it on your computer\.<\/b> Reelbook(&#39;|')s server could not open this video, so it waits for your computer\./);
  const own = await open(onHosted(null), {requests: [nc()]}); await own.fire('otw-band');
  await detail(own, 'n');
  await own.element('otw-row').listeners.click({target: {closest: s => s === '[data-fixdone]' ? {dataset: {}, disabled: false} : null}}); await settle();
  assert.equal(own.clients.at(-1).calls.find(c => c[0] === 'update')[2].reason, null);
});

test('S4: the server’s retry put back in the queue reads « We’re retrying » for a served account only', async () => {
  const requests = [req('r', 'queued', {reason: 'fetch_blocked'})];
  const page = await open(onHosted(null), {rpc: backend().rpc, requests}); await page.fire('otw-band');
  assert.match(row(page, 'r'), /We(&#39;|')re retrying/);
  const other = await open(onHosted(null), {rpc: backend({proc: {data: PROC({served: false}), error: null}}).rpc, requests}); await other.fire('otw-band');
  assert.match(row(other, 'r'), /Not started/);
});

const timers = page => page.timers.filter(t => t.ms === 25000 && !t.cleared);
test('S4: the queue is read every 25 s while a link is on its way and the page is visible; one timer, stopped otherwise', async () => {
  const page = await open(onHosted(null), {rpc: backend().rpc, requests: [req('q', 'queued')]});
  assert.equal(timers(page).length, 0, 'the page’s visibility not known yet: no timer');
  await page.doc('visibilitychange', {visibilityState: 'visible'}); await settle();
  assert.equal(timers(page).length, 1);
  await page.doc('visibilitychange', {visibilityState: 'visible'}); await settle();
  assert.equal(timers(page).length, 1, 'never two');
  const reads = () => page.clients.at(-1).selects.filter(s => s[0] === 'requests').length, before = reads();
  const t = timers(page)[0]; t.cleared = true; t.fn(); await settle();
  assert.ok(reads() > before, 'the list read again');
  assert.equal(timers(page).length, 1, 'and the next one set');
  await page.doc('visibilitychange', {visibilityState: 'hidden'}); await settle();
  assert.equal(timers(page).length, 0, 'hidden: stopped');
  // nothing on its way, or an account not served: no timer
  for (const [who, rpc, requests] of [[onHosted(null), backend().rpc, [req('e', 'error', {reason: 'private'})]], [onHosted(null), backend({proc: {data: PROC({served: false}), error: null}}).rpc, [req('q', 'queued')]], [onOwn(null), null, [req('q', 'queued')]]]) {
    const p = await open(who, {rpc, requests});
    await p.doc('visibilitychange', {visibilityState: 'visible'}); await settle();
    assert.equal(timers(p).length, 0);
  }
});

test('S4: Send feedback — hidden without the function, sends the text and the context, says sent or why not', async () => {
  const none = await open(onHosted(null), {rpc: backend({proc: MISSING}).rpc});
  none.go('#settings'); await settle();
  assert.equal(none.element('s-feedback').hidden, true);
  let answer = {data: FB_ID, error: null};
  const b = backend({feedback: () => answer});
  const page = await open(onHosted(null), {rpc: b.rpc, win: {screen: {width: 390, height: 844}}});
  page.go('#settings'); await settle();
  assert.equal(page.element('s-feedback').hidden, false);
  await page.fire('s-feedback');
  assert.equal(page.element('fb-dlg').open, true);
  await page.fire('fb-form', 'submit');
  assert.equal(page.element('fb-err').textContent, 'Write a few words first.');
  assert.equal(b.count('send_feedback'), 0);
  page.element('fb-body').value = '  The timer is too small  ';
  await page.fire('fb-form', 'submit'); await settle();
  const [, args] = b.calls.find(c => c[0] === 'send_feedback');
  assert.equal(args.p_body, 'The timer is too small');
  assert.equal(args.p_shot, null);
  assert.deepEqual(Object.keys(args.p_context).sort(), ['platform', 'screen', 'version']);
  assert.equal(args.p_context.screen, '390×844');
  assert.equal(page.element('fb-done').textContent, 'Sent. Thank you!');
  assert.equal(page.element('fb-body').value, '');
  assert.equal(page.element('fb-send').textContent, 'Send');
  answer = {data: null, error: {code: 'P0001', message: 'feedback: too many', hint: 'Thank you: we have your last messages. Try again later.'}};
  page.element('fb-body').value = 'again';
  await page.fire('fb-form', 'submit'); await settle();
  assert.equal(page.element('fb-err').textContent, 'Thanks, we have your recent messages. You can send more later.', 'the app’s own words (the schema’s hint: lot S1c)');
  assert.equal(page.element('fb-body').value, 'again', 'kept, to send later');
  answer = {data: null, error: {code: 'XX000', message: 'internal: raw words'}};
  await page.fire('fb-form', 'submit'); await settle();
  assert.equal(page.element('fb-err').textContent, 'Could not send it. Try again in a moment.', 'never the raw message on screen');
  answer = {data: null, error: {code: 'PGRST202', message: 'Could not find the function public.send_feedback(p_body, p_context, p_shot) in the schema cache'}, status: 404};
  await page.fire('fb-form', 'submit'); await settle();
  assert.equal(page.element('fb-err').textContent, "Feedback can't be sent from here. Use Report a problem instead.");
  assert.equal(page.element('s-feedback').hidden, true, 'gone from the backend: hidden');
  // a self-hosted backend: never
  const own = await open(onOwn(null), {rpc: b.rpc}); own.go('#settings'); await settle();
  assert.equal(own.element('s-feedback').hidden, true);
});

test('S4: a served account’s #welcome: the phone, the first sheet, then the computer, optional', async () => {
  const page = await open(onHosted(null), {rpc: backend().rpc, hash: '#welcome', stored: {}, tables: tables([], [])});
  const steps = page.element('w-steps').innerHTML;
  assert.deepEqual([...steps.matchAll(/<h3><span>([^<]+)<\/span><span class="chip">([^<]+)<\/span>/g)].map(m => `${m[1]}: ${m[2]}`), ['Your phone: To do', 'Your first sheet: To do', 'Your computer: Optional']);
  assert.match(steps, /For YouTube videos only: Reelbook’s server can’t open them\. Your computer can, with your own Claude subscription\./);
  assert.match(steps, /Share a video from Instagram, TikTok or Facebook, or tap <b>\+ Add a video<\/b>/);
  assert.match(steps, /href="#settings\/computer">Set up your computer</);
  assert.equal(page.element('w-h1').textContent, 'Two steps left');
  assert.equal(page.element('w-g2h').innerHTML, 'Then Reelbook makes the sheet');
  page.go('#settings/computer'); await settle();
  assert.equal(page.element('s-pc-sub').textContent, 'Optional: for YouTube videos');
  assert.equal(page.element('s-pc-lede').textContent, "Reelbook's server makes your sheets, except from YouTube videos. For those, set up your computer once. After that you only type one command.");
});

test('S4: an account the server does not serve sees nothing change (#welcome, How it works, Settings, the queue)', async () => {
  const shot = async rpc => {
    const page = await open(onHosted(null), {rpc, hash: '#welcome', stored: {}, requests: [req('q', 'queued'), req('l', 'error', {reason: 'private', processed_at: AT})]});
    const s = {welcome: page.element('w-steps').innerHTML, h1: page.element('w-h1').textContent, g2: page.element('w-g2h').innerHTML};
    page.go(''); await settle(); s.howto = page.element('howto-2').innerHTML + page.element('howto-tip').innerHTML;
    await page.fire('otw-band'); s.queue = page.element('queue').innerHTML; s.mode = modeLine(page);
    page.go('#settings'); await settle(); s.pc = page.element('s-pc-sub').textContent; s.fb = page.element('s-feedback').hidden;
    s.month = page.element('f-month').hidden;
    return s;
  };
  const before = await shot(null), notServed = await shot(backend({proc: {data: PROC({served: false}), error: null}}).rpc);
  assert.deepEqual(notServed, before);
  assert.equal(before.fb, true, 'no Send feedback either');
});

// ---------- Codex pass 1 of #160 (15 « bloquant », 2 « attention », 1 « remarque »): each test fails on 3de02cf ----------
const YT = 'https://youtu.be/EXAMPLE';
const tapRow = (page, sel) => page.element('otw-row').listeners.click({target: {closest: s => s === sel ? {dataset: {}, disabled: false} : null}});
// A FileReader whose reads end when the test says (pending[i].done()), in any order.
const reader = () => {
  const pending = [];
  class FileReader { readAsDataURL(blob) { pending.push({blob, done: () => { this.result = blob.url; this.onload(); }}); } }
  return {FileReader, pending};
};
const pic = (n, type = 'image/png') => ({type, url: `data:${type};base64,${'A'.repeat(8)}${n}AA=`});
const pick = async (page, file) => { page.element('fb-file').files = file ? [file] : []; await page.fire('fb-file', 'change'); };
const feedbackPage = async (opts = {}) => {
  const page = await open(onHosted(null), opts);
  page.go('#settings'); await settle(); await page.fire('s-feedback');
  return page;
};

test('Codex 1: the feedback form is emptied when another account signs in (and a picture still being read is dropped)', async () => {
  const fr = reader();
  const page = await feedbackPage({rpc: backend().rpc, globals: {FileReader: fr.FileReader}});
  page.element('fb-body').value = 'private words of u1';
  await pick(page, pic(1));
  await page.fire('fb-close');
  await fire(page, 'SIGNED_IN', person(null, 'u2'), 't2');
  fr.pending[0].done(); await settle(); // u1's picture ends after u2 came
  page.go('#settings'); await settle(); await page.fire('s-feedback');
  assert.equal(page.element('fb-body').value, '', 'u2 never sees what u1 wrote');
  assert.equal(page.element('fb-shot-info').hidden, true, 'nor its picture');
});

test('Codex 2: Send waits for the picture picked last; a read replaced meanwhile is never sent', async () => {
  const fr = reader(), b = backend();
  const page = await feedbackPage({rpc: b.rpc, globals: {FileReader: fr.FileReader}});
  page.element('fb-body').value = 'hello';
  await pick(page, pic(1)); await pick(page, pic(2));
  fr.pending[1].done(); await settle(); // the second ends first…
  fr.pending[0].done(); await settle(); // …then the first, replaced
  assert.equal(page.element('fb-shot-info').textContent, 'Screenshot attached.');
  await pick(page, pic(3));
  await page.fire('fb-form', 'submit'); await settle();
  assert.equal(b.count('send_feedback'), 0, 'not before the picture is ready');
  assert.equal(page.element('fb-done').hidden, true, 'no « Sent » yet');
  assert.equal(page.element('fb-send').textContent, 'Sending…');
  fr.pending[2].done(); await settle();
  const [, args] = b.calls.find(c => c[0] === 'send_feedback');
  assert.equal(args.p_shot, pic(3).url, 'the third picture, as it was read');
  assert.equal(page.element('fb-done').textContent, 'Sent. Thank you!');
  // two picks that end in reverse order while Send waits: the one picked last is sent
  const fr2 = reader(), b2 = backend();
  const p2 = await feedbackPage({rpc: b2.rpc, globals: {FileReader: fr2.FileReader}});
  p2.element('fb-body').value = 'again';
  await pick(p2, pic(4)); await pick(p2, pic(5));
  await p2.fire('fb-form', 'submit'); await settle();
  fr2.pending[1].done(); await settle(); fr2.pending[0].done(); await settle();
  assert.equal(b2.calls.find(c => c[0] === 'send_feedback')[1].p_shot, pic(5).url);
});

test('Codex 3: the fields are locked while the feedback is on its way', async () => {
  let release = null;
  const b = backend({feedback: () => new Promise(r => { release = r; })});
  const page = await feedbackPage({rpc: b.rpc});
  page.element('fb-body').value = 'first version';
  await page.fire('fb-form', 'submit'); await settle();
  assert.equal(page.element('fb-body').disabled, true);
  assert.equal(page.element('fb-file').disabled, true);
  release({data: FB_ID, error: null}); await settle();
  assert.equal(page.element('fb-body').disabled, false);
  assert.equal(page.element('fb-file').disabled, false);
  assert.equal(page.element('fb-body').value, '');
});

test('Codex 4: a 25 s read that fails (offline, an error) sets the next one all the same', async () => {
  let down = null;
  const page = await open(onHosted(null), {rpc: backend().rpc, requests: [req('q', 'queued')], hold: table => table === 'requests' && down ? down() : null});
  await page.doc('visibilitychange', {visibilityState: 'visible'}); await settle();
  for (const fail of [() => Promise.resolve({data: null, error: {message: 'Failed to fetch'}}), () => Promise.reject(new TypeError('Load failed'))]) {
    down = fail;
    const t = timers(page)[0]; assert.ok(t); t.cleared = true; t.fn(); await settle();
    assert.equal(timers(page).length, 1, 'the next read is set');
  }
  down = null;
  const before = page.clients.at(-1).selects.filter(s => s[0] === 'requests').length;
  const t = timers(page)[0]; t.cleared = true; t.fn(); await settle();
  assert.ok(page.clients.at(-1).selects.filter(s => s[0] === 'requests').length > before, 'back online: read');
});

test('Codex 5: slice 1’s flag is read only when my_processing() is known to be missing, never on a passing error', async () => {
  for (const proc of [{data: null, error: {message: 'Failed to fetch'}, status: 0}, {data: null, error: {code: '57014', message: 'canceling statement'}, status: 500}, () => { throw new TypeError('Load failed'); }]) {
    const page = await open(onHosted(FLAG), {rpc: backend({proc}).rpc}); await page.fire('otw-band');
    assert.equal(modeLine(page), COMPUTER, 'a new device, a read that failed: not announced as served');
  }
  const page = await open(onHosted(FLAG), {rpc: backend({proc: MISSING}).rpc}); await page.fire('otw-band');
  assert.equal(modeLine(page), HOSTED, 'confirmed missing: slice 1 as it was');
});

test('Codex 6: opening Add reads my_processing() again, whatever the last answer was', async () => {
  for (const first of [{data: PROC({served: false}), error: null}, {data: null, error: {message: 'Failed to fetch'}, status: 0}]) {
    const b = backend({proc: n => n === 1 ? first : {data: PROC(), error: null}});
    const page = await open(onHosted(null), {rpc: b.rpc});
    assert.equal(page.element('f-month').hidden, true);
    await page.fire('add-video-fab'); await settle();
    assert.equal(b.count('my_processing'), 2);
    assert.equal(page.element('f-month').textContent, 'Videos this month: 7 of 10.');
    assert.equal(page.element('f-month').hidden, false);
  }
});

test('Codex 7: a YouTube link put back with a retry reason waits for the computer, never « We’re retrying »', async () => {
  const page = await open(onHosted(null), {rpc: backend().rpc, requests: [req('y', 'queued', {url: YT, reason: 'fetch_blocked'})]}); await page.fire('otw-band');
  assert.match(row(page, 'y'), /<small class="why">YouTube videos need your computer\.<\/small>/);
  assert.doesNotMatch(row(page, 'y'), /retrying/);
  const d = await detail(page, 'y');
  assert.match(d, /<b>Make it on your computer\.<\/b>/); assert.match(d, /Set up your computer once/);
});

test('Codex 8: a fix (« Redo: ») the server puts back with a retry reason is « We’re retrying »', async () => {
  const page = await open(onHosted(null), {rpc: backend().rpc, requests: [req('x', 'queued', {note: 'Redo: hands', slug: 'curl', reason: 'fetch_blocked'})]}); await page.fire('otw-band');
  assert.match(row(page, 'x'), /We(&#39;|')re retrying<\/span>/);
  assert.match(row(page, 'x'), /didn(&#39;|')t let us in this time/);
  assert.doesNotMatch(await detail(page, 'x'), /Nobody has started/);
});

test('Codex 9: a fix in error needs_computer handed to the computer says so, on its row and in its detail', async () => {
  const page = await open(onHosted(null), {rpc: backend().rpc, requests: [req('n', 'error', {reason: 'needs_computer', note: 'Redo: hands\nLogin wall', slug: 'curl', processed_at: AT})]}); await page.fire('otw-band');
  await detail(page, 'n'); await tapRow(page, '[data-fixdone]'); await settle();
  assert.equal(page.clients.at(-1).calls.find(c => c[0] === 'update' && c[1] === 'requests')[2].reason, 'needs_computer');
  assert.match(row(page, 'n'), /<small class="why">This one waits for your computer\.<\/small>/);
  assert.match(await detail(page, 'n'), /so it waits for your computer\./);
});

test('Codex 10: a limit of 0 is a limit: Add, Settings and the row say the server makes nothing for now', async () => {
  const page = await open(onHosted(null), {rpc: backend({proc: {data: PROC({used: 0, limit: 0}), error: null}}).rpc, requests: [req('q', 'queued')]});
  await page.fire('otw-band');
  assert.match(row(page, 'q'), /<small class="why">Reelbook(&#39;|')s server can(&#39;|')t take it for now\.<\/small>/);
  assert.match(await detail(page, 'q'), /<b>Waits for your computer\.<\/b> Reelbook(&#39;|')s server makes no videos for your account at the moment\./);
  assert.equal(page.element('f-month').hidden, false);
  assert.match(page.element('f-month').textContent, /new links wait for your computer\.$/);
  page.go('#settings/account'); await settle();
  assert.match(page.element('s-usage-rows').innerHTML, /Videos this month<\/span><span class="s-v">0 of 0</);
  assert.match(page.element('s-usage-month').textContent, /ask whoever runs this backend\.$/);
});

test('Codex 11: #welcome’s guide follows the language in the mode shown', async () => {
  const listeners = []; let lang = 'en';
  const FR = {'w.g2h': 'Sur ton ordinateur, lance', 'w.g2h.hosted': 'Puis Reelbook fait la fiche', 'w.g2p': 'ordinateur', 'w.g2p.hosted': 'serveur'};
  const RBL = {get lang() { return lang; }, t: k => lang === 'fr' ? FR[k] || null : null, onChange: fn => listeners.push(fn), seats() {}};
  const page = await open(onHosted(null), {rpc: backend().rpc, hash: '#welcome', stored: {}, win: {RBL}});
  assert.match(page.element('w-g2h').innerHTML, /Reelbook makes the sheet$/);
  lang = 'fr';
  page.element('w-g2h').innerHTML = RBL.t('w.g2h'); page.element('w-g2p').innerHTML = RBL.t('w.g2p'); // landing.js rewrites [data-k]
  for (const l of listeners) l(); await settle();
  assert.equal(page.element('w-g2h').innerHTML, 'Puis Reelbook fait la fiche');
  assert.equal(page.element('w-g2p').innerHTML, 'serveur');
});

test('Codex 12: #welcome’s getUser() answered after an auth event writes nothing (not even « Your computer · Done »)', async () => {
  let release = null;
  const getUser = () => new Promise(r => { release = r; });
  const page = await open(onHosted(null), {rpc: backend({proc: {data: PROC({served: false}), error: null}}).rpc, hash: '#welcome', getUser, stored: {}, tables: tables([], [])});
  const first = release;
  await fire(page, 'TOKEN_REFRESHED', person(null), 't2');
  first({data: {user: person({reelbook_cli_at: '2026-11-01T00:00:00Z'})}, error: null}); await settle();
  assert.match(page.element('w-steps').innerHTML, /<span>Your computer<\/span><span class="chip">To do<\/span>/);
});

test('Codex 13: « How it works » follows the limit', async () => {
  const b = backend({proc: n => ({data: PROC({limit: n === 1 ? 10 : 20}), error: null})});
  const page = await open(onHosted(null), {rpc: b.rpc});
  assert.match(page.element('howto-2').innerHTML, /up to 10 videos a month/i);
  await fire(page, 'TOKEN_REFRESHED', person(null), 't2');
  assert.match(page.element('howto-2').innerHTML, /up to 20 videos a month/i, 'the new limit');
  assert.equal(page.element('howto-2').innerHTML, "<strong>Then Reelbook makes the sheet</strong> Reelbook's server watches the video and writes the sheet in a few minutes. Up to 20 videos a month.");
  assert.equal(page.element('howto-3').innerHTML, "<strong>YouTube videos</strong> Reelbook's server can't open them. Your computer can, if you set one up (Settings › Set up your computer).");
  assert.match(page.element('howto-tip').innerHTML, /^<a href="#settings\/computer">Set up your computer<\/a> for YouTube videos · <a /);
});

test('Codex 14: slice 1’s flag on a backend without my_processing() keeps slice 1 (#welcome, no 25 s reads)', async () => {
  const page = await open(onHosted(FLAG), {rpc: backend({proc: MISSING}).rpc, hash: '#welcome', stored: {}, tables: tables([req('q', 'queued')], [])});
  const chips = [...page.element('w-steps').innerHTML.matchAll(/<h3><span>([^<]+)<\/span><span class="chip">([^<]+)<\/span>/g)].map(m => m[2]);
  assert.ok(chips.length === 3 && !chips.includes('Optional'), 'the three steps of slice 1');
  page.go(''); await settle();
  await page.doc('visibilitychange', {visibilityState: 'visible'}); await settle();
  assert.equal(timers(page).length, 0, 'no 25 s reads');
  await page.fire('otw-band'); assert.equal(modeLine(page), HOSTED, 'its flag still says who makes the sheets');
});

test('Codex 15: a notebook card’s menu says why it waits, as « On the way » does, and opens the same detail', async () => {
  const page = await open(onHosted(null), {rpc: backend({proc: {data: PROC({used: 10}), error: null}}).rpc, requests: [req('q', 'queued', {theme: 'strength'})], hash: '#strength'});
  await page.element('otw-ghosts').listeners.click({target: {closest: s => s === '[data-ghost]' ? {dataset: {ghost: 'q'}, disabled: false} : null}}); await settle();
  const m = page.element('otw-cm').innerHTML;
  assert.match(m, /Monthly limit reached · waits until 1 December/);
  assert.match(m, /data-cm="fix"[^>]*><span class="l">Why it waits/);
  await page.element('otw-menu').listeners.click({target: {closest: s => s === '[data-cm]' ? {dataset: {cm: 'fix'}, disabled: false} : null}}); await settle();
  const d = page.element('otw-row').innerHTML;
  assert.match(d, /<b>Waits until 1 December\.<\/b>/); assert.match(d, LEARN);
});

test('Codex, attention 1: a retry still in the queue keeps Open the video, Move to notebook and Remove', async () => {
  const page = await open(onHosted(null), {rpc: backend().rpc, requests: [req('r', 'queued', {reason: 'fetch_blocked'})]}); await page.fire('otw-band');
  const d = await detail(page, 'r');
  assert.match(d, /Open the video/); assert.match(d, /data-move/); assert.match(d, /data-rdel/);
  assert.match(d, /didn(&#39;|')t let us in this time/);
});

test('Codex, attention 2: the context gives the screen’s size, not the window’s', async () => {
  const b = backend();
  const page = await feedbackPage({rpc: b.rpc, win: {screen: {width: 393, height: 852}, innerWidth: 1280, innerHeight: 700}});
  page.element('fb-body').value = 'x'; await page.fire('fb-form', 'submit'); await settle();
  assert.equal(b.calls.find(c => c[0] === 'send_feedback')[1].p_context.screen, '393×852');
});

test('Codex, remarque: a big picture is redrawn as a JPEG of 1600 px at most, under 1.4 M characters; one that never fits is refused', async () => {
  const canvas = sizes => { const c = {width: 0, height: 0, drawn: null, getContext: () => ({drawImage: (img, x, y, w, h) => { c.drawn = [w, h]; }}),
    toDataURL: (type, q) => `data:${type};base64,${'B'.repeat(sizes(q))}`}; return c; };
  for (const [sizes, sent] of [[q => q >= 0.85 ? 1500000 : 900000, true], [() => 1500000, false]]) {
    const fr = reader(), b = backend(), made = [];
    const page = await feedbackPage({rpc: b.rpc, globals: {FileReader: fr.FileReader, createImageBitmap: async () => ({width: 3200, height: 1600})},
      make: tag => tag === 'canvas' ? (made.push(canvas(sizes)), made.at(-1)) : null});
    page.element('fb-body').value = 'a big one';
    await pick(page, {type: 'image/png', url: `data:image/png;base64,${'A'.repeat(1500000)}`});
    await page.fire('fb-form', 'submit'); fr.pending[0].done(); await settle();
    assert.deepEqual(made[0].drawn, [1600, 800], '1600 px on its long side');
    if (sent) {
      const shot = b.calls.find(c => c[0] === 'send_feedback')[1].p_shot;
      assert.match(shot, /^data:image\/jpeg;base64,B+$/); assert.ok(shot.length <= 1400000);
      assert.equal(page.element('fb-done').textContent, 'Sent. Thank you!');
    } else {
      assert.equal(b.count('send_feedback'), 0, 'not sent without the picture it was asked with');
      assert.equal(page.element('fb-err').textContent, 'This picture could not be attached. Try a screenshot.');
      assert.equal(page.element('fb-body').disabled, false);
    }
  }
  // a GIF is redrawn too (only JPEG, PNG and WebP go as they are), never enlarged
  const b = backend(), made = [];
  const page = await feedbackPage({rpc: b.rpc, globals: {FileReader: reader().FileReader, createImageBitmap: async () => ({width: 800, height: 600})}, make: tag => tag === 'canvas' ? (made.push(canvas(() => 5000)), made.at(-1)) : null});
  page.element('fb-body').value = 'gif';
  await pick(page, {type: 'image/gif', url: 'data:image/gif;base64,R0lG'}); await settle();
  await page.fire('fb-form', 'submit'); await settle();
  assert.deepEqual(made[0].drawn, [800, 600]);
  assert.match(b.calls.find(c => c[0] === 'send_feedback')[1].p_shot, /^data:image\/jpeg;base64,/);
});

// ---------- the coordinator's decisions A to E (30 Nov 2026) ----------
test('Decision A: a too-long link can be handed to the computer by a served account; it then waits for it', async () => {
  const long = () => req('l', 'error', {reason: 'too_long', processed_at: AT, note: 'The video is 7 minutes long.'});
  const page = await open(onHosted(null), {rpc: backend({proc: {data: PROC({caps: ['too_long_handover']}), error: null}}).rpc, requests: [long()]}); await page.fire('otw-band');
  const d = await detail(page, 'l');
  assert.match(d, /do it there\.<\/p>\s*<button type="button" class="btn fx-go" data-fixdone>Do it on my computer<\/button><p class="rd-oss">/, 'why, the way out, then the open-source line');
  await tapRow(page, '[data-fixdone]'); await settle();
  const up = page.clients.at(-1).calls.find(c => c[0] === 'update' && c[1] === 'requests');
  assert.deepEqual([up[2].status, up[2].reason], ['queued', 'too_long'], 'the same hand-over as needs_computer: the reason kept');
  assert.equal(page.element('otw-said').textContent, 'Back in line · your computer tries it on its next run');
  assert.match(row(page, 'l'), /<small class="why">This one waits for your computer\.<\/small>/);
  assert.match(await detail(page, 'l'), /This video is too long for Reelbook(&#39;|')s server, so it waits for your computer\./);
  // An account not served, or a self-hosted one: never « Do it on my computer » (the generic « Try again »: Codex pass 2)
  for (const [who, rpc] of [[onHosted(null), backend({proc: {data: PROC({served: false}), error: null}}).rpc], [onOwn(null), null]]) {
    const other = await open(who, {rpc, requests: [long()]}); await other.fire('otw-band');
    assert.doesNotMatch(await detail(other, 'l'), /Do it on my computer/);
  }
});

test('Decision B: with S1c’s `waiting`, a link not started says the server is busy; without it, nothing changes', async () => {
  const BUSY = /Reelbook(&#39;|')s server is busy right now\. Your video waits and will be made as soon as it can\./;
  for (const waiting of ['paused', 'month_cap', 'day_cap']) {
    const page = await open(onHosted(null), {rpc: backend({proc: {data: PROC({waiting}), error: null}}).rpc, requests: [req('q', 'queued'), req('y', 'queued', {url: YT}), req('m', 'processing')]}); await page.fire('otw-band');
    assert.match(row(page, 'q'), BUSY); assert.match(await detail(page, 'q'), BUSY);
    assert.doesNotMatch(row(page, 'y'), BUSY, 'YouTube waits for the computer');
    assert.doesNotMatch(row(page, 'm'), BUSY);
  }
  const page = await open(onHosted(null), {rpc: backend().rpc, requests: [req('q', 'queued')]}); await page.fire('otw-band');
  assert.doesNotMatch(row(page, 'q'), /<small class="why">/, 'no field (before S1c): as before');
  // at its own limit, the account's limit is what it says
  const full = await open(onHosted(null), {rpc: backend({proc: {data: PROC({used: 10, waiting: 'paused'}), error: null}}).rpc, requests: [req('q', 'queued')]}); await full.fire('otw-band');
  assert.match(row(full, 'q'), /Monthly limit reached/);
});

test('Decision D: for a served account « Send feedback » takes the place of « Ask for a feature »', async () => {
  const cfg = {contact: 'contact@example.test'};
  const page = await open(onHosted(null), {rpc: backend().rpc, cfg}); page.go('#settings'); await settle();
  assert.equal(page.element('s-feedback').hidden, false); assert.equal(page.element('s-idea').hidden, true);
  const other = await open(onHosted(null), {rpc: backend({proc: {data: PROC({served: false}), error: null}}).rpc, cfg}); other.go('#settings'); await settle();
  assert.equal(other.element('s-feedback').hidden, true); assert.equal(other.element('s-idea').hidden, false);
});

test('Decision E: « Learn how » goes to the README’s « Run Reelbook yourself »', () => {
  const readme = require('node:fs').readFileSync(require('node:path').join(__dirname, '../README.md'), 'utf8');
  assert.match(readme, /^## Run Reelbook yourself$/m, 'its heading gives the anchor #run-reelbook-yourself');
  assert.match(html, /'#run-reelbook-yourself'/);
});

// ---------- Codex pass 2 of #160 (8 « bloquant », 2 « attention », 1 « remarque »): each test fails on b38553e ----------
const LONG = () => req('l', 'error', {reason: 'too_long', processed_at: AT, note: 'The video is 7 minutes long.'});
const BUSY2 = /Reelbook(&#39;|')s server is busy right now\./;
const tick = async page => { const t = timers(page)[0]; assert.ok(t, 'a 25 s read is set'); t.cleared = true; t.fn(); await settle(); };

test('Codex pass 2, 4412: « Do it on my computer » on too long only when the server says it can leave it to the computer (caps)', async () => {
  for (const extra of [{}, {caps: []}, {caps: ['something_else']}, {caps: 'too_long_handover'}]) {
    const page = await open(onHosted(null), {rpc: backend({proc: {data: PROC(extra), error: null}}).rpc, requests: [LONG()]}); await page.fire('otw-band');
    const d = await detail(page, 'l');
    assert.doesNotMatch(d, /data-fixdone/, 'before lot S1c: no hand-over');
    assert.ok(d.includes(OSS)); assert.match(d, LEARN); assert.match(d, /This video is too long/); assert.match(d, /data-rdel/);
  }
  const page = await open(onHosted(null), {rpc: backend({proc: {data: PROC({caps: ['too_long_handover']}), error: null}}).rpc, requests: [LONG()]}); await page.fire('otw-band');
  assert.match(await detail(page, 'l'), /data-fixdone>Do it on my computer</);
});

test('Codex pass 2, 5867: Cancel (or Escape) while the picture is converted drops the send: nothing goes', async () => {
  for (const close of [page => page.fire('fb-close'), page => { page.element('fb-dlg').open = false; return page.fire('fb-dlg', 'close'); }]) {
    const fr = reader(), b = backend();
    const page = await feedbackPage({rpc: b.rpc, globals: {FileReader: fr.FileReader}});
    page.element('fb-body').value = 'with a picture';
    await pick(page, pic(1));
    await page.fire('fb-form', 'submit'); await settle();
    assert.equal(page.element('fb-send').textContent, 'Sending…');
    await close(page);
    fr.pending[0].done(); await settle();
    assert.equal(b.count('send_feedback'), 0, 'closed before the RPC: never sent');
    assert.equal(page.element('fb-send').textContent, 'Send');
    assert.equal(page.element('fb-body').disabled, false);
    assert.equal(page.element('fb-body').value, 'with a picture', 'kept, to send later');
  }
});

test('Codex pass 2, 4419: too long on an account not served is the generic fix, with « Try again » as before', async () => {
  for (const [who, rpc] of [[onHosted(null), backend({proc: {data: PROC({served: false}), error: null}}).rpc], [onOwn(null), null], [onHosted(FLAG), backend({proc: MISSING}).rpc]]) {
    for (const note of ['The video is 7 minutes long.', 'Redo: hands\nThe video is 7 minutes long.']) {
      const page = await open(who, {rpc, requests: [req('l', 'error', {reason: 'too_long', processed_at: AT, note, ...(note.startsWith('Redo') ? {slug: 'curl'} : {})})]}); await page.fire('otw-band');
      const d = await detail(page, 'l');
      assert.match(d, /<h2 id="otw-rh">This video could not be made<\/h2>/);
      assert.match(d, /data-fixdone>Try again</);
      assert.doesNotMatch(d, /This video is too long/);
      await tapRow(page, '[data-fixdone]'); await settle();
      const up = page.clients.at(-1).calls.find(c => c[0] === 'update' && c[1] === 'requests');
      assert.deepEqual([up[2].status, up[2].reason, up[2].note], ['queued', null, note.startsWith('Redo') ? 'Redo: hands' : null], 'back in the queue its computer reads');
    }
  }
});

test('Codex pass 2, 5841: no longer served, the feedback form closes and sends nothing', async () => {
  // the form open, then my_processing() says « not served » (start, Settings, then the auth event's read)
  let b = backend({proc: n => ({data: PROC({served: n < 3}), error: null})});
  let page = await feedbackPage({rpc: b.rpc});
  assert.equal(page.element('fb-dlg').open, true);
  page.element('fb-body').value = 'still there?';
  await fire(page, 'TOKEN_REFRESHED', person(null), 't2');
  assert.equal(page.element('fb-dlg').open, false, 'closed');
  assert.equal(page.element('s-feedback').hidden, true);
  // the answer comes while the picture is converted: nothing goes after it
  const fr = reader(); b = backend({proc: n => ({data: PROC({served: n < 3}), error: null})});
  page = await feedbackPage({rpc: b.rpc, globals: {FileReader: fr.FileReader}});
  page.element('fb-body').value = 'with a picture'; await pick(page, pic(1));
  await page.fire('fb-form', 'submit'); await settle();
  await fire(page, 'TOKEN_REFRESHED', person(null), 't2');
  fr.pending[0].done(); await settle();
  assert.equal(b.count('send_feedback'), 0);
});

test('Codex pass 2, 4266: the 25 s reads read my_processing() too, once in three, so a pause shows', async () => {
  const b = backend({proc: n => ({data: PROC(n >= 2 ? {waiting: 'paused'} : {}), error: null})});
  const page = await open(onHosted(null), {rpc: b.rpc, requests: [req('q', 'queued')]});
  await page.doc('visibilitychange', {visibilityState: 'visible'}); await settle();
  await page.fire('otw-band');
  assert.doesNotMatch(row(page, 'q'), BUSY2);
  const at = b.count('my_processing');
  await tick(page); await tick(page);
  assert.equal(b.count('my_processing'), at, 'not at each read');
  await tick(page);
  assert.equal(b.count('my_processing'), at + 1, 'the third one');
  assert.match(row(page, 'q'), BUSY2, 'the pause shows');
  await tick(page); await tick(page); await tick(page);
  assert.equal(b.count('my_processing'), at + 2);
});

test('Codex pass 2, 7246: a limit of 0 promises no sheet from the server in #welcome and « How it works »', async () => {
  const page = await open(onHosted(null), {rpc: backend({proc: {data: PROC({used: 0, limit: 0}), error: null}}).rpc, hash: '#welcome', stored: {}, tables: tables([], [])});
  const steps = page.element('w-steps').innerHTML;
  const chips = [...steps.matchAll(/<h3><span>([^<]+)<\/span><span class="chip">([^<]+)<\/span>/g)].map(m => m[1]);
  assert.deepEqual(chips, ['Your computer', 'Your phone', 'Your first sheet'], 'the computer first: it makes the videos');
  assert.doesNotMatch(steps, /server makes the sheet|Optional/);
  // (the harness has no page: the computer's own texts, read from the page, are empty here; the captures show them)
  assert.notEqual(page.element('w-g2h').innerHTML, 'Then Reelbook makes the sheet');
  assert.match(page.element('w-g2p').innerHTML, /^For now, Reelbook’s server makes no videos for your account: they are made on your computer\./);
  page.go(''); await settle();
  assert.match(page.element('howto-2').innerHTML, /For now, Reelbook’s server makes no videos for your account: they are made on your computer\./);
  assert.doesNotMatch(page.element('howto-2').innerHTML + page.element('howto-3').innerHTML, /in a few minutes|can’t open them|can't open them/);
  page.go('#settings/computer'); await settle();
  assert.notEqual(page.element('s-pc-sub').textContent, 'Optional: for YouTube videos');
});

test('Codex pass 2, 7344: « Videos this month » shows even when my_quota() fails', async () => {
  for (const quota of [() => ({data: null, error: {code: 'XX000', message: 'boom'}}), () => { throw new TypeError('Load failed'); }, () => ({data: null, error: {code: 'PGRST202', message: 'Could not find the function public.my_quota'}, status: 404})]) {
    const page = await open(onHosted(null), {rpc: backend({quota}).rpc});
    page.go('#settings/account'); await settle();
    assert.equal(page.element('s-usage').hidden, false);
    assert.match(page.element('s-usage-rows').innerHTML, /Videos this month<\/span><span class="s-v">7 of 10</);
    assert.doesNotMatch(page.element('s-usage-rows').innerHTML, /Links today/);
    assert.equal(page.element('s-usage-day').hidden, true, 'nor what is said about it');
    assert.equal(page.element('s-usage-month').hidden, false);
  }
  const other = await open(onHosted(null), {rpc: backend({proc: {data: PROC({served: false}), error: null}, quota: () => ({data: null, error: {message: 'x'}})}).rpc});
  other.go('#settings/account'); await settle();
  assert.equal(other.element('s-usage').hidden, true, 'nothing to show: hidden as before');
});

test('Codex pass 2, attention 4074: a function is missing only when the error names it', async () => {
  const dep = {data: null, error: {code: '42883', message: 'function public.p10_month_used(uuid) does not exist'}, status: 404};
  const other = {data: null, error: {code: 'PGRST202', message: 'Could not find the function public.p10_helper in the schema cache'}, status: 404};
  for (const bad of [dep, other, {data: null, error: {code: 'XX000', message: 'not found'}, status: 404}]) {
    const b = backend({proc: n => n === 1 ? {data: PROC(), error: null} : bad});
    const page = await open(onHosted(FLAG), {rpc: b.rpc});
    await fire(page, 'TOKEN_REFRESHED', person(FLAG), 't2'); await page.fire('otw-band');
    assert.equal(b.count('my_processing'), 2);
    assert.equal(JSON.parse(page.storage.get('rb.proc.u1')).missing, undefined, 'the served answer stays');
    page.go('#settings/account'); await settle();
    assert.match(page.element('s-usage-rows').innerHTML, /Videos this month/, 'still slice 2');
  }
  // send_feedback: a dependency missing is a failure, not « can't be sent from here »
  const b = backend({feedback: () => dep});
  const page = await feedbackPage({rpc: b.rpc});
  page.element('fb-body').value = 'x'; await page.fire('fb-form', 'submit'); await settle();
  assert.equal(page.element('fb-err').textContent, 'Could not send it. Try again in a moment.');
  assert.equal(page.element('s-feedback').hidden, false);
});

test('Codex pass 2, attention focus: a 25 s read that finds the same draws nothing; a change keeps the control in focus', async () => {
  const tb = tables([req('q', 'queued')]);
  const page = await open(onHosted(null), {rpc: backend().rpc, tables: tb});
  const act = {dataset: {row: 'q'}}, moved = [];
  await page.doc('visibilitychange', {visibilityState: 'visible', activeElement: act}); await settle();
  const q = page.element('queue'); let h = q.innerHTML, writes = 0;
  Object.defineProperty(q, 'innerHTML', {get: () => h, set: v => { h = v; writes++; }, configurable: true});
  q.contains = el => el === act; q.querySelector = sel => ({focus: () => moved.push(sel)});
  await tick(page);
  assert.equal(writes, 0, 'the same rows: the list is not redrawn');
  tb.requests.push(req('n', 'queued'));
  await tick(page);
  assert.equal(writes, 1, 'a new row: redrawn');
  assert.deepEqual(moved, ['[data-row="q"]'], 'the focus back on the same row');
});

test('Codex pass 2, remark 4127: slice 1 (the flag alone) keeps a YouTube fix out of « needs your computer »', async () => {
  const fix = req('x', 'queued', {url: YT, note: 'Redo: hands', slug: 'curl'});
  const page = await open(onHosted(FLAG), {rpc: backend({proc: MISSING}).rpc, requests: [fix]}); await page.fire('otw-band');
  assert.equal(modeLine(page), HOSTED);
  assert.doesNotMatch(row(page, 'x'), /YouTube videos need your computer/);
  const served = await open(onHosted(null), {rpc: backend().rpc, requests: [fix]}); await served.fire('otw-band');
  assert.match(row(served, 'x'), /YouTube videos need your computer/, 'slice 2: as decided in pass 1');
});

// ---------- Codex pass 3 of #160 (the last) ----------
const sel = table => (t, ops) => t === table && !ops.some(o => ['delete', 'update', 'insert', 'upsert'].includes(o[0]));

test('Codex pass 3, 5922: « Sent » only on the id send_feedback returns; else the draft stays and it says why', async () => {
  for (const answer of [{data: null, error: null, status: 204}, {data: '', error: null}, {data: 'ok', error: null}]) {
    const b = backend({feedback: () => answer});
    const page = await feedbackPage({rpc: b.rpc});
    page.element('fb-body').value = 'The timer is too small';
    await page.fire('fb-form', 'submit'); await settle();
    assert.equal(b.count('send_feedback'), 1);
    assert.equal(page.element('fb-done').textContent, '', 'never « Sent » without the id');
    assert.equal(page.element('fb-err').textContent, 'Could not send it. Try again in a moment.');
    assert.equal(page.element('fb-body').value, 'The timer is too small', 'the draft is kept');
    assert.equal(page.element('fb-send').disabled, false, 'it can be sent again');
  }
});

test('Codex pass 3, 5916: send_feedback gone (PGRST202): the form stays open, the draft there to copy, the message seen', async () => {
  const b = backend({feedback: () => ({data: null, error: {code: 'PGRST202', message: 'Could not find the function public.send_feedback(p_body, p_context, p_shot) in the schema cache'}, status: 404})});
  const page = await feedbackPage({rpc: b.rpc});
  page.element('fb-body').value = 'my long draft';
  await page.fire('fb-form', 'submit'); await settle();
  assert.equal(page.element('fb-dlg').open, true, 'not closed');
  assert.equal(page.element('fb-err').hidden, false, 'the message is seen');
  assert.equal(page.element('fb-err').textContent, "Feedback can't be sent from here. Use Report a problem instead.");
  assert.equal(page.element('fb-body').value, 'my long draft');
  assert.equal(page.element('fb-body').disabled, false, 'the draft can be selected and copied');
  assert.equal(page.element('fb-send').hidden, true, 'nothing to send it with any more');
  assert.equal(page.element('fb-close').textContent, 'Close');
  assert.equal(page.element('s-feedback').hidden, true, 'the Settings row is gone');
  await fire(page, 'TOKEN_REFRESHED', person(null), 't2'); // my_processing() read again: still served
  assert.equal(page.element('fb-dlg').open, true, 'a later read does not close it either');
});

test('Codex pass 3, 4311: a 25 s read dropped by a write (a removal sent meanwhile) sets the next one all the same', async () => {
  let held = null;
  const tb = tables([req('a', 'queued'), req('b', 'queued')]);
  const page = await open(onHosted(null), {rpc: backend().rpc, tables: tb, hold: (t, ops) => held && sel('requests')(t, ops) ? held : null});
  await page.doc('visibilitychange', {visibilityState: 'visible'}); await settle();
  await page.fire('otw-band');
  await detail(page, 'a'); await tapRow(page, '[data-rdel]'); await settle(); // removed, its Undo still on screen
  let release; held = new Promise(r => { release = r; });
  await tick(page); // the read is on its way
  held = null;
  await page.fire('queue-undo', 'animationend'); await settle(); // the Undo ends: the DELETE is sent (queueGen moves)
  release({data: [req('b', 'queued')], error: null}); await settle();
  assert.equal(timers(page).length, 1, 'the next read is set');
});

test('Codex pass 3, 4304: a sheet awaited keeps the 25 s reads going, the catalogue read again until it is there', async () => {
  let failSheets = 0;
  const tb = tables([req('q', 'queued')], []);
  const page = await open(onHosted(null), {rpc: backend().rpc, tables: tb, hold: (t, ops) => t === 'sheets' && failSheets > 0 && sel('sheets')(t, ops) ? (failSheets--, Promise.resolve({data: null, error: {message: 'Failed to fetch'}})) : null});
  await page.doc('visibilitychange', {visibilityState: 'visible'}); await settle();
  // the server made it: the request leaves the list, its sheet is there, but the first catalogue read fails
  tb.requests = [req('q', 'done', {slug: 'curl', processed_at: AT})]; tb.sheets = [SHEET]; failSheets = 1;
  await tick(page);
  assert.equal(failSheets, 0, 'the catalogue was read (and failed)');
  assert.equal(timers(page).length, 1, 'nothing on its way, but a sheet awaited: the next read is set');
  const sheetReads = () => page.clients.at(-1).selects.filter(s => s[0] === 'sheets').length, before = sheetReads();
  await tick(page);
  assert.ok(sheetReads() > before, 'the next read reads the catalogue again');
  assert.equal(timers(page).length, 0, 'the sheet read: the reads stop');
});

test('Codex pass 3, 4150: the month full outranks « We’ll try again » on a retry in the queue (its date, the computer)', async () => {
  const requests = [req('r', 'queued', {reason: 'fetch_blocked'})];
  const page = await open(onHosted(null), {rpc: backend({proc: {data: PROC({used: 10}), error: null}}).rpc, requests});
  await page.fire('otw-band');
  assert.match(row(page, 'r'), /We(&#39;|')re retrying/, 'it keeps its state');
  assert.match(row(page, 'r'), /<small class="why">Monthly limit reached · waits until 1 December<\/small>/);
  const d = await detail(page, 'r');
  assert.match(d, /<b>Waits until 1 December\.<\/b>.*or sooner on your computer if you set one up\./);
  assert.doesNotMatch(d, /nothing to do on your side/);
  // under the limit: as before
  const under = await open(onHosted(null), {rpc: backend().rpc, requests}); await under.fire('otw-band');
  assert.match(row(under, 'r'), /We(&#39;|')ll try again: nothing to do on your side/);
});

test('Codex pass 3, 4723: a failed read, then one that succeeds with the same rows, draws the band again', async () => {
  let down = false;
  const page = await open(onHosted(null), {rpc: backend().rpc, requests: [req('q', 'queued')], hold: (t, ops) => down && sel('requests')(t, ops) ? Promise.resolve({data: null, error: {message: 'Failed to fetch'}}) : null});
  down = true;
  await page.doc('visibilitychange', {visibilityState: 'visible'}); await settle(); // back in the app: the read fails
  assert.match(page.element('otw-band').innerHTML, /Couldn't load your videos/);
  down = false;
  await tick(page); // the next 25 s read: the same rows
  assert.doesNotMatch(page.element('otw-band').innerHTML, /Couldn't load your videos/);
  assert.match(page.element('otw-band').innerHTML, /1 on the way/);
});

test('Codex pass 3, 4069: a limit of 0 promises nothing in the first steps nor under the list; the computer step stays', async () => {
  const page = await open(onHosted(null), {rpc: backend({proc: {data: PROC({used: 0, limit: 0}), error: null}}).rpc, tables: tables([req('q', 'queued')], [])});
  const fs = page.element('first-steps').innerHTML;
  assert.match(fs, /2 of 3 done/);
  assert.match(fs, /Your computer builds the sheets\. Set it up once\./);
  assert.match(fs, /<a class="btn" href="#welcome">[\s\S]*Set up my computer<\/a>/);
  await page.fire('otw-band');
  assert.equal(modeLine(page), COMPUTER, 'never « Reelbook is preparing these »');
  // a limit above 0: as before
  const on = await open(onHosted(null), {rpc: backend().rpc, tables: tables([req('q', 'queued')], [])});
  assert.doesNotMatch(on.element('first-steps').innerHTML, /Set up my computer/);
  await on.fire('otw-band');
  assert.equal(modeLine(on), HOSTED);
});

test('Codex pass 3, 4460: without too_long_handover, too long does not say « do it there »', async () => {
  const page = await open(onHosted(null), {rpc: backend().rpc, requests: [LONG()]});
  await page.fire('otw-band');
  const d = await detail(page, 'l');
  assert.doesNotMatch(d, /do it there/);
  assert.match(d, /Your own computer has no length limit: add this link there with \/reelbook\.<\/p>/);
  assert.doesNotMatch(d, /data-fixdone/);
});

test('Codex pass 3, attention 4303: no 25 s reads where the list does not show (#search, a notebook’s group)', async () => {
  for (const [hash, want] of [['', 1], ['#strength', 1], ['#search', 0], ['#strength~Arms', 0]]) {
    const page = await open(onHosted(null), {rpc: backend().rpc, requests: [req('q', 'queued', {theme: 'strength'})], hash});
    await page.doc('visibilitychange', {visibilityState: 'visible'}); await settle();
    assert.equal(timers(page).length, want, hash || 'home');
  }
});

test('Codex pass 3, attention 4282: a notebook’s ghost card in focus keeps it after a redraw', async () => {
  const tb = tables([req('q', 'queued', {theme: 'strength'})]);
  const page = await open(onHosted(null), {rpc: backend().rpc, tables: tb, hash: '#strength'});
  const act = {dataset: {ghost: 'q'}}, moved = [];
  await page.doc('visibilitychange', {visibilityState: 'visible', activeElement: act}); await settle();
  const g = page.element('otw-ghosts');
  g.contains = el => el === act; g.querySelector = s => ({focus: () => moved.push(s)});
  tb.requests.push(req('n', 'queued', {theme: 'strength'}));
  await tick(page);
  assert.match(g.innerHTML, /data-ghost="n"/, 'redrawn');
  assert.deepEqual(moved, ['[data-ghost="q"]'], 'the focus back on the same card');
});
