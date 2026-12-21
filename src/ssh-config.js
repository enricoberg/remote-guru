'use strict';

/**
 * IMPORTAZIONE DA UN FILE DI CONFIGURAZIONE OPENSSH (~/.ssh/config)
 *
 * Legge il file (con i suoi `Include`) e ricava, per ogni alias concreto
 * (`Host nome`, senza caratteri jolly), i valori che userebbe `ssh nome`:
 * come fa OpenSSH, si scorrono tutti i blocchi `Host` nell'ordine del file e
 * per ogni opzione vale il PRIMO valore trovato in un blocco che corrisponde
 * (quindi `Host *` in fondo fa da default, in cima vince su tutto).
 *
 * Non si usa `ssh -G`: non c'è sempre (Windows), elenca anche i valori
 * predefiniti (non si distinguerebbe un IdentityFile scritto da uno implicito)
 * ed eseguirebbe i `Match exec`. I blocchi `Match` sono quindi ignorati, con
 * un avviso.
 *
 * Il risultato non è ancora un servers.json: sono "candidati" con una chiave
 * temporanea (`key`); il ponte è `jumpKey`, la chiave di un altro candidato.
 * Il renderer li confronta con i server già salvati e assegna gli id veri.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const MAX_INCLUDE_DEPTH = 16; // come READCONF_MAX_DEPTH di OpenSSH
const MAX_JUMP_HOPS = 5;      // come il main (catena di ponti)

// --- lettura del file -------------------------------------------------------

/** Divide una riga in parole, rispettando le virgolette ("a b" è una parola). */
function splitArgs(s) {
  const out = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(s))) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

/** `Chiave valore`, `Chiave=valore`, `Chiave = valore`; null per righe vuote o commenti. */
function parseLine(raw) {
  const line = raw.trim();
  if (!line || line.startsWith('#')) return null;
  const m = line.match(/^(\S+?)(?:\s*=\s*|\s+)(.*)$/);
  if (!m) return { key: line.toLowerCase(), args: [] };
  return { key: m[1].toLowerCase(), args: splitArgs(m[2]) };
}

function expandHome(p, home) {
  if (p === '~') return home;
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(home, p.slice(2));
  return p;
}

/** Glob minimo (`*`, `?`) per gli Include: basta per i casi d'uso tipici (config.d/*). */
function globFiles(pattern) {
  if (!/[*?]/.test(pattern)) return fs.existsSync(pattern) ? [pattern] : [];
  const parts = path.resolve(pattern).split(path.sep);
  let bases = [parts[0] === '' ? path.sep : parts[0] + path.sep];
  for (let i = 1; i < parts.length; i++) {
    const seg = parts[i];
    if (!seg) continue;
    const next = [];
    for (const base of bases) {
      if (!/[*?]/.test(seg)) {
        const p = path.join(base, seg);
        if (fs.existsSync(p)) next.push(p);
        continue;
      }
      const re = wildcardToRegExp(seg, false);
      let names = [];
      try { names = fs.readdirSync(base); } catch (_) { /* cartella illeggibile */ }
      names.filter((n) => re.test(n)).sort().forEach((n) => next.push(path.join(base, n)));
    }
    bases = next;
  }
  return bases.filter((p) => { try { return fs.statSync(p).isFile(); } catch (_) { return false; } });
}

