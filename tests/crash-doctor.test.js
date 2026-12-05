// The crash doctor.
//
// A server that dies leaves the reason in its own output. These are the shapes
// that reason actually takes -- the Fabric, NeoForge and JVM wordings, copied
// from real failures rather than invented -- and what Omnex should say back.
//
// The first case is the one that started all this: a Cobblemon server refusing
// to boot because a mod pinned Java 21 and the machine offered 25.
const { source, grab, makeCheck, report } = require('./helpers/source');
const { check, state } = makeCheck();

const SRC = source('main.js');

// Load the rules and the helpers they lean on, straight out of main.js.
const mod = {};
new Function('exports', 'fs', 'path', 'consoleHistory', 'serverRamInfo',
  'const CLASS_FILE_JAVA = ' + SRC.slice(SRC.indexOf('const CLASS_FILE_JAVA = {') + 'const CLASS_FILE_JAVA = '.length,
    SRC.indexOf('};', SRC.indexOf('const CLASS_FILE_JAVA = {')) + 2) + '\n' +
  grab(SRC, 'function crashEvidence(') + '\n' +
  'const modNameIn = ' + SRC.slice(SRC.indexOf('const modNameIn = ') + 'const modNameIn = '.length,
    SRC.indexOf('\n};', SRC.indexOf('const modNameIn = ')) + 3) + '\n' +
  'const CRASH_RULES = ' + SRC.slice(SRC.indexOf('const CRASH_RULES = [') + 'const CRASH_RULES = '.length,
    SRC.indexOf('\n];', SRC.indexOf('const CRASH_RULES = [')) + 3) + '\n' +
  grab(SRC, 'function diagnoseCrash(') + '\n' +
  'exports.diagnoseCrash = diagnoseCrash; exports.CRASH_RULES = CRASH_RULES;' +
  'exports.crashEvidence = crashEvidence; exports.CLASS_FILE_JAVA = CLASS_FILE_JAVA;'
)(mod, require('fs'), require('path'), {}, s => ({ mb: s.ramMb || 2048, source: 'set' }));
const { diagnoseCrash, CRASH_RULES, CLASS_FILE_JAVA } = mod;

const SERVER = { id: 's1', name: 'Test', port: 25565, mcType: 'fabric', mcVersion: '1.21.1', ramMb: 2048, installDir: 'C:/nope' };
const dx = (text, server = SERVER) => diagnoseCrash(server, text, 1);

// ── the Cobblemon crash, verbatim in shape ──────────────────────────────────
const COBBLEMON = `
[main/INFO] (FabricLoader) Loading 94 mods:
[main/ERROR] (FabricLoader) Incompatible mod set!
net.fabricmc.loader.impl.FormattedException: Some of your mods are incompatible with the game or each other!
A potential solution has been determined:
	 - Install java, version 21.
More details:
	 - Mod 'Cobblemon' (cobblemon) 1.8.1+1.21.1 requires version 21 of 'java', but only the wrong version is present: 25!
`;
let d = dx(COBBLEMON);
check('the Cobblemon crash is recognised', d && d.id, 'java-version');
check('it names both versions the right way round', d && d.title,
  'This server needs Java 21, but it is running Java 25');
check('it names the mod that pinned the version', d && /Cobblemon/.test(d.detail), true);
check('it explains why vanilla was fine but this is not',
  d && /Minecraft itself tolerates a newer Java/.test(d.detail), true);
check('it offers to install the right Java', d && d.fix && d.fix.action, 'java');
check('the button says which version', d && d.fix.label, 'Install Java 21');

// The same error for a different pairing must not be hard-coded to 21/25.
d = dx(`Mod 'Create' (create) 0.5.1 requires version 17 of 'java', but only the wrong version is present: 21!`);
check('a different Java pairing reads correctly', d && d.title,
  'This server needs Java 17, but it is running Java 21');
check('and offers that version', d && d.fix.label, 'Install Java 17');

