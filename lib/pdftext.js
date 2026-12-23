/*
 * FlashRead - lib/pdftext.js
 * ---------------------------------------------------------------------------
 * Holt lesbaren Fliesstext aus einem PDF.
 *
 * Das ist mehr Arbeit als es klingt: PDF kennt keine Absaetze und keine
 * Zeilen, sondern nur Textfragmente mit Koordinaten. Wer die einfach
 * aneinanderhaengt, bekommt Buchstabensalat mit zerrissenen Woertern. Deshalb
 * in vier Stufen:
 *
 *   1. Fragmente nach Y-Koordinate zu Zeilen gruppieren
 *   2. Wiederkehrende Kopf- und Fusszeilen erkennen und entfernen
 *   3. Zweispaltigen Satz in Lesereihenfolge bringen
 *   4. Zeilen anhand von Zeilenabstand, Zeilenlaenge und Einrueckung zu
 *      Absaetzen zusammenfassen, dabei Silbentrennung aufloesen
 *
 * ES-Modul, weil PDF.js ab Version 4 als Modul ausgeliefert wird.
 * ---------------------------------------------------------------------------
 */
'use strict';

/**
 * Adresse des PDF.js-Workers.
 *
 * Bewusst erst beim Aufruf aufgeloest und nicht beim Laden des Moduls: so
 * funktioniert die Datei auch dann, wenn `runtime.getURL` fehlt - etwa in
 * einem Testlauf ausserhalb der Erweiterung. Dann greift der relative Pfad.
 */
function workerUrl() {
  const api = globalThis.FRAPI || globalThis.browser || globalThis.chrome;
  const pfad = 'lib/pdf-worker.mjs';
  try {
    if (api && api.runtime && typeof api.runtime.getURL === 'function') {
      return api.runtime.getURL(pfad);
    }
  } catch (_) { /* faellt unten durch */ }
  return new URL('./pdf-worker.mjs', import.meta.url).href;
}

