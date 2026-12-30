# Remote Guru

An SSH browser for the desktop (Electron): browse remote servers with multiple
tabs, split view and advanced file operations.

## Screenshots

### Connections and settings

| Configuration page | Settings |
| --- | --- |
| ![Configuration page](docs/screenshots/01-configuration.png) | ![Settings](docs/screenshots/02-settings.png) |

Connections are grouped, searchable and stored in `servers.json`; the settings
page covers theme, language, import/export and the keyboard shortcuts.

### Terminal

| Real terminal (PTY) | Buffer search |
| --- | --- |
| ![Terminal](docs/screenshots/03-terminal.png) | ![Terminal search](docs/screenshots/04-terminal-search.png) |

Two sessions side by side, with a resizable divider:

![Split view](docs/screenshots/16-split-view.png)

### File browser

| Directory listing | Context menu |
| --- | --- |
| ![File browser](docs/screenshots/05-file-browser.png) | ![Context menu](docs/screenshots/06-context-menu.png) |

| Multiple selection | File properties |
| --- | --- |
| ![Multiple selection](docs/screenshots/07-multiple-selection.png) | ![Properties](docs/screenshots/09-properties.png) |

| Embedded editor | File transfers |
| --- | --- |
| ![Editor](docs/screenshots/10-editor.png) | ![File transfers](docs/screenshots/08-file-transfers.png) |

### Server panels

| Docker containers | Docker images |
| --- | --- |
| ![Docker containers](docs/screenshots/11-docker-containers.png) | ![Docker images](docs/screenshots/12-docker-images.png) |

| PostgreSQL databases | Screen sessions |
| --- | --- |
| ![Databases](docs/screenshots/13-databases.png) | ![Screen sessions](docs/screenshots/14-screen-sessions.png) |

System monitor (CPU, memory, network, disks and top processes):

![System monitor](docs/screenshots/15-system-monitor.png)

## Getting started

```bash
npm install
npm run start
```

## Build

```bash
npm run dist:mac
```

## Releases and updates

Publish a release from the GitHub web interface with a tag in the form `vX.Y.Z`
(for example `v1.2.0`). The **Build & Release** workflow
(`.github/workflows/release.yml`) then builds the installers for the full
edition (macOS Apple Silicon, Windows x64, Linux AppImage) and the Lite edition
(macOS, Windows). It attaches them to the release, together with the
`latest*.yml` / `lite*.yml` files the app reads. The app version comes from
the tag, so there is no need to edit `package.json`. The build takes about ten
minutes. Until it finishes, the apps simply don't see the new version yet.

The installed app checks for a newer release shortly after it starts and then
every 4 hours. You can also check by hand in Settings → Updates. When a newer
release is found, a notice offers **Update now**. That button downloads the
update, replaces the current version and restarts the app. Each edition only
updates to itself: the Lite edition uses the `lite` channel. Pre-releases are
ignored.

How the update is installed depends on the platform (`src/updater.js`):

- **Windows / Linux:** `electron-updater` installs the update (silent NSIS
  install, or AppImage replacement).
- **macOS:** the app is not signed with an Apple certificate, and the standard
  updater (Squirrel.Mac) requires that signature. So the app downloads the
  release `.zip` and verifies its sha512. After the app quits, a script swaps
  the `.app` bundle and reopens it. The app must be in a folder the user can
  write to, such as `/Applications`. It cannot update itself when it runs from
  the `.dmg`.

## Features

- **Configuration page** on startup: add / edit / delete connections, or pick one
  to connect. Connections are stored in `servers.json`.
