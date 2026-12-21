'use strict';

const { app, BrowserWindow, ipcMain, dialog, shell, Menu } = require('electron');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const ssh = require('./ssh');
const transfers = require('./transfers');
const updater = require('./updater');
const createEdition = require('./edition');
const { parseSshConfig } = require('./ssh-config');

// Edizione dell'app (full / lite): vedi src/edition.js. Nella build lite il
// package.json pacchettizzato contiene "edition": "lite" (electron-builder.lite.js);
// in sviluppo si avvia con il flag --lite (npm run start:lite).
const EDITION = createEdition(
  process.argv.includes('--lite') ? 'lite' : require('../package.json').edition
);
const APP_TITLE = EDITION.isLite ? 'Remote Guru Lite' : 'Remote Guru';

// l'assistente Claude non è incluso nella build lite (né il suo SDK)
const claude = EDITION.has('panel.claude') ? require('./claude') : null;

// In sviluppo si usa il servers.json del repo; nell'app pacchettizzata
// app.getAppPath() punta dentro app.asar (sola lettura), quindi si salva
// nella cartella dati utente, scrivibile.
const SERVERS_FILE = app.isPackaged
  ? path.join(app.getPath('userData'), 'servers.json')
  : path.join(app.getAppPath(), 'servers.json');

let mainWindow = null;

const LITE_DISABLED_MSG = 'Funzione non disponibile nella versione Lite';

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 800,
    minHeight: 500,
    title: APP_TITLE,
    icon: path.join(__dirname, '..', 'icon.png'),
    backgroundColor: '#1e1e2e',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });

  mainWindow.loadFile(path.join(__dirname, 'index.html'));
  mainWindow.on('closed', () => (mainWindow = null));

  // macOS: lo swipe "indietro" (gesture di trackpad o emulata dal software
  // del mouse) arriva come evento di finestra, non come pulsante del mouse
  mainWindow.on('swipe', (_e, direction) => {
    if (direction === 'left' && mainWindow) mainWindow.webContents.send('nav:back');
  });
}

/**
 * Menu dell'applicazione: è quello predefinito di Electron senza le voci di
 * zoom della pagina. I loro acceleratori (Cmd/Ctrl con +, - e 0) servono allo
 * zoom del carattere del terminale, che agisce sulla singola sessione: un
 * acceleratore di menu verrebbe eseguito comunque, scavalcando il renderer.
 * Le voci di modifica (copia/incolla) restano, perché su macOS il terminale
 * dipende da quelle per Cmd+C / Cmd+V.
 */
function buildAppMenu() {
  const isMac = process.platform === 'darwin';
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(isMac ? [{ role: 'appMenu' }] : []),
    { role: 'fileMenu' },
    { role: 'editMenu' },
    {
      label: 'View',
      submenu: [
        { role: 'reload' },
        // senza acceleratore: Cmd/Ctrl+Shift+R serve alla scorciatoia "aggiorna
        // pannello" del renderer, e l'acceleratore di menu la scavalcherebbe
        {
          label: 'Force Reload',
          click: (_item, win) => { if (win) win.webContents.reloadIgnoringCache(); },
        },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    { role: 'windowMenu' },
  ]));
}

