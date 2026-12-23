/*
 * FlashRead - lib/rsvp.js
 * ---------------------------------------------------------------------------
 * Der Rechenkern des Schnelllesers: Blickpunkt, Anzeigeeinheiten, Zeiten.
 * Bewusst ohne DOM und ohne Timer, damit er sich in Node testen laesst.
 *
 *   FRRsvp.splitAtPivot(text)              -> [davor, Pivot, danach]
 *   new FRRsvp.Timeline(tokens, chunkSize) -> Einheiten samt Zeitgewichten
 *
 * `globalThis`, nicht `window` - siehe Hinweis in lib/settings.js.
 * ---------------------------------------------------------------------------
 */
(function (global) {
  'use strict';

  const CLOSERS = '[»«"\'“”‘’)\\]\\u00A0]*$';
  const RX_SENTENCE_END = new RegExp('[.!?…。！？]' + CLOSERS);
  const RX_CLAUSE_END = new RegExp('[,;:–—、，；：]' + CLOSERS);
  const RX_ALNUM = /[\p{L}\p{N}]/u;
  const RX_NOT_ALNUM = /[^\p{L}\p{N}]/gu;

  // Abkuerzungen, deren Punkt keinen Satz beendet (de, en, fr, es).
  // "usw." und "etc." fehlen absichtlich - die stehen meist am Satzende.
  const ABBREVIATIONS = new Set(('abb abs bd bspw bzgl bzw ca chr dipl dr evtl fig ggf hr hrsg inkl '
    + 'jh kap max min mio mrd nr prof rd sog st str tab tel vgl vs zzgl zw '
    + 'mr mrs ms jr sr no vol pp eg ie approx dept est inc ltd '
    + 'mme mlle sra srta ud uds pág núm').split(' '));

  /** Endet hier ein Satz? "Dr.", "z.B.", "J." und "3." zaehlen nicht. */
  function isSentenceEnd(word) {
    if (!RX_SENTENCE_END.test(word)) return false;
    const m = /^[^\p{L}\p{N}]*([\p{L}\p{N}.]*?)\.$/u.exec(word);
    if (!m) return true;
    const core = m[1];
    if (/^\p{L}$/u.test(core) || /^\d{1,2}$/.test(core)) return false;
    if (/^\p{L}{1,2}(\.\p{L}{1,2})+$/u.test(core)) return false;
    return !ABBREVIATIONS.has(core.toLowerCase());
  }

  /**
   * Teilt am Optimal Recognition Point, dem Buchstaben, auf den das Auge
   * zielt: rund 30 % der Wortlaenge. Gemessen wird ohne umschliessende
   * Satzzeichen, und der Pivot ist immer ein Buchstabe oder eine Ziffer -
   * sonst saesse er bei "in der" unsichtbar auf dem Leerzeichen.
   */
  function splitAtPivot(text) {
    // Codepoints samt kombinierender Zeichen, damit nichts zerrissen wird
    const chars = text.match(/\P{M}\p{M}*|\p{M}+/gu) || [];
    let first = 0;
    let last = chars.length - 1;
    while (first < last && !RX_ALNUM.test(chars[first])) first++;
    while (last > first && !RX_ALNUM.test(chars[last])) last--;

    const len = last - first + 1;
    let p = first + (len <= 1 ? 0 : Math.min(Math.max(Math.round(len * 0.3), 1), len - 1));
    for (let d = 0; d < len; d++) {
      if (p - d >= first && RX_ALNUM.test(chars[p - d])) { p -= d; break; }
      if (p + d <= last && RX_ALNUM.test(chars[p + d])) { p += d; break; }
    }
    return [chars.slice(0, p).join(''), chars[p] || '', chars.slice(p + 1).join('')];
  }

  /**
   * Alle Anzeigeeinheiten eines Textes.
   *
   * Statt eines Objekts je Einheit liegen nur Zahlen in typisierten Feldern.
   * Die Gewichte haengen nicht vom Tempo ab (1 = ein Wort im Grundtakt) und
   * sind aufsummiert - die Restzeit ist damit exakt und kostet eine
   * Subtraktion, auch nach jeder Tempoaenderung.
   */
  class Timeline {
    constructor({ words, paraEnd }, chunkSize = 1, smartPauses = true) {
      this.words = words;
      this.paraEnd = paraEnd;

      const starts = new Uint32Array(words.length + 1);
      const sums = new Float64Array(words.length + 1);
      let n = 0;
      let i = 0;
      while (i < words.length) {
        const start = i;
        let sentence = false;
        // Eine Einheit endet spaetestens am Satz- oder Absatzende.
        do {
          sentence = isSentenceEnd(words[i]);
          i++;
        } while (i < words.length && i - start < chunkSize && !sentence && !paraEnd[i - 1]);

        starts[n] = start;
        sums[n + 1] = sums[n] + (smartPauses ? this._weight(start, i, sentence) : i - start);
        n++;
      }
      starts[n] = words.length;

      this.length = n;
      this.starts = starts.slice(0, n + 1);
      this.sums = sums.slice(0, n + 1);
    }

    _weight(start, end, sentence) {
      const count = end - start;
      let letters = 0;
      for (let i = start; i < end; i++) letters += this.words[i].replace(RX_NOT_ALNUM, '').length;

      // Lange Woerter brauchen mehr Zeit (ab 8 Zeichen je Wort, hoechstens +60 %)
      const excess = letters / count - 8;
      let weight = count * (excess > 0 ? 1 + Math.min(excess * 0.06, 0.6) : 1);

      const last = this.words[end - 1];
      const para = this.paraEnd[end - 1];
      if (sentence || (para && RX_SENTENCE_END.test(last))) weight *= 2;
      else if (RX_CLAUSE_END.test(last)) weight *= 1.3;
      return para ? weight * 1.6 : weight;
    }

    text(i) { return this.words.slice(this.starts[i], this.starts[i + 1]).join(' '); }

    endsParagraph(i) { return this.paraEnd[this.starts[i + 1] - 1] === 1; }

    /** Anzeigedauer in Millisekunden. */
    duration(i, wpm) { return Math.max(40, (this.sums[i + 1] - this.sums[i]) * 60000 / wpm); }

    /** Restzeit in Sekunden ab Einheit i. */
    remaining(i, wpm) { return (this.sums[this.length] - this.sums[Math.min(i, this.length)]) * 60 / wpm; }

    /** Letzte Einheit, die bei oder vor dem Wort beginnt (Binaersuche). */
    indexOfWord(word) {
      let lo = 0;
      let hi = this.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (this.starts[mid] <= word) lo = mid;
        else hi = mid - 1;
      }
      return Math.max(0, lo);
    }
  }

  global.FRRsvp = { splitAtPivot, isSentenceEnd, Timeline };
})(globalThis);
