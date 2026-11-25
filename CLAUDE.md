# CLAUDE.md

Guidance for AI agents (and humans) working in this repository. **Read this first**
and follow it. It defines what the project is, how it's structured, and the rules
to work by so every session stays aligned.

## What this project is

**Claude Profiles** — an Electron + React desktop app that runs several separate
**Claude Desktop logins** side by side (like browser profiles, but for Claude),
on macOS, Windows, and Linux. It operates on the user's **already-installed**
Claude; it never bundles or redistributes Anthropic's app, and never touches the
user's conversations.

## Repository layout

- `engine/` — plain Node, all cross-platform logic, **no Electron/React imports**.
  - `instances.js` — the store: `~/.claude-profiles/profiles.json` CRUD + durable icon files.
  - `platform.js` — detect the installed Claude app + its data dir, per OS.
  - `launch.js` — launch a profile (or focus it if already running); post-launch crash probe.
  - `detail.js` — live pid / uptime / memory, bring-to-front, stop, reveal.
  - `custom.js` — Custom mode: macOS app clone (rename + icon + re-sign); Windows/Linux shortcuts.
  - `index.js` — the public engine API called over IPC.
  - `bridge.js` — session import: registers shared `~/.claude/projects` transcripts in a profile's sidebar.
  - `updater.js` — self-update from GitHub Releases (unsigned-friendly; no electron-updater).
  - `watch.js` — notices profiles that stop on their own, records why, reopens after Claude's update quit.
  - `log.js` — logger (writes to `~/.claude-profiles/logs/` and, in dev, `.cp-debug.log`).
- `electron/` — `main.js` (window, tray, IPC handlers), `preload.js` (exposes `window.api`).
- `src/` — React renderer: `App.jsx`, `styles.css`, `main.jsx`. **JSX, no TypeScript.**
- `tests/` — `node --test` unit tests (run under `CP_TEST` with a hermetic `HOME`).
- `tests-e2e/` — Playwright end-to-end test that boots the real Electron app.
- `build/` — app icon (`icon.png`). `docs/` — design + technical docs.
- `.github/workflows/` — `ci`, `security`, `codeql`, `release`.

## Core concepts

- **Two modes, chosen by the active tab** (no toggles):
  - **Quick Launch** — the real Claude app launched with its own `--user-data-dir`.
    Instant, auto-updates with Claude, shares the Dock icon.
  - **Custom** — a per-profile name + icon. macOS: a **cloned copy** of Claude.app;
    Windows/Linux: a shortcut / `.desktop` entry.
- **Isolation** is a separate `--user-data-dir` per profile (separate login/history).
- **Store**: `~/.claude-profiles/profiles.json`; picked images saved under `.../icons/`.
- **IPC**: `preload.js` exposes `window.api.*`; handlers are registered in
  `main.js` → `registerIpc()`. The renderer never imports Node/Electron directly.

## Hard rules — do / don't

- **Keep `engine/` free of Electron/React imports.** It must stay unit-testable on its own.
- **Never** redistribute Anthropic's Claude app; operate only on the installed copy.
- **Never** read, move, or modify a user's conversation transcripts.
- **macOS Custom clone — do NOT rename `CFBundleName`.** Electron derives the Helper
  app path from it (`<CFBundleName> Helper.app`), so renaming it makes the clone
  crash at launch with a fatal `Unable to find helper app`. Use **`CFBundleDisplayName`**
  for the Dock label instead. Re-sign clones with an entitlements file that keeps
  `com.apple.security.cs.allow-jit`, `allow-unsigned-executable-memory`, and
  `disable-library-validation`, or the clone traps in V8 at startup — **and** that
  carries over Claude's own `com.apple.security.device.*` keys (`audio-input` etc.),
  or hardened runtime blocks the mic and voice dictation silently fails. Bump
  `SIGN_VERSION` in `custom.js` whenever signing changes so old clones show "Update".
- **Distribution is unsigned** (`build.mac.identity: null`). Don't add signing that
  requires a paid Apple/Windows certificate unless the maintainer asks.
- The renderer runs in Electron — don't rely on browser storage for durable state;
  persist through the engine/store over IPC.

## Gotchas (learned the hard way — don't relearn them)

- **Main-process code does NOT hot-reload.** Changes to `electron/**` or `engine/**`
  only take effect after a full restart. In dev the app quits on window close and
  there is no tray, so `Ctrl+C` then `pnpm dev` reloads cleanly. (Only `src/**`
  hot-reloads via Vite.)
- **Keep `pnpm-lock.yaml` in sync with `package.json`.** CI installs with
  `--frozen-lockfile`; a stale lockfile fails every job. Run `pnpm install` after
  any dependency change and commit the updated lockfile.
- **Update `tests-e2e/app.spec.mjs` when you change add/edit UI or element classes.**
  It selects by `.add-modal`, placeholder text, `.card`, `.sheet2`, etc.
