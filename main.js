const { app, BrowserWindow, ipcMain, shell, dialog, session } = require('electron');
let steamAuth;
try { steamAuth = require('./steam-auth'); } catch(e) { console.warn('Steam auth library not available'); }
const path   = require('path');
const { spawn, spawnSync } = require('child_process');
const fs     = require('fs');
const https  = require('https');
const http   = require('http');
const net    = require('net');

// ── Paths ────────────────────────────────────────────────────────────────────
const USER_DATA    = app.getPath('userData');
const SERVERS_DIR  = path.join(USER_DATA, 'servers');
const STEAMCMD_DIR = path.join(USER_DATA, 'steamcmd');
const STEAMCMD_EXE = path.join(STEAMCMD_DIR, 'steamcmd.exe');
const DATA_FILE    = path.join(USER_DATA, 'servers.json');
const APP_VERSION  = app.getVersion(); // from package.json

fs.mkdirSync(SERVERS_DIR,  { recursive: true });
fs.mkdirSync(STEAMCMD_DIR, { recursive: true });


// ── Java management ───────────────────────────────────────────────────────────
// Which Java major each Minecraft version needs.
//
// Minecraft states this itself, in its version metadata (javaVersion.majorVersion);
// this table mirrors it. Getting it right matters more than it looks: a newer JRE
// is NOT a safe substitute for a modded server, because mods pin the major
// exactly — Fabric's `depends java @ [21]` means 21.x, so Java 25 is rejected and
// the server dies on startup with "Incompatible mods found!".
//
//   <=1.16.x -> 8 · 1.17.x -> 17 · 1.18-1.20.4 -> 17 · 1.20.5-1.21.x -> 21 · 26+ -> 25
//
// (1.17 asks for 16, which Adoptium no longer ships a current build of; 17 runs it
// and is what the Fabric/Forge ecosystem settled on.)
function getRequiredJavaVersion(mcVersion) {
  const m = String(mcVersion == null ? '' : mcVersion).trim().match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?/);
  if (!m) return 21;                       // unknown ("latest" before it resolves): 21 covers 1.20.5-1.21.x
  const major = parseInt(m[1], 10);
  const minor = parseInt(m[2] || '0', 10);
  const patch = parseInt(m[3] || '0', 10);
  // Minecraft dropped the leading "1." in 2026 — 26.x and later ship on Java 25.
  if (major !== 1) return major >= 26 ? 25 : 21;
  if (minor >= 21) return 21;
  if (minor === 20) return patch >= 5 ? 21 : 17;  // 1.20.5 is where the game moved to 21
  if (minor >= 17) return 17;
  return 8;
}

async function getJavaDownloadUrl(javaVersion, serverId) {
  // Use Adoptium API to get the actual direct download URL first
  try {
    log(serverId, 'dim', `Resolving Java ${javaVersion} download URL...`);
    const apiUrl = `https://api.adoptium.net/v3/assets/latest/${javaVersion}/hotspot?architecture=x64&image_type=jre&os=windows&vendor=eclipse`;
    const data = await fetchJSON(apiUrl);
    if (data && data[0] && data[0].binary && data[0].binary.package && data[0].binary.package.link) {
      const url = data[0].binary.package.link;
      log(serverId, 'dim', `Resolved: ${url}`);
      return url;
    }
  } catch(e) {
    log(serverId, 'warn', `API lookup failed (${e.message}), using fallback URLs`);
  }

  // Fallback: known stable direct GitHub release URLs
  const fallbacks = {
    25: 'https://github.com/adoptium/temurin25-binaries/releases/download/jdk-25.0.4.1%2B1/OpenJDK25U-jre_x64_windows_hotspot_25.0.4.1_1.zip',
    21: 'https://github.com/adoptium/temurin21-binaries/releases/download/jdk-21.0.5%2B11/OpenJDK21U-jre_x64_windows_hotspot_21.0.5_11.zip',
    17: 'https://github.com/adoptium/temurin17-binaries/releases/download/jdk-17.0.13%2B11/OpenJDK17U-jre_x64_windows_hotspot_17.0.13_11.zip',
    11: 'https://github.com/adoptium/temurin11-binaries/releases/download/jdk-11.0.25%2B9/OpenJDK11U-jre_x64_windows_hotspot_11.0.25_9.zip',
    8:  'https://github.com/adoptium/temurin8-binaries/releases/download/jdk8u432-b06/OpenJDK8U-jre_x64_windows_hotspot_8u432b06.zip',
  };
  return fallbacks[javaVersion] || fallbacks[25];
}

// Ask a JRE which major version it is. Directory names lie (Adoptium has changed
// its layout before, and an imported server's JRE can be anything), so read it
// from the binary rather than from the path.
function javaMajorOf(exe) {
  return new Promise(resolve => {
    let p;
    try { p = spawn(exe, ['-version'], { shell: exe === 'java' }); }
    catch (e) { return resolve(null); }
    let output = '';
    let settled = false;
    const done = v => { if (!settled) { settled = true; clearTimeout(timer); resolve(v); } };
    const timer = setTimeout(() => { try { p.kill(); } catch (e) {} done(null); }, 10000);
    p.stderr.on('data', d => output += d.toString());
    p.stdout.on('data', d => output += d.toString());
    p.on('close', code => {
      if (code !== 0) return done(null);
      // Matches both "21.0.5" and the legacy "1.8.0_432" style.
      const match = output.match(/version "(\d+)(?:\.(\d+))?/);
      if (!match) return done(null);
      const major = parseInt(match[1], 10);
      done(major === 1 ? parseInt(match[2] || '0', 10) : major);
    });
    p.on('error', () => done(null));
  });
}

// Use the system Java only when it is the major this Minecraft asks for. Not
// ">=": see getRequiredJavaVersion — a newer JRE breaks mods that pin the major,
// and silently running one is worse than downloading the right JRE.
async function getSystemJava(requiredVersion) {
  const actual = await javaMajorOf('java');
  if (actual === null) return null;
  console.log(`[Omnex] System Java version: ${actual} (required: ${requiredVersion})`);
  return actual === requiredVersion ? 'java' : null;
}

// Get or install Java for a specific server
async function ensureJava(serverId, mcVersion) {
  const requiredVersion = getRequiredJavaVersion(mcVersion);
  const server = appData.servers.find(s => s.id === serverId);

  // 1. Check server-local Java — it must be the exact major this Minecraft wants,
  // in either direction. A bundled Java 25 is just as wrong for 1.21.1 as a
  // bundled Java 17 would be, because mods pin the major (see above).
  if (server?.javaExe && fs.existsSync(server.javaExe)) {
    const have = await javaMajorOf(server.javaExe);
    if (have === requiredVersion) {
      log(serverId, 'dim', `Using bundled Java ${have} for this server.`);
      return server.javaExe;
    }
    const want = `Java ${requiredVersion}` + (mcVersion ? ` that Minecraft ${mcVersion}` : ' this server');
    log(serverId, 'warn', have
      ? `Bundled Java ${have} is not the ${want} needs; re-provisioning...`
      : 'Bundled Java could not be identified; re-provisioning...');
    const stale = server.javaExe;
    server.javaExe = null;
    // Only remove a JRE Omnex itself put under the server's _java folder — never
    // a Java the user pointed us at somewhere else.
    const oldJavaDir = path.join(server.installDir, '_java');
    if (stale.startsWith(oldJavaDir + path.sep) && fs.existsSync(oldJavaDir)) {
      try { fs.rmSync(oldJavaDir, { recursive: true, force: true }); } catch(e) {}
    }
    saveData();
  }

  // 2. Check system Java
  const systemJava = await getSystemJava(requiredVersion);
  if (systemJava) {
    log(serverId, 'success', `✔ System Java ${requiredVersion}+ found.`);
    return systemJava;
  }

  // 3. Download Java into the server's own folder
  const javaDir = path.join(server.installDir, '_java');
  fs.mkdirSync(javaDir, { recursive: true });

  log(serverId, 'warn',  `Java ${requiredVersion} required for Minecraft ${mcVersion || 'latest'}.`);
  log(serverId, 'info',  `Downloading Java ${requiredVersion} JRE... (~120MB, stored with this server)`);
  log(serverId, 'dim',   'It will be removed automatically if you delete this server.');

  // Use the zip endpoint with explicit OS/arch params
  const url = await getJavaDownloadUrl(requiredVersion, serverId);
  const javaZip = path.join(javaDir, 'java.zip');

  log(serverId, 'dim', `Fetching from: ${url}`);
  await downloadFile(url, javaZip, pct => {
    const filled = Math.floor(pct / 5);
    const bar = '█'.repeat(filled) + '░'.repeat(20 - filled);
    emit('console-progress', { serverId, text: `☕ Java ${requiredVersion}  [${bar}] ${pct}%` });
  });

  // Verify the zip actually downloaded
  const zipSize = fs.statSync(javaZip).size;
  log(serverId, 'dim', `Downloaded ${Math.round(zipSize / 1024 / 1024)}MB`);
  if (zipSize < 1024 * 1024) {
    // Too small — probably got an error page instead of a zip
    const content = fs.readFileSync(javaZip, 'utf8').slice(0, 200);
    log(serverId, 'error', `Download seems invalid: ${content}`);
    throw new Error(`Java download failed - file too small (${zipSize} bytes). Check internet connection.`);
  }

  log(serverId, 'info', 'Extracting Java...');
  await extractZip(javaZip, javaDir);

  // Delete the zip immediately to save space
  try { fs.unlinkSync(javaZip); } catch(e) {}

  // Recursively find java.exe anywhere under javaDir
  let javaExe = null;
  const scan = (dir, depth = 0) => {
    if (depth > 8 || javaExe) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch(e) { return; }
    for (const entry of entries) {
      if (javaExe) break;
      const full = path.join(dir, entry.name);
      if (entry.isFile() && entry.name === 'java.exe') {
        javaExe = full;
      } else if (entry.isDirectory()) {
        scan(full, depth + 1);
      }
    }
  };
  scan(javaDir);

  // Last resort: check common Adoptium paths manually
  if (!javaExe) {
    try {
      const topDirs = fs.readdirSync(javaDir, { withFileTypes: true }).filter(e => e.isDirectory());
      log(serverId, 'dim', `Top-level extracted dirs: ${topDirs.map(d => d.name).join(', ')}`);
      for (const dir of topDirs) {
        const candidate = path.join(javaDir, dir.name, 'bin', 'java.exe');
        if (fs.existsSync(candidate)) { javaExe = candidate; break; }
        // Some builds nest one level deeper
        const subDirs = fs.readdirSync(path.join(javaDir, dir.name), { withFileTypes: true }).filter(e => e.isDirectory());
        for (const sub of subDirs) {
          const deep = path.join(javaDir, dir.name, sub.name, 'bin', 'java.exe');
          if (fs.existsSync(deep)) { javaExe = deep; break; }
        }
        if (javaExe) break;
      }
    } catch(e) { log(serverId, 'warn', `Scan error: ${e.message}`); }
  }

  if (!javaExe) {
    throw new Error(`Java ${requiredVersion} extracted but java.exe not found. The Adoptium download may have changed format.`);
  }

  // Save java path on the server record
  if (server) { server.javaExe = javaExe; saveData(); }

  log(serverId, 'success', `✔ Java ${requiredVersion} ready: ${javaExe}`);
  return javaExe;
}

// ── Per-server Java heap ─────────────────────────────────────────────────────
// How much RAM a Minecraft server gets is the setting people most often need to
// change, and the right answer depends entirely on the pack: vanilla is content
// with 2GB, a sixty-mod pack is not.
//
// Forge and NeoForge need a second step. They launch through run.bat, which
// reads its JVM arguments from user_jvm_args.txt and never sees the command
// line Omnex builds — so the heap has to be written into that file as well.
const MC_RAM_MIN_MB     = 512;
const MC_RAM_DEFAULT_MB = 2048;   // what Omnex has always passed; unchanged for servers that never set one
const MC_RAM_STEP_MB    = 512;

const fmtRam = mb => (mb % 1024 === 0 ? (mb / 1024) + 'GB' : mb + 'MB');

// The JVM reserves the whole heap up front, so leave the OS and Omnex room to
// work in. Reserve a fifth, never less than 2GB and never more than 8.
function mcRamLimits() {
  const os = require('os');
  const totalMb = Math.floor(os.totalmem() / (1024 * 1024));
  const reserve = Math.min(8192, Math.max(2048, Math.round(totalMb * 0.2)));
  const maxMb = Math.max(MC_RAM_MIN_MB, Math.floor((totalMb - reserve) / MC_RAM_STEP_MB) * MC_RAM_STEP_MB);
  return { totalMb, minMb: MC_RAM_MIN_MB, maxMb, stepMb: MC_RAM_STEP_MB };
}

const usesJvmArgsFile = server => server.mcType === 'forge' || server.mcType === 'neoforge';
const userJvmArgsPath = server => path.join(server.installDir, 'user_jvm_args.txt');

// Read Forge/NeoForge's file of record rather than assume what is in it: the
// user may have edited it by hand, and that value is what the server really
// runs with.
function readJvmArgsRam(server) {
  let txt;
  try { txt = fs.readFileSync(userJvmArgsPath(server), 'utf8'); } catch (e) { return null; }
  for (const line of txt.split(/\r?\n/)) {
    if (/^\s*#/.test(line)) continue;
    const m = line.match(/-Xmx(\d+)([gGmM])/);
    if (m) return m[2].toLowerCase() === 'g' ? Number(m[1]) * 1024 : Number(m[1]);
  }
  return null;
}

// Replace only the heap arguments, keeping every other line — including the
// file's own comments, which explain the format to anyone who opens it.
function writeJvmArgsRam(server, mb) {
  let lines = [];
  try { lines = fs.readFileSync(userJvmArgsPath(server), 'utf8').split(/\r?\n/); } catch (e) {}
  const kept = lines.filter(l => !/^\s*-Xm[xs]\d/.test(l));
  while (kept.length && !kept[kept.length - 1].trim()) kept.pop();
  kept.push(`-Xmx${mb}M`, `-Xms${Math.min(512, mb)}M`, '');
  fs.writeFileSync(userJvmArgsPath(server), kept.join('\r\n'));
}

// What this server will actually launch with, and where that number came from —
// the UI says so, because "2GB" means something different when it is a value
// the user chose than when it is a JVM default nobody picked.
function serverRamInfo(server) {
  if (Number.isFinite(server.ramMb)) return { mb: server.ramMb, source: 'set' };
  if (usesJvmArgsFile(server) && server.installDir) {
    const fromFile = readJvmArgsRam(server);
    if (fromFile) return { mb: fromFile, source: 'jvmargs' };
    // run.bat with no -Xmx at all: the JVM helps itself to about a quarter of
    // system RAM, which is why a Forge server can quietly balloon.
    const { totalMb } = mcRamLimits();
    return { mb: Math.round(totalMb / 4 / MC_RAM_STEP_MB) * MC_RAM_STEP_MB, source: 'jvmdefault' };
  }
  return { mb: MC_RAM_DEFAULT_MB, source: 'default' };
}

ipcMain.handle('get-server-ram', (e, id) => {
  const server = appData.servers.find(s => s.id === id);
  if (!server) return { ok: false, error: 'Server not found' };
  if (server.game !== 'Minecraft') return { ok: false, error: 'Memory allocation is a Minecraft setting.' };
  return { ok: true, ...serverRamInfo(server), ...mcRamLimits(), mcType: server.mcType || 'vanilla' };
});

ipcMain.handle('set-server-ram', (e, { serverId, mb }) => {
  const server = appData.servers.find(s => s.id === serverId);
  if (!server) return { ok: false, error: 'Server not found' };
  const { minMb, maxMb } = mcRamLimits();
  const want = Math.round(Number(mb) / MC_RAM_STEP_MB) * MC_RAM_STEP_MB;
  if (!Number.isFinite(want) || want < minMb || want > maxMb) {
    return { ok: false, error: `Pick a value between ${fmtRam(minMb)} and ${fmtRam(maxMb)}.` };
  }
  server.ramMb = want;
  if (usesJvmArgsFile(server) && server.installDir) {
    try { writeJvmArgsRam(server, want); }
    catch (err) { return { ok: false, error: 'Could not write user_jvm_args.txt: ' + err.message }; }
  }
  saveData();
  const running = !!serverProcesses[serverId];
  log(serverId, 'info', `Memory set to ${fmtRam(want)}${running ? ' — restart to apply it.' : '.'}`);
  return { ok: true, mb: want, restartNeeded: running };
});


// ── Taskbar badge ─────────────────────────────────────────────────────────────
function updateTaskbarBadge() {
  if (!mainWindow) return;
  const runningCount = Object.keys(serverProcesses).length;
  if (runningCount === 0) {
    mainWindow.setOverlayIcon(null, '');
  } else {
    // Create a small canvas-based badge image
    const { nativeImage } = require('electron');
    const { createCanvas } = (() => { try { return require('canvas'); } catch(e) { return null; } })() || {};
    
    if (createCanvas) {
      const size   = 16;
      const canvas = createCanvas(size, size);
      const ctx    = canvas.getContext('2d');
      ctx.fillStyle = runningCount > 0 ? '#39ff6e' : '#ff3b5c';
      ctx.beginPath();
      ctx.arc(size/2, size/2, size/2, 0, Math.PI*2);
      ctx.fill();
      ctx.fillStyle = '#000';
      ctx.font = 'bold 10px Arial';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(String(runningCount), size/2, size/2);
      const img = nativeImage.createFromDataURL(canvas.toDataURL());
      mainWindow.setOverlayIcon(img, `${runningCount} server${runningCount !== 1 ? 's' : ''} running`);
    } else {
      // Fallback: use app badge count (works on Windows 11)
      try { app.setBadgeCount(runningCount); } catch(e) {}
      mainWindow.setOverlayIcon(null, `${runningCount} running`);
    }
  }
  // Also update title bar
  mainWindow.setTitle(`Omnex${runningCount > 0 ? ` · ${runningCount} running` : ''}`);
}


// ── System Tray ───────────────────────────────────────────────────────────────
let tray = null;

function buildTrayMenu() {
  const { Menu, MenuItem } = require('electron');
  const running = appData.servers.filter(s => serverProcesses[s.id]);
  const stopped = appData.servers.filter(s => !serverProcesses[s.id]);
  const items = [];

  items.push({ label: 'Omnex — Game Server Manager', enabled: false });
  items.push({ type: 'separator' });

  if (appData.servers.length === 0) {
    items.push({ label: 'No servers configured', enabled: false });
  } else {
    if (running.length) {
      items.push({ label: `● ${running.length} server${running.length>1?'s':''} running`, enabled: false });
      running.forEach(s => {
        items.push({
          label: `  ■ ${s.name}`,
          submenu: [
            { label: 'Stop',    click: () => killServer(s.id) },
            { label: 'Restart', click: async () => { await killServer(s.id); setTimeout(() => startServerById(s.id), 2000); } },
          ]
        });
      });
      items.push({ type: 'separator' });
    }
    stopped.forEach(s => {
      items.push({ label: `  ▷ ${s.name}`, click: () => startServerById(s.id) });
    });
    if (stopped.length) items.push({ type: 'separator' });
  }

  items.push({ label: 'Open Omnex', click: () => { mainWindow?.show(); mainWindow?.focus(); } });
  items.push({ label: 'Quit',       click: () => { isQuitting = true; Object.keys(serverProcesses).forEach(killServer); app.quit(); } });

  return Menu.buildFromTemplate(items);
}

function setupTray() {
  const { Tray, nativeImage } = require('electron');
  try {
    const iconPath = path.join(__dirname, 'assets', 'icon.ico');
    const icon = nativeImage.createFromPath(iconPath).resize({ width:16, height:16 });
    tray = new Tray(icon);
    tray.setToolTip('Omnex');
    tray.setContextMenu(buildTrayMenu());
    tray.on('double-click', () => { mainWindow?.show(); mainWindow?.focus(); });
    tray.on('click',        () => tray.setContextMenu(buildTrayMenu()));
    setInterval(() => { try { tray?.setContextMenu(buildTrayMenu()); } catch(e){} }, 5000);
  } catch(e) { console.error('Tray failed:', e.message); }
}

// ── Game definitions ─────────────────────────────────────────────────────────
const GAME_DEFS = {
  'Minecraft':       { type:'minecraft', startExe:'server.jar', useJava:true },
  'CS2':             { type:'steam', serverAppId:'232330', startExe:'srcds.exe',               startArgs:(d,s)=>['-game','cs2','-console','+sv_lan','0','-port',String(s.port||27015)] },
  'Valheim':         { type:'steam', serverAppId:'896660', startExe:'valheim_server.exe',       startArgs:(d,s)=>['-nographics','-batchmode','-name',s.name||'MyServer','-port',String(s.port||2456),'-world','Dedicated','-password','secret','-instpath',d] },
  'Rust':            { type:'steam', serverAppId:'258550', startExe:'RustDedicated.exe',        startArgs:(d,s)=>['-batchmode','+server.port',String(s.port||28015),'+server.maxplayers','50','+rcon.web','1'] },
  'Satisfactory':    { type:'steam', serverAppId:'1690800',startExe:'FactoryServer.exe',        startArgs:(d,s)=>['-Port='+(s.port||15777)] },
  'Project Zomboid': { type:'steam', serverAppId:'380870', startExe:'ProjectZomboidServer.bat', startArgs:(d,s)=>['-port',String(s.port||16261)] },
  'Ark: Survival Evolved': { type:'steam', serverAppId:'376030', startExe:'ShooterGameServer.exe', startArgs:(d,s)=>[`TheIsland?listen?Port=${s.port||7777}?MaxPlayers=20`,'-server','-log'] },
  'Ark: Survival Ascended': { type:'steam', serverAppId:'2430930', startExe:'ArkAscendedServer.exe', startArgs:(d,s)=>{
    const pw = s.rconPassword || 'omnex';
    const map = s.arkMap || 'TheIsland_WP';
    const q = s.queryPort ? `?QueryPort=${s.queryPort}` : '';
    const args = [
      `${map}?listen?Port=${s.port||7777}${q}?RCONEnabled=True?RCONPort=${s.rconPort||27020}?ServerAdminPassword=${pw}`,
      '-server', '-log', `-WinLiveMaxPlayers=${s.maxPlayers||70}`,
    ];
    // Cluster: shared id + shared transfer folder + allow transfers between any maps.
    if (s.clusterId) {
      args.push(`-clusterid=${s.clusterId}`);
      if (s.clusterDir) args.push(`-ClusterDirOverride=${s.clusterDir}`);
      args.push('-NoTransferFromFiltering');
    }
    // CurseForge mods: the server auto-downloads each ID in -mods (order = load order).
    const mods = (s.arkMods || []).filter(m => m && m.id && m.enabled !== false).map(m => m.id).join(',');
    if (mods) args.push(`-mods=${mods}`);
    if (s.noBattlEye) args.push('-NoBattlEye');
    return args;
  } },
  'V Rising':        { type:'steam', serverAppId:'1829350',startExe:'VRisingServer.exe',        startArgs:(d,s)=>['-persistentDataPath','./save-data','-serverName',s.name||'My V Rising Server','-port',String(s.port||9876)] },
  'Terraria':        { type:'steam', serverAppId:'105600', startExe:'TerrariaServer.exe',       startArgs:(d,s)=> s.terrariaType==='tmodloader'
                          ? ['-config', 'serverconfig.txt', '-nosteam']   // relative path = space-safe under shell; -nosteam = standalone (IP) server
                          : ['-config', path.join(d,'serverconfig.txt'), '-port', String(s.port||7777)] },
  '7 Days to Die':   { type:'steam', serverAppId:'294420', startExe:'7DaysToDieServer.exe',     startArgs:(d,s)=>[] },
  'Palworld':        { type:'steam', serverAppId:'2394010',startExe:'PalServer-Win64-Shipping-Cmd.exe', startArgs:(d,s)=>{
    const args = ['-port='+(s.port||8211),'-publicport='+(s.port||8211),'-useperfthreads','-NoAsyncLoadingThread','-UseMultithreadForDS'];
    if (s.showInPublicList) { args.push('-publiclobby'); args.push('EpicApp=PalServer'); }
    return args;
  } },
  'Enshrouded':      { type:'steam', serverAppId:'2278520',startExe:'enshrouded_server.exe',    startArgs:(d,s)=>[] },
  // Arma 3 — app 233780 has NO anonymous license (SteamCMD answers "No subscription"),
  // so this is the one game that needs a real Steam login. Current builds ship a 64-bit
  // exe; altExe covers older/32-bit-only installs on import. -world=empty skips loading
  // a terrain at boot — the mission's own world loads when a mission starts.
  'Arma 3':          { type:'steam_auth', serverAppId:'233780', startExe:'arma3server_x64.exe', altExe:'arma3server.exe',
    startArgs:(d,s)=>{
      const args = ['-port='+(s.port||2302),'-config=server.cfg','-profiles=profiles','-name=omnex','-world=empty'];
      // Server-side mods only. Client-side mods are installed for their keys
      // (see installArmaModKeys) but must NOT be loaded headlessly.
      const mods = (s.armaMods || []).filter(Boolean);
      if (mods.length) args.push('-mod=' + mods.map(m => 'mods\\' + m).join(';'));
      return args;
    } },
  // Arma Reforger — app 1874900 IS downloadable anonymously (unlike Arma 3),
  // so it uses the ordinary steam path. Roughly a 10 GB install.
  'Arma Reforger':   { type:'steam', serverAppId:'1874900', startExe:'ArmaReforgerServer.exe', startArgs:(d,s)=>{
    const args = [
      '-config',  path.join(d, 'configs', 'server.json'),
      '-profile', path.join(d, 'profile'),
      // Uncapped, the server pins a core at thousands of FPS for no benefit.
      '-maxFPS',  String(s.reforgerMaxFPS || 60),
    ];
    if (s.port) args.push('-port', String(s.port));
    return args;
  } },
  'FiveM':           { type:'fivem', startExe:'FXServer.exe', startArgs:(d,s)=>['+exec','server.cfg'] },
  // Farming Simulator 25 — import-only (Giants gates the download behind a separate
  // license; can't be fetched by SteamCMD). Managed via its web admin panel (:8080).
  'Farming Simulator 25': { type:'import', startExe:'dedicatedServer.exe', startArgs:(d,s)=>[], webAdminPort:8080 },
};

// Games where the real server can detach from the process we spawned, so on Stop
// we also kill by image name as a backstop. ONLY for games that run a single
// instance per machine (Palworld is pinned to Steam query port 27015), so this
// can never accidentally kill a second, unrelated server on the same box.
const FORCE_KILL_IMAGES = {
  'Palworld': ['PalServer-Win64-Shipping-Cmd.exe', 'PalServer-Win64-Shipping.exe', 'PalServer.exe'],
};

// ── Data ─────────────────────────────────────────────────────────────────────
function loadData() {
  try { if (fs.existsSync(DATA_FILE)) return JSON.parse(fs.readFileSync(DATA_FILE,'utf8')); } catch(e){}
  return { servers:[], schedules:[] };
}
function saveData() { try { fs.writeFileSync(DATA_FILE, JSON.stringify(appData,null,2)); } catch(e){} }

let appData = loadData();

// Migration: default Palworld servers to community-list enabled unless already set
(function migratePalworldDefaults() {
  let changed = false;
  for (const s of appData.servers || []) {
    if (s.game === 'Palworld' && typeof s.showInPublicList === 'undefined') {
      s.showInPublicList = true;
      changed = true;
    }
  }
  if (changed) saveData();
})();
// Migration: the old "Ark: Survival" entry was actually Survival Evolved — rename
// existing records so they still match GAME_DEFS/config after the display rename.
(function migrateArkNames() {
  let changed = false;
  for (const s of appData.servers || []) {
    if (s.game === 'Ark: Survival') { s.game = 'Ark: Survival Evolved'; changed = true; }
  }
  if (changed) saveData();
})();
// Repair servers mislabelled before NeoForge was a supported type. Omnex could
// not record "neoforge", so a correctly installed NeoForge server had its mcType
// overwritten by a detector that could only answer forge/fabric — and the mod
// browser then searched the wrong loader. The neoforged libraries only exist in a
// real NeoForge install, so this cannot misfire on a genuine Forge/Fabric server.
(function migrateNeoForgeType() {
  let changed = false;
  for (const s of appData.servers || []) {
    if (s.game !== 'Minecraft' || !s.installDir || s.mcType === 'neoforge') continue;
    try {
      if (fs.existsSync(path.join(s.installDir, 'libraries', 'net', 'neoforged'))) { s.mcType = 'neoforge'; changed = true; }
    } catch (e) {}
  }
  if (changed) saveData();
})();
const serverProcesses = {};

// ── Window ────────────────────────────────────────────────────────────────────
let mainWindow;
let isQuitting = false; // true once a real quit is underway, so the close handler stops hiding to tray

// Enforce a single running instance. A second launch focuses the existing
// window and quits — two Omnex instances can never run at once and fight over
// servers.json, PIDs, or each other's server processes.
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      if (!mainWindow.isVisible()) mainWindow.show();
      mainWindow.focus();
    }
  });
}

function createWindow() {
  const isDev = !app.isPackaged;
  mainWindow = new BrowserWindow({
    width: 1280, height: 800,
    minWidth: 900, minHeight: 600,
    frame: false,
    resizable: true,
    maximizable: true,
    minimizable: true,
    fullscreenable: true,
    backgroundColor: '#0a0c10',
    icon: path.join(__dirname, 'assets', 'icon.ico'),
    webPreferences: { nodeIntegration: false, contextIsolation: true, preload: path.join(__dirname,'preload.js') },
  });
  // Enable double-click-to-maximize on frameless windows (macOS-like behavior on Windows)
  mainWindow.on('maximize',   () => mainWindow.webContents.send('window-state', { maximized: true }));
  mainWindow.on('unmaximize', () => mainWindow.webContents.send('window-state', { maximized: false }));
  mainWindow.loadFile(path.join(__dirname,'renderer','index.html'));
  if (isDev) {
    // Open DevTools detached and refocus main window so inputs aren't blocked
    mainWindow.webContents.openDevTools({ mode: 'detach', activate: false });
    setTimeout(() => { mainWindow && mainWindow.focus(); }, 500);

    mainWindow.webContents.on('before-input-event', (event, input) => {
      if (input.control && input.key.toLowerCase() === 'r') {
        mainWindow.webContents.reload();
      }
      if (input.key === 'F12') {
        // Toggle as detached, not docked
        if (mainWindow.webContents.isDevToolsOpened()) {
          mainWindow.webContents.closeDevTools();
        } else {
          mainWindow.webContents.openDevTools({ mode: 'detach', activate: false });
          setTimeout(() => mainWindow.focus(), 300);
        }
      }
    });

    // When DevTools window opens, force focus back to the main window
    mainWindow.webContents.on('devtools-opened', () => {
      setTimeout(() => { mainWindow && mainWindow.focus(); }, 200);
    });
  }
  mainWindow.on('close', e => {
    // Hide to tray on a normal window close — but NOT when a real quit is in
    // progress (tray "Quit", app.quit, etc.), otherwise the app never exits.
    if (!isQuitting && tray && appSettings.minimizeToTray) {
      e.preventDefault();
      mainWindow.hide();
      tray.setContextMenu(buildTrayMenu());
    } else {
      Object.keys(serverProcesses).forEach(killServer);
    }
  });
  mainWindow.on('closed', () => { mainWindow = null; });
}
if (gotSingleInstanceLock) app.whenReady().then(async () => {
  // Let the Map tab embed local map servers (BlueMap/Dynmap) by stripping the
  // frame-blocking header from their http(s) responses. Only affects remote
  // http content — Omnex's own file:// UI is untouched.
  try {
    session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
      if (/^https?:\/\//i.test(details.url || '')) {
        const h = details.responseHeaders || {};
        Object.keys(h).forEach(k => { if (/^x-frame-options$/i.test(k)) delete h[k]; });
        return callback({ responseHeaders: h });
      }
      callback({});
    });
  } catch(e) {}
  // Kill any servers orphaned by a previous session before showing the UI.
  try { await cleanupOrphanedServers(); } catch(e) {}
  createWindow();
  setupTray();
  initAutoUpdater();
  runStartupUpdateCheck();
  logSystemJavaInfo();
  // Connect the Discord control bot if configured (deny-by-default allowlist).
  try { startDiscordBot(); } catch(e) {}
});

app.on('before-quit', () => {
  isQuitting = true; // let the window close handler actually close instead of hiding
  // Stop stats refresh and force-kill running servers so we don't leave orphans.
  statsCacheTime = 0;
  Object.keys(serverProcesses).forEach(id => {
    const proc = serverProcesses[id];
    try {
      if (process.platform === 'win32' && proc?.pid) {
        spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true });
        const srv = appData.servers.find(s => s.id === id);
        const images = (srv && FORCE_KILL_IMAGES[srv.game]) || [];
        if (images.length) {
          const imgArgs = []; images.forEach(img => { imgArgs.push('/IM', img); });
          spawn('taskkill', ['/F', '/T', ...imgArgs], { windowsHide: true });
        }
      } else {
        proc?.kill('SIGTERM');
      }
    } catch(e) {}
  });
  // Shut down the managed MariaDB (if we started it) so it doesn't outlive Omnex.
  try { stopMariadb(); } catch(e) {}
});

async function logSystemJavaInfo() {
  try {
    const result = await new Promise(resolve => {
      const p = spawn('java', ['-version'], { shell: true });
      let out = '';
      p.stderr.on('data', d => out += d.toString());
      p.stdout.on('data', d => out += d.toString());
      p.on('close', () => resolve(out.trim()));
      p.on('error', () => resolve(null));
    });
    if (result) {
      // Get the java executable path
      const which = await new Promise(resolve => {
        const p = spawn('where', ['java'], { shell: true });
        let out = '';
        p.stdout.on('data', d => out += d.toString());
        p.on('close', () => resolve(out.trim()));
        p.on('error', () => resolve('unknown'));
      });
      console.log('[Omnex] System Java detected:');
      console.log('[Omnex] Version:', result.split('\n')[0]);
      console.log('[Omnex] Path:', which.split('\n')[0]);
    } else {
      console.log('[Omnex] No system Java found on PATH');
    }
  } catch(e) {}
}
app.on('window-all-closed', () => { if(process.platform!=='darwin') app.quit(); });

// ── Helpers ───────────────────────────────────────────────────────────────────
function emit(ch, data)          { mainWindow?.webContents.send(ch, data); }
// Per-server Live Console history, so switching servers can replay only that
// server's output instead of clearing the console. Capped as a ring buffer.
const consoleHistory = {};
const CONSOLE_HISTORY_MAX = 800;
// Strip ANSI escape/color sequences (e.g. FXServer emits "\x1b[38;5;83m…")
// so the Live Console shows clean text instead of raw "[38;5;83m" garbage.
const ANSI_RE = /[][[\]()#;?]*(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-PR-TZcf-ntqry=><~]/g;
function stripAnsi(s) { return typeof s === 'string' ? s.replace(ANSI_RE, '') : s; }
function log(id, type, text)     {
  text = stripAnsi(text);
  const ts = new Date().toLocaleTimeString('en-US',{hour12:false});
  if (id != null) {
    const buf = consoleHistory[id] || (consoleHistory[id] = []);
    buf.push({ type, text, ts });
    if (buf.length > CONSOLE_HISTORY_MAX) buf.splice(0, buf.length - CONSOLE_HISTORY_MAX);
  }
  emit('console-line', { serverId:id, type, text, ts });
}

// ── Event Log ──────────────────────────────────────────────────────────────
// A small, PERSISTENT per-server record of notable events — crashes, mass
// disconnects, and system CPU spikes — so rare problems (like everyone getting
// kicked once a day) can be diagnosed after the fact instead of guessing.
const EVENT_LOG_DIR = path.join(USER_DATA, 'event-logs');
const EVENT_LOG_MAX_BYTES = 512 * 1024; // ~500 KB per server, then trimmed from the front
function eventLogPath(serverId) { return path.join(EVENT_LOG_DIR, `${serverId}.log`); }
function logEvent(serverId, type, message) {
  if (!serverId) return;
  try {
    fs.mkdirSync(EVENT_LOG_DIR, { recursive: true });
    const ts = new Date().toLocaleString('en-US', { hour12: false });
    const p  = eventLogPath(serverId);
    fs.appendFileSync(p, `[${ts}] [${type}] ${message}\n`);
    try {
      if (fs.statSync(p).size > EVENT_LOG_MAX_BYTES) {
        fs.writeFileSync(p, fs.readFileSync(p, 'utf8').split('\n').slice(-2000).join('\n'));
      }
    } catch (e) {}
    emit('event-logged', { serverId, type, message, ts });
  } catch (e) {}
}

// Mass-disconnect detection. Palworld is polled (compare counts each cycle);
// Minecraft fires per-player leave events (count them within a short window).
const _lastPlayerCount = {};
function checkPlayerDrop(serverId, count) {
  const prev = _lastPlayerCount[serverId];
  _lastPlayerCount[serverId] = count;
  if (prev == null || count >= prev) return;
  const drop = prev - count;
  // Everyone (or several players) vanishing at once while the server keeps
  // running is the signature of a hang that timed players out.
  if (count === 0 && prev >= 2) logEvent(serverId, 'MASS_DISCONNECT', `all ${prev} players dropped at once (${prev} → 0)`);
  else if (drop >= 3)           logEvent(serverId, 'MASS_DISCONNECT', `${drop} players dropped at once (${prev} → ${count})`);
}
const _leaveWindow = {};
function noteLeave(serverId) {
  const now = Date.now();
  const arr = (_leaveWindow[serverId] || []).filter(t => now - t < 10000);
  arr.push(now);
  _leaveWindow[serverId] = arr;
  if (arr.length >= 3) { logEvent(serverId, 'MASS_DISCONNECT', `${arr.length} players left within 10s`); _leaveWindow[serverId] = []; }
}

// Background CPU-spike watcher. getStats reports SYSTEM-wide CPU, so a spike may
// be another process starving the game server — on a spike we grab the top CPU
// consumers so the log shows WHAT caused it. Hysteresis avoids repeat logging.
let _cpuSpikeActive = false;
const CPU_SPIKE_ON = 90, CPU_SPIKE_OFF = 75;
setInterval(async () => {
  const running = Object.keys(serverProcesses);
  if (!running.length) { _cpuSpikeActive = false; return; }
  let load = 0, memPct = 0;
  try {
    const si = require('systeminformation');
    const [cpu, mem] = await Promise.all([si.currentLoad(), si.mem()]);
    load = Math.round(cpu.currentLoad);
    memPct = Math.round((mem.used / mem.total) * 100);
  } catch (e) { return; }
  if (load >= CPU_SPIKE_ON && !_cpuSpikeActive) {
    _cpuSpikeActive = true;
    let top = '';
    try {
      const si = require('systeminformation');
      const procs = await si.processes();
      const list = (procs.list || []).slice().sort((a, b) => b.cpu - a.cpu).slice(0, 3)
        .map(p => `${p.name} ${Math.round(p.cpu)}%`);
      if (list.length) top = ` — top: ${list.join(', ')}`;
    } catch (e) {}
    const msg = `system CPU ${load}%, RAM ${memPct}%${top}`;
    for (const id of Object.keys(serverProcesses)) logEvent(id, 'CPU_SPIKE', msg);
  } else if (load < CPU_SPIKE_OFF) {
    _cpuSpikeActive = false;
  }
}, 8000);
function setStatus(id, status)   {
  const s=appData.servers.find(s=>s.id===id);
  if(!s) return;
  // Anchor uptime to the moment a server actually goes online, and clear it when
  // it stops — so the renderer shows per-server uptime that survives view switches
  // but always restarts from 0 on a real (re)start. 'online' is only emitted once
  // per launch (right after spawn), so resetting here can't zero a live timer.
  if (status === 'online') { s.startedAt = Date.now(); }
  else if (status === 'offline' || status === 'error') { s.startedAt = null; }
  s.status=status; saveData();
  emit('server-status',{serverId:id,status,startedAt:s.startedAt||null});
}

// ── App self-update (electron-updater with GitHub-link fallback) ───────────────
// autoUpdater downloads latest.yml + the NSIS installer from the GitHub release
// and can install + relaunch in one click. It only works in a packaged build
// whose release was published by electron-builder (so latest.yml exists) and
// whose releases are publicly downloadable. When any of that isn't true we fall
// back to the classic "open the GitHub releases page" flow.
let autoUpdater = null;
let updaterUsable = false;

function initAutoUpdater() {
  if (!app.isPackaged) return; // electron-updater is a no-op / throws in dev
  try {
    ({ autoUpdater } = require('electron-updater'));
  } catch(e) { autoUpdater = null; return; }

  autoUpdater.autoDownload = false;           // wait for the user to click
  autoUpdater.autoInstallOnAppQuit = true;    // if downloaded, finish on next quit
  updaterUsable = true;

  autoUpdater.on('checking-for-update', () => emit('update-status', { status: 'checking' }));
  autoUpdater.on('update-available',   info => emit('update-status', { status: 'available',   version: info?.version }));
  autoUpdater.on('update-not-available', info => emit('update-status', { status: 'none',      version: info?.version }));
  autoUpdater.on('download-progress',  p    => emit('update-status', { status: 'downloading', percent: Math.round(p?.percent || 0) }));
  autoUpdater.on('update-downloaded',  info => emit('update-status', { status: 'downloaded',  version: info?.version }));
  autoUpdater.on('error',              err  => emit('update-status', { status: 'error', error: (err?.message || String(err)) }));
}

// Silent check on launch. If the updater is usable it drives the banner via
// events; otherwise fall back to a plain GitHub API version comparison.
async function runStartupUpdateCheck() {
  if (updaterUsable) { try { await autoUpdater.checkForUpdates(); return; } catch(e) { /* fall through */ } }
  await checkAppUpdateViaGitHub();
}

// Fallback path: compare versions against the latest GitHub release and, if
// newer, tell the renderer to show the manual "download from GitHub" banner.
async function checkAppUpdateViaGitHub() {
  try {
    const data = await fetchJSON('https://api.github.com/repos/KOBRA1325/omnex/releases/latest');
    const latest = data.tag_name?.replace('v','');
    if (latest && latest !== APP_VERSION) {
      emit('app-update-available', { current: APP_VERSION, latest, url: data.html_url });
    }
    return { ok: true, current: APP_VERSION, latest, updateAvailable: !!(latest && latest !== APP_VERSION), url: data.html_url };
  } catch(e) { return { ok: false, current: APP_VERSION, error: e.message }; }
}

// Renderer-triggered check ("Check for updates" button). Returns the mode so the
// renderer knows whether to expect event-driven auto-update or a manual banner.
ipcMain.handle('updater-check', async () => {
  if (updaterUsable) {
    try { await autoUpdater.checkForUpdates(); return { mode: 'auto' }; }
    catch(e) { return { mode: 'manual', ...(await checkAppUpdateViaGitHub()) }; }
  }
  return { mode: 'manual', ...(await checkAppUpdateViaGitHub()) };
});

ipcMain.handle('updater-download', async () => {
  if (!updaterUsable) return { ok: false, error: 'Auto-update not available in this build' };
  try { await autoUpdater.downloadUpdate(); return { ok: true }; }
  catch(e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('updater-install', () => {
  if (!updaterUsable) return { ok: false, error: 'Auto-update not available in this build' };
  // Kill any running servers first so their processes don't block the installer,
  // then quit and relaunch into the new version.
  Object.keys(serverProcesses).forEach(killServer);
  setTimeout(() => { try { autoUpdater.quitAndInstall(); } catch(e) {} }, 500);
  return { ok: true };
});

ipcMain.on('open-release-page', (e, url) => shell.openExternal(url));

ipcMain.on('tray-rebuild', () => { try { tray?.setContextMenu(buildTrayMenu()); } catch(e){} });

// ── Window controls ───────────────────────────────────────────────────────────
ipcMain.on('window-minimize', () => mainWindow?.minimize());
ipcMain.on('window-maximize', () => mainWindow?.isMaximized() ? mainWindow.unmaximize() : mainWindow?.maximize());
ipcMain.on('window-close',    () => mainWindow?.close());

// ── Server data ───────────────────────────────────────────────────────────────
ipcMain.handle('get-servers',   () => appData.servers.map(s => {
  // Backfill a missing Minecraft executable (e.g. Fabric/Paper servers imported
  // before jar auto-detection) so Start isn't stuck disabled.
  if (s.game === 'Minecraft' && !s.execPath && s.installDir) {
    const jar = findMinecraftJar(s.installDir);
    if (jar) { s.execPath = jar; saveData(); }
  }
  const online = !!serverProcesses[s.id];
  return { ...s, status: online ? 'online' : 'offline', startedAt: online ? (s.startedAt || null) : null };
}));
// ── Server organization (groups + manual order) ────────────────────────────────
ipcMain.handle('get-server-groups', () => appData.serverGroups || []);
// One call applies the whole layout the renderer computed: group list (order +
// names + collapsed) and each server's groupId + order.
ipcMain.handle('save-server-layout', (e, { groups, order }) => {
  if (Array.isArray(groups)) appData.serverGroups = groups.map(g => ({ id: String(g.id), name: String(g.name || 'Group').slice(0, 40), collapsed: !!g.collapsed }));
  if (Array.isArray(order)) {
    const byId = new Map(order.map(o => [o.id, o]));
    for (const s of appData.servers) { const o = byId.get(s.id); if (o) { s.groupId = o.groupId || ''; s.order = Number(o.order) || 0; } }
  }
  saveData();
  return { ok: true };
});

// Replay a server's buffered console output (used when switching servers).
ipcMain.handle('get-console', (e, id) => consoleHistory[id] || []);
// Replay a server's activity feed (joins/leaves/deaths/advancements/chat).
ipcMain.handle('get-activity', (e, id) => activityHistory[id] || []);
// Clear a server's buffered console so "Clear console" stays cleared on switch-back.
ipcMain.handle('clear-console', (e, id) => { if (id != null) consoleHistory[id] = []; return true; });
// Event log: read (last 500 lines), open the file, or clear it.
ipcMain.handle('get-event-log', (e, id) => {
  try { return fs.readFileSync(eventLogPath(id), 'utf8').split('\n').filter(Boolean).slice(-500).join('\n'); }
  catch { return ''; }
});
ipcMain.handle('open-event-log', (e, id) => {
  try {
    fs.mkdirSync(EVENT_LOG_DIR, { recursive: true });
    const p = eventLogPath(id);
    if (!fs.existsSync(p)) fs.writeFileSync(p, '');
    shell.openPath(p); return true;
  } catch { return false; }
});
ipcMain.handle('clear-event-log', (e, id) => { try { fs.writeFileSync(eventLogPath(id), ''); } catch(e){} return true; });
ipcMain.handle('get-schedules', () => appData.schedules);
ipcMain.handle('get-app-version', () => APP_VERSION);

async function removeServerById(id) {
  if (serverProcesses[id]) await killServer(id);
  const srv = appData.servers.find(s=>s.id===id);
  if (srv) {
    // SAFETY: only ever delete a folder that lives inside Omnex's own SERVERS_DIR.
    // Imports are now COPIED into SERVERS_DIR, so this deletes Omnex's copy and
    // never the user's original. Any server whose folder is outside SERVERS_DIR —
    // e.g. a legacy in-place import from an older version — is left fully untouched.
    const dir = srv.installDir ? path.resolve(srv.installDir) : '';
    const serversRoot = path.resolve(SERVERS_DIR);
    const insideServersDir = dir && (dir === serversRoot || dir.startsWith(serversRoot + path.sep));
    if (insideServersDir && fs.existsSync(dir)) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch(e) {}
    }
  }
  appData.servers = appData.servers.filter(s=>s.id!==id);
  delete consoleHistory[id];
  delete activityHistory[id]; delete _lastActivity[id];
  try { fs.rmSync(eventLogPath(id), { force: true }); } catch(e) {}
  saveData();
  emit('server-removed', { serverId: id });
  return true;
}
ipcMain.handle('remove-server', async (e, id) => removeServerById(id));

ipcMain.handle('save-schedule',   (e,s)  => { const i=appData.schedules.findIndex(x=>x.id===s.id); if(i>=0) appData.schedules[i]=s; else appData.schedules.push({...s,id:`sched_${Date.now()}`}); saveData(); return appData.schedules; });
ipcMain.handle('toggle-schedule', (e,id) => { const s=appData.schedules.find(s=>s.id===id); if(s){s.active=!s.active; saveData();} return appData.schedules; });
ipcMain.handle('delete-schedule', (e,id) => { appData.schedules=appData.schedules.filter(s=>s.id!==id); saveData(); return appData.schedules; });

// ── Minecraft version/type fetching ──────────────────────────────────────────
// Compare two "1.x.y" version strings, newest first.
// Minecraft dropped the leading "1." in 2026: 1.21.11 was followed by 26.1, so
// filtering version lists on startsWith('1.') hid the entire 26.x line. A release
// id is plain dot-separated numbers in either shape, and testing for that also
// rejects the snapshots, pre-releases and release candidates that sit alongside
// them in the Mojang, Paper and Fabric feeds — 26.3-rc-3, 1.21.2-pre1, 23w13a.
const isMcRelease = v => /^\d+(\.\d+)*$/.test(String(v).trim());

function cmpMcVersionDesc(a, b) {
  const pa = String(a).split('.').map(n => parseInt(n, 10) || 0);
  const pb = String(b).split('.').map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) { const d = (pb[i] || 0) - (pa[i] || 0); if (d) return d; }
  return 0;
}
ipcMain.handle('get-minecraft-versions', async () => {
  try {
    const manifest = await fetchJSON('https://launchermeta.mojang.com/mc/game/version_manifest.json');
    // Releases only — no snapshots or non-standard ids. Mojang lists newest first.
    const releases = manifest.versions
      .filter(v => v.type === 'release' && isMcRelease(v.id))
      .map(v => v.id);
    return { ok:true, versions: releases };
  } catch(e) { return { ok:false, versions:[] }; }
});

ipcMain.handle('get-paper-versions', async () => {
  try {
    // PaperMC v2 API is retired (410 Gone) — use the v3 "fill" API.
    const data = await fetchJSON('https://fill.papermc.io/v3/projects/paper');
    const all = [];
    for (const arr of Object.values(data.versions || {})) {
      for (const v of (arr || [])) if (isMcRelease(v)) all.push(v);
    }
    all.sort(cmpMcVersionDesc);
    return { ok:true, versions: all };
  } catch(e) { return { ok:false, versions:[] }; }
});

ipcMain.handle('get-forge-versions', async () => {
  try {
    const data = await fetchJSON('https://files.minecraftforge.net/net/minecraftforge/forge/promotions_slim.json');
    const versions = [...new Set(Object.keys(data.promos || {}).map(k => k.replace(/-(latest|recommended)$/i, '')))]
      .filter(isMcRelease);
    versions.sort(cmpMcVersionDesc);
    return { ok:true, versions };
  } catch(e) { return { ok:false, versions:[] }; }
});

ipcMain.handle('get-fabric-versions', async () => {
  try {
    const data = await fetchJSON('https://meta.fabricmc.net/v2/versions/game');
    const stable = data.filter(v=>v.stable).map(v=>v.version);
    return { ok:true, versions: stable };
  } catch(e) { return { ok:false, versions:[] }; }
});

// ── INSTALL ───────────────────────────────────────────────────────────────────

// Turn a user-provided server name into a safe folder name (Windows/macOS/Linux compatible)
function sanitizeFolderName(name) {
  if (!name || typeof name !== 'string') return 'server';
  let safe = name
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '')  // strip forbidden chars
    .replace(/\s+/g, '_')                    // spaces → underscores
    .replace(/_+/g, '_')                     // collapse multi underscores
    .replace(/^[._]+|[._]+$/g, '')           // trim leading/trailing dots+underscores
    .slice(0, 60);                           // keep it reasonable
  // Reserved Windows names
  const reserved = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;
  if (!safe || reserved.test(safe)) safe = `server_${safe || Date.now()}`;
  return safe;
}
// Guarantee the folder is unique inside SERVERS_DIR by appending _2, _3, etc. if needed
function uniqueInstallDir(baseName) {
  let candidate = path.join(SERVERS_DIR, baseName);
  if (!fs.existsSync(candidate)) return { dir: candidate, folder: baseName };
  let n = 2;
  while (n < 1000) {
    const attempt = `${baseName}_${n}`;
    const dir = path.join(SERVERS_DIR, attempt);
    if (!fs.existsSync(dir)) return { dir, folder: attempt };
    n++;
  }
  // Fallback if something is very wrong: append timestamp
  const fallback = `${baseName}_${Date.now()}`;
  return { dir: path.join(SERVERS_DIR, fallback), folder: fallback };
}

async function createAndInstallServer(config) {
  const id = `srv_${Date.now()}`;
  const folderBase = sanitizeFolderName(config.name);
  const { dir: installDir } = uniqueInstallDir(folderBase);
  fs.mkdirSync(installDir, { recursive:true });

  const server = { id, name:config.name, game:config.game, icon:config.icon, fallback:config.fallback, port:config.port, installDir, status:'installing', mcType:config.mcType, mcVersion:config.mcVersion, terrariaType:config.terrariaType, steamPass:config.steamPass };
  if (config.password) server.password = config.password; // best-effort; applied by config sync where supported
  // ARK: Survival Ascended cluster/map fields (set by the cluster wizard).
  for (const k of ['arkMap','clusterId','clusterDir','rconPort','queryPort','groupId','order','arkClusterTransfers']) {
    if (config[k] !== undefined) server[k] = config[k];
  }
  // Palworld: default to showing in community server list (users can toggle off in config)
  if (config.game === 'Palworld') server.showInPublicList = true;
  appData.servers.push(server);
  saveData();
  emit('server-added', server);

  try {
    await runInstall(id, server, config);
    setStatus(id, 'offline');
    log(id,'success',`✔ ${config.game} server installed successfully!`);
    log(id,'warn','Press ▶ Start to launch your server.');
    emit('install-complete', { serverId:id });
    return { ok:true, serverId:id };
  } catch(err) {
    setStatus(id, 'error');
    log(id,'error',`Install failed: ${err.message}`);
    emit('install-error', { serverId:id, error:err.message });
    return { ok:false, error:err.message };
  }
}
ipcMain.handle('install-server', async (e, config) => createAndInstallServer(config));

// ── ARK: Survival Ascended cluster wizard ───────────────────────────────────────
// Creates one ASA server per selected map, all sharing a cluster id + a shared
// transfer folder + NoTransferFromFiltering, on auto-assigned unique ports, grouped
// together in the sidebar, with cross-map transfers enabled. Installs run in the
// background (one at a time — SteamCMD doesn't like parallel).
// The official ASA maps and the level names the server launches with. Taken
// from the ARK wiki's server configuration table rather than guessed: a wrong
// name here is a server that will not boot.
// Club ARK (BobsMissions_WP) is left out on purpose — it is the minigame hub
// players travel to, not a map you host a survival server on.
const ARK_MAP_DISPLAY = {
  'TheIsland_WP':'The Island', 'ScorchedEarth_WP':'Scorched Earth', 'TheCenter_WP':'The Center',
  'Aberration_WP':'Aberration', 'Extinction_WP':'Extinction', 'Ragnarok_WP':'Ragnarok',
  'Valguero_WP':'Valguero', 'Genesis_WP':'Genesis: Part 1', 'Astraeos_WP':'Astraeos',
  'LostColony_WP':'Lost Colony', 'Dragontopia_WP':'Dragontopia',
};
ipcMain.handle('create-ark-cluster', async (e, { name, maps, basePort } = {}) => {
  const clusterName = String(name || '').trim();
  if (!clusterName) return { ok: false, error: 'Enter a cluster name.' };
  const mapList = (Array.isArray(maps) ? maps : []).filter(Boolean);
  if (mapList.length < 2) return { ok: false, error: 'Pick at least 2 maps for a cluster.' };
  const clusterId = (clusterName.replace(/[^A-Za-z0-9]/g, '') || ('cluster' + Date.now())).slice(0, 32);
  const clusterDir = path.join(USER_DATA, 'clusters', clusterId);
  try { fs.mkdirSync(clusterDir, { recursive: true }); } catch (err) {}
  // Group them in the sidebar.
  const groupId = 'g' + Date.now().toString(36);
  appData.serverGroups = appData.serverGroups || [];
  appData.serverGroups.push({ id: groupId, name: clusterName, collapsed: false });
  saveData();
  const gport = parseInt(basePort, 10) || 7777;
  const configs = mapList.map((wp, i) => ({
    name: `${clusterName} - ${ARK_MAP_DISPLAY[wp] || String(wp).replace('_WP','')}`,
    game: 'Ark: Survival Ascended', fallback: '🦖',
    port: gport + i * 2, queryPort: 27015 + i, rconPort: 27020 + i,
    arkMap: wp, clusterId, clusterDir, groupId, order: i, arkClusterTransfers: true,
  }));
  // Fire off installs sequentially in the background; return immediately.
  (async () => { for (const cfg of configs) { try { await createAndInstallServer(cfg); } catch (err) {} } })();
  return { ok: true, count: configs.length, clusterId, clusterDir };
});

// ── UPDATE SERVER ─────────────────────────────────────────────────────────────
ipcMain.handle('update-server', async (e, id) => {
  const server = appData.servers.find(s=>s.id===id);
  if (!server) return { ok:false, error:'Server not found' };
  if (serverProcesses[id]) return { ok:false, error:'Stop the server before updating.' };

  setStatus(id, 'updating');
  log(id,'warn',`Updating ${server.name}...`);

  try {
    await runInstall(id, server, { ...server, update:true });
    setStatus(id,'offline');
    log(id,'success',`✔ ${server.name} updated successfully!`);
    emit('install-complete', { serverId:id });
    return { ok:true };
  } catch(err) {
    setStatus(id,'offline');
    log(id,'error',`Update failed: ${err.message}`);
    emit('install-error', { serverId:id, error:err.message });
    return { ok:false, error:err.message };
  }
});

async function runInstall(id, server, config) {
  const def = GAME_DEFS[server.game];
  if (!def) throw new Error('Unknown game');

  if (server.game === 'Terraria' && server.terrariaType === 'tmodloader') {
    // tModLoader's Steam app (1281930) needs a licensed account — anonymous SteamCMD
    // "succeeds" with 0 bytes. So grab the official GitHub release zip instead (no
    // account needed), the same way vanilla Terraria uses terraria.org.
    const launcher = await installTModLoader(id, server.installDir);
    server.execPath = launcher; // .bat — launched via shell with startArgs (see GAME_DEFS/startServerById)
    server.args     = '';
    syncServerConfig(id, server, /* isInstall */ true); // serverconfig.txt (world/port/etc.)
    log(id, 'success', '✔ tModLoader dedicated server installed. Add mods from the Mods panel.');
  } else if (server.game === 'FiveM') {
    // FiveM FXServer — direct downloads from Cfx.re (no Steam / account needed).
    await installFiveM(id, server.installDir, config);
  } else if (server.game === 'Terraria') {
    // Fresh install from terraria.org (SteamCMD can't fetch Terraria anonymously).
    await installTerraria(id, server.installDir, config);
    server.execPath = path.join(server.installDir, 'TerrariaServer.exe');
    server.args     = '';
    syncServerConfig(id, server, /* isInstall */ true); // creates serverconfig.txt + world
  } else if (def.type === 'steam' || def.type === 'steam_auth') {
    await ensureSteamCmd(id);
    // Provision the Visual C++ runtime that Steam servers need to launch.
    await ensureVCRedist(id);

    // Prepare Steam login (only for games that require an account).
    let username = '', password = '';
    if (def.type === 'steam_auth') {
      const creds = loadSteamCreds();
      username = creds.username || '';
      password = creds.password || '';
      if (!username || !password) {
        emit('install-needs-auth', { serverId: id });
        throw new Error('Steam account not connected. Go to Settings → Connections to connect your Steam account.');
      }
      log(id, 'info', `Using Steam account: ${username}`);
    }

    // Run SteamCMD, retrying if the server exe never appears. SteamCMD frequently
    // self-updates on the first run and doesn't finish the app download in one
    // pass (leaving a partial folder), so a second/third pass resumes and completes
    // it. Real auth errors reject and break out of the loop without retrying.
    const MAX_STEAM_ATTEMPTS = 3;
    let exePath = '';
    for (let attempt = 1; attempt <= MAX_STEAM_ATTEMPTS; attempt++) {
      if (attempt > 1) log(id, 'warn', `⚠ SteamCMD didn't finish the download — retrying (attempt ${attempt}/${MAX_STEAM_ATTEMPTS})...`);
      if (def.type === 'steam_auth') {
        await installViaSteamCmdAuth(id, server.installDir, def.serverAppId, server.game, username, password, '');
      } else {
        await installViaSteamCmd(id, server.installDir, def.serverAppId, server.game);
      }
      exePath = findExe(server.installDir, def.startExe) || (def.altExe ? findExe(server.installDir, def.altExe) : '');
      if (exePath) break;
    }
    if (def.type === 'steam_auth') delete server.steamPass; // clear stored password

    server.execPath = exePath || '';
    // Don't bake args at install time - regenerate them at start time so port changes apply
    server.args     = '';

    // Sync user's chosen name and port to per-game config files
    if (exePath) syncServerConfig(id, server, /* isInstall */ true);

    // CRITICAL: verify the install actually worked
    if (!exePath) {
      // Look for what's actually in the install dir
      let contents = [];
      try { contents = fs.readdirSync(server.installDir); } catch(e) {}
      log(id, 'error', `❌ Install completed but ${def.startExe} not found in ${server.installDir}`);
      log(id, 'error', `   Folder contents: ${contents.length > 0 ? contents.join(', ') : '(empty)'}`);
      log(id, 'error', `   SteamCMD did not finish downloading after ${MAX_STEAM_ATTEMPTS} attempts. Check disk space, antivirus, or Steam Guard / credentials, then try again.`);
      throw new Error(`${def.startExe} not found after install - SteamCMD did not actually download the files`);
    } else {
      log(id, 'success', `✔ Found ${def.startExe} at ${exePath}`);
    }

  } else if (def.type === 'minecraft') {
    await installMinecraft(id, server.installDir, config);
    // Forge and NeoForge (1.17+) have no runnable jar at all — their installers
    // leave a run script that builds the module path. installForge/installNeoForge
    // already point execPath at it, and hardcoding server.jar here clobbered that,
    // so every Forge/NeoForge server started by trying to run a jar that does not
    // exist ('Unable to access jarfile ... server.jar'). Prefer the run script for
    // those loaders, and never trust findMinecraftJar to pick it: a NeoForge folder
    // also contains the vanilla minecraft_server jar, which would launch unmodded.
    const mcType = config.mcType || 'vanilla';
    const runScript = ['run.bat', 'run.sh']
      .map(f => path.join(server.installDir, f))
      .find(f => fs.existsSync(f));
    server.execPath = ((mcType === 'forge' || mcType === 'neoforge') && runScript)
      || findMinecraftJar(server.installDir)
      || path.join(server.installDir, 'server.jar');
    server.useShell = /\.(bat|cmd|sh)$/i.test(server.execPath);
  }
  saveData();
}


function installViaSteamCmdAuth(serverId, installDir, appId, gameName, username, password, steamGuardCode) {
  return new Promise((resolve, reject) => {
    log(serverId, 'info', `Installing ${gameName} (App ${appId}) — requires Steam login...`);

    // Always pass password if we have it - cache detection is unreliable
    if (steamGuardCode) {
      log(serverId, 'success', `🔐 Using Steam Guard code: ${steamGuardCode}`);
    }
    log(serverId, 'info', `🔐 Logging in as ${username}...`);

    // Write commands to a script file
    const scriptPath = path.join(STEAMCMD_DIR, `install_${serverId}.txt`);
    const scriptLines = [];
    scriptLines.push(`@ShutdownOnFailedCommand 1`);
    scriptLines.push(`force_install_dir "${installDir}"`);

    // Always pass the password if we have it - SteamCMD will use cache if valid,
    // or use the password as fallback. Without password, @NoPromptForPassword causes failure.
    if (steamGuardCode) scriptLines.push(`set_steam_guard_code ${steamGuardCode}`);
    if (password) {
      log(serverId, 'info', '🔐 Logging in (will use cached session if available)');
      scriptLines.push(`login ${username} ${password}`);
    } else {
      log(serverId, 'warn', '⚠ No password available - trying cache-only login');
      scriptLines.push(`login ${username}`);
    }
    scriptLines.push(`app_update ${appId} validate`);
    scriptLines.push(`quit`);
    fs.writeFileSync(scriptPath, scriptLines.join('\n'));

    log(serverId, 'info', `🔧 SteamCMD script: ${scriptPath}`);
    log(serverId, 'info', `🔧 SteamCMD exists: ${fs.existsSync(STEAMCMD_EXE)}`);

    let proc;
    try {
      proc = spawn(STEAMCMD_EXE, [`+runscript`, scriptPath], { cwd: STEAMCMD_DIR, windowsHide: true });
      log(serverId, 'success', `✔ SteamCMD process spawned (PID: ${proc.pid})`);
    } catch(err) {
      log(serverId, 'error', `❌ Failed to spawn SteamCMD: ${err.message}`);
      reject(err);
      return;
    }

    // Clean up script file when done
    const cleanupScript = () => {
      try { fs.unlinkSync(scriptPath); } catch(e) {}
    };

    let installPct = -1;
    let lastOutputTime = Date.now();
    let heartbeatCount = 0;
    let output = '';

    // Heartbeat: if no output for 15s, tell the user we are still working
    const heartbeat = setInterval(() => {
      const silentMs = Date.now() - lastOutputTime;
      if (silentMs > 15000) {
        heartbeatCount++;
        if (heartbeatCount === 1) {
          log(serverId, 'info', '⏳ SteamCMD is working silently (this is normal for the first install). The first download can take 10+ minutes...');
        } else if (heartbeatCount === 4) {
          log(serverId, 'warn', '⚠ SteamCMD has been silent for over a minute. If this persists, try cancelling and trying again.');
        } else if (heartbeatCount === 12) {
          log(serverId, 'error', '⚠ SteamCMD appears stuck. You can stop it manually via Task Manager and try again.');
        }
        lastOutputTime = Date.now(); // reset so we don\'t spam
      }
    }, 5000);

    proc.on('close', (code, signal) => {
      clearInterval(heartbeat);
      cleanupScript();
      log(serverId, 'info', `🔧 SteamCMD closed - code: ${code}, signal: ${signal}`);
    });
    proc.on('error', (err) => {
      clearInterval(heartbeat);
      log(serverId, 'error', `❌ SteamCMD error event: ${err.message}`);
    });
    proc.on('exit', (code, signal) => {
      log(serverId, 'info', `🔧 SteamCMD exited - code: ${code}, signal: ${signal}`);
    });
    proc.stderr.on('data', d => {
      const text = d.toString().trim();
      if (text) log(serverId, 'warn', `[stderr] ${text}`);
    });
    proc.stdout.on('data', d => {
      lastOutputTime = Date.now();
      const text = d.toString();
      output += text;
      text.split('\n').filter(l => l.trim()).forEach(line => {
        const t = line.toLowerCase();

        // QR code URL
        const qrMatch = line.match(/https?:\/\/s\.team\/[^\s]+/);
        if (qrMatch) {
          log(serverId, 'info', '📱 Scan QR code in Steam Mobile app to authorize');
          emit('steam-qr-code', { serverId, url: qrMatch[0] });
          return;
        }

        // SteamCMD "Update state ... downloading, progress: XX.XX (bytes / total)"
        const updateStateMatch = line.match(/progress:\s*([\d.]+)\s*\(\s*(\d+)\s*\/\s*(\d+)\s*\)/i);
        if (updateStateMatch) {
          const pct = Math.floor(parseFloat(updateStateMatch[1]));
          const downloaded = parseInt(updateStateMatch[2]);
          const total = parseInt(updateStateMatch[3]);
          if (pct !== installPct) {
            installPct = pct;
            const filled = Math.floor(pct / 5);
            const bar = '█'.repeat(filled) + '░'.repeat(20 - filled);
            const dlMb = (downloaded / 1048576).toFixed(0);
            const totalMb = (total / 1048576).toFixed(0);
            emit('console-progress', { serverId, text: `⬇  ${gameName}  [${bar}] ${pct}%  (${dlMb}/${totalMb} MB)` });
            if (pct === 0)   log(serverId, 'info',    `⬇  Starting download: ${gameName} (${totalMb} MB total)`);
            if (pct === 100) log(serverId, 'success', `✔  Download complete: ${gameName}`);
          }
          return;
        }

        // Skip noisy Update state lines that don't have progress info
        if (line.match(/Update state \(0x[0-9a-f]+\)/i)) {
          // Capture verifying/preallocating states for progress bar
          if (t.includes('verifying')) emit('console-progress', { serverId, text: `🔍 Verifying ${gameName}...` });
          else if (t.includes('preallocating')) emit('console-progress', { serverId, text: `📦 Preparing files for ${gameName}...` });
          else if (t.includes('committing')) emit('console-progress', { serverId, text: `💾 Finalizing ${gameName}...` });
          return;
        }

        // SteamCMD bracketed [XX%] progress
        const pctMatch = line.match(/\[\s*(\d+)%\]/);
        if (pctMatch) {
          const pct = parseInt(pctMatch[1]);
          if (pct !== installPct) {
            installPct = pct;
            const filled = Math.floor(pct / 5);
            const bar = '█'.repeat(filled) + '░'.repeat(20 - filled);
            emit('console-progress', { serverId, text: `⬇  Installing ${gameName}  [${bar}] ${pct}%` });
            if (pct === 0)   log(serverId, 'info',    `⬇  Starting download: ${gameName}`);
            if (pct === 100) log(serverId, 'success', `✔  Download complete: ${gameName}`);
          }
          return;
        }

        // Auth/Guard
        if (t.includes('waiting') || t.includes('guard') || t.includes('confirm') || t.includes('two-factor')) {
          log(serverId, 'warn', `🔐 ${line.trim()}`); return;
        }
        if (t.includes('logged in') || t.includes('steam public')) {
          log(serverId, 'success', `✔ ${line.trim()}`); return;
        }
        if (t.includes('fully installed') || (t.includes('success') && t.includes('app'))) {
          log(serverId, 'success', `✔ ${line.trim()}`); return;
        }
        // Hide harmless SteamCMD cosmetic warnings
        if (t.includes('ilocalize::addfile') || t.includes('steambootstrapper')) return;
        if (t.includes('error') || t.includes('failed') || t.includes('timeout')) {
          log(serverId, 'error', line.trim()); return;
        }
        // Filter out noisy verify/check lines but keep meaningful ones
        if (t.includes('verif') || t.includes('checking')) {
          return; // hide these - the progress bar already shows what's happening
        }
        if (t.includes('updat') && !t.includes('error')) {
          return; // hide noisy update state messages
        }
        if (line.trim()) log(serverId, 'dim', line.trim());
      });
    });
    proc.on('close', code => {
      if (code === 0 || code === 7) {
        resolve();
      } else {
        // SteamCMD block-buffers stdout when it isn't attached to a console, so a
        // 'confirm this login on your phone' prompt only reaches us in the flush at
        // exit — long after SteamCMD gave up waiting. Nothing we can read in time,
        // so say plainly what happened and point at the visible-window login, which
        // shows the prompt while it is still live.
        if (/wait(ing)? for confirmation timed out|timed out waiting for confirmation/i.test(output)) {
          log(serverId, 'error', '🔐 Steam asked you to approve this login in the Steam Mobile app, but the request expired before it was confirmed.');
          log(serverId, 'info',  '→ Settings → Connections → Approve in Steam window. Approve the prompt there, then start this install again.');
          emit('install-needs-auth', { serverId });
          reject(new Error('Steam Guard confirmation timed out — approve the login in a Steam window (Settings → Connections), then retry'));
        } else if (output.includes('Two-factor code mismatch') || output.includes('Invalid Login Auth Code')) {
          // Clear the expired guard code
          const existing = loadSteamCreds();
          if (existing.steamGuardCode) {
            saveSteamCreds(existing.username, existing.password, '');
            log(serverId, 'warn', '🔐 Saved Steam Guard code is expired (one-time use). Get a fresh code from Steam Mobile app and reconnect in Settings.');
          }
          emit('install-needs-auth', { serverId });
          reject(new Error('Steam Guard code expired - reconnect in Settings → Connections with a fresh code'));
        } else if (output.includes('Invalid Password')) {
          reject(new Error('Invalid Steam password - check Settings → Connections'));
        } else if (output.includes('Rate Limit')) {
          reject(new Error('Steam rate limit hit - wait 5-10 minutes and try again'));
        } else {
          reject(new Error(`SteamCMD exited ${code}`));
        }
      }
    });
    proc.on('error', reject);
  });
}

// Palworld default settings template — bundled so we never depend on the game shipping one.
// Values here are Palworld's own defaults. User's port/name get patched in on install.
const PALWORLD_DEFAULT_INI = `[/Script/Pal.PalGameWorldSettings]
OptionSettings=(Difficulty=None,DayTimeSpeedRate=1.000000,NightTimeSpeedRate=1.000000,ExpRate=1.000000,PalCaptureRate=1.000000,PalSpawnNumRate=1.000000,PalDamageRateAttack=1.000000,PalDamageRateDefense=1.000000,PlayerDamageRateAttack=1.000000,PlayerDamageRateDefense=1.000000,PlayerStomachDecreaceRate=1.000000,PlayerStaminaDecreaceRate=1.000000,PlayerAutoHPRegeneRate=1.000000,PlayerAutoHpRegeneRateInSleep=1.000000,PalStomachDecreaceRate=1.000000,PalStaminaDecreaceRate=1.000000,PalAutoHPRegeneRate=1.000000,PalAutoHPRegeneRateInSleep=1.000000,BuildObjectDamageRate=1.000000,BuildObjectDeteriorationDamageRate=1.000000,CollectionDropRate=1.000000,CollectionObjectHpRate=1.000000,CollectionObjectRespawnSpeedRate=1.000000,EnemyDropItemRate=1.000000,DeathPenalty=All,bEnablePlayerToPlayerDamage=False,bEnableFriendlyFire=False,bEnableInvaderEnemy=True,bActiveUNKO=False,bEnableAimAssistPad=True,bEnableAimAssistKeyboard=False,DropItemMaxNum=3000,DropItemMaxNum_UNKO=100,BaseCampMaxNum=128,BaseCampWorkerMaxNum=15,DropItemAliveMaxHours=1.000000,bAutoResetGuildNoOnlinePlayers=False,AutoResetGuildTimeNoOnlinePlayers=72.000000,GuildPlayerMaxNum=20,PalEggDefaultHatchingTime=72.000000,WorkSpeedRate=1.000000,bIsMultiplay=False,bIsPvP=False,bHardcore=False,bCanPickupOtherGuildDeathPenaltyDrop=False,bEnableNonLoginPenalty=True,bEnableFastTravel=True,bIsStartLocationSelectByMap=True,bExistPlayerAfterLogout=False,bEnableDefenseOtherGuildPlayer=False,CoopPlayerMaxNum=4,ServerPlayerMaxNum=32,ServerName="My Palworld Server",ServerDescription="",AdminPassword="",ServerPassword="",PublicPort=8211,PublicIP="",RCONEnabled=False,RCONPort=25575,Region="",bUseAuth=True,BanListURL="https://api.palworldgame.com/api/banlist.txt",AutoSaveSpan=30.000000)
`;

// Find an existing Terraria world (.wld) inside an install so an imported server
// reuses the player's world instead of auto-generating a blank one.
function findTerrariaWorld(dir) {
  for (const sub of ['Worlds', '.']) {
    const d = path.join(dir, sub);
    try {
      const wld = fs.readdirSync(d).find(f => f.toLowerCase().endsWith('.wld'));
      if (wld) return path.join(d, wld);
    } catch (e) {}
  }
  return '';
}

// ── Server config sync: applies user's chosen name/port to per-game config files ──
// Called on install (create configs) and start (in case user changed name/port).
// Non-fatal - logs warnings if config file doesn't exist yet.
function syncServerConfig(serverId, server, isInstall = false) {
  if (!server || !server.installDir) return;
  const gameName = server.name || 'My Server';
  const port = server.port || 0;

  try {
    if (server.game === 'Palworld') {
      const cfgDir = path.join(server.installDir, 'Pal', 'Saved', 'Config', 'WindowsServer');
      const iniPath = path.join(cfgDir, 'PalWorldSettings.ini');
      const defaultIniPath = path.join(server.installDir, 'DefaultPalWorldSettings.ini');
      let ini = '';
      if (fs.existsSync(iniPath)) {
        ini = fs.readFileSync(iniPath, 'utf8');
      } else if (fs.existsSync(defaultIniPath)) {
        ini = fs.readFileSync(defaultIniPath, 'utf8');
      } else {
        // Neither user config nor bundled default present - use our embedded template
        ini = PALWORLD_DEFAULT_INI;
        if (isInstall) log(serverId, 'dim', 'Palworld defaults not shipped by SteamCMD, using bundled template.');
      }
      // Ensure the config directory exists before writing
      fs.mkdirSync(cfgDir, { recursive: true });
      if (ini) {
        // Sync port
        if (port) {
          if (ini.includes('PublicPort=')) ini = ini.replace(/PublicPort=\d+/, `PublicPort=${port}`);
          else if (ini.includes('OptionSettings=(')) ini = ini.replace(/OptionSettings=\(/, `OptionSettings=(PublicPort=${port},`);
        }
        // Sync server name
        const escapedName = gameName.replace(/"/g, '');
        if (ini.match(/ServerName="[^"]*"/)) {
          ini = ini.replace(/ServerName="[^"]*"/, `ServerName="${escapedName}"`);
        } else if (ini.includes('OptionSettings=(')) {
          ini = ini.replace(/OptionSettings=\(/, `OptionSettings=(ServerName="${escapedName}",`);
        }
        fs.writeFileSync(iniPath, ini);
        if (isInstall) log(serverId, 'success', `✔ PalWorldSettings.ini configured (name="${gameName}", port=${port})`);
      }
    }

    else if (server.game === 'Minecraft') {
      const propsPath = path.join(server.installDir, 'server.properties');
      if (fs.existsSync(propsPath)) {
        let content = fs.readFileSync(propsPath, 'utf8');
        // MOTD is what appears in the server list
        if (content.match(/^motd=.*$/m)) content = content.replace(/^motd=.*$/m, `motd=${gameName}`);
        else content += `\nmotd=${gameName}\n`;
        fs.writeFileSync(propsPath, content);
      }
    }

    else if (server.game === '7 Days to Die') {
      const xmlPath = path.join(server.installDir, 'serverconfig.xml');
      if (fs.existsSync(xmlPath)) {
        let xml = fs.readFileSync(xmlPath, 'utf8');
        const escapedName = gameName.replace(/"/g, '&quot;');
        if (xml.match(/property\s+name="ServerName"\s+value="[^"]*"/)) {
          xml = xml.replace(/property\s+name="ServerName"\s+value="[^"]*"/, `property name="ServerName" value="${escapedName}"`);
          fs.writeFileSync(xmlPath, xml);
        }
      }
    }

    else if (server.game === 'Satisfactory') {
      const iniPath = path.join(server.installDir, 'FactoryGame', 'Saved', 'Config', 'WindowsServer', 'Game.ini');
      if (fs.existsSync(iniPath)) {
        let ini = fs.readFileSync(iniPath, 'utf8');
        if (ini.match(/^ServerName=.*$/m)) ini = ini.replace(/^ServerName=.*$/m, `ServerName=${gameName}`);
        else ini += `\nServerName=${gameName}\n`;
        fs.writeFileSync(iniPath, ini);
      }
    }

    else if (server.game === 'Enshrouded') {
      const jsonPath = path.join(server.installDir, 'enshrouded_server.json');
      if (fs.existsSync(jsonPath)) {
        try {
          const cfg = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
          cfg.name = gameName;
          if (port) cfg.gamePort = port;
          fs.writeFileSync(jsonPath, JSON.stringify(cfg, null, 2));
        } catch(e) {}
      }
    }

    else if (server.game === 'Project Zomboid') {
      // Project Zomboid uses a .ini in Zomboid/Server/ folder within user profile
      // Server name is set via -servername launch arg (already handled in startArgs)
    }

    else if (server.game === 'Ark: Survival Evolved' || server.game === 'Ark: Survival Ascended') {
      // Create the ini if ARK hasn't (so name/passwords/cap apply + the editor works).
      const iniPath = ensureArkConfig(server);
      if (fs.existsSync(iniPath)) {
        let ini = fs.readFileSync(iniPath, 'utf8');
        if (ini.match(/^SessionName=.*$/m)) ini = ini.replace(/^SessionName=.*$/m, `SessionName=${gameName}`);
        else if (ini.includes('[SessionSettings]')) ini = ini.replace(/\[SessionSettings\]/, `[SessionSettings]\nSessionName=${gameName}`);
        else ini += `\n[SessionSettings]\nSessionName=${gameName}\n`;
        fs.writeFileSync(iniPath, ini);
      }
    }

    else if (server.game === 'V Rising') {
      // V Rising server name is set via launch arg -serverName (already in startArgs)
    }

    else if (server.game === 'FiveM') {
      // Generate/patch server-data/server.cfg from the server's fields. FiveM's cfg
      // isn't ini/xml, so we own a small set of lines and patch them (or write a
      // fresh template on first install), leaving the user's other edits intact.
      const cfgPath = path.join(fivemDataDir(server), 'server.cfg');
      const fmPort = String(port || server.port || 30120);
      const host = (server.name || 'Omnex FiveM Server').replace(/"/g, '');
      const maxc = String(server.maxPlayers || 32);
      const lic  = String(server.licenseKey || '').replace(/"/g, '');
      try { fs.mkdirSync(path.dirname(cfgPath), { recursive: true }); } catch (e) {}
      if (fs.existsSync(cfgPath)) {
        let cfg = fs.readFileSync(cfgPath, 'utf8');
        const patch = (re, line) => { cfg = re.test(cfg) ? cfg.replace(re, line) : (cfg + '\n' + line); };
        patch(/^endpoint_add_tcp .*$/m, `endpoint_add_tcp "0.0.0.0:${fmPort}"`);
        patch(/^endpoint_add_udp .*$/m, `endpoint_add_udp "0.0.0.0:${fmPort}"`);
        patch(/^sv_maxclients .*$/m, `sv_maxclients ${maxc}`);
        patch(/^sv_hostname .*$/m, `sv_hostname "${host}"`);
        // Never wipe an imported server's existing key: only patch when the user
        // has actually set a license key in Omnex's Config.
        if (lic) patch(/^sv_licenseKey .*$/m, `sv_licenseKey "${lic}"`);
        // ox_lib / QBox / ESX all require OneSync. Enable it if the cfg doesn't set
        // it at all — but never override an explicit `onesync on/off/legacy` choice.
        if (!/^\s*(set\s+)?onesync\b/mi.test(cfg)) cfg += `\n# OneSync is required by ox_lib / QBox / ESX (added by Omnex)\nset onesync on\n`;
        fs.writeFileSync(cfgPath, cfg);
      } else {
        fs.writeFileSync(cfgPath, [
          `# Generated by Omnex — edit freely.`,
          `endpoint_add_tcp "0.0.0.0:${fmPort}"`,
          `endpoint_add_udp "0.0.0.0:${fmPort}"`,
          `sv_maxclients ${maxc}`,
          `sv_hostname "${host}"`,
          `sets sv_projectName "${host}"`,
          `sets sv_projectDesc "Managed by Omnex"`,
          ``,
          `# OneSync — required by ox_lib / QBox / ESX frameworks`,
          `set onesync on`,
          ``,
          `# Default resources (from cfx-server-data)`,
          `ensure mapmanager`,
          `ensure chat`,
          `ensure spawnmanager`,
          `ensure sessionmanager`,
          `ensure fivem`,
          `ensure hardcap`,
          `ensure rconlog`,
          `ensure scoreboard`,
          `ensure playernames`,
          `ensure basic-gamemode`,
          ``,
          `# Admins (add your own Cfx/Steam identifiers)`,
          `add_ace group.admin command allow`,
          `add_principal identifier.fivem:1 group.admin # example`,
          ``,
          `# Get a FREE license key at https://keymaster.fivem.net`,
          `sv_licenseKey "${lic}"`,
          ``,
        ].join('\n'));
      }
      if (isInstall) log(serverId, 'success', `✔ server.cfg written (port ${fmPort}).`);
    }

    else if (server.game === 'Arma 3') {
      // Arma's server.cfg is its own C-like format (key = value;), not ini/json — so
      // Omnex owns a small set of top-level lines and patches them in place, leaving
      // the user's mission classes and hand-added settings untouched.
      const cfgPath = path.join(server.installDir, 'server.cfg');
      const host = String(gameName).replace(/"/g, "'");
      const maxc = String(server.maxPlayers || 32);
      const pw   = String(server.armaPassword || '').replace(/"/g, '');
      const apw  = String(server.armaAdminPassword || '').replace(/"/g, '');
      if (fs.existsSync(cfgPath)) {
        let cfg = fs.readFileSync(cfgPath, 'utf8');
        const patchLine = (re, line) => { cfg = re.test(cfg) ? cfg.replace(re, line) : (cfg.replace(/\s*$/, '') + '\n' + line + '\n'); };
        patchLine(/^[ \t]*hostname[ \t]*=.*$/m,   `hostname = "${host}";`);
        patchLine(/^[ \t]*maxPlayers[ \t]*=.*$/m, `maxPlayers = ${maxc};`);
        // Only touch the passwords when the user actually set one in Omnex, so an
        // imported server's existing passwords are never silently blanked out.
        if (pw)  patchLine(/^[ \t]*password[ \t]*=.*$/m,      `password = "${pw}";`);
        if (apw) patchLine(/^[ \t]*passwordAdmin[ \t]*=.*$/m, `passwordAdmin = "${apw}";`);
        fs.writeFileSync(cfgPath, cfg);
      } else {
        fs.writeFileSync(cfgPath, [
          `// Generated by Omnex — edit freely.`,
          `hostname = "${host}";`,
          `password = "${pw}";`,
          `passwordAdmin = "${apw}";`,
          `serverCommandPassword = "";`,
          ``,
          `maxPlayers = ${maxc};`,
          `persistent = 1;`,
          `kickDuplicate = 1;`,
          ``,
          `// 2 = only signed mods may connect (safe default). Lower it only if you know why.`,
          `verifySignatures = 2;`,
          `BattlEye = 1;`,
          ``,
          `motd[] = {"Managed by Omnex"};`,
          `motdInterval = 30;`,
          ``,
          `logFile = "server_console.log";`,
          `timeStampFormat = "short";`,
          ``,
          `voteMissionPlayers = 1;`,
          `voteThreshold = 0.33;`,
          ``,
          `disableVoN = 0;`,
          `vonCodecQuality = 10;`,
          ``,
          `// Add missions here to rotate them automatically, e.g.`,
          `//   class Missions {`,
          `//     class MyMission { template = "MyMission.Altis"; difficulty = "Regular"; };`,
          `//   };`,
          `class Missions {};`,
          ``,
        ].join('\n'));
      }
      // -profiles=profiles points here; Arma writes its .rpt log and persistent
      // campaign saves into it, so it must exist before the first start.
      try { fs.mkdirSync(path.join(server.installDir, 'profiles'), { recursive: true }); } catch (e) {}
      if (isInstall) log(serverId, 'success', `✔ server.cfg written (port ${port || 2302}).`);
    }

    else if (server.game === 'Arma Reforger') {
      // Reforger's config is nested JSON, not Arma 3's key = value; format. Omnex
      // owns a handful of fields and merges them into whatever is already there,
      // so hand edits elsewhere in the file survive.
      const cfgDir  = path.join(server.installDir, 'configs');
      const cfgPath = path.join(cfgDir, 'server.json');
      try { fs.mkdirSync(cfgDir, { recursive: true }); } catch (e) {}
      // -profile points here; Reforger writes logs, saves and downloaded addons into it.
      try { fs.mkdirSync(path.join(server.installDir, 'profile'), { recursive: true }); } catch (e) {}

      const gamePort = Number(port || server.port || 2001);
      let cfg = null;
      if (fs.existsSync(cfgPath)) {
        try { cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')); } catch (e) { cfg = null; }
      }
      if (cfg && typeof cfg === 'object') {
        cfg.bindPort   = gamePort;
        cfg.publicPort = gamePort;
        cfg.game = cfg.game || {};
        cfg.game.name = gameName;
        if (server.maxPlayers) cfg.game.maxPlayers = Number(server.maxPlayers);
      } else {
        cfg = {
          bindAddress: '',
          bindPort: gamePort,
          publicAddress: '',
          publicPort: gamePort,
          // A2S is what puts the server in the in-game browser.
          a2s: { address: '0.0.0.0', port: 17777 },
          // NOTE: no rcon block by default. Reforger refuses to start when rcon is
          // present with an empty or too-short password, so it is better absent
          // until the user sets one in Config.
          game: {
            name: gameName,
            password: '',
            passwordAdmin: '',
            admins: [],
            // Conflict Everon — the stock scenario. Replaced by whatever the
            // scenario picker finds via -listScenarios.
            scenarioId: '{ECC61978EDCC2B5A}Missions/23_Campaign.conf',
            maxPlayers: Number(server.maxPlayers) || 64,
            visible: true,
            crossPlatform: false,
            supportedPlatforms: ['PLATFORM_PC'],
            modsRequiredByDefault: true,
            gameProperties: {
              serverMaxViewDistance: 1600,
              serverMinGrassDistance: 0,
              networkViewDistance: 1500,
              disableThirdPerson: false,
              fastValidation: true,
              battlEye: true,
              VONDisableUI: false,
              VONDisableDirectSpeechUI: false,
              VONCanTransmitCrossFaction: false,
            },
            mods: [],
          },
          operating: {},
        };
      }
      fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
      if (isInstall) log(serverId, 'success', `✔ configs/server.json written (port ${gamePort}, query 17777).`);
    }

    else if (server.game === 'Terraria') {
      // Terraria's dedicated server drops into an interactive world-selection menu
      // unless it's handed a config with a world + autocreate. Generate/patch
      // serverconfig.txt so it starts headlessly — reusing an existing .wld on
      // import, or auto-creating one on first run otherwise.
      const cfgPath = path.join(server.installDir, 'serverconfig.txt');
      const cfg = {};
      if (fs.existsSync(cfgPath)) {
        for (const line of fs.readFileSync(cfgPath, 'utf8').split(/\r?\n/)) {
          if (line.trim().startsWith('#')) continue;
          const m = line.match(/^\s*([A-Za-z_]+)\s*=\s*(.*)$/);
          if (m) cfg[m[1].toLowerCase()] = m[2];
        }
      }
      const worldDir = path.join(server.installDir, 'Worlds');
      fs.mkdirSync(worldDir, { recursive: true });
      // Prefer an existing world so we never overwrite an imported save.
      let worldFile = (cfg.world && fs.existsSync(cfg.world)) ? cfg.world : findTerrariaWorld(server.installDir);
      const worldName = cfg.worldname || (worldFile ? path.basename(worldFile, '.wld') : (sanitizeFolderName(gameName) || 'World'));
      if (!worldFile) worldFile = path.join(worldDir, `${worldName}.wld`); // autocreated on first start
      cfg.world      = worldFile;
      cfg.worldname  = worldName;
      cfg.worldpath  = worldDir;
      cfg.autocreate = cfg.autocreate || '3';   // large world if none exists yet
      cfg.difficulty = cfg.difficulty || '0';
      cfg.maxplayers = cfg.maxplayers || '8';
      cfg.secure     = cfg.secure     || '1';
      cfg.language   = cfg.language   || 'en-US';
      if (port) cfg.port = String(port);
      if (cfg.motd == null) cfg.motd = gameName;
      const out = Object.entries(cfg).map(([k, v]) => `${k}=${v}`).join('\r\n') + '\r\n';
      fs.writeFileSync(cfgPath, out);
      if (isInstall) log(serverId, 'success', `✔ serverconfig.txt configured (world="${worldName}", port=${cfg.port})`);
    }

    // Valheim, Rust, CS2: server name set via launch args, already handled
  } catch(err) {
    if (isInstall) log(serverId, 'warn', `Could not sync config for ${server.game}: ${err.message}`);
  }
}

// ── SteamCMD ──────────────────────────────────────────────────────────────────
async function ensureSteamCmd(serverId) {
  if (fs.existsSync(STEAMCMD_EXE)) { log(serverId,'dim','SteamCMD found.'); return; }
  log(serverId,'info','Downloading SteamCMD from Valve...');
  const zipPath = path.join(STEAMCMD_DIR,'steamcmd.zip');
  await downloadFile('https://steamcdn-a.akamaihd.net/client/installer/steamcmd.zip', zipPath, pct => {
    const filled = Math.floor(pct / 5);
    const bar = '█'.repeat(filled) + '░'.repeat(20 - filled);
    emit('console-progress', { serverId, text: `🔧 SteamCMD  [${bar}] ${pct}%` });
  });
  log(serverId,'info','Extracting SteamCMD...');
  await extractZip(zipPath, STEAMCMD_DIR);
  log(serverId,'success','✔ SteamCMD ready.');
}

// Ensure the Microsoft Visual C++ x64 runtime is present. Almost every Steam
// dedicated server needs it to launch, and a fresh Windows install won't have it.
// A gaming PC usually already does (installed by other games), which is why this
// only bites clean machines. Downloads Microsoft's official evergreen redist and
// installs it silently. Non-fatal: if it can't confirm, the server may still run.
let vcRedistReady = false;
async function ensureVCRedist(serverId) {
  if (vcRedistReady || process.platform !== 'win32') { vcRedistReady = true; return; }
  const sysRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
  const dll1 = path.join(sysRoot, 'System32', 'vcruntime140.dll');
  const dll2 = path.join(sysRoot, 'System32', 'vcruntime140_1.dll');
  if (fs.existsSync(dll1) && fs.existsSync(dll2)) { vcRedistReady = true; return; }

  log(serverId, 'info', '📦 Installing Microsoft Visual C++ Runtime (required to run game servers)...');
  log(serverId, 'warn', '👉 If Windows shows a security / "Do you want to allow this app to make changes?" prompt, click Yes to continue.');
  const depsDir = path.join(USER_DATA, 'deps');
  const installer = path.join(depsDir, 'vc_redist.x64.exe');
  try {
    fs.mkdirSync(depsDir, { recursive: true });
    await downloadFile('https://aka.ms/vs/17/release/vc_redist.x64.exe', installer, pct => {
      const filled = Math.floor(pct / 5);
      const bar = '█'.repeat(filled) + '░'.repeat(20 - filled);
      emit('console-progress', { serverId, text: `📦 Visual C++ Runtime  [${bar}] ${pct}%` });
    });
    log(serverId, 'info', '⏳ Installing Visual C++ Runtime (this can take a minute — there is no progress bar during the install step)...');
    // Keep the console alive so a silent install never looks frozen.
    const installTick = setInterval(() => emit('console-progress', { serverId, text: '⏳ Installing Visual C++ Runtime...' }), 4000);
    const code = await new Promise(resolve => {
      let done = false;
      const finish = (c) => { if (!done) { done = true; resolve(c); } };
      // A hung installer (e.g. Windows Installer busy on a fresh machine) must never
      // block the whole server install — give up after 3 min and continue. We don't
      // kill it, so it can finish in the background; the DLL check catches it later.
      const timer = setTimeout(() => {
        log(serverId, 'warn', '⚠ Visual C++ Runtime installer is taking unusually long — continuing without waiting. If the server fails to start, install "Visual C++ Redistributable (x64)" from Microsoft manually.');
        finish(-1);
      }, 180000);
      try {
        // Exit codes: 0 = ok, 3010 = ok (restart needed), 1638 = newer already installed.
        const p = spawn(installer, ['/install', '/quiet', '/norestart'], { windowsHide: true });
        p.on('close', c => { clearTimeout(timer); finish(c); });
        p.on('error', () => { clearTimeout(timer); finish(-1); });
      } catch(e) { clearTimeout(timer); finish(-1); }
    });
    clearInterval(installTick);
    if (fs.existsSync(dll1) && fs.existsSync(dll2)) {
      log(serverId, 'success', '✔ Visual C++ Runtime installed.');
      vcRedistReady = true;
    } else if ([0, 3010, 1638].includes(code)) {
      log(serverId, 'success', '✔ Visual C++ Runtime is present.');
      vcRedistReady = true;
    } else {
      log(serverId, 'warn', '⚠ Visual C++ Runtime install could not be confirmed. If a server fails to start, install the latest "Visual C++ Redistributable (x64)" from Microsoft.');
    }
  } catch (err) {
    log(serverId, 'warn', `⚠ Could not auto-install Visual C++ Runtime: ${err.message}. Server may still run if it is already present.`);
  } finally {
    try { fs.unlinkSync(installer); } catch(e) {}
  }
}

function installViaSteamCmd(serverId, installDir, appId, gameName) {
  return new Promise((resolve, reject) => {
    log(serverId,'info',`Installing/updating ${gameName} (App ${appId}) via SteamCMD...`);
    log(serverId,'dim','Only changed files will be downloaded for updates.');

    // Show progress bar immediately so user knows something is happening
    emit('console-progress', { serverId, text: `⏳ Starting install of ${gameName}...` });

    const proc = spawn(STEAMCMD_EXE, ['+force_install_dir',installDir,'+login','anonymous','+app_update',appId,'validate','+quit'], { cwd:STEAMCMD_DIR, windowsHide: true });
    let lastPct = -1;
    let lastProgressUpdate = Date.now();

    // Show a "still working" tick every 10s if no progress has come in
    const tick = setInterval(() => {
      if (Date.now() - lastProgressUpdate > 10000 && lastPct < 0) {
        const dots = '.'.repeat((Math.floor(Date.now()/1000) % 4));
        emit('console-progress', { serverId, text: `⏳ Downloading ${gameName}${dots} (SteamCMD is working silently)` });
      }
    }, 2000);

    proc.stdout.on('data', d => d.toString().split('\n').filter(l=>l.trim()).forEach(line => {
      lastProgressUpdate = Date.now();
      const t = line.toLowerCase();
      // SteamCMD bytes-based progress
      const updateStateMatch = line.match(/progress:\s*([\d.]+)\s*\(\s*(\d+)\s*\/\s*(\d+)\s*\)/i);
      if (updateStateMatch) {
        const pct = Math.floor(parseFloat(updateStateMatch[1]));
        const downloaded = parseInt(updateStateMatch[2]);
        const total = parseInt(updateStateMatch[3]);
        if (pct !== lastPct) {
          lastPct = pct;
          const filled = Math.floor(pct / 5);
          const bar = '█'.repeat(filled) + '░'.repeat(20 - filled);
          const dlMb = (downloaded/1048576).toFixed(0);
          const totalMb = (total/1048576).toFixed(0);
          emit('console-progress', { serverId, text: `⬇  ${gameName}  [${bar}] ${pct}%  (${dlMb}/${totalMb} MB)` });
          if (pct === 0)   log(serverId,'info',`⬇  Starting download: ${gameName} (${totalMb} MB total)`);
          if (pct === 100) log(serverId,'success',`✔  Download complete: ${gameName}`);
        }
        return;
      }
      // Fallback: percent-only match like "progress: 42.5"
      const pctOnlyMatch = line.match(/progress:\s*([\d.]+)(?!\s*\()/i);
      if (pctOnlyMatch) {
        const pct = Math.floor(parseFloat(pctOnlyMatch[1]));
        if (pct !== lastPct && pct >= 0 && pct <= 100) {
          lastPct = pct;
          const filled = Math.floor(pct / 5);
          const bar = '█'.repeat(filled) + '░'.repeat(20 - filled);
          emit('console-progress', { serverId, text: `⬇  ${gameName}  [${bar}] ${pct}%` });
        }
        return;
      }
      // Filter noisy state lines
      if (line.match(/Update state \(0x[0-9a-f]+\)/i)) {
        if (t.includes('verifying'))     emit('console-progress', { serverId, text: `🔍 Verifying ${gameName}...` });
        else if (t.includes('preallocating')) emit('console-progress', { serverId, text: `📦 Preparing files for ${gameName}...` });
        else if (t.includes('committing')) emit('console-progress', { serverId, text: `💾 Finalizing ${gameName}...` });
        else if (t.includes('downloading')) emit('console-progress', { serverId, text: `⬇  Downloading ${gameName}...` });
        return;
      }
      if (t.includes('error')) { log(serverId,'error',line.trim()); return; }
      if (t.includes('success') || t.includes('fully installed')) {
        emit('console-progress', { serverId, text: `✔  ${gameName} installed successfully!` });
        log(serverId,'success',line.trim());
        return;
      }
      if (t.includes('verif') || t.includes('checking') || t.includes('updat')) return; // hide noise
      if (line.trim()) log(serverId,'dim',line.trim());
    }));
    proc.stderr.on('data', d => log(serverId,'warn',d.toString().trim()));
    proc.on('close', code => {
      clearInterval(tick);
      (code===0||code===7) ? resolve() : reject(new Error(`SteamCMD exited ${code}`));
    });
    proc.on('error', err => { clearInterval(tick); reject(err); });
  });
}

// ── Minecraft install ─────────────────────────────────────────────────────────
// Terraria isn't downloadable via anonymous SteamCMD (it needs a licensed
// account), so fresh installs pull the official dedicated-server zip straight
// from terraria.org — no Steam account required.
const TERRARIA_SERVER_VERSION = '1449'; // 1.4.4.9 — bump when Terraria ships a new build
function findTerrariaWindowsDir(root) {
  // BFS a few levels for the folder containing TerrariaServer.exe (the zip nests
  // it under <build>/Windows/).
  const queue = [{ dir: root, d: 0 }];
  while (queue.length) {
    const { dir, d } = queue.shift();
    if (fs.existsSync(path.join(dir, 'TerrariaServer.exe'))) return dir;
    if (d >= 3) continue;
    let subs = [];
    try { subs = fs.readdirSync(dir, { withFileTypes: true }).filter(en => en.isDirectory()); } catch(e) {}
    for (const s of subs) queue.push({ dir: path.join(dir, s.name), d: d + 1 });
  }
  return '';
}
// FiveM (GTA V): download the recommended FXServer artifacts + the default server
// resources (cfx-server-data), and generate a server.cfg. No Steam / account needed
// for the download; the server needs a free Cfx.re license key to actually start.
async function installFiveM(serverId, installDir, config) {
  // 1. Resolve the recommended Windows FXServer build.
  log(serverId, 'info', 'Finding the recommended FiveM server build...');
  let artifactUrl = '';
  try {
    const v = await fetchJSON('https://changelogs-live.fivem.net/api/changelog/versions/win32/server');
    artifactUrl = (v && (v.recommended_download || v.latest_download)) || '';
  } catch (e) {}
  if (!artifactUrl) throw new Error('Could not reach the FiveM artifacts server.');

  // 2. Download + extract FXServer into installDir/server.
  const serverDir = path.join(installDir, 'server');
  fs.mkdirSync(serverDir, { recursive: true });
  const artZip = path.join(installDir, 'fxserver.zip');
  log(serverId, 'info', 'Downloading FXServer (FiveM) artifacts...');
  await downloadFile(artifactUrl, artZip, pct => {
    const f = Math.floor(pct / 5);
    emit('console-progress', { serverId, text: `⬇  FXServer  [${'█'.repeat(f)}${'░'.repeat(20 - f)}] ${pct}%` });
  });
  log(serverId, 'info', 'Extracting FXServer...');
  await extractZip(artZip, serverDir);
  try { fs.rmSync(artZip, { force: true }); } catch (e) {}
  const fx = findExe(serverDir, 'FXServer.exe');
  if (!fx) throw new Error('FXServer.exe not found in the downloaded artifacts.');

  // 3. Download the default server resources (cfx-server-data) into installDir/server-data.
  const dataDir = path.join(installDir, 'server-data');
  fs.mkdirSync(dataDir, { recursive: true });
  const dataZip = path.join(installDir, 'server-data.zip');
  const dataTmp = path.join(installDir, '_data_extract');
  try {
    log(serverId, 'info', 'Downloading default server resources...');
    await downloadFile('https://codeload.github.com/citizenfx/cfx-server-data/zip/refs/heads/master', dataZip, () => {});
    try { fs.rmSync(dataTmp, { recursive: true, force: true }); } catch (e) {}
    await extractZip(dataZip, dataTmp);
    // Hoist the archive's inner cfx-server-data-master/ contents up into server-data.
    const inner = fs.readdirSync(dataTmp).map(n => path.join(dataTmp, n)).find(p => { try { return fs.statSync(p).isDirectory(); } catch (e) { return false; } }) || dataTmp;
    for (const entry of fs.readdirSync(inner)) fs.cpSync(path.join(inner, entry), path.join(dataDir, entry), { recursive: true });
  } catch (e) {
    log(serverId, 'warn', `Could not fetch default resources (${e.message}). The server folder is still usable.`);
  } finally {
    try { fs.rmSync(dataZip, { force: true }); } catch (e) {}
    try { fs.rmSync(dataTmp, { recursive: true, force: true }); } catch (e) {}
  }

  server_setExecForFiveM(serverId, fx);
  syncServerConfig(serverId, appData.servers.find(s => s.id === serverId), true); // writes server.cfg
  log(serverId, 'success', '✔ FiveM (FXServer) installed. Add your free Cfx.re license key in Config, then Start.');
  log(serverId, 'warn', 'Get a license key at https://keymaster.fivem.net (free) — the server won\'t start without it.');
}
function server_setExecForFiveM(serverId, fxPath) {
  const s = appData.servers.find(x => x.id === serverId);
  if (s) { s.execPath = fxPath; saveData(); }
}

// Resolve a FiveM server's data directory — the working dir that holds server.cfg
// and resources/. Omnex-installed servers use installDir/server-data; imported
// servers may keep that layout anywhere, so honor the path detected at import time.
function fivemDataDir(server) {
  if (server && server.fivemDataDir) {
    const p = path.isAbsolute(server.fivemDataDir) ? server.fivemDataDir : path.join(server.installDir, server.fivemDataDir);
    if (fs.existsSync(p)) return p;
  }
  return path.join(server.installDir, 'server-data');
}

// Find a directory by name (case-insensitive) within a tree. Mirrors
// findFileRecursive but matches folders (e.g. locating a FiveM "resources" dir).
function findDirRecursive(dir, name, maxDepth = 4) {
  if (maxDepth === 0) return null;
  try {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (entry.name.toLowerCase() === name.toLowerCase()) return path.join(dir, entry.name);
      const found = findDirRecursive(path.join(dir, entry.name), name, maxDepth - 1);
      if (found) return found;
    }
  } catch (e) {}
  return null;
}

// Detect an imported FiveM server's real layout: the FXServer.exe binary and the
// working directory that actually holds server.cfg / resources/ (arranged however
// the user had it before importing). Falls back to installDir if unsure.
function detectFivemLayout(installDir) {
  const exe = findExe(installDir, 'FXServer.exe') || '';
  let dataDir = '';
  const cfg = findFileRecursive(installDir, 'server.cfg', 5);
  if (cfg) dataDir = path.dirname(cfg);
  if (!dataDir) { const res = findDirRecursive(installDir, 'resources', 4); if (res) dataDir = path.dirname(res); }
  if (!dataDir) dataDir = installDir;
  return { exe, dataDir };
}

// Resolve a GitHub release asset's download URL by name (latest release).
async function ghLatestAsset(repo, assetName) {
  const rel = await fetchJSON(`https://api.github.com/repos/${repo}/releases/latest`);
  const a = (rel && rel.assets || []).find(x => x.name === assetName);
  if (a) return a.browser_download_url;
  // fall back to the source zipball if the release ships no built asset
  return (rel && rel.zipball_url) || `https://codeload.github.com/${repo}/zip/refs/heads/main`;
}
// Download a FiveM resource zip and place it under resources/<resourceName>, finding
// the folder that actually contains the fxmanifest (release zips vary in nesting).
async function fivemInstallResource(serverId, url, resourcesRoot, resourceName) {
  const tmp = path.join(resourcesRoot, '_tmp_' + resourceName);
  const zip = tmp + '.zip';
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
  log(serverId, 'info', `⬇  ${resourceName}...`);
  await downloadFile(url, zip, () => {});
  await extractZip(zip, tmp);
  const hasManifest = d => { try { return fs.readdirSync(d).some(f => /^fxmanifest\.(lua|yaml)$|^__resource\.lua$/i.test(f)); } catch (e) { return false; } };
  let root = tmp;
  if (!hasManifest(root)) {
    const dirs = fs.readdirSync(root).map(n => path.join(root, n)).filter(p => { try { return fs.statSync(p).isDirectory(); } catch (e) { return false; } });
    root = dirs.find(hasManifest) || dirs[0] || root;
  }
  const dest = path.join(resourcesRoot, resourceName);
  try { fs.rmSync(dest, { recursive: true, force: true }); } catch (e) {}
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(root)) fs.cpSync(path.join(root, entry), path.join(dest, entry), { recursive: true });
  try { fs.rmSync(zip, { force: true }); fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
}
// Ensure a set of resources + a mysql convar are present in server.cfg.
function fivemPatchCfgFramework(server, ensures) {
  const cfgPath = path.join(fivemDataDir(server), 'server.cfg');
  if (!fs.existsSync(cfgPath)) return;
  let cfg = fs.readFileSync(cfgPath, 'utf8');
  if (!/^set mysql_connection_string /m.test(cfg)) {
    // Placeholder — Omnex overwrites this with its managed-DB connection string
    // right after (see ensureFivemDatabase/fivemSetConnString).
    cfg += `\n# Database connection (Omnex sets this to its managed MariaDB)\nset mysql_connection_string "mysql://root@127.0.0.1:3307/fivem?charset=utf8mb4"\n`;
  }
  const block = ['', '# RP framework (added by Omnex)']
    .concat(ensures.filter(r => !new RegExp(`^ensure ${r}\\b`, 'm').test(cfg)).map(r => `ensure ${r}`));
  if (block.length > 2) cfg += block.join('\n') + '\n';
  fs.writeFileSync(cfgPath, cfg);
}
ipcMain.handle('install-fivem-framework', async (e, { serverId, framework }) => {
  const s = appData.servers.find(x => x.id === serverId);
  if (!s || s.game !== 'FiveM') return { ok: false, error: 'Not a FiveM server' };
  const dataDir = fivemDataDir(s);
  if (!s.installDir || !fs.existsSync(dataDir)) return { ok: false, error: 'Install the FiveM server first.' };
  const resDir = path.join(dataDir, 'resources');
  fs.mkdirSync(resDir, { recursive: true });
  const ensures = [];
  try {
    log(serverId, 'info', `Installing ${framework === 'esx' ? 'ESX' : 'QBox (QBCore)'} framework + dependencies...`);
    await fivemInstallResource(serverId, await ghLatestAsset('overextended/oxmysql', 'oxmysql.zip'), resDir, 'oxmysql'); ensures.push('oxmysql');
    await fivemInstallResource(serverId, await ghLatestAsset('overextended/ox_lib', 'ox_lib.zip'), resDir, 'ox_lib'); ensures.push('ox_lib');
    if (framework === 'esx') {
      await fivemInstallResource(serverId, 'https://codeload.github.com/esx-framework/esx_core/zip/refs/heads/main', resDir, 'es_extended'); ensures.push('es_extended');
    } else {
      await fivemInstallResource(serverId, await ghLatestAsset('Qbox-project/qbx_core', 'qbx_core.zip'), resDir, 'qbx_core'); ensures.push('qbx_core');
    }
    fivemPatchCfgFramework(s, ensures);
    s.fivemFramework = framework; saveData();
    log(serverId, 'success', `✔ ${framework === 'esx' ? 'ESX' : 'QBox'} installed. Next: set up a MySQL database + import the framework's SQL, then set mysql_connection_string in server.cfg.`);
    // Managed database: provision a local MariaDB + wire the connection string so
    // the user never has to install/run XAMPP. Best-effort schema import from the
    // framework's own resources.
    try {
      const { db, conn } = await ensureFivemDatabase(s, serverId);
      fivemSetConnString(s, conn);
      const coreName = framework === 'esx' ? 'es_extended' : 'qbx_core';
      const coreDir  = path.join(resDir, coreName);
      const n = await importFrameworkSql(db, coreDir, serverId);
      log(serverId, 'success', `✔ ${framework === 'esx' ? 'ESX' : 'QBox'} installed with a managed database (${db}, ${n} SQL file(s) imported). Just press Start — no XAMPP needed.`);
    } catch (dbErr) {
      log(serverId, 'warn', `Framework is installed, but the managed database step hit a snag: ${dbErr.message}. You can retry it from the FiveM database panel.`);
    }
    return { ok: true, framework, ensures };
  } catch (err) {
    log(serverId, 'error', `Framework install failed: ${err.message}`);
    return { ok: false, error: err.message };
  }
});

// ── FiveM managed database (MariaDB) ──────────────────────────────────────────
// FiveM RP frameworks (QBox/ESX) need a MySQL/MariaDB database. Rather than making
// the user install and hand-run XAMPP every session, Omnex provisions its own
// portable MariaDB: ONE shared engine (downloaded + initialized once) running on
// port 3307 — deliberately not 3306, so it never clashes with an existing XAMPP
// MySQL — with a separate database per FiveM server. It's started automatically
// whenever a FiveM server starts and shut down when Omnex quits.
const MARIADB_VERSION = '11.4.4';
const MARIADB_URL     = `https://archive.mariadb.org/mariadb-${MARIADB_VERSION}/winx64-packages/mariadb-${MARIADB_VERSION}-winx64.zip`;
const MARIADB_DIR     = path.join(USER_DATA, 'mariadb');        // extracted binaries
const MARIADB_DATA    = path.join(USER_DATA, 'mariadb-data');   // data directory
const MARIADB_PORT    = 3307;
let   mariadbProc     = null;

function mariadbBin(name) { return findExe(MARIADB_DIR, name + '.exe'); }

async function ensureMariadbInstalled(logId) {
  if (mariadbBin('mariadbd')) return true;
  fs.mkdirSync(MARIADB_DIR, { recursive: true });
  const zip = path.join(MARIADB_DIR, 'mariadb.zip');
  if (logId) log(logId, 'info', `Downloading MariaDB ${MARIADB_VERSION} (one-time, ~100 MB)…`);
  await downloadFile(MARIADB_URL, zip, pct => { if (logId) emit('console-progress', { serverId: logId, text: `⬇  MariaDB  ${pct}%` }); });
  if (logId) log(logId, 'info', 'Extracting MariaDB…');
  await extractZip(zip, MARIADB_DIR);
  try { fs.rmSync(zip, { force: true }); } catch (e) {}
  if (!mariadbBin('mariadbd')) throw new Error('MariaDB extracted but mariadbd.exe was not found');
  return true;
}

async function ensureMariadbInitialized(logId) {
  if (fs.existsSync(path.join(MARIADB_DATA, 'mysql'))) return true; // already initialized
  fs.mkdirSync(MARIADB_DATA, { recursive: true });
  const installer = mariadbBin('mariadb-install-db') || mariadbBin('mysql_install_db');
  if (!installer) throw new Error('MariaDB install-db tool not found');
  if (logId) log(logId, 'info', 'Initializing MariaDB data directory (one-time)…');
  await new Promise((resolve, reject) => {
    // Windows MariaDB: root defaults to a passwordless TCP login; the Linux-only
    // --auth-root-authentication-method flag is rejected here, so don't pass it.
    const p = spawn(installer, [`--datadir=${MARIADB_DATA}`], { windowsHide: true });
    let err = '';
    p.stderr.on('data', d => err += d.toString());
    p.on('close', code => code === 0 ? resolve() : reject(new Error(`mariadb-install-db failed (${code}): ${err.slice(-300)}`)));
    p.on('error', reject);
  });
  return true;
}

function mariadbClientArgs(extra) { return ['-u', 'root', '-h', '127.0.0.1', '-P', String(MARIADB_PORT), ...extra]; }

async function mariadbQuery(sql) {
  const client = mariadbBin('mariadb') || mariadbBin('mysql');
  if (!client) throw new Error('MariaDB client not found');
  return new Promise((resolve, reject) => {
    const p = spawn(client, mariadbClientArgs(['-e', sql]), { windowsHide: true });
    let err = '';
    p.stderr.on('data', d => err += d.toString());
    p.on('close', code => code === 0 ? resolve() : reject(new Error(err.trim() || `query failed (${code})`)));
    p.on('error', reject);
  });
}

async function mariadbReady() { try { await mariadbQuery('SELECT 1'); return true; } catch (e) { return false; } }

async function startMariadb(logId) {
  if (mariadbProc && !mariadbProc.killed) return true;
  if (await mariadbReady()) return true; // already running (ours or a leftover instance)
  await ensureMariadbInstalled(logId);
  await ensureMariadbInitialized(logId);
  const daemon = mariadbBin('mariadbd');
  if (logId) log(logId, 'info', `Starting Omnex MariaDB on port ${MARIADB_PORT}…`);
  mariadbProc = spawn(daemon, [`--datadir=${MARIADB_DATA}`, `--port=${MARIADB_PORT}`, '--bind-address=127.0.0.1', '--console'], { windowsHide: true });
  mariadbProc.stderr.on('data', d => {
    const t = d.toString().trim();
    if (logId && /\[ERROR\]/i.test(t)) log(logId, 'warn', `[MariaDB] ${t.split('\n').slice(-1)[0]}`);
  });
  mariadbProc.on('exit', () => { mariadbProc = null; });
  for (let i = 0; i < 60; i++) { // wait up to ~30s for readiness
    if (await mariadbReady()) { if (logId) log(logId, 'success', '✔ MariaDB is running.'); return true; }
    await new Promise(r => setTimeout(r, 500));
  }
  throw new Error('MariaDB did not become ready in time');
}

function stopMariadb() {
  try {
    const admin = mariadbBin('mariadb-admin') || mariadbBin('mysqladmin');
    if (admin) spawnSync(admin, mariadbClientArgs(['shutdown']), { windowsHide: true, timeout: 8000 });
  } catch (e) {}
  try {
    if (mariadbProc && mariadbProc.pid && process.platform === 'win32') {
      spawn('taskkill', ['/PID', String(mariadbProc.pid), '/T', '/F'], { windowsHide: true });
    }
  } catch (e) {}
  mariadbProc = null;
}

// Stop the managed MariaDB once no FiveM server that uses it is still running.
// Ref-counted so stopping one server never pulls the DB out from another that's up.
// Only acts on a MariaDB that Omnex itself started (mariadbProc set).
function maybeStopMariadb(logId) {
  if (!mariadbProc) return;
  const stillNeeded = appData.servers.some(s => s.game === 'FiveM' && s.fivemManagedDb && serverProcesses[s.id]);
  if (stillNeeded) return;
  if (logId) log(logId, 'dim', 'No FiveM servers still running — stopping the managed MariaDB.');
  stopMariadb();
}

function fivemDbName(server) {
  return ('fivem_' + String(server.id || server.name || 'default')).toLowerCase().replace(/[^a-z0-9_]/g, '_').slice(0, 60);
}

async function ensureFivemDatabase(server, logId) {
  await startMariadb(logId);
  const db = fivemDbName(server);
  await mariadbQuery(`CREATE DATABASE IF NOT EXISTS \`${db}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;`);
  const conn = `mysql://root@127.0.0.1:${MARIADB_PORT}/${db}?charset=utf8mb4`;
  server.fivemManagedDb = true;
  server.fivemDbName    = db;
  server.fivemDbConn    = conn;
  saveData();
  if (logId) log(logId, 'success', `✔ Database ready: ${db} (managed by Omnex on port ${MARIADB_PORT}).`);
  return { db, conn };
}

// Point server.cfg's mysql_connection_string at the managed database.
function fivemSetConnString(server, conn) {
  const cfgPath = path.join(fivemDataDir(server), 'server.cfg');
  if (!fs.existsSync(cfgPath)) return;
  let cfg = fs.readFileSync(cfgPath, 'utf8');
  const line = `set mysql_connection_string "${conn}"`;
  if (/^set mysql_connection_string .*$/m.test(cfg)) cfg = cfg.replace(/^set mysql_connection_string .*$/m, line);
  else cfg += `\n# Database managed by Omnex (local MariaDB)\n${line}\n`;
  fs.writeFileSync(cfgPath, cfg);
}

// Import a single .sql file into a database via the client's stdin (best-effort).
function importSqlFile(db, sqlFile) {
  const client = mariadbBin('mariadb') || mariadbBin('mysql');
  if (!client) return Promise.reject(new Error('MariaDB client not found'));
  return new Promise((resolve, reject) => {
    const p = spawn(client, mariadbClientArgs([db]), { windowsHide: true });
    let err = '';
    p.stderr.on('data', d => err += d.toString());
    p.on('close', code => code === 0 ? resolve() : reject(new Error(err.trim() || `import failed (${code})`)));
    p.on('error', reject);
    fs.createReadStream(sqlFile).pipe(p.stdin);
  });
}

// Find + import every .sql file inside a framework resource folder (best-effort).
async function importFrameworkSql(db, resourceDir, logId) {
  const sqls = [];
  const walk = (dir, depth) => {
    if (depth > 4) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
    for (const en of entries) {
      const full = path.join(dir, en.name);
      if (en.isDirectory()) walk(full, depth + 1);
      else if (/\.sql$/i.test(en.name)) sqls.push(full);
    }
  };
  walk(resourceDir, 0);
  if (!sqls.length) { if (logId) log(logId, 'dim', `No .sql files bundled in ${path.basename(resourceDir)} — skipping schema import.`); return 0; }
  let ok = 0;
  for (const f of sqls) {
    try { await importSqlFile(db, f); ok++; if (logId) log(logId, 'dim', `Imported ${path.relative(resourceDir, f)}`); }
    catch (e) { if (logId) log(logId, 'warn', `Couldn't import ${path.basename(f)}: ${String(e.message).slice(0, 160)}`); }
  }
  return ok;
}

// Provision/repair a FiveM server's managed database on demand (used by the UI).
ipcMain.handle('setup-fivem-database', async (e, serverId) => {
  const s = appData.servers.find(x => x.id === serverId);
  if (!s || s.game !== 'FiveM') return { ok: false, error: 'Not a FiveM server' };
  try {
    const { db, conn } = await ensureFivemDatabase(s, serverId);
    fivemSetConnString(s, conn);
    if (s.fivemFramework) {
      const coreName = s.fivemFramework === 'esx' ? 'es_extended' : 'qbx_core';
      const coreDir  = path.join(fivemDataDir(s), 'resources', coreName);
      if (fs.existsSync(coreDir)) await importFrameworkSql(db, coreDir, serverId);
    }
    log(serverId, 'success', `✔ Managed database ready — mysql_connection_string wired. No XAMPP needed.`);
    return { ok: true, db, conn };
  } catch (err) {
    log(serverId, 'error', `Database setup failed: ${err.message}`);
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('get-fivem-db-status', (e, serverId) => {
  const s = appData.servers.find(x => x.id === serverId);
  if (!s) return { ok: false };
  return { ok: true, managed: !!s.fivemManagedDb, db: s.fivemDbName || null, conn: s.fivemDbConn || null, port: MARIADB_PORT };
});

// ── Migrate an existing FiveM database into Omnex's managed MariaDB ────────────
// Imported servers usually already have a populated database (their characters,
// economy, etc.) in an external MySQL/XAMPP. These handlers bring that data into
// the managed MariaDB so the user can stop running XAMPP, without losing progress.

// Parse a FiveM/oxmysql connection string — both the URI form
// (mysql://user:pass@host:port/db?params) and the key=value form
// (server=...;uid=...;password=...;database=...).
function parseMysqlConnString(str) {
  if (!str) return null;
  str = String(str).trim().replace(/^["']|["']$/g, '');
  let m = str.match(/^mysql:\/\/(?:([^:@/]+)(?::([^@/]*))?@)?([^:/?]+)(?::(\d+))?\/([^?]+)/i);
  if (m) return { user: m[1] || 'root', password: m[2] || '', host: m[3] || 'localhost', port: parseInt(m[4]) || 3306, db: m[5] };
  const kv = {};
  str.split(';').forEach(pair => { const i = pair.indexOf('='); if (i > 0) kv[pair.slice(0, i).trim().toLowerCase()] = pair.slice(i + 1).trim(); });
  const db = kv.database || kv.db;
  if (db) return { user: kv.uid || kv.user || kv.username || kv.userid || 'root', password: kv.password || kv.pwd || '', host: kv.server || kv.host || 'localhost', port: parseInt(kv.port) || 3306, db };
  return null;
}

function fivemCurrentConnString(server) {
  try {
    const cfg = fs.readFileSync(path.join(fivemDataDir(server), 'server.cfg'), 'utf8');
    const m = cfg.match(/^set mysql_connection_string\s+"?([^"\r\n]+)"?/m);
    return m ? m[1].trim() : null;
  } catch (e) { return null; }
}

// Dump an external database to a file using bundled mariadb-dump.
function dumpExternalDb(conn, destFile) {
  const dumper = mariadbBin('mariadb-dump') || mariadbBin('mysqldump');
  if (!dumper) return Promise.reject(new Error('mariadb-dump not found (is MariaDB installed yet?)'));
  const args = ['-h', conn.host, '-P', String(conn.port), '-u', conn.user];
  if (conn.password) args.push(`-p${conn.password}`);
  args.push('--single-transaction', '--skip-lock-tables', '--no-tablespaces', conn.db);
  return new Promise((resolve, reject) => {
    const out = fs.createWriteStream(destFile);
    const p = spawn(dumper, args, { windowsHide: true });
    let err = '';
    p.stderr.on('data', d => err += d.toString());
    p.stdout.pipe(out);
    p.on('error', reject);
    p.on('close', code => out.end(() => code === 0 ? resolve() : reject(new Error(err.trim().split('\n').slice(-1)[0] || `dump failed (${code})`))));
  });
}

ipcMain.handle('migrate-fivem-db-from-mysql', async (e, serverId) => {
  const s = appData.servers.find(x => x.id === serverId);
  if (!s || s.game !== 'FiveM') return { ok: false, error: 'Not a FiveM server' };
  const conn = parseMysqlConnString(fivemCurrentConnString(s));
  if (!conn || !conn.db) return { ok: false, error: "Couldn't read a source database from server.cfg's mysql_connection_string." };
  if (conn.port === MARIADB_PORT && (conn.host === '127.0.0.1' || conn.host === 'localhost')) return { ok: false, error: 'This server already points at Omnex\'s managed database.' };
  const tmp = path.join(USER_DATA, `dbmigrate-${Date.now()}.sql`);
  try {
    log(serverId, 'info', `Migrating database "${conn.db}" from ${conn.host}:${conn.port} into Omnex's managed MariaDB…`);
    const { db } = await ensureFivemDatabase(s, serverId);
    log(serverId, 'dim', 'Dumping source database (make sure the source MySQL/XAMPP is running)…');
    await dumpExternalDb(conn, tmp);
    log(serverId, 'dim', 'Importing into the managed database…');
    await importSqlFile(db, tmp);
    fivemSetConnString(s, s.fivemDbConn);
    log(serverId, 'success', `✔ Migrated "${conn.db}" → managed DB "${db}". server.cfg now points at Omnex's MariaDB — you can close XAMPP.`);
    return { ok: true, from: conn.db, to: db };
  } catch (err) {
    log(serverId, 'error', `Migration failed: ${err.message}`);
    return { ok: false, error: err.message };
  } finally { try { fs.rmSync(tmp, { force: true }); } catch (e2) {} }
});

ipcMain.handle('migrate-fivem-db-from-file', async (e, serverId) => {
  const s = appData.servers.find(x => x.id === serverId);
  if (!s || s.game !== 'FiveM') return { ok: false, error: 'Not a FiveM server' };
  const pick = await dialog.showOpenDialog(mainWindow, { title: 'Select a .sql database dump', filters: [{ name: 'SQL dump', extensions: ['sql'] }], properties: ['openFile'] });
  if (pick.canceled || !pick.filePaths[0]) return { ok: false, error: 'canceled' };
  try {
    log(serverId, 'info', `Importing ${path.basename(pick.filePaths[0])} into Omnex's managed database…`);
    const { db } = await ensureFivemDatabase(s, serverId);
    await importSqlFile(db, pick.filePaths[0]);
    fivemSetConnString(s, s.fivemDbConn);
    log(serverId, 'success', `✔ Imported into managed DB "${db}". server.cfg now points at Omnex's MariaDB — you can close XAMPP.`);
    return { ok: true, to: db };
  } catch (err) {
    log(serverId, 'error', `Import failed: ${err.message}`);
    return { ok: false, error: err.message };
  }
});

async function installTerraria(serverId, installDir, config) {
  const url = `https://terraria.org/api/download/pc-dedicated-server/terraria-server-${TERRARIA_SERVER_VERSION}.zip`;
  const zipPath = path.join(installDir, 'terraria-server.zip');
  log(serverId, 'info', `Downloading Terraria Dedicated Server (build ${TERRARIA_SERVER_VERSION}) from terraria.org...`);
  await downloadFile(url, zipPath, pct => {
    const filled = Math.floor(pct / 5);
    const bar = '█'.repeat(filled) + '░'.repeat(20 - filled);
    emit('console-progress', { serverId, text: `⬇  Terraria Server  [${bar}] ${pct}%` });
  });
  log(serverId, 'info', 'Extracting Terraria server...');
  const tmp = path.join(installDir, '_extract');
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch(e) {}
  await extractZip(zipPath, tmp);
  // The archive nests the server under <build>/Windows/ — hoist that folder's
  // contents up so the server runs directly from installDir.
  const winDir = findTerrariaWindowsDir(tmp);
  if (!winDir) throw new Error('TerrariaServer.exe not found in the downloaded package');
  for (const entry of fs.readdirSync(winDir)) {
    fs.cpSync(path.join(winDir, entry), path.join(installDir, entry), { recursive: true });
  }
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch(e) {}
  try { fs.rmSync(zipPath, { force: true }); } catch(e) {}
  if (!fs.existsSync(path.join(installDir, 'TerrariaServer.exe'))) {
    throw new Error('TerrariaServer.exe missing after extraction');
  }
  log(serverId, 'success', '✔ Terraria Dedicated Server installed.');
}

// tModLoader dedicated server from the official GitHub release (tModLoader.zip).
// No Steam account needed. Returns the path to start-tModLoaderServer.bat.
async function installTModLoader(serverId, installDir) {
  log(serverId, 'info', 'Finding the latest tModLoader release on GitHub...');
  let assetUrl = '', tag = '';
  try {
    const rel = await fetchJSON('https://api.github.com/repos/tModLoader/tModLoader/releases/latest');
    tag = rel && rel.tag_name || '';
    const asset = (rel && rel.assets || []).find(a => a.name === 'tModLoader.zip');
    assetUrl = asset && asset.browser_download_url;
  } catch (e) {}
  if (!assetUrl) throw new Error('Could not find the tModLoader.zip release asset on GitHub.');

  const zipPath = path.join(installDir, 'tmodloader.zip');
  log(serverId, 'info', `Downloading tModLoader ${tag} dedicated server...`);
  await downloadFile(assetUrl, zipPath, pct => {
    const filled = Math.floor(pct / 5);
    emit('console-progress', { serverId, text: `⬇  tModLoader  [${'█'.repeat(filled)}${'░'.repeat(20 - filled)}] ${pct}%` });
  });
  log(serverId, 'info', 'Extracting tModLoader...');
  await extractZip(zipPath, installDir);
  try { fs.rmSync(zipPath, { force: true }); } catch (e) {}

  const launcher = findExe(installDir, 'start-tModLoaderServer.bat');
  if (!launcher) throw new Error('start-tModLoaderServer.bat not found in the tModLoader package.');

  // Per-server mod + world folders (server runs with -tmlsavedirectory=installDir, so
  // .tmod files + enabled.json live here and each server has its own isolated mod list).
  try { fs.mkdirSync(path.join(installDir, 'Mods'), { recursive: true }); } catch (e) {}
  try { fs.mkdirSync(path.join(installDir, 'Worlds'), { recursive: true }); } catch (e) {}

  // Pre-provision the .NET runtime that tModLoader needs, exactly the way its own
  // launcher would on first run — download+extract here (no window, no server) so
  // the very first Start launches directly in Omnex instead of falling back to the
  // .bat (which pops its own console window while it fetches .NET).
  try {
    const tmlDir = path.dirname(launcher);
    const dotnetExe = path.join(tmlDir, 'dotnet', 'dotnet.exe');
    if (!fs.existsSync(dotnetExe)) {
      let ver = '8.0.0';
      try {
        const rc = fs.readFileSync(path.join(tmlDir, 'tModLoader.runtimeconfig.json'), 'utf8');
        const m = rc.match(/"version"\s*:\s*"([0-9][^"]*)"/);
        if (m) ver = m[1].trim();
      } catch (e) {}
      log(serverId, 'info', `Provisioning .NET ${ver} runtime for tModLoader...`);
      const rtZip = path.join(tmlDir, `dotnet-runtime-${ver}.zip`);
      const url = `https://dotnetcli.azureedge.net/dotnet/Runtime/${ver}/dotnet-runtime-${ver}-win-x64.zip`;
      await downloadFile(url, rtZip, pct => {
        const filled = Math.floor(pct / 5);
        emit('console-progress', { serverId, text: `⬇  .NET ${ver}  [${'█'.repeat(filled)}${'░'.repeat(20 - filled)}] ${pct}%` });
      });
      await extractZip(rtZip, path.join(tmlDir, 'dotnet'));
      try { fs.rmSync(rtZip, { force: true }); } catch (e) {}
      if (fs.existsSync(dotnetExe)) log(serverId, 'success', '✔ .NET runtime ready — tModLoader will run inside Omnex.');
      else log(serverId, 'warn', '.NET provisioning finished but dotnet.exe was not found; the launcher will fetch it on first start (opens a window once).');
    }
  } catch (e) {
    log(serverId, 'warn', `Could not pre-install .NET (${e.message}); the launcher will fetch it on first start (opens a window once).`);
  }

  return launcher;
}

async function installMinecraft(serverId, installDir, config) {
  const type    = config.mcType    || 'vanilla';
  const version = config.mcVersion || 'latest';

  log(serverId,'info',`Installing Minecraft ${type} ${version}...`);

  let resolvedVersion = version;
  if (type === 'vanilla') {
    resolvedVersion = await installVanilla(serverId, installDir, version);
  } else if (type === 'paper') {
    resolvedVersion = await installPaper(serverId, installDir, version);
  } else if (type === 'fabric') {
    resolvedVersion = await installFabric(serverId, installDir, version);
  } else if (type === 'forge') {
    resolvedVersion = await installForge(serverId, installDir, version);
  } else if (type === 'neoforge') {
    resolvedVersion = await installNeoForge(serverId, installDir, version);
  }
  // Save the actual resolved version back to the server record
  const srv = appData.servers.find(s => s.installDir === installDir);
  if (srv && resolvedVersion) {
    srv.mcVersion = resolvedVersion;
    srv.mcType    = type;
    saveData();
  }

  // A .mrpack install is the loader install above plus the pack's own files.
  // It runs here, after the loader is in place and before server.properties,
  // so the pack may ship its own.
  if (config.mrpackPath) {
    try {
      await applyMrpack(serverId, installDir, config.mrpackPath);
    } catch (err) {
      log(serverId, 'error', `Modpack import failed: ${err.message}`);
      throw err;
    }
  }

  // Write eula + server.properties if not already there
  const eulaPath = path.join(installDir,'eula.txt');
  if (!fs.existsSync(eulaPath)) fs.writeFileSync(eulaPath,'eula=true\n');
  const propsPath = path.join(installDir,'server.properties');
  if (!fs.existsSync(propsPath)) fs.writeFileSync(propsPath, [`server-port=${config.port||25565}`,'gamemode=survival','difficulty=normal','max-players=20','online-mode=true',`motd=${config.name||'My Minecraft Server'}`].join('\n')+'\n');

  // Auto-install BlueMap (+ Fabric API on Fabric) so the Map tab works out of the
  // box on moddable servers. Best-effort — never blocks/fails the install.
  await installBlueMapForServer(serverId, installDir, type, resolvedVersion);
}

// Download BlueMap (and, on Fabric, the required Fabric API) into mods/ (Fabric,
// Forge) or plugins/ (Paper) via Modrinth, version-matched to this server. Also
// pre-accepts BlueMap's texture download so it renders on first start. Best-effort.
async function installBlueMapForServer(serverId, installDir, type, mcVersion) {
  const loader = { fabric: 'fabric', forge: 'forge', neoforge: 'neoforge', paper: 'paper' }[type];
  if (!loader || !mcVersion || mcVersion === 'latest') return; // vanilla / unresolved → no BlueMap
  const targetDir = loader === 'paper' ? 'plugins' : 'mods';
  const destDir   = path.join(installDir, targetDir);
  const projects  = loader === 'fabric' ? ['fabric-api', 'bluemap'] : ['bluemap'];
  for (const project of projects) {
    try {
      const params = new URLSearchParams();
      params.set('game_versions', JSON.stringify([mcVersion]));
      params.set('loaders',       JSON.stringify([loader]));
      const versions = await fetchJSON(`https://api.modrinth.com/v2/project/${project}/version?${params}`);
      const v    = Array.isArray(versions) ? versions[0] : null;
      const file = v && (v.files.find(f => f.primary) || v.files[0]);
      if (!file) { log(serverId, 'warn', `No ${project} build for Minecraft ${mcVersion} (${loader}) — skipping.`); continue; }
      fs.mkdirSync(destDir, { recursive: true });
      log(serverId, 'info', `Installing ${project} → ${targetDir}/ (for the live map)...`);
      await downloadFile(file.url, path.join(destDir, file.filename), pct => {
        emit('console-progress', { serverId, text: `⬇  ${project}  ${pct}%` });
      });
      log(serverId, 'success', `✔ ${file.filename} installed.`);
    } catch (err) {
      log(serverId, 'warn', `Could not auto-install ${project}: ${err.message} (map may need manual setup).`);
    }
  }
  // Pre-accept BlueMap's Minecraft-texture download so it renders on first start
  // (otherwise it refuses until accept-download is set). Config path differs by platform.
  try {
    const cfgDir = loader === 'paper'
      ? path.join(installDir, 'plugins', 'BlueMap')
      : path.join(installDir, 'config', 'bluemap');
    const corePath = path.join(cfgDir, 'core.conf');
    if (!fs.existsSync(corePath)) {
      fs.mkdirSync(cfgDir, { recursive: true });
      fs.writeFileSync(corePath, 'accept-download: true\n');
    }
  } catch (e) {}
}

// Find a runnable Minecraft server jar in a folder — handles vanilla (server.jar),
// Fabric (fabric-server-launch.jar), Paper/Purpur/Spigot, Forge, and custom names.
// Fabric's launcher is preferred over a bare server.jar (which is the vanilla jar
// Fabric loads, not the one you run).
function findMinecraftJar(dir) {
  if (!dir || !fs.existsSync(dir)) return '';
  for (const name of ['fabric-server-launch.jar', 'quilt-server-launch.jar', 'server.jar', 'minecraft_server.jar']) {
    const p = path.join(dir, name);
    if (fs.existsSync(p)) return p;
  }
  let jars = [];
  try { jars = fs.readdirSync(dir).filter(f => f.toLowerCase().endsWith('.jar')); } catch(e) { jars = []; }
  jars = jars.filter(j => !/(installer|sources|javadoc)/i.test(j)); // skip non-runnable jars
  const patterns = [/^fabric-server/i, /^quilt-server/i, /^paper[-.]/i, /^purpur[-.]/i, /^spigot[-.]/i, /^craftbukkit[-.]/i, /^forge[-.]/i, /server/i];
  for (const re of patterns) {
    const m = jars.find(j => re.test(j));
    if (m) return path.join(dir, m);
  }
  if (jars.length === 1) return path.join(dir, jars[0]);
  // Modern Forge / NeoForge (1.17+) have no runnable jar — they launch via a
  // run script (run.bat/run.sh). Use that as the "executable" so Start works.
  for (const s of ['run.bat', 'run.sh']) {
    const p = path.join(dir, s);
    if (fs.existsSync(p)) return p;
  }
  return '';
}

async function installVanilla(serverId, installDir, version) {
  const manifest = await fetchJSON('https://launchermeta.mojang.com/mc/game/version_manifest.json');

  // Proper releases only — no snapshots or pre-releases.
  const releases = manifest.versions.filter(v => v.type === 'release' && isMcRelease(v.id));

  let ver;
  if (!version || version === 'latest') {
    ver = releases[0]?.id; // Mojang lists newest first
  } else {
    ver = version;
  }

  if (!ver) throw new Error('Could not determine Minecraft version');
  if (!isMcRelease(ver)) throw new Error(`Invalid version "${ver}" — expected a release like 1.21.11 or 26.3`);

  const vInfo = manifest.versions.find(v => v.id === ver);
  if (!vInfo) throw new Error(`Version ${ver} not found in manifest`);

  const vData = await fetchJSON(vInfo.url);
  const url   = vData.downloads?.server?.url;
  if (!url) throw new Error(`No server JAR download found for ${ver}`);

  log(serverId, 'info', `Downloading Minecraft Vanilla ${ver}...`);
  await downloadFile(url, path.join(installDir, 'server.jar'), pct => {
    const filled = Math.floor(pct / 5);
    const bar = '█'.repeat(filled) + '░'.repeat(20 - filled);
    emit('console-progress', { serverId, text: `⬇  Minecraft ${ver}  [${bar}] ${pct}%` });
  });
  log(serverId, 'success', `✔ Vanilla ${ver} downloaded.`);
  return ver;
}

async function installPaper(serverId, installDir, version) {
  // PaperMC v3 "fill" API (v2 was retired / 410 Gone).
  let ver = version;
  if (!ver || ver === 'latest') {
    const data = await fetchJSON('https://fill.papermc.io/v3/projects/paper');
    const all = [];
    for (const arr of Object.values(data.versions || {})) {
      for (const v of (arr || [])) if (isMcRelease(v)) all.push(v);
    }
    all.sort(cmpMcVersionDesc);
    ver = all[0];
    if (!ver) throw new Error('Could not resolve latest Paper version');
  }
  const build = await fetchJSON(`https://fill.papermc.io/v3/projects/paper/versions/${ver}/builds/latest`);
  const dl = build && build.downloads && build.downloads['server:default'];
  if (!dl || !dl.url) throw new Error(`No Paper build found for Minecraft ${ver}`);
  log(serverId,'info',`Downloading PaperMC ${ver} build ${build.id}...`);
  await downloadFile(dl.url, path.join(installDir,'server.jar'), pct => {
    const filled = Math.floor(pct / 5);
    const bar = '█'.repeat(filled) + '░'.repeat(20 - filled);
    emit('console-progress', { serverId, text: `⬇  Paper ${ver}  [${bar}] ${pct}%` });
  });
  log(serverId,'success',`✔ Paper ${ver} downloaded.`);
  return ver;
}

async function installFabric(serverId, installDir, version) {
  const gameVersions = await fetchJSON('https://meta.fabricmc.net/v2/versions/game');
  const ver = version==='latest' ? gameVersions.find(v=>v.stable)?.version : version;
  if (!ver) throw new Error('Could not resolve Fabric game version');
  const loaders  = await fetchJSON('https://meta.fabricmc.net/v2/versions/loader');
  const loader   = loaders[0].version;
  const installs = await fetchJSON('https://meta.fabricmc.net/v2/versions/installer');
  const installer = installs[0].version;
  const url = `https://meta.fabricmc.net/v2/versions/loader/${ver}/${loader}/${installer}/server/jar`;
  log(serverId,'info',`Downloading Fabric ${ver} (loader ${loader})...`);
  await downloadFile(url, path.join(installDir,'server.jar'), pct => {
    const filled = Math.floor(pct / 5);
    const bar = '█'.repeat(filled) + '░'.repeat(20 - filled);
    emit('console-progress', { serverId, text: `⬇  Fabric ${ver}  [${bar}] ${pct}%` });
  });
  // Record the loader for .mrpack export: the single launcher server.jar leaves
  // no libraries/ tree to read it back from.
  const srv = appData.servers.find(s => s.installDir === installDir);
  if (srv) { srv.loaderVersion = loader; saveData(); }
  log(serverId,'success',`✔ Fabric ${ver} downloaded (loader ${loader}).`);
  return ver;
}

// NeoForge is the Forge fork most 1.20.2+ mods moved to (Pixelmon among them),
// and it installs the same way: an installer jar run with --installServer that
// leaves a run.bat behind.
//
// Versioning drops Minecraft's leading "1.": MC 1.21.1 -> NeoForge 21.1.x,
// MC 1.21 -> 21.0.x. NeoForge begins at MC 1.20.2 — there is no 1.20.1 build,
// which is worth saying plainly because 1.20.1 is a very common server version.
// NeoForge keys off Minecraft's first two version components, minus the historic
// leading "1.". Minecraft dropped that prefix in 2026, so both shapes occur:
//   1.21.1 -> 21.1.    1.21.11 -> 21.11.    1.21 -> 21.0.    26.3 -> 26.3.
// All four confirmed against the live NeoForge version list.
function neoforgePrefixFor(mcVersion) {
  const parts = String(mcVersion).trim().split('.');
  const base = parts[0] === '1' ? parts.slice(1) : parts;
  if (!base.length || !/^\d+$/.test(base[0])) return null;
  const minor = (base[1] && /^\d+$/.test(base[1])) ? base[1] : '0';
  return `${base[0]}.${minor}.`;
}

async function fetchNeoForgeVersions() {
  const data = await fetchJSON('https://maven.neoforged.net/api/maven/versions/releases/net/neoforged/neoforge');
  return Array.isArray(data.versions) ? data.versions : [];
}

// Which Minecraft versions NeoForge actually has stable builds for, newest first.
// The names come from Mojang's manifest rather than being reconstructed from
// NeoForge build numbers: doing the latter produced "1.26.3" for the release
// Minecraft actually calls "26.3", which would have offered installs that 404.
async function neoforgeMcVersions(allBuilds) {
  const prefixes = new Set();
  for (const v of allBuilds) {
    if (/beta|alpha|rc/i.test(v)) continue;          // stable builds only
    const m = String(v).match(/^(\d+)\.(\d+)\./);
    if (m) prefixes.add(`${m[1]}.${m[2]}.`);
  }
  if (!prefixes.size) return [];
  let releases = [];
  try {
    const man = await fetchJSON('https://launchermeta.mojang.com/mc/game/version_manifest_v2.json');
    releases = (man.versions || []).filter(v => v.type === 'release').map(v => v.id);
  } catch (e) { return []; }
  // Mojang lists newest first, which is the order we want to present.
  return releases.filter(id => { const p = neoforgePrefixFor(id); return p && prefixes.has(p); });
}

ipcMain.handle('get-neoforge-versions', async () => {
  try { return { ok: true, versions: await neoforgeMcVersions(await fetchNeoForgeVersions()) }; }
  catch (e) { return { ok: false, versions: [], error: e.message }; }
});

async function installNeoForge(serverId, installDir, version) {
  log(serverId, 'info', `Fetching NeoForge version list for MC ${version}...`);
  const all = await fetchNeoForgeVersions();
  if (!all.length) throw new Error('Could not reach the NeoForge version list');

  let mcVer = version;
  if (!mcVer || mcVer === 'latest') mcVer = (await neoforgeMcVersions(all))[0];
  const prefix = neoforgePrefixFor(mcVer);
  if (!prefix) throw new Error(`Not a Minecraft version: ${mcVer}`);

  // Prefer stable; fall back to beta only if that is genuinely all there is.
  const matching = all.filter(v => v.startsWith(prefix));
  const stable   = matching.filter(v => !/beta|alpha|rc/i.test(v));
  const pick     = (stable.length ? stable : matching).pop();
  if (!pick) {
    const supported = (await neoforgeMcVersions(all)).slice(0, 6).join(', ');
    throw new Error(`NeoForge has no build for Minecraft ${mcVer}. It starts at 1.20.2 — try one of: ${supported}`);
  }

  const installerUrl  = `https://maven.neoforged.net/releases/net/neoforged/neoforge/${pick}/neoforge-${pick}-installer.jar`;
  const installerPath = path.join(installDir, 'neoforge-installer.jar');
  log(serverId, 'info', `Downloading NeoForge ${pick} installer...`);
  await downloadFile(installerUrl, installerPath, pct => {
    emit('console-progress', { serverId, text: `Downloading NeoForge ${pick}... ${pct}%` });
  });

  log(serverId, 'info', 'Running NeoForge installer (this may take a minute)...');
  const srv = appData.servers.find(s => s.installDir === installDir);
  const javaExe = await ensureJava(serverId, srv?.mcVersion || mcVer);
  await new Promise((resolve, reject) => {
    const proc = spawn(javaExe, ['-jar', installerPath, '--installServer'], { cwd: installDir });
    proc.stdout.on('data', d => log(serverId, 'dim', d.toString().trim()));
    proc.stderr.on('data', d => log(serverId, 'dim', d.toString().trim()));
    proc.on('close', code => code === 0 ? resolve() : reject(new Error(`NeoForge installer exited ${code}`)));
    proc.on('error', err => reject(new Error(`Java error: ${err.message}`)));
  });

  // Same as Forge: the installer leaves a run.bat that sets up the module path.
  const runBat = path.join(installDir, 'run.bat');
  if (fs.existsSync(runBat)) {
    const s2 = appData.servers.find(s => s.installDir === installDir);
    if (s2) { s2.execPath = runBat; s2.useShell = true; }
  }
  // Record the loader version for .mrpack export.
  const s3 = appData.servers.find(s => s.installDir === installDir);
  if (s3) { s3.loaderVersion = pick; saveData(); }
  log(serverId, 'success', `✔ NeoForge ${pick} installed (Minecraft ${mcVer}).`);
  return mcVer;
}

async function installForge(serverId, installDir, version) {
  // Forge requires running an installer JAR — we download it and run it
  log(serverId,'info',`Fetching Forge version list for MC ${version}...`);
  const promoData = await fetchJSON('https://files.minecraftforge.net/net/minecraftforge/forge/promotions_slim.json');
  const key   = version==='latest' ? null : `${version}-latest`;
  const fVer  = key ? promoData.promos[key] : promoData.promos[Object.keys(promoData.promos).find(k=>k.endsWith('-latest'))];
  if (!fVer) throw new Error(`No Forge build found for Minecraft ${version}`);
  const mcVer   = key ? version : Object.keys(promoData.promos).find(k=>k.endsWith('-latest')).replace('-latest','');
  const fullVer = `${mcVer}-${fVer}`;
  const installerUrl = `https://files.minecraftforge.net/maven/net/minecraftforge/forge/${fullVer}/forge-${fullVer}-installer.jar`;
  const installerPath = path.join(installDir,`forge-installer.jar`);
  log(serverId,'info',`Downloading Forge ${fullVer} installer...`);
  await downloadFile(installerUrl, installerPath, pct => {
    emit('console-progress', { serverId, text: `Downloading Forge ${fullVer}... ${pct}%` });
  });
  log(serverId,'info','Running Forge installer (this may take a minute)...');
  const srv = appData.servers.find(s => s.installDir === installDir);
  const javaExe = await ensureJava(serverId, srv?.mcVersion);
  await new Promise((resolve, reject) => {
    const proc = spawn(javaExe, ['-jar', installerPath, '--installServer'], { cwd: installDir });
    proc.stdout.on('data', d => log(serverId,'dim',d.toString().trim()));
    proc.stderr.on('data', d => log(serverId,'dim',d.toString().trim()));
    proc.on('close', code => code===0 ? resolve() : reject(new Error(`Forge installer exited ${code}`)));
    proc.on('error', err => reject(new Error(`Java error: ${err.message}`)));
  });
  // Forge creates a run.bat/run.sh — point to that
  const runBat = path.join(installDir,'run.bat');
  if (fs.existsSync(runBat)) {
    const srv = appData.servers.find(s=>s.installDir===installDir);
    if (srv) { srv.execPath=runBat; srv.useShell=true; }
  }
  // Record the loader version for .mrpack export. Forge names builds
  // <mc>-<loader>; the pack wants just the loader part.
  const srv2 = appData.servers.find(s=>s.installDir===installDir);
  if (srv2) { srv2.loaderVersion = fVer; saveData(); }
  log(serverId,'success',`✔ Forge ${fullVer} installed.`);
  return mcVer;
}



// ── Game-specific config definitions ─────────────────────────────────────────
const GAME_CONFIG_DEFS = {
  'Rust': {
    file: 'server.cfg',
    props: [
      { group: '🌍 Server', props: [
        { key: 'server.hostname',      label: 'Server Name',      type: 'text', basic: true },
        { key: 'server.description',   label: 'Description',      type: 'text' },
        { key: 'server.url',           label: 'Server URL',       type: 'text' },
        { key: 'server.headerimage',   label: 'Header Image URL', type: 'text' },
        { key: 'server.logoimage',     label: 'Logo Image URL',   type: 'text' },
        { key: 'server.port',          label: 'Port',             type: 'number', basic: true },
        { key: 'server.queryport',     label: 'Query Port',       type: 'number' },
        { key: 'server.maxplayers',    label: 'Max Players',      type: 'number' },
        { key: 'server.tags',          label: 'Server Tags',      type: 'text', placeholder: 'monthly,vanilla' },
      ]},
      { group: '🗺 World', props: [
        { key: 'server.worldsize',     label: 'World Size',       type: 'number', placeholder: '1000-6000' },
        { key: 'server.seed',          label: 'World Seed',       type: 'text', placeholder: 'Leave blank for random' },
        { key: 'server.level',         label: 'Map (Level)',      type: 'select', options: ['Procedural Map','Barren','HapisIsland','SavasIsland','Custom Map'] },
      ]},
      { group: '⚔️ Gameplay', props: [
        { key: 'server.pve',           label: 'PvE Mode',              type: 'bool' },
        { key: 'server.radiation',     label: 'Radiation',             type: 'bool' },
        { key: 'server.globalchat',    label: 'Global Chat',           type: 'bool' },
        { key: 'server.stability',     label: 'Building Stability',    type: 'bool' },
        { key: 'server.gamemode',      label: 'Game Mode',             type: 'select', options: ['vanilla','softcore','hardcore'] },
        { key: 'decay.scale',          label: 'Decay Scale',           type: 'number' },
        { key: 'craft.instant',        label: 'Instant Crafting',      type: 'bool' },
      ]},
      { group: '📈 Gather Rates', props: [
        { key: 'gather.rate dispenser wood', label: 'Wood Gather Rate',   type: 'number' },
        { key: 'gather.rate dispenser stones', label: 'Stone Gather Rate',type: 'number' },
        { key: 'gather.rate dispenser metal.ore', label: 'Metal Gather Rate', type: 'number' },
        { key: 'gather.rate dispenser sulfur.ore', label: 'Sulfur Gather Rate', type: 'number' },
        { key: 'gather.rate pickup *', label: 'Pickup Rate (all)',    type: 'number' },
      ]},
      { group: '🎁 Loot & Drops', props: [
        { key: 'spawn.min_rate',       label: 'Min Spawn Rate',        type: 'number' },
        { key: 'spawn.max_rate',       label: 'Max Spawn Rate',        type: 'number' },
        { key: 'spawn.min_density',    label: 'Min Density',           type: 'number' },
        { key: 'spawn.max_density',    label: 'Max Density',           type: 'number' },
      ]},
      { group: '⚙️ Performance & System', props: [
        { key: 'fps.limit',            label: 'FPS Limit',             type: 'number' },
        { key: 'server.saveinterval',  label: 'Save Interval (s)',     type: 'number' },
        { key: 'server.tickrate',      label: 'Tick Rate',             type: 'number' },
        { key: 'server.maxsleepingbags', label: 'Max Sleeping Bags',   type: 'number' },
        { key: 'rcon.web',             label: 'RCON Web',              type: 'bool' },
        { key: 'rcon.port',            label: 'RCON Port',             type: 'number' },
        { key: 'rcon.password',        label: 'RCON Password',         type: 'text' },
      ]},
    ],
  },
  'Valheim': {
    file: 'start_server.bat',
    useArgs: true,
    props: [
      { group: '🌍 Server', props: [
        { key: '-name',     label: 'Server Name',  type: 'text', basic: true },
        { key: '-world',    label: 'World Name',   type: 'text' },
        { key: '-password', label: 'Password',     type: 'text', basic: true },
        { key: '-port',     label: 'Port',         type: 'number', basic: true },
        { key: '-public',   label: 'Public Server',type: 'bool01' },
      ]},
    ],
  },
  'Project Zomboid': {
    file: 'Server/servertest.ini',
    props: [
      { group: '🌍 Server', props: [
        { key: 'PublicName',           label: 'Server Name',        type: 'text', basic: true },
        { key: 'PublicDescription',    label: 'Description',        type: 'text' },
        { key: 'Port',                 label: 'Port',               type: 'number', basic: true },
        { key: 'MaxPlayers',           label: 'Max Players',        type: 'number' },
        { key: 'Password',             label: 'Password',           type: 'text', basic: true },
        { key: 'AdminPassword',        label: 'Admin Password',     type: 'text' },
        { key: 'Public',               label: 'Public Server',      type: 'bool' },
        { key: 'Open',                 label: 'Open (Non-Whitelist)', type: 'bool' },
        { key: 'AutoCreateUserInWhiteList', label: 'Auto-Whitelist New Players', type: 'bool' },
        { key: 'PingLimit',            label: 'Ping Limit',         type: 'number' },
      ]},
      { group: '⚔️ Gameplay', props: [
        { key: 'PVP',                  label: 'PvP',                type: 'bool' },
        { key: 'Difficulty',           label: 'Difficulty',         type: 'select', options: ['Survivor','Apocalypse','Beginner','Builder','Custom'] },
        { key: 'DayLength',            label: 'Day Length (min)',   type: 'number' },
        { key: 'StartYear',            label: 'Start Year',         type: 'number' },
        { key: 'StartMonth',           label: 'Start Month (1-12)', type: 'number' },
        { key: 'StartDay',             label: 'Start Day (1-31)',   type: 'number' },
        { key: 'StartTime',            label: 'Start Time (0-23)',  type: 'number' },
        { key: 'PauseEmpty',           label: 'Pause When Empty',   type: 'bool' },
        { key: 'MinutesPerPage',       label: 'Reading Time (min/page)', type: 'number' },
      ]},
      { group: '🧟 Zombies', props: [
        { key: 'MaxZombiesByMap',      label: 'Max Zombies',        type: 'number' },
        { key: 'ZombieLore.Speed',     label: 'Zombie Speed',       type: 'select', options: ['Sprinters','Fast Shamblers','Shamblers','Random'] },
        { key: 'ZombieLore.Strength',  label: 'Zombie Strength',    type: 'select', options: ['Superhuman','Normal','Weak','Random'] },
        { key: 'ZombieLore.Toughness', label: 'Zombie Toughness',   type: 'select', options: ['Tough','Normal','Fragile','Random'] },
        { key: 'ZombieLore.Cognition', label: 'Zombie Cognition',   type: 'select', options: ['Navigate+Use Doors','Navigate','Basic','Random'] },
        { key: 'ZombieLore.Sight',     label: 'Zombie Sight',       type: 'select', options: ['Eagle','Normal','Poor','Random'] },
        { key: 'ZombieLore.Hearing',   label: 'Zombie Hearing',     type: 'select', options: ['Pinpoint','Normal','Poor','Random'] },
        { key: 'ZombieLore.Smell',     label: 'Zombie Smell',       type: 'select', options: ['Pinpoint','Normal','Poor','Random'] },
        { key: 'ZombieLore.ActiveOnly',label: 'Zombies Active Only',type: 'select', options: ['Both','Day','Night'] },
      ]},
      { group: '🚗 Vehicles & Loot', props: [
        { key: 'CarSpawnRate',         label: 'Car Spawn Rate',     type: 'number' },
        { key: 'LootRespawn',          label: 'Loot Respawn',       type: 'select', options: ['None','Every Day','Every Week','Every Month'] },
        { key: 'HoursForLootRespawn',  label: 'Loot Respawn Hours', type: 'number' },
        { key: 'ContainersMaxPct',     label: 'Container Fill %',   type: 'number' },
      ]},
      { group: '🏗 Safehouse & Base', props: [
        { key: 'SafehouseAllowFireplace', label: 'Allow Fireplace in Safehouse', type: 'bool' },
        { key: 'SafehouseAllowNonResident', label: 'Non-Residents Can Enter',   type: 'bool' },
        { key: 'SafehouseAllowLoot',   label: 'Non-Residents Can Loot',  type: 'bool' },
        { key: 'SafehouseAllowTrepass',label: 'Trespass Damages Safehouse', type: 'bool' },
        { key: 'SafehouseAllowRespawn',label: 'Respawn in Safehouse',    type: 'bool' },
        { key: 'SafehouseDaySurvivedToClaim', label: 'Days Survived to Claim', type: 'number' },
        { key: 'PlayerSafehouse',      label: 'Player-Owned Safehouses', type: 'bool' },
        { key: 'AdminSafehouse',       label: 'Admin Safehouses',        type: 'bool' },
      ]},
      { group: '🔧 System', props: [
        { key: 'ServerWelcomeMessage', label: 'Welcome Message',    type: 'text' },
        { key: 'SaveWorldEveryMinutes',label: 'Save Every (min)',   type: 'number' },
        { key: 'RCONEnabled',          label: 'RCON Enabled',       type: 'bool' },
        { key: 'RCONPort',             label: 'RCON Port',          type: 'number' },
        { key: 'RCONPassword',         label: 'RCON Password',      type: 'text' },
        { key: 'MapRemotePlayerVisibility', label: 'Map Player Visibility (1-3)', type: 'number' },
        { key: 'KickFastPlayers',      label: 'Kick Fast Players',  type: 'bool' },
      ]},
    ],
  },
  'Ark: Survival Evolved': {
    file: 'ShooterGame/Saved/Config/WindowsServer/GameUserSettings.ini',
    props: [
      { group: '🌍 Server', props: [
        { key: 'SessionName',        label: 'Server Name',       type: 'text', basic: true },
        { key: 'ServerPassword',     label: 'Password',          type: 'text', basic: true },
        { key: 'ServerAdminPassword',label: 'Admin Password',    type: 'text' },
        { key: 'SpectatorPassword',  label: 'Spectator Password',type: 'text' },
        { key: 'MaxPlayers',         label: 'Max Players',       type: 'number' },
        { key: 'ServerHardcore',     label: 'Hardcore Mode',     type: 'bool' },
        { key: 'ServerPVE',          label: 'PvE Mode',          type: 'bool' },
        { key: 'ServerCrosshair',    label: 'Crosshair',         type: 'bool' },
        { key: 'ShowMapPlayerLocation',    label: 'Show Player Location on Map', type: 'bool' },
        { key: 'AllowThirdPersonPlayer',   label: 'Allow Third Person',           type: 'bool' },
      ]},
      { group: '⚔️ Difficulty & Rates', props: [
        { key: 'DifficultyOffset',              label: 'Difficulty',           type: 'number' },
        { key: 'OverrideOfficialDifficulty',    label: 'Override Difficulty',  type: 'number' },
        { key: 'XPMultiplier',                  label: 'XP Multiplier',        type: 'number' },
        { key: 'TamingSpeedMultiplier',         label: 'Taming Speed',         type: 'number' },
        { key: 'HarvestAmountMultiplier',       label: 'Harvest Rate',         type: 'number' },
        { key: 'HarvestHealthMultiplier',       label: 'Harvest Health',       type: 'number' },
        { key: 'ResourcesRespawnPeriodMultiplier', label: 'Resource Respawn',  type: 'number' },
        { key: 'DayCycleSpeedScale',            label: 'Day Cycle Speed',      type: 'number' },
        { key: 'DayTimeSpeedScale',             label: 'Day Time Speed',       type: 'number' },
        { key: 'NightTimeSpeedScale',           label: 'Night Time Speed',     type: 'number' },
      ]},
      { group: '🦖 Dinos & Taming', props: [
        { key: 'DinoCountMultiplier',            label: 'Dino Spawn Density',   type: 'number' },
        { key: 'DinoDamageMultiplier',           label: 'Wild Dino Damage',     type: 'number' },
        { key: 'DinoResistanceMultiplier',       label: 'Wild Dino Resistance', type: 'number' },
        { key: 'TamedDinoDamageMultiplier',      label: 'Tamed Dino Damage',    type: 'number' },
        { key: 'TamedDinoResistanceMultiplier',  label: 'Tamed Dino Resistance',type: 'number' },
        { key: 'DinoCharacterFoodDrainMultiplier', label:'Dino Food Drain',     type: 'number' },
        { key: 'MaxTamedDinos',                  label: 'Max Tamed Dinos',      type: 'number' },
        { key: 'AllowRaidDinoFeeding',           label: 'Allow Raid Dino Feeding',type: 'bool' },
        { key: 'bAllowFlyerCarryPvE',            label: 'Flyer Carry (PvE)',    type: 'bool' },
      ]},
      { group: '👤 Player', props: [
        { key: 'PlayerCharacterWaterDrainMultiplier',  label: 'Water Drain',    type: 'number' },
        { key: 'PlayerCharacterFoodDrainMultiplier',   label: 'Food Drain',     type: 'number' },
        { key: 'PlayerCharacterStaminaDrainMultiplier',label: 'Stamina Drain',  type: 'number' },
        { key: 'PlayerCharacterHealthRecoveryMultiplier',label:'Health Recovery',type: 'number' },
        { key: 'PlayerDamageMultiplier',    label: 'Player Damage',   type: 'number' },
        { key: 'PlayerResistanceMultiplier',label: 'Player Resistance', type: 'number' },
      ]},
      { group: '🏗 Structures', props: [
        { key: 'StructureResistanceMultiplier',  label: 'Structure Resistance', type: 'number' },
        { key: 'StructureDamageMultiplier',      label: 'Structure Damage',     type: 'number' },
        { key: 'TheMaxStructuresInRange',        label: 'Max Structures in Range', type: 'number' },
        { key: 'DisableStructureDecayPvE',       label: 'Disable Decay (PvE)',  type: 'bool' },
        { key: 'AllowFlyingStaminaRecovery',     label: 'Flyer Stamina Recovery', type: 'bool' },
      ]},
      { group: '🔧 System', props: [
        { key: 'AutoSavePeriodMinutes',        label: 'Auto-save Interval (min)', type: 'number' },
        { key: 'KickIdlePlayersPeriod',        label: 'Kick Idle After (s)',      type: 'number' },
        { key: 'RCONEnabled',                  label: 'RCON Enabled',             type: 'bool' },
        { key: 'RCONPort',                     label: 'RCON Port',                type: 'number' },
        { key: 'EnableExtraStructurePreventionVolumes', label: 'Prevent Griefing Zones', type: 'bool' },
        { key: 'ClampResourceHarvestDamage',   label: 'Clamp Harvest Damage',     type: 'bool' },
      ]},
    ],
  },
  'V Rising': {
    file: 'VRisingServer_Data/StreamingAssets/Settings/ServerGameSettings.json',
    type: 'json',
    props: [
      { group: '🌍 Server', props: [
        { key: 'Name',              label: 'Server Name',     type: 'text', basic: true },
        { key: 'Description',       label: 'Description',     type: 'text' },
        { key: 'MaxConnectedUsers', label: 'Max Players',     type: 'number' },
        { key: 'MaxConnectedAdmins',label: 'Max Admins',      type: 'number' },
        { key: 'Password',          label: 'Password',        type: 'text', basic: true },
        { key: 'ListOnEOSSteam',    label: 'Show in Server List (EOS)',  type: 'bool' },
        { key: 'ListOnSteam',       label: 'Show in Server List (Steam)',type: 'bool' },
        { key: 'AutoSaveCount',     label: 'Autosaves Kept',  type: 'number' },
        { key: 'AutoSaveInterval',  label: 'Autosave Interval (s)', type: 'number' },
      ]},
      { group: '⚔️ Difficulty & Combat', props: [
        { key: 'GameDifficulty',       label: 'Difficulty',           type: 'select', options: ['Relaxed','Normal','Brutal'] },
        { key: 'GameModeType',         label: 'Game Mode',            type: 'select', options: ['PvP','PvE'] },
        { key: 'CastleDamageMode',     label: 'Castle Damage Mode',   type: 'select', options: ['Never','TimeRestricted','Always'] },
        { key: 'SiegeWeaponHealth',    label: 'Siege Weapon Health',  type: 'select', options: ['VeryLow','Low','Normal','High','VeryHigh'] },
        { key: 'PlayerDamageMode',     label: 'Player Damage',        type: 'select', options: ['Enabled','Disabled'] },
        { key: 'CanLootEnemyContainers', label: 'Loot Enemy Bases',   type: 'bool' },
        { key: 'BloodBoundEquipment',  label: 'Blood-Bound Equipment',type: 'bool' },
      ]},
      { group: '🏰 Base & Building', props: [
        { key: 'CastleDecayRateModifier',       label: 'Castle Decay Rate',    type: 'number' },
        { key: 'CastleBloodEssenceDrainModifier', label: 'Blood Essence Drain',type: 'number' },
        { key: 'CastleMinimumDistanceInFloors', label: 'Min Castle Distance',  type: 'number' },
        { key: 'ClanSize',                      label: 'Max Clan Size',        type: 'number' },
        { key: 'BloodEssenceMaxLevel',          label: 'Blood Essence Max',    type: 'number' },
        { key: 'RelicSpawnType',                label: 'Relic Spawn',          type: 'select', options: ['Unique','Plentiful'] },
      ]},
      { group: '📈 Rates & Multipliers', props: [
        { key: 'InventoryStacksModifier',   label: 'Inventory Stack Multiplier',  type: 'number' },
        { key: 'DropTableModifier_General', label: 'General Loot Modifier',       type: 'number' },
        { key: 'DropTableModifier_Missions',label: 'Mission Loot Modifier',       type: 'number' },
        { key: 'MaterialYieldModifier_Global',   label: 'Material Yield Modifier',type: 'number' },
        { key: 'BloodEssenceYieldModifier',      label: 'Blood Essence Yield',    type: 'number' },
        { key: 'DurabilityCostModifier',    label: 'Durability Cost',             type: 'number' },
        { key: 'ItemStackSizeModifier',     label: 'Item Stack Size Multiplier',  type: 'number' },
        { key: 'CraftRateModifier',         label: 'Craft Rate',                  type: 'number' },
        { key: 'ResearchCostModifier',      label: 'Research Cost',               type: 'number' },
      ]},
      { group: '⏱ Time & VBlood', props: [
        { key: 'DayDurationInSeconds',      label: 'Day Length (s)',          type: 'number' },
        { key: 'DayStartHour',              label: 'Day Start Hour',          type: 'number' },
        { key: 'DayEndHour',                label: 'Day End Hour',            type: 'number' },
        { key: 'BuffDurationModifier',      label: 'Buff Duration',           type: 'number' },
        { key: 'PvPProtectionMode',         label: 'PvP Protection',          type: 'select', options: ['Disabled','Short','Medium','Long'] },
        { key: 'DeathContainerPermission',  label: 'Death Container Access',  type: 'select', options: ['ClanMembers','Anyone','OnlyKiller'] },
      ]},
    ],
  },
  'Satisfactory': {
    file: 'FactoryGame/Saved/Config/WindowsServer/Game.ini',
    props: [
      { group: '🌍 Server', props: [
        { key: 'ServerName',            label: 'Server Name',        type: 'text', basic: true },
        { key: 'ServerDescription',     label: 'Description',        type: 'text' },
        { key: 'ServerPassword',        label: 'Client Password',    type: 'text', basic: true },
        { key: 'AdminPassword',         label: 'Admin Password',     type: 'text' },
        { key: 'MaxPlayers',            label: 'Max Players',        type: 'number' },
      ]},
      { group: '⚔️ Gameplay', props: [
        { key: 'AutoPause',             label: 'Auto-Pause When Empty', type: 'bool' },
        { key: 'AutoSaveOnDisconnect',  label: 'Auto-Save on Disconnect', type: 'bool' },
        { key: 'DisableSeasonalEvents', label: 'Disable Seasonal Events', type: 'bool' },
      ]},
      { group: '💾 Saves & Networking', props: [
        { key: 'AutosaveInterval',      label: 'Autosave Interval (s)', type: 'number' },
        { key: 'AutosaveOnRestart',     label: 'Autosave on Restart',   type: 'bool' },
        { key: 'KeepAutosaveCount',     label: 'Autosaves Kept',        type: 'number' },
        { key: 'AdvancedGameSettings',  label: 'Enable Advanced Settings', type: 'bool' },
        { key: 'NetworkQuality',        label: 'Network Quality (0-3)',    type: 'number' },
      ]},
    ],
  },
  '7 Days to Die': {
    file: 'serverconfig.xml',
    type: 'xml',
    props: [
      { group: '🌍 Server', props: [
        { key: 'ServerName',           label: 'Server Name',        type: 'text', basic: true },
        { key: 'ServerDescription',    label: 'Description',        type: 'text' },
        { key: 'ServerWebsiteURL',     label: 'Website URL',        type: 'text' },
        { key: 'ServerPort',           label: 'Port',               type: 'number', basic: true },
        { key: 'ServerMaxPlayerCount', label: 'Max Players',        type: 'number' },
        { key: 'ServerPassword',       label: 'Password',           type: 'text', basic: true },
        { key: 'ServerLoginConfirmationText', label: 'Login Message', type: 'text' },
        { key: 'ServerReservedSlots',  label: 'Reserved Slots',     type: 'number' },
        { key: 'ServerIsPublic',       label: 'Public Server',      type: 'bool' },
        { key: 'ServerVisibility',     label: 'Visibility (0-2)',   type: 'number' },
        { key: 'ServerDisabledNetworkProtocols', label: 'Disabled Protocols', type: 'text' },
      ]},
      { group: '⚔️ Difficulty & Gameplay', props: [
        { key: 'GameDifficulty',       label: 'Difficulty (0-5)',   type: 'number', min: 0, max: 5 },
        { key: 'GameMode',             label: 'Game Mode',          type: 'select', options: ['GameModeSurvival','GameModeCreative'] },
        { key: 'DayNightLength',       label: 'Day Length (min)',   type: 'number' },
        { key: 'DayLightLength',       label: 'Daylight Hours (h)', type: 'number' },
        { key: 'BloodMoonEnemyCount',  label: 'Blood Moon Enemy Count', type: 'number' },
        { key: 'BloodMoonFrequency',   label: 'Blood Moon Days',    type: 'number' },
        { key: 'BloodMoonRange',       label: 'Blood Moon Random Range', type: 'number' },
        { key: 'DropOnDeath',          label: 'Drop on Death',      type: 'select', options: ['0','1','2','3','4'] },
        { key: 'DropOnQuit',           label: 'Drop on Quit',       type: 'select', options: ['0','1','2','3'] },
      ]},
      { group: '🧟 Zombies', props: [
        { key: 'ZombiesRun',           label: 'Zombie Speed (Day)', type: 'select', options: ['0','1','2','3','4'] },
        { key: 'EnemyDifficulty',      label: 'Enemy Difficulty (0-1)', type: 'number' },
        { key: 'EnemySpawnMode',       label: 'Enemy Spawn Mode',   type: 'select', options: ['0','1','2','3','4'] },
        { key: 'ZombieMove',           label: 'Zombie Move Speed',  type: 'select', options: ['0','1','2','3','4'] },
        { key: 'ZombieMoveNight',      label: 'Zombie Move (Night)',type: 'select', options: ['0','1','2','3','4'] },
        { key: 'ZombieFeralMove',      label: 'Feral Zombie Speed', type: 'select', options: ['0','1','2','3','4'] },
        { key: 'ZombieBMMove',         label: 'BloodMoon Zombie Speed', type: 'select', options: ['0','1','2','3','4'] },
      ]},
      { group: '📈 Rates & Multipliers', props: [
        { key: 'XPMultiplier',         label: 'XP Multiplier',      type: 'number' },
        { key: 'LootAbundance',        label: 'Loot Abundance',     type: 'number' },
        { key: 'LootRespawnDays',      label: 'Loot Respawn (days)',type: 'number' },
        { key: 'AirDropFrequency',     label: 'Air Drop Frequency (hrs)', type: 'number' },
        { key: 'AirDropMarker',        label: 'Air Drop Marker',    type: 'bool' },
      ]},
      { group: '🌿 World Generation', props: [
        { key: 'GameWorld',            label: 'World',              type: 'select', options: ['Navezgane','PREGEN10k','PREGEN8k','PREGEN6k','RWG'] },
        { key: 'WorldGenSeed',         label: 'World Seed',         type: 'text' },
        { key: 'WorldGenSize',         label: 'World Size',         type: 'number', placeholder: '4096-16384' },
        { key: 'GameName',             label: 'Save Name',          type: 'text' },
      ]},
      { group: '🏗 Building & Land Claims', props: [
        { key: 'BedrollDeadZoneSize',  label: 'Bedroll Deadzone (m)', type: 'number' },
        { key: 'BedrollExpiryTime',    label: 'Bedroll Expiry (days)',type: 'number' },
        { key: 'LandClaimCount',       label: 'Land Claims per Player', type: 'number' },
        { key: 'LandClaimSize',        label: 'Land Claim Size',    type: 'number' },
        { key: 'LandClaimDeadZone',    label: 'Land Claim Deadzone',type: 'number' },
        { key: 'LandClaimDecayMode',   label: 'Land Claim Decay',   type: 'select', options: ['0','1','2'] },
      ]},
      { group: '🔧 System', props: [
        { key: 'SaveGameFolder',       label: 'Save Folder',        type: 'text' },
        { key: 'ControlPanelEnabled', label: 'Control Panel',      type: 'bool' },
        { key: 'ControlPanelPort',    label: 'Control Panel Port', type: 'number' },
        { key: 'ControlPanelPassword',label: 'Control Panel Password', type: 'text' },
        { key: 'TelnetEnabled',       label: 'Telnet Enabled',     type: 'bool' },
        { key: 'TelnetPort',          label: 'Telnet Port',        type: 'number' },
        { key: 'TelnetPassword',      label: 'Telnet Password',    type: 'text' },
        { key: 'ServerLoginConfirmationText', label: 'Login Message', type: 'text' },
      ]},
    ],
  },
  'CS2': {
    file: 'csgo/cfg/server.cfg',
    props: [
      { group: '🌍 Server', props: [
        { key: 'hostname',           label: 'Server Name',       type: 'text', basic: true },
        { key: 'sv_password',        label: 'Password',          type: 'text', basic: true },
        { key: 'rcon_password',      label: 'RCON Password',     type: 'text' },
        { key: 'sv_maxplayers',      label: 'Max Players',       type: 'number' },
        { key: 'sv_region',          label: 'Region',            type: 'select', options: ['0','1','2','3','4','5','6','7','255'] },
        { key: 'sv_tags',            label: 'Server Tags',       type: 'text' },
      ]},
      { group: '⚔️ Gameplay', props: [
        { key: 'sv_cheats',          label: 'Allow Cheats',      type: 'bool01' },
        { key: 'sv_lan',             label: 'LAN Only',          type: 'bool01' },
        { key: 'mp_friendlyfire',    label: 'Friendly Fire',     type: 'bool01' },
        { key: 'mp_autoteambalance', label: 'Auto Team Balance', type: 'bool01' },
        { key: 'mp_timelimit',       label: 'Time Limit (min)',  type: 'number' },
        { key: 'mp_maxrounds',       label: 'Max Rounds',        type: 'number' },
        { key: 'mp_warmuptime',      label: 'Warmup Time (s)',   type: 'number' },
        { key: 'mp_freezetime',      label: 'Freeze Time (s)',   type: 'number' },
        { key: 'mp_roundtime',       label: 'Round Time (min)',  type: 'number' },
        { key: 'mp_startmoney',      label: 'Start Money',       type: 'number' },
        { key: 'mp_maxmoney',        label: 'Max Money',         type: 'number' },
        { key: 'mp_c4timer',         label: 'C4 Timer (s)',      type: 'number' },
        { key: 'mp_buytime',         label: 'Buy Time (s)',      type: 'number' },
        { key: 'sv_alltalk',         label: 'All Talk',          type: 'bool01' },
        { key: 'sv_deadtalk',        label: 'Dead Talk',         type: 'bool01' },
        { key: 'sv_pausable',        label: 'Pausable',          type: 'bool01' },
      ]},
      { group: '🎮 Match Format', props: [
        { key: 'game_type',          label: 'Game Type',         type: 'select', options: ['0','1','2','3'] },
        { key: 'game_mode',          label: 'Game Mode',         type: 'select', options: ['0','1','2','3'] },
        { key: 'mp_teamname_1',      label: 'Team 1 Name',       type: 'text' },
        { key: 'mp_teamname_2',      label: 'Team 2 Name',       type: 'text' },
        { key: 'mp_overtime_enable', label: 'Overtime Enabled',  type: 'bool01' },
        { key: 'mp_overtime_maxrounds', label: 'Overtime Rounds', type: 'number' },
        { key: 'mp_overtime_startmoney',label: 'Overtime Start Money', type: 'number' },
      ]},
      { group: '⚙️ Performance & Network', props: [
        { key: 'sv_mincmdrate',      label: 'Min CMD Rate',      type: 'number' },
        { key: 'sv_maxcmdrate',      label: 'Max CMD Rate',      type: 'number' },
        { key: 'sv_minrate',         label: 'Min Rate',          type: 'number' },
        { key: 'sv_maxrate',         label: 'Max Rate',          type: 'number' },
        { key: 'sv_mintickrate',     label: 'Min Tick Rate',     type: 'number' },
        { key: 'sv_maxtickrate',     label: 'Max Tick Rate',     type: 'number' },
        { key: 'fps_max',            label: 'FPS Cap',           type: 'number' },
      ]},
    ],
  },
  'Terraria': {
    file: 'serverconfig.txt',
    props: [
      { group: '🌍 Server', props: [
        { key: 'worldname',          label: 'World Name',        type: 'text', basic: true },
        { key: 'motd',               label: 'Message of Day',    type: 'text' },
        { key: 'port',               label: 'Port',              type: 'number', basic: true },
        { key: 'maxplayers',         label: 'Max Players',       type: 'number' },
        { key: 'password',           label: 'Password',          type: 'text', basic: true },
        { key: 'priority',           label: 'Process Priority',  type: 'select', options: ['0','1','2','3','4','5'] },
      ]},
      { group: '🌿 World Generation', props: [
        { key: 'autocreate',         label: 'World Size',        type: 'select', options: ['1','2','3'] },
        { key: 'difficulty',         label: 'Difficulty',        type: 'select', options: ['0','1','2','3'] },
        { key: 'seed',               label: 'World Seed',        type: 'text', placeholder: 'Leave blank for random' },
        { key: 'worldpath',          label: 'World Path',        type: 'text' },
        { key: 'banlist',            label: 'Banlist File',      type: 'text' },
      ]},
      { group: '⚙️ Server Options', props: [
        { key: 'secure',             label: 'VAC Secure',        type: 'bool01' },
        { key: 'language',           label: 'Language',          type: 'text', placeholder: 'en-US' },
        { key: 'upnp',               label: 'UPnP',              type: 'bool01' },
        { key: 'npcstream',          label: 'NPC Stream',        type: 'number' },
        { key: 'lowpriority',        label: 'Low Priority',      type: 'bool01' },
        { key: 'announcementboxrange', label: 'Announcement Box Range', type: 'number' },
      ]},
    ],
  },
  'Enshrouded': {
    file: 'enshrouded_server.json',
    type: 'json',
    props: [
      { group: '🌍 Server', props: [
        { key: 'name',                label: 'Server Name',        type: 'text', basic: true },
        { key: 'password',            label: 'Password',           type: 'text', basic: true },
        { key: 'gamePort',            label: 'Game Port',          type: 'number', basic: true },
        { key: 'queryPort',           label: 'Query Port',         type: 'number' },
        { key: 'slotCount',           label: 'Max Players',        type: 'number' },
        { key: 'ip',                  label: 'Bind IP',            type: 'text', placeholder: '0.0.0.0' },
        { key: 'saveDirectory',       label: 'Save Directory',     type: 'text' },
        { key: 'logDirectory',        label: 'Log Directory',      type: 'text' },
      ]},
      { group: '⚔️ Difficulty & Rates', props: [
        { key: 'gameSettingsPreset',        label: 'Preset',                type: 'select', options: ['Default','Relaxed','Hard','Custom'] },
        { key: 'playerHealthFactor',        label: 'Player Health',         type: 'number' },
        { key: 'playerManaFactor',          label: 'Player Mana',           type: 'number' },
        { key: 'playerStaminaFactor',       label: 'Player Stamina',        type: 'number' },
        { key: 'playerBodyHeatFactor',      label: 'Player Body Heat',      type: 'number' },
        { key: 'enableDurability',          label: 'Enable Durability',     type: 'bool' },
        { key: 'enableStarvingDebuff',      label: 'Starving Debuff',       type: 'bool' },
        { key: 'foodBuffDurationFactor',    label: 'Food Buff Duration',    type: 'number' },
        { key: 'fromHungerToStarving',      label: 'Hunger → Starving Time',type: 'number' },
        { key: 'shroudTimeFactor',          label: 'Shroud Time Multiplier',type: 'number' },
      ]},
      { group: '⚙️ Combat', props: [
        { key: 'tombstoneMode',             label: 'Tombstone Mode',        type: 'select', options: ['AddBackpackMaterials','Everything','None'] },
        { key: 'enableGliderTurbulences',   label: 'Glider Turbulences',    type: 'bool' },
        { key: 'weatherFrequency',          label: 'Weather Frequency',     type: 'select', options: ['Disabled','Rare','Normal','Often'] },
        { key: 'miningDamageFactor',        label: 'Mining Damage',         type: 'number' },
        { key: 'plantGrowthSpeedFactor',    label: 'Plant Growth Speed',    type: 'number' },
        { key: 'resourceDropStackAmountFactor', label: 'Resource Drop Multiplier', type: 'number' },
      ]},
      { group: '🎁 Loot & XP', props: [
        { key: 'factoryProductionSpeedFactor', label: 'Factory Speed',      type: 'number' },
        { key: 'perkUpgradeRecyclingFactor',   label: 'Perk Recycling',      type: 'number' },
        { key: 'perkCostFactor',            label: 'Perk Cost',              type: 'number' },
        { key: 'experienceCombatFactor',    label: 'Combat XP',              type: 'number' },
        { key: 'experienceMiningFactor',    label: 'Mining XP',              type: 'number' },
        { key: 'experienceExplorationQuestsFactor', label: 'Exploration XP', type: 'number' },
        { key: 'randomSpawnerAmount',       label: 'Random Spawn Amount',    type: 'select', options: ['Off','Few','Normal','Many'] },
        { key: 'aggroPoolAmount',           label: 'Aggro Pool',             type: 'select', options: ['Off','Few','Normal','Many'] },
      ]},
    ],
  },
  'Palworld': {
    file: 'Pal/Saved/Config/WindowsServer/PalWorldSettings.ini',
    props: [
      { group: '🌍 Server', props: [
        { key: 'ServerName',        label: 'Server Name',     type: 'text', basic: true },
        { key: 'ServerDescription', label: 'Description',     type: 'text' },
        { key: 'ServerPassword',    label: 'Password',        type: 'text', basic: true },
        { key: 'AdminPassword',     label: 'Admin Password',  type: 'text' },
        { key: 'PublicPort',        label: 'Port',            type: 'number', basic: true },
        { key: 'ServerPlayerMaxNum',label: 'Max Players',     type: 'number' },
        { key: 'CoopPlayerMaxNum',  label: 'Max Co-op Players', type: 'number' },
      ]},
      { group: '🌐 Community Listing', props: [
        { key: 'showInPublicList', label: 'Show in Community Server List',
          type: 'serverBool',
          basic: true,
          desc: 'Adds -publiclobby flag + EpicApp=PalServer. Also requires port 27015 (TCP/UDP) open in firewall.' },
      ]},
      { group: '⚔️ Difficulty & Rates', props: [
        { key: 'Difficulty',        label: 'Difficulty',      type: 'select', options: ['None','Normal','Difficult'] },
        { key: 'ExpRate',           label: 'XP Rate',         type: 'number' },
        { key: 'PalCaptureRate',    label: 'Pal Capture Rate',type: 'number' },
        { key: 'PalSpawnNumRate',   label: 'Pal Spawn Rate',  type: 'number' },
        { key: 'PalDamageRateAttack',label:'Pal Damage Dealt',type: 'number' },
        { key: 'PalDamageRateDefense',label:'Pal Damage Taken',type: 'number' },
        { key: 'PlayerDamageRateAttack',label:'Player Damage Dealt',type: 'number' },
        { key: 'PlayerDamageRateDefense',label:'Player Damage Taken',type: 'number' },
      ]},
      { group: '⏱ Day/Night & Weather', props: [
        { key: 'DayTimeSpeedRate',       label: 'Day Time Speed',     type: 'number' },
        { key: 'NightTimeSpeedRate',     label: 'Night Time Speed',   type: 'number' },
        { key: 'PlayerStomachDecreaceRate', label: 'Player Hunger Rate',    type: 'number' },
        { key: 'PlayerStaminaDecreaceRate', label: 'Player Stamina Drain',   type: 'number' },
        { key: 'PlayerAutoHPRegeneRate',    label: 'Player Auto Heal Rate',  type: 'number' },
        { key: 'PlayerAutoHpRegeneRateInSleep', label: 'Player Heal Sleep Rate', type: 'number' },
      ]},
      { group: '🐾 Pals', props: [
        { key: 'PalStomachDecreaceRate',  label: 'Pal Hunger Rate',    type: 'number' },
        { key: 'PalStaminaDecreaceRate',  label: 'Pal Stamina Drain',  type: 'number' },
        { key: 'PalAutoHPRegeneRate',     label: 'Pal Auto Heal Rate', type: 'number' },
        { key: 'PalEggDefaultHatchingTime', label: 'Egg Hatch Time (hrs)', type: 'number' },
      ]},
      { group: '🏗 Building & Base', props: [
        { key: 'BuildObjectDamageRate',   label: 'Building Damage Rate', type: 'number' },
        { key: 'BuildObjectDeteriorationDamageRate', label: 'Building Decay Rate', type: 'number' },
        { key: 'CollectionDropRate',      label: 'Gather Drop Rate',   type: 'number' },
        { key: 'CollectionObjectHpRate',  label: 'Gather Object HP',   type: 'number' },
        { key: 'CollectionObjectRespawnSpeedRate', label: 'Gather Respawn Speed', type: 'number' },
        { key: 'EnemyDropItemRate',       label: 'Enemy Item Drop Rate', type: 'number' },
        { key: 'GuildPlayerMaxNum',       label: 'Max Guild Size',     type: 'number' },
        { key: 'BaseCampWorkerMaxNum',    label: 'Max Base Workers',   type: 'number' },
      ]},
      { group: '💀 Death & PvP', props: [
        { key: 'DeathPenalty',            label: 'Death Penalty',
          type: 'select', options: ['None','Item','ItemAndEquipment','All'] },
        { key: 'bEnablePlayerToPlayerDamage', label: 'PvP Damage Enabled', type: 'bool' },
        { key: 'bEnableFriendlyFire',     label: 'Friendly Fire',      type: 'bool' },
        { key: 'bEnableInvaderEnemy',     label: 'Enable Raid Attacks', type: 'bool' },
        { key: 'bActiveUNKO',             label: 'Active UNKO',        type: 'bool' },
        { key: 'bEnableAimAssistPad',     label: 'Aim Assist (Controller)', type: 'bool' },
        { key: 'bEnableAimAssistKeyboard',label: 'Aim Assist (Keyboard)',   type: 'bool' },
      ]},
      { group: '🔧 System', props: [
        { key: 'DropItemMaxNum',          label: 'Max Dropped Items',  type: 'number' },
        { key: 'DropItemMaxNum_UNKO',     label: 'Max UNKO Drops',     type: 'number' },
        { key: 'DropItemAliveMaxHours',   label: 'Item Despawn (hrs)', type: 'number' },
        { key: 'bAutoResetGuildNoOnlinePlayers', label: 'Auto-Reset Empty Guilds', type: 'bool' },
        { key: 'AutoResetGuildTimeNoOnlinePlayers', label: 'Guild Reset Time (hrs)', type: 'number' },
        { key: 'AutoSaveSpan',            label: 'Auto-save Interval (s)', type: 'number' },
        { key: 'bIsMultiplay',            label: 'Multiplayer Enabled',type: 'bool' },
        { key: 'bIsPvP',                  label: 'PvP Enabled',        type: 'bool' },
        { key: 'bHardcore',               label: 'Hardcore Mode',      type: 'bool' },
        { key: 'RCONEnabled',             label: 'RCON Enabled',       type: 'bool' },
        { key: 'RCONPort',                label: 'RCON Port',          type: 'number' },
      ]},
      { group: '🌐 Cross-Server (Global Palbox)', props: [
        { key: 'bAllowGlobalPalboxExport', label: 'Allow Global Palbox Export', type: 'bool' },
        { key: 'bAllowGlobalPalboxImport', label: 'Allow Global Palbox Import', type: 'bool' },
      ]},
    ],
  },
};
// Ark: Survival Ascended uses the same GameUserSettings.ini schema as Evolved,
// plus a Launch Options group for ASA-only launch flags (server fields, not ini keys).
GAME_CONFIG_DEFS['Ark: Survival Ascended'] = {
  file: GAME_CONFIG_DEFS['Ark: Survival Evolved'].file,
  props: [
    ...GAME_CONFIG_DEFS['Ark: Survival Evolved'].props,
    { group: '🚀 Launch Options', props: [
      { key: 'noBattlEye', label: 'Disable BattlEye Anti-Cheat', type: 'serverBool',
        desc: 'Adds -NoBattlEye at launch. Some players need this to connect to unofficial servers. Restart to apply.' },
    ]},
  ],
};

// FiveM: fields live on the server object and are written into server.cfg on start.
GAME_CONFIG_DEFS['FiveM'] = {
  file: 'server-data/server.cfg',
  props: [
    { group: '🚗 FiveM Server', props: [
      { key: 'licenseKey', label: 'Cfx.re License Key', type: 'serverText', secret: true, basic: true,
        desc: "Required. Get a free key at keymaster.fivem.net — the server won't start without it." },
      { key: 'name',       label: 'Server Name (hostname)', type: 'serverText', basic: true },
      { key: 'maxPlayers', label: 'Max Players', type: 'serverNumber', placeholder: '32' },
      { key: 'port',       label: 'Port', type: 'serverNumber', placeholder: '30120' },
    ]},
  ],
};

// ── Arma 3 server.cfg (key = value;) ─────────────────────────────────────────
// Arma's config is its own C-like format, so it gets a dedicated parse/serialize
// pass rather than the generic ini/cfg one. Only TOP-LEVEL keys are read or
// rewritten — anything nested inside a `class Missions { ... }` block is left
// exactly as the user wrote it.
function armaCfgDepth(line, depth) {
  for (const ch of line) { if (ch === '{') depth++; else if (ch === '}') depth--; }
  return depth;
}
function parseArmaCfg(raw) {
  const props = {};
  let depth = 0;
  for (const rawLine of String(raw).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('//') || line.startsWith('#')) continue;
    const startDepth = depth;
    depth = armaCfgDepth(line, depth);
    if (startDepth !== 0 || line.startsWith('class')) continue;
    // Bare identifiers only, so array keys (motd[]) are skipped rather than mangled.
    const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*;?$/);
    if (!m) continue;
    let v = m[2].trim();
    if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1);
    props[m[1]] = v;
  }
  return props;
}
function patchArmaCfg(raw, props, def) {
  const strings = new Set(def?.strings || []);
  const fmt = (k, v) => `${k} = ${strings.has(k) ? '"' + String(v).replace(/"/g, "'") + '"' : String(v)};`;
  const remaining = new Map(Object.entries(props || {}));
  let depth = 0;
  const out = String(raw).split(/\r?\n/).map(rawLine => {
    const line = rawLine.trim();
    if (!line || line.startsWith('//') || line.startsWith('#')) return rawLine;
    const startDepth = depth;
    depth = armaCfgDepth(line, depth);
    if (startDepth !== 0 || line.startsWith('class')) return rawLine;
    const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=/);
    if (!m || !remaining.has(m[1])) return rawLine;
    const val = remaining.get(m[1]);
    remaining.delete(m[1]);
    return rawLine.match(/^\s*/)[0] + fmt(m[1], val);
  });
  // Anything the file didn't already carry gets appended at the end.
  for (const [k, v] of remaining) out.push(fmt(k, v));
  return out.join('\n');
}

GAME_CONFIG_DEFS['Arma 3'] = {
  file: 'server.cfg',
  type: 'armacfg',
  // Keys Arma expects as quoted strings; everything else is written bare.
  strings: ['hostname', 'password', 'passwordAdmin', 'serverCommandPassword', 'logFile', 'timeStampFormat'],
  props: [
    { group: '🌍 Server', props: [
      { key: 'hostname',              label: 'Server Name',      type: 'text',   basic: true },
      { key: 'password',              label: 'Join Password',    type: 'text',   basic: true, desc: 'Leave empty for a public server.' },
      { key: 'passwordAdmin',         label: 'Admin Password',   type: 'text',   desc: 'Used in-game with #login to take admin.' },
      { key: 'serverCommandPassword', label: 'Command Password', type: 'text',   desc: 'Lets a voted-in admin run server commands.' },
      { key: 'maxPlayers',            label: 'Max Players',      type: 'number', basic: true },
    ]},
    { group: '🛡 Security', props: [
      { key: 'verifySignatures', label: 'Verify Signatures',   type: 'select', options: ['0','1','2'],
        desc: '2 = only signed mods may connect (recommended). 0 = no checks.' },
      { key: 'BattlEye',         label: 'BattlEye Anti-Cheat', type: 'bool01' },
      { key: 'kickDuplicate',    label: 'Kick Duplicate IDs',  type: 'bool01' },
      { key: 'persistent',       label: 'Persistent Mission',  type: 'bool01',
        desc: 'Keeps the mission running after the last player leaves.' },
    ]},
    { group: '🗳 Voting', props: [
      { key: 'voteMissionPlayers', label: 'Players Before Voting', type: 'number' },
      { key: 'voteThreshold',      label: 'Vote Threshold',        type: 'number',
        desc: 'Share of players needed to pass a vote (0.33 = one third).' },
    ]},
    { group: '🎙 Voice', props: [
      { key: 'disableVoN',      label: 'Disable Voice Chat', type: 'bool01' },
      { key: 'vonCodecQuality', label: 'Voice Quality',      type: 'number', desc: '1–30; higher uses more bandwidth.' },
    ]},
    { group: '📝 Logging', props: [
      { key: 'logFile',         label: 'Log File',          type: 'text' },
      { key: 'timeStampFormat', label: 'Timestamps',        type: 'select', options: ['none','short','full'] },
      { key: 'motdInterval',    label: 'MOTD Interval (s)', type: 'number' },
    ]},
  ],
};

// ── Arma Reforger config (nested JSON) ───────────────────────────────────────
// Reforger's server.json nests its settings (game.name, game.gameProperties.*),
// whereas the plain 'json' type edits flat top-level keys. So this schema keys
// its props by dot path and gets a 'jsonpath' reader/writer, which also means the
// renderer needs no changes — it just sees a key it can round-trip.
function getJsonPath(obj, dotted) {
  let cur = obj;
  for (const part of String(dotted).split('.')) {
    if (cur == null || typeof cur !== 'object') return undefined;
    cur = cur[part];
  }
  return cur;
}
function setJsonPath(obj, dotted, value) {
  const parts = String(dotted).split('.');
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const p = parts[i];
    if (cur[p] == null || typeof cur[p] !== 'object' || Array.isArray(cur[p])) cur[p] = {};
    cur = cur[p];
  }
  cur[parts[parts.length - 1]] = value;
}
// The editor hands everything back as a string; Reforger's parser is strict about
// types, so coerce by what the schema says the field is.
function coerceConfigValue(raw, type) {
  if (type === 'number') {
    const n = Number(raw);
    return Number.isFinite(n) ? n : 0;
  }
  if (type === 'bool') return raw === true || String(raw).toLowerCase() === 'true';
  return String(raw);
}

GAME_CONFIG_DEFS['Arma Reforger'] = {
  file: 'configs/server.json',
  type: 'jsonpath',
  props: [
    { group: '🌍 Server', props: [
      { key: 'game.name',          label: 'Server Name',   type: 'text',   basic: true },
      { key: 'game.password',      label: 'Join Password', type: 'text',   basic: true, desc: 'Leave empty for a public server.' },
      { key: 'game.passwordAdmin', label: 'Admin Password',type: 'text' },
      { key: 'game.maxPlayers',    label: 'Max Players',   type: 'number', basic: true, desc: '1–128.' },
      { key: 'bindPort',           label: 'Game Port',     type: 'number', desc: 'UDP. The A2S query port (17777) must also be open.' },
      { key: 'a2s.port',           label: 'Query Port',    type: 'number', desc: 'UDP. Without this the server will not appear in the browser.' },
      { key: 'game.visible',       label: 'Show in Server Browser', type: 'bool' },
    ]},
    { group: '🎮 Gameplay', props: [
      { key: 'game.crossPlatform',                    label: 'Allow Console Players', type: 'bool',
        desc: 'Crossplay. Console players cannot join servers running PC-only mods.' },
      { key: 'game.gameProperties.disableThirdPerson', label: 'Force First Person',   type: 'bool' },
      { key: 'game.gameProperties.battlEye',           label: 'BattlEye Anti-Cheat',  type: 'bool' },
      { key: 'game.gameProperties.VONDisableUI',       label: 'Hide Voice Chat UI',   type: 'bool' },
      { key: 'game.gameProperties.VONCanTransmitCrossFaction', label: 'Cross-Faction Voice', type: 'bool' },
      { key: 'game.modsRequiredByDefault',             label: 'Require Mods to Join', type: 'bool' },
    ]},
    { group: '🖥 Performance', props: [
      { key: 'game.gameProperties.serverMaxViewDistance',  label: 'Max View Distance',  type: 'number', desc: '500–10000. Lower costs less CPU.' },
      { key: 'game.gameProperties.networkViewDistance',    label: 'Network View Distance', type: 'number', desc: '500–5000.' },
      { key: 'game.gameProperties.serverMinGrassDistance', label: 'Min Grass Distance', type: 'number', desc: '0, or 50–150.' },
      { key: 'game.gameProperties.fastValidation',         label: 'Fast Validation',    type: 'bool' },
    ]},
  ],
};

// Enhanced read-config that handles multiple file types
ipcMain.handle('read-server-config', (e, id) => {
  const server = appData.servers.find(s => s.id === id);
  if (!server?.installDir) return { ok: false, error: 'No install directory' };

  if (server.game === 'Minecraft') {
    const propsPath = path.join(server.installDir, 'server.properties');
    if (!fs.existsSync(propsPath)) return { ok: false, error: 'server.properties not found. Start the server once to generate it.' };
    const raw = fs.readFileSync(propsPath, 'utf8');
    const props = {};
    raw.split('\n').forEach(line => {
      line = line.trim();
      if (!line || line.startsWith('#')) return;
      const eq = line.indexOf('=');
      if (eq === -1) return;
      props[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
    });
    return { ok: true, type: 'minecraft', props };
  }

  // Steam game configs
  const def = GAME_CONFIG_DEFS[server.game];
  if (def) {
    // Prefer the exact path from the schema (e.g. 'Pal/Saved/Config/WindowsServer/PalWorldSettings.ini')
    // Falls back to a recursive search if the file isn't at the expected location.
    let configPath = null;
    if (def.file) {
      const expected = path.join(server.installDir, def.file.replace(/\//g, path.sep));
      if (fs.existsSync(expected)) configPath = expected;
    }
    if (!configPath) {
      configPath = findFileRecursive(server.installDir, def.file?.split('/').pop() || '', 6);
    }

    // Palworld: auto-generate the config from our embedded template if it doesn't exist yet
    if (!configPath && server.game === 'Palworld') {
      try {
        syncServerConfig(server.id, server, /* isInstall */ false);
        const expected = path.join(server.installDir, 'Pal', 'Saved', 'Config', 'WindowsServer', 'PalWorldSettings.ini');
        if (fs.existsSync(expected)) configPath = expected;
      } catch(e) {}
    }

    // Arma 3: write the seed server.cfg if there isn't one yet (e.g. an imported
    // server that never had one), so the editor is usable immediately.
    if (!configPath && server.game === 'Arma 3') {
      try {
        syncServerConfig(server.id, server, /* isInstall */ false);
        const expected = path.join(server.installDir, 'server.cfg');
        if (fs.existsSync(expected)) configPath = expected;
      } catch (e) {}
    }

    // ARK: generate a seed GameUserSettings.ini if the game hasn't written one yet,
    // so the config editor is usable instead of stuck on "Config file not found".
    if (!configPath && (server.game === 'Ark: Survival Ascended' || server.game === 'Ark: Survival Evolved')) {
      try { const p = ensureArkConfig(server); if (fs.existsSync(p)) configPath = p; } catch (e) {}
    }

    if (!configPath) {
      return { ok: true, type: 'steam', game: server.game, props: {}, defs: def, empty: true,
        error: `Config file not found. Start the server once to generate it.` };
    }

    try {
      const raw = fs.readFileSync(configPath, 'utf8');
      let props = {};

      if (def.type === 'json') {
        try { props = JSON.parse(raw); } catch(e) {}
      } else if (def.type === 'jsonpath') {
        // Flatten only the paths the schema declares — the renderer keys off them.
        try {
          const parsed = JSON.parse(raw);
          for (const group of def.props) {
            for (const prop of group.props) {
              const v = getJsonPath(parsed, prop.key);
              if (v !== undefined) props[prop.key] = typeof v === 'boolean' ? String(v) : v;
            }
          }
        } catch(e) {}
      } else if (def.type === 'armacfg') {
        props = parseArmaCfg(raw);
      } else if (def.type === 'xml') {
        // Parse XML property elements: <property name="key" value="val"/>
        const matches = raw.matchAll(/<property[^>]+name="([^"]+)"[^>]+value="([^"]*)"/g);
        for (const m of matches) props[m[1]] = m[2];
      } else {
        // INI/CFG style: key=value or key value
        raw.split('\n').forEach(line => {
          line = line.trim();
          if (!line || line.startsWith('#') || line.startsWith(';') || line.startsWith('[')) return;
          const eq = line.indexOf('=');
          if (eq > -1) {
            props[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
          } else {
            const sp = line.indexOf(' ');
            if (sp > -1) props[line.slice(0, sp).trim()] = line.slice(sp + 1).trim();
          }
        });

        // Palworld special case: values are crammed inside OptionSettings=(...)
        // Extract them so the UI can render each field individually
        if (server.game === 'Palworld' && props.OptionSettings) {
          const inner = props.OptionSettings.replace(/^\(/, '').replace(/\)$/, '');
          // Split on commas that aren't inside quoted strings
          const parts = [];
          let current = '', inQuote = false;
          for (const ch of inner) {
            if (ch === '"') { inQuote = !inQuote; current += ch; }
            else if (ch === ',' && !inQuote) { parts.push(current); current = ''; }
            else current += ch;
          }
          if (current.trim()) parts.push(current);
          for (const p of parts) {
            const eq = p.indexOf('=');
            if (eq > -1) {
              const k = p.slice(0, eq).trim();
              let v = p.slice(eq + 1).trim();
              // Strip surrounding quotes on string values
              if (v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1);
              props[k] = v;
            }
          }
          delete props.OptionSettings; // hide the raw tuple from UI
        }
      }

      return { ok: true, type: 'steam', game: server.game, props, defs: def, configPath };
    } catch(err) {
      return { ok: false, error: err.message };
    }
  }

  return { ok: true, type: 'unsupported', game: server.game };
});

// Write steam game config
ipcMain.handle('write-steam-config', (e, { id, props, configPath }) => {
  const server = appData.servers.find(s => s.id === id);
  if (!server?.installDir || !configPath) return { ok: false };

  try {
    const def = GAME_CONFIG_DEFS[server.game];
    if (!def) return { ok: false, error: 'No config definition' };

    if (def.type === 'json') {
      const existing = JSON.parse(fs.readFileSync(configPath, 'utf8') || '{}');
      const merged = { ...existing, ...props };
      fs.writeFileSync(configPath, JSON.stringify(merged, null, 2));
    } else if (def.type === 'jsonpath') {
      // Merge into the file that is there, so anything the schema does not
      // cover (mods, operating, rcon) survives an edit.
      let doc = {};
      try { doc = JSON.parse(fs.readFileSync(configPath, 'utf8') || '{}'); } catch(e) { doc = {}; }
      const typeOf = {};
      for (const group of def.props) for (const prop of group.props) typeOf[prop.key] = prop.type;
      for (const [key, val] of Object.entries(props)) {
        if (!(key in typeOf)) continue;  // never write keys the schema does not own
        setJsonPath(doc, key, coerceConfigValue(val, typeOf[key]));
      }
      fs.writeFileSync(configPath, JSON.stringify(doc, null, 2));
    } else if (def.type === 'armacfg') {
      fs.writeFileSync(configPath, patchArmaCfg(fs.readFileSync(configPath, 'utf8'), props, def));
    } else if (def.type === 'xml') {
      let raw = fs.readFileSync(configPath, 'utf8');
      for (const [key, val] of Object.entries(props)) {
        raw = raw.replace(
          new RegExp(`(<property[^>]+name="${key}"[^>]+value=")[^"]*(")`),
          `$1${val}$2`
        );
      }
      fs.writeFileSync(configPath, raw);
    } else {
      // INI/CFG
      let raw = fs.readFileSync(configPath, 'utf8');

      // Palworld special case: all settings live inside OptionSettings=(...)
      if (server.game === 'Palworld' && raw.includes('OptionSettings=(')) {
        // Extract, patch, and re-serialize the tuple
        const tupleMatch = raw.match(/OptionSettings=\(([\s\S]*?)\)/);
        if (tupleMatch) {
          const inner = tupleMatch[1];
          // Parse existing tuple into a Map preserving order
          const existing = new Map();
          const parts = [];
          let current = '', inQuote = false;
          for (const ch of inner) {
            if (ch === '"') { inQuote = !inQuote; current += ch; }
            else if (ch === ',' && !inQuote) { parts.push(current); current = ''; }
            else current += ch;
          }
          if (current.trim()) parts.push(current);
          for (const p of parts) {
            const eq = p.indexOf('=');
            if (eq > -1) existing.set(p.slice(0, eq).trim(), p.slice(eq + 1).trim());
          }
          // Apply changes from props
          const stringKeys = new Set(['ServerName','ServerDescription','ServerPassword','AdminPassword','PublicIP','RegionCode','BanListURL']);
          for (const [k, v] of Object.entries(props)) {
            if (stringKeys.has(k)) {
              existing.set(k, `"${String(v).replace(/"/g,'')}"`);
            } else {
              // Palworld writes bools as True/False — normalize so toggles match its format.
              let val = String(v);
              if (/^(true|false)$/i.test(val)) val = val.toLowerCase() === 'true' ? 'True' : 'False';
              existing.set(k, val);
            }
          }
          const newTuple = Array.from(existing.entries()).map(([k,v]) => `${k}=${v}`).join(',');
          raw = raw.replace(/OptionSettings=\([\s\S]*?\)/, `OptionSettings=(${newTuple})`);
          fs.writeFileSync(configPath, raw);
          return { ok: true };
        }
      }

      const lines = raw.split('\n');
      const updated = new Set();
      const result = lines.map(line => {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';') || trimmed.startsWith('[')) return line;
        const eq = trimmed.indexOf('=');
        const sp = trimmed.indexOf(' ');
        const sep = eq > -1 ? eq : sp;
        if (sep === -1) return line;
        const key = trimmed.slice(0, sep).trim();
        if (key in props) { updated.add(key); return `${key}${eq > -1 ? '=' : ' '}${props[key]}`; }
        return line;
      });
      // Append any new keys. For ARK, place them in the correct section (most under
      // [ServerSettings]; SessionName/MaxPlayers in their own) instead of dumping them
      // at the end of the file, which would land them under the wrong section.
      const isArk = server.game === 'Ark: Survival Ascended' || server.game === 'Ark: Survival Evolved';
      const newEntries = Object.entries(props).filter(([k]) => !updated.has(k));
      if (isArk && newEntries.length) {
        const sectionFor = (k) => k === 'SessionName' ? '[SessionSettings]'
          : k === 'MaxPlayers' ? '[/Script/Engine.GameSession]' : '[ServerSettings]';
        const groups = {};
        for (const [k, v] of newEntries) (groups[sectionFor(k)] = groups[sectionFor(k)] || []).push(`${k}=${v}`);
        for (const [sec, entries] of Object.entries(groups)) {
          const idx = result.findIndex(l => l.trim() === sec);
          if (idx > -1) result.splice(idx + 1, 0, ...entries);
          else result.push(sec, ...entries);
        }
      } else {
        for (const [k, v] of newEntries) result.push(`${k}=${v}`);
      }
      fs.writeFileSync(configPath, result.join('\n'));
    }
    return { ok: true };
  } catch(err) { return { ok: false, error: err.message }; }
});

ipcMain.handle('write-server-config', (e, { id, props }) => {
  const server = appData.servers.find(s => s.id === id);
  if (!server?.installDir) return { ok: false };
  const propsPath = path.join(server.installDir, 'server.properties');
  if (!fs.existsSync(propsPath)) return { ok: false, error: 'server.properties not found' };

  // Read existing file to preserve comments and ordering
  const raw = fs.readFileSync(propsPath, 'utf8');
  const lines = raw.split('\n');
  const updated = lines.map(line => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) return line;
    const eq = trimmed.indexOf('=');
    if (eq === -1) return line;
    const key = trimmed.slice(0, eq).trim();
    if (key in props) return `${key}=${props[key]}`;
    return line;
  });

  // Add any new keys that weren't in the file
  const existingKeys = new Set(lines.map(l => l.split('=')[0].trim()));
  Object.entries(props).forEach(([k, v]) => {
    if (!existingKeys.has(k)) updated.push(`${k}=${v}`);
  });

  fs.writeFileSync(propsPath, updated.join('\n'));
  return { ok: true };
});

function findFileRecursive(dir, name, maxDepth = 3) {
  if (maxDepth === 0) return null;
  try {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === name) return path.join(dir, entry.name);
      if (entry.isDirectory()) {
        const found = findFileRecursive(path.join(dir, entry.name), name, maxDepth - 1);
        if (found) return found;
      }
    }
  } catch(e) {}
  return null;
}



// ── Backup System ─────────────────────────────────────────────────────────────
const BACKUPS_DIR = path.join(USER_DATA, 'backups');
fs.mkdirSync(BACKUPS_DIR, { recursive: true });

function getServerBackupDir(serverId) {
  const dir = path.join(BACKUPS_DIR, serverId);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function getBackupList(serverId) {
  const dir = getServerBackupDir(serverId);
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter(e => e.isDirectory())
      .map(e => {
        const full = path.join(dir, e.name);
        const meta = path.join(full, 'backup-meta.json');
        let info = {};
        try { info = JSON.parse(fs.readFileSync(meta, 'utf8')); } catch(err) {}
        return {
          id:      e.name,
          path:    full,
          size:    getDirSize(full),
          created: info.created || e.name,
          label:   info.label   || e.name,
          trigger: info.trigger || 'manual',
        };
      })
      .sort((a, b) => b.created - a.created);
  } catch(e) { return []; }
}

async function createBackup(serverId, label = 'Manual backup', trigger = 'manual') {
  const server = appData.servers.find(s => s.id === serverId);
  if (!server?.installDir || !fs.existsSync(server.installDir)) {
    throw new Error('Server install directory not found');
  }

  const backupId  = `backup_${Date.now()}`;
  const backupDir = path.join(getServerBackupDir(serverId), backupId);
  fs.mkdirSync(backupDir, { recursive: true });

  log(serverId, 'info', `Creating backup: ${label}...`);

  // Determine what to back up — save data and configs only, NOT binaries or game
  // content. Per-game save/config folders (relative to installDir); Minecraft
  // defaults otherwise. Without these, a game's save folder isn't matched and we
  // fall back to copying the whole (multi-GB) install — slow and wrong.
  const GAME_BACKUP_FOLDERS = {
    'Palworld':    ['Pal/Saved/SaveGames', 'Pal/Saved/Config'],
    'V Rising':    ['save-data'],
    'Enshrouded':  ['savegame'],
    '7 Days to Die': ['Saves'],
    // Arma 3: missions, the profile dir (persistent campaign saves + .rpt logs),
    // server-side mod configs, and the signature keys that let clients connect.
    'Arma 3':      ['mpmissions', 'profiles', 'userconfig', 'keys'],
    // Reforger keeps saves, logs and downloaded addons in the profile dir.
    'Arma Reforger': ['profile', 'configs'],
  };
  const foldersToBackup = GAME_BACKUP_FOLDERS[server.game] ||
    ['world', 'world_nether', 'world_the_end', 'saves', 'config', 'mods', 'plugins'];
  const filesToBackup   = ['server.properties', 'ops.json', 'whitelist.json', 'banned-players.json', 'banned-ips.json',
                           'server.cfg', 'basic.cfg'];  // Arma 3 configs (copied only when present)

  let backedUp = 0;

  // Copy relevant folders (handles nested paths like Pal/Saved/SaveGames)
  for (const folder of foldersToBackup) {
    const src = path.join(server.installDir, folder);
    if (fs.existsSync(src)) {
      const dest = path.join(backupDir, folder);
      fs.mkdirSync(path.dirname(dest), { recursive: true }); // ensure parent dirs exist
      fs.cpSync(src, dest, { recursive: true });
      backedUp++;
      log(serverId, 'dim', `  Backed up: ${folder}/`);
    }
  }

  // Copy config files
  for (const file of filesToBackup) {
    const src = path.join(server.installDir, file);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(backupDir, file));
      backedUp++;
    }
  }

  if (backedUp === 0) {
    // Fall back to backing up everything except binaries and Java
    const skip = new Set(['_java', 'steamcmd', 'logs', 'crash-reports']);
    for (const entry of fs.readdirSync(server.installDir, { withFileTypes: true })) {
      if (skip.has(entry.name) || entry.name.endsWith('.exe') || entry.name.endsWith('.dll')) continue;
      const src  = path.join(server.installDir, entry.name);
      const dest = path.join(backupDir, entry.name);
      if (entry.isDirectory()) fs.cpSync(src, dest, { recursive: true });
      else fs.copyFileSync(src, dest);
    }
  }

  // Write metadata
  const meta = {
    label,
    trigger,
    created:    Date.now(),
    serverId,
    serverName: server.name,
    game:       server.game,
    mcVersion:  server.mcVersion,
    mcType:     server.mcType,
  };
  fs.writeFileSync(path.join(backupDir, 'backup-meta.json'), JSON.stringify(meta, null, 2));

  // Enforce retention — keep max 10 backups per server
  const keepCount = appData.servers.find(s=>s.id===serverId)?.backupSettings?.keepCount ?? 10;
  await enforceRetention(serverId, keepCount > 0 ? keepCount : 999);

  const size = getDirSize(backupDir);
  log(serverId, 'success', `✔ Backup complete: ${label} (${formatBytesNative(size)})`);
  if (trigger !== 'manual') {
    notify('backup', {
      serverId,
      title: `💾 Backup complete — ${server.name}`,
      body: `${label} (${formatBytesNative(size)})`,
      fields: [
        { name: 'Server', value: server.name, inline: true },
        { name: 'Size', value: formatBytesNative(size), inline: true },
      ],
    });
  }
  // Notify the UI so the Backups list refreshes for any backup path
  // (manual, auto, scheduled, or backup-before-restart).
  emit('backup-created', { serverId });
  return { id: backupId, size, label };
}

function formatBytesNative(bytes) {
  if (bytes < 1024 * 1024)   return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3)     return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

async function enforceRetention(serverId, maxBackups) {
  const backups = getBackupList(serverId);
  if (backups.length <= maxBackups) return;
  const toDelete = backups.slice(maxBackups);
  for (const b of toDelete) {
    try {
      fs.rmSync(b.path, { recursive: true, force: true });
      console.log(`[Backup] Deleted old backup: ${b.label}`);
    } catch(e) {}
  }
}

async function restoreBackup(serverId, backupId) {
  const server = appData.servers.find(s => s.id === serverId);
  if (!server?.installDir) throw new Error('Server not found');
  if (serverProcesses[serverId]) throw new Error('Stop the server before restoring');

  const backupDir = path.join(getServerBackupDir(serverId), backupId);
  if (!fs.existsSync(backupDir)) throw new Error('Backup not found');

  log(serverId, 'warn', 'Restoring from backup...');

  // Remove existing world/config files before restore
  const toClean = ['world', 'world_nether', 'world_the_end', 'saves', 'server.properties',
    'ops.json', 'whitelist.json', 'banned-players.json', 'banned-ips.json', 'config', 'mods', 'plugins'];
  for (const item of toClean) {
    const target = path.join(server.installDir, item);
    try {
      if (fs.existsSync(target)) {
        const stat = fs.statSync(target);
        if (stat.isDirectory()) fs.rmSync(target, { recursive: true, force: true });
        else fs.unlinkSync(target);
      }
    } catch(e) {}
  }

  // Copy backup contents back
  for (const entry of fs.readdirSync(backupDir, { withFileTypes: true })) {
    if (entry.name === 'backup-meta.json') continue;
    const src  = path.join(backupDir, entry.name);
    const dest = path.join(server.installDir, entry.name);
    if (entry.isDirectory()) fs.cpSync(src, dest, { recursive: true });
    else fs.copyFileSync(src, dest);
  }

  log(serverId, 'success', '✔ Restore complete. Start the server to apply.');
}

// IPC handlers
ipcMain.handle('get-backups',      (e, id)              => getBackupList(id));
ipcMain.handle('create-backup',    async (e, { id, label }) => createBackup(id, label, 'manual'));
ipcMain.handle('restore-backup',   async (e, { serverId, backupId }) => {
  try { await restoreBackup(serverId, backupId); return { ok: true }; }
  catch(err) { return { ok: false, error: err.message }; }
});
ipcMain.handle('delete-backup',    (e, { serverId, backupId }) => {
  const dir = path.join(getServerBackupDir(serverId), backupId);
  try { fs.rmSync(dir, { recursive: true, force: true }); return { ok: true }; } catch(e) { return { ok: false }; }
});
ipcMain.handle('get-backup-settings', (e, id) => {
  const server = appData.servers.find(s => s.id === id);
  return server?.backupSettings || { enabled: false, interval: 'daily', keepCount: 10 };
});
ipcMain.handle('save-backup-settings', (e, { id, settings }) => {
  const server = appData.servers.find(s => s.id === id);
  if (server) { server.backupSettings = settings; saveData(); }
  return { ok: true };
});

// Auto-backup scheduler — runs every hour, checks per-server settings
setInterval(async () => {
  const now  = new Date();
  const hhmm = `${String(now.getHours()).padStart(2,'0')}:${String(now.getMinutes()).padStart(2,'0')}`;
  for (const server of appData.servers) {
    const bs = server.backupSettings;
    if (!bs?.enabled || server.status !== 'online') continue;
    let shouldRun = false;
    if (bs.interval === 'hourly') shouldRun = true;
    if (bs.interval === 'daily'  && hhmm === (bs.time || '03:00')) shouldRun = true;
    if (bs.interval === '6hours' && now.getHours() % 6 === 0 && now.getMinutes() === 0) shouldRun = true;
    if (shouldRun) {
      try {
        await createBackup(server.id, `Auto backup (${bs.interval})`, 'auto'); // emits backup-created itself
      } catch(e) { console.error('Auto-backup failed:', e.message); }
    }
  }
}, 60000);


// ── Server notes ─────────────────────────────────────────────────────────────
ipcMain.handle('save-notes', (e, { id, notes }) => {
  const server = appData.servers.find(s => s.id === id);
  if (server) { server.notes = notes; saveData(); }
  return { ok: true };
});


// ── Player management ─────────────────────────────────────────────────────────
ipcMain.handle('get-players', (e, id) => {
  const server = appData.servers.find(s => s.id === id);
  return server?.players || [];
});

ipcMain.handle('player-action', async (e, { serverId, action, player }) => {
  const server = appData.servers.find(s => s.id === serverId);
  const proc = serverProcesses[serverId];
  if (!proc) return { ok: false, error: 'Server not running' };

  // Palworld: kick/ban via RCON using the player's Steam ID.
  if (server && server.game === 'Palworld') {
    if (!server.rconPassword) return { ok: false, error: 'RCON not ready — stop and start the server once.' };
    const rc = { kick: 'KickPlayer', ban: 'BanPlayer' }[action];
    if (!rc) return { ok: false, error: 'Only kick and ban are available for Palworld.' };
    if (!player) return { ok: false, error: 'Missing player Steam ID.' };
    const host = '127.0.0.1', port = server.rconPort || 25575, pw = server.rconPassword;
    // Palworld's KickPlayer/BanPlayer expect the user id as steam_<steamid64>;
    // a bare steamid returns "Failed to Kick". Try that form first, then the raw id.
    const ids = String(player).startsWith('steam_') ? [player] : [`steam_${player}`, String(player)];
    let lastResp = '';
    for (const uid of ids) {
      const cmd = `${rc} ${uid}`;
      log(serverId, 'warn', `[RCON] > ${cmd}`);
      const res = await rconCommand(host, port, pw, cmd);
      lastResp = res === null ? 'no response' : (String(res).trim() || '(empty response)');
      log(serverId, 'dim', `[RCON] < ${lastResp}`);
      if (res !== null && !/fail/i.test(lastResp)) {
        setTimeout(() => pollPalworldPlayers(server), 1500); // refresh the list after the action
        return { ok: true, response: lastResp };
      }
    }
    return { ok: false, error: `Palworld: ${lastResp}` };
  }

  // Minecraft-style stdin commands.
  const commands = {
    kick:  `kick ${player}`,
    ban:   `ban ${player}`,
    op:    `op ${player}`,
    deop:  `deop ${player}`,
    msg:   `msg ${player} Message from admin`,
  };
  const cmd = commands[action];
  if (!cmd) return { ok: false, error: 'Unknown action' };
  try { proc.stdin.write(cmd + '\n'); return { ok: true }; }
  catch(e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('send-player-command', (e, { serverId, command }) => {
  const proc = serverProcesses[serverId];
  if (!proc) return { ok: false, error: 'Not running' };
  try { proc.stdin.write(command + '\n'); return { ok: true }; }
  catch(e) { return { ok: false, error: e.message }; }
});


// ── Auto-restart ──────────────────────────────────────────────────────────────
ipcMain.handle('get-autorestart', (e, id) => {
  const server = appData.servers.find(s => s.id === id);
  return server?.autoRestart || { enabled: false, maxRetries: 3, cooldown: 10 };
});

ipcMain.handle('save-autorestart', (e, { id, settings }) => {
  const server = appData.servers.find(s => s.id === id);
  if (server) { server.autoRestart = settings; saveData(); }
  return { ok: true };
});


// ── Log file browser ──────────────────────────────────────────────────────────
ipcMain.handle('get-log-files', (e, id) => {
  const server = appData.servers.find(s => s.id === id);
  if (!server?.installDir) return [];
  const logDirs = [
    path.join(server.installDir, 'logs'),
    path.join(server.installDir, 'crash-reports'),
    server.installDir,
  ];
  const results = [];
  for (const dir of logDirs) {
    if (!fs.existsSync(dir)) continue;
    try {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const e of entries) {
        if (!e.isFile()) continue;
        if (!['.log','.txt','.gz','.json'].some(ext => e.name.endsWith(ext))) continue;
        const full = path.join(dir, e.name);
        const stat = fs.statSync(full);
        results.push({
          name:     e.name,
          path:     full,
          size:     stat.size,
          modified: stat.mtime.getTime(),
          dir:      path.basename(dir),
        });
      }
    } catch(e) {}
  }
  return results.sort((a, b) => b.modified - a.modified);
});

ipcMain.handle('read-log-file', (e, filePath) => {
  try {
    if (!fs.existsSync(filePath)) return { ok: false, error: 'File not found' };
    const stat = fs.statSync(filePath);
    if (stat.size > 5 * 1024 * 1024) {
      // Large file — read last 500KB only
      const buf = Buffer.alloc(512 * 1024);
      const fd  = fs.openSync(filePath, 'r');
      const offset = Math.max(0, stat.size - 512 * 1024);
      fs.readSync(fd, buf, 0, 512 * 1024, offset);
      fs.closeSync(fd);
      return { ok: true, content: '... [file truncated - showing last 500KB] ...\n\n' + buf.toString('utf8'), truncated: true };
    }
    const content = fs.readFileSync(filePath, 'utf8');
    return { ok: true, content };
  } catch(e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('open-log-folder', (e, id) => {
  const server = appData.servers.find(s => s.id === id);
  if (!server?.installDir) return;
  const logsDir = path.join(server.installDir, 'logs');
  require('electron').shell.openPath(fs.existsSync(logsDir) ? logsDir : server.installDir);
});

ipcMain.handle('open-server-folder', (e, id) => {
  const server = appData.servers.find(s => s.id === id);
  if (!server?.installDir) return { ok: false, error: 'Server not found' };
  if (!fs.existsSync(server.installDir)) return { ok: false, error: 'Install folder does not exist' };
  require('electron').shell.openPath(server.installDir);
  return { ok: true };
});

// ── Mod / Plugin manager ──────────────────────────────────────────────────────
// Where a Minecraft server keeps its add-ons: Paper uses plugins/, everything else mods/.
function modsDirFor(server) {
  return path.join(server.installDir, server.mcType === 'paper' ? 'plugins' : 'mods');
}

// Best-effort: figure out a Minecraft server's mod loader from its install folder.
// Used to backfill `mcType` for servers where it wasn't recorded (older installs).
function detectMcLoader(dir) {
  try {
    if (!dir || !fs.existsSync(dir)) return null;
    const files = fs.readdirSync(dir);
    const low = files.map(f => f.toLowerCase());
    const has = re => low.some(f => re.test(f));
    const exists = (...p) => fs.existsSync(path.join(dir, ...p));
    if (has(/quilt-server-launch.*\.jar/) || exists('.quilt') || exists('libraries', 'org', 'quiltmc')) return 'quilt';
    if (has(/fabric-server-(launch|launcher|mc).*\.jar/) || exists('.fabric') || exists('libraries', 'net', 'fabricmc')) return 'fabric';
    if (has(/paper(mc|-).*\.jar/)) return 'paper';
    // NeoForge must be tested before Forge: both leave a run.bat, so the generic
    // Forge check would swallow a NeoForge install and mislabel the server, which
    // then searched for mods on the wrong loader.
    if (exists('libraries', 'net', 'neoforged') || has(/neoforge.*\.jar/)) return 'neoforge';
    if (exists('run.bat') || exists('libraries', 'net', 'minecraftforge') || has(/forge.*\.jar/)) return 'forge';
    return null;
  } catch (e) { return null; }
}
// Detect + persist the loader for a Minecraft server (returns the effective type).
ipcMain.handle('detect-mc-loader', (e, id) => {
  const s = appData.servers.find(x => x.id === id);
  if (!s || s.game !== 'Minecraft' || !s.installDir) return { loader: (s && s.mcType) || 'vanilla' };
  const loader = detectMcLoader(s.installDir);
  if (loader && s.mcType !== loader) { s.mcType = loader; saveData(); }
  return { loader: s.mcType || 'vanilla', detected: !!loader };
});
ipcMain.handle('search-modrinth', async (e, { query, loader, gameVersion, sort, category, limit, projectType }) => {
  try {
    const facets = [[`project_type:${projectType === 'modpack' ? 'modpack' : 'mod'}`]];
    if (loader)      facets.push([`categories:${loader}`]);
    if (gameVersion) facets.push([`versions:${gameVersion}`]);
    if (category)    facets.push([`categories:${category}`]);
    const params = new URLSearchParams({
      query: query || '',
      limit: String(limit || 30),
      index: ['relevance', 'downloads', 'updated', 'newest', 'follows'].includes(sort) ? sort : 'relevance',
      facets: JSON.stringify(facets),
    });
    const data = await fetchJSON(`https://api.modrinth.com/v2/search?${params}`);
    return { ok: true, hits: data.hits || [] };
  } catch(e) { return { ok: false, hits: [], error: e.message }; }
});

// Full project details for the "read more" view (long description, gallery, links).
ipcMain.handle('get-modrinth-project', async (e, projectId) => {
  try {
    const data = await fetchJSON(`https://api.modrinth.com/v2/project/${projectId}`);
    return { ok: true, project: data };
  } catch(e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('get-modrinth-versions', async (e, { projectId, gameVersion, loader }) => {
  try {
    const params = new URLSearchParams();
    if (gameVersion) params.set('game_versions', JSON.stringify([gameVersion]));
    if (loader)      params.set('loaders',       JSON.stringify([loader]));
    const data = await fetchJSON(`https://api.modrinth.com/v2/project/${projectId}/version?${params}`);
    return { ok: true, versions: data };
  } catch(e) { return { ok: false, versions: [] }; }
});

ipcMain.handle('install-mod', async (e, { serverId, downloadUrl, filename, projectId }) => {
  const server = appData.servers.find(s => s.id === serverId);
  if (!server?.installDir) return { ok: false, error: 'Server not found' };

  const modsDir = modsDirFor(server); // mods/ (or plugins/ for Paper)
  fs.mkdirSync(modsDir, { recursive: true });

  const destPath = path.join(modsDir, filename);
  log(serverId, 'info', `Installing mod: ${filename}...`);

  try {
    await downloadFile(downloadUrl, destPath, pct => {
      emit('console-progress', { serverId, text: `Downloading ${filename}... ${pct}%` });
    });
    // Remember which Modrinth project this file came from, so the browser can show
    // an "Installed" badge and we can untrack it on delete.
    if (projectId) { server.modProjects = server.modProjects || {}; server.modProjects[projectId] = filename; saveData(); }
    log(serverId, 'success', `✔ Mod installed: ${filename}`);
    return { ok: true };
  } catch(err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('get-installed-mods', (e, id) => {
  const server = appData.servers.find(s => s.id === id);
  if (!server?.installDir) return [];
  const modsDir = modsDirFor(server);
  if (!fs.existsSync(modsDir)) return [];
  try {
    return fs.readdirSync(modsDir, { withFileTypes: true })
      .filter(e => e.isFile() && /\.jar$/i.test(e.name))
      .map(e => {
        const full = path.join(modsDir, e.name);
        return { name: e.name, size: fs.statSync(full).size, path: full };
      });
  } catch(e) { return []; }
});

// The set of Modrinth project IDs currently installed on a server (for "Installed" badges).
ipcMain.handle('get-mod-projects', (e, id) => {
  const server = appData.servers.find(s => s.id === id);
  return server && server.modProjects ? Object.keys(server.modProjects) : [];
});

// Resolve the newest compatible Modrinth version for a project on this server.
async function resolveModVersion(projectId, gameVersion, loader) {
  const params = new URLSearchParams();
  if (gameVersion) params.set('game_versions', JSON.stringify([gameVersion]));
  if (loader)      params.set('loaders',       JSON.stringify([loader]));
  const versions = await fetchJSON(`https://api.modrinth.com/v2/project/${projectId}/version?${params}`);
  return (Array.isArray(versions) && versions[0]) || null; // API returns newest-first
}
// Download one resolved version's primary file into the server + record it.
async function installResolvedMod(server, version, projectId) {
  const file = (version.files || []).find(f => f.primary) || (version.files || [])[0];
  if (!file) throw new Error('no downloadable file');
  const modsDir = modsDirFor(server);
  fs.mkdirSync(modsDir, { recursive: true });
  await downloadFile(file.url, path.join(modsDir, file.filename), pct =>
    emit('console-progress', { serverId: server.id, text: `Downloading ${file.filename}... ${pct}%` }));
  server.modProjects = server.modProjects || {}; server.modProjects[projectId] = file.filename;
  server.modVersions = server.modVersions || {}; server.modVersions[projectId] = version.id; // for future update checks
  saveData();
  log(server.id, 'success', `✔ Mod installed: ${file.filename}`);
  return file.filename;
}
// Install a mod AND its required dependencies (e.g. Fabric API), depth-capped + cycle-safe.
ipcMain.handle('install-mod-with-deps', async (e, { serverId, projectId }) => {
  const server = appData.servers.find(s => s.id === serverId);
  if (!server?.installDir) return { ok: false, error: 'Server not found' };
  const loader = server.mcType === 'quilt' ? 'quilt' : server.mcType;
  const gv = server.mcVersion;
  const installed = [], deps = [], visited = new Set();
  async function inst(pid, depth, isDep) {
    if (visited.has(pid) || depth > 5) return;
    visited.add(pid);
    if (server.modProjects && server.modProjects[pid]) return; // already installed → assume its deps are too
    let v; try { v = await resolveModVersion(pid, gv, loader); } catch (err) { return; }
    if (!v) { if (isDep) deps.push(`(no ${loader} ${gv} build for a dependency)`); return; }
    let fn; try { fn = await installResolvedMod(server, v, pid); } catch (err) { return; }
    (isDep ? deps : installed).push(fn);
    for (const d of (v.dependencies || [])) {
      if (d.dependency_type === 'required' && d.project_id) await inst(d.project_id, depth + 1, true);
    }
  }
  try {
    await inst(projectId, 0, false);
    if (!installed.length && !deps.length) return { ok: false, error: `No compatible build for ${loader} ${gv}` };
    return { ok: true, installed, deps };
  } catch (err) { return { ok: false, error: err.message, installed, deps }; }
});

// ── Export a Modrinth modpack (.mrpack) ──────────────────────────────────────
// A .mrpack is a zip holding modrinth.index.json plus an optional overrides/
// tree. Omnex already records which Modrinth project and version each installed
// mod came from, so the index can be rebuilt exactly; anything it does not
// recognise (a hand-dropped jar, or one from elsewhere) is embedded under
// overrides/ so the export never silently loses a mod.
//
// The zip is written here rather than shelled out to PowerShell's
// Compress-Archive: zip entry names must use forward slashes for the Modrinth
// app and Prism to read them, and that is not worth leaving to chance.
const zlib = require('zlib');

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c;
  }
  return t;
})();
function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// entries: [{ name, data }] — name always uses '/' separators.
function zipBuffer(entries) {
  const parts = [], central = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const comp = zlib.deflateRawSync(data, { level: 9 });
    const crc = crc32(data);

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);        // version needed to extract
    lfh.writeUInt16LE(0x0800, 6);    // UTF-8 filenames
    lfh.writeUInt16LE(8, 8);         // deflate
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(comp.length, 18);
    lfh.writeUInt32LE(data.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    parts.push(lfh, nameBuf, comp);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0x0800, 8);
    cdh.writeUInt16LE(8, 10);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(comp.length, 20);
    cdh.writeUInt32LE(data.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt32LE(offset, 42);
    central.push(cdh, nameBuf);

    offset += lfh.length + nameBuf.length + comp.length;
  }
  const cd = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, cd, eocd]);
}

// Modrinth names the loader dependency differently from Omnex's mcType.
const MRPACK_LOADER_KEY = { fabric: 'fabric-loader', quilt: 'quilt-loader', forge: 'forge', neoforge: 'neoforge' };

// The loader's own version is not recorded at install time, so read it back off
// disk. Best effort: an export without it still imports, the user just picks the
// loader build themselves.
function detectLoaderVersion(server) {
  // Recorded at install time, when we know it for certain.
  if (server.loaderVersion) return server.loaderVersion;
  const dir = server.installDir;
  const firstDir = (...p) => {
    try { return fs.readdirSync(path.join(dir, ...p), { withFileTypes: true }).filter(d => d.isDirectory())[0]?.name || null; }
    catch (e) { return null; }
  };
  if (server.mcType === 'neoforge') return firstDir('libraries', 'net', 'neoforged', 'neoforge');
  if (server.mcType === 'forge') {
    const v = firstDir('libraries', 'net', 'minecraftforge', 'forge');
    // Forge stores <mc>-<loader>; the pack wants just the loader part.
    return v ? (v.split('-')[1] || v) : null;
  }
  if (server.mcType === 'fabric' || server.mcType === 'quilt') {
    const vendor = server.mcType === 'fabric' ? ['net', 'fabricmc', 'fabric-loader'] : ['org', 'quiltmc', 'quilt-loader'];
    const fromLibs = firstDir('libraries', ...vendor);
    if (fromLibs) return fromLibs;
    // Omnex installs Fabric as the single launcher server.jar, which has no
    // libraries/ tree at all — the loader lands in .fabric/server/ on first run,
    // named fabric-loader-server-<loader>-minecraft-<mc>.jar. Servers installed
    // before loaderVersion was recorded are read back from there.
    try {
      for (const f of fs.readdirSync(path.join(dir, '.fabric', 'server'))) {
        const m = f.match(/-loader-server-(.+?)-minecraft-/);
        if (m) return m[1];
      }
    } catch (e) { /* never run, or not that layout */ }
  }
  return null;
}

ipcMain.handle('export-modpack', async (e, { serverId }) => {
  const server = appData.servers.find(s => s.id === serverId);
  if (!server?.installDir) return { ok: false, error: 'Server not found' };
  if (server.game !== 'Minecraft') return { ok: false, error: 'Modpack export is for Minecraft servers.' };
  const loaderKey = MRPACK_LOADER_KEY[server.mcType];
  if (!loaderKey) {
    return { ok: false, error: `A .mrpack needs a mod loader — this server is ${server.mcType || 'vanilla'}.` };
  }

  const modsDir = modsDirFor(server);
  let onDisk = [];
  try { onDisk = fs.readdirSync(modsDir).filter(f => f.toLowerCase().endsWith('.jar')); } catch (err) {
    return { ok: false, error: 'No mods folder — install a mod first.' };
  }
  if (!onDisk.length) return { ok: false, error: 'No mods installed to export.' };

  // filename -> projectId, so a jar on disk can be matched back to its project.
  const byFilename = new Map();
  for (const [pid, filename] of Object.entries(server.modProjects || {})) byFilename.set(filename, pid);

  const files = [], overrides = [], unresolved = [];
  for (const filename of onDisk) {
    const pid = byFilename.get(filename);
    const versionId = pid && server.modVersions ? server.modVersions[pid] : null;
    let entry = null;
    if (versionId) {
      // Ask Modrinth for the hashes and URL this version actually ships with,
      // rather than trusting anything cached locally.
      try {
        const v = await fetchJSON(`https://api.modrinth.com/v2/version/${encodeURIComponent(versionId)}`);
        const f = (v.files || []).find(x => x.filename === filename) || (v.files || []).find(x => x.primary) || (v.files || [])[0];
        if (f && f.hashes && f.url) {
          entry = {
            path: `mods/${filename}`,
            hashes: { sha1: f.hashes.sha1, sha512: f.hashes.sha512 },
            env: { client: 'required', server: 'required' },
            downloads: [f.url],
            fileSize: f.size,
          };
        }
      } catch (err) { /* fall through to an override */ }
    }
    if (entry) files.push(entry);
    else {
      // No Modrinth record, or the lookup failed: ship the jar itself so the
      // pack is still complete.
      try {
        overrides.push({ name: `overrides/mods/${filename}`, data: fs.readFileSync(path.join(modsDir, filename)) });
        unresolved.push(filename);
      } catch (err) { /* unreadable file — skip it rather than fail the export */ }
    }
  }

  const loaderVersion = detectLoaderVersion(server);
  const dependencies = { minecraft: server.mcVersion || 'unknown' };
  if (loaderVersion) dependencies[loaderKey] = loaderVersion;

  const index = {
    formatVersion: 1,
    game: 'minecraft',
    versionId: new Date().toISOString().slice(0, 10),
    name: server.name || 'Omnex pack',
    summary: `Exported from Omnex — ${server.mcType} ${server.mcVersion || ''}`.trim(),
    files,
    dependencies,
  };

  const safeName = String(server.name || 'modpack').replace(/[^A-Za-z0-9 ._-]/g, '').trim() || 'modpack';
  const res = await dialog.showSaveDialog(mainWindow, {
    title: 'Export modpack',
    defaultPath: `${safeName} ${server.mcVersion || ''}`.trim() + '.mrpack',
    filters: [{ name: 'Modrinth modpack', extensions: ['mrpack'] }],
  });
  if (res.canceled || !res.filePath) return { ok: false, canceled: true };

  try {
    const zip = zipBuffer([
      { name: 'modrinth.index.json', data: Buffer.from(JSON.stringify(index, null, 2), 'utf8') },
      ...overrides,
    ]);
    fs.writeFileSync(res.filePath, zip);
  } catch (err) {
    return { ok: false, error: 'Could not write the pack: ' + err.message };
  }

  log(serverId, 'success', `✔ Exported ${files.length + unresolved.length} mod${files.length + unresolved.length !== 1 ? 's' : ''} to ${path.basename(res.filePath)}`);
  if (unresolved.length) {
    log(serverId, 'info', `${unresolved.length} mod${unresolved.length !== 1 ? 's were' : ' was'} bundled into the pack directly (not from Modrinth): ${unresolved.slice(0, 5).join(', ')}${unresolved.length > 5 ? '…' : ''}`);
  }
  if (!loaderVersion) log(serverId, 'warn', 'Could not read the loader version from disk — whoever imports the pack picks it.');

  return { ok: true, path: res.filePath, linked: files.length, bundled: unresolved.length, loaderVersion };
});

// ── Import a Modrinth modpack (.mrpack) ──────────────────────────────────────
// The counterpart to the export above. A .mrpack names most of its mods as
// Modrinth downloads rather than carrying them, so importing is: read the
// index, install the loader it pins, fetch the files it lists, then unpack
// whatever the pack ships itself under overrides/.
//
// A .mrpack is a file from the internet and nothing inside it is trusted:
// every path is proved to land inside the server folder before anything is
// written, every download host is checked against Modrinth's own allowlist on
// each redirect hop, and every downloaded file is checked against the hash the
// index declares. (That last one catches corruption and interference in
// transit; it cannot vouch for a pack whose author is hostile, since they
// control the hash too. Importing a pack is the same act of trust as dropping
// its jars into mods/ by hand.)

// Omnex writes zips (zipBuffer, above) but had no way to read one. Pulling in a
// dependency for sixty lines of central-directory parsing is not worth it.
function zipEntries(buf) {
  // The end-of-central-directory record sits at the end, behind an optional
  // comment of up to 64KB, so scan backwards for its signature.
  let eocd = -1;
  const floor = Math.max(0, buf.length - 22 - 0xFFFF);
  for (let i = buf.length - 22; i >= floor; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('Not a zip archive — no end-of-central-directory record.');
  const count = buf.readUInt16LE(eocd + 10);
  if (count === 0xFFFF || buf.readUInt32LE(eocd + 16) === 0xFFFFFFFF) {
    throw new Error('Zip64 archives are not supported.');
  }
  let p = buf.readUInt32LE(eocd + 16);
  const entries = [];
  for (let i = 0; i < count; i++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) {
      throw new Error('Damaged archive — bad central directory entry.');
    }
    const nameLen = buf.readUInt16LE(p + 28);
    entries.push({
      name:     buf.toString('utf8', p + 46, p + 46 + nameLen),
      method:   buf.readUInt16LE(p + 10),
      compSize: buf.readUInt32LE(p + 20),
      size:     buf.readUInt32LE(p + 24),
      offset:   buf.readUInt32LE(p + 42),
    });
    p += 46 + nameLen + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
  }
  return entries;
}

function zipReadEntry(buf, entry) {
  if (buf.readUInt32LE(entry.offset) !== 0x04034b50) {
    throw new Error('Damaged archive — bad local header for ' + entry.name);
  }
  // The local header's own name/extra lengths are authoritative here; they can
  // differ from the central directory's.
  const start = entry.offset + 30 + buf.readUInt16LE(entry.offset + 26) + buf.readUInt16LE(entry.offset + 28);
  const raw = buf.subarray(start, start + entry.compSize);
  if (entry.method === 0) return Buffer.from(raw);
  if (entry.method === 8) return zlib.inflateRawSync(raw);
  throw new Error(`Unsupported compression (method ${entry.method}) in ${entry.name}`);
}

// Modrinth's format restricts pack downloads to these hosts. objects.github-
// usercontent.com is where github.com release links redirect to.
const MRPACK_HOSTS = new Set([
  'cdn.modrinth.com', 'github.com', 'raw.githubusercontent.com',
  'objects.githubusercontent.com', 'gitlab.com',
]);

// Modrinth names loaders differently from Omnex's mcType. This is MRPACK_LOADER_KEY
// read the other way, and quilt maps to fabric because Omnex has no quilt installer.
const MRPACK_TO_MCTYPE = { 'fabric-loader': 'fabric', 'quilt-loader': 'fabric', forge: 'forge', neoforge: 'neoforge' };

// Everything written during an import goes through this. A pack controls both
// its index paths and its zip entry names, and either could try to climb out of
// the server folder with "../" or an absolute path.
function safeServerPath(root, rel) {
  // Deliberately not trimmed as a whole: that would strip a trailing space off
  // the last segment and hide exactly the collision the segment check catches.
  const cleaned = String(rel || '').replace(/\\/g, '/');
  // Pack paths are always relative to the server folder. An absolute one —
  // POSIX, UNC or drive-letter — is malformed, so refuse it rather than
  // quietly remapping it inside the folder: the caller then reports the file
  // as failed instead of silently not installing what the pack asked for.
  if (!cleaned || cleaned.startsWith('/') || /^[A-Za-z]:/.test(cleaned)) return null;
  // Windows strips trailing dots and spaces from a name, so "a.jar " and
  // "a.jar" land on the same file — a way to overwrite a mod that is already
  // there. No real pack emits those, nor "." or "..", nor an empty segment.
  const bad = seg => seg === '' || seg === '.' || seg === '..' ||
    seg !== seg.trim() || seg.endsWith('.');
  if (cleaned.split('/').some(bad)) return null;
  const full = path.resolve(root, cleaned);
  const base = path.resolve(root);
  return (full === base || full.startsWith(base + path.sep)) ? full : null;
}

// Fetch with the allowlist enforced on every hop, rather than only on the URL
// the pack names — an open redirect on an allowed host would otherwise be a way
// to pull from anywhere.
function downloadAllowlisted(url, dest) {
  return new Promise((resolve, reject) => {
    const attempt = (u, hops) => {
      if (hops > 10) return reject(new Error('Too many redirects'));
      let host;
      try { host = new URL(u).hostname.toLowerCase(); } catch (e) { return reject(new Error('Bad download URL')); }
      if (!MRPACK_HOSTS.has(host)) {
        return reject(new Error(`Refusing to download from ${host} — not a host Modrinth packs may use.`));
      }
      https.get(u, { headers: { 'User-Agent': 'Omnex/1.0', Accept: '*/*' } }, res => {
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
          res.resume();
          return attempt(new URL(res.headers.location, u).href, hops + 1);
        }
        if (res.statusCode !== 200) { res.resume(); return reject(new Error(`HTTP ${res.statusCode}`)); }
        const file = fs.createWriteStream(dest);
        res.pipe(file);
        file.on('finish', () => file.close(() => resolve()));
        file.on('error', reject);
        res.on('error', reject);
      }).on('error', reject);
    };
    attempt(url, 0);
  });
}

function fileHash(filePath, algo) {
  const crypto = require('crypto');
  return crypto.createHash(algo).update(fs.readFileSync(filePath)).digest('hex');
}

// Read the index without applying anything — this is what the Add Server dialog
// shows before the user commits to installing.
function readMrpack(filePath) {
  const buf = fs.readFileSync(filePath);
  const entries = zipEntries(buf);
  const idx = entries.find(e => e.name === 'modrinth.index.json');
  if (!idx) throw new Error('Not a Modrinth modpack — modrinth.index.json is missing.');
  let index;
  try { index = JSON.parse(zipReadEntry(buf, idx).toString('utf8')); }
  catch (e) { throw new Error('modrinth.index.json is not valid JSON.'); }
  if (index.formatVersion !== 1) throw new Error(`Unsupported pack format version ${index.formatVersion}.`);
  if (index.game && index.game !== 'minecraft') throw new Error(`This pack is for ${index.game}, not Minecraft.`);

  const deps = index.dependencies || {};
  const loaderKey = Object.keys(MRPACK_TO_MCTYPE).find(k => deps[k]);
  return {
    buf, entries, index,
    name:          index.name || path.basename(filePath, '.mrpack'),
    mcVersion:     deps.minecraft || null,
    loaderKey:     loaderKey || null,
    mcType:        loaderKey ? MRPACK_TO_MCTYPE[loaderKey] : 'vanilla',
    loaderVersion: loaderKey ? deps[loaderKey] : null,
    fileCount:     (index.files || []).length,
    overrideCount: entries.filter(e => /^(server-)?overrides\/.+[^/]$/.test(e.name)).length,
  };
}

// One line for the dialog, so the user sees what they picked.
const index_summary = p =>
  `${p.name} · ${p.mcType} ${p.mcVersion} · ${p.fileCount} mod${p.fileCount !== 1 ? 's' : ''}` +
  (p.overrideCount ? ` + ${p.overrideCount} bundled file${p.overrideCount !== 1 ? 's' : ''}` : '');

ipcMain.handle('read-mrpack', async () => {
  const res = await dialog.showOpenDialog(mainWindow, {
    title: 'Choose a Modrinth modpack',
    filters: [{ name: 'Modrinth modpack', extensions: ['mrpack'] }],
    properties: ['openFile'],
  });
  if (res.canceled || !res.filePaths?.length) return { ok: false, canceled: true };
  try {
    const p = readMrpack(res.filePaths[0]);
    if (!p.mcVersion) return { ok: false, error: 'This pack does not say which Minecraft version it needs.' };
    // Omnex has no Quilt installer. Quilt runs Fabric mods, so Fabric is the
    // right substitute — but say so rather than swapping it silently.
    const note = p.loaderKey === 'quilt-loader'
      ? 'This is a Quilt pack. Omnex will install it on Fabric, which runs the same mods.'
      : null;
    return {
      ok: true, path: res.filePaths[0], name: p.name, mcVersion: p.mcVersion,
      mcType: p.mcType, loaderKey: p.loaderKey, loaderVersion: p.loaderVersion,
      fileCount: p.fileCount, overrideCount: p.overrideCount,
      summary: index_summary(p), note,
    };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// Apply a pack to a server whose loader is already installed.
async function applyMrpack(serverId, installDir, filePath) {
  const p = readMrpack(filePath);
  log(serverId, 'info', `Applying modpack: ${p.name}`);

  // Mods the pack marks as client-only would only crash a server.
  const wanted = (p.index.files || []).filter(f => (f.env?.server || 'required') !== 'unsupported');
  const skipped = (p.index.files || []).length - wanted.length;
  if (skipped) log(serverId, 'dim', `Skipping ${skipped} client-only file${skipped !== 1 ? 's' : ''}.`);

  let got = 0;
  const failed = [];
  for (const f of wanted) {
    const dest = safeServerPath(installDir, f.path);
    if (!dest) { failed.push(`${f.path} (unsafe path)`); continue; }
    const url = (f.downloads || [])[0];
    if (!url) { failed.push(`${f.path} (no download URL)`); continue; }
    try {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      await downloadAllowlisted(url, dest);
      // Integrity: the index declares what it should be.
      const want = f.hashes && (f.hashes.sha512 || f.hashes.sha1);
      if (want) {
        const algo = f.hashes.sha512 ? 'sha512' : 'sha1';
        const actual = fileHash(dest, algo);
        if (actual !== f.hashes[algo]) {
          try { fs.unlinkSync(dest); } catch (e) {}
          failed.push(`${path.basename(f.path)} (${algo} mismatch)`);
          continue;
        }
      }
      got++;
      emit('console-progress', { serverId, text: `📦 ${p.name}  ${got}/${wanted.length}  ${path.basename(f.path)}` });
    } catch (err) {
      failed.push(`${path.basename(f.path)} (${err.message})`);
    }
  }

  // overrides/ is whatever the pack ships itself — configs, and any jar that
  // could not be a Modrinth link. server-overrides/ wins where both exist.
  let unpacked = 0;
  for (const prefix of ['overrides/', 'server-overrides/']) {
    for (const e of p.entries) {
      if (!e.name.startsWith(prefix) || e.name.endsWith('/')) continue;
      const dest = safeServerPath(installDir, e.name.slice(prefix.length));
      if (!dest) { failed.push(`${e.name} (unsafe path)`); continue; }
      try {
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, zipReadEntry(p.buf, e));
        unpacked++;
      } catch (err) { failed.push(`${e.name} (${err.message})`); }
    }
  }

  log(serverId, 'success', `✔ ${p.name}: ${got} mod${got !== 1 ? 's' : ''} downloaded` +
    (unpacked ? `, ${unpacked} file${unpacked !== 1 ? 's' : ''} unpacked` : ''));
  if (failed.length) {
    log(serverId, 'warn', `${failed.length} file${failed.length !== 1 ? 's' : ''} could not be installed: ` +
      failed.slice(0, 5).join(', ') + (failed.length > 5 ? '…' : ''));
  }
  return { installed: got, unpacked, failed: failed.length, skipped };
}

// Install a Modrinth modpack (.mrpack) onto a server: download the pack, unzip it,
// pull every server-side file to its path, and copy the overrides in. The version is
// resolved for THIS server's loader+version, so it's compatible by construction.
ipcMain.handle('install-modpack', async (e, { serverId, projectId }) => {
  const server = appData.servers.find(s => s.id === serverId);
  if (!server?.installDir) return { ok: false, error: 'Server not found' };
  if (!['paper', 'fabric', 'forge', 'neoforge', 'quilt'].includes(server.mcType)) {
    return { ok: false, error: 'Install modpacks onto a modded server (Fabric/Forge/NeoForge/Quilt/Paper).' };
  }
  const loader = server.mcType === 'quilt' ? 'quilt' : server.mcType;
  const gv = server.mcVersion;
  let version;
  try { version = await resolveModVersion(projectId, gv, loader); } catch (err) { return { ok: false, error: err.message }; }
  if (!version) return { ok: false, error: `No ${loader} ${gv} version of this modpack.` };
  const file = (version.files || []).find(f => f.primary && /\.mrpack$/i.test(f.filename)) ||
               (version.files || []).find(f => /\.mrpack$/i.test(f.filename));
  if (!file) return { ok: false, error: 'No .mrpack file found (Omnex installs Modrinth packs).' };

  const os = require('os');
  const work = path.join(os.tmpdir(), `omnex-mrpack-${Date.now()}`);
  const zipPath = work + '.zip';
  try {
    fs.mkdirSync(work, { recursive: true });
    log(serverId, 'info', `Downloading modpack ${file.filename}...`);
    await downloadFile(file.url, zipPath, pct => emit('console-progress', { serverId, text: `Downloading modpack... ${pct}%` }));
    await extractZip(zipPath, work);
    const idxPath = path.join(work, 'modrinth.index.json');
    if (!fs.existsSync(idxPath)) throw new Error('Invalid modpack (no modrinth.index.json)');
    const idx = JSON.parse(fs.readFileSync(idxPath, 'utf8'));

    let count = 0;
    for (const f of (idx.files || [])) {
      if (f.env && f.env.server === 'unsupported') continue; // skip client-only files
      const url = (f.downloads || [])[0]; if (!url || !f.path) continue;
      const dest = path.join(server.installDir, f.path);
      if (!path.resolve(dest).startsWith(path.resolve(server.installDir))) continue; // path-traversal guard
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      try { await downloadFile(url, dest, () => {}); count++; emit('console-progress', { serverId, text: `Modpack: ${count} files...` }); }
      catch (err) { log(serverId, 'warn', `Skipped ${f.path}: ${err.message}`); }
    }
    // Copy overrides (configs etc.) — server-overrides win over generic overrides.
    for (const ov of ['overrides', 'server-overrides']) {
      const src = path.join(work, ov);
      try { if (fs.existsSync(src)) fs.cpSync(src, server.installDir, { recursive: true }); } catch (err) {}
    }
    if (idx.dependencies && idx.dependencies.minecraft) server.mcVersion = idx.dependencies.minecraft;
    saveData();
    log(serverId, 'success', `✔ Modpack installed: ${idx.name || 'pack'} (${count} mods)`);
    return { ok: true, name: idx.name || 'Modpack', count };
  } catch (err) {
    return { ok: false, error: err.message };
  } finally {
    try { fs.rmSync(work, { recursive: true, force: true }); } catch (e) {}
    try { fs.rmSync(zipPath, { force: true }); } catch (e) {}
  }
});

ipcMain.handle('delete-mod', (e, { serverId, modPath }) => {
  try { fs.unlinkSync(modPath); }
  catch(e) { return { ok: false, error: e.message }; }
  const server = appData.servers.find(s => s.id === serverId);
  if (server && server.modProjects) {
    const base = path.basename(modPath);
    for (const [pid, fn] of Object.entries(server.modProjects)) if (fn === base) delete server.modProjects[pid];
    saveData();
  }
  return { ok: true };
});

// ── Mod updates ─────────────────────────────────────────────────────────────
// Omnex records the Modrinth version id of every mod it installs, so "is this
// one outdated?" is a comparison rather than a guess: resolve the newest build
// for this server's loader and Minecraft version, and see whether it is the one
// already on disk.
function modLoaderOf(server) { return server.mcType === 'quilt' ? 'quilt' : server.mcType; }

// Modrinth is happy to be asked about several projects at once, but a server
// with eighty mods should not open eighty sockets.
async function mapLimited(items, limit, fn) {
  const out = [];
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  }));
  return out;
}

ipcMain.handle('check-mod-updates', async (e, serverId) => {
  const server = appData.servers.find(s => s.id === serverId);
  if (!server?.installDir) return { ok: false, error: 'Server not found' };
  const entries = Object.entries(server.modProjects || {});
  if (!entries.length) return { ok: true, updates: [], checked: 0, errors: [] };

  const loader = modLoaderOf(server);
  const modsDir = modsDirFor(server);
  const updates = [], errors = [];

  await mapLimited(entries, 5, async ([pid, filename]) => {
    // A mod the user deleted by hand is not an update candidate.
    if (filename && !fs.existsSync(path.join(modsDir, filename))) return;
    let v;
    try { v = await resolveModVersion(pid, server.mcVersion, loader); }
    catch (err) { errors.push(`${filename || pid}: ${err.message}`); return; }
    // No build for this loader and Minecraft version is not an update — it
    // usually means the mod has not caught up yet.
    if (!v) return;
    const file = (v.files || []).find(f => f.primary) || (v.files || [])[0];
    const have = server.modVersions && server.modVersions[pid];
    // The version id is the exact answer. Mods installed before Omnex started
    // recording it fall back to comparing filenames, which is close enough.
    const newer = have ? v.id !== have : !!(file && file.filename !== filename);
    if (!newer) return;
    updates.push({
      projectId: pid,
      current: filename,
      latest: file ? file.filename : null,
      versionNumber: v.version_number,
      versionId: v.id,
      datePublished: v.date_published || null,
      name: filename ? filename.replace(/\.jar$/i, '') : pid,
    });
  });

  // Only the handful with updates need a human-readable title, so fetch those.
  await mapLimited(updates, 5, async u => {
    try {
      const proj = await fetchJSON(`https://api.modrinth.com/v2/project/${u.projectId}`);
      if (proj && proj.title) u.name = proj.title;
    } catch (err) {}
  });

  updates.sort((a, b) => a.name.localeCompare(b.name));
  server.modUpdates = { at: Date.now(), count: updates.length };
  saveData();
  return { ok: true, updates, checked: entries.length, errors };
});

// Download the new jar before removing the old one, so a failed update leaves
// the server with the mod it had rather than none at all.
async function updateOneMod(server, projectId) {
  const before = server.modProjects && server.modProjects[projectId];
  const v = await resolveModVersion(projectId, server.mcVersion, modLoaderOf(server));
  if (!v) throw new Error(`no ${modLoaderOf(server)} ${server.mcVersion} build`);
  const after = await installResolvedMod(server, v, projectId);
  if (before && before !== after) {
    try { fs.unlinkSync(path.join(modsDirFor(server), before)); }
    catch (err) {
      // Both jars in mods/ means the loader refuses to start, so say so loudly.
      log(server.id, 'warn', `Updated to ${after} but could not remove the old ${before}: ${err.message}`);
    }
  }
  return { from: before, to: after };
}

ipcMain.handle('update-mod', async (e, { serverId, projectId }) => {
  const server = appData.servers.find(s => s.id === serverId);
  if (!server?.installDir) return { ok: false, error: 'Server not found' };
  // Java holds every jar in mods/ open, so Windows will not let us replace them
  // underneath a running server.
  if (serverProcesses[serverId]) return { ok: false, error: 'Stop the server before updating its mods.' };
  try {
    const r = await updateOneMod(server, projectId);
    log(serverId, 'success', `✔ Updated ${r.from || projectId} → ${r.to}`);
    return { ok: true, ...r };
  } catch (err) {
    log(serverId, 'error', `Could not update ${projectId}: ${err.message}`);
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('update-all-mods', async (e, { serverId, projectIds }) => {
  const server = appData.servers.find(s => s.id === serverId);
  if (!server?.installDir) return { ok: false, error: 'Server not found' };
  if (serverProcesses[serverId]) return { ok: false, error: 'Stop the server before updating its mods.' };
  const ids = Array.isArray(projectIds) && projectIds.length
    ? projectIds : Object.keys(server.modProjects || {});
  const updated = [], failed = [];
  for (const pid of ids) {
    try { const r = await updateOneMod(server, pid); updated.push(r.to); }
    catch (err) { failed.push(`${pid} (${err.message})`); }
  }
  if (updated.length) log(serverId, 'success', `✔ Updated ${updated.length} mod${updated.length !== 1 ? 's' : ''}`);
  if (failed.length) log(serverId, 'warn', `${failed.length} could not be updated: ${failed.slice(0, 4).join(', ')}`);
  server.modUpdates = { at: Date.now(), count: 0 };
  saveData();
  return { ok: true, updated, failed };
});

// ── Crash doctor ────────────────────────────────────────────────────────────
// A server that dies on boot leaves the reason in its own output; the user just
// has to know which of four hundred lines matters. Omnex already knows this
// server's Java version, loader, Minecraft version, heap and mod list, so it
// can usually say what went wrong in one sentence and offer the fix it already
// has a button for.
//
// Every rule reads evidence and returns null or a diagnosis. A `fix` names an
// action the renderer maps to something Omnex can genuinely do — never advice
// it cannot carry out.

// Java's class-file versions, so "class file version 65.0" can be reported as
// the Java release a human recognises.
const CLASS_FILE_JAVA = { 52: 8, 53: 9, 54: 10, 55: 11, 56: 12, 57: 13, 58: 14, 59: 15, 60: 16, 61: 17, 62: 18, 63: 19, 64: 20, 65: 21, 66: 22, 67: 23, 68: 24, 69: 25 };

// Pull the evidence together: the console Omnex captured, plus Minecraft's own
// crash report, which is far more precise than anything on stdout.
function crashEvidence(server, serverId) {
  const parts = [];
  const hist = consoleHistory[serverId] || [];
  parts.push(hist.slice(-300).map(l => l.text).join('\n'));
  try {
    const dir = path.join(server.installDir, 'crash-reports');
    const newest = fs.readdirSync(dir)
      .filter(f => /\.txt$/i.test(f))
      .map(f => ({ f, t: fs.statSync(path.join(dir, f)).mtimeMs }))
      .sort((a, b) => b.t - a.t)[0];
    // Only if it belongs to the run that just died, not a report from last week.
    if (newest && Date.now() - newest.t < 10 * 60 * 1000) {
      parts.push(fs.readFileSync(path.join(dir, newest.f), 'utf8').slice(0, 24000));
    }
  } catch (err) {}
  return parts.join('\n');
}

// Mods name themselves in Fabric and Forge dependency errors; quote the name
// rather than making the user match an id against a filename.
const modNameIn = line => {
  const m = line.match(/Mod '([^']+)'/) || line.match(/mod id '([^']+)'/i) || line.match(/'([^']+)'/);
  return m ? m[1] : null;
};

const CRASH_RULES = [
  {
    id: 'java-version',
    find(t, server) {
      // Fabric says exactly what it wanted and exactly what it got.
      const m = t.match(/requires version (\d+)[\d.*+]* of ['"]?java['"]?[^\n]*?present:\s*(\d+)/i);
      if (!m) return null;
      const want = +m[1], have = +m[2];
      const line = t.split('\n').find(l => /requires version \d+[\d.*+]* of ['"]?java/i.test(l)) || '';
      const mod = modNameIn(line);
      return {
        title: `This server needs Java ${want}, but it is running Java ${have}`,
        detail: (mod ? `${mod} pins Java ${want}. ` : `A mod pins Java ${want}. `) +
          `Minecraft itself tolerates a newer Java, but mods do not — they ask for one exact release. ` +
          `Omnex can download Java ${want} for this server without touching anything else you have installed.`,
        fix: { label: `Install Java ${want}`, action: 'java' },
      };
    },
  },
  {
    id: 'java-class-version',
    find(t, server) {
      const m = t.match(/class file version (\d+)\.\d+/);
      if (!m || !/UnsupportedClassVersionError|more recent version of the Java Runtime/i.test(t)) return null;
      const need = CLASS_FILE_JAVA[+m[1]];
      const have = t.match(/this version of the Java Runtime only recognizes class file versions up to (\d+)/);
      const haveJava = have ? CLASS_FILE_JAVA[+have[1]] : null;
      return {
        title: need ? `Something here was built for Java ${need}` : 'A file here needs a newer Java',
        detail: `A jar on this server was compiled for a newer Java than the one running it` +
          (haveJava ? `, which is Java ${haveJava}.` : '.') +
          ` That is usually a mod built for a later Minecraft version than this server.`,
        fix: need ? { label: `Install Java ${need}`, action: 'java' } : null,
      };
    },
  },
  {
    id: 'out-of-memory',
    find(t, server) {
      if (!/java\.lang\.OutOfMemoryError|GC overhead limit exceeded/i.test(t)) return null;
      let now = null;
      try { now = serverRamInfo(server).mb; } catch (err) {}
      const suggest = now ? Math.min(now * 2, 16384) : 4096;
      return {
        title: 'The server ran out of memory',
        detail: (now ? `It is allowed ${now >= 1024 ? (now / 1024) + 'GB' : now + 'MB'} of RAM. ` : '') +
          `Modded servers need far more than vanilla — a heavy pack wants 6GB or more, and a server that runs ` +
          `out of memory will keep dying at the same point until it is given more.` +
          (now ? ` Try ${suggest >= 1024 ? (suggest / 1024) + 'GB' : suggest + 'MB'}.` : ''),
        fix: { label: 'Change the memory limit', action: 'ram', mb: suggest },
      };
    },
  },
  {
    id: 'port-in-use',
    find(t, server) {
      if (!/FAILED TO BIND TO PORT|Address already in use|Perhaps a server is already running/i.test(t)) return null;
      return {
        title: `Port ${server.port} is already taken`,
        detail: `Something else on this machine is already listening on port ${server.port} — most often ` +
          `another copy of this server that did not shut down, or a second server set to the same port. ` +
          `Either stop whatever is holding it, or give this server a different port.`,
        fix: { label: 'Change the port', action: 'port' },
      };
    },
  },
  {
    id: 'eula',
    find(t) {
      if (!/agree to the EULA|eula\.txt/i.test(t)) return null;
      return {
        title: "Minecraft's EULA has not been accepted",
        detail: `Mojang requires every server to accept the Minecraft EULA before it will start. ` +
          `Accepting it here writes eula=true into this server's eula.txt, exactly as editing the file by hand would.`,
        fix: { label: 'Accept the Minecraft EULA', action: 'eula' },
      };
    },
  },
  {
    id: 'missing-fabric-api',
    find(t) {
      if (!/requires (any version|version [^\s]+) of (fabric-?api|fabric)\b/i.test(t)) return null;
      return {
        title: 'Fabric API is missing',
        detail: `Most Fabric mods are built on Fabric API, which is a separate download rather than part of ` +
          `the loader. Without it they refuse to load and the server stops.`,
        fix: { label: 'Install Fabric API', action: 'install', projectId: 'fabric-api' },
      };
    },
  },
  {
    id: 'missing-dependency',
    find(t) {
      const lines = t.split('\n').filter(l =>
        /requires (any version|version [^\s]+) of [^\s]+, which is missing/i.test(l) ||
        /Missing or unsupported mandatory dependencies/i.test(l));
      if (!lines.length) return null;
      const missing = [...new Set(t.split('\n')
        .map(l => l.match(/requires (?:any version|version [^\s]+) of ([^\s,]+), which is missing/i))
        .filter(Boolean).map(m => m[1]))];
      const askers = [...new Set(lines.map(modNameIn).filter(Boolean))];
      return {
        title: missing.length
          ? `A mod needs something that is not installed: ${missing.slice(0, 3).join(', ')}`
          : 'A mod is missing one of its dependencies',
        detail: (askers.length ? `${askers.slice(0, 3).join(', ')} ` : 'A mod ') +
          `will not load without ${missing.length ? missing.slice(0, 3).join(', ') : 'another mod'}. ` +
          `Search for it in the Mods tab — installing from there pulls dependencies in automatically.`,
        fix: { label: 'Open the Mods tab', action: 'mods' },
      };
    },
  },
  {
    id: 'client-only-mod',
    find(t) {
      if (!/NoClassDefFoundError: net\/minecraft\/client|client-side only|ClientOnly|Cannot load a client[- ]only mod/i.test(t)) return null;
      const m = t.match(/Mod '([^']+)'/) ||
        t.match(/([A-Za-z0-9_.-]+\.jar)/);
      return {
        title: 'A client-only mod is installed on the server',
        detail: (m ? `${m[1]} looks like ` : 'One of the mods here is ') +
          `a mod meant for the game client, not a server. It reaches for code that only exists ` +
          `client-side, so the server dies as soon as it loads. Removing it from mods/ fixes this.` +
          ` (Installing from a .mrpack skips these automatically — this one was probably copied in by hand.)`,
        fix: { label: 'Open the Mods tab', action: 'mods' },
      };
    },
  },
  {
    id: 'duplicate-mods',
    find(t) {
      if (!/DuplicateModsFoundException|Duplicate mods? |found duplicate mods/i.test(t)) return null;
      return {
        title: 'The same mod is installed twice',
        detail: `Two copies of one mod are in mods/, usually two versions of the same jar left side by side ` +
          `after a manual update. The loader refuses to choose between them. Delete the older one.`,
        fix: { label: 'Open the Mods tab', action: 'mods' },
      };
    },
  },
  {
    id: 'wrong-mc-version',
    find(t, server) {
      const m = t.match(/requires version ([^\s]+) of minecraft[^\n]*?present:\s*([^\s!]+)/i);
      if (!m) return null;
      const line = t.split('\n').find(l => /requires version [^\s]+ of minecraft/i.test(l)) || '';
      const mod = modNameIn(line);
      return {
        title: `A mod here is built for a different Minecraft version`,
        detail: `${mod || 'A mod'} wants Minecraft ${m[1]}, but this server is ${m[2]}. ` +
          `Either install the build of that mod made for ${m[2]}, or remove it.`,
        fix: { label: 'Open the Mods tab', action: 'mods' },
      };
    },
  },
  {
    id: 'loader-too-old',
    find(t) {
      const m = t.match(/requires version ([^\s]+) (?:or later )?of (fabricloader|forge|neoforge)/i);
      if (!m) return null;
      return {
        title: `The ${m[2].replace('fabricloader', 'Fabric loader')} is older than a mod needs`,
        detail: `A mod asks for ${m[2].replace('fabricloader', 'Fabric loader')} ${m[1]} or newer. ` +
          `Reinstalling the server with a newer loader, or using an older build of that mod, will clear this.`,
      };
    },
  },
  {
    id: 'mixin-failure',
    find(t) {
      const m = t.match(/Mixin apply(?:ing)? [^\n]*? failed[^\n]*?->\s*([^\s:]+)/) ||
        t.match(/(MixinApplyError|MixinTransformerError)[^\n]*/);
      if (!m) return null;
      const owner = t.match(/mixins?\.([a-z0-9_]+)\.json/i);
      return {
        title: 'Two mods are patching the same thing and clashing',
        detail: (owner ? `The conflict involves ${owner[1]}. ` : '') +
          `A mixin failure means one mod could not apply its changes, usually because another mod changed ` +
          `the same code first, or because a mod is built for a slightly different Minecraft version. ` +
          `Removing the mod named above, or updating both, normally resolves it.`,
        fix: { label: 'Check for mod updates', action: 'modupdates' },
      };
    },
  },
  {
    id: 'corrupt-world',
    find(t) {
      if (!/Exception generating new chunk|ChunkLoadingException|Failed to load world|level\.dat.*(corrupt|EOF)|Unable to load the world/i.test(t)) return null;
      return {
        title: "This server's world could not be loaded",
        detail: `The world data failed to read. That is usually a save interrupted by a hard shutdown or a ` +
          `power cut. Restoring the most recent backup is the reliable fix — Omnex keeps them under Backups.`,
        fix: { label: 'Open Backups', action: 'backups' },
      };
    },
  },
  {
    id: 'java-missing',
    find(t) {
      if (!/is not recognized as an internal or external command|ENOENT[^\n]*java|Could not find or load main class/i.test(t)) return null;
      return {
        title: 'Java could not be started',
        detail: `The Java runtime this server should use is missing or was moved. Omnex can fetch a fresh ` +
          `copy for this server.`,
        fix: { label: 'Repair Java', action: 'java' },
      };
    },
  },
];

// Run the rules in order and return the first that matches; the list is ordered
// so the specific, actionable causes win over the vague ones.
function diagnoseCrash(server, evidence, code) {
  if (!evidence || !evidence.trim()) return null;
  for (const rule of CRASH_RULES) {
    let d = null;
    try { d = rule.find(evidence, server); } catch (err) { continue; }
    if (d && d.title) return { id: rule.id, code, ...d };
  }
  return null;
}

// Expose it so the UI can ask again later ("why did this crash?") rather than
// only catching the moment it happened.
ipcMain.handle('diagnose-crash', (e, serverId) => {
  const server = appData.servers.find(s => s.id === serverId);
  if (!server) return { ok: false, error: 'Server not found' };
  const d = diagnoseCrash(server, crashEvidence(server, serverId), null);
  return { ok: true, diagnosis: d, last: server.lastCrash || null };
});

ipcMain.handle('clear-crash-diagnosis', (e, serverId) => {
  const server = appData.servers.find(s => s.id === serverId);
  if (server) { server.lastCrash = null; saveData(); }
  return { ok: true };
});

// Accept the Minecraft EULA for one server — the same one-line file the server
// writes itself, so this is exactly what editing it by hand would do.
ipcMain.handle('accept-eula', (e, serverId) => {
  const server = appData.servers.find(s => s.id === serverId);
  if (!server?.installDir) return { ok: false, error: 'Server not found' };
  try {
    const p = path.join(server.installDir, 'eula.txt');
    fs.writeFileSync(p, `#Accepted via Omnex on ${new Date().toUTCString()}\neula=true\n`);
    log(serverId, 'success', '✔ Minecraft EULA accepted.');
    return { ok: true };
  } catch (err) { return { ok: false, error: err.message }; }
});

// ── tModLoader mods ─────────────────────────────────────────────────────────────
// tModLoader mods are .tmod files that live in the server's Mods folder alongside an
// enabled.json (a JSON array of enabled mod *internal* names). The server runs with
// -tmlsavedirectory=installDir, so that folder is <installDir>/Mods. Mods are fetched
// anonymously from the Steam Workshop via SteamCMD (app 1281930) — no Steam account.
const TML_STEAM_APPID = '1281930';
function tmlModsDir(server) { return path.join(server.installDir, 'Mods'); }
function tmlReadEnabled(modsDir) {
  try { const a = JSON.parse(fs.readFileSync(path.join(modsDir, 'enabled.json'), 'utf8')); return Array.isArray(a) ? a : []; }
  catch (e) { return null; } // null = no enabled.json yet (tML treats that as "all enabled")
}
function tmlWriteEnabled(modsDir, arr) {
  fs.mkdirSync(modsDir, { recursive: true });
  fs.writeFileSync(path.join(modsDir, 'enabled.json'), JSON.stringify(arr, null, 2));
}
function tmlListTmod(modsDir) {
  try { return fs.readdirSync(modsDir).filter(f => /\.tmod$/i.test(f)).map(f => f.replace(/\.tmod$/i, '')); }
  catch (e) { return []; }
}
// Recursively collect .tmod files under a workshop item folder (tML nests them in
// per-version subfolders). Returns the newest by folder name.
function tmlFindBestTmod(dir) {
  const found = [];
  (function walk(d) {
    let ents; try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; }
    for (const en of ents) { const p = path.join(d, en.name); if (en.isDirectory()) walk(p); else if (/\.tmod$/i.test(en.name)) found.push(p); }
  })(dir);
  if (!found.length) return null;
  return found.sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).pop();
}

ipcMain.handle('tml-list-mods', (e, serverId) => {
  const server = appData.servers.find(s => s.id === serverId);
  if (!server?.installDir) return { mods: [] };
  const modsDir = tmlModsDir(server);
  if (!fs.existsSync(modsDir)) return { mods: [], enabledFileExists: false };
  const enabled = tmlReadEnabled(modsDir);
  let files = [];
  try { files = fs.readdirSync(modsDir).filter(f => /\.tmod$/i.test(f)); } catch (e) {}
  const mods = files.map(f => {
    const name = f.replace(/\.tmod$/i, '');
    const full = path.join(modsDir, f);
    let size = 0; try { size = fs.statSync(full).size; } catch (e) {}
    const meta = (server.tmlMods && server.tmlMods[name]) || {};
    return { name, file: f, size, enabled: enabled ? enabled.includes(name) : true, workshopId: meta.workshopId || null };
  }).sort((a, b) => a.name.localeCompare(b.name));
  return { mods, enabledFileExists: enabled !== null };
});

ipcMain.handle('tml-toggle-mod', (e, { serverId, name, enabled }) => {
  const server = appData.servers.find(s => s.id === serverId);
  if (!server?.installDir) return { ok: false, error: 'Server not found' };
  const modsDir = tmlModsDir(server);
  let arr = tmlReadEnabled(modsDir);
  if (arr === null) arr = tmlListTmod(modsDir); // materialize tML's implicit "all enabled"
  const set = new Set(arr);
  if (enabled) set.add(name); else set.delete(name);
  try { tmlWriteEnabled(modsDir, [...set]); } catch (err) { return { ok: false, error: err.message }; }
  return { ok: true };
});

ipcMain.handle('tml-delete-mod', (e, { serverId, name }) => {
  const server = appData.servers.find(s => s.id === serverId);
  if (!server?.installDir) return { ok: false, error: 'Server not found' };
  const modsDir = tmlModsDir(server);
  try { fs.rmSync(path.join(modsDir, `${name}.tmod`), { force: true }); } catch (e) {}
  const arr = tmlReadEnabled(modsDir);
  if (arr) { try { tmlWriteEnabled(modsDir, arr.filter(n => n !== name)); } catch (e) {} }
  if (server.tmlMods && server.tmlMods[name]) { delete server.tmlMods[name]; saveData(); }
  return { ok: true };
});

// Download a Workshop mod via SteamCMD (anonymous), copy its .tmod into the server's
// Mods folder, and enable it. `input` is a Steam Workshop URL or a numeric ID.
ipcMain.handle('tml-install-mod', async (e, { serverId, input }) => {
  const server = appData.servers.find(s => s.id === serverId);
  if (!server?.installDir) return { ok: false, error: 'Server not found' };
  const m = String(input || '').match(/(?:id=)?(\d{6,})/);
  const wid = m && m[1];
  if (!wid) return { ok: false, error: 'Enter a Steam Workshop link or numeric ID.' };
  try {
    await ensureSteamCmd(serverId);
    const dlRoot = path.join(STEAMCMD_DIR, 'tml-workshop');
    fs.mkdirSync(dlRoot, { recursive: true });
    log(serverId, 'info', `⬇  Downloading tModLoader mod (workshop ${wid})...`);
    await new Promise((resolve, reject) => {
      const args = ['+force_install_dir', dlRoot, '+login', 'anonymous', '+workshop_download_item', TML_STEAM_APPID, wid, '+quit'];
      const proc = spawn(STEAMCMD_EXE, args, { cwd: STEAMCMD_DIR, windowsHide: true });
      let out = '', lastPct = -1, ok = false, errReason = '';
      proc.stdout.on('data', d => {
        const t = d.toString(); out += t;
        t.split('\n').forEach(line => {
          const pm = line.match(/progress:\s*([\d.]+)\s*\(\s*(\d+)\s*\/\s*(\d+)\s*\)/i);
          if (pm) { const pct = Math.floor(parseFloat(pm[1])); if (pct !== lastPct) { lastPct = pct; const f = Math.floor(pct / 5); emit('console-progress', { serverId, text: `📦 mod  [${'█'.repeat(f)}${'░'.repeat(20 - f)}] ${pct}%` }); } return; }
          if (/Success\. Downloaded item/i.test(line)) ok = true;
          const em = line.match(/ERROR! Download item \d+ failed \(([^)]+)\)/i); if (em) errReason = em[1];
        });
      });
      proc.stderr.on('data', d => { out += d.toString(); });
      proc.on('error', reject);
      proc.on('close', () => { (ok || /Success\. Downloaded item/i.test(out)) ? resolve() : reject(new Error(errReason || 'SteamCMD could not download that mod (check the ID).')); });
    });
    const itemDir = path.join(dlRoot, 'steamapps', 'workshop', 'content', TML_STEAM_APPID, wid);
    const tmod = tmlFindBestTmod(itemDir);
    if (!tmod) return { ok: false, error: 'Downloaded, but no .tmod was found (the item may be hidden or for a different tML version).' };
    const modsDir = tmlModsDir(server); fs.mkdirSync(modsDir, { recursive: true });
    const base = path.basename(tmod);
    fs.copyFileSync(tmod, path.join(modsDir, base));
    const name = base.replace(/\.tmod$/i, '');
    let arr = tmlReadEnabled(modsDir); if (arr === null) arr = tmlListTmod(modsDir);
    if (!arr.includes(name)) arr.push(name);
    tmlWriteEnabled(modsDir, arr);
    server.tmlMods = server.tmlMods || {}; server.tmlMods[name] = { workshopId: wid }; saveData();
    log(serverId, 'success', `✔ Mod installed & enabled: ${name}`);
    return { ok: true, name };
  } catch (err) { return { ok: false, error: err.message }; }
});

// Browse the tModLoader mod catalog in-app (community API — lists every Workshop mod
// with metadata, incl. the Workshop id used to install). The full list is ~28MB, so
// it's fetched once, cached for an hour, and filtered/sorted in the main process —
// the renderer only ever receives a small page of results.
let _tmlCatalog = { at: 0, list: null, loading: null };
function tmlHttpGetText(url, timeoutMs = 45000) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': 'Omnex/1.0' } }, res => {
      if ([301, 302].includes(res.statusCode)) return tmlHttpGetText(res.headers.location, timeoutMs).then(resolve, reject);
      if (res.statusCode !== 200) { res.resume(); return reject(new Error(`HTTP ${res.statusCode}`)); }
      let data = ''; res.setEncoding('utf8'); res.on('data', d => data += d); res.on('end', () => resolve(data));
    });
    req.on('error', reject);
    req.setTimeout(timeoutMs, () => req.destroy(new Error('Request timed out')));
  });
}
async function tmlLoadCatalog() {
  if (_tmlCatalog.list && Date.now() - _tmlCatalog.at < 3600e3) return _tmlCatalog.list;
  if (_tmlCatalog.loading) return _tmlCatalog.loading;
  _tmlCatalog.loading = (async () => {
    const raw = await tmlHttpGetText('https://tmlapis.le0n.dev/1.4/list');
    const arr = JSON.parse(raw);
    const list = (Array.isArray(arr) ? arr : []).map(m => ({
      id: String(m.mod_id || ''), name: m.internal_name || '', title: m.display_name || m.internal_name || '',
      author: m.author || '', desc: m.description || '', icon: m.workshop_icon_url || '',
      downloads: m.subscriptions_total || 0, side: m.modside || '', updated: m.time_updated || 0,
      tags: (m.tags || []).map(t => (t && (t.display_name || t.tag)) || '').filter(Boolean),
    })).filter(m => m.id && m.name);
    _tmlCatalog = { at: Date.now(), list, loading: null };
    return list;
  })().catch(err => { _tmlCatalog.loading = null; throw err; });
  return _tmlCatalog.loading;
}
ipcMain.handle('tml-browse-mods', async (e, { query = '', sort = 'downloads', limit = 45 } = {}) => {
  try {
    let list = await tmlLoadCatalog();
    const q = String(query || '').trim().toLowerCase();
    if (q) list = list.filter(m => m.title.toLowerCase().includes(q) || m.name.toLowerCase().includes(q) || m.author.toLowerCase().includes(q));
    const sorters = {
      downloads: (a, b) => b.downloads - a.downloads,
      updated:   (a, b) => b.updated - a.updated,
      name:      (a, b) => a.title.localeCompare(b.title),
    };
    const total = list.length;
    list = [...list].sort(sorters[sort] || sorters.downloads).slice(0, limit)
      .map(m => ({ id: m.id, name: m.name, title: m.title, author: m.author, icon: m.icon, downloads: m.downloads, side: m.side, desc: (m.desc || '').replace(/\s+/g, ' ').slice(0, 160) }));
    return { ok: true, mods: list, total };
  } catch (err) { return { ok: false, error: err.message }; }
});

// ── Terraria world map ──────────────────────────────────────────────────────────
// Render the server's world (.wld) to a PNG in an isolated utilityProcess (a large
// world expands to ~20M tile objects transiently — kept out of the main process).
function findTerrariaWorldFile(server) {
  const dir = path.join(server.installDir, 'Worlds');
  try {
    const f = fs.readdirSync(dir)
      .filter(n => /\.wld$/i.test(n))
      .map(n => ({ n, t: fs.statSync(path.join(dir, n)).mtimeMs }))
      .sort((a, b) => b.t - a.t)[0];
    return f ? path.join(dir, f.n) : null;
  } catch (e) { return null; }
}
function renderTerrariaMapFile(wldPath, outPath) {
  return new Promise((resolve, reject) => {
    const { utilityProcess } = require('electron');
    let done = false;
    // The worker is asarUnpack'd, so point at its real on-disk path (app.asar.unpacked).
    let workerPath = path.join(__dirname, 'terraria-map-worker.js');
    if (workerPath.includes('app.asar') && !workerPath.includes('app.asar.unpacked')) {
      workerPath = workerPath.replace('app.asar', 'app.asar.unpacked');
    }
    const child = utilityProcess.fork(workerPath, [], { stdio: 'ignore' });
    const finish = (fn) => { if (done) return; done = true; clearTimeout(timer); try { child.kill(); } catch (e) {} fn(); };
    const timer = setTimeout(() => finish(() => reject(new Error('Map render timed out (world too large?)'))), 120000);
    child.on('message', m => finish(() => m && m.ok ? resolve(m) : reject(new Error((m && m.error) || 'render failed'))));
    child.on('exit', code => { if (!done) { done = true; clearTimeout(timer); reject(new Error(`Map renderer exited (${code})`)); } });
    child.postMessage({ wldPath, outPath });
  });
}
ipcMain.handle('terraria-render-map', async (e, serverId) => {
  const server = appData.servers.find(s => s.id === serverId);
  if (!server?.installDir) return { ok: false, error: 'Server not found' };
  const wld = findTerrariaWorldFile(server);
  if (!wld) return { ok: false, error: 'No world found yet — start the server once to generate the world, then render the map.' };
  const outPath = path.join(server.installDir, 'omnex-map.png');
  try {
    const info = await renderTerrariaMapFile(wld, outPath);
    return { ok: true, path: outPath, mtime: Date.now(), width: info.width, height: info.height, name: info.name || path.basename(wld, '.wld') };
  } catch (err) { return { ok: false, error: err.message }; }
});
// Return a previously-rendered map (if any) so the tab can show it without re-rendering.
ipcMain.handle('terraria-map-info', (e, serverId) => {
  const server = appData.servers.find(s => s.id === serverId);
  if (!server?.installDir) return { exists: false };
  const p = path.join(server.installDir, 'omnex-map.png');
  try { const st = fs.statSync(p); return { exists: true, path: p, mtime: st.mtimeMs, name: path.basename(findTerrariaWorldFile(server) || '', '.wld') || null }; }
  catch (e) { return { exists: false }; }
});


// ── Settings ──────────────────────────────────────────────────────────────────
const SETTINGS_FILE = path.join(USER_DATA, 'settings.json');

function loadSettings() {
  const defaults = {
    startMinimized:      false,
    minimizeToTray:      false,
    notifications:       true,
    notifyOnCrash:       true,
    notifyOnStart:       false,
    notifyOnStop:        false,
    notifyOnBackup:      true,
    notifyOnPlayerJoin:  false,
    discordEnabled:      false,
    discordWebhookUrl:   '',
    discordChat:         true,  // forward in-game chat to Discord
    discordDeaths:       true,  // forward deaths & advancements to Discord
    discordBotEnabled:   false, // two-way control: allow-listed users run /start etc. from Discord
    discordBotToken:     '',    // Discord bot token (secret; stays local)
    discordBotAllowedUsers: '', // comma/space-separated Discord user IDs allowed to run commands
    discordCreatePassword: '',  // if set, /create requires this password (gate lives only in Omnex)
    maxConsoleLines:     500,
    defaultBackupKeep:   10,
    remoteHttps:         false, // serve the Remote Access panel over HTTPS (self-signed)
    curseforgeApiKey:    '',    // user's own CurseForge API key (for the ASA mod browser)
    autoStartServers:    [],
    theme:               'dark',
    accentColor:         '#00e5ff',  // app highlight color (themable)
    consoleFont:         'Share Tech Mono',
    consoleFontSize:     12,
    appTextScale:        1,
  };
  // Merge saved settings over defaults so keys added in newer versions still get
  // their default for users whose settings.json predates them.
  try {
    if (fs.existsSync(SETTINGS_FILE)) return { ...defaults, ...JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')) };
  } catch(e) {}
  return defaults;
}

function saveSettings(settings) {
  try { fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2)); } catch(e) {}
}

let appSettings = loadSettings();

ipcMain.handle('get-settings', () => appSettings);
ipcMain.handle('save-settings', (e, settings) => {
  const prevWebhook = appSettings.discordWebhookUrl;
  appSettings = { ...appSettings, ...settings };
  saveSettings(appSettings);
  applySettings();
  // The global webhook is the channel fallback for servers without an override —
  // if it changed, re-link the bot's channel map.
  if (settings && 'discordWebhookUrl' in settings && settings.discordWebhookUrl !== prevWebhook) {
    refreshDiscordChannelMap().catch(() => {});
  }
  return { ok: true };
});

function applySettings() {
  // Apply console font size etc via emit
  emit('settings-changed', appSettings);
}

// Per-server Discord webhook override (blank = use the global default). Lets a
// multi-server user route each server to its own channel.
ipcMain.handle('set-server-webhook', (e, serverId, url) => {
  const s = appData.servers.find(sv => sv.id === serverId);
  if (!s) return { ok: false, error: 'Server not found' };
  s.discordWebhookUrl = (url || '').trim();
  saveData();
  refreshDiscordChannelMap().catch(() => {}); // re-link channels for the bot
  return { ok: true };
});

// Per-server look: custom icon (emoji) + color tag shown in the sidebar/header.
ipcMain.handle('set-server-appearance', (e, serverId, appearance) => {
  const s = appData.servers.find(sv => sv.id === serverId);
  if (!s) return { ok: false, error: 'Server not found' };
  if (appearance && 'icon'  in appearance) s.customIcon = String(appearance.icon || '').slice(0, 8);
  if (appearance && 'color' in appearance) s.color = String(appearance.color || '').trim();
  saveData();
  return { ok: true };
});

// Per-server custom images: let the user pick a local image; copy it into Omnex's
// data so it persists, and store the path (kind: 'icon' small, or 'banner' large).
const SERVER_IMAGES_DIR = path.join(USER_DATA, 'server-images');
ipcMain.handle('pick-server-image', async (e, serverId, kind) => {
  const s = appData.servers.find(sv => sv.id === serverId);
  if (!s) return { ok: false, error: 'Server not found' };
  const { dialog } = require('electron');
  const res = await dialog.showOpenDialog(mainWindow, {
    title: `Choose ${kind === 'banner' ? 'banner' : 'icon'} image`,
    properties: ['openFile'],
    filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif'] }],
  });
  if (res.canceled || !res.filePaths[0]) return { ok: false, canceled: true };
  try {
    fs.mkdirSync(SERVER_IMAGES_DIR, { recursive: true });
    const ext = (path.extname(res.filePaths[0]) || '.png').toLowerCase();
    // clear any prior file for this server+kind (any extension)
    try { for (const f of fs.readdirSync(SERVER_IMAGES_DIR)) if (f.startsWith(`${serverId}-${kind}.`)) fs.rmSync(path.join(SERVER_IMAGES_DIR, f), { force: true }); } catch (err) {}
    const dest = path.join(SERVER_IMAGES_DIR, `${serverId}-${kind}${ext}`);
    fs.copyFileSync(res.filePaths[0], dest);
    if (kind === 'banner') s.bannerImage = dest; else s.iconImage = dest;
    saveData();
    return { ok: true, path: dest };
  } catch (err) { return { ok: false, error: err.message }; }
});
ipcMain.handle('clear-server-image', (e, serverId, kind) => {
  const s = appData.servers.find(sv => sv.id === serverId);
  if (!s) return { ok: false };
  const p = kind === 'banner' ? s.bannerImage : s.iconImage;
  if (p) { try { fs.rmSync(p, { force: true }); } catch (err) {} }
  if (kind === 'banner') s.bannerImage = null; else s.iconImage = null;
  saveData();
  return { ok: true };
});

// Per-server Discord command allowlist (user IDs allowed to control just this server).
ipcMain.handle('set-server-allowlist', (e, serverId, ids) => {
  const s = appData.servers.find(sv => sv.id === serverId);
  if (!s) return { ok: false, error: 'Server not found' };
  s.discordAllowedUsers = (ids || '').trim();
  saveData();
  return { ok: true };
});


// ── Notifications ─────────────────────────────────────────────────────────────
function sendNotification(title, body, urgency = 'normal') {
  if (!appSettings.notifications) return;
  try {
    const { Notification } = require('electron');
    if (Notification.isSupported()) {
      new Notification({ title, body, urgency }).show();
    }
  } catch(e) {}
}

// Discord lets a webhook message override the display name and avatar, which is
// the only way several servers sharing one channel tell themselves apart —
// otherwise every post reads "Omnex" with a blank avatar and you have to read the
// title to know which server crashed.
//
// The avatar is the game's capsule art already stored on the server record. Only
// http(s) URLs work: Minecraft's icon is a bundled relative path and FiveM has
// none, so those fall back to the default webhook avatar rather than breaking the
// post.
function serverDiscordIdentity(serverId) {
  const s = serverId ? appData.servers.find(sv => sv.id === serverId) : null;
  if (!s) return null;
  const identity = {};
  const name = String(s.name || '').trim();
  if (name) {
    // Discord rejects any username containing "discord", and caps it at 80.
    identity.username = name.replace(/discord/gi, 'discørd').slice(0, 80);
  }
  for (const candidate of [s.customIcon, s.icon]) {
    if (typeof candidate === 'string' && /^https?:\/\//i.test(candidate)) {
      identity.avatar_url = candidate;
      break;
    }
  }
  return Object.keys(identity).length ? identity : null;
}

// Low-level: POST an array of embeds (Discord allows up to 10 per message) to a
// webhook. Resolves { ok, error } and never throws.
function postDiscordEmbeds(webhookUrl, embeds, identity) {
  return new Promise(resolve => {
    if (!webhookUrl || !/^https:\/\/(discord|discordapp)\.com\/api\/webhooks\//i.test(webhookUrl.trim())) {
      return resolve({ ok: false, error: 'Invalid Discord webhook URL' });
    }
    let payload;
    try {
      const body = { username: 'Omnex', embeds: (embeds || []).slice(0, 10) };
      if (identity && identity.username) body.username = identity.username;
      if (identity && identity.avatar_url) body.avatar_url = identity.avatar_url;
      payload = JSON.stringify(body);
    }
    catch(e) { return resolve({ ok: false, error: 'Failed to build payload' }); }

    let u;
    try { u = new URL(webhookUrl.trim()); } catch(e) { return resolve({ ok: false, error: 'Invalid webhook URL' }); }
    const opts = {
      method: 'POST',
      hostname: u.hostname,
      path: u.pathname + u.search,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), 'User-Agent': 'Omnex/1.0' },
    };
    const req = https.request(opts, res => {
      res.resume(); // drain
      if (res.statusCode >= 200 && res.statusCode < 300) resolve({ ok: true });
      else resolve({ ok: false, error: `Discord returned HTTP ${res.statusCode}` });
    });
    req.on('error', err => resolve({ ok: false, error: err.message }));
    req.write(payload);
    req.end();
  });
}

// Post a single rich embed to a Discord webhook. Resolves { ok, error }, never throws.
function postDiscordWebhook(webhookUrl, { title, description, color, fields, serverId }) {
  const embed = { title, description, color: typeof color === 'number' ? color : 0x5865F2, timestamp: new Date().toISOString(), footer: { text: 'Omnex' } };
  if (Array.isArray(fields) && fields.length) embed.fields = fields;
  return postDiscordEmbeds(webhookUrl, [embed], serverDiscordIdentity(serverId));
}

// ── Live activity → Discord (the "your server is alive" feed) ────────────────
// recordActivity() is the single choke point for join/leave/death/advancement/chat.
// Join/leave already reach Discord through notify(); here we forward the rest of the
// *living* feed — deaths, advancements, and chat — so a community can watch the
// server actually happen in their channel, not just "server started". Batched (up to
// 10 embeds every ~2s) to stay under Discord's webhook rate limit and avoid one HTTP
// POST per chat line.
const ACT_DISCORD_COLORS = { death: 0xED4245, advancement: 0xFEE75C, chat: 0x5865F2 };
const ACT_DISCORD_ICON   = { death: '💀', advancement: '⭐', chat: '💬' };
let _discordQueue = [];        // [{ url, embed }] — pending posts, possibly to different channels
let _discordFlushTimer = null;
function flushDiscordQueue() {
  clearTimeout(_discordFlushTimer); _discordFlushTimer = null;
  if (!_discordQueue.length) return;
  // Group pending embeds by destination webhook so each channel gets one message —
  // multi-server users may route each server to a different channel. Cap 10 embeds
  // per message (Discord's limit); anything over stays queued for the next flush.
  // Keyed by webhook AND server: Discord applies the username/avatar per
  // message, so merging two servers that share a channel into one message
  // would post both under whichever identity won.
  const byTarget = new Map();
  for (const item of _discordQueue) {
    const key = item.url + '\u0000' + (item.serverId || '');
    if (!byTarget.has(key)) byTarget.set(key, []);
    byTarget.get(key).push(item);
  }
  const overflow = [];
  for (const items of byTarget.values()) {
    const { url, serverId } = items[0];
    postDiscordEmbeds(url, items.slice(0, 10).map(i => i.embed), serverDiscordIdentity(serverId)).catch(() => {});
    for (const item of items.slice(10)) overflow.push(item);
  }
  _discordQueue = overflow;
  if (_discordQueue.length) _discordFlushTimer = setTimeout(flushDiscordQueue, 2000);
}
function forwardActivityToDiscord(serverId, kind, text, player) {
  if (!appSettings.discordEnabled) return;
  // Only the living feed here — join/leave are handled by notify().
  if (kind === 'chat') { if (!appSettings.discordChat) return; }
  else if (kind === 'death' || kind === 'advancement') { if (!appSettings.discordDeaths) return; }
  else return;
  const url = serverDiscordWebhook(serverId);
  if (!url) return;
  const server = appData.servers.find(s => s.id === serverId);
  const embed = {
    color: ACT_DISCORD_COLORS[kind] || 0x5865F2,
    author: { name: `${ACT_DISCORD_ICON[kind] || ''} ${text}`.slice(0, 256) },
    footer: { text: server ? server.name : 'Omnex' },
    timestamp: new Date().toISOString(),
  };
  if (player) embed.author.icon_url = `https://mc-heads.net/avatar/${encodeURIComponent(player)}/32`;
  _discordQueue.push({ url, embed, serverId });
  if (_discordQueue.length >= 10) flushDiscordQueue();
  else if (!_discordFlushTimer) _discordFlushTimer = setTimeout(flushDiscordQueue, 2000);
}

// Discord embed colors per event type.
const NOTIFY_COLORS = { crash: 0xED4245, start: 0x57F287, stop: 0xED4245, backup: 0x5865F2, playerJoin: 0x57F287, playerLeave: 0xFAA61A };

// Resolve which Discord webhook a server posts to: its own per-server override if
// set, otherwise the global default. This is what makes multi-server setups work —
// each server can route to its own channel (e.g. #minecraft vs #palworld), and any
// server without an override still lands in the shared channel.
function serverDiscordWebhook(serverId) {
  const s = serverId ? appData.servers.find(sv => sv.id === serverId) : null;
  return (s && s.discordWebhookUrl && s.discordWebhookUrl.trim()) || appSettings.discordWebhookUrl || '';
}

// Unified notification dispatcher. Fires a Windows toast (respecting `notifications`
// + the per-event toggle) AND a Discord webhook (respecting `discordEnabled` + the
// same per-event toggle). `event` is one of crash|start|stop|backup|playerJoin|playerLeave.
// Pass `serverId` so the Discord post routes to that server's own channel when set.
function notify(event, { title, body, fields, urgency = 'normal', serverId }) {
  const toggleKey = {
    crash: 'notifyOnCrash', start: 'notifyOnStart', stop: 'notifyOnStop',
    backup: 'notifyOnBackup', playerJoin: 'notifyOnPlayerJoin', playerLeave: 'notifyOnPlayerJoin',
  }[event];
  const enabled = toggleKey ? appSettings[toggleKey] : true;
  if (!enabled) return;

  sendNotification(title, body, urgency);

  const url = serverDiscordWebhook(serverId);
  if (appSettings.discordEnabled && url) {
    postDiscordWebhook(url, {
      title, description: body, color: NOTIFY_COLORS[event], fields, serverId,
    }).catch(() => {});
  }
}

ipcMain.handle('test-discord-webhook', async (e, url, serverId) => {
  const webhook = (url && url.trim()) || appSettings.discordWebhookUrl;
  // When testing a particular server, post as that server so the message
  // previews exactly how its events will look.
  const s = serverId ? appData.servers.find(sv => sv.id === serverId) : null;
  return postDiscordWebhook(webhook, {
    title: s ? `✅ ${s.name} connected` : '✅ Omnex connected',
    description: s
      ? `This is a test message. ${s.name} will post its ${s.game} events to this channel.`
      : 'This is a test message. Your Discord webhook is working — Omnex will post server events here.',
    color: NOTIFY_COLORS.start,
    serverId,
  });
});

// ── Discord bot: two-way control (/start /stop /restart /backup /status) ──────
// A gateway bot lets allow-listed users run server commands from a channel. Which
// server a command targets is resolved BY CHANNEL: each server is linked to the
// channel of its (per-server or global) webhook, so `/start` in #minecraft controls
// the Minecraft server. Deny-by-default: only the listed Discord user IDs may run
// anything.
const { DiscordBot } = require('./discord-bot');
let _discordBot = null;
let _discordBotStatus = { status: 'offline', info: null };
let _discordChannelMap = {}; // channelId -> [serverId, ...]

// GET a webhook (no auth needed — token is in the URL) to learn its channel_id.
function resolveWebhookChannelId(url) {
  return new Promise(resolve => {
    if (!url || !/^https:\/\/(discord|discordapp)\.com\/api\/webhooks\//i.test(url.trim())) return resolve(null);
    let u; try { u = new URL(url.trim()); } catch (e) { return resolve(null); }
    https.get({ hostname: u.hostname, path: u.pathname + u.search, headers: { 'User-Agent': 'Omnex/1.0' } }, res => {
      let b = ''; res.on('data', c => b += c);
      res.on('end', () => { try { resolve(JSON.parse(b).channel_id || null); } catch (e) { resolve(null); } });
    }).on('error', () => resolve(null));
  });
}

// Rebuild channelId -> server(s) from each server's effective webhook channel.
async function refreshDiscordChannelMap() {
  const map = {};
  // 1) Webhook-derived channels (the feed channel doubles as the command channel).
  for (const s of appData.servers) {
    s.discordChannelId = null;
    const url = serverDiscordWebhook(s.id);
    if (url) { const chan = await resolveWebhookChannelId(url); if (chan) { s.discordChannelId = chan; (map[chan] = map[chan] || []).push(s.id); } }
  }
  // 2) Explicit /link bindings take priority — a linked channel maps ONLY to that server.
  for (const s of appData.servers) {
    if (s.discordCmdChannelId) map[s.discordCmdChannelId] = [s.id];
  }
  _discordChannelMap = map;
}

function resolveServerByChannel(channelId) {
  const ids = _discordChannelMap[channelId] || [];
  if (ids.length === 0) return null;
  if (ids.length > 1) return 'ambiguous';
  const s = appData.servers.find(x => x.id === ids[0]);
  return s ? { id: s.id, name: s.name } : null;
}

function discordAllowedSet() {
  return new Set(String(appSettings.discordBotAllowedUsers || '').split(/[\s,]+/).map(x => x.trim()).filter(Boolean));
}
// Who may run mutating commands on a given server: the global admins (all servers)
// PLUS that server's own per-server allowlist. Leave the global list empty to scope
// access strictly per-server.
function discordAllowedFor(serverId) {
  const allowed = discordAllowedSet(); // global admins
  const s = appData.servers.find(x => x.id === serverId);
  if (s && s.discordAllowedUsers) {
    String(s.discordAllowedUsers).split(/[\s,]+/).map(x => x.trim()).filter(Boolean).forEach(id => allowed.add(id));
  }
  return allowed;
}

// Human-readable duration for the Discord /status reply (e.g. "2d 4h", "3h 12m", "8m").
function fmtDurationShort(ms) {
  const sec = Math.max(0, Math.floor(ms / 1000));
  const d = Math.floor(sec / 86400), h = Math.floor((sec % 86400) / 3600), m = Math.floor((sec % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m`;
  return `${sec}s`;
}

// Perform a command coming from Discord. Reuses the same actions as the UI.
async function discordRunAction(serverId, action, userName) {
  const s = appData.servers.find(x => x.id === serverId);
  if (!s) return { ok: false, message: '❌ Server not found.' };
  const nm = s.name;
  const isOnline = () => !!serverProcesses[serverId];
  // Log the mutating commands for the audit trail; /status is public + high-frequency.
  if (action !== 'status') logEvent(serverId, 'DISCORD_CMD', `${userName || 'someone'} ran /${action} from Discord`);
  try {
    if (action === 'status') {
      const on = isOnline();
      if (!on) return { ok: true, message: `📊 **${nm}** — ⚪ Offline` };
      const players = (s.players && s.players.length) || 0;
      const uptime = s.startedAt ? fmtDurationShort(Date.now() - s.startedAt) : 'unknown';
      return { ok: true, message: `📊 **${nm}** — 🟢 Online\n⏱ Uptime: **${uptime}**\n👥 Players: **${players}**` };
    }
    if (action === 'start') {
      if (isOnline()) return { ok: true, message: `▶ **${nm}** is already running.` };
      if (!s.execPath) return { ok: false, message: `❌ **${nm}** isn't installed yet.` };
      startServerById(serverId).catch(() => {});
      return { ok: true, message: `✅ Starting **${nm}**…` };
    }
    if (action === 'stop') {
      if (!isOnline()) return { ok: true, message: `⏹ **${nm}** is already stopped.` };
      await killServer(serverId);
      return { ok: true, message: `✅ **${nm}** has been stopped.` };
    }
    if (action === 'restart') {
      if (!s.execPath) return { ok: false, message: `❌ **${nm}** isn't installed yet.` };
      if (isOnline()) { await killServer(serverId); await new Promise(r => setTimeout(r, 2500)); }
      startServerById(serverId).catch(() => {});
      return { ok: true, message: `🔄 Restarting **${nm}**…` };
    }
    if (action === 'backup') {
      await createBackup(serverId, 'Discord backup', 'discord');
      return { ok: true, message: `💾 Backup complete for **${nm}**.` };
    }
    return { ok: false, message: '❓ Unknown command.' };
  } catch (e) {
    return { ok: false, message: `❌ /${action} failed: ${e.message || e}` };
  }
}

// Resolve a server by its id OR (case-insensitive) name — used by /link, /serverid.
function discordResolveServerRef(ref) {
  const r = String(ref || '').trim();
  if (!r) return null;
  return appData.servers.find(s => s.id === r) ||
         appData.servers.find(s => s.name.toLowerCase() === r.toLowerCase()) || null;
}

// /map — the server's live map link (BlueMap by default). Minecraft only.
// /map for Terraria: render the world to a PNG so the bot can upload it to the
// channel. Returns { ok:true, path, name } on success, or { ok:false, message? }
// (no message → not a Terraria server, let the caller fall back to the link).
async function discordGetMapImage(serverId) {
  const s = appData.servers.find(x => x.id === serverId);
  if (!s) return { ok: false, message: '⚠️ Server not found.' };
  if (s.game !== 'Terraria') return { ok: false };
  const wld = findTerrariaWorldFile(s);
  if (!wld) return { ok: false, message: '🗺 No world yet — start the server once to generate the world, then try `/map` again.' };
  const outPath = path.join(s.installDir, 'omnex-map.png');
  try {
    const info = await renderTerrariaMapFile(wld, outPath);
    return { ok: true, path: outPath, name: info.name || s.name, width: info.width, height: info.height };
  } catch (err) { return { ok: false, message: '❌ Could not render the map: ' + err.message }; }
}

async function discordGetMapLink(serverId) {
  const s = appData.servers.find(x => x.id === serverId);
  if (!s) return { message: '⚠️ Server not found.' };
  if (s.game !== 'Minecraft') return { message: `🗺 Maps are a Minecraft feature — **${s.name}** is ${s.game}.` };
  let ip = 'YOUR_PUBLIC_IP';
  try { const d = await fetchJSON('https://api.ipify.org?format=json'); if (d && d.ip) ip = d.ip; } catch (e) {}
  const port = s.mapPort || 8100; // BlueMap default
  return { message: `🗺 **${s.name}** map (BlueMap): http://${ip}:${port}\n*(Needs BlueMap running on the server and port ${port} forwarded.)*` };
}

// /link — bind a channel to a server explicitly (overrides webhook-derived linking).
// Gated by the Omnex admin password so a channel can't be re-linked without it.
async function discordLinkChannel(channelId, ref, adminPassword) {
  const gate = String(appSettings.discordCreatePassword || '');
  if (!gate) return { message: '🔒 Linking is disabled — set an admin password in Omnex (Settings → Discord → Bot control) first.' };
  if (String(adminPassword || '') !== gate) return { message: '🔒 Wrong admin password.' };
  const s = discordResolveServerRef(ref);
  if (!s) return { message: '⚠️ Server not found. Use the picker or `/serverid`.' };
  if (!/^\d{5,}$/.test(String(channelId))) return { message: '⚠️ Invalid channel.' };
  s.discordCmdChannelId = String(channelId);
  saveData();
  await refreshDiscordChannelMap();
  return { message: `🔗 Linked <#${channelId}> to **${s.name}**. Commands run here now control it.` };
}

// /account add|remove — manage the global admin list or a server's allowlist.
function discordAccountChange(action, targetId, scope, ctxServerId) {
  const add = action === 'add';
  const id = String(targetId || '').trim();
  if (!/^\d{5,20}$/.test(id)) return { message: '⚠️ That doesn\'t look like a valid user ID.' };
  if (scope === 'admin') {
    const set = discordAllowedSet();
    if (add) set.add(id); else set.delete(id);
    appSettings.discordBotAllowedUsers = [...set].join(', ');
    saveSettings(appSettings);
    emit('settings-changed', appSettings); // refresh the Settings chips live
    return { message: `${add ? '✅ Added' : '✅ Removed'} <@${id}> ${add ? 'to' : 'from'} **admins** (all servers).` };
  }
  const s = appData.servers.find(x => x.id === ctxServerId);
  if (!s) return { message: '⚠️ No server is linked to this channel.' };
  const set = new Set(String(s.discordAllowedUsers || '').split(/[\s,]+/).map(x => x.trim()).filter(Boolean));
  if (add) set.add(id); else set.delete(id);
  s.discordAllowedUsers = [...set].join(', ');
  saveData();
  return { message: `${add ? '✅ Added' : '✅ Removed'} <@${id}> ${add ? 'to' : 'from'} **${s.name}** command access.` };
}

// /create — make + install a new server with sensible defaults. Runs the install
// in the background and returns immediately (installs can take a while).
async function discordCreateServer(game, name, password, userName, createKey) {
  // Optional extra gate: if a create password is configured in Omnex, /create
  // requires it — so being an admin alone isn't enough. The password lives only
  // in Omnex's settings and is never shown in Discord.
  const gate = String(appSettings.discordCreatePassword || '');
  if (gate && String(createKey || '') !== gate) {
    return { message: '🔒 A create password is required (and it must match the one set in Omnex). Ask the Omnex owner.' };
  }
  game = String(game || '').trim();
  name = String(name || '').trim();
  if (!GAME_DEFAULT_PORTS[game]) return { message: `⚠️ Unknown game "${game}". Pick one from the list.` };
  if (GAME_DEFS[game] && GAME_DEFS[game].type === 'import') return { message: `⚠️ ${game} is import-only — it can't be created remotely.` };
  if (!name) return { message: '⚠️ Give the server a name.' };
  if (appData.servers.some(s => s.name.toLowerCase() === name.toLowerCase())) return { message: `⚠️ A server named "${name}" already exists.` };

  const config = { name, game, port: GAME_DEFAULT_PORTS[game] };
  if (game === 'Minecraft') { config.mcType = 'vanilla'; config.mcVersion = 'latest'; }
  if (password) config.password = String(password);

  logEvent(null, 'DISCORD_CMD', `${userName || 'someone'} ran /create ${game} "${name}" from Discord`);
  // Fire-and-forget the install; the Omnex UI shows live progress.
  createAndInstallServer(config)
    .then(r => { if (!r.ok) console.log('[discord] /create install failed:', r.error); })
    .catch(() => {});
  return { message: `🛠️ Creating **${name}** (${game})${game === 'Minecraft' ? ' — Vanilla, latest' : ''}. Install started; watch Omnex for progress.${password ? '\n*Password is stored; verify it in Omnex\'s config editor (varies by game).*' : ''}` };
}

// /deleteserver — remove a server (its Omnex-managed folder + entry). Destructive,
// so it ALWAYS requires the Omnex admin password: if none is set, remote delete is
// refused entirely. Reuses the same safe delete as the UI (only touches SERVERS_DIR).
async function discordDeleteServer(ref, adminPassword, userName) {
  const gate = String(appSettings.discordCreatePassword || '');
  if (!gate) return { message: '🔒 Remote delete is disabled — set an admin password in Omnex (Settings → Discord → Bot control) first.' };
  if (String(adminPassword || '') !== gate) return { message: '🔒 Wrong admin password.' };
  const s = discordResolveServerRef(ref);
  if (!s) return { message: '⚠️ Server not found.' };
  if (serverProcesses[s.id]) return { message: `⚠️ **${s.name}** is running — stop it first with \`/stop\`.` };
  const nm = s.name;
  logEvent(s.id, 'DISCORD_CMD', `${userName || 'someone'} ran /deleteserver "${nm}" from Discord`);
  try {
    await removeServerById(s.id);
    return { message: `🗑️ Deleted **${nm}** and its Omnex files.` };
  } catch (e) {
    return { message: `❌ Delete failed: ${e.message || e}` };
  }
}

function getDiscordBot() {
  if (!_discordBot) {
    _discordBot = new DiscordBot({
      log: (msg, level) => { try { console.log('[discord-bot]', msg); } catch (e) {} emit('discord-bot-log', { msg, level: level || 'dim' }); },
      onStatus: (status, info) => { _discordBotStatus = { status, info }; emit('discord-bot-status', { status, info }); },
      isAllowed: (userId, serverId) => discordAllowedFor(serverId).has(String(userId)),
      isAdmin: (userId) => discordAllowedSet().has(String(userId)),
      resolveServer: (channelId) => resolveServerByChannel(channelId),
      resolveServerRef: (ref) => { const s = discordResolveServerRef(ref); return s ? { id: s.id, name: s.name } : null; },
      runAction: (serverId, action, userName) => discordRunAction(serverId, action, userName),
      listServers: () => appData.servers.map(s => ({ id: s.id, name: s.name, game: s.game })),
      listCreatableGames: () => Object.keys(GAME_DEFAULT_PORTS).filter(g => !(GAME_DEFS[g] && GAME_DEFS[g].type === 'import')),
      getMapLink: (serverId) => discordGetMapLink(serverId),
      getMapImage: (serverId) => discordGetMapImage(serverId),
      linkChannel: (channelId, ref, adminPassword) => discordLinkChannel(channelId, ref, adminPassword),
      accountChange: (action, targetId, scope, ctxServerId) => discordAccountChange(action, targetId, scope, ctxServerId),
      createServer: (game, name, password, userName, createKey) => discordCreateServer(game, name, password, userName, createKey),
      deleteServer: (ref, adminPassword, userName) => discordDeleteServer(ref, adminPassword, userName),
    });
  }
  return _discordBot;
}

async function startDiscordBot() {
  const bot = getDiscordBot();
  if (!appSettings.discordBotEnabled || !appSettings.discordBotToken) { bot.stop(); return; }
  await refreshDiscordChannelMap();
  bot.start(appSettings.discordBotToken);
}

ipcMain.handle('get-discord-bot-status', () => _discordBotStatus);
ipcMain.handle('save-discord-bot', async (e, cfg) => {
  appSettings.discordBotEnabled = !!(cfg && cfg.enabled);
  if (cfg && typeof cfg.token === 'string') appSettings.discordBotToken = cfg.token.trim();
  if (cfg && typeof cfg.allowed === 'string') appSettings.discordBotAllowedUsers = cfg.allowed.trim();
  if (cfg && typeof cfg.createPassword === 'string') appSettings.discordCreatePassword = cfg.createPassword;
  saveSettings(appSettings);
  await startDiscordBot();
  return { ok: true };
});
// Build the OAuth invite URL. The application id is the bot user's id, which is the
// base64-decoded first segment of the token (or the id we learned after connecting).
ipcMain.handle('discord-bot-invite', () => {
  const token = appSettings.discordBotToken || '';
  let appId = getDiscordBot().appId;
  if (!appId && token.includes('.')) { try { appId = Buffer.from(token.split('.')[0], 'base64').toString('utf8'); } catch (e) {} }
  if (!appId || !/^\d{5,}$/.test(appId)) return { ok: false, error: 'Enter a valid bot token first.' };
  // integration_type=0 forces a GUILD (server) install so the actual bot member is
  // added — without it, Discord may "user install" only the commands (no bot in the
  // server), and then commands never register because the bot can't see the guild.
  return { ok: true, url: `https://discord.com/oauth2/authorize?client_id=${appId}&scope=bot%20applications.commands&permissions=2048&integration_type=0` };
});

// Simple authed GET against the Discord REST API (used to resolve user profiles).
function discordApiGet(apiPath, token) {
  return new Promise((resolve, reject) => {
    const opts = { method: 'GET', hostname: 'discord.com', path: '/api/v10' + apiPath,
      headers: { 'Authorization': 'Bot ' + token, 'User-Agent': 'Omnex/1.0' } };
    const req = https.request(opts, res => {
      let b = ''; res.on('data', c => b += c);
      res.on('end', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) { try { resolve(JSON.parse(b)); } catch (e) { reject(new Error('parse error')); } }
        else reject(new Error('HTTP ' + res.statusCode));
      });
    });
    req.on('error', reject); req.end();
  });
}

// Resolve a Discord user ID to { username, avatarUrl } so the allowlist UI can show
// a real profile chip instead of a bare ID. Needs the bot token to be set.
ipcMain.handle('resolve-discord-user', async (e, userId) => {
  const id = String(userId || '').trim();
  if (!/^\d{5,20}$/.test(id)) return { ok: false, error: 'invalid-id', id };
  const token = appSettings.discordBotToken;
  if (!token) return { ok: false, error: 'no-token', id };
  try {
    const u = await discordApiGet(`/users/${id}`, token);
    const avatarUrl = u.avatar
      ? `https://cdn.discordapp.com/avatars/${u.id}/${u.avatar}.png?size=64`
      : `https://cdn.discordapp.com/embed/avatars/${Number((BigInt(u.id) >> 22n) % 6n)}.png`;
    return { ok: true, id: u.id, username: u.global_name || u.username || id, avatarUrl };
  } catch (err) { return { ok: false, error: err.message || 'lookup-failed', id }; }
});


// ── Server Templates ──────────────────────────────────────────────────────────
const TEMPLATES_FILE = path.join(USER_DATA, 'templates.json');

function loadTemplates() {
  try {
    if (fs.existsSync(TEMPLATES_FILE)) return JSON.parse(fs.readFileSync(TEMPLATES_FILE, 'utf8'));
  } catch(e) {}
  return [];
}
function saveTemplates(templates) {
  try { fs.writeFileSync(TEMPLATES_FILE, JSON.stringify(templates, null, 2)); } catch(e) {}
}

ipcMain.handle('get-templates', () => loadTemplates());

ipcMain.handle('save-template', (e, { serverId, name }) => {
  const server = appData.servers.find(s => s.id === serverId);
  if (!server) return { ok: false };
  const templates = loadTemplates();
  const template = {
    id:          `tpl_${Date.now()}`,
    name:        name || `${server.name} Template`,
    game:        server.game,
    icon:        server.icon,
    fallback:    server.fallback,
    port:        server.port,
    mcType:      server.mcType,
    mcVersion:   server.mcVersion,
    args:        server.args,
    notes:       server.notes,
    autoRestart: server.autoRestart,
    backupSettings: server.backupSettings,
    createdAt:   Date.now(),
  };
  templates.push(template);
  saveTemplates(templates);
  return { ok: true, template };
});

ipcMain.handle('delete-template', (e, id) => {
  const templates = loadTemplates().filter(t => t.id !== id);
  saveTemplates(templates);
  return { ok: true };
});

// ── Remote Access (local network) ─────────────────────────────────────────────
let remoteServer = null;
let remotePort   = 54321;

// Login sessions for the remote panel — gated by the Omnex admin password
// (discordCreatePassword). A valid login gets a random token cookie good for 7 days.
const remoteSessions = new Map(); // token -> expiry ms
const REMOTE_TTL = 7 * 24 * 3600 * 1000;
// Brute-force protection: lock an IP out after too many wrong passwords.
const remoteLoginFails = new Map(); // ip -> { fails, lockUntil }
const REMOTE_MAX_FAILS = 6;
const REMOTE_LOCK_MS = 5 * 60 * 1000;
function remoteClientIp(req) { return (req.socket && req.socket.remoteAddress) || 'unknown'; }
function remoteMakeToken() { return require('crypto').randomBytes(24).toString('hex'); }
// Generate (once) and cache a self-signed cert for optional HTTPS.
function ensureRemoteCert() {
  const p = path.join(USER_DATA, 'remote-tls.json');
  try { const c = JSON.parse(fs.readFileSync(p, 'utf8')); if (c && c.key && c.cert) return c; } catch (e) {}
  const selfsigned = require('selfsigned');
  const pems = selfsigned.generate([{ name: 'commonName', value: 'omnex-remote' }], { keySize: 2048, days: 3650, algorithm: 'sha256' });
  const out = { key: pems.private, cert: pems.cert };
  try { fs.writeFileSync(p, JSON.stringify(out)); } catch (e) {}
  return out;
}
function remoteParseCookies(req) {
  const out = {}; const h = req.headers.cookie; if (!h) return out;
  h.split(';').forEach(p => { const i = p.indexOf('='); if (i > 0) out[p.slice(0, i).trim()] = p.slice(i + 1).trim(); });
  return out;
}
function remoteCheckAuth(req) {
  const tok = remoteParseCookies(req).omnex_remote;
  if (!tok) return false;
  const exp = remoteSessions.get(tok);
  if (!exp) return false;
  if (Date.now() > exp) { remoteSessions.delete(tok); return false; }
  return true;
}
function remoteAccentTokens() {
  const accent = String(appSettings.accentColor || '#00e5ff').replace('#', '');
  const hex = /^[0-9a-f]{6}$/i.test(accent) ? accent : '00e5ff';
  return { m: hex, r: parseInt(hex.slice(0, 2), 16), g: parseInt(hex.slice(2, 4), 16), b: parseInt(hex.slice(4, 6), 16) };
}

ipcMain.handle('start-remote-access', async (e, port) => {
  if (remoteServer) return { ok: false, error: 'Already running' };
  remotePort = port || 54321;
  try {
    const http = require('http');
    const os   = require('os');
    const useHttps = !!appSettings.remoteHttps;

    const handler = (req, res) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      const url = (req.url || '').split('?')[0];
      const secure = !!(req.socket && req.socket.encrypted);

      // Public: the logo (needed on the login screen before auth).
      if (url === '/icon.png') {
        try {
          const buf = fs.readFileSync(path.join(__dirname, 'assets', 'icon.png'));
          res.setHeader('Content-Type', 'image/png'); res.end(buf);
        } catch (e) { res.statusCode = 404; res.end(''); }
        return;
      }

      // Login: check the password against the Omnex admin password (rate-limited).
      if (url === '/api/login' && req.method === 'POST') {
        let body = ''; req.on('data', d => body += d);
        req.on('end', () => {
          res.setHeader('Content-Type', 'application/json');
          const ip = remoteClientIp(req);
          // The owner at the Omnex machine (localhost) is never rate-limited, so a
          // mistyped password on the host can't lock them out.
          const isLocal = /^(::1$|::ffff:127\.|127\.)/.test(ip);
          if (!isLocal) {
            const rec = remoteLoginFails.get(ip);
            if (rec && rec.lockUntil > Date.now()) {
              res.statusCode = 429;
              return res.end(JSON.stringify({ ok: false, error: `Too many attempts. Try again in ${Math.ceil((rec.lockUntil - Date.now()) / 60000)} min.` }));
            }
          }
          let pw = ''; try { pw = String(JSON.parse(body).password || ''); } catch (e) {}
          const gate = String(appSettings.discordCreatePassword || '');
          if (!gate) { res.statusCode = 403; return res.end(JSON.stringify({ ok: false, error: 'Remote access is locked. Set an admin password in Omnex → Settings → Discord → Bot control first.' })); }
          if (pw !== gate) {
            let msg = 'Incorrect password.';
            if (!isLocal) {
              const r = remoteLoginFails.get(ip) || { fails: 0, lockUntil: 0 };
              r.fails++;
              if (r.fails >= REMOTE_MAX_FAILS) { r.lockUntil = Date.now() + REMOTE_LOCK_MS; r.fails = 0; msg = 'Too many attempts — locked for 5 minutes.'; }
              remoteLoginFails.set(ip, r);
            }
            res.statusCode = 401;
            return res.end(JSON.stringify({ ok: false, error: msg }));
          }
          remoteLoginFails.delete(ip); // success clears the counter
          const token = remoteMakeToken();
          remoteSessions.set(token, Date.now() + REMOTE_TTL);
          res.setHeader('Set-Cookie', `omnex_remote=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.floor(REMOTE_TTL / 1000)}${secure ? '; Secure' : ''}`);
          res.end(JSON.stringify({ ok: true }));
        });
        return;
      }
      if (url === '/api/logout' && req.method === 'POST') {
        const tok = remoteParseCookies(req).omnex_remote; if (tok) remoteSessions.delete(tok);
        res.setHeader('Set-Cookie', `omnex_remote=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secure ? '; Secure' : ''}`);
        res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ ok: true }));
        return;
      }

      const authed = remoteCheckAuth(req);

      // All /api/* endpoints require a valid session.
      if (url.startsWith('/api/')) {
        res.setHeader('Content-Type', 'application/json');
        if (!authed) { res.statusCode = 401; return res.end(JSON.stringify({ ok: false, error: 'unauthorized' })); }
        if (url === '/api/servers') {
          const data = appData.servers.map(s => {
            const online = !!serverProcesses[s.id];
            return {
              id: s.id, name: s.name, game: s.game,
              status: online ? 'online' : 'offline',
              port: s.port,
              players: online ? (s.players || []).map(mcPlayerName).filter(Boolean) : [],
              startedAt: online ? (s.startedAt || null) : null,
              mcVersion: s.mcVersion, mcType: s.mcType, terrariaType: s.terrariaType,
              icon: s.customIcon || '', fallback: s.fallback || '', color: s.color || '',
            };
          });
          res.end(JSON.stringify({ servers: data, accent: appSettings.accentColor || '#00e5ff', version: app.getVersion() }));
        } else if (url === '/api/status') {
          res.end(JSON.stringify({ ok: true, version: app.getVersion(), servers: appData.servers.length }));
        } else if (url === '/api/action' && req.method === 'POST') {
          let body = '';
          req.on('data', d => body += d);
          req.on('end', () => {
            try {
              const { action, serverId } = JSON.parse(body);
              if (action === 'start')   startServerById(serverId).then(() => res.end(JSON.stringify({ ok: true })));
              else if (action === 'stop') killServer(serverId).then(() => res.end(JSON.stringify({ ok: true })));
              else if (action === 'restart') {
                killServer(serverId).then(() => setTimeout(() => startServerById(serverId), 2000));
                res.end(JSON.stringify({ ok: true }));
              } else res.end(JSON.stringify({ ok: false, error: 'Unknown action' }));
            } catch (e) { res.end(JSON.stringify({ ok: false, error: e.message })); }
          });
        } else { res.statusCode = 404; res.end(JSON.stringify({ ok: false, error: 'not found' })); }
        return;
      }

      // Any page: the dashboard when authed, otherwise the login screen.
      res.setHeader('Content-Type', 'text/html');
      res.end(authed ? generateRemoteDashboard() : generateRemoteLogin(!String(appSettings.discordCreatePassword || '')));
    };

    if (useHttps) {
      const https = require('https');
      const { key, cert } = ensureRemoteCert();
      remoteServer = https.createServer({ key, cert }, handler);
    } else {
      remoteServer = http.createServer(handler);
    }

    remoteServer.listen(remotePort);

    // Get local IP
    const interfaces = os.networkInterfaces();
    let localIp = 'localhost';
    for (const iface of Object.values(interfaces)) {
      for (const addr of iface) {
        if (addr.family === 'IPv4' && !addr.internal) { localIp = addr.address; break; }
      }
      if (localIp !== 'localhost') break;
    }

    const scheme = useHttps ? 'https' : 'http';
    return { ok: true, port: remotePort, ip: localIp, https: useHttps, url: `${scheme}://${localIp}:${remotePort}` };
  } catch(err) {
    remoteServer = null;
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('stop-remote-access', () => {
  if (remoteServer) { remoteServer.close(); remoteServer = null; }
  remoteSessions.clear();   // invalidate all logins when the panel is turned off
  remoteLoginFails.clear(); // reset brute-force lockouts
  return { ok: true };
});

ipcMain.handle('get-remote-status', () => {
  const now = Date.now();
  let locked = 0; for (const r of remoteLoginFails.values()) if (r.lockUntil > now) locked++;
  return { running: !!remoteServer, port: remotePort, https: !!appSettings.remoteHttps, lockedOut: locked, sessions: remoteSessions.size };
});

// Manual escape hatch: clear all brute-force lockouts (and, if requested, sign
// everyone out) — so a locked-out user can be let back in immediately.
ipcMain.handle('clear-remote-lockouts', (e, alsoSignOut) => {
  const n = remoteLoginFails.size;
  remoteLoginFails.clear();
  if (alsoSignOut) remoteSessions.clear();
  return { ok: true, cleared: n };
});

// The login screen — shown until the visitor enters the Omnex admin password.
function generateRemoteLogin(noPassword) {
  const { m, r, g, b } = remoteAccentTokens();
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>Omnex Remote · Sign in</title>
<link rel="icon" href="/icon.png">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Exo+2:wght@400;600;700;800&family=Share+Tech+Mono&display=swap" rel="stylesheet">
<style>
  :root{--bg:#0a0c10;--surface:#0f1218;--panel:#141820;--border:#1e2535;
    --accent:#${m};--accent-rgb:${r},${g},${b};--red:#ff3b5c;
    --text:#c8d4e8;--text-dim:#5a6a80;--text-bright:#e8f0ff}
  *{box-sizing:border-box;margin:0;padding:0}
  body{background:var(--bg);color:var(--text);font-family:'Exo 2',system-ui,sans-serif;-webkit-font-smoothing:antialiased;
    min-height:100vh;display:flex;align-items:center;justify-content:center;padding:20px;
    background-image:radial-gradient(700px 460px at 50% -10%, rgba(var(--accent-rgb),.08), transparent 60%)}
  .box{width:100%;max-width:360px;background:var(--panel);border:1px solid var(--border);border-radius:16px;
    padding:30px 26px;box-shadow:0 18px 60px rgba(0,0,0,.5);text-align:center}
  .logo{width:56px;height:56px;border-radius:13px;box-shadow:0 0 20px rgba(var(--accent-rgb),.4);margin-bottom:14px}
  h1{color:var(--accent);font-size:24px;font-weight:800;letter-spacing:3px;text-shadow:0 0 16px rgba(var(--accent-rgb),.4)}
  .sub{color:var(--text-dim);font-family:'Share Tech Mono',monospace;font-size:10.5px;letter-spacing:1.5px;margin-top:5px;margin-bottom:24px}
  input{width:100%;background:var(--surface);border:1px solid var(--border);border-radius:9px;color:var(--text-bright);
    font-family:'Exo 2',sans-serif;font-size:15px;padding:12px 14px;outline:none;transition:border-color .15s}
  input:focus{border-color:rgba(var(--accent-rgb),.6);box-shadow:0 0 0 3px rgba(var(--accent-rgb),.12)}
  button{width:100%;margin-top:12px;background:rgba(var(--accent-rgb),.14);border:1px solid var(--accent);color:var(--accent);
    font-family:'Exo 2',sans-serif;font-weight:700;font-size:14px;letter-spacing:1px;padding:12px;border-radius:9px;cursor:pointer;transition:filter .15s}
  button:hover{filter:brightness(1.2)} button:disabled{opacity:.5;cursor:default}
  .err{color:var(--red);font-size:12px;margin-top:12px;min-height:16px;font-family:'Share Tech Mono',monospace}
  .note{color:var(--text-dim);font-size:12px;line-height:1.6;margin-top:6px}
  .lock{font-size:15px}
</style>
</head>
<body>
<form class="box" onsubmit="return login(event)">
  <img class="logo" src="/icon.png" alt="" onerror="this.style.display='none'">
  <h1>OMNEX</h1>
  <div class="sub">REMOTE ACCESS · SIGN IN</div>
  ${noPassword
    ? `<div class="note"><div class="lock">🔒</div>Remote access is locked.<br>Set an <b>admin password</b> in Omnex →<br>Settings → Discord → Bot control, then reload.</div>`
    : `<input id="pw" type="password" placeholder="Admin password" autocomplete="current-password" autofocus>
       <button id="go" type="submit">Sign in</button>
       <div class="err" id="err"></div>`}
</form>
<script>
  async function login(e){
    e.preventDefault();
    const pw=document.getElementById('pw'), go=document.getElementById('go'), err=document.getElementById('err');
    if(!pw) return false;
    go.disabled=true; go.textContent='…'; err.textContent='';
    try{
      const r=await fetch('/api/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({password:pw.value})});
      const d=await r.json();
      if(d.ok){ location.reload(); return false; }
      err.textContent=d.error||'Incorrect password.';
    }catch(_){ err.textContent='Could not reach Omnex.'; }
    go.disabled=false; go.textContent='Sign in'; pw.value=''; pw.focus();
    return false;
  }
</script>
</body>
</html>`;
}

function generateRemoteDashboard() {
  const accent = appSettings.accentColor || '#00e5ff';
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(accent.replace('#', '')) ? accent.replace('#', '') : '00e5ff';
  const r = parseInt(m.slice(0, 2), 16), g = parseInt(m.slice(2, 4), 16), b = parseInt(m.slice(4, 6), 16);
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>Omnex Remote</title>
<link rel="icon" href="/icon.png">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Exo+2:wght@400;600;700;800&family=Share+Tech+Mono&display=swap" rel="stylesheet">
<style>
  :root{
    --bg:#0a0c10;--surface:#0f1218;--panel:#141820;--border:#1e2535;
    --accent:#${m};--accent-rgb:${r},${g},${b};
    --green:#39ff6e;--red:#ff3b5c;--yellow:#ffd700;
    --text:#c8d4e8;--text-dim:#5a6a80;--text-bright:#e8f0ff;
  }
  *{box-sizing:border-box;margin:0;padding:0}
  html{-webkit-text-size-adjust:100%}
  body{background:var(--bg);color:var(--text);font-family:'Exo 2',system-ui,sans-serif;
    -webkit-font-smoothing:antialiased;min-height:100vh;
    background-image:radial-gradient(900px 500px at 80% -10%, rgba(var(--accent-rgb),.06), transparent 60%);}
  .wrap{max-width:1100px;margin:0 auto;padding:0 18px 48px}
  /* Sticky header */
  .hdr{position:sticky;top:0;z-index:5;display:flex;align-items:center;gap:13px;
    padding:16px 0 14px;margin-bottom:16px;
    background:linear-gradient(var(--bg) 78%, transparent);backdrop-filter:blur(6px);
    border-bottom:1px solid var(--border)}
  .logo{width:40px;height:40px;border-radius:10px;box-shadow:0 0 16px rgba(var(--accent-rgb),.35);flex-shrink:0}
  h1{color:var(--accent);font-size:23px;font-weight:800;letter-spacing:3px;line-height:1;text-shadow:0 0 16px rgba(var(--accent-rgb),.4)}
  .sub{color:var(--text-dim);font-size:10.5px;font-family:'Share Tech Mono',monospace;letter-spacing:1.5px;margin-top:4px}
  .live{margin-left:auto;display:flex;align-items:center;gap:8px}
  .livebadge{font-family:'Share Tech Mono',monospace;font-size:10px;color:var(--green);letter-spacing:1px;
    display:flex;align-items:center;padding:5px 9px;border:1px solid rgba(57,255,110,.25);border-radius:6px;background:rgba(57,255,110,.06)}
  .livebadge .d{width:7px;height:7px;border-radius:50%;background:var(--green);margin-right:6px;box-shadow:0 0 8px var(--green);animation:pulse 2s infinite}
  @keyframes pulse{50%{opacity:.3}}
  .rbtn{background:var(--surface);border:1px solid var(--border);color:var(--text-dim);border-radius:6px;
    width:32px;height:32px;font-size:15px;cursor:pointer;transition:all .15s;flex-shrink:0}
  .rbtn:hover{color:var(--accent);border-color:rgba(var(--accent-rgb),.5)}
  .rbtn.spin{animation:spin .6s linear}
  @keyframes spin{to{transform:rotate(360deg)}}
  /* Summary stat bar */
  .stats{display:flex;gap:10px;flex-wrap:wrap;margin-bottom:18px}
  .chip{flex:1;min-width:110px;background:var(--panel);border:1px solid var(--border);border-radius:10px;padding:11px 14px}
  .chip .n{font-size:22px;font-weight:800;color:var(--text-bright);line-height:1}
  .chip .l{font-family:'Share Tech Mono',monospace;font-size:9.5px;letter-spacing:1px;color:var(--text-dim);margin-top:5px;text-transform:uppercase}
  .chip.on .n{color:var(--green)} .chip.pl .n{color:var(--accent)}
  /* Section grouping (Online / Offline) */
  .section{display:flex;align-items:center;gap:10px;margin:22px 2px 11px}
  .section:first-child{margin-top:4px}
  .section .sdot{width:8px;height:8px;border-radius:50%;flex-shrink:0}
  .section .sdot.on{background:var(--green);box-shadow:0 0 8px rgba(57,255,110,.5)}
  .section .sdot.off{background:var(--text-dim)}
  .section .lbl{font-family:'Share Tech Mono',monospace;font-size:11px;letter-spacing:2px;color:var(--text-dim);text-transform:uppercase}
  .section .rule{flex:1;height:1px;background:var(--border)}
  .section .cnt{font-family:'Share Tech Mono',monospace;font-size:11px;color:var(--text-dim)}
  /* Responsive server grid */
  .list{display:grid;grid-template-columns:repeat(auto-fill,minmax(340px,1fr));gap:13px}
  /* Card = header / body / action-footer zones separated by hairlines */
  .card{background:var(--panel);border:1px solid var(--border);border-left:3px solid var(--c,var(--accent));
    border-radius:12px;box-shadow:0 2px 10px rgba(0,0,0,.35);display:flex;flex-direction:column;overflow:hidden}
  .card.off{opacity:.9}
  .chead{display:flex;align-items:center;gap:12px;padding:14px 15px}
  .ico{width:42px;height:42px;border-radius:10px;background:var(--surface);border:1px solid var(--border);
    display:flex;align-items:center;justify-content:center;font-size:22px;flex-shrink:0}
  .info{flex:1;min-width:0}
  .sname{font-weight:700;font-size:15.5px;color:var(--text-bright);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .smeta{font-family:'Share Tech Mono',monospace;font-size:11px;color:var(--text-dim);margin-top:3px;
    white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .stat{font-family:'Share Tech Mono',monospace;font-size:9.5px;letter-spacing:1px;padding:4px 9px;border-radius:5px;flex-shrink:0}
  .stat.online{color:var(--green);background:rgba(57,255,110,.12)}
  .stat.offline{color:var(--text-dim);background:rgba(90,106,128,.12)}
  .stat.crashed{color:var(--red);background:rgba(255,59,92,.12)}
  .cbody{padding:13px 15px;border-top:1px solid var(--border)}
  .badges{display:flex;gap:6px;flex-wrap:wrap}
  .badge{font-family:'Share Tech Mono',monospace;font-size:10px;color:var(--text);background:var(--surface);
    border:1px solid var(--border);border-radius:5px;padding:3px 8px}
  .badge.up{color:var(--green);border-color:rgba(57,255,110,.3)}
  .players{margin-top:12px}
  .plabel{font-family:'Share Tech Mono',monospace;font-size:9.5px;letter-spacing:1px;color:var(--text-dim);text-transform:uppercase;margin-bottom:6px}
  .ptag{display:inline-block;background:rgba(var(--accent-rgb),.1);border:1px solid rgba(var(--accent-rgb),.25);
    color:var(--text-bright);border-radius:12px;padding:2px 9px;font-size:11px;margin:0 5px 5px 0}
  .cfoot{display:flex;gap:8px;padding:12px 14px;border-top:1px solid var(--border);background:rgba(0,0,0,.18);margin-top:auto}
  button.b{padding:9px 16px;border-radius:7px;font-size:12px;font-weight:700;cursor:pointer;letter-spacing:1px;
    font-family:'Exo 2',sans-serif;transition:filter .15s;background:transparent;flex:1;min-width:80px}
  button.b:active{filter:brightness(1.3)}
  button.b:disabled{opacity:.5;cursor:default}
  .bstart{color:var(--green);border:1px solid var(--green);background:rgba(57,255,110,.12)}
  .bstop{color:var(--red);border:1px solid var(--red);background:rgba(255,59,92,.12)}
  .brestart{color:var(--yellow);border:1px solid var(--yellow);background:rgba(255,215,0,.12)}
  .empty{color:var(--text-dim);font-size:13px;text-align:center;padding:50px 0}
  .ftr{color:var(--text-dim);font-family:'Share Tech Mono',monospace;font-size:10px;text-align:center;margin-top:26px;opacity:.55}
  @media(max-width:520px){ .wrap{padding:0 12px 40px} h1{font-size:20px} .chip .n{font-size:19px} }
</style>
</head>
<body>
<div class="wrap">
  <div class="hdr">
    <img class="logo" src="/icon.png" alt="" onerror="this.style.display='none'">
    <div><h1>OMNEX</h1><div class="sub">REMOTE ACCESS · LOCAL NETWORK</div></div>
    <div class="live">
      <span class="livebadge"><span class="d"></span>LIVE</span>
      <button class="rbtn" id="rbtn" onclick="refresh(true)" title="Refresh">↻</button>
      <button class="rbtn" onclick="logout()" title="Sign out">⎋</button>
    </div>
  </div>
  <div class="stats" id="stats"></div>
  <div id="content"><div class="empty">Loading…</div></div>
  <div class="ftr" id="ftr"></div>
</div>
<script>
  const esc = s => String(s==null?'':s).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
  let busy = null; // serverId mid-action (don't clobber its buttons on refresh)
  function fmtUptime(ms){
    if(!ms||ms<0) return '';
    const s=Math.floor(ms/1000), d=Math.floor(s/86400), h=Math.floor(s%86400/3600), m=Math.floor(s%3600/60);
    if(d) return d+'d '+h+'h'; if(h) return h+'h '+m+'m'; if(m) return m+'m'; return s+'s';
  }
  function card(s){
    const online = s.status==='online';
    const icon = s.icon || s.fallback || '🎮';
    const names = Array.isArray(s.players) ? s.players : [];
    const pl = names.length;
    const c = s.color ? 'style="--c:'+esc(s.color)+'"' : '';
    const b = busy===s.id;
    // badges: game, version/type, uptime
    const badges = ['<span class="badge">'+esc(s.game)+'</span>'];
    if(s.terrariaType==='tmodloader') badges.push('<span class="badge">tModLoader</span>');
    else if(s.mcType && s.mcType!=='vanilla') badges.push('<span class="badge">'+esc(s.mcType)+'</span>');
    if(s.mcVersion) badges.push('<span class="badge">v'+esc(s.mcVersion)+'</span>');
    if(online && s.startedAt){ const u=fmtUptime(Date.now()-s.startedAt); if(u) badges.push('<span class="badge up">▲ '+u+'</span>'); }
    const playersHtml = (online && pl)
      ? '<div class="players"><div class="plabel">'+pl+' online</div>'+names.map(n=>'<span class="ptag">'+esc(n)+'</span>').join('')+'</div>' : '';
    const btns = b ? '<button class="b" disabled>…</button>'
      : (online
          ? '<button class="b bstop" onclick="act(\\'stop\\',\\''+s.id+'\\')">⏹ Stop</button><button class="b brestart" onclick="act(\\'restart\\',\\''+s.id+'\\')">🔄 Restart</button>'
          : '<button class="b bstart" onclick="act(\\'start\\',\\''+s.id+'\\')">▶ Start</button>');
    return '<div class="card '+(online?'':'off')+'" '+c+'>'
      + '<div class="chead"><div class="ico">'+icon+'</div>'
      + '<div class="info"><div class="sname">'+esc(s.name)+'</div>'
      + '<div class="smeta">Port '+esc(s.port)+' · '+pl+' player'+(pl===1?'':'s')+'</div></div>'
      + '<div class="stat '+s.status+'">'+(online?'ONLINE':(s.status==='crashed'?'CRASHED':'OFFLINE'))+'</div></div>'
      + '<div class="cbody"><div class="badges">'+badges.join('')+'</div>'+playersHtml+'</div>'
      + '<div class="cfoot">'+btns+'</div></div>';
  }
  function section(lbl, cls, arr){
    if(!arr.length) return '';
    return '<div class="section"><span class="sdot '+cls+'"></span><span class="lbl">'+lbl+'</span>'
      + '<span class="rule"></span><span class="cnt">'+arr.length+'</span></div>'
      + '<div class="list">'+arr.map(card).join('')+'</div>';
  }
  function renderStats(list){
    const total=list.length, on=list.filter(s=>s.status==='online').length;
    const players=list.reduce((a,s)=>a+((s.players&&s.players.length)||0),0);
    document.getElementById('stats').innerHTML =
      '<div class="chip"><div class="n">'+total+'</div><div class="l">Servers</div></div>'
     +'<div class="chip on"><div class="n">'+on+'</div><div class="l">Online</div></div>'
     +'<div class="chip pl"><div class="n">'+players+'</div><div class="l">Players</div></div>';
  }
  async function refresh(manual){
    if(manual){ const b=document.getElementById('rbtn'); b.classList.remove('spin'); void b.offsetWidth; b.classList.add('spin'); }
    try{
      const r = await fetch('/api/servers',{cache:'no-store'}); const d = await r.json();
      const list = d.servers||[];
      if(d.accent){ document.documentElement.style.setProperty('--accent', d.accent); }
      renderStats(list);
      const on = list.filter(s=>s.status==='online').sort((a,b)=>a.name.localeCompare(b.name));
      const off = list.filter(s=>s.status!=='online').sort((a,b)=>a.name.localeCompare(b.name));
      document.getElementById('content').innerHTML = list.length
        ? (section('Online','on',on) + section('Offline','off',off))
        : '<div class="empty">No servers yet.</div>';
      document.getElementById('ftr').textContent = 'Omnex v'+(d.version||'')+' · updated '+new Date().toLocaleTimeString();
    }catch(e){ document.getElementById('content').innerHTML = '<div class="empty">Can\\'t reach Omnex. Is it still running?</div>'; }
  }
  async function act(action,id){
    busy=id; refresh();
    try{ await fetch('/api/action',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action,serverId:id})}); }catch(e){}
    setTimeout(()=>{ busy=null; refresh(); }, 2500);
  }
  async function logout(){ try{ await fetch('/api/logout',{method:'POST'}); }catch(_){} location.reload(); }
  refresh(); setInterval(()=>{ if(!busy) refresh(); }, 4000);
</script>
</body>
</html>`;
}


// ── Network Info ──────────────────────────────────────────────────────────────
ipcMain.handle('get-network-info', async (e, port) => {
  const os = require('os');

  // Get local IP
  let localIp = 'Unknown';
  try {
    const ifaces = os.networkInterfaces();
    for (const iface of Object.values(ifaces)) {
      for (const addr of iface) {
        if (addr.family === 'IPv4' && !addr.internal) {
          localIp = addr.address;
          break;
        }
      }
      if (localIp !== 'Unknown') break;
    }
  } catch(e) {}

  // Get public IP via external service
  let publicIp = 'Checking...';
  try {
    const data = await fetchJSON('https://api.ipify.org?format=json');
    publicIp = data.ip || 'Unavailable';
  } catch(e) {
    publicIp = 'Unavailable (no internet)';
  }

  return { localIp, publicIp, port };
});

// ── Set arbitrary field on server object (for server-level settings) ─────────
ipcMain.handle('set-server-field', (e, { id, key, value }) => {
  const server = appData.servers.find(s => s.id === id);
  if (!server) return { ok: false, error: 'Server not found' };
  server[key] = value;
  saveData();
  return { ok: true };
});

ipcMain.handle('rename-server', (e, { id, newName }) => {
  const server = appData.servers.find(s => s.id === id);
  if (!server) return { ok: false, error: 'Server not found' };
  if (!newName || typeof newName !== 'string' || !newName.trim()) return { ok: false, error: 'Invalid name' };
  const clean = newName.trim().slice(0, 60);
  server.name = clean;
  saveData();
  emit('server-status', { serverId: id, status: server.status || 'offline' });
  // Also update per-game config so the in-game ServerName reflects the new name
  try { syncServerConfig(id, server, /* isInstall */ false); } catch(e) {}
  return { ok: true, name: clean };
});

// ── App info IPC (LICENSE, THIRD_PARTY_NOTICES, updates, external URLs) ─────
ipcMain.handle('read-app-file', async (e, filename) => {
  // Only allow reading specific safe files from the app root (no path traversal)
  const allowed = new Set(['LICENSE', 'THIRD_PARTY_NOTICES.md', 'README.md']);
  if (!allowed.has(filename)) return '';
  try {
    const filePath = path.join(__dirname, filename);
    if (!fs.existsSync(filePath)) return '';
    return fs.readFileSync(filePath, 'utf8');
  } catch(err) { return ''; }
});

ipcMain.handle('open-external', async (e, url) => {
  try {
    if (typeof url !== 'string' || !/^https?:\/\//.test(url)) return { ok: false };
    await require('electron').shell.openExternal(url);
    return { ok: true };
  } catch(err) { return { ok: false, error: err.message }; }
});

ipcMain.handle('check-for-updates', async () => {
  const current = app.getVersion();
  const UPDATE_URL = 'https://api.github.com/repos/KOBRA1325/omnex/releases/latest';
  try {
    // Fetch latest release info from GitHub
    const https = require('https');
    const data = await new Promise((resolve, reject) => {
      const req = https.get(UPDATE_URL, { headers: { 'User-Agent': 'Omnex' }, timeout: 5000 }, res => {
        let body = '';
        res.on('data', chunk => body += chunk);
        res.on('end', () => resolve(body));
      });
      req.on('error', reject);
      req.on('timeout', () => { req.destroy(); reject(new Error('Timeout')); });
    });
    const parsed = JSON.parse(data);
    const latest = (parsed.tag_name || '').replace(/^v/, '');
    if (!latest) return { ok: false, error: 'No release info available', current };
    // Simple semantic comparison
    const cmp = (a, b) => {
      const ap = a.split('.').map(n => parseInt(n, 10) || 0);
      const bp = b.split('.').map(n => parseInt(n, 10) || 0);
      for (let i = 0; i < Math.max(ap.length, bp.length); i++) {
        if ((ap[i]||0) > (bp[i]||0)) return 1;
        if ((ap[i]||0) < (bp[i]||0)) return -1;
      }
      return 0;
    };
    const updateAvailable = cmp(latest, current) > 0;
    return { ok: true, current, latest, updateAvailable, url: parsed.html_url };
  } catch(err) {
    return { ok: false, error: `Update check unavailable: ${err.message}`, current };
  }
});

// ── Windows Firewall helper (adds inbound TCP+UDP rules for a set of ports) ──
ipcMain.handle('add-firewall-rule', async (e, { id, ports }) => {
  if (process.platform !== 'win32') return { ok: false, error: 'Firewall helper is Windows-only' };
  const server = appData.servers.find(s => s.id === id);
  if (!server) return { ok: false, error: 'Server not found' };
  if (!Array.isArray(ports) || ports.length === 0) return { ok: false, error: 'No ports specified' };

  const { exec } = require('child_process');
  const ruleName = `Omnex - ${server.name}`.replace(/"/g, '');

  // Build port list (unique)
  const uniquePorts = [...new Set(ports.map(p => parseInt(p, 10)).filter(p => p > 0 && p < 65536))];
  if (uniquePorts.length === 0) return { ok: false, error: 'No valid ports' };

  // Run netsh for each protocol. Escape rule name in quotes.
  const runNetsh = (protocol) => new Promise(resolve => {
    const portArg = uniquePorts.join(',');
    // First delete any existing rule with the same name so re-runs are idempotent
    const delCmd  = `netsh advfirewall firewall delete rule name="${ruleName} (${protocol})" >nul 2>&1`;
    const addCmd  = `netsh advfirewall firewall add rule name="${ruleName} (${protocol})" dir=in action=allow protocol=${protocol} localport=${portArg}`;
    exec(`${delCmd} & ${addCmd}`, { windowsHide: true }, (err, stdout, stderr) => {
      resolve({ protocol, err: err ? (stderr || err.message) : null });
    });
  });

  log(id, 'info', `🛡️ Adding Windows Firewall rules for ports: ${uniquePorts.join(', ')}...`);
  const [tcp, udp] = await Promise.all([runNetsh('TCP'), runNetsh('UDP')]);

  if (tcp.err && udp.err) {
    log(id, 'error', `Firewall rule failed: ${tcp.err}`);
    return { ok: false, error: 'Netsh failed. Omnex may need admin privileges. Right-click Omnex.exe → Run as administrator.' };
  }
  if (tcp.err) log(id, 'warn', `TCP rule warning: ${tcp.err}`);
  if (udp.err) log(id, 'warn', `UDP rule warning: ${udp.err}`);
  log(id, 'success', `✔ Firewall rules added for "${ruleName}" (TCP + UDP, ports ${uniquePorts.join(', ')})`);
  return { ok: true };
});


// ── System stats (shared by get-stats and get-server-bundle) ──────────────────
async function getStats() {
  try {
    const si = require('systeminformation');
    const [cpu, mem] = await Promise.all([si.currentLoad(), si.mem()]);
    return { systemCpu: Math.round(cpu.currentLoad), systemRam: Math.round((mem.used / mem.total) * 100), procCpu: 0, procMem: 0 };
  } catch { return { systemCpu: 0, systemRam: 0, procCpu: 0, procMem: 0 }; }
}

// ── Batched server data IPC ───────────────────────────────────────────────────
ipcMain.handle('get-server-bundle', async (e, id) => {
  const server = appData.servers.find(s => s.id === id);
  if (!server) return { ok: false };

  const [stats, backups, backupSettings, autoRestart] = await Promise.all([
    getStats(),
    Promise.resolve(getBackupList(id)),
    Promise.resolve(server.backupSettings || { enabled: false, interval: 'daily', keepCount: 10 }),
    Promise.resolve(server.autoRestart   || { enabled: false, maxRetries: 3, cooldown: 10 }),
  ]);

  return {
    ok: true,
    schedules:      appData.schedules.filter(s => !s.serverId || s.serverId === id),
    backups,
    backupSettings,
    autoRestart,
    stats,
    notes:          server.notes || '',
    players:        server.players || [],
    mapPositions:   server.mapPositions || {},
  };
});


// ── Server Import ─────────────────────────────────────────────────────────────
ipcMain.handle('import-server', async (e, config) => {
  const { name, game, port, importDir } = config;
  if (!fs.existsSync(importDir)) return { ok: false, error: 'Directory not found' };

  const id  = `srv_${Date.now()}`;
  const def = GAME_DEFS[game];

  // Copy the existing server INTO Omnex's own SERVERS_DIR and run from that copy.
  // The user's original folder is never referenced again, so nothing Omnex does
  // afterward (including Remove) can ever touch or delete their original files.
  const { dir: installDir } = uniqueInstallDir(sanitizeFolderName(name || `${game} Server`));

  const server = {
    id,
    name:            name || `${game} Server`,
    game,
    icon:            config.icon,
    fallback:        config.fallback,
    port:            port || '25565',
    installDir,
    execPath:        '',
    status:          'installing',
    imported:        true,
    copiedIntoOmnex: true,
    sourcePath:      importDir,
    mcType:          config.mcType,
    mcVersion:       config.mcVersion,
  };
  // Palworld: default to showing in community server list
  if (game === 'Palworld') server.showInPublicList = true;

  appData.servers.push(server);
  saveData();
  emit('server-added', server);

  try {
    log(id, 'info', `Importing ${server.name} — copying files into Omnex...`);
    log(id, 'dim', `Source: ${importDir}`);
    log(id, 'dim', 'Your original folder is left completely untouched; Omnex runs from its own copy.');
    fs.mkdirSync(installDir, { recursive: true });
    // Full recursive copy of the existing server (world, configs, binaries).
    await fs.promises.cp(importDir, installDir, { recursive: true });

    // Locate the executable inside the copy.
    let execPath = '';
    if (def?.startExe) execPath = findExe(installDir, def.startExe) || (def.altExe ? findExe(installDir, def.altExe) : '') || '';
    if (game === 'Minecraft') execPath = findMinecraftJar(installDir) || execPath;
    // FiveM: an imported server can arrange FXServer.exe and its server.cfg /
    // resources/ however the user likes, so detect the real layout and store it.
    // Also hydrate Omnex's config fields from the existing server.cfg so we
    // reflect (and never clobber) the user's license key, player cap, and port.
    if (game === 'FiveM') {
      const layout = detectFivemLayout(installDir);
      if (layout.exe) execPath = layout.exe;
      server.fivemDataDir = layout.dataDir;
      try {
        const cfgFile = path.join(layout.dataDir, 'server.cfg');
        if (fs.existsSync(cfgFile)) {
          const cfg = fs.readFileSync(cfgFile, 'utf8');
          const key = cfg.match(/^sv_licenseKey\s+"?([^"\r\n]+)"?/m);        if (key && key[1].trim()) server.licenseKey = key[1].trim();
          const mc  = cfg.match(/^sv_maxclients\s+(\d+)/m);                   if (mc)  server.maxPlayers = parseInt(mc[1], 10);
          const ep  = cfg.match(/^endpoint_add_(?:tcp|udp)\s+"?[^:"]*:(\d+)/m); if (ep) server.port = ep[1];
        }
      } catch (e) {}
      log(id, 'dim', `FiveM layout detected — exe: ${execPath ? path.relative(installDir, execPath) : 'not found'}, data: ${path.relative(installDir, layout.dataDir) || '.'}`);
      if (!execPath) log(id, 'warn', 'FXServer.exe not found in this folder — make sure you imported the folder containing the server artifacts.');
    }
    server.execPath = execPath;
    server.status   = 'offline';
    saveData();
    log(id, 'success', `✔ Imported ${server.name} (copied into Omnex). Your original folder was not modified.`);
    emit('install-complete', { serverId: id });
    return { ok: true, server };
  } catch (err) {
    server.status = 'error';
    saveData();
    log(id, 'error', `Import failed while copying: ${err.message}`);
    emit('install-error', { serverId: id, error: err.message });
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('browse-folder', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title:      'Select Server Folder',
    properties: ['openDirectory'],
  });
  return result.canceled ? null : result.filePaths[0];
});

// Default listen ports per game — used when we can't read the real one from a config file.
const GAME_DEFAULT_PORTS = {
  'Minecraft':'25565', 'CS2':'27015', 'Valheim':'2456', 'Rust':'28015', 'Satisfactory':'15777',
  'Project Zomboid':'16261', 'Ark: Survival Evolved':'7777', 'V Rising':'9876', 'Terraria':'7777',
  '7 Days to Die':'26900', 'Palworld':'8211', 'Enshrouded':'15636', 'Farming Simulator 25':'10823',
  'Ark: Survival Ascended':'7777', 'FiveM':'30120', 'Arma 3':'2302', 'Arma Reforger':'2001',
};

// Best-effort: read the actual configured port out of a known server config file.
// Returns a string port, or null if we couldn't find one.
function detectServerPort(dir, game) {
  const readIf = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch(e) { return null; } };
  try {
    if (game === 'Minecraft') {
      const m = (readIf(path.join(dir, 'server.properties')) || '').match(/^\s*server-port\s*=\s*(\d+)/m);
      if (m) return m[1];
    } else if (game === '7 Days to Die') {
      const m = (readIf(path.join(dir, 'serverconfig.xml')) || '').match(/name="ServerPort"\s+value="(\d+)"/i);
      if (m) return m[1];
    } else if (game === 'Terraria') {
      const m = (readIf(path.join(dir, 'serverconfig.txt')) || '').match(/^\s*port\s*=\s*(\d+)/m);
      if (m) return m[1];
    } else if (game === 'Arma Reforger') {
      const m = (readIf(path.join(dir, 'configs', 'server.json')) || '').match(/"bindPort"\s*:\s*(\d+)/);
      if (m) return m[1];
    } else if (game === 'Enshrouded') {
      const m = (readIf(path.join(dir, 'enshrouded_server.json')) || '').match(/"gamePort"\s*:\s*(\d+)/);
      if (m) return m[1];
    } else if (game === 'V Rising') {
      for (const c of [path.join(dir, 'save-data', 'Settings', 'ServerHostSettings.json'), path.join(dir, 'Settings', 'ServerHostSettings.json')]) {
        const m = (readIf(c) || '').match(/"Port"\s*:\s*(\d+)/);
        if (m) return m[1];
      }
    } else if (game === 'FiveM') {
      const cfg = findFileRecursive(dir, 'server.cfg', 5);
      const m = (cfg ? (readIf(cfg) || '') : '').match(/^endpoint_add_(?:tcp|udp)\s+"?[^:"]*:(\d+)/m);
      if (m) return m[1];
    }
  } catch(e) {}
  return null;
}

// Scan an existing server folder and figure out which game it is (+ its port),
// so the Import flow doesn't have to ask the user to pick a game.
ipcMain.handle('detect-server', async (e, dir) => {
  if (!dir || !fs.existsSync(dir)) return { ok: false, error: 'Folder not found' };
  let game = null;
  // server.properties is a reliable Minecraft signal across vanilla/paper/fabric/forge.
  if (fs.existsSync(path.join(dir, 'server.properties'))) game = 'Minecraft';
  // Otherwise, match by the game's known server executable.
  if (!game) {
    for (const [name, def] of Object.entries(GAME_DEFS)) {
      if (name === 'Minecraft' || !def.startExe) continue;
      if (findExe(dir, def.startExe) || (def.altExe && findExe(dir, def.altExe))) { game = name; break; }
    }
  }
  if (!game) return { ok: true, game: null };
  const port = detectServerPort(dir, game) || GAME_DEFAULT_PORTS[game] || '';
  return { ok: true, game, port, name: path.basename(dir) };
});


// ── Arma 3 / Workshop mod support ────────────────────────────────────────────
const STEAM_CREDS_FILE = path.join(USER_DATA, 'steam_creds.json');
const ARMA_MODS_DIR    = (installDir) => path.join(installDir, 'mods');

// Antistasi Ultimate modpack. Every id below was resolved from the Steam Workshop
// and checked against ISteamRemoteStorage/GetPublishedFileDetails — the previous
// hand-written list had four ids pointing at entirely different mods (and one that
// did not exist), so these are verified by title, not by memory.
//
// `side` decides how a mod is used:
//   'server' — loaded by the server via -mod=. Content the mission itself needs:
//              without it the server cannot spawn the units/vehicles it references.
//   'client' — NOT loaded by the server. Purely visual/audio/UI mods that only run
//              on the player's machine. The server still installs their .bikey into
//              keys/ so that verifySignatures lets those clients connect.
const ANTISTASI_ULTIMATE_MODS = [
  // Required by the Antistasi Ultimate workshop page itself.
  { id: '3020755032', name: 'Antistasi Ultimate - Mod',            side: 'server', required: true  },
  { id: '450814997',  name: 'CBA_A3',                              side: 'server', required: true  },
  // Content mods — the mission spawns from these, so the server needs them loaded.
  { id: '463939057',  name: 'ace',                                 side: 'server', required: false },
  { id: '843425103',  name: 'RHSAFRF',                             side: 'server', required: false },
  { id: '843577117',  name: 'RHSUSAF',                             side: 'server', required: false },
  { id: '843632231',  name: 'RHSSAF',                              side: 'server', required: false },
  // AI behaviour: the server simulates the AI, so this has to load there.
  { id: '2011658088', name: 'AI avoids prone',                    side: 'server', required: false },
  // Client-side only — keys are installed, the server does not load them.
  { id: '903134884',  name: 'Align',                               side: 'client', required: false },
  { id: '2791403093', name: 'Better Inventory',                    side: 'client', required: false },
  { id: '2257686620', name: 'Blastcore Murr Edition',              side: 'client', required: false },
  { id: '837729515',  name: 'CH View Distance',                    side: 'client', required: false },
  { id: '1334412770', name: 'Dual Arms - Two Primary Weapons',     side: 'client', required: false },
  { id: '825179978',  name: 'Enhanced Soundscape',                 side: 'client', required: false },
  { id: '825172265',  name: 'Immerse',                             side: 'client', required: false },
  { id: '2582780947', name: 'Integrated AI Voice Control System',  side: 'client', required: false },
  { id: '825174634',  name: 'Suppress',                            side: 'client', required: false },
];

// Which side a mod loads on. Trust our own table over whatever the renderer sends,
// and treat an unknown mod (e.g. one imported from a launcher preset) as server-side,
// since a missing content mod breaks the mission while a surplus one only costs RAM.
const ARMA_MOD_SIDES = new Map(ANTISTASI_ULTIMATE_MODS.map(m => [m.id, m.side]));
function armaModSide(mod) {
  return mod.side || ARMA_MOD_SIDES.get(String(mod.id)) || 'server';
}

// Arma refuses clients whose mods aren't signed by a key the server holds (see
// verifySignatures in server.cfg), so every mod's .bikey has to land in keys/ —
// including client-only mods the server never loads. Without this, a fully modded
// server rejects the very players it was built for.
function installArmaModKeys(modDir, keysDir) {
  let copied = 0;
  const walk = (dir, depth) => {
    if (depth > 3) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, depth + 1);
      else if (entry.name.toLowerCase().endsWith('.bikey')) {
        try { fs.copyFileSync(full, path.join(keysDir, entry.name)); copied++; } catch (e) {}
      }
    }
  };
  try { fs.mkdirSync(keysDir, { recursive: true }); } catch (e) {}
  walk(modDir, 0);
  return copied;
}

// Save/load Steam credentials (stored locally, never transmitted)
function loadSteamCreds() {
  try {
    if (fs.existsSync(STEAM_CREDS_FILE)) return JSON.parse(fs.readFileSync(STEAM_CREDS_FILE, 'utf8'));
  } catch(e) {}
  return { username: '', saved: false };
}

function saveSteamCreds(username, password, steamGuardCode) {
  try {
    const data = { username, saved: !!username };
    if (password !== undefined) data.password = password;
    if (steamGuardCode !== undefined) data.steamGuardCode = steamGuardCode;
    fs.writeFileSync(STEAM_CREDS_FILE, JSON.stringify(data));
  } catch(e) {}
}

ipcMain.handle('get-steam-creds',     () => loadSteamCreds());
ipcMain.handle('save-steam-creds-all', (e, { username, password, steamGuardCode }) => {
  saveSteamCreds(username || '', password || '', steamGuardCode || '');
  return { ok: true };
});
ipcMain.handle('save-steam-username', (e, username) => { 
  const existing = loadSteamCreds();
  saveSteamCreds(username, existing.password || '', existing.steamGuardCode || '');
  return { ok: true };
});
ipcMain.handle('save-steam-password', (e, password) => {
  const existing = loadSteamCreds();
  saveSteamCreds(existing.username || '', password, existing.steamGuardCode || '');
  return { ok: true };
});
ipcMain.handle('save-steam-guard-code', (e, code) => {
  const existing = loadSteamCreds();
  saveSteamCreds(existing.username || '', existing.password || '', code);
  return { ok: true };
});
ipcMain.handle('get-antistasi-mods', () => ANTISTASI_ULTIMATE_MODS);

// ── Arma Reforger scenarios ──────────────────────────────────────────────────
// Scenario ids are GUIDs like {ECC61978EDCC2B5A}Missions/23_Campaign.conf, and
// mods add their own. Rather than hardcode a list that would rot, ask the server
// binary: -listScenarios makes it print every .conf it can load. That also picks
// up scenarios from installed mods for free.
const REFORGER_SCENARIO_RE = /\{[0-9A-Fa-f]{16}\}[^\s"'\\]+\.conf/g;

// Friendly names for the stock scenarios. Unknown ids (mods) fall back to the
// filename, so this never has to be exhaustive.
function reforgerScenarioLabel(id) {
  const file = String(id).split('/').pop().replace(/\.conf$/i, '');
  const pretty = file
    .replace(/^\d+[_-]?/, '')          // drop the leading 23_ / 21_ ordering prefix
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .trim();
  return pretty || file;
}

ipcMain.handle('list-reforger-scenarios', (e, { serverId }) => new Promise((resolve) => {
  const server = appData.servers.find(s => s.id === serverId);
  if (!server?.installDir) { resolve({ ok: false, error: 'Server not found' }); return; }
  const exe = server.execPath && fs.existsSync(server.execPath)
    ? server.execPath
    : findExe(server.installDir, 'ArmaReforgerServer.exe');
  if (!exe) { resolve({ ok: false, error: 'ArmaReforgerServer.exe not found — install the server first' }); return; }

  const current = (() => {
    try {
      const doc = JSON.parse(fs.readFileSync(path.join(server.installDir, 'configs', 'server.json'), 'utf8'));
      return getJsonPath(doc, 'game.scenarioId') || '';
    } catch (err) { return ''; }
  })();

  log(serverId, 'info', 'Asking the server binary which scenarios it can load (-listScenarios)...');
  const proc = spawn(exe, ['-listScenarios', '-profile', path.join(server.installDir, 'profile'), '-maxFPS', '5'],
    { cwd: server.installDir, windowsHide: true });

  let out = '';
  const finish = (() => {
    let done = false;
    return (result) => {
      if (done) return; done = true;
      clearTimeout(timer);
      try { proc.kill(); } catch (err) {}   // it does not reliably exit on its own
      resolve(result);
    };
  })();

  // It boots the engine to enumerate, so give it room — but never hang forever.
  const timer = setTimeout(() => {
    const found = collect();
    finish(found.length
      ? { ok: true, scenarios: found, current, partial: true }
      : { ok: false, error: 'Timed out before any scenario was listed. Start the server once, then try again.', current });
  }, 90000);

  function collect() {
    const seen = new Set();
    for (const m of out.match(REFORGER_SCENARIO_RE) || []) {
      if (!seen.has(m)) seen.add(m);
    }
    return [...seen].map(id => ({ id, label: reforgerScenarioLabel(id) }));
  }

  proc.stdout.on('data', d => { out += d.toString(); });
  proc.stderr.on('data', d => { out += d.toString(); });
  proc.on('error', err => finish({ ok: false, error: err.message, current }));
  proc.on('close', () => {
    const found = collect();
    if (found.length) log(serverId, 'success', `✔ Found ${found.length} scenario${found.length !== 1 ? 's' : ''}.`);
    finish(found.length
      ? { ok: true, scenarios: found, current }
      : { ok: false, error: 'The server listed no scenarios. You can still enter a scenario id by hand.', current });
  });
}));

ipcMain.handle('set-reforger-scenario', (e, { serverId, scenarioId }) => {
  const server = appData.servers.find(s => s.id === serverId);
  if (!server?.installDir) return { ok: false, error: 'Server not found' };
  const id = String(scenarioId || '').trim();
  // Guard the shape rather than the exact GUID, so mod scenarios are accepted.
  if (!/^\{[0-9A-Fa-f]{16}\}[^\s"'\\]+\.conf$/.test(id)) {
    return { ok: false, error: 'Scenario id must look like {ECC61978EDCC2B5A}Missions/23_Campaign.conf' };
  }
  const cfgPath = path.join(server.installDir, 'configs', 'server.json');
  if (!fs.existsSync(cfgPath)) { try { syncServerConfig(serverId, server, false); } catch (err) {} }
  let doc = {};
  try { doc = JSON.parse(fs.readFileSync(cfgPath, 'utf8') || '{}'); } catch (err) {
    return { ok: false, error: 'configs/server.json is missing or unreadable' };
  }
  setJsonPath(doc, 'game.scenarioId', id);
  try { fs.writeFileSync(cfgPath, JSON.stringify(doc, null, 2)); } catch (err) {
    return { ok: false, error: 'Could not write configs/server.json: ' + err.message };
  }
  server.reforgerScenario = id;
  saveData();
  log(serverId, 'success', `✔ Scenario set: ${id}. Restart the server to load it.`);
  return { ok: true, scenarioId: id };
});

// ── Arma 3 signature key audit ───────────────────────────────────────────────
// With verifySignatures on, a mod whose .bikey never reached keys/ rejects every
// player running it — and the only symptom is a refusal at the join screen, long
// after the install log has scrolled away. This compares what each installed mod
// ships against what is actually in keys/, so the gap is visible beforehand.

// Every .bikey filename inside a mod folder.
function armaModKeyNames(modDir) {
  const names = [];
  const walk = (dir, depth) => {
    if (depth > 3) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, depth + 1);
      else if (entry.name.toLowerCase().endsWith('.bikey')) names.push(entry.name);
    }
  };
  walk(modDir, 0);
  return names;
}

function auditArmaKeys(server) {
  const installDir = server.installDir;
  const keysDir = path.join(installDir, 'keys');
  const present = new Set();
  try {
    for (const f of fs.readdirSync(keysDir)) {
      if (f.toLowerCase().endsWith('.bikey')) present.add(f.toLowerCase());
    }
  } catch (e) {}

  const modsDir = path.join(installDir, 'mods');
  let folders = [];
  try {
    folders = fs.readdirSync(modsDir, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name);
  } catch (e) {}

  const recorded = server.arma3Mods || [];
  const rows = [];
  const seenFolders = new Set();

  for (const folder of folders) {
    seenFolders.add(folder);
    const keys = armaModKeyNames(path.join(modsDir, folder));
    const missing = keys.filter(k => !present.has(k.toLowerCase()));
    const rec = recorded.find(m => m.folderName === folder);
    rows.push({
      folder,
      name: (rec && rec.name) || folder.replace(/^@/, '').replace(/_+/g, ' ').trim(),
      side: (rec && rec.side) || 'server',
      keyCount: keys.length,
      missing,
      // unsigned: the mod ships no key at all, so no amount of copying helps —
      // the only fixes are dropping the mod or lowering verifySignatures.
      status: keys.length === 0 ? 'unsigned' : (missing.length ? 'missing' : 'ok'),
    });
  }

  // Mods recorded as installed whose folder has since gone.
  for (const rec of recorded) {
    if (rec.folderName && !seenFolders.has(rec.folderName)) {
      seenFolders.add(rec.folderName);
      rows.push({ folder: rec.folderName, name: rec.name, side: rec.side || 'server',
                  keyCount: 0, missing: [], status: 'notinstalled' });
    }
  }

  // Pack mods that never downloaded at all. These have neither a folder nor a
  // record, so the two loops above cannot see them — which is precisely how a
  // failed download stays invisible until a player is refused for a mod the
  // server was supposed to have. Check the pack definition itself.
  for (const packMod of ANTISTASI_ULTIMATE_MODS) {
    const folder = '@' + packMod.name.replace(/[^a-zA-Z0-9_]/g, '_');
    if (seenFolders.has(folder)) continue;
    if (recorded.some(r => String(r.id) === String(packMod.id))) continue;
    seenFolders.add(folder);
    rows.push({ folder, name: packMod.name, side: packMod.side || 'server',
                keyCount: 0, missing: [], status: 'notinstalled', fromPack: true });
  }

  rows.sort((a, b) => {
    const rank = { unsigned: 0, missing: 1, notinstalled: 2, ok: 3 };
    return (rank[a.status] - rank[b.status]) || a.name.localeCompare(b.name);
  });

  return {
    rows,
    keysPresent: present.size,
    problems: rows.filter(r => r.status !== 'ok').length,
    verifySignatures: readArmaVerifySignatures(server),
  };
}

// Read verifySignatures straight from server.cfg — whether a missing key actually
// blocks anyone depends entirely on it.
function readArmaVerifySignatures(server) {
  try {
    const raw = fs.readFileSync(path.join(server.installDir, 'server.cfg'), 'utf8');
    const v = parseArmaCfg(raw).verifySignatures;
    return v === undefined ? null : String(v);
  } catch (e) { return null; }
}

ipcMain.handle('audit-arma3-keys', (e, { serverId }) => {
  const server = appData.servers.find(s => s.id === serverId);
  if (!server?.installDir) return { ok: false, error: 'Server not found' };
  return { ok: true, ...auditArmaKeys(server) };
});

// Re-copy keys from the mods already on disk. Cheap — no re-download — and it is
// the fix whenever a key simply failed to make it across.
ipcMain.handle('resync-arma3-keys', (e, { serverId }) => {
  const server = appData.servers.find(s => s.id === serverId);
  if (!server?.installDir) return { ok: false, error: 'Server not found' };
  const keysDir = path.join(server.installDir, 'keys');
  const modsDir = path.join(server.installDir, 'mods');
  let copied = 0, scanned = 0;
  let folders = [];
  try {
    folders = fs.readdirSync(modsDir, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name);
  } catch (e) { return { ok: false, error: 'No mods folder — install the modpack first' }; }
  for (const folder of folders) {
    scanned++;
    copied += installArmaModKeys(path.join(modsDir, folder), keysDir);
  }
  log(serverId, 'success', `🔑 Re-synced keys from ${scanned} mod folder${scanned !== 1 ? 's' : ''} — ${copied} key file${copied !== 1 ? 's' : ''} in keys/.`);
  const audit = auditArmaKeys(server);
  if (audit.problems) {
    log(serverId, 'warn', `⚠ ${audit.problems} mod${audit.problems !== 1 ? 's' : ''} still without a usable key. Unsigned mods cannot be fixed by copying — drop them or lower Verify Signatures.`);
  }
  return { ok: true, copied, scanned, ...audit };
});

// ── Arma 3 mission selection ─────────────────────────────────────────────────
// A dedicated server only auto-starts a mission that is (a) present in its own
// mpmissions/ folder and (b) named by a `class Missions` entry in server.cfg.
// Without both, the server boots, registers with Steam and then just idles —
// which is exactly what a freshly installed Arma 3 server does.

// Find every mission we could offer: the server's own mpmissions/, plus any
// bundled inside installed mods (Antistasi ships its missions in the mod).
function listArmaMissions(server) {
  const missions = [];
  const seen = new Set();
  const addFrom = (dir, source) => {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
    for (const entry of entries) {
      let template = null;
      if (entry.isFile() && entry.name.toLowerCase().endsWith('.pbo')) {
        template = entry.name.slice(0, -4);
      } else if (entry.isDirectory() && entry.name.includes('.') &&
                 fs.existsSync(path.join(dir, entry.name, 'mission.sqm'))) {
        // Unpacked mission: a Mission.Map folder containing mission.sqm.
        template = entry.name;
      }
      if (!template || seen.has(template)) continue;
      seen.add(template);
      missions.push({ template, source, file: entry.name, path: path.join(dir, entry.name) });
    }
  };

  addFrom(path.join(server.installDir, 'mpmissions'), 'server');
  const modsDir = path.join(server.installDir, 'mods');
  let modDirs = [];
  try {
    modDirs = fs.readdirSync(modsDir, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name);
  } catch (e) {}
  for (const m of modDirs) {
    addFrom(path.join(modsDir, m, 'mpmissions'), m);
    addFrom(path.join(modsDir, m, 'MPMissions'), m);
  }
  return missions;
}

// Replace (or add) the top-level `class Missions` block. patchArmaCfg deliberately
// never touches class bodies, so the mission block gets its own writer that
// brace-matches the existing block rather than regex-guessing where it ends.
function setArmaMissionBlock(raw, template, difficulty) {
  const safe = (v) => String(v).replace(/"/g, '');
  const block = [
    'class Missions {',
    '    class omnex {',
    '        template = "' + safe(template) + '";',
    '        difficulty = "' + safe(difficulty || 'Regular') + '";',
    '    };',
    '};',
  ];

  const lines = String(raw).split(/\r?\n/);
  let depth = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line || line.startsWith('//') || line.startsWith('#')) continue;
    if (depth === 0 && /^class\s+Missions\b/i.test(line)) {
      let d = 0, started = false, j = i;
      for (; j < lines.length; j++) {
        for (const ch of lines[j]) {
          if (ch === '{') { d++; started = true; }
          else if (ch === '}') d--;
        }
        if (started && d <= 0) break;
      }
      return [...lines.slice(0, i), ...block, ...lines.slice(Math.min(j + 1, lines.length))].join('\n');
    }
    depth = armaCfgDepth(line, depth);
  }
  return String(raw).replace(/\s*$/, '') + '\n\n' + block.join('\n') + '\n';
}

ipcMain.handle('list-arma3-missions', (e, { serverId }) => {
  const server = appData.servers.find(s => s.id === serverId);
  if (!server?.installDir) return { ok: false, error: 'Server not found' };
  return {
    ok: true,
    missions: listArmaMissions(server),
    current: server.armaMission || '',
    difficulty: server.armaDifficulty || 'Regular',
  };
});

ipcMain.handle('set-arma3-mission', (e, { serverId, template, difficulty }) => {
  const server = appData.servers.find(s => s.id === serverId);
  if (!server?.installDir) return { ok: false, error: 'Server not found' };

  const chosen = listArmaMissions(server).find(m => m.template === template);
  // A mod may register its missions through CfgMissions rather than shipping
  // .pbo files (Antistasi does exactly this), in which case the mission is
  // real and loadable but nothing on disk reveals it. Accept a well-formed
  // template we could not discover instead of refusing it.
  if (!chosen && !/^[A-Za-z0-9_\-]+\.[A-Za-z0-9_\-]+$/.test(String(template || ""))) {
    return { ok: false, error: 'Enter a mission template as Name.Map, e.g. Antistasi_Malden.Malden' };
  }

  // Arma only auto-starts missions from the server's own mpmissions/, so a
  // mission that lives inside a mod has to be copied across first.
  const mpDir = path.join(server.installDir, 'mpmissions');
  try { fs.mkdirSync(mpDir, { recursive: true }); } catch (e) {}
  if (chosen && chosen.source !== 'server') {
    const dest = path.join(mpDir, chosen.file);
    try {
      if (fs.existsSync(dest)) fs.rmSync(dest, { recursive: true, force: true });
      fs.cpSync(chosen.path, dest, { recursive: true });
      log(serverId, 'info', `Copied ${chosen.file} from ${chosen.source} into mpmissions/`);
    } catch (err) {
      return { ok: false, error: 'Could not copy the mission: ' + err.message };
    }
  }

  const cfgPath = path.join(server.installDir, 'server.cfg');
  if (!fs.existsSync(cfgPath)) { try { syncServerConfig(serverId, server, false); } catch (e) {} }
  let raw = '';
  try { raw = fs.readFileSync(cfgPath, 'utf8'); } catch (e) { return { ok: false, error: 'server.cfg not found' }; }
  try {
    fs.writeFileSync(cfgPath, setArmaMissionBlock(raw, template, difficulty));
  } catch (err) {
    return { ok: false, error: 'Could not write server.cfg: ' + err.message };
  }

  server.armaMission = template;
  server.armaDifficulty = difficulty || 'Regular';
  saveData();
  log(serverId, 'success', `✔ Mission set: ${template} (${server.armaDifficulty}). Restart the server to load it.`);
  if (!chosen) log(serverId, 'info', 'This template was not found on disk — if the server still shows the mission vote screen, check the spelling against the list Arma offers there.');
  return { ok: true, template, difficulty: server.armaDifficulty };
});

// ── Parse Arma 3 Launcher HTML preset file ────────────────────────────────────
ipcMain.handle('parse-arma3-preset', async (e, htmlContent) => {
  try {
    const mods = [];
    // Match Steam Workshop mod entries
    // Format: <a href="https://steamcommunity.com/sharedfiles/filedetails/?id=XXXXXX" data-type="Link">
    //          <td data-type="DisplayName">Mod Name</td>
    const itemRegex = /<tr data-type="ModContainer">[\s\S]*?<td data-type="DisplayName">([^<]+)<\/td>[\s\S]*?filedetails\/\?id=(\d+)/g;
    let match;
    while ((match = itemRegex.exec(htmlContent)) !== null) {
      mods.push({
        name: match[1].trim(),
        id: match[2].trim()
      });
    }

    // Also try alternative format used by some launchers
    if (mods.length === 0) {
      const altRegex = /href="https?:\/\/steamcommunity\.com\/sharedfiles\/filedetails\/\?id=(\d+)"[^>]*>([^<]+)</g;
      while ((match = altRegex.exec(htmlContent)) !== null) {
        mods.push({
          name: match[2].trim(),
          id: match[1].trim()
        });
      }
    }

    return { ok: true, mods };
  } catch(err) {
    return { ok: false, error: err.message };
  }
});

// ── Check for mod updates ─────────────────────────────────────────────────────
ipcMain.handle('check-arma3-mod-updates', async (e, { serverId }) => {
  const server = appData.servers.find(s => s.id === serverId);
  if (!server || !server.arma3Mods || server.arma3Mods.length === 0) {
    return { ok: false, error: 'No mods to check' };
  }

  // For each mod, check if Steam has a newer timestamp
  // This requires the workshop API which doesn\'t need auth
  const updates = [];
  for (const mod of server.arma3Mods) {
    try {
      const localPath = path.join(STEAMCMD_DIR, 'steamapps', 'workshop', 'content', '107410', mod.id);
      const localMTime = fs.existsSync(localPath) ? fs.statSync(localPath).mtimeMs : 0;
      updates.push({ ...mod, localTime: localMTime, hasUpdate: false }); // basic for now
    } catch(err) {}
  }
  return { ok: true, updates };
});

// ── Get installed Arma 3 mods ─────────────────────────────────────────────────
ipcMain.handle('get-arma3-mods', async (e, { serverId }) => {
  const server = appData.servers.find(s => s.id === serverId);
  if (!server) return { ok: false, error: 'Server not found' };
  return { ok: true, mods: server.arma3Mods || [] };
});

// ── Save server.cfg ───────────────────────────────────────────────────────────
ipcMain.handle('save-arma3-config', async (e, { serverId, config }) => {
  const server = appData.servers.find(s => s.id === serverId);
  if (!server) return { ok: false, error: 'Server not found' };
  try {
    const cfgPath = path.join(server.installDir, 'server.cfg');
    fs.writeFileSync(cfgPath, config);
    return { ok: true };
  } catch(err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('load-arma3-config', async (e, { serverId }) => {
  const server = appData.servers.find(s => s.id === serverId);
  if (!server) return { ok: false, error: 'Server not found' };
  try {
    const cfgPath = path.join(server.installDir, 'server.cfg');
    if (!fs.existsSync(cfgPath)) return { ok: true, config: '' };
    return { ok: true, config: fs.readFileSync(cfgPath, 'utf8') };
  } catch(err) {
    return { ok: false, error: err.message };
  }
});



// Download a Workshop mod using SteamCMD with user login
async function downloadWorkshopMod(serverId, installDir, modId, modName, username, password) {
  // If no password passed, try saved creds
  if (!password) { const creds = loadSteamCreds(); password = creds.password || ''; }
  return new Promise((resolve, reject) => {
    log(serverId, 'info', `Downloading Workshop mod: ${modName} (${modId})...`);

    const modsDir = ARMA_MODS_DIR(installDir);
    fs.mkdirSync(modsDir, { recursive: true });

    // SteamCMD workshop_download_item 107410 = Arma 3 app ID
    const args = [
      '+login', username, password,
      '+workshop_download_item', '107410', modId,
      '+quit'
    ];

    const proc = spawn(STEAMCMD_EXE, args, { cwd: STEAMCMD_DIR });
    let output = '';

    let lastPct = -1;
    proc.stdout.on('data', d => {
      const text = d.toString();
      output += text;
      text.split('\n').filter(l => l.trim()).forEach(line => {
        const t = line.toLowerCase();

        // QR code detection
        const qrMatch = line.match(/https?:\/\/s\.team\/[^\s]+/);
        if (qrMatch) {
          log(serverId, 'info', '📱 Scan QR code in Steam Mobile app to authorize');
          emit('steam-qr-code', { serverId, url: qrMatch[0] });
          return;
        }

        // Progress bar
        const pctMatch = line.match(/\[\s*(\d+)%\]/);
        if (pctMatch) {
          const pct = parseInt(pctMatch[1]);
          if (pct !== lastPct) {
            lastPct = pct;
            const filled = Math.floor(pct / 5);
            const bar = '█'.repeat(filled) + '░'.repeat(20 - filled);
            emit('console-progress', { serverId, text: `📦 ${modName}  [${bar}] ${pct}%` });
            if (pct === 0)   log(serverId, 'info',    `⬇  Downloading: ${modName}`);
            if (pct === 100) log(serverId, 'success', `✔  Downloaded:  ${modName}`);
          }
          return;
        }

        // Auth/Guard messages
        if (t.includes('waiting') || t.includes('guard') || t.includes('confirm') || t.includes('two-factor')) {
          log(serverId, 'warn', `🔐 ${line.trim()}`); return;
        }

        if (t.includes('fully installed') || t.includes('success')) {
          log(serverId, 'success', `✔ ${line.trim()}`); return;
        }
        if (t.includes('error') || t.includes('failed')) {
          log(serverId, 'error', line.trim()); return;
        }
        if (t.includes('verif') || t.includes('updat') || t.includes('downloading')) {
          log(serverId, 'info', line.trim()); return;
        }
        if (line.trim()) log(serverId, 'dim', line.trim());
      });
    });
    proc.stderr.on('data', d => log(serverId, 'warn', d.toString().trim()));
    proc.on('close', code => {
      if (code === 0 || output.includes('Success')) {
        // Find downloaded mod and link/copy to server mods folder
        const workshopPath = path.join(STEAMCMD_DIR, 'steamapps', 'workshop', 'content', '107410', modId);
        const modDestName  = `@${modName.replace(/[^a-zA-Z0-9_]/g, '_')}`;
        const modDest      = path.join(modsDir, modDestName);

        if (fs.existsSync(workshopPath)) {
          try {
            // Copy mod to server mods folder
            if (!fs.existsSync(modDest)) {
              fs.cpSync(workshopPath, modDest, { recursive: true });
            }
            log(serverId, 'success', `✔ ${modName} ready at ${modDest}`);
            resolve({ ok: true, path: modDest, folderName: modDestName });
          } catch(err) {
            resolve({ ok: true, path: workshopPath, folderName: modDestName });
          }
        } else {
          // Mod might be in a different location
          resolve({ ok: true, path: '', folderName: modDestName });
        }
      } else {
        reject(new Error(`SteamCMD exited ${code} for mod ${modName}`));
      }
    });
    proc.on('error', reject);
  });
}

// Install Arma 3 server + optionally download Workshop mods
ipcMain.handle('install-arma3-mods', async (e, { serverId, mods, username, password }) => {
  const server = appData.servers.find(s => s.id === serverId);
  if (!server) return { ok: false, error: 'Server not found' };

  // Fall back to the account connected in Settings, so the Workshop dialog
  // does not make the user re-enter credentials Omnex already holds.
  if (!username || !password) {
    const saved = loadSteamCreds();
    username = username || saved.username || '';
    password = password || saved.password || '';
  }
  if (!username) return { ok: false, error: 'No Steam account. Connect one in Settings → Connections.' };

  await ensureSteamCmd(serverId);

  const sessionFile = path.join(STEAMCMD_DIR, 'config', 'config.vdf');
  const hasCachedSession = fs.existsSync(sessionFile) && fs.statSync(sessionFile).size > 100;

  if (hasCachedSession) {
    log(serverId, 'info', '🔓 Using cached Steam session');
  }

  // Download a single mod with retry logic
  async function downloadOneMod(mod, attempt = 1) {
    return new Promise((resolve) => {
      const args = [];
      if (hasCachedSession) {
        args.push('+login', username);
      } else {
        args.push('+login', username, password);
      }
      args.push('+workshop_download_item', '107410', mod.id, 'validate');
      args.push('+quit');

      log(serverId, 'info', attempt === 1
        ? `⬇  Downloading: ${mod.name}`
        : `🔄 Retry ${attempt}/3: ${mod.name}`);

      const proc = spawn(STEAMCMD_EXE, args, { cwd: STEAMCMD_DIR, windowsHide: true });
      let output = '';
      let lastPct = -1;
      let succeeded = false;
      let errorReason = '';

      proc.stdout.on('data', d => {
        const text = d.toString();
        output += text;
        text.split('\n').filter(l => l.trim()).forEach(line => {
          const t = line.toLowerCase();

          // QR code
          const qrMatch = line.match(/https?:\/\/s\.team\/[^\s]+/);
          if (qrMatch) {
            log(serverId, 'info', '📱 Scan QR code in Steam Mobile app');
            emit('steam-qr-code', { serverId, url: qrMatch[0] });
            return;
          }

          // Progress
          const updateStateMatch = line.match(/progress:\s*([\d.]+)\s*\(\s*(\d+)\s*\/\s*(\d+)\s*\)/i);
          if (updateStateMatch) {
            const pct = Math.floor(parseFloat(updateStateMatch[1]));
            const downloaded = parseInt(updateStateMatch[2]);
            const total = parseInt(updateStateMatch[3]);
            if (pct !== lastPct) {
              lastPct = pct;
              const filled = Math.floor(pct / 5);
              const bar = '█'.repeat(filled) + '░'.repeat(20 - filled);
              const dlMb = (downloaded/1048576).toFixed(0);
              const totalMb = (total/1048576).toFixed(0);
              emit('console-progress', { serverId, text: `📦 ${mod.name}  [${bar}] ${pct}%  (${dlMb}/${totalMb} MB)` });
            }
            return;
          }
          if (line.match(/Update state \(0x[0-9a-f]+\)/i)) return;

          // Success
          if (line.match(/Success\. Downloaded item (\d+)/i)) {
            succeeded = true;
            log(serverId, 'success', `✔  Downloaded: ${mod.name}`);
            return;
          }

          // Capture failure reasons
          const errMatch = line.match(/ERROR! Download item (\d+) failed \(([^)]+)\)/i);
          if (errMatch) {
            errorReason = errMatch[2];
            return;
          }

          if (t.includes('logged in') || t.includes('steam public')) return;
          if (t.includes('error') && !t.includes('please run')) {
            log(serverId, 'error', line.trim());
            return;
          }
          // suppress noisy lines
        });
      });

      proc.stderr.on('data', d => { output += d.toString(); });

      proc.on('close', code => {
        if (succeeded) {
          resolve({ ok: true });
        } else {
          // Retry up to 3 times for transient failures
          if (attempt < 3) {
            log(serverId, 'warn', `⚠  ${mod.name} failed${errorReason ? ' ('+errorReason+')' : ''} — retrying in 5s...`);
            setTimeout(() => {
              downloadOneMod(mod, attempt + 1).then(resolve);
            }, 5000);
          } else {
            log(serverId, 'error', `✗  ${mod.name} failed after 3 attempts${errorReason ? ' ('+errorReason+')' : ''}`);
            resolve({ ok: false, error: errorReason || 'Download failed' });
          }
        }
      });

      proc.on('error', err => {
        if (attempt < 3) {
          setTimeout(() => downloadOneMod(mod, attempt + 1).then(resolve), 5000);
        } else {
          resolve({ ok: false, error: err.message });
        }
      });
    });
  }

  // Download all mods sequentially
  log(serverId, 'info', `Downloading ${mods.length} mod${mods.length!==1?'s':''} (one at a time, with auto-retry)...`);
  const results = [];
  const modFolders = [];
  const modsDir = path.join(server.installDir, 'mods');
  fs.mkdirSync(modsDir, { recursive: true });

  const keysDir = path.join(server.installDir, 'keys');
  let keysCopied = 0;

  for (const mod of mods) {
    const result = await downloadOneMod(mod);
    if (result.ok) {
      // Copy from workshop to mods folder
      const workshopPath = path.join(STEAMCMD_DIR, 'steamapps', 'workshop', 'content', '107410', mod.id);
      const modDestName = `@${mod.name.replace(/[^a-zA-Z0-9_]/g, '_')}`;
      const modDest = path.join(modsDir, modDestName);
      const side = armaModSide(mod);
      if (fs.existsSync(workshopPath)) {
        try {
          // Replace rather than skip: this handler is also how a mod gets UPDATED,
          // and the old code left an existing folder untouched, so an update
          // silently kept shipping the previous build to players.
          if (fs.existsSync(modDest)) fs.rmSync(modDest, { recursive: true, force: true });
          fs.cpSync(workshopPath, modDest, { recursive: true });
          // Keys go in for every mod, client-only ones included.
          const n = installArmaModKeys(modDest, keysDir);
          keysCopied += n;
          if (side === 'server') modFolders.push(modDestName);
          results.push({ ...mod, ok: true, side, keys: n, path: modDest, folderName: modDestName });
          log(serverId, 'success', `✔ ${mod.name} — ${side === 'server' ? 'server-side' : 'client-side (keys only)'}${n ? `, ${n} key${n !== 1 ? 's' : ''}` : ', no signature key found'}`);
        } catch(err) {
          results.push({ ...mod, ok: false, error: err.message });
          log(serverId, 'error', `✗ Failed to copy ${mod.name}: ${err.message}`);
        }
      } else {
        results.push({ ...mod, ok: false, error: 'Downloaded file not found at expected path' });
        log(serverId, 'error', `✗ ${mod.name}: workshop file missing after download`);
      }
    } else {
      results.push({ ...mod, ok: false, error: result.error });
    }
    // Small delay between mods to avoid rate limiting
    await new Promise(r => setTimeout(r, 1500));
  }

  const installed = results.filter(r => r.ok);
  if (installed.length > 0) {
    server.arma3Mods = installed;
    // Store the folder list, NOT a baked args string. The old code wrote a whole
    // server.args line here, which permanently overrode GAME_DEFS.startArgs — so
    // changing the port afterwards silently stopped taking effect. startArgs now
    // builds -mod= from this at launch instead.
    server.armaMods = modFolders;
    delete server.args;
    saveData();
    const clientOnly = installed.length - modFolders.length;
    log(serverId, 'success', `✔ ${modFolders.length} mod${modFolders.length !== 1 ? 's' : ''} will load server-side${clientOnly ? `, ${clientOnly} client-side` : ''}.`);
    log(serverId, 'info', `🔑 ${keysCopied} signature key${keysCopied !== 1 ? 's' : ''} installed to keys/ — players running these mods can now connect.`);
    if (!keysCopied) log(serverId, 'warn', '⚠ No .bikey files found. With verifySignatures=2 clients will be rejected; lower it in Config or reinstall the mods.');
  }

  const failedCount = results.filter(r => !r.ok).length;
  if (failedCount > 0) {
    log(serverId, 'warn', `⚠ ${failedCount} mod${failedCount!==1?'s':''} failed to download. You can try again later.`);
  }

  emit('install-complete', { serverId });
  return { ok: true, results, modFolders };
});





// ── Window drag via IPC (no -webkit-app-region needed) ────────────────────────
let dragOffset = null;
ipcMain.on('window-drag-start', (e, { offsetX, offsetY }) => {
  dragOffset = { x: offsetX, y: offsetY };
});
ipcMain.on('window-drag-move', (e, { screenX, screenY }) => {
  if (!dragOffset || !mainWindow) return;
  mainWindow.setPosition(screenX - dragOffset.x, screenY - dragOffset.y);
});
ipcMain.on('window-drag-end', () => { dragOffset = null; });

// ── Window resize via IPC (manual resize handles for frameless window) ────────
ipcMain.on('window-resize', (e, { x, y, width, height }) => {
  if (!mainWindow || mainWindow.isMaximized()) return;
  try {
    // Enforce reasonable minimums so the window can't be resized to nothing
    const minW = 900, minH = 600;
    const w = Math.max(minW, Math.round(width));
    const h = Math.max(minH, Math.round(height));
    mainWindow.setBounds({ x: Math.round(x), y: Math.round(y), width: w, height: h });
  } catch(err) {}
});

// ── Direct Steam Login (using steam-session, like FASTER) ─────────────────────
ipcMain.handle('steam-direct-login', async (e, { username, password, guardCode }) => {
  if (!steamAuth) return { ok: false, error: 'Steam auth library not installed. Run npm install in the Omnex folder.' };

  const emit = (msg) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('console-line', { serverId: null, type: 'info', text: msg });
    }
  };

  try {
    const result = await steamAuth.steamLogin({ username, password, guardCode, emit });
    return result;
  } catch(err) {
    return { ok: false, error: err.message };
  }
});


ipcMain.handle('steam-submit-guard-code', async (e, { username, code, codeType }) => {
  if (!steamAuth) return { ok: false, error: 'Steam auth library not available' };
  try {
    return await steamAuth.submitGuardCode(username, code, codeType || 'EmailCode');
  } catch(err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('steam-cancel-login', async (e, username) => {
  if (!steamAuth) return { ok: false };
  steamAuth.clearPendingSession(username);
  return { ok: true };
});

ipcMain.handle('steam-check-token', async (e, username) => {
  if (!steamAuth) return { hasToken: false };
  return { hasToken: steamAuth.hasValidToken(username) };
});

ipcMain.handle('steam-clear-tokens', async (e, username) => {
  if (!steamAuth) return { ok: false };
  steamAuth.clearTokens(username);
  return { ok: true };
});


// ── Authenticate SteamCMD with one email code (creates SteamCMD's own cache) ──
ipcMain.handle('steamcmd-auth', async (e, { username, password, steamGuardCode }) => {
  try {
    await ensureSteamCmd('settings');
  } catch(err) {
    return { ok: false, error: 'Could not initialize SteamCMD: ' + err.message };
  }

  return new Promise((resolve) => {
    emit('console-line', { serverId: 'settings', type: 'info', text: '🔐 Authenticating SteamCMD with your credentials...' });

    // Write a one-time auth script
    const scriptPath = path.join(STEAMCMD_DIR, 'auth.txt');
    const scriptLines = [
      '@ShutdownOnFailedCommand 1',
      '@NoPromptForPassword 1',
    ];
    if (steamGuardCode) scriptLines.push(`set_steam_guard_code ${steamGuardCode}`);
    scriptLines.push(`login ${username} ${password}`);
    scriptLines.push('quit');
    fs.writeFileSync(scriptPath, scriptLines.join('\n'));

    const proc = spawn(STEAMCMD_EXE, ['+runscript', scriptPath], { cwd: STEAMCMD_DIR, windowsHide: true });
    let output = '';

    proc.stdout.on('data', d => { output += d.toString(); });
    proc.stderr.on('data', d => { output += d.toString(); });

    proc.on('close', code => {
      try { fs.unlinkSync(scriptPath); } catch(e) {}
      const lower = output.toLowerCase();

      // Success is unambiguous — "Logged in OK" is only ever printed on a real
      // login — so it is checked FIRST. This used to run after the Steam Guard
      // checks below, and because one of those was a bare `includes('two-factor')`
      // substring match, a session that merely *mentioned* two-factor anywhere in
      // its output was reported as a failure even though the login had succeeded.
      if (lower.includes('logged in ok') || lower.includes('waiting for user info...ok')) {
        emit('console-line', { serverId: 'settings', type: 'success', text: '✔ SteamCMD authenticated. Future installs will not need codes.' });
        resolve({ ok: true });
        return;
      }

      // A code was supplied but Steam rejected it — almost always a mobile
      // authenticator code that rotated before the login landed. Say so, rather
      // than sending the user to look for an email that was never sent.
      if (lower.includes('two-factor code mismatch') || lower.includes('invalid steam guard code')) {
        emit('console-line', { serverId: 'settings', type: 'warn', text: '🔐 That Steam Guard code was rejected — codes expire quickly, try a fresh one' });
        resolve({ ok: false, needsCode: true, mobile: true, expired: true,
                  error: 'That code was rejected (they expire after ~30s) — enter a fresh one', output: output.slice(-500) });
        return;
      }

      // Steam Guard is required. Which kind matters: an emailed code has to be
      // fetched from an inbox, a mobile code comes from the authenticator app.
      // Telling a mobile-authenticator user to "check your email" sends them to
      // an inbox that will never receive anything.
      const emailGuard  = lower.includes('check your email') || lower.includes('account logon denied');
      const mobileGuard = lower.includes('two-factor');
      if (emailGuard || mobileGuard) {
        // "Account Logon Denied" is specifically the emailed-code path, so it wins
        // when both appear.
        const mobile = mobileGuard && !emailGuard;
        const where  = mobile ? 'Steam Mobile Authenticator app' : 'email';
        emit('console-line', { serverId: 'settings', type: 'warn', text: `🔐 Steam Guard code needed — check your ${where}` });
        resolve({ ok: false, needsCode: true, mobile,
                  error: `Steam Guard code required from your ${where}`, output: output.slice(-500) });
        return;
      }

      if (lower.includes('invalid password')) {
        resolve({ ok: false, error: 'Invalid password' });
        return;
      }
      if (lower.includes('rate limit')) {
        resolve({ ok: false, error: 'Steam rate limit - wait a few minutes and try again' });
        return;
      }
      if (lower.includes('error') && lower.includes('logging in')) {
        resolve({ ok: false, error: 'Login failed - check console for details', output: output.slice(-500) });
        return;
      }
      if (lower.includes('failed')) {
        resolve({ ok: false, error: 'Authentication failed', output: output.slice(-500) });
        return;
      }

      // Unknown state - assume failed
      resolve({ ok: false, error: 'Authentication state unclear', output: output.slice(-500) });
    });

    proc.on('error', err => resolve({ ok: false, error: err.message }));
  });
});

// ── Test Steam login (validates credentials with SteamCMD) ────────────────────
ipcMain.handle('test-steam-login', async (e, { username, password, steamGuardCode }) => {
  try {
    await ensureSteamCmd('settings');
  } catch(err) {
    return { ok: false, error: 'Could not initialize SteamCMD: ' + err.message };
  }

  return new Promise((resolve) => {
    emit('console-line', { serverId: null, type: 'info', text: 'Testing Steam login & creating session cache...' });

    const args = [];
    if (steamGuardCode) args.push('+set_steam_guard_code', steamGuardCode);
    // Login + a benign command that ensures session is fully cached
    args.push('+login', username, password);
    args.push('+app_info_print', '107410');  // Forces full session establishment
    args.push('+quit');

    const proc = spawn(STEAMCMD_EXE, args, { cwd: STEAMCMD_DIR, windowsHide: true });
    let output = '';
    let timedOut = false;

    // 60 second timeout for the test
    const timeout = setTimeout(() => {
      timedOut = true;
      try { proc.kill(); } catch(e) {}
      resolve({ ok: false, error: 'Login timed out — Steam Guard may not have been approved in time' });
    }, 60000);

    proc.stdout.on('data', d => { output += d.toString(); });
    proc.stderr.on('data', d => { output += d.toString(); });

    proc.on('close', code => {
      clearTimeout(timeout);
      if (timedOut) return;

      const lower = output.toLowerCase();
      if (lower.includes('logged in') || lower.includes('steam public') || lower.includes('waiting for user info...ok')) {
        resolve({ ok: true });
      } else if (lower.includes('rate limit')) {
        resolve({ ok: false, error: 'Steam rate limit - wait a few minutes and try again' });
      } else if (lower.includes('invalid password') || lower.includes('account login denied') || lower.includes('failed to login')) {
        resolve({ ok: false, error: 'Invalid username or password' });
      } else if (lower.includes('two-factor') || lower.includes('steam guard') || lower.includes('account login denied need two-factor code')) {
        resolve({ ok: false, error: 'Steam Guard code required or incorrect', needsGuardCode: true });
      } else if (lower.includes('timed out') || lower.includes('mobile authenticator')) {
        resolve({ ok: false, error: 'Steam Guard mobile approval timed out' });
      } else {
        resolve({ ok: false, error: 'Login failed - check console for details' });
      }
    });

    proc.on('error', err => {
      clearTimeout(timeout);
      resolve({ ok: false, error: err.message });
    });
  });
});

// ── Pre-authenticate Steam (opens visible terminal for Steam Guard) ────────────
ipcMain.handle('steam-preauth', async (e, { username, password }) => {
  try {
    await ensureSteamCmd('preauth');
  } catch(err) {}

  return new Promise((resolve) => {
    const { exec } = require('child_process');
    // Build a login script for SteamCMD
    const loginArgs = password
      ? `+login ${username} ${password} +quit`
      : `+login ${username} +quit`;

    // Open a visible cmd window so user can interact with Steam Guard prompts
    const cmd = `start "SteamCMD - Approve Steam Guard in Mobile App" cmd /k "${STEAMCMD_EXE}" ${loginArgs}`;
    exec(cmd, { cwd: STEAMCMD_DIR }, (err) => {
      if (err) resolve({ ok: false, error: err.message });
      else resolve({ ok: true });
    });
  });
});

// ── Storage Manager ───────────────────────────────────────────────────────────
ipcMain.handle('get-storage-info', async () => {
  const result = {
    appData:     getDirSize(USER_DATA),
    servers:     [],
    orphans:     [],
    tempFiles:   [],
    totalBytes:  0,
  };

  // Per-server breakdown
  for (const srv of appData.servers) {
    if (!srv.installDir || !fs.existsSync(srv.installDir)) continue;
    const gameSize = getDirSize(srv.installDir);
    const javaDir  = path.join(srv.installDir, '_java');
    const javaSize = fs.existsSync(javaDir) ? getDirSize(javaDir) : 0;
    result.servers.push({
      id:       srv.id,
      name:     srv.name,
      game:     srv.game,
      gameSize,
      javaSize,
      totalSize: gameSize,
      installDir: srv.installDir,
    });
  }

  // Orphaned folders — dirs in SERVERS_DIR not linked to any server
  if (fs.existsSync(SERVERS_DIR)) {
    const knownDirs = new Set(appData.servers.map(s => s.installDir).filter(Boolean));
    for (const entry of fs.readdirSync(SERVERS_DIR, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const full = path.join(SERVERS_DIR, entry.name);
      if (!knownDirs.has(full)) {
        result.orphans.push({ path: full, size: getDirSize(full) });
      }
    }
  }

  // Leftover temp/zip files
  const scanForTemp = (dir, depth = 0) => {
    if (depth > 3) return;
    try {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isFile() && (entry.name.endsWith('.zip') || entry.name.endsWith('.tmp') || entry.name === 'forge-installer.jar')) {
          result.tempFiles.push({ path: full, size: fs.statSync(full).size });
        } else if (entry.isDirectory()) {
          scanForTemp(full, depth + 1);
        }
      }
    } catch(e) {}
  };
  scanForTemp(USER_DATA);

  // SteamCMD size
  result.steamCmd = fs.existsSync(STEAMCMD_DIR) ? getDirSize(STEAMCMD_DIR) : 0;

  result.totalBytes = result.servers.reduce((a, s) => a + s.totalSize, 0)
    + result.orphans.reduce((a, o) => a + o.size, 0)
    + result.tempFiles.reduce((a, t) => a + t.size, 0)
    + result.steamCmd;

  return result;
});

ipcMain.handle('clean-temp-files', () => {
  let freed = 0;
  // Remove leftover zips and temp files inside app data
  const scanForTemp = (dir, depth = 0) => {
    if (depth > 3) return;
    try {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isFile() && (entry.name.endsWith('.zip') || entry.name.endsWith('.tmp') || entry.name === 'forge-installer.jar')) {
          try { freed += fs.statSync(full).size; fs.unlinkSync(full); } catch(e) {}
        } else if (entry.isDirectory()) {
          scanForTemp(full, depth + 1);
        }
      }
    } catch(e) {}
  };
  scanForTemp(USER_DATA);
  return { ok: true, freed };
});

ipcMain.handle('clean-orphans', () => {
  let freed = 0;
  if (!fs.existsSync(SERVERS_DIR)) return { ok: true, freed };
  const knownDirs = new Set(appData.servers.map(s => s.installDir).filter(Boolean));
  for (const entry of fs.readdirSync(SERVERS_DIR, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const full = path.join(SERVERS_DIR, entry.name);
    if (!knownDirs.has(full)) {
      try { freed += getDirSize(full); fs.rmSync(full, { recursive: true, force: true }); } catch(e) {}
    }
  }
  return { ok: true, freed };
});

ipcMain.handle('clean-java', (e, serverId) => {
  const server = appData.servers.find(s => s.id === serverId);
  if (!server) return { ok: false };
  const javaDir = path.join(server.installDir, '_java');
  let freed = 0;
  if (fs.existsSync(javaDir)) {
    freed = getDirSize(javaDir);
    try { fs.rmSync(javaDir, { recursive: true, force: true }); } catch(e) {}
  }
  // Clear cached java path
  server.javaExe = null;
  saveData();
  return { ok: true, freed };
});

ipcMain.handle('clean-steamcmd', () => {
  let freed = 0;
  if (fs.existsSync(STEAMCMD_DIR)) {
    freed = getDirSize(STEAMCMD_DIR);
    try { fs.rmSync(STEAMCMD_DIR, { recursive: true, force: true }); } catch(e) {}
    fs.mkdirSync(STEAMCMD_DIR, { recursive: true });
  }
  return { ok: true, freed };
});

ipcMain.handle('open-data-folder', () => {
  require('electron').shell.openPath(USER_DATA);
});

function getDirSize(dir) {
  if (!dir || !fs.existsSync(dir)) return 0;
  let total = 0;
  try {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isFile()) {
        try { total += fs.statSync(full).size; } catch(e) {}
      } else if (entry.isDirectory()) {
        total += getDirSize(full);
      }
    }
  } catch(e) {}
  return total;
}

// ── Java check IPC ───────────────────────────────────────────────────────────
ipcMain.handle('check-java', async (e, opts) => {
  // Tolerate a bare id as well as { serverId, mcVersion } — older renderers sent one.
  const { serverId, mcVersion } = (typeof opts === 'string' ? { serverId: opts } : (opts || {}));
  const server = serverId ? appData.servers.find(s => s.id === serverId) : null;
  const required = getRequiredJavaVersion(mcVersion || server?.mcVersion);
  // Check server-local Java. Report what it actually is, not what we wish it were:
  // a mismatch here is why a modded server refuses to start.
  if (server?.javaExe && fs.existsSync(server.javaExe)) {
    const have = await javaMajorOf(server.javaExe);
    return { ok: have === required, found: true, exe: server.javaExe, version: have, required, local: true };
  }
  // Check system Java
  const sys = await getSystemJava(required);
  return { ok: !!sys, found: !!sys, exe: sys, version: sys ? required : null, required, local: false };
});

// ── START / STOP ──────────────────────────────────────────────────────────────
// ── Live log tailing: for games that write to log files instead of stdout ─────
const logTailers = {}; // serverId -> { path, watcher, position, interval }

function getGameLogPath(server) {
  if (!server || !server.installDir) return null;
  switch (server.game) {
    case 'Palworld':
      // Palworld log location — most recent per-run log
      return findLatestLog(path.join(server.installDir, 'Pal', 'Saved', 'Logs'), '.log');
    case 'Ark: Survival Evolved':
    case 'Ark: Survival Ascended':
      return findLatestLog(path.join(server.installDir, 'ShooterGame', 'Saved', 'Logs'), '.log');
    case 'V Rising':
      return findLatestLog(path.join(server.installDir, 'logs'), '.log');
    case 'Satisfactory':
      return findLatestLog(path.join(server.installDir, 'FactoryGame', 'Saved', 'Logs'), '.log');
    case '7 Days to Die':
      return findLatestLog(server.installDir, 'output_log__*.txt');
    case 'Enshrouded':
      return findLatestLog(path.join(server.installDir, 'logs'), '.log');
    case 'Arma 3':
      // -profiles=profiles puts the .rpt (Arma's real console log) here.
      return findLatestLog(path.join(server.installDir, 'profiles'), '.rpt');
    default:
      return null;
  }
}

function findLatestLog(dir, extOrPattern) {
  try {
    if (!fs.existsSync(dir)) return null;
    const entries = fs.readdirSync(dir);
    const matches = entries.filter(f => extOrPattern.includes('*')
      ? new RegExp('^' + extOrPattern.replace(/\./g,'\\.').replace(/\*/g,'.*') + '$').test(f)
      : f.endsWith(extOrPattern));
    if (matches.length === 0) return null;
    // Return the most recently modified file
    const withStats = matches.map(f => {
      const full = path.join(dir, f);
      try { return { full, mtime: fs.statSync(full).mtimeMs }; } catch(e) { return null; }
    }).filter(Boolean);
    withStats.sort((a, b) => b.mtime - a.mtime);
    return withStats[0]?.full || null;
  } catch(e) { return null; }
}

function startLogTailer(serverId, server) {
  // Wait briefly for the game to create its log file, then start tailing
  setTimeout(() => {
    const logPath = getGameLogPath(server);
    if (!logPath || !fs.existsSync(logPath)) {
      log(serverId, 'dim', `(no log file to tail for ${server.game})`);
      return;
    }
    log(serverId, 'dim', `📄 Tailing log: ${path.basename(logPath)}`);

    let position = 0;
    // Skip existing content so we only see new lines (game just started)
    try { position = fs.statSync(logPath).size; } catch(e) {}

    const readNew = () => {
      try {
        const stat = fs.statSync(logPath);
        if (stat.size < position) position = 0; // log rotated
        if (stat.size === position) return;
        const stream = fs.createReadStream(logPath, { start: position, end: stat.size, encoding: 'utf8' });
        let buffer = '';
        stream.on('data', chunk => { buffer += chunk; });
        stream.on('end', () => {
          const lines = buffer.split(/\r?\n/).filter(l => l.trim());
          for (const line of lines) {
            // Filter out overly noisy Unreal frame-timing lines
            if (/LogRHI:|LogSlate:|LogEditor:|LogInit:.*OS: Windows/.test(line)) continue;
            // Ark: Survival Ascended floods the log with GameAnalytics SDK telemetry — hide it.
            if (/GameAnalytics/i.test(line)) continue;
            // Hide the automatic RCON ShowPlayers poll (runs every 20s for player counts)
            if (/executed the command\.?\s*ShowPlayers/i.test(line)) continue;
            // Suppress the /list poll output (still parse it for names)
            if (/There are \d+ of a max(imum)? of \d+ players online/i.test(line)) { parsePlayerEvent(serverId, line); continue; }
            // Minecraft health/position poll replies: parse (health + map coords), don't show
            if (parseMinecraftEntityData(serverId, line)) continue;
            if (/^No entity was found$/i.test(line.replace(/^.*?\]:\s*/, '').trim())) continue;
            log(serverId, classifyLine(line), line);
            parsePlayerEvent(serverId, line);
          }
          position = stat.size;
        });
      } catch(e) {}
    };

    const interval = setInterval(readNew, 1000);
    logTailers[serverId] = { path: logPath, position, interval };
  }, 2000);
}

function stopLogTailer(serverId) {
  const t = logTailers[serverId];
  if (!t) return;
  clearInterval(t.interval);
  delete logTailers[serverId];
}

async function startServerById(id) {
  const server = appData.servers.find(s=>s.id===id);
  if (!server)             return { ok:false, error:'Server not found' };
  if (serverProcesses[id]) return { ok:false, error:'Already running' };

  // Port conflict detection — check if another running server uses this port
  const conflict = appData.servers.find(s =>
    s.id !== id &&
    s.port === server.port &&
    serverProcesses[s.id]
  );
  if (conflict) {
    return { ok:false, error:`Port ${server.port} is already in use by "${conflict.name}". Change the port in Server Config before starting.` };
  }

  // Sync user's name and port to per-game config files (in case they changed after install)
  syncServerConfig(id, server, /* isInstall */ false);

  // Palworld: make sure RCON is enabled with a known admin password so we can
  // gracefully shut it down and read live player counts.
  if (server.game === 'Palworld') configurePalworldRcon(server);
  if (server.game === 'Ark: Survival Ascended') configureArkRcon(server);

  const def = GAME_DEFS[server.game];
  let exe, args;
  let spawnEnv = null;      // custom env (used to put bundled Java on PATH for Forge run scripts)
  let forceShell = false;   // run through a shell (used for .bat/.sh launch scripts)
  let cwdOverride = null;   // override working dir (tModLoader runs from the launcher's dir)

  // Steam servers need the VC++ runtime to launch; ensure it's present before
  // starting (covers imported/copied servers that never ran through the installer).
  if (def?.type === 'steam' || def?.type === 'steam_auth') {
    try { await ensureVCRedist(id); } catch(e) {}
  }

  if (def?.type === 'minecraft' || def?.useJava) {
    let javaExe;
    try {
      javaExe = await ensureJava(id, server.mcVersion);
    } catch(err) {
      return { ok:false, error:`Java setup failed: ${err.message}` };
    }
    let mcExec = server.execPath || path.join(server.installDir, 'server.jar');
    // Servers installed before the execPath fix recorded a server.jar that Forge and
    // NeoForge never produce. Re-resolve rather than fail, so they heal on next start.
    if (!fs.existsSync(mcExec)) {
      const runScript = ['run.bat', 'run.sh']
        .map(f => path.join(server.installDir, f))
        .find(f => fs.existsSync(f));
      const resolved = ((server.mcType === 'forge' || server.mcType === 'neoforge') && runScript)
        || findMinecraftJar(server.installDir) || runScript;
      if (resolved) {
        mcExec = resolved;
        server.execPath = resolved;
        server.useShell = /\.(bat|cmd|sh)$/i.test(resolved);
        saveData();
        log(id, 'dim', 'Launch target repaired: ' + path.basename(resolved));
      }
    }
    if (/\.(bat|cmd|sh)$/i.test(mcExec)) {
      // Modern Forge / NeoForge (1.17+): no runnable jar — they launch via a
      // run script that invokes `java` with @args files. Run the script itself.
      exe = mcExec;
      args = ['nogui'];
      forceShell = true;
      // Put the Java we picked first on PATH so run.bat doesn't fall back to a
      // system JDK of the wrong major. (When getSystemJava supplied a bare
      // "java", there is no directory to prepend — it is already on PATH.)
      const javaDir = javaExe.includes(path.sep) ? path.dirname(javaExe) : null;
      spawnEnv = javaDir
        ? { ...process.env, PATH: javaDir + path.delimiter + (process.env.PATH || '') }
        : { ...process.env };
      log(id, 'dim', `Forge/NeoForge launch script detected — using Java ${getRequiredJavaVersion(server.mcVersion)}`);
      // run.bat takes its heap from user_jvm_args.txt, not from our args, so
      // keep that file in step with the allocation on every start.
      if (Number.isFinite(server.ramMb)) {
        try { writeJvmArgsRam(server, server.ramMb); }
        catch (err) { log(id, 'warn', `Could not set the memory limit: ${err.message}`); }
      }
    } else {
      exe = javaExe;
      // The heap the user allocated for this server (see serverRamInfo).
      const heapMb = serverRamInfo(server).mb;
      args = [`-Xmx${heapMb}M`, `-Xms${Math.min(512, heapMb)}M`, '-jar', mcExec, 'nogui'];
    }
  } else if (server.game === 'Terraria' && server.terrariaType === 'tmodloader') {
    // Launch the .NET server DIRECTLY (dotnet tModLoader.dll) instead of the
    // start-tModLoaderServer.bat → busybox → sh chain, which spawns its own console
    // window. Running dotnet directly pipes stdout/stderr/stdin into Omnex (console,
    // commands, and graceful "exit" on stop all work) with no window.
    // The tML files live next to the launcher (may be a subfolder), so anchor there.
    const tmlDir = (server.execPath && /start-tModLoaderServer\.bat$/i.test(server.execPath))
      ? path.dirname(server.execPath) : server.installDir;
    // Locate tModLoader.dll (usually next to the launcher; search as a backstop).
    let dll = path.join(tmlDir, 'tModLoader.dll');
    if (!fs.existsSync(dll)) { const f = findFileRecursive(server.installDir, 'tModLoader.dll', 4); if (f) dll = f; }
    const dllDir = path.dirname(dll);
    // Find a .NET runtime: bundled → common install dirs → PATH. (Omnex runs elevated,
    // so `where dotnet` can miss a per-user install — check the standard dirs too.)
    let dotnetPath = findExe(tmlDir, 'dotnet.exe');
    if (!dotnetPath) {
      const cands = [
        process.env.ProgramW6432 && path.join(process.env.ProgramW6432, 'dotnet', 'dotnet.exe'),
        process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'dotnet', 'dotnet.exe'),
        process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'], 'dotnet', 'dotnet.exe'),
        process.env.USERPROFILE && path.join(process.env.USERPROFILE, '.dotnet', 'dotnet.exe'),
        'C:\\Program Files\\dotnet\\dotnet.exe',
      ].filter(Boolean);
      dotnetPath = cands.find(p => { try { return fs.existsSync(p); } catch (e) { return false; } }) || null;
    }
    if (!dotnetPath) {
      try { const out = require('child_process').execSync('where dotnet', { encoding: 'utf8' }); dotnetPath = out.split(/\r?\n/).map(l => l.trim()).find(l => /dotnet\.exe$/i.test(l)) || null; } catch (e) {}
    }
    log(id, 'info', `tModLoader: dotnet=${dotnetPath || 'NOT FOUND'} · tModLoader.dll=${fs.existsSync(dll) ? 'found' : 'MISSING'}`);
    if (dotnetPath && fs.existsSync(dll)) {
      exe  = dotnetPath;
      args = ['tModLoader.dll', '-server', '-config', path.join(server.installDir, 'serverconfig.txt'), '-nosteam', '-tmlsavedirectory', server.installDir];
      spawnEnv = { ...process.env, DOTNET_ROLL_FORWARD: 'Disable' };
      cwdOverride = dllDir;
      log(id, 'dim', 'Launching tModLoader in-app (dotnet) — no separate window');
    } else {
      // Fallback: the launcher script (opens its own console window).
      exe  = server.execPath || findExe(server.installDir, 'start-tModLoaderServer.bat');
      args = ['-config', path.join(server.installDir, 'serverconfig.txt'), '-nosteam', '-tmlsavedirectory', server.installDir];
      forceShell = true;
      log(id, 'warn', dotnetPath ? 'tModLoader.dll not found — using the launcher script (separate window)' : '.NET runtime not found — using the launcher script (separate window)');
    }
  } else if (server.game === 'Satisfactory') {
    // FactoryServer.exe is only a launcher — it spawns the real server,
    // FactoryServer-Win64-Shipping-Cmd.exe, in its OWN console window, so windowsHide
    // on the launcher can't suppress it. Launch that shipping binary directly (with the
    // project name as its first arg) so windowsHide hides the window and Omnex owns the
    // process (Stop kills it directly). The engine still writes FactoryGame.log, which
    // Omnex tails for console output either way — resolved fresh each launch so it works
    // regardless of what execPath was saved as.
    const shipExe = findExe(server.installDir, 'FactoryServer-Win64-Shipping-Cmd.exe');
    const satPort = server.port || 15777;
    const baseArgs = server.args ? server.args.split(' ').filter(Boolean) : [`-Port=${satPort}`];
    if (shipExe) {
      exe  = shipExe;
      args = ['FactoryGame', '-unattended', ...baseArgs];
    } else {
      // Fallback: the launcher (its child console window will still appear).
      exe  = server.execPath || findExe(server.installDir, 'FactoryServer.exe');
      args = baseArgs;
      log(id, 'warn', 'FactoryServer-Win64-Shipping-Cmd.exe not found — using the launcher; a separate console window may appear.');
    }
  } else if (server.game === 'FiveM') {
    // FXServer runs from server-data (resources resolve relative to cwd) and reads
    // server.cfg. Regenerate the cfg first so config/port/name edits take effect.
    try { syncServerConfig(id, server, false); } catch (e) {}
    // If this server uses Omnex's managed database, bring MariaDB up first so the
    // framework can connect the moment FXServer starts — no XAMPP needed.
    if (server.fivemManagedDb) {
      try { await startMariadb(id); } catch (e) { log(id, 'warn', `Managed MariaDB failed to start: ${e.message} — the framework may error until the DB is up.`); }
    }
    exe  = server.execPath || findExe(path.join(server.installDir, 'server'), 'FXServer.exe') || findExe(server.installDir, 'FXServer.exe');
    args = ['+exec', 'server.cfg'];
    cwdOverride = fivemDataDir(server);
    if (!String(server.licenseKey || '').trim()) log(id, 'warn', 'No Cfx.re license key set (Config → License Key). FiveM won\'t start without one — get a free one at https://keymaster.fivem.net');
  } else if (server.useShell) {
    exe  = server.execPath;
    args = [];
  } else {
    exe  = server.execPath;
    args = server.args ? server.args.split(' ').filter(Boolean) : (def?.startArgs ? def.startArgs(server.installDir, server) : []);
    if (/\.(bat|cmd|sh)$/i.test(exe || '')) forceShell = true; // launch scripts (e.g. tModLoader) need a shell
  }

  // Palworld migration: PalServer.exe is a launcher that spawns a child console.
  // Re-target to the actual binary so windowsHide works and Stop can kill it directly.
  if (server.game === 'Palworld' && exe && exe.toLowerCase().endsWith('palserver.exe')) {
    const realExe = findExe(server.installDir, 'PalServer-Win64-Shipping-Cmd.exe');
    if (realExe) {
      log(id, 'dim', `Using ${path.basename(realExe)} directly (bypasses launcher)`);
      exe = realExe;
      server.execPath = realExe;
      saveData();
    }
  }

  if (!exe) return { ok:false, error:'No executable found. Try reinstalling.' };

  log(id, 'info', `▶ Starting ${server.name}...`);
  log(id, 'dim', `Executable: ${path.basename(exe)}`);
  log(id, 'dim', `Working dir: ${server.installDir}`);
  if (args && args.length) {
    // Redact potential passwords from displayed args
    const safeArgs = args.map(a => /pass(word)?[=]/i.test(a) ? a.replace(/=[^\s]+/, '=***') : a);
    log(id, 'dim', `Args: ${safeArgs.join(' ')}`);
  }

  try {
    const spawnOpts = { cwd: cwdOverride || server.installDir, shell: !!server.useShell || forceShell, windowsHide: true };
    if (spawnEnv) spawnOpts.env = spawnEnv;
    const proc = spawn(exe, args, spawnOpts);
    serverProcesses[id] = proc;
    // Persist the PID so a later Omnex session (after a restart/update/crash) can
    // find and clean up this process instead of leaving it orphaned and joinable.
    server.pid = proc.pid;
    saveData();
    // Tell the UI it's online so any start path updates the status — including
    // scheduler-driven restarts, which don't go through the renderer's Start button.
    setStatus(id, 'online');
    logEvent(id, 'START', `${server.name} started (PID ${proc.pid})`);
    log(id, 'success', `✔ Process spawned (PID: ${proc.pid})`);
    notify('start', {
      serverId: id,
      title: `▶ ${server.name} started`,
      body: `${server.name} is now running.`,
      fields: [
        { name: 'Server', value: server.name, inline: true },
        { name: 'Game', value: server.game || 'Unknown', inline: true },
        { name: 'Port', value: String(server.port || '—'), inline: true },
      ],
    });

    // Some games (Palworld, Ark, other Unreal titles) don't emit useful stdout — they log to files.
    // Tail those log files so their output shows up in the Live Console.
    startLogTailer(id, server);
    proc.stdout.on('data', d => {
      d.toString().split(/\r?\n/).filter(l=>l.trim()).forEach(l => {
        // Terraria/tModLoader world generation prints one line per 0.1% ("21.6% -
        // Adding more grass - 55.0%"), flooding the console with thousands of lines.
        // Collapse it into a single updating progress bar (same as download bars).
        const wg = l.match(/^\s*(\d+(?:\.\d+)?)%\s*-\s*(.+?)\s*-\s*(\d+(?:\.\d+)?)%\s*$/);
        if (wg && server.game === 'Terraria') {
          const pct = Math.max(0, Math.min(100, parseFloat(wg[1])));
          const filled = Math.floor(pct / 5);
          emit('console-progress', { serverId: id, text: `🌍  Generating world  [${'█'.repeat(filled)}${'░'.repeat(20 - filled)}] ${wg[1]}%  ·  ${wg[2]}` });
          return;
        }
        // Suppress /list command output from flooding the console
        if (/There are \d+ of a max(imum)? of \d+ players online/i.test(l)) {
          parsePlayerEvent(id, l); // still parse for player names
          return; // but don't show in console
        }
        // Hide the automatic RCON ShowPlayers poll (runs every 20s for player counts)
        if (/executed the command\.?\s*ShowPlayers/i.test(l)) return;
        // Ark: Survival Ascended spews GameAnalytics SDK telemetry to stdout
        // (Info/Debug/Warning + "Add DESIGN event" dino kills) — hide the flood.
        if (/GameAnalytics/i.test(l)) return;
        // Hide the Minecraft health/position poll replies (parse them, don't show)
        if (parseMinecraftEntityData(id, l)) return;
        if (/^No entity was found$/i.test(l.replace(/^.*?\]:\s*/, '').trim())) return;
        log(id, classifyLine(l), l);
        parsePlayerEvent(id, l);
      });
    });
    proc.stderr.on('data', d => {
      d.toString().split(/\r?\n/).filter(l=>l.trim()).forEach(l => {
        if (/There are \d+ of a max(imum)? of \d+ players online/i.test(l)) {
          parsePlayerEvent(id, l);
          return;
        }
        if (/executed the command\.?\s*ShowPlayers/i.test(l)) return;
        // Ark: Survival Ascended GameAnalytics SDK telemetry (also hits stderr) — hide it.
        if (/GameAnalytics/i.test(l)) return;
        // Minecraft/Java often logs to stderr — parse+hide the health/position
        // poll replies here too, and classify by content (not force everything warn).
        if (parseMinecraftEntityData(id, l)) return;
        if (/^No entity was found$/i.test(l.replace(/^.*?\]:\s*/, '').trim())) return;
        log(id, classifyLine(l), l);
        parsePlayerEvent(id, l);
      });
    });
    let startTime = Date.now();
    if (mainWindow) updateTaskbarBadge();
    proc.on('close', code => {
      delete serverProcesses[id];
      delete _lastPlayerCount[id]; delete _leaveWindow[id];
      const uptime = Math.round((Date.now() - startTime) / 1000);
      const intentional = proc._omnexIntentionalStop;
      // A server that stops when nobody asked it to is worth explaining
      // whatever exit code it used. Minecraft in particular prints "you need to
      // agree to the EULA" and then exits 0, which is a clean exit by the
      // letter and a failed start by any other measure.
      const diag = intentional ? null : diagnoseCrash(server, crashEvidence(server, id), code);
      const reportDiagnosis = () => {
        if (!diag) return false;
        log(id, 'error', `✖ ${diag.title}`);
        log(id, 'warn', diag.detail);
        logEvent(id, 'CRASH', `${diag.id}: ${diag.title}`);
        const srv = appData.servers.find(s => s.id === id);
        if (srv) { srv.lastCrash = { ...diag, at: Date.now(), uptime }; saveData(); }
        emit('crash-diagnosis', { serverId: id, ...diag });
        return true;
      };
      if (code !== 0 && code !== null && !intentional) {
        // Crash detection — distinguish crash from intentional stop
        const isCrash = uptime < 30; // ran for less than 30 seconds = likely crash
        logEvent(id, 'CRASH', `exited with code ${code} after ${uptime}s`);
        log(id, 'error', `⚠ Server stopped unexpectedly (exit code ${code})`);
        // Say what actually went wrong, rather than listing what it might have
        // been. The rules read this server's own output, so this runs whether
        // the server died on boot or hours in — running out of memory, in
        // particular, is something a server does after a long and happy run.
        if (!isCrash) log(id, 'warn', `Server ran for ${uptime}s then exited with code ${code}.`);
        if (reportDiagnosis()) {
          // handled
        } else if (isCrash) {
          log(id, 'error', `Server crashed after only ${uptime}s. Check the logs above for errors.`);
          log(id, 'warn',  'Common causes: wrong Java version, corrupted world, missing mods, port in use.');
        }
        emit('server-crashed', { serverId:id, code, uptime, isCrash });
        notify('crash', {
          serverId: id,
          title: `⚠ ${server.name} crashed`,
          body: `${server.name} stopped unexpectedly after ${uptime}s (exit code ${code}).`,
          urgency: 'critical',
          fields: [
            { name: 'Server', value: server.name, inline: true },
            { name: 'Game', value: server.game || 'Unknown', inline: true },
            { name: 'Exit code', value: String(code), inline: true },
          ],
        });
      } else {
        // Clean or intentional shutdown — but an exit code of 0 is not proof
        // the server did what was asked. If the doctor recognises a failure in
        // its output, say so rather than calling it a clean stop.
        if (!intentional && reportDiagnosis()) {
          log(id, 'error', '⚠ The server shut itself down before it finished starting.');
        }
        logEvent(id, 'STOP', `stopped cleanly after ${uptime}s (code ${code == null ? 'n/a' : code})`);
        notify('stop', {
          serverId: id,
          title: `⏹ ${server.name} stopped`,
          body: `${server.name} has shut down.`,
          fields: [
            { name: 'Server', value: server.name, inline: true },
            { name: 'Game', value: server.game || 'Unknown', inline: true },
          ],
        });
      }
      // Clear player list + persisted PID on stop
      const stoppedSrv = appData.servers.find(s => s.id === id);
      if (stoppedSrv) { stoppedSrv.players = []; stoppedSrv.pid = null; stoppedSrv.startedAt = null; saveData(); }
      trackPlayers(id, []); // close out any open sessions when the server stops
      emit('players-updated', { serverId: id, players: [] });
      emit('server-stopped', { serverId:id, code });
      // Managed MariaDB: if this was a FiveM server and no other FiveM server that
      // uses the managed DB is still running, shut MariaDB down (ref-counted).
      if (server.game === 'FiveM') { try { maybeStopMariadb(id); } catch (e) {} }
      stopLogTailer(id);
      updateTaskbarBadge();
    });
    proc.on('error', err => {
      delete serverProcesses[id];
      const es = appData.servers.find(s => s.id === id);
      if (es) { es.startedAt = null; es.pid = null; saveData(); }
      log(id, 'error', `Failed to start process: ${err.message}`);
      if (err.code === 'ENOENT') log(id, 'warn', 'Executable not found - try reinstalling the server.');
      emit('server-stopped', { serverId:id, code:1 });
      stopLogTailer(id);
    });
    // Watch server.properties for changes and notify renderer
    const propsPath = path.join(server.installDir, 'server.properties');
    if (fs.existsSync(propsPath)) {
      let watchDebounce;
      const watcher = fs.watch(propsPath, () => {
        clearTimeout(watchDebounce);
        watchDebounce = setTimeout(() => {
          emit('server-config-changed', { serverId: id });
        }, 500);
      });
      proc.on('close', () => { try { watcher.close(); } catch(e) {} });
    }

    return { ok:true };
  } catch(err) { return { ok:false, error:err.message }; }
}

ipcMain.handle('start-server', async (e, id) => startServerById(id));

ipcMain.handle('stop-server',   async (e,id) => killServer(id));
ipcMain.handle('send-command',  async (e,{id,command}) => {
  const server = appData.servers.find(s => s.id === id);
  const proc = serverProcesses[id];
  if (!proc) return { ok:false, error:'Not running' };
  // Palworld/ASA don't read stdin — route console commands through RCON and echo
  // the response (e.g. Info, ShowPlayers/ListPlayers, Save, Broadcast <msg>).
  if (server && server.rconPassword && (server.game === 'Palworld' || server.game === 'Ark: Survival Ascended')) {
    const res = await rconCommand('127.0.0.1', server.rconPort || 25575, server.rconPassword, command);
    if (res === null) return { ok:false, error:'RCON command failed (is RCON up? restart the server once)' };
    log(id, 'dim', `[RCON] ${String(res).trim() || '(ok)'}`);
    return { ok:true };
  }
  try { proc.stdin.write(command+'\n'); return { ok:true }; } catch(e) { return { ok:false, error:e.message }; }
});

// Palworld: broadcast a message to all players. Prefers the REST API /announce
// (handles spaces), falls back to RCON Broadcast (which needs underscores).
ipcMain.handle('palworld-broadcast', async (e, { serverId, message }) => {
  const server = appData.servers.find(s => s.id === serverId);
  if (!server || server.game !== 'Palworld') return { ok: false, error: 'Not a Palworld server' };
  if (!serverProcesses[serverId]) return { ok: false, error: 'Server is not running' };
  const msg = String(message || '').trim();
  if (!msg) return { ok: false, error: 'Empty message' };
  const rest = await palworldRest(server, 'POST', 'announce', { message: msg });
  if (rest !== null) { log(serverId, 'info', `[Broadcast] ${msg}`); return { ok: true }; }
  // Fallback: RCON Broadcast (Palworld splits on spaces, so send underscores).
  const res = await rconCommand('127.0.0.1', server.rconPort || 25575, server.rconPassword, `Broadcast ${msg.replace(/\s+/g, '_')}`);
  if (res === null) return { ok: false, error: 'Broadcast failed (is the server fully started?)' };
  log(serverId, 'info', `[Broadcast] ${msg}`);
  return { ok: true };
});

// Ark: Survival Ascended — send a chat message to all players via RCON ServerChat.
ipcMain.handle('ark-chat-send', async (e, { serverId, message }) => {
  const server = appData.servers.find(s => s.id === serverId);
  if (!server || server.game !== 'Ark: Survival Ascended') return { ok: false, error: 'Not an ASA server' };
  if (!serverProcesses[serverId] || !server.rconPassword) return { ok: false, error: 'Server not running' };
  const msg = String(message || '').trim();
  if (!msg) return { ok: false, error: 'Empty message' };
  const res = await rconCommand('127.0.0.1', server.rconPort || 27020, server.rconPassword, `ServerChat ${msg}`);
  if (res === null) return { ok: false, error: 'Chat send failed (is the server fully started?)' };
  return { ok: true };
});

// ── Ark: Survival Ascended mods (CurseForge) ────────────────────────────────────
// Mods are CurseForge project IDs added to -mods= (the server auto-downloads them).
// Managing the list is keyless; browsing/search + resolving links needs the user's
// own CurseForge API key (api.curseforge.com requires one, can't be shipped in-app).
const CF_ASA_GAME_ID = 83374; // CurseForge gameId for Ark: Survival Ascended
function cfApi(pathQ) {
  return new Promise((resolve, reject) => {
    const key = String(appSettings.curseforgeApiKey || '').trim();
    if (!key) return reject(new Error('no-key'));
    let settled = false;
    const done = (fn) => { if (settled) return; settled = true; fn(); };
    const req = https.request({ host: 'api.curseforge.com', path: pathQ, method: 'GET', headers: { 'x-api-key': key, 'Accept': 'application/json' } }, res => {
      let b = ''; res.on('data', d => b += d);
      res.on('end', () => done(() => {
        if (res.statusCode >= 200 && res.statusCode < 300) { try { resolve(JSON.parse(b)); } catch (e) { reject(new Error('Bad response from CurseForge')); } }
        else if (res.statusCode === 401 || res.statusCode === 403) reject(new Error('Invalid CurseForge API key'));
        else reject(new Error('CurseForge HTTP ' + res.statusCode));
      }));
    });
    req.setTimeout(9000, () => req.destroy(new Error('CurseForge request timed out')));
    req.on('error', err => done(() => reject(err)));
    req.end();
  });
}
function parseCfInput(input) {
  const s = String(input || '').trim();
  if (/^\d{2,10}$/.test(s)) return { id: s };
  const m = s.match(/curseforge\.com\/ark-survival-ascended\/mods\/([^/?#]+)/i);
  if (m) return { slug: m[1] };
  if (/^[a-z0-9][a-z0-9-]*$/i.test(s)) return { slug: s };
  return {};
}
ipcMain.handle('ark-list-mods', (e, serverId) => {
  const s = appData.servers.find(x => x.id === serverId);
  return { mods: (s && s.arkMods) || [], hasKey: !!String(appSettings.curseforgeApiKey || '').trim() };
});
ipcMain.handle('ark-add-mod', async (e, { serverId, input }) => {
  const s = appData.servers.find(x => x.id === serverId);
  if (!s || s.game !== 'Ark: Survival Ascended') return { ok: false, error: 'Not an ASA server' };
  let { id, slug } = parseCfInput(input);
  let name = '', url = '';
  if (!id && slug) {
    if (!String(appSettings.curseforgeApiKey || '').trim())
      return { ok: false, error: 'To add by link, set a CurseForge API key (Browse tab). Or paste the numeric Project ID from the mod page.' };
    try { const r = await cfApi(`/v1/mods/search?gameId=${CF_ASA_GAME_ID}&slug=${encodeURIComponent(slug)}`); const mod = (r.data || [])[0]; if (mod) { id = String(mod.id); name = mod.name; url = (mod.links && mod.links.websiteUrl) || ''; } } catch (err) { return { ok: false, error: err.message }; }
    if (!id) return { ok: false, error: 'Could not find that mod on CurseForge.' };
  }
  if (!id) return { ok: false, error: 'Enter a CurseForge Project ID (number) or mod link.' };
  if ((!name || !url) && String(appSettings.curseforgeApiKey || '').trim()) { try { const r = await cfApi(`/v1/mods/${id}`); if (r.data) { name = name || r.data.name; url = url || (r.data.links && r.data.links.websiteUrl) || ''; } } catch (e) {} }
  s.arkMods = s.arkMods || [];
  if (s.arkMods.some(m => m.id === id)) return { ok: false, error: 'That mod is already added.' };
  s.arkMods.push({ id, name: name || ('Mod ' + id), enabled: true, url: url || '' });
  saveData();
  return { ok: true, mods: s.arkMods, name: name || id };
});
ipcMain.handle('ark-remove-mod', (e, { serverId, id }) => {
  const s = appData.servers.find(x => x.id === serverId);
  if (!s) return { ok: false, error: 'Server not found' };
  s.arkMods = (s.arkMods || []).filter(m => m.id !== id); saveData();
  return { ok: true, mods: s.arkMods };
});
ipcMain.handle('ark-toggle-mod', (e, { serverId, id, enabled }) => {
  const s = appData.servers.find(x => x.id === serverId);
  if (!s) return { ok: false, error: 'Server not found' };
  const m = (s.arkMods || []).find(m => m.id === id); if (m) m.enabled = !!enabled; saveData();
  return { ok: true, mods: s.arkMods };
});
ipcMain.handle('ark-move-mod', (e, { serverId, id, dir }) => {
  const s = appData.servers.find(x => x.id === serverId);
  if (!s || !s.arkMods) return { ok: false, error: 'Server not found' };
  const i = s.arkMods.findIndex(m => m.id === id);
  const j = i + (dir === 'up' ? -1 : 1);
  if (i > -1 && j >= 0 && j < s.arkMods.length) { const t = s.arkMods[i]; s.arkMods[i] = s.arkMods[j]; s.arkMods[j] = t; saveData(); }
  return { ok: true, mods: s.arkMods };
});
ipcMain.handle('curseforge-search', async (e, { query = '', index = 0 } = {}) => {
  try {
    const q = String(query || '').trim();
    const pageSize = 40;
    const idx = Math.max(0, Number(index) || 0);
    const params = `gameId=${CF_ASA_GAME_ID}&pageSize=${pageSize}&index=${idx}&sortField=${q ? 1 : 2}&sortOrder=desc${q ? `&searchFilter=${encodeURIComponent(q)}` : ''}`;
    const r = await cfApi(`/v1/mods/search?${params}`);
    const mods = (r.data || []).map(m => ({
      id: String(m.id), name: m.name || '', summary: m.summary || '',
      logo: (m.logo && m.logo.thumbnailUrl) || (m.logo && m.logo.url) || '',
      downloads: m.downloadCount || 0, author: (m.authors && m.authors[0] && m.authors[0].name) || '',
    }));
    // CurseForge caps index+pageSize at 10000; also stop when a short page comes back.
    const pg = r.pagination || {};
    const total = Math.min(pg.totalCount || 0, 10000);
    const hasMore = mods.length === pageSize && (idx + pageSize) < total && (idx + pageSize) < 10000;
    return { ok: true, mods, index: idx, hasMore };
  } catch (err) {
    const code = err.message === 'no-key' ? 'no-key' : /invalid/i.test(err.message) ? 'bad-key' : err.message;
    return { ok: false, error: code };
  }
});

// Full details for one mod (for the Browse detail view): metadata + rendered
// HTML description. Best-effort; description fetched from the dedicated endpoint.
ipcMain.handle('curseforge-mod', async (e, id) => {
  try {
    const r = await cfApi(`/v1/mods/${encodeURIComponent(String(id))}`);
    const m = r.data || {};
    let description = '';
    try { const d = await cfApi(`/v1/mods/${encodeURIComponent(String(id))}/description`); description = (d && d.data) || ''; } catch (e2) {}
    return {
      ok: true,
      mod: {
        id: String(m.id || id), name: m.name || '', summary: m.summary || '',
        logo: (m.logo && m.logo.url) || (m.logo && m.logo.thumbnailUrl) || '',
        downloads: m.downloadCount || 0,
        author: (m.authors && m.authors[0] && m.authors[0].name) || '',
        authors: (m.authors || []).map(a => a.name).filter(Boolean),
        categories: (m.categories || []).map(c => c.name).filter(Boolean),
        url: (m.links && m.links.websiteUrl) || '',
        updated: m.dateModified || '',
        screenshots: (m.screenshots || []).map(sc => sc.url || sc.thumbnailUrl).filter(Boolean),
        description,
      },
    };
  } catch (err) {
    const code = err.message === 'no-key' ? 'no-key' : /invalid/i.test(err.message) ? 'bad-key' : err.message;
    return { ok: false, error: code };
  }
});

// ── RCON (Source protocol) — graceful Palworld shutdown + live player counts ──
// Connects, authenticates, runs one command, returns the response text.
// Resolves null on any failure — RCON is best-effort and never blocks a stop.
function rconCommand(host, port, password, command, timeoutMs = 3000) {
  return new Promise(resolve => {
    if (!password) return resolve(null);
    let settled = false, authed = false, buf = Buffer.alloc(0);
    const socket = new net.Socket();
    const done = (val) => { if (settled) return; settled = true; try { socket.destroy(); } catch(e){} resolve(val); };
    const encode = (id, type, body) => {
      const b = Buffer.from(String(body), 'ascii');
      const size = 10 + b.length;                       // id(4) + type(4) + body + 2 nulls
      const pkt = Buffer.alloc(4 + size);
      pkt.writeInt32LE(size, 0); pkt.writeInt32LE(id, 4); pkt.writeInt32LE(type, 8); b.copy(pkt, 12);
      return pkt;
    };
    socket.setTimeout(timeoutMs, () => done(null));
    socket.on('error', () => done(null));
    socket.on('connect', () => socket.write(encode(1, 3, password))); // SERVERDATA_AUTH
    socket.on('data', chunk => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 4) {
        const size = buf.readInt32LE(0);
        if (size < 10 || buf.length < 4 + size) break;
        const id = buf.readInt32LE(4), type = buf.readInt32LE(8);
        const body = buf.toString('ascii', 12, 4 + size - 2);
        buf = buf.subarray(4 + size);
        if (!authed) {
          if (id === -1) return done(null);                          // auth failed
          if (type === 2) { authed = true; socket.write(encode(2, 2, command)); } // authed → exec
        } else {
          return done(body);                                          // command response
        }
      }
    });
    socket.connect(port || 25575, host || '127.0.0.1');
  });
}

// Ensure a Palworld server has RCON enabled with an admin password Omnex knows,
// so it can gracefully shut down (deregisters from the community list) and read
// player counts. Only generates an admin password if the user hasn't set one.
// Ark: Survival Ascended — ensure RCON is on with a known admin password (used for
// Activity player polling + graceful SaveWorld). Respects a user-set ServerAdminPassword.
// Ensure an ARK GameUserSettings.ini exists so the config editor has something to
// read/write and so server name / passwords / player cap actually apply. ARK is
// supposed to generate this on first launch, but doesn't always (e.g. force-killed
// before it flushes), leaving the config editor stuck on "Config file not found".
// We seed a minimal, correctly-sectioned file; ARK fills in the rest of the defaults
// on next start. Never overwrites an existing file.
function ensureArkConfig(server) {
  const iniPath = path.join(server.installDir, 'ShooterGame', 'Saved', 'Config', 'WindowsServer', 'GameUserSettings.ini');
  if (fs.existsSync(iniPath)) return iniPath;
  try {
    fs.mkdirSync(path.dirname(iniPath), { recursive: true });
    const name  = String(server.name || 'ARK Server').replace(/[\r\n]/g, ' ');
    const admin = String(server.rconPassword || '');
    const maxp  = String(server.maxPlayers || 70);
    fs.writeFileSync(iniPath, [
      '[ServerSettings]',
      `ServerAdminPassword=${admin}`,
      'ServerPassword=',
      'RCONEnabled=True',
      `RCONPort=${server.rconPort || 27020}`,
      '',
      '[SessionSettings]',
      `SessionName=${name}`,
      '',
      '[/Script/Engine.GameSession]',
      `MaxPlayers=${maxp}`,
      '',
    ].join('\r\n'));
  } catch (e) {}
  return iniPath;
}

function configureArkRcon(server) {
  const iniPath = path.join(server.installDir, 'ShooterGame', 'Saved', 'Config', 'WindowsServer', 'GameUserSettings.ini');
  let ini = null;
  try { if (fs.existsSync(iniPath)) ini = fs.readFileSync(iniPath, 'utf8'); } catch (e) {}
  let admin = server.rconPassword || '';
  if (ini) { const m = ini.match(/^ServerAdminPassword=(.*)$/m); if (m && m[1].trim()) admin = m[1].trim(); }
  if (!admin) admin = 'omnex' + Math.random().toString(36).slice(2, 10);
  server.rconPassword = admin;
  server.rconPort = server.rconPort || 27020;
  saveData();
  // If the ini exists, keep it in sync so the config editor reflects RCON (the map-URL
  // launch options already enable it either way).
  if (ini) {
    const ensure = (key, val) => {
      const re = new RegExp('^' + key + '=.*$', 'm');
      if (re.test(ini)) ini = ini.replace(re, `${key}=${val}`);
      else if (ini.includes('[ServerSettings]')) ini = ini.replace('[ServerSettings]', `[ServerSettings]\n${key}=${val}`);
      else ini = `[ServerSettings]\n${key}=${val}\n` + ini;
    };
    ensure('RCONEnabled', 'True'); ensure('RCONPort', String(server.rconPort)); ensure('ServerAdminPassword', admin);
    // Cluster members: allow full character/dino/item transfers between maps.
    if (server.arkClusterTransfers) {
      ensure('PreventDownloadSurvivors', 'False');
      ensure('PreventDownloadItems', 'False');
      ensure('PreventDownloadDinos', 'False');
      ensure('PreventUploadSurvivors', 'False');
      ensure('PreventUploadItems', 'False');
      ensure('PreventUploadDinos', 'False');
    }
    try { fs.writeFileSync(iniPath, ini); } catch (e) {}
  }
}

function configurePalworldRcon(server) {
  try {
    const iniPath = path.join(server.installDir, 'Pal', 'Saved', 'Config', 'WindowsServer', 'PalWorldSettings.ini');
    if (!fs.existsSync(iniPath)) return;
    let raw = fs.readFileSync(iniPath, 'utf8');
    const m = raw.match(/OptionSettings=\(([\s\S]*?)\)/);
    if (!m) return;
    const map = new Map(); const parts = []; let cur = '', q = false;
    for (const ch of m[1]) { if (ch === '"') { q = !q; cur += ch; } else if (ch === ',' && !q) { parts.push(cur); cur = ''; } else cur += ch; }
    if (cur.trim()) parts.push(cur);
    for (const p of parts) { const e = p.indexOf('='); if (e > -1) map.set(p.slice(0, e).trim(), p.slice(e + 1).trim()); }
    let changed = false;
    if (map.get('RCONEnabled') !== 'True') { map.set('RCONEnabled', 'True'); changed = true; }
    const rconPort = parseInt(String(map.get('RCONPort') || '').replace(/[^0-9]/g, ''), 10) || 25575;
    if (!map.has('RCONPort')) { map.set('RCONPort', String(rconPort)); changed = true; }
    // Also enable the REST API (Activity player data, live positions, announcements).
    if (map.get('RESTAPIEnabled') !== 'True') { map.set('RESTAPIEnabled', 'True'); changed = true; }
    const restPort = parseInt(String(map.get('RESTAPIPort') || '').replace(/[^0-9]/g, ''), 10) || 8212;
    if (!map.has('RESTAPIPort')) { map.set('RESTAPIPort', String(restPort)); changed = true; }
    let admin = String(map.get('AdminPassword') || '').replace(/^"|"$/g, '');
    if (!admin) {
      admin = 'omnex' + Math.random().toString(36).slice(2, 10);
      map.set('AdminPassword', `"${admin}"`); changed = true;
      log(server.id, 'dim', 'Enabled RCON + REST API with an auto-generated admin password (for player data, live map, and graceful shutdown). You can view/change it in Config → Admin Password.');
    }
    if (changed) {
      const tuple = Array.from(map.entries()).map(([k, v]) => `${k}=${v}`).join(',');
      raw = raw.replace(/OptionSettings=\([\s\S]*?\)/, `OptionSettings=(${tuple})`);
      fs.writeFileSync(iniPath, raw);
    }
    server.rconPort = rconPort;
    server.rconPassword = admin;
    server.restPort = restPort;
  } catch(e) {}
}

// Call the Palworld REST API (HTTP Basic auth: user "admin", pw = AdminPassword).
// Returns parsed JSON, or null on any failure so callers can fall back to RCON.
function palworldRest(server, method, apiPath, body) {
  return new Promise((resolve) => {
    if (!server || !server.rconPassword) return resolve(null);
    const port = server.restPort || 8212;
    const data = body != null ? JSON.stringify(body) : null;
    const auth = 'Basic ' + Buffer.from('admin:' + server.rconPassword).toString('base64');
    const headers = { 'Authorization': auth, 'Accept': 'application/json' };
    if (data) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = Buffer.byteLength(data); }
    const req = http.request({ host: '127.0.0.1', port, method, path: '/v1/api/' + apiPath, headers, timeout: 3000 }, res => {
      let buf = ''; res.on('data', d => buf += d);
      res.on('end', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) { try { resolve(buf ? JSON.parse(buf) : {}); } catch (e) { resolve({}); } }
        else resolve(null);
      });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
    if (data) req.write(data);
    req.end();
  });
}

// Graceful stop: for Palworld with RCON, ask the server to shut down cleanly
// first (so it deregisters from the community list quickly), then hard-kill.
async function killServer(id) {
  const srv  = appData.servers.find(s => s.id === id);
  const proc = serverProcesses[id];
  if (proc && srv && srv.game === 'Palworld' && srv.rconPassword) {
    proc._omnexIntentionalStop = true;
    try {
      const res = await rconCommand('127.0.0.1', srv.rconPort || 25575, srv.rconPassword, 'Shutdown 1 Server_shutting_down');
      if (res !== null) {
        log(id, 'dim', 'Sent graceful shutdown via RCON — the community listing will clear quickly.');
        for (let i = 0; i < 8 && serverProcesses[id]; i++) await new Promise(r => setTimeout(r, 500)); // up to ~4s to exit
      }
    } catch(e) {}
    if (!serverProcesses[id]) { srv.pid = null; saveData(); return { ok:true }; }
  }
  // Ark: Survival Ascended — save the world via RCON before exiting, so we never
  // lose progress since the last autosave. SaveWorld → DoExit, then fall through.
  if (proc && srv && srv.game === 'Ark: Survival Ascended' && srv.rconPassword) {
    proc._omnexIntentionalStop = true;
    try {
      log(id, 'dim', 'Saving the world via RCON before shutdown (SaveWorld)...');
      await rconCommand('127.0.0.1', srv.rconPort || 27020, srv.rconPassword, 'SaveWorld');
      await rconCommand('127.0.0.1', srv.rconPort || 27020, srv.rconPassword, 'DoExit');
      for (let i = 0; i < 20 && serverProcesses[id]; i++) await new Promise(r => setTimeout(r, 500)); // up to ~10s
    } catch(e) {}
    if (!serverProcesses[id]) { srv.pid = null; saveData(); return { ok:true }; }
  }

  // Terraria saves the world only on a clean "exit" command (stdin). Force-killing
  // loses everything since the last autosave, so ask it to shut down gracefully first.
  if (proc && srv && srv.game === 'Terraria') {
    proc._omnexIntentionalStop = true;
    try {
      log(id, 'dim', 'Sending "exit" to Terraria to save the world and shut down cleanly...');
      proc.stdin.write('exit\n');
      for (let i = 0; i < 20 && serverProcesses[id]; i++) await new Promise(r => setTimeout(r, 500)); // up to ~10s to save+exit
    } catch(e) {}
    if (!serverProcesses[id]) { srv.pid = null; saveData(); return { ok:true }; }
  }
  return hardKill(id);
}

// Force-kill: taskkill the tracked PID (+ children) with an image-name backstop.
function hardKill(id) {
  return new Promise(resolve => {
    const proc = serverProcesses[id];
    const srv  = appData.servers.find(s => s.id === id);
    const images = (srv && FORCE_KILL_IMAGES[srv.game]) || [];

    let done = false;
    const finish = () => {
      if (done) return; done = true;
      if (srv) { srv.pid = null; saveData(); }
      delete serverProcesses[id];
      resolve({ ok:true });
    };

    // Backstop: kill the game's known server exe(s) by image name to catch any
    // process that detached from the one we spawned. Only runs for single-instance
    // games (FORCE_KILL_IMAGES), so it can't hit another unrelated server.
    const forceKillImages = () => new Promise(res => {
      if (!images.length || process.platform !== 'win32') return res();
      const imgArgs = [];
      images.forEach(img => { imgArgs.push('/IM', img); });
      const k = spawn('taskkill', ['/F', '/T', ...imgArgs], { windowsHide: true });
      k.on('close', () => res());
      k.on('error', () => res());
    });

    if (!proc) {
      // Nothing tracked — still run the image backstop in case an orphan is alive.
      forceKillImages().then(finish);
      return;
    }

    // Mark this kill as intentional so proc.on('close') doesn't log it as a crash
    proc._omnexIntentionalStop = true;

    if (process.platform === 'win32' && proc.pid) {
      // taskkill kills the process AND its children (/T = tree, /F = force).
      const killer = spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true });
      const fallback = setTimeout(() => {
        try { proc.kill('SIGKILL'); } catch(e) {}
        forceKillImages().then(finish);
      }, 8000);
      const after = () => { clearTimeout(fallback); forceKillImages().then(finish); };
      killer.on('close', after);
      killer.on('error', after);
    } else {
      // POSIX / dev: SIGTERM then SIGKILL after 5s
      try { proc.kill('SIGTERM'); } catch(e){}
      setTimeout(() => {
        try { if(serverProcesses[id]) proc.kill('SIGKILL'); } catch(e){}
        finish();
      }, 5000);
    }
  });
}

// On launch, clean up game-server processes left running by a previous Omnex
// session (a crash, force-close, or auto-update restart loses the in-memory
// handle, leaving the server alive, joinable, and holding its ports). We match
// the persisted PID AND its image name so a reused PID can never hit an
// unrelated process.
async function cleanupOrphanedServers() {
  // A fresh launch has nothing running in-process yet, so any "online" status or
  // uptime start-time left in the save file is stale (e.g. from a hard close or
  // crash). Wipe it so uptime doesn't resume from an old timestamp and the timer
  // only counts once a server is actually (re)started this session.
  for (const s of appData.servers) { s.status = 'offline'; s.startedAt = null; }
  if (process.platform === 'win32') {
    const withPid = appData.servers.filter(s => s.pid);
    for (const s of withPid) {
      const pid = s.pid;
      const exe = s.execPath ? path.basename(s.execPath) : '';
      s.pid = null; // clear the record regardless of outcome
      if (!pid || !exe) continue;
      const alive = await new Promise(res => {
        let out = '';
        const t = spawn('tasklist', ['/FI', `PID eq ${pid}`, '/FI', `IMAGENAME eq ${exe}`, '/NH', '/FO', 'CSV'], { windowsHide: true });
        t.stdout.on('data', d => out += d.toString());
        t.on('close', () => res(out.toLowerCase().includes(exe.toLowerCase())));
        t.on('error', () => res(false));
      });
      if (alive) {
        console.log(`[Omnex] Cleaning orphaned server "${s.name}" (pid ${pid}, ${exe}) left running from a previous session`);
        await new Promise(res => {
          const k = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
          k.on('close', () => res());
          k.on('error', () => res());
        });
      }
    }
  }
  saveData();
}

// ── Stats ─────────────────────────────────────────────────────────────────────
ipcMain.handle('get-stats', async (e, id) => getStats());

// ── Scheduler ─────────────────────────────────────────────────────────────────

// Games whose dedicated servers read commands from stdin, so we can push an
// in-game chat broadcast. Others (most Unreal/Steam titles) don't, and the
// warning falls back to the Live Console + Discord only.
function serverAcceptsConsoleChat(server) {
  const def = GAME_DEFS[server?.game];
  return !!(def?.type === 'minecraft' || def?.useJava || server?.game === 'Terraria');
}

// Broadcast a restart/shutdown warning: always to the Live Console, in-game chat
// where the engine supports it, and Discord when configured.
function broadcastWarning(serverId, message) {
  const server = appData.servers.find(s => s.id === serverId);
  const proc = serverProcesses[serverId];
  log(serverId, 'warn', `[Broadcast] ${message}`);
  if (proc && serverAcceptsConsoleChat(server)) {
    try { proc.stdin.write(`say ${message}\n`); } catch(e) {}
  } else if (proc && server?.game === 'Palworld' && server.rconPassword) {
    // Palworld shows in-game warnings via RCON Broadcast. Its Broadcast splits on
    // spaces (only the first word shows), so send with underscores.
    rconCommand('127.0.0.1', server.rconPort || 25575, server.rconPassword, `Broadcast ${message.replace(/\s+/g, '_')}`).catch(() => {});
  }
  const warnUrl = serverDiscordWebhook(serverId);
  if (appSettings.discordEnabled && warnUrl) {
    postDiscordWebhook(warnUrl, {
      title: `⏳ ${server?.name || 'Server'}`,
      description: message,
      color: NOTIFY_COLORS.playerLeave,
    }).catch(() => {});
  }
}

// Track servers mid-countdown so a minute-tick can't start a second sequence.
const pendingShutdowns = new Set();

// Run a scheduled stop/restart, optionally preceded by timed in-game warnings.
// warnMinutes is an array like [15,5,1] — minutes-before-action to announce.
function runScheduledShutdown(serverId, action, warnMinutes, backupBeforeRestart) {
  if (pendingShutdowns.has(serverId)) return;
  const server = appData.servers.find(s => s.id === serverId);
  if (!server) return;
  // A scheduled restart/stop only applies to a RUNNING server. If it's already off,
  // do nothing — never boot up a server the user deliberately left stopped. (Use a
  // "start" schedule if you want it to come online at a time.)
  if (!serverProcesses[serverId]) {
    log(serverId, 'dim', `[Scheduler] ${action} skipped — ${server.name} is not running.`);
    return;
  }
  const verb = action === 'restart' ? 'restart' : 'shut down';

  const doAction = async () => {
    pendingShutdowns.delete(serverId);
    await killServer(serverId);
    if (action === 'restart') {
      // Optional clean backup while the server is stopped, then bring it back up.
      if (backupBeforeRestart) {
        try { log(serverId, 'info', '💾 Backing up before restart...'); await createBackup(serverId, 'Pre-restart backup', 'scheduled'); }
        catch(e) { log(serverId, 'error', `⚠ Pre-restart backup failed: ${e.message}`); }
      }
      setTimeout(() => startServerById(serverId), 3000);
    }
  };

  // Sanitize: positive whole minutes, unique, largest first.
  const warns = [...new Set((warnMinutes || []).map(n => parseInt(n, 10)).filter(n => Number.isFinite(n) && n > 0))].sort((a, b) => b - a);

  // No warnings, or server isn't running → act right away.
  if (!serverProcesses[serverId] || !warns.length) return void doAction();

  pendingShutdowns.add(serverId);
  const lead = warns[0];
  warns.forEach(m => {
    setTimeout(() => {
      if (!serverProcesses[serverId]) { pendingShutdowns.delete(serverId); return; } // gone already
      broadcastWarning(serverId, `Server will ${verb} in ${m} ${m === 1 ? 'minute' : 'minutes'}!`);
    }, (lead - m) * 60000);
  });
  setTimeout(() => {
    if (!serverProcesses[serverId]) { pendingShutdowns.delete(serverId); return; }
    broadcastWarning(serverId, `Server is ${action === 'restart' ? 'restarting' : 'shutting down'} now!`);
    setTimeout(doAction, 3000);
  }, lead * 60000);
}

// A task's warnings should fire BEFORE its scheduled time so the action lands
// exactly at that time. So we start the countdown `lead` minutes early, where
// lead is the largest warning offset (0 if there are no warnings).
function scheduleTriggersNow(sched, now) {
  const warns = (sched.warnMinutes || []).map(n => parseInt(n, 10)).filter(n => Number.isFinite(n) && n > 0);
  const lead = ((sched.action === 'restart' || sched.action === 'stop') && warns.length) ? Math.max(...warns) : 0;
  if (sched.freq === 'Daily') {
    if (!sched.time) return false;
    const [h, m] = sched.time.split(':').map(Number);
    const trigger = ((((h * 60 + m) - lead) % 1440) + 1440) % 1440; // minutes into the day, wrapped
    return (now.getHours() * 60 + now.getMinutes()) === trigger;
  }
  if (sched.freq === 'Hourly') {
    return now.getMinutes() === (((0 - lead) % 60) + 60) % 60; // action at :00, start `lead` before
  }
  return false;
}

setInterval(() => {
  const now = new Date();
  appData.schedules.filter(s=>s.active).forEach(async sched => {
    if (!sched.serverId || !scheduleTriggersNow(sched, now)) return;
    log(sched.serverId,'warn',`[Scheduler] ${sched.label}`);
    logEvent(sched.serverId, 'SCHEDULE', `${sched.action} — ${sched.label}`);
    if (sched.action==='restart' || sched.action==='stop') {
      runScheduledShutdown(sched.serverId, sched.action, sched.warnMinutes, sched.backupBeforeRestart);
    } else if (sched.action==='backup') {
      createBackup(sched.serverId, 'Scheduled backup', 'scheduled')
        .then(() => { if (sched.backupKeep > 0) return enforceRetention(sched.serverId, sched.backupKeep); })
        .catch(e => log(sched.serverId, 'error', `⚠ Scheduled backup failed: ${e.message}`));
    } else if (sched.action==='start') {
      startServerById(sched.serverId);
    }
  });
}, 60000);

// ── Live player list via RCON (Palworld) ────────────────────────────────────
// Poll a Palworld server's online players (name + Steam ID) so the dashboard
// shows the list and count without console parsing (which Palworld doesn't emit).
const _playerPollInFlight = new Set(); // don't stack RCON calls on a slow/hung server
const _playerPollSkip = {};            // serverId -> poll cycles to skip after a failure
async function pollPalworldPlayers(s) {
  if (!s || s.game !== 'Palworld' || !serverProcesses[s.id] || !s.rconPassword) return;
  if (_playerPollInFlight.has(s.id)) return;                 // previous poll still running — skip
  if (_playerPollSkip[s.id] > 0) { _playerPollSkip[s.id]--; return; } // backing off after a failure
  _playerPollInFlight.add(s.id);
  try {
    let players = null;
    // Prefer the REST API — it also gives player level + live position (for the map).
    const rest = await palworldRest(s, 'GET', 'players');
    if (rest && Array.isArray(rest.players)) {
      players = rest.players.map(p => ({
        name: (p.name || '').trim(),
        steamId: String(p.userId || p.steamid || '').replace(/^steam_/, ''),
        level: p.level != null ? Number(p.level) : null,
        x: p.location_x != null ? Number(p.location_x) : null,
        y: p.location_y != null ? Number(p.location_y) : null,
      })).filter(p => p.name && p.name.toLowerCase() !== 'name');
    } else {
      // Fall back to RCON ShowPlayers (name/steamId only).
      const res = await rconCommand('127.0.0.1', s.rconPort || 25575, s.rconPassword, 'ShowPlayers');
      if (res === null) { _playerPollSkip[s.id] = 4; return; } // both struggling — ease off ~4 cycles
      const rows = res.split('\n').map(l => l.trim()).filter(Boolean);
      players = rows.slice(1).map(r => {
        const c = r.split(',');
        return { name: (c[0] || '').trim(), steamId: (c[2] || '').trim() };
      }).filter(p => p.name && p.name.toLowerCase() !== 'name');
    }
    // Detect joins/leaves by diffing against the last poll — but only once we've
    // seen a baseline for THIS process run (so a (re)start doesn't spam joins).
    const proc = serverProcesses[s.id];
    const seeded = s._palPollProc === proc;
    s._palPollProc = proc;
    if (seeded) {
      const prev = new Set((s.players || []).map(p => p.name));
      const now  = new Set(players.map(p => p.name));
      for (const p of players) if (!prev.has(p.name)) {
        recordActivity(s.id, 'join', `${p.name} joined`, p.name);
        notify('playerJoin', { serverId: s.id, title: `➕ ${p.name} joined ${s.name}`, body: `${p.name} joined. ${players.length} online.` });
      }
      for (const nm of prev) if (!now.has(nm)) {
        recordActivity(s.id, 'leave', `${nm} left`, nm);
        noteLeave(s.id);
        notify('playerLeave', { serverId: s.id, title: `➖ ${nm} left ${s.name}`, body: `${nm} left. ${players.length} online.` });
      }
    }
    s.players = players;
    checkPlayerDrop(s.id, players.length);
    trackPlayers(s.id, players.map(p => p.name));
    emit('players-updated', { serverId: s.id, players });
  } finally {
    _playerPollInFlight.delete(s.id);
  }
}

// Ark: Survival Ascended — poll the online player list via RCON ListPlayers and
// diff it for join/leave activity (ASA exposes no coordinates, so this is the
// closest to live tracking it allows).
async function pollArkPlayers(s) {
  if (!s || s.game !== 'Ark: Survival Ascended' || !serverProcesses[s.id] || !s.rconPassword) return;
  if (_playerPollInFlight.has(s.id)) return;
  if (_playerPollSkip[s.id] > 0) { _playerPollSkip[s.id]--; return; }
  _playerPollInFlight.add(s.id);
  try {
    const res = await rconCommand('127.0.0.1', s.rconPort || 27020, s.rconPassword, 'ListPlayers');
    if (res === null) { _playerPollSkip[s.id] = 4; return; }
    // "0. PlayerName, <id>" per line, or "No Players Connected".
    const players = /no players/i.test(res) ? [] : res.split('\n').map(l => {
      const m = l.match(/^\s*\d+\.\s*(.+?),\s*(\S+)\s*$/);
      return m ? { name: m[1].trim(), steamId: m[2].trim() } : null;
    }).filter(Boolean);
    const proc = serverProcesses[s.id];
    const seeded = s._arkPollProc === proc;
    s._arkPollProc = proc;
    if (seeded) {
      const prev = new Set((s.players || []).map(p => p.name));
      const now  = new Set(players.map(p => p.name));
      for (const p of players) if (!prev.has(p.name)) {
        recordActivity(s.id, 'join', `${p.name} joined`, p.name);
        notify('playerJoin', { serverId: s.id, title: `➕ ${p.name} joined ${s.name}`, body: `${p.name} joined. ${players.length} online.` });
      }
      for (const nm of prev) if (!now.has(nm)) {
        recordActivity(s.id, 'leave', `${nm} left`, nm);
        noteLeave(s.id);
        notify('playerLeave', { serverId: s.id, title: `➖ ${nm} left ${s.name}`, body: `${nm} left. ${players.length} online.` });
      }
    }
    s.players = players;
    checkPlayerDrop(s.id, players.length);
    trackPlayers(s.id, players.map(p => p.name));
    emit('players-updated', { serverId: s.id, players });
  } finally {
    _playerPollInFlight.delete(s.id);
  }
}

// Poll the player list every 45s (was 20s). Palworld's RCON is hitch-prone, so
// less-frequent polling + the in-flight/backoff guards above keep Omnex from
// adding to the server's CPU spikes.
setInterval(() => { for (const s of appData.servers) { pollPalworldPlayers(s); pollArkPlayers(s); } }, 45000);

// Ark: Survival Ascended — poll RCON GetChat for new in-game chat (destructive read:
// returns the buffer since the last call), route it to the Chat tab + Activity/Discord.
const _arkChatInFlight = new Set();
async function pollArkChat(s) {
  if (!s || s.game !== 'Ark: Survival Ascended' || !serverProcesses[s.id] || !s.rconPassword) return;
  if (_arkChatInFlight.has(s.id)) return;
  _arkChatInFlight.add(s.id);
  try {
    const res = await rconCommand('127.0.0.1', s.rconPort || 27020, s.rconPassword, 'GetChat');
    if (!res || /no response/i.test(res)) return; // empty buffer
    for (const raw of res.split('\n')) {
      const line = raw.trim();
      if (!line || /no response/i.test(line)) continue;
      if (/^SERVER:/i.test(line)) continue; // our own ServerChat broadcasts (already echoed)
      const m = line.match(/^(.+?):\s(.+)$/);
      const name = m ? m[1].trim() : '';
      const msg  = m ? m[2].trim() : line;
      emit('chat-message', { serverId: s.id, name, msg, ts: Date.now() });
      recordActivity(s.id, 'chat', name ? `${name}: ${msg}` : msg, name);
    }
  } finally {
    _arkChatInFlight.delete(s.id);
  }
}
setInterval(() => { for (const s of appData.servers) pollArkChat(s); }, 10000);

// ── Utility ───────────────────────────────────────────────────────────────────
function findExe(dir, name) {
  if (!name) return null;
  const direct = path.join(dir, name);
  if (fs.existsSync(direct)) return direct;
  // First try one-level-deep (fast path for most games)
  try {
    for (const e of fs.readdirSync(dir,{withFileTypes:true})) {
      if(e.isDirectory()){const n=path.join(dir,e.name,name); if(fs.existsSync(n)) return n;}
    }
  } catch(e){}
  // Deep search for nested layouts (e.g. Palworld: PalServer/Binaries/Win64/PalServer-Win64-Shipping-Cmd.exe)
  try { return findFileRecursive(dir, name, 5); } catch(e) {}
  return null;
}

function classifyLine(t) {
  const l=t.toLowerCase();
  if (l.includes('error')||l.includes('fatal')||l.includes('exception')) return 'error';
  if (l.includes('warn'))  return 'warn';
  if (l.includes('done')||l.includes('ready')||l.includes('started')||l.includes('success')) return 'success';
  if (l.includes('info')||l.startsWith('[')) return 'info';
  return 'normal';
}

// Parse player join/leave/list events from console output
// Minecraft players are stored as objects { name, joinedAt, health } so the UI
// can show session time + live health. Tolerates legacy plain-string entries.
const mcPlayerName = p => (typeof p === 'string' ? p : (p && p.name) || '');

// ── Player history / "regulars" ───────────────────────────────────────────────
// Persistent per-server playtime + session tracking, derived by diffing the live
// player list against who was online a moment ago. Works for any game that fills
// server.players (Minecraft via join/leave lines, Palworld via RCON).
const PLAYER_STATS_FILE = path.join(USER_DATA, 'player-stats.json');
let playerStats = {}; // { [serverId]: { [name]: { first, last, totalMs, sessions } } }
try { if (fs.existsSync(PLAYER_STATS_FILE)) playerStats = JSON.parse(fs.readFileSync(PLAYER_STATS_FILE, 'utf8')) || {}; } catch(e) { playerStats = {}; }
let _savePlayerStatsTimer = null;
function savePlayerStats() {
  clearTimeout(_savePlayerStatsTimer);
  _savePlayerStatsTimer = setTimeout(() => { try { fs.writeFileSync(PLAYER_STATS_FILE, JSON.stringify(playerStats)); } catch(e){} }, 1000);
}
const _onlineNames = {};   // serverId -> Set(name) currently online
const _sessionStart = {};  // serverId -> { name: ts }
function trackPlayers(serverId, names) {
  if (!serverId) return;
  const cur = new Set((names || []).filter(Boolean));
  const prev = _onlineNames[serverId] || new Set();
  const store = playerStats[serverId] || (playerStats[serverId] = {});
  const starts = _sessionStart[serverId] || (_sessionStart[serverId] = {});
  const now = Date.now();
  let changed = false;
  for (const n of cur) if (!prev.has(n)) {           // joined
    const st = store[n] || (store[n] = { first: now, last: now, totalMs: 0, sessions: 0 });
    if (!st.first) st.first = now;
    st.sessions = (st.sessions || 0) + 1; st.last = now;
    starts[n] = now; changed = true;
  }
  for (const n of prev) if (!cur.has(n)) {           // left
    const st = store[n];
    if (st && starts[n]) { st.totalMs = (st.totalMs || 0) + (now - starts[n]); st.last = now; }
    delete starts[n]; changed = true;
  }
  _onlineNames[serverId] = cur;
  if (changed) savePlayerStats();
}
function getPlayerStatsList(serverId) {
  const store = playerStats[serverId] || {};
  const online = _onlineNames[serverId] || new Set();
  const starts = _sessionStart[serverId] || {};
  const now = Date.now();
  return Object.entries(store).map(([name, st]) => {
    const live = online.has(name) && starts[name] ? (now - starts[name]) : 0;
    return { name, first: st.first, last: st.last, sessions: st.sessions || 0, totalMs: (st.totalMs || 0) + live, online: online.has(name) };
  }).sort((a, b) => b.totalMs - a.totalMs);
}
ipcMain.handle('get-player-stats', (e, id) => getPlayerStatsList(id));
ipcMain.handle('clear-player-stats', (e, id) => { delete playerStats[id]; savePlayerStats(); return true; });

// ── Activity feed ────────────────────────────────────────────────────────────
// A live, human-readable feed of server happenings (joins, leaves, deaths,
// advancements, chat) — the "your server is alive" view. Per-server ring buffer.
const activityHistory = {};
const ACTIVITY_MAX = 300;
let _lastActivity = {}; // serverId -> "kind|text" of the last entry, for light dedup across output paths
function recordActivity(serverId, kind, text, player) {
  if (!serverId || !text) return;
  const sig = kind + '|' + text;
  if (_lastActivity[serverId] === sig) return; // drop immediate duplicates (line seen on 2 paths)
  _lastActivity[serverId] = sig;
  const entry = { kind, text, player: player || '', ts: Date.now() };
  const buf = activityHistory[serverId] || (activityHistory[serverId] = []);
  buf.push(entry);
  if (buf.length > ACTIVITY_MAX) buf.splice(0, buf.length - ACTIVITY_MAX);
  emit('activity', { serverId, entry });
  forwardActivityToDiscord(serverId, kind, text, player);
}
// Strip a Minecraft log prefix ("[HH:MM:SS] [Server thread/INFO]: ") to the message.
const stripLogPrefix = l => l.replace(/^.*?\]:\s*/, '').trim();
// Broad-but-safe death-message matcher (Minecraft has ~100 variants).
const MC_DEATH_RE = /^([A-Za-z0-9_]{1,16}) (?:was (?:slain|shot|killed|blown up|fireballed|pummeled|pricked|impaled|skewered|squashed|squished|struck by lightning|doomed|stung|frozen|poked|roasted|burnt|finished|obliterated|blown|shot off|killed by)|drowned|blew up|hit the ground too hard|fell (?:from|off|out of|into|while|too far)|burned to death|went up in flames|walked into (?:fire|the danger zone|a cactus)|discovered the floor was lava|tried to swim in lava|suffocated|starved to death|withered away|froze to death|died|experienced kinetic energy|didn't want to live)\b/;
const MC_ADV_RE = /^([A-Za-z0-9_]{1,16}) has (?:made the advancement|completed the challenge|reached the goal) \[(.+)\]/;
// Detect deaths / advancements from a Minecraft log line and add to the feed.
function parseMinecraftActivity(serverId, line) {
  const msg = stripLogPrefix(line);
  const death = msg.match(MC_DEATH_RE);
  if (death) { recordActivity(serverId, 'death', msg, death[1]); return; }
  const adv = msg.match(MC_ADV_RE);
  if (adv) { recordActivity(serverId, 'advancement', `${adv[1]} earned “${adv[2]}”`, adv[1]); return; }
}

function parsePlayerEvent(serverId, line) {
  const server = appData.servers.find(s => s.id === serverId);
  if (!server) return;
  if (!server.players) server.players = [];

  // Terraria/tModLoader have their own console formats.
  if (server.game === 'Terraria') { parseTerrariaEvent(serverId, line); return; }

  // Minecraft join: "PlayerName joined the game"
  const joinMatch = line.match(/^([A-Za-z0-9_]+) joined the game/i) ||
                    line.match(/\[Server thread\/INFO\].*?: ([A-Za-z0-9_]+) joined the game/i) ||
                    line.match(/INFO\]: ([A-Za-z0-9_]+) joined the game/i);
  if (joinMatch) {
    const name = joinMatch[1];
    if (!server.players.some(p => mcPlayerName(p) === name)) {
      server.players.push({ name, joinedAt: Date.now(), health: null });
      notify('playerJoin', {
        serverId,
        title: `➕ ${name} joined ${server.name}`,
        body: `${name} joined the game. ${server.players.length} online.`,
      });
      recordActivity(serverId, 'join', `${name} joined the game`, name);
    }
    trackPlayers(serverId, server.players.map(mcPlayerName));
    emit('players-updated', { serverId, players: server.players });
    return;
  }

  // Minecraft leave: "PlayerName left the game"
  const leaveMatch = line.match(/^([A-Za-z0-9_]+) left the game/i) ||
                     line.match(/INFO\]: ([A-Za-z0-9_]+) left the game/i);
  if (leaveMatch) {
    const name = leaveMatch[1];
    const wasOnline = server.players.some(p => mcPlayerName(p) === name);
    server.players = server.players.filter(p => mcPlayerName(p) !== name);
    if (wasOnline) {
      noteLeave(serverId);
      notify('playerLeave', {
        serverId,
        title: `➖ ${name} left ${server.name}`,
        body: `${name} left the game. ${server.players.length} online.`,
      });
      recordActivity(serverId, 'leave', `${name} left the game`, name);
    }
    trackPlayers(serverId, server.players.map(mcPlayerName));
    emit('players-updated', { serverId, players: server.players });
    return;
  }

  // Minecraft /list response: "There are X of a max of Y players online: name1, name2"
  const listMatch = line.match(/players online: (.+)$/i);
  if (listMatch && listMatch[1].trim() !== '') {
    const names = listMatch[1].split(',').map(n => n.trim()).filter(Boolean);
    server.players = names.map(nm => {
      const existing = server.players.find(p => mcPlayerName(p) === nm);
      return (existing && typeof existing === 'object') ? existing : { name: nm, joinedAt: Date.now(), health: null };
    });
    trackPlayers(serverId, server.players.map(mcPlayerName));
    emit('players-updated', { serverId, players: server.players });
    return;
  }

  // Everything else: feed the activity log (deaths, advancements, chat).
  parseMinecraftActivity(serverId, line);
  const chatM = stripLogPrefix(line).match(/^<([A-Za-z0-9_]{1,16})>\s(.+)$/);
  if (chatM) recordActivity(serverId, 'chat', `${chatM[1]}: ${chatM[2]}`, chatM[1]);
}

// ── Terraria / tModLoader activity parsing ──────────────────────────────────────
// The dedicated server prints: "<Name> message" (chat), "Name has joined." /
// "Name has left." (connect events), and broadcasts death messages. Names may
// contain spaces, so join/leave anchor on the fixed suffix and chat is matched
// first (chat lines always start with "<").
const TERRARIA_DEATH_RE = new RegExp(
  '^(.{1,32}?) (?:' +
  'was (?:slain|murdered|eviscerated|dissected|destroyed|slaughtered|snapped|stomped|skewered|impaled|extinguished|dismembered|flattened|devoured|discombobulated|dehydrated|electrocuted|shattered|crushed|inhaled|absorbed|torn|licked|incinerated|cursed|broke) (?:by|in half) .+' +
  "|(?:fell to (?:their|his|her) death|didn't have enough health|drowned|got dungeon guardian'd|couldn't take the heat|forgot to breathe|didn't watch (?:their|his|her) step|was slain\\.\\.\\.))" +
  '\\.?$', 'i');
function parseTerrariaEvent(serverId, line) {
  const server = appData.servers.find(s => s.id === serverId);
  if (!server) return;
  if (!server.players) server.players = [];
  const l = line.trim();
  if (!l) return;

  // Chat: "<Name> message" (checked first — join/leave never start with "<").
  const cm = l.match(/^<([^>]{1,32})>\s?(.+)$/);
  if (cm) { recordActivity(serverId, 'chat', `${cm[1]}: ${cm[2]}`, cm[1]); return; }

  // Join: "Name has joined."
  const jm = l.match(/^(.{1,32}?) has joined\.?$/);
  if (jm) {
    const name = jm[1];
    if (!server.players.some(p => mcPlayerName(p) === name)) {
      server.players.push({ name, joinedAt: Date.now(), health: null });
      notify('playerJoin', { serverId, title: `➕ ${name} joined ${server.name}`, body: `${name} joined. ${server.players.length} online.` });
      recordActivity(serverId, 'join', `${name} joined`, name);
    }
    trackPlayers(serverId, server.players.map(mcPlayerName));
    emit('players-updated', { serverId, players: server.players });
    return;
  }

  // Leave: "Name has left."
  const lm = l.match(/^(.{1,32}?) has left\.?$/);
  if (lm) {
    const name = lm[1];
    const was = server.players.some(p => mcPlayerName(p) === name);
    server.players = server.players.filter(p => mcPlayerName(p) !== name);
    if (was) {
      noteLeave(serverId);
      notify('playerLeave', { serverId, title: `➖ ${name} left ${server.name}`, body: `${name} left. ${server.players.length} online.` });
      recordActivity(serverId, 'leave', `${name} left`, name);
    }
    trackPlayers(serverId, server.players.map(mcPlayerName));
    emit('players-updated', { serverId, players: server.players });
    return;
  }

  // Deaths (best-effort — Terraria has many phrasings).
  const dm = l.match(TERRARIA_DEATH_RE);
  if (dm) { recordActivity(serverId, 'death', l, dm[1]); return; }
}

// Minecraft-only: parse a `data get entity <name> Health|Pos` reply and update
// that player's health (0–20) or map position (x/z). Returns true if the line
// was an entity-data reply (so the console handler can suppress it).
function parseMinecraftEntityData(serverId, line) {
  const m = line.match(/([A-Za-z0-9_]+) has the following entity data: (.+)$/);
  if (!m) return false;
  const name = m[1], val = m[2].trim();
  const server = appData.servers.find(s => s.id === serverId);
  const p = server?.players?.find(pl => pl && pl.name === name);
  if (p && typeof p === 'object') {
    const pos = val.match(/^\[\s*(-?[\d.]+)d?,\s*(-?[\d.]+)d?,\s*(-?[\d.]+)d?\s*\]$/);
    if (pos) {
      p.x = Math.round(parseFloat(pos[1]));
      p.z = Math.round(parseFloat(pos[3]));
      // Persist last-known position so the map can show players even after they
      // log off (survives restarts). Keyed by player name.
      if (!server.mapPositions) server.mapPositions = {};
      server.mapPositions[name] = { x: p.x, z: p.z, ts: Date.now() };
      saveData();
      trackPlayers(serverId, server.players.map(mcPlayerName));
    emit('players-updated', { serverId, players: server.players });
    } else {
      const hp = val.match(/^(-?[\d.]+)f?$/);
      if (hp) { p.health = Math.round(parseFloat(hp[1]) * 10) / 10; emit('players-updated', { serverId, players: server.players }); }
    }
  }
  return true;
}

// Poll online Minecraft players' health every 15s for the player-list HP bar
// (Minecraft-only). Position polling was removed with the built-in radar — the
// map is now BlueMap/Dynmap, which track players themselves.
setInterval(() => {
  for (const s of appData.servers) {
    if (GAME_DEFS[s.game]?.type !== 'minecraft') continue;
    const proc = serverProcesses[s.id];
    if (!proc || !Array.isArray(s.players) || !s.players.length) continue;
    for (const p of s.players) {
      const name = p && p.name; if (!name) continue;
      try { proc.stdin.write(`data get entity ${name} Health\n`); } catch(e) {}
    }
  }
}, 15000);

function downloadFile(url, dest, onProgress) {
  return new Promise((resolve, reject) => {
    const attempt = (u, redirects = 0) => {
      if (redirects > 10) return reject(new Error('Too many redirects'));
      const proto = u.startsWith('https') ? https : http;
      const opts  = { headers: { 'User-Agent': 'Omnex/1.0', 'Accept': '*/*' } };
      const req = proto.get(u, opts, res => {
        // Follow all redirects
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
          res.resume(); // drain response
          const next = res.headers.location.startsWith('http')
            ? res.headers.location
            : new URL(res.headers.location, u).href;
          return attempt(next, redirects + 1);
        }
        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error(`HTTP ${res.statusCode} for ${u}`));
        }
        const file  = fs.createWriteStream(dest);
        const total = parseInt(res.headers['content-length'] || '0');
        let done = 0;
        res.on('data', chunk => {
          done += chunk.length;
          if (total && onProgress) onProgress(Math.round((done / total) * 100));
        });
        res.pipe(file);
        file.on('finish', () => file.close(resolve));
        file.on('error', reject);
        res.on('error', reject);
      });
      req.on('error', reject);
    };
    attempt(url);
  });
}

function fetchJSON(url) {
  return new Promise((resolve, reject) => {
    const proto = url.startsWith('https') ? https : http;
    const opts  = { headers:{ 'User-Agent':'Omnex/1.0' } };
    const req = proto.get(url, opts, res => {
      if ([301,302].includes(res.statusCode)) return fetchJSON(res.headers.location).then(resolve).catch(reject);
      let data='';
      res.on('data',d=>data+=d);
      res.on('end',()=>{ try{resolve(JSON.parse(data));}catch(e){reject(e);} });
    });
    req.on('error', reject);
    // Don't hang forever if the endpoint is unreachable — reject so callers fall back.
    req.setTimeout(12000, () => req.destroy(new Error('Request timed out')));
  });
}

function extractZip(zipPath, destDir) {
  return new Promise((resolve, reject) => {
    const ps = spawn('powershell',['-Command',`Expand-Archive -Path '${zipPath}' -DestinationPath '${destDir}' -Force`]);
    ps.on('close', code => code===0 ? resolve() : reject(new Error(`Extract failed (${code})`)));
    ps.on('error', reject);
  });
}