app.whenReady().then(() => {
  // coda trasferimenti: stato persistito nella cartella dati utente, così i
  // download/upload incompleti sopravvivono alla chiusura dell'app
  transfers.init({
    ssh,
    emit: send,
    storePath: path.join(app.getPath('userData'), 'transfers.json'),
    // area di transito delle copie server -> server (drag&drop fra due schede)
    tmpRoot: path.join(app.getPath('temp'), 'remote-guru'),
  });
  // assistente Claude: login, sessioni e cronologia restano nella cartella dati utente
  if (claude) {
    claude.init({
      ssh,
      emit: send,
      userDataDir: app.getPath('userData'),
      appPath: app.getAppPath(),
      version: app.getVersion(),
    });
  }
  // aggiornamenti da GitHub Releases (solo nell'app pacchettizzata)
  updater.init({ emit: send });
  buildAppMenu();
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('before-quit', () => { if (claude) claude.shutdown(); });

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

// --- Gestione servers.json --------------------------------------------------

/**
 * Garantisce a ogni server un `id` stabile e univoco (usato dal ponte SSH,
 * `jumpVia`, per riferirsi a un altro server). I servers.json delle versioni
 * precedenti non hanno gli id: vengono aggiunti qui, lasciando intatto il resto.
 * Modifica `list` sul posto; ritorna true se ha cambiato qualcosa.
 */
function ensureServerIds(list) {
  const seen = new Set();
  let changed = false;
  for (const s of list) {
    if (!s || typeof s !== 'object') continue;
    if (typeof s.id !== 'string' || !s.id || seen.has(s.id)) {
      s.id = crypto.randomUUID();
      changed = true;
    }
    seen.add(s.id);
  }
  return changed;
}

function readServers() {
  let data;
  try {
    data = JSON.parse(fs.readFileSync(SERVERS_FILE, 'utf8') || '[]');
  } catch (e) {
    return [];
  }
  if (!Array.isArray(data)) return [];
  // file di una versione precedente (senza id): li si aggiunge e si salva
  if (ensureServerIds(data)) {
    try { writeServers(data); } catch (_) { /* resta valido in memoria */ }
  }
  return data;
}

function writeServers(list) {
  fs.writeFileSync(SERVERS_FILE, JSON.stringify(list, null, 2), 'utf8');
}

ipcMain.handle('servers:list', () => readServers());

// ritorna gli id (nell'ordine dell'elenco), così il renderer recupera quelli
// eventualmente assegnati qui
ipcMain.handle('servers:save', (_e, list) => {
  if (!Array.isArray(list)) throw new Error('Elenco server non valido.');
  ensureServerIds(list);
  writeServers(list);
  return list.map((s) => (s && s.id) || null);
});

ipcMain.handle('servers:export', async () => {
  const res = await dialog.showSaveDialog(mainWindow, {
    title: 'Esporta configurazione (servers.json)',
    defaultPath: 'servers.json',
    filters: [{ name: 'JSON', extensions: ['json'] }],
  });
  if (res.canceled || !res.filePath) return null;
  fs.writeFileSync(res.filePath, JSON.stringify(readServers(), null, 2), 'utf8');
  return res.filePath;
});

ipcMain.handle('servers:import', async () => {
  const res = await dialog.showOpenDialog(mainWindow, {
    title: 'Importa configurazione (servers.json)',
    properties: ['openFile'],
    filters: [{ name: 'JSON', extensions: ['json'] }],
  });
  if (res.canceled || !res.filePaths.length) return null;
  const data = JSON.parse(fs.readFileSync(res.filePaths[0], 'utf8'));
  if (!Array.isArray(data)) throw new Error('Il file non contiene un elenco di server valido.');
  // file esportati da versioni precedenti (o dall'app mobile): senza id
  ensureServerIds(data);
  return data;
});

/**
 * Legge un file di configurazione OpenSSH e restituisce gli host trovati come
 * candidati da importare (vedi src/ssh-config.js). Senza `pick` si legge
 * ~/.ssh/config; con `pick`, o se quello non esiste, si chiede il file.
 * Ritorna null se l'utente annulla.
 */
ipcMain.handle('servers:sshConfigScan', async (_e, opts = {}) => {
  let file = path.join(os.homedir(), '.ssh', 'config');
  if (opts.pick || !fs.existsSync(file)) {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: 'Importa da configurazione SSH',
      defaultPath: fs.existsSync(path.dirname(file)) ? path.dirname(file) : os.homedir(),
      properties: ['openFile', 'showHiddenFiles'],
    });
    if (res.canceled || !res.filePaths.length) return null;
    file = res.filePaths[0];
  }
  return parseSshConfig(file);
});

ipcMain.handle('dialog:pickPem', async () => {
  const res = await dialog.showOpenDialog(mainWindow, {
    title: 'Seleziona file PEM',
    properties: ['openFile'],
    filters: [{ name: 'Chiavi PEM', extensions: ['pem', 'key', 'ppk', '*'] }],
  });
  return res.canceled ? null : res.filePaths[0];
});

// --- SSH --------------------------------------------------------------------

// massimo numero di ponti in catena (A -> B -> ... -> server)
const MAX_JUMP_HOPS = 5;

/**
 * Ponte SSH (jump host): se il server ha `jumpVia` (id di un altro server
 * salvato), ritorna una copia del server con `jumpChain`, l'elenco dei ponti
 * da attraversare in ordine (il primo è quello raggiungibile direttamente).
 * I ponti si leggono da servers.json, con le loro credenziali; un ponte può
 * avere a sua volta un ponte. Server senza `jumpVia`: invariato.
 */
