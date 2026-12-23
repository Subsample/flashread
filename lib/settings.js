/*
 * FlashRead - lib/settings.js
 * ---------------------------------------------------------------------------
 * Gemeinsame Definition der Einstellungen fuer Content-Script und
 * Options-Seite. Wird in beiden Kontexten geladen (siehe background.js ->
 * INJECT_FILES und options.html).
 *
 *   FR_DEFAULTS      - Standardwerte
 *   FRSettings.load()          -> Promise<settings>
 *   FRSettings.save(patch)     -> Promise<settings>
 *   FRSettings.getPosition(url)-> Promise<{index,total,title,ts}|null>
 *   FRSettings.setPosition(...)-> Promise<void>
 *   FRSettings.clearPositions()-> Promise<void>
 *
 * Einstellungen liegen in storage.sync (geraetuebergreifend, klein).
 * Lesepositionen liegen in storage.local, weil sync nur ~100 KB fasst und
 * Positionen sonst das Kontingent sprengen wuerden.
 * ---------------------------------------------------------------------------
 */
(function (global) {
  'use strict';

  const api = global.FRAPI || global.browser || global.chrome;

  const FR_DEFAULTS = {
    wpm: 350,                 // Zieltempo in Woertern pro Minute
    fontSize: 64,             // Schriftgroesse des Wortes in px
    fontFamily: 'system-ui, "Segoe UI", Roboto, Helvetica, Arial, sans-serif',
    theme: 'dark',            // 'dark' | 'light' | 'sepia'
    pivotColor: '#ff4b4b',    // Farbe des ORP-Buchstabens
    chunkSize: 1,             // 1-3 Woerter gleichzeitig
    smartPauses: true,        // laengere Woerter + Satzzeichen bremsen
    warmup: true,             // sanfter Start ueber die ersten 5 Woerter
    rememberPosition: true,   // letzte Position pro URL merken
    fullscreen: true          // Overlay automatisch in den Vollbildmodus
  };

  const MAX_POSITIONS = 60;   // aeltere Eintraege werden verworfen

  function clamp(value, min, max, fallback) {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
  }

  /** Sorgt dafuer, dass gespeicherte Werte im gueltigen Bereich liegen. */
  function sanitize(raw) {
    const s = Object.assign({}, FR_DEFAULTS, raw || {});
    s.wpm = Math.round(clamp(s.wpm, 100, 1000, FR_DEFAULTS.wpm) / 25) * 25;
    s.fontSize = Math.round(clamp(s.fontSize, 24, 160, FR_DEFAULTS.fontSize));
    s.chunkSize = Math.round(clamp(s.chunkSize, 1, 3, FR_DEFAULTS.chunkSize));
    if (!['dark', 'light', 'sepia'].includes(s.theme)) s.theme = FR_DEFAULTS.theme;
    if (!/^#[0-9a-f]{3,8}$/i.test(String(s.pivotColor))) s.pivotColor = FR_DEFAULTS.pivotColor;
    if (typeof s.fontFamily !== 'string' || !s.fontFamily.trim()) s.fontFamily = FR_DEFAULTS.fontFamily;
    s.smartPauses = !!s.smartPauses;
    s.warmup = !!s.warmup;
    s.rememberPosition = !!s.rememberPosition;
    s.fullscreen = !!s.fullscreen;
    return s;
  }

  /** Normalisiert die URL als Schluessel (ohne Hash, ohne Tracking-Rest). */
  function urlKey(href) {
    try {
      const u = new URL(href);
      if (u.origin === 'null') return u.href.split('#')[0];   // file:, pdf:
      u.hash = '';
      return u.origin + u.pathname + u.search;
    } catch (_) {
      return String(href).split('#')[0];
    }
  }

  /*
   * Alle Schreibzugriffe laufen nacheinander. Sonst kann ein noch laufendes
   * setPosition() ein spaeteres clearPosition() ueberholen, und das Ende des
   * Artikels wuerde trotzdem wieder zum Fortsetzen angeboten.
   */
  let queue = Promise.resolve();
  function enqueue(job) {
    const result = queue.then(job);
    queue = result.catch(() => {});
    return result;
  }

  /*
   * Jede Leseposition hat ihren eigenen Schluessel. Bis 1.2.2 lagen alle in
   * einem gemeinsamen Objekt: zwei gleichzeitig lesende Tabs ueberschrieben
   * sich darin gegenseitig.
   */
  const POS = 'pos:';
  const known = new Set();      // hier schon geschriebene Schluessel

  async function allPositions() {
    const all = await api.storage.local.get(null);
    return Object.fromEntries(Object.entries(all).filter(([key]) => key.startsWith(POS)));
  }

  /** Uebernimmt einmalig die Positionen aus Version 1.2.2 und aelter. */
  let migrated = false;
  async function migrate() {
    if (migrated) return;
    const { positions } = await api.storage.local.get('positions');
    if (positions) {
      const moved = {};
      for (const key of Object.keys(positions)) moved[POS + key] = positions[key];
      await api.storage.local.set(moved);
      await api.storage.local.remove('positions');
    }
    migrated = true;
  }

  /** Verwirft die aeltesten Eintraege ueber MAX_POSITIONS. */
  async function prune() {
    const map = await allPositions();
    const keys = Object.keys(map);
    if (keys.length <= MAX_POSITIONS) return;
    keys.sort((a, b) => map[a].ts - map[b].ts);
    await api.storage.local.remove(keys.slice(0, keys.length - MAX_POSITIONS));
  }

  const FRSettings = {
    DEFAULTS: FR_DEFAULTS,
    sanitize,
    urlKey,

    async load() {
      try {
        // Ein lokaler Stand existiert nur, solange sync ihn nicht annehmen
        // wollte - dann ist er neuer als der synchronisierte.
        const { settingsPending } = await api.storage.local.get('settingsPending');
        if (settingsPending) return sanitize(settingsPending);
      } catch (_) { /* weiter mit sync */ }
      try {
        const { settings } = await api.storage.sync.get('settings');
        return sanitize(settings);
      } catch (_) {
        return sanitize(null);
      }
    },

    save(patch) {
      return enqueue(async () => {
        const next = sanitize(Object.assign(await FRSettings.load(), patch));
        try {
          await api.storage.sync.set({ settings: next });
          await api.storage.local.remove('settingsPending');
        } catch (_) {
          // sync ist abgeschaltet oder hat sein Schreiblimit erreicht
          await api.storage.local.set({ settingsPending: next });
        }
        return next;
      });
    },

    reset() {
      return enqueue(async () => {
        try { await api.storage.sync.remove('settings'); } catch (_) { /* egal */ }
        try { await api.storage.local.remove(['settings', 'settingsPending']); } catch (_) { /* egal */ }
        return sanitize(null);
      });
    },

    getPosition(href) {
      return enqueue(async () => {
        await migrate();
        const key = POS + urlKey(href);
        return (await api.storage.local.get(key))[key] || null;
      }).catch(() => null);
    },

    setPosition(href, index, total, title) {
      return enqueue(async () => {
        await migrate();
        const key = POS + urlKey(href);
        await api.storage.local.set({ [key]: { index, total, title: title || '', ts: Date.now() } });
        if (known.has(key)) return;
        known.add(key);
        await prune();
      }).catch((err) => {
        console.debug('[FlashRead] Position konnte nicht gespeichert werden:', err);
      });
    },

    clearPosition(href) {
      return enqueue(async () => {
        await migrate();
        await api.storage.local.remove(POS + urlKey(href));
      }).catch(() => {});
    },

    clearPositions() {
      return enqueue(async () => {
        const keys = Object.keys(await allPositions());
        await api.storage.local.remove(keys.concat('positions'));
      }).catch(() => {});
    },

    countPositions() {
      return enqueue(async () => {
        await migrate();
        return Object.keys(await allPositions()).length;
      }).catch(() => 0);
    }
  };

  global.FR_DEFAULTS = FR_DEFAULTS;
  global.FRSettings = FRSettings;

// WICHTIG: `globalThis`, nicht `window`.
// In Firefox-Content-Scripts sind das zwei verschiedene Objekte: `globalThis`
// ist der Sandbox-Global der Erweiterung, `window` eine Xray-gekapselte Sicht
// auf das Seitenfenster. Alle injizierten Dateien muessen denselben Global
// benutzen, sonst finden sie sich gegenseitig nicht. In Chrome und auf normalen
// Erweiterungsseiten sind beide identisch, dort aendert es nichts.
})(globalThis);
