/*
 * Tests fuer die Teile ohne DOM. Start: node --test test/unit.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { _intern as pdf, extractPdfText } from '../lib/pdftext.js';

// PDF.js legt beim Laden eine DOMMatrix an, braucht sie fuer Text aber nie.
globalThis.DOMMatrix ??= class {};

const store = (fail = () => false) => {
  const data = {};
  return {
    data,
    async get(k) {
      if (k === null) return structuredClone(data);
      return k in data ? { [k]: structuredClone(data[k]) } : {};
    },
    async set(o) { if (fail()) throw new Error('QUOTA'); Object.assign(data, structuredClone(o)); },
    async remove(k) { for (const key of [].concat(k)) delete data[key]; }
  };
};
let syncBroken = false;
globalThis.FRAPI = { storage: { sync: store(() => syncBroken), local: store() } };
for (const f of ['settings', 'tokenize', 'rsvp']) {
  (0, eval)(fs.readFileSync(new URL(`../lib/${f}.js`, import.meta.url), 'utf8'));
}
const { FRTokenize: tokenize, FRSettings: settings, FR_MAX_WORDS } = globalThis;
const { splitAtPivot, isSentenceEnd, Timeline } = globalThis.FRRsvp;

test('tokenize: Absaetze, Satzzeichen, Trennstriche', () => {
  const t = tokenize('Eins zwei – drei.\n\n• Vier « cinq » sechs\r\nLese\u00ADzeit');
  assert.deepEqual(t.words, ['Eins', 'zwei\u00A0–', 'drei.', 'Vier', '«\u00A0cinq\u00A0»', 'sechs', 'Lesezeit']);
  assert.deepEqual([...t.paraEnd], [0, 0, 1, 0, 0, 1, 1]);
  assert.equal(tokenize(' \n ').words.length, 0);
});

test('tokenize: Obergrenze gilt auch in einem einzigen Absatz', () => {
  const t = tokenize('a '.repeat(FR_MAX_WORDS + 5000));
  assert.equal(t.words.length, FR_MAX_WORDS);
  assert.ok(t.truncated);
  assert.equal(t.paraEnd.at(-1), 1);
  assert.equal(tokenize('a '.repeat(FR_MAX_WORDS)).truncated, false);
});

test('tokenize: Schriften ohne Leerzeichen und ueberlange Adressen', () => {
  const ja = '今日は天気がいいですね。散歩に行きましょう。';
  const t = tokenize(ja);
  assert.ok(t.words.length > 5);
  assert.equal(t.words.join(''), ja);
  const url = 'https://example.org/ein/sehr/langer/pfad/zu-einer-datei.html?mit=parametern';
  const u = tokenize(url).words;
  assert.ok(u.every((w) => w.length <= 32));
  assert.equal(u.join(''), url);
});

test('Pivot ist immer ein Buchstabe oder eine Ziffer', () => {
  assert.deepEqual(splitAtPivot('Lesegeschwindigkeit'), ['Lesege', 's', 'chwindigkeit']);
  assert.deepEqual(splitAtPivot('a'), ['', 'a', '']);
  assert.deepEqual(splitAtPivot(''), ['', '', '']);
  for (const w of ['in der', '„Haus“', '(a)', '«\u00A0mot\u00A0»', 'a – b', '100 %', 'e\u0301te\u0301']) {
    const parts = splitAtPivot(w);
    assert.equal(parts.join(''), w);
    assert.match(parts[1], /^[\p{L}\p{N}]\p{M}*$/u, w);
  }
  assert.deepEqual(splitAtPivot('😀'), ['', '😀', '']);
});

test('Satzende: Anfuehrungszeichen ja, Abkuerzungen nein', () => {
  for (const w of ['Ende.', 'Ende.“', 'Was?»', 'gut!)', '1990.', 'usw.', '…', 'ですね。']) assert.ok(isSentenceEnd(w), w);
  for (const w of ['z.B.', 'd.h.', 'Dr.', '(vgl.', 'J.', '3.', 'Wort', 'Wort,']) assert.ok(!isSentenceEnd(w), w);
});

test('Timeline: Einheiten decken alle Woerter ab, Restzeit ist exakt', () => {
  const tokens = tokenize('Dies ist ein Satz. Und, noch ein laengerer Satz\n\nNeuer Absatz hier');
  for (const size of [1, 2, 3]) {
    const line = new Timeline(tokens, size, true);
    const all = Array.from({ length: line.length }, (_, i) => line.text(i));
    assert.equal(all.join(' '), tokens.words.join(' '));
    for (let w = 0; w < tokens.words.length; w++) {
      const i = line.indexOfWord(w);
      assert.ok(line.starts[i] <= w && w < line.starts[i + 1]);
    }
    let sum = 0;
    for (let i = 0; i < line.length; i++) sum += line.duration(i, 300);
    assert.ok(Math.abs(sum / 1000 - line.remaining(0, 300)) < 1e-6);
  }
  assert.equal(new Timeline(tokens, 3).text(1), 'Satz.');
  assert.equal(new Timeline(tokenize('a b c'), 1, false).duration(0, 600), 100);
});

test('Einstellungen: Ausfall von sync verliert nichts', async () => {
  await settings.save({ wpm: 400 });
  syncBroken = true;
  await settings.save({ wpm: 500 });
  assert.equal((await settings.load()).wpm, 500);
  syncBroken = false;
  await Promise.all([settings.save({ theme: 'sepia' }), settings.save({ fontSize: 80 })]);
  const s = await settings.load();
  assert.deepEqual([s.wpm, s.theme, s.fontSize], [500, 'sepia', 80]);
  assert.ok(!('settingsPending' in FRAPI.storage.local.data));
});

test('Positionen: Uebernahme aus 1.2.2, Reihenfolge, Obergrenze', async () => {
  FRAPI.storage.local.data.positions = { 'https://alt.de/x': { index: 9, total: 99, ts: 1 } };
  assert.equal((await settings.getPosition('https://alt.de/x#a')).index, 9);
  settings.setPosition('https://a.de/', 50, 100, '');
  await settings.clearPosition('https://a.de/');
  assert.equal(await settings.getPosition('https://a.de/'), null);
  for (let i = 0; i < 70; i++) await settings.setPosition('pdf:' + i, i, 100, '');
  assert.equal(await settings.countPositions(), 60);
  assert.equal((await settings.getPosition('pdf:69')).index, 69);
  await settings.clearPositions();
  assert.equal(await settings.countPositions(), 0);
});

const item = (str, x, y, width, h = 10) => ({ str, width, height: h, transform: [h, 0, 0, h, x, y] });
const paras = (...pages) => pdf.linesToParagraphs(
  pdf.stripRunningHeads(pages.map(pdf.itemsToLines)).map(pdf.orderColumns)).split('\n\n');

test('PDF: zwei Spalten unter einer vollbreiten Ueberschrift', () => {
  const page = [item('Titel quer ueber die Seite', 50, 760, 500, 18)];
  for (let i = 0; i < 10; i++) page.push(item('L' + i, 50, 740 - i * 12, 230), item('R' + i, 320, 739 - i * 12, 230));
  assert.deepEqual(paras(page), ['Titel quer ueber die Seite', 'L0 L1 L2 L3 L4 L5 L6 L7 L8 L9 R0 R1 R2 R3 R4 R5 R6 R7 R8 R9']);
});

test('PDF: eine Spalte im Flattersatz bleibt eine Spalte', () => {
  const page = Array.from({ length: 12 }, (_, i) => item('z' + i, 50, 700 - i * 12, i % 3 ? 300 : 480));
  assert.equal(paras(page).join(' '), Array.from({ length: 12 }, (_, i) => 'z' + i).join(' '));
});

test('PDF: Hochstellung reisst die Zeile nicht auseinander', () => {
  assert.deepEqual(pdf.itemsToLines([item('Energie', 50, 700, 40), item('2', 90, 704, 4, 6), item('ist gut', 98, 700, 40)])
    .map((l) => l.text), ['Energie2 ist gut']);
});

test('PDF: Silbentrennung ja, Ergaenzungsstrich nein', () => {
  const lines = (...t) => t.map((s, i) => item(s, 50, 700 - i * 12, 400));
  assert.deepEqual(paras(lines('Die Lese-', 'geschwindigkeit')), ['Die Lesegeschwindigkeit']);
  assert.deepEqual(paras(lines('Alle Vor-', 'und Nachteile')), ['Alle Vor- und Nachteile']);
});

test('PDF: Kopfzeile samt Seitenzahl faellt weg', () => {
  const pages = Array.from({ length: 6 }, (_, n) => [
    item(n % 2 ? 'Kapitel' : 'Buchtitel', 50, 800, 60), item(String(n + 1), 500, 800, 8),
    item('Text' + 'abcdef'[n], 50, 700, 400), item('mehr' + 'abcdef'[n], 50, 688, 400)]);
  const text = paras(...pages).join(' ');
  assert.doesNotMatch(text, /Kapitel|Buchtitel|\d/);
  assert.match(text, /Texta mehra Textb/);
});

/** Kleinstes PDF, um die echte PDF.js-Strecke zu pruefen. */
function makePdf(lines) {
  const stream = 'BT /F1 12 Tf 14 TL 50 750 Td ' + lines.map((l) => `(${l}) Tj T*`).join(' ') + ' ET';
  const objs = ['<</Type/Catalog/Pages 2 0 R>>', '<</Type/Pages/Kids[3 0 R]/Count 1>>',
    '<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>',
    `<</Length ${stream.length}>>stream\n${stream}\nendstream`, '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>'];
  let out = '%PDF-1.4\n';
  const at = objs.map((o, i) => { const p = out.length; out += `${i + 1} 0 obj${o}endobj\n`; return p; });
  const xref = out.length;
  out += `xref\n0 6\n0000000000 65535 f \n${at.map((p) => String(p).padStart(10, '0') + ' 00000 n \n').join('')}`
    + `trailer<</Size 6/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF`;
  return new TextEncoder().encode(out);
}

test('PDF: ganze Strecke mit PDF.js', async () => {
  const r = await extractPdfText(makePdf(['Hallo Welt, dies ist die Lese-', 'geschwindigkeit im Test.']));
  assert.equal(r.text, 'Hallo Welt, dies ist die Lesegeschwindigkeit im Test.');
  assert.equal(r.numPages, 1);
  assert.ok(r.id);
  await assert.rejects(extractPdfText(new Uint8Array([1, 2, 3, 4])));
});
