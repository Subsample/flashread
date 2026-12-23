/*
 * Laedt die echte Erweiterung in Chrome und Firefox (headless, Wegwerfprofil)
 * und liest damit Testseiten.  Start: node test/e2e.mjs [chrome|firefox]
 *
 * Ein Klick auf das Toolbar-Icon laesst sich nicht fernsteuern. Die Testkopie
 * bekommt deshalb Host-Rechte und startet auf jeder Testseite von selbst; alles
 * ab start() in background.js ist der echte Weg.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = {
  chrome: process.env.CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  firefox: process.env.FIREFOX || 'C:/Program Files/Mozilla Firefox/firefox.exe'
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- Testseiten --------------------------------------------------------------

const P = (n, tag = 'p') => Array.from({ length: n }, (_, i) =>
  `<${tag}>Absatz ${i} erklärt, warum das Lesen, wie wir es kennen, aus vielen kleinen Sprüngen besteht und nicht gleitet.</${tag}>`).join('\n');
const PAGES = {
  '/artikel': `<article><h1>Titel</h1>${P(12)}</article>`,
  '/wiki': `<div id="content" class="mw-body"><table class="infobox"><tr><td>INFOBOX</td></tr></table>
    <p>Anfang<sup class="reference"><a href="#1">[1]</a></sup> des Textes.</p>${P(12)}
    <svg><title>SVGTITEL</title></svg><table><tr><td>Zelle1</td><td>Zelle2</td></tr></table></div>`,
  '/formular': `<form id="aspnet"><div class="page-with-header"><nav>NAVI</nav>${P(12)}</div></form>`,
  '/teaser': `<div class="haupt">${P(20)}</div><article class="t">${'TEASER, kurzer Anrisstext. '.repeat(12)}</article>`
};

const stream = 'BT /F1 12 Tf 14 TL 50 750 Td ' + Array.from({ length: 30 }, (_, i) => `(Zeile ${i} mit etwas Text darin) Tj T*`).join(' ') + ' ET';
const PDF = `%PDF-1.4
1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj
2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj
3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj
4 0 obj<</Length ${stream.length}>>stream
${stream}
endstream endobj
5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj
trailer<</Size 6/Root 1 0 R>>
%%EOF`;

const server = http.createServer((req, res) => {
  if (req.url === '/dokument') { res.setHeader('Content-Type', 'application/pdf'); res.end(PDF); return; }
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.end(`<!DOCTYPE html><title>Test</title><body>${PAGES[req.url] || ''}</body>`);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

// --- Testkopie der Erweiterung -----------------------------------------------

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'flashread-e2e-'));
const ext = path.join(tmp, 'ext');
fs.cpSync(root, ext, { recursive: true, filter: (p) => !/[\\/](\.git|test|tools)$/.test(p) });
const manifest = JSON.parse(fs.readFileSync(path.join(ext, 'manifest.json'), 'utf8'));
manifest.host_permissions = ['http://127.0.0.1/*'];
fs.writeFileSync(path.join(ext, 'manifest.json'), JSON.stringify(manifest));
fs.appendFileSync(path.join(ext, 'background.js'), `
api.tabs.onUpdated.addListener((id, info, tab) => {
  if (info.status === 'complete' && /^http:/.test(tab.url || '')) start(tab);
});`);

// --- Fernsteuerung -----------------------------------------------------------

/** Nummerierte Anfragen ueber einen beliebigen Kanal. */
function rpc(send) {
  let id = 0;
  const open = new Map();
  return {
    call: (method, params = {}, extra = {}) => new Promise((resolve, reject) => {
      open.set(++id, { resolve, reject });
      send(JSON.stringify({ id, method, params, ...extra }));
      setTimeout(() => reject(new Error('Zeitueberschreitung: ' + method)), 20000).unref();
    }),
    receive(text) {
      const msg = JSON.parse(text);
      const job = open.get(msg.id);
      if (!job) return;
      open.delete(msg.id);
      if (msg.error) job.reject(new Error(JSON.stringify(msg.error) + (msg.message || '')));
      else job.resolve(msg.result);
    }
  };
}