- **Two authentication modes** per server: password or PEM file (in PEM mode the
  password field is used as the key's optional passphrase).
- **SSH bridge (jump host)**: in the server form, *SSH bridge* picks another saved
  server to connect through (like `ssh -J`), using that server's own credentials.
  Bridges can be chained (a bridge can have a bridge of its own, up to 5 hops);
  the bridge needs TCP forwarding enabled (`AllowTcpForwarding`). Terminal, file
  browser, transfers and panels work exactly as on a direct connection, and if
  the bridge drops the session drops too and can be reopened as usual. Available
  in the Lite edition as well. Each server in `servers.json` now has a stable `id`
  (added automatically to files from earlier versions) and, when it uses a bridge,
  a `jumpVia` field holding the bridge's `id`.
- **Import from SSH config**: *Settings → Import from SSH config* reads
  `~/.ssh/config` (or another file, via *Other file…*), `Include`s and `Host *`
  defaults included, and lists its hosts to pick from. Selected hosts are
  **added** to the existing list (hosts already saved, same host, port and user,
  are not duplicated), with `HostName`, `User`, `Port` and the first existing
  `IdentityFile` as the PEM key. `ProxyJump` (chains too) and the classic
  `ProxyCommand ssh -W %h:%p` become SSH bridges, adding the bridges needed;
  other `ProxyCommand`s and `Match` blocks are flagged and skipped. Passwords and
  passphrases are not in the SSH config: enter them afterwards.
- **Browser-style tabs**: several connections open at the same time.
- **Split view**: drag a tab into the terminal area to place two sessions
  side by side; the central divider is resizable.
- **Real terminal** (xterm.js + PTY shell) → works with vim, htop, sudo and so on.
- **Terminal buffer search** (`Cmd`/`Ctrl+Shift`+`F`): a bar in the top right with
  a result counter, highlighting of every match, `Enter` / `Shift+Enter` to step
  through them, and toggles for case sensitivity and regular expressions. `Esc`
  closes it.
- **Per-session font zoom** (`Cmd`/`Ctrl+Shift` with `+`, `-` and `0` to return to
  the base size): each tab keeps its own size, and the remote terminal is notified
  of the new geometry.
- **File list button `☰`** next to the server name: shows the contents of the
  current directory (like `ll`). **Directories are clickable** (they `cd`
  automatically).
- **Right-click menu on files and directories** (in the list): new file, new
  directory, rename, copy, cut, paste, delete, compress (`.tar.gz` / `.zip`),
  extract (for archives), download locally, compute size (for directories) and
  **Properties** (type, owner, permissions, dates, link target).
- **Markdown live preview** in the embedded editor: `.md` files open already
  formatted (headings, lists, checkboxes, tables, code blocks, links) and stay
  editable; the Markdown syntax shows up only around the cursor. `Cmd`/`Ctrl`+click
  opens a link, clicking a table cell edits it, a button on fenced code blocks
  copies their content to the clipboard, and the `</>` button
  (`Cmd`/`Ctrl`+`E`) switches to the plain source and back; the choice is
  remembered. Images are shown as a placeholder with their alt text.
- **Multiple selection** in the list: click to select, `cmd`/`ctrl`+click to add or
  remove an entry, `shift`+click for a range. With an active selection a bar
  appears with bulk actions (download, copy, cut, compress, delete); the same
  actions are available in the context menu, and dragging carries every selected
  entry along.
- **Cut / paste** to move (`mv`): cut entries stay visible, greyed out, until they
  are pasted. Pasting into the same directory gives the copy a `_copy` suffix;
  pasting elsewhere keeps the original name.
- **Upload by dragging from Finder / File Explorer**: dropping files or folders on
  the list panel queues them as uploads into the directory you dropped them on.
- **Drag & drop between file browsers**: dragging a file or directory from one
  tab's list to another's produces an exact copy in the destination directory
  (the one on the row you drop onto, or the one currently shown if you drop on the
  panel background). Between two tabs on the same server the copy happens
  server-side (`cp`); between different machines the data goes through the local
  disk — download into a temporary directory, then upload — and both phases are
  visible in the transfers panel, each one pausable and resumable.
- **Running queries** (the ⚡ button on each database row, which is the only way to
  open it): a `pg_stat_activity` listing filtered to that one database, with a
  status light — green for a query that just started, yellow for a query running
  for more than 5 seconds or an open, idle transaction (`idle in transaction`),
  red for a query waiting on a lock or running for more than a minute. Each row
  shows duration, database, user, wait event, the pid blocking it (clickable: it
  highlights the blocker's row) and the query text, with *Cancel*
  (`pg_cancel_backend`) and *Terminate* (`pg_terminate_backend`). It refreshes
  itself every 4 seconds. Requires PostgreSQL 10 or later.
- **Right-click menu on the terminal**: *Paste password* (inserts the server's
  password taken from `servers.json`).
- **Claude assistant** (the Claude icon in the tab bar, `Cmd`/`Ctrl+Shift`+`O`):
  a chat with Claude about the tab's server. See [Claude assistant](#claude-assistant).

## Claude assistant

The Claude button opens a chat panel tied to the tab's server. Claude can
investigate the machine on its own — list directories, read files and logs,
search by name or content, run diagnostic commands — but it is **strictly
read-only**: it cannot change anything on the server, and it has no access to the
local computer.

- **Sign-in**: the first time, *Sign in with the browser* opens the Claude login
  page; it works with a Claude subscription (Pro, Max, Team or Enterprise). The
  credentials are kept by the Claude Code runtime bundled with the app, in the
  app's own data folder on this computer (separate from any personal Claude Code
  installation), and are never sent to the remote server. If the browser cannot
  return to the app, the page shows a code to paste into the panel.
- **Model and effort**: chosen from the menus under the message box (Opus, Sonnet,
  Haiku, Fable; effort from *low* to *max*). The last choice is remembered.
- **History**: chats are saved locally per server (`user@host:port`), in
  `claude-chats.json` inside the app's data folder, and can be reopened and
  continued from the history button.
- **What Claude can run**: only the commands in an allow list (`ls`, `cat`,
  `tail`, `grep`, `find`, `df`, `du`, `ps`, `ss`, `ip`, `free`, `uptime`,
  `systemctl status`/`list-*`/`show`/`cat`, `journalctl`, `docker ps`/`logs`/
  `inspect`/`stats`/..., `docker compose ps`/`logs`/`config`, `crontab -l`,
  package queries, version checks and so on — see `src/claude-tools.js`).
  Arguments are passed one by one and never go through a shell, so pipes,
  redirections, `;` and `$()` are impossible; subcommands and flags that write
  (`find -delete`, `systemctl restart`, `docker rm`, `tail -f`, ...) are rejected.
- **Sensitive files are blocked by default**: SSH keys, `.env` files, `*.pem` /
  `*.key`, `/etc/shadow`, cloud and database credentials, `wp-config.php`,
  shell histories and similar. When Claude needs one, the chat asks for
  permission (*Allow once*, *Allow for this chat*, *Deny*); the same applies to
  `sudo` and to commands whose output can contain secrets (`docker inspect`,
  `docker compose config`). Recursive searches always skip secret files.

## `servers.json` format

```json
[
  {
    "nickname": "TEST machine [203.0.113.10]",
    "name": "user@203.0.113.10",
    "host": "203.0.113.10",
    "port": 22,
    "username": "user",
    "usePem": true,
    "pemPath": "/path/to/key.pem",
    "password": ""
  }
]
```

See `servers.example.json` for more examples. **Note:** passwords are stored in
plain text, so `servers.json` is excluded from version control (`.gitignore`).

## Architecture

- `src/main.js` — Electron main process: window, IPC, reading/writing
  `servers.json`, dialogs.
- `src/ssh.js` — SSH session handling (`ssh2`): PTY shell plus an SFTP/exec channel
  for the file features.
- `src/preload.js` — secure bridge (contextIsolation) between renderer and main.
- `src/claude.js` — Claude assistant (Agent SDK): sign-in through the bundled
  Claude Code, chat runs and the local chat history.
- `src/claude-tools.js` — the assistant's read-only tools, command allow list and
  sensitive-path rules.
- `src/transfers.js` — file transfer queue (downloads, uploads and server →
  server copies), with progress, pause/resume and state persisted to disk.
- `src/md-live.js` — Markdown live preview for the embedded editor: a small parser
  plus CodeMirror markers (the text of the file is never altered).
- `src/updater.js` — app updates from GitHub Releases (check, download,
  install; see *Releases and updates*).
- `src/index.html` / `src/styles.css` / `src/renderer.js` — the interface (config,
  tabs, terminal).

The application menu is Electron's default one without the page zoom entries:
their accelerators (`Cmd`/`Ctrl` with `+`, `-`, `0`) are used for the terminal's
font zoom, and a menu accelerator would take precedence over the renderer.

The current working directory is tracked reliably through an invisible marker
(`OSC 1337;CWD=...`) emitted by the shell after every prompt and stripped from the
stream before it is displayed.
