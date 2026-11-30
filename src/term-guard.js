'use strict';

/**
 * CONTROLLO DEI COMANDI DIGITATI NEL TERMINALE (edizione lite)
 *
 * `checkTerminalCommand(line, commands)` decide se una riga digitata al prompt
 * può essere inviata alla shell. `commands` è l'elenco TERMINAL_COMMANDS di
 * src/edition.js. Ritorna:
 *   { ok: true }
 *   { ok: false, reason: 'syntax' }            caratteri speciali / apici non chiusi
 *   { ok: false, reason: 'command', cmd }      comando non in elenco
 *   { ok: false, reason: 'args', cmd }         argomento o sottocomando non ammesso
 *
 * La riga viene spezzata come farebbe la shell per le parole semplici: gli apici
 * singoli rendono tutto letterale, quelli doppi pure ma senza $ ` \ ! (che la
 * shell lì dentro interpreterebbe). Fuori dagli apici sono vietati i caratteri
 * che concatenano, reindirizzano, sostituiscono o espandono.
 *
 * Il file è caricato dal renderer (<script>) e, per i test, da Node (require).
 */
(function (root) {
  const UNQUOTED_FORBIDDEN = new Set([';', '&', '|', '`', '$', '(', ')', '<', '>', '\\', '!', '{', '}']);
  const DQUOTED_FORBIDDEN = new Set(['$', '`', '\\', '!']);
  const GLOB = new Set(['*', '?', '[']);

  /** Spezza la riga in parole. null se contiene sintassi non ammessa. */
  function tokenize(line) {
    const tokens = [];
    let cur = null; // { text, glob }
    let quote = null; // "'" | '"' | null
    for (const ch of line) {
      if (quote === "'") {
        if (ch === "'") quote = null; else cur.text += ch;
        continue;
      }
      if (quote === '"') {
        if (ch === '"') quote = null;
        else if (DQUOTED_FORBIDDEN.has(ch)) return null;
        else cur.text += ch;
        continue;
      }
      if (ch === ' ' || ch === '\t') {
        if (cur) { tokens.push(cur); cur = null; }
        continue;
      }
      if (ch.charCodeAt(0) < 32 || ch === '\x7f') return null;
      if (UNQUOTED_FORBIDDEN.has(ch)) return null;
      if (!cur) cur = { text: '', glob: false };
      if (ch === "'" || ch === '"') { quote = ch; continue; }
      if (GLOB.has(ch)) cur.glob = true;
      cur.text += ch;
    }
    if (quote) return null; // apice non chiuso: la shell aspetterebbe altre righe
    if (cur) tokens.push(cur);
    return tokens;
  }

  /** Verifica gli argomenti `args` (parole) secondo la regola `rule`. */
  function argsAllowed(rule, args) {
    if (rule.args === false) return args.length === 0;
    if (rule.sub) {
      if (!args.length) return true; // es. `docker` da solo stampa l'aiuto
      const [first, ...rest] = args;
      if (first.glob) return false;
      const subRule = Object.prototype.hasOwnProperty.call(rule.sub, first.text) ? rule.sub[first.text] : null;
      return !!subRule && argsAllowed(subRule, rest);
    }
    if (rule.deny) {
      // con una lista di argomenti vietati i glob non sono ammessi: un file
      // chiamato "-delete" verrebbe espanso come opzione
      return args.every((a) => !a.glob && !rule.deny.some((re) => re.test(a.text)));
    }
    return true;
  }

  function checkTerminalCommand(line, commands) {
    const tokens = tokenize(line);
    if (!tokens) return { ok: false, reason: 'syntax' };
    if (!tokens.length) return { ok: true }; // riga vuota: solo un nuovo prompt
    const [cmd, ...args] = tokens;
    const rule = !cmd.glob && Object.prototype.hasOwnProperty.call(commands, cmd.text)
      ? commands[cmd.text] : null;
    if (!rule) return { ok: false, reason: 'command', cmd: cmd.text };
    if (!argsAllowed(rule, args)) return { ok: false, reason: 'args', cmd: cmd.text };
    return { ok: true };
  }

  if (typeof module !== 'undefined' && module.exports) module.exports = { checkTerminalCommand };
  else root.checkTerminalCommand = checkTerminalCommand;
})(typeof window !== 'undefined' ? window : this);
