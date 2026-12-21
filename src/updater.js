'use strict';

/**
 * AGGIORNAMENTI DELL'APP
 *
 * Le release si pubblicano su GitHub (repo pubblico): il workflow
 * .github/workflows/release.yml costruisce gli installer e li allega alla
 * release insieme ai file che descrivono la versione (latest.yml,
 * latest-mac.yml, latest-linux.yml; per la Lite lite.yml e lite-mac.yml).
 *
 * Il controllo usa electron-updater su tutte le piattaforme: legge
 * app-update.yml (scritto da electron-builder nelle risorse dell'app, con
 * owner/repo e, per la Lite, il canale "lite") e confronta la versione.
 *
 * L'installazione invece dipende dalla piattaforma:
 *   - Windows (NSIS) e Linux (AppImage): electron-updater scarica e installa.
 *   - macOS: l'app non è firmata con un certificato Apple, e l'aggiornamento
 *     standard (Squirrel.Mac) richiede la firma. Quindi si scarica lo .zip
 *     della release, si verifica lo sha512, lo si estrae e, quando l'app si è
 *     chiusa, uno script sostituisce il bundle .app e lo riapre.
 *
 * Stato inviato al renderer sul canale 'update:state':
 *   { status, current, available?, progress?, error? }
 *   status: disabled | idle | checking | none | available | downloading | installing | error
 */

const { app, net } = require('electron');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');

// primo controllo poco dopo l'avvio, poi a intervalli regolari
const FIRST_CHECK_DELAY = 10 * 1000;
const CHECK_INTERVAL = 4 * 60 * 60 * 1000;

let autoUpdater = null;
let emit = () => {};
let state = { status: 'idle', current: app.getVersion() };
let latestInfo = null; // UpdateInfo dell'ultima versione trovata (electron-updater)

function setState(patch) {
  state = { ...state, ...patch, current: app.getVersion() };
  emit('update:state', state);
}

/** owner/repo del repository delle release, da app-update.yml */
function repoInfo() {
  const yml = fs.readFileSync(path.join(process.resourcesPath, 'app-update.yml'), 'utf8');
  const owner = /^owner:\s*(.+)$/m.exec(yml);
  const repo = /^repo:\s*(.+)$/m.exec(yml);
  if (!owner || !repo) throw new Error('app-update.yml senza owner/repo');
  const clean = (s) => s.trim().replace(/^['"]|['"]$/g, '');
  return { owner: clean(owner[1]), repo: clean(repo[1]) };
}

function releaseUrl(tag) {
  try {
    const { owner, repo } = repoInfo();
    return `https://github.com/${owner}/${repo}/releases/tag/${encodeURIComponent(tag)}`;
  } catch (_) {
    return null;
  }
}

function errorMessage(err) {
  const msg = (err && (err.message || String(err))) || 'errore sconosciuto';
  // gli errori HTTP di electron-updater riportano intestazioni e corpo: basta la prima riga
  return msg.split('\n')[0].slice(0, 300);
}

function init(opts) {
  emit = opts.emit || emit;
  // in sviluppo (npm start) non c'è app-update.yml e non ha senso aggiornare
  if (!app.isPackaged) {
    state = { status: 'disabled', current: app.getVersion() };
    return;
  }
  ({ autoUpdater } = require('electron-updater'));
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = false;
  // con un canale impostato (Lite) electron-updater permetterebbe i downgrade
  autoUpdater.allowDowngrade = false;

  autoUpdater.on('download-progress', (p) => {
    setState({ status: 'downloading', progress: Math.round(p.percent || 0) });
  });

  setTimeout(() => check(false), FIRST_CHECK_DELAY);
  setInterval(() => check(false), CHECK_INTERVAL).unref();
}

/**
 * Controlla se c'è una versione più recente. `manual`: richiesto dall'utente
 * (pulsante nelle impostazioni); i controlli automatici falliti non mostrano
 * errori, perché succede anche solo per mancanza di rete o perché la release
 * appena pubblicata non ha ancora gli installer allegati.
 */
async function check(manual) {
  if (!autoUpdater) return state;
  // download o installazione in corso: non si ricomincia
  if (['checking', 'downloading', 'installing'].includes(state.status)) return state;
  const prev = state;
  setState({ status: 'checking', error: null });
  try {
    const res = await autoUpdater.checkForUpdates();
    const info = res && res.updateInfo;
    if (res && res.isUpdateAvailable && info) {
      latestInfo = info;
      setState({
        status: 'available',
        available: {
          version: info.version,
          releaseName: info.releaseName || null,
          url: releaseUrl(info.tag || `v${info.version}`),
        },
      });
    } else {
      latestInfo = null;
      setState({ status: 'none', available: null });
    }
  } catch (err) {
    if (manual) setState({ status: 'error', error: errorMessage(err) });
    // controllo automatico fallito: si torna a quello che c'era (es. un
    // aggiornamento già trovato resta disponibile)
    else setState(prev);
  }
  return state;
}

/** Scarica l'aggiornamento trovato e lo installa al posto della versione corrente. */
async function install() {
  if (!autoUpdater || !latestInfo) throw new Error('Nessun aggiornamento disponibile');
  if (['downloading', 'installing'].includes(state.status)) return state;
  setState({ status: 'downloading', progress: 0, error: null });
  try {
    if (process.platform === 'darwin') {
      await installMac(latestInfo);
    } else {
      await autoUpdater.downloadUpdate();
      setState({ status: 'installing' });
      // silenzioso e con riavvio automatico dell'app al termine
      setImmediate(() => autoUpdater.quitAndInstall(true, true));
    }
  } catch (err) {
    setState({ status: 'error', error: errorMessage(err) });
  }
  return state;
}

// --- macOS ------------------------------------------------------------------------

/** Cartella .app dell'app in esecuzione (…/Remote Guru.app). */
function currentBundle() {
  // process.execPath = …/Remote Guru.app/Contents/MacOS/Remote Guru
  return path.resolve(path.dirname(process.execPath), '..', '..');
}

function run(cmd, args) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, (err, _out, stderr) => {
      if (err) reject(new Error(`${cmd}: ${(stderr || err.message).trim()}`));
      else resolve();
    });
  });
}

