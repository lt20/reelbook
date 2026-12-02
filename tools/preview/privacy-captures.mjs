// The privacy note's links (hosted backend): Settings › Reelbook › Privacy, the sign-up form, the waiting list of #setup.
// WebKit iPhone 14, light and dark, reduced motion.
// Before: tools/preview/build.sh <out>, then tools/preview/serve.sh <out> 8831.
// usage: node tools/preview/privacy-captures.mjs <shots dir> <port>
import {createRequire} from 'node:module'; import {homedir} from 'node:os'; import {join} from 'node:path'; import {mkdirSync, writeFileSync} from 'node:fs';
const {webkit, devices} = createRequire(import.meta.url)(join(homedir(), '.cache/reelbook-e2e/node_modules/playwright'));
const [,, OUT, PORT] = process.argv; mkdirSync(OUT, {recursive: true});
const BASE = `http://127.0.0.1:${PORT}/index.html`;
const into = id => `document.getElementById('${id}').scrollIntoView({block: 'center'})`;
const S = {
  '01-settings-privacy-row': {q: '', h: '#settings', run: async p => { await p.waitForSelector('#s-privacy:not([hidden])'); await p.evaluate(into('s-privacy')); await p.waitForTimeout(500); }},
  '02-signup-privacy-note': {q: '?noauth', h: '', run: async p => { await p.click('#intro-signup'); await p.waitForSelector('#a-privacy-row:not([hidden])', {timeout: 8000}); await p.waitForTimeout(500); }},
  '03-waitlist-privacy-note': {q: '?noauth&seats=50&invites=0', h: '', run: async p => { await p.click('#intro-signin'); await p.waitForSelector('#auth-form:not([hidden])'); await p.click('#a-toggle'); await p.waitForSelector('#s-full:not([hidden])', {timeout: 8000}); await p.evaluate(into('s-wl-pv')); await p.waitForTimeout(500); }}
};
const b = await webkit.launch(); const report = [];
for (const [name, s] of Object.entries(S)) for (const scheme of ['light', 'dark']) {
  const c = await b.newContext({...devices['iPhone 14'], deviceScaleFactor: 1.5, colorScheme: scheme, reducedMotion: 'reduce'});
  await c.route(/supabase\.co/, r => r.abort());
  const p = await c.newPage(); const errs = []; p.on('pageerror', e => errs.push(String(e))); p.on('console', m => { if (m.type() === 'error') errs.push(m.text()); });
  try { await p.goto(BASE + s.q + s.h); await s.run(p); await p.screenshot({path: join(OUT, `${name}-${scheme}.png`)}); }
  catch (e) { errs.push('step: ' + String(e).split('\n')[0]); }
  report.push({name, scheme, errs});
  await c.close();
}
await b.close(); writeFileSync(join(OUT, 'report.json'), JSON.stringify(report, null, 1)); console.log(JSON.stringify(report.filter(r => r.errs.length), null, 1));
process.exit(report.some(r => r.errs.length) ? 1 : 0);
