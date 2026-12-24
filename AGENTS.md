# Jarvis Media: guide for agents

A streaming-style dashboard for a home media PC that also runs Plex and qBittorrent. Used from a phone, a computer and a TV.

Read [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) first: it maps the modules, the route groups, and the rules that must be kept (delete guards, validation, error types, layers and focus in the UI). Someone running their own server may keep notes about it in an untracked `HANDOFF.md`; read it if it is there.

## Standing rules

These are the owner's decisions. They hold for every task unless the owner changes them in chat.

**Privacy and scope**
- This repository is public. No search plugins, site lists or links to content, and nothing about one install: real host or tailnet names, addresses, account names, hardware faults ([docs/SOURCES.md](docs/SOURCES.md)). That goes for commit messages and PR text too.
- No personal names in code, comments, commits, PR text or docs: not the owner, family, or the people whose work inspired a change. Credit an idea by what it does. Notes that compare this repo with others stay untracked.
- Nothing off site. No CDNs, no third-party services, no telemetry, no push services. Fonts, scripts and icons are served by Jarvis itself.
- Jarvis, Jellyfin and go links are reached over Tailscale only: no LAN exposure, no port forwarding, no Funnel or public link.
- qBittorrent's Web UI stays on 127.0.0.1 only, not even on the tailnet: with LocalHostAuth off, Tailscale Serve would bypass its password. Jarvis talks to it locally.
- The one exception is Plex, which stays open on the home LAN (port 32400) for the living-room TV and other Plex apps. Don't firewall it, bind it to localhost, or change Plex's own network or remote-access settings without the owner.
- Never print, commit or read back secrets (`.env`, `jarvis-config.json`, keys, tokens). Code reads them; you do not.

**Product**
- Keep the animations. Speed work must not remove or shorten them; performance mode drops blur, not motion.
- Keep the delete PIN. It is there to stop accidents.
- Code and copy should read as written by a careful engineer: small focused changes, plain names, comments that say why.

**Git and deploys**
- Work on a branch and open a PR; squash-merge. Agents may merge into `main` once CI is green.
- Never force-push. To update a branch, merge `main` into it instead of rebasing.
- Commits made by an agent end with a `Co-Authored-By:` line naming the model.
- `scripts\update.ps1` deploys the newest CI-green commit on `main`. After merging, wait for `main`'s CI to finish, then run it in the live copy, then check `/api/health` reports the new commit.
- Only one session works in a checkout at a time. A second session uses its own `git worktree`.

**Pitfalls seen before**
- Types: `npm run typecheck` (the config is `jsconfig.json`; `tsc -p .` checks nothing useful).
- The secret scan (gitleaks) flags realistic fake keys in tests. Build them instead, e.g. `'ab'.repeat(16)`. Known false positives go in `.gitleaksignore` by exact fingerprint.
- `.ps1` files are ASCII only. In PowerShell 5.1, arguments with spaces passed to `gh` are split; run `gh` from bash. `Invoke-RestMethod` turns an empty JSON list into one empty item.
- The CSP blocks inline scripts: `public/theme.js` stays an external file, loaded first and blocking, so the theme applies before first paint.
- Keep `manifest.webmanifest` and the app icons on fixed URLs; do not compress `/tv.apk`.
- From inside the Claude desktop app, `AppData` and HKCU are private copies (see Conventions). Ask the owner to run a command in their own PowerShell when you need the real answer.

## Stack

- **Backend**: Node 22+, Express 5, CommonJS. `server.js` is the entry point; everything else is in `src/`
- **Frontend**: Vue 3 with no build step (`public/index.html` is the template, `app.js` the logic, `nav.js` remote-control navigation)
- **TV app**: `android-tv/`, a Java WebView shell built by GitHub Actions
- **Checks**: `npm run check` = ESLint + `tsc` over JSDoc types + `node:test`

## Working here

- Develop in one clone and run the server from another (Setup installs it in `%USERPROFILE%\JarvisMedia`), updated with `scripts\update.ps1` after pushing `main`. `public/` is served straight from disk, so editing the live copy changes the site immediately.
- Run a dev server beside the live one with `$env:PORT=8091; node server.js` (it reads the dev clone's own `.env`).
- Before pushing: `npm run check`. CI runs the same on every push. It includes a performance budget (`test/perf-budget.json`); raise a limit only on purpose and say why in the PR.

## Conventions

- Throw `AppError(status, message)` for user-facing errors; never return upstream error text, URLs, keys or tokens
- Validate every route parameter before it reaches an upstream URL (`intParam`, `textParam`, `mediaType`)
- New upstream calls go through `createRequest` (timeouts, retries); do not call `fetch` directly
- Named constants instead of magic numbers; JSDoc types on exported functions
- Vue: `<template v-for>` wrapper with `v-if` on the inner element; clickable non-buttons need `tabindex="0"`; overlays need `data-layer` and close through `goBack()`
- New tabs go in both the header nav and the bottom `.tabbar`
- The Claude desktop app is a packaged app: from inside it, `AppData\Local\...` and HKCU registry writes go to a private copy that Windows itself never sees. Never install anything there or rely on a Run key written from an agent session. Use a real folder and a scheduled task, and check from outside with a one-off scheduled task
- PowerShell 5.1: ASCII only in `.ps1` files, `Get-CimInstance Win32_Process` for command lines
- Node is at `C:\Program Files\nodejs\node.exe` (not always on PATH)
- Secrets (`TMDB_API_KEY`, `DELETE_PIN`) live in `jarvis-config.json` or `.env` only. The Plex token is read from the registry and never stored
- Never test delete against real media: copy a small file into a new `Movies\<Name> (year)\` folder, let Plex scan it, delete that

## Common tasks

- **Add a category row**: add an entry to `HOME_ROWS` in `src/home.js` (the page loads every row through `/api/home`)
- **Add an API route**: add it to the matching file in `src/routes/`, with validation and a test in `test/app.test.js`. Anything not in `RULES` in `src/access.js` is owner-only: a route family members' pages call needs a line there too
- **Deploy**: push `main`, then run `scripts\update.ps1` in the live copy
- **Rebuild the TV app**: change anything under `android-tv/` and push `main`; then `scripts\get-tv-app.ps1` in the live copy
