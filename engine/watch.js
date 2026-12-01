'use strict';
// Watches running profiles from the main process (even while our window is
// closed) and records WHY a profile stopped when we didn't stop it. Users
// reported Quick Launch windows "just closing" with no trace; the main cause
// found was Claude's own silent ("stealth") update: when idle, each Claude
// copy quits to install an update, and in a profile it doesn't come back.
//
// Plain Node — no Electron imports. Callers pass isRunning() and relaunch().
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const MAX_EVENTS = 50;
const AUTO_RELAUNCH_LIMIT = 3; // per profile per hour
const HOUR = 60 * 60 * 1000;

function readJson(f) { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (_) { return null; } }

// Claude writes these into the profile's data dir right before it quits to update.
function updateMarker(dataDir) {
  const attempt = readJson(path.join(dataDir, 'update-attempt'));
  const stealth = readJson(path.join(dataDir, 'stealth-relaunch'));
  const ts = Math.max((attempt && attempt.ts) || 0, (stealth && stealth.ts) || 0);
  if (!ts) return null;
  return { ts, fromVersion: attempt && attempt.fromVersion, toVersion: attempt && attempt.toVersion };
}

// Newest Claude crash report written since `sinceMs` (macOS).
function macCrashSince(sinceMs, dirs) {
  const roots = dirs || [path.join(os.homedir(), 'Library', 'Logs', 'DiagnosticReports')];
  for (const dir of roots) {
    try {
      const hit = fs.readdirSync(dir)
        .filter((f) => /\.(ips|crash)$/i.test(f) && /claude/i.test(f))
        .map((f) => ({ f, m: fs.statSync(path.join(dir, f)).mtimeMs }))
        .filter((x) => x.m >= sinceMs - 5000)
        .sort((a, b) => b.m - a.m)[0];
      if (hit) return hit.f;
    } catch (_) {}
  }
  return null;
}

// Out-of-memory kill in the kernel log since `sinceMs` (Linux; needs journal access).
function linuxOomSince(sinceMs, pid) {
  try {
    const out = execFileSync('journalctl', ['-k', '--no-pager', '-o', 'cat', '--since', '@' + Math.floor(sinceMs / 1000)],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 });
    const lines = out.split('\n').filter((l) => /out of memory|oom-kill|Killed process/i.test(l));
    const mine = pid ? lines.find((l) => l.includes(`process ${pid} `) || l.includes(`pid=${pid}`)) : null;
    const any = lines.find((l) => /claude/i.test(l));
    return (mine || any || null) && String(mine || any).slice(0, 200);
  } catch (_) { return null; }
}

// Why did a profile that was running at `lastSeenAt` stop by `now`?
function classifyExit({ dataDir, lastSeenAt, startedAt, now, platform = process.platform, pid, crashDirs, oom = linuxOomSince }) {
  const window = { from: (lastSeenAt || now) - 60 * 1000, to: now + 5000 };
  const m = dataDir ? updateMarker(dataDir) : null;
  if (m && m.ts >= window.from && m.ts <= window.to) {
    return { reason: 'claude-update', detail: m.toVersion ? `Claude quit to install ${String(m.toVersion).replace(/^Claude\s*/, '')}` : 'Claude quit to install an update', toVersion: m.toVersion || null };
  }
  if (platform === 'darwin') {
    const crash = macCrashSince(startedAt || lastSeenAt || now, crashDirs);
    if (crash) return { reason: 'crashed', detail: `Crash report: ${crash}` };
  }
  if (platform === 'linux') {
    const line = oom(startedAt || lastSeenAt || now, pid);
    if (line) return { reason: 'out-of-memory', detail: line };
  }
  return { reason: 'unknown', detail: 'Closed without a crash report or update marker (quit from its menu, logout/shutdown, or killed)' };
}

// opts: { list(): instances, isRunning(inst): Promise<bool>, pidFor(inst), relaunch(inst),
//         getSettings(), recordExit(id, exit), log(...) , now() }
function createWatcher(opts) {
  const state = {}; // id -> { running, since, lastSeenAt, pid }
  const expected = {}; // id -> until (ms): stops we initiated (Stop/Archive/Delete/Rebuild)
  const relaunches = {}; // id -> [timestamps]
  const now = opts.now || (() => Date.now());
  const log = opts.log || (() => {});

  function expectStop(id, ms = 60 * 1000) { expected[id] = now() + ms; }

  async function tick() {
    let items = [];
    try { items = (opts.list() || []).filter((i) => !i.archived && i.dataDir); } catch (_) { return []; }
    const events = [];
    for (const inst of items) {
      let running = false;
      try { running = await opts.isRunning(inst); } catch (_) {}
      const s = state[inst.id];
      const t = now();
      if (running) {
        if (!s || !s.running) state[inst.id] = { running: true, since: t, lastSeenAt: t, pid: safe(() => opts.pidFor(inst)) };
        else s.lastSeenAt = t;
        continue;
      }
      if (s && s.running) {
        state[inst.id] = { running: false };
        if (expected[inst.id] && expected[inst.id] > t) { delete expected[inst.id]; continue; }
        const exit = classifyExit({ dataDir: inst.dataDir, lastSeenAt: s.lastSeenAt, startedAt: s.since, now: t, pid: s.pid });
        exit.at = new Date(t).toISOString();
        exit.uptimeSec = Math.round((s.lastSeenAt - s.since) / 1000);
        exit.relaunched = false;
        if (exit.reason === 'claude-update' && autoRelaunchAllowed(inst.id, t)) {
          exit.relaunched = true;
          (relaunches[inst.id] = relaunches[inst.id] || []).push(t);
          // Give Claude's installer a moment to finish (or fail) before reopening.
          setTimeout(() => { Promise.resolve(safe(() => opts.relaunch(inst))).catch(() => {}); }, opts.relaunchDelayMs == null ? 20000 : opts.relaunchDelayMs);
        }
        log('profile stopped:', inst.name, JSON.stringify(exit));
        safe(() => opts.recordExit(inst.id, exit));
        events.push({ id: inst.id, ...exit });
      } else if (!s) state[inst.id] = { running: false };
    }
    return events;
  }

  function autoRelaunchAllowed(id, t) {
    let on = true;
    try { on = ((opts.getSettings && opts.getSettings()) || {}).autoRelaunchAfterUpdate !== false; } catch (_) {}
    if (!on) return false;
    const recent = (relaunches[id] || []).filter((x) => t - x < HOUR);
    relaunches[id] = recent;
    return recent.length < AUTO_RELAUNCH_LIMIT;
  }

  return { tick, expectStop, _state: state };
}

function safe(fn) { try { return fn(); } catch (_) { return undefined; } }

module.exports = { createWatcher, classifyExit, updateMarker, macCrashSince, MAX_EVENTS, AUTO_RELAUNCH_LIMIT };
