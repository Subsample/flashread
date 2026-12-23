/*
 * FlashRead - reader.js
 * ---------------------------------------------------------------------------
 * Das RSVP-Overlay. Komplett in einem Shadow DOM gekapselt, damit kein
 * Seiten-CSS hineinwirkt (und umgekehrt).
 *
 * Oeffentliche API:
 *   FlashReadReader.open(config)   - Overlay oeffnen und lesen
 *   FlashReadReader.close()        - Overlay schliessen
 *   FlashReadReader.isOpen()       - laeuft gerade eins?
 *   FlashReadReader.toast(msg)     - kurze Meldung ohne Overlay
 *
 * config = {
 *   tokens:       Ergebnis von FRTokenize(),
 *   css:          string|undefined,  // Inhalt von reader.css
 *   settings:     siehe lib/settings.js,
 *   title:        string,
 *   source:       string,           // 'Readability' | 'Auswahl' | ...
 *   resume:       {index,total}|null,
 *   onProgress:   (wordIndex) => void,
 *   onFinished:   () => void,
 *   onOpenOptions:() => void,
 *   onSaveSettings:(patch) => Promise
 * }
 * ---------------------------------------------------------------------------
 */
(function (global) {
  'use strict';

  if (global.FlashReadReader) return;

  const api = global.FRAPI || global.browser || global.chrome;

  // Minimal-CSS, falls reader.css wider Erwarten nicht geladen werden kann.
  const CSS_FALLBACK = `
    .fr-root{position:fixed;inset:0;z-index:2147483647;background:#101215;color:#f2f2f2;
      display:flex;flex-direction:column;align-items:center;justify-content:center;
      font-family:system-ui,sans-serif}
    .fr-word{font-size:64px;display:grid;grid-template-columns:1fr auto 1fr;width:90vw}
    .fr-before{text-align:right}.fr-after{text-align:left}
    .fr-pivot{color:#ff4b4b}
  `;

  /** reader.css wird einmal pro Seite geholt und hier behalten. */
  let cssText = null;

  // --------------------------------------------------------------------------
  // Hilfsfunktionen
  // --------------------------------------------------------------------------

  function formatTime(seconds) {
    // Erst runden, dann zerlegen - sonst erscheint "0:60".
    const total = Math.max(0, Math.round(seconds) || 0);
    const h = Math.floor(total / 3600);
    const m = Math.floor(total / 60) % 60;
    const s = String(total % 60).padStart(2, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
  }

  /**
   * Kleiner Baum-Helfer.
   *
   * Das Overlay wird bewusst Knoten fuer Knoten aufgebaut statt ueber
   * innerHTML: Mozillas Add-on-Linter meldet jede innerHTML-Zuweisung als
   * "Unsafe assignment to innerHTML", auch bei konstanten Zeichenketten.
   * Ueber createElement/textContent kann grundsaetzlich kein Markup aus
   * Fremddaten interpretiert werden.
   *
   * @param {string} spec      "tag.klasse1.klasse2", Tag optional (Standard div)
   * @param {*}      [children] Knoten, Zeichenkette oder Feld davon
   * @param {object} [attrs]    weitere Attribute
   */
  function el(spec, children, attrs) {
    const parts = String(spec).split('.');
    const node = document.createElement(parts[0] || 'div');
    if (parts.length > 1) node.className = parts.slice(1).join(' ');
    if (attrs) {
      for (const key of Object.keys(attrs)) node.setAttribute(key, attrs[key]);
    }
    const list = Array.isArray(children) ? children : (children == null ? [] : [children]);
    for (const child of list) {
      if (child == null) continue;
      node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
    }
    return node;
  }

  // --------------------------------------------------------------------------
  // Reader
  // --------------------------------------------------------------------------

  class Reader {
    constructor(config) {
      this.cfg = config;
      this.settings = Object.assign({}, config.settings);
      this.words = config.tokens.words;
      this.line = new global.FRRsvp.Timeline(config.tokens, this.settings.chunkSize, this.settings.smartPauses);

      this.index = 0;          // naechster anzuzeigender Chunk
      this.shown = null;       // aktuell sichtbarer Chunk
      this.playing = false;
      this.timer = null;
      this.finished = false;
      this._nextAt = 0;                // Soll-Zeitpunkt des naechsten Wortes
      this._wasFullscreen = false;
      this._leavingFullscreen = false; // Vollbild wird von uns beendet
      this._warm = 0;                  // seit dem Anlaufen gezeigte Einheiten
      this._reportedAt = 0;            // letzte Sicherung der Leseposition
      this._saveTimer = null;
      this._halfWidth = 0;             // Platz je Seite der Blickachse in px

      this.host = null;
      this.shadow = null;
      this.el = {};

      this._onKeyDown = this._onKeyDown.bind(this);
      this._tick = this._tick.bind(this);
    }

    /**
     * Index des Wortes, das gerade zu sehen ist. Bewusst `shown` und nicht
     * `index` - `index` zeigt schon auf den naechsten Chunk, sonst liefen
     * Anzeige und gespeicherte Leseposition eine Einheit voraus.
     */
    currentChunk() {
      return Math.min(this.shown != null ? this.shown : this.index, this.line.length - 1);
    }

    currentWordIndex() { return this.line.starts[this.currentChunk()]; }

    // --- DOM --------------------------------------------------------------

    mount(css) {
      this.host = document.createElement('div');
      this.host.id = 'flashread-host';
      // Der Host selbst bekommt nur das Noetigste - alles Weitere im Shadow.
      this.host.style.cssText = 'all:initial;position:fixed;inset:0;z-index:2147483647;';
      this.shadow = this.host.attachShadow({ mode: 'open' });

      const style = document.createElement('style');
      style.textContent = css;
      this.shadow.appendChild(style);

      const root = document.createElement('div');
      root.className = 'fr-root';
      root.tabIndex = -1;
      root.setAttribute('role', 'dialog');
      root.setAttribute('aria-modal', 'true');
      root.setAttribute('aria-label', 'FlashRead');
      Reader.buildInto(root);
      this.shadow.appendChild(root);

      const $ = (sel) => this.shadow.querySelector(sel);
      this.el = {
        root,
        title: $('.fr-title'),
        source: $('.fr-source'),
        word: $('.fr-word'),
        before: $('.fr-before'),
        pivot: $('.fr-pivot'),
        after: $('.fr-after'),
        context: $('.fr-context'),
        paraFlash: $('.fr-para'),
        barFill: $('.fr-bar-fill'),
        wpm: $('.fr-wpm'),
        slider: $('.fr-slider'),
        pos: $('.fr-pos'),
        remain: $('.fr-remain'),
        state: $('.fr-state'),
        resume: $('.fr-resume'),
        resumeText: $('.fr-resume-text')
      };

      this.applySettings();
      this.bindUi();

      (document.body || document.documentElement).appendChild(this.host);
      root.focus();

      // Seiten-Scrollen unterbinden, alten Wert merken
      this._prevOverflow = document.documentElement.style.overflow;
      document.documentElement.style.overflow = 'hidden';

      // Echter DOM-Zugriff -> `window`, nicht der Sandbox-Global.
      window.addEventListener('keydown', this._onKeyDown, true);

      // Verlaesst der Nutzer das Vollbild ueber F11 oder Esc des Browsers,
      // soll der Knopf das widerspiegeln.
      //
      // Im Vollbild faengt der Browser Esc selbst ab, der Tastendruck kommt
      // hier nie an. Endet das Vollbild ohne unser Zutun, war es also Esc -
      // und Esc schliesst. Ausnahme: ein Tabwechsel beendet es ebenfalls.
      this._onFsChange = () => {
        const active = this.isFullscreen();
        const left = this._wasFullscreen && !active && !this._leavingFullscreen;
        this._wasFullscreen = active;
        this._leavingFullscreen = false;
        this.el.root.classList.toggle('is-fullscreen', active);
        if (left && this.host.isConnected) {
          setTimeout(() => {
            if (this.host && document.visibilityState === 'visible' && !this.isFullscreen()) this.destroy();
          }, 150);
        }
      };
      document.addEventListener('fullscreenchange', this._onFsChange);

      // Engines ohne Promise-Rueckgabe melden die Ablehnung nur hierueber.
      this._onFsError = () => {
        this._pendingFullscreen = true;
        console.debug('[FlashRead] Vollbild abgelehnt - wird bei der ersten Interaktion nachgeholt.');
      };
      document.addEventListener('fullscreenerror', this._onFsError);

      // Im Hintergrund drosselt der Browser die Timer und niemand liest mit.
      // `pagehide` sichert zusaetzlich beim Schliessen des Tabs.
      this._onHide = () => {
        if (document.visibilityState !== 'hidden') return;
        if (this.playing) this.pause();
        else this.reportProgress();
        this.flushWpm();
      };
      document.addEventListener('visibilitychange', this._onHide);
      this._onPageHide = () => { this.reportProgress(); this.flushWpm(); };
      window.addEventListener('pagehide', this._onPageHide);

      this._onResize = () => {
        this._halfWidth = this.el.word.clientWidth / 2;
        this.fitWord();
      };
      window.addEventListener('resize', this._onResize);
      this._halfWidth = this.el.word.clientWidth / 2;

      // Nicht darauf warten: der Reader laeuft auch ohne Vollbild los.
      if (this.settings.fullscreen) this.enterFullscreen();
    }

    /**
     * Auf Webseiten liefert background.js das CSS mit. Selbst geladen wird nur
     * auf der PDF-Seite, die zur Erweiterung gehoert.
     */
    static async loadCss(given) {
      if (given) cssText = given;
      if (cssText !== null) return cssText;

      const url = api && api.runtime && api.runtime.getURL
        ? api.runtime.getURL('reader.css')
        : null;
      if (!url) return (cssText = CSS_FALLBACK);

      try {
        const res = await fetch(url);
        if (!res.ok) throw new Error('HTTP ' + res.status);
        cssText = await res.text();
      } catch (err) {
        console.warn('[FlashRead] reader.css konnte nicht geladen werden:', err);
        cssText = CSS_FALLBACK;
      }
      return cssText;
    }

    /**
     * Baut den Overlay-Baum Knoten fuer Knoten auf und haengt ihn an `root`.
     * Bewusst ohne innerHTML - siehe Kommentar bei el().
     */
    static buildInto(root) {
      const btn = (act, title, label) =>
        el('button.fr-icon-btn', label, { 'data-act': act, title });

      root.appendChild(el('div.fr-head', [
        el('div.fr-brand', [el('span.fr-dot'), 'FlashRead']),
        el('div.fr-title'),
        el('div.fr-head-right', [
          el('span.fr-source'),
          btn('fullscreen', 'Vollbild (F)', '⛶'),
          btn('options', 'Einstellungen', '⚙'),
          btn('close', 'Schließen (Esc)', '✕')
        ])
      ]));

      root.appendChild(el('div.fr-stage', [
        el('div.fr-guide.fr-guide-top', el('i.fr-tick')),
        el('div.fr-word', [el('span.fr-before'), el('span.fr-pivot'), el('span.fr-after')]),
        el('div.fr-guide.fr-guide-bottom', el('i.fr-tick')),
        el('div.fr-context'),
        el('div.fr-para', '¶')
      ]));

      const slider = el('input.fr-slider', null, {
        type: 'range', min: '100', max: '1000', step: '25', 'aria-label': 'Tempo'
      });

      const hint = (key, text) => [el('b', key), ' ' + text + ' · '];

      root.appendChild(el('div.fr-foot', [
        el('div.fr-bar', el('div.fr-bar-fill')),
        el('div.fr-meta', [
          el('div.fr-meta-left', [
            el('button.fr-btn', el('span.fr-state', 'Pause'), { 'data-act': 'toggle' }),
            el('button.fr-btn', '← 10', { 'data-act': 'back', title: '10 Wörter zurück' }),
            el('button.fr-btn', '10 →', { 'data-act': 'fwd', title: '10 Wörter vor' })
          ]),
          el('div.fr-meta-center', [slider, el('span.fr-wpm', '350 wpm')]),
          el('div.fr-meta-right', [
            el('span.fr-pos', '0 / 0'),
            el('span.fr-sep', '·'),
            el('span.fr-remain', '0:00')
          ])
        ]),
        el('div.fr-hint', [].concat(
          hint('Leertaste', 'Pause/Weiter'),
          hint('← →', '10 Wörter'),
          hint('↑ ↓', 'Tempo ±25'),
          hint('F', 'Vollbild'),
          [el('b', 'Esc'), ' schließen']
        ))
      ]));

      root.appendChild(el('div.fr-resume', el('div.fr-resume-box', [
        el('h2', 'Weiterlesen?'),
        el('p.fr-resume-text'),
        el('div.fr-resume-actions', [
          el('button.fr-btn.fr-btn-primary', 'Fortsetzen', { 'data-act': 'resume' }),
          el('button.fr-btn', 'Von vorn', { 'data-act': 'restart' })
        ])
      ]), { hidden: '' }));
    }

    applySettings() {
      const s = this.settings;
      const root = this.el.root;
      root.dataset.theme = s.theme;
      root.style.setProperty('--fr-font-size', s.fontSize + 'px');
      root.style.setProperty('--fr-font-family', s.fontFamily);
      root.style.setProperty('--fr-pivot-color', s.pivotColor);
      this.el.slider.value = String(s.wpm);
      this.el.wpm.textContent = s.wpm + ' wpm';
    }

    bindUi() {
      this.shadow.addEventListener('click', (ev) => {
        const btn = ev.target.closest('[data-act]');

        // Jeder Klick im Overlay ist eine Nutzeraktivierung in der Seite -
        // damit laesst sich ein abgelehntes Vollbild nachtraeglich einloesen.
        if (!btn || !/^(close|fullscreen)$/.test(btn.dataset.act)) this._consumePendingFullscreen();
        if (!btn) return;
        ev.stopPropagation();
        switch (btn.dataset.act) {
          case 'close': this.destroy(); break;
          case 'fullscreen': this.toggleFullscreen(); break;
          case 'options':
            this._leavingFullscreen = true;   // der neue Tab beendet das Vollbild
            this.cfg.onOpenOptions && this.cfg.onOpenOptions(); break;
          case 'toggle': this.toggle(); break;
          case 'back': this.seek(-10); break;
          case 'fwd': this.seek(10); break;
          case 'resume': this.hideResume(this.cfg.resume.index); break;
          case 'restart': this.hideResume(0); break;
        }
      });

      // Klick auf die Buehne pausiert / setzt fort
      this.el.root.querySelector('.fr-stage').addEventListener('click', () => this.toggle());

      this.el.slider.addEventListener('input', () => {
        this.setWpm(Number(this.el.slider.value), false);
      });
      this.el.slider.addEventListener('change', () => {
        this.persistWpm();
      });
    }

    // --- Steuerung --------------------------------------------------------

    start() {
      if (this.cfg.resume) {
        const r = this.cfg.resume;
        const pct = Math.round((r.index / Math.max(1, r.total)) * 100);
        this.el.resumeText.textContent =
          `Du warst bei Wort ${r.index} von ${r.total} (${pct} %).`;
        this.el.resume.hidden = false;
        this.shown = this.line.indexOfWord(r.index);
        this.index = this.shown;
        this.renderChunk(this.shown, true);
        this.updateFooter();
        this.el.resume.querySelector('[data-act="resume"]').focus();
        return;
      }
      this.play();
    }

    hideResume(wordIndex) {
      this.el.resume.hidden = true;
      this.index = this.line.indexOfWord(wordIndex);
      this.el.root.focus();
      this.play();
    }

    play() {
      if (this.finished) return;
      this.playing = true;
      this.el.state.textContent = 'Pause';
      this.el.root.classList.remove('is-paused');
      this.el.context.textContent = '';
      this._nextAt = 0;                 // Drift-Korrektur neu anfangen
      this._warm = 0;                   // nach jeder Pause wieder sanft anlaufen
      clearTimeout(this.timer);
      this._tick();
    }

    pause() {
      this.playing = false;
      clearTimeout(this.timer);
      this.timer = null;
      this.el.state.textContent = 'Weiter';
      this.el.root.classList.add('is-paused');
      this.showContext();
      this.reportProgress();
    }

    toggle() {
      if (!this.el.resume.hidden) return;   // Startdialog ist offen
      if (this.finished) { this.index = 0; this.finished = false; this.play(); return; }
      this.playing ? this.pause() : this.play();
    }

    _tick() {
      if (!this.playing) return;
      if (this.index >= this.line.length) return this.finish();

      // Manche Seiten bauen ihr DOM waehrend des Lesens neu auf (SPA-Routing,
      // Lazy-Loading) und raeumen unseren Host dabei mit weg. Dann einfach
      // wieder einhaengen, statt unsichtbar weiterzulaufen.
      if (this.host && !this.host.isConnected) {
        this._leavingFullscreen = this._wasFullscreen;
        (document.body || document.documentElement).appendChild(this.host);
      }

      this.shown = this.index;
      this.renderChunk(this.index);
      let delay = this.line.duration(this.index, this.settings.wpm);
      // Sanfter Start: die ersten 5 Einheiten langsamer (2,2x -> 1,0x)
      if (this.settings.warmup && this._warm < 5) delay *= 2.2 - this._warm++ * 0.3;
      this.index++;
      this.updateFooter();

      this.reportProgressSoon();

      /*
       * Drift-Korrektur: setTimeout feuert nie exakt, und die Verspaetungen
       * summieren sich ueber tausende Woerter zu einem spuerbar zu langsamen
       * Tempo. Deshalb rechnen wir gegen einen Soll-Zeitpunkt statt gegen
       * "jetzt". Nach einer groesseren Luecke (Ruhezustand, blockierte
       * Seite) wird der Soll-Zeitpunkt neu gesetzt, und kein Wort wird zum
       * Aufholen auf unter die Haelfte seiner Dauer gekuerzt.
       */
      const now = performance.now();   // laeuft auch bei Uhrzeitkorrekturen gleichmaessig
      if (!this._nextAt || now - this._nextAt > 250) this._nextAt = now;
      this._nextAt += delay;
      this.timer = setTimeout(this._tick, Math.max(delay / 2, this._nextAt - now));
    }

    finish() {
      this.playing = false;
      this.finished = true;
      clearTimeout(this.timer);
      this.el.state.textContent = 'Nochmal';
      this.el.root.classList.add('is-paused');
      this.setWord('Fertig');
      this.el.context.textContent = `${this.words.length} Wörter gelesen.`;
      this.updateFooter();
      this.cfg.onFinished && this.cfg.onFinished();
    }

    seek(deltaWords) {
      if (!this.el.resume.hidden) return;   // Startdialog ist offen
      const from = this.currentWordIndex();
      const target = Math.max(0, Math.min(this.words.length - 1, from + deltaWords));
      this.index = this.line.indexOfWord(target);
      this.shown = this.index;
      this.finished = false;
      clearTimeout(this.timer);

      if (this.playing) {
        // Soll-Zeitpunkt verwerfen: sonst addieren sich bei gehaltener
        // Pfeiltaste die Anzeigedauern und der Reader steht sekundenlang.
        this._nextAt = 0;
        this._tick();
      } else {
        this.el.state.textContent = 'Weiter';
        this.renderChunk(this.index, true);
        this.showContext();
      }
      this.updateFooter();
      this.reportProgressSoon();
    }

    setWpm(value, updateSlider = true) {
      this.settings.wpm = Math.min(1000, Math.max(100, Math.round(value / 25) * 25));
      this.el.wpm.textContent = this.settings.wpm + ' wpm';
      if (updateSlider) this.el.slider.value = String(this.settings.wpm);
      this.updateFooter();
    }

    /**
     * Gesammelt speichern: eine gehaltene Pfeiltaste wuerde sonst das
     * Schreiblimit von storage.sync (120 je Minute) sprengen.
     */
    persistWpm() {
      clearTimeout(this._saveTimer);
      this._saveTimer = setTimeout(() => this.flushWpm(), 600);
    }

    flushWpm() {
      if (!this._saveTimer) return;
      clearTimeout(this._saveTimer);
      this._saveTimer = null;
      this.cfg.onSaveSettings && this.cfg.onSaveSettings({ wpm: this.settings.wpm });
    }

    /** Beim Lesen und Springen hoechstens alle fuenf Sekunden sichern. */
    reportProgressSoon() {
      if (performance.now() - this._reportedAt > 5000) this.reportProgress();
    }

    reportProgress() {
      if (this.finished) return;
      this._reportedAt = performance.now();
      this.cfg.onProgress && this.cfg.onProgress(this.currentWordIndex());
    }

    // --- Rendering --------------------------------------------------------

    /** Zeigt den Chunk mit rot markiertem Pivot an der festen Mittelachse. */
    renderChunk(i, silent = false) {
      if (i >= this.line.length) return;
      this.setWord(this.line.text(i));
      if (!silent && this.line.endsParagraph(i)) this.flashParagraph();
    }

    setWord(textValue) {
      const [before, pivot, after] = global.FRRsvp.splitAtPivot(textValue);
      this.el.before.textContent = before;
      this.el.pivot.textContent = pivot;
      this.el.after.textContent = after;
      this._longSide = Math.max(before.length, after.length) + 0.5;
      this.fitWord();
    }

    /**
     * Verkleinert nur, was wirklich nicht zwischen Blickachse und Rand passt.
     * Gerechnet mit 0,62 em je Zeichen statt gemessen: Messen erzwaenge bei
     * jedem Wort ein Layout.
     */
    fitWord() {
      const needed = this._longSide * 0.62 * this.settings.fontSize;
      const scale = this._halfWidth ? Math.min(1, this._halfWidth / needed) : 1;
      this.el.word.style.setProperty('--fr-word-scale', scale.toFixed(3));
    }

    flashParagraph() {
      const node = this.el.paraFlash;
      node.classList.remove('is-on');
      // Reflow erzwingen, damit die Animation erneut startet
      void node.offsetWidth;
      node.classList.add('is-on');
    }

    /** Bei Pause: die letzten ~5 Woerter als normalen Satz zeigen. */
    showContext() {
      const end = this.line.starts[this.currentChunk() + 1];
      const begin = Math.max(0, end - 5);
      this.el.context.textContent = this.words.slice(begin, end).join(' ');
    }

    updateFooter() {
      const total = this.words.length;
      // Am Ende auf 100 % aufrunden, sonst bliebe der letzte Chunk offen.
      const wordIndex = this.finished ? total : Math.min(this.currentWordIndex(), total);
      const share = total ? wordIndex / total : 0;
      this.el.barFill.style.transform = `scaleX(${share.toFixed(4)})`;
      this.el.pos.textContent = `${wordIndex} / ${total}`;
      this.el.remain.textContent = formatTime(this.finished ? 0 : this.line.remaining(this.currentChunk(), this.settings.wpm)) + ' verbleibend';
    }

    // --- Tastatur ---------------------------------------------------------

    _onKeyDown(ev) {
      if (!this.host || !this.host.isConnected) return;

      const keys = [' ', 'Spacebar', 'Escape', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'f', 'F'];
      if (!keys.includes(ev.key)) return;
      // Strg+F, Alt+Pfeil und Co. gehoeren dem Browser.
      if (ev.ctrlKey || ev.metaKey || ev.altKey) return;

      // Im Startdialog loest die Leertaste den fokussierten Knopf aus.
      if (ev.key === ' ' && !this.el.resume.hidden && this.shadow.activeElement
          && this.shadow.activeElement.matches('.fr-resume button')) {
        ev.stopPropagation();
        return;
      }

      // Erste Taste im Overlay zaehlt als Nutzeraktivierung -> falls das
      // Vollbild beim Oeffnen abgelehnt wurde, jetzt nachholen.
      if (!/^(Escape|f)$/i.test(ev.key)) this._consumePendingFullscreen();

      ev.preventDefault();
      ev.stopPropagation();
      if (ev.stopImmediatePropagation) ev.stopImmediatePropagation();

      switch (ev.key) {
        case 'Escape':
          this.destroy();
          break;
        case ' ':
        case 'Spacebar':
          this.toggle();
          break;
        case 'ArrowLeft':
          this.seek(-10);
          break;
        case 'ArrowRight':
          this.seek(10);
          break;
        case 'ArrowUp':
          this.setWpm(this.settings.wpm + 25);
          this.persistWpm();
          break;
        case 'ArrowDown':
          this.setWpm(this.settings.wpm - 25);
          this.persistWpm();
          break;
        case 'f':
        case 'F':
          this.toggleFullscreen();
          break;
      }
    }

    // --- Vollbild ---------------------------------------------------------

    isFullscreen() {
      return document.fullscreenElement === this.host;
    }

    /**
     * Vollbild anfordern.
     *
     * Achtung: requestFullscreen verlangt eine "transiente Nutzeraktivierung"
     * IN DER SEITE. Ein Klick auf das Toolbar-Icon oder Alt+R findet in der
     * Browser-Oberflaeche statt und zaehlt dafuer nicht - der erste Versuch
     * beim Oeffnen wird deshalb je nach Browser abgelehnt. In dem Fall merken
     * wir uns den Wunsch und loesen ihn bei der ersten echten Interaktion im
     * Overlay ein (Klick oder Tastendruck), also praktisch sofort.
     */
    async enterFullscreen() {
      if (!this.host || this.isFullscreen()) return true;
      if (typeof this.host.requestFullscreen !== 'function') return false;

      try {
        // Der Options-Parameter wird von aelteren Engines schlicht ignoriert.
        const result = this.host.requestFullscreen({ navigationUI: 'hide' });
        // Aeltere Firefox-Versionen liefern hier `undefined` statt eines
        // Promise - Fehler kommen dort nur als `fullscreenerror`-Event, das
        // in mount() mitgehoert wird.
        if (result && typeof result.then === 'function') await result;
        this._pendingFullscreen = false;
        return true;
      } catch (err) {
        this._pendingFullscreen = true;
        console.debug('[FlashRead] Vollbild braucht eine Interaktion in der Seite:', err && err.message);
        return false;
      }
    }

    async exitFullscreen() {
      this._pendingFullscreen = false;
      if (!this.isFullscreen()) return;
      if (typeof document.exitFullscreen !== 'function') return;
      this._leavingFullscreen = true;
      try {
        const result = document.exitFullscreen();
        if (result && typeof result.then === 'function') await result;
      } catch (err) {
        console.debug('[FlashRead] Vollbild konnte nicht beendet werden:', err);
      }
    }

    toggleFullscreen() {
      if (this.isFullscreen()) this.exitFullscreen();
      else this.enterFullscreen();
    }

    /** Beim ersten Klick/Tastendruck den aufgeschobenen Wunsch einloesen. */
    _consumePendingFullscreen() {
      if (!this._pendingFullscreen) return;
      this._pendingFullscreen = false;
      this.enterFullscreen();
    }

    // --- Abbau ------------------------------------------------------------

    destroy() {
      clearTimeout(this.timer);
      this.timer = null;
      this.playing = false;
      this._pendingFullscreen = false;

      window.removeEventListener('keydown', this._onKeyDown, true);
      window.removeEventListener('resize', this._onResize);
      window.removeEventListener('pagehide', this._onPageHide);
      document.removeEventListener('visibilitychange', this._onHide);
      this.flushWpm();
      if (this._onFsChange) document.removeEventListener('fullscreenchange', this._onFsChange);
      if (this._onFsError) document.removeEventListener('fullscreenerror', this._onFsError);

      // Vollbild nur beenden, wenn unser Host das Vollbild-Element ist - war
      // vorher etwas anderes im Vollbild (z. B. ein Video), bleibt das so.
      if (this.isFullscreen() && typeof document.exitFullscreen === 'function') {
        const leaving = document.exitFullscreen();
        if (leaving && typeof leaving.catch === 'function') leaving.catch(() => {});
      }

      document.documentElement.style.overflow = this._prevOverflow || '';
      this.reportProgress();
      if (this.host && this.host.parentNode) this.host.parentNode.removeChild(this.host);
      this.host = null;
      global.__flashreadInstance = null;
    }
  }

  // --------------------------------------------------------------------------
  // Oeffentliche API
  // --------------------------------------------------------------------------

  const FlashReadReader = {
    async open(config) {
      // Alles Asynchrone vorab: ab hier gibt es keinen halb aufgebauten
      // Reader mehr, der zwischendurch geschlossen werden koennte.
      const css = await Reader.loadCss(config.css);
      if (global.__flashreadInstance) global.__flashreadInstance.destroy();
      const reader = new Reader(config);
      global.__flashreadInstance = reader;
      reader.mount(css);
      reader.el.title.textContent = config.title || '';
      reader.el.source.textContent = config.source || '';
      reader.updateFooter();
      reader.start();
      return reader;
    },

    close() {
      if (global.__flashreadInstance) global.__flashreadInstance.destroy();
    },

    isOpen() {
      return !!(global.__flashreadInstance && global.__flashreadInstance.host);
    },

    /** Kurze Statusmeldung, wenn gar kein Text gefunden wurde. */
    toast(message) {
      const host = document.createElement('div');
      host.style.cssText = 'all:initial;position:fixed;z-index:2147483647;top:16px;right:16px;';
      const shadow = host.attachShadow({ mode: 'open' });

      const style = document.createElement('style');
      style.textContent =
        '.t{font:14px/1.4 system-ui,sans-serif;background:#1c1f24;color:#f0f0f0;' +
        'padding:12px 16px;border-radius:10px;box-shadow:0 8px 30px rgba(0,0,0,.45);' +
        'border:1px solid #33383f;max-width:340px}';
      shadow.appendChild(style);
      shadow.appendChild(el('div.t', message));

      (document.body || document.documentElement).appendChild(host);
      setTimeout(() => host.remove(), 4000);
    }
  };

  global.FlashReadReader = FlashReadReader;

// `globalThis` statt `window` - siehe Hinweis in lib/settings.js (Firefox-Xray).
// DOM-Zugriffe im Code oben benutzen weiterhin bewusst `window` und `document`.
})(globalThis);