function wildcardToRegExp(pattern, ignoreCase = true) {
  const src = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${src}$`, ignoreCase ? 'i' : '');
}

/**
 * Legge il file e i suoi Include in un'unica sequenza di blocchi:
 * { patterns: [...] | null (= opzioni globali, prima di ogni Host), match: bool,
 *   options: [{ key, args }], file }.
 * Un Include dentro un blocco Host vale solo per quel blocco, come in OpenSSH:
 * i blocchi del file incluso ereditano allora i pattern dell'Host che lo contiene.
 */
function readBlocks(file, ctx, depth = 0, outer = null) {
  if (depth > MAX_INCLUDE_DEPTH) {
    ctx.warnings.push({ code: 'include_depth', file });
    return [];
  }
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (depth === 0) throw e;
    ctx.warnings.push({ code: 'include_unreadable', file });
    return [];
  }
  const blocks = [];
  let cur = outer
    ? { ...outer, options: [], file }
    : { patterns: null, match: false, options: [], file };
  blocks.push(cur);
  for (const raw of text.split(/\r?\n/)) {
    const ln = parseLine(raw);
    if (!ln) continue;
    if (ln.key === 'host') {
      cur = { patterns: ln.args, match: false, options: [], file, outerPatterns: outer && outer.patterns };
      blocks.push(cur);
    } else if (ln.key === 'match') {
      // `Match all` equivale a `Host *`; gli altri criteri non si valutano
      const all = ln.args.length === 1 && ln.args[0].toLowerCase() === 'all';
      cur = { patterns: all ? ['*'] : [], match: !all, options: [], file };
      if (!all) ctx.warnings.push({ code: 'match_ignored', file, detail: ln.args.join(' ') });
      blocks.push(cur);
    } else if (ln.key === 'include') {
      for (const arg of ln.args) {
        let p = expandHome(arg, ctx.home);
        // relativo: a ~/.ssh per il config utente (come fa ssh)
        if (!path.isAbsolute(p)) p = path.join(ctx.home, '.ssh', p);
        for (const f of globFiles(p)) {
          ctx.files.push(f);
          const inc = readBlocks(f, ctx, depth + 1, cur.patterns === null ? null : cur);
          blocks.push(...inc);
        }
      }
      // le opzioni dopo l'Include restano nel blocco corrente
      const cont = { ...cur, options: [] };
      blocks.push(cont);
      cur = cont;
    } else {
      cur.options.push(ln);
    }
  }
  return blocks;
}

// --- risoluzione di un alias -----------------------------------------------

/** `Host` corrisponde se almeno un pattern positivo combacia e nessun `!pattern` combacia. */
function patternsMatch(patterns, name) {
  let ok = false;
  for (const p of patterns) {
    if (p.startsWith('!')) {
      if (wildcardToRegExp(p.slice(1)).test(name)) return false;
    } else if (wildcardToRegExp(p).test(name)) {
      ok = true;
    }
  }
  return ok;
}

function blockApplies(block, name) {
  if (block.patterns === null) return true;      // opzioni globali
  if (block.match) return false;                  // Match non valutato
  if (block.outerPatterns && !patternsMatch(block.outerPatterns, name)) return false;
  return patternsMatch(block.patterns, name);
}

// opzioni che si possono ripetere (si accumulano invece di tenere la prima)
const MULTI = new Set(['identityfile']);

/** Opzioni effettive per `name` (chiavi in minuscolo; IdentityFile è una lista). */
function resolveOptions(blocks, name) {
  const opts = {};
  for (const b of blocks) {
    if (!blockApplies(b, name)) continue;
    for (const { key, args } of b.options) {
      if (!args.length) continue;
      if (MULTI.has(key)) {
        (opts[key] = opts[key] || []).push(args[0]);
      } else if (!(key in opts)) {
        opts[key] = key === 'proxyjump' || key === 'proxycommand' ? args.join(' ') : args[0];
      }
    }
  }
  return opts;
}

/** Espande i token %… usati di solito in IdentityFile (gli altri restano come sono). */
function expandTokens(s, vars) {
  return s.replace(/%([%dhurpnlL])/g, (m, t) => {
    if (t === '%') return '%';
    const v = vars[t];
    return v == null ? m : String(v);
  });
}

/** `[user@]host[:port]` oppure `ssh://[user@]host[:port]` (IPv6 fra parentesi quadre). */
function parseJumpSpec(spec) {
  let s = spec.trim().replace(/^ssh:\/\//i, '');
  let user = null;
  const at = s.lastIndexOf('@');
  if (at >= 0) { user = s.slice(0, at); s = s.slice(at + 1); }
  let port = null;
  const v6 = s.match(/^\[([^\]]+)\](?::(\d+))?$/);
  if (v6) {
    s = v6[1];
    if (v6[2]) port = Number(v6[2]);
  } else {
    const m = s.match(/^([^:]+):(\d+)$/);
    if (m) { s = m[1]; port = Number(m[2]); }
  }
  return { host: s, user, port };
}

/** ProxyCommand nella forma classica `ssh [opzioni] -W %h:%p ponte` → ponte equivalente. */
function proxyCommandToJump(cmd) {
  const words = splitArgs(cmd);
  if (!words.length || !/(^|[\\/])ssh(\.exe)?$/i.test(words[0])) return null;
  const w = words.indexOf('-W');
  if (w < 0 || !/^%h:%p$/.test(words[w + 1] || '')) return null;
  let user = null;
  let port = null;
  let host = null;
  for (let i = 1; i < words.length; i++) {
    if (i === w || i === w + 1) continue;
    const a = words[i];
    if (a === '-l') { user = words[++i]; continue; }
    if (a === '-p') { port = Number(words[++i]); continue; }
    // opzioni con argomento: si salta l'argomento
    if (/^-[bcDEeFIiJLmOoQRSw]$/.test(a)) { i++; continue; }
    if (a.startsWith('-')) continue;
    host = a;
  }
  if (!host) return null;
  const spec = parseJumpSpec(host);
  return { host: spec.host, user: spec.user || user, port: spec.port || port };
}

// --- costruzione dei candidati ---------------------------------------------

/**
 * Analizza `file` e restituisce:
 *   { file, files: [file letti], entries: [candidati], warnings: [...] }
 * Candidato: { key, alias, host, port, username, identityFile, identityMissing,
 *              jumpKey, synthetic, notes: [codici] }
 * `synthetic`: ponte che non è un Host del file (es. ProxyJump user@1.2.3.4),
 * creato solo perché qualcuno ci passa attraverso.
 */
function parseSshConfig(file, { home = os.homedir(), localUser = safeLocalUser() } = {}) {
  const ctx = { home, warnings: [], files: [file] };
  const blocks = readBlocks(file, ctx);

  // alias concreti, nell'ordine del file, senza duplicati
  const aliases = [];
  const seen = new Set();
  for (const b of blocks) {
    if (!b.patterns || b.match || b.outerPatterns) continue;
    for (const p of b.patterns) {
      if (p.startsWith('!') || /[*?]/.test(p)) continue;
      const k = p.toLowerCase();
      if (seen.has(k)) continue;
      seen.add(k);
      aliases.push(p);
    }
  }

  const entries = [];
  const byKey = new Map();
  let synthCount = 0;

  const vars = (o, alias) => ({
    d: home, u: localUser, n: alias, h: o.hostname, r: o.user, p: o.port, l: os.hostname(), L: os.hostname().split('.')[0],
  });

  /** Valori base (senza ponte) di un nome, come li risolverebbe ssh. */
  function baseOf(name, overrides = {}) {
    const o = resolveOptions(blocks, name);
    const hostname = o.hostname ? expandTokens(o.hostname, { h: name, '%': '%' }) : name;
    const res = {
      host: hostname,
      port: overrides.port || Number(o.port) || 22,
      username: overrides.user || o.user || localUser,
      options: o,
    };
    const ids = (o.identityfile || []).filter((f) => f.toLowerCase() !== 'none');
    if (ids.length) {
      // ssh prova tutte le chiavi; l'app ne usa una: la prima che esiste
      const v = vars({ hostname, user: res.username, port: res.port }, name);
      const paths = ids.map((f) => path.resolve(expandHome(expandTokens(f, v), home)));
      const found = paths.find((p) => fs.existsSync(p));
      res.identityFile = found || paths[0];
      res.identityMissing = !found;
    }
    return res;
  }

  /** Ponte (stringa ProxyJump o ProxyCommand) di un nome: lista di specifiche, dalla prima tappa. */
  function jumpSpecsOf(o, notes) {
    if (o.proxyjump && o.proxyjump.toLowerCase() !== 'none') {
      return o.proxyjump.split(',').map(parseJumpSpec).filter((s) => s.host);
    }
    if (o.proxycommand && o.proxycommand.toLowerCase() !== 'none') {
      const j = proxyCommandToJump(o.proxycommand);
      if (j) return [j];
      notes.push('proxycommand_unsupported');
    }
    return [];
  }

  /**
   * Chiave del candidato che rappresenta la tappa `spec`, raggiunta passando
   * da `viaKey` (null = diretta). Riusa un alias del file se coincide in tutto
   * (stesso utente, porta e ponte); altrimenti crea un ponte "sintetico".
   */
  function hopKey(spec, viaKey, depth) {
    const aliasKey = 'alias:' + spec.host.toLowerCase();
    const base = baseOf(spec.host, { user: spec.user, port: spec.port });
    const existing = byKey.get(aliasKey);
    if (existing) {
      const same = existing.port === base.port && existing.username === base.username;
      if (same && (existing.jumpKey || null) === (viaKey || null)) return aliasKey;
    }
    // ponte già creato con gli stessi parametri
    for (const e of entries) {
      if (e.synthetic && e.host.toLowerCase() === base.host.toLowerCase() && e.port === base.port
        && e.username === base.username && (e.jumpKey || null) === (viaKey || null)) return e.key;
    }
    // tappa diretta che è un alias del file: si costruisce come alias (con il suo ponte)
    if (!viaKey && !spec.user && !spec.port && aliases.some((a) => a.toLowerCase() === spec.host.toLowerCase())) {
      return buildAlias(aliases.find((a) => a.toLowerCase() === spec.host.toLowerCase()), depth + 1);
    }
    const key = `jump:${++synthCount}`;
    const entry = {
      key,
      alias: spec.host,
      host: base.host,
      port: base.port,
      username: base.username,
      identityFile: base.identityFile || '',
      identityMissing: !!base.identityMissing,
      jumpKey: viaKey || null,
      synthetic: true,
      notes: base.identityMissing ? ['identity_missing'] : [],
    };
    entries.push(entry);
    byKey.set(key, entry);
    return key;
  }

  const building = new Set();
  function buildAlias(alias, depth = 0) {
    const key = 'alias:' + alias.toLowerCase();
    if (byKey.has(key)) return key;
    if (building.has(key) || depth > MAX_JUMP_HOPS) {
      ctx.warnings.push({ code: 'jump_loop', detail: alias });
      return null;
    }
    building.add(key);
    const base = baseOf(alias);
    const notes = [];
    let jumpKey = null;
    const specs = jumpSpecsOf(base.options, notes);
    if (specs.length > MAX_JUMP_HOPS) {
      notes.push('jump_too_long');
    } else {
      // catena a,b: si raggiunge a direttamente, b passando da a, poi il server da b
      for (const spec of specs) {
        jumpKey = hopKey(spec, jumpKey, depth);
        if (!jumpKey) break;
      }
    }
    building.delete(key);
    const entry = {
      key,
      alias,
      host: base.host,
      port: base.port,
      username: base.username,
      identityFile: base.identityFile || '',
      identityMissing: !!base.identityMissing,
      jumpKey,
      synthetic: false,
      notes,
    };
    if (base.identityMissing) notes.push('identity_missing');
    entries.push(entry);
    byKey.set(key, entry);
    return key;
  }

  aliases.forEach((a) => buildAlias(a));

  // ordine: gli alias del file come compaiono, i ponti sintetici in fondo
  const order = new Map(aliases.map((a, i) => ['alias:' + a.toLowerCase(), i]));
  entries.sort((a, b) => (order.get(a.key) ?? 1e9) - (order.get(b.key) ?? 1e9));

  return { file, files: [...new Set(ctx.files)], entries, warnings: ctx.warnings };
}

function safeLocalUser() {
  try { return os.userInfo().username; } catch (_) { return process.env.USER || process.env.USERNAME || ''; }
}

module.exports = { parseSshConfig, parseJumpSpec, proxyCommandToJump, resolveOptions };