function withJumpChain(server) {
  const { jumpChain: _ignored, ...target } = server || {};
  if (!target.jumpVia) return target;
  if (!EDITION.has('ssh.jump')) throw new Error(LITE_DISABLED_MSG);

  const list = readServers();
  const chain = [];
  const seen = new Set(target.id ? [target.id] : []);
  let ref = target.jumpVia;
  while (ref) {
    const hop = list.find((s) => s && s.id === ref);
    if (!hop) throw new Error('Ponte SSH non trovato: è stato eliminato? Controlla la configurazione del server.');
    if (seen.has(hop.id)) throw new Error('Ponte SSH non valido: la catena di ponti forma un ciclo.');
    if (chain.length >= MAX_JUMP_HOPS) throw new Error(`Ponte SSH non valido: più di ${MAX_JUMP_HOPS} ponti in catena.`);
    seen.add(hop.id);
    const { jumpVia, jumpChain, ...plain } = hop;
    chain.unshift(plain);
    ref = jumpVia;
  }
  return { ...target, jumpChain: chain };
}

ipcMain.handle('ssh:connect', async (_e, rawServer) => {
  const server = withJumpChain(rawServer);
  const onData = (id, data) => send('ssh:data', { id, data });
  const onCwd = (id, cwd) => send('ssh:cwd', { id, cwd });
  const onSty = (id, sty) => send('ssh:sty', { id, sty });
  const onClose = (id, info) => {
    // i trasferimenti in corso su questa sessione vanno in pausa, non persi
    transfers.onSessionClosed(id);
    send('ssh:closed', { id, clean: !!(info && info.clean), reason: (info && info.reason) || null });
  };
  const { id, cwd } = await ssh.connect(server, onData, onCwd, onSty, onClose);
  return { id, cwd };
});

/**
 * Riapre una sessione caduta mantenendone l'id (vedi `ssh.reconnect`) e rimette
 * in coda i trasferimenti che la caduta aveva messo in pausa.
 */
ipcMain.handle('ssh:reconnect', async (_e, id) => {
  const res = await ssh.reconnect(id);
  transfers.onSessionReconnected(id);
  return res;
});

ipcMain.on('ssh:write', (_e, { id, data }) => {
  try { ssh.write(id, data); } catch (_) {}
});

ipcMain.on('ssh:resize', (_e, { id, cols, rows }) => {
  ssh.resize(id, cols, rows);
});

ipcMain.handle('ssh:disconnect', (_e, id) => {
  transfers.onSessionClosed(id);
  ssh.disconnect(id);
  return true;
});

ipcMain.handle('ssh:listDir', (_e, { id, dir }) => ssh.listDir(id, dir));

ipcMain.handle('ssh:realpath', (_e, { id, path: p }) => ssh.realpath(id, p));

ipcMain.handle('ssh:delete', (_e, { id, path: p, isDir }) => ssh.deleteEntry(id, p, isDir));

ipcMain.handle('ssh:copy', (_e, { id, src, destDir, isDir }) =>
  ssh.copyRemote(id, src, destDir, isDir)
);

ipcMain.handle('ssh:copyInto', (_e, { id, src, destDir, isDir }) =>
  ssh.copyInto(id, src, destDir, isDir)
);

ipcMain.handle('ssh:makeExecutable', (_e, { id, path: p }) => ssh.makeExecutable(id, p));

ipcMain.handle('ssh:createFile', (_e, { id, path: p }) => ssh.createFile(id, p));

ipcMain.handle('ssh:readFile', (_e, { id, path: p }) => ssh.readFile(id, p));
ipcMain.handle('ssh:writeFile', (_e, { id, path: p, content }) =>
  ssh.writeFile(id, p, content));

ipcMain.handle('ssh:mkdir', (_e, { id, path: p }) => ssh.makeDir(id, p));

ipcMain.handle('ssh:rename', (_e, { id, from, to }) => ssh.renameEntry(id, from, to));

ipcMain.handle('ssh:moveInto', (_e, { id, src, destDir }) => ssh.moveInto(id, src, destDir));

ipcMain.handle('ssh:deleteMany', (_e, { id, paths }) => ssh.deleteMany(id, paths));

ipcMain.handle('ssh:dirSize', (_e, { id, path: p }) => ssh.dirSize(id, p));

ipcMain.handle('ssh:pathInfo', (_e, { id, path: p }) => ssh.pathInfo(id, p));

ipcMain.handle('ssh:compress', (_e, { id, cwd, names, archive, format }) =>
  ssh.compress(id, cwd, names, archive, format));

ipcMain.handle('ssh:extract', (_e, { id, path: p, destDir }) => ssh.extract(id, p, destDir));

// --- Trasferimenti file (upload + download) ---------------------------------

