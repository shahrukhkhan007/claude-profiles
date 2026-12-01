import { test, after } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const hook = require('../build/linux/appimage-no-sandbox.js');

const APPRUN = `#!/bin/bash
set -e
THIS="$0"
args=("$@")
NUMBER_OF_ARGS="$#"
echo "$NUMBER_OF_ARGS|\${args[*]}"
`;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-apprun-test-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const hasBash = (() => { try { execFileSync('bash', ['-c', 'true']); return true; } catch { return false; } })();

// Runs the patched AppRun with a fake sysctl file and a fake `unshare` on PATH.
function run({ sysctl, unshareOk, args = [] }) {
  const sysctlFile = path.join(tmp, `sysctl-${Math.random()}`);
  if (sysctl !== undefined) fs.writeFileSync(sysctlFile, `${sysctl}\n`);
  const bin = fs.mkdtempSync(path.join(tmp, 'bin-'));
  fs.writeFileSync(path.join(bin, 'unshare'), `#!/bin/sh\nexit ${unshareOk ? 0 : 1}\n`, { mode: 0o755 });
  const script = path.join(tmp, `AppRun-${Math.random()}`);
  fs.writeFileSync(script, hook.patchAppRun(APPRUN, sysctlFile), { mode: 0o755 });
  return execFileSync('bash', [script, ...args], { env: { PATH: `${bin}:/usr/bin:/bin` }, encoding: 'utf8' }).trim();
}

test('patchAppRun inserts the snippet once, after the args are captured', () => {
  const once = hook.patchAppRun(APPRUN);
  assert.ok(once.includes(hook.MARKER));
  assert.ok(once.indexOf(hook.MARKER) > once.indexOf('NUMBER_OF_ARGS="$#"'));
  assert.ok(once.includes(hook.USERNS_SYSCTL));
  assert.equal(hook.patchAppRun(once), once);
  assert.throws(() => hook.patchAppRun('#!/bin/bash\nexec foo\n'), /anchor not found/);
});

test('restricted userns and no working namespace → --no-sandbox is prepended', { skip: !hasBash }, () => {
  assert.equal(run({ sysctl: 1, unshareOk: false }), '1|--no-sandbox');
  assert.equal(run({ sysctl: 1, unshareOk: false, args: ['--foo', 'bar'] }), '3|--no-sandbox --foo bar');
});

test('sandbox stays on when unrestricted, allowed by an AppArmor profile, or already disabled', { skip: !hasBash }, () => {
  assert.equal(run({ sysctl: 0, unshareOk: false }), '0|');
  assert.equal(run({ sysctl: undefined, unshareOk: false, args: ['x'] }), '1|x');
  assert.equal(run({ sysctl: 1, unshareOk: true }), '0|');
  assert.equal(run({ sysctl: 1, unshareOk: false, args: ['--no-sandbox'] }), '1|--no-sandbox');
});

function fakeAppImage({ comp = 1, blockSize = 131072 } = {}) {
  const shoff = 0x100;
  const shentsize = 64;
  const shnum = 3;
  const off = shoff + shentsize * shnum;
  const buf = Buffer.alloc(off + 96);
  buf.writeUInt32BE(0x7f454c46, 0);
  buf[4] = 2; buf[5] = 1;
  buf.writeBigUInt64LE(BigInt(shoff), 0x28);
  buf.writeUInt16LE(shentsize, 0x3a);
  buf.writeUInt16LE(shnum, 0x3c);
  buf.write('hsqs', off, 'latin1');
  buf.writeUInt32LE(blockSize, off + 12);
  buf.writeUInt16LE(comp, off + 20);
  return { buf, off };
}

test('squashfsOffset finds the payload after the ELF section headers', () => {
  const { buf, off } = fakeAppImage();
  assert.equal(hook.squashfsOffset(buf), off);
  assert.throws(() => hook.squashfsOffset(Buffer.from('not an elf at all.......................................................')), /ELF/);
  const bad = Buffer.from(buf); bad.write('xxxx', off, 'latin1');
  assert.throws(() => hook.squashfsOffset(bad), /squashfs/);
});

test('squashfsOptions keeps the original compression and block size', () => {
  const { buf, off } = fakeAppImage({ comp: 4, blockSize: 1 << 20 });
  const opts = hook.squashfsOptions(buf, off);
  assert.deepEqual(opts.slice(0, 4), ['-comp', 'xz', '-b', String(1 << 20)]);
});

test('hook ignores non-AppImage artifacts', async () => {
  await hook({ file: '/nowhere/claude-profiles_0.3.2_amd64.deb' });
  await hook({});
});
