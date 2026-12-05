// Importing a Modrinth modpack (.mrpack).
//
// The counterpart to mrpack-export. Omnex writes zips but had no way to read
// one, so the reader here is hand-rolled too — which means the round trip is
// the test that matters: a pack written by zipBuffer has to come back out of
// zipEntries/zipReadEntry byte for byte.
//
// A .mrpack is a file from the internet, so the other half of this suite is
// about not trusting it: paths that try to climb out of the server folder, and
// download hosts that are not Modrinth's.
const fs = require('fs');
const path = require('path');
const os = require('os');
const zlib = require('zlib');
const { execFileSync } = require('child_process');
const { source, grab, makeCheck, report } = require('./helpers/source');
const { check, state } = makeCheck();

const SRC = source('main.js');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mrimport-'));

const mod = {};
new Function('exports', 'zlib', 'Buffer', 'fs', 'path',
  SRC.slice(SRC.indexOf('const CRC_TABLE = ('), SRC.indexOf('\n// Modrinth names the loader dependency')) + '\n' +
  grab(SRC, 'function zipEntries(') + '\n' +
  grab(SRC, 'function zipReadEntry(') + '\n' +
  grab(SRC, 'function safeServerPath(') + '\n' +
  'exports.zipBuffer = zipBuffer; exports.zipEntries = zipEntries;' +
  'exports.zipReadEntry = zipReadEntry; exports.safeServerPath = safeServerPath;'
)(mod, zlib, Buffer, fs, path);
const { zipBuffer, zipEntries, zipReadEntry, safeServerPath } = mod;

// ── the round trip: Omnex's writer out, Omnex's reader back in ──────────────
const INDEX = JSON.stringify({
  formatVersion: 1, game: 'minecraft', name: 'Round Trip', versionId: '1',
  files: [{ path: 'mods/a.jar', downloads: ['https://cdn.modrinth.com/x'], hashes: { sha1: 'aa' } }],
  dependencies: { minecraft: '1.21.1', 'fabric-loader': '0.19.5' },
}, null, 2);
// Binary, incompressible and empty payloads all have to survive.
const BIN = Buffer.from([0, 1, 2, 255, 254, 0, 0, 13, 10, 26]);
const BIG = Buffer.from(Array.from({ length: 70000 }, (_, i) => i % 251));
const RANDOM = require('crypto').randomBytes(40000);   // does not compress
const EMPTY = Buffer.alloc(0);

const zip = zipBuffer([
  { name: 'modrinth.index.json', data: Buffer.from(INDEX, 'utf8') },
  { name: 'overrides/mods/local.jar', data: BIN },
  { name: 'overrides/config/deep/nested/thing.toml', data: BIG },
  { name: 'overrides/noise.bin', data: RANDOM },
  { name: 'overrides/empty.txt', data: EMPTY },
]);

const entries = zipEntries(zip);
check('every entry is found', entries.length, 5);
check('names survive', entries.map(e => e.name).sort(), [
  'modrinth.index.json', 'overrides/config/deep/nested/thing.toml',
  'overrides/empty.txt', 'overrides/mods/local.jar', 'overrides/noise.bin',
]);
const byName = Object.fromEntries(entries.map(e => [e.name, e]));
check('the index round-trips exactly',
  zipReadEntry(zip, byName['modrinth.index.json']).toString('utf8'), INDEX);
check('binary round-trips exactly',
  zipReadEntry(zip, byName['overrides/mods/local.jar']).equals(BIN), true);
check('a large entry round-trips exactly',
  zipReadEntry(zip, byName['overrides/config/deep/nested/thing.toml']).equals(BIG), true);
check('incompressible data round-trips exactly',
  zipReadEntry(zip, byName['overrides/noise.bin']).equals(RANDOM), true);
check('an empty entry round-trips', zipReadEntry(zip, byName['overrides/empty.txt']).length, 0);
check('declared sizes match reality',
  entries.every(e => zipReadEntry(zip, e).length === e.size), true);