/** Chiede dove salvare e accoda il download; ritorna la voce creata (o null). */
ipcMain.handle('transfer:download', async (_e, { id, remotePath, filename, isDir, size }) => {
  let localPath;
  if (isDir) {
    // per le cartelle si sceglie una directory locale di destinazione
    const res = await dialog.showOpenDialog(mainWindow, {
      title: 'Scarica cartella in…',
      properties: ['openDirectory', 'createDirectory'],
    });
    if (res.canceled || !res.filePaths.length) return null;
    localPath = path.join(res.filePaths[0], filename);
  } else {
    const res = await dialog.showSaveDialog(mainWindow, {
      title: 'Scarica file',
      defaultPath: filename,
    });
    if (res.canceled || !res.filePath) return null;
    localPath = res.filePath;
  }
  return transfers.addDownload({ sessionId: id, remotePath, name: filename, isDir, localPath, size });
});

/** Chiede quali file/cartelle caricare e li accoda; ritorna le voci create. */
ipcMain.handle('transfer:upload', async (_e, { id, destDir }) => {
  const res = await dialog.showOpenDialog(mainWindow, {
    title: 'Carica sul server',
    properties: ['openFile', 'openDirectory', 'multiSelections'],
  });
  if (res.canceled || !res.filePaths.length) return null;
  return res.filePaths.map((p) => transfers.addUpload({ sessionId: id, localPath: p, destDir }));
});

/**
 * Accoda l'upload di percorsi locali già noti (file trascinati dal Finder /
 * Esplora file dentro il file browser): nessun dialog, la destinazione è la
 * cartella su cui è avvenuto il drop.
 */
ipcMain.handle('transfer:uploadPaths', (_e, { id, destDir, paths }) => {
  const list = (paths || []).filter((p) => typeof p === 'string' && p);
  const items = [];
  const errors = [];
  list.forEach((p) => {
    try {
      items.push(transfers.addUpload({ sessionId: id, localPath: p, destDir }));
    } catch (e) {
      errors.push(e.message);
    }
  });
  if (!items.length && errors.length) throw new Error(errors[0]);
  return items;
});

/** Chiede una sola cartella di destinazione e accoda il download di più voci. */
ipcMain.handle('transfer:downloadMany', async (_e, { id, items }) => {
  const list = (items || []).filter((it) => it && it.path && it.name);
  if (!list.length) return null;
  const res = await dialog.showOpenDialog(mainWindow, {
    title: 'Scarica in…',
    properties: ['openDirectory', 'createDirectory'],
  });
  if (res.canceled || !res.filePaths.length) return null;
  const dir = res.filePaths[0];
  return list.map((it) =>
    transfers.addDownload({
      sessionId: id,
      remotePath: it.path,
      name: it.name,
      isDir: !!it.isDir,
      localPath: path.join(dir, it.name),
      size: it.size,
    })
  );
});

/**
 * Copia un file/cartella da un server a un altro: accoda il download nella
 * cartella temporanea locale; l'upload sul secondo server parte da solo appena
 * il download è completo.
 */
ipcMain.handle('transfer:relay', (_e, { srcId, srcPath, name, isDir, size, dstId, destDir }) =>
  transfers.addRelay({
    srcSessionId: srcId, srcPath, name, isDir, size, dstSessionId: dstId, destDir,
  })
);

ipcMain.handle('transfer:list', () => transfers.list());
ipcMain.handle('transfer:pause', (_e, id) => { transfers.pause(id); return true; });
ipcMain.handle('transfer:resume', (_e, id) => transfers.resume(id));
ipcMain.handle('transfer:remove', (_e, id) => { transfers.remove(id); return true; });
ipcMain.handle('transfer:clearDone', () => { transfers.clearDone(); return true; });

// --- Monitor di sistema -----------------------------------------------------

ipcMain.handle('sys:stats', (_e, id) => ssh.sysStats(id));

// --- Docker -----------------------------------------------------------------

ipcMain.handle('docker:ps', (_e, id) => ssh.dockerPs(id));

ipcMain.handle('docker:action', (_e, { id, action, container }) => {
  if (!EDITION.has('docker.' + action)) throw new Error(LITE_DISABLED_MSG);
  return ssh.dockerAction(id, action, container);
});

ipcMain.handle('docker:manualPull', (_e, { id, opId, image, targetImage }) =>
  ssh.manualPull(id, image, targetImage, (p) => send('docker:pullProgress', { opId, ...p }))
);

ipcMain.handle('docker:composeImages', (_e, id) => ssh.composeImages(id));

ipcMain.handle('docker:listImages', (_e, id) => ssh.listImages(id));

ipcMain.handle('docker:imageAction', (_e, { id, action, image }) =>
  ssh.imageAction(id, action, image)
);

// --- PostgreSQL -------------------------------------------------------------

ipcMain.handle('pg:list', (_e, id) => ssh.pgListAll(id));