// ── the JVM's own wording, which Forge servers hit instead ──────────────────
d = dx(`Exception in thread "main" java.lang.UnsupportedClassVersionError: net/minecraft/server/Main has been compiled by a more recent version of the Java Runtime (class file version 65.0), this version of the Java Runtime only recognizes class file versions up to 61.0`);
check('an UnsupportedClassVersionError is recognised', d && d.id, 'java-class-version');
check('class file 65 is reported as Java 21', d && /Java 21/.test(d.title), true);
check('and the Java it actually has is named', d && /Java 17/.test(d.detail), true);
check('the class-file table maps the versions in use',
  [52, 55, 61, 65, 69].map(v => CLASS_FILE_JAVA[v]), [8, 11, 17, 21, 25]);

// ── running out of memory, which happens after a long run, not on boot ──────
d = dx(`[Server thread/ERROR]: Encountered an unexpected exception
java.lang.OutOfMemoryError: Java heap space
	at net.minecraft.world.level.chunk.LevelChunk.<init>(LevelChunk.java:123)`);
check('an OutOfMemoryError is recognised', d && d.id, 'out-of-memory');
check('it says the server ran out of memory', d && d.title, 'The server ran out of memory');
check('it states the current limit', d && /2GB/.test(d.detail), true);
check('it suggests a bigger one', d && /4GB/.test(d.detail), true);
check('the fix is the RAM slider', d && d.fix.action, 'ram');
check('and it carries the suggested size', d && d.fix.mb, 4096);
// The suggestion must scale with what the server already has, not be a constant.
d = dx('java.lang.OutOfMemoryError: Java heap space', { ...SERVER, ramMb: 6144 });
check('the suggestion doubles what is already allocated', d && d.fix.mb, 12288);
d = dx('java.lang.OutOfMemoryError: Java heap space', { ...SERVER, ramMb: 12288 });
check('but it is capped rather than doubling forever', d && d.fix.mb, 16384);
check('GC thrashing counts as running out of memory',
  dx('java.lang.OutOfMemoryError: GC overhead limit exceeded').id, 'out-of-memory');

// ── the port ────────────────────────────────────────────────────────────────
d = dx(`[Server thread/WARN]: **** FAILED TO BIND TO PORT!
[Server thread/WARN]: The exception was: java.net.BindException: Address already in use: bind
[Server thread/WARN]: Perhaps a server is already running on that port?`);
check('a port clash is recognised', d && d.id, 'port-in-use');
check('it names the port from the server, not the log', d && d.title, 'Port 25565 is already taken');
check('it offers to change the port', d && d.fix.action, 'port');

// ── the EULA ────────────────────────────────────────────────────────────────
d = dx(`[main/WARN]: Failed to load eula.txt
[main/INFO]: You need to agree to the EULA in order to run the server. Go to eula.txt for more info.`);
check('an unaccepted EULA is recognised', d && d.id, 'eula');
check('it offers to accept it', d && d.fix.action, 'eula');
check('and says what accepting actually writes', d && /eula=true/.test(d.detail), true);

// ── missing dependencies ────────────────────────────────────────────────────
d = dx(`	 - Mod 'Sodium Extra' (sodium-extra) 0.5.4 requires any version of fabric-api, which is missing!`);
check('a missing Fabric API is called out by name', d && d.id, 'missing-fabric-api');
check('it offers to install it', d && d.fix.action, 'install');
check('it knows which project that is', d && d.fix.projectId, 'fabric-api');

d = dx(`	 - Mod 'Create: Steam n Rails' (railways) 1.6.4 requires any version of flywheel, which is missing!`);
check('a missing ordinary dependency is recognised', d && d.id, 'missing-dependency');
check('it names what is missing', d && /flywheel/.test(d.title), true);
check('and names the mod that wanted it', d && /Create: Steam n Rails/.test(d.detail), true);

d = dx(`Missing or unsupported mandatory dependencies:
	Mod ID: 'citadel', Requested by: 'alexsmobs', Expected range: '[2.6.0,)', Actual version: '[MISSING]'`);
