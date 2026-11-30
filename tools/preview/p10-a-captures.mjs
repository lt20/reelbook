// P10 A: captures of the hosted mode per account (docs/audit-design/captures/p10/A), WebKit iPhone 14, light and
// dark, reduced motion: the queue of a hosted account (« We're retrying », « Being made ») and the same data on a
// computer account; the first steps on home in both. A hosted account is ?hosted on the fake backend (the server's
// flag in user_metadata); the preview is on the hosted backend by default.
// The synthetic fixtures get their failure reasons before the fake backend reads them (a setter on window.__FAKE):
// req-3 fails with fetch_blocked, and two more failures are added (processing_failed, signin_required).
// Before: tools/preview/build.sh <out>, then tools/preview/serve.sh <out> 8821.
// usage: node tools/preview/p10-a-captures.mjs <shots dir> <port>
import {createRequire} from 'node:module'; import {homedir} from 'node:os'; import {join} from 'node:path'; import {mkdirSync, writeFileSync} from 'node:fs';
const {webkit, devices} = createRequire(import.meta.url)(join(homedir(), '.cache/reelbook-e2e/node_modules/playwright'));
const [,, OUT, PORT] = process.argv; mkdirSync(OUT, {recursive: true});
const BASE = `http://127.0.0.1:${PORT}/index.html`;
const MORE = [
  {id: 'req-pf', url: 'https://www.instagram.com/reel/PREVIEW0301/', status: 'error', reason: 'processing_failed', theme: 'strength', slug: null, note: 'The run stopped before the sheet was written.', created_at: '2026-11-02T06:30:00Z', processed_at: '2026-11-03T09:10:00Z'},
  {id: 'req-si', url: 'https://www.tiktok.com/@coach.demo/video/7400000000000000302', status: 'error', reason: 'signin_required', theme: 'yoga', slug: null, note: 'TikTok showed a login wall.', created_at: '2026-11-01T18:00:00Z', processed_at: '2026-11-03T09:05:00Z'}
];
const init = `(() => { let f; Object.defineProperty(window, '__FAKE', {configurable: true, get: () => f, set: v => {
  f = v; const r = (f.requests || []).find(x => x.id === 'req-3');
  if (r) Object.assign(r, {status: 'error', reason: 'fetch_blocked', note: 'YouTube refused the fetch.', processed_at: '2026-11-03T09:00:00Z'});
  f.requests = [...(f.requests || []), ...${JSON.stringify(MORE)}];
  f.requests.forEach(x => { if (!('reason' in x)) x.reason = null; }); }}); })();`;
const queue = async p => { await p.waitForSelector('#otw-band:not([hidden])'); await p.waitForTimeout(400); await p.click('#otw-band'); await p.waitForSelector('#otw-dlg[open] #queue .q'); await p.waitForTimeout(500); };
const first = async p => { await p.waitForSelector('#first-steps:not([hidden])'); await p.waitForTimeout(400); };
const NEW = 'empty=sheets,sessions&links=2'; // an account with two links sent and no sheet yet (P8 R1)
const S = {
  '01-queue-hosted': {q: '?hosted', run: queue},
  '02-queue-computer': {q: '', run: queue},
  '03-first-steps-hosted': {q: `?hosted&${NEW}`, run: first},
  '04-first-steps-computer': {q: `?${NEW}`, run: first}
};
const text = id => `(() => { const e = document.getElementById(${JSON.stringify(id)}); return e && !e.hidden ? e.innerText.replace(/\\s+/g, ' ').trim() : null; })()`;
const b = await webkit.launch(); const report = [];
for (const [name, s] of Object.entries(S)) for (const scheme of ['light', 'dark']) {
  const c = await b.newContext({...devices['iPhone 14'], deviceScaleFactor: 1.5, colorScheme: scheme, reducedMotion: 'reduce'});
  await c.route(/supabase\.co/, r => r.abort());
  await c.addInitScript(init);
  const p = await c.newPage(); const errs = []; p.on('pageerror', e => errs.push(String(e))); p.on('console', m => { if (m.type() === 'error') errs.push(m.text()); });
  await p.goto(BASE + s.q); await s.run(p);
  await p.screenshot({path: join(OUT, `${name}-${scheme}.png`)});
  report.push({name, scheme, band: await p.evaluate(text('otw-band')), sections: await p.evaluate(() => [...document.querySelectorAll('#otw-dlg[open] #queue .otw-sec')].map(h => h.innerText.replace(/\s+/g, ' ').trim())),
    mode: await p.evaluate(() => document.getElementById('otw-dlg').open ? document.getElementById('otw-mode').textContent : null), first: await p.evaluate(text('first-steps')), errs});
  await c.close();
}
await b.close(); writeFileSync(join(OUT, 'report.json'), JSON.stringify(report, null, 1)); console.log(JSON.stringify(report, null, 1));
process.exit(report.some(r => r.errs.length) ? 1 : 0);