/** Median eines Zahlenfelds, 0 bei leerer Eingabe. */
function median(values) {
  if (!values.length) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Stufe 1: Textfragmente einer Seite zu Zeilen gruppieren.
 *
 * PDF.js liefert je Fragment eine Transformationsmatrix; Index 4 und 5 sind
 * die Position, Index 3 die Schrifthoehe. Fragmente auf gleicher Hoehe
 * gehoeren zur selben Zeile - mit Toleranz, weil Hoch- und Tiefstellungen
 * leicht abweichen.
 */
function itemsToLines(items) {
  const fragments = [];
  const gedreht = [];
  for (const item of items) {
    if (!item.str || !item.str.trim()) continue;
    const [a, b, , d, x, y] = item.transform;
    const height = Math.abs(d) || item.height || 10;
    const fragment = { str: item.str, x, y, width: item.width || 0, height };
    // Senkrechter Text, etwa der arXiv-Stempel am Seitenrand
    (Math.abs(b) > Math.abs(a) ? gedreht : fragments).push(fragment);
  }
  // Ist die ganze Seite gedreht, ist der gedrehte Text der eigentliche.
  if (gedreht.length > fragments.length) fragments.push(...gedreht);

  /*
   * Erst nach Hoehe zu Reihen gruppieren, dann jede Reihe von links nach
   * rechts sortieren. Sortiert man alles auf einmal nach (y, x), rutscht eine
   * Hochstellung vor den Zeilenanfang und reisst die Zeile auseinander.
   */
  fragments.sort((a, b) => b.y - a.y);
  const reihen = [];
  let reihe = null;
  for (const f of fragments) {
    // Bezug ist das groesste Fragment der Reihe, nicht die Hochstellung -
    // gedeckelt, damit ein Initial nicht die naechste Zeile einfaengt.
    const hoehe = reihe && Math.min(Math.max(f.height, reihe.height), Math.min(f.height, reihe.height) * 2);
    if (reihe && reihe.y - f.y <= Math.max(2, hoehe * 0.5)) {
      reihe.teile.push(f);
      if (f.height > reihe.height) { reihe.height = f.height; reihe.y = f.y; }
    } else {
      reihe = { y: f.y, height: f.height, teile: [f] };
      reihen.push(reihe);
    }
  }

  const lines = [];
  for (const { teile } of reihen) {
    teile.sort((a, b) => a.x - b.x);
    let current = null;

    for (const f of teile) {
      const luecke = current ? f.x - current.right : 0;

      /*
       * Gleiche Hoehe allein genuegt nicht - in beide Richtungen:
       *
       * Nach LINKS: Faengt das Fragment deutlich vor dem rechten Rand der
       * laufenden Zeile an, gehoert es zu einem anderen Block. Sonst klebt
       * eine Fusszeile, die zufaellig auf Textzeilenhoehe sitzt, im Satz.
       *
       * Nach RECHTS: Eine sehr grosse Luecke ist keine Wortgrenze, sondern
       * ein Spaltenzwischenraum. Zweieinhalb Schrifthoehen liegen weit ueber
       * jedem Wortabstand, auch bei Blocksatz, aber unter jedem ueblichen
       * Spaltenzwischenraum. Bezug ist die Zeilenhoehe, damit hinter einer
       * kleinen Hochstellung nicht schon ein Wortabstand trennt.
       */
      const h = current ? Math.max(f.height, current.height) : f.height;
      if (current && luecke > -h * 0.5 && luecke < h * 2.5) {
        // Kleine Luecke = zerlegtes Wort (Kerning), sonst Wortgrenze
        current.text += (luecke > f.height * 0.25 ? ' ' : '') + f.str;
        current.right = Math.max(current.right, f.x + f.width);
        // Schrifthoehe und Grundlinie bestimmt das breiteste Fragment
        if (f.width > current.breitestes) {
          current.breitestes = f.width;
          current.height = f.height;
          current.y = f.y;
        }
      } else {
        current = {
          y: f.y, x: f.x, right: f.x + f.width,
          text: f.str, height: f.height, breitestes: f.width
        };
        lines.push(current);
      }
    }
  }

  for (const line of lines) line.text = line.text.replace(/\s+/g, ' ').trim();
  return lines;
}

/**
 * Sucht den Zwischenraum zwischen zwei Textspalten.
 *
 * Verfahren: die Seitenbreite in hundert Streifen zerlegen und zaehlen, wie
 * viele Zeilen jeden Streifen beruehren. Ein Spaltenzwischenraum ist eine
 * zusammenhaengende Folge kaum beruehrter Streifen im mittleren Bereich der
 * Seite. "Kaum" statt "nie", weil Ueberschriften und Bildunterschriften quer
 * darueber laufen; dafuer muessen links und rechts genug Zeilen stehen. Raender zaehlen nicht mit, deshalb wird nur zwischen 20 % und
 * 80 % gesucht.
 *
 * @returns {number|null} X-Koordinate der Spaltengrenze
 */
function findeSpaltengrenze(lines) {
  if (lines.length < 6) return null;

  const minX = Math.min(...lines.map((l) => l.x));
  const maxX = Math.max(...lines.map((l) => l.right));
  const breite = maxX - minX;
  if (breite <= 0) return null;

  const N = 100;
  const belegt = new Array(N).fill(0);
  for (const l of lines) {
    const von = Math.max(0, Math.floor((l.x - minX) / breite * N));
    const bis = Math.min(N - 1, Math.ceil((l.right - minX) / breite * N) - 1);
    for (let i = von; i <= bis; i++) belegt[i]++;
  }

  const links = Math.floor(N * 0.2);
  const rechts = Math.ceil(N * 0.8);
  const erlaubt = Math.floor(lines.length * 0.2);
  let beste = null;
  let start = -1;

  for (let i = links; i <= rechts; i++) {
    if (belegt[i] <= erlaubt) {
      if (start < 0) start = i;
    } else if (start >= 0) {
      const laenge = i - start;
      if (!beste || laenge > beste.laenge) beste = { start, laenge };
      start = -1;
    }
  }
  if (start >= 0) {
    const laenge = rechts - start + 1;
    if (!beste || laenge > beste.laenge) beste = { start, laenge };
  }

  // Unter drei Prozent Seitenbreite ist es eher eine Satzluecke als eine Spalte
  if (!beste || beste.laenge < N * 0.03) return null;
  const grenze = minX + ((beste.start + beste.laenge / 2) / N) * breite;

  // Ausgefranster Flattersatz hat rechts Luft, aber keine zweite Spalte.
  const linksVon = lines.filter((l) => l.right <= grenze).length;
  const rechtsVon = lines.filter((l) => l.x >= grenze).length;
  return Math.min(linksVon, rechtsVon) >= Math.max(3, lines.length * 0.25) ? grenze : null;
}

/**
 * Stufe 3: Bringt zweispaltigen Satz in Lesereihenfolge.
 *
 * Ohne diesen Schritt werden die Spalten zeilenweise verschraenkt, weil die
 * Sortierung nur die Hoehe kennt: "Die Sakkade ist eine ruckartige Rapid
 * Serial Visual Presentation Blickbewegung, ...". Vollbreite Zeilen
 * (Ueberschriften, Bildunterschriften) trennen die Seite dabei in Baender -
 * innerhalb eines Bandes wird erst die linke, dann die rechte Spalte
 * ausgegeben, das Band selbst bleibt an seiner Stelle.
 *
 * Jede Zeile bekommt eine Spaltennummer, damit die Absatzerkennung weiss,
 * wann ein Sprung stattgefunden hat - Y-Koordinaten sind ueber einen
 * Spaltenwechsel hinweg nicht vergleichbar.
 */
function orderColumns(lines) {
  const grenze = findeSpaltengrenze(lines);
  if (grenze == null) {
    for (const l of lines) l.col = 0;
    return lines;
  }

  const baender = [];
  let aktuell = [];

  for (const l of lines) {
    if (l.x < grenze && l.right > grenze) {          // vollbreit
      if (aktuell.length) { baender.push(aktuell); aktuell = []; }
      baender.push([l]);
    } else {
      aktuell.push(l);
    }
  }
  if (aktuell.length) baender.push(aktuell);

  const out = [];
  let spalte = 0;
  for (const band of baender) {
    const linkeSpalte = band.filter((l) => l.right <= grenze);
    const rechteSpalte = band.filter((l) => l.x >= grenze);

    if (!linkeSpalte.length || !rechteSpalte.length) {
      for (const l of band) l.col = spalte;
      out.push(...band);
      continue;
    }
    for (const l of linkeSpalte) l.col = spalte;
    spalte++;
    for (const l of rechteSpalte) l.col = spalte;
    spalte++;
    out.push(...linkeSpalte, ...rechteSpalte);
  }
  return out;
}

/**
 * Stufe 2: Kopf- und Fusszeilen entfernen.
 *
 * In Abschlussarbeiten und Papern wiederholen sich Kolumnentitel und
 * Seitenzahlen auf fast jeder Seite. Im Lesefluss sind sie reine Stoerung.
 * Erkannt werden sie daran, dass die oberste bzw. unterste Zeile auf mindestens
 * einem Fuenftel der Seiten gleich lautet (linke und rechte Seiten sowie
 * Kapitel haben oft verschiedene Kolumnentitel) - Ziffern werden dabei zu '#'
 * normalisiert, damit "Seite 12" und "Seite 13" als dasselbe zaehlen.
 */
function stripRunningHeads(pages) {
  if (pages.length < 4) return pages;

  const normalize = (s) => s.replace(/\d+/g, '#').replace(/\s+/g, ' ').trim().toLowerCase();
  const oben = new Map();
  const unten = new Map();

  // Alle Zeilen auf der Hoehe der obersten bzw. untersten: ein Kolumnentitel
  // links und die Seitenzahl rechts sind zwei Zeilen auf gleicher Hoehe.
  const rand = pages.map((lines) => {
    if (!lines.length) return { top: [], bottom: [] };
    const hoch = Math.max(...lines.map((l) => l.y));
    const tief = Math.min(...lines.map((l) => l.y));
    return {
      top: lines.filter((l) => hoch - l.y < l.height * 0.5),
      bottom: lines.filter((l) => l.y - tief < l.height * 0.5)
    };
  });

  const zaehle = (map, zeilen) => {
    for (const key of new Set(zeilen.map((l) => normalize(l.text)))) map.set(key, (map.get(key) || 0) + 1);
  };
  for (const { top, bottom } of rand) { zaehle(oben, top); zaehle(unten, bottom); }

  const schwelle = Math.max(3, Math.ceil(pages.length * 0.2));

  return pages.map((lines, i) => {
    const weg = new Set([
      ...rand[i].top.filter((l) => oben.get(normalize(l.text)) >= schwelle),
      ...rand[i].bottom.filter((l) => unten.get(normalize(l.text)) >= schwelle)
    ]);
    // uebrig gebliebene reine Seitenzahlen ebenfalls wegwerfen
    return lines.filter((l) => !weg.has(l) && !/^[\s\-–—]*\d{1,4}[\s\-–—]*$/.test(l.text));
  });
}

/** Linker Rand jeder Spalte einer Seite, als Median ihrer Zeilenanfaenge. */
function spaltenRaender(lines) {
  const proSpalte = new Map();
  for (const l of lines) {
    if (!proSpalte.has(l.col)) proSpalte.set(l.col, []);
    proSpalte.get(l.col).push(l.x);
  }
  return new Map(Array.from(proSpalte, ([col, xs]) => [col, median(xs)]));
}

/**
 * Stufe 4: Zeilen zu Absaetzen zusammenfassen.
 *
 * Ein Absatzwechsel wird an vier Signalen erkannt:
 *   - deutlich groesserer Zeilenabstand als ueblich
 *   - die vorige Zeile endet deutlich vor dem rechten Rand UND mit
 *     Satzzeichen (klassisches Absatzende)
 *   - die neue Zeile ist eingerueckt, gemessen am Rand ihrer eigenen Spalte
 *   - die Schriftgroesse wechselt (Ueberschrift)
 *
 * Der Puffer laeuft ueber Seitengrenzen weiter, damit ein Satz, der unten
 * anfaengt und oben weitergeht, zusammenbleibt.
 */
function linesToParagraphs(pages) {
  const absaetze = [];
  let puffer = '';

  const schliessen = () => {
    const fertig = puffer.trim();
    if (fertig) absaetze.push(fertig);
    puffer = '';
  };

  /*
   * Die letzte Zeile der Vorseite wird mitgenommen, damit ein Absatz, der
   * oben auf einer neuen Seite beginnt, ueberhaupt erkannt werden kann.
   * Y-Koordinaten sind ueber Seitengrenzen hinweg nicht vergleichbar - die
   * Einrueckung und das Satzende der Vorzeile aber schon. Genau diese zwei
   * Signale gelten deshalb auch am Seitenanfang, das Abstandssignal nicht.
   */
  let letzteZeile = null;

  for (const lines of pages) {
    if (!lines.length) continue;

    const abstaende = [];
    for (let i = 1; i < lines.length; i++) abstaende.push(lines[i - 1].y - lines[i].y);
    const medAbstand = median(abstaende.filter((g) => g > 0));
    const medBreite = median(lines.map((l) => l.right - l.x));

    const raender = spaltenRaender(lines);

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      line.einzug = line.x - raender.get(line.col);
      const prev = i > 0 ? lines[i - 1] : letzteZeile;
      // Das Abstandssignal gilt nur innerhalb derselben Seite UND derselben
      // Spalte - ueber einen Spalten- oder Seitenwechsel hinweg sind die
      // Y-Koordinaten bedeutungslos.
      const vergleichbar = i > 0 && prev && prev.col === line.col;
      let neuerAbsatz = false;

      if (prev) {
        if (vergleichbar && medAbstand && (prev.y - line.y) > medAbstand * 1.6) neuerAbsatz = true;
        if (!neuerAbsatz && medBreite
            && (prev.right - prev.x) < medBreite * 0.72
            && /[.!?:;»"'“”)]$/.test(prev.text)) neuerAbsatz = true;
        if (!neuerAbsatz && line.einzug > prev.einzug + line.height * 0.8) neuerAbsatz = true;
        if (!neuerAbsatz && Math.max(line.height, prev.height) > Math.min(line.height, prev.height) * 1.2) neuerAbsatz = true;
      }

      if (neuerAbsatz) schliessen();

      // Silbentrennung aufloesen: "Lese-" + "geschwindigkeit"
      // Nicht aber bei Ergaenzungsstrichen: "Vor-" + "und Nachteile".
      // Nur das Ende pruefen, sonst waechst der Aufwand mit dem Absatz.
      if (/\p{L}[-\u00AD\u2010]$/u.test(puffer.slice(-3)) && /^\p{Ll}/u.test(line.text)
          && !/^(und|oder|bzw|sowie|bis|als|and|or|et|ou|y|o)(?!\p{L})/u.test(line.text)) {
        puffer = puffer.slice(0, -1) + line.text;
      } else {
        puffer += (puffer ? ' ' : '') + line.text;
      }

      letzteZeile = line;
    }
  }

  schliessen();
  return absaetze.join('\n\n');
}

/**
 * Liest ein PDF und liefert Fliesstext.
 *
 * @param {ArrayBuffer} data
 * @param {(seite:number, gesamt:number) => void} [onProgress]
 * @returns {Promise<{text:string, numPages:number, title:string, id:string}>}
 */
export async function extractPdfText(data, onProgress) {
  await import('./pdf-compat.mjs');
  const pdfjs = await import('./pdfjs/pdf.mjs');

  // Der Worker macht das Parsen in einem eigenen Thread - ohne ihn friert
  // die Seite bei grossen Dokumenten ein.
  pdfjs.GlobalWorkerOptions.workerSrc = workerUrl();

  // Den Ladevorgang festhalten: aufgeraeumt wird ueber ihn, nicht ueber das
  // Dokument (PDFDocumentProxy hat seit PDF.js 6 kein destroy() mehr).
  const ladevorgang = pdfjs.getDocument({
    data,
    // Wir rendern nichts, wir lesen nur Text - das spart Speicher.
    disableAutoFetch: true,
    disableStream: true
  });

  try {
    const doc = await ladevorgang.promise;
    const numPages = doc.numPages;

    const pages = [];
    for (let nr = 1; nr <= numPages; nr++) {
      const page = await doc.getPage(nr);
      const content = await page.getTextContent();
      pages.push(itemsToLines(content.items));
      page.cleanup();
      if (onProgress) onProgress(nr, numPages);
    }

    let title = '';
    try {
      const meta = await doc.getMetadata();
      title = (meta && meta.info && meta.info.Title) ? String(meta.info.Title).trim() : '';
    } catch (_) { /* Metadaten sind optional */ }

    // Kopfzeilen zuerst: quer laufend stoeren sie sonst die Spaltensuche.
    const text = linesToParagraphs(stripRunningHeads(pages).map(orderColumns));

    return { text, numPages, title, id: (doc.fingerprints && doc.fingerprints[0]) || '' };
  } finally {
    // Worker und Speicher freigeben, auch nach Fehlern oder Abbruch.
    try { await ladevorgang.destroy(); } catch (_) { /* nicht kritisch */ }
  }
}

// Fuer Tests einzeln nutzbar
export const _intern = {
  itemsToLines, orderColumns, findeSpaltengrenze,
  stripRunningHeads, linesToParagraphs, median
};
