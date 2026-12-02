// The hosted service's privacy note (docs/privacy.md, public repo): one address in config.js (hosted.privacy), linked
// from Settings › Reelbook (« Privacy »), the hosted sign-up form and the waiting lists. A backend of one's own is not
// covered by the note: no link there.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {app, html, hostedUrl, ownUrl, ownKey} = require('./harness.cjs');

const NOTE = 'https://github.com/lt20/reelbook/blob/main/docs/privacy.md';
const withNote = {cfg: {privacy: NOTE}};
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r)); };
const tables = () => ({user_themes: [{id: 'strength', title: 'Strength', groups: [], builtin: true, position: 0}], sheets: [], sessions: [], notes: [], practice_log: [], requests: []});
const hosted = {remembered: {mode: 'hosted'}, sessions: {[hostedUrl]: {id: 'u1', email: 'u1@example.test'}}};
const own = {remembered: {mode: 'own', url: ownUrl, key: ownKey}, sessions: {[ownUrl]: {id: 'u2', email: 'u2@example.test'}}};
const open = async (who, hash, options = {}) => { const page = await app({...who, tables: tables(), hash, dom: true, ...options}); await settle(); return page; };

test('config.js — one address for the note, the public repo’s docs/privacy.md; index.html never writes it out', () => {
  const cfg = fs.readFileSync(path.join(__dirname, '../app/config.js'), 'utf8');
  assert.equal(cfg.split(NOTE).length - 1, 1, 'hosted.privacy, once');
  assert.match(cfg, /hosted: \{[^}]*?privacy: 'https:\/\/github\.com\/lt20\/reelbook\/blob\/main\/docs\/privacy\.md'/);
  assert.ok(!html.includes(NOTE), 'no copy of the address in index.html');
  assert.ok(fs.readFileSync(path.join(__dirname, '../scripts/public-export.sh'), 'utf8').includes('docs/privacy.md'), 'the note is in the public repo');
});

test('Settings › Reelbook — « Privacy » on the hosted backend: the note, in a new tab, same row as its neighbours', async () => {
  const row = html.match(/<a class="rb-row" id="s-privacy"[^>]*>[\s\S]*?<\/a>/)[0];
  assert.match(row, /target="_blank" rel="noopener" hidden>/);
  assert.match(row, /<span class="rb-ic"><svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2"/);
  assert.match(row, /<span class="rb-t">Privacy<small>How the hosted service handles your data<\/small><\/span><svg class="rb-chev"/);
  const page = await open(hosted, '#settings', withNote);
  assert.equal(page.element('s-privacy').hidden, false);
  assert.equal(page.element('s-privacy').href, NOTE);
});

test('Settings › Reelbook — no « Privacy » on an own backend (the note does not cover it), nor without an address', async () => {
  assert.equal((await open(own, '#settings', withNote)).element('s-privacy').hidden, true);
  assert.equal((await open(hosted, '#settings')).element('s-privacy').hidden, true);
});

test('Sign-up — « Privacy note » under the button on the hosted backend only, no consent sentence', async () => {
  assert.match(html, /id="a-submit">Sign in<\/button><\/div>\n {4}<p class="hint" id="a-privacy-row" hidden><a id="a-privacy" href="#" target="_blank" rel="noopener">Privacy note<\/a><\/p>/);
  assert.doesNotMatch(html, /By signing up|you agree to/i);
  const page = await app({tables: {}, ...withNote}); await settle();
  await page.fire('intro-signup'); await settle();
  assert.equal(page.element('auth-title').textContent, 'Create your account');
  assert.equal(page.element('a-privacy-row').hidden, false);
  assert.equal(page.element('a-privacy').href, NOTE);
  assert.equal(page.element('a-privacy').textContent, 'Privacy note');
  await page.fire('a-toggle'); await settle(); // Sign in instead: no link
  assert.equal(page.element('auth-title').textContent, 'Sign in');
  assert.equal(page.element('a-privacy-row').hidden, true);
});

test('Sign-up on an own backend (chosen in #setup) — no « Privacy note »', async () => {
  const page = await app({tables: {}, ...withNote}); await settle();
  await page.fire('intro-signin'); await settle(); await page.fire('a-toggle'); await settle();
  await page.fire('pick-own', 'change'); page.element('own-url').value = ownUrl; page.element('own-key').value = ownKey; await page.fire('own-form', 'submit'); await settle();
  assert.equal(page.element('auth-title').textContent, 'Create your account');
  assert.equal(page.element('a-privacy-row').hidden, true);
});

test('Waiting lists — « Privacy note » after the consent box, in #setup, on the landing and on a share link’s gate', async () => {
  for (const p of ['s', 'lp', 'g']) {
    assert.match(html, new RegExp(`id="${p}-wl-consent">[\\s\\S]*?</label>\\n {8}<p class="[\\w -]+" id="${p}-wl-pv-row"><a id="${p}-wl-pv" href="#" target="_blank" rel="noopener"( data-k="wl.pv")?>Privacy note</a></p>`), p);
  }
  const page = await app({tables: {}, ...withNote}); await settle();
  for (const p of ['s', 'lp', 'g']) { assert.equal(page.element(p + '-wl-pv').href, NOTE); assert.equal(page.element(p + '-wl-pv-row').hidden, false); }
  const bare = await app({tables: {}}); await settle();
  for (const p of ['s', 'lp', 'g']) assert.equal(bare.element(p + '-wl-pv-row').hidden, true, `${p}: no address, no line`);
  const landing = fs.readFileSync(path.join(__dirname, '../app/landing.js'), 'utf8');
  assert.equal(landing.split('"wl.pv"').length - 1, 2, 'wl.pv in French and English');
  assert.equal(landing.split("'au.privacy'").length - 1, 2, 'au.privacy in French and English');
});
