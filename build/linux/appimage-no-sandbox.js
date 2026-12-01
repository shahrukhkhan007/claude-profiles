'use strict';
// electron-builder `artifactBuildCompleted` hook: patch the AppImage's AppRun so it
// passes --no-sandbox on hosts that restrict unprivileged user namespaces (Ubuntu 23.10+).
// An AppImage can't ship a root-owned SUID chrome-sandbox or install an AppArmor profile,
// so Chromium aborts there before any app JS runs. The .deb is not touched.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const USERNS_SYSCTL = '/proc/sys/kernel/apparmor_restrict_unprivileged_userns';
const MARKER = '# claude-profiles: no-sandbox on restricted userns';
const ANCHOR = 'NUMBER_OF_ARGS="$#"';
const COMPRESSORS = { 1: 'gzip', 2: 'lzma', 3: 'lzo', 4: 'xz', 5: 'lz4', 6: 'zstd' };

// Only when the sysctl is on AND a user namespace really can't be set up, so a user
// who adds an AppArmor `userns` profile for the AppImage keeps the Chromium sandbox.
function noSandboxSnippet(sysctl = USERNS_SYSCTL) {
  return `${MARKER}
if [ "$(cat ${sysctl} 2>/dev/null)" = "1" ] \\
  && [[ " \${args[*]} " != *" --no-sandbox "* ]] \\
  && ! unshare --user --map-root-user true >/dev/null 2>&1; then
  args=("--no-sandbox" "\${args[@]}")
  NUMBER_OF_ARGS=\${#args[@]}
fi`;
}

function patchAppRun(text, sysctl) {
  if (text.includes(MARKER)) return text;
  const i = text.indexOf(ANCHOR);
  if (i < 0) throw new Error('AppRun layout changed: anchor not found, cannot add --no-sandbox handling');
  const end = i + ANCHOR.length;
  return `${text.slice(0, end)}\n\n${noSandboxSnippet(sysctl)}${text.slice(end)}`;
}

// Type-2 AppImage = ELF runtime + squashfs; the payload starts right after the section headers.
function squashfsOffset(buf) {
  if (buf.readUInt32BE(0) !== 0x7f454c46) throw new Error('not an ELF file');
  const is64 = buf[4] === 2;
  const le = buf[5] === 1;
  const u16 = (o) => (le ? buf.readUInt16LE(o) : buf.readUInt16BE(o));
  const u32 = (o) => (le ? buf.readUInt32LE(o) : buf.readUInt32BE(o));
  const u64 = (o) => Number(le ? buf.readBigUInt64LE(o) : buf.readBigUInt64BE(o));
  const off = is64 ? u64(0x28) + u16(0x3a) * u16(0x3c) : u32(0x20) + u16(0x2e) * u16(0x30);
  if (buf.toString('latin1', off, off + 4) !== 'hsqs') throw new Error('squashfs payload not found');
  return off;
}

function squashfsOptions(buf, off) {
  const comp = COMPRESSORS[buf.readUInt16LE(off + 20)];
  if (!comp) throw new Error('unknown squashfs compression');
  return ['-comp', comp, '-b', String(buf.readUInt32LE(off + 12)), '-root-owned', '-noappend', '-no-xattrs', '-no-fragments', '-no-progress'];
}

function findMksquashfs() {
  try { execFileSync('mksquashfs', ['-version'], { stdio: 'ignore' }); return 'mksquashfs'; } catch {}
  const cache = process.env.ELECTRON_BUILDER_CACHE || path.join(os.homedir(), '.cache', 'electron-builder');
  const dir = path.join(cache, 'appimage');
  for (const v of fs.existsSync(dir) ? fs.readdirSync(dir).sort().reverse() : []) {
    const bin = path.join(dir, v, 'linux-x64', 'mksquashfs');
    if (fs.existsSync(bin)) return bin;
  }
  throw new Error('mksquashfs not found (install squashfs-tools)');
}

function patchAppImage(file) {
  if (process.platform !== 'linux') {
    throw new Error('Build the Linux AppImage on Linux (the release workflow does): adding the --no-sandbox handling needs unsquashfs/mksquashfs.');
  }
  const buf = fs.readFileSync(file);
  const off = squashfsOffset(buf);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-appimage-'));
  try {
    const root = path.join(work, 'squashfs-root');
    try {
      execFileSync('unsquashfs', ['-q', '-n', '-o', String(off), '-d', root, file], { stdio: 'ignore' });
    } catch {
      execFileSync(file, ['--appimage-extract'], { cwd: work, stdio: 'ignore' });
    }
    const appRun = path.join(root, 'AppRun');
    fs.writeFileSync(appRun, patchAppRun(fs.readFileSync(appRun, 'utf8')), { mode: 0o755 });
    const sqfs = path.join(work, 'payload.squashfs');
    execFileSync(findMksquashfs(), [root, sqfs, ...squashfsOptions(buf, off)], { stdio: 'ignore' });
    fs.writeFileSync(file, Buffer.concat([buf.subarray(0, off), fs.readFileSync(sqfs)]), { mode: 0o755 });
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

async function artifactBuildCompleted(event) {
  if (!event || !/\.AppImage$/i.test(event.file || '')) return;
  patchAppImage(event.file);
  console.log(`  • patched AppRun for restricted user namespaces  file=${path.basename(event.file)}`);
}

module.exports = artifactBuildCompleted;
Object.assign(module.exports, { USERNS_SYSCTL, MARKER, noSandboxSnippet, patchAppRun, squashfsOffset, squashfsOptions });
