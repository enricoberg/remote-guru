'use strict';

const { Terminal } = window;
const FitAddon = window.FitAddon.FitAddon;
const SearchAddon = window.SearchAddon.SearchAddon;

// Edizione dell'app (full / lite): cosa è disponibile è deciso in src/edition.js
const EDITION = window.createEdition(window.api.edition);
/** True se la funzione `key` (vedi src/edition.js) è disponibile in questa edizione. */
const feature = (key) => EDITION.has(key);

// ----------------------------------------------------------------------------
// Stato globale
// ----------------------------------------------------------------------------
let servers = [];
let selectedIndex = -1; // server selezionato nella config
let serverQuery = ''; // filtro lista server (pagina iniziale)
const UNGROUPED = '__ungrouped__'; // chiave sezione "Senza gruppo"
const serverLabel = (s) => s.nickname || s.name || s.host || '';

/** @type {Map<string, Tab>} sessione SSH id -> tab */
const tabs = new Map();
let activeTabId = null;
// split view: elenco ordinato (sinistra→destra) delle schede affiancate.
// Vuoto o con un solo elemento = vista singola (solo activeTab).
let splitIds = [];
let splitWeights = new Map(); // id -> peso flex (somma qualsiasi, conta il rapporto)

// posizione del pannello inferiore (file browser, docker, editor…): 'bottom'
// oppure 'right'. L'aggancio a destra vale solo a schermo intero (non in split).
const LL_DOCK_KEY = 'llDock';
const LL_DOCK_WIDTH_KEY = 'llDockWidth';
let llDock = 'bottom';
let llDockWidth = 0; // px; 0 = predefinito (40% della larghezza)
try {
  llDock = localStorage.getItem(LL_DOCK_KEY) === 'right' ? 'right' : 'bottom';
  llDockWidth = parseInt(localStorage.getItem(LL_DOCK_WIDTH_KEY), 10) || 0;
} catch (_) {}

// appunti del file browser: copia o taglia di una o più voci della stessa sessione
let remoteClipboard = null; // { sessionId, mode: 'copy'|'cut', items: [{ path, name, isDir, parentDir }] }

const $ = (sel) => document.querySelector(sel);
const el = (tag, cls) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  return e;
};

// ============================================================================
// CONFIG VIEW
// ============================================================================

async function loadServers() {
  // il main aggiunge gli id mancanti (servers.json delle versioni precedenti)
  servers = await window.api.listServers();
  renderServerList();
}

/**
 * Salva l'elenco su servers.json. Il main assegna un id ai server che ne sono
 * privi e li restituisce: si riportano qui, così l'elenco in memoria resta
 * allineato al file (gli id servono ai riferimenti del ponte SSH).
 */
async function persistServers() {
  const ids = await window.api.saveServers(servers);
  if (Array.isArray(ids)) {
    ids.forEach((id, i) => { if (id && servers[i] && !servers[i].id) servers[i].id = id; });
  }
}

/** Id univoco per un nuovo server (riferito da `jumpVia` di altri server). */
function newServerId() {
  if (window.crypto && typeof window.crypto.randomUUID === 'function') return window.crypto.randomUUID();
  return 'srv-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
}

/** Server salvato con l'id indicato (o undefined). */
const serverById = (id) => (id ? servers.find((s) => s.id === id) : undefined);

/**
 * Ponti selezionabili per il server `selfId`: tutti gli altri server, esclusi
 * quelli che passano già (direttamente o in catena) da `selfId`, che
 * formerebbero un ciclo.
 */
function jumpCandidates(selfId) {
  const leadsTo = (s) => {
    const seen = new Set();
    for (let cur = s; cur && cur.jumpVia && !seen.has(cur.id); cur = serverById(cur.jumpVia)) {
      seen.add(cur.id);
      if (cur.jumpVia === selfId) return true;
    }
    return false;
  };
  return servers.filter((s) => s.id && s.id !== selfId && !(selfId && leadsTo(s)));
}

/** Riempie la tendina del ponte SSH nel form, selezionando `current`. */
function fillJumpSelect(selfId, current) {
  const select = $('#server-form').jumpVia;
  select.innerHTML = '';
  const none = el('option');
  none.value = '';
  none.textContent = i18n.t('form_jump_none');
  select.appendChild(none);
  const byLabel = (a, b) => serverLabel(a).localeCompare(serverLabel(b), undefined, { sensitivity: 'base' });
  jumpCandidates(selfId).sort(byLabel).forEach((s) => {
    const opt = el('option');
    opt.value = s.id;
    opt.textContent = `${serverLabel(s)} (${s.username}@${s.host}:${s.port || 22})`;
    select.appendChild(opt);
  });
  // riferimento a un server che non c'è più: lo si mostra, invece di perderlo in silenzio
  if (current && !serverById(current)) {
    const missing = el('option');
    missing.value = current;
    missing.textContent = i18n.t('form_jump_missing');
    select.appendChild(missing);
  }
  select.value = current || '';
}

/** Esporta l'elenco server su un file JSON scelto dall'utente. */
async function exportServers() {
  try {
    const dest = await window.api.exportServers();
    if (dest) toast(i18n.t('export_done', { path: dest }));
  } catch (e) {
    toast(i18n.t('export_error', { error: e.message || e }), true);
  }
}

/** Importa un file servers.json, sostituendo la configurazione attuale. */
async function importServers() {
  try {
    const imported = await window.api.importServers();
    if (!imported) return; // annullato
    if (!confirm(i18n.t('import_confirm', { count: imported.length }))) return;
    servers = imported;
    await persistServers();
    selectedIndex = -1;
    renderServerList();
    $('#server-form').classList.add('hidden');
    $('#form-empty').classList.remove('hidden');
    toast(i18n.t('import_done', { count: imported.length }));
  } catch (e) {
    toast(i18n.t('import_error', { error: e.message || e }), true);
  }
}

/**
 * Importa server da un file di configurazione OpenSSH (~/.ssh/config).
 * Il main legge il file (src/ssh-config.js) e restituisce i candidati; qui si
 * mostrano in una finestra, si scelgono e si AGGIUNGONO all'elenco attuale
 * (non lo sostituiscono). Un host uguale a un server già salvato (stesso
 * host, porta e utente) non si duplica: chi ci passa attraverso usa quello.
 * I ponti (ProxyJump) richiesti dagli host scelti si aggiungono da soli.
 */
async function importSshConfig(pick = false) {
  let scan;
  try {
    scan = await window.api.scanSshConfig({ pick });
  } catch (e) {
    toast(i18n.t('sshimp_error', { error: e.message || e }), true);
    return;
  }
  if (!scan) return; // annullato

  const byKey = new Map(scan.entries.map((c) => [c.key, c]));
  const sameServer = (s, c) =>
    (s.host || '').toLowerCase() === c.host.toLowerCase()
    && (Number(s.port) || 22) === c.port
    && (s.username || '') === c.username;
  const existingOf = (c) => servers.find((s) => sameServer(s, c)) || null;
  const labelOf = (key) => {
    const c = byKey.get(key);
    if (!c) return '?';
    return c.synthetic ? `${c.username}@${c.host}${c.port !== 22 ? ':' + c.port : ''}` : c.alias;
  };

  // --- finestra ---
  const back = el('div', 'rg-modal-back');
  const box = el('div', 'rg-modal sshimp');
  const head = el('div', 'rg-modal-head');
  const title = el('span');
  title.innerHTML = `<i class="fa-solid fa-terminal"></i> ${escapeHtml(i18n.t('sshimp_title'))}`;
  const closeBtn = el('button');
  closeBtn.innerHTML = '<i class="fa-solid fa-xmark"></i>';
  head.append(title, closeBtn);
  const body = el('div', 'rg-modal-body');
  box.append(head, body);
  back.appendChild(box);

  const onKey = (e) => {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    e.stopPropagation();
    dismiss();
  };
  const dismiss = () => {
    back.remove();
    document.removeEventListener('keydown', onKey, true);
  };
  document.addEventListener('keydown', onKey, true);
  closeBtn.addEventListener('click', dismiss);
  back.addEventListener('click', (e) => { if (e.target === back) dismiss(); });

  // file letto + scelta di un altro file
  const fileRow = el('div', 'sshimp-file');
  const fileName = el('span');
  fileName.textContent = scan.file;
  fileName.title = scan.files.join('\n');
  const otherBtn = el('button', 'btn btn-sm');
  otherBtn.innerHTML = `<i class="fa-solid fa-folder-open"></i> ${escapeHtml(i18n.t('sshimp_other_file'))}`;
  otherBtn.addEventListener('click', () => { dismiss(); importSshConfig(true); });
  fileRow.append(fileName, otherBtn);
  body.appendChild(fileRow);

  // avvisi sul file (Match ignorati, Include illeggibili)
  const matchCount = scan.warnings.filter((w) => w.code === 'match_ignored').length;
  const warnTexts = [];
  if (matchCount) warnTexts.push(i18n.t('sshimp_warn_match', { count: matchCount }));
  scan.warnings.filter((w) => w.code === 'include_unreadable')
    .forEach((w) => warnTexts.push(i18n.t('sshimp_warn_include', { file: w.file })));
  warnTexts.forEach((t) => {
    const w = el('div', 'sshimp-warn');
    w.innerHTML = '<i class="fa-solid fa-triangle-exclamation"></i> ';
    w.appendChild(document.createTextNode(t));
    body.appendChild(w);
  });

  const listed = scan.entries.filter((c) => !c.synthetic);
  if (!listed.length) {
    const empty = el('div', 'sshimp-empty');
    empty.textContent = i18n.t('sshimp_empty');
    body.appendChild(empty);
    document.body.appendChild(back);
    return;
  }

  // gruppo + seleziona tutti/nessuno
  const tools = el('div', 'sshimp-tools');
  const groupLabel = el('label');
  groupLabel.textContent = i18n.t('sshimp_group');
  const groupInput = el('input');
  groupInput.type = 'text';
  groupInput.value = i18n.t('sshimp_group_default');
  groupLabel.appendChild(groupInput);
  const allBtn = el('button', 'btn btn-sm');
  allBtn.textContent = i18n.t('sshimp_select_all');
  const noneBtn = el('button', 'btn btn-sm');
  noneBtn.textContent = i18n.t('sshimp_select_none');
  tools.append(groupLabel, allBtn, noneBtn);
  body.appendChild(tools);

  const list = el('ul', 'sshimp-list');
  const boxes = [];
  const badge = (text, cls = '') => {
    const b = el('span', 'sshimp-badge' + (cls ? ' ' + cls : ''));
    b.textContent = text;
    return b;
  };
  listed.forEach((c) => {
    const li = el('li');
    const lab = el('label');
    const cb = el('input');
    cb.type = 'checkbox';
    const exists = existingOf(c);
    cb.checked = !exists;
    cb.disabled = !!exists;
    cb.dataset.key = c.key;
    if (!exists) boxes.push(cb);
    const name = el('span', 'sshimp-name');
    name.textContent = c.alias;
    const addr = el('span', 'sshimp-addr');
    addr.textContent = `${c.username}@${c.host}${c.port !== 22 ? ':' + c.port : ''}`;
    lab.append(cb, name, addr);
    const badges = el('span', 'sshimp-badges');
    if (exists) badges.appendChild(badge(i18n.t('sshimp_exists'), 'muted'));
    if (c.jumpKey) badges.appendChild(badge(i18n.t('sshimp_via', { name: labelOf(c.jumpKey) }), 'jump'));
    if (c.identityFile && c.identityMissing) badges.appendChild(badge(i18n.t('sshimp_key_missing'), 'warn'));
    if (!c.identityFile) badges.appendChild(badge(i18n.t('sshimp_no_key'), 'muted'));
    if (c.notes.includes('proxycommand_unsupported')) badges.appendChild(badge(i18n.t('sshimp_proxycommand'), 'warn'));
    if (c.notes.includes('jump_too_long')) badges.appendChild(badge(i18n.t('sshimp_jump_too_long'), 'warn'));
    if (c.identityFile) lab.title = c.identityFile;
    lab.appendChild(badges);
    li.appendChild(lab);
    list.appendChild(li);
  });
  body.appendChild(list);

  const hint = el('div', 'sshimp-hint');
  hint.textContent = i18n.t('sshimp_hint');
  body.appendChild(hint);

  const foot = el('div', 'sshimp-foot');
  const cancelBtn = el('button', 'btn');
  cancelBtn.textContent = i18n.t('sshimp_cancel');
  const okBtn = el('button', 'btn btn-primary');
  foot.append(cancelBtn, okBtn);
  body.appendChild(foot);

  const refreshCount = () => {
    const n = boxes.filter((b) => b.checked).length;
    okBtn.textContent = i18n.t('sshimp_import_btn', { count: n });
    okBtn.disabled = n === 0;
  };
  boxes.forEach((b) => b.addEventListener('change', refreshCount));
  allBtn.addEventListener('click', () => { boxes.forEach((b) => { b.checked = true; }); refreshCount(); });
  noneBtn.addEventListener('click', () => { boxes.forEach((b) => { b.checked = false; }); refreshCount(); });
  cancelBtn.addEventListener('click', dismiss);
  refreshCount();
  document.body.appendChild(back);

  okBtn.addEventListener('click', async () => {
    const group = groupInput.value.trim();
    const keyToId = new Map();
    const added = [];
    const chosen = new Set(boxes.filter((b) => b.checked).map((b) => b.dataset.key));
    let bridges = 0; // server aggiunti solo perché fanno da ponte a quelli scelti
    // id del server per il candidato `key`: quello già salvato, o uno nuovo
    // (aggiungendo prima, ricorsivamente, il suo ponte)
    const ensure = (key) => {
      if (keyToId.has(key)) return keyToId.get(key);
      const c = byKey.get(key);
      if (!c) return null;
      const exists = existingOf(c);
      if (exists) {
        keyToId.set(key, exists.id);
        return exists.id;
      }
      const id = newServerId();
      keyToId.set(key, id);
      const jumpVia = c.jumpKey ? ensure(c.jumpKey) : null;
      const s = {
        id,
        nickname: c.synthetic ? labelOf(key) : c.alias,
        name: `${c.username}@${c.host}`,
        host: c.host,
        port: c.port,
        username: c.username,
        usePem: !!c.identityFile,
        pemPath: c.identityFile || '',
        password: '',
        passphrase: '',
        ...(group ? { group } : {}),
        ...(jumpVia ? { jumpVia } : {}),
      };
      added.push(s);
      if (!chosen.has(key)) bridges++;
      return id;
    };
    chosen.forEach((key) => ensure(key));
    dismiss();
    if (!added.length) return;
    servers.push(...added);
    try {
      await persistServers();
    } catch (e) {
      servers = servers.filter((s) => !added.includes(s)); // niente a metà
      toast(i18n.t('sshimp_error', { error: e.message || e }), true);
      return;
    }
    renderServerList();
    toast(bridges
      ? i18n.t('sshimp_done_bridges', { count: added.length, bridges })
      : i18n.t('sshimp_done', { count: added.length }));
  });
}

function renderServerList() {
  const ul = $('#server-list');
  ul.innerHTML = '';
  const q = serverQuery.trim().toLowerCase();
  const matches = (s) =>
    !q || `${s.nickname || ''} ${s.name || ''} ${s.host || ''} ${s.username || ''}`.toLowerCase().includes(q);
  const byName = (a, b) =>
    serverLabel(a.s).localeCompare(serverLabel(b.s), undefined, { sensitivity: 'base' });

  const indexed = servers.map((s, i) => ({ s, i }));
  const groupNames = [...new Set(indexed.map(({ s }) => (s.group || '').trim()).filter(Boolean))]
    .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));

  let shown = 0;
  const addServer = (entry, grouped) => {
    const li = makeServerLi(entry.s, entry.i);
    if (grouped) li.classList.add('grouped');
    ul.appendChild(li);
    shown++;
  };

  if (!groupNames.length) {
    // nessun gruppo: lista piatta ordinata alfabeticamente
    indexed.filter(({ s }) => matches(s)).sort(byName).forEach((e) => addServer(e, false));
  } else {
    groupNames.forEach((g) => {
      const members = indexed.filter(({ s }) => (s.group || '').trim() === g);
      const vis = members.filter(({ s }) => matches(s)).sort(byName);
      if (q && !vis.length) return; // in ricerca nascondi i gruppi senza match
      const collapsed = isGroupCollapsed(g) && !q;
      ul.appendChild(makeGroupHeader(g, members.length, collapsed, false));
      if (!collapsed) vis.forEach((e) => addServer(e, true));
    });
    // sezione "Senza gruppo" (anche drop target per togliere dal gruppo)
    const ung = indexed.filter(({ s }) => !(s.group || '').trim());
    const uvis = ung.filter(({ s }) => matches(s)).sort(byName);
    if (!q || uvis.length) {
      const collapsed = isGroupCollapsed(UNGROUPED) && !q;
      ul.appendChild(makeGroupHeader(UNGROUPED, ung.length, collapsed, true));
      if (!collapsed) uvis.forEach((e) => addServer(e, true));
    }
  }

  if (servers.length && !shown) {
    const empty = el('li', 'server-empty');
    empty.textContent = i18n.t('search_no_results');
    ul.appendChild(empty);
  }
  updateToggleGroupsBtn();
}

/** Crea la riga di un server (selezione, doppio click per connettere, drag&drop). */
function makeServerLi(s, i) {
  const li = el('li');
  li.draggable = true;
  if (i === selectedIndex) li.classList.add('selected');
  const nick = el('div', 'li-nick');
  nick.textContent = serverLabel(s);
  const sub = el('div', 'li-sub');
  sub.textContent = `${s.username}@${s.host}:${s.port || 22} · ${s.usePem ? 'PEM' : 'password'}`;
  if (s.jumpVia && feature('ssh.jump')) {
    const jump = serverById(s.jumpVia);
    sub.textContent += ' · ' + i18n.t('server_via_jump', { name: jump ? serverLabel(jump) : '?' });
  }
  li.appendChild(nick);
  li.appendChild(sub);
  li.addEventListener('click', () => selectServer(i));
  li.addEventListener('dblclick', () => { selectServer(i); openConnection(servers[i]); });

  li.addEventListener('dragstart', (e) => {
    e.dataTransfer.setData('text/server', String(i));
    e.dataTransfer.effectAllowed = 'move';
  });
  li.addEventListener('dragover', (e) => { e.preventDefault(); li.classList.add('drop-hint'); });
  li.addEventListener('dragleave', () => li.classList.remove('drop-hint'));
  li.addEventListener('drop', (e) => {
    e.preventDefault();
    e.stopPropagation();
    li.classList.remove('drop-hint');
    const from = parseInt(e.dataTransfer.getData('text/server'), 10);
    if (Number.isNaN(from) || from === i) return;
    onDropOnServer(from, i);
  });
  return li;
}

/** Crea l'intestazione (collassabile + drop target) di un gruppo. */
function makeGroupHeader(name, count, collapsed, isUngrouped) {
  const li = el('li', 'server-group' + (collapsed ? ' collapsed' : ''));
  li.dataset.group = isUngrouped ? '' : name;
  const caret = el('i', 'fa-solid caret ' + (collapsed ? 'fa-chevron-right' : 'fa-chevron-down'));
  const title = el('span', 'sg-name');
  title.textContent = isUngrouped ? i18n.t('group_without_name') : name;
  const cnt = el('span', 'sg-count');
  cnt.textContent = count;
  li.appendChild(caret);
  li.appendChild(title);
  li.appendChild(cnt);

  li.addEventListener('click', () => {
    if (title.isContentEditable) return; // in fase di rinomina
    toggleGroupCollapsed(isUngrouped ? UNGROUPED : name);
    renderServerList();
  });
  if (!isUngrouped) {
    li.addEventListener('dblclick', (e) => { e.stopPropagation(); renameGroup(name, title); });
  }

  li.addEventListener('dragover', (e) => { e.preventDefault(); li.classList.add('drop-hint'); });
  li.addEventListener('dragleave', () => li.classList.remove('drop-hint'));
  li.addEventListener('drop', (e) => {
    e.preventDefault();
    e.stopPropagation();
    li.classList.remove('drop-hint');
    const from = parseInt(e.dataTransfer.getData('text/server'), 10);
    if (Number.isNaN(from)) return;
    assignGroup(from, isUngrouped ? '' : name);
  });
  return li;
}

/** Drop di un server su un altro: stesso gruppo del target, o crea un nuovo gruppo. */
async function onDropOnServer(from, to) {
  const tgroup = (servers[to].group || '').trim();
  if (tgroup) {
    return assignGroup(from, tgroup);
  }
  // entrambi senza gruppo: crea un nuovo gruppo e avvia la rinomina inline
  const name = uniqueGroupName('Nuovo gruppo');
  servers[from].group = name;
  servers[to].group = name;
  await persistServers();
  renderServerList();
  const title = document.querySelector(`.server-group[data-group="${cssEscape(name)}"] .sg-name`);
  if (title) renameGroup(name, title);
}

/** Assegna (o rimuove, se vuoto) il gruppo a un server e salva. */
async function assignGroup(index, groupName) {
  const g = (groupName || '').trim();
  if (g) servers[index].group = g;
  else delete servers[index].group;
  await persistServers();
  renderServerList();
}

function uniqueGroupName(base) {
  const existing = new Set(servers.map((s) => (s.group || '').trim()).filter(Boolean));
  if (!existing.has(base)) return base;
  let n = 2;
  while (existing.has(`${base} ${n}`)) n++;
  return `${base} ${n}`;
}

/** Rinomina inline di un gruppo: aggiorna tutti i server che vi appartengono. */
function renameGroup(oldName, titleEl) {
  titleEl.contentEditable = 'true';
  titleEl.classList.add('editing');
  titleEl.focus();
  const range = document.createRange();
  range.selectNodeContents(titleEl);
  const sel = window.getSelection();
  sel.removeAllRanges();
  sel.addRange(range);

  let done = false;
  const finish = async (commit) => {
    if (done) return;
    done = true;
    titleEl.contentEditable = 'false';
    titleEl.classList.remove('editing');
    titleEl.removeEventListener('keydown', onKey);
    titleEl.removeEventListener('blur', onBlur);
    const val = titleEl.textContent.trim();
    if (commit && val && val !== oldName) {
      const newName = uniqueGroupName(val);
      servers.forEach((s) => { if ((s.group || '').trim() === oldName) s.group = newName; });
      if (isGroupCollapsed(oldName)) { setGroupCollapsed(oldName, false); setGroupCollapsed(newName, true); }
      await persistServers();
    }
    renderServerList();
  };
  const onKey = (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') { e.preventDefault(); finish(true); }
    else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
  };
  const onBlur = () => finish(true);
  titleEl.addEventListener('keydown', onKey);
  setTimeout(() => titleEl.addEventListener('blur', onBlur), 0);
}

// --- stato collassato dei gruppi (persistito in localStorage) ---
function groupCollapseStore() {
  try { return JSON.parse(localStorage.getItem('groupCollapsed') || '{}'); } catch (_) { return {}; }
}
function isGroupCollapsed(name) { return !!groupCollapseStore()[name]; }
function setGroupCollapsed(name, val) {
  const m = groupCollapseStore();
  if (val) m[name] = true; else delete m[name];
  localStorage.setItem('groupCollapsed', JSON.stringify(m));
}
function toggleGroupCollapsed(name) { setGroupCollapsed(name, !isGroupCollapsed(name)); }

/** Nomi di tutti i gruppi presenti (inclusa la sezione "Senza gruppo" se non vuota). */
function allGroupKeys() {
  const keys = [...new Set(servers.map((s) => (s.group || '').trim()).filter(Boolean))];
  if (servers.some((s) => !(s.group || '').trim())) keys.push(UNGROUPED);
  return keys;
}

/** Espande o comprime tutti i gruppi in un colpo solo. */
function toggleAllGroups() {
  const keys = allGroupKeys();
  // se anche un solo gruppo è espanso, l'azione comprime tutto; altrimenti espande tutto
  const anyExpanded = keys.some((k) => !isGroupCollapsed(k));
  keys.forEach((k) => setGroupCollapsed(k, anyExpanded));
  renderServerList();
  updateToggleGroupsBtn();
}

/** Aggiorna icona/etichetta del bottone in base allo stato corrente dei gruppi. */
function updateToggleGroupsBtn() {
  const btn = $('#btn-toggle-groups');
  if (!btn) return;
  const keys = allGroupKeys();
  btn.classList.toggle('hidden', keys.length < 1);
  const anyExpanded = keys.some((k) => !isGroupCollapsed(k));
  // se c'è qualcosa di espanso, il prossimo click comprime (freccia su); altrimenti espande (freccia giù)
  btn.querySelector('i').className = anyExpanded ? 'fa-solid fa-angles-up' : 'fa-solid fa-angles-down';
  btn.title = anyExpanded ? 'Comprimi tutti i gruppi' : 'Espandi tutti i gruppi';
}

/** Escape minimale per un valore usato in un selettore [data-group="…"]. */
function cssEscape(s) { return String(s).replace(/["\\]/g, '\\$&'); }

function blankServer() {
  return {
    nickname: '', name: '', host: '', port: 22,
    username: '', usePem: true, pemPath: '', password: '', passphrase: '',
    jumpVia: '',
  };
}

function selectServer(i) {
  selectedIndex = i;
  renderServerList();
  fillForm(servers[i]);
  $('#btn-delete').classList.remove('hidden');
}

function newServer() {
  selectedIndex = -1;
  renderServerList();
  fillForm(blankServer());
  $('#btn-delete').classList.add('hidden');
}

function fillForm(s) {
  $('#form-empty').classList.add('hidden');
  const form = $('#server-form');
  form.classList.remove('hidden');
  form.nickname.value = s.nickname || '';
  form.host.value = s.host || '';
  form.port.value = s.port || 22;
  form.username.value = s.username || '';
  form.password.value = s.password || '';
  // passphrase chiave PEM (separata dalla password); retro-compat: se assente, vuota
  form.passphrase.value = s.passphrase || '';
  form.pemPath.value = s.pemPath || '';
  const mode = s.usePem ? 'pem' : 'password';
  form.querySelector(`input[name=authMode][value=${mode}]`).checked = true;
  applyAuthMode();
  fillJumpSelect(s.id, s.jumpVia);
  // ripristina i campi password come nascosti
  form.querySelectorAll('.btn-eye').forEach((btn) => {
    form[btn.dataset.target].type = 'password';
    btn.querySelector('i').className = 'fa-solid fa-eye';
  });
}

function applyAuthMode() {
  const mode = $('#server-form').authMode.value;
  // la password resta sempre visibile; cambia solo la visibilità del blocco PEM
  $('#field-pem').classList.toggle('hidden', mode !== 'pem');
}

function readForm() {
  const form = $('#server-form');
  const usePem = form.authMode.value === 'pem';
  const host = form.host.value.trim();
  const username = form.username.value.trim();
  const current = selectedIndex >= 0 ? servers[selectedIndex] : null;
  // ponte SSH: se la funzione non è disponibile nell'edizione, il valore
  // salvato resta com'è (la sezione del form è nascosta)
  const jumpVia = feature('ssh.jump') ? form.jumpVia.value : ((current && current.jumpVia) || '');
  return {
    ...(current && current.id ? { id: current.id } : {}),
    nickname: form.nickname.value.trim() || `${username}@${host}`,
    name: `${username}@${host}`,
    host,
    port: parseInt(form.port.value, 10) || 22,
    username,
    usePem,
    pemPath: form.pemPath.value.trim(),
    // password sempre salvata (login password + "incolla password")
    password: form.password.value || '',
    // passphrase della chiave, separata dalla password
    passphrase: form.passphrase.value || '',
    // ponte SSH (jump host): id di un altro server salvato; assente = connessione diretta
    ...(jumpVia ? { jumpVia } : {}),
  };
}

async function saveServer(e) {
  e.preventDefault();
  const data = readForm();
  if (!data.host || !data.username) return toast(i18n.t('host_and_username_required'), true);
  if (!data.id) data.id = newServerId();
  if (selectedIndex >= 0) {
    if (servers[selectedIndex].group) data.group = servers[selectedIndex].group; // preserva il gruppo
    servers[selectedIndex] = data;
  } else { servers.push(data); selectedIndex = servers.length - 1; }
  await persistServers();
  renderServerList();
  toast(i18n.t('config_saved'));
}

async function deleteServer() {
  if (selectedIndex < 0) return;
  const s = servers[selectedIndex];
  // server usati come ponte da altri: lo si dice, e quei server tornano a
  // collegarsi direttamente (un riferimento a un server eliminato non serve)
  const dependents = s.id ? servers.filter((o) => o !== s && o.jumpVia === s.id) : [];
  const msg = dependents.length
    ? i18n.t('confirm_delete_jump_server', { nickname: s.nickname, servers: dependents.map(serverLabel).join(', ') })
    : i18n.t('confirm_delete_server', { nickname: s.nickname });
  if (!confirm(msg)) return;
  dependents.forEach((o) => { delete o.jumpVia; });
  servers.splice(selectedIndex, 1);
  selectedIndex = -1;
  await persistServers();
  renderServerList();
  $('#server-form').classList.add('hidden');
  $('#form-empty').classList.remove('hidden');
  toast(i18n.t('server_deleted'));
}

async function connectFromForm() {
  // salva implicitamente i campi correnti prima di connettere
  const data = readForm();
  if (!data.host || !data.username) return toast(i18n.t('host_and_username_required'), true);
  await openConnection(data);
}

// ============================================================================
// TERMINAL VIEW
// ============================================================================

function showView(name) {
  if (name !== 'settings') {
    stopRecording();
    const tbPicker = $('#termbg-picker');
    if (tbPicker && tbPicker._close) tbPicker._close(); // chiude tendina + anteprima
  }
  $('#config-view').classList.toggle('active', name === 'config');
  $('#settings-view').classList.toggle('active', name === 'settings');
  $('#terminal-view').classList.toggle('active', name === 'terminal');
  // mostra "torna alle sessioni" solo se ci sono schede aperte
  $('#btn-back').classList.toggle('hidden', !(name === 'config' && tabs.size > 0));
  if (name === 'terminal') setTimeout(fitAll, 50);
}

// ---------- Azione al doppio clic su un file (persistita in localStorage) ----------
const DBLCLICK_KEY = 'fileDblClickAction';
function getDblClickAction() {
  let v = null;
  try { v = localStorage.getItem(DBLCLICK_KEY); } catch (_) {}
  return v === 'edit' ? 'edit' : 'view';
}

// ---------- File Markdown nell'editor: anteprima live o sorgente (localStorage) ----------
const MD_VIEW_KEY = 'mdEditorView';
function getMdLive() {
  let v = null;
  try { v = localStorage.getItem(MD_VIEW_KEY); } catch (_) {}
  return v !== 'source';
}
function setMdLive(on) {
  try { localStorage.setItem(MD_VIEW_KEY, on ? 'live' : 'source'); } catch (_) {}
}

// ---------- Tema (persistito in localStorage) ----------
const DEFAULT_THEME = 'mocha';
function getSavedTheme() {
  return localStorage.getItem('theme') || DEFAULT_THEME;
}
function applyTheme(name) {
  document.documentElement.setAttribute('data-theme', name || DEFAULT_THEME);
  localStorage.setItem('theme', name || DEFAULT_THEME);
  // Allinea i colori dei terminali aperti al tema selezionato
  if (window.TermBg) window.TermBg.refreshColors();
  refreshTerminalThemes();
}

function refreshTerminalThemes() {
  const theme = buildTerminalTheme();
  tabs.forEach((tab) => { tab.term.options.theme = theme; });
}

// ---------- Selettore del tema con anteprima dei colori ----------
// La <select> resta la fonte di verità (valore + evento change): la griglia di
// schede è solo una vista sopra di essa, come il selettore dell'app mobile.
// Ogni anteprima prende i colori del proprio tema tramite [data-swatch] (styles.css).
function syncThemePicker() {
  const select = $('#theme-select');
  if (!select) return;
  let grid = $('#theme-picker');
  if (!grid) {
    grid = el('div', 'theme-picker');
    grid.id = 'theme-picker';
    grid.setAttribute('role', 'radiogroup');
    select.classList.add('theme-select-native');
    // il contenitore ospita anche l'anteprima degli sfondi animati (vedi showTermBgPreview)
    const wrap = el('div', 'theme-picker-wrap');
    wrap.id = 'theme-picker-wrap';
    select.insertAdjacentElement('afterend', wrap);
    wrap.appendChild(grid);
    grid.addEventListener('click', (e) => {
      const card = e.target.closest('.theme-card');
      if (!card || card.dataset.value === select.value) return;
      select.value = card.dataset.value;
      select.dispatchEvent(new Event('change'));
      syncThemePicker();
    });
  }
  grid.innerHTML = '';
  select.querySelectorAll('option').forEach((opt) => {
    const selected = opt.value === select.value;
    const card = el('button', 'theme-card' + (selected ? ' selected' : ''));
    card.type = 'button';
    card.dataset.value = opt.value;
    card.setAttribute('role', 'radio');
    card.setAttribute('aria-checked', String(selected));
    const swatch = el('span', 'theme-swatch');
    swatch.dataset.swatch = opt.value;
    swatch.innerHTML = '<span class="ts-card"><span class="ts-line"></span><span class="ts-line muted"></span>'
      + '<span class="ts-dots"><i class="c-accent"></i><i class="c-green"></i><i class="c-red"></i><i class="c-yellow"></i></span></span>';
    const name = el('span', 'theme-card-name');
    const label = el('span');
    label.textContent = opt.textContent;
    name.appendChild(label);
    name.insertAdjacentHTML('beforeend', '<i class="fa-solid fa-circle-check"></i>');
    card.appendChild(swatch);
    card.appendChild(name);
    grid.appendChild(card);
  });
}

// ---------- Sfondo animato del terminale ----------
// salvato come nome della scena; stringa vuota/assente = disattivato
function applyTermBg(enabled, sceneName) {
  localStorage.setItem('termBgEnabled', enabled ? '1' : '0');
  if (sceneName) localStorage.setItem('termBgScene', sceneName);
  window.TermBg.set(enabled ? (sceneName || localStorage.getItem('termBgScene') || 'starfield') : null);
  refreshTerminalThemes();
}

// ---------- Anteprima dello sfondo animato ----------
// Passando sopra una voce della tendina, il riquadro dei temi lascia il posto a
// un finto terminale (comandi fissi) con la scena animata dietro, resa come nel
// terminale vero (canvas semi-trasparente sopra --bg).
const TERMBG_PREVIEW_LINES = [
  [['p', 'deploy@prod-01'], ['m', ':'], ['a', '~'], ['m', '$ '], ['t', 'uptime']],
  [['t', ' 10:14:02 up 42 days,  3:17,  1 user,  load average: 0.12, 0.08, 0.05']],
  [['p', 'deploy@prod-01'], ['m', ':'], ['a', '~'], ['m', '$ '], ['t', 'ls -la']],
  [['m', 'drwxr-xr-x  5 deploy staff  160 Nov 27 10:12 '], ['a', '.']],
  [['m', '-rw-r--r--  1 deploy staff  220 Nov 20 09:01 '], ['t', '.bashrc']],
  [['m', 'drwxr-xr-x  4 deploy staff  128 Nov 26 18:44 '], ['a', 'app']],
  [['m', '-rwxr-xr-x  1 deploy staff 1.2K Nov 25 14:03 '], ['p', 'deploy.sh']],
  [['m', '-rw-r--r--  1 deploy staff  512 Nov 24 08:30 '], ['t', 'docker-compose.yml']],
  [['p', 'deploy@prod-01'], ['m', ':'], ['a', '~'], ['m', '$ '], ['t', 'git -C app pull']],
  [['t', 'Updating 3f2a1c9..8b7d4e0']],
  [['t', 'Fast-forward']],
  [['t', ' src/server.js | 12 '], ['g', '++++++++'], ['r', '----']],
  [['t', ' 1 file changed, 8 insertions(+), 4 deletions(-)']],
  [['p', 'deploy@prod-01'], ['m', ':'], ['a', '~'], ['m', '$ '], ['c', '']],
];

function showTermBgPreview(sceneName) {
  const wrap = $('#theme-picker-wrap');
  if (!wrap || !window.TermBg) return;
  let box = $('#termbg-preview');
  if (!box) {
    box = el('div', 'termbg-preview');
    box.id = 'termbg-preview';
    box.setAttribute('aria-hidden', 'true');
    const canvas = el('canvas', 'termbg-preview-canvas');
    const bar = el('div', 'termbg-preview-bar');
    bar.innerHTML = '<i></i><i></i><i></i><span></span>';
    const body = el('pre', 'termbg-preview-body');
    TERMBG_PREVIEW_LINES.forEach((line) => {
      const row = el('div');
      line.forEach(([cls, txt]) => {
        const s = el('span', 'tp-' + cls);
        s.textContent = txt;
        row.appendChild(s);
      });
      body.appendChild(row);
    });
    box.append(canvas, bar, body);
    wrap.appendChild(box);
  }
  const opt = $(`#termbg-select option[value="${sceneName}"]`);
  box.querySelector('.termbg-preview-bar span').textContent = opt ? opt.textContent : sceneName;
  wrap.classList.add('previewing');
  window.TermBg.preview(box.querySelector('canvas'), sceneName);
}

function hideTermBgPreview() {
  const wrap = $('#theme-picker-wrap');
  if (wrap) wrap.classList.remove('previewing');
  if (window.TermBg) window.TermBg.stopPreview();
}

// ---------- Tendina personalizzata per la scena dello sfondo animato ----------
// La <select> nativa non segnala l'hover sulle voci (su macOS è un menu di
// sistema), quindi la si nasconde e si disegna una tendina sopra di essa:
// la <select> resta la fonte di verità (valore, disabled, evento change).
function syncTermBgPicker() {
  const select = $('#termbg-select');
  if (!select) return;
  let picker = $('#termbg-picker');
  if (!picker) {
    select.classList.add('cselect-native');
    picker = el('div', 'cselect');
    picker.id = 'termbg-picker';
    picker.innerHTML = '<button type="button" class="cselect-btn" aria-haspopup="listbox" aria-expanded="false">'
      + '<span class="cselect-label"></span><i class="fa-solid fa-chevron-down"></i></button>'
      + '<div class="cselect-list" role="listbox"></div>';
    select.insertAdjacentElement('afterend', picker);
    const btn = picker.querySelector('.cselect-btn');
    const list = picker.querySelector('.cselect-list');

    const items = () => [...list.querySelectorAll('.cselect-item')];
    const highlight = (item) => {
      items().forEach((i) => i.classList.toggle('active', i === item));
      if (item) { item.scrollIntoView({ block: 'nearest' }); showTermBgPreview(item.dataset.value); }
    };
    const onOutside = (e) => { if (!picker.contains(e.target)) close(); };
    const open = () => {
      if (select.disabled || picker.classList.contains('open')) return;
      picker.classList.add('open');
      btn.setAttribute('aria-expanded', 'true');
      highlight(list.querySelector('.cselect-item.selected'));
      document.addEventListener('mousedown', onOutside, true);
    };
    const close = () => {
      if (!picker.classList.contains('open')) return;
      picker.classList.remove('open');
      btn.setAttribute('aria-expanded', 'false');
      items().forEach((i) => i.classList.remove('active'));
      document.removeEventListener('mousedown', onOutside, true);
      hideTermBgPreview();
    };
    const choose = (value) => {
      close();
      if (value === select.value) return;
      select.value = value;
      select.dispatchEvent(new Event('change'));
      syncTermBgPicker();
    };
    picker._close = close;

    btn.addEventListener('click', () => (picker.classList.contains('open') ? close() : open()));
    list.addEventListener('mouseover', (e) => {
      const item = e.target.closest('.cselect-item');
      if (item && !item.classList.contains('active')) highlight(item);
    });
    list.addEventListener('click', (e) => {
      const item = e.target.closest('.cselect-item');
      if (item) choose(item.dataset.value);
    });
    picker.addEventListener('keydown', (e) => {
      if (!picker.classList.contains('open')) {
        if (['ArrowDown', 'ArrowUp'].includes(e.key)) { e.preventDefault(); open(); }
        return;
      }
      const all = items();
      const cur = all.findIndex((i) => i.classList.contains('active'));
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const next = Math.min(all.length - 1, Math.max(0, cur + (e.key === 'ArrowDown' ? 1 : -1)));
        highlight(all[next]);
      } else if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        if (all[cur]) choose(all[cur].dataset.value);
      } else if (e.key === 'Escape' || e.key === 'Tab') {
        if (e.key === 'Escape') e.preventDefault();
        close();
      }
    });
  }
  if (select.disabled && picker._close) picker._close();
  picker.classList.toggle('disabled', select.disabled);
  picker.querySelector('.cselect-btn').disabled = select.disabled;
  const selected = select.options[select.selectedIndex];
  picker.querySelector('.cselect-label').textContent = selected ? selected.textContent : '';
  const list = picker.querySelector('.cselect-list');
  list.innerHTML = '';
  [...select.options].forEach((opt) => {
    const on = opt.value === select.value;
    const item = el('div', 'cselect-item' + (on ? ' selected' : ''));
    item.dataset.value = opt.value;
    item.setAttribute('role', 'option');
    item.setAttribute('aria-selected', String(on));
    item.innerHTML = '<span></span><i class="fa-solid fa-check"></i>';
    item.querySelector('span').textContent = opt.textContent;
    list.appendChild(item);
  });
}

// Costruisce il theme di xterm.js leggendo le variabili CSS del tema attivo,
// così il terminale resta coerente con i temi dell'app (mocha, dracula, nord...).
function buildTerminalTheme() {
  const cs = getComputedStyle(document.documentElement);
  const v = (name, fallback) => (cs.getPropertyValue(name).trim() || fallback);
  const bg = v('--bg', '#1e1e2e');
  const text = v('--text', '#cdd6f4');
  const accent = v('--accent', '#89b4fa');
  const green = v('--green', '#a6e3a1');
  const red = v('--red', '#f38ba8');
  const yellow = v('--yellow', '#f9e2af');
  const muted = v('--muted', '#9399b2');
  const border = v('--border', '#313244');
  // colori ANSI opzionali: i temi che non li definiscono ricadono su accent/green
  const blue = v('--blue', accent);
  const magenta = v('--magenta', accent);
  const cyan = v('--cyan', green);
  return {
    // con lo sfondo animato attivo il terminale è trasparente e lascia vedere il canvas
    background: window.TermBg && window.TermBg.isOn() ? 'rgba(0,0,0,0)' : bg,
    foreground: text,
    cursor: accent,
    cursorAccent: bg,
    selectionBackground: border,
    // palette ANSI derivata dai colori del tema
    black: border, red, green, yellow,
    blue, magenta, cyan, white: text,
    brightBlack: muted, brightRed: red, brightGreen: green, brightYellow: yellow,
    brightBlue: blue, brightMagenta: magenta, brightCyan: cyan, brightWhite: text,
  };
}

// ---------- Indicatore "connessione in corso" ----------
// Più connessioni possono essere in corso insieme (doppio clic ripetuto,
// "duplica sessione"...): ognuna ha la sua riga con lo spinner, che sparisce
// quando la connect termina, con successo o errore.
function showConnecting(server) {
  let box = $('#conn-pending');
  if (!box) {
    // il #toast deve precedere il box nel DOM: il CSS (#toast.show ~ #conn-pending)
    // sposta le righe più in alto quando c'è un toast visibile
    if (!$('#toast')) { const t = el('div'); t.id = 'toast'; document.body.appendChild(t); }
    box = el('div'); box.id = 'conn-pending'; document.body.appendChild(box);
  }
  const row = el('div');
  row.className = 'conn-pending-row';
  row.innerHTML = `<i class="fa-solid fa-circle-notch fa-spin"></i> <span></span>`;
  row.querySelector('span').textContent = i18n.t('connecting', { host: server.nickname || server.name || server.host });
  box.appendChild(row);
  // il pulsante "Connetti" del form resta bloccato finché c'è almeno una connessione in corso
  const btn = $('#btn-connect');
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = `<i class="fa-solid fa-spinner fa-spin"></i> ${i18n.t('form_btn_connect')}`;
  }
  return () => {
    row.remove();
    if (box.children.length) return;
    box.remove();
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = `<i class="fa-solid fa-plug"></i> ${i18n.t('form_btn_connect')}`;
    }
  };
}

async function openConnection(server) {
  const done = showConnecting(server);
  let res;
  try {
    res = await window.api.connect(server);
  } catch (e) {
    return toast(i18n.t('connection_error', { error: e.message }), true);
  } finally {
    done();
  }
  const id = res.id;

  const term = new Terminal({
    fontFamily: 'SFMono-Regular, Menlo, monospace',
    fontSize: TERM_FONT_DEFAULT,
    cursorBlink: true,
    // marker e decorazioni sono API "proposed" di xterm: senza questa opzione
    // l'addon di ricerca solleva un'eccezione appena evidenzia i risultati
    allowProposedApi: true,
    allowTransparency: true, // necessario per lo sfondo animato (term-bg.js)
    theme: buildTerminalTheme(),
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  // ricerca nel buffer (barra Cmd+F): l'addon vive quanto la sessione
  const search = new SearchAddon();
  term.loadAddon(search);

  const tab = {
    id, server, term, fit, search,
    cwd: res.cwd || '~',
    paneEl: null, tabEl: null, hostEl: null, cwdEl: null,
    dead: false, inputBuffer: '',
    fontSize: TERM_FONT_DEFAULT, // zoom del carattere, per singola sessione
    termState: 'host', // 'host' | 'logs' | 'shell': stato del terminale per i comandi docker
    // ripristino dopo una caduta di rete (vedi reconnectLoop)
    closing: false, rcRunning: false, rcAuto: false, rcError: null, rcWake: null, rcPhase: null,
  };
  tabs.set(id, tab);

  buildPane(tab);
  buildTabButton(tab);

  // input utente -> shell remota (nella lite passa dal filtro dei comandi)
  term.onData((d) => {
    if (EDITION.terminalCommands) guardedTermInput(tab, d);
    else window.api.write(id, d);
  });
  term.onResize(({ cols, rows }) => window.api.resize(id, cols, rows));

  activeTabId = id;
  showView('terminal');
  layout();
  setTimeout(() => { fit.fit(); term.focus(); }, 60);
}

function buildTabButton(tab) {
  const t = el('div', 'tab');
  t.draggable = true;
  t.dataset.id = tab.id;
  const dot = el('span', 'dot');
  const title = el('span', 'tab-title');
  title.textContent = tab.server.nickname || tab.server.name;
  const close = el('button', 'tab-close');
  close.innerHTML = '<i class="fa-solid fa-xmark"></i>';
  close.addEventListener('click', (e) => { e.stopPropagation(); closeTab(tab.id); });
  t.appendChild(dot);
  t.appendChild(title);
  t.appendChild(close);
  t.addEventListener('click', () => {
    if (title.isContentEditable) return; // in fase di rinomina
    setActive(tab.id);
  });

  // drag & drop per split view
  t.addEventListener('dragstart', (e) => e.dataTransfer.setData('text/tab', tab.id));

  // menu contestuale sulla scheda
  t.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    openContextMenu(e.clientX, e.clientY, [
      { icon: 'fa-solid fa-clone', label: i18n.t('duplicate_session'), action: () => openConnection(tab.server) },
      { icon: 'fa-solid fa-pen', label: i18n.t('rename_session'), action: () => renameTab(tab.id) },
      { sep: true },
      { icon: 'fa-solid fa-xmark', label: i18n.t('close_session'), action: () => closeTab(tab.id) },
    ]);
  });

  tab.tabEl = t;
  $('#tabs').appendChild(t);
}

// ---------------------------------------------------------------------------
// TERMINALE CON COMANDI LIMITATI (edizione lite, vedi src/edition.js)
// Al prompt la riga digitata viene ricostruita qui (`tab.guardLine`) e INVIO
// parte solo se il comando è ammesso (checkTerminalCommand, src/term-guard.js).
// Perché la riga ricostruita coincida con quella della shell si bloccano i tasti
// che la cambierebbero senza che lo si sappia: frecce (la cronologia è gestita
// qui), Tab, Ctrl+R, Ctrl+W… Mentre un comando è in esecuzione passa solo Ctrl+C.
// Il ritorno al prompt arriva dal marker STY, emesso dalla shell a ogni prompt.
// ---------------------------------------------------------------------------

const GUARD_HISTORY_MAX = 200;

/** Riceve i tasti dell'utente e inoltra alla shell solo quanto ammesso. */
function guardedTermInput(tab, data) {
  let out = '';
  const flush = () => { if (out) { window.api.write(tab.id, out); out = ''; } };
  // la shell non è al prompt (comando in corso): solo l'interruzione
  if (!tab.guardAtPrompt) {
    if (data.includes('\x03')) window.api.write(tab.id, '\x03');
    return;
  }
  // incolla "bracketed": via i delimitatori, il testo vale come digitato
  data = data.replace(/\x1b\[20[01]~/g, '');
  if (data === '\x1b[A' || data === '\x1bOA') return guardHistory(tab, -1);
  if (data === '\x1b[B' || data === '\x1bOB') return guardHistory(tab, 1);
  if (data.startsWith('\x1b')) return; // altri tasti speciali: frecce, Alt+…, F1…

  for (const ch of data) {
    if (!tab.guardAtPrompt) break; // dopo un INVIO il resto di un incolla si scarta
    const code = ch.charCodeAt(0);
    if (ch === '\r' || ch === '\n') {
      const line = tab.guardLine;
      const res = checkTerminalCommand(line, EDITION.terminalCommands);
      if (!res.ok) {
        // la riga resta com'è: l'utente può correggerla
        flush();
        toast(i18n.t('lite_term_blocked_' + res.reason, { cmd: res.cmd || '' }), true);
        return;
      }
      out += '\r';
      if (line.trim()) {
        tab.guardHistory = (tab.guardHistory || []).filter((h) => h !== line).concat(line).slice(-GUARD_HISTORY_MAX);
      }
      tab.guardLine = '';
      tab.guardHistIdx = null;
      tab.guardAtPrompt = false;
    } else if (ch === '\x7f' || ch === '\b') {
      if (tab.guardLine) { tab.guardLine = tab.guardLine.slice(0, -1); out += '\x7f'; }
    } else if (ch === '\x03') { // Ctrl+C: la shell scarta la riga
      tab.guardLine = '';
      tab.guardHistIdx = null;
      out += ch;
    } else if (ch === '\x15') { // Ctrl+U: cancella la riga
      if (tab.guardLine) { tab.guardLine = ''; out += ch; }
    } else if (ch === '\x0c') { // Ctrl+L: pulisce lo schermo
      out += ch;
    } else if (code < 32 || (code >= 0x80 && code < 0xa0)) {
      // altri caratteri di controllo (Tab, Ctrl+R, Ctrl+W, Ctrl+D…): ignorati
    } else {
      tab.guardLine += ch;
      out += ch;
    }
  }
  flush();
}

/** Frecce su/giù al prompt: scorre i comandi già eseguiti in questa scheda. */
function guardHistory(tab, step) {
  const hist = tab.guardHistory || [];
  if (!hist.length) return;
  let i = tab.guardHistIdx == null ? hist.length : tab.guardHistIdx;
  i = Math.max(0, Math.min(hist.length, i + step));
  tab.guardHistIdx = i;
  const next = i === hist.length ? '' : hist[i];
  // si sostituisce l'intera riga: Ctrl+U la svuota, poi il testo scelto
  window.api.write(tab.id, (tab.guardLine ? '\x15' : '') + next);
  tab.guardLine = next;
}

/** La shell ha stampato un nuovo prompt (marker STY): riga vuota, comandi accettati. */
function guardPromptReady(tab) {
  // non dovrebbe restare testo, ma se ce n'è si svuota anche lato shell
  if (tab.guardLine) window.api.write(tab.id, '\x15');
  tab.guardLine = '';
  tab.guardHistIdx = null;
  tab.guardAtPrompt = true;
}

/**
 * Comandi inviati dall'app al terminale (cd del file browser, cat, docker logs…).
 * Nella lite, se l'utente aveva scritto qualcosa al prompt, la riga si svuota
 * prima: il comando dell'app non deve accodarsi a un testo non controllato.
 */
function termWrite(tab, data) {
  if (EDITION.terminalCommands && data.endsWith('\r')) {
    if (tab.guardLine) data = '\x15' + data;
    tab.guardLine = '';
    tab.guardHistIdx = null;
    tab.guardAtPrompt = false;
  }
  window.api.write(tab.id, data);
}

/** Pulisce il terminale (schermo locale + `clear` remoto). */
function clearTerminal(tab) {
  tab.term.clear();
  // le evidenziazioni della ricerca puntano a righe che non esistono più
  if (tab.search) tab.search.clearDecorations();
  termWrite(tab, 'clear\r');
  tab.term.focus();
}

// ============================================================================
// RICERCA NEL BUFFER DEL TERMINALE
// ============================================================================
//
// Ogni scheda ha il proprio addon di ricerca e la propria barra, agganciata in
// alto a destra sopra il terminale. Le evidenziazioni sono ridisegnate a ogni
// ricerca con i colori del tema attivo.

/** Colori delle evidenziazioni dei risultati, presi dal tema attivo. */
function searchDecorations() {
  const cs = getComputedStyle(document.documentElement);
  const v = (name, fallback) => (cs.getPropertyValue(name).trim() || fallback);
  const border = v('--border', '#313244');
  const accent = v('--accent', '#89b4fa');
  const yellow = v('--yellow', '#f9e2af');
  // sfondo tenue per tutti i risultati, bordo giallo su quello corrente: così
  // il testo resta leggibile (il colore del carattere non cambia)
  return {
    matchBackground: border,
    matchBorder: accent,
    matchOverviewRuler: accent,
    activeMatchBackground: border,
    activeMatchBorder: yellow,
    activeMatchColorOverviewRuler: yellow,
  };
}

/** Cmd+F: apre la barra di ricerca, o le ridà il fuoco se è già aperta. */
function toggleTermFind(tab) {
  if (tab.findEl) {
    tab.findInput.focus();
    tab.findInput.select();
    return;
  }
  openTermFind(tab);
}

function openTermFind(tab) {
  const bar = el('div', 'term-find');
  const icon = el('i', 'fa-solid fa-magnifying-glass');
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'tf-find-input';
  input.placeholder = i18n.t('find_placeholder');
  // testo selezionato nel terminale = ricerca proposta, altrimenti l'ultima fatta
  const sel = (tab.term.getSelection() || '').trim();
  input.value = (sel && !sel.includes('\n') ? sel : tab.findQuery) || '';
  const count = el('span', 'tf-find-count');

  const mkBtn = (cls, html, titleKey, fn) => {
    const b = el('button', cls);
    b.innerHTML = html;
    b.title = i18n.t(titleKey);
    b.addEventListener('click', fn);
    return b;
  };
  const caseBtn = mkBtn('tf-flag' + (tab.findCase ? ' on' : ''), 'Aa', 'find_case', () => {
    tab.findCase = !tab.findCase;
    caseBtn.classList.toggle('on', tab.findCase);
    runFind(tab, 'next', true);
    input.focus();
  });
  const reBtn = mkBtn('tf-flag' + (tab.findRegex ? ' on' : ''), '.*', 'find_regex', () => {
    tab.findRegex = !tab.findRegex;
    reBtn.classList.toggle('on', tab.findRegex);
    runFind(tab, 'next', true);
    input.focus();
  });
  const prev = mkBtn('', '<i class="fa-solid fa-chevron-up"></i>', 'find_prev',
    () => { runFind(tab, 'prev'); input.focus(); });
  const next = mkBtn('', '<i class="fa-solid fa-chevron-down"></i>', 'find_next',
    () => { runFind(tab, 'next'); input.focus(); });
  const close = mkBtn('', '<i class="fa-solid fa-xmark"></i>', 'find_close',
    () => closeTermFind(tab));

  [icon, input, count, caseBtn, reBtn, prev, next, close].forEach((n) => bar.appendChild(n));
  tab.hostEl.appendChild(bar);
  tab.findEl = bar;
  tab.findInput = input;
  tab.findCountEl = count;
  // il conteggio arriva dall'addon solo quando le evidenziazioni sono attive
  tab.findSub = tab.search.onDidChangeResults((r) => updateFindCount(tab, r));

  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Escape') { e.preventDefault(); closeTermFind(tab); }
    else if (e.key === 'Enter') { e.preventDefault(); runFind(tab, e.shiftKey ? 'prev' : 'next'); }
  });
  input.addEventListener('input', () => runFind(tab, 'next', true));

  input.focus();
  input.select();
  if (input.value) runFind(tab, 'next', true);
}

function closeTermFind(tab) {
  if (tab.findSub) { tab.findSub.dispose(); tab.findSub = null; }
  if (tab.search) tab.search.clearDecorations();
  if (tab.findEl) tab.findEl.remove();
  tab.findEl = null;
  tab.findInput = null;
  tab.findCountEl = null;
  tab.term.focus();
}

/** Esegue la ricerca. `dir` è 'next' o 'prev'; `incremental` mentre si digita. */
function runFind(tab, dir, incremental = false) {
  if (!tab.findInput) return;
  const term = tab.findInput.value;
  tab.findQuery = term;
  if (!term) {
    tab.search.clearDecorations();
    tab.findEl.classList.remove('no-match');
    tab.findCountEl.textContent = '';
    return;
  }
  const opts = {
    caseSensitive: !!tab.findCase,
    regex: !!tab.findRegex,
    decorations: searchDecorations(),
  };
  if (dir === 'next' && incremental) opts.incremental = true;
  let found;
  try {
    found = dir === 'prev'
      ? tab.search.findPrevious(term, opts)
      : tab.search.findNext(term, opts);
  } catch (e) {
    // un'espressione regolare incompleta mentre si scrive è normale; qualsiasi
    // altro errore va in console, così non si traveste da "nessun risultato"
    if (!(e instanceof SyntaxError)) console.error('Ricerca nel terminale:', e);
    found = false;
  }
  tab.findEl.classList.toggle('no-match', !found);
  if (!found) tab.findCountEl.textContent = i18n.t('find_no_results');
}

/** Aggiorna il contatore "3/12" con i dati emessi dall'addon. */
function updateFindCount(tab, res) {
  if (!tab.findCountEl || !tab.findInput) return;
  if (!tab.findInput.value) { tab.findCountEl.textContent = ''; return; }
  const total = res ? res.resultCount : 0;
  const index = res ? res.resultIndex : -1;
  if (!total) { tab.findCountEl.textContent = i18n.t('find_no_results'); return; }
  // resultIndex -1 = risultati oltre il limite di evidenziazione: solo il totale
  tab.findCountEl.textContent = index >= 0
    ? i18n.t('find_count', { index: index + 1, total: total })
    : i18n.t('find_count_total', { total: total });
}

// ============================================================================
// ZOOM DEL CARATTERE DEL TERMINALE (per sessione)
// ============================================================================

const TERM_FONT_DEFAULT = 13;
const TERM_FONT_MIN = 8;
const TERM_FONT_MAX = 28;

/** Ingrandisce/riduce il carattere della scheda; `delta` 0 torna al valore base. */
function zoomTerm(tab, delta) {
  const current = tab.term.options.fontSize || TERM_FONT_DEFAULT;
  const size = delta === 0
    ? TERM_FONT_DEFAULT
    : Math.max(TERM_FONT_MIN, Math.min(TERM_FONT_MAX, current + delta));
  tab.fontSize = size;
  if (size !== current) {
    tab.term.options.fontSize = size;
    // righe e colonne cambiano: il fit avvisa il server tramite onResize
    try { tab.fit.fit(); } catch (_) {}
  }
  toast(i18n.t('zoom_level', { size: size }));
}

/**
 * Icona di Claude (raggiera arancione): Font Awesome non ne ha una, quindi è un
 * SVG disegnato qui, che eredita la dimensione del testo come le icone <i>.
 */
const CLAUDE_ICON_SVG = (() => {
  const rays = [9.6, 7.4, 9.1, 8, 9.8, 7.1, 9.3, 8.3, 9.6, 7.7, 9, 8.2];
  const lines = rays.map((len, i) => {
    const a = (i / rays.length) * Math.PI * 2 - Math.PI / 2 + (i % 2 ? 0.1 : 0);
    const x = 12 + Math.cos(a) * len;
    const y = 12 + Math.sin(a) * len;
    return `<line x1="12" y1="12" x2="${x.toFixed(2)}" y2="${y.toFixed(2)}"/>`;
  }).join('');
  return '<svg class="claude-icon" viewBox="0 0 24 24" aria-hidden="true">' +
    `<g stroke="currentColor" stroke-width="2.3" stroke-linecap="round">${lines}</g></svg>`;
})();

/** HTML dell'icona di un'azione: classe Font Awesome oppure SVG proprio. */
function actionIconHtml(a) {
  return a.iconHtml || `<i class="${a.icon}"></i>`;
}

/**
 * Azioni della barra di una scheda: usate sia per costruire i pulsanti del pane
 * sia dal motore delle scorciatoie da tastiera (vedi SCORCIATOIE DA TASTIERA),
 * così i due percorsi restano sempre allineati.
 */
// pannelli che possono mancare in un'edizione (chiavi di src/edition.js)
const PANEL_FEATURE = { images: 'panel.images', screens: 'panel.screens', claude: 'panel.claude' };
const panelAvailable = (actionId) => !PANEL_FEATURE[actionId] || feature(PANEL_FEATURE[actionId]);

const TAB_ACTIONS = [
  { id: 'files',     icon: 'fa-solid fa-list',       labelKey: 'll_button_title',                run: (tab) => showListing(tab) },
  { id: 'clear',     icon: 'fa-solid fa-broom',      labelKey: 'clear_button_title',             run: (tab) => clearTerminal(tab) },
  { id: 'find',      icon: 'fa-solid fa-magnifying-glass', labelKey: 'find_button_title',         run: (tab) => toggleTermFind(tab) },
  { id: 'docker',    icon: 'fa-brands fa-docker',    labelKey: 'docker_containers_button_title', run: (tab) => showDocker(tab) },
  { id: 'images',    icon: 'fa-solid fa-hard-drive', labelKey: 'docker_images_button_title',     run: (tab) => showImages(tab) },
  { id: 'databases', icon: 'fa-solid fa-database',   labelKey: 'db_databases_button_title',      run: (tab) => showDatabases(tab) },
  { id: 'screens',   icon: 'fa-brands fa-buffer',    labelKey: 'screen_sessions_button_title',   run: (tab) => showScreens(tab) },
  { id: 'cron',      icon: 'fa-solid fa-clock',      labelKey: 'cron_button_title',              run: (tab) => showCrontab(tab) },
  { id: 'monitor',   icon: 'fa-solid fa-gauge-high', labelKey: 'monitor_button_title',           run: (tab) => showMonitor(tab) },
  { id: 'claude',    iconHtml: CLAUDE_ICON_SVG,      labelKey: 'claude_button_title',            run: (tab) => showClaude(tab) },
].filter((a) => panelAvailable(a.id));

// ---------- Navigazione fra i pannelli (frecce nell'intestazione) ----------
// Ordine dei pannelli scorsi dalle frecce ‹ ›: id del pannello → azione che lo apre.
// Il giro è circolare (dall'ultimo si torna al primo).
const PANEL_NAV_ORDER = [
  ['files', 'files'], ['docker', 'docker'], ['images', 'images'], ['databases', 'databases'],
  ['screens', 'screens'], ['crontab', 'cron'], ['monitor', 'monitor'], ['claude', 'claude'],
].filter(([, actionId]) => panelAvailable(actionId));

/** Id del pannello mostrato da un overlay (null per editor, attività db…). */
function panelIdOf(overlay) {
  if (overlay.classList.contains('ll-files')) return 'files';
  if (overlay.classList.contains('mon-overlay')) return 'monitor';
  if (overlay.classList.contains('pg-act')) return null; // sotto-vista dei database
  const id = overlay.dataset.panel;
  return PANEL_NAV_ORDER.some(([p]) => p === id) ? id : null;
}

function goToPanel(tab, from, step) {
  const i = PANEL_NAV_ORDER.findIndex(([p]) => p === from);
  if (i < 0) return;
  const n = PANEL_NAV_ORDER.length;
  const actionId = PANEL_NAV_ORDER[(i + step + n) % n][1];
  const action = TAB_ACTIONS.find((a) => a.id === actionId);
  if (action) action.run(tab);
}

/** Aggiunge le frecce ‹ › a sinistra del titolo del pannello (idempotente). */
function addPanelNav(tab, overlay) {
  const id = panelIdOf(overlay);
  const head = overlay.querySelector(':scope > .ll-head');
  if (!id || !head || head.querySelector(':scope > .pnav')) return;
  const nav = el('span', 'pnav');
  [[-1, 'left', 'panel_prev'], [1, 'right', 'panel_next']].forEach(([step, dir, key]) => {
    const b = el('button', 'pnav-btn');
    b.type = 'button';
    b.innerHTML = `<i class="fa-solid fa-chevron-${dir}"></i>`;
    b.title = i18n.t(key);
    b.addEventListener('click', (e) => { e.stopPropagation(); goToPanel(tab, id, step); });
    nav.appendChild(b);
  });
  head.insertBefore(nav, head.firstChild);
  overlay.classList.add('has-pnav');
}

function buildPane(tab) {
  const pane = el('div', 'pane');
  pane.dataset.id = tab.id;

  // in split view la linguetta della scheda vive qui, sopra il proprio pane
  const tabSlot = el('div', 'pane-tabslot');
  tab.tabSlotEl = tabSlot;

  const toolbar = el('div', 'pane-toolbar');

  // barra fissa di azioni: solo icone, con tooltip sotto al passaggio del mouse
  // (il tooltip riporta anche la scorciatoia da tastiera associata, se c'è)
  const actionsBar = el('div', 'pane-actions');
  for (const a of TAB_ACTIONS) {
    const label = i18n.t(a.labelKey);
    const keys = shortcutFor(a.id);
    const btn = el('button', 'btn-ll tip');
    btn.innerHTML = actionIconHtml(a);
    btn.dataset.tip = keys ? `${label}  ·  ${formatBinding(keys)}` : label;
    btn.setAttribute('aria-label', label);
    btn.addEventListener('click', () => a.run(tab));
    actionsBar.appendChild(btn);
  }

  const srv = el('span', 'srv-name');
  srv.textContent = tab.server.nickname || tab.server.name;
  const cwd = el('span', 'cwd');
  cwd.textContent = tab.cwd;
  tab.cwdEl = cwd;
  toolbar.appendChild(actionsBar);
  toolbar.appendChild(srv);
  toolbar.appendChild(cwd);

  // intestazione visibile solo quando si è dentro uno screen
  const screenBar = el('div', 'screen-bar hidden');
  const sbIcon = el('i', 'fa-brands fa-buffer');
  const sbName = el('span', 'screen-bar-name');
  const sbDetach = el('button', 'screen-bar-detach');
  sbDetach.innerHTML = `<i class="fa-solid fa-right-from-bracket"></i> ${i18n.t('screen_detach_button')}`;
  sbDetach.title = i18n.t('screen_detach_button_title');
  sbDetach.addEventListener('click', () => detachScreen(tab));
  screenBar.appendChild(sbIcon);
  screenBar.appendChild(sbName);
  screenBar.appendChild(sbDetach);
  tab.screenBarEl = screenBar;
  tab.screenBarNameEl = sbName;

  const host = el('div', 'term-host');
  tab.hostEl = host;

  // in split, cliccare su un pane lo rende quello "attivo" (focus tastiera)
  pane.addEventListener('mousedown', () => {
    if (tab.id !== activeTabId && splitOrder().includes(tab.id)) {
      activeTabId = tab.id;
      layout();
    }
  });

  // drop zone per split view (con evidenziazione); vicino ai bordi della
  // finestra ha la precedenza lo snap a metà schermo (vedi setupEdgeSnap)
  pane.addEventListener('dragover', (e) => {
    // voce del file browser o file dal sistema: se ne occupa l'overlay del listing
    if (isEntryDrag(e) || isFileDrag(e)) return;
    e.preventDefault();
    const edge = edgeSide(e);
    showEdgeHint(edge);
    pane.classList.toggle('drop-hint', !edge);
  });
  pane.addEventListener('dragleave', () => pane.classList.remove('drop-hint'));
  pane.addEventListener('drop', (e) => {
    if (isEntryDrag(e) || isFileDrag(e)) return;
    e.preventDefault();
    pane.classList.remove('drop-hint');
    const edge = edgeSide(e);
    showEdgeHint(null);
    const dropped = e.dataTransfer.getData('text/tab');
    if (!dropped) return;
    if (edge) splitToSide(dropped, edge);
    else enableSplit(dropped);
  });

  pane.appendChild(tabSlot);
  pane.appendChild(toolbar);
  pane.appendChild(screenBar);
  pane.appendChild(host);
  $('#panes').appendChild(pane);
  tab.paneEl = pane;

  tab.term.open(host);

  // pannello agganciato a destra: maniglia per la larghezza e terminale che
  // si restringe/allarga quando il pannello compare o si chiude
  const sideGrip = el('div', 'll-side-grip');
  host.appendChild(sideGrip);
  setupSideGripResize(sideGrip, tab);
  // pannello in basso: il terminale riserva sotto di sé lo spazio occupato dal
  // pannello (--ll-dh), così le due aree non si sovrappongono e restano
  // entrambe scorrevoli per intero
  let fitFrame = 0;
  const refit = () => {
    if (fitFrame || !pane.classList.contains('visible')) return;
    fitFrame = requestAnimationFrame(() => {
      fitFrame = 0;
      try { tab.fit.fit(); } catch (_) {}
    });
  };
  let ovH = 0;
  const syncOverlayHeight = () => {
    const ov = host.querySelector(':scope > .ll-overlay');
    const h = ov ? Math.ceil(ov.getBoundingClientRect().height) : 0;
    if (h === ovH) return;
    ovH = h;
    host.style.setProperty('--ll-dh', h + 'px');
    refit();
  };
  const ovResize = new ResizeObserver(syncOverlayHeight);
  let observedOv = null;
  // frecce precedente/successivo nell'intestazione: l'intestazione può essere
  // ridisegnata dopo l'inserimento del pannello (es. Claude), quindi si osservano
  // anche i figli diretti dell'overlay
  const headWatch = new MutationObserver(() => { if (observedOv) addPanelNav(tab, observedOv); });
  new MutationObserver(() => {
    const ov = host.querySelector(':scope > .ll-overlay');
    host.classList.toggle('has-ov', !!ov);
    if (ov !== observedOv) {
      if (observedOv) ovResize.unobserve(observedOv);
      headWatch.disconnect();
      if (ov) { ovResize.observe(ov); headWatch.observe(ov, { childList: true }); addPanelNav(tab, ov); }
      observedOv = ov;
    }
    syncOverlayHeight();
    refit();
  }).observe(host, { childList: true });

  // menu contestuale sul terminale (incolla password)
  host.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    openTermContextMenu(e, tab);
  });
}

/**
 * Tooltip unico per tutti gli elementi con `data-tip`: appare subito sotto
 * l'elemento ed è agganciato al body, così non viene tagliato dai contenitori
 * e resta sempre dentro la finestra (posizione limitata ai bordi).
 */
function setupTooltips() {
  const MARGIN = 6;
  const bubble = el('div', 'tip-bubble hidden');
  document.body.appendChild(bubble);
  let current = null;

  const hide = () => {
    current = null;
    bubble.classList.add('hidden');
  };

  const show = (target) => {
    const text = target.dataset.tip;
    if (!text) return hide();
    current = target;
    bubble.textContent = text;
    bubble.classList.remove('hidden', 'above');

    const r = target.getBoundingClientRect();
    const w = bubble.offsetWidth;
    const h = bubble.offsetHeight;
    // centrato sull'elemento, ma rientrato se sborderebbe a destra/sinistra
    const left = Math.max(MARGIN, Math.min(r.left + r.width / 2 - w / 2, window.innerWidth - w - MARGIN));
    // sotto l'elemento; se non c'è spazio, sopra
    const below = r.bottom + MARGIN;
    const above = below + h > window.innerHeight - MARGIN;
    bubble.classList.toggle('above', above);
    bubble.style.left = `${left}px`;
    bubble.style.top = `${above ? Math.max(MARGIN, r.top - h - MARGIN) : below}px`;
    // la freccia resta puntata al centro dell'elemento anche col tooltip rientrato
    const arrow = Math.min(Math.max(r.left + r.width / 2 - left, 10), w - 10);
    bubble.style.setProperty('--tip-arrow', `${arrow}px`);
  };

  document.addEventListener('mouseover', (e) => {
    const t = e.target.closest ? e.target.closest('[data-tip]') : null;
    if (t === current) return;
    t ? show(t) : hide();
  });
  document.addEventListener('mousedown', hide);
  document.addEventListener('scroll', hide, true);
  window.addEventListener('resize', hide);
  window.addEventListener('blur', hide);
}

function renameTab(id) {
  const tab = tabs.get(id);
  if (!tab) return;
  const titleEl = tab.tabEl.querySelector('.tab-title');
  const original = titleEl.textContent;
  const fallback = tab.server.nickname || tab.server.name;

  // editing inline (Electron non supporta window.prompt)
  titleEl.contentEditable = 'true';
  titleEl.classList.add('editing');
  titleEl.focus();
  // seleziona tutto il testo
  const range = document.createRange();
  range.selectNodeContents(titleEl);
  const sel = window.getSelection();
  sel.removeAllRanges();
  sel.addRange(range);

  let done = false;
  const finish = (commit) => {
    if (done) return;
    done = true;
    titleEl.contentEditable = 'false';
    titleEl.classList.remove('editing');
    const val = titleEl.textContent.trim();
    if (commit) titleEl.textContent = val || fallback;
    else titleEl.textContent = original;
    titleEl.title = titleEl.textContent;
    titleEl.removeEventListener('keydown', onKey);
    titleEl.removeEventListener('blur', onBlur);
  };
  const onKey = (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') { e.preventDefault(); finish(true); }
    else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
  };
  const onBlur = () => finish(true);
  // evita che il click di apertura menu chiuda subito l'editing
  titleEl.addEventListener('keydown', onKey);
  setTimeout(() => titleEl.addEventListener('blur', onBlur), 0);
}

function setActive(id) {
  // selezionare una scheda fuori dallo split chiude lo split e la mostra da sola
  const order = splitOrder();
  if (order.length && !order.includes(id)) {
    splitIds = [];
    splitWeights.clear();
  }
  activeTabId = id;
  layout();
  const tab = tabs.get(id);
  if (tab) setTimeout(() => { tab.fit.fit(); tab.term.focus(); }, 30);
}

/**
 * Passa alla scheda successiva/precedente (scorciatoie da tastiera).
 * In split view il ciclo resta fra i pane affiancati e sposta solo il focus.
 */
function cycleTab(delta) {
  const order = splitOrder();
  const ids = order.length ? order : [...tabs.keys()];
  if (ids.length < 2) return;
  const cur = ids.indexOf(activeTabId);
  const next = ids[((cur < 0 ? 0 : cur) + delta + ids.length) % ids.length];
  if (!order.length) return setActive(next);
  activeTabId = next;
  layout();
  const tab = tabs.get(next);
  if (tab) setTimeout(() => tab.term.focus(), 30);
}

/** Schede realmente affiancate: quelle ancora aperte presenti in splitIds (>= 2). */
function splitOrder() {
  const list = splitIds.filter((id) => tabs.has(id));
  return list.length >= 2 ? list : [];
}

/** Peso flex di un pane nello split (1 se non ancora impostato). */
function weightOf(id) {
  const w = splitWeights.get(id);
  return w > 0 ? w : 1;
}

/** Dispone i pane: solo activeTab, oppure tutte le schede in splitIds
 *  affiancate in orizzontale e ridimensionabili tramite i divider. */
function layout() {
  const panes = $('#panes');
  // rimuovi eventuali divider della disposizione precedente
  panes.querySelectorAll('.split-divider').forEach((d) => d.remove());

  const order = splitOrder();
  splitIds = order; // normalizza (scarta le schede chiuse)
  // il pulsante nella barra resta evidenziato mentre lo split è attivo
  const splitBtn = $('#btn-split');
  if (splitBtn) splitBtn.classList.toggle('active', order.length > 1);
  const shown = order.length ? order : (activeTabId ? [activeTabId] : []);
  // lo split deve includere la scheda attiva: altrimenti l'attiva diventa la prima mostrata
  if (order.length && !order.includes(activeTabId)) activeTabId = order[0];

  tabs.forEach((tab) => {
    const visible = shown.includes(tab.id);
    tab.paneEl.classList.toggle('visible', visible);
    tab.paneEl.style.flex = '';
    tab.paneEl.style.order = '';
  });

  // aggiorna stato schede: tutte quelle affiancate risultano "attive".
  // In split, la linguetta si sposta sopra il proprio pane (così ne segue
  // larghezza e posizione anche durante il resize); le altre restano in barra.
  const tabbar = $('#tabs');
  tabs.forEach((tab) => {
    const inSplit = order.includes(tab.id);
    tab.tabEl.classList.toggle('active', shown.includes(tab.id));
    tab.tabEl.classList.toggle('focused', tab.id === activeTabId && order.length > 1);
    tab.tabEl.classList.toggle('docked', inSplit);
    tab.tabEl.querySelector('.dot').classList.toggle('dead', tab.dead);
    const host = inSplit ? tab.tabSlotEl : tabbar;
    if (tab.tabEl.parentElement !== host) host.appendChild(tab.tabEl);
    else if (!inSplit) tabbar.appendChild(tab.tabEl); // mantiene l'ordine di apertura
  });

  // ordine visivo esplicito (indipendente dall'ordine nel DOM):
  // pane | divider | pane | divider | pane …
  order.forEach((id, i) => {
    const pane = tabs.get(id).paneEl;
    pane.style.flex = weightOf(id);
    pane.style.order = String(i * 2 + 1);
    if (i < order.length - 1) {
      const divider = el('div', 'split-divider');
      divider.style.order = String(i * 2 + 2);
      panes.appendChild(divider);
      setupDividerDrag(divider, id, order[i + 1]);
    }
  });

  applyDock();
  setTimeout(fitAll, 30);
}

/** Imposta lo split sull'elenco di schede dato (in ordine sinistra→destra). */
function setSplit(ids, { silent = false } = {}) {
  const list = [...new Set(ids.filter((id) => tabs.has(id)))];
  if (list.length < 2) {
    splitIds = [];
    splitWeights.clear();
    layout();
    if (!silent) toast(i18n.t('split_view_closed'));
    return;
  }
  splitIds = list;
  // conserva i pesi già impostati (utile nei riordini), 1 per le nuove sezioni
  splitWeights = new Map(list.map((id) => [id, weightOf(id)]));
  if (!list.includes(activeTabId)) activeTabId = list[0];
  layout();
  if (!silent) toast(i18n.t('split_view_active', { count: list.length }));
}

/** Aggiunge una scheda allo split esistente (o ne crea uno con l'attiva). */
function enableSplit(secondId) {
  if (!tabs.has(secondId)) return;
  const order = splitOrder();
  if (order.length) {
    if (order.includes(secondId)) return;
    setSplit([...order, secondId]);
  } else {
    if (secondId === activeTabId) return;
    setSplit([activeTabId, secondId]);
  }
}

/** Attiva/disattiva lo split dal pulsante ⫿: se attivo lo chiude,
 *  altrimenti affianca in orizzontale tutte le schede aperte. */
function toggleSplit(tabId) {
  if (splitOrder().length) {
    setSplit([]);
    return;
  }
  if (tabId !== activeTabId) setActive(tabId);
  if (tabs.size < 2) return toast(i18n.t('split_min_2_tabs'), true);
  setSplit([...tabs.keys()]);
}

/** Assegna alla scheda la metà destra/sinistra dello schermo (drag verso il
 *  bordo della finestra): le altre schede restano tutte visibili e si
 *  spartiscono la metà opposta. */
function splitToSide(id, side) {
  if (!tabs.has(id)) return;
  if (tabs.size < 2) return toast(i18n.t('split_min_2_tabs'), true);
  // se non si è già in split, affianca tutte le schede aperte
  const base = splitOrder().length ? splitOrder() : [...tabs.keys()];
  const rest = base.filter((k) => k !== id);
  if (!rest.length) return toast(i18n.t('split_min_2_tabs'), true);
  setSplit(side === 'left' ? [id, ...rest] : [...rest, id], { silent: true });
  // metà schermo alla scheda trascinata, l'altra metà divisa fra le rimanenti
  splitWeights.set(id, 0.5);
  rest.forEach((k) => splitWeights.set(k, 0.5 / rest.length));
  layout();
  setActive(id);
  toast(i18n.t(side === 'left' ? 'split_view_left' : 'split_view_right'));
}

// ---------------------------------------------------------------------------
// SNAP AI BORDI: trascinando una scheda verso il bordo destro/sinistro della
// finestra, quella scheda viene mostrata nella metà corrispondente.
// ---------------------------------------------------------------------------

const EDGE_SNAP_PX = 90; // larghezza della zona sensibile ai bordi

/** 'left' | 'right' | null in base alla vicinanza al bordo della finestra. */
function edgeSide(e) {
  const w = window.innerWidth;
  if (e.clientX <= EDGE_SNAP_PX) return 'left';
  if (e.clientX >= w - EDGE_SNAP_PX) return 'right';
  return null;
}

/** Mostra/nasconde l'anteprima della metà schermo di destinazione. */
function showEdgeHint(side) {
  const hint = $('#edge-hint');
  if (!hint) return;
  hint.removeAttribute('style'); // eventuale posizione lasciata da showDockHint
  hint.classList.toggle('hidden', !side);
  hint.classList.toggle('right', side === 'right');
}

/** Collega le zone di snap sul contenitore del terminale (bordi finestra). */
function setupEdgeSnap() {
  const view = $('#terminal-view');
  view.addEventListener('dragover', (e) => {
    if (isEntryDrag(e) || isFileDrag(e)) return; // il drag&drop di file non sposta le schede
    const side = edgeSide(e);
    if (side) e.preventDefault();
    showEdgeHint(side);
  });
  view.addEventListener('drop', (e) => {
    if (isEntryDrag(e) || isFileDrag(e)) return;
    const side = edgeSide(e);
    showEdgeHint(null);
    if (!side) return;
    e.preventDefault();
    const dropped = e.dataTransfer.getData('text/tab');
    if (dropped) splitToSide(dropped, side);
  });
  view.addEventListener('dragleave', (e) => {
    if (!e.relatedTarget) showEdgeHint(null); // uscita dalla finestra
  });
  document.addEventListener('dragend', () => { showEdgeHint(null); clearDropHints(); });
}

/** Trascinamento di un divider: ridistribuisce lo spazio fra i due pane adiacenti. */
function setupDividerDrag(divider, leftId, rightId) {
  divider.addEventListener('mousedown', (e) => {
    e.preventDefault();
    const leftPane = tabs.get(leftId).paneEl;
    const rightPane = tabs.get(rightId).paneEl;
    // lo spazio (e il peso) da ripartire riguarda solo la coppia adiacente
    const startLeft = leftPane.getBoundingClientRect();
    const startRight = rightPane.getBoundingClientRect();
    const span = startLeft.width + startRight.width;
    const pairWeight = weightOf(leftId) + weightOf(rightId);
    if (span <= 0) return;
    const onMove = (ev) => {
      let r = (ev.clientX - startLeft.left) / span;
      r = Math.max(0.15, Math.min(0.85, r));
      const wl = pairWeight * r;
      splitWeights.set(leftId, wl);
      splitWeights.set(rightId, pairWeight - wl);
      leftPane.style.flex = wl;
      rightPane.style.flex = pairWeight - wl;
    };
    const onUp = () => {
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
      fitAll();
    };
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  });
}

function fitAll() {
  tabs.forEach((tab) => {
    if (tab.paneEl.classList.contains('visible')) {
      try { tab.fit.fit(); } catch (_) {}
    }
  });
}

async function closeTab(id) {
  const tab = tabs.get(id);
  if (!tab) return;
  // se era in corso un ripristino va fermato prima di chiudere la sessione
  stopReconnect(tab);
  stopClaude(tab);
  await window.api.disconnect(id);
  tab.term.dispose();
  tab.paneEl.remove();
  tab.tabEl.remove();
  tabs.delete(id);
  // se era in ripristino non deve più contare nella fascia di rete
  updateNetBanner();
  invalidateListing(id);
  splitIds = splitIds.filter((s) => s !== id);
  splitWeights.delete(id);
  if (activeTabId === id) {
    const next = tabs.keys().next();
    activeTabId = next.done ? null : next.value;
  }
  if (tabs.size === 0) showView('config');
  else layout();
}


// ============================================================================
// LISTING STRUTTURATO ("ll" cliccabile)
// ============================================================================

// Cache dei listing, chiave `${tab.id}\u0000${dir}` -> { cwd, entries, sig }.
// Serve al disegno immediato (stale-while-revalidate): si mostra subito l'ultimo
// contenuto noto e lo si aggiorna quando arriva la risposta SFTP.
const listingCache = new Map();
const LISTING_CACHE_MAX = 80; // cartelle tenute in memoria per tutte le schede
const listingKey = (tabId, dir) => tabId + '\u0000' + dir;

/** Firma del contenuto di una cartella: se non cambia si evita di ridisegnare. */
function listingSig(res) {
  return res.cwd + '\u0002' + res.entries
    .map((e) => `${e.name}\u0001${e.size}\u0001${e.mtime}\u0001${e.mode}`)
    .join('\u0002');
}

function cacheListing(tabId, dir, res) {
  listingCache.set(listingKey(tabId, dir), res);
  // tetto alla memoria: la Map conserva l'ordine di inserimento, si scarta la più vecchia
  while (listingCache.size > LISTING_CACHE_MAX) {
    listingCache.delete(listingCache.keys().next().value);
  }
}

/** Scarta la cache di una scheda: una singola cartella, oppure tutte. */
function invalidateListing(tabId, dir) {
  if (dir) return void listingCache.delete(listingKey(tabId, dir));
  const prefix = tabId + '\u0000';
  for (const k of [...listingCache.keys()]) {
    if (k.startsWith(prefix)) listingCache.delete(k);
  }
}

/** Spegne l'indicatore di caricamento sul file browser attualmente a schermo. */
function stopListingSpinner(tab) {
  const ov = tab.hostEl.querySelector('.ll-overlay.ll-files');
  if (ov) ov.classList.remove('ll-loading');
}

/**
 * Apre o aggiorna il file browser sulla cartella `dir`.
 *
 * Mostra subito qualcosa senza aspettare la rete: il contenuto in cache se c'è,
 * altrimenti uno scheletro; se a schermo c'è già il listing della stessa
 * cartella lo lascia in piedi e accende solo lo spinner. Il contenuto viene
 * sostituito quando arriva la risposta SFTP (e non viene ridisegnato affatto se
 * la cartella è identica a quella già mostrata).
 *
 * `opts.fresh` salta la cache: da usare dopo aver modificato la cartella
 * (creazione, cancellazione, copia, chmod, upload).
 */
async function showListing(tab, dir, opts = {}) {
  const target = dir || tab.cwd;
  // ogni richiesta ha un numero progressivo: se ne parte una più recente
  // (navigazione rapida fra cartelle) la risposta arretrata viene scartata
  const seq = bumpOverlaySeq(tab);

  if (opts.fresh) invalidateListing(tab.id, target);
  const cached = listingCache.get(listingKey(tab.id, target));
  const current = tab.hostEl.querySelector('.ll-overlay.ll-files');
  let skeleton = false;

  // cronologia delle cartelle per il tasto "indietro" del mouse: si registra
  // la cartella che si sta lasciando; un'apertura da zero del browser riparte
  // da capo (tranne quando si rientra dall'editor)
  if (!opts.back) {
    if (current && tab.llDir && tab.llDir !== target) {
      tab.llHist = (tab.llHist || []).concat(tab.llDir).slice(-50);
    } else if (!current && !opts.keepHistory) {
      tab.llHist = [];
    }
  }

  if (cached) renderListing(tab, cached, true);
  else if (current && tab.llDir === target) current.classList.add('ll-loading');
  else { renderListingSkeleton(tab, target); skeleton = true; }

  let res;
  try {
    res = await window.api.listDir(tab.id, target);
  } catch (e) {
    if (seq === tab.ovSeq) {
      // se non c'era nulla da mostrare togli lo scheletro, altrimenti resta il contenuto vecchio
      if (skeleton) { const ov = tab.hostEl.querySelector('.ll-overlay.ll-files'); if (ov) ov.remove(); }
      else stopListingSpinner(tab);
    }
    return toast(i18n.t('listing_error', { error: e.message }), true);
  }
  if (seq !== tab.ovSeq) return; // sorpassata da una richiesta più recente

  res.sig = listingSig(res);
  cacheListing(tab.id, res.cwd, res);
  if (target !== res.cwd) cacheListing(tab.id, target, res);

  tab.cwd = res.cwd;
  if (tab.cwdEl) tab.cwdEl.textContent = res.cwd;

  // già a schermo e identico: niente da ridisegnare, basta spegnere lo spinner
  if (cached && cached.sig === res.sig && tab.llDir === res.cwd) return stopListingSpinner(tab);
  renderListing(tab, res);
}

/** Naviga il file browser in `target`, allineando anche la shell con una `cd`. */
function browseTo(tab, target, opts = {}) {
  termWrite(tab, `cd ${shQuote(target)}\r`);
  tab.cwd = target;
  if (tab.cwdEl) tab.cwdEl.textContent = target;
  // il listing usa un percorso assoluto via SFTP: non dipende dalla `cd`
  // sulla shell, quindi parte subito in parallelo senza attese fisse
  showListing(tab, target, opts);
}

/**
 * Tasto "indietro" del mouse: torna alla vista precedente.
 * - impostazioni -> vista da cui sono state aperte
 * - editor -> file browser da cui è stato aperto (chiede conferma se ci sono modifiche)
 * - file browser -> cartella visitata in precedenza (o la cartella superiore)
 */
function navigateBack() {
  if ($('#settings-view').classList.contains('active')) {
    $('#btn-settings-back').click();
    return;
  }
  if (!$('#terminal-view').classList.contains('active')) return;
  const tab = tabs.get(activeTabId);
  if (!tab) return;
  const ov = tab.hostEl.querySelector('.ll-overlay');
  if (!ov) return;
  if (typeof ov.goBack === 'function') { ov.goBack(); return; }
  if (ov.classList.contains('ll-files')) {
    const cur = tab.llDir || tab.cwd;
    const prev = (tab.llHist && tab.llHist.length) ? tab.llHist.pop() : parentPath(cur);
    if (prev && prev !== cur) browseTo(tab, prev, { back: true });
  }
}

/** Contenitore dell'overlay file browser: maniglia di resize e altezza salvata. */
function beginListingOverlay(tab, loading) {
  const overlay = el('div', 'll-overlay ll-files' + (loading ? ' ll-loading' : ''));
  // maniglia di ridimensionamento verticale in cima al pannello
  const grip = el('div', 'll-resize');
  overlay.appendChild(grip);
  setupOverlayResize(grip, overlay, tab);
  // ripristina l'altezza scelta in precedenza (per questa scheda)
  if (tab.llHeight) { overlay.style.height = tab.llHeight + 'px'; overlay.style.maxHeight = 'none'; }
  return overlay;
}

/** Sostituisce l'overlay a schermo, conservando lo scroll se è la stessa cartella. */
function endListingOverlay(tab, overlay, dir) {
  const old = tab.hostEl.querySelector('.ll-overlay');
  const keepScroll = old && old.classList.contains('ll-files') && tab.llDir === dir;
  const scroll = keepScroll ? old.scrollTop : 0;
  if (old) old.remove();
  tab.hostEl.appendChild(overlay);
  if (scroll) overlay.scrollTop = scroll;
  tab.llDir = dir;
}

/**
 * Sostituisce l'overlay a schermo con `overlay`, conservando la posizione di
 * scroll quando si sta ridisegnando lo stesso pannello (es. dopo un'operazione
 * sul crontab): i dati si aggiornano ma la vista resta dov'era.
 */
function swapPanelOverlay(tab, overlay) {
  const old = tab.hostEl.querySelector('.ll-overlay');
  const same = old && old.dataset.panel && old.dataset.panel === overlay.dataset.panel;
  const scroll = same ? old.scrollTop : 0;
  if (old) old.remove();
  tab.hostEl.appendChild(overlay);
  if (scroll) overlay.scrollTop = scroll;
}

/** Intestazione del file browser. `count` a null = cartella non ancora letta. */
function makeListingHead(tab, cwd, count, overlay) {
  const head = el('div', 'll-head');
  const info = el('span');
  info.innerHTML = count === null
    ? `<i class="fa-solid fa-folder-open"></i> ${escapeHtml(cwd)}`
    : i18n.t('listing_folder_info', { path: escapeHtml(cwd), count: count });
  const actions = el('span', 'll-head-actions');
  // visibile solo mentre l'overlay ha la classe .ll-loading
  const spin = el('span', 'll-spin');
  spin.innerHTML = '<i class="fa-solid fa-circle-notch fa-spin"></i>';
  const searchBtn = el('button');
  searchBtn.innerHTML = '<i class="fa-solid fa-magnifying-glass"></i>';
  searchBtn.title = i18n.t('search_folder');
  searchBtn.addEventListener('click', () => toggleSearch(tab, cwd, overlay));
  const closeBtn = el('button');
  closeBtn.innerHTML = '<i class="fa-solid fa-xmark"></i>';
  closeBtn.title = 'Chiudi';
  // il numero di richiesta avanza: una lettura ancora in volo non riapre il pannello
  closeBtn.addEventListener('click', () => { bumpOverlaySeq(tab); overlay.remove(); });
  actions.appendChild(spin);
  actions.appendChild(searchBtn);
  actions.appendChild(closeBtn);
  head.appendChild(info);
  head.appendChild(actions);
  return head;
}

/** Disegna il contenuto della cartella. `loading` = dati dalla cache, in attesa di conferma. */
function renderListing(tab, res, loading = false) {
  syncSelection(tab, res);
  const overlay = beginListingOverlay(tab, loading);
  overlay.appendChild(makeListingHead(tab, res.cwd, res.entries.length, overlay));
  setupListingDrop(tab, overlay, res.cwd);
  // clic sullo sfondo del pannello: azzera la selezione
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) clearSelection(tab);
  });

  // voce per risalire
  const up = makeEntry(tab, { name: '..', isDir: true, isLink: false, size: 0 }, res.cwd);
  overlay.appendChild(up);

  res.entries.forEach((entry) => {
    if (entry.name === '.' || entry.name === '..') return;
    overlay.appendChild(makeEntry(tab, entry, res.cwd));
  });

  endListingOverlay(tab, overlay, res.cwd);
  refreshSelBar(tab);
}

/** Scheletro mostrato subito quando la cartella non è in cache. */
function renderListingSkeleton(tab, dir) {
  const overlay = beginListingOverlay(tab, true);
  overlay.appendChild(makeListingHead(tab, dir, null, overlay));
  for (let i = 0; i < 8; i++) overlay.appendChild(el('div', 'll-skeleton'));
  endListingOverlay(tab, overlay, dir);
}

/**
 * Numero progressivo condiviso da tutti i pannelli in fondo alla scheda.
 * Ogni apertura lo fa avanzare: la risposta di una lettura ancora in volo trova
 * un numero diverso e viene scartata, così un pannello chiuso (o sostituito da
 * un altro) non ricompare più a sorpresa.
 */
function bumpOverlaySeq(tab) {
  return tab.ovSeq = (tab.ovSeq || 0) + 1;
}

/**
 * Apre subito il pannello, senza aspettare la rete: mostra il messaggio di
 * attesa (es. "Lettura container Docker…") con lo spinner che gira e qualche
 * riga segnaposto. Chi chiama sostituisce l'overlay quando arrivano i dati.
 *
 * Restituisce `alive()` (vero se nel frattempo nessuno ha aperto o chiuso altro)
 * e `remove()` per togliere il segnaposto in caso di errore.
 */
function openPendingOverlay(tab, message, opts = {}) {
  const { cls = 'docker-overlay', panel = null } = opts;
  const seq = bumpOverlaySeq(tab);
  const old = tab.hostEl.querySelector('.ll-overlay');

  // aggiornamento dello stesso pannello (pulsante "Aggiorna"): il contenuto
  // resta a schermo, si accende solo lo spinner nell'intestazione
  if (old && panel && old.dataset.panel === panel) {
    const acts = old.querySelector('.ll-head-actions');
    let spin = acts && acts.querySelector('.ov-spin');
    if (acts && !spin) {
      spin = el('span', 'ov-spin');
      spin.innerHTML = '<i class="fa-solid fa-circle-notch fa-spin"></i>';
      acts.insertBefore(spin, acts.firstChild);
    }
    return {
      alive: () => tab.ovSeq === seq,
      remove: () => { if (tab.ovSeq === seq && spin) spin.remove(); },
    };
  }

  if (old) old.remove();

  const overlay = el('div', 'll-overlay ov-pending ' + cls);
  if (panel) overlay.dataset.panel = panel; // frecce ‹ › già attive durante il caricamento
  const grip = el('div', 'll-resize');
  overlay.appendChild(grip);
  setupOverlayResize(grip, overlay, tab);
  if (tab.llHeight) { overlay.style.height = tab.llHeight + 'px'; overlay.style.maxHeight = 'none'; }

  const head = el('div', 'll-head');
  const info = el('span');
  info.innerHTML = `<i class="fa-solid fa-circle-notch fa-spin"></i> ${escapeHtml(message)}`;
  const actions = el('span', 'll-head-actions');
  const closeBtn = el('button');
  closeBtn.innerHTML = '<i class="fa-solid fa-xmark"></i>';
  closeBtn.title = i18n.t('tf_close');
  // il numero avanza: la lettura in corso non riaprirà il pannello
  closeBtn.addEventListener('click', () => { bumpOverlaySeq(tab); overlay.remove(); });
  actions.appendChild(closeBtn);
  head.appendChild(info);
  head.appendChild(actions);
  overlay.appendChild(head);

  for (let i = 0; i < 6; i++) overlay.appendChild(el('div', 'll-skeleton'));

  tab.hostEl.appendChild(overlay);
  return {
    alive: () => tab.ovSeq === seq,
    remove: () => { if (tab.ovSeq === seq) overlay.remove(); },
  };
}

/** True se il pannello è agganciato a destra (scelta salvata e vista singola, non split). */
function isDockRight() {
  return llDock === 'right' && !splitOrder().length;
}

/** Applica la posizione del pannello ai pane (chiamata da layout()). */
function applyDock() {
  const panes = $('#panes');
  if (!panes) return;
  panes.classList.toggle('dock-right', isDockRight());
  if (llDockWidth) panes.style.setProperty('--ll-w', llDockWidth + 'px');
  else panes.style.removeProperty('--ll-w');
}

/** Cambia la posizione del pannello e ridimensiona terminali ed editor. */
function setDock(side) {
  llDock = side === 'right' ? 'right' : 'bottom';
  try { localStorage.setItem(LL_DOCK_KEY, llDock); } catch (_) {}
  applyDock();
  // il resize della finestra rifà il fit dei terminali e il refresh di CodeMirror
  setTimeout(() => window.dispatchEvent(new Event('resize')), 30);
}

/** Larghezza effettiva (px) del pannello agganciato a destra in un host largo `hostW`. */
function dockWidthPx(hostW) {
  return Math.min(llDockWidth || hostW * 0.4, hostW - 160);
}

/**
 * Anteprima della posizione di destinazione mentre si trascina la maniglia:
 * riusa il riquadro #edge-hint, posizionato sull'area che il pannello occuperà.
 */
function showDockHint(target, hostRect, tab) {
  const hint = $('#edge-hint');
  if (!hint) return;
  if (!target) {
    hint.classList.add('hidden');
    hint.removeAttribute('style');
    return;
  }
  const view = $('#terminal-view').getBoundingClientRect();
  let r;
  if (target === 'right') {
    const w = dockWidthPx(hostRect.width);
    r = { left: hostRect.right - w, top: hostRect.top, width: w, height: hostRect.height };
  } else {
    const h = Math.min(tab.llHeight || hostRect.height * 0.55, hostRect.height - 30);
    r = { left: hostRect.left, top: hostRect.bottom - h, width: hostRect.width, height: h };
  }
  hint.classList.remove('hidden', 'right');
  Object.assign(hint.style, {
    left: `${r.left - view.left}px`, top: `${r.top - view.top}px`,
    width: `${r.width}px`, height: `${r.height}px`, right: 'auto', bottom: 'auto',
  });
}

/**
 * Maniglia in cima al pannello. In basso: trascinata ridimensiona l'altezza;
 * portata sul bordo destro (solo a schermo intero) aggancia il pannello a lato.
 * Agganciato a destra: trascinata sul bordo inferiore lo riporta in basso.
 */
function setupOverlayResize(grip, overlay, tab) {
  grip.addEventListener('mouseenter', () => {
    grip.title = splitOrder().length ? ''
      : i18n.t(isDockRight() ? 'll_dock_grip_right' : 'll_dock_grip_bottom');
  });
  grip.addEventListener('mousedown', (e) => {
    e.preventDefault();
    const docked = isDockRight();
    const canDock = !splitOrder().length;
    const startY = e.clientY;
    const startH = overlay.getBoundingClientRect().height;
    const prevH = tab.llHeight;
    const prevStyle = { height: overlay.style.height, maxHeight: overlay.style.maxHeight };
    const hostRect = tab.hostEl.getBoundingClientRect();
    let target = null;
    if (!docked) overlay.style.maxHeight = 'none';
    const onMove = (ev) => {
      target = null;
      if (canDock) {
        if (!docked && ev.clientX >= hostRect.right - EDGE_SNAP_PX) target = 'right';
        else if (docked && ev.clientY >= hostRect.bottom - EDGE_SNAP_PX) target = 'bottom';
      }
      showDockHint(target, hostRect, tab);
      if (docked || target) return;
      // trascinando verso l'alto il pannello si espande
      let h = startH + (startY - ev.clientY);
      h = Math.max(80, Math.min(hostRect.height - 30, h));
      overlay.style.height = h + 'px';
      tab.llHeight = h;
    };
    const onUp = () => {
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
      showDockHint(null);
      if (!target) return;
      if (target === 'right') {
        // lo spostamento verso il bordo non deve alterare l'altezza scelta in basso
        tab.llHeight = prevH;
        overlay.style.height = prevStyle.height;
        overlay.style.maxHeight = prevStyle.maxHeight;
      }
      setDock(target);
    };
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  });
}

/** Maniglia sul bordo sinistro del pannello agganciato a destra: ne regola la larghezza. */
function setupSideGripResize(grip, tab) {
  grip.addEventListener('mousedown', (e) => {
    e.preventDefault();
    const hostRect = tab.hostEl.getBoundingClientRect();
    const panes = $('#panes');
    let frame = 0;
    grip.classList.add('dragging');
    const onMove = (ev) => {
      llDockWidth = Math.round(Math.max(220, Math.min(hostRect.width - 160, hostRect.right - ev.clientX)));
      panes.style.setProperty('--ll-w', llDockWidth + 'px');
      if (!frame) {
        frame = requestAnimationFrame(() => {
          frame = 0;
          try { tab.fit.fit(); } catch (_) {}
        });
      }
    };
    const onUp = () => {
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
      grip.classList.remove('dragging');
      try { localStorage.setItem(LL_DOCK_WIDTH_KEY, String(llDockWidth)); } catch (_) {}
      window.dispatchEvent(new Event('resize'));
    };
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  });
}

/** Mostra/nasconde una barra di ricerca che lancia un grep nella cartella `cwd`. */
function toggleSearch(tab, cwd, overlay) {
  const existing = overlay.querySelector('.ll-search');
  if (existing) { existing.remove(); return; }

  const bar = el('div', 'll-search');
  const icon = el('i', 'fa-solid fa-magnifying-glass');
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'search-input';
  input.placeholder = i18n.t('search_placeholder');
  bar.appendChild(icon);
  bar.appendChild(input);

  // subito sotto l'intestazione
  overlay.insertBefore(bar, overlay.children[1] || null);
  input.focus();

  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Escape') { e.preventDefault(); bar.remove(); }
    else if (e.key === 'Enter') {
      e.preventDefault();
      const text = input.value.trim();
      if (!text) return;
      // grep ricorsivo, case-insensitive, con numero di riga, nella cartella corrente
      // (il file browser resta aperto)
      termWrite(tab, `grep -rni ${shQuote(text)} ${shQuote(cwd)}\r`);
    }
  });
}

/**
 * Riga di input mostrata in cima al file browser. La usano la creazione di file
 * e cartelle e la scelta del nome dell'archivio da comprimere.
 * `opts`: { icon, placeholder, value, selectTo, onOk(nome) }
 */
function promptRow(tab, cwd, opts) {
  const overlay = tab.hostEl.querySelector('.ll-overlay');
  if (!overlay) return showListing(tab, cwd).then(() => promptRow(tab, cwd, opts));

  // rimuovi eventuale riga di input già presente
  const existing = overlay.querySelector('.ll-newfile');
  if (existing) existing.remove();

  const row = el('div', 'll-entry ll-newfile');
  const ico = el('span', 'ico');
  ico.innerHTML = `<i class="${opts.icon}"></i>`;
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'newfile-input';
  input.placeholder = opts.placeholder || '';
  if (opts.value) input.value = opts.value;
  row.appendChild(ico);
  row.appendChild(input);

  // subito sotto l'intestazione
  const head = overlay.querySelector('.ll-head');
  if (head) head.insertAdjacentElement('afterend', row);
  else overlay.insertBefore(row, overlay.children[1] || null);
  input.focus();
  // col nome già proposto si seleziona la parte da cambiare (senza estensione)
  if (opts.value) input.setSelectionRange(0, opts.selectTo == null ? opts.value.length : opts.selectTo);

  let done = false;
  const cleanup = () => { if (!done) { done = true; row.remove(); } };
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Escape') { e.preventDefault(); cleanup(); }
    else if (e.key === 'Enter') {
      e.preventDefault();
      const value = input.value.trim();
      if (!value) return cleanup();
      cleanup();
      opts.onOk(value);
    }
  });
  input.addEventListener('blur', cleanup);
}

/** Crea un file vuoto nella cartella `cwd`. */
function newFilePrompt(tab, cwd) {
  return promptRow(tab, cwd, {
    icon: 'fa-solid fa-file-pen',
    placeholder: i18n.t('newfile_placeholder'),
    onOk: async (name) => {
      if (!validName(name)) return;
      try {
        await window.api.createFile(tab.id, joinPath(cwd, name));
        toast(i18n.t('newfile_created', { name: name }));
        showListing(tab, cwd, { fresh: true });
      } catch (err) { toast(i18n.t('generic_error', { error: err.message }), true); }
    },
  });
}

/** Crea una cartella nella cartella `cwd`. */
function newFolderPrompt(tab, cwd) {
  return promptRow(tab, cwd, {
    icon: 'fa-solid fa-folder-plus',
    placeholder: i18n.t('newfolder_placeholder'),
    onOk: async (name) => {
      if (!validName(name)) return;
      try {
        await window.api.mkdir(tab.id, joinPath(cwd, name));
        toast(i18n.t('newfolder_created', { name: name }));
        showListing(tab, cwd, { fresh: true });
      } catch (err) { toast(i18n.t('generic_error', { error: err.message }), true); }
    },
  });
}

/** Nome utilizzabile per un file/cartella: senza slash e diverso da "." e "..". */
function validName(name) {
  if (!name || name.includes('/') || name === '.' || name === '..') {
    toast(i18n.t('name_invalid'), true);
    return false;
  }
  return true;
}

/**
 * Rinomina in linea: al posto del nome compare un input con il nome corrente
 * (esteso selezionato senza l'estensione, come nei file manager).
 */
function renameEntryPrompt(tab, entry, fullPath, cwd, row) {
  const overlay = tab.hostEl.querySelector('.ll-overlay.ll-files');
  if (!overlay) return;
  const target = row && row.isConnected
    ? row
    : overlay.querySelector(`.ll-entry[data-name="${cssEscape(entry.name)}"]`);
  if (!target || target.querySelector('.rename-input')) return;
  const nm = target.querySelector('.nm');
  if (!nm) return;

  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'newfile-input rename-input';
  input.value = entry.name;
  nm.style.display = 'none';
  nm.insertAdjacentElement('afterend', input);
  input.focus();
  const dot = entry.isDir ? -1 : entry.name.lastIndexOf('.');
  input.setSelectionRange(0, dot > 0 ? dot : entry.name.length);

  let done = false;
  const cleanup = () => {
    if (done) return;
    done = true;
    input.remove();
    nm.style.display = '';
  };
  input.addEventListener('click', (e) => e.stopPropagation());
  input.addEventListener('keydown', async (e) => {
    e.stopPropagation();
    if (e.key === 'Escape') { e.preventDefault(); cleanup(); return; }
    if (e.key !== 'Enter') return;
    e.preventDefault();
    const name = input.value.trim();
    if (!name || name === entry.name) return cleanup();
    cleanup();
    if (!validName(name)) return;
    try {
      await window.api.rename(tab.id, fullPath, joinPath(cwd, name));
      toast(i18n.t('renamed', { from: entry.name, to: name }));
      showListing(tab, cwd, { fresh: true });
    } catch (err) { toast(i18n.t('generic_error', { error: err.message }), true); }
  });
  input.addEventListener('blur', cleanup);
}

function makeEntry(tab, entry, cwd) {
  const row = el('div', 'll-entry' + (entry.isDir ? ' dir' : '') + (entry.isLink ? ' link' : '')
    + (entry.isExec ? ' exec' : ''));
  const ico = el('span', 'ico');
  ico.innerHTML = entry.isDir
    ? '<i class="fa-solid fa-folder"></i>'
    : entry.isLink ? '<i class="fa-solid fa-link"></i>'
    : entry.isExec ? '<i class="fa-solid fa-gears"></i>'
    : '<i class="fa-solid fa-file"></i>';
  const nm = el('span', 'nm');
  nm.textContent = entry.name;
  const fullPath = joinPath(cwd, entry.name);
  const sz = el('span', 'sz');
  // le cartelle non hanno una dimensione propria: si mostra quella calcolata a
  // richiesta con "Calcola dimensione" (tenuta in cache finché la scheda vive)
  sz.textContent = entry.isDir ? cachedDirSize(tab, fullPath) : humanSize(entry.size);
  row.appendChild(ico);
  row.appendChild(nm);
  row.appendChild(sz);

  // la voce ".." serve solo a risalire: non è selezionabile né trascinabile
  const selectable = entry.name !== '..';
  if (selectable) {
    row.dataset.name = entry.name;
    if (tab.sel && tab.sel.has(entry.name)) row.classList.add('selected');
    if (isCutPath(fullPath)) row.classList.add('cut');
  }

  // drag&drop fra file browser: ogni voce si può trascinare (tranne ".."), le
  // cartelle sono anche bersaglio di drop
  if (selectable && feature('files.dragdrop')) setupEntryDrag(row, tab, entry, fullPath, cwd);
  if (entry.isDir) row.dataset.dropDir = entry.name === '..' ? parentPath(cwd) : fullPath;

  // clic sulla riga: selezione singola, a interruttore con cmd/ctrl, a
  // intervallo con shift
  if (selectable) {
    row.addEventListener('click', (e) => {
      // sul nome di una cartella il clic semplice naviga: lì si seleziona solo
      // con un modificatore premuto
      if (entry.isDir && e.target.closest('.nm') && !(e.metaKey || e.ctrlKey || e.shiftKey)) return;
      selectOnClick(tab, entry, row, e);
    });
  }

  // click su cartella -> cd
  if (entry.isDir) {
    nm.addEventListener('click', (e) => {
      if (e.metaKey || e.ctrlKey || e.shiftKey) return; // selezione, non navigazione
      browseTo(tab, entry.name === '..' ? parentPath(cwd) : fullPath);
    });
  } else {
    // doppio clic su file: comportamento scelto nelle impostazioni
    // ("view" = cat nel terminale, il file browser resta aperto; "edit" = editor integrato)
    row.addEventListener('dblclick', () => {
      if (getDblClickAction() === 'edit' && feature('files.edit')) openEmbeddedEditor(tab, entry, fullPath);
      else termWrite(tab, `cat ${shQuote(fullPath)}\r`);
    });
  }

  // menu contestuale su file/cartella
  row.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    e.stopPropagation();
    openEntryContextMenu(e, tab, entry, fullPath, cwd, row);
  });

  return row;
}

// ---------------------------------------------------------------------------
// SELEZIONE MULTIPLA NEL FILE BROWSER
// La selezione vive sulla scheda (`tab.sel`, insieme di nomi) e vale per una
// sola cartella (`tab.selDir`): cambiando cartella si azzera. Le azioni di
// gruppo stanno nella barra sotto l'intestazione e nel menu contestuale.
// ---------------------------------------------------------------------------

/**
 * Allinea la selezione al contenuto appena letto: azzera se la cartella è
 * cambiata, altrimenti scarta i nomi che non esistono più (file cancellati o
 * rinominati da altri).
 */
function syncSelection(tab, res) {
  if (tab.selDir !== res.cwd) {
    tab.sel = new Set();
    tab.selDir = res.cwd;
    tab.selAnchor = null;
  } else if (tab.sel && tab.sel.size) {
    const names = new Set(res.entries.map((e) => e.name));
    [...tab.sel].forEach((n) => { if (!names.has(n)) tab.sel.delete(n); });
  }
  // mappa nome -> voce: serve alle azioni di gruppo (tipo e dimensione)
  tab.llEntries = new Map(res.entries.map((e) => [e.name, e]));
}

/** Nomi delle righe selezionabili, nell'ordine in cui appaiono. */
function visibleNames(overlay) {
  return [...overlay.querySelectorAll('.ll-entry[data-name]')].map((r) => r.dataset.name);
}

/** Aggiorna la selezione in base al clic: semplice, cmd/ctrl, shift. */
function selectOnClick(tab, entry, row, e) {
  const overlay = row.closest('.ll-overlay');
  if (!overlay) return;
  if (!tab.sel) tab.sel = new Set();
  tab.selDir = tab.llDir;
  const name = entry.name;

  if (e.shiftKey && tab.selAnchor) {
    const names = visibleNames(overlay);
    const a = names.indexOf(tab.selAnchor);
    const b = names.indexOf(name);
    if (a >= 0 && b >= 0) {
      if (!(e.metaKey || e.ctrlKey)) tab.sel = new Set();
      const [from, to] = a <= b ? [a, b] : [b, a];
      for (let i = from; i <= to; i++) tab.sel.add(names[i]);
    }
  } else if (e.metaKey || e.ctrlKey) {
    if (tab.sel.has(name)) tab.sel.delete(name);
    else tab.sel.add(name);
    tab.selAnchor = name;
  } else {
    // clic semplice sulla voce già unica selezionata: deseleziona
    const only = tab.sel.size === 1 && tab.sel.has(name);
    tab.sel = only ? new Set() : new Set([name]);
    tab.selAnchor = only ? null : name;
  }
  paintSelection(tab, overlay);
}

/** Riporta a schermo lo stato della selezione. */
function paintSelection(tab, overlay) {
  overlay.querySelectorAll('.ll-entry[data-name]').forEach((r) => {
    r.classList.toggle('selected', !!tab.sel && tab.sel.has(r.dataset.name));
  });
  refreshSelBar(tab);
}

function clearSelection(tab) {
  tab.sel = new Set();
  tab.selAnchor = null;
  const ov = tab.hostEl && tab.hostEl.querySelector('.ll-overlay.ll-files');
  if (ov) paintSelection(tab, ov);
}

/** Voci selezionate nella cartella mostrata, con percorso completo. */
function selectedItems(tab, cwd) {
  if (!tab.sel || !tab.sel.size || !tab.llEntries) return [];
  const dir = cwd || tab.llDir;
  return [...tab.sel].map((name) => {
    const e = tab.llEntries.get(name);
    if (!e) return null;
    return { name, isDir: !!e.isDir, size: e.size || 0, path: joinPath(dir, name), parentDir: dir };
  }).filter(Boolean);
}

/** Barra delle azioni di gruppo: sempre presente per riservarle lo spazio
 *  (così le voci sotto non traslano), ma visibile solo con una selezione. */
function refreshSelBar(tab) {
  const ov = tab.hostEl && tab.hostEl.querySelector('.ll-overlay.ll-files');
  if (!ov) return;
  const old = ov.querySelector('.ll-selbar');
  const count = tab.sel ? tab.sel.size : 0;
  const cwd = tab.llDir;
  const bar = el('div', 'll-selbar' + (count ? '' : ' empty'));
  const label = el('span', 'sel-count');
  label.textContent = i18n.t('sel_count', { count: count });
  bar.appendChild(label);

  const actions = el('span', 'sel-actions');
  const add = (icon, title, fn, cls) => {
    const b = el('button', cls);
    b.innerHTML = `<i class="${icon}"></i>`;
    b.title = title;
    b.addEventListener('click', (e) => { e.stopPropagation(); fn(selectedItems(tab, cwd)); });
    actions.appendChild(b);
  };
  add('fa-solid fa-download', i18n.t('download'), (items) => downloadItems(tab, items));
  if (feature('files.copy')) add('fa-solid fa-copy', i18n.t('copy'), (items) => putOnClipboard(tab, items, 'copy'));
  if (feature('files.cut')) add('fa-solid fa-scissors', i18n.t('cut'), (items) => putOnClipboard(tab, items, 'cut'));
  if (feature('files.compress')) {
    add('fa-solid fa-file-zipper', i18n.t('compress_targz'),
      (items) => compressPrompt(tab, cwd, items, 'targz'));
  }
  if (feature('files.delete')) add('fa-solid fa-trash', i18n.t('delete'), (items) => deleteItems(tab, items), 'danger');
  const clear = el('button');
  clear.innerHTML = '<i class="fa-solid fa-xmark"></i>';
  clear.title = i18n.t('sel_clear');
  clear.addEventListener('click', (e) => { e.stopPropagation(); clearSelection(tab); });
  actions.appendChild(clear);
  bar.appendChild(actions);

  if (old) old.replaceWith(bar);
  else {
    const head = ov.querySelector('.ll-head');
    if (head) head.insertAdjacentElement('afterend', bar);
    else ov.insertBefore(bar, ov.children[1] || null);
  }
}

// ---------------------------------------------------------------------------
// APPUNTI DEL FILE BROWSER (copia / taglia / incolla)
// ---------------------------------------------------------------------------

/** Mette una o più voci negli appunti, in modalità copia o taglia. */
function putOnClipboard(tab, items, mode) {
  if (!items || !items.length) return;
  remoteClipboard = {
    sessionId: tab.id,
    mode,
    items: items.map((i) => ({
      path: i.path, name: i.name, isDir: !!i.isDir, parentDir: i.parentDir,
    })),
  };
  toast(i18n.t(mode === 'cut' ? 'cut_ready' : 'copied', { name: clipboardLabel() }));
  const ov = tab.hostEl.querySelector('.ll-overlay.ll-files');
  if (ov) paintCut(tab, ov);
}

/** Etichetta degli appunti: il nome se è una voce sola, altrimenti il conteggio. */
function clipboardLabel() {
  if (!remoteClipboard) return '';
  const items = remoteClipboard.items;
  return items.length === 1 ? items[0].name : i18n.t('n_items', { count: items.length });
}

/** True se il percorso è fra le voci tagliate in attesa di essere incollate. */
function isCutPath(fullPath) {
  return !!remoteClipboard && remoteClipboard.mode === 'cut'
    && remoteClipboard.items.some((i) => i.path === fullPath);
}

/** Mostra in trasparenza le voci tagliate presenti a schermo. */
function paintCut(tab, overlay) {
  const dir = tab.llDir;
  overlay.querySelectorAll('.ll-entry[data-name]').forEach((r) => {
    r.classList.toggle('cut', isCutPath(joinPath(dir, r.dataset.name)));
  });
}

// ---------------------------------------------------------------------------
// DRAG & DROP FRA FILE BROWSER
// Trascinando una o più voci dal file browser di una scheda a quello di
// un'altra si copia tutto nella cartella su cui si lascia il puntatore:
//  - stesso server, anche in due schede diverse -> copia lato server (`cp`);
//  - server diversi -> passa dal disco locale (download in una cartella
//    temporanea + upload sull'altra macchina, vedi addRelay in transfers.js).
// Lo stesso pannello accetta anche i file trascinati dal sistema operativo
// (Finder / Esplora file), che vengono accodati come upload.
// ---------------------------------------------------------------------------

const RG_MIME = 'text/rg-entry';

/**
 * Voci attualmente trascinate. Serve tenerle qui perché durante `dragover` il
 * contenuto del dataTransfer non è leggibile (solo i tipi), ma va deciso subito
 * se il bersaglio è valido.
 */
let dragEntries = null;

/** True se il trascinamento in corso è una o più voci del file browser. */
function isEntryDrag(e) {
  return !!(e.dataTransfer && [...e.dataTransfer.types].includes(RG_MIME));
}

/** True se il trascinamento arriva dal sistema operativo (file locali). */
function isFileDrag(e) {
  return !!(e.dataTransfer && [...e.dataTransfer.types].includes('Files'));
}

function clearDropHints() {
  document.querySelectorAll('.drop-into').forEach((n) => n.classList.remove('drop-into'));
}

/** Rende trascinabile una riga del file browser. */
function setupEntryDrag(row, tab, entry, fullPath, cwd) {
  row.draggable = true;
  row.addEventListener('dragstart', (e) => {
    // trascinando una voce che fa parte della selezione si trascina tutta
    const sel = selectedItems(tab, cwd);
    const many = sel.length > 1 && tab.sel.has(entry.name);
    const src = many
      ? sel
      : [{ path: fullPath, name: entry.name, isDir: !!entry.isDir, size: entry.size || 0, parentDir: cwd }];
    dragEntries = src.map((i) => ({
      tabId: tab.id,
      path: i.path,
      name: i.name,
      isDir: !!i.isDir,
      size: i.size || 0,
      parentDir: i.parentDir || cwd,
    }));
    e.dataTransfer.setData(RG_MIME, JSON.stringify(dragEntries));
    e.dataTransfer.effectAllowed = 'copy';
    if (many) {
      const ov = row.closest('.ll-overlay');
      if (ov) ov.querySelectorAll('.ll-entry.selected').forEach((r) => r.classList.add('dragging'));
    } else {
      row.classList.add('dragging');
    }
  });
  row.addEventListener('dragend', () => {
    dragEntries = null;
    document.querySelectorAll('.ll-entry.dragging').forEach((r) => r.classList.remove('dragging'));
    clearDropHints();
  });
}

/** True se la scheda di destinazione punta allo stesso server dell'origine. */
function sameMachine(tab, src) {
  if (src.tabId === tab.id) return true;
  const from = tabs.get(src.tabId);
  if (!from) return false;
  const a = from.server, b = tab.server;
  return a.host === b.host && a.username === b.username && (a.port || 22) === (b.port || 22);
}

/** Verifica se una singola voce trascinata può essere lasciata in `dir`. */
function dropAllowedOne(tab, dir, src) {
  if (!src || !dir || !tabs.has(src.tabId)) return false;
  if (!sameMachine(tab, src)) return true;
  if (dir === src.parentDir) return false; // già lì: niente da fare
  // una cartella non può essere copiata dentro se stessa
  const root = src.path.replace(/\/+$/, '');
  if (src.isDir && (dir === root || dir.startsWith(root + '/'))) return false;
  return true;
}

/** True se almeno una delle voci trascinate è accettabile in `dir`. */
function dropAllowed(tab, dir, srcs = dragEntries) {
  return !!srcs && srcs.some((s) => dropAllowedOne(tab, dir, s));
}

/**
 * Rende il pannello file browser un bersaglio di drop: la destinazione è la
 * cartella della riga sotto il puntatore, oppure la cartella mostrata se si
 * lascia la voce sullo sfondo del pannello.
 */
function setupListingDrop(tab, overlay, cwd) {
  let hot = null;
  const mark = (node) => {
    if (hot === node) return;
    if (hot) hot.classList.remove('drop-into');
    hot = node;
    if (hot) hot.classList.add('drop-into');
  };

  const targetOf = (e) => {
    const row = e.target && e.target.closest ? e.target.closest('.ll-entry.dir') : null;
    return row && row.dataset.dropDir
      ? { dir: row.dataset.dropDir, hint: row }
      : { dir: cwd, hint: overlay };
  };

  const acceptEntries = feature('files.dragdrop'); // voci trascinate da un file browser
  const acceptFiles = feature('files.import');    // file trascinati dal sistema operativo
  if (!acceptEntries && !acceptFiles) return;

  overlay.addEventListener('dragover', (e) => {
    if (isEntryDrag(e)) {
      if (!acceptEntries) return;
      e.stopPropagation();
      const t = targetOf(e);
      if (!dropAllowed(tab, t.dir)) return mark(null);
      e.preventDefault(); // senza preventDefault il drop non viene consegnato
      e.dataTransfer.dropEffect = 'copy';
      mark(t.hint);
      return;
    }
    if (!isFileDrag(e)) return; // trascinamento di una scheda: se ne occupa il pane
    if (!acceptFiles) return;
    // file dal sistema operativo: sempre accettati, vanno nella cartella puntata
    e.stopPropagation();
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    mark(targetOf(e).hint);
  });

  overlay.addEventListener('dragleave', (e) => {
    if (!overlay.contains(e.relatedTarget)) mark(null);
  });

  overlay.addEventListener('drop', (e) => {
    if (!(isEntryDrag(e) && acceptEntries) && !(isFileDrag(e) && acceptFiles)) return;
    e.preventDefault();
    e.stopPropagation();
    const t = targetOf(e);
    mark(null);

    if (isEntryDrag(e)) {
      // normalmente le voci sono in `dragEntries`; il payload del dataTransfer
      // è la riserva se lo stato è stato perso per strada
      let dragged = dragEntries;
      if (!dragged) {
        try { dragged = JSON.parse(e.dataTransfer.getData(RG_MIME)); } catch (_) { dragged = []; }
      }
      const srcs = dragged.filter((s) => dropAllowedOne(tab, t.dir, s));
      dragEntries = null;
      if (!srcs.length) return;
      // il dialog di conferma è bloccante: va aperto fuori dall'handler, così il
      // trascinamento si chiude prima che compaia
      setTimeout(() => dropEntriesInto(tab, t.dir, srcs), 0);
      return;
    }

    // Electron espone il percorso locale sui File trascinati dal sistema
    const paths = [...(e.dataTransfer.files || [])].map((f) => f.path).filter(Boolean);
    if (!paths.length) return toast(i18n.t('drop_no_path'), true);
    setTimeout(() => uploadLocalPaths(tab, t.dir, paths), 0);
  });
}

/** Esegue la copia richiesta dal drag&drop, previa conferma. */
async function dropEntriesInto(tab, destDir, srcs) {
  const srcTab = tabs.get(srcs[0].tabId);
  if (!srcTab) return toast(i18n.t('dnd_source_gone'), true);
  const what = srcs.length === 1
    ? (srcs[0].isDir ? srcs[0].name : `${srcs[0].name} (${humanSize(srcs[0].size)})`)
    : i18n.t('n_items', { count: srcs.length });

  // stesso server (anche in schede diverse): copia lato server, senza rete
  if (sameMachine(tab, srcs[0])) {
    if (!confirm(i18n.t('dnd_confirm_local', { name: what, dest: destDir }))) return;
    let ok = 0;
    for (const src of srcs) {
      try {
        await window.api.copyInto(tab.id, src.path, destDir, src.isDir);
        ok++;
      } catch (e) { toast(i18n.t('generic_error', { error: e.message }), true); }
    }
    if (!ok) return;
    toast(ok === 1
      ? i18n.t('dnd_copied', { name: srcs[0].name, dest: destDir })
      : i18n.t('dnd_copied_many', { count: ok, dest: destDir }));
    refreshListingFor(destDir);
    return;
  }

  const from = serverLabel(srcTab.server);
  const to = serverLabel(tab.server);
  if (!confirm(i18n.t('dnd_confirm_relay', { name: what, from: from, to: to, dest: destDir }))) return;
  let ok = 0;
  for (const src of srcs) {
    try {
      await window.api.queueRelay(src.tabId, src.path, src.name, src.isDir, src.size, tab.id, destDir);
      ok++;
    } catch (e) { toast(i18n.t('generic_error', { error: e.message }), true); }
  }
  if (!ok) return;
  toast(ok === 1
    ? i18n.t('dnd_queued', { name: srcs[0].name, server: to })
    : i18n.t('dnd_queued_many', { count: ok, server: to }));
  openTransfers();
}

/** Accoda l'upload dei file trascinati dal sistema operativo. */
async function uploadLocalPaths(tab, destDir, paths) {
  const what = paths.length === 1
    ? baseName(paths[0])
    : i18n.t('n_items', { count: paths.length });
  if (!confirm(i18n.t('drop_upload_confirm', { name: what, dest: destDir }))) return;
  try {
    const items = await window.api.queueUploadPaths(tab.id, destDir, paths);
    if (!items || !items.length) return;
    toast(i18n.t('tf_queued_upload', { name: items.map((i) => i.name).join(', ') }));
    openTransfers();
  } catch (e) { toast(i18n.t('import_error', { error: e.message }), true); }
}

// ============================================================================
// AGGIORNAMENTO DEI PANNELLI
// ============================================================================

/**
 * Tasto "aggiorna" nell'intestazione di un pannello (docker, database, screen…).
 * La classe ll-refresh permette alla scorciatoia "refresh" di trovarlo e
 * premerlo; il tooltip riporta la combinazione associata, se c'è.
 */
function makeRefreshButton() {
  const btn = el('button', 'll-refresh');
  btn.innerHTML = '<i class="fa-solid fa-rotate"></i>';
  const keys = shortcutFor('refresh');
  btn.title = keys ? `${i18n.t('refresh')} (${formatBinding(keys)})` : i18n.t('refresh');
  return btn;
}

/** Preme il tasto "aggiorna" del pannello aperto sulla scheda, se ne ha uno. */
function refreshOpenPanel(tab) {
  const btn = tab.hostEl && tab.hostEl.querySelector('.ll-overlay .ll-refresh');
  if (btn && !btn.disabled) btn.click();
}

// ============================================================================
// DOCKER
// ============================================================================

async function showDocker(tab) {
  // il pannello compare subito con lo spinner, i dati arrivano dopo
  const pending = openPendingOverlay(tab, i18n.t('listing_loading'),
    { cls: 'docker-overlay containers-overlay', panel: 'docker' });
  let containers;
  try {
    containers = await window.api.dockerPs(tab.id);
  } catch (e) {
    pending.remove();
    return toast(i18n.t('docker_action_error', { action: 'Docker', error: e.message }), true);
  }
  if (!pending.alive()) return; // pannello chiuso o sostituito nel frattempo

  // riusa lo stesso overlay del file browser
  const old = tab.hostEl.querySelector('.ll-overlay');
  if (old) old.remove();

  const overlay = el('div', 'll-overlay docker-overlay containers-overlay');
  overlay.dataset.panel = 'docker'; // permette all'aggiornamento di riusare il pannello
  const grip = el('div', 'll-resize');
  overlay.appendChild(grip);
  setupOverlayResize(grip, overlay, tab);
  if (tab.llHeight) { overlay.style.height = tab.llHeight + 'px'; overlay.style.maxHeight = 'none'; }

  const head = el('div', 'll-head');
  const info = el('span');
  info.innerHTML = i18n.t('docker_containers_title', { count: containers.length });
  const actions = el('span', 'll-head-actions');
  const refreshBtn = makeRefreshButton();
  refreshBtn.addEventListener('click', () => showDocker(tab));
  const closeBtn = el('button');
  closeBtn.innerHTML = '<i class="fa-solid fa-xmark"></i>';
  closeBtn.title = 'Chiudi';
  closeBtn.addEventListener('click', () => overlay.remove());
  actions.appendChild(refreshBtn);
  actions.appendChild(closeBtn);
  head.appendChild(info);
  head.appendChild(actions);
  overlay.appendChild(head);

  if (!containers.length) {
    const empty = el('div', 'docker-empty');
    empty.textContent = i18n.t('docker_no_containers');
    overlay.appendChild(empty);
  }

  // raggruppa i container per cartella (working dir del progetto compose)
  const groups = new Map();
  containers.forEach((c) => {
    const key = c.workdir || '';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(c);
  });
  // cartelle note prima (ordinate), i container senza cartella per ultimi
  const keys = [...groups.keys()].sort((a, b) => {
    if (!a) return 1;
    if (!b) return -1;
    return a.localeCompare(b);
  });

  // barra di ricerca (filtra per nome/immagine/stato)
  let searchInput = null;
  if (containers.length) {
    const bar = el('div', 'll-search');
    const icon = el('i', 'fa-solid fa-magnifying-glass');
    searchInput = document.createElement('input');
    searchInput.type = 'text';
    searchInput.className = 'search-input';
    searchInput.placeholder = i18n.t('docker_filter_containers');
    bar.appendChild(icon);
    bar.appendChild(searchInput);
    overlay.appendChild(bar);
  }

  const blocks = [];
  keys.forEach((key) => {
    const header = el('div', 'docker-group');
    header.innerHTML = key
      ? `<i class="fa-solid fa-folder"></i> ${escapeHtml(key)}`
      : `<i class="fa-solid fa-layer-group"></i> ${i18n.t('group_without_name')}`;
    // clic sulla cartella del compose -> cd nel terminale
    if (key) {
      header.classList.add('clickable');
      header.title = i18n.t('docker_cd_folder', { path: key });
      header.addEventListener('click', () => {
        overlay.remove();
        termWrite(tab, `cd ${shQuote(key)}\r`);
        tab.cwd = key;
        if (tab.cwdEl) tab.cwdEl.textContent = key;
        // apre il file browser nella cartella (listing via SFTP, non dipende dalla cd)
        showListing(tab, key);
      });
    }
    overlay.appendChild(header);
    const items = groups.get(key).map((c) => {
      const row = makeDockerRow(tab, c);
      overlay.appendChild(row);
      const portsText = (c.portDetails || [])
        .map((p) => (p.host != null ? `${p.host} ${p.container}` : `${p.container}`))
        .join(' ');
      return { text: `${c.name} ${c.image} ${c.status || ''} ${portsText}`.toLowerCase(), row };
    });
    blocks.push({ header, items });
  });

  const noRes = el('div', 'docker-empty');
  noRes.textContent = i18n.t('docker_no_results');
  noRes.style.display = 'none';
  overlay.appendChild(noRes);

  if (searchInput) {
    searchInput.addEventListener('keydown', (e) => e.stopPropagation());
    searchInput.addEventListener('input', () => {
      const q = searchInput.value.trim().toLowerCase();
      let total = 0;
      blocks.forEach((b) => {
        let vis = 0;
        b.items.forEach((it) => {
          const match = !q || it.text.includes(q);
          it.row.style.display = match ? '' : 'none';
          if (match) vis++;
        });
        b.header.style.display = vis ? '' : 'none'; // nascondi i gruppi vuoti
        total += vis;
      });
      noRes.style.display = total ? 'none' : '';
    });
  }

  tab.hostEl.appendChild(overlay);
  if (searchInput) setTimeout(() => searchInput.focus(), 0);
}

function makeDockerRow(tab, c) {
  const row = el('div', 'docker-row' + (c.running ? '' : ' stopped'));

  const dot = el('span', 'docker-dot' + (c.running ? ' on' : ''));
  dot.title = c.status || c.state || '';
  row.appendChild(dot);

  const meta = el('div', 'docker-meta');
  const name = el('span', 'docker-name');
  name.innerHTML = `<i class="fa-solid fa-cube"></i> ${escapeHtml(c.name)}`;
  name.title = c.name + (c.status ? ` — ${c.status}` : '');
  // dettaglio porte accanto al nome: host→container (pubblicate) e solo esposte
  const pd = c.portDetails || [];
  if (pd.length) {
    const wrap = el('span', 'docker-ports');
    pd.forEach((p) => {
      const chip = el('span', 'port-chip' + (p.host != null ? ' published' : ''));
      chip.textContent = p.host != null ? `${p.host}→${p.container}` : `${p.container}`;
      chip.title = p.host != null
        ? i18n.t('docker_port_published', { host: p.host, container: p.container, proto: p.proto })
        : i18n.t('docker_port_exposed', { container: p.container, proto: p.proto });
      wrap.appendChild(chip);
    });
    name.appendChild(wrap);
  }
  const img = el('span', 'docker-img');
  img.textContent = c.status ? `${c.image} · ${c.status}` : c.image;
  img.title = `${c.image}${c.status ? ` — ${c.status}` : ''}`;
  meta.appendChild(name);
  meta.appendChild(img);

  const btns = el('div', 'docker-actions');
  // container attivo: stop/restart; container fermo: up. down/pull sempre.
  const defs = c.running
    ? [
        { action: 'logs',    icon: 'fa-file-lines',       label: i18n.t('docker_logs'),    cls: 'd-logs' },
        { action: 'shell',   icon: 'fa-terminal',         label: i18n.t('docker_shell'),   cls: 'd-shell' },
        { action: 'browser', icon: 'fa-globe',            label: i18n.t('docker_browser'), cls: 'd-browser' },
        { action: 'stop',    icon: 'fa-stop',             label: i18n.t('docker_stop'),    cls: 'd-stop' },
        { action: 'restart', icon: 'fa-rotate-right',     label: i18n.t('docker_restart'), cls: 'd-restart' },
        { action: 'down',    icon: 'fa-arrow-down',       label: i18n.t('docker_down'),    cls: 'd-down' },
        { action: 'pull',    icon: 'fa-cloud-arrow-down', label: i18n.t('docker_pull'),    cls: 'd-pull' },
      ]
    : [
        { action: 'up',      icon: 'fa-play',             label: i18n.t('docker_up'),      cls: 'd-up' },
        { action: 'logs',    icon: 'fa-file-lines',       label: i18n.t('docker_logs'),    cls: 'd-logs' },
        { action: 'down',    icon: 'fa-arrow-down',       label: i18n.t('docker_down'),    cls: 'd-down' },
        { action: 'pull',    icon: 'fa-cloud-arrow-down', label: i18n.t('docker_pull'),    cls: 'd-pull' },
      ];
  defs.filter((d) => feature('docker.' + d.action)).forEach((d) => {
    const b = el('button', 'docker-btn ' + d.cls);
    b.innerHTML = `<i class="fa-solid ${d.icon}"></i><span class="lbl">${d.label}</span>`;
    b.title = `${d.label} ${c.name}`;
    b.addEventListener('click', () => dockerAction(tab, d.action, c, b));
    btns.appendChild(b);
  });

  row.appendChild(meta);
  row.appendChild(btns);
  return row;
}

// ---- Database (PostgreSQL) --------------------------------------------------

async function showDatabases(tab) {
  const pending = openPendingOverlay(tab, i18n.t('listing_databases'),
    { cls: 'docker-overlay containers-overlay', panel: 'databases' });
  let groups;
  try {
    groups = await window.api.pgList(tab.id);
  } catch (e) {
    pending.remove();
    return toast(i18n.t('db_action_error', { error: e.message }), true);
  }
  if (!pending.alive()) return;

  // riusa lo stesso overlay di docker/file browser
  const old = tab.hostEl.querySelector('.ll-overlay');
  if (old) old.remove();

  const overlay = el('div', 'll-overlay docker-overlay containers-overlay');
  overlay.dataset.panel = 'databases'; // permette all'aggiornamento di riusare il pannello
  const grip = el('div', 'll-resize');
  overlay.appendChild(grip);
  setupOverlayResize(grip, overlay, tab);
  if (tab.llHeight) { overlay.style.height = tab.llHeight + 'px'; overlay.style.maxHeight = 'none'; }

  const total = groups.reduce((n, g) => n + g.databases.length, 0);

  const head = el('div', 'll-head');
  const info = el('span');
  info.innerHTML = i18n.t('db_databases_title', { count: total });
  const actions = el('span', 'll-head-actions');
  const refreshBtn = makeRefreshButton();
  refreshBtn.addEventListener('click', () => showDatabases(tab));
  const closeBtn = el('button');
  closeBtn.innerHTML = '<i class="fa-solid fa-xmark"></i>';
  closeBtn.title = 'Chiudi';
  closeBtn.addEventListener('click', () => overlay.remove());
  actions.appendChild(refreshBtn);
  actions.appendChild(closeBtn);
  head.appendChild(info);
  head.appendChild(actions);
  overlay.appendChild(head);

  if (!total) {
    const empty = el('div', 'docker-empty');
    empty.textContent = i18n.t('db_no_databases');
    overlay.appendChild(empty);
  }

  // barra di ricerca (filtra per nome/proprietario)
  let searchInput = null;
  if (total) {
    const bar = el('div', 'll-search');
    const icon = el('i', 'fa-solid fa-magnifying-glass');
    searchInput = document.createElement('input');
    searchInput.type = 'text';
    searchInput.className = 'search-input';
    searchInput.placeholder = i18n.t('db_filter_databases');
    bar.appendChild(icon);
    bar.appendChild(searchInput);
    overlay.appendChild(bar);
  }

  // un blocco per sorgente: host e ogni container Postgres
  const blocks = [];
  groups.forEach((g) => {
    const header = el('div', 'docker-group');
    header.innerHTML = (g.source === 'container'
      ? `<i class="fa-brands fa-docker"></i> ${escapeHtml(g.container)}` +
        (g.image ? ` <span class="cwd">${escapeHtml(g.image)}</span>` : '')
      : `<i class="fa-solid fa-server"></i> ${i18n.t('db_host')}`) +
      (g.version ? ` <span class="pg-version" title="PostgreSQL ${escapeHtml(g.version)}">PostgreSQL ${escapeHtml(g.version)}</span>` : '');
    overlay.appendChild(header);
    const items = g.databases.map((d) => {
      const row = makeDbRow(tab, d, g);
      overlay.appendChild(row);
      return { text: `${d.name} ${d.owner}`.toLowerCase(), row };
    });
    blocks.push({ header, items });
  });

  const noRes = el('div', 'docker-empty');
  noRes.textContent = i18n.t('docker_no_results');
  noRes.style.display = 'none';
  overlay.appendChild(noRes);

  if (searchInput) {
    searchInput.addEventListener('keydown', (e) => e.stopPropagation());
    searchInput.addEventListener('input', () => {
      const q = searchInput.value.trim().toLowerCase();
      let total = 0;
      blocks.forEach((b) => {
        let vis = 0;
        b.items.forEach((it) => {
          const match = !q || it.text.includes(q);
          it.row.style.display = match ? '' : 'none';
          if (match) vis++;
        });
        b.header.style.display = vis ? '' : 'none'; // nascondi i gruppi vuoti
        total += vis;
      });
      noRes.style.display = total ? 'none' : '';
    });
  }

  tab.hostEl.appendChild(overlay);
  if (searchInput) setTimeout(() => searchInput.focus(), 0);
}

function makeDbRow(tab, d, group) {
  const row = el('div', 'docker-row');

  const dot = el('span', 'docker-dot on');
  dot.title = d.size || '';
  row.appendChild(dot);

  const meta = el('div', 'docker-meta');
  const name = el('span', 'docker-name');
  name.innerHTML = `<i class="fa-solid fa-database"></i> ${escapeHtml(d.name)}`;
  name.title = d.name;
  const sub = el('span', 'docker-img');
  const parts = [];
  if (d.owner) parts.push(i18n.t('db_owner', { owner: d.owner }));
  if (d.size) parts.push(d.size);
  sub.textContent = parts.join(' · ');
  sub.title = sub.textContent;
  meta.appendChild(name);
  meta.appendChild(sub);

  row.appendChild(meta);
  // edizione lite: solo l'elenco, nessuna azione
  if (!feature('databases.actions')) return row;

  const btns = el('div', 'docker-actions');
  // query in corso: si aprono solo da qui, e mostrano solo questo database
  const actBtn = el('button', 'docker-btn d-activity');
  actBtn.innerHTML = `<i class="fa-solid fa-bolt"></i><span class="lbl">${i18n.t('db_activity_short')}</span>`;
  actBtn.title = `${i18n.t('db_activity_button_title')} — ${d.name}`;
  actBtn.addEventListener('click', () => showPgActivity(tab, d, group));
  btns.appendChild(actBtn);

  const consoleBtn = el('button', 'docker-btn d-shell');
  consoleBtn.innerHTML = `<i class="fa-solid fa-terminal"></i><span class="lbl">${i18n.t('db_console')}</span>`;
  consoleBtn.title = `${i18n.t('db_console')} ${d.name}`;
  consoleBtn.addEventListener('click', () => openPsql(tab, d, group));
  btns.appendChild(consoleBtn);

  const dumpBtn = el('button', 'docker-btn d-logs');
  dumpBtn.innerHTML = `<i class="fa-solid fa-download"></i><span class="lbl">${i18n.t('db_dump')}</span>`;
  dumpBtn.title = `${i18n.t('db_dump')} ${d.name}`;
  dumpBtn.addEventListener('click', () => dbDump(tab, d, group, dumpBtn));
  btns.appendChild(dumpBtn);

  const restoreBtn = el('button', 'docker-btn d-pull');
  restoreBtn.innerHTML = `<i class="fa-solid fa-upload"></i><span class="lbl">${i18n.t('db_restore')}</span>`;
  restoreBtn.title = `${i18n.t('db_restore')} ${d.name}`;
  restoreBtn.addEventListener('click', () => dbRestore(tab, d, group, restoreBtn));
  btns.appendChild(restoreBtn);

  row.appendChild(btns);
  return row;
}

// ---------------------------------------------------------------------------
// QUERY IN CORSO (pg_stat_activity)
// Vista del pannello database: si apre solo dal suo pulsante. Interroga tutte
// le istanze trovate sulla macchina (host e container) e si aggiorna da sola
// finché il pannello resta a schermo.
// ---------------------------------------------------------------------------

const PG_ACT_INTERVAL = 4000; // aggiornamento automatico
const PG_SLOW_WARN = 5;       // secondi: da qui la query è "lenta" (giallo)
const PG_SLOW_CRIT = 60;      // secondi: da qui è "molto lenta" (rosso)

/**
 * Colore della lucina di una riga:
 *  - rosso: in attesa di un lock (o bloccata da un altro backend), oppure
 *    attiva da più di PG_SLOW_CRIT secondi;
 *  - giallo: attiva da più di PG_SLOW_WARN secondi, oppure transazione aperta
 *    e ferma ("idle in transaction"), che tiene i lock senza lavorare;
 *  - verde: attiva da poco, tutto regolare.
 */
function pgActivityLevel(r) {
  if (r.blockedBy.length || r.waitType === 'Lock') return 'crit';
  if (r.state === 'active') {
    if (r.duration >= PG_SLOW_CRIT) return 'crit';
    if (r.duration >= PG_SLOW_WARN) return 'warn';
    return 'ok';
  }
  return 'warn'; // idle in transaction e stati simili
}

/** Durata compatta: "800ms", "12s", "4m 20s", "1h 05m". */
function formatPgDuration(sec) {
  if (sec == null || sec < 0) return '';
  if (sec < 1) return '<1s';
  if (sec < 60) return `${Math.round(sec)}s`;
  const m = Math.floor(sec / 60);
  if (m < 60) return `${m}m ${String(Math.round(sec % 60)).padStart(2, '0')}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}

/** Etichetta della sorgente: host oppure nome del container. */
function pgSourceLabel(src) {
  return src.source === 'container' ? src.container : i18n.t('db_host');
}

async function showPgActivity(tab, d, group) {
  // al main serve solo l'indirizzo dell'istanza, non l'elenco dei database
  const src = { source: group.source, container: group.container, user: group.user };

  bumpOverlaySeq(tab);
  const old = tab.hostEl.querySelector('.ll-overlay');
  if (old) old.remove();

  const overlay = el('div', 'll-overlay docker-overlay containers-overlay pg-act');
  const grip = el('div', 'll-resize');
  overlay.appendChild(grip);
  setupOverlayResize(grip, overlay, tab);
  if (tab.llHeight) { overlay.style.height = tab.llHeight + 'px'; overlay.style.maxHeight = 'none'; }

  const head = el('div', 'll-head');
  const info = el('span');
  info.innerHTML = i18n.t('db_activity_title', { db: escapeHtml(d.name), count: 0 });
  const acts = el('span', 'll-head-actions');
  const backBtn = el('button');
  backBtn.innerHTML = '<i class="fa-solid fa-arrow-left"></i>';
  backBtn.title = i18n.t('db_activity_back');
  backBtn.addEventListener('click', () => showDatabases(tab));
  const refreshBtn = makeRefreshButton();
  const closeBtn = el('button');
  closeBtn.innerHTML = '<i class="fa-solid fa-xmark"></i>';
  closeBtn.title = 'Chiudi';
  closeBtn.addEventListener('click', () => overlay.remove());
  acts.appendChild(backBtn);
  acts.appendChild(refreshBtn);
  acts.appendChild(closeBtn);
  head.appendChild(info);
  head.appendChild(acts);
  overlay.appendChild(head);

  // da quale istanza arriva il database: host oppure container
  const srcLine = el('div', 'docker-group');
  srcLine.innerHTML = src.source === 'container'
    ? `<i class="fa-brands fa-docker"></i> ${escapeHtml(src.container)}`
    : `<i class="fa-solid fa-server"></i> ${i18n.t('db_host')}`;
  overlay.appendChild(srcLine);

  const bar = el('div', 'll-search');
  const searchIcon = el('i', 'fa-solid fa-magnifying-glass');
  const searchInput = document.createElement('input');
  searchInput.type = 'text';
  searchInput.className = 'search-input';
  searchInput.placeholder = i18n.t('db_activity_filter');
  searchInput.addEventListener('keydown', (e) => e.stopPropagation());
  bar.appendChild(searchIcon);
  bar.appendChild(searchInput);
  overlay.appendChild(bar);

  const body = el('div', 'pg-act-body');
  overlay.appendChild(body);
  tab.hostEl.appendChild(overlay);

  const applyFilter = () => {
    const q = searchInput.value.trim().toLowerCase();
    body.querySelectorAll('.pg-act-row').forEach((row) => {
      row.style.display = !q || (row.dataset.text || '').includes(q) ? '' : 'none';
    });
  };
  searchInput.addEventListener('input', applyFilter);

  let busy = false;
  const load = async () => {
    if (busy || tab.dead) return;
    busy = true;
    refreshBtn.classList.add('spinning');
    let res;
    try {
      res = await window.api.pgActivity(tab.id, src, d.name);
    } catch (e) {
      res = { rows: [], totals: null, error: e.message };
    } finally {
      busy = false;
      refreshBtn.classList.remove('spinning');
    }
    if (!overlay.isConnected) return;
    renderPgActivity(tab, src, d, info, body, res, load);
    applyFilter();
  };

  refreshBtn.addEventListener('click', load);

  // aggiornamento automatico: si spegne quando il pannello sparisce
  const timer = setInterval(() => {
    if (!overlay.isConnected) return clearInterval(timer);
    if (tab.dead || !tab.paneEl.classList.contains('visible')) return;
    load();
  }, PG_ACT_INTERVAL);

  await load();
}

/** Disegna l'elenco delle query in corso del database mostrato. */
function renderPgActivity(tab, src, d, info, body, res, reload) {
  // lo scroll non deve saltare a ogni aggiornamento automatico
  const scroll = body.scrollTop;
  body.innerHTML = '';

  const rows = res.rows || [];
  info.innerHTML = i18n.t('db_activity_title', { db: escapeHtml(d.name), count: rows.length })
    + (res.totals
      ? ` <span class="cwd">${escapeHtml(i18n.t('db_activity_conn', {
          total: res.totals.total, idle: res.totals.idle, max: res.totals.max,
        }))}</span>`
      : '');

  if (res.error) {
    const err = el('div', 'docker-empty err');
    err.textContent = i18n.t('db_action_error', { error: res.error });
    body.appendChild(err);
    return;
  }
  if (!rows.length) {
    const empty = el('div', 'docker-empty');
    empty.textContent = i18n.t('db_activity_none');
    body.appendChild(empty);
    return;
  }

  // i pid presenti servono per capire se il bloccante è in elenco
  const present = new Set(rows.map((r) => r.pid));
  rows.forEach((r) => body.appendChild(makePgActivityRow(tab, src, r, present, reload)));

  body.scrollTop = scroll;
}

function makePgActivityRow(tab, src, r, present, reload) {
  const level = pgActivityLevel(r);
  const row = el('div', 'pg-act-row docker-row');
  row.dataset.pid = String(r.pid);
  row.dataset.text = `${r.pid} ${r.database} ${r.user} ${r.application} ${r.client} ${r.query}`.toLowerCase();

  const dot = el('span', 'pg-act-dot ' + level);
  const dur = formatPgDuration(r.duration);
  dot.title = r.blockedBy.length
    ? i18n.t('db_activity_blocked_by', { pids: r.blockedBy.join(', ') })
    : r.state === 'active'
      ? i18n.t('db_activity_running_for', { dur: dur })
      : `${r.state}${r.xactDuration >= 0 ? ' · ' + i18n.t('db_activity_xact', { dur: formatPgDuration(r.xactDuration) }) : ''}`;
  row.appendChild(dot);

  const meta = el('div', 'docker-meta');

  const line = el('span', 'pg-act-head');
  const pid = el('span', 'pg-act-pid');
  pid.textContent = 'pid ' + r.pid;
  const time = el('span', 'pg-act-dur ' + level);
  time.textContent = r.state === 'active' ? dur : formatPgDuration(r.stateDuration);
  const who = el('span', 'pg-act-who');
  who.textContent = [r.user, r.application].filter(Boolean).join(' · ');
  who.title = [r.client && `client ${r.client}`, r.application].filter(Boolean).join(' · ');
  line.appendChild(pid);
  line.appendChild(time);
  line.appendChild(who);
  meta.appendChild(line);

  // stato: attesa, blocco, transazione aperta
  const notes = [];
  if (r.state !== 'active') notes.push(r.state);
  if (r.waitType) notes.push(i18n.t('db_activity_waiting', { event: `${r.waitType}/${r.waitEvent || '?'}` }));
  if (r.state !== 'active' && r.xactDuration >= 0) {
    notes.push(i18n.t('db_activity_xact', { dur: formatPgDuration(r.xactDuration) }));
  }
  if (notes.length) {
    const st = el('span', 'pg-act-state ' + level);
    st.textContent = notes.join(' · ');
    meta.appendChild(st);
  }
  if (r.blockedBy.length) {
    const bl = el('span', 'pg-act-blocked');
    bl.textContent = i18n.t('db_activity_blocked_by', { pids: r.blockedBy.join(', ') });
    // se il bloccante è in elenco, un clic lo evidenzia
    if (r.blockedBy.some((p) => present.has(p))) {
      bl.classList.add('link');
      bl.addEventListener('click', () => highlightPgRow(row.parentNode, r.blockedBy));
    }
    meta.appendChild(bl);
  }

  const q = el('span', 'pg-act-query');
  q.textContent = r.query || '—';
  q.title = i18n.t('db_activity_expand');
  q.addEventListener('click', () => q.classList.toggle('expanded'));
  meta.appendChild(q);

  const btns = el('div', 'docker-actions');
  const cancelBtn = el('button', 'docker-btn d-logs');
  cancelBtn.innerHTML = `<i class="fa-solid fa-ban"></i><span class="lbl">${i18n.t('db_activity_cancel')}</span>`;
  cancelBtn.title = i18n.t('db_activity_cancel_hint');
  cancelBtn.addEventListener('click', () => pgSignalRow(tab, src, r, 'cancel', cancelBtn, reload));
  const killBtn = el('button', 'docker-btn d-down');
  killBtn.innerHTML = `<i class="fa-solid fa-plug-circle-xmark"></i><span class="lbl">${i18n.t('db_activity_terminate')}</span>`;
  killBtn.title = i18n.t('db_activity_terminate_hint');
  killBtn.addEventListener('click', () => pgSignalRow(tab, src, r, 'terminate', killBtn, reload));
  btns.appendChild(cancelBtn);
  btns.appendChild(killBtn);

  row.appendChild(meta);
  row.appendChild(btns);
  return row;
}

/** Lampeggia le righe dei pid indicati (chi blocca la query selezionata). */
function highlightPgRow(container, pids) {
  if (!container) return;
  pids.forEach((p) => {
    const target = container.querySelector(`.pg-act-row[data-pid="${p}"]`);
    if (!target) return;
    target.classList.remove('flash');
    target.scrollIntoView({ block: 'nearest' });
    // riavvia l'animazione anche se la classe c'era già
    void target.offsetWidth;
    target.classList.add('flash');
  });
}

/** Annulla la query o chiude la connessione, previa conferma. */
async function pgSignalRow(tab, src, r, mode, btn, reload) {
  const confirmKey = mode === 'terminate'
    ? 'db_activity_confirm_terminate'
    : 'db_activity_confirm_cancel';
  if (!confirm(i18n.t(confirmKey, { pid: r.pid, source: pgSourceLabel(src) }))) return;
  btn.disabled = true;
  try {
    const ok = await window.api.pgSignal(tab.id, src, r.pid, mode);
    if (ok) {
      toast(i18n.t(mode === 'terminate' ? 'db_activity_terminated' : 'db_activity_cancelled',
        { pid: r.pid }));
    } else {
      toast(i18n.t('db_activity_signal_failed', { pid: r.pid }), true);
    }
    if (reload) reload();
  } catch (e) {
    toast(i18n.t('db_action_error', { error: e.message }), true);
  } finally {
    btn.disabled = false;
  }
}

/** Esegue il dump (custom, struttura + dati) del database in un file locale scelto,
 *  mostrando una barra di avanzamento sotto la riga (come il Manual Pull). */
async function dbDump(tab, d, group, btn) {
  const localPath = await window.api.pgDumpPick(d.name);
  if (!localPath) return; // scelta annullata

  // box di avanzamento sotto la riga del database (riusa lo stile docker-mp)
  const row = btn.closest('.docker-row');
  const next = row && row.nextElementSibling;
  if (next && next.classList.contains('docker-mp')) next.remove();
  const box = el('div', 'docker-mp running indeterminate');
  const status = el('div', 'docker-mp-status');
  status.textContent = i18n.t('db_dump_running', { name: d.name });
  const bar = el('div', 'docker-mp-bar');
  const fill = el('div', 'docker-mp-fill');
  bar.appendChild(fill);
  box.appendChild(status);
  box.appendChild(bar);
  if (row) row.parentNode.insertBefore(box, row.nextElementSibling);

  btn.disabled = true;
  const opId = 'dump' + (++pgOpSeq);
  const onProg = (p) => {
    if (p.opId !== opId) return;
    if (typeof p.pct === 'number') {
      box.classList.remove('indeterminate');
      fill.style.width = p.pct + '%';
    } else {
      box.classList.add('indeterminate');
    }
    if (p.text) status.textContent = p.text;
  };
  pgProgressHandlers.add(onProg);

  try {
    await window.api.pgDumpRun(tab.id, opId, group, d.name, localPath);
    box.classList.remove('indeterminate');
    fill.style.width = '100%';
    status.textContent = i18n.t('db_dump_done', { name: d.name });
    toast(i18n.t('db_dump_done', { name: d.name }));
    setTimeout(() => box.remove(), 4000);
  } catch (e) {
    box.classList.remove('indeterminate', 'running');
    status.textContent = i18n.t('db_action_error', { error: e.message });
    status.classList.add('err');
    toast(i18n.t('db_action_error', { error: e.message }), true);
  } finally {
    btn.disabled = false;
    pgProgressHandlers.delete(onProg);
  }
}

/** Ripristina un dump scelto dal disco nel database selezionato (sovrascrive). */
async function dbRestore(tab, d, group, btn) {
  const localPath = await window.api.pgRestorePick();
  if (!localPath) return; // scelta annullata
  if (!confirm(i18n.t('confirm_db_restore', { name: d.name }))) return;
  btn.disabled = true;
  toast(i18n.t('db_restore_running', { name: d.name }));
  try {
    await window.api.pgRestoreRun(tab.id, group, d.name, localPath);
    toast(i18n.t('db_restore_done', { name: d.name }));
  } catch (e) {
    toast(i18n.t('db_action_error', { error: e.message }), true);
  } finally {
    btn.disabled = false;
  }
}

/**
 * Apre una console psql sul database scelto, nel terminale della scheda.
 * Per i database dentro un container si usa `docker exec -it … psql`,
 * altrimenti si accede come utente di sistema `postgres` sull'host.
 */
function openPsql(tab, d, group) {
  bumpOverlaySeq(tab);
  const ov = tab.hostEl.querySelector('.ll-overlay');
  if (ov) ov.remove();
  tab.term.focus();
  const wait = returnToHostShell(tab); // esci da eventuali log/shell aperti
  const run = () => {
    tab.term.clear();
    const cmd = group && group.source === 'container'
      ? `docker exec -it ${shQuote(group.container)} psql -U ${shQuote(group.user || 'postgres')} -d ${shQuote(d.name)}`
      : `sudo -u postgres psql -d ${shQuote(d.name)}`;
    termWrite(tab, `clear && ${cmd}\r`);
    tab.termState = 'shell'; // \q o exit riportano alla shell host
  };
  wait ? setTimeout(run, wait) : run();
}

/**
 * Riporta il terminale alla shell host prima di lanciare un comando docker
 * interattivo. Se stiamo seguendo dei log (logs -f) manda Ctrl+C; se siamo
 * dentro la shell di un container manda `exit`. Lo stato torna a 'host' appena
 * la shell host stampa un nuovo prompt (marker CWD gestito in onCwd), quindi
 * un'uscita manuale dell'utente non provoca un `exit` di troppo (che chiuderebbe
 * la sessione SSH). Ritorna i ms di attesa consigliati prima del comando dopo.
 */
function returnToHostShell(tab) {
  if (tab.termState === 'logs') {
    termWrite(tab, '\x03'); // Ctrl+C: interrompe il follow dei log
    tab.termState = 'host';
    return 150;
  }
  if (tab.termState === 'shell') {
    termWrite(tab, 'exit\r'); // esce dalla shell del container
    tab.termState = 'host';
    return 250;
  }
  return 0;
}

async function dockerAction(tab, action, c, btn) {
  // i log vanno mostrati live nel terminale (come cat/grep)
  if (action === 'logs') {
    bumpOverlaySeq(tab);
    const ov = tab.hostEl.querySelector('.ll-overlay');
    if (ov) ov.remove();
    tab.term.focus();
    const follow = c.running ? '-f ' : '';
    const wait = returnToHostShell(tab); // esci da log/shell aperti in precedenza
    const run = () => {
      termWrite(tab, `docker logs --tail 200 ${follow}${shQuote(c.id)}\r`);
      if (follow) tab.termState = 'logs'; // il follow blocca il prompt finché non si esce
    };
    wait ? setTimeout(run, wait) : run();
    return;
  }

  // Shell: entra nel container nel terminale (docker exec -it ... bash/sh)
  if (action === 'shell') {
    bumpOverlaySeq(tab);
    const ov = tab.hostEl.querySelector('.ll-overlay');
    if (ov) ov.remove();
    tab.term.focus();
    const wait = returnToHostShell(tab); // esci da log/shell aperti in precedenza
    const run = () => {
      tab.term.clear(); // pulisce lo scrollback prima di entrare
      const inner = 'if command -v bash >/dev/null 2>&1; then exec bash; else exec sh; fi';
      termWrite(tab, `clear && docker exec -it ${shQuote(c.name)} sh -c ${shQuote(inner)}\r`);
      tab.termState = 'shell'; // ora siamo dentro al container
    };
    wait ? setTimeout(run, wait) : run();
    return;
  }

  // Browser: apre la porta esposta dal container nel browser di sistema
  if (action === 'browser') {
    openContainerBrowser(tab, c, btn);
    return;
  }

  const labels = {
    up: i18n.t('docker_up'),
    stop: i18n.t('docker_stop'),
    restart: i18n.t('docker_restart'),
    down: i18n.t('docker_down'),
    pull: i18n.t('docker_pull'),
  };
  if (action === 'down' && !confirm(i18n.t('confirm_docker_down', { name: c.name }))) return;

  const orig = btn ? btn.innerHTML : '';
  if (btn) { btn.disabled = true; btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i>'; }
  try {
    toast(i18n.t('docker_action_loading', { action: labels[action], name: c.name }));
    await window.api.dockerAction(tab.id, action, c);
    toast(i18n.t('docker_action_done', { action: labels[action], name: c.name }));
    showDocker(tab); // ricarica lo stato
  } catch (e) {
    toast(i18n.t('docker_action_error', { action: labels[action], error: e.message }), true);
    if (btn) { btn.disabled = false; btn.innerHTML = orig; }
  }
}

/** Apre nel browser di sistema la porta esposta dal container (http://host:porta). */
function openContainerBrowser(tab, c, btn) {
  const ports = c.ports || [];
  if (!ports.length) return toast(i18n.t('docker_no_ports'), true);
  const host = tab.server.host;
  const open = (p) => window.api.openExternal(`http://${host}:${p}`);
  if (ports.length === 1) return open(ports[0]);
  // più porte: menu di scelta accanto al pulsante
  const rect = btn ? btn.getBoundingClientRect() : { left: 100, bottom: 100 };
  openContextMenu(rect.left, rect.bottom, ports.map((p) => ({
    icon: 'fa-solid fa-globe',
    label: i18n.t('docker_port_label', { port: p }),
    action: () => open(p),
  })));
}

// ============================================================================
// IMMAGINI DOCKER
// ============================================================================

async function showImages(tab) {
  const pending = openPendingOverlay(tab, i18n.t('images_loading'), { panel: 'images' });
  let composeImgs, localImgs;
  try {
    [composeImgs, localImgs] = await Promise.all([
      window.api.composeImages(tab.id),
      window.api.listImages(tab.id),
    ]);
  } catch (e) {
    pending.remove();
    return toast(i18n.t('docker_action_error', { action: 'Immagini', error: e.message }), true);
  }
  if (!pending.alive()) return;

  const old = tab.hostEl.querySelector('.ll-overlay');
  if (old) old.remove();

  const overlay = el('div', 'll-overlay docker-overlay');
  overlay.dataset.panel = 'images'; // permette all'aggiornamento di riusare il pannello
  const grip = el('div', 'll-resize');
  overlay.appendChild(grip);
  setupOverlayResize(grip, overlay, tab);
  if (tab.llHeight) { overlay.style.height = tab.llHeight + 'px'; overlay.style.maxHeight = 'none'; }

  const head = el('div', 'll-head');
  const info = el('span');
  info.innerHTML = i18n.t('docker_images_title');
  const actions = el('span', 'll-head-actions');
  const refreshBtn = makeRefreshButton();
  refreshBtn.addEventListener('click', () => showImages(tab));
  const closeBtn = el('button');
  closeBtn.innerHTML = '<i class="fa-solid fa-xmark"></i>';
  closeBtn.title = 'Chiudi';
  closeBtn.addEventListener('click', () => overlay.remove());
  actions.appendChild(refreshBtn);
  actions.appendChild(closeBtn);
  head.appendChild(info);
  head.appendChild(actions);
  overlay.appendChild(head);

  // --- Sezione 1: immagini dichiarate nei compose (collassata di default) ---
  const g1 = makeCollapsibleHeader(i18n.t('docker_images_in_compose', { count: composeImgs.length }));
  overlay.appendChild(g1.header);
  const s1 = buildImageSection(
    composeImgs.map((it) => ({ text: it.image, row: makeComposeImageRow(tab, it.image) })),
    i18n.t('docker_no_images')
  );
  overlay.appendChild(s1.section);
  g1.attach(s1.section, true);

  // --- Sezione 2: immagini presenti (docker images, espansa) ---
  const g2 = makeCollapsibleHeader(i18n.t('docker_images_available', { count: localImgs.length }));
  overlay.appendChild(g2.header);
  const s2 = buildImageSection(
    localImgs.map((img) => ({
      text: `${img.ref || `${img.repo}:${img.tag}`} ${img.id || ''}`,
      row: makeLocalImageRow(tab, img),
    })),
    i18n.t('docker_images_none_available')
  );
  overlay.appendChild(s2.section);
  g2.attach(s2.section, false);

  tab.hostEl.appendChild(overlay);
  // focus sulla ricerca della seconda sezione (quella espansa)
  if (s2.input) setTimeout(() => s2.input.focus(), 0);
}

/** Crea un'intestazione di sezione collassabile con freccia. */
function makeCollapsibleHeader(html) {
  const header = el('div', 'docker-group collapsible');
  const caret = el('i', 'fa-solid fa-chevron-down caret');
  const label = el('span');
  label.innerHTML = html;
  header.appendChild(caret);
  header.appendChild(label);
  return {
    header,
    attach(content, collapsed) {
      const apply = () => {
        const isCol = header.classList.contains('collapsed');
        content.style.display = isCol ? 'none' : '';
        caret.classList.toggle('fa-chevron-right', isCol);
        caret.classList.toggle('fa-chevron-down', !isCol);
      };
      header.classList.toggle('collapsed', collapsed);
      apply();
      header.addEventListener('click', () => {
        header.classList.toggle('collapsed');
        apply();
      });
    },
  };
}

/** Costruisce una sezione di immagini con barra di ricerca che filtra le righe.
 *  Ritorna { section, input } (input è la barra di ricerca, o null se vuota). */
function buildImageSection(items, emptyText) {
  const section = el('div', 'img-section');
  if (!items.length) {
    const empty = el('div', 'docker-empty');
    empty.textContent = emptyText;
    section.appendChild(empty);
    return { section, input: null };
  }

  const bar = el('div', 'll-search');
  const icon = el('i', 'fa-solid fa-magnifying-glass');
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'search-input';
  input.placeholder = i18n.t('docker_filter_images');
  bar.appendChild(icon);
  bar.appendChild(input);
  section.appendChild(bar);

  const list = el('div', 'img-list');
  items.forEach((it) => list.appendChild(it.row));
  section.appendChild(list);

  const noRes = el('div', 'docker-empty');
  noRes.textContent = i18n.t('docker_no_results');
  noRes.style.display = 'none';
  section.appendChild(noRes);

  input.addEventListener('keydown', (e) => e.stopPropagation());
  input.addEventListener('input', () => {
    const q = input.value.trim().toLowerCase();
    let visible = 0;
    items.forEach((it) => {
      const match = !q || it.text.toLowerCase().includes(q);
      it.row.style.display = match ? '' : 'none';
      if (match) visible++;
    });
    noRes.style.display = visible ? 'none' : '';
  });

  return { section, input };
}

function makeComposeImageRow(tab, image) {
  const row = el('div', 'docker-row');
  const meta = el('div', 'docker-meta');
  const name = el('span', 'docker-name');
  name.innerHTML = `<i class="fa-solid fa-box"></i> ${escapeHtml(image)}`;
  name.title = image;
  meta.appendChild(name);

  const btns = el('div', 'docker-actions');
  const pullBtn = el('button', 'docker-btn d-pull');
  pullBtn.innerHTML = `<i class="fa-solid fa-cloud-arrow-down"></i> ${i18n.t('docker_pull')}`;
  pullBtn.title = i18n.t('docker_pull') + ' ' + image;
  pullBtn.addEventListener('click', () => imageAction(tab, 'pull', { ref: image }, pullBtn));
  const manualBtn = el('button', 'docker-btn d-manual');
  manualBtn.innerHTML = `<i class="fa-solid fa-download"></i> ${i18n.t('docker_manual_pull')}`;
  manualBtn.title = i18n.t('docker_manual_pull_title', { image: image });
  manualBtn.addEventListener('click', () => openManualPull(tab, image, row));
  btns.appendChild(pullBtn);
  btns.appendChild(manualBtn);

  row.appendChild(meta);
  row.appendChild(btns);
  return row;
}

function makeLocalImageRow(tab, img) {
  const row = el('div', 'docker-row');
  const meta = el('div', 'docker-meta');
  const name = el('span', 'docker-name');
  const label = img.ref || `${img.repo}:${img.tag}`;
  name.innerHTML = `<i class="fa-solid fa-box-archive"></i> ${escapeHtml(label)}`;
  name.title = `${label} — ${img.id}`;
  const sub = el('span', 'docker-img');
  const parts = [img.size, img.created, img.id].filter(Boolean);
  sub.textContent = parts.join(' · ');
  meta.appendChild(name);
  meta.appendChild(sub);

  const btns = el('div', 'docker-actions');
  const pullBtn = el('button', 'docker-btn d-pull');
  pullBtn.innerHTML = `<i class="fa-solid fa-cloud-arrow-down"></i> ${i18n.t('docker_pull')}`;
  if (img.ref) {
    pullBtn.title = i18n.t('docker_pull') + ' ' + img.ref;
    pullBtn.addEventListener('click', () => imageAction(tab, 'pull', img, pullBtn));
  } else {
    pullBtn.disabled = true;
    pullBtn.title = i18n.t('docker_pull_not_available');
  }
  const delBtn = el('button', 'docker-btn d-down');
  delBtn.innerHTML = `<i class="fa-solid fa-trash"></i> ${i18n.t('docker_delete_image')}`;
  delBtn.title = i18n.t('docker_delete_image');
  delBtn.addEventListener('click', () => imageAction(tab, 'delete', img, delBtn));
  btns.appendChild(pullBtn);
  btns.appendChild(delBtn);

  row.appendChild(meta);
  row.appendChild(btns);
  return row;
}

async function imageAction(tab, action, img, btn) {
  const labels = {
    pull: i18n.t('docker_pull'),
    delete: i18n.t('docker_delete_image'),
  };
  const name = img.ref || img.id || '';
  if (action === 'delete' && !confirm(i18n.t('confirm_delete_image', { name: name }))) return;

  const orig = btn ? btn.innerHTML : '';
  if (btn) { btn.disabled = true; btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i>'; }
  try {
    toast(i18n.t('docker_action_loading', { action: labels[action], name: name }));
    await window.api.imageAction(tab.id, action, img);
    toast(i18n.t('docker_action_done', { action: labels[action], name: name }));
    showImages(tab);
  } catch (e) {
    toast(i18n.t('docker_action_error', { action: labels[action], error: e.message }), true);
    if (btn) { btn.disabled = false; btn.innerHTML = orig; }
  }
}

// ============================================================================
// SCREEN (GNU screen)
// ============================================================================

async function showScreens(tab) {
  const pending = openPendingOverlay(tab, i18n.t('screens_loading'), { panel: 'screens' });
  let screens;
  try {
    screens = await window.api.screenList(tab.id);
  } catch (e) {
    pending.remove();
    return toast(i18n.t('docker_action_error', { action: 'Screen', error: e.message }), true);
  }
  if (!pending.alive()) return;

  const old = tab.hostEl.querySelector('.ll-overlay');
  if (old) old.remove();

  const overlay = el('div', 'll-overlay docker-overlay');
  overlay.dataset.panel = 'screens'; // permette all'aggiornamento di riusare il pannello
  const grip = el('div', 'll-resize');
  overlay.appendChild(grip);
  setupOverlayResize(grip, overlay, tab);
  if (tab.llHeight) { overlay.style.height = tab.llHeight + 'px'; overlay.style.maxHeight = 'none'; }

  const head = el('div', 'll-head');
  const info = el('span');
  info.innerHTML = i18n.t('screen_sessions_title', { count: screens.length });
  const actions = el('span', 'll-head-actions');
  const detachBtn = el('button');
  detachBtn.innerHTML = '<i class="fa-solid fa-right-from-bracket"></i>';
  detachBtn.title = i18n.t('screen_detach_all');
  detachBtn.addEventListener('click', () => {
    overlay.remove();
    tab.term.focus();
    termWrite(tab, '\x01d'); // Ctrl-A, poi d
    setTimeout(() => showScreens(tab), 400);
  });
  const refreshBtn = makeRefreshButton();
  refreshBtn.addEventListener('click', () => showScreens(tab));
  const closeBtn = el('button');
  closeBtn.innerHTML = '<i class="fa-solid fa-xmark"></i>';
  closeBtn.title = 'Chiudi';
  closeBtn.addEventListener('click', () => overlay.remove());
  actions.appendChild(detachBtn);
  actions.appendChild(refreshBtn);
  actions.appendChild(closeBtn);
  head.appendChild(info);
  head.appendChild(actions);
  overlay.appendChild(head);

  // --- barra di creazione di un nuovo screen (non vi si entra) ---
  const newBar = el('div', 'docker-mp');
  const newTop = el('div', 'docker-mp-top');
  const newIcon = el('i', 'fa-solid fa-plus');
  const newInput = document.createElement('input');
  newInput.type = 'text';
  newInput.className = 'docker-mp-input';
  newInput.placeholder = i18n.t('screen_create_placeholder');
  const createBtn = el('button', 'docker-btn d-up');
  createBtn.innerHTML = `<i class="fa-solid fa-plus"></i> ${i18n.t('screen_create_button')}`;
  const doCreate = () => createScreen(tab, newInput.value, newInput);
  createBtn.addEventListener('click', doCreate);
  newInput.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') { e.preventDefault(); doCreate(); }
  });
  newTop.appendChild(newIcon);
  newTop.appendChild(newInput);
  newTop.appendChild(createBtn);
  newBar.appendChild(newTop);
  overlay.appendChild(newBar);

  if (!screens.length) {
    const empty = el('div', 'docker-empty');
    empty.textContent = i18n.t('screen_no_sessions');
    overlay.appendChild(empty);
  } else {
    screens.forEach((s) => overlay.appendChild(makeScreenRow(tab, s)));
  }

  tab.hostEl.appendChild(overlay);
  setTimeout(() => newInput.focus(), 0);
}

function makeScreenRow(tab, s) {
  const attached = /attached/i.test(s.status);
  const row = el('div', 'docker-row' + (attached ? '' : ' stopped'));

  const dot = el('span', 'docker-dot' + (attached ? ' on' : ''));
  dot.title = s.status;
  row.appendChild(dot);

  const meta = el('div', 'docker-meta');
  const name = el('span', 'docker-name');
  name.innerHTML = `<i class="fa-brands fa-buffer"></i> ${escapeHtml(s.name)}`;
  name.title = s.full;
  const sub = el('span', 'docker-img');
  sub.textContent = `${s.full} · ${s.status}`;
  meta.appendChild(name);
  meta.appendChild(sub);

  const btns = el('div', 'docker-actions');
  const enterBtn = el('button', 'docker-btn d-shell');
  enterBtn.innerHTML = `<i class="fa-solid fa-right-to-bracket"></i> ${i18n.t('screen_enter')}`;
  enterBtn.title = i18n.t('screen_enter') + ' ' + s.name;
  enterBtn.addEventListener('click', () => enterScreen(tab, s));
  const delBtn = el('button', 'docker-btn d-down');
  delBtn.innerHTML = `<i class="fa-solid fa-trash"></i> ${i18n.t('screen_kill')}`;
  delBtn.title = i18n.t('screen_kill') + ' ' + s.name;
  delBtn.addEventListener('click', () => killScreen(tab, s, delBtn));
  btns.appendChild(enterBtn);
  // il detach ha senso solo se lo screen è attualmente attaccato
  if (attached) {
    const detBtn = el('button', 'docker-btn d-stop');
    detBtn.innerHTML = `<i class="fa-solid fa-right-from-bracket"></i> ${i18n.t('screen_detach')}`;
    detBtn.title = i18n.t('screen_detach') + ' ' + s.name;
    detBtn.addEventListener('click', () => detachScreenRow(tab, s, detBtn));
    btns.appendChild(detBtn);
  }
  btns.appendChild(delBtn);

  row.appendChild(meta);
  row.appendChild(btns);
  return row;
}

async function createScreen(tab, name, input) {
  const n = String(name || '').trim();
  if (!n) return toast(i18n.t('generic_error', { error: 'nome' }), true);
  if (/\s/.test(n)) return toast(i18n.t('screen_invalid_name'), true);
  try {
    toast(i18n.t('screen_creating'));
    await window.api.screenCreate(tab.id, n);
    if (input) input.value = '';
    toast(i18n.t('screen_created', { name: n }));
    showScreens(tab); // ricarica la lista (senza entrarci)
  } catch (e) {
    toast(i18n.t('screen_create_error', { error: e.message }), true);
  }
}

/** Entra nello screen nel terminale. `-d -r` lo stacca da eventuali altre
 *  sessioni e lo riattacca qui, evitando l'errore "Attached elsewhere". */
function enterScreen(tab, s) {
  bumpOverlaySeq(tab);
  const ov = tab.hostEl.querySelector('.ll-overlay');
  if (ov) ov.remove();
  tab.term.clear();
  tab.term.focus();
  termWrite(tab, `clear && screen -d -r ${shQuote(s.full)}\r`);
  showScreenBar(tab, s.name);
  // rimuove l'eventuale barra in basso lasciata da versioni precedenti
  setTimeout(() => { window.api.screenClearStatus(tab.id, s.full).catch(() => {}); }, 600);
}

/** Mostra l'intestazione "sei dentro lo screen". */
function showScreenBar(tab, name) {
  if (!tab.screenBarEl) return;
  tab.screenBarNameEl.textContent = name;
  tab.screenBarEl.classList.remove('hidden');
  // ignora i marker STY in arrivo subito dopo l'attach (residui della shell esterna)
  tab.screenBarShownAt = Date.now();
  if (tab.fit) setTimeout(() => { tab.fit.fit(); }, 0);
}

/** Nasconde l'intestazione dello screen (siamo tornati alla shell esterna). */
function hideScreenBar(tab) {
  if (!tab.screenBarEl || tab.screenBarEl.classList.contains('hidden')) return;
  tab.screenBarEl.classList.add('hidden');
  if (tab.fit) setTimeout(() => { tab.fit.fit(); }, 0);
}

/** Stacca dallo screen inviando Ctrl-A D al terminale. */
function detachScreen(tab) {
  tab.term.focus();
  termWrite(tab, '\x01d'); // Ctrl-A, poi d
  hideScreenBar(tab);
}

/** Stacca uno screen attaccato (dalla lista). Se era attaccato in questo
 *  terminale, il terminale torna alla shell esterna. */
async function detachScreenRow(tab, s, btn) {
  const orig = btn ? btn.innerHTML : '';
  if (btn) { btn.disabled = true; btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i>'; }
  try {
    await window.api.screenDetach(tab.id, s.full);
    toast(i18n.t('screen_detach_done', { name: s.name }));
    hideScreenBar(tab); // se era attaccato qui
    showScreens(tab);
  } catch (e) {
    toast(i18n.t('screen_detach_error', { error: e.message }), true);
    if (btn) { btn.disabled = false; btn.innerHTML = orig; }
  }
}

async function killScreen(tab, s, btn) {
  if (!confirm(i18n.t('confirm_delete_screen', { name: s.name }))) return;
  const orig = btn ? btn.innerHTML : '';
  if (btn) { btn.disabled = true; btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i>'; }
  try {
    toast(i18n.t('listing_loading'));
    await window.api.screenKill(tab.id, s.full);
    toast(i18n.t('screen_deleted', { name: s.name }));
    showScreens(tab);
  } catch (e) {
    toast(i18n.t('screen_delete_error', { error: e.message }), true);
    if (btn) { btn.disabled = false; btn.innerHTML = orig; }
  }
}

// ============================================================================
// CRONTAB (root, via sudo)
// ============================================================================

// riga cron: schedule (@keyword oppure 5 campi) + comando
const CRON_LINE_RE = /^(@\w+|(?:\S+\s+){4}\S+)\s+(.+)$/;

/** True se la stringa ha la forma di una pianificazione cron valida. */
function looksLikeCronSchedule(s) {
  const t = String(s).trim();
  if (/^@(reboot|yearly|annually|monthly|weekly|daily|midnight|hourly)$/i.test(t)) return true;
  const fields = t.split(/\s+/);
  if (fields.length !== 5) return false;
  return fields.every((f) => /^[\dA-Za-z*\/,-]+$/.test(f)) && fields.some((f) => /[\d*]/.test(f));
}

/**
 * Analizza il testo del crontab. Ritorna { lines, jobs }: `lines` sono le righe
 * grezze (per riscrivere il file preservando commenti e variabili), `jobs` le
 * voci riconosciute come job cron — attive, oppure commentate = "in pausa".
 */
// righe d'esempio dei crontab di default delle distro: da non mostrare mai
const CRON_EXAMPLE_MARKER = '/var/backups/home.tgz';

function parseCrontab(text) {
  const lines = String(text || '').replace(/\r/g, '').split('\n');
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  const jobs = [];
  lines.forEach((raw, idx) => {
    const line = raw.trim();
    if (!line) return;
    if (line.includes(CRON_EXAMPLE_MARKER)) return;
    if (line.startsWith('#')) {
      const inner = line.replace(/^#+\s*/, '');
      const m = inner.match(CRON_LINE_RE);
      if (m && looksLikeCronSchedule(m[1])) {
        jobs.push({ idx, schedule: m[1].trim(), command: m[2].trim(), paused: true });
      }
      return;
    }
    if (/^\w+\s*=/.test(line)) return; // variabile d'ambiente (PATH=, MAILTO=…)
    const m = line.match(CRON_LINE_RE);
    if (m && looksLikeCronSchedule(m[1])) {
      jobs.push({ idx, schedule: m[1].trim(), command: m[2].trim(), paused: false });
    }
  });
  return { lines, jobs };
}

/** Nome (tradotto) del giorno della settimana cron: 0/7 = domenica. */
function cronDayName(n) {
  return i18n.t('cron_day_' + (Number(n) % 7));
}

/** Descrizione human-readable di una pianificazione cron (fallback: la stringa grezza). */
function humanizeCron(schedule) {
  const s = String(schedule).trim();
  const kw = {
    '@reboot': 'cron_at_reboot',
    '@hourly': 'cron_every_hour',
    '@daily': 'cron_every_day',
    '@midnight': 'cron_every_day',
    '@weekly': 'cron_every_week',
    '@monthly': 'cron_every_month',
    '@yearly': 'cron_every_year',
    '@annually': 'cron_every_year',
  };
  if (kw[s.toLowerCase()]) return i18n.t(kw[s.toLowerCase()]);

  const f = s.split(/\s+/);
  if (f.length !== 5) return s;
  const [min, hour, dom, mon, dow] = f;
  const num = (x) => /^\d+$/.test(x);
  const time = (h, m) => `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
  let m;

  // i mesi ristretti non hanno una forma leggibile: si mostra l'espressione grezza
  if (mon !== '*') return s;

  // suffisso per il giorno della settimana: singolo, intervallo (1-5) o lista (1,3,5)
  let dowSuffix = null;
  if (dow === '*') dowSuffix = '';
  else if (num(dow)) dowSuffix = ' (' + cronDayName(dow) + ')';
  else if ((m = dow.match(/^(\d+)-(\d+)$/)))
    dowSuffix = ' ' + i18n.t('cron_on_days_range', { from: cronDayName(m[1]), to: cronDayName(m[2]) });
  else if (/^\d+(,\d+)+$/.test(dow))
    dowSuffix = ' (' + dow.split(',').map(cronDayName).join(', ') + ')';
  if (dowSuffix === null) return s;

  // suffisso per la fascia oraria (es. 6-20)
  const hourRange = hour.match(/^(\d+)-(\d+)$/);
  const hourSuffix = hourRange
    ? ' ' + i18n.t('cron_between_hours', { from: hourRange[1], to: hourRange[2] })
    : '';

  const numList = (x) => /^\d+(,\d+)+$/.test(x);

  // pattern basati sul minuto, validi con ora piena o fascia oraria
  if ((hour === '*' || hourRange) && dom === '*' && mon === '*') {
    let base = null;
    if (min === '*') base = i18n.t('cron_every_minute');
    else if ((m = min.match(/^\*\/(\d+)$/))) base = i18n.t('cron_every_n_minutes', { n: m[1] });
    else if (num(min)) base = i18n.t('cron_every_hour_at', { m: min });
    else if (numList(min)) base = i18n.t('cron_every_hour_at', { m: min.split(',').join(', ') });
    if (base) return base + hourSuffix + dowSuffix;
  }

  if (num(min) && (m = hour.match(/^\*\/(\d+)$/)) && dom === '*' && mon === '*')
    return i18n.t('cron_every_n_hours', { n: m[1], m: min }) + dowSuffix;
  // lista di ore (es. 4,13,20): un'esecuzione al giorno per ciascun orario
  if (num(min) && numList(hour) && dom === '*' && mon === '*') {
    const times = hour.split(',').map((h) => time(h, min)).join(', ');
    return i18n.t('cron_every_day_at', { time: times }) + dowSuffix;
  }
  if (num(min) && num(hour) && dom === '*' && mon === '*') {
    if (num(dow)) return i18n.t('cron_every_week_at', { day: cronDayName(dow), time: time(hour, min) });
    if (dowSuffix) return i18n.t('cron_every_day_at', { time: time(hour, min) }) + dowSuffix;
    return i18n.t('cron_every_day_at', { time: time(hour, min) });
  }
  if (num(min) && num(hour) && num(dom) && mon === '*' && dow === '*')
    return i18n.t('cron_every_month_at', { d: dom, time: time(hour, min) });
  return s;
}

async function showCrontab(tab) {
  const pending = openPendingOverlay(tab, i18n.t('crontab_loading'), { panel: 'crontab' });
  let text;
  try {
    text = await window.api.cronRead(tab.id);
  } catch (e) {
    pending.remove();
    return toast(i18n.t('cron_error', { error: e.message }), true);
  }
  if (!pending.alive()) return;
  const { lines, jobs } = parseCrontab(text);

  const overlay = el('div', 'll-overlay docker-overlay');
  overlay.dataset.panel = 'crontab'; // permette all'aggiornamento di riusare il pannello
  const grip = el('div', 'll-resize');
  overlay.appendChild(grip);
  setupOverlayResize(grip, overlay, tab);
  if (tab.llHeight) { overlay.style.height = tab.llHeight + 'px'; overlay.style.maxHeight = 'none'; }

  const head = el('div', 'll-head');
  const info = el('span');
  info.innerHTML = i18n.t('cron_title', { count: jobs.length });
  const actions = el('span', 'll-head-actions');
  const addBtn = el('button');
  addBtn.innerHTML = '<i class="fa-solid fa-plus"></i>';
  addBtn.title = i18n.t('cron_add_button');
  addBtn.addEventListener('click', () => {
    const existing = overlay.querySelector('.cron-form');
    if (existing) { existing.remove(); return; }
    const form = makeCronForm(tab, lines, null);
    overlay.insertBefore(form, head.nextElementSibling);
  });
  const refreshBtn = makeRefreshButton();
  refreshBtn.addEventListener('click', () => showCrontab(tab));
  const closeBtn = el('button');
  closeBtn.innerHTML = '<i class="fa-solid fa-xmark"></i>';
  closeBtn.title = 'Chiudi';
  closeBtn.addEventListener('click', () => overlay.remove());
  if (feature('cron.edit')) actions.appendChild(addBtn);
  actions.appendChild(refreshBtn);
  actions.appendChild(closeBtn);
  head.appendChild(info);
  head.appendChild(actions);
  overlay.appendChild(head);

  if (!jobs.length) {
    const empty = el('div', 'docker-empty');
    empty.textContent = i18n.t('cron_no_jobs');
    overlay.appendChild(empty);
  } else {
    jobs.forEach((job) => overlay.appendChild(makeCronRow(tab, job, lines)));
  }

  swapPanelOverlay(tab, overlay);
}

function makeCronRow(tab, job, lines) {
  const row = el('div', 'docker-row' + (job.paused ? ' stopped' : ''));

  const dot = el('span', 'docker-dot' + (job.paused ? '' : ' on'));
  dot.title = job.paused ? i18n.t('cron_paused_label') : humanizeCron(job.schedule);
  row.appendChild(dot);

  const meta = el('div', 'docker-meta');
  const name = el('span', 'docker-name');
  const ico = el('i', 'fa-solid fa-clock');
  name.appendChild(ico);
  name.appendChild(document.createTextNode(' '));
  appendCronCommand(tab, name, job.command);
  name.title = job.command;
  const sub = el('span', 'docker-img');
  const human = humanizeCron(job.schedule);
  sub.textContent = [
    human !== job.schedule ? human : null,
    job.schedule,
    job.paused ? i18n.t('cron_paused_label') : null,
  ].filter(Boolean).join(' · ');
  sub.title = sub.textContent;
  meta.appendChild(name);
  meta.appendChild(sub);
  row.appendChild(meta);
  // edizione lite: solo l'elenco, nessuna azione
  if (!feature('cron.edit')) return row;

  const btns = el('div', 'docker-actions');

  const pauseBtn = el('button', 'docker-btn ' + (job.paused ? 'd-up' : 'd-stop'));
  pauseBtn.innerHTML = job.paused
    ? `<i class="fa-solid fa-play"></i><span class="lbl">${i18n.t('cron_resume')}</span>`
    : `<i class="fa-solid fa-pause"></i><span class="lbl">${i18n.t('cron_pause')}</span>`;
  pauseBtn.title = job.paused ? i18n.t('cron_resume') : i18n.t('cron_pause');
  pauseBtn.addEventListener('click', () => toggleCronPause(tab, job, lines, pauseBtn));
  btns.appendChild(pauseBtn);

  const editBtn = el('button', 'docker-btn d-restart');
  editBtn.innerHTML = `<i class="fa-solid fa-pen"></i><span class="lbl">${i18n.t('cron_edit')}</span>`;
  editBtn.title = i18n.t('cron_edit');
  editBtn.addEventListener('click', () => {
    const next = row.nextElementSibling;
    if (next && next.classList.contains('cron-form')) { next.remove(); return; }
    const form = makeCronForm(tab, lines, job);
    row.parentNode.insertBefore(form, row.nextElementSibling);
  });
  btns.appendChild(editBtn);

  const delBtn = el('button', 'docker-btn d-down');
  delBtn.innerHTML = `<i class="fa-solid fa-trash"></i><span class="lbl">${i18n.t('cron_delete')}</span>`;
  delBtn.title = i18n.t('cron_delete');
  delBtn.addEventListener('click', () => deleteCron(tab, job, lines, delBtn));
  btns.appendChild(delBtn);

  row.appendChild(btns);
  return row;
}

// percorsi assoluti che sembrano script: cliccabili, aprono l'editor embeddato
const CRON_SCRIPT_RE = /\/(?:[^\s;|&<>'"]+\/)*[^\s;|&<>'"]+\.(?:sh|bash|py|pl|rb|php|js|mjs|cjs)\b/g;

/** Rende il comando nel container, con gli script come link cliccabili. */
function appendCronCommand(tab, container, command) {
  let last = 0;
  for (const m of command.matchAll(CRON_SCRIPT_RE)) {
    if (m.index > last) container.appendChild(document.createTextNode(command.slice(last, m.index)));
    const path = m[0];
    const link = el('span', 'cron-link');
    link.textContent = path;
    link.title = i18n.t('cron_open_script', { path: path });
    link.addEventListener('click', (e) => {
      e.stopPropagation();
      const name = path.split('/').pop();
      // senza editor (edizione lite) lo script si mostra nel terminale
      if (feature('files.edit')) openEmbeddedEditor(tab, { name }, path);
      else termWrite(tab, `cat ${shQuote(path)}\r`);
    });
    container.appendChild(link);
    last = m.index + path.length;
  }
  if (last < command.length) container.appendChild(document.createTextNode(command.slice(last)));
}

/** Riscrive l'intero crontab a partire dalle righe e ricarica la lista. */
async function saveCrontabLines(tab, lines) {
  await window.api.cronWrite(tab.id, lines.join('\n'));
  toast(i18n.t('cron_saved'));
  showCrontab(tab);
}

/** Mette in pausa (commenta) o riattiva (scommenta) un job. */
async function toggleCronPause(tab, job, lines, btn) {
  const orig = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i>';
  try {
    lines[job.idx] = job.paused
      ? `${job.schedule} ${job.command}`
      : `# ${job.schedule} ${job.command}`;
    await saveCrontabLines(tab, lines);
  } catch (e) {
    toast(i18n.t('cron_error', { error: e.message }), true);
    btn.disabled = false;
    btn.innerHTML = orig;
  }
}

async function deleteCron(tab, job, lines, btn) {
  if (!confirm(i18n.t('confirm_delete_cron', { command: job.command }))) return;
  const orig = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i>';
  try {
    lines.splice(job.idx, 1);
    await saveCrontabLines(tab, lines);
  } catch (e) {
    toast(i18n.t('cron_error', { error: e.message }), true);
    btn.disabled = false;
    btn.innerHTML = orig;
  }
}

/**
 * Prova a ricondurre una pianificazione cron a uno dei preset del form.
 * Ritorna { freq, ...valori } oppure { freq: 'custom', raw } se non riconosciuta.
 */
function cronToPreset(schedule) {
  const f = String(schedule).trim().split(/\s+/);
  if (f.length !== 5) return { freq: 'custom', raw: schedule };
  const [min, hour, dom, mon, dow] = f;
  const num = (x) => /^\d+$/.test(x);
  let m;
  if ((m = min.match(/^\*\/(\d+)$/)) && hour === '*' && dom === '*' && mon === '*' && dow === '*')
    return { freq: 'minutes', n: +m[1] };
  if (num(min) && hour === '*' && dom === '*' && mon === '*' && dow === '*')
    return { freq: 'hourly', min: +min };
  if (num(min) && num(hour) && dom === '*' && mon === '*' && dow === '*')
    return { freq: 'daily', min: +min, hour: +hour };
  if (num(min) && num(hour) && dom === '*' && mon === '*' && num(dow))
    return { freq: 'weekly', min: +min, hour: +hour, dow: +dow % 7 };
  if (num(min) && num(hour) && num(dom) && mon === '*' && dow === '*')
    return { freq: 'monthly', min: +min, hour: +hour, dom: +dom };
  return { freq: 'custom', raw: schedule };
}

/**
 * Form inline (stile Manual Pull) per creare o modificare un job cron.
 * `job` = null per una nuova voce. Frequenze human-readable + modalità custom.
 */
function makeCronForm(tab, lines, job) {
  const box = el('div', 'docker-mp cron-form');

  // --- riga frequenza ---
  const freqRow = el('div', 'cron-form-row');
  const freqLbl = el('span', 'cron-form-label');
  freqLbl.textContent = i18n.t('cron_freq_label');
  const freqSel = document.createElement('select');
  freqSel.className = 'cron-select';
  [
    ['minutes', i18n.t('cron_freq_minutes')],
    ['hourly', i18n.t('cron_freq_hourly')],
    ['daily', i18n.t('cron_freq_daily')],
    ['weekly', i18n.t('cron_freq_weekly')],
    ['monthly', i18n.t('cron_freq_monthly')],
    ['custom', i18n.t('cron_freq_custom')],
  ].forEach(([v, label]) => {
    const o = document.createElement('option');
    o.value = v;
    o.textContent = label;
    freqSel.appendChild(o);
  });
  const params = el('span', 'cron-form-params');
  freqRow.appendChild(freqLbl);
  freqRow.appendChild(freqSel);
  freqRow.appendChild(params);
  box.appendChild(freqRow);

  // --- riga comando ---
  const cmdRow = el('div', 'cron-form-row');
  const cmdIcon = el('i', 'fa-solid fa-terminal');
  const cmdInput = document.createElement('input');
  cmdInput.type = 'text';
  cmdInput.className = 'docker-mp-input';
  cmdInput.placeholder = i18n.t('cron_command_placeholder');
  const saveBtn = el('button', 'docker-btn d-up');
  saveBtn.innerHTML = `<i class="fa-solid fa-floppy-disk"></i> ${i18n.t('cron_save')}`;
  cmdRow.appendChild(cmdIcon);
  cmdRow.appendChild(cmdInput);
  cmdRow.appendChild(saveBtn);
  box.appendChild(cmdRow);

  const status = el('div', 'docker-mp-status');
  box.appendChild(status);

  // input dinamici per i parametri della frequenza scelta
  const mkNum = (value, min, max, width) => {
    const inp = document.createElement('input');
    inp.type = 'number';
    inp.className = 'cron-num';
    inp.min = min; inp.max = max; inp.value = value;
    if (width) inp.style.width = width;
    return inp;
  };
  const mkTime = (h, m) => {
    const inp = document.createElement('input');
    inp.type = 'time';
    inp.className = 'cron-time';
    inp.value = `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
    return inp;
  };
  const mkText = (value, placeholder) => {
    const inp = document.createElement('input');
    inp.type = 'text';
    inp.className = 'docker-mp-input cron-raw';
    inp.value = value || '';
    inp.placeholder = placeholder;
    return inp;
  };
  const mkLabel = (key) => {
    const s = el('span', 'cron-form-hint');
    s.textContent = i18n.t(key);
    return s;
  };

  const preset = job ? cronToPreset(job.schedule) : { freq: 'daily', hour: 0, min: 0 };
  const fields = {};

  const renderParams = (freq) => {
    params.innerHTML = '';
    if (freq === 'minutes') {
      fields.n = mkNum(preset.n || 5, 1, 59, '64px');
      params.appendChild(mkLabel('cron_every_label'));
      params.appendChild(fields.n);
      params.appendChild(mkLabel('cron_minutes_suffix'));
    } else if (freq === 'hourly') {
      fields.min = mkNum(preset.min || 0, 0, 59, '64px');
      params.appendChild(mkLabel('cron_at_minute'));
      params.appendChild(fields.min);
    } else if (freq === 'daily') {
      fields.time = mkTime(preset.hour ?? 0, preset.min ?? 0);
      params.appendChild(mkLabel('cron_at_time'));
      params.appendChild(fields.time);
    } else if (freq === 'weekly') {
      fields.dow = document.createElement('select');
      fields.dow.className = 'cron-select';
      for (let d = 0; d < 7; d++) {
        const o = document.createElement('option');
        o.value = d;
        o.textContent = cronDayName(d);
        fields.dow.appendChild(o);
      }
      fields.dow.value = preset.dow ?? 1;
      fields.time = mkTime(preset.hour ?? 0, preset.min ?? 0);
      params.appendChild(fields.dow);
      params.appendChild(mkLabel('cron_at_time'));
      params.appendChild(fields.time);
    } else if (freq === 'monthly') {
      fields.dom = mkNum(preset.dom || 1, 1, 31, '64px');
      fields.time = mkTime(preset.hour ?? 0, preset.min ?? 0);
      params.appendChild(mkLabel('cron_on_day'));
      params.appendChild(fields.dom);
      params.appendChild(mkLabel('cron_at_time'));
      params.appendChild(fields.time);
    } else { // custom
      fields.raw = mkText(preset.raw || (job && job.schedule) || '', i18n.t('cron_custom_placeholder'));
      params.appendChild(fields.raw);
    }
  };

  freqSel.value = preset.freq;
  renderParams(preset.freq);
  freqSel.addEventListener('change', () => renderParams(freqSel.value));
  if (job) cmdInput.value = job.command;

  const buildSchedule = () => {
    const freq = freqSel.value;
    const t = () => {
      const [h, m] = (fields.time.value || '00:00').split(':');
      return { h: +h, m: +m };
    };
    if (freq === 'minutes') {
      const n = Math.max(1, Math.min(59, parseInt(fields.n.value, 10) || 0));
      return n ? `*/${n} * * * *` : null;
    }
    if (freq === 'hourly') {
      const m = parseInt(fields.min.value, 10);
      return m >= 0 && m <= 59 ? `${m} * * * *` : null;
    }
    if (freq === 'daily') { const { h, m } = t(); return `${m} ${h} * * *`; }
    if (freq === 'weekly') { const { h, m } = t(); return `${m} ${h} * * ${fields.dow.value}`; }
    if (freq === 'monthly') {
      const d = parseInt(fields.dom.value, 10);
      if (!(d >= 1 && d <= 31)) return null;
      const { h, m } = t();
      return `${m} ${h} ${d} * *`;
    }
    const raw = fields.raw.value.trim();
    return looksLikeCronSchedule(raw) ? raw : null;
  };

  const save = async () => {
    const schedule = buildSchedule();
    if (!schedule) {
      status.textContent = i18n.t('cron_invalid');
      status.classList.add('err');
      return;
    }
    const command = cmdInput.value.trim();
    if (!command) {
      status.textContent = i18n.t('cron_command_required');
      status.classList.add('err');
      return;
    }
    status.classList.remove('err');
    saveBtn.disabled = true;
    try {
      const entry = (job && job.paused ? '# ' : '') + `${schedule} ${command}`;
      if (job) lines[job.idx] = entry;
      else lines.push(entry);
      await saveCrontabLines(tab, lines);
    } catch (e) {
      saveBtn.disabled = false;
      status.textContent = i18n.t('cron_error', { error: e.message });
      status.classList.add('err');
      if (job) lines[job.idx] = (job.paused ? '# ' : '') + `${job.schedule} ${job.command}`;
      else lines.pop();
    }
  };
  saveBtn.addEventListener('click', save);
  cmdInput.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') { e.preventDefault(); save(); }
    else if (e.key === 'Escape') { e.preventDefault(); box.remove(); }
  });

  setTimeout(() => cmdInput.focus(), 0);
  return box;
}

// ============================================================================
// MONITOR DI SISTEMA (dischi + CPU/RAM/rete in tempo reale)
// ============================================================================

const MON_INTERVAL = 1000; // frequenza di aggiornamento
const MON_HIST = 60;       // punti di storico nei grafici (~2 minuti)
const SVG_NS = 'http://www.w3.org/2000/svg';

/** Soglie di colore condivise da barre, percentuali e grafici. */
function levelClass(v) {
  return v >= 90 ? 'crit' : v >= 75 ? 'warn' : 'ok';
}

/**
 * Dashboard di sistema: unisce `df` (dischi) e le metriche in stile htop
 * (CPU per core, memoria, swap, rete, load, processi) in un pannello che si aggiorna
 * ogni 2 secondi finché resta aperto e la scheda è visibile.
 */
async function showMonitor(tab) {
  // chiudi eventuali overlay già aperti (listing / docker / monitor precedente)
  bumpOverlaySeq(tab);
  const old = tab.hostEl.querySelector('.ll-overlay');
  if (old) old.remove();

  const overlay = el('div', 'll-overlay mon-overlay');
  const grip = el('div', 'll-resize');
  overlay.appendChild(grip);
  setupOverlayResize(grip, overlay, tab);
  if (tab.llHeight) { overlay.style.height = tab.llHeight + 'px'; overlay.style.maxHeight = 'none'; }

  const head = el('div', 'll-head');
  const info = el('span', 'mon-head');
  const title = el('span', 'mon-head-title');
  title.innerHTML = `<i class="fa-solid fa-gauge-high"></i> ${i18n.t('monitor_title')}`;
  const headInfo = el('span', 'mon-head-info');
  info.appendChild(title);
  info.appendChild(headInfo);
  const actions = el('span', 'll-head-actions');
  const closeBtn = el('button');
  closeBtn.innerHTML = '<i class="fa-solid fa-xmark"></i>';
  closeBtn.title = i18n.t('tf_close');
  closeBtn.addEventListener('click', () => overlay.remove());
  actions.appendChild(closeBtn);
  head.appendChild(info);
  head.appendChild(actions);
  overlay.appendChild(head);

  const notice = el('div', 'mon-notice');
  notice.innerHTML = `<i class="fa-solid fa-circle-notch fa-spin"></i> ${escapeHtml(i18n.t('monitor_loading'))}`;
  overlay.appendChild(notice);

  const body = el('div', 'mon-body hidden');

  // ---- riquadro CPU ----
  const cpuCard = el('div', 'mon-card');
  const cpuBig = el('span', 'mon-big');
  cpuBig.textContent = '—';
  const cpuSub = el('span', 'mon-sub');
  cpuCard.appendChild(makeCardHead('fa-solid fa-microchip', i18n.t('monitor_cpu'), cpuSub, cpuBig));
  const cpuSpark = makeSpark('cpu');
  cpuCard.appendChild(cpuSpark.svg);
  const cores = el('div', 'mon-cores');
  cpuCard.appendChild(cores);
  const cpuKv = el('div', 'mon-kv');
  cpuCard.appendChild(cpuKv);

  // ---- riquadro memoria ----
  const memCard = el('div', 'mon-card');
  const memBig = el('span', 'mon-big');
  memBig.textContent = '—';
  const memSub = el('span', 'mon-sub');
  memCard.appendChild(makeCardHead('fa-solid fa-memory', i18n.t('monitor_ram'), memSub, memBig));
  const memSpark = makeSpark('mem');
  memCard.appendChild(memSpark.svg);
  // barra a segmenti: in uso | cache/buffer | libera (spazio residuo)
  const stack = el('div', 'mon-stack');
  const segUsed = el('div', 'mon-seg used');
  const segCache = el('div', 'mon-seg cache');
  stack.appendChild(segUsed);
  stack.appendChild(segCache);
  memCard.appendChild(stack);
  const legend = el('div', 'mon-legend');
  legend.innerHTML =
    `<span><i class="dot used"></i>${i18n.t('monitor_used')}</span>` +
    `<span><i class="dot cache"></i>${i18n.t('monitor_cache')}</span>` +
    `<span><i class="dot free"></i>${i18n.t('monitor_free')}</span>`;
  memCard.appendChild(legend);
  const memKv = el('div', 'mon-kv');
  memCard.appendChild(memKv);

  // ---- riquadro rete ----
  const netCard = el('div', 'mon-card');
  const netBig = el('span', 'mon-big rate');
  netBig.textContent = '—';
  const netSub = el('span', 'mon-sub');
  netCard.appendChild(makeCardHead('fa-solid fa-network-wired', i18n.t('monitor_net'), netSub, netBig));
  // due serie sovrapposte sullo stesso grafico: traffico in entrata e in uscita
  const netSpark = makeSpark('net', ['rx', 'tx']);
  netCard.appendChild(netSpark.svg);
  const netLegend = el('div', 'mon-legend');
  const netIn = makeLegendVal(netLegend, 'rx', i18n.t('monitor_net_in'));
  const netOut = makeLegendVal(netLegend, 'tx', i18n.t('monitor_net_out'));
  netCard.appendChild(netLegend);
  const netKv = el('div', 'mon-kv');
  netCard.appendChild(netKv);

  const grid = el('div', 'mon-grid');
  grid.appendChild(cpuCard);
  grid.appendChild(memCard);
  grid.appendChild(netCard);
  body.appendChild(grid);

  // ---- dischi ----
  const diskSection = el('div', 'mon-section');
  diskSection.appendChild(makeSectionTitle('fa-solid fa-hard-drive', i18n.t('monitor_disks')));
  const diskBox = el('div', 'mon-disks');
  diskSection.appendChild(diskBox);
  body.appendChild(diskSection);

  // ---- processi ----
  const procSection = el('div', 'mon-section');
  procSection.appendChild(makeSectionTitle('fa-solid fa-list-ol', i18n.t('monitor_procs')));
  const procBox = el('div', 'mon-procs');
  procSection.appendChild(procBox);
  body.appendChild(procSection);

  overlay.appendChild(body);
  tab.hostEl.appendChild(overlay);

  tab.monitor = {
    overlay, notice, body, headInfo,
    cpuBig, cpuSub, cpuKv, cpuSpark, cores,
    memBig, memSub, memKv, memSpark, segUsed, segCache,
    netCard, netBig, netSub, netKv, netSpark, netIn, netOut,
    diskBox, procBox, diskSig: null, diskRefs: new Map(),
    hist: { cpu: [], mem: [], netRx: [], netTx: [] },
  };

  let busy = false;
  const tick = async () => {
    // il pannello è stato chiuso (o sostituito da un altro): ferma il polling
    if (!overlay.isConnected) {
      clearInterval(tab.monitor && tab.monitor.timer);
      if (tab.monitor && tab.monitor.overlay === overlay) tab.monitor = null;
      return;
    }
    // scheda non visibile o connessione caduta: niente interrogazioni inutili
    if (busy || tab.dead || !tab.paneEl.classList.contains('visible')) return;
    busy = true;
    try {
      updateMonitor(tab, await window.api.sysStats(tab.id));
    } catch (e) {
      notice.textContent = i18n.t('monitor_error', { error: e.message });
      notice.classList.remove('hidden');
    } finally {
      busy = false;
    }
  };
  tab.monitor.timer = setInterval(tick, MON_INTERVAL);
  tick();
}

/** Intestazione di un riquadro: icona, titolo, sottotitolo e valore grande. */
function makeCardHead(icon, label, subEl, bigEl) {
  const h = el('div', 'mon-card-head');
  const i = el('i', icon);
  const t = el('span', 'mon-card-title');
  t.textContent = label;
  h.appendChild(i);
  h.appendChild(t);
  h.appendChild(subEl);
  h.appendChild(bigEl);
  return h;
}

/**
 * Voce di legenda con pallino colorato e valore aggiornabile: ritorna l'elemento
 * del valore, così l'aggiornamento non ricostruisce il DOM.
 */
function makeLegendVal(box, dotCls, label) {
  const wrap = el('span');
  wrap.appendChild(el('i', 'dot ' + dotCls));
  wrap.appendChild(document.createTextNode(label + ' '));
  const val = el('b');
  val.textContent = '—';
  wrap.appendChild(val);
  box.appendChild(wrap);
  return val;
}

function makeSectionTitle(icon, label) {
  const d = el('div', 'mon-section-title');
  d.innerHTML = `<i class="${icon}"></i> ${escapeHtml(label)}`;
  return d;
}

/**
 * Grafico sparkline in SVG (area + linea + linee guida). Usa `currentColor` così
 * il colore arriva dal tema via CSS. Con `series` disegna una coppia area/linea
 * per ciascun nome (usato dalla rete per entrata e uscita nello stesso grafico).
 */
function makeSpark(cls, series = null) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', 'mon-spark ' + cls);
  svg.setAttribute('viewBox', '0 0 100 34');
  svg.setAttribute('preserveAspectRatio', 'none');
  [25, 50, 75].forEach((p) => {
    const ln = document.createElementNS(SVG_NS, 'line');
    const y = (34 - (p / 100) * 34).toFixed(2);
    ln.setAttribute('x1', '0');
    ln.setAttribute('x2', '100');
    ln.setAttribute('y1', y);
    ln.setAttribute('y2', y);
    ln.setAttribute('class', 'mon-spark-grid');
    svg.appendChild(ln);
  });
  const layers = (series || [null]).map((name) => {
    const suffix = name ? ' ' + name : '';
    const area = document.createElementNS(SVG_NS, 'path');
    area.setAttribute('class', 'mon-spark-area' + suffix);
    const line = document.createElementNS(SVG_NS, 'path');
    line.setAttribute('class', 'mon-spark-line' + suffix);
    return { area, line };
  });
  // prima tutte le aree, poi tutte le linee: così un'area non copre la linea di
  // una serie disegnata prima
  layers.forEach((ly) => svg.appendChild(ly.area));
  layers.forEach((ly) => svg.appendChild(ly.line));
  return {
    svg,
    /**
     * `values` è la serie da disegnare, o un array di serie se il grafico è
     * multi-serie. `max` è il fondo scala (100 per le percentuali).
     */
    draw(values, max) {
      const sets = series ? values : [values];
      layers.forEach((ly, i) => {
        const { l, a } = sparkPaths(sets[i] || [], 100, 34, max);
        ly.line.setAttribute('d', l);
        ly.area.setAttribute('d', a);
      });
    },
  };
}

/**
 * Percorsi SVG di linea e area: la serie scorre da destra verso sinistra.
 * `max` è il fondo scala, 100 di default (metriche in percentuale).
 */
function sparkPaths(values, w, h, max = 100) {
  if (!values.length) return { l: '', a: '' };
  const top = max > 0 ? max : 100;
  const step = w / (MON_HIST - 1);
  const pts = values.map((v, i) => {
    const x = w - (values.length - 1 - i) * step;
    const y = h - 1 - (Math.max(0, Math.min(top, v)) / top) * (h - 2);
    return [x.toFixed(2), y.toFixed(2)];
  });
  const l = pts.map(([x, y], i) => `${i ? 'L' : 'M'}${x},${y}`).join(' ');
  const a = `${l} L${pts[pts.length - 1][0]},${h} L${pts[0][0]},${h} Z`;
  return { l, a };
}

/** Applica al pannello lo snapshot arrivato dal server. */
function updateMonitor(tab, s) {
  const m = tab.monitor;
  if (!m) return;

  if (!s.cpu && !s.mem) {
    m.notice.textContent = i18n.t('monitor_no_data');
    m.notice.classList.remove('hidden');
    m.body.classList.add('hidden');
    return;
  }
  m.notice.classList.add('hidden');
  m.body.classList.remove('hidden');

  const headBits = [];
  if (s.uptime != null) headBits.push(`${i18n.t('monitor_uptime')} ${formatUptime(s.uptime)}`);
  if (s.procsRunning) headBits.push(`${i18n.t('monitor_tasks')} ${s.procsRunning}`);
  m.headInfo.textContent = headBits.join('  ·  ');

  // ---- CPU ----
  if (s.cpu && s.cpu.all != null) {
    push(m.hist.cpu, s.cpu.all);
    m.cpuBig.textContent = Math.round(s.cpu.all) + '%';
    m.cpuBig.className = 'mon-big ' + levelClass(s.cpu.all);
    m.cpuSpark.draw(m.hist.cpu);
    m.cpuSub.textContent = [
      s.cpuModel,
      s.cpu.cores.length ? i18n.t('monitor_cores', { n: s.cpu.cores.length }) : '',
    ].filter(Boolean).join(' · ');
    m.cpuSub.title = s.cpuModel || '';
    renderCores(m.cores, s.cpu.cores);
    const kv = [];
    if (s.load) kv.push(`${i18n.t('monitor_load')} ${s.load.map((v) => v.toFixed(2)).join('  ')}`);
    if (s.cpu.iowait != null) kv.push(`${i18n.t('monitor_iowait')} ${s.cpu.iowait.toFixed(1)}%`);
    m.cpuKv.textContent = kv.join('  ·  ');
  }

  // ---- memoria ----
  if (s.mem) {
    const pct = (s.mem.used / s.mem.total) * 100;
    const cache = s.mem.buffers + s.mem.cached;
    push(m.hist.mem, pct);
    m.memBig.textContent = Math.round(pct) + '%';
    m.memBig.className = 'mon-big ' + levelClass(pct);
    m.memSpark.draw(m.hist.mem);
    m.memSub.textContent = humanSize(s.mem.total);
    m.segUsed.style.width = pct.toFixed(1) + '%';
    m.segCache.style.width = Math.min(100 - pct, (cache / s.mem.total) * 100).toFixed(1) + '%';
    const kv = [
      i18n.t('monitor_used_of', { used: humanSize(s.mem.used), total: humanSize(s.mem.total) }),
      `${i18n.t('monitor_cache')} ${humanSize(cache)}`,
    ];
    if (s.mem.swapTotal) {
      kv.push(`${i18n.t('monitor_swap')} ${humanSize(s.mem.swapUsed)} / ${humanSize(s.mem.swapTotal)}`);
    }
    m.memKv.textContent = kv.join('  ·  ');
  }

  // ---- rete ----
  if (s.net) {
    m.netCard.classList.remove('hidden');
    push(m.hist.netRx, s.net.rx);
    push(m.hist.netTx, s.net.tx);
    const scale = netScale(Math.max(...m.hist.netRx, ...m.hist.netTx));
    m.netSpark.draw([m.hist.netRx, m.hist.netTx], scale);
    m.netBig.textContent = rateText(s.net.rx + s.net.tx);
    m.netSub.textContent = i18n.t('monitor_net_scale', { value: rateText(scale) });
    m.netIn.textContent = rateText(s.net.rx);
    m.netOut.textContent = rateText(s.net.tx);
    const kv = [
      i18n.t('monitor_net_total', {
        in: humanSize(s.net.ifaces.reduce((n, i) => n + i.rxTotal, 0)),
        out: humanSize(s.net.ifaces.reduce((n, i) => n + i.txTotal, 0)),
      }),
    ];
    // le interfacce che non hanno mai visto un byte sono rumore (down, non usate)
    const names = s.net.ifaces.filter((i) => i.rxTotal || i.txTotal).map((i) => i.name);
    if (names.length) kv.push(names.slice(0, 4).join(' '));
    m.netKv.textContent = kv.join('  ·  ');
  } else {
    // niente /proc/net/dev su questo sistema: il riquadro non ha nulla da dire
    m.netCard.classList.add('hidden');
  }

  renderDisks(m, s.disks || []);
  renderProcs(m.procBox, s.procs || []);
}

/** Velocità di trasferimento leggibile: "1.2 MB/s". */
function rateText(bytesPerSec) {
  return humanSize(Math.round(bytesPerSec)) + '/s';
}

/**
 * Fondo scala del grafico di rete: parte da 64 KB/s e raddoppia finché contiene
 * il picco dello storico. Raddoppiare invece di adattarsi al valore esatto evita
 * che la scala (e quindi la forma della curva) balli a ogni aggiornamento.
 */
function netScale(peak) {
  let s = 64 * 1024;
  while (s < peak) s *= 2;
  return s;
}

function push(arr, v) {
  arr.push(v);
  if (arr.length > MON_HIST) arr.shift();
}

/** Barrette verticali, una per core (stile htop). */
function renderCores(box, cores) {
  if (box.childElementCount !== cores.length) {
    box.innerHTML = '';
    cores.forEach((_, i) => {
      const c = el('div', 'mon-core');
      const f = el('div', 'mon-core-fill');
      c.appendChild(f);
      c.dataset.i = i;
      box.appendChild(c);
    });
  }
  cores.forEach((v, i) => {
    const c = box.children[i];
    const f = c.firstChild;
    f.style.height = Math.max(2, Math.min(100, v)).toFixed(1) + '%';
    f.className = 'mon-core-fill ' + levelClass(v);
    c.title = `core ${i}: ${Math.round(v)}%`;
  });
}

/**
 * Barre di occupazione dei filesystem. Le righe vengono ricostruite solo se
 * l'elenco dei mount cambia, altrimenti si aggiornano in place (transizioni fluide).
 */
function renderDisks(m, disks) {
  const sig = disks.map((d) => d.mount).join('|');
  if (m.diskSig !== sig) {
    m.diskSig = sig;
    m.diskRefs = new Map();
    m.diskBox.innerHTML = '';
    if (!disks.length) {
      const empty = el('div', 'mon-empty');
      empty.textContent = i18n.t('monitor_no_disks');
      m.diskBox.appendChild(empty);
    }
    disks.forEach((d) => {
      const row = el('div', 'mon-disk');
      const top = el('div', 'mon-disk-top');
      const mount = el('span', 'mon-disk-mount');
      mount.textContent = d.mount;
      mount.title = d.fs;
      const val = el('span', 'mon-disk-val');
      const pct = el('span', 'mon-disk-pct');
      top.appendChild(mount);
      top.appendChild(val);
      top.appendChild(pct);
      const bar = el('div', 'mon-bar');
      const fill = el('div', 'mon-bar-fill');
      bar.appendChild(fill);
      row.appendChild(top);
      row.appendChild(bar);
      m.diskBox.appendChild(row);
      m.diskRefs.set(d.mount, { val, pct, fill });
    });
  }
  disks.forEach((d) => {
    const r = m.diskRefs.get(d.mount);
    if (!r) return;
    r.val.textContent = `${humanSize(d.used)} / ${humanSize(d.size)}` +
      `  ·  ${i18n.t('monitor_free')} ${humanSize(d.avail)}`;
    r.pct.textContent = Math.round(d.pct) + '%';
    r.pct.className = 'mon-disk-pct ' + levelClass(d.pct);
    r.fill.style.width = d.pct.toFixed(1) + '%';
    r.fill.className = 'mon-bar-fill ' + levelClass(d.pct);
  });
}

/** Tabella dei processi più esosi (ordinati per CPU, come htop). */
function renderProcs(box, procs) {
  box.innerHTML = '';
  const head = el('div', 'mon-proc head');
  const cols = [
    ['p-pid', 'PID'],
    ['p-user', i18n.t('monitor_col_user')],
    ['p-cmd', i18n.t('monitor_col_cmd')],
    ['p-cpu', 'CPU%'],
    ['p-mem', 'RAM%'],
  ];
  cols.forEach(([cls, label]) => {
    const c = el('span', cls);
    c.textContent = label;
    head.appendChild(c);
  });
  box.appendChild(head);

  if (!procs.length) {
    const empty = el('div', 'mon-empty');
    empty.textContent = i18n.t('monitor_no_procs');
    box.appendChild(empty);
    return;
  }
  procs.forEach((p) => {
    const row = el('div', 'mon-proc');
    const vals = [
      ['p-pid', p.pid],
      ['p-user', p.user],
      ['p-cmd', p.cmd],
      ['p-cpu ' + levelClass(p.cpu), p.cpu.toFixed(1)],
      ['p-mem ' + levelClass(p.mem), p.mem.toFixed(1)],
    ];
    vals.forEach(([cls, v]) => {
      const c = el('span', cls);
      c.textContent = v;
      row.appendChild(c);
    });
    row.title = `${p.cmd} (pid ${p.pid})`;
    box.appendChild(row);
  });
}

/** Uptime in forma compatta: "3g 4h", "5h 12m", "42m". */
function formatUptime(sec) {
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const mi = Math.floor((sec % 3600) / 60);
  const u = { d: i18n.t('monitor_unit_d'), h: i18n.t('monitor_unit_h'), m: i18n.t('monitor_unit_m') };
  if (d) return `${d}${u.d} ${h}${u.h}`;
  if (h) return `${h}${u.h} ${mi}${u.m}`;
  return `${mi}${u.m}`;
}

// --- Manual Pull ------------------------------------------------------------

let mpOpSeq = 0;
const mpProgressHandlers = new Set();

// avanzamento dump database (stesso meccanismo del Manual Pull)
let pgOpSeq = 0;
const pgProgressHandlers = new Set();

/** Ripulisce un riferimento immagine incollato (toglie "docker pull " e apici). */
function cleanImageRef(raw) {
  return String(raw || '')
    .trim()
    .replace(/^docker\s+pull\s+/i, '')
    .replace(/^['"]|['"]$/g, '')
    .trim();
}

/** Valida un riferimento immagine con digest: repo[:tag]@sha256:<64hex>. */
function isValidImageRef(s) {
  return /^[\w][\w./-]*(:[\w][\w.-]*)?@sha256:[a-f0-9]{64}$/i.test(s);
}

/** Apre (o richiude) il form inline di Manual Pull sotto la riga dell'immagine.
 *  `targetImage` è l'immagine (dal compose) con cui ritaggare sul remoto. */
function openManualPull(tab, targetImage, anchorRow) {
  const next = anchorRow.nextElementSibling;
  if (next && next.classList.contains('docker-mp')) { next.remove(); return; }

  const box = el('div', 'docker-mp');
  const top = el('div', 'docker-mp-top');
  const icon = el('i', 'fa-solid fa-download');
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'docker-mp-input';
  input.placeholder = i18n.t('docker_manual_pull_placeholder');
  const go = el('button', 'docker-btn d-manual');
  go.innerHTML = `<i class="fa-solid fa-play"></i> ${i18n.t('docker_manual_pull')}`;
  top.appendChild(icon);
  top.appendChild(input);
  top.appendChild(go);

  const status = el('div', 'docker-mp-status');
  status.textContent = i18n.t('docker_manual_pull_destination', { image: targetImage });
  const bar = el('div', 'docker-mp-bar');
  const fill = el('div', 'docker-mp-fill');
  bar.appendChild(fill);

  box.appendChild(top);
  box.appendChild(status);
  box.appendChild(bar);
  anchorRow.parentNode.insertBefore(box, anchorRow.nextElementSibling);
  input.focus();

  const ui = { box, status, fill, go, input };
  const start = () => startManualPull(tab, targetImage, input.value, ui);
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') { e.preventDefault(); start(); }
    else if (e.key === 'Escape') { e.preventDefault(); if (!ui.running) box.remove(); }
  });
  go.addEventListener('click', start);
}

async function startManualPull(tab, targetImage, raw, ui) {
  if (ui.running) return;
  const image = cleanImageRef(raw);
  if (!isValidImageRef(image)) {
    ui.status.textContent = i18n.t('docker_manual_pull_invalid');
    ui.status.classList.add('err');
    return;
  }
  ui.status.classList.remove('err');
  ui.input.value = image; // mostra il valore ripulito
  ui.input.disabled = true;
  ui.go.disabled = true;
  ui.running = true;
  ui.box.classList.add('running');

  const opId = 'mp' + (++mpOpSeq);
  const onProg = (p) => {
    if (p.opId !== opId) return;
    if (typeof p.pct === 'number') {
      ui.box.classList.remove('indeterminate');
      ui.fill.style.width = p.pct + '%';
    } else {
      ui.box.classList.add('indeterminate');
    }
    if (p.text) ui.status.textContent = p.text;
  };
  mpProgressHandlers.add(onProg);

  try {
    const res = await window.api.manualPull(tab.id, opId, image, targetImage);
    ui.box.classList.remove('indeterminate');
    ui.fill.style.width = '100%';
    const tag = (res && res.targetImage) || targetImage;
    ui.status.textContent = i18n.t('docker_manual_pull_done', { image: tag });
    toast(i18n.t('docker_manual_pull_done', { image: tag }));
    showImages(tab); // ricarica lo stato (rimuove il form)
  } catch (e) {
    ui.box.classList.remove('indeterminate', 'running');
    ui.status.textContent = i18n.t('docker_manual_pull_error', { error: e.message });
    ui.status.classList.add('err');
    ui.input.disabled = false;
    ui.go.disabled = false;
    ui.running = false;
  } finally {
    mpProgressHandlers.delete(onProg);
  }
}

// ============================================================================
// MENU CONTESTUALI
// ============================================================================

/**
 * Voce di menu condizionata all'edizione: null (scartata da openContextMenu)
 * se la funzione `key` di src/edition.js non è disponibile.
 */
const ifFeature = (key, item) => (feature(key) ? item : null);

/** Voci di menu ricorrenti (creazione, importazione, incolla). */
const newFileItem = (tab, cwd) => ifFeature('files.create', {
  icon: 'fa-solid fa-file-circle-plus', label: i18n.t('new_file'),
  action: () => newFilePrompt(tab, cwd),
});
const newFolderItem = (tab, cwd) => ifFeature('files.create', {
  icon: 'fa-solid fa-folder-plus', label: i18n.t('new_folder'),
  action: () => newFolderPrompt(tab, cwd),
});
const importItem = (tab, cwd) => ifFeature('files.import', {
  icon: 'fa-solid fa-file-import', label: i18n.t('import_file'),
  action: () => importLocal(tab, cwd),
});
const pasteItem = (tab, cwd) => ifFeature('files.paste', {
  icon: 'fa-solid fa-paste',
  label: i18n.t(remoteClipboard && remoteClipboard.mode === 'cut' ? 'paste_move' : 'paste')
    + (remoteClipboard ? ` (${clipboardLabel()})` : ''),
  disabled: !remoteClipboard,
  action: () => pasteEntry(tab, cwd),
});

function openEntryContextMenu(e, tab, entry, fullPath, cwd, row) {
  // sulla voce ".." hanno senso solo creazione e incolla: tutto il resto
  // agirebbe sulla cartella superiore, che non è quello che si intende fare
  if (entry.name === '..') {
    return openContextMenu(e.clientX, e.clientY, [
      newFileItem(tab, cwd), newFolderItem(tab, cwd), importItem(tab, cwd), pasteItem(tab, cwd),
    ]);
  }

  const sel = selectedItems(tab, cwd);
  // clic dentro una selezione multipla: il menu agisce su tutta la selezione
  if (sel.length > 1 && tab.sel.has(entry.name)) {
    const count = sel.length;
    return openContextMenu(e.clientX, e.clientY, [
      { icon: 'fa-solid fa-download', label: i18n.t('sel_download', { count: count }),
        action: () => downloadItems(tab, sel) },
      { sep: true },
      ifFeature('files.copy', { icon: 'fa-solid fa-copy', label: i18n.t('sel_copy', { count: count }),
        action: () => putOnClipboard(tab, sel, 'copy') }),
      ifFeature('files.cut', { icon: 'fa-solid fa-scissors', label: i18n.t('sel_cut', { count: count }),
        action: () => putOnClipboard(tab, sel, 'cut') }),
      pasteItem(tab, cwd),
      ifFeature('files.delete', { icon: 'fa-solid fa-trash', label: i18n.t('sel_delete', { count: count }),
        action: () => deleteItems(tab, sel) }),
      { sep: true },
      ifFeature('files.compress', { icon: 'fa-solid fa-file-zipper', label: i18n.t('compress_targz'),
        action: () => compressPrompt(tab, cwd, sel, 'targz') }),
      ifFeature('files.compress', { icon: 'fa-solid fa-file-zipper', label: i18n.t('compress_zip'),
        action: () => compressPrompt(tab, cwd, sel, 'zip') }),
      { sep: true },
      { icon: 'fa-solid fa-xmark', label: i18n.t('sel_clear'), action: () => clearSelection(tab) },
    ]);
  }

  const one = {
    name: entry.name, isDir: !!entry.isDir, size: entry.size || 0,
    path: fullPath, parentDir: cwd,
  };
  const items = [newFileItem(tab, cwd), newFolderItem(tab, cwd), importItem(tab, cwd), { sep: true }];

  if (!entry.isDir) {
    items.push({
      icon: 'fa-solid fa-eye',
      label: i18n.t('view_cat'),
      // come il doppio clic: cat nel terminale, il file browser resta aperto
      action: () => termWrite(tab, `cat ${shQuote(fullPath)}\r`),
    });
    items.push(ifFeature('files.edit', {
      icon: 'fa-solid fa-file-pen',
      label: i18n.t('edit_with_editor'),
      action: () => openEmbeddedEditor(tab, entry, fullPath),
    }));
    items.push(ifFeature('files.edit', {
      icon: 'fa-solid fa-pen-to-square',
      label: i18n.t('edit'),
      action: () => {
        bumpOverlaySeq(tab);
        const ov = tab.hostEl.querySelector('.ll-overlay');
        if (ov) ov.remove();
        tab.term.focus();
        termWrite(tab, `sudo nano ${shQuote(fullPath)}\r`);
      },
    }));
    if (isScriptFile(entry.name)) {
      items.push(ifFeature('files.chmod', {
        icon: 'fa-solid fa-gears',
        label: i18n.t('make_executable'),
        disabled: !!entry.isExec,
        action: () => makeExecutable(tab, entry, fullPath),
      }));
    }
    if (isArchiveFile(entry.name)) {
      items.push(ifFeature('files.extract', {
        icon: 'fa-solid fa-box-open',
        label: i18n.t('extract_here'),
        action: () => extractEntry(tab, entry, fullPath, cwd),
      }));
    }
    items.push({ sep: true });
  }

  items.push(
    ifFeature('files.rename', { icon: 'fa-solid fa-i-cursor', label: i18n.t('rename'),
      action: () => renameEntryPrompt(tab, entry, fullPath, cwd, row) }),
    ifFeature('files.copy', { icon: 'fa-solid fa-copy', label: i18n.t('copy'),
      action: () => putOnClipboard(tab, [one], 'copy') }),
    ifFeature('files.cut', { icon: 'fa-solid fa-scissors', label: i18n.t('cut'),
      action: () => putOnClipboard(tab, [one], 'cut') }),
    pasteItem(tab, cwd),
    ifFeature('files.delete', { icon: 'fa-solid fa-trash', label: i18n.t('delete'),
      action: () => deleteItems(tab, [one]) }),
    { sep: true },
    ifFeature('files.compress', { icon: 'fa-solid fa-file-zipper', label: i18n.t('compress_targz'),
      action: () => compressPrompt(tab, cwd, [one], 'targz') }),
    ifFeature('files.compress', { icon: 'fa-solid fa-file-zipper', label: i18n.t('compress_zip'),
      action: () => compressPrompt(tab, cwd, [one], 'zip') }),
    { sep: true },
    // Scarica: disponibile sia per i file che per le cartelle
    { icon: 'fa-solid fa-download', label: i18n.t('download'),
      action: () => downloadEntry(tab, entry, fullPath) }
  );
  if (entry.isDir) {
    items.push({
      icon: 'fa-solid fa-ruler', label: i18n.t('calc_size'),
      action: () => calcDirSize(tab, entry, fullPath, row),
    });
  }
  items.push({
    icon: 'fa-solid fa-circle-info', label: i18n.t('properties'),
    action: () => showProperties(tab, entry, fullPath),
  });
  openContextMenu(e.clientX, e.clientY, items);
}

/**
 * Riconosce il linguaggio di un file (per il syntax highlighting dell'editor)
 * dall'estensione, dal nome completo o dallo shebang della prima riga.
 * Restituisce una spec di modo CodeMirror (stringa o oggetto) oppure null.
 */
function detectEditorMode(name, content) {
  const lower = (name || '').toLowerCase();
  const byName = {
    dockerfile: 'dockerfile',
    makefile: 'text/x-sh',
    'docker-compose.yml': 'yaml',
    'docker-compose.yaml': 'yaml',
    '.bashrc': 'text/x-sh',
    '.bash_profile': 'text/x-sh',
    '.zshrc': 'text/x-sh',
    '.profile': 'text/x-sh',
    '.gitconfig': 'text/x-properties',
    'nginx.conf': 'nginx',
    'crontab': 'text/x-sh',
    'hosts': 'text/x-properties',
    'fstab': 'text/x-properties',
  };
  if (byName[lower]) return byName[lower];
  if (lower.startsWith('dockerfile')) return 'dockerfile';

  const ext = lower.includes('.') ? lower.split('.').pop() : '';
  const byExt = {
    sh: 'text/x-sh', bash: 'text/x-sh', zsh: 'text/x-sh', ksh: 'text/x-sh',
    ps1: 'powershell',
    py: 'python', py3: 'python',
    js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript',
    ts: 'text/typescript', tsx: 'text/typescript',
    json: { name: 'javascript', json: true },
    yml: 'yaml', yaml: 'yaml',
    toml: 'toml',
    ini: 'text/x-properties', cfg: 'text/x-properties', conf: 'text/x-properties',
    properties: 'text/x-properties', env: 'text/x-properties',
    xml: 'xml', xsd: 'xml', xsl: 'xml', svg: 'xml', plist: 'xml',
    html: 'htmlmixed', htm: 'htmlmixed', vue: 'htmlmixed',
    css: 'css', scss: 'text/x-scss', less: 'text/x-less',
    sql: 'sql',
    php: 'application/x-httpd-php', phtml: 'application/x-httpd-php',
    c: 'text/x-csrc', h: 'text/x-csrc',
    cpp: 'text/x-c++src', cc: 'text/x-c++src', hpp: 'text/x-c++src', cxx: 'text/x-c++src',
    java: 'text/x-java', cs: 'text/x-csharp', scala: 'text/x-scala', kt: 'text/x-kotlin',
    go: 'go', rs: 'rust', lua: 'lua',
    pl: 'perl', pm: 'perl',
    rb: 'ruby', erb: 'ruby',
    md: 'markdown', markdown: 'markdown',
    diff: 'diff', patch: 'diff',
    log: null, txt: null,
  };
  if (Object.prototype.hasOwnProperty.call(byExt, ext)) return byExt[ext];

  // nessuna estensione utile: prova con lo shebang
  const first = (content || '').split('\n', 1)[0];
  if (/^#!.*\b(bash|sh|zsh|ksh|dash)\b/.test(first)) return 'text/x-sh';
  if (/^#!.*\bpython/.test(first)) return 'python';
  if (/^#!.*\bnode\b/.test(first)) return 'javascript';
  if (/^#!.*\bperl\b/.test(first)) return 'perl';
  if (/^#!.*\bruby\b/.test(first)) return 'ruby';
  if (/^#!.*\bphp\b/.test(first)) return 'application/x-httpd-php';
  return null;
}

/**
 * Apre un editor di testo embeddato (overlay) per modificare un file remoto.
 * Carica il contenuto via SFTP/sudo, mostra una textarea con due pulsanti:
 * "Salva ed esci" e "Esci senza salvare".
 */
async function openEmbeddedEditor(tab, entry, fullPath) {
  // se l'editor è aperto dal file browser, dopo il salvataggio si torna lì
  const fromBrowser = !!tab.hostEl.querySelector('.ll-overlay.ll-files');
  const browserDir = tab.cwd;
  // il pannello dell'editor compare subito, il contenuto arriva via SFTP
  const pending = openPendingOverlay(tab, i18n.t('editor_loading', { name: entry.name }));

  let content;
  try {
    content = await window.api.readFile(tab.id, fullPath);
  } catch (e) {
    pending.remove();
    return toast(i18n.t('generic_error', { error: e.message }), true);
  }
  if (!pending.alive()) return;

  const old = tab.hostEl.querySelector('.ll-overlay');
  if (old) old.remove();

  const overlay = el('div', 'll-overlay editor-overlay');
  const grip = el('div', 'll-resize');
  overlay.appendChild(grip);
  setupOverlayResize(grip, overlay, tab);
  if (tab.llHeight) { overlay.style.height = tab.llHeight + 'px'; overlay.style.maxHeight = 'none'; }

  const head = el('div', 'll-head');
  const info = el('span');
  info.innerHTML = `<i class="fa-solid fa-file-pen"></i> ${entry.name}`;
  const actions = el('span', 'll-head-actions');

  const saveBtn = el('button', 'editor-save');
  saveBtn.innerHTML = '<i class="fa-solid fa-floppy-disk"></i>';
  saveBtn.title = i18n.t('editor_save');
  const cancelBtn = el('button');
  cancelBtn.innerHTML = '<i class="fa-solid fa-xmark"></i>';
  cancelBtn.title = i18n.t('editor_cancel');
  actions.appendChild(saveBtn);
  actions.appendChild(cancelBtn);
  head.appendChild(info);
  head.appendChild(actions);
  overlay.appendChild(head);

  // contenitore dell'editor: fa da riferimento per la barra di ricerca flottante
  const body = el('div', 'editor-body');
  const ta = document.createElement('textarea');
  ta.className = 'editor-textarea';
  ta.value = content;
  ta.spellcheck = false;
  body.appendChild(ta);
  overlay.appendChild(body);

  const original = content;

  // CodeMirror trasforma la textarea in un editor con syntax highlighting;
  // se la libreria non fosse disponibile si continua con la textarea semplice.
  let cm = null;
  let cmResizeObs = null;
  let finder = null;
  let mdLive = null; // anteprima live, solo per i file Markdown
  const getValue = () => (cm ? cm.getValue() : ta.value);
  const isDirty = () => getValue() !== original;

  const close = () => {
    if (finder) finder.destroy();
    if (mdLive) mdLive.destroy();
    if (cmResizeObs) cmResizeObs.disconnect();
    overlay.remove();
    tab.term.focus();
  };

  cancelBtn.addEventListener('click', () => {
    if (isDirty() && !confirm(i18n.t('editor_unsaved_confirm'))) return;
    close();
  });

  const save = async () => {
    saveBtn.disabled = true;
    try {
      await window.api.writeFile(tab.id, fullPath, getValue());
      toast(i18n.t('editor_saved', { name: entry.name }));
      close();
      if (fromBrowser) showListing(tab, browserDir, { fresh: true, keepHistory: true });
    } catch (e) {
      saveBtn.disabled = false;
      toast(i18n.t('editor_save_error', { error: e.message }), true);
    }
  };
  saveBtn.addEventListener('click', save);

  // scorciatoie: Ctrl/Cmd+S salva, Esc esce
  ta.addEventListener('keydown', (ev) => {
    if ((ev.ctrlKey || ev.metaKey) && ev.key === 's') {
      ev.preventDefault();
      save();
    } else if (ev.key === 'Escape') {
      ev.preventDefault();
      if (!isDirty() || confirm(i18n.t('editor_unsaved_confirm'))) close();
    }
  });

  tab.hostEl.appendChild(overlay);

  const confirmClose = () => { if (!isDirty() || confirm(i18n.t('editor_unsaved_confirm'))) close(); };

  // tasto "indietro" del mouse: chiude l'editor e torna al file browser
  overlay.goBack = () => {
    if (isDirty() && !confirm(i18n.t('editor_unsaved_confirm'))) return;
    close();
    if (fromBrowser) showListing(tab, browserDir, { keepHistory: true });
  };

  if (window.CodeMirror) {
    const mode = detectEditorMode(entry.name, content);
    // le scorciatoie di ricerca sostituiscono quelle dell'addon search.js
    // (il cui dialog si chiude a ogni Invio)
    const openFind = () => finder.open(false);
    const openReplace = () => finder.open(true);
    const findNext = () => finder.step(1);
    const findPrev = () => finder.step(-1);
    const isMarkdown = mode === 'markdown';
    const toggleMdLive = () => {
      setMdLive(!mdLive.isEnabled());
      applyMdLive();
      cm.focus();
    };
    cm = window.CodeMirror.fromTextArea(ta, {
      mode: mode || null,
      theme: 'remote-guru',
      lineNumbers: true,
      lineWrapping: false,
      indentUnit: 2,
      tabSize: 4,
      matchBrackets: true,
      autoCloseBrackets: true,
      styleActiveLine: true,
      extraKeys: {
        'Cmd-S': () => save(),
        'Ctrl-S': () => save(),
        'Cmd-/': 'toggleComment',
        'Ctrl-/': 'toggleComment',
        // su macOS Ctrl-F/Ctrl-H restano i comandi di editing in stile emacs
        ...(IS_MAC ? {
          'Cmd-F': openFind,
          'Cmd-Alt-F': openReplace,
          'Shift-Cmd-F': openReplace,
          'Shift-Cmd-Alt-F': openReplace,
          'Cmd-G': findNext,
          'Shift-Cmd-G': findPrev,
        } : {
          'Ctrl-F': openFind,
          'Ctrl-H': openReplace,
          'Shift-Ctrl-F': openReplace,
          'Shift-Ctrl-R': openReplace,
          'Ctrl-G': findNext,
          'Shift-Ctrl-G': findPrev,
        }),
        F3: findNext,
        'Shift-F3': findPrev,
        ...(isMarkdown ? { [IS_MAC ? 'Cmd-E' : 'Ctrl-E']: toggleMdLive } : {}),
        // Esc chiude prima la barra di ricerca, poi l'editor
        Esc: () => { if (finder && finder.isOpen()) finder.close(); else confirmClose(); },
        Tab: (editor) => {
          if (editor.somethingSelected()) editor.indentSelection('add');
          else editor.replaceSelection(' '.repeat(editor.getOption('indentUnit')), 'end');
        },
      },
    });
    finder = createEditorFinder(cm, body, { save });

    // Markdown: si apre già renderizzato (vedi src/md-live.js); il pulsante
    // passa al sorgente e viceversa, e la scelta vale anche per i prossimi file
    const viewBtn = el('button');
    const applyMdLive = () => {
      const live = getMdLive();
      mdLive.setEnabled(live);
      viewBtn.innerHTML = `<i class="fa-solid ${live ? 'fa-code' : 'fa-eye'}"></i>`;
      viewBtn.title = `${i18n.t(live ? 'editor_md_source' : 'editor_md_live')} (${IS_MAC ? '⌘E' : 'Ctrl+E'})`;
    };
    if (isMarkdown) {
      mdLive = window.attachMarkdownLive(cm, {
        isMac: IS_MAC,
        // solo indirizzi web e email: il file può arrivare da chiunque
        openUrl: (url) => { if (/^(https?:\/\/|mailto:)/i.test(url)) window.api.openExternal(url); },
        linkTitle: (url) => (/^(https?:\/\/|mailto:)/i.test(url)
          ? `${url}\n${i18n.t('editor_md_open_link', { key: IS_MAC ? '⌘' : 'Ctrl' })}` : url),
        copyTitle: i18n.t('copy'),
        copyText: async (text) => {
          try {
            await navigator.clipboard.writeText(text);
            return true;
          } catch (e) {
            toast(i18n.t('generic_error', { error: e.message }), true);
            return false;
          }
        },
      });
      viewBtn.addEventListener('click', toggleMdLive);
      actions.insertBefore(viewBtn, saveBtn);
      applyMdLive();
    }
    // l'overlay è ridimensionabile: mantieni l'editor allineato all'altezza corrente
    cmResizeObs = new ResizeObserver(() => cm.refresh());
    cmResizeObs.observe(overlay);
    cm.on('blur', () => cm.refresh());
    cm.focus();
  } else {
    ta.focus();
  }
}

// ============================================================================
// RICERCA E SOSTITUZIONE NELL'EDITOR (CodeMirror)
// ============================================================================
//
// Barra flottante in alto a destra dell'editor, sul modello di VS Code: resta
// aperta mentre si naviga tra i risultati, mostra "n/totale", ha gli
// interruttori maiuscole / parola intera / regex e una seconda riga
// collassabile per sostituire il risultato corrente o tutti.
//
// I risultati si calcolano sull'intero testo (così le regex possono attraversare
// più righe); l'evidenziazione di tutte le occorrenze usa un overlay di
// CodeMirror, quella del risultato corrente un marker dedicato.

/** Oltre questo numero di risultati il conteggio si ferma (mostra "N+"). */
const EDITOR_FIND_LIMIT = 10000;

/**
 * Espande il testo di sostituzione per un risultato regex:
 * $& / $0 = intero risultato, $1…$99 = gruppi, $<nome> = gruppi con nome,
 * $$ = "$", \n e \t = a capo e tabulazione, \\ = barra rovesciata.
 */
function expandReplacement(tpl, m) {
  return tpl.replace(/\$(?:(\$)|(&)|(\d{1,2})|<([^>]*)>)|\\([nt\\])/g,
    (all, dollar, amp, num, name, esc) => {
      if (dollar) return '$';
      if (amp) return m[0];
      if (num !== undefined) {
        const n = Number(num);
        if (n < m.length) return m[n] == null ? '' : m[n];
        // "$12" con un solo gruppo = gruppo 1 seguito da "2"
        const n1 = Number(num[0]);
        if (num.length === 2 && n1 < m.length) return (m[n1] == null ? '' : m[n1]) + num[1];
        return all;
      }
      if (name !== undefined) {
        return m.groups && name in m.groups ? (m.groups[name] == null ? '' : m.groups[name]) : all;
      }
      return esc === 'n' ? '\n' : esc === 't' ? '\t' : '\\';
    });
}

/**
 * Crea la barra di ricerca/sostituzione per un'istanza CodeMirror.
 * `host` è il contenitore (position: relative) in cui viene agganciata.
 */
function createEditorFinder(cm, host, { save }) {
  const st = {
    caseSensitive: false,
    word: false,
    regex: false,
    expanded: false,   // riga di sostituzione visibile
    matches: [],       // [{ from, to, m }]
    index: -1,         // risultato corrente
    capped: false,     // conteggio interrotto a EDITOR_FIND_LIMIT
    error: false,      // regex non valida
    re: null,
  };
  let bar = null;
  let findInput, replaceInput, countEl, toggleBtn, replaceOneBtn, replaceAllBtn, prevBtn, nextBtn;
  let overlay = null;
  let currentMark = null;
  let changeTimer = null;

  const mod = IS_MAC ? '⌘' : 'Ctrl+';
  const alt = IS_MAC ? '⌥' : 'Alt+';
  const cmpPos = window.CodeMirror.cmpPos;

  const mkBtn = (cls, html, title, fn) => {
    const b = el('button', cls);
    b.type = 'button';
    b.innerHTML = html;
    b.title = title;
    // mousedown non deve togliere il fuoco al campo di ricerca
    b.addEventListener('mousedown', (e) => e.preventDefault());
    b.addEventListener('click', fn);
    return b;
  };

  // ---------- costruzione della barra ----------

  function build() {
    bar = el('div', 'editor-find');

    toggleBtn = mkBtn('ef-toggle', '<i class="fa-solid fa-chevron-right"></i>',
      i18n.t('find_toggle_replace'), () => setExpanded(!st.expanded, true));

    const rows = el('div', 'ef-rows');

    // riga 1: campo di ricerca con interruttori, contatore, frecce, chiudi
    const findRow = el('div', 'ef-row');
    const findField = el('div', 'ef-field');
    findInput = document.createElement('input');
    findInput.type = 'text';
    findInput.spellcheck = false;
    findInput.placeholder = i18n.t('find_in_file_placeholder');
    const flag = (key, label, title, shortcut) => {
      const b = mkBtn('ef-flag' + (st[key] ? ' on' : ''), label, `${title} (${alt}${shortcut})`, () => {
        st[key] = !st[key];
        b.classList.toggle('on', st[key]);
        refresh({ select: true });
      });
      return b;
    };
    const caseBtn = flag('caseSensitive', 'Aa', i18n.t('find_case'), 'C');
    const wordBtn = flag('word', '<span class="ef-word">ab</span>', i18n.t('find_word'), 'W');
    const reBtn = flag('regex', '.*', i18n.t('find_regex'), 'R');
    findField.append(findInput, caseBtn, wordBtn, reBtn);
    countEl = el('span', 'ef-count');
    prevBtn = mkBtn('', '<i class="fa-solid fa-arrow-up"></i>', i18n.t('find_prev'), () => step(-1));
    nextBtn = mkBtn('', '<i class="fa-solid fa-arrow-down"></i>', i18n.t('find_next'), () => step(1));
    const closeBtn = mkBtn('', '<i class="fa-solid fa-xmark"></i>', i18n.t('find_close'), () => close());
    findRow.append(findField, countEl, prevBtn, nextBtn, closeBtn);

    // riga 2 (collassabile): campo di sostituzione e azioni
    const replaceRow = el('div', 'ef-row ef-replace-row');
    const replaceField = el('div', 'ef-field');
    replaceInput = document.createElement('input');
    replaceInput.type = 'text';
    replaceInput.spellcheck = false;
    replaceInput.placeholder = i18n.t('replace_placeholder');
    replaceField.appendChild(replaceInput);
    replaceOneBtn = mkBtn('ef-text', i18n.t('replace_one'),
      `${i18n.t('replace_one')} (${IS_MAC ? '⏎' : 'Enter'})`, () => replaceOne());
    replaceAllBtn = mkBtn('ef-text', i18n.t('replace_all'),
      `${i18n.t('replace_all')} (${mod}${IS_MAC ? '⏎' : 'Enter'})`, () => replaceAll());
    replaceRow.append(replaceField, replaceOneBtn, replaceAllBtn);

    rows.append(findRow, replaceRow);
    bar.append(toggleBtn, rows);
    host.appendChild(bar);

    // flag con Alt+C / Alt+W / Alt+R (su macOS e.key è "ç", "∑"…: si usa e.code)
    const flagKeys = { KeyC: caseBtn, KeyW: wordBtn, KeyR: reBtn };

    // stesse scorciatoie dell'editor anche mentre il fuoco è nei campi
    // (e.code perché su macOS Alt cambia e.key: Alt+F = "ƒ")
    const commonKeys = (e) => {
      const cmd = IS_MAC ? e.metaKey : e.ctrlKey;
      if (e.key === 'Escape') { e.preventDefault(); close(); return true; }
      if (cmd && !e.altKey && e.code === 'KeyS') { e.preventDefault(); save(); return true; }
      if (cmd && e.code === 'KeyF') {
        e.preventDefault();
        open(e.altKey || e.shiftKey);
        return true;
      }
      if (!IS_MAC && e.ctrlKey && e.code === 'KeyH') { e.preventDefault(); open(true); return true; }
      if (cmd && e.code === 'KeyG') { e.preventDefault(); step(e.shiftKey ? -1 : 1); return true; }
      if (e.key === 'F3') { e.preventDefault(); step(e.shiftKey ? -1 : 1); return true; }
      if (e.altKey && !cmd && flagKeys[e.code]) { e.preventDefault(); flagKeys[e.code].click(); return true; }
      return false;
    };

    findInput.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (commonKeys(e)) return;
      if (e.key === 'Enter') { e.preventDefault(); step(e.shiftKey ? -1 : 1); }
    });
    replaceInput.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (commonKeys(e)) return;
      if (e.key === 'Enter') {
        e.preventDefault();
        if (IS_MAC ? e.metaKey : e.ctrlKey) replaceAll(); else replaceOne();
      }
    });
    findInput.addEventListener('input', () => refresh({ select: true }));
  }

  function setExpanded(on, focus) {
    st.expanded = on;
    bar.classList.toggle('expanded', on);
    if (focus) (on ? replaceInput : findInput).focus();
  }

  // ---------- ricerca ----------

  /** Costruisce la RegExp dalla query; null se vuota, { error } se non valida. */
  function buildRegExp() {
    const text = findInput.value;
    if (!text) return null;
    let src = st.regex ? text : text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (st.word) src = `\\b(?:${src})\\b`;
    try {
      return new RegExp(src, 'gm' + (st.caseSensitive ? '' : 'i'));
    } catch (_) {
      return { error: true };
    }
  }

  /** Tutte le occorrenze nel documento (le corrispondenze vuote si saltano). */
  function collect(re, limit) {
    const text = cm.getValue();
    const out = [];
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text))) {
      if (!m[0]) { re.lastIndex++; continue; }
      out.push({ from: cm.posFromIndex(m.index), to: cm.posFromIndex(m.index + m[0].length), m });
      if (out.length >= limit) break;
    }
    return out;
  }

  /** Overlay che colora tutte le occorrenze visibili (riga per riga). */
  function makeOverlay(re) {
    const r = new RegExp(re.source, re.flags);
    return {
      token(stream) {
        r.lastIndex = stream.pos;
        const m = r.exec(stream.string);
        if (!m) { stream.skipToEnd(); return null; }
        if (m.index > stream.pos) { stream.pos = m.index; return null; }
        if (!m[0]) { stream.next(); return null; }
        stream.pos += m[0].length;
        return 'searching';
      },
    };
  }

  /** Indice del primo risultato che inizia da `pos` in poi (con ritorno all'inizio). */
  function indexFrom(pos) {
    const i = st.matches.findIndex((x) => cmpPos(x.from, pos) >= 0);
    return i >= 0 ? i : (st.matches.length ? 0 : -1);
  }

  /**
   * Ricalcola i risultati. Con `select` il risultato corrente viene selezionato
   * e portato in vista (mentre si scrive nel campo di ricerca); senza, si
   * aggiornano solo conteggio ed evidenziazioni (modifiche al testo).
   */
  function refresh({ select }) {
    clearTimeout(changeTimer);
    changeTimer = null;
    const re = buildRegExp();
    if (overlay) { cm.removeOverlay(overlay); overlay = null; }
    st.error = !!(re && re.error);
    st.re = re && !re.error ? re : null;
    if (st.re) {
      st.matches = collect(st.re, EDITOR_FIND_LIMIT);
      st.capped = st.matches.length >= EDITOR_FIND_LIMIT;
      overlay = makeOverlay(st.re);
      cm.addOverlay(overlay);
    } else {
      st.matches = [];
      st.capped = false;
    }
    st.index = indexFrom(cm.getCursor('from'));
    showCurrent(select);
  }

  /** Aggiorna marker, selezione e contatore per il risultato corrente. */
  function showCurrent(select) {
    if (currentMark) { currentMark.clear(); currentMark = null; }
    const cur = st.matches[st.index];
    if (cur) {
      currentMark = cm.markText(cur.from, cur.to, { className: 'cm-search-current' });
      if (select) {
        cm.setSelection(cur.from, cur.to, { scroll: false });
        cm.scrollIntoView({ from: cur.from, to: cur.to }, 80);
      }
    }
    updateCount();
  }

  function updateCount() {
    const n = st.matches.length;
    const hasQuery = !!findInput.value;
    bar.classList.toggle('no-match', hasQuery && !n);
    prevBtn.disabled = nextBtn.disabled = !n;
    replaceOneBtn.disabled = replaceAllBtn.disabled = !n;
    if (!hasQuery) countEl.textContent = '';
    else if (st.error) countEl.textContent = i18n.t('find_regex_invalid');
    else if (!n) countEl.textContent = i18n.t('find_no_results');
    else {
      countEl.textContent = i18n.t('find_count', {
        index: st.index + 1,
        total: st.capped ? `${n}+` : n,
      });
    }
  }

  /** Avanza (+1) o torna indietro (-1) tra i risultati, ciclicamente. */
  function step(dir) {
    // a barra chiusa (Cmd+G) la si riapre: l'apertura seleziona già il primo risultato
    if (!isOpen()) { open(false); return; }
    if (changeTimer) refresh({ select: false });
    const n = st.matches.length;
    if (!n) return;
    const cur = st.matches[st.index];
    const from = cm.getCursor('from');
    const to = cm.getCursor('to');
    let i;
    if (cur && cmpPos(cur.from, from) === 0 && cmpPos(cur.to, to) === 0) {
      // la selezione è sul risultato corrente: passa al vicino
      i = (st.index + dir + n) % n;
    } else if (dir > 0) {
      // il cursore è stato spostato a mano: si riparte da lì
      i = st.matches.findIndex((x) => cmpPos(x.from, to) >= 0);
      if (i < 0) i = 0;
    } else {
      i = -1;
      for (let k = n - 1; k >= 0; k--) {
        if (cmpPos(st.matches[k].to, from) <= 0) { i = k; break; }
      }
      if (i < 0) i = n - 1;
    }
    st.index = i;
    showCurrent(true);
  }

  // ---------- sostituzione ----------

  const replacementFor = (match) =>
    (st.regex ? expandReplacement(replaceInput.value, match.m) : replaceInput.value);

  function replaceOne() {
    if (changeTimer) refresh({ select: false });
    const cur = st.matches[st.index];
    if (!cur) return;
    const from = cm.getCursor('from');
    const to = cm.getCursor('to');
    // come in VS Code: se la selezione non è sul risultato, il primo Invio lo seleziona
    if (cmpPos(cur.from, from) !== 0 || cmpPos(cur.to, to) !== 0) { showCurrent(true); return; }
    const text = replacementFor(cur);
    const startIdx = cm.indexFromPos(cur.from);
    cm.replaceRange(text, cur.from, cur.to, '+replace');
    // il prossimo risultato è il primo dopo il testo appena inserito
    cm.setCursor(cm.posFromIndex(startIdx + text.length));
    refresh({ select: true });
  }

  function replaceAll() {
    if (!st.re) return;
    // conteggio completo, senza il limite usato per l'evidenziazione
    const all = collect(new RegExp(st.re.source, st.re.flags), Infinity);
    if (!all.length) return;
    // un'unica operazione = un solo passo di annulla (Cmd+Z)
    cm.operation(() => {
      for (let i = all.length - 1; i >= 0; i--) {
        cm.replaceRange(replacementFor(all[i]), all[i].from, all[i].to, '+replace');
      }
    });
    toast(i18n.t('replace_done', { count: all.length }));
    refresh({ select: false });
  }

  // ---------- apertura / chiusura ----------

  const onChanges = () => {
    clearTimeout(changeTimer);
    changeTimer = setTimeout(() => refresh({ select: false }), 150);
  };

  function isOpen() { return !!bar && !bar.hidden; }

  function open(withReplace) {
    const wasOpen = isOpen();
    if (!bar) build();
    bar.hidden = false;
    if (withReplace) setExpanded(true);
    else if (!wasOpen) setExpanded(st.expanded);

    // la selezione (su una riga) diventa la ricerca, se non è già il risultato corrente
    const sel = cm.getSelection();
    const cur = st.matches[st.index];
    const selIsCurrent = cur && cmpPos(cur.from, cm.getCursor('from')) === 0
      && cmpPos(cur.to, cm.getCursor('to')) === 0;
    const seeded = sel && !sel.includes('\n') && !selIsCurrent && sel !== findInput.value;
    if (seeded) findInput.value = sel;

    if (!wasOpen) cm.on('changes', onChanges);
    if (!wasOpen || seeded) refresh({ select: !!findInput.value && !seeded });

    const target = withReplace ? replaceInput : findInput;
    target.focus();
    target.select();
  }

  function close() {
    if (!isOpen()) return;
    clearTimeout(changeTimer);
    changeTimer = null;
    cm.off('changes', onChanges);
    if (overlay) { cm.removeOverlay(overlay); overlay = null; }
    if (currentMark) { currentMark.clear(); currentMark = null; }
    bar.hidden = true;
    cm.focus();
  }

  function destroy() {
    clearTimeout(changeTimer);
    cm.off('changes', onChanges);
    if (bar) bar.remove();
  }

  return { open, close, step, isOpen, destroy };
}

function openTermContextMenu(e, tab) {
  const items = [
    // nella lite il terminale non esegue comandi che chiedono una password
    ifFeature('terminal.free', {
      icon: 'fa-solid fa-key',
      label: i18n.t('paste_password'),
      disabled: !tab.server.password,
      action: () => {
        // incolla la password e invia ENTER, poi torna sul terminale
        window.api.write(tab.id, tab.server.password + '\r');
        tab.term.focus();
        toast(i18n.t('password_pasted'));
      },
    }),
  ];
  openContextMenu(e.clientX, e.clientY, items);
}

function openContextMenu(x, y, items) {
  // le voci assenti nell'edizione corrente arrivano come null: si scartano,
  // insieme ai separatori rimasti in testa, in coda o doppi
  const list = [];
  items.filter(Boolean).forEach((it) => {
    if (it.sep && (!list.length || list[list.length - 1].sep)) return;
    list.push(it);
  });
  while (list.length && list[list.length - 1].sep) list.pop();
  if (!list.length) return;

  const menu = $('#ctx-menu');
  menu.innerHTML = '';
  list.forEach((it) => {
    if (it.sep) { menu.appendChild(el('div', 'sep')); return; }
    const d = el('div', 'item' + (it.disabled ? ' disabled' : ''));
    if (it.icon) {
      const i = el('i');
      i.className = it.icon;
      d.appendChild(i);
    }
    const span = el('span');
    span.textContent = it.label;
    d.appendChild(span);
    if (!it.disabled) {
      d.addEventListener('click', () => { hideContextMenu(); it.action(); });
    }
    menu.appendChild(d);
  });
  // rendi visibile per misurarne le dimensioni reali, poi posiziona dentro la finestra
  menu.classList.remove('hidden');
  const rect = menu.getBoundingClientRect();
  let left = x, top = y;
  if (left + rect.width > window.innerWidth - 8) left = window.innerWidth - rect.width - 8;
  if (top + rect.height > window.innerHeight - 8) top = window.innerHeight - rect.height - 8;
  menu.style.left = Math.max(8, left) + 'px';
  menu.style.top = Math.max(8, top) + 'px';
}

function hideContextMenu() {
  $('#ctx-menu').classList.add('hidden');
}

/** True per i file che hanno senso rendere eseguibili (script di shell). */
function isScriptFile(name) {
  return /\.(sh|bash|zsh|ksh|run)$/i.test(name || '');
}

/** Rende eseguibile uno script (sudo chmod 777) e ricarica il listing. */
async function makeExecutable(tab, entry, fullPath) {
  try {
    await window.api.makeExecutable(tab.id, fullPath);
    toast(i18n.t('made_executable', { name: entry.name }));
    showListing(tab, tab.cwd, { fresh: true });
  } catch (e) { toast(i18n.t('generic_error', { error: e.message }), true); }
}

async function deleteEntry(tab, entry, fullPath) {
  const suffix = entry.isDir ? i18n.t('confirm_delete_entry_dir') : '';
  if (!confirm(i18n.t('confirm_delete_entry', { name: entry.name, suffix: suffix }))) return;
  try {
    await window.api.deleteEntry(tab.id, fullPath, entry.isDir);
    toast(i18n.t('entry_deleted', { name: entry.name }));
    showListing(tab, tab.cwd, { fresh: true });
  } catch (e) { toast(i18n.t('generic_error', { error: e.message }), true); }
}

/**
 * Incolla gli appunti in `destDir`. In modalità taglia sposta (`mv`), in
 * modalità copia mantiene il nome se la cartella di destinazione è diversa da
 * quella d'origine, altrimenti aggiunge il suffisso "_copy" (una copia accanto
 * all'originale non può chiamarsi come lui).
 */
async function pasteEntry(tab, destDir) {
  if (!remoteClipboard) return;
  if (remoteClipboard.sessionId !== tab.id) {
    return toast(i18n.t('paste_only_same_connection'), true);
  }
  const { mode, items } = remoteClipboard;
  const dirs = new Set([destDir, tab.cwd]);
  let ok = 0;
  let last = '';
  for (const it of items) {
    try {
      if (mode === 'cut') {
        if (it.parentDir === destDir) continue; // già lì: niente da fare
        last = await window.api.moveInto(tab.id, it.path, destDir);
        dirs.add(it.parentDir);
      } else if (it.parentDir === destDir) {
        last = await window.api.copyEntry(tab.id, it.path, destDir, it.isDir);
      } else {
        last = await window.api.copyInto(tab.id, it.path, destDir, it.isDir);
      }
      ok++;
    } catch (e) { toast(i18n.t('generic_error', { error: e.message }), true); }
  }
  if (!ok) return;
  if (ok === 1) toast(i18n.t(mode === 'cut' ? 'moved' : 'pasted', { name: last }));
  else toast(i18n.t(mode === 'cut' ? 'moved_many' : 'pasted_many', { count: ok }));
  // le voci tagliate non esistono più dove erano: gli appunti si svuotano
  if (mode === 'cut') remoteClipboard = null;
  clearSelection(tab);
  dirs.forEach((d) => refreshListingFor(d));
}

async function downloadEntry(tab, entry, fullPath) {
  try {
    const item = await window.api.queueDownload(tab.id, fullPath, entry.name, entry.isDir, entry.size);
    if (!item) return; // scelta della destinazione annullata
    toast(i18n.t('tf_queued_download', { name: entry.name }));
    openTransfers();
  } catch (e) { toast(i18n.t('download_error', { error: e.message }), true); }
}

async function importLocal(tab, destDir) {
  try {
    const items = await window.api.queueUpload(tab.id, destDir);
    if (!items || !items.length) return; // annullato
    toast(i18n.t('tf_queued_upload', { name: items.map((i) => i.name).join(', ') }));
    openTransfers();
  } catch (e) { toast(i18n.t('import_error', { error: e.message }), true); }
}

/** Elimina una voce sola (messaggio col nome) o l'intera selezione. */
async function deleteItems(tab, items) {
  if (!items || !items.length) return;
  if (items.length === 1) {
    const it = items[0];
    return deleteEntry(tab, { name: it.name, isDir: it.isDir }, it.path);
  }
  if (!confirm(i18n.t('confirm_delete_many', { count: items.length }))) return;
  try {
    await window.api.deleteMany(tab.id, items.map((i) => i.path));
    toast(i18n.t('deleted_many', { count: items.length }));
    clearSelection(tab);
    showListing(tab, tab.cwd, { fresh: true });
  } catch (e) { toast(i18n.t('generic_error', { error: e.message }), true); }
}

/**
 * Scarica una voce sola (con scelta del nome file) oppure tutta la selezione:
 * in quel caso si sceglie una volta la cartella di destinazione.
 */
async function downloadItems(tab, items) {
  if (!items || !items.length) return;
  if (items.length === 1) {
    const it = items[0];
    return downloadEntry(tab, { name: it.name, isDir: it.isDir, size: it.size }, it.path);
  }
  try {
    const queued = await window.api.queueDownloadMany(
      tab.id,
      items.map((i) => ({ path: i.path, name: i.name, isDir: i.isDir, size: i.size }))
    );
    if (!queued || !queued.length) return; // scelta della cartella annullata
    toast(i18n.t('tf_queued_download', { name: items.map((i) => i.name).join(', ') }));
    openTransfers();
  } catch (e) { toast(i18n.t('download_error', { error: e.message }), true); }
}

/** Estensioni di archivio riconosciute (compressione ed estrazione). */
const ARCHIVE_RE = /\.(tar\.gz|tgz|tar\.bz2|tbz2?|tar\.xz|txz|tar|zip|gz|bz2|xz)$/i;

function isArchiveFile(name) {
  return ARCHIVE_RE.test(name || '');
}

/**
 * Chiede il nome dell'archivio e comprime le voci indicate nella cartella
 * corrente (tar.gz oppure zip).
 */
function compressPrompt(tab, cwd, items, format) {
  if (!items || !items.length) return;
  const ext = format === 'zip' ? '.zip' : '.tar.gz';
  // nome proposto: la voce stessa se è una sola, altrimenti la cartella corrente
  const base = items.length === 1
    ? items[0].name
    : (cwd.replace(/\/+$/, '').split('/').pop() || 'archivio');
  return promptRow(tab, cwd, {
    icon: 'fa-solid fa-file-zipper',
    value: base + ext,
    selectTo: base.length,
    onOk: async (name) => {
      if (!validName(name)) return;
      toast(i18n.t('compressing', { name: name }));
      try {
        const archive = await window.api.compress(
          tab.id, cwd, items.map((i) => i.name), name, format
        );
        toast(i18n.t('compressed', { name: archive }));
        clearSelection(tab);
        showListing(tab, cwd, { fresh: true });
      } catch (e) { toast(i18n.t('generic_error', { error: e.message }), true); }
    },
  });
}

/** Estrae un archivio nella cartella corrente. */
async function extractEntry(tab, entry, fullPath, cwd) {
  toast(i18n.t('extracting', { name: entry.name }));
  try {
    const created = await window.api.extract(tab.id, fullPath, cwd);
    toast(i18n.t('extracted', { name: created || entry.name }));
    showListing(tab, cwd, { fresh: true });
  } catch (e) { toast(i18n.t('generic_error', { error: e.message }), true); }
}

/** Dimensioni delle cartelle già calcolate, per scheda: percorso -> byte. */
function cachedDirSize(tab, fullPath) {
  const v = tab.dirSizes && tab.dirSizes.get(fullPath);
  return typeof v === 'number' ? humanSize(v) : '';
}

/** Calcola con `du` la dimensione di una cartella e la mostra nella sua riga. */
async function calcDirSize(tab, entry, fullPath, row) {
  const target = row && row.isConnected
    ? row
    : tab.hostEl.querySelector(`.ll-overlay.ll-files .ll-entry[data-name="${cssEscape(entry.name)}"]`);
  const cell = target ? target.querySelector('.sz') : null;
  if (cell) cell.innerHTML = '<i class="fa-solid fa-circle-notch fa-spin"></i>';
  try {
    const bytes = await window.api.dirSize(tab.id, fullPath);
    if (!tab.dirSizes) tab.dirSizes = new Map();
    tab.dirSizes.set(fullPath, bytes);
    if (cell) cell.textContent = humanSize(bytes);
    return bytes;
  } catch (e) {
    if (cell) cell.textContent = '';
    toast(i18n.t('generic_error', { error: e.message }), true);
    return null;
  }
}

/**
 * Finestra "Proprietà": tipo, proprietario, permessi, date e — per le cartelle,
 * su richiesta — la dimensione occupata.
 */
async function showProperties(tab, entry, fullPath) {
  const back = el('div', 'rg-modal-back');
  const box = el('div', 'rg-modal');
  const head = el('div', 'rg-modal-head');
  const title = el('span');
  title.innerHTML = `<i class="fa-solid fa-circle-info"></i> ${escapeHtml(entry.name)}`;
  const closeBtn = el('button');
  closeBtn.innerHTML = '<i class="fa-solid fa-xmark"></i>';
  head.appendChild(title);
  head.appendChild(closeBtn);
  const body = el('div', 'rg-modal-body');
  body.innerHTML = '<div class="rg-modal-load"><i class="fa-solid fa-circle-notch fa-spin"></i></div>';
  box.appendChild(head);
  box.appendChild(body);
  back.appendChild(box);
  document.body.appendChild(back);

  const onKey = (e) => {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    e.stopPropagation();
    dismiss();
  };
  const dismiss = () => {
    back.remove();
    document.removeEventListener('keydown', onKey, true);
  };
  document.addEventListener('keydown', onKey, true);
  closeBtn.addEventListener('click', dismiss);
  back.addEventListener('click', (e) => { if (e.target === back) dismiss(); });

  let info;
  try {
    info = await window.api.pathInfo(tab.id, fullPath);
  } catch (e) {
    body.innerHTML = '';
    const err = el('div', 'rg-modal-err');
    err.textContent = i18n.t('generic_error', { error: e.message });
    body.appendChild(err);
    return;
  }

  body.innerHTML = '';
  const addRow = (labelKey, value) => {
    const r = el('div', 'rg-row');
    const k = el('span', 'rg-k');
    k.textContent = i18n.t(labelKey);
    const v = el('span', 'rg-v');
    if (value instanceof Node) v.appendChild(value);
    else v.textContent = value;
    r.appendChild(k);
    r.appendChild(v);
    body.appendChild(r);
    return v;
  };

  addRow('prop_name', entry.name);
  addRow('prop_path', fullPath);
  addRow('prop_type', info.type || '');
  addRow('prop_owner', `${info.owner}:${info.group}`);
  addRow('prop_perms', `${info.modeText} (${info.mode})`);

  if (entry.isDir) {
    // il `du` di una cartella può costare tempo: si lancia solo su richiesta
    const cached = tab.dirSizes && tab.dirSizes.get(fullPath);
    const holder = el('span', 'rg-size');
    const cell = addRow('prop_size', holder);
    if (typeof cached === 'number') {
      holder.textContent = humanSize(cached);
    } else {
      const btn = el('button', 'rg-calc');
      btn.innerHTML = `<i class="fa-solid fa-ruler"></i> ${i18n.t('prop_calc')}`;
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        btn.innerHTML = '<i class="fa-solid fa-circle-notch fa-spin"></i>';
        const bytes = await calcDirSize(tab, entry, fullPath, null);
        cell.textContent = bytes == null ? '' : humanSize(bytes);
      });
      holder.appendChild(btn);
    }
  } else {
    addRow('prop_size', `${humanSize(info.size)} (${info.size} byte)`);
  }

  addRow('prop_modified', formatStamp(info.mtime));
  addRow('prop_accessed', formatStamp(info.atime));
  if (info.target) addRow('prop_link_target', info.target);
}

/** Data e ora leggibili da un timestamp Unix in secondi. */
function formatStamp(sec) {
  if (!sec) return '';
  return new Date(sec * 1000).toLocaleString();
}

// ============================================================================
// TRASFERIMENTI FILE (pannello unico: upload + download)
// ============================================================================

/** Stato locale della coda: id -> voce ricevuta dal main. */
const transferItems = new Map();

function transfersPanel() { return $('#transfers-panel'); }

function toggleTransfers() {
  transfersPanel().classList.toggle('hidden');
}

function openTransfers() {
  transfersPanel().classList.remove('hidden');
}

/**
 * Ordina i trasferimenti: prima gli attivi, poi i più recenti. Le due fasi di
 * una copia server->server (stesso `groupId`) contano come una voce sola — si
 * ordinano sulla fase più avanzata — e restano adiacenti, nell'ordine
 * download -> upload.
 */
function sortedTransfers() {
  const rank = { running: 0, queued: 1, paused: 2, error: 3, done: 4 };
  const items = [...transferItems.values()];
  const gRank = new Map();
  const gTime = new Map();
  items.forEach((it) => {
    if (!it.groupId) return;
    gRank.set(it.groupId, Math.min(gRank.get(it.groupId) ?? 9, rank[it.status] ?? 9));
    gTime.set(it.groupId, Math.min(gTime.get(it.groupId) ?? Infinity, it.createdAt));
  });
  const rankOf = (it) => (it.groupId ? gRank.get(it.groupId) : (rank[it.status] ?? 9));
  const timeOf = (it) => (it.groupId ? gTime.get(it.groupId) : it.createdAt);
  return items.sort((a, b) => {
    const d = rankOf(a) - rankOf(b);
    if (d !== 0) return d;
    const t = timeOf(b) - timeOf(a);
    if (t !== 0) return t;
    if (a.groupId && a.groupId === b.groupId) return a.type === 'download' ? -1 : 1;
    return 0;
  });
}

/** Ridisegna l'elenco completo (usato all'avvio e quando una voce viene rimossa). */
function renderTransfers() {
  const list = $('#tf-list');
  if (!list) return;
  list.innerHTML = '';
  const items = sortedTransfers();
  if (!items.length) {
    const empty = el('div', 'tf-empty');
    empty.textContent = i18n.t('tf_empty');
    list.appendChild(empty);
  } else {
    items.forEach((it) => list.appendChild(buildTransferRow(it)));
  }
  updateTransferBadges();
}

/** Aggiorna i contatori sui due pulsanti di apertura del pannello. */
function updateTransferBadges() {
  const active = [...transferItems.values()].filter(
    (it) => it.status === 'running' || it.status === 'queued'
  ).length;
  const pending = [...transferItems.values()].filter((it) => it.status !== 'done').length;
  [$('#btn-transfers'), $('#btn-transfers-home')].forEach((btn) => {
    if (!btn) return;
    const badge = btn.querySelector('.tf-badge');
    if (badge) {
      badge.textContent = active || pending;
      badge.classList.toggle('hidden', !(active || pending));
      badge.classList.toggle('idle', !active);
    }
    btn.title = i18n.t('tf_button_title');
  });
  // in home il pulsante compare solo se c'è qualcosa da mostrare
  const homeBtn = $('#btn-transfers-home');
  if (homeBtn) homeBtn.classList.toggle('hidden', transferItems.size === 0);
}

function buildTransferRow(it) {
  const row = el('div', 'tf-item ' + it.status);
  row.dataset.id = it.id;

  // riga 1: direzione, nome, server
  const r1 = el('div', 'tf-r1');
  // copia server->server: una sola freccia doppia per entrambe le fasi
  const rl = it.relayPair;
  const dir = el('i', rl
    ? 'fa-solid fa-right-left tf-dir relay'
    : it.type === 'download'
      ? 'fa-solid fa-arrow-down tf-dir dl'
      : 'fa-solid fa-arrow-up tf-dir up');
  const name = el('span', 'tf-name');
  name.textContent = it.name;
  name.title = rl
    ? `${rl.from}:${rl.srcPath} → ${rl.to}:${rl.destDir}`
    : it.type === 'download'
      ? `${it.remotePath} → ${it.localPath}`
      : `${it.localPath} → ${it.destDir}`;
  const srv = el('span', 'tf-srv');
  srv.textContent = rl ? `${rl.from} → ${rl.to}` : (it.serverLabel || '');
  r1.appendChild(dir);
  r1.appendChild(name);
  r1.appendChild(srv);

  // riga 2: barra, percentuale, comandi
  const r2 = el('div', 'tf-r2');
  const bar = el('div', 'tf-bar');
  const fill = el('div', 'tf-fill');
  bar.appendChild(fill);
  const pct = el('span', 'tf-pct');
  const btns = el('span', 'tf-btns');

  const playPause = el('button', 'tf-btn');
  playPause.addEventListener('click', () => {
    if (it.status === 'running' || it.status === 'queued') window.api.transferPause(it.id);
    else resumeTransfer(it.id);
  });
  const del = el('button', 'tf-btn tf-del');
  del.innerHTML = '<i class="fa-solid fa-trash"></i>';
  del.title = i18n.t('tf_remove');
  del.addEventListener('click', () => window.api.transferRemove(it.id));
  btns.appendChild(playPause);
  btns.appendChild(del);

  r2.appendChild(bar);
  r2.appendChild(pct);
  r2.appendChild(btns);

  // riga 3: byte trasferiti / totale, stato, velocità
  const r3 = el('div', 'tf-r3');
  const size = el('span', 'tf-size');
  const state = el('span', 'tf-state');
  r3.appendChild(size);
  r3.appendChild(state);

  row.appendChild(r1);
  row.appendChild(r2);
  row.appendChild(r3);

  row._refs = { fill, pct, size, state, playPause, bar };
  fillTransferRow(row, it);
  return row;
}

/** Aggiorna in place i valori di una riga (evita di ricostruire il DOM ad ogni tick). */
function fillTransferRow(row, it) {
  const { fill, pct, size, state, playPause } = row._refs;
  row.className = 'tf-item ' + it.status;

  const known = typeof it.total === 'number' && it.total > 0;
  const done = it.status === 'done';
  const percent = done ? 100 : known ? Math.min(100, Math.floor((it.transferred / it.total) * 100)) : 0;

  // totale non ancora noto (calcolo dimensioni cartella): barra indeterminata
  const indet = it.status === 'running' && !known && !done;
  row.classList.toggle('indeterminate', indet);
  fill.style.width = indet ? '' : percent + '%';
  pct.textContent = known || done ? percent + '%' : '—';

  size.textContent = known
    ? `${humanSize(it.transferred)} / ${humanSize(it.total)}`
    : it.transferred
      ? humanSize(it.transferred)
      : '';

  const parts = [i18n.t('tf_status_' + it.status)];
  if (it.status === 'running' && !known) parts[0] = i18n.t('tf_preparing');
  // copia server->server: chiarisce se siamo allo scarico o al carico
  if (it.relayPair) parts.push(i18n.t(it.type === 'download' ? 'tf_relay_phase1' : 'tf_relay_phase2'));
  if (it.status === 'running' && it.speed > 0) parts.push(`${humanSize(it.speed)}/s`);
  if (it.kind === 'dir' && it.fileCount) parts.push(i18n.t('tf_files_progress', { done: it.fileDone, total: it.fileCount }));
  if (it.status === 'running' && it.currentFile) parts.push(it.currentFile);
  if (it.status === 'error' && it.error) parts.push(it.error);
  state.textContent = parts.join(' · ');
  state.classList.toggle('err', it.status === 'error');

  const running = it.status === 'running' || it.status === 'queued';
  playPause.innerHTML = running ? '<i class="fa-solid fa-pause"></i>' : '<i class="fa-solid fa-play"></i>';
  playPause.title = running ? i18n.t('tf_pause') : i18n.t('tf_resume');
  playPause.classList.toggle('hidden', done); // completato: resta solo il cestino
}

/** Riprende un trasferimento; se il server non è connesso lo segnala. */
async function resumeTransfer(id) {
  const res = await window.api.transferResume(id);
  if (res && res.ok === false && res.reason === 'no_session') {
    toast(i18n.t('tf_no_session', { server: res.server || '' }), true);
  }
}

/** Applica un aggiornamento arrivato dal main a una singola riga. */
function applyTransferUpdate(it) {
  const existed = transferItems.has(it.id);
  const prev = transferItems.get(it.id);
  transferItems.set(it.id, it);

  const list = $('#tf-list');
  const row = list && list.querySelector(`.tf-item[data-id="${it.id}"]`);
  // nuova voce, o cambio di stato che altera l'ordinamento: ridisegna tutto
  if (!existed || !row || (prev && prev.status !== it.status)) renderTransfers();
  else { fillTransferRow(row, it); updateTransferBadges(); }

  if (!prev || prev.status === it.status) return;
  if (it.status === 'done') {
    // copia server->server: si annuncia solo alla fine della seconda fase
    if (!it.relayPair) toast(i18n.t('tf_done', { name: it.name }));
    else if (it.type === 'upload') {
      toast(i18n.t('tf_relay_done', { name: it.name, server: it.relayPair.to }));
    }
    // se il file browser mostra la cartella coinvolta, aggiornalo
    if (it.type === 'upload') refreshListingFor(it.destDir);
  } else if (it.status === 'error') {
    toast(i18n.t('tf_failed', { name: it.name, error: it.error || '' }), true);
  }
}

/** Ricarica il listing delle schede che stanno mostrando la cartella indicata. */
function refreshListingFor(dir) {
  if (!dir) return;
  tabs.forEach((tab) => {
    // solo se a schermo c'è davvero il file browser: un editor o un pannello
    // Docker aperto sulla stessa cartella non va sostituito
    if (tab.cwd === dir && tab.hostEl && tab.hostEl.querySelector('.ll-overlay.ll-files')) {
      showListing(tab, dir, { fresh: true });
    }
  });
}

/** Carica la coda esistente all'avvio (comprese le voci sospese da una sessione precedente). */
async function initTransfers() {
  $('#btn-transfers').addEventListener('click', toggleTransfers);
  $('#btn-transfers-home').addEventListener('click', toggleTransfers);
  $('#tf-close').addEventListener('click', () => transfersPanel().classList.add('hidden'));
  $('#tf-clear').addEventListener('click', () => window.api.transferClearDone());

  window.api.onTransferUpdate(applyTransferUpdate);
  window.api.onTransferRemoved(({ id }) => {
    transferItems.delete(id);
    renderTransfers();
  });

  try {
    const list = await window.api.transferList();
    list.forEach((it) => transferItems.set(it.id, it));
  } catch (_) { /* nessuna coda salvata */ }
  renderTransfers();
  const pending = [...transferItems.values()].filter((it) => it.status !== 'done').length;
  if (pending) toast(i18n.t('tf_pending_on_start', { count: pending }));
}

// ============================================================================
// ASSISTENTE CLAUDE (chat in sola lettura sul server della scheda)
// ============================================================================

const CLAUDE_MODELS = [
  { id: 'claude-opus-5-5', label: 'Opus 5.5' },
  { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5' },
  { id: 'claude-haiku-5-5', label: 'Haiku 5.5' },
  { id: 'claude-fable-5-1', label: 'Fable 5.1' },
];
const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const CLAUDE_PREFS_KEY = 'claudePrefs'; // ultimo modello/effort scelti

/** Stato del login, unico per tutta l'app (le credenziali sono di Claude Code). */
const claudeAuth = {
  checked: false, checking: false, loggedIn: false, email: null, plan: null,
  pending: false, url: null, error: null,
};
/** chatId -> scheda: dove recapitare gli eventi di una risposta in corso. */
const claudeRuns = new Map();
/** cache dell'HTML dei blocchi di testo: segmento -> { len, html } */
const claudeMdCache = new WeakMap();

/** Stessa forma di serverKey() in ssh.js: la cronologia è per utente@host:porta. */
function claudeServerKey(server) {
  return `${server.username || ''}@${server.host || ''}:${server.port || 22}`;
}

function claudeModelLabel(id) {
  const m = CLAUDE_MODELS.find((x) => x.id === id);
  return m ? m.label : id || '';
}

function claudePrefs() {
  let p = {};
  try { p = JSON.parse(localStorage.getItem(CLAUDE_PREFS_KEY) || '{}') || {}; } catch (_) {}
  return {
    model: CLAUDE_MODELS.some((m) => m.id === p.model) ? p.model : CLAUDE_MODELS[0].id,
    effort: CLAUDE_EFFORTS.includes(p.effort) ? p.effort : 'medium',
  };
}

function newClaudeChat() {
  const p = claudePrefs();
  const id = window.crypto && crypto.randomUUID
    ? crypto.randomUUID()
    : Date.now().toString(36) + Math.random().toString(36).slice(2);
  return { id, title: '', sessionId: null, model: p.model, effort: p.effort,
    createdAt: Date.now(), updatedAt: Date.now(), messages: [] };
}

/** Messaggio di un errore IPC senza il prefisso "Error invoking remote method". */
function ipcErrorText(e) {
  return String((e && e.message) || e).replace(/^Error invoking remote method '[^']+': (\w*Error: )?/, '');
}

// ---- apertura e struttura del pannello ------------------------------------------

function showClaude(tab) {
  if (!tab.claude) tab.claude = { chat: newClaudeChat(), view: 'chat', history: null, draft: '', busy: false };
  const open = tab.hostEl.querySelector('.ll-overlay.claude-overlay');
  if (open) {
    focusClaudeInput(tab);
    return;
  }
  bumpOverlaySeq(tab);
  const old = tab.hostEl.querySelector('.ll-overlay');
  if (old) old.remove();

  const overlay = el('div', 'll-overlay claude-overlay');
  overlay.dataset.panel = 'claude';
  const grip = el('div', 'll-resize');
  overlay.appendChild(grip);
  setupOverlayResize(grip, overlay, tab);
  if (tab.llHeight) { overlay.style.height = tab.llHeight + 'px'; overlay.style.maxHeight = 'none'; }
  tab.hostEl.appendChild(overlay);
  tab.claudeEl = overlay;

  renderClaude(tab);
  if (!claudeAuth.checked) refreshClaudeAuth();
  focusClaudeInput(tab);
}

function focusClaudeInput(tab) {
  setTimeout(() => { if (tab.claudeInput && tab.claudeInput.isConnected) tab.claudeInput.focus(); }, 0);
}

/** Ridisegna tutto il pannello (intestazione + vista corrente). */
function renderClaude(tab) {
  const overlay = tab.claudeEl;
  if (!overlay || !overlay.isConnected) return;
  [...overlay.children].forEach((c) => { if (!c.classList.contains('ll-resize')) c.remove(); });
  tab.claudeMsgsEl = null;
  tab.claudeInput = null;
  overlay.appendChild(claudeHead(tab));

  let body;
  if (!claudeAuth.checked) {
    body = el('div', 'claude-center');
    body.innerHTML = `<i class="fa-solid fa-circle-notch fa-spin"></i> ${escapeHtml(i18n.t('claude_checking'))}`;
  } else if (!claudeAuth.loggedIn) {
    body = claudeLoginView();
  } else if (tab.claude.view === 'history') {
    body = claudeHistoryView(tab);
  } else {
    body = claudeChatView(tab);
  }
  overlay.appendChild(body);
  if (tab.claudeMsgsEl) renderClaudeMessages(tab, true);
}

function renderAllClaude() {
  tabs.forEach((t) => { if (t.claudeEl && t.claudeEl.isConnected) renderClaude(t); });
}

function claudeHead(tab) {
  const head = el('div', 'll-head claude-head');
  const info = el('span', 'claude-title');
  const label = tab.server.nickname || tab.server.name || tab.server.host;
  info.innerHTML = `${CLAUDE_ICON_SVG} <b>Claude</b> · ${escapeHtml(label)}` +
    ` <span class="claude-ro" title="${escapeHtml(i18n.t('claude_readonly_hint'))}">` +
    `<i class="fa-solid fa-lock"></i> ${escapeHtml(i18n.t('claude_readonly'))}</span>`;
  const actions = el('span', 'll-head-actions');
  const busy = tab.claude.busy;

  const button = (icon, title, onClick, disabled = false) => {
    const b = el('button');
    b.innerHTML = `<i class="${icon}"></i>`;
    b.title = title;
    b.disabled = disabled;
    b.addEventListener('click', onClick);
    actions.appendChild(b);
    return b;
  };

  if (claudeAuth.loggedIn) {
    button('fa-solid fa-clock-rotate-left', i18n.t('claude_history'), () => showClaudeHistory(tab), busy);
    button('fa-solid fa-plus', i18n.t('claude_new_chat'), () => newClaudeConversation(tab), busy);
    button('fa-solid fa-right-from-bracket',
      i18n.t('claude_logout', { email: claudeAuth.email || '' }), () => logoutClaude(), busy);
  }
  button('fa-solid fa-xmark', i18n.t('tf_close'), () => { tab.claudeEl.remove(); tab.term.focus(); });
  head.appendChild(info);
  head.appendChild(actions);
  return head;
}

// ---- login --------------------------------------------------------------------

async function refreshClaudeAuth() {
  if (claudeAuth.checking) return;
  claudeAuth.checking = true;
  try {
    const st = await window.api.claudeAuthStatus();
    claudeAuth.loggedIn = !!st.loggedIn;
    claudeAuth.email = st.email || null;
    claudeAuth.plan = st.subscription || null;
    claudeAuth.error = st.loggedIn ? null : st.error || null;
  } catch (e) {
    claudeAuth.loggedIn = false;
    claudeAuth.error = ipcErrorText(e);
  }
  claudeAuth.checked = true;
  claudeAuth.checking = false;
  renderAllClaude();
}

function claudeLoginView() {
  const box = el('div', 'claude-login');
  box.innerHTML =
    `<div class="claude-login-logo">${CLAUDE_ICON_SVG}</div>` +
    `<h3>${escapeHtml(i18n.t('claude_login_title'))}</h3>` +
    `<p>${escapeHtml(i18n.t('claude_login_text'))}</p>`;

  if (claudeAuth.error && !claudeAuth.pending) {
    const err = el('p', 'claude-error');
    err.textContent = claudeAuth.error;
    box.appendChild(err);
  }

  if (!claudeAuth.pending) {
    const btn = el('button', 'claude-primary');
    btn.innerHTML = `<i class="fa-solid fa-arrow-up-right-from-square"></i> ${escapeHtml(i18n.t('claude_login_button'))}`;
    btn.addEventListener('click', startClaudeLogin);
    box.appendChild(btn);
    return box;
  }

  const wait = el('p', 'claude-wait');
  wait.innerHTML = `<i class="fa-solid fa-circle-notch fa-spin"></i> ${escapeHtml(i18n.t('claude_login_waiting'))}`;
  box.appendChild(wait);

  // ripiego: pagina di login aperta a mano + codice incollato qui
  if (claudeAuth.url) {
    const manual = el('p', 'claude-muted');
    manual.textContent = i18n.t('claude_login_manual');
    box.appendChild(manual);
    const row = el('div', 'claude-code-row');
    const link = el('button', 'docker-btn');
    link.innerHTML = `<i class="fa-solid fa-link"></i> ${escapeHtml(i18n.t('claude_login_open_page'))}`;
    link.addEventListener('click', () => window.api.openExternal(claudeAuth.url));
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'claude-code-input';
    input.placeholder = i18n.t('claude_login_code_placeholder');
    const send = el('button', 'docker-btn d-up');
    send.innerHTML = `<i class="fa-solid fa-check"></i> ${escapeHtml(i18n.t('claude_login_code_send'))}`;
    const submit = () => {
      if (!input.value.trim()) return;
      window.api.claudeLoginCode(input.value);
      input.value = '';
    };
    send.addEventListener('click', submit);
    input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') { e.preventDefault(); submit(); }
    });
    row.appendChild(link);
    row.appendChild(input);
    row.appendChild(send);
    box.appendChild(row);
  }

  const cancel = el('button', 'docker-btn');
  cancel.textContent = i18n.t('claude_login_cancel');
  cancel.addEventListener('click', () => {
    claudeAuth.pending = false;
    window.api.claudeCancelLogin();
    renderAllClaude();
  });
  box.appendChild(cancel);
  return box;
}

async function startClaudeLogin() {
  claudeAuth.pending = true;
  claudeAuth.url = null;
  claudeAuth.error = null;
  renderAllClaude();
  try {
    await window.api.claudeLogin();
  } catch (e) {
    claudeAuth.pending = false;
    claudeAuth.error = ipcErrorText(e);
    renderAllClaude();
  }
}

function onClaudeLogin(ev) {
  if (ev.state === 'url') {
    claudeAuth.url = ev.url;
  } else if (ev.state === 'done') {
    claudeAuth.pending = false;
    claudeAuth.loggedIn = true;
    claudeAuth.checked = true;
    claudeAuth.email = ev.status.email || null;
    claudeAuth.plan = ev.status.subscription || null;
    claudeAuth.error = null;
    toast(i18n.t('claude_login_done', { email: claudeAuth.email || '' }));
  } else if (ev.state === 'failed') {
    // error null = login annullato dall'utente
    if (!claudeAuth.pending) return;
    claudeAuth.pending = false;
    claudeAuth.error = ev.error ? i18n.t('claude_login_failed', { error: ev.error }) : null;
  }
  renderAllClaude();
  tabs.forEach((t) => { if (t.claudeEl && t.claudeEl.isConnected) focusClaudeInput(t); });
}

async function logoutClaude() {
  if (!confirm(i18n.t('claude_logout_confirm', { email: claudeAuth.email || '' }))) return;
  try {
    await window.api.claudeLogout();
  } catch (e) {
    return toast(ipcErrorText(e), true);
  }
  claudeAuth.loggedIn = false;
  claudeAuth.email = null;
  renderAllClaude();
}

// ---- chat ---------------------------------------------------------------------

function claudeChatView(tab) {
  const st = tab.claude;
  const chat = st.chat;
  const wrap = el('div', 'claude-chat');

  const msgs = el('div', 'claude-msgs');
  // i link nelle risposte si aprono nel browser, non nella finestra dell'app
  msgs.addEventListener('click', (e) => {
    const a = e.target.closest('a.md-link');
    if (!a) return;
    e.preventDefault();
    window.api.openExternal(a.getAttribute('href'));
  });
  tab.claudeMsgsEl = msgs;

  const composer = el('div', 'claude-composer');
  const input = document.createElement('textarea');
  input.className = 'claude-input';
  input.rows = 2;
  input.placeholder = i18n.t('claude_input_placeholder');
  input.value = st.draft;
  input.addEventListener('input', () => { st.draft = input.value; });
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      sendClaude(tab);
    }
  });
  tab.claudeInput = input;

  const bar = el('div', 'claude-bar');
  const modelSel = claudeSelect(
    CLAUDE_MODELS.map((m) => [m.id, m.label]), chat.model, i18n.t('claude_model'),
    (v) => { chat.model = v; saveClaudePrefs(chat); },
  );
  const effortSel = claudeSelect(
    CLAUDE_EFFORTS.map((x) => [x, i18n.t('claude_effort_' + x)]), chat.effort, i18n.t('claude_effort'),
    (v) => { chat.effort = v; saveClaudePrefs(chat); },
  );
  const spacer = el('span', 'claude-spacer');
  const sendBtn = el('button', 'claude-send');
  sendBtn.addEventListener('click', () => (st.busy ? stopClaude(tab) : sendClaude(tab)));
  tab.claudeSendBtn = sendBtn;

  bar.appendChild(modelSel);
  bar.appendChild(effortSel);
  bar.appendChild(spacer);
  bar.appendChild(sendBtn);
  composer.appendChild(input);
  composer.appendChild(bar);

  wrap.appendChild(msgs);
  wrap.appendChild(composer);
  updateClaudeSendBtn(tab);
  return wrap;
}

function claudeSelect(options, value, title, onChange) {
  const wrap = el('label', 'claude-select');
  wrap.title = title;
  const sel = document.createElement('select');
  options.forEach(([v, label]) => {
    const o = document.createElement('option');
    o.value = v;
    o.textContent = label;
    sel.appendChild(o);
  });
  sel.value = value;
  sel.addEventListener('change', () => onChange(sel.value));
  sel.addEventListener('keydown', (e) => e.stopPropagation());
  wrap.appendChild(sel);
  return wrap;
}

function saveClaudePrefs(chat) {
  try { localStorage.setItem(CLAUDE_PREFS_KEY, JSON.stringify({ model: chat.model, effort: chat.effort })); } catch (_) {}
}

function updateClaudeSendBtn(tab) {
  const b = tab.claudeSendBtn;
  if (!b) return;
  const busy = tab.claude.busy;
  b.classList.toggle('stop', busy);
  b.innerHTML = busy
    ? `<i class="fa-solid fa-stop"></i> ${escapeHtml(i18n.t('claude_stop'))}`
    : `<i class="fa-solid fa-paper-plane"></i> ${escapeHtml(i18n.t('claude_send'))}`;
}

/** Aggiorna bottone e intestazione senza ricreare la casella di testo. */
function refreshClaudeChrome(tab) {
  updateClaudeSendBtn(tab);
  const overlay = tab.claudeEl;
  if (!overlay || !overlay.isConnected) return;
  const old = overlay.querySelector('.claude-head');
  if (old) old.replaceWith(claudeHead(tab));
}

function newClaudeConversation(tab) {
  if (tab.claude.busy) return;
  tab.claude.chat = newClaudeChat();
  tab.claude.view = 'chat';
  renderClaude(tab);
  focusClaudeInput(tab);
}

async function sendClaude(tab, preset) {
  const st = tab.claude;
  const chat = st.chat;
  const text = String(preset != null ? preset : st.draft).trim();
  if (!text || st.busy) return;
  if (tab.dead) return toast(i18n.t('claude_no_session'), true);

  chat.messages.push({ role: 'user', text, at: Date.now() });
  const msg = { role: 'assistant', segments: [], model: chat.model, effort: chat.effort, at: Date.now() };
  chat.messages.push(msg);
  if (!chat.title) chat.title = text.replace(/\s+/g, ' ').slice(0, 80);
  chat.updatedAt = Date.now();
  if (preset == null) {
    st.draft = '';
    if (tab.claudeInput) tab.claudeInput.value = '';
  }
  st.busy = true;
  claudeRuns.set(chat.id, tab);
  refreshClaudeChrome(tab);
  renderClaudeMessages(tab, true);
  saveClaudeChat(tab, chat);

  try {
    await window.api.claudeSend({
      chatId: chat.id,
      sshId: tab.id,
      prompt: text,
      model: chat.model,
      effort: chat.effort,
      sessionId: chat.sessionId,
      context: {
        label: tab.server.nickname || tab.server.name,
        host: tab.server.host,
        username: tab.server.username,
        cwd: tab.cwd,
        language: i18n.getLanguage(),
      },
    });
  } catch (e) {
    msg.error = ipcErrorText(e);
    finishClaude(tab, chat);
  }
}

function stopClaude(tab) {
  const st = tab.claude;
  if (st && st.busy) window.api.claudeStop(st.chat.id);
}

function saveClaudeChat(tab, chat) {
  window.api.claudeSaveChat(claudeServerKey(tab.server), chat).catch(() => {});
}

/** Fine di una risposta: chiude gli strumenti rimasti a metà e salva la chat. */
function finishClaude(tab, chat) {
  const msg = chat.messages[chat.messages.length - 1];
  if (msg && msg.role === 'assistant') {
    delete msg.thinking;
    msg.segments.forEach((s) => {
      if (s.kind === 'tool' && s.status === 'running') s.status = 'stopped';
      if (s.kind === 'confirm' && s.state === 'pending') s.state = 'expired';
    });
  }
  tab.claude.busy = false;
  claudeRuns.delete(chat.id);
  chat.updatedAt = Date.now();
  saveClaudeChat(tab, chat);
  refreshClaudeChrome(tab);
  renderClaudeMessages(tab);
}

function onClaudeEvent(ev) {
  const tab = claudeRuns.get(ev.chatId);
  if (!tab || !tab.claude || tab.claude.chat.id !== ev.chatId) return;
  const chat = tab.claude.chat;
  const msg = chat.messages[chat.messages.length - 1];
  if (!msg || msg.role !== 'assistant') return;

  switch (ev.type) {
    case 'session':
      chat.sessionId = ev.sessionId;
      break;
    case 'thinking':
      msg.thinking = true;
      break;
    case 'text': {
      msg.thinking = false;
      const last = msg.segments[msg.segments.length - 1];
      if (last && last.kind === 'text') last.text += ev.text;
      else msg.segments.push({ kind: 'text', text: ev.text });
      break;
    }
    case 'tool':
      msg.thinking = false;
      msg.segments.push({ kind: 'tool', id: ev.toolId, name: ev.name, input: ev.input, status: 'running' });
      break;
    case 'tool_result': {
      const seg = msg.segments.find((s) => s.kind === 'tool' && s.id === ev.toolId);
      if (seg) {
        seg.status = ev.isError ? 'error' : 'done';
        seg.output = ev.text;
      }
      break;
    }
    case 'confirm':
      msg.segments.push({
        kind: 'confirm', confirmId: ev.confirmId, confirmKind: ev.kind,
        path: ev.path, command: ev.command, state: 'pending',
      });
      if (!tab.claudeEl || !tab.claudeEl.isConnected || activeTabId !== tab.id) {
        toast(i18n.t('claude_confirm_waiting', { server: tab.server.nickname || tab.server.host }));
      }
      break;
    case 'result':
      if (ev.isError) msg.error = ev.error;
      msg.durationMs = ev.durationMs;
      break;
    case 'error':
      msg.error = ev.message;
      break;
    case 'auth_required':
      claudeAuth.loggedIn = false;
      msg.error = i18n.t('claude_auth_expired');
      break;
    case 'end':
      if (ev.aborted) msg.aborted = true;
      finishClaude(tab, chat);
      if (!claudeAuth.loggedIn) renderAllClaude();
      return;
    default:
      return;
  }
  scheduleClaudeRender(tab);
}

/** Durante lo streaming si ridisegna al massimo una volta per frame. */
function scheduleClaudeRender(tab) {
  if (tab.claudeRaf) return;
  tab.claudeRaf = requestAnimationFrame(() => {
    tab.claudeRaf = null;
    renderClaudeMessages(tab);
  });
}

// ---- rendering dei messaggi ------------------------------------------------------

function renderClaudeMessages(tab, toBottom = false) {
  const box = tab.claudeMsgsEl;
  if (!box || !box.isConnected) return;
  const stick = toBottom || box.scrollHeight - box.scrollTop - box.clientHeight < 60;
  const chat = tab.claude.chat;
  box.innerHTML = '';

  if (!chat.messages.length) {
    box.appendChild(claudeEmptyState(tab));
    return;
  }
  chat.messages.forEach((m, i) => {
    const live = tab.claude.busy && i === chat.messages.length - 1;
    box.appendChild(m.role === 'user' ? claudeUserMsg(m) : claudeAssistantMsg(tab, m, live));
  });
  if (stick) box.scrollTop = box.scrollHeight;
}

function claudeEmptyState(tab) {
  const box = el('div', 'claude-empty');
  const label = tab.server.nickname || tab.server.name || tab.server.host;
  box.innerHTML =
    `<div class="claude-login-logo">${CLAUDE_ICON_SVG}</div>` +
    `<p>${escapeHtml(i18n.t('claude_empty_title', { server: label }))}</p>` +
    `<p class="claude-muted">${escapeHtml(i18n.t('claude_empty_hint'))}</p>`;
  const chips = el('div', 'claude-chips');
  ['claude_suggest_disk', 'claude_suggest_docker', 'claude_suggest_logs', 'claude_suggest_services'].forEach((k) => {
    const c = el('button', 'claude-chip');
    c.textContent = i18n.t(k);
    c.addEventListener('click', () => sendClaude(tab, c.textContent));
    chips.appendChild(c);
  });
  box.appendChild(chips);
  return box;
}

function claudeUserMsg(m) {
  const row = el('div', 'claude-msg user');
  const bubble = el('div', 'claude-bubble');
  bubble.textContent = m.text;
  row.appendChild(bubble);
  return row;
}

function claudeAssistantMsg(tab, m, live) {
  const row = el('div', 'claude-msg assistant');
  m.segments.forEach((seg) => {
    if (seg.kind === 'text') {
      const div = el('div', 'claude-md');
      div.innerHTML = claudeMarkdownCached(seg);
      row.appendChild(div);
    } else if (seg.kind === 'tool') {
      row.appendChild(claudeToolRow(tab, seg));
    } else if (seg.kind === 'confirm') {
      row.appendChild(claudeConfirmCard(tab, seg));
    }
  });

  if (live) {
    const last = m.segments[m.segments.length - 1];
    const waitingConfirm = last && last.kind === 'confirm' && last.state === 'pending';
    if (!waitingConfirm && !(last && last.kind === 'text' && !m.thinking)) {
      const wait = el('div', 'claude-working');
      wait.innerHTML = `<i class="fa-solid fa-circle-notch fa-spin"></i> ${escapeHtml(i18n.t(m.thinking ? 'claude_thinking' : 'claude_working'))}`;
      row.appendChild(wait);
    }
  }
  if (m.error) {
    const err = el('div', 'claude-error');
    err.innerHTML = `<i class="fa-solid fa-triangle-exclamation"></i> ${escapeHtml(m.error)}`;
    row.appendChild(err);
  }
  if (!live) {
    const meta = el('div', 'claude-meta');
    const parts = [claudeModelLabel(m.model), i18n.t('claude_effort_' + m.effort)];
    if (m.durationMs) parts.push(`${(m.durationMs / 1000).toFixed(1)}s`);
    if (m.aborted) parts.push(i18n.t('claude_stopped'));
    meta.textContent = parts.filter(Boolean).join(' · ');
    row.appendChild(meta);
  }
  return row;
}

/** Icona e testo sintetico di una chiamata a uno strumento. */
function claudeToolSummary(seg) {
  const i = seg.input || {};
  switch (seg.name) {
    case 'list_directory':
      return { icon: 'fa-solid fa-folder-open', text: i.path };
    case 'read_file':
      return { icon: 'fa-solid fa-file-lines', text: i.path + (i.offset > 1 ? ` (${i18n.t('claude_from_line', { n: i.offset })})` : '') };
    case 'search_files':
      return { icon: 'fa-solid fa-magnifying-glass', text: `${i.name}  ·  ${i.path}` };
    case 'grep':
      return { icon: 'fa-solid fa-filter', text: `/${i.pattern}/  ·  ${i.path}` };
    case 'run_command':
      return {
        icon: 'fa-solid fa-terminal',
        text: [i.sudo ? 'sudo' : '', i.command, ...(i.args || [])].filter(Boolean).join(' ') + (i.cwd ? `   (${i.cwd})` : ''),
      };
    default:
      return { icon: 'fa-solid fa-wrench', text: `${seg.name} ${JSON.stringify(i)}` };
  }
}

function claudeToolRow(tab, seg) {
  const row = el('div', `claude-tool ${seg.status}${seg.open ? ' open' : ''}`);
  const head = el('div', 'claude-tool-head');
  const sum = claudeToolSummary(seg);
  const state = {
    running: '<i class="fa-solid fa-circle-notch fa-spin"></i>',
    done: '<i class="fa-solid fa-check"></i>',
    error: '<i class="fa-solid fa-xmark"></i>',
    stopped: '<i class="fa-solid fa-minus"></i>',
  }[seg.status] || '';
  head.innerHTML = `<span class="claude-tool-state">${state}</span><i class="${sum.icon}"></i>` +
    `<span class="claude-tool-text">${escapeHtml(sum.text || '')}</span>` +
    (seg.output ? '<i class="fa-solid fa-chevron-down claude-tool-caret"></i>' : '');
  if (seg.output) {
    head.addEventListener('click', () => {
      seg.open = !seg.open;
      renderClaudeMessages(tab);
    });
  }
  row.appendChild(head);
  if (seg.open && seg.output) {
    const out = el('pre', 'claude-tool-out');
    out.textContent = seg.output;
    row.appendChild(out);
  }
  return row;
}

function claudeConfirmCard(tab, seg) {
  const card = el('div', 'claude-confirm ' + seg.state);
  const msg = el('div', 'claude-confirm-text');
  const key = {
    sensitive_path: 'claude_confirm_sensitive_path',
    sensitive_command: 'claude_confirm_sensitive_command',
    sudo: 'claude_confirm_sudo',
  }[seg.confirmKind] || 'claude_confirm_generic';
  msg.innerHTML = `<i class="fa-solid fa-shield-halved"></i> ` +
    escapeHtml(i18n.t(key, { path: seg.path || '', command: seg.command || '' }));
  card.appendChild(msg);
  if (seg.command && seg.confirmKind === 'sensitive_command') {
    const cmd = el('code', 'claude-confirm-cmd');
    cmd.textContent = seg.command;
    card.appendChild(cmd);
  }

  if (seg.state === 'pending') {
    const btns = el('div', 'claude-confirm-btns');
    const make = (label, cls, decision) => {
      const b = el('button', 'docker-btn ' + cls);
      b.textContent = i18n.t(label);
      b.addEventListener('click', async () => {
        seg.state = decision === 'deny' ? 'denied' : 'allowed';
        renderClaudeMessages(tab);
        try { await window.api.claudeConfirm(seg.confirmId, decision); } catch (_) {}
      });
      btns.appendChild(b);
    };
    make('claude_allow_once', 'd-up', 'once');
    make('claude_allow_chat', 'd-up', 'chat');
    make('claude_deny', 'd-down', 'deny');
    card.appendChild(btns);
  } else {
    const st = el('div', 'claude-confirm-state');
    st.textContent = i18n.t('claude_confirm_' + seg.state);
    card.appendChild(st);
  }
  return card;
}

// ---- cronologia --------------------------------------------------------------------

async function showClaudeHistory(tab) {
  if (tab.claude.busy) return;
  tab.claude.view = 'history';
  tab.claude.history = null;
  renderClaude(tab);
  try {
    tab.claude.history = await window.api.claudeListChats(claudeServerKey(tab.server));
  } catch (e) {
    tab.claude.history = [];
    toast(ipcErrorText(e), true);
  }
  if (tab.claude.view === 'history') renderClaude(tab);
}

function claudeHistoryView(tab) {
  const box = el('div', 'claude-history');
  const top = el('div', 'claude-history-top');
  const back = el('button', 'docker-btn');
  back.innerHTML = `<i class="fa-solid fa-arrow-left"></i> ${escapeHtml(i18n.t('claude_back_to_chat'))}`;
  back.addEventListener('click', () => {
    tab.claude.view = 'chat';
    renderClaude(tab);
    focusClaudeInput(tab);
  });
  const title = el('span', 'claude-muted');
  title.textContent = i18n.t('claude_history_title');
  top.appendChild(back);
  top.appendChild(title);
  box.appendChild(top);

  const list = tab.claude.history;
  if (!list) {
    for (let i = 0; i < 4; i++) box.appendChild(el('div', 'll-skeleton'));
    return box;
  }
  if (!list.length) {
    const empty = el('div', 'docker-empty');
    empty.textContent = i18n.t('claude_history_empty');
    box.appendChild(empty);
    return box;
  }
  list.forEach((c) => {
    const row = el('div', 'claude-hist-row' + (c.id === tab.claude.chat.id ? ' current' : ''));
    const meta = el('div', 'claude-hist-meta');
    const name = el('div', 'claude-hist-title');
    name.textContent = c.title || i18n.t('claude_untitled');
    const sub = el('div', 'claude-muted');
    sub.textContent = [
      new Date(c.updatedAt || c.createdAt).toLocaleString(i18n.getLanguage()),
      i18n.t('claude_history_messages', { n: Math.ceil((c.count || 0) / 2) }),
      claudeModelLabel(c.model),
    ].join(' · ');
    meta.appendChild(name);
    meta.appendChild(sub);
    meta.addEventListener('click', () => openClaudeChat(tab, c.id));
    const del = el('button', 'docker-btn d-down');
    del.innerHTML = '<i class="fa-solid fa-trash"></i>';
    del.title = i18n.t('delete');
    del.addEventListener('click', async () => {
      if (!confirm(i18n.t('claude_delete_confirm', { title: c.title || i18n.t('claude_untitled') }))) return;
      await window.api.claudeDeleteChat(claudeServerKey(tab.server), c.id);
      if (tab.claude.chat.id === c.id) tab.claude.chat = newClaudeChat();
      showClaudeHistory(tab);
    });
    row.appendChild(meta);
    row.appendChild(del);
    box.appendChild(row);
  });
  return box;
}

async function openClaudeChat(tab, chatId) {
  let chat;
  try {
    chat = await window.api.claudeGetChat(claudeServerKey(tab.server), chatId);
  } catch (e) {
    return toast(ipcErrorText(e), true);
  }
  if (!chat) return;
  tab.claude.chat = chat;
  tab.claude.view = 'chat';
  renderClaude(tab);
  focusClaudeInput(tab);
}

// ---- markdown minimale (le risposte di Claude) -------------------------------------

function claudeMarkdownCached(seg) {
  const c = claudeMdCache.get(seg);
  if (c && c.len === seg.text.length) return c.html;
  const html = renderMarkdown(seg.text);
  claudeMdCache.set(seg, { len: seg.text.length, html });
  return html;
}

/**
 * Markdown essenziale: blocchi di codice, titoli, elenchi, citazioni, tabelle,
 * grassetto/corsivo/codice in linea e link. Il testo viene sempre escapato prima.
 */
function renderMarkdown(src) {
  const lines = String(src || '').replace(/\r\n/g, '\n').split('\n');
  let html = '';
  let para = [];
  let list = null;
  const flushPara = () => {
    if (para.length) html += `<p>${para.map(mdInline).join('<br>')}</p>`;
    para = [];
  };
  const closeList = () => {
    if (list) html += `</${list}>`;
    list = null;
  };
  const splitRow = (l) => l.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*```/.test(line)) {
      flushPara(); closeList();
      const buf = [];
      i++;
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) buf.push(lines[i++]);
      html += `<pre class="md-code"><code>${escapeHtml(buf.join('\n'))}</code></pre>`;
      continue;
    }
    if (/^\s*\|.*\|\s*$/.test(line) && i + 1 < lines.length && /^\s*\|?\s*:?-{3,}/.test(lines[i + 1])) {
      flushPara(); closeList();
      const headCells = splitRow(line);
      i += 2;
      let rows = '';
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) {
        rows += `<tr>${splitRow(lines[i]).map((c) => `<td>${mdInline(c)}</td>`).join('')}</tr>`;
        i++;
      }
      i--;
      html += `<table class="md-table"><thead><tr>${headCells.map((c) => `<th>${mdInline(c)}</th>`).join('')}</tr></thead><tbody>${rows}</tbody></table>`;
      continue;
    }
    let m;
    if ((m = line.match(/^(#{1,6})\s+(.*)$/))) {
      flushPara(); closeList();
      html += `<div class="md-h md-h${Math.min(m[1].length, 3)}">${mdInline(m[2])}</div>`;
    } else if ((m = line.match(/^\s*[-*+]\s+(.*)$/))) {
      flushPara();
      if (list !== 'ul') { closeList(); html += '<ul>'; list = 'ul'; }
      html += `<li>${mdInline(m[1])}</li>`;
    } else if ((m = line.match(/^\s*\d+[.)]\s+(.*)$/))) {
      flushPara();
      if (list !== 'ol') { closeList(); html += '<ol>'; list = 'ol'; }
      html += `<li>${mdInline(m[1])}</li>`;
    } else if ((m = line.match(/^>\s?(.*)$/))) {
      flushPara(); closeList();
      html += `<blockquote>${mdInline(m[1])}</blockquote>`;
    } else if (/^\s*(---+|\*\*\*+)\s*$/.test(line)) {
      flushPara(); closeList();
      html += '<hr>';
    } else if (!line.trim()) {
      flushPara(); closeList();
    } else {
      closeList();
      para.push(line);
    }
  }
  flushPara();
  closeList();
  return html;
}

function mdInline(s) {
  return String(s).split(/(`[^`]+`)/).map((part) => {
    if (part.length > 1 && part.startsWith('`') && part.endsWith('`')) {
      return `<code>${escapeHtml(part.slice(1, -1))}</code>`;
    }
    return escapeHtml(part)
      .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[^*\w])\*(?!\s)([^*]+?)\*(?!\w)/g, '$1<em>$2</em>')
      .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a class="md-link" href="$2">$1</a>');
  }).join('');
}

// ============================================================================
// EVENTI DAL MAIN
// ============================================================================

window.api.onData(({ id, data }) => {
  const tab = tabs.get(id);
  if (tab) tab.term.write(data);
});

window.api.onCwd(({ id, cwd }) => {
  const tab = tabs.get(id);
  if (tab) {
    tab.cwd = cwd;
    if (tab.cwdEl) tab.cwdEl.textContent = cwd;
    // un marker CWD = prompt della shell host: non siamo (più) in log/container
    tab.termState = 'host';
  }
});

// $STY emesso dalla shell esterna ad ogni prompt: vuoto = fuori dallo screen.
// Quando lo riceviamo vuoto, vuol dire che siamo tornati alla shell → via la barra.
window.api.onSty(({ id, sty }) => {
  const tab = tabs.get(id);
  if (!tab) return;
  if (EDITION.terminalCommands) guardPromptReady(tab);
  if (!sty) {
    // piccola finestra di tolleranza per ignorare i marker residui post-attach
    if (tab.screenBarShownAt && Date.now() - tab.screenBarShownAt < 700) return;
    hideScreenBar(tab);
  }
});

window.api.onPullProgress((p) => {
  mpProgressHandlers.forEach((h) => h(p));
});

window.api.onDumpProgress((p) => {
  pgProgressHandlers.forEach((h) => h(p));
});

window.api.onClaudeEvent(onClaudeEvent);
window.api.onClaudeLogin(onClaudeLogin);

window.api.onClosed(({ id, clean, reason }) => {
  const tab = tabs.get(id);
  if (!tab) return;
  // terminale limitato: fino al prompt della nuova shell non si accetta input
  tab.guardAtPrompt = false;
  tab.guardLine = '';
  handleSessionLost(tab, { clean, reason });
});

// ============================================================================
// CADUTA DELLA CONNESSIONE E RIPRISTINO AUTOMATICO
// ============================================================================
//
// Il rilevamento arriva da due parti, complementari:
//  - la linea locale (`navigator.onLine` + eventi online/offline): immediato,
//    copre wi-fi che cade e cavo staccato; riguarda tutte le sessioni insieme,
//    quindi si mostra in una fascia in cima alla finestra;
//  - la singola sessione SSH (`ssh:closed` dal main, che nasce dal keepalive di
//    ssh2): copre anche i casi in cui la linea locale c'è ma il server non è
//    più raggiungibile — VPN caduta, rotta persa, server riavviato.
//
// Senza il keepalive una caduta di rete lasciava il socket TCP aperto a tempo
// indefinito: nessun evento, nessun errore, e l'app sembrava semplicemente
// bloccata. Ora la scheda resta viva (il buffer del terminale non si perde), un
// velo sopra il terminale dice cosa sta succedendo e la sessione viene riaperta
// da sola con lo STESSO id (vedi `ssh.reconnect`), così schede, split, pannelli
// e coda dei trasferimenti non hanno nulla da rimappare.
//
// Nota: quando la linea cade non si dichiarano subito morte le sessioni. Una
// micro-interruzione (wi-fi che salta per due secondi) viene assorbita da TCP e
// la sessione sopravvive: è il keepalive SSH a stabilire quando è davvero finita.

/** Attesa fra un tentativo e il successivo; l'ultimo valore vale per tutti i successivi. */
const RECONNECT_DELAYS = [1000, 2000, 4000, 8000, 15000, 30000];
/** Dopo questi tentativi si smette da soli e resta il pulsante "Riprova adesso". */
const RECONNECT_MAX_ATTEMPTS = 12;
/**
 * Ritardo prima di scrivere "connessione ripristinata" nel terminale: la shell
 * nuova pulisce la schermata dopo ~300 ms (`_initCwd` in ssh.js) e cancellerebbe
 * un messaggio scritto subito.
 */
const RECONNECT_BANNER_DELAY = 500;

/**
 * La sessione della scheda è caduta.
 * `info.clean` = la shell remota è uscita da sé (`exit`, `logout`): riaprirla in
 * automatico sarebbe sbagliato, si lascia solo il pulsante manuale. In tutti gli
 * altri casi è un problema di rete o di trasporto e il ripristino parte da solo.
 * @param {{clean:boolean, reason:string|null}} info
 */
function handleSessionLost(tab, info) {
  if (tab.dead) return;
  tab.dead = true;
  tab.rcError = (info && info.reason) || null;
  tab.rcAuto = !(info && info.clean);
  tab.term.write(`\r\n\x1b[31m[${i18n.t('connection_closed')}]\x1b[0m\r\n`);
  layout();
  if (tab.rcAuto) reconnectLoop(tab);
  else setReconnectState(tab, { phase: 'ended' });
  updateNetBanner();
}

/**
 * Ciclo di ripristino di una scheda: uno solo per scheda alla volta. Si ferma
 * da sé se la scheda viene chiusa o se la sessione è tornata su per altra via.
 */
async function reconnectLoop(tab) {
  if (tab.rcRunning || !tab.dead) return;
  tab.rcRunning = true;
  let attempt = 0;
  try {
    while (tab.dead && tabs.has(tab.id) && !tab.closing) {
      if (!navigator.onLine) {
        // senza linea ogni tentativo fallirebbe subito: si aspetta che torni e
        // si riparte dal primo tentativo (attese brevi, non da fondo scala)
        setReconnectState(tab, { phase: 'offline' });
        await waitForOnline();
        attempt = 0;
        continue;
      }
      attempt++;
      setReconnectState(tab, { phase: 'trying', attempt });
      try {
        const res = await window.api.reconnect(tab.id);
        if (!tabs.has(tab.id) || tab.closing) return;
        onSessionRestored(tab, res);
        return;
      } catch (e) {
        tab.rcError = e.message || String(e);
      }
      if (!tab.dead || !tabs.has(tab.id) || tab.closing) return;
      if (attempt >= RECONNECT_MAX_ATTEMPTS) {
        setReconnectState(tab, { phase: 'giveup' });
        return; // il ripristino riparte a mano o quando la linea torna su
      }
      const wait = RECONNECT_DELAYS[Math.min(attempt - 1, RECONNECT_DELAYS.length - 1)];
      setReconnectState(tab, { phase: 'waiting', wait });
      await reconnectWait(tab, wait);
    }
  } finally {
    tab.rcRunning = false;
  }
}

/** Attesa interrompibile: `reconnectNow` la fa terminare in anticipo. */
function reconnectWait(tab, ms) {
  return new Promise((resolve) => {
    tab.rcWake = () => {
      clearTimeout(timer);
      tab.rcWake = null;
      resolve();
    };
    const timer = setTimeout(() => tab.rcWake && tab.rcWake(), ms);
  });
}

/** Tentativo immediato: pulsante sul velo, oppure linea appena tornata su. */
function reconnectNow(tab) {
  if (!tab.dead || tab.closing) return;
  tab.rcAuto = true;
  if (tab.rcWake) return void tab.rcWake(); // il ciclo sta aspettando: lo si sveglia
  if (!tab.rcRunning) reconnectLoop(tab);   // aveva rinunciato (o non era partito)
}

/** Ferma il ripristino di una scheda (chiusura della scheda). */
function stopReconnect(tab) {
  tab.closing = true;
  if (tab.rcWake) tab.rcWake();
}

/** La sessione è tornata su: si riallinea quel poco che dipende dalla shell remota. */
function onSessionRestored(tab, res) {
  tab.dead = false;
  tab.rcError = null;
  const ov = tab.hostEl.querySelector('.net-lost');
  if (ov) ov.remove();
  tab.rcMsgEl = tab.rcErrEl = tab.rcRetryEl = null;

  if (res && res.cwd) {
    tab.cwd = res.cwd;
    if (tab.cwdEl) tab.cwdEl.textContent = res.cwd;
  }
  // shell nuova: nessuno screen agganciato, nessun comando docker in corso
  tab.termState = 'host';
  hideScreenBar(tab);
  // La shell appena aperta pulisce la schermata poco dopo l'apertura (vedi
  // `_initCwd` in ssh.js): scrivendo subito, la riga verrebbe cancellata.
  setTimeout(() => {
    if (tabs.get(tab.id) === tab && !tab.dead) {
      tab.term.write(`\r\n\x1b[32m[${i18n.t('connection_restored')}]\x1b[0m\r\n`);
    }
  }, RECONNECT_BANNER_DELAY);
  layout();
  // la shell appena aperta non conosce la geometria del terminale
  try { tab.fit.fit(); } catch (_) {}
  window.api.resize(tab.id, tab.term.cols, tab.term.rows);
  // i listing in cache sono di prima della caduta: possono essere obsoleti
  invalidateListing(tab.id);
  if (tab.hostEl.querySelector('.ll-overlay.ll-files')) showListing(tab, tab.cwd, { fresh: true });
  updateNetBanner();
  toast(i18n.t('net_reconnected', { name: tab.server.nickname || tab.server.name || tab.server.host }));
}

// ---------- Velo sopra il terminale della scheda caduta ----------

/**
 * Il velo è semitrasparente: quello che c'era nel terminale resta leggibile
 * dietro, così non si perde il contesto di quello che si stava facendo.
 */
function reconnectOverlay(tab) {
  const existing = tab.hostEl.querySelector('.net-lost');
  // riusato solo se i riferimenti ai suoi nodi sono ancora validi
  if (existing && tab.rcMsgEl && tab.rcMsgEl.isConnected) return existing;
  if (existing) existing.remove();

  const ov = el('div', 'net-lost');
  const box = el('div', 'net-lost-box');
  const icon = el('i', 'net-lost-icon fa-solid fa-plug-circle-xmark');
  const title = el('div', 'net-lost-title');
  title.textContent = i18n.t('net_session_lost');
  const msg = el('div', 'net-lost-msg');
  const err = el('div', 'net-lost-err');

  const actions = el('div', 'net-lost-actions');
  const retry = el('button', 'btn btn-primary btn-sm');
  retry.innerHTML = `<i class="fa-solid fa-arrows-rotate"></i> ${i18n.t('net_retry_now')}`;
  retry.addEventListener('click', () => reconnectNow(tab));
  const close = el('button', 'btn btn-sm');
  close.innerHTML = `<i class="fa-solid fa-xmark"></i> ${i18n.t('close_session')}`;
  close.addEventListener('click', () => closeTab(tab.id));
  actions.appendChild(retry);
  actions.appendChild(close);

  [icon, title, msg, err, actions].forEach((n) => box.appendChild(n));
  ov.appendChild(box);
  tab.hostEl.appendChild(ov);
  tab.rcMsgEl = msg;
  tab.rcErrEl = err;
  tab.rcRetryEl = retry;
  return ov;
}

/** Testo del velo per la fase corrente del ripristino. */
function setReconnectState(tab, st) {
  tab.rcPhase = st.phase;
  reconnectOverlay(tab);
  const busy = st.phase === 'trying';
  tab.rcRetryEl.disabled = busy;
  tab.rcRetryEl.classList.toggle('spinning', busy);

  const text = {
    offline: () => i18n.t('net_waiting_line'),
    trying: () => i18n.t('net_attempt', { n: st.attempt, max: RECONNECT_MAX_ATTEMPTS }),
    waiting: () => i18n.t('net_next_attempt', { s: Math.round(st.wait / 1000) }),
    giveup: () => i18n.t('net_giveup'),
    ended: () => i18n.t('net_session_ended'),
  }[st.phase];
  tab.rcMsgEl.textContent = text ? text() : '';

  // il motivo tecnico della caduta serve solo se c'è (e non nella fase iniziale)
  tab.rcErrEl.textContent = st.phase === 'ended' ? '' : (tab.rcError || '');
  tab.rcErrEl.classList.toggle('hidden', !tab.rcErrEl.textContent);
  updateNetBanner();
}

// ---------- Stato della linea locale ----------

/** Promise che si risolve quando la linea torna disponibile. */
function waitForOnline() {
  if (navigator.onLine) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      window.removeEventListener('online', done);
      clearInterval(poll);
      resolve();
    };
    // l'evento `online` non arriva sempre (cambio rete, VPN): si guarda anche a intervalli
    const poll = setInterval(() => { if (navigator.onLine) done(); }, 2000);
    window.addEventListener('online', done);
  });
}

/** Fascia in cima alla finestra: linea assente, oppure ripristino in corso. */
function updateNetBanner() {
  const banner = $('#net-banner');
  if (!banner) return;
  // conta solo le schede in ripristino: una sessione chiusa con `exit` è morta
  // ma non c'è nulla da riportare su, e nella fascia sarebbe fuorviante. Lo
  // stesso vale dopo l'ultimo tentativo: resta il velo con "Riprova adesso"
  const lost = [...tabs.values()].filter((t) => t.dead && t.rcAuto && t.rcPhase !== 'giveup').length;
  const state = !navigator.onLine ? 'offline' : (lost ? 'restoring' : null);

  const wasShown = !banner.classList.contains('hidden');
  banner.classList.toggle('hidden', !state);
  banner.classList.toggle('offline', state === 'offline');
  banner.classList.toggle('restoring', state === 'restoring');
  // la fascia toglie spazio alle viste: i terminali vanno riadattati
  document.body.classList.toggle('net-warn', !!state);
  if (wasShown !== !!state) setTimeout(fitAll, 0);
  if (!state) return;

  banner.querySelector('.net-banner-icon').className = state === 'offline'
    ? 'net-banner-icon fa-solid fa-plug-circle-xmark'
    : 'net-banner-icon fa-solid fa-arrows-rotate fa-spin';
  banner.querySelector('.net-banner-text').textContent = state === 'offline'
    ? i18n.t('net_offline', { count: lost })
    : i18n.t('net_restoring', { count: lost });
}

// ============================================================================
// AGGIORNAMENTI DELL'APP
// ============================================================================
// Il main controlla le release su GitHub (src/updater.js) e invia lo stato.
// Qui: riquadro di notifica in basso a destra + sezione nelle impostazioni.

let updState = null;
// versione per cui l'utente ha scelto "Più tardi": il riquadro non ricompare
// fino al prossimo avvio (o finché non si controlla a mano dalle impostazioni)
let updDismissed = null;
// l'utente ha avviato l'installazione: gli errori vanno mostrati nel riquadro
let updInstallTried = false;

function setupUpdates() {
  if (!window.api.updateState) return;
  const card = $('#update-card');
  card.querySelector('.update-close').addEventListener('click', () => {
    if (updState && updState.available) updDismissed = updState.available.version;
    renderUpdateUI();
  });
  card.querySelector('.update-notes').addEventListener('click', () => {
    if (updState && updState.available && updState.available.url) {
      window.api.openExternal(updState.available.url);
    }
  });
  card.querySelector('.update-install').addEventListener('click', startUpdateInstall);
  $('#btn-update-install').addEventListener('click', startUpdateInstall);
  $('#btn-update-check').addEventListener('click', async () => {
    updDismissed = null;
    updInstallTried = false;
    renderUpdate(await window.api.updateCheck());
  });
  window.api.onUpdateState(renderUpdate);
  window.api.updateState().then(renderUpdate);
}

function renderUpdate(s) {
  updState = s;
  renderUpdateUI();
}

async function startUpdateInstall() {
  if (!updState || !updState.available) return;
  // l'app si chiude e si riapre: le sessioni SSH aperte vengono chiuse
  if (tabs.size && !confirm(i18n.t('update_confirm_sessions', { count: tabs.size }))) return;
  updInstallTried = true;
  updDismissed = null;
  renderUpdate(await window.api.updateInstall());
}

function renderUpdateUI() {
  const s = updState;
  const card = $('#update-card');
  if (!card) return;
  const status = s ? s.status : 'idle';
  const avail = s && s.available;
  const busy = status === 'downloading' || status === 'installing';

  // --- impostazioni ---
  $('#update-version').textContent = s ? i18n.t('update_current_version', { version: s.current }) : '';
  const statusText = {
    disabled: i18n.t('update_disabled'),
    checking: i18n.t('update_checking'),
    none: i18n.t('update_none'),
    available: avail ? i18n.t('update_available_title', { version: avail.version }) : '',
    downloading: i18n.t('update_downloading', { percent: (s && s.progress) || 0 }),
    installing: i18n.t('update_installing'),
    error: i18n.t('update_error', { error: (s && s.error) || '' }),
  }[status] || '';
  const statusEl = $('#update-status');
  statusEl.textContent = statusText;
  statusEl.classList.toggle('hidden', !statusText);
  statusEl.classList.toggle('update-status-err', status === 'error');
  $('#btn-update-check').disabled = !s || status === 'disabled' || status === 'checking' || busy;
  $('#btn-update-install').classList.toggle('hidden', !(avail && (status === 'available' || status === 'error')));
  $('#btn-update-install').disabled = busy;

  // --- riquadro di notifica ---
  const showError = status === 'error' && updInstallTried;
  const visible = !!avail && (busy || showError || (status === 'available' && updDismissed !== avail.version));
  card.classList.toggle('hidden', !visible);
  if (!visible) return;
  card.classList.toggle('error', showError);
  card.querySelector('.update-title').textContent = i18n.t('update_available_title', { version: avail.version });
  card.querySelector('.update-sub').textContent = status === 'downloading'
    ? i18n.t('update_downloading', { percent: s.progress || 0 })
    : status === 'installing'
      ? i18n.t('update_installing')
      : showError
        ? i18n.t('update_error', { error: s.error || '' })
        : i18n.t('update_current_version', { version: s.current });
  const progress = card.querySelector('.update-progress');
  progress.classList.toggle('hidden', !busy);
  progress.classList.toggle('indeterminate', status === 'installing');
  card.querySelector('.update-bar').style.width = `${status === 'installing' ? 100 : (s.progress || 0)}%`;
  const installBtn = card.querySelector('.update-install');
  installBtn.disabled = busy;
  installBtn.textContent = i18n.t(showError ? 'update_btn_retry' : 'update_btn_install');
  card.querySelector('.update-notes').classList.toggle('hidden', !avail.url);
  card.querySelector('.update-close').classList.toggle('hidden', busy);
}

function setupNetworkWatch() {
  window.addEventListener('offline', () => {
    updateNetBanner();
    toast(i18n.t('net_offline_toast'), true);
  });
  window.addEventListener('online', () => {
    updateNetBanner();
    // la linea è di nuovo buona: si riprova subito, anche per le schede che
    // avevano già esaurito i tentativi
    tabs.forEach((tab) => { if (tab.dead && tab.rcAuto) reconnectNow(tab); });
  });
  updateNetBanner();
}

// ============================================================================
// UTILITY
// ============================================================================

function shQuote(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}
function joinPath(dir, name) {
  if (name === '..') return parentPath(dir);
  if (dir.endsWith('/')) return dir + name;
  return dir + '/' + name;
}
/** Nome finale di un percorso locale (accetta separatori unix e windows). */
function baseName(p) {
  const parts = String(p).split(/[\\/]+/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : String(p);
}
function parentPath(dir) {
  if (dir === '/' || !dir.includes('/')) return '/';
  const p = dir.replace(/\/+$/, '').split('/').slice(0, -1).join('/');
  return p === '' ? '/' : p;
}
function humanSize(bytes) {
  if (bytes == null) return '';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0, n = bytes;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return (i === 0 ? n : n.toFixed(1)) + ' ' + u[i];
}
function escapeHtml(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

let toastTimer;
function toast(msg, isErr) {
  let t = $('#toast');
  if (!t) {
    t = el('div'); t.id = 'toast'; document.body.appendChild(t);
  }
  t.textContent = msg;
  t.classList.toggle('err', !!isErr);
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 3000);
}

// ============================================================================
// APPLICAZIONE TESTI UI
// ============================================================================

function applyUITexts() {
  // Header configurazione
  const configTitle = document.querySelector('.config-header h1');
  const configSubtitle = document.querySelector('.config-header p');
  if (configTitle) {
    configTitle.innerHTML = i18n.t('config_header_title');
    // edizione lite: badge sovrapposto all'angolo in basso a destra del logo
    const logo = configTitle.querySelector('.app-logo');
    if (EDITION.isLite && logo) {
      const wrap = el('span', 'app-logo-wrap');
      logo.replaceWith(wrap);
      wrap.appendChild(logo);
      const badge = el('span', 'edition-badge');
      badge.textContent = 'Lite';
      wrap.appendChild(badge);
    }
  }
  if (configSubtitle) configSubtitle.textContent = i18n.t('config_header_subtitle');

  // Titolo pannello server
  const panelTitle = document.querySelector('.panel-title span');
  if (panelTitle) panelTitle.textContent = i18n.t('server_list_title');

  // Button group espandi/comprimi
  const toggleBtn = $('#btn-toggle-groups');
  if (toggleBtn) {
    const keys = allGroupKeys();
    const anyExpanded = keys.some((k) => !isGroupCollapsed(k));
    toggleBtn.title = anyExpanded ? i18n.t('btn_toggle_groups_collapse') : i18n.t('btn_toggle_groups_expand');
  }

  // Bottone split view nella barra delle schede
  const splitBtn = $('#btn-split');
  if (splitBtn) splitBtn.dataset.tip = i18n.t('split_view_button_title');
  const termSettingsBtn = $('#btn-term-settings');
  if (termSettingsBtn) {
    // settings_title contiene l'icona in HTML: per il tooltip serve solo il testo
    const tmp = document.createElement('div');
    tmp.innerHTML = i18n.t('settings_title');
    termSettingsBtn.dataset.tip = tmp.textContent.trim();
  }

  // Bottone settings
  const settingsBtn = $('#btn-settings');
  if (settingsBtn) {
    const tmp = document.createElement('div');
    tmp.innerHTML = i18n.t('settings_title');
    settingsBtn.title = tmp.textContent.trim();
  }

  // Bottone nuovo server
  const newBtn = $('#btn-new');
  if (newBtn) newBtn.textContent = i18n.t('btn_new_server');

  // Form empty
  const formEmpty = $('#form-empty');
  if (formEmpty) formEmpty.textContent = i18n.t('select_or_create_server');

  // Form labels e placeholder
  const form = $('#server-form');
  if (form) {
    const updateLabel = (selector, text) => {
      const el = form.querySelector(selector);
      if (el) el.textContent = text;
    };
    const updatePlaceholder = (selector, text) => {
      const el = form.querySelector(selector);
      if (el) el.placeholder = text;
    };
    const updateLabelFor = (selector, newText) => {
      const labels = form.querySelectorAll('label');
      labels.forEach(l => {
        if (l.textContent.includes(selector)) {
          l.textContent = newText;
        }
      });
    };

    // Update nickname
    updatePlaceholder('input[name="nickname"]', i18n.t('form_placeholder_nickname'));
    updatePlaceholder('input[name="host"]', i18n.t('form_placeholder_host'));
    updatePlaceholder('input[name="username"]', i18n.t('form_placeholder_username'));
    updatePlaceholder('input[name="password"]', i18n.t('form_placeholder_password'));
    updatePlaceholder('input[name="pemPath"]', i18n.t('form_placeholder_pempath'));
    updatePlaceholder('input[name="passphrase"]', i18n.t('form_placeholder_passphrase'));

    // Update auth mode labels: sostituisci solo il testo, preservando l'<input> radio.
    // (impostare textContent sul <label> cancellerebbe il radio name="authMode" e
    //  romperebbe sia connetti che il doppio clic, che leggono form.authMode)
    const setRadioLabel = (value, text) => {
      const input = form.querySelector(`input[name="authMode"][value="${value}"]`);
      if (!input) return;
      const label = input.parentElement;
      label.childNodes.forEach((n) => { if (n.nodeType === Node.TEXT_NODE) n.remove(); });
      label.appendChild(document.createTextNode(' ' + text));
    };
    setRadioLabel('password', i18n.t('form_auth_password'));
    setRadioLabel('pem', i18n.t('form_auth_pem'));

    // Update button labels
    form.querySelector('button[type="submit"]').innerHTML = `<i class="fa-solid fa-floppy-disk"></i> ${i18n.t('form_btn_save')}`;
    form.querySelector('#btn-connect').innerHTML = `<i class="fa-solid fa-plug"></i> ${i18n.t('form_btn_connect')}`;
    form.querySelector('#btn-delete').innerHTML = `<i class="fa-solid fa-trash"></i> ${i18n.t('form_btn_delete')}`;

    // Update password hint
    const hint = form.querySelector('small.hint');
    if (hint) hint.textContent = i18n.t('form_password_hint');

    // Ponte SSH
    const jumpLabel = form.querySelector('#jump-label');
    if (jumpLabel) jumpLabel.textContent = i18n.t('form_jump_label');
    const jumpHint = form.querySelector('#jump-hint');
    if (jumpHint) jumpHint.textContent = i18n.t('form_jump_hint');
    const jumpNone = form.jumpVia && form.jumpVia.querySelector('option[value=""]');
    if (jumpNone) jumpNone.textContent = i18n.t('form_jump_none');
  }

  // Settings view
  const settingsTitle = document.querySelector('.settings-header h1');
  const settingsSubtitle = document.querySelector('.settings-header p');
  if (settingsTitle) settingsTitle.innerHTML = i18n.t('settings_title');
  if (settingsSubtitle) settingsSubtitle.textContent = i18n.t('settings_subtitle');

  const themeLabel = document.querySelector('label[for="theme-select"]');
  if (themeLabel) themeLabel.textContent = i18n.t('settings_theme_label');

  const langLabel = document.querySelector('label[for="language-select"]');
  if (langLabel) langLabel.textContent = i18n.t('settings_language_label');

  // Update theme options
  const themeSelect = $('#theme-select');
  if (themeSelect) {
    const options = {
      mocha: i18n.t('settings_theme_mocha'),
      miami: i18n.t('settings_theme_miami'),
      dracula: i18n.t('settings_theme_dracula'),
      nord: i18n.t('settings_theme_nord'),
      'tokyo-night': i18n.t('settings_theme_tokyo'),
      gruvbox: i18n.t('settings_theme_gruvbox'),
      matrix: i18n.t('settings_theme_matrix'),
      'cyberpunk': i18n.t('settings_theme_cyberpunk'),
      'aurora': i18n.t('settings_theme_aurora'),
      'abyss': i18n.t('settings_theme_abyss'),
      'ember': i18n.t('settings_theme_ember'),
      'sakura': i18n.t('settings_theme_sakura'),
      'neon-noir': i18n.t('settings_theme_neon_noir'),
    };
    themeSelect.querySelectorAll('option').forEach(opt => {
      if (options[opt.value]) opt.textContent = options[opt.value];
    });
    syncThemePicker(); // le schede di anteprima riprendono le etichette tradotte
  }

  const dblLabel = $('#dblclick-label');
  if (dblLabel) dblLabel.textContent = i18n.t('settings_dblclick_label');
  const dblSelect = $('#dblclick-select');
  if (dblSelect) {
    const opts = { view: i18n.t('view_cat'), edit: i18n.t('edit_with_editor') };
    dblSelect.querySelectorAll('option').forEach((opt) => {
      if (opts[opt.value]) opt.textContent = opts[opt.value];
    });
  }

  const termBgLabel = $('#termbg-label');
  if (termBgLabel) termBgLabel.textContent = i18n.t('settings_termbg_label');
  const termBgSelect = $('#termbg-select');
  if (termBgSelect) {
    termBgSelect.querySelectorAll('option').forEach((opt) => {
      opt.textContent = i18n.t('settings_termbg_' + opt.value);
    });
    if ($('#termbg-picker')) syncTermBgPicker();
  }

  // Update language options
  const langSelect = $('#language-select');
  if (langSelect) {
    const options = {
      it: i18n.t('settings_language_italian'),
      en: i18n.t('settings_language_english'),
      es: i18n.t('settings_language_spanish'),
      fr: i18n.t('settings_language_french'),
      de: i18n.t('settings_language_german'),
      pt: i18n.t('settings_language_portuguese'),
    };
    langSelect.querySelectorAll('option').forEach(opt => {
      if (options[opt.value]) opt.textContent = options[opt.value];
    });
  }

  const configLabel = document.querySelector('#settings-card-config .settings-row label');
  if (configLabel) configLabel.textContent = i18n.t('settings_config_label');

  const importBtn = $('#btn-import');
  if (importBtn) importBtn.innerHTML = `<i class="fa-solid fa-upload"></i> ${i18n.t('settings_btn_import')}`;

  const importSshBtn = $('#btn-import-ssh');
  if (importSshBtn) importSshBtn.innerHTML = `<i class="fa-solid fa-terminal"></i> ${i18n.t('settings_btn_import_ssh')}`;

  const exportBtn = $('#btn-export');
  if (exportBtn) exportBtn.innerHTML = `<i class="fa-solid fa-download"></i> ${i18n.t('settings_btn_export')}`;

  // Card scorciatoie da tastiera
  const scLabel = document.querySelector('#settings-card-shortcuts .settings-row > label');
  if (scLabel) scLabel.textContent = i18n.t('settings_shortcuts_label');
  const scHint = $('#shortcuts-hint');
  if (scHint) scHint.textContent = i18n.t('settings_shortcuts_hint');
  const scReset = $('#btn-shortcuts-reset');
  if (scReset) scReset.innerHTML = `<i class="fa-solid fa-rotate-left"></i> ${i18n.t('shortcut_reset')}`;
  renderShortcutsSettings(); // etichette e nomi dei tasti nella nuova lingua

  // aggiornamenti: titolo e pulsanti fissi, il resto dipende dallo stato
  const updLabel = $('#updates-label');
  if (updLabel) updLabel.textContent = i18n.t('settings_updates_label');
  const updCheckBtn = $('#btn-update-check');
  if (updCheckBtn) updCheckBtn.innerHTML = `<i class="fa-solid fa-rotate"></i> ${i18n.t('update_btn_check')}`;
  const updInstallBtn = $('#btn-update-install');
  if (updInstallBtn) updInstallBtn.innerHTML = `<i class="fa-solid fa-circle-arrow-up"></i> ${i18n.t('update_btn_install')}`;
  const updCard = $('#update-card');
  if (updCard) {
    updCard.querySelector('.update-close').title = i18n.t('update_btn_later');
    updCard.querySelector('.update-notes').textContent = i18n.t('update_btn_notes');
  }
  renderUpdateUI();

  const backBtn = $('#btn-settings-back');
  if (backBtn) backBtn.innerHTML = `<i class="fa-solid fa-arrow-left"></i> ${i18n.t('settings_title')}`;

  const homeBackBtn = $('#btn-back');
  if (homeBackBtn) homeBackBtn.innerHTML = `<i class="fa-solid fa-arrow-left"></i> ${i18n.t('back_to_active_sessions')}`;

  // Search placeholder
  const searchInput = $('#server-search');
  if (searchInput) searchInput.placeholder = i18n.t('search_placeholder');

  // Pannello trasferimenti file
  const tfTitle = document.querySelector('#transfers-panel .tf-title');
  if (tfTitle) tfTitle.innerHTML = `<i class="fa-solid fa-right-left"></i> ${i18n.t('tf_title')}`;
  const tfClearBtn = $('#tf-clear');
  if (tfClearBtn) tfClearBtn.title = i18n.t('tf_clear_done');
  const tfCloseBtn = $('#tf-close');
  if (tfCloseBtn) tfCloseBtn.title = i18n.t('tf_close');
  const tfHomeBtn = $('#btn-transfers-home');
  if (tfHomeBtn) {
    tfHomeBtn.innerHTML =
      `<i class="fa-solid fa-right-left"></i> ${i18n.t('tf_title')} <span class="tf-badge">0</span>`;
  }
  renderTransfers(); // ricostruisce le righe con la nuova lingua e i badge
}

// ============================================================================
// SCORCIATOIE DA TASTIERA
// ============================================================================
//
// Ogni funzione della scheda (barra azioni del pane + gestione schede) può
// essere richiamata da tastiera. Una scorciatoia è una stringa canonica:
//
//   "Meta+K", "Ctrl+Shift+D", "Ctrl+Tab", "Alt+F5"   -> combinazione
//   "Double+Shift"                                    -> doppio tap sul modificatore
//
// Le combinazioni personalizzate sono salvate in localStorage solo come
// differenze rispetto ai valori predefiniti (stringa vuota = disattivata),
// così i default possono cambiare senza rompere le scelte dell'utente.

const IS_MAC = /mac/i.test(navigator.platform || navigator.userAgent);
// modificatore "di sistema": Cmd su macOS, Ctrl+Shift altrove (Ctrl+lettera
// da solo servirebbe alla shell remota, es. Ctrl+C)
const MOD = IS_MAC ? 'Meta' : 'Ctrl+Shift';

/** Azioni di gestione schede, in aggiunta a quelle della barra (TAB_ACTIONS). */
const TAB_EXTRA_ACTIONS = [
  { id: 'split',     icon: 'fa-solid fa-table-columns', labelKey: 'shortcut_split',     run: () => toggleSplit(activeTabId) },
  { id: 'transfers', icon: 'fa-solid fa-right-left',    labelKey: 'shortcut_transfers', run: () => toggleTransfers() },
  { id: 'nextTab',   icon: 'fa-solid fa-arrow-right',   labelKey: 'shortcut_next_tab',  run: () => cycleTab(1) },
  { id: 'prevTab',   icon: 'fa-solid fa-arrow-left',    labelKey: 'shortcut_prev_tab',  run: () => cycleTab(-1) },
  { id: 'closeTab',  icon: 'fa-solid fa-xmark',         labelKey: 'shortcut_close_tab', run: (tab) => closeTab(tab.id) },
  { id: 'zoomIn',    icon: 'fa-solid fa-magnifying-glass-plus',  labelKey: 'shortcut_zoom_in',    run: (tab) => zoomTerm(tab, 1) },
  { id: 'zoomOut',   icon: 'fa-solid fa-magnifying-glass-minus', labelKey: 'shortcut_zoom_out',   run: (tab) => zoomTerm(tab, -1) },
  { id: 'zoomReset', icon: 'fa-solid fa-arrows-rotate',          labelKey: 'shortcut_zoom_reset', run: (tab) => zoomTerm(tab, 0) },
  // come il tasto "indietro" del mouse: utile su macOS, dove Logi Options+ e
  // simili non inviano il pulsante laterale ma una combinazione di tasti
  { id: 'back',      icon: 'fa-solid fa-arrow-left-long',        labelKey: 'shortcut_back',       run: () => navigateBack() },
  // preme il tasto "aggiorna" del pannello aperto (docker, database, screen, cron…)
  { id: 'refresh',   icon: 'fa-solid fa-rotate',                 labelKey: 'shortcut_refresh',    run: (tab) => refreshOpenPanel(tab) },
];

/** Elenco completo delle azioni associabili a una scorciatoia. */
const SHORTCUT_ACTIONS = [...TAB_ACTIONS, ...TAB_EXTRA_ACTIONS];

const DEFAULT_SHORTCUTS = {
  files: 'Double+Shift', // richiesta esplicita: doppio tap su Shift apre il file explorer
  clear: `${MOD}+K`,
  find: `${MOD}+F`,
  docker: `${MOD}+D`,
  images: `${MOD}+I`,
  databases: `${MOD}+B`,
  screens: `${MOD}+E`,
  cron: `${MOD}+J`,
  monitor: `${MOD}+G`,
  claude: `${MOD}+O`,
  split: `${MOD}+L`,
  transfers: `${MOD}+U`,
  nextTab: 'Ctrl+Tab',
  prevTab: 'Ctrl+Shift+Tab',
  closeTab: `${MOD}+Backspace`,
  zoomIn: `${MOD}+=`,
  zoomOut: `${MOD}+-`,
  zoomReset: `${MOD}+0`,
  // ⌘[ è il "indietro" standard di macOS; altrove il tasto laterale del mouse arriva già
  back: IS_MAC ? 'Meta+[' : '',
  // ordine canonico dei modificatori: Ctrl, Alt, Shift, Meta (vedi bindingFromEvent)
  refresh: IS_MAC ? 'Shift+Meta+R' : 'Ctrl+Shift+R',
};

const SHORTCUTS_KEY = 'shortcuts';
const MODIFIER_KEYS = new Set(['Shift', 'Control', 'Alt', 'Meta']);
const MOD_NAMES = { Shift: 'Shift', Control: 'Ctrl', Alt: 'Alt', Meta: 'Meta' };
const DOUBLE_TAP_MS = 400; // finestra massima fra i due tap
const MAX_HOLD_MS = 600;   // oltre questa durata la pressione non è più un "tap"

let shortcutOverrides = {}; // id azione -> combinazione ('' = nessuna)
let activeBindings = new Map(); // combinazione -> azione

// ---------- lettura/scrittura delle preferenze ----------

function loadShortcuts() {
  try {
    const raw = JSON.parse(localStorage.getItem(SHORTCUTS_KEY) || '{}');
    shortcutOverrides = raw && typeof raw === 'object' ? raw : {};
  } catch (_) {
    shortcutOverrides = {};
  }
  refreshBindings();
}

/** Combinazione attiva per un'azione ('' se disattivata). */
function shortcutFor(id) {
  return Object.prototype.hasOwnProperty.call(shortcutOverrides, id)
    ? shortcutOverrides[id] || ''
    : DEFAULT_SHORTCUTS[id] || '';
}

/** Ricostruisce la mappa combinazione -> azione usata dal dispatcher. */
function refreshBindings() {
  activeBindings = new Map();
  SHORTCUT_ACTIONS.forEach((a) => {
    const b = shortcutFor(a.id);
    if (b) activeBindings.set(b, a);
  });
}

function persistShortcuts() {
  localStorage.setItem(SHORTCUTS_KEY, JSON.stringify(shortcutOverrides));
  refreshBindings();
}

/** Assegna una combinazione a un'azione; se era di un'altra azione, la libera. */
function setShortcut(id, binding) {
  let stolenFrom = null;
  if (binding) {
    const owner = SHORTCUT_ACTIONS.find((a) => a.id !== id && shortcutFor(a.id) === binding);
    if (owner) {
      shortcutOverrides[owner.id] = '';
      stolenFrom = owner;
    }
  }
  shortcutOverrides[id] = binding;
  persistShortcuts();
  return stolenFrom;
}

function resetShortcuts() {
  shortcutOverrides = {};
  persistShortcuts();
}

// ---------- combinazioni: lettura dall'evento e formattazione ----------

/** Nome canonico del tasto: usa il tasto fisico per lettere e cifre, così
 *  Shift/Alt non cambiano la combinazione (su macOS Alt+e -> "´"). */
function normalizeKeyName(key, code) {
  if (!key) return '';
  if (key === ' ' || code === 'Space') return 'Space';
  if (key.length === 1) {
    const m = /^(?:Key([A-Z])|Digit(\d))$/.exec(code || '');
    if (m) return m[1] || m[2];
    // tasti dello zoom: il tasto fisico non cambia con Shift (Shift+= -> "+")
    if (code === 'Equal') return '=';
    if (code === 'Minus') return '-';
    // parentesi quadre per tasto fisico: su layout non US (es. italiano)
    // ⌘[ produrrebbe un altro carattere
    if (code === 'BracketLeft') return '[';
    if (code === 'BracketRight') return ']';
    return key.toUpperCase();
  }
  return key; // Tab, Enter, Backspace, Escape, ArrowLeft, F5, …
}

/** Combinazione canonica da un keydown, oppure '' se non è valida. */
function bindingFromEvent(e) {
  if (MODIFIER_KEYS.has(e.key)) return '';
  const name = normalizeKeyName(e.key, e.code);
  if (!name) return '';
  const mods = [];
  if (e.ctrlKey) mods.push('Ctrl');
  if (e.altKey) mods.push('Alt');
  if (e.shiftKey) mods.push('Shift');
  if (e.metaKey) mods.push('Meta');
  // senza modificatori il tasto servirebbe alla shell: si accettano solo i tasti funzione
  if (!mods.length && !/^F\d{1,2}$/.test(name)) return '';
  return [...mods, name].join('+');
}

/** Simbolo leggibile di un singolo tasto (⌘, ⇧, ⌫ … su macOS). */
function keySymbol(k) {
  const common = { Space: '␣', Backspace: '⌫', Enter: '⏎', Tab: '⇥', Escape: 'Esc',
    ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→' };
  const mac = { Ctrl: '⌃', Alt: '⌥', Shift: '⇧', Meta: '⌘' };
  const other = { Ctrl: 'Ctrl', Alt: 'Alt', Shift: 'Shift', Meta: 'Win' };
  return (IS_MAC ? mac[k] : other[k]) || common[k] || k;
}

/** Testo mostrato all'utente per una combinazione. */
function formatBinding(binding) {
  if (!binding) return i18n.t('shortcut_none');
  const dbl = /^Double\+(.+)$/.exec(binding);
  if (dbl) return i18n.t('shortcut_double_tap', { key: keySymbol(dbl[1]) });
  return binding.split('+').map(keySymbol).join(IS_MAC ? ' ' : ' + ');
}

// ---------- doppio tap su un modificatore ----------
//
// Un tap è valido solo se il modificatore viene premuto e rilasciato da solo,
// senza altri tasti nel mezzo e senza restare premuto: così scrivere lettere
// maiuscole nel terminale non fa scattare il doppio Shift.

let tapKey = null;      // modificatore attualmente premuto
let tapDownAt = 0;      // istante della pressione
let tapDirty = false;   // durante la pressione è stato premuto altro
let lastTapKey = null;  // primo tap in attesa del secondo
let lastTapAt = 0;

function resetTapState() {
  tapKey = null;
  tapDirty = false;
  lastTapKey = null;
}

function trackTapKeyDown(e) {
  if (MODIFIER_KEYS.has(e.key)) {
    if (e.repeat) { tapDirty = true; return; } // tenuto premuto: non è un tap
    if (tapKey && tapKey !== e.key) tapDirty = true; // due modificatori insieme
    else { tapDownAt = performance.now(); tapDirty = false; }
    tapKey = e.key;
    return;
  }
  tapDirty = true; // un tasto normale annulla la sequenza in corso
  lastTapKey = null;
}

/** Restituisce "Double+X" se il keyup completa un doppio tap, altrimenti ''. */
function trackTapKeyUp(e) {
  if (!MODIFIER_KEYS.has(e.key)) return '';
  const now = performance.now();
  const clean = !tapDirty && tapKey === e.key && now - tapDownAt < MAX_HOLD_MS
    && !e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey;
  tapKey = null;
  tapDirty = false;
  if (!clean) { lastTapKey = null; return ''; }
  if (lastTapKey === e.key && now - lastTapAt < DOUBLE_TAP_MS) {
    lastTapKey = null;
    return 'Double+' + MOD_NAMES[e.key];
  }
  lastTapKey = e.key;
  lastTapAt = now;
  return '';
}

// ---------- dispatcher globale ----------

/** Le scorciatoie valgono solo sulla scheda attiva e non mentre si scrive in un campo. */
function shortcutsAllowed(e) {
  if (recording) return false;
  if (!$('#terminal-view').classList.contains('active')) return false;
  if (!activeTabId || !tabs.has(activeTabId)) return false;
  const t = e.target;
  if (t && t.closest) {
    const field = t.closest('input, textarea, select, [contenteditable="true"]');
    // il terminale usa una textarea nascosta: lì le scorciatoie devono funzionare
    if (field && !field.classList.contains('xterm-helper-textarea')) return false;
  }
  return true;
}

/**
 * "Indietro" vale anche fuori dal terminale (impostazioni) e dentro l'editor,
 * che usa una textarea: lì le altre scorciatoie sono bloccate.
 */
function backShortcutAllowed(e) {
  if (recording) return false;
  const t = e.target;
  if (t && t.closest) {
    const field = t.closest('input, textarea, select, [contenteditable="true"]');
    if (field && !field.classList.contains('xterm-helper-textarea') && !field.closest('.editor-overlay .CodeMirror, .editor-overlay .editor-body')) return false;
  }
  return true;
}

/** Stesse condizioni di shortcutsAllowed, senza il blocco sui campi di testo. */
function panelRefreshAllowed() {
  return !recording && $('#terminal-view').classList.contains('active')
    && !!activeTabId && tabs.has(activeTabId);
}

function runShortcut(binding) {
  const action = activeBindings.get(binding);
  const tab = tabs.get(activeTabId);
  if (!action || !tab) return false;
  action.run(tab);
  return true;
}

function setupShortcuts() {
  loadShortcuts();

  // fase di capture: la combinazione non deve arrivare né al terminale né al resto della UI
  window.addEventListener('keydown', (e) => {
    trackTapKeyDown(e);
    if (e.repeat || MODIFIER_KEYS.has(e.key)) return;
    let binding = bindingFromEvent(e);
    // "+" si digita con Shift+=: se la combinazione con Shift non è assegnata
    // si riprova senza, così Cmd+Shift+= vale come Cmd+= (solo per = e -)
    if (binding && !activeBindings.has(binding) && /^(Equal|Minus)$/.test(e.code || '')) {
      binding = binding.replace('Shift+', '');
    }
    if (binding && activeBindings.has(binding) && activeBindings.get(binding).id === 'back') {
      if (!backShortcutAllowed(e)) return;
      e.preventDefault();
      e.stopPropagation();
      navigateBack();
      return;
    }
    if (!binding || !activeBindings.has(binding)) return;
    // l'aggiornamento vale anche dal campo di ricerca del pannello stesso
    const isPanelRefresh = activeBindings.get(binding).id === 'refresh'
      && e.target && e.target.closest && e.target.closest('.ll-overlay');
    if (!shortcutsAllowed(e) && !(isPanelRefresh && panelRefreshAllowed())) return;
    e.preventDefault();
    e.stopPropagation();
    runShortcut(binding);
  }, true);

  // i doppi tap si riconoscono al rilascio del modificatore
  window.addEventListener('keyup', (e) => {
    const binding = trackTapKeyUp(e);
    if (!binding || !activeBindings.has(binding) || !shortcutsAllowed(e)) return;
    e.preventDefault();
    runShortcut(binding);
  }, true);

  // premere un modificatore, cambiare finestra e tornare non deve valere come tap
  window.addEventListener('blur', resetTapState);
}

// ---------- pannello impostazioni: elenco e registrazione ----------

let recording = null; // { action } dell'azione in attesa della nuova combinazione

function renderShortcutsSettings() {
  const list = $('#shortcuts-list');
  if (!list) return;
  list.innerHTML = '';
  SHORTCUT_ACTIONS.forEach((a) => {
    const binding = shortcutFor(a.id);
    const isRec = !!recording && recording.action.id === a.id;
    const row = el('div', 'sc-row');

    const name = el('span', 'sc-name');
    name.innerHTML = `${actionIconHtml(a)} ${escapeHtml(i18n.t(a.labelKey))}`;

    const btn = el('button', 'sc-key' + (binding ? '' : ' sc-empty') + (isRec ? ' recording' : ''));
    btn.textContent = isRec ? i18n.t('shortcut_press_keys') : formatBinding(binding);
    btn.title = i18n.t('shortcut_click_to_record');
    btn.addEventListener('click', () => startRecording(a));

    const clear = el('button', 'sc-clear');
    clear.innerHTML = '<i class="fa-solid fa-xmark"></i>';
    clear.title = i18n.t('shortcut_clear');
    clear.disabled = !binding;
    clear.addEventListener('click', () => {
      stopRecording();
      setShortcut(a.id, '');
      renderShortcutsSettings();
    });

    row.appendChild(name);
    row.appendChild(btn);
    row.appendChild(clear);
    list.appendChild(row);
  });
}

/** Mette una riga in attesa della combinazione da premere. */
function startRecording(action) {
  const first = !recording;
  recording = { action };
  resetTapState();
  renderShortcutsSettings(); // evidenzia la riga in registrazione
  if (!first) return;
  window.addEventListener('keydown', onRecordKeyDown, true);
  window.addEventListener('keyup', onRecordKeyUp, true);
  // agganciato dopo il clic corrente, altrimenti annullerebbe subito l'attesa
  setTimeout(() => document.addEventListener('mousedown', onRecordOutside, true));
}

function stopRecording() {
  if (!recording) return;
  window.removeEventListener('keydown', onRecordKeyDown, true);
  window.removeEventListener('keyup', onRecordKeyUp, true);
  document.removeEventListener('mousedown', onRecordOutside, true);
  recording = null;
  resetTapState();
  renderShortcutsSettings();
}

/** Un clic fuori dalle scorciatoie annulla l'attesa. */
function onRecordOutside(e) {
  const t = e.target;
  if (t && t.closest && t.closest('.sc-key')) return; // si sta scegliendo un'altra riga
  stopRecording();
}

function onRecordKeyDown(e) {
  e.preventDefault();
  e.stopPropagation();
  if (e.repeat) return;
  if (MODIFIER_KEYS.has(e.key)) return trackTapKeyDown(e); // può diventare un doppio tap
  if (e.key === 'Escape') return stopRecording();
  const binding = bindingFromEvent(e);
  if (!binding) return toast(i18n.t('shortcut_need_modifier'), true);
  commitRecording(binding);
}

function onRecordKeyUp(e) {
  const binding = trackTapKeyUp(e);
  if (!binding) return;
  e.preventDefault();
  e.stopPropagation();
  commitRecording(binding);
}

function commitRecording(binding) {
  const action = recording.action;
  const stolenFrom = setShortcut(action.id, binding);
  stopRecording();
  toast(i18n.t('shortcut_saved', {
    action: i18n.t(action.labelKey),
    keys: formatBinding(binding),
  }));
  if (stolenFrom) {
    toast(i18n.t('shortcut_conflict', { action: i18n.t(stolenFrom.labelKey) }), true);
  }
}

// ============================================================================
// BOOTSTRAP
// ============================================================================

window.addEventListener('DOMContentLoaded', async () => {
  // carica le traduzioni e applica la lingua salvata
  await i18n.load();
  i18n.setLanguage(i18n.getLanguage());
  applyUITexts();

  // edizione lite: titolo della finestra
  if (EDITION.isLite) document.title = 'Remote Guru Lite';
  // ponte SSH: sezione del form presente solo se l'edizione lo prevede
  if (!feature('ssh.jump')) $('#field-jump').classList.add('hidden');

  loadServers();

  // tema: applica quello salvato e collega la dropdown
  const themeSelect = $('#theme-select');
  applyTheme(getSavedTheme());
  themeSelect.value = getSavedTheme();
  themeSelect.addEventListener('change', (e) => applyTheme(e.target.value));
  syncThemePicker();

  // sfondo animato del terminale: toggle + scelta della scena
  const tbToggle = $('#termbg-toggle');
  const tbSelect = $('#termbg-select');
  tbToggle.checked = localStorage.getItem('termBgEnabled') === '1';
  tbSelect.value = localStorage.getItem('termBgScene') || 'starfield';
  tbSelect.disabled = !tbToggle.checked;
  applyTermBg(tbToggle.checked, tbSelect.value);
  syncTermBgPicker();
  tbToggle.addEventListener('change', () => {
    tbSelect.disabled = !tbToggle.checked;
    applyTermBg(tbToggle.checked, tbSelect.value);
    syncTermBgPicker();
  });
  tbSelect.addEventListener('change', () => applyTermBg(tbToggle.checked, tbSelect.value));

  // tasto "indietro" del mouse (pulsante 3): torna alla vista precedente.
  // In cattura, così funziona anche sopra terminale ed editor; si bloccano
  // anche mousedown/auxclick dei tasti laterali per evitare effetti di default.
  const isSideButton = (e) => e.button === 3 || e.button === 4;
  window.addEventListener('mousedown', (e) => { if (isSideButton(e)) e.preventDefault(); }, true);
  window.addEventListener('auxclick', (e) => { if (isSideButton(e)) e.preventDefault(); }, true);
  window.addEventListener('mouseup', (e) => {
    if (e.button !== 3) return;
    e.preventDefault();
    e.stopPropagation();
    navigateBack();
  }, true);
  // swipe "indietro" su macOS, inoltrato dal processo main
  if (window.api.onNavBack) window.api.onNavBack(() => navigateBack());

  // doppio clic su file: visualizza (cat) o modifica con l'editor integrato
  const dblSelect = $('#dblclick-select');
  if (!feature('files.edit')) dblSelect.closest('.settings-card').classList.add('hidden');
  dblSelect.value = getDblClickAction();
  dblSelect.addEventListener('change', (e) => {
    try { localStorage.setItem(DBLCLICK_KEY, e.target.value); } catch (_) {}
  });

  // lingua: applica quella salvata e collega la dropdown
  const langSelect = $('#language-select');
  langSelect.value = i18n.getLanguage();
  langSelect.addEventListener('change', (e) => {
    i18n.setLanguage(e.target.value);
    applyUITexts();
    renderServerList();
    renderShortcutsSettings();
  });

  setupEdgeSnap();
  setupTooltips();
  // rilevamento caduta linea + ripristino automatico delle sessioni
  setupNetworkWatch();
  // notifica di aggiornamento disponibile + sezione nelle impostazioni
  setupUpdates();

  // scorciatoie da tastiera: carica le associazioni salvate e disegna l'elenco
  setupShortcuts();
  renderShortcutsSettings();
  $('#btn-shortcuts-reset').addEventListener('click', () => {
    stopRecording();
    resetShortcuts();
    renderShortcutsSettings();
    toast(i18n.t('shortcut_reset_done'));
  });
  // "indietro" dalle impostazioni torna alla vista da cui sono state aperte
  let settingsReturnView = 'config';
  $('#btn-settings').addEventListener('click', () => { settingsReturnView = 'config'; showView('settings'); });
  $('#btn-term-settings').addEventListener('click', () => { settingsReturnView = 'terminal'; showView('settings'); });
  $('#btn-settings-back').addEventListener('click', () => {
    showView(settingsReturnView === 'terminal' && tabs.size ? 'terminal' : 'config');
  });
  $('#btn-toggle-groups').addEventListener('click', toggleAllGroups);

  $('#btn-new').addEventListener('click', newServer);
  $('#btn-export').addEventListener('click', exportServers);
  $('#btn-import').addEventListener('click', importServers);
  $('#btn-import-ssh').addEventListener('click', () => importSshConfig());

  // occhio mostra/nascondi sui campi password
  $('#server-form').querySelectorAll('.btn-eye').forEach((btn) => {
    btn.addEventListener('click', () => {
      const input = $(`#server-form input[name=${btn.dataset.target}]`);
      const show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      btn.querySelector('i').className = show ? 'fa-solid fa-eye-slash' : 'fa-solid fa-eye';
    });
  });
  $('#server-search').addEventListener('input', (e) => {
    serverQuery = e.target.value;
    renderServerList();
  });
  $('#server-form').addEventListener('submit', saveServer);
  $('#btn-delete').addEventListener('click', deleteServer);
  $('#btn-connect').addEventListener('click', connectFromForm);
  $('#btn-pem').addEventListener('click', async () => {
    const p = await window.api.pickPem();
    if (p) $('#server-form').pemPath.value = p;
  });
  $('#server-form').querySelectorAll('input[name=authMode]').forEach((r) =>
    r.addEventListener('change', applyAuthMode)
  );
  $('#btn-split').addEventListener('click', () => toggleSplit(activeTabId));
  $('#btn-home').addEventListener('click', () => showView('config'));
  $('#btn-back').addEventListener('click', () => {
    if (tabs.size > 0) { showView('terminal'); layout(); }
  });

  // coda trasferimenti: eventi, elenco iniziale (anche voci sospese da sessioni precedenti)
  await initTransfers();

  document.addEventListener('click', hideContextMenu);
  window.addEventListener('resize', fitAll);

  // un file trascinato dal sistema e lasciato fuori dal file browser non deve
  // far navigare la finestra sul file stesso (comportamento predefinito di Chromium)
  window.addEventListener('dragover', (e) => { if (isFileDrag(e)) e.preventDefault(); });
  window.addEventListener('drop', (e) => { if (isFileDrag(e)) e.preventDefault(); });

  // focus iniziale sulla barra di ricerca dei server
  $('#server-search').focus();
});
