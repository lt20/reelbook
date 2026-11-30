// P10, Notion card of 30 Nov 2026: the server worker never takes a YouTube link (server/worker.py COMPUTER_ONLY:
// YouTube refuses the server's address). With hosted processing such a row stays « Not started », says why on one
// more line, and its detail says what to do (the needs_computer fix's steps, no action button: it is in line already).
// Without hosted processing nothing changes: the computer makes every video.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {app, hostedUrl, ownUrl, ownKey} = require('./harness.cjs');

const FLAG = {reelbook_hosted_at: '2026-11-10T08:00:00Z'};
const person = meta => ({id: 'u1', email: 'u1@example.test', ...(meta ? {user_metadata: meta} : {})});
const onHosted = meta => ({remembered: {mode: 'hosted'}, sessions: {[hostedUrl]: person(meta)}});
const onOwn = meta => ({remembered: {mode: 'own', url: ownUrl, key: ownKey}, sessions: {[ownUrl]: person(meta)}});
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };
const AT = '2026-11-28T09:00:00.000Z';
const req = (id, url, extra = {}) => ({id, status: 'queued', url, theme: null, slug: null, note: null, reason: null, created_at: AT, processed_at: null, ...extra});
const themes = [{id: 'strength', title: 'Strength', groups: [], builtin: true, position: 0}];
const SHEET = {slug: 'curl', kind: 'sheet', theme: 'strength', group: 'Arms', title: 'Curl', summary: '', html: '<a href="#">Home</a>', exercises: [], source: {}, added_at: '2026-10-01T00:00:00Z'};
const QUEUE = () => [req('y', 'https://youtu.be/EXAMPLE'), req('s', 'https://www.youtube.com/shorts/EXAMPLE'),
  req('i', 'https://www.instagram.com/reel/EXAMPLE0001/'), req('t', 'https://www.tiktok.com/@someone/video/1'),
  req('m', 'https://youtu.be/BEING', {status: 'processing'})];
const tables = requests => ({user_themes: themes, sheets: [SHEET], notes: [], practice_log: [], requests, sessions: []});
const open = async who => { const page = await app({...who, stored: {'rb.welcome.u1': '1'}, tables: tables(QUEUE()), timerCap: 4000}); await settle(); await page.fire('otw-band'); return page; };
const row = (page, id) => { const m = new RegExp(`<button[^>]*data-row="${id}"[\\s\\S]*?</button>`).exec(page.element('queue').innerHTML); return m ? m[0] : ''; };
const detail = async (page, id) => {
  await page.element('queue').listeners.click({target: {closest: s => s === '[data-row]' ? {dataset: {row: id}, disabled: false} : null}}); await settle();
  return page.element('otw-row').innerHTML;
};
const LINE = 'YouTube videos need your computer.';

test('P10 YouTube: with hosted processing a YouTube row is Not started and says it needs the computer', async () => {
  const page = await open(onHosted(FLAG));
  for (const id of ['y', 's']) {
    assert.match(row(page, id), new RegExp(`<small class="why">${LINE.replace('.', '\\.')}</small>`), id);
    assert.match(row(page, id), /Not started/, id);
  }
  for (const id of ['i', 't', 'm']) assert.doesNotMatch(row(page, id), /need your computer/, `${id}: the server makes it`);
  const d = await detail(page, 'y');
  assert.match(d, /Make it on your computer\./);
  assert.match(d, /Set up your computer once: Settings, then Set up your computer\./);
  assert.match(d, /Leave it on: it picks up your videos on its next run\./);
  assert.doesNotMatch(d, /data-fixdone|Do it on my computer/, 'no button that would put it back in line: it is there already');
  assert.match(d, /data-move/, 'it can still move to a notebook');
  assert.match(d, /data-rdel/, 'and be removed');
  assert.doesNotMatch(d, /Nobody has started on it yet/);
});

test('P10 YouTube: without hosted processing a YouTube row is as any other', async () => {
  for (const who of [onHosted(null), onOwn(FLAG)]) {
    const page = await open(who);
    assert.doesNotMatch(page.element('queue').innerHTML, /need your computer/);
    assert.match(await detail(page, 'y'), /Nobody has started on it yet\./);
  }
});