// ── it reads an archive Omnex did not write ─────────────────────────────────
// Written by PowerShell, so the reader is not just agreeing with its own writer.
const srcDir = path.join(tmp, 'src');
fs.mkdirSync(path.join(srcDir, 'overrides', 'mods'), { recursive: true });
fs.writeFileSync(path.join(srcDir, 'modrinth.index.json'), INDEX);
fs.writeFileSync(path.join(srcDir, 'overrides', 'mods', 'foreign.jar'), BIN);
const foreignZip = path.join(tmp, 'foreign.zip');
let madeForeign = false;
try {
  execFileSync('powershell', ['-NoProfile', '-Command',
    `Compress-Archive -Path '${srcDir}\\*' -DestinationPath '${foreignZip}' -Force`], { stdio: 'pipe' });
  madeForeign = true;
} catch (e) { /* reported below */ }
check('PowerShell produced an archive', madeForeign, true);
if (madeForeign) {
  const fbuf = fs.readFileSync(foreignZip);
  const fe = zipEntries(fbuf);
  const fidx = fe.find(e => e.name.endsWith('modrinth.index.json'));
  check('a foreign archive is readable', !!fidx, true);
  check('its index parses', JSON.parse(zipReadEntry(fbuf, fidx).toString('utf8')).name, 'Round Trip');
  const fjar = fe.find(e => e.name.endsWith('foreign.jar'));
  check('its binary entry round-trips', zipReadEntry(fbuf, fjar).equals(BIN), true);
}

// ── malformed input fails loudly, not silently ──────────────────────────────
const threw = fn => { try { fn(); return false; } catch (e) { return true; } };
check('a non-zip is rejected', threw(() => zipEntries(Buffer.from('this is not a zip at all'))), true);
check('an empty buffer is rejected', threw(() => zipEntries(Buffer.alloc(0))), true);
check('a truncated archive is rejected', threw(() => zipEntries(zip.subarray(0, 200))), true);
// A zip whose central directory claims an entry that is not there.
const corrupt = Buffer.from(zip);
corrupt.writeUInt32LE(0xDEADBEEF, corrupt.length - 22 + 16);   // bogus cd offset
check('a bad central-directory offset is rejected', threw(() => zipEntries(corrupt)), true);

// ── zip slip: nothing may be written outside the server folder ──────────────
const ROOT = process.platform === 'win32' ? 'C:\\srv\\mc' : '/srv/mc';
const escapes = [
  '../evil.jar', '../../evil.jar', 'mods/../../evil.jar', 'a/b/../../../evil.jar',
  '/etc/passwd', '//etc/passwd', '\\\\server\\share\\evil.jar',
  'C:/Windows/System32/evil.dll', 'C:\\Windows\\evil.dll', 'D:/evil.jar',
  '..', '', '   ',
  // Windows drops trailing dots and spaces from a name, so each of these
  // resolves onto an existing mods/jei.jar and overwrites it.
  'mods/jei.jar ', 'mods/jei.jar.', 'mods/jei.jar...', 'mods /jei.jar',
  // A "." segment is never in a real pack, and nothing should depend on
  // path.resolve collapsing it for safety.
  'mods/./jei.jar', './mods/jei.jar',
  'mods//jei.jar', 'mods/   /jei.jar',
];
for (const p of escapes) {
  check('refused: ' + JSON.stringify(p), safeServerPath(ROOT, p), null);
}
// And the ordinary paths a real pack uses must still work.
for (const p of ['mods/jei.jar', 'config/a/b.toml', 'overrides/x.txt', 'resourcepacks/pack.zip']) {
  const got = safeServerPath(ROOT, p);
  check('allowed: ' + p, typeof got === 'string' && got.startsWith(path.resolve(ROOT)), true);
}
// A backslash-separated path is normalised rather than rejected.
check('backslashes are normalised',
  safeServerPath(ROOT, 'mods\\jei.jar'), path.resolve(ROOT, 'mods/jei.jar'));
// A name that merely starts with the root's characters is not inside it.
check('a sibling folder is not inside the root',
  safeServerPath(ROOT, '../mc-evil/x.jar'), null);

// ── downloads are confined to Modrinth's own host list ──────────────────────
const hosts = SRC.slice(SRC.indexOf('const MRPACK_HOSTS'), SRC.indexOf('const MRPACK_HOSTS') + 320);
for (const h of ['cdn.modrinth.com', 'github.com', 'raw.githubusercontent.com', 'gitlab.com']) {
  check('allowed host listed: ' + h, hosts.includes(`'${h}'`), true);
}
// github.com release links redirect here, so it has to be allowed or every
// GitHub-hosted mod in a pack fails.
check('the GitHub redirect target is listed', hosts.includes("'objects.githubusercontent.com'"), true);
const dl = grab(SRC, 'function downloadAllowlisted(');
// The check must run per hop: an open redirect on an allowed host would
// otherwise be a way to fetch from anywhere.
check('the host is checked inside the redirect loop', dl.includes('MRPACK_HOSTS.has(host)'), true);
check('and redirects re-enter that check', dl.includes('attempt(new URL(res.headers.location, u).href, hops + 1)'), true);
check('redirect depth is bounded', dl.includes('hops > 10'), true);
check('the refusal names the host', dl.includes('Refusing to download from'), true);