async function chrome() {
  const proc = spawn(BIN.chrome, ['--headless=new', '--remote-debugging-pipe', '--enable-unsafe-extension-debugging',
    '--user-data-dir=' + path.join(tmp, 'chrome'), '--no-first-run', '--window-size=1280,800', 'about:blank'],
  { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  const { call, receive } = rpc((text) => proc.stdio[3].write(text + '\0'));
  let rest = '';
  proc.stdio[4].on('data', (d) => {
    const chunks = (rest + d).split('\0');
    rest = chunks.pop();
    chunks.forEach(receive);
  });
  const { id } = await call('Extensions.loadUnpacked', { path: ext });
  await until('Service Worker', async () => (await call('Target.getTargets')).targetInfos
    .some((t) => t.type === 'service_worker' && t.url.includes(id)));
  await sleep(500);
  const attach = async (targetId) => {
    const { sessionId } = await call('Target.attachToTarget', { targetId, flatten: true });
    const session = { sessionId };
    return {
      async eval(expression) {
        const r = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, session);
        if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails));
        return r.result.value;
      },
      async key(key) {
        for (const type of ['keyDown', 'keyUp']) await call('Input.dispatchKeyEvent', { type, key }, session);
      }
    };
  };
  return {
    proc,
    async open(url) { return attach((await call('Target.createTarget', { url })).targetId); },
    async find(part) {
      const t = (await call('Target.getTargets')).targetInfos.find((x) => x.type === 'page' && x.url.includes(part));
      return t && attach(t.targetId);
    }
  };
}

async function firefox() {
  const profile = path.join(tmp, 'firefox');
  fs.mkdirSync(profile);
  fs.writeFileSync(path.join(profile, 'user.js'), 'user_pref("extensions.originControls.grantByDefault", true);\n');
  const proc = spawn(BIN.firefox, ['--headless', '--no-remote', '--profile', profile, '--remote-debugging-port', '0', 'about:blank'],
    { stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: '1' } });   // Zugriff auf moz-extension:
  const address = await new Promise((resolve, reject) => {
    let log = '';
    proc.stderr.on('data', (d) => {
      const m = /BiDi listening on (ws:\S+)/.exec(log += d);
      if (m) resolve(m[1]);
    });
    setTimeout(() => reject(new Error('Firefox antwortet nicht: ' + log)), 30000).unref();
  });
  const ws = new WebSocket(address + '/session');
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  const { call, receive } = rpc((text) => ws.send(text));
  ws.onmessage = (ev) => receive(ev.data);
  await call('session.new', { capabilities: {} });
  await call('webExtension.install', { extensionData: { type: 'path', path: ext } });
  const attach = (context) => ({
    async eval(expression) {
      const r = await call('script.evaluate', { expression: `(async () => JSON.stringify(await (${expression})))()`, target: { context }, awaitPromise: true });
      if (r.type === 'exception') throw new Error(r.exceptionDetails.text);
      return r.result.value === undefined ? undefined : JSON.parse(r.result.value);
    },
    async key(key) {
      const value = { Escape: '\uE00C', ArrowRight: '\uE014', ArrowUp: '\uE013' }[key] || key;
      await call('input.performActions', { context, actions: [{ type: 'key', id: 'k', actions: [{ type: 'keyDown', value }, { type: 'keyUp', value }] }] });
    }
  });
  return {
    proc,
    async open(url) {
      const { context } = await call('browsingContext.create', { type: 'tab' });
      await call('browsingContext.navigate', { context, url, wait: 'none' });
      return attach(context);
    },
    async find(part) {
      const c = (await call('browsingContext.getTree')).contexts.find((x) => x.url.includes(part));
      return c && attach(c.context);
    }
  };
}

// --- Ablauf ------------------------------------------------------------------

const Q = (sel) => `document.getElementById('flashread-host')?.shadowRoot.querySelector('${sel}')`;
async function until(what, probe) {
  let last;
  for (let i = 0; i < 100; i++) {
    try { last = await probe(); if (last) return last; } catch (err) { last = err; }
    await sleep(100);
  }
  throw new Error('Nie eingetreten: ' + what + ' (zuletzt ' + last + ')');
}

