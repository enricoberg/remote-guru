'use strict';

/**
 * Configurazione electron-builder della versione LITE
 * (npm run dist:mac-lite / npm run dist:win-lite).
 *
 * Parte dalla configurazione "build" del package.json e cambia solo:
 *   - "edition": "lite" nel package.json pacchettizzato, letto da src/main.js
 *     (cosa contiene la lite è deciso in src/edition.js);
 *   - nome e appId, così full e lite si possono installare insieme;
 *   - esclude l'assistente Claude e il suo SDK, che nella lite non servono.
 */
const base = require('./package.json').build;

module.exports = {
  ...base,
  appId: `${base.appId}-lite`,
  productName: `${base.productName} Lite`,
  extraMetadata: { edition: 'lite' },
  files: [
    ...base.files,
    '!src/claude.js',
    '!src/claude-tools.js',
    '!node_modules/@anthropic-ai{,/**/*}',
    '!node_modules/zod{,/**/*}',
  ],
  asarUnpack: [],
  // nome fisso dell'installer: remote-guru-lite.dmg / remote-guru-lite.exe
  mac: { ...base.mac, artifactName: 'remote-guru-lite.${ext}' },
  // x64 esplicito: buildando da un Mac Apple Silicon l'architettura predefinita
  // sarebbe arm64, e l'installer su un PC Intel/AMD non installerebbe nulla
  // (x64 gira anche sui Windows ARM, in emulazione)
  win: {
    ...base.win,
    target: [{ target: 'nsis', arch: ['x64'] }],
    artifactName: 'remote-guru-lite.${ext}',
  },
};