async function download(url, dest, expectedSize) {
  const res = await net.fetch(url);
  if (!res.ok) throw new Error(`Download non riuscito (HTTP ${res.status})`);
  const total = Number(res.headers.get('content-length')) || expectedSize || 0;
  const hash = crypto.createHash('sha512');
  const out = fs.createWriteStream(dest);
  let done = 0;
  let lastPct = -1;
  try {
    const reader = res.body.getReader();
    for (;;) {
      const { done: end, value } = await reader.read();
      if (end) break;
      hash.update(value);
      if (!out.write(value)) await new Promise((r) => out.once('drain', r));
      done += value.length;
      const pct = total ? Math.floor((done / total) * 100) : 0;
      if (pct !== lastPct) {
        lastPct = pct;
        setState({ status: 'downloading', progress: pct });
      }
    }
  } finally {
    await new Promise((r) => out.end(r));
  }
  return hash.digest('base64');
}

async function installMac(info) {
  const bundle = currentBundle();
  if (!bundle.endsWith('.app')) throw new Error(`Percorso dell'app inatteso: ${bundle}`);
  // avviata dal .dmg o da una cartella in quarantena (App Translocation):
  // il bundle è in sola lettura e non si può sostituire
  if (bundle.startsWith('/Volumes/') || bundle.includes('/AppTranslocation/')) {
    throw new Error("Sposta Remote Guru nella cartella Applicazioni e riaprila, poi riprova l'aggiornamento");
  }
  try {
    fs.accessSync(path.dirname(bundle), fs.constants.W_OK);
    fs.accessSync(bundle, fs.constants.W_OK);
  } catch (_) {
    throw new Error(`Non ho i permessi per sostituire ${bundle}`);
  }

  const file = (info.files || []).find((f) => f.url.endsWith('.zip'));
  if (!file) throw new Error('La release non contiene lo .zip per macOS');
  const { owner, repo } = repoInfo();
  const tag = info.tag || `v${info.version}`;
  const url = `https://github.com/${owner}/${repo}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(file.url)}`;

  const work = fs.mkdtempSync(path.join(app.getPath('temp'), 'remote-guru-update-'));
  const zip = path.join(work, 'update.zip');
  const sha = await download(url, zip, file.size);
  if (file.sha512 && sha !== file.sha512) throw new Error('Il file scaricato non corrisponde alla release (sha512)');

  setState({ status: 'installing' });
  const extracted = path.join(work, 'app');
  fs.mkdirSync(extracted);
  // ditto conserva link simbolici e permessi dei framework dentro il bundle
  await run('/usr/bin/ditto', ['-x', '-k', zip, extracted]);
  const appName = fs.readdirSync(extracted).find((n) => n.endsWith('.app'));
  if (!appName) throw new Error("Lo .zip non contiene l'app");
  const newBundle = path.join(extracted, appName);
  await run('/usr/bin/xattr', ['-dr', 'com.apple.quarantine', newBundle]).catch(() => {});

  // lo script aspetta che l'app si chiuda, scambia i bundle (con ripristino
  // della versione precedente se lo spostamento fallisce) e riapre l'app
  const script = path.join(work, 'install.sh');
  fs.writeFileSync(script, [
    '#!/bin/sh',
    'PID="$1"; OLD="$2"; NEW="$3"; WORK="$4"',
    'while kill -0 "$PID" 2>/dev/null; do sleep 0.3; done',
    'BACKUP="$OLD.update-backup"',
    'rm -rf "$BACKUP"',
    'if mv "$OLD" "$BACKUP"; then',
    '  if mv "$NEW" "$OLD"; then rm -rf "$BACKUP"; else mv "$BACKUP" "$OLD"; fi',
    'fi',
    'open "$OLD"',
    'rm -rf "$WORK"',
    '',
  ].join('\n'), { mode: 0o755 });

  spawn('/bin/sh', [script, String(process.pid), bundle, newBundle, work], {
    detached: true,
    stdio: 'ignore',
  }).unref();
  setImmediate(() => app.quit());
}

function getState() {
  return state;
}

module.exports = { init, check, install, getState };
