'use strict';
// Launch a profile — or focus it if it's already running (never duplicate).
const { spawn, execFile } = require('child_process');
const os = require('os');
const path = require('path');
const fs = require('fs');
const platform = require('./platform');
const store = require('./instances');
const info = require('./detail');
const { log } = require('./log');
const { uddNeedle } = require('./procmatch');

// After a custom clone launch, if it isn't running a few seconds later it
// almost certainly crashed at startup — pull the newest crash report so the
// termination reason lands in the log/terminal automatically.
function readLatestCrash(inst, sinceMs) {
  try {
    const dir = path.join(os.homedir(), 'Library', 'Logs', 'DiagnosticReports');
    const files = fs.readdirSync(dir)
      .filter((f) => /\.(ips|crash)$/i.test(f) && f.toLowerCase().includes('claude'))
      .map((f) => ({ f, m: fs.statSync(path.join(dir, f)).mtimeMs }))
      .filter((x) => x.m >= sinceMs - 3000)
      .sort((a, b) => b.m - a.m);
    for (const { f } of files.slice(0, 4)) {
      const txt = fs.readFileSync(path.join(dir, f), 'utf8');
      if (!inst.bundlePath || txt.includes(inst.bundlePath) || txt.includes('Claude ' + inst.name)) {
        log('CRASH REPORT for', inst.name, '(' + f + '):\n' + txt.split('\n').slice(0, 45).join('\n'));
        return true;
      }
    }
    log('launch: no matching crash report yet for', inst.name);
  } catch (e) { log('launch: crash scan error:', String(e).slice(0, 200)); }
  return false;
}