async function suite(name, browser) {
  const check = async (label, fn) => {
    try { await fn(); console.log(`ok     ${name}: ${label}`); }
    catch (err) { process.exitCode = 1; console.log(`FEHLER ${name}: ${label}\n       ${err.message}`); }
  };
  const reader = async (url) => {
    const page = await browser.open(base + url);
    await until('Reader auf ' + url, () => page.eval(`!!${Q('.fr-word')} && ${Q('.fr-word')}.textContent.length > 0`));
    return page;
  };
  const total = (page) => page.eval(`Number(${Q('.fr-pos')}.textContent.split('/')[1])`);
  const position = (page) => page.eval(`parseInt(${Q('.fr-pos')}.textContent)`);

  await check('Anzeige, Blickachse, Tasten', async () => {
    const page = await reader('/artikel');
    assert.equal(await page.eval(`getComputedStyle(${Q('.fr-root')}).display`), 'flex', 'reader.css fehlt');
    assert.ok(await total(page) > 150);
    await page.key(' ');
    await until('Pause', () => page.eval(`${Q('.fr-root')}.classList.contains('is-paused')`));
    const before = await position(page);
    await page.key('ArrowRight');
    assert.equal(await position(page), before + 10);
    const off = await page.eval(`(() => { const p = ${Q('.fr-pivot')}.getBoundingClientRect(), w = ${Q('.fr-word')}.getBoundingClientRect();
      return Math.abs(p.left + p.width / 2 - w.left - w.width / 2); })()`);
    assert.ok(off < 1, `Pivot ${off} px neben der Achse`);
    await page.key('ArrowUp');
    assert.equal(await page.eval(`${Q('.fr-wpm')}.textContent`), '375 wpm');
    await page.key('Escape');
    await until('geschlossen', () => page.eval(`!document.getElementById('flashread-host')`));
  });

  await check('Position und Tempo bleiben erhalten', async () => {
    const page = await reader('/artikel');
    await until('Startdialog', () => page.eval(`!${Q('.fr-resume')}.hidden`));
    assert.equal(await page.eval(`${Q('.fr-wpm')}.textContent`), '375 wpm');
    await page.key(' ');
    await until('Fortsetzen', () => page.eval(`${Q('.fr-resume')}.hidden`));
    assert.ok(await position(page) >= 10);
    await page.key('Escape');
  });

  await check('gehaltene Pfeiltaste haelt den Reader nicht an', async () => {
    const page = await reader('/formular');
    for (let i = 0; i < 10; i++) await page.key('ArrowRight');
    const at = await position(page);
    await sleep(2500);
    assert.ok(await position(page) >= at + 3);
    await page.key('Escape');
  });

  const first = async (url) => {
    const page = await reader(url);
    const n = await total(page);
    const seen = await page.eval(`new Promise((done) => { const w = ${Q('.fr-word')}, out = []; const t = setInterval(() => {
      if (w.textContent !== out.at(-1)) out.push(w.textContent); if (out.length > 8) { clearInterval(t); done(out.join(' ')); } }, 15); })`);
    await page.key('Escape');
    return { n, seen };
  };

  const perParagraph = 18;
  await check('Wikipedia: ohne Infobox und Fussnoten', async () => {
    const { n, seen } = await first('/wiki');
    assert.match(seen, /Anfang des Textes\./);
    assert.doesNotMatch(seen, /INFOBOX|\[1\]/);
    assert.equal(n, 3 + 12 * perParagraph + 2);      // samt zweier getrennter Zellen, ohne SVG-Titel
  });
  await check('Seite komplett in <form>', async () => {
    const page = await reader('/formular');
    assert.equal(await total(page), 12 * perParagraph);
  });
  await check('Teaser verdraengt nicht den Haupttext', async () => {
    assert.ok((await first('/teaser')).n >= 20 * perParagraph);
  });

  await check('PDF ohne .pdf in der Adresse', async () => {
    await browser.open(base + '/dokument');
    const page = await until('PDF-Seite', () => browser.find('pdf-viewer.html'));
    await until('PDF gelesen', () => page.eval(`!document.getElementById('done').hidden`));
    assert.match(await page.eval(`document.getElementById('doneMeta').textContent`), /1 Seite · 180 Wörter/);
    await page.eval(`(document.getElementById('start').click(), 1)`);
    await until('Reader', () => page.eval(`!!${Q('.fr-word')}`));
    assert.equal(await page.eval(`getComputedStyle(${Q('.fr-root')}).display`), 'flex');
  });
}

const wanted = process.argv[2] ? [process.argv[2]] : ['chrome', 'firefox'];
await Promise.all(wanted.map(async (name) => {
  let browser;
  try {
    browser = await { chrome, firefox }[name]();
    await suite(name, browser);
  } catch (err) {
    process.exitCode = 1;
    console.log(`FEHLER ${name}: ${err.message}`);
  } finally {
    browser?.proc.kill();
  }
}));
server.close();
server.closeAllConnections();
await sleep(1500);
try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }); } catch (_) { /* Browser haelt noch Dateien */ }
process.exit();