// ── applying a pack ─────────────────────────────────────────────────────────
const apply = grab(SRC, 'async function applyMrpack(');
check('every download path is sanitised', apply.includes('safeServerPath(installDir, f.path)'), true);
check('every override path is sanitised', apply.includes('safeServerPath(installDir, e.name.slice(prefix.length))'), true);
check('downloads go through the allowlisted fetch', apply.includes('downloadAllowlisted(url, dest)'), true);
// Client-only mods crash a server, and the index says which they are.
check('client-only files are skipped', apply.includes("(f.env?.server || 'required') !== 'unsupported'"), true);
check('server-overrides are applied too', apply.includes("['overrides/', 'server-overrides/']"), true);
// A file that does not match its declared hash is removed, not left in mods/.
check('a hash mismatch deletes the file', /mismatch/.test(apply) && apply.includes('fs.unlinkSync(dest)'), true);
check('failures are collected, not thrown away', apply.includes('failed.push'), true);

// ── reading the index ───────────────────────────────────────────────────────
const readFn = grab(SRC, 'function readMrpack(');
check('a missing index is a clear error', readFn.includes('Not a Modrinth modpack'), true);
check('an unknown format version is refused', readFn.includes('Unsupported pack format version'), true);
check('a non-Minecraft pack is refused', readFn.includes("index.game !== 'minecraft'"), true);
check('quilt maps to fabric', SRC.includes("'quilt-loader': 'fabric'"), true);
check('fabric-loader maps to fabric', SRC.includes("'fabric-loader': 'fabric'"), true);

// ── the install path ────────────────────────────────────────────────────────
const im = grab(SRC, 'async function installMinecraft(');
check('installMinecraft applies the pack', im.includes('applyMrpack(serverId, installDir, config.mrpackPath)'), true);
// The pack is applied after the loader, so its files land on top of it.
check('the pack is applied after the loader install',
  im.indexOf('config.mrpackPath') > im.indexOf('installNeoForge'), true);
const APP = source('renderer/app.js');
check('"mrpack" never reaches the installer as an mcType',
  APP.includes('mcType = _mrpack.mcType'), true);
check('the pack pins the version too', APP.includes('mcVersion = _mrpack.mcVersion'), true);
check('installing without a chosen pack is blocked', APP.includes('Choose a .mrpack file first'), true);
check('opening the dialog clears a previous pack', APP.includes('_mrpack = null;'), true);
check('preload exposes the reader', source('preload.js').includes('readMrpack:'), true);

// ── the pack decides what the dialog displays, so escape it ─────────────────
// window.nexus is frozen and non-configurable, so this render cannot be driven
// in the running app the way the rest of the dialog can. These assertions are
// what stands in for that: the pack's name, loader, version and note all come
// from a file off the internet and go straight into innerHTML.
const choose = grab(APP, 'async function chooseMrpack(');
for (const field of ['r.name', 'r.mcType', 'r.mcVersion', 'r.note']) {
  check(`${field} is escaped before it reaches innerHTML`,
    choose.includes(`escapeHtml(${field})`), true);
}
// The counts are interpolated raw, which is only safe because main.js derives
// them from array lengths rather than from anything the pack writes.
check('fileCount is a length, not a pack field',
  readFn.includes('fileCount:     (index.files || []).length'), true);
check('overrideCount is a count of entries',
  readFn.includes('overrideCount: entries.filter('), true);
// The error path shows a message that can carry a pack-supplied filename.
check('the error message is escaped too', choose.includes('escapeHtml((r && r.error)'), true);
// And the install line is set as text, so nothing there can inject either.
check('the install info line is set as text, not HTML',
  grab(APP, 'function updateInstallInfo(').includes('el.textContent = info + countNote'), true);

// escapeHtml itself, run against what a hostile pack name would be.
const esc = new Function('return ' + grab(APP, 'function escapeHtml('))();
check('a script tag in a pack name is defanged',
  esc('<script>alert(1)</script>'), '&lt;script&gt;alert(1)&lt;/script&gt;');
check('an attribute break-out is defanged',
  esc('" onerror="alert(1)'), '&quot; onerror=&quot;alert(1)');
check('an img payload is defanged',
  esc('<img src=x onerror=alert(1)>'), '&lt;img src=x onerror=alert(1)&gt;');
check('ampersands are escaped first, so nothing double-decodes',
  esc('&lt;script&gt;'), '&amp;lt;script&amp;gt;');

fs.rmSync(tmp, { recursive: true, force: true });
report(state);