ipcMain.handle('pg:activity', (_e, { id, group, dbName }) =>
  ssh.pgActivity(id, group, dbName));

ipcMain.handle('pg:signal', (_e, { id, group, pid, mode }) =>
  ssh.pgSignal(id, group, pid, mode));

// Sceglie il percorso locale dove salvare il dump.
ipcMain.handle('pg:dumpPick', async (_e, { name }) => {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp =
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}` +
    `-${pad(now.getHours())}${pad(now.getMinutes())}`;
  const res = await dialog.showSaveDialog(mainWindow, {
    title: 'Salva dump database',
    defaultPath: `${name || 'database'}_${stamp}.dump`,
    filters: [{ name: 'PostgreSQL dump', extensions: ['dump'] }],
  });
  return res.canceled || !res.filePath ? null : res.filePath;
});

ipcMain.handle('pg:dumpRun', (_e, { id, opId, group, dbName, localPath }) =>
  ssh.pgDump(id, group, dbName, localPath, (p) => send('pg:dumpProgress', { opId, ...p }))
);

// Sceglie il file dump locale da ripristinare.
ipcMain.handle('pg:restorePick', async () => {
  const res = await dialog.showOpenDialog(mainWindow, {
    title: 'Seleziona il file dump da ripristinare',
    properties: ['openFile'],
    filters: [{ name: 'PostgreSQL dump', extensions: ['dump', 'backup', 'sql'] }, { name: 'Tutti i file', extensions: ['*'] }],
  });
  return res.canceled || !res.filePaths.length ? null : res.filePaths[0];
});

ipcMain.handle('pg:restoreRun', (_e, { id, group, dbName, localPath }) =>
  ssh.pgRestore(id, group, dbName, localPath)
);

// --- Screen -----------------------------------------------------------------

ipcMain.handle('screen:list', (_e, id) => ssh.screenList(id));

ipcMain.handle('screen:create', (_e, { id, name }) => ssh.screenCreate(id, name));

ipcMain.handle('screen:kill', (_e, { id, target }) => ssh.screenKill(id, target));

ipcMain.handle('screen:detach', (_e, { id, target }) => ssh.screenDetach(id, target));

ipcMain.handle('screen:clearStatus', (_e, { id, target }) => ssh.screenClearStatus(id, target));

// --- Crontab ------------------------------------------------------------------

ipcMain.handle('cron:read', (_e, id) => ssh.cronRead(id));

ipcMain.handle('cron:write', (_e, { id, content }) => ssh.cronWrite(id, content));

// --- Claude -------------------------------------------------------------------

ipcMain.handle('claude:authStatus', () => claude.authStatus());
ipcMain.handle('claude:login', () => claude.login());
ipcMain.handle('claude:loginCode', (_e, code) => claude.loginCode(code));
ipcMain.handle('claude:cancelLogin', () => claude.cancelLogin());
ipcMain.handle('claude:logout', () => claude.logout());
ipcMain.handle('claude:send', (_e, req) => claude.send(req));
ipcMain.handle('claude:stop', (_e, chatId) => claude.stop(chatId));
ipcMain.handle('claude:confirm', (_e, { confirmId, decision }) => claude.answerConfirm(confirmId, decision));
ipcMain.handle('claude:listChats', (_e, serverKey) => claude.listChats(serverKey));
ipcMain.handle('claude:getChat', (_e, { serverKey, chatId }) => claude.getChat(serverKey, chatId));
ipcMain.handle('claude:saveChat', (_e, { serverKey, chat }) => claude.saveChat(serverKey, chat));
ipcMain.handle('claude:deleteChat', (_e, { serverKey, chatId }) => claude.deleteChat(serverKey, chatId));

ipcMain.handle('shell:openExternal', (_e, url) => shell.openExternal(url));

// --- Aggiornamenti ------------------------------------------------------------

ipcMain.handle('update:state', () => updater.getState());
ipcMain.handle('update:check', () => updater.check(true));
ipcMain.handle('update:install', () => updater.install());

// --- Edizione ---------------------------------------------------------------

// letto in modo sincrono dal preload, prima che parta il renderer
ipcMain.on('app:edition', (e) => { e.returnValue = EDITION.edition; });

// Funzioni disattivate nell'edizione corrente (src/edition.js): oltre a essere
// nascoste nell'interfaccia, i loro canali IPC vengono rifiutati anche qui.
for (const channel of EDITION.blockedIpc()) {
  ipcMain.removeHandler(channel);
  ipcMain.handle(channel, () => { throw new Error(LITE_DISABLED_MSG); });
}

function send(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}
