// Checking installed mods for updates.
//
// Omnex records the Modrinth version id of every mod it installs, so this is a
// comparison rather than a guess. The interesting cases are the ones where a
// naive comparison gets it wrong: a mod with no build yet for this Minecraft
// version, a mod the user deleted by hand, and mods installed before Omnex
// started recording version ids at all.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { source, grab, makeCheck, report } = require('./helpers/source');
const { check, state } = makeCheck();

const SRC = source('main.js');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'modupd-'));

// ── the concurrency helper, which must preserve order and not stall ─────────
const lim = {};
new Function('exports', grab(SRC, 'async function mapLimited(') + '\nexports.mapLimited = mapLimited;')(lim);
const { mapLimited } = lim;

(async () => {
  const items = Array.from({ length: 23 }, (_, i) => i);
  let live = 0, peak = 0;
  const out = await mapLimited(items, 5, async n => {
    live++; peak = Math.max(peak, live);
    await new Promise(r => setTimeout(r, n % 3));
    live--;
    return n * 2;
  });
  check('every item is processed', out.length, 23);
  check('results keep their order', out.slice(0, 6), [0, 2, 4, 6, 8, 10]);
  check('the concurrency limit is respected', peak <= 5, true);
  check('an empty list does not hang', (await mapLimited([], 5, async () => 1)).length, 0);
  check('a limit larger than the list is fine', (await mapLimited([1, 2], 10, async n => n)).length, 2);

  // ── the update check itself ───────────────────────────────────────────────
  // The handler is run against a stubbed Modrinth, so what is under test is the
  // comparison logic rather than the network.
  const handler = grab(SRC, "ipcMain.handle('check-mod-updates'");
  const body = handler.slice(handler.indexOf('{', handler.indexOf('async (e, serverId)')) + 1, handler.lastIndexOf('}'));

  const modsDir = path.join(tmp, 'mods');
  fs.mkdirSync(modsDir, { recursive: true });
  // On disk: three mods. A fourth is recorded but was deleted by hand.
  for (const f of ['lithium-0.15.4.jar', 'sodium-0.5.8.jar', 'carpet-1.4.84.jar']) {
    fs.writeFileSync(path.join(modsDir, f), 'x');
  }

  const server = {
    id: 's1', mcType: 'fabric', mcVersion: '1.21.1', installDir: tmp,
    modProjects: {
      lithium: 'lithium-0.15.4.jar',     // newer build exists
      sodium:  'sodium-0.5.8.jar',       // already newest
      carpet:  'carpet-1.4.84.jar',      // no build for this MC version
      ghost:   'ghost-1.0.0.jar',        // recorded, but deleted from disk
    },
    modVersions: { lithium: 'OLDver', sodium: 'CURver', carpet: 'Cver' },
  };

  const LATEST = {
    lithium: { id: 'NEWver', version_number: '0.15.9', date_published: '2026-01-02T00:00:00Z',
               files: [{ primary: true, filename: 'lithium-0.15.9.jar', url: 'https://cdn.modrinth.com/a' }] },
    sodium:  { id: 'CURver', version_number: '0.5.8',
               files: [{ primary: true, filename: 'sodium-0.5.8.jar', url: 'https://cdn.modrinth.com/b' }] },
    carpet:  null,                        // no compatible build
    ghost:   { id: 'Gver', version_number: '2.0.0',
               files: [{ primary: true, filename: 'ghost-2.0.0.jar', url: 'https://cdn.modrinth.com/c' }] },
  };
  const asked = [];
  const run = new Function('appData', 'fs', 'path', 'modsDirFor', 'resolveModVersion',
    'fetchJSON', 'saveData', 'mapLimited', 'modLoaderOf',
    `return (async (e, serverId) => {${body}})`)(
    { servers: [server] }, fs, path,
    () => modsDir,
    async (pid, gv, loader) => { asked.push({ pid, gv, loader }); return LATEST[pid]; },
    async url => ({ title: url.split('/').pop().replace(/^./, c => c.toUpperCase()) }),
    () => {}, mapLimited, s => (s.mcType === 'quilt' ? 'quilt' : s.mcType));

  const r = await run(null, 's1');
  check('the check succeeds', r.ok, true);
  check('it reports how many mods it looked at', r.checked, 4);
  const ids = r.updates.map(u => u.projectId).sort();
  check('only the genuinely outdated mod is listed', ids, ['lithium']);
  const u = r.updates[0];
  check('the new version number is reported', u.versionNumber, '0.15.9');
  check('the new filename is reported', u.latest, 'lithium-0.15.9.jar');
  check('the installed filename is reported', u.current, 'lithium-0.15.4.jar');
  check('the new version id is carried for the update step', u.versionId, 'NEWver');
  check('a readable project title is fetched for it', u.name, 'Lithium');

  // The subtle ones.
  check('a mod with no build for this Minecraft version is not an update',
    r.updates.some(x => x.projectId === 'carpet'), false);
  check('a mod already on the newest build is not an update',
    r.updates.some(x => x.projectId === 'sodium'), false);
  check('a mod deleted from disk is skipped, not resurrected',
    r.updates.some(x => x.projectId === 'ghost'), false);
  check('and Modrinth is not asked about a mod that is not there',
    asked.some(a => a.pid === 'ghost'), false);
  check('the loader and version are both sent to Modrinth',
    asked.every(a => a.gv === '1.21.1' && a.loader === 'fabric'), true);
  check('a title is fetched only for mods with updates, not all of them',
    r.updates.length, 1);

  // Mods installed before version ids were recorded fall back to filenames.
  const legacy = { ...server, modVersions: {} };
  const run2 = new Function('appData', 'fs', 'path', 'modsDirFor', 'resolveModVersion',
    'fetchJSON', 'saveData', 'mapLimited', 'modLoaderOf',
    `return (async (e, serverId) => {${body}})`)(
    { servers: [legacy] }, fs, path, () => modsDir,
    async pid => LATEST[pid], async () => ({ title: 'X' }), () => {}, mapLimited,
    s => s.mcType);
  const r2 = await run2(null, 's1');
  check('without a recorded version id, filenames decide',
    r2.updates.map(x => x.projectId).sort(), ['lithium']);

  // A server with nothing installed must not call out at all.
  const run3 = new Function('appData', 'fs', 'path', 'modsDirFor', 'resolveModVersion',
    'fetchJSON', 'saveData', 'mapLimited', 'modLoaderOf',
    `return (async (e, serverId) => {${body}})`)(
    { servers: [{ id: 's1', installDir: tmp, modProjects: {} }] }, fs, path, () => modsDir,
    async () => { throw new Error('should not be called'); },
    async () => ({}), () => {}, mapLimited, s => s.mcType);
  const r3 = await run3(null, 's1');
  check('a server with no mods reports no updates', r3.updates, []);
  check('and checks nothing', r3.checked, 0);

  // A Modrinth failure for one mod must not sink the whole check.
  const run4 = new Function('appData', 'fs', 'path', 'modsDirFor', 'resolveModVersion',
    'fetchJSON', 'saveData', 'mapLimited', 'modLoaderOf',
    `return (async (e, serverId) => {${body}})`)(
    { servers: [server] }, fs, path, () => modsDir,
    async pid => { if (pid === 'sodium') throw new Error('503 from Modrinth'); return LATEST[pid]; },
    async () => ({ title: 'Lithium' }), () => {}, mapLimited, s => s.mcType);
  const r4 = await run4(null, 's1');
  check('one failing mod does not fail the check', r4.ok, true);
  check('the others are still reported', r4.updates.map(x => x.projectId), ['lithium']);
  check('and the failure is surfaced rather than swallowed',
    r4.errors.some(x => /503 from Modrinth/.test(x)), true);

  // ── updating ──────────────────────────────────────────────────────────────
  const upd = grab(SRC, 'async function updateOneMod(');
  check('the new jar is downloaded before the old one is removed',
    upd.indexOf('installResolvedMod') < upd.indexOf('fs.unlinkSync'), true);
  check('the old jar is only removed when the filename changed',
    upd.includes('if (before && before !== after)'), true);
  check('a failure to remove it is reported, since two jars will not boot',
    upd.includes("log(server.id, 'warn'") && /could not remove the old/.test(upd), true);
  check('no compatible build is an error, not a silent no-op',
    upd.includes("throw new Error(`no ${modLoaderOf(server)}"), true);

  // Java holds every jar open on Windows, so a running server cannot be updated.
  // These two destructure their argument, and grab() latches onto the first
  // brace it finds -- which is the parameter list, not the body. Handlers end
  // with "});" at the start of a line, so slice to that instead.
  const handlerSrc = name => {
    const i = SRC.indexOf(`ipcMain.handle('${name}'`);
    if (i < 0) throw new Error('missing handler: ' + name);
    const end = SRC.indexOf('\n});', i);
    if (end < 0) throw new Error('unterminated handler: ' + name);
    return SRC.slice(i, end + 4);
  };
  const ONE = handlerSrc("update-mod");
  const all = handlerSrc("update-all-mods");
  for (const [name, h] of [['update-mod', ONE], ['update-all-mods', all]]) {
    check(`${name} refuses while the server is running`,
      h.includes('if (serverProcesses[serverId]) return { ok: false'), true);
  }
  check('updating all collects failures instead of stopping at the first',
    all.includes('failed.push'), true);
  check('it can be given a subset to update', all.includes('Array.isArray(projectIds)'), true);

  // ── what the user actually reads ──────────────────────────────────────────
  // Modrinth version labels carry whatever the author typed, usually with the
  // Minecraft version and loader baked in. The row should show what changed.
  const APP = source('renderer/app.js');
  const pretty = new Function('return ' + grab(APP, 'function prettyModVersion('))();
  const S = { mcVersion: '1.21.1' };
  check('a Modrinth label is reduced to the version', pretty('mc1.21.1-0.15.4-fabric', S), '0.15.4');
  check('a plus-suffixed label too', pretty('0.15.4+mc1.21.1', S), '0.15.4');
  check('a loader prefix is dropped', pretty('fabric-0.9.0', S), '0.9.0');
  check('a snapshot marker is kept', pretty('mc1.21.1-0.14.3-snapshot', S), '0.14.3-snapshot');
  check('a plain version is left alone', pretty('1.2.3', S), '1.2.3');
  // Stripping must never leave the row blank.
  check('a label that is nothing but a loader falls back', pretty('fabric', S), 'fabric');
  check('an empty label does not throw', pretty('', S), '');
  check('a missing server does not throw', pretty('0.1.0', null), '0.1.0');
  check('the row uses it', APP.includes('prettyModVersion(u.versionNumber, s)'), true);
  // A mod name comes from Modrinth, so it is escaped like any other remote text.
  check('mod names are escaped into the panel',
    grab(APP, 'function renderModUpdates(').includes('escapeHtml(u.name)'), true);
  check('a running server disables the buttons rather than failing later',
    grab(APP, 'function renderModUpdates(').includes("s.status === 'online'"), true);

  // ── exposure ──────────────────────────────────────────────────────────────
  const PRE = source('preload.js');
  for (const fn of ['checkModUpdates', 'updateMod', 'updateAllMods', 'diagnoseCrash', 'acceptEula', 'clearCrashDiagnosis']) {
    check(`preload exposes ${fn}`, PRE.includes(fn + ':'), true);
  }

  fs.rmSync(tmp, { recursive: true, force: true });
  report(state);
})();
