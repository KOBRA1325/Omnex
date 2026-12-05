// Which Minecraft versions Omnex will offer.
//
// Minecraft dropped the leading "1." in 2026 — 1.21.11 was followed by 26.1 —
// and every version list filtered on startsWith('1.'), so the entire 26.x line
// was invisible in the pickers and installVanilla rejected it outright. These
// tests use the real id shapes the Mojang, Paper, Fabric and Forge feeds serve.
const { source, grab, makeCheck, report } = require('./helpers/source');
const { check, state } = makeCheck();

const SRC = source('main.js');

const mod = {};
new Function('exports',
  SRC.slice(SRC.indexOf('const isMcRelease ='), SRC.indexOf('\nipcMain.handle(\'get-minecraft-versions\'')) +
  '\nexports.isMcRelease = isMcRelease; exports.cmpMcVersionDesc = cmpMcVersionDesc;'
)(mod);
const { isMcRelease, cmpMcVersionDesc } = mod;

// ── the 2026 line is a release ──────────────────────────────────────────────
// Exactly what Mojang's manifest listed on 2026-12-05.
for (const v of ['26.3', '26.2', '26.1.2', '26.1.1', '26.1']) {
  check('26.x release accepted: ' + v, isMcRelease(v), true);
}
// And the old shape still is.
for (const v of ['1.21.11', '1.21.1', '1.21', '1.20.6', '1.16.5', '1.7.10', '1.0']) {
  check('1.x release accepted: ' + v, isMcRelease(v), true);
}

// ── everything that is not a release ────────────────────────────────────────
// These sit in the same feeds. Paper serves rc builds beside the releases, and
// Fabric and Mojang serve snapshots; none belong in a server version picker.
const notReleases = [
  '26.3-rc-3',        // Paper, live on 2026-12-05
  '26.2-rc-2',        // Paper
  '26.4-snapshot-2',  // Mojang snapshot
  '1.21.11-rc3',      // Paper
  '1.21.2-pre1',      // Mojang pre-release
  '1.14.4-rc1',
  '23w13a',           // snapshot id
  'a1.0.5',           // old_alpha
  'b1.7.3',           // old_beta
  'rd-132211',        // the very first ids
  'inf-20100618',
  'c0.30_01c',
  '1.21.1 ',          // trailing junk after a trim is still junk
  'latest',
  '',
];
for (const v of notReleases) {
  check('rejected: ' + JSON.stringify(v), isMcRelease(v), v === '1.21.1 ');
}
// The one above is the exception: surrounding whitespace is trimmed, not fatal.
check('whitespace is trimmed, not rejected', isMcRelease('  1.21.1  '), true);
check('a non-string does not throw', isMcRelease(null), false);
check('a number is accepted', isMcRelease(26), true);

// ── 26.x has to sort ABOVE 1.21.x, not below ────────────────────────────────
// A lexical sort puts "1.21.11" before "26.3"; the picker would then bury the
// newest versions below the old ones. cmpMcVersionDesc compares numerically.
check('26.3 sorts before 1.21.11', cmpMcVersionDesc('26.3', '1.21.11') < 0, true);
check('and the reverse holds', cmpMcVersionDesc('1.21.11', '26.3') > 0, true);
const mixed = ['1.21.9', '26.1', '1.21.11', '26.3', '1.20.1', '26.1.2', '1.21.10'];
mixed.sort(cmpMcVersionDesc);
check('a mixed list sorts newest first', mixed,
  ['26.3', '26.1.2', '26.1', '1.21.11', '1.21.10', '1.21.9', '1.20.1']);
// The old trap this comparator already avoids: 1.9 is not newer than 1.21.
check('1.21 beats 1.9 numerically', cmpMcVersionDesc('1.21', '1.9') < 0, true);

// ── the 26.x line needs Java 25, and the table must agree ───────────────────
// Otherwise installing 26.3 provisions the wrong JRE and the server dies on
// startup — the failure 0.5.127 fixed for the 1.21.x line.
const jmod = {};
new Function('exports', grab(SRC, 'function getRequiredJavaVersion(') +
  '\nexports.getRequiredJavaVersion = getRequiredJavaVersion;')(jmod);
for (const v of ['26.1', '26.1.1', '26.1.2', '26.2', '26.3']) {
  check('Java for ' + v, jmod.getRequiredJavaVersion(v), 25);
}
check('1.21.11 is still Java 21', jmod.getRequiredJavaVersion('1.21.11'), 21);

// ── every filter site uses it ───────────────────────────────────────────────
// A single missed site means one loader's picker still hides 26.x.
check('no startsWith(\'1.\') filter survives',
  /\.startsWith\('1\.'\)/.test(SRC.replace(/^\/\/.*$/gm, '')), false);
const vanilla = SRC.slice(SRC.indexOf("ipcMain.handle('get-minecraft-versions'"), SRC.indexOf("ipcMain.handle('get-paper-versions'"));
check('the vanilla picker filters on it', vanilla.includes('isMcRelease(v.id)'), true);
const paper = SRC.slice(SRC.indexOf("ipcMain.handle('get-paper-versions'"), SRC.indexOf("ipcMain.handle('get-forge-versions'"));
check('the Paper picker filters on it', paper.includes('isMcRelease(v)'), true);
const forge = SRC.slice(SRC.indexOf("ipcMain.handle('get-forge-versions'"), SRC.indexOf("ipcMain.handle('get-fabric-versions'"));
check('the Forge picker filters on it', forge.includes('.filter(isMcRelease)'), true);
// Fabric's feed carries a stable flag, so it never needed a shape filter — and
// that is why Fabric was the one loader already showing 26.x.
const fabric = SRC.slice(SRC.indexOf("ipcMain.handle('get-fabric-versions'"));
check('the Fabric picker still uses the stable flag',
  fabric.slice(0, 400).includes('v.stable'), true);

const iv = grab(SRC, 'async function installVanilla(');
check('installVanilla accepts the new shape', iv.includes('isMcRelease(v.id)'), true);
check('and its guard does too', iv.includes('if (!isMcRelease(ver))'), true);
check('the rejection message names both shapes',
  /1\.21\.11 or 26\.3/.test(iv), true);
check('installPaper resolves latest with it',
  grab(SRC, 'async function installPaper(').includes('isMcRelease(v)'), true);
// NeoForge derives its Minecraft list from build numbers and never had the
// filter; neoforgePrefixFor already strips the optional leading "1.".
const np = grab(SRC, 'function neoforgePrefixFor(');
check('NeoForge handles an id with no leading 1.', np.includes("parts[0] === '1'"), true);

report(state);
