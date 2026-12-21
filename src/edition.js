'use strict';

/**
 * EDIZIONI DELL'APP (full / lite)
 *
 * Unico punto in cui si decide cosa è disponibile nella versione LITE.
 * Il codice resta uno solo: renderer e main chiedono `has('chiave')` e
 * nascondono (renderer) o rifiutano (main, IPC) ciò che è disattivato.
 *
 * Come si sceglie l'edizione:
 *   - build:    npm run dist:mac-lite / dist:win-lite  (scrive "edition": "lite"
 *               nel package.json pacchettizzato, vedi electron-builder.lite.js)
 *   - sviluppo: npm run start:lite                     (flag --lite)
 *
 * Per togliere/rimettere una funzione nella lite basta cambiare `lite: false/true`.
 * `ipc` elenca i canali che il main rifiuta quando la funzione è disattivata
 * (a meno che lo stesso canale serva anche a una funzione attiva).
 *
 * Il file è caricato sia dal main (require) sia dal renderer (<script>).
 */
(function (root) {
  const FEATURES = {
    // ---- Connessione ----------------------------------------------------------
    // ponte SSH (jump host): il canale è ssh:connect, che serve sempre; se la
    // funzione è disattivata il main rifiuta solo le connessioni con un ponte
    'ssh.jump':      { lite: true, ipc: [] },

    // ---- Pannelli -----------------------------------------------------------
    'panel.images':  { lite: false, ipc: ['docker:listImages', 'docker:composeImages', 'docker:imageAction'] },
    'panel.screens': { lite: false, ipc: ['screen:list', 'screen:create', 'screen:kill', 'screen:detach'] },
    'panel.claude':  { lite: false, ipc: [
      'claude:authStatus', 'claude:login', 'claude:loginCode', 'claude:cancelLogin', 'claude:logout',
      'claude:send', 'claude:stop', 'claude:confirm', 'claude:listChats', 'claude:getChat',
      'claude:saveChat', 'claude:deleteChat',
    ] },

    // ---- File browser -------------------------------------------------------
    'files.create':   { lite: false, ipc: ['ssh:createFile', 'ssh:mkdir'] },      // nuovo file / cartella
    'files.import':   { lite: false, ipc: ['transfer:upload', 'transfer:uploadPaths'] }, // importa + drop dal sistema
    'files.rename':   { lite: false, ipc: ['ssh:rename'] },
    'files.copy':     { lite: false, ipc: [] },                                   // copia (solo appunti locali)
    'files.cut':      { lite: false, ipc: [] },                                   // taglia (solo appunti locali)
    'files.paste':    { lite: false, ipc: ['ssh:copy', 'ssh:copyInto', 'ssh:moveInto'] }, // incolla
    'files.delete':   { lite: false, ipc: ['ssh:delete', 'ssh:deleteMany'] },
    'files.compress': { lite: false, ipc: ['ssh:compress'] },                     // tar.gz / zip
    'files.extract':  { lite: false, ipc: ['ssh:extract'] },                      // estrai qui
    'files.chmod':    { lite: false, ipc: ['ssh:makeExecutable'] },               // rendi eseguibile
    'files.edit':     { lite: false, ipc: ['ssh:writeFile'] },                    // editor integrato + sudo nano
    'files.dragdrop': { lite: false, ipc: ['ssh:copyInto', 'transfer:relay'] },   // trascina voci fra cartelle/schede

    // ---- Docker (azioni sui container) ---------------------------------------
    // logs e browser restano; le altre azioni sono rifiutate anche dal main
    'docker.up':      { lite: false, ipc: [] },
    'docker.shell':   { lite: false, ipc: [] },
    'docker.stop':    { lite: false, ipc: [] },
    'docker.restart': { lite: false, ipc: [] },
    'docker.down':    { lite: false, ipc: [] },
    'docker.pull':    { lite: false, ipc: ['docker:manualPull'] },

    // ---- Database: solo elenco, nessun pulsante ------------------------------
    'databases.actions': { lite: false, ipc: [
      'pg:activity', 'pg:signal', 'pg:dumpPick', 'pg:dumpRun', 'pg:restorePick', 'pg:restoreRun',
    ] },

    // ---- Crontab: solo elenco, nessun pulsante -------------------------------
    'cron.edit': { lite: false, ipc: ['cron:write'] },

    // ---- Terminale -------------------------------------------------------------
    // disattivato = si eseguono solo i comandi di TERMINAL_COMMANDS (vedi term-guard.js)
    'terminal.free': { lite: false, ipc: [] },
  };

  /**
   * Comandi digitabili nel terminale quando 'terminal.free' è disattivato.
   * Solo consultazione: navigazione, lettura di file, informazioni di sistema,
   * docker in sola lettura. Niente editor, pager (less/man: permettono `!cmd`),
   * sudo, né programmi interattivi.
   *
   * Regole per comando:
   *   {}                     argomenti liberi
   *   { args: false }        nessun argomento
   *   { deny: [regex] }      vietati gli argomenti che corrispondono
   *   { sub: { nome: regola } }  il primo argomento deve essere un sottocomando ammesso
   *
   * In ogni caso sono vietati (fuori dagli apici singoli) ; & | ` $ ( ) < > \ ! { }
   * cioè concatenazioni, pipe, redirezioni, sostituzioni ed espansioni della history.
   */
  const TERMINAL_COMMANDS = {
    // navigazione e file
    cd: {}, ls: {}, ll: {}, la: {}, l: {}, pwd: { args: false }, clear: { args: false },
    tree: { deny: [/^-[^-]*o/, /^--output/] }, // -o scrive l'elenco su file
    find: { deny: [/^-(delete|exec|execdir|ok|okdir|fprint|fprint0|fprintf|fls)$/] },
    cat: {}, head: {}, tail: {}, wc: {}, stat: {}, grep: {}, du: {}, df: {}, which: {}, echo: {},
    // sistema
    whoami: {}, id: {}, uname: {}, uptime: {}, free: {}, nproc: {}, lscpu: {}, lsblk: {},
    ps: {}, w: {}, who: {}, printenv: {},
    hostname: { args: false }, date: { args: false }, history: { args: false },
    exit: { args: false }, logout: { args: false },
    // docker in sola lettura
    docker: { sub: {
      ps: {}, images: {}, logs: {}, inspect: {}, stats: {}, top: {}, port: {}, version: {}, info: {},
      compose: { sub: { ps: {}, ls: {}, logs: {}, images: {}, top: {}, version: {} } },
    } },
  };

  function createEdition(name) {
    const edition = name === 'lite' ? 'lite' : 'full';
    const isLite = edition === 'lite';
    const has = (key) => {
      const f = FEATURES[key];
      if (!f) return true; // funzione non elencata: sempre disponibile
      return isLite ? f.lite : true;
    };
    const channelsOf = (keys) => new Set(keys.reduce((acc, k) => acc.concat(FEATURES[k].ipc || []), []));
    const blockedIpc = () => {
      const keys = Object.keys(FEATURES);
      const needed = channelsOf(keys.filter(has));
      return [...channelsOf(keys.filter((k) => !has(k)))].filter((ch) => !needed.has(ch));
    };
    // null = terminale libero
    const terminalCommands = has('terminal.free') ? null : TERMINAL_COMMANDS;
    return { edition, isLite, has, blockedIpc, terminalCommands };
  }

  if (typeof module !== 'undefined' && module.exports) module.exports = createEdition;
  else root.createEdition = createEdition;
})(typeof window !== 'undefined' ? window : this);