// When a clone crashes, `open` hides the real reason. Run the inner Mach-O
// directly with a short timeout so its own stderr (dyld / Electron / code-sign
// message) is captured, and dump what the OS thinks of the signature.
function probeClone(inst) {
  const { execFileSync } = require('child_process');
  const bin = inst.bundlePath ? path.join(inst.bundlePath, 'Contents', 'MacOS', 'Claude') : null;
  if (!bin || !fs.existsSync(bin)) { log('probe: inner binary missing', bin); return; }
  // 1) entitlements actually on the clone
  try {
    const ent = execFileSync('codesign', ['-d', '--entitlements', ':-', bin], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    log('probe entitlements:\n' + String(ent).trim().slice(0, 800));
  } catch (e) { log('probe entitlements failed:', String((e && (e.stderr || e.message)) || e).slice(0, 300)); }
  // 2) Gatekeeper assessment
  try {
    execFileSync('spctl', ['-a', '-t', 'exec', '-vvv', inst.bundlePath], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    log('probe spctl: accepted');
  } catch (e) { log('probe spctl:', String((e && (e.stderr || e.message)) || e).trim().slice(0, 300)); }
  // (No longer runs a second copy of Claude on the same profile to "probe" it:
  // on slow machines the real window was still starting, and the probe — killed
  // after 6s — could take over its profile and close it.)
}

// Environment for a launched Claude: ours minus anything that belongs to
// Claude Profiles itself. Inherited AppImage variables (APPDIR, LD_LIBRARY_PATH
// pointing into our temporary mount) break a running Claude on Linux once we
// quit or update; Electron/Node variables can change how Claude starts.
const DROP_ENV = /^(APPDIR|APPIMAGE|ARGV0|OWD|ELECTRON_[A-Z_]*|NODE_OPTIONS|NODE_PATH|CHROME_DESKTOP|ORIGINAL_XDG_CURRENT_DESKTOP|GDK_PIXBUF_MODULE_FILE|GIO_MODULE_DIR|GSETTINGS_SCHEMA_DIR|CP_[A-Z_]*)$/;
function cleanEnv(env = process.env) {
  const out = {};
  const appdir = env.APPDIR || '';
  const fromUs = (v) => (appdir && String(v).includes(appdir)) || /\/\.mount_[^/]*/.test(String(v));
  for (const [k, v] of Object.entries(env)) {
    if (DROP_ENV.test(k)) continue;
    if (/^(LD_LIBRARY_PATH|LD_PRELOAD|PATH|XDG_DATA_DIRS|PYTHONPATH|PERLLIB|QT_PLUGIN_PATH)$/.test(k)) {
      const kept = String(v).split(':').filter((p) => p && !fromUs(p)).join(':');
      if (kept) out[k] = kept;
      continue;
    }
    out[k] = v;
  }
  return out;
}

function launch(inst) {
  if (!inst) throw new Error('Unknown profile');
  if (process.env.CP_TEST) {
    store.update(inst.id, { lastLaunchedAt: new Date().toISOString(), launches: (inst.launches || 0) + 1 });
    return { ok: true, test: true };
  }
  if (!inst.dataDir) throw new Error('Profile has no data directory — refusing to launch without isolation');
  // Already running for this data dir? Just bring it to the front.
  if (info.pidFor(inst)) return info.bringToFront(inst);

  const arg = `--user-data-dir=${inst.dataDir}`;
  let child;
  if (process.platform === 'darwin') {
    if (inst.mode === 'custom' && inst.bundlePath) {
      log('launch custom:', inst.name, 'bundle=', inst.bundlePath, 'exists=', fs.existsSync(inst.bundlePath));
      child = spawn('open', ['-n', inst.bundlePath, '--args', arg], { detached: true, stdio: ['ignore', 'ignore', 'pipe'], env: cleanEnv() });
      let oerr = '';
      try { if (child && child.stderr && typeof child.stderr.on === 'function') child.stderr.on('data', (d) => { oerr += d; }); } catch (_) {}
      try { if (child && typeof child.on === 'function') child.on('exit', (code) => { if (code || oerr.trim()) log('open exited code', code, oerr.trim().slice(0, 300)); }); } catch (_) {}
      const t0 = Date.now();
      const timer = setTimeout(() => {
        if (info.pidFor(inst)) log('custom clone running OK:', inst.name);
        else { log('custom clone NOT running ~12s after launch — likely crashed at startup:', inst.name); readLatestCrash(inst, t0); probeClone(inst); }
      }, 12000); // slow Macs (e.g. 2019 Intel) can take >3s to start Claude
      if (timer && typeof timer.unref === 'function') timer.unref();
    } else {
      // Quick Launch: start Claude through LaunchServices (`open -n`) so it runs
      // as its own app. macOS then treats Claude itself as the "responsible"
      // app for privacy prompts — it already has microphone / Desktop access —
      // instead of asking on behalf of Claude Profiles. (Spawning the inner
      // binary directly made us the responsible process: repeated "Claude
      // Profiles would like to access your Desktop / Microphone" prompts.)
      // -n forces a separate instance; the distinct --user-data-dir keeps it isolated.
      const app = platform.claudeAppPath();
      if (app) {
        log('launch quick (open -n):', inst.name, 'app=', app);
        child = spawn('open', ['-n', '-a', app, '--args', arg], { detached: true, stdio: 'ignore', env: cleanEnv() });
        const bin = path.join(app, 'Contents', 'MacOS', 'Claude');
        // Fallback: if LaunchServices refuses, run the inner binary directly (old behaviour).
        if (child && typeof child.on === 'function') child.on('exit', (code) => {
          if (code && fs.existsSync(bin)) {
            log('open -n failed (code ' + code + '), falling back to direct exec:', inst.name);
            spawn(bin, [arg], { detached: true, stdio: 'ignore', env: cleanEnv() }).unref();
          }
        });
      } else {
        log('launch quick (open fallback — Claude.app path not found):', inst.name);
        child = spawn('open', ['-n', '-a', 'Claude', '--args', arg], { detached: true, stdio: 'ignore', env: cleanEnv() });
      }
    }
  } else if (process.platform === 'win32') {
    const exe = platform.claudeAppPath();
    if (!exe) throw new Error('Claude.exe not found');
    child = spawn(exe, [arg], { detached: true, stdio: 'ignore', env: cleanEnv() });
  } else {
    child = spawn('claude', [arg], { detached: true, stdio: 'ignore', env: cleanEnv() });
  }
  child.unref();
  store.update(inst.id, { lastLaunchedAt: new Date().toISOString(), launches: (inst.launches || 0) + 1 });
  return { ok: true, launched: true };
}

function isRunning(inst) {
  return new Promise((resolve) => {
    if (!inst || !inst.dataDir || process.env.CP_TEST) return resolve(false); // empty needle would match every process
    const needle = uddNeedle(inst.dataDir);
    if (process.platform === 'win32') {
      execFile('powershell', ['-NoProfile', '-Command',
        `Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match '${needle}' } | Select-Object -First 1 ProcessId`],
        (err, stdout) => resolve(!err && /\d/.test(stdout || '')));
    } else {
      execFile('pgrep', ['-f', '--', needle], (err, stdout) => resolve(!err && (stdout || '').trim().length > 0));
    }
  });
}

module.exports = { launch, isRunning, cleanEnv };