check('the NeoForge wording is recognised too', d && d.id, 'missing-dependency');

// ── a client mod on a server ────────────────────────────────────────────────
d = dx(`java.lang.NoClassDefFoundError: net/minecraft/client/Minecraft
	at com.example.fancyhud.FancyHud.init(FancyHud.java:31)
	Mod 'Fancy HUD' (fancyhud) 2.1.0`);
check('a client-only mod is recognised', d && d.id, 'client-only-mod');
check('it explains why that kills a server',
  d && /only exists\s+client-side|client-side/.test(d.detail), true);
check('it mentions that .mrpack imports avoid this', d && /mrpack/.test(d.detail), true);

// ── duplicates, versions, loaders ───────────────────────────────────────────
check('two copies of one mod are recognised',
  dx('net.fabricmc.loader.impl.discovery.DuplicateModsFoundException: Duplicate mods found').id, 'duplicate-mods');

d = dx(`	 - Mod 'Iris Shaders' (iris) 1.7.0 requires version 1.20.1 of minecraft, but only the wrong version is present: 1.21.1!`);
check('a mod built for another Minecraft version is recognised', d && d.id, 'wrong-mc-version');
check('it names both versions', d && /1\.20\.1/.test(d.detail) && /1\.21\.1/.test(d.detail), true);

d = dx(`	 - Mod 'Example' (ex) 1.0 requires version 0.16.0 or later of fabricloader, but only the wrong version is present: 0.15.3!`);
check('an out-of-date loader is recognised', d && d.id, 'loader-too-old');
check('it is named in words a user recognises', d && /Fabric loader/.test(d.title), true);

// ── world damage ────────────────────────────────────────────────────────────
d = dx(`[Server thread/ERROR]: Exception generating new chunk
java.lang.RuntimeException: Failed to load world`);
check('a damaged world is recognised', d && d.id, 'corrupt-world');
check('it points at backups, which Omnex has', d && d.fix.action, 'backups');

// ── no Java at all ──────────────────────────────────────────────────────────
check('a missing Java binary is recognised',
  dx(`'java' is not recognized as an internal or external command, operable program or batch file.`).id,
  'java-missing');
check('so is a failure to find the main class',
  dx('Error: Could not find or load main class net.minecraft.server.Main').id, 'java-missing');

// ── it must not invent a diagnosis ──────────────────────────────────────────
check('an ordinary clean log yields nothing',
  dx(`[Server thread/INFO]: Starting minecraft server version 1.21.1
[Server thread/INFO]: Done (12.431s)! For help, type "help"
[Server thread/INFO]: Stopping server`), null);
check('empty output yields nothing', dx(''), null);
check('whitespace yields nothing', dx('   \n  \n'), null);
check('an unrecognised error yields nothing rather than a guess',
  dx('java.lang.RuntimeException: something nobody has ever seen before'), null);

// ── ordering: the specific cause must win over the vague one ────────────────
// A Java mismatch often drags a NoClassDefFoundError along with it. The user
// needs the cause, not the symptom.
const BOTH = COBBLEMON + '\njava.lang.NoClassDefFoundError: net/minecraft/client/Minecraft\n';
check('the root cause wins over the symptom', dx(BOTH).id, 'java-version');
check('java-version is ordered before client-only',
  CRASH_RULES.findIndex(r => r.id === 'java-version') < CRASH_RULES.findIndex(r => r.id === 'client-only-mod'), true);
check('fabric-api is ordered before the general missing-dependency rule',
  CRASH_RULES.findIndex(r => r.id === 'missing-fabric-api') < CRASH_RULES.findIndex(r => r.id === 'missing-dependency'), true);

// ── every rule must be well formed ──────────────────────────────────────────
check('every rule has an id and a finder',
  CRASH_RULES.every(r => typeof r.id === 'string' && typeof r.find === 'function'), true);
