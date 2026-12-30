'use strict';

/**
 * ANTEPRIMA LIVE DEL MARKDOWN NELL'EDITOR (sul modello di Obsidian)
 *
 * `attachMarkdownLive(cm, opts)` rende un'istanza CodeMirror 5 un editor
 * Markdown "renderizzato": titoli, grassetti, elenchi, tabelle ecc. si vedono
 * già formattati e la sintassi (`#`, `**`, `[](…)`) ricompare solo dove si trova
 * il cursore. Il testo del documento non viene mai toccato: sono solo marker e
 * classi di riga, quindi salvataggio, annulla e ricerca lavorano sul sorgente.
 *
 * Il file è diviso in due parti:
 *   - il parser (`scanBlocks`, `parseInline`, `splitRow`, `fenceText`): funzioni pure;
 *   - le decorazioni, che traducono il risultato in marker CodeMirror.
 *
 * Il file è caricato dal renderer (<script>) e, per i test, da Node (require).
 */
(function (root) {
  // ==========================================================================
  // PARSER: BLOCCHI
  // ==========================================================================

  const FENCE = /^(\s*)(`{3,}(?=[^`]*$)|~{3,})\s*(.*)$/;
  const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+|$)/;
  const HR = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
  const LIST = /^(\s*)([-*+]|\d{1,9}[.)])(?:[ \t]+|$)/;
  const TASK = /^\[([ xX])\](?:[ \t]+|$)/;
  const QUOTE = /^ {0,3}(?:>[ \t]?)+/;
  const SETEXT = /^ {0,3}(=+|-{2,})[ \t]*$/;
  const TABLE_SEP = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;

  /** Colonna del primo carattere non vuoto (i tab valgono 4). */
  function indentCol(line) {
    let col = 0;
    for (const ch of line) {
      if (ch === ' ') col++;
      else if (ch === '\t') col += 4 - (col % 4);
      else break;
    }
    return col;
  }

  /** Celle di una riga di tabella: testo e posizione nella riga sorgente. */
  function splitRow(line) {
    const cells = [];
    let start = line.length - line.trimStart().length;
    if (line[start] === '|') start++;
    const end = line.trimEnd().length;
    const push = (a, b) => {
      const raw = line.slice(a, b);
      cells.push({
        text: raw.trim().replace(/\\\|/g, '|'),
        ch: a + (raw.trim() ? raw.length - raw.trimStart().length : 0),
      });
    };
    for (let i = start; i < end; i++) {
      if (line[i] === '\\') { i++; continue; }
      if (line[i] === '|') { push(start, i); start = i + 1; }
    }
    if (start < end) push(start, end);
    return cells;
  }

  /**
   * Classifica ogni riga del documento. Ritorna un array con un oggetto per
   * riga; le righe dello stesso blocco (codice, tabella, front matter…)
   * condividono lo stesso oggetto, che ha `from` e `to`.
   */
  function scanBlocks(lines) {
    const n = lines.length;
    const out = new Array(n);
    const fill = (block) => { for (let k = block.from; k <= block.to; k++) out[k] = block; };
    let lists = []; // voci d'elenco aperte: { indent, content }
    let i = 0;

    if (/^---\s*$/.test(lines[0] || '')) {
      const end = lines.findIndex((l, k) => k > 0 && /^(---|\.\.\.)\s*$/.test(l));
      if (end > 0) { fill({ type: 'front', from: 0, to: end }); i = end + 1; }
    }

    for (; i < n; i++) {
      const line = lines[i];
      if (!line.trim()) { out[i] = { type: 'blank' }; continue; }
      const prev = i > 0 ? out[i - 1].type : 'blank';
      const indent = indentCol(line);
      let m;

      if (!lists.length && indent >= 4 && (prev === 'blank' || prev === 'icode')) {
        out[i] = { type: 'icode' };
        continue;
      }

      if ((m = line.match(FENCE))) {
        const close = new RegExp(`^\\s*\\${m[2][0]}{${m[2].length},}\\s*$`);
        let end = i + 1;
        while (end < n && !close.test(lines[end])) end++;
        const closed = end < n;
        fill({ type: 'fence', from: i, to: closed ? end : n - 1, closed, lang: m[3].trim().split(/[\s{]/)[0] });
        i = out[i].to;
        continue;
      }

      if (/^\s*<!--/.test(line)) {
        let end = i;
        while (end < n - 1 && !lines[end].includes('-->')) end++;
        fill({ type: 'comment', from: i, to: end });
        i = end;
        continue;
      }

      if ((m = line.match(HEADING))) {
        lists = [];
        out[i] = { type: 'heading', level: m[1].length, prefix: m[0].length };
        continue;
      }

      if (prev === 'para' && (m = line.match(SETEXT))) {
        const level = m[1][0] === '=' ? 1 : 2;
        for (let k = i - 1; k >= 0 && out[k].type === 'para'; k--) out[k] = { type: 'heading', level, prefix: 0 };
        out[i] = { type: 'setext' };
        continue;
      }

      if (HR.test(line)) { lists = []; out[i] = { type: 'hr' }; continue; }

      if ((m = line.match(QUOTE))) {
        lists = [];
        out[i] = { type: 'quote', prefix: m[0].length, depth: m[0].split('>').length - 1 };
        continue;
      }

      if ((m = line.match(LIST))) {
        while (lists.length && indent < lists[lists.length - 1].indent + 2) lists.pop();
        lists.push({ indent, content: indent + m[2].length + 1 });
        const task = line.slice(m[0].length).match(TASK);
        out[i] = {
          type: 'list',
          depth: lists.length,
          marker: m[2],
          ordered: /\d/.test(m[2]),
          prefix: m[0].length + (task ? task[0].length : 0),
          // posizione del carattere tra le quadre
          task: task ? { ch: m[0].length + 1, checked: task[1] !== ' ' } : null,
        };
        continue;
      }

      if (!lists.length && line.includes('|') && i + 1 < n && lines[i + 1].includes('|')
        && TABLE_SEP.test(lines[i + 1]) && splitRow(line).length === splitRow(lines[i + 1]).length) {
        let end = i + 1;
        while (end + 1 < n && lines[end + 1].trim() && !FENCE.test(lines[end + 1])
          && !HEADING.test(lines[end + 1]) && !QUOTE.test(lines[end + 1])) end++;
        fill({ type: 'table', from: i, to: end });
        i = end;
        continue;
      }

      if (lists.length) {
        // dopo una riga vuota il testo resta nell'elenco solo se è rientrato
        if (prev === 'blank') {
          while (lists.length && indent < Math.min(lists[lists.length - 1].content, lists[lists.length - 1].indent + 2)) lists.pop();
        }
        if (lists.length) {
          out[i] = { type: 'lcont', depth: lists.length, prefix: line.length - line.trimStart().length };
          continue;
        }
      }
      out[i] = { type: 'para' };
    }
    return out;
  }

  /**
   * Codice contenuto in un blocco recintato (`lines` sono le righe del blocco,
   * recinti compresi). Se il blocco è rientrato, p.es. in un elenco, si toglie
   * lo stesso rientro anche al codice.
   */
  function fenceText(lines, closed) {
    const indent = lines[0].length - lines[0].trimStart().length;
    const strip = new RegExp(`^[ \t]{0,${indent}}`);
    return lines.slice(1, closed ? -1 : undefined).map((l) => l.replace(strip, '')).join('\n');
  }

  // ==========================================================================
  // PARSER: ELEMENTI IN LINEA
  // ==========================================================================

  // righe più lunghe (dati, testo minificato) restano come sono
  const MAX_INLINE = 5000;
  const PUNCT = /[\p{P}\p{S}]/u;
  const ESCAPABLE = /[!-/:-@[-`{-~]/;
  const AUTOLINK = /<((?:https?:\/\/|mailto:)[^\s<>]+)>/y;
  const HTML_TAG = /<\/?[a-zA-Z][^<>]*>/y;
  const BARE_URL = /https?:\/\/[^\s<>]+/y;

  function matchAt(re, text, i) {
    re.lastIndex = i;
    return re.exec(text);
  }

  /** Fine del codice in linea che inizia in `i`: { inner, close, to } o null. */
  function matchCode(text, i) {
    let inner = i;
    while (text[inner] === '`') inner++;
    const len = inner - i;
    let k = inner;
    while (k < text.length) {
      if (text[k] !== '`') { k++; continue; }
      let e = k;
      while (text[e] === '`') e++;
      if (e - k === len) return { inner, close: k, to: e };
      k = e;
    }
    return null;
  }

  /** Link in linea `[testo](url "titolo")` che inizia in `i`, oppure null. */
  function matchLink(text, i) {
    let depth = 0;
    let j = i;
    for (; j < text.length; j++) {
      const c = text[j];
      if (c === '\\') j++;
      else if (c === '`') {
        const code = matchCode(text, j);
        if (code) j = code.to - 1;
      } else if (c === '[') depth++;
      else if (c === ']' && --depth === 0) break;
    }
    if (j >= text.length || text[j + 1] !== '(') return null;

    let k = j + 2;
    const skipSpaces = () => { while (text[k] === ' ' || text[k] === '\t') k++; };
    skipSpaces();
    let url;
    if (text[k] === '<') {
      const end = text.indexOf('>', k);
      if (end < 0) return null;
      url = text.slice(k + 1, end);
      k = end + 1;
    } else {
      const start = k;
      let parens = 0;
      for (; k < text.length && !/\s/.test(text[k]); k++) {
        if (text[k] === '\\') k++;
        else if (text[k] === '(') parens++;
        else if (text[k] === ')' && --parens < 0) break;
      }
      url = text.slice(start, k);
    }
    skipSpaces();
    if (text[k] === '"' || text[k] === "'") {
      const end = text.indexOf(text[k], k + 1);
      if (end < 0) return null;
      k = end + 1;
      skipSpaces();
    }
    if (text[k] !== ')') return null;
    return { innerFrom: i + 1, innerTo: j, url, to: k + 1 };
  }

  /**
   * Elementi in linea di una riga, ordinati per posizione. Ognuno ha
   * { type, from, innerFrom, innerTo, to }: i delimitatori da nascondere sono
   * [from, innerFrom) e [innerTo, to). Tipi: code, strong, em, del, link, image,
   * esc (carattere preceduto da `\`). I link e le immagini hanno anche `url`.
   */
  function parseInline(text) {
    const spans = [];
    if (text.length > MAX_INLINE) return spans;
    const runs = []; // sequenze di * _ ~~ ancora da accoppiare
    let i = 0;
    while (i < text.length) {
      const c = text[i];
      let m;
      if (c === '\\') {
        if (ESCAPABLE.test(text[i + 1] || '')) {
          spans.push({ type: 'esc', from: i, innerFrom: i + 1, innerTo: i + 2, to: i + 2 });
        }
        i += 2;
      } else if (c === '`') {
        m = matchCode(text, i);
        if (m) {
          spans.push({ type: 'code', from: i, innerFrom: m.inner, innerTo: m.close, to: m.to });
          i = m.to;
        } else {
          while (text[i] === '`') i++;
        }
      } else if (c === '!' && text[i + 1] === '[' && (m = matchLink(text, i + 1))) {
        spans.push({ type: 'image', from: i, innerFrom: m.innerFrom, innerTo: m.innerTo, to: m.to, url: m.url });
        i = m.to;
      } else if (c === '[' && (m = matchLink(text, i))) {
        spans.push({ type: 'link', from: i, innerFrom: m.innerFrom, innerTo: m.innerTo, to: m.to, url: m.url });
        const off = m.innerFrom;
        parseInline(text.slice(m.innerFrom, m.innerTo)).forEach((s) => spans.push({
          ...s, from: s.from + off, innerFrom: s.innerFrom + off, innerTo: s.innerTo + off, to: s.to + off,
        }));
        i = m.to;
      } else if (c === '<' && (m = matchAt(AUTOLINK, text, i))) {
        const to = i + m[0].length;
        spans.push({ type: 'link', from: i, innerFrom: i + 1, innerTo: to - 1, to, url: m[1] });
        i = to;
      } else if (c === '<' && (m = matchAt(HTML_TAG, text, i))) {
        i += m[0].length;
      } else if (c === 'h' && !/\w/.test(text[i - 1] || '') && (m = matchAt(BARE_URL, text, i))) {
        let url = m[0].replace(/[.,:;!?'"*_~\]]+$/, '');
        if (url.endsWith(')') && !url.includes('(')) url = url.replace(/\)+$/, '');
        const to = i + url.length;
        spans.push({ type: 'link', from: i, innerFrom: i, innerTo: to, to, url });
        i = to;
      } else if (c === '*' || c === '_' || c === '~') {
        let e = i;
        while (text[e] === c) e++;
        const before = text[i - 1] || ' ';
        const after = text[e] || ' ';
        const left = !/\s/.test(after) && (!PUNCT.test(after) || /\s/.test(before) || PUNCT.test(before));
        const right = !/\s/.test(before) && (!PUNCT.test(before) || /\s/.test(after) || PUNCT.test(after));
        if (c !== '~' || e - i === 2) {
          runs.push({
            c, from: i, to: e, len: e - i,
            open: left && (c !== '_' || !right || PUNCT.test(before)),
            close: right && (c !== '_' || !left || PUNCT.test(after)),
          });
        }
        i = e;
      } else {
        i++;
      }
    }

    // accoppiamento dei delimitatori secondo le regole di CommonMark
    runs.forEach((closer, ci) => {
      while (closer.close && closer.to > closer.from) {
        let oi = ci - 1;
        for (; oi >= 0; oi--) {
          const o = runs[oi];
          if (o.c !== closer.c || !o.open || o.to === o.from) continue;
          const ambiguous = (o.close || closer.open) && (o.len + closer.len) % 3 === 0
            && (o.len % 3 !== 0 || closer.len % 3 !== 0);
          if (closer.c === '~' || !ambiguous) break;
        }
        if (oi < 0) break;
        const opener = runs[oi];
        const len = Math.min(2, opener.to - opener.from, closer.to - closer.from);
        spans.push({
          type: closer.c === '~' ? 'del' : (len === 2 ? 'strong' : 'em'),
          from: opener.to - len, innerFrom: opener.to, innerTo: closer.from, to: closer.from + len,
        });
        opener.to -= len;
        closer.from += len;
        for (let k = oi + 1; k < ci; k++) runs[k].from = runs[k].to;
      }
    });
    return spans.sort((a, b) => a.from - b.from || b.to - a.to);
  }

  // ==========================================================================
  // ELEMENTI DOM (sempre costruiti con textContent, mai con innerHTML)
  // ==========================================================================

  const BULLETS = ['•', '◦', '▪'];
  const INLINE_TAG = { code: 'code', strong: 'strong', em: 'em', del: 'del', link: 'span', esc: 'span' };
  const INLINE_CLASS = { code: 'mdl-ic', strong: 'mdl-b', em: 'mdl-i', del: 'mdl-s', link: 'mdl-a' };

  function node(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  /** Segnaposto di un'immagine: icona e testo alternativo. */
  function imageNode(alt, url) {
    const e = node('span', 'mdl-img');
    e.appendChild(node('i', 'fa-regular fa-image'));
    e.appendChild(document.createTextNode(` ${alt || url.split('/').pop() || url}`));
    e.title = url;
    return e;
  }

  /** Testo con formattazione in linea (usato nelle celle delle tabelle). */
  function inlineNode(text, linkTitle) {
    const spans = parseInline(text);
    let k = 0;
    const addText = (parent, a, b) => {
      text.slice(a, b).split(/<br\s*\/?>/i).forEach((part, idx) => {
        if (idx) parent.appendChild(document.createElement('br'));
        if (part) parent.appendChild(document.createTextNode(part));
      });
    };
    const walk = (parent, from, to) => {
      let pos = from;
      while (k < spans.length && spans[k].from < to) {
        const s = spans[k++];
        addText(parent, pos, s.from);
        if (s.type === 'image') {
          parent.appendChild(imageNode(text.slice(s.innerFrom, s.innerTo), s.url));
        } else {
          const e = node(INLINE_TAG[s.type], INLINE_CLASS[s.type]);
          if (s.type === 'link') { e.dataset.url = s.url; e.title = linkTitle(s.url); }
          if (s.type === 'code') e.textContent = text.slice(s.innerFrom, s.innerTo);
          else walk(e, s.innerFrom, s.innerTo);
          parent.appendChild(e);
        }
        pos = s.to;
      }
      addText(parent, pos, to);
    };
    const frag = document.createDocumentFragment();
    walk(frag, 0, text.length);
    return frag;
  }

  /** Tabella renderizzata; ogni cella ricorda la sua posizione nel sorgente. */
  function tableNode(lines, linkTitle) {
    const align = splitRow(lines[1]).map((c) => {
      const l = c.text.startsWith(':');
      const r = c.text.endsWith(':');
      return l && r ? 'center' : (r ? 'right' : '');
    });
    const wrap = node('div', 'mdl-table');
    const table = wrap.appendChild(node('table'));
    lines.forEach((line, row) => {
      if (row === 1) return;
      const tr = table.appendChild(node('tr'));
      const cells = splitRow(line);
      align.forEach((a, col) => {
        const cell = cells[col] || { text: '', ch: line.length };
        const td = tr.appendChild(node(row === 0 ? 'th' : 'td'));
        if (a) td.style.textAlign = a;
        td.dataset.row = row;
        td.dataset.ch = cell.ch;
        td.appendChild(inlineNode(cell.text, linkTitle));
      });
    });
    return wrap;
  }

  // ==========================================================================
  // DECORAZIONI
  // ==========================================================================

  // oltre questa lunghezza si decora solo la parte visibile del documento
  const FULL_RENDER_LINES = 3000;
  const VIEW_MARGIN = 60;
  const LIVE_MODE = { name: 'yaml-frontmatter', base: { name: 'gfm', gitHubSpice: false, emoji: false } };
  const LIVE_OPTIONS = { mode: LIVE_MODE, lineNumbers: false, lineWrapping: true, styleActiveLine: false };

  /**
   * Collega l'anteprima live a un editor (inizialmente spenta).
   * opts: { isMac, openUrl(url), linkTitle(url), copyTitle, copyText(testo) }
   * (copyText ritorna una Promise che dà true se la copia è riuscita)
   * Ritorna { setEnabled(bool), isEnabled(), destroy() }.
   */
  function attachMarkdownLive(cm, { isMac, openUrl, linkTitle, copyTitle, copyText }) {
    const { Pass } = root.CodeMirror;
    let enabled = false;
    let saved = null;       // opzioni dell'editor da ripristinare
    let blocks = [];
    let stale = true;       // il testo è cambiato: blocks è da ricalcolare
    let engaged = false;    // finché non si tocca l'editor nessuna riga è "attiva"
    let dragging = false;   // col mouse premuto il testo non deve spostarsi
    let sels = [];
    const records = new Map(); // riga (LineHandle) -> { key, classes, marks, copy }

    // ---------- posizione del cursore ----------

    const linesActive = (a, b) => sels.some((s) => s.from.line <= b && s.to.line >= a);

    /** La selezione tocca [a, b] nella riga? Estremi compresi. */
    const touches = (line, a, b) => sels.some((s) =>
      (s.from.line < line || (s.from.line === line && s.from.ch <= b))
      && (s.to.line > line || (s.to.line === line && s.to.ch >= a)));

    /** Come touches, ma il cursore subito dopo il prefisso (inizio testo) non conta. */
    const touchesPrefix = (line, len) => len > 0 && touches(line, 0, len - 1);

    // ---------- cosa mostrare su una riga ----------

    /** C'è un evidenziatore per questo linguaggio? (stessa ricerca del modo markdown) */
    function hasHighlighter(lang) {
      if (!lang) return false;
      const found = root.CodeMirror.findModeByName(lang);
      return root.CodeMirror.getMode(cm.options, found ? found.mime : lang).name !== 'null';
    }

    /** Marker degli elementi in linea a partire dalla colonna `off`. */
    function planInline(marks, line, text, off) {
      parseInline(text.slice(off)).forEach((s) => {
        const from = s.from + off;
        const to = s.to + off;
        const a = s.innerFrom + off;
        const b = s.innerTo + off;
        const active = touches(line, from, to);
        if (s.type === 'image') {
          if (!active) marks.push({ kind: 'image', from, to, text: text.slice(a, b), url: s.url });
          return;
        }
        if (INLINE_CLASS[s.type]) marks.push({ kind: 'style', from: a, to: b, cls: INLINE_CLASS[s.type], url: s.url });
        const kind = active ? 'syntax' : 'hide';
        marks.push({ kind, from, to: a }, { kind, from: b, to });
      });
    }

    function planLine(i) {
      const block = blocks[i];
      const text = cm.getLine(i);
      const classes = []; // [dove, classe] come in addLineClass
      const marks = [];
      let copy = false; // pulsante "copia" in cima al blocco di codice
      const active = linesActive(i, i);

      switch (block.type) {
        case 'heading': {
          classes.push(['wrap', `mdl-h mdl-h${block.level}`]);
          if (!active) {
            marks.push({ kind: 'hide', from: 0, to: block.prefix });
            const tail = block.prefix ? text.slice(block.prefix).match(/[ \t]+#+[ \t]*$/) : null;
            if (tail) marks.push({ kind: 'hide', from: text.length - tail[0].length, to: text.length });
          }
          planInline(marks, i, text, block.prefix);
          break;
        }
        case 'setext':
          classes.push(['wrap', 'mdl-setext']);
          if (!active) marks.push({ kind: 'hide', from: 0, to: text.length });
          break;
        case 'hr':
          if (!active) marks.push({ kind: 'hr', from: 0, to: text.length });
          break;
        case 'quote':
          classes.push(['wrap', `mdl-quote mdl-q${Math.min(block.depth, 4)}`]);
          if (!active) marks.push({ kind: 'hide', from: 0, to: block.prefix });
          planInline(marks, i, text, block.prefix);
          break;
        case 'list': {
          const done = !!block.task && block.task.checked;
          classes.push(['wrap', `mdl-li mdl-d${Math.min(block.depth, 9)}${done ? ' mdl-done' : ''}`]);
          if (!touchesPrefix(i, block.prefix)) {
            marks.push({
              kind: 'marker', from: 0, to: block.prefix, task: block.task,
              text: block.ordered ? block.marker : BULLETS[(block.depth - 1) % BULLETS.length],
            });
          }
          planInline(marks, i, text, block.prefix);
          break;
        }
        case 'lcont':
          classes.push(['wrap', `mdl-lc mdl-d${Math.min(block.depth, 9)}`]);
          if (!touchesPrefix(i, block.prefix)) marks.push({ kind: 'hide', from: 0, to: block.prefix });
          planInline(marks, i, text, block.prefix);
          break;
        case 'fence':
        case 'front': {
          const edge = (i === block.from ? ' mdl-code-first' : '') + (i === block.to ? ' mdl-code-last' : '');
          // senza evidenziatore CodeMirror colora tutto il blocco come un commento
          const plain = block.type === 'fence' && !hasHighlighter(block.lang) ? ' mdl-plain' : '';
          classes.push(['wrap', `mdl-code${plain}`], ['background', `mdl-code-bg${edge}`]);
          copy = block.type === 'fence' && i === block.from && block.to - block.from >= (block.closed ? 2 : 1);
          if (block.type === 'fence' && !linesActive(block.from, block.to)) {
            if (i === block.from) marks.push({ kind: 'lang', from: 0, to: text.length, text: block.lang });
            else if (i === block.to && block.closed) marks.push({ kind: 'hide', from: 0, to: text.length });
          }
          break;
        }
        case 'icode':
          classes.push(['wrap', 'mdl-code mdl-plain'], ['background', 'mdl-code-bg']);
          break;
        case 'table':
          if (linesActive(block.from, block.to)) classes.push(['wrap', 'mdl-src']);
          else if (i === block.from) {
            const source = [];
            for (let k = block.from; k <= block.to; k++) source.push(cm.getLine(k));
            marks.push({ kind: 'table', from: 0, to: source[source.length - 1].length, lines: source });
          }
          break;
        case 'para':
          planInline(marks, i, text, 0);
          break;
        default: // blank, comment: nessuna decorazione
      }
      return { classes, copy, marks: marks.filter((m) => m.to > m.from || m.kind === 'table') };
    }

    // ---------- marker CodeMirror ----------

    function markerNode(m, find) {
      const e = node('span', `mdl-marker${m.task ? ' mdl-task' : ''}`);
      if (!m.task) { e.textContent = m.text; return e; }
      const box = e.appendChild(node('input'));
      box.type = 'checkbox';
      box.checked = m.task.checked;
      box.tabIndex = -1;
      box.addEventListener('mousedown', (ev) => { ev.preventDefault(); ev.stopPropagation(); });
      box.addEventListener('click', (ev) => {
        ev.preventDefault();
        const at = find();
        if (!at) return;
        const { line } = at.from;
        cm.replaceRange(m.task.checked ? ' ' : 'x', { line, ch: m.task.ch }, { line, ch: m.task.ch + 1 });
      });
      return e;
    }

    /** Tabella: un clic su una cella porta il cursore nel punto corrispondente. */
    function clickableTable(m, find) {
      const e = tableNode(m.lines, linkTitle);
      e.addEventListener('mousedown', (ev) => {
        if (ev.button !== 0) return;
        ev.preventDefault();
        ev.stopPropagation();
        const link = ev.target.closest('[data-url]');
        if (link && (isMac ? ev.metaKey : ev.ctrlKey)) { openUrl(link.dataset.url); return; }
        const at = find();
        if (!at) return;
        const cell = ev.target.closest('[data-row]');
        engaged = true;
        cm.focus();
        cm.setCursor({
          line: at.from.line + (cell ? Number(cell.dataset.row) : 0),
          ch: cell ? Number(cell.dataset.ch) : 0,
        });
        render();
      });
      return e;
    }

    function addMark(i, m) {
      const from = { line: i, ch: m.from };
      const to = { line: m.kind === 'table' ? i + m.lines.length - 1 : i, ch: m.to };
      let mark = null;
      const find = () => mark.find();
      const replace = (replacedWith, handleMouseEvents = true) =>
        cm.markText(from, to, { replacedWith, handleMouseEvents });

      switch (m.kind) {
        case 'hide': mark = cm.markText(from, to, { collapsed: true }); break;
        case 'syntax': mark = cm.markText(from, to, { className: 'mdl-syntax' }); break;
        case 'style':
          mark = cm.markText(from, to, {
            className: m.cls,
            attributes: m.url ? { title: linkTitle(m.url) } : null,
          });
          mark.mdUrl = m.url;
          break;
        case 'hr': mark = replace(node('span', 'mdl-hr')); break;
        case 'lang': mark = replace(node('span', 'mdl-lang', m.text)); break;
        case 'image': mark = replace(imageNode(m.text, m.url)); break;
        case 'marker': mark = replace(markerNode(m, find), !m.task); break;
        case 'table': mark = replace(clickableTable(m, find), false); break;
        default: return null;
      }
      // CodeMirror impedisce al cursore di entrare nel testo nascosto; qui invece
      // deve poterci arrivare (frecce, ricerca), perché è ciò che lo fa ricomparire
      mark.atomic = false;
      return { mark, from: m.from, to: m.to, lines: to.line - i };
    }

    /**
     * Pulsante che copia il codice del blocco. È un line widget di altezza nulla
     * sopra la prima riga: non entra nel testo, quindi non sposta righe e cursore.
     */
    function addCopyButton(handle) {
      const wrap = node('div', 'mdl-copy');
      const btn = wrap.appendChild(node('button'));
      const icon = btn.appendChild(node('i', 'fa-regular fa-copy'));
      btn.type = 'button';
      btn.title = copyTitle;
      btn.tabIndex = -1;
      let timer = null;
      btn.addEventListener('mousedown', (ev) => { ev.preventDefault(); ev.stopPropagation(); });
      btn.addEventListener('click', async () => {
        const block = blocks[cm.getLineNumber(handle)];
        if (!block || block.type !== 'fence') return;
        const lines = [];
        for (let k = block.from; k <= block.to; k++) lines.push(cm.getLine(k));
        if (!await copyText(fenceText(lines, block.closed))) return;
        icon.className = 'fa-solid fa-check';
        clearTimeout(timer);
        timer = setTimeout(() => { icon.className = 'fa-regular fa-copy'; }, 1500);
      });
      return cm.addLineWidget(handle, wrap, { above: true, className: 'mdl-copy-line' });
    }

    function clearRecord(handle, rec) {
      if (rec.copy) rec.copy.clear();
      rec.marks.forEach((r) => r.mark.clear());
      rec.classes.forEach(([where, cls]) => cls.split(' ').forEach((c) => cm.removeLineClass(handle, where, c)));
      records.delete(handle);
    }

    /** I marker di una riga sono ancora dove erano stati messi? */
    function recordIntact(rec, i) {
      return rec.marks.every((r) => {
        const at = r.mark.find();
        return at && at.from.line === i && at.from.ch === r.from
          && at.to.line === i + r.lines && at.to.ch === r.to;
      });
    }

    // ---------- aggiornamento ----------

    function visibleRange() {
      const n = cm.lineCount();
      if (n <= FULL_RENDER_LINES) return [0, n - 1];
      const vp = cm.getViewport();
      let a = Math.max(0, vp.from - VIEW_MARGIN);
      let b = Math.min(n - 1, vp.to + VIEW_MARGIN);
      // i blocchi a cavallo del bordo si prendono interi
      if (blocks[a].from != null) a = blocks[a].from;
      if (blocks[b].to != null) b = blocks[b].to;
      return [a, b];
    }

    /**
     * Allinea le decorazioni a testo e cursore. Si toccano solo le righe il cui
     * aspetto cambia davvero, tutte in un'unica operazione (nessuno sfarfallio).
     */
    function render() {
      if (!enabled || dragging) return;
      const changed = stale;
      if (stale) {
        const lines = [];
        cm.eachLine((h) => { lines.push(h.text); });
        blocks = scanBlocks(lines);
        stale = false;
      }
      sels = engaged ? cm.listSelections().map((r) => ({ from: r.from(), to: r.to() })) : [];
      cm.operation(() => {
        if (changed) {
          records.forEach((rec, handle) => { if (cm.getLineNumber(handle) == null) clearRecord(handle, rec); });
        }
        const [a, b] = visibleRange();
        const todo = [];
        for (let i = a; i <= b; i++) {
          const handle = cm.getLineHandle(i);
          const rec = records.get(handle);
          const plan = planLine(i);
          const key = JSON.stringify(plan);
          if (rec && rec.key === key && (!changed || recordIntact(rec, i))) continue;
          if (rec) clearRecord(handle, rec);
          if (plan.classes.length || plan.marks.length || plan.copy) todo.push({ i, handle, key, plan });
        }
        // prima si tolgono tutti i vecchi marker, poi si aggiungono i nuovi:
        // CodeMirror rifiuta gli intervalli nascosti che si sovrappongono
        todo.forEach(({ i, handle, key, plan }) => {
          plan.classes.forEach(([where, cls]) => cls.split(' ').forEach((c) => cm.addLineClass(handle, where, c)));
          records.set(handle, {
            key,
            classes: plan.classes,
            marks: plan.marks.map((m) => addMark(i, m)),
            copy: plan.copy ? addCopyButton(handle) : null,
          });
        });
      });
    }

    // ---------- eventi ----------

    const onChange = () => { stale = true; };
    const onChanges = () => { if (stale) render(); };
    const onCursor = () => { engaged = true; render(); };
    const onViewport = () => { if (cm.lineCount() > FULL_RENDER_LINES) render(); };
    const onMouseDown = (_cm, e) => {
      if (e.button !== 0) return;
      if (isMac ? e.metaKey : e.ctrlKey) {
        const pos = cm.coordsChar({ left: e.clientX, top: e.clientY });
        const link = cm.findMarksAt(pos).find((m) => m.mdUrl);
        if (link) { e.preventDefault(); openUrl(link.mdUrl); return; }
      }
      engaged = true;
      dragging = true;
    };
    const onRelease = () => {
      if (!dragging) return;
      dragging = false;
      render();
    };

    /** Freccia su/giù verso una tabella: si entra dalla riga più vicina. */
    const enterTable = (dir) => () => {
      if (cm.somethingSelected() || cm.listSelections().length > 1) return Pass;
      const cur = cm.getCursor();
      const line = cur.line + dir;
      const target = blocks[line];
      if (!target || target.type !== 'table' || target === blocks[cur.line]) return Pass;
      // in una riga andata a capo si esce solo dall'ultima (o prima) riga visiva
      const edge = cm.cursorCoords({ line: cur.line, ch: dir > 0 ? cm.getLine(cur.line).length : 0 }, 'local');
      if (Math.abs(edge.top - cm.cursorCoords(cur, 'local').top) > 2) return Pass;
      cm.setCursor({ line, ch: Math.min(cur.ch, cm.getLine(line).length) });
      return undefined;
    };
    const keyMap = {
      Up: enterTable(-1),
      Down: enterTable(1),
      // Invio prosegue elenchi e citazioni
      Enter: 'newlineAndIndentContinueMarkdownList',
    };

    const EVENTS = {
      change: onChange, changes: onChanges, cursorActivity: onCursor,
      viewportChange: onViewport, mousedown: onMouseDown,
    };

    // ---------- accensione / spegnimento ----------

    function setEnabled(on) {
      if (on === enabled) return;
      // la riga in cima resta in cima anche se cambiano le altezze
      const top = cm.lineAtHeight(cm.getScrollInfo().top, 'local');
      enabled = on;
      cm.getWrapperElement().classList.toggle('mdl', on);
      if (on) {
        saved = {};
        Object.keys(LIVE_OPTIONS).forEach((k) => { saved[k] = cm.getOption(k); cm.setOption(k, LIVE_OPTIONS[k]); });
        Object.keys(EVENTS).forEach((ev) => cm.on(ev, EVENTS[ev]));
        window.addEventListener('mouseup', onRelease, true);
        window.addEventListener('dragend', onRelease, true);
        cm.addKeyMap(keyMap);
        stale = true;
        render();
      } else {
        detach();
        cm.operation(() => records.forEach((rec, handle) => clearRecord(handle, rec)));
        Object.keys(saved).forEach((k) => cm.setOption(k, saved[k]));
      }
      cm.refresh();
      cm.scrollTo(0, top > 0 ? cm.heightAtLine(top, 'local') : 0);
    }

    function detach() {
      dragging = false;
      Object.keys(EVENTS).forEach((ev) => cm.off(ev, EVENTS[ev]));
      window.removeEventListener('mouseup', onRelease, true);
      window.removeEventListener('dragend', onRelease, true);
      cm.removeKeyMap(keyMap);
    }

    return {
      setEnabled,
      isEnabled: () => enabled,
      destroy: () => { if (enabled) detach(); enabled = false; },
    };
  }

  if (typeof module !== 'undefined' && module.exports) module.exports = { scanBlocks, parseInline, splitRow, fenceText };
  else root.attachMarkdownLive = attachMarkdownLive;
})(typeof window !== 'undefined' ? window : this);
