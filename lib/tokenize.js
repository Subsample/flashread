/*
 * FlashRead - lib/tokenize.js
 * ---------------------------------------------------------------------------
 * Zerlegt Fliesstext in Woerter und merkt sich die Absatzgrenzen.
 * Wird von content.js (Webseiten) und pdf-viewer.js (PDFs) benutzt.
 *
 * `globalThis`, nicht `window` - siehe Hinweis in lib/settings.js.
 * ---------------------------------------------------------------------------
 */
(function (global) {
  'use strict';

  /*
   * Obergrenze fuer die Wortzahl. Schuetzt vor Quellen, die faktisch ein
   * ganzes Buch enthalten (Gesetzestexte, API-Referenzen, dicke PDFs).
   * 120.000 Woerter sind bei 350 wpm knapp sechs Stunden Lesezeit.
   */
  const MAX_WORDS = 120000;

  // Laengere Zeichenketten (Adressen, Pfade) werden in Stuecke zerlegt.
  const MAX_WORD_LENGTH = 32;

  // Schriften ohne Leerzeichen zwischen den Woertern
  const RX_UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;
  const RX_PUNCT_ONLY = /^\p{P}+$/u;
  const RX_OPENING = /^[\p{Ps}\p{Pi}]+$/u;

  let segmenter;

  /** Zerlegt z. B. japanischen Text; Satzzeichen bleiben am Wort davor. */
  function splitUnspaced(part) {
    if (segmenter === undefined) {
      segmenter = typeof Intl !== 'undefined' && Intl.Segmenter
        ? new Intl.Segmenter(undefined, { granularity: 'word' }) : null;
    }
    if (!segmenter) return [part];
    const out = [];
    let prefix = '';
    for (const { segment } of segmenter.segment(part)) {
      if (RX_OPENING.test(segment)) prefix += segment;
      else if (RX_PUNCT_ONLY.test(segment) && out.length && !prefix) out[out.length - 1] += segment;
      else { out.push(prefix + segment); prefix = ''; }
    }
    if (prefix) out.push(prefix);
    return out;
  }

  /** Bricht ueberlange Zeichenketten bevorzugt hinter Trennzeichen um. */
  function splitLong(part) {
    const chars = Array.from(part);          // Codepoints, keine halben Emojis
    const out = [];
    let from = 0;
    while (chars.length - from > MAX_WORD_LENGTH) {
      let cut = from + MAX_WORD_LENGTH;
      for (let i = cut; i > from + 8; i--) {
        if (/[/\\\-_.,;:=&?#]/.test(chars[i - 1])) { cut = i; break; }
      }
      out.push(chars.slice(from, cut).join(''));
      from = cut;
    }
    out.push(chars.slice(from).join(''));
    return out;
  }

  /**
   * @param {string} text   Absaetze durch Zeilenumbruch getrennt
   * @returns {{words:string[], paraEnd:Uint8Array, truncated:boolean}}
   *          paraEnd[i] ist 1, wenn Wort i einen Absatz beendet
   */
  function tokenize(text) {
    const words = [];
    const ends = [];
    let truncated = false;

    for (const paragraph of String(text).replace(/\u00AD/g, '').split(/[\r\n]+/)) {
      const start = words.length;
      let prefix = '';

      for (const part of paragraph.split(/\s+/)) {
        if (!part) continue;

        // Freistehende Satzzeichen sind keine eigenen Woerter: oeffnende
        // gehoeren zum naechsten Wort, alle anderen zum vorigen. Betrifft
        // Gedankenstriche, Aufzaehlungspunkte und franzoesischen Satz.
        if (RX_PUNCT_ONLY.test(part)) {
          if (RX_OPENING.test(part)) prefix += part + '\u00A0';
          else if (words.length > start) words[words.length - 1] += '\u00A0' + part;
          continue;
        }

        const pieces = RX_UNSPACED.test(part) ? splitUnspaced(part)
          : part.length > MAX_WORD_LENGTH ? splitLong(part) : [part];
        for (const piece of pieces) {
          if (words.length >= MAX_WORDS) { truncated = true; break; }
          words.push(prefix + piece);
          prefix = '';
        }
        if (truncated) break;
      }

      if (words.length > start) ends.push(words.length - 1);
      if (truncated) break;
    }

    const paraEnd = new Uint8Array(words.length);
    for (const i of ends) paraEnd[i] = 1;
    if (truncated) console.warn('[FlashRead] Text bei ' + MAX_WORDS + ' Woertern abgeschnitten.');
    return { words, paraEnd, truncated };
  }

  global.FRTokenize = tokenize;
  global.FR_MAX_WORDS = MAX_WORDS;
})(globalThis);