check('rule ids are unique',
  new Set(CRASH_RULES.map(r => r.id)).size, CRASH_RULES.length);
// A fix the renderer cannot carry out would be worse than no button at all.
const ACTIONS = new Set(['java', 'ram', 'port', 'eula', 'mods', 'install', 'backups', 'modupdates']);
const allFixes = [];
for (const text of [COBBLEMON, 'java.lang.OutOfMemoryError: Java heap space',
  'FAILED TO BIND TO PORT', 'You need to agree to the EULA',
  `requires any version of fabric-api, which is missing!`,
  `requires any version of flywheel, which is missing!`,
  'NoClassDefFoundError: net/minecraft/client/Minecraft',
  'DuplicateModsFoundException', 'Failed to load world',
  `'java' is not recognized as an internal or external command`,
  'MixinApplyError: mixins.create.json']) {
  const got = dx(text);
  if (got && got.fix) allFixes.push(got.fix.action);
}
check('every fix offered is an action the renderer knows',
  allFixes.filter(a => !ACTIONS.has(a)), []);
check('several distinct fixes are actually reachable', new Set(allFixes).size >= 6, true);

// ── the diagnosis is wired into the exit path ───────────────────────────────
const branch = SRC.slice(SRC.indexOf('const intentional = proc._omnexIntentionalStop'),
  SRC.indexOf('// Clear player list + persisted PID on stop'));
check('the exit handler asks for a diagnosis',
  branch.includes('diagnoseCrash(server, crashEvidence(server, id), code)'), true);
// An exit code of 0 is not proof the server did what was asked: Minecraft
// prints "you need to agree to the EULA" and then exits cleanly. The diagnosis
// is therefore computed from whether anyone asked it to stop, not from the code.
check('the diagnosis is computed before the exit code is examined',
  branch.indexOf('diagnoseCrash') < branch.indexOf('if (code !== 0'), true);
check('it is skipped only when the user asked for the stop',
  branch.includes('intentional ? null : diagnoseCrash'), true);
check('a clean exit nobody asked for is still diagnosed',
  branch.includes('if (!intentional && reportDiagnosis())'), true);
check('and is not passed off as a clean stop',
  branch.includes('shut itself down before it finished starting'), true);
check('the crash path reports it too', (branch.match(/reportDiagnosis\(\)/g) || []).length >= 2, true);
// It must not be limited to boot failures either: running out of memory is
// something a server does after a long and happy run.
check('it is not nested inside the isCrash branch',
  /if \(isCrash\) \{[\s\S]{0,200}diagnoseCrash/.test(branch), false);
check('the diagnosis is remembered on the server', branch.includes('srv.lastCrash ='), true);
check('and sent to the renderer', branch.includes("emit('crash-diagnosis'"), true);
check('the event log records which rule matched', branch.includes("logEvent(id, 'CRASH', `${diag.id}"), true);
check('an unrecognised crash still gets the old advice',
  branch.includes('Common causes: wrong Java version'), true);
// The renderer has to hear about it, and must not stack listeners on reconnect.
const APP = source('renderer/app.js');
check('the renderer listens for the diagnosis', APP.includes('window.nexus.onCrashDiagnosis('), true);
check('and clears that listener with the others', APP.includes("'crash-diagnosis'"), true);
check('the banner is drawn when a server is opened', APP.includes('renderCrashBanner();'), true);
check('the pack name and detail are escaped into the banner',
  grab(APP, 'function renderCrashBanner(').includes('escapeHtml(c.title)'), true);
check('preload forwards the event', source('preload.js').includes('onCrashDiagnosis:'), true);

// crashEvidence must read Minecraft's own crash report, which is far more
// precise than stdout, but only one belonging to the run that just died.
const ev = grab(SRC, 'function crashEvidence(');
check('the crash report folder is read', ev.includes("'crash-reports'"), true);
check('a stale crash report is ignored', ev.includes('10 * 60 * 1000'), true);
check('the console history is included', ev.includes('consoleHistory[serverId]'), true);

report(state);
