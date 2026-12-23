/*
 * FlashRead - lib/pdf-compat.mjs
 * ---------------------------------------------------------------------------
 * PDF.js 6 benutzt sehr junge Sprachfunktionen. Map.getOrInsertComputed etwa
 * fehlt noch in Firefox 140 ESR, das laut Manifest unterstuetzt wird - PDFs
 * liessen sich dort nicht lesen. Hier werden sie nachgeruestet, falls sie
 * fehlen; PDF.js selbst bleibt unveraendert (Vorgabe von AMO).
 *
 * Muss vor PDF.js laden, auf der Seite wie im Worker (pdf-worker.mjs).
 * ---------------------------------------------------------------------------
 */
function add(target, name, value) {
  if (!(name in target)) Object.defineProperty(target, name, { value, writable: true, configurable: true });
}

for (const { prototype } of [Map, WeakMap]) {
  add(prototype, 'getOrInsert', function (key, value) {
    if (!this.has(key)) this.set(key, value);
    return this.get(key);
  });
  add(prototype, 'getOrInsertComputed', function (key, compute) {
    if (!this.has(key)) this.set(key, compute(key));
    return this.get(key);
  });
}

add(Promise, 'try', function (fn, ...args) {
  return new this((resolve) => resolve(fn(...args)));
});

// Kahan-Neumaier-Summe: fuer Schriftmasse und Laengen mehr als genau genug
add(Math, 'sumPrecise', (values) => {
  let sum = 0;
  let rest = 0;
  for (const x of values) {
    const next = sum + x;
    rest += Math.abs(sum) >= Math.abs(x) ? (sum - next) + x : (x - next) + sum;
    sum = next;
  }
  return sum + rest;
});

add(Uint8Array.prototype, 'toHex', function () {
  return Array.from(this, (byte) => byte.toString(16).padStart(2, '0')).join('');
});

add(Uint8Array.prototype, 'toBase64', function () {
  let binary = '';
  for (const byte of this) binary += String.fromCharCode(byte);
  return btoa(binary);
});

add(Uint8Array, 'fromBase64', (text) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0)));
