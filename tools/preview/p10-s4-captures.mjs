// P10 S4: captures of a served account (docs/audit-design/captures/p10-s2), WebKit iPhone 14, light and dark, reduced
// motion. ?served=<used> on the fake backend: my_processing() serves the account (<used> of 10). Two links are added
// before the fake backend reads them: req-w (an Instagram reel not started) and req-l (a video over 3 minutes).
// P10 S7: ?owner[=paused|quiet] — owner_dashboard() answers as to the owner: « Server dashboard » in Settings › Reelbook
// and the #settings/server page (shots 24 to 29; 29: 120 % of a lowered cap). A third argument keeps the shots whose name matches it (a regular expression);
// report.json then keeps the other shots' lines.
// Before: tools/preview/build.sh <out>, then tools/preview/serve.sh <out> 8824.
// usage: node tools/preview/p10-s4-captures.mjs <shots dir> <port> [<name filter>]
import {createRequire} from 'node:module'; import {homedir} from 'node:os'; import {join} from 'node:path'; import {existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
const {webkit, devices} = createRequire(import.meta.url)(join(homedir(), '.cache/reelbook-e2e/node_modules/playwright'));
const [,, OUT, PORT, ONLY] = process.argv; mkdirSync(OUT, {recursive: true});
const BASE = `http://127.0.0.1:${PORT}/index.html`;
const MORE = [
  {id: 'req-w', url: 'https://www.instagram.com/reel/PREVIEW0401/', status: 'queued', reason: null, theme: 'strength', slug: null, note: null, created_at: '2026-11-29T08:00:00Z', processed_at: null},
  {id: 'req-l', url: 'https://www.tiktok.com/@coach.demo/video/7400000000000000401', status: 'error', reason: 'too_long', theme: 'yoga', slug: null, note: 'The video is 7 minutes long.', created_at: '2026-11-29T07:00:00Z', processed_at: '2026-11-29T07:02:00Z'}
];
// Codex pass 3 of #160: &retry adds req-r, an Instagram reel the server tries again (queued, fetch_blocked)
const RETRY = {id: 'req-r', url: 'https://www.instagram.com/reel/PREVIEW0402/', status: 'queued', reason: 'fetch_blocked', theme: 'strength', slug: null, note: null, created_at: '2026-11-29T09:00:00Z', processed_at: null};
const init = `(() => { let f; Object.defineProperty(window, '__FAKE', {configurable: true, get: () => f, set: v => {
  f = v; f.requests = [...(new URLSearchParams(location.search).has('retry') ? [${JSON.stringify(RETRY)}] : []), ...${JSON.stringify(MORE)}, ...(f.requests || [])]; f.requests.forEach(x => { if (!('reason' in x)) x.reason = null; }); }}); })();`;
const queue = async p => { await p.waitForSelector('#otw-band:not([hidden])'); await p.waitForTimeout(600); await p.click('#otw-band'); await p.waitForSelector('#otw-dlg[open] #queue .q'); await p.waitForTimeout(500); };
const row = id => async p => { await queue(p); await p.click(`#queue [data-row="${id}"]`); await p.waitForSelector('#otw-row:not([hidden])'); await p.waitForTimeout(400); };
const settings = sel => async p => { await p.waitForSelector(sel); await p.waitForTimeout(700); };
const S = {
  '01-queue-waits-and-too-long': {q: '?served=10', run: queue},
  '02-detail-waits-next-month': {q: '?served=10', run: row('req-w')},
  '03-detail-too-long': {q: '?served=7', run: row('req-l')},
  '04-settings-videos-this-month': {q: '?served=7&quota', h: '#settings/account', run: settings('#s-usage:not([hidden])')},
  '05-add-sheet-count': {q: '?served=7', run: async p => { await p.waitForSelector('#add-video-fab:not([hidden])'); await p.waitForTimeout(600); await p.click('#add-video-fab'); await p.waitForSelector('#add-dlg[open] #f-month:not([hidden])'); await p.waitForTimeout(400); }},
  '06-feedback-sheet': {q: '?served=7', h: '#settings', run: async p => { await p.waitForSelector('#s-feedback:not([hidden])'); await p.waitForTimeout(400); await p.click('#s-feedback'); await p.waitForSelector('#fb-dlg[open]'); await p.fill('#fb-body', 'The rest timer is hard to read in the sun.'); await p.waitForTimeout(300); }},
  '07-feedback-sent': {q: '?served=7', h: '#settings', run: async p => { await p.waitForSelector('#s-feedback:not([hidden])'); await p.waitForTimeout(400); await p.click('#s-feedback'); await p.fill('#fb-body', 'The rest timer is hard to read in the sun.'); await p.click('#fb-send'); await p.waitForSelector('#fb-done:not([hidden])'); await p.waitForTimeout(300); }},
  '08-welcome-served': {q: '?served=0&empty=sheets,sessions', h: '#welcome', full: true, run: settings('#w-steps li')},
  '09-settings-computer-optional': {q: '?served=7', h: '#settings/computer', run: settings('#s-computer:not([hidden])')},
  '11-queue-busy': {q: '?served=7&waiting=paused', run: queue},
  '12-detail-busy': {q: '?served=7&waiting=paused', run: row('req-w')},
  '13-detail-too-long-handed-to-computer': {q: '?served=7&caps=too_long_handover', run: async p => { await row('req-l')(p); await p.click('#otw-row [data-fixdone]'); await p.waitForTimeout(600); await p.click('#queue [data-row="req-l"]'); await p.waitForSelector('#otw-row:not([hidden])'); await p.waitForTimeout(400); }},
  // Codex pass 2 of #160
  '14-settings-month-without-quota': {q: '?served=7', h: '#settings/account', run: settings('#s-usage:not([hidden])')},
  '15-welcome-limit-zero': {q: '?served=0&limit=0&empty=sheets,sessions', h: '#welcome', full: true, run: async p => { await p.waitForSelector('#w-steps li'); await p.waitForTimeout(700); await p.evaluate(() => { document.querySelector('details.guide').open = true; }); await p.waitForTimeout(300); }},
  '16-how-it-works-limit-zero': {q: '?served=0&limit=0&empty=sheets,sessions', run: async p => { await p.waitForSelector('#howto:not([hidden])'); await p.waitForTimeout(600); await p.evaluate(() => document.getElementById('howto').scrollIntoView()); await p.waitForTimeout(300); }},
  '17-detail-too-long-not-served': {q: '', run: row('req-l')},
  // Codex pass 3 of #160
  '18-queue-retry-month-full': {q: '?served=10&retry', run: queue},
  '19-detail-retry-month-full': {q: '?served=10&retry', run: row('req-r')},
  '20-home-first-steps-limit-zero': {q: '?served=0&limit=0&empty=sheets,sessions', run: async p => { await p.waitForSelector('#first-steps:not([hidden])'); await p.waitForTimeout(700); }},
  '21-queue-limit-zero': {q: '?served=0&limit=0', run: async p => { await queue(p); await p.evaluate(() => document.getElementById('otw-mode').scrollIntoView({block: 'end'})); await p.waitForTimeout(300); }},
  '22-feedback-not-sent': {q: '?served=7&fb=empty', h: '#settings', run: async p => { await p.waitForSelector('#s-feedback:not([hidden])'); await p.waitForTimeout(400); await p.click('#s-feedback'); await p.fill('#fb-body', 'The rest timer is hard to read in the sun.'); await p.click('#fb-send'); await p.waitForSelector('#fb-err:not([hidden])'); await p.waitForTimeout(300); }},
  '23-feedback-gone': {q: '?served=7&fb=gone', h: '#settings', run: async p => { await p.waitForSelector('#s-feedback:not([hidden])'); await p.waitForTimeout(400); await p.click('#s-feedback'); await p.fill('#fb-body', 'The rest timer is hard to read in the sun.'); await p.click('#fb-send'); await p.waitForSelector('#fb-err:not([hidden])'); await p.waitForTimeout(300); }},
  // P10 S7: the owner's server dashboard
  '24-settings-server-dashboard-row': {q: '?served=7&owner', h: '#settings', run: async p => { await p.waitForSelector('#s-admin:not([hidden])'); await p.waitForTimeout(500); await p.evaluate(() => document.getElementById('s-admin').scrollIntoView({block: 'center'})); await p.waitForTimeout(300); }},
  '25-admin-dashboard': {q: '?served=7&owner', h: '#settings/server', run: settings('#adm-body .adm-top')},
  '26-admin-dashboard-paused': {q: '?served=7&owner=paused', h: '#settings/server', run: settings('#adm-body .adm-badge')},
  '27-admin-dashboard-latest': {q: '?served=7&owner', h: '#settings/server', run: async p => { await p.waitForSelector('#adm-body .adm-top'); await p.waitForTimeout(500); await p.evaluate(() => document.getElementById('adm-foot').scrollIntoView({block: 'end'})); await p.waitForTimeout(300); }},
  '28-admin-dashboard-quiet': {q: '?served=7&owner=quiet', h: '#settings/server', run: settings('#adm-body .adm-top')},
  '29-admin-dashboard-over-cap': {q: '?served=7&owner=over', h: '#settings/server', run: settings('#adm-body .adm-bar.full')},
  '10-settings-root-feedback-row': {q: '?served=7', h: '#settings', run: async p => { await p.waitForSelector('#s-feedback:not([hidden])'); await p.waitForTimeout(500); await p.evaluate(() => document.getElementById('s-reelbook').scrollIntoView()); await p.waitForTimeout(300); }}
};
const b = await webkit.launch(); const report = [];
for (const [name, s] of Object.entries(S)) for (const scheme of ['light', 'dark']) {
  if (ONLY && !new RegExp(ONLY).test(name)) continue;
  const c = await b.newContext({...devices['iPhone 14'], deviceScaleFactor: 1.5, colorScheme: scheme, reducedMotion: 'reduce'});
  await c.route(/supabase\.co/, r => r.abort());
  await c.addInitScript(init);
  const p = await c.newPage(); const errs = []; p.on('pageerror', e => errs.push(String(e))); p.on('console', m => { if (m.type() === 'error') errs.push(m.text()); });
  try { await p.goto(BASE + s.q + (s.h || '')); await s.run(p); await p.screenshot({path: join(OUT, `${name}-${scheme}.png`), fullPage: !!s.full}); }
  catch (e) { errs.push('step: ' + String(e).split('\n')[0]); }
  report.push({name, scheme, errs});
  await c.close();
}
const kept = ONLY && existsSync(join(OUT, 'report.json')) ? JSON.parse(readFileSync(join(OUT, 'report.json'), 'utf8')).filter(r => !report.some(n => n.name === r.name && n.scheme === r.scheme)) : [];
await b.close(); writeFileSync(join(OUT, 'report.json'), JSON.stringify([...kept, ...report], null, 1)); console.log(JSON.stringify(report.filter(r => r.errs.length), null, 1));
process.exit(report.some(r => r.errs.length) ? 1 : 0);
