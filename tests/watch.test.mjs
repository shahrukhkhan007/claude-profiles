import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

// Regression: Quick Launch profiles "just closed" with no trace. Main cause:
// Claude's silent (stealth) update quits each Claude copy when idle and, in a
// profile, it doesn't come back. The watcher records why and reopens it.
const require = createRequire(import.meta.url);
const { createWatcher, classifyExit } = require('../engine/watch.js');
const { cleanEnv } = require('../engine/launch.js');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cp-watch-'));
const NOW = Date.parse('2026-11-25T10:00:00Z');

test('classifyExit: Claude update marker at the time of the stop → claude-update', () => {
  const d = tmp();
  fs.writeFileSync(path.join(d, 'update-attempt'), JSON.stringify({ fromVersion: '5.1', toVersion: 'Claude 6.6395.1', ts: NOW - 4000 }));
  const r = classifyExit({ dataDir: d, lastSeenAt: NOW - 8000, startedAt: NOW - 3600e3, now: NOW, platform: 'darwin', crashDirs: [d] });
  assert.equal(r.reason, 'claude-update');
  assert.match(r.detail, /6\.6395\.1/);
});

test('classifyExit: an old update marker does not explain a new stop', () => {
  const d = tmp();
  fs.writeFileSync(path.join(d, 'stealth-relaunch'), JSON.stringify({ ts: NOW - 5 * 3600e3 }));
  const r = classifyExit({ dataDir: d, lastSeenAt: NOW - 8000, startedAt: NOW - 3600e3, now: NOW, platform: 'darwin', crashDirs: [d] });
  assert.equal(r.reason, 'unknown');
});

test('classifyExit: crash report (macOS) and OOM kill (Linux)', () => {
  const d = tmp(); const reports = tmp();
  fs.writeFileSync(path.join(reports, 'Claude-2026-11-25-100000.ips'), '{}');
  fs.utimesSync(path.join(reports, 'Claude-2026-11-25-100000.ips'), new Date(NOW - 1000), new Date(NOW - 1000));
  assert.equal(classifyExit({ dataDir: d, lastSeenAt: NOW - 8000, startedAt: NOW - 60000, now: NOW, platform: 'darwin', crashDirs: [reports] }).reason, 'crashed');
  const oom = () => 'Out of memory: Killed process 4242 (claude) total-vm:…';
  const r = classifyExit({ dataDir: d, lastSeenAt: NOW - 8000, startedAt: NOW - 60000, now: NOW, platform: 'linux', pid: 4242, oom });
  assert.equal(r.reason, 'out-of-memory');
});

function harness({ settings = {}, reason = 'claude-update' } = {}) {
  const d = tmp();
  const inst = { id: 'p1', name: 'Work', dataDir: d };
  let running = true; let t = NOW;
  const recorded = []; const relaunched = [];
  const w = createWatcher({
    list: () => [inst], isRunning: async () => running, pidFor: () => 99,
    relaunch: (i) => { relaunched.push(i.id); running = true; },
    getSettings: () => settings, recordExit: (id, x) => recorded.push(x), now: () => t, relaunchDelayMs: 0,
  });
  const stopNow = () => {
    running = false; t += 10000;
    if (reason === 'claude-update') fs.writeFileSync(path.join(d, 'update-attempt'), JSON.stringify({ toVersion: 'Claude 7', ts: t - 2000 }));
  };
  return { w, inst, recorded, relaunched, stopNow, advance: (ms) => { t += ms; } };
}
const flush = () => new Promise((r) => setTimeout(r, 20));

test('watcher records an unexpected stop and reopens after a Claude update quit', async () => {
  const h = harness();
  await h.w.tick(); // sees it running
  h.stopNow();
  const ev = await h.w.tick();
  await flush();
  assert.equal(ev.length, 1);
  assert.equal(h.recorded[0].reason, 'claude-update');
  assert.equal(h.recorded[0].relaunched, true);
  assert.deepEqual(h.relaunched, ['p1']);
});

test('stops we initiated (Stop / Archive / Rebuild) are not reported', async () => {
  const h = harness();
  await h.w.tick();
  h.w.expectStop('p1');
  h.stopNow();
  assert.equal((await h.w.tick()).length, 0);
  assert.equal(h.recorded.length, 0);
});

test('no auto-reopen when the setting is off, or for crashes/unknown stops', async () => {
  const off = harness({ settings: { autoRelaunchAfterUpdate: false } });
  await off.w.tick(); off.stopNow(); await off.w.tick(); await flush();
  assert.equal(off.relaunched.length, 0);
  assert.equal(off.recorded[0].relaunched, false);
  const unk = harness({ reason: 'unknown' });
  await unk.w.tick(); unk.stopNow(); await unk.w.tick(); await flush();
  assert.equal(unk.recorded[0].reason, 'unknown');
  assert.equal(unk.relaunched.length, 0);
});

test('auto-reopen is capped at 3 per hour (no restart loops)', async () => {
  const h = harness();
  for (let i = 0; i < 5; i++) { await h.w.tick(); h.stopNow(); await h.w.tick(); await flush(); h.advance(60000); }
  assert.equal(h.relaunched.length, 3);
});

test('cleanEnv drops our AppImage/Electron variables but keeps the user\'s', () => {
  const env = cleanEnv({
    HOME: '/home/u', LANG: 'en_US.UTF-8', DISPLAY: ':0',
    APPDIR: '/tmp/.mount_ClaudeP1', APPIMAGE: '/home/u/CP.AppImage', ELECTRON_RUN_AS_NODE: '1', CP_TEST: '1',
    LD_LIBRARY_PATH: '/tmp/.mount_ClaudeP1/usr/lib:/opt/lib', PATH: '/tmp/.mount_ClaudeP1/usr/bin:/usr/bin:/bin',
  });
  assert.equal(env.HOME, '/home/u');
  assert.equal(env.DISPLAY, ':0');
  for (const k of ['APPDIR', 'APPIMAGE', 'ELECTRON_RUN_AS_NODE', 'CP_TEST']) assert.equal(env[k], undefined, k);
  assert.equal(env.LD_LIBRARY_PATH, '/opt/lib');
  assert.equal(env.PATH, '/usr/bin:/bin');
});