- **Imported session names** come from the transcript's LAST `{"type":"custom-title"}`
  line (what Claude's sidebar shows), not the first user message.
- **Quick Launch starts Claude via `open -n -a Claude.app`** (LaunchServices), so macOS
  treats Claude itself as the "responsible" app for mic/Desktop/Documents prompts. Spawning
  the inner binary directly made Claude Profiles the responsible process: repeated
  "Claude Profiles would like to access…" prompts. Direct exec is only a fallback;
  `build.mac.extendInfo` usage strings stay for that fallback.
- **Import reproduces the original session registration** (same `sessionId`, so
  `spawnedFrom` parent links nest). Never copy per-session keys (`SESSION_KEYS`) from a
  template, always reset permission grants (`GRANT_KEYS`), and skip transcripts listed in
  another session's `priorCliSessionIds` (earlier segments after rewind/compaction).
- **Self-update can't use electron-updater/Squirrel** (unsigned builds). `updater.js`
  installs from a detached helper after the app quits; the renderer never passes a path.
- **Icons:** the picker keeps up to 2048px and the cropper saves 1024px (it used to shrink
  to 128px first → blurry avatars and Dock icons). Custom profiles also get `dockIconPath`:
  a 1024px macOS-template icon (824px rounded square + margin + shadow) drawn in the
  renderer (`makeDockIcon`), used for the clone's `.icns` so it matches other Dock icons.
- **Import list cards need `flex: none`.** `.sesslist` is a fixed-height flex column; without
  it, many projects shrink every card to a sliver (v0.3.1 bug). Guarded by
  `tests-e2e/import-list.spec.mjs`.
- **Never stop a profile with `pkill -f <data dir>`** (or `Stop-Process -Force`). That also
  kills Claude's network-service helper, losing unflushed cookies — a just-refreshed login —
  so claude.ai rejects the stale one (403) and the profile is logged out on next launch.
  `detail.stop()` asks only the main process (no `--type=` flag) to quit, waits, and forces
  only what's left. Covered by `tests/stop.test.mjs`.
- **Linux `.deb` uses custom `build/linux/after-install.sh` / `after-remove.sh`.** Ubuntu
  23.10+ blocks unprivileged user namespaces via AppArmor, so Electron aborts at launch
  ("SUID sandbox helper ... not configured correctly"). The stock script's `unshare` probe
  runs as root and passes, so it wrongly leaves `chrome-sandbox` 0755. Ours installs an
  AppArmor `userns` profile (falls back to SUID). Keep the rest in sync with
  electron-builder's `templates/linux/after-install.tpl`. Linux icons live in
  `build/icons/` (16–512px); a lone 1024px icon shows as generic in menus/installers.
- **Linux AppImage on restricted userns (Ubuntu 23.10+)** aborts in Chromium's zygote before
  any JS runs, so `app.commandLine.appendSwitch('no-sandbox')` and JS relaunches can't fix it.
  `build/linux/appimage-no-sandbox.js` (an `artifactBuildCompleted` hook) repacks the AppImage
  with an AppRun that adds `--no-sandbox` only when the sysctl is `1` and
  `unshare --user --map-root-user` fails. The `.deb` is untouched. Test launches with
  `systemd-run --user`: a shell started from Claude Desktop inherits its AppArmor profile and hides the crash.
- **Claude quits itself to update ("stealth update")** when idle: every profile is a full
  Claude with its own updater. It writes `update-attempt` / `stealth-relaunch` into the
  profile's data dir, quits, and in a profile does not come back (and the install fails
  while another Claude runs from the same app). `engine/watch.js` detects this, records
  the reason (`lastExit` / `exitHistory`) and reopens it (max 3/hour). `disableAutoUpdates`
  exists but only as machine-wide policy, which would also stop the main Claude updating.
- **Never change a clone's bundle while it runs** (re-sign / rebuild): macOS kills it.
  `whileStopped()` in `index.js` stops gracefully, does the work, reopens.
- **Never start a second Claude on a profile's data dir** (the old post-launch "probe" did;
  on slow Macs it took over and closed the real window).
- **Launch Claude with `cleanEnv()`**: our AppImage/Electron variables must not leak into it.
- Cloned apps prompt once for macOS Keychain access ("Claude Safe Storage") — expected.
- Don't commit build output: `release/`, `dist/`, `node_modules/`, `.cp-debug.log`.

## Commands

```bash
pnpm dev          # Vite + Electron, hot reload (renderer only)
pnpm build        # bundle the renderer into dist/
pnpm test         # unit tests
pnpm lint         # eslint
pnpm e2e          # Playwright end-to-end
pnpm format       # prettier
pnpm dist:mac     # → release/  (.dmg)   also dist:win / dist:linux
```

## CI gates (must pass before merge to `main`)

`lint` · `test` · `build` (macOS/Windows/Linux) · `e2e` (xvfb) · CodeQL ·
gitleaks (secret scan) · dependency audit (`pnpm audit --prod`).

## Releasing

Push a version tag and `.github/workflows/release.yml` builds and publishes the
`.dmg` / `.exe` / `.AppImage` / `.deb` to GitHub Releases:

```bash
git tag v0.1.0 && git push origin v0.1.0
```

## Docs split

- `README.md` — **end users only**: what it is + simple install steps. No dev commands.
- `CONTRIBUTING.md` — developers: setup, scripts, building installers, releasing, guidelines.
- `docs/DESIGN.md`, `docs/TECHNICAL.md` — deeper design and per-OS implementation.

## Working style

- React functional components + hooks; JSX (no TS); keep dependencies minimal.
- Small, focused PRs; say what changed, how it was tested, and on which OS.
- When you fix a non-obvious bug, add a note here or a regression test so it
  doesn't come back.
