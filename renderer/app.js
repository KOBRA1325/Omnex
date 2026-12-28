// ── Omnex App.js ─────────────────────────────────────────────────────────────



// ── Window dragging via IPC (no CSS drag regions) ─────────────────────────────
(function setupWindowResize() {
  function init() {
    const handles = document.querySelectorAll('.resize-handle');
    if (!handles.length) { setTimeout(init, 100); return; }

    handles.forEach(handle => {
      handle.addEventListener('mousedown', e => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();
        const dir = handle.dataset.dir;

        // Capture initial window screen position + size
        const startScreenX = e.screenX;
        const startScreenY = e.screenY;
        const startWinX = window.screenX;
        const startWinY = window.screenY;
        const startWinW = window.outerWidth;
        const startWinH = window.outerHeight;

        // Throttle IPC to animation frame
        let pending = null;
        const doResize = () => {
          if (!pending) return;
          const { screenX, screenY } = pending;
          pending = null;
          const dx = screenX - startScreenX;
          const dy = screenY - startScreenY;
          let x = startWinX, y = startWinY, w = startWinW, h = startWinH;
          if (dir.includes('e')) w = startWinW + dx;
          if (dir.includes('s')) h = startWinH + dy;
          if (dir.includes('w')) { x = startWinX + dx; w = startWinW - dx; }
          if (dir.includes('n')) { y = startWinY + dy; h = startWinH - dy; }
          try { window.nexus.windowResize(x, y, w, h); } catch(err){}
        };

        const onMove = (ev) => {
          pending = { screenX: ev.screenX, screenY: ev.screenY };
          requestAnimationFrame(doResize);
        };
        const onUp = () => {
          window.removeEventListener('mousemove', onMove);
          window.removeEventListener('mouseup', onUp);
        };
        window.addEventListener('mousemove', onMove);
        window.addEventListener('mouseup', onUp);
      });
    });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();

// Hide resize handles when window is maximized (can't resize a maximized window)
try {
  window.nexus.onWindowState?.(({ maximized }) => {
    document.body.classList.toggle('maximized', !!maximized);
  });
} catch(e) {}

// ── Window dragging via IPC (no CSS drag regions) ─────────────────────────────
(function setupWindowDrag() {
  function init() {
    const dragArea = document.querySelector('.titlebar-drag');
    if (!dragArea) {
      setTimeout(init, 100);
      return;
    }
    dragArea.style.cursor = 'default';
    dragArea.addEventListener('mousedown', e => {
      if (e.button !== 0) return;
      // Don't drag if clicking on an actual interactive element inside
      const tag = e.target.tagName;
      if (['INPUT','BUTTON','SELECT','TEXTAREA','A'].includes(tag)) return;
      e.preventDefault();
      const rect = dragArea.getBoundingClientRect();
      const offsetX = e.screenX - window.screenX;
      const offsetY = e.screenY - window.screenY;
      try { window.nexus.windowDragStart(offsetX, offsetY); } catch(err){}

      const onMove = (ev) => {
        try { window.nexus.windowDragMove(ev.screenX, ev.screenY); } catch(err){}
      };
      const onUp = () => {
        try { window.nexus.windowDragEnd(); } catch(err){}
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
      };
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    });
    // Double-click titlebar to toggle maximize/restore (standard OS behavior)
    dragArea.addEventListener('dblclick', e => {
      const tag = e.target.tagName;
      if (['INPUT','BUTTON','SELECT','TEXTAREA','A'].includes(tag)) return;
      try { window.nexus.windowMaximize(); } catch(err){}
    });
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();


// ── Modal system ──────────────────────────────────────────────────────────────
function showModal(id) {
  const m = document.getElementById(id);
  if (!m) { console.error('Modal not found:', id); return; }
  if (m.parentNode !== document.body) document.body.appendChild(m);
  // Fix all interactive elements inside
  m.querySelectorAll('input, select, textarea, button, label').forEach(el => {
    el.style.webkitAppRegion = 'no-drag';
    el.style.pointerEvents   = 'all';
    if (el.tagName === 'INPUT' || el.tagName === 'SELECT' || el.tagName === 'TEXTAREA') {
      el.style.userSelect         = 'text';
      el.style.webkitUserSelect   = 'text';
      el.style.cursor             = 'text';
    }
  });
  m.style.display = 'flex';
  m.classList.add('open');
  // Fix inputs and focus
  setTimeout(() => {
    const first = m.querySelector('input:not([disabled]):not([readonly])');
    if (first) first.focus();
  }, 150);
}
function hideModal(id) {
  const m = document.getElementById(id);
  if (!m) return;
  m.style.display = 'none';
  m.classList.remove('open');
}

document.addEventListener('keydown', e => {
  if (e.key === 'Escape') {
    document.querySelectorAll('.modal-overlay.open').forEach(m => {
      m.style.display = 'none'; m.classList.remove('open');
    });
    closeConsoleSearch();
    closeMoreMenu();
    if (typeof hideServerContextMenu === 'function') hideServerContextMenu();
  }
});

// Click the dark backdrop (outside the modal) to close it. Only closes when the
// press AND release both land on the overlay itself — so a text-selection drag that
// ends on the backdrop won't accidentally dismiss the modal.
let _overlayMouseDown = null;
document.addEventListener('mousedown', e => {
  _overlayMouseDown = (e.target.classList && e.target.classList.contains('modal-overlay')) ? e.target : null;
});
document.addEventListener('click', e => {
  const t = e.target;
  if (t.classList && t.classList.contains('modal-overlay') && t.classList.contains('open') && _overlayMouseDown === t) {
    t.style.display = 'none'; t.classList.remove('open');
  }
  _overlayMouseDown = null;
});

// ── Games list ────────────────────────────────────────────────────────────────
const GAMES = [
  { name:'Minecraft',       port:'25565', icon:'../assets/minecraft.jpg', fallback:'⛏️' },
  { name:'CS2',             port:'27015', icon:'https://cdn.cloudflare.steamstatic.com/steam/apps/730/capsule_sm_120.jpg',     fallback:'🔫' },
  { name:'Valheim',         port:'2456',  icon:'https://cdn.cloudflare.steamstatic.com/steam/apps/892970/capsule_sm_120.jpg',  fallback:'⚔️' },
  { name:'Rust',            port:'28015', icon:'https://cdn.cloudflare.steamstatic.com/steam/apps/252490/capsule_sm_120.jpg',  fallback:'🏕️' },
  { name:'Satisfactory',    port:'15777', icon:'https://cdn.cloudflare.steamstatic.com/steam/apps/526870/capsule_sm_120.jpg',  fallback:'🏭' },
  { name:'Project Zomboid', port:'16261', icon:'https://cdn.cloudflare.steamstatic.com/steam/apps/108600/capsule_sm_120.jpg',  fallback:'🧟' },
  { name:'Ark: Survival Evolved', port:'7777',  icon:'https://cdn.cloudflare.steamstatic.com/steam/apps/346110/capsule_sm_120.jpg',  fallback:'🦕' },
  { name:'Ark: Survival Ascended', port:'7777', icon:'https://cdn.cloudflare.steamstatic.com/steam/apps/2399830/capsule_sm_120.jpg', fallback:'🦖' },
  { name:'V Rising',        port:'9876',  icon:'https://cdn.cloudflare.steamstatic.com/steam/apps/1604030/capsule_sm_120.jpg', fallback:'🧛' },
  { name:'Terraria',        port:'7777',  icon:'https://cdn.cloudflare.steamstatic.com/steam/apps/105600/capsule_sm_120.jpg',  fallback:'🌳' },
  { name:'7 Days to Die',   port:'26900', icon:'https://cdn.cloudflare.steamstatic.com/steam/apps/251570/capsule_sm_120.jpg',  fallback:'💀' },
  { name:'Palworld',        port:'8211',  icon:'https://cdn.cloudflare.steamstatic.com/steam/apps/1623730/capsule_sm_120.jpg', fallback:'🐾' },
  { name:'Enshrouded',      port:'15636', icon:'https://cdn.cloudflare.steamstatic.com/steam/apps/1203620/capsule_sm_120.jpg', fallback:'🌫️' },
  { name:'Farming Simulator 25', port:'10823', icon:'https://cdn.cloudflare.steamstatic.com/steam/apps/2300320/capsule_sm_120.jpg', fallback:'🚜', importOnly:true },
  { name:'Arma 3',          port:'2302',  icon:'https://cdn.cloudflare.steamstatic.com/steam/apps/107410/capsule_sm_120.jpg', fallback:'🪖' },
  { name:'Arma Reforger',   port:'2001',  icon:'https://cdn.cloudflare.steamstatic.com/steam/apps/1874880/capsule_sm_120.jpg', fallback:'🎖️' },
  { name:'FiveM',           port:'30120', icon:'', fallback:'🚗' },
];

// ── State ─────────────────────────────────────────────────────────────────────
let servers   = [], schedules = [], activeId = null, uptimeSec = 0;
let serverGroups = [];        // [{id,name,collapsed}] — user-defined sidebar groups
let serverSearch = '';        // sidebar filter text
let _dragServerId = null;     // server being dragged
let statsInterval = null, uptimeInterval = null, appSettings = {}, currentView = 'dashboard';
let __manualUpdateCheck = false, appVersionStr = '';
let selectedGame = GAMES[0], selectedMcType = 'vanilla', selectedTerrariaType = 'vanilla', addModalMode = 'install';
let importDetectedGame = null, currentTheme = 'dark', _cachedBundle = null;
let MAX_CONSOLE_LINES = 500, _consoleBuf = [], _consoleRaf = null;
const chartData = { cpu: new Array(60).fill(0), ram: new Array(60).fill(0) };
let workshopSelectedMods = [], workshopServerId = null;

// ── Helpers ───────────────────────────────────────────────────────────────────
function getActive() { return servers.find(s => s.id === activeId) || null; }
function escapeHtml(t) { return String(t).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }
// Local file path -> file:// URL (for user-picked images), space-safe.
function fileUrl(p) { return encodeURI('file:///' + String(p).replace(/\\/g,'/')); }
function formatBytes(b) {
  if (b < 1024) return b+' B'; if (b < 1048576) return (b/1024).toFixed(1)+' KB';
  if (b < 1073741824) return (b/1048576).toFixed(1)+' MB'; return (b/1073741824).toFixed(2)+' GB';
}
function formatUptime(s) {
  if (s < 60) return `${s}s`; if (s < 3600) return `${Math.floor(s/60)}m ${s%60}s`;
  return `${Math.floor(s/3600)}h ${Math.floor((s%3600)/60)}m`;
}
function showToast(icon, msg) {
  const t = document.getElementById('toast'); if (!t) return;
  t.innerHTML = `<span>${icon}</span> ${escapeHtml(msg)}`;
  t.classList.add('show'); setTimeout(() => t.classList.remove('show'), 3000);
}
function copyToClipboard(text) {
  navigator.clipboard.writeText(text).then(() => showToast('📋', `Copied: ${text}`)).catch(() => showToast('❌', 'Copy failed'));
}

// ── Console ───────────────────────────────────────────────────────────────────
function appendLog(type, text, ts) {
  const time = ts || new Date().toLocaleTimeString('en-US', { hour12: false });
  const game = getActive()?.game;                       // chat routes for Minecraft + Terraria
  const routeChat = game === 'Minecraft' || game === 'Terraria';
  text.split('\n').filter(l => l.trim()).forEach(l => {
    // Display-side backstop: never show the Minecraft health/position poll replies,
    // regardless of what the engine sends (keeps the console clean even if an older
    // main process is still running the server).
    if (/has the following entity data:/.test(l)) return;
    if (/executed the command\.?\s*ShowPlayers/i.test(l)) return;
    // Player chat has its own Chat tab (+ Activity feed) — keep it out of the console.
    if (routeChat) { const c = parseChatLine(l, game); if (c) { appendChat(c.name, c.msg, time); return; } }
    _consoleBuf.push({ type, text: l, time });
  });
  if (!_consoleRaf) _consoleRaf = requestAnimationFrame(_flushConsole);
}
function _flushConsole() {
  _consoleRaf = null; if (!_consoleBuf.length) return;
  const out = document.getElementById('consoleOutput'); if (!out) { _consoleBuf = []; return; }
  const wasAtBottom = out.scrollHeight - out.scrollTop < out.clientHeight + 80;
  const frag = document.createDocumentFragment();
  _consoleBuf.forEach(({ type, text, time }) => {
    const row = document.createElement('div'); row.className = 'log-line';
    row.innerHTML = `<span class="log-ts">${time}</span><span class="log-${type}">${escapeHtml(text)}</span>`;
    frag.appendChild(row);
  });
  _consoleBuf = []; out.appendChild(frag);
  const all = out.querySelectorAll('.log-line:not(.progress-line)');
  if (all.length > MAX_CONSOLE_LINES) for (let i = 0; i < all.length - MAX_CONSOLE_LINES; i++) all[i].remove();
  if (wasAtBottom) out.scrollTop = out.scrollHeight;
}
function clearConsole() {
  const out = document.getElementById('consoleOutput'); if (out) out.innerHTML = '';
  _consoleBuf = [];
  if (activeId) { try { window.nexus.clearConsole(activeId); } catch(e) {} }
  appendLog('dim', 'Console cleared.');
}

// ── Server view tabs: Console · Chat · Map (Minecraft only) ────────────────────
let currentServerTab = 'console';
function switchServerTab(tab) {
  currentServerTab = tab;
  for (const t of ['console', 'activity', 'chat', 'map', 'panel']) {
    const cap  = t.charAt(0).toUpperCase() + t.slice(1);
    const view = document.getElementById('tab' + cap);
    const btn  = document.getElementById('tabBtn' + cap);
    if (view) view.style.display = (t === tab) ? 'flex' : 'none';
    if (btn)  btn.classList.toggle('active', t === tab);
  }
  if (tab === 'map') {
    const s = getActive();
    const isTerraria = !!(s && s.game === 'Terraria');
    const isPal = !!(s && s.game === 'Palworld');
    const isAsa = !!(s && s.game === 'Ark: Survival Ascended');
    const mc = document.getElementById('mapMc'), tr = document.getElementById('mapTerraria'), pal = document.getElementById('mapPalworld'), asa = document.getElementById('mapAsa');
    if (mc) mc.style.display = (isTerraria || isPal || isAsa) ? 'none' : 'flex';
    if (tr) tr.style.display = isTerraria ? 'flex' : 'none';
    if (pal) pal.style.display = isPal ? 'flex' : 'none';
    if (asa) asa.style.display = isAsa ? 'flex' : 'none';
    if (isTerraria) updateTerrariaMap(); else if (isPal) updatePalMap(); else if (isAsa) updateAsaMap(); else updateMapView();
  }
  if (tab === 'panel')    { updatePanelView(); }
  if (tab === 'chat')     { const o = document.getElementById('chatOutput'); if (o) o.scrollTop = o.scrollHeight; }
  if (tab === 'activity') { const o = document.getElementById('activityFeed'); if (o) o.scrollTop = o.scrollHeight; }
}

// ── Activity feed (the "server is alive" view) ────────────────────────────────
const ACTIVITY_META = {
  join:        { icon: '➕', cls: 'act-join'  },
  leave:       { icon: '➖', cls: 'act-leave' },
  death:       { icon: '💀', cls: 'act-death' },
  advancement: { icon: '⭐', cls: 'act-adv'   },
  chat:        { icon: '💬', cls: 'act-chat'  },
};
function activityRowHtml(entry) {
  const m = ACTIVITY_META[entry.kind] || { icon: '•', cls: '' };
  const time = new Date(entry.ts || Date.now()).toLocaleTimeString('en-US', { hour12: false });
  const isMc = ((getActive() || {}).game === 'Minecraft');
  const head = (entry.player && isMc)
    ? `<img class="act-head" src="https://mc-heads.net/avatar/${encodeURIComponent(entry.player)}/24" onerror="this.style.display='none'">`
    : `<span class="act-icon-fallback">${m.icon}</span>`;
  return `<div class="activity-row ${m.cls}">
    <span class="act-time">${time}</span>
    <span class="act-icon">${m.icon}</span>
    ${head}
    <span class="act-text">${escapeHtml(entry.text || '')}</span>
  </div>`;
}
function appendActivity(entry) {
  const feed = document.getElementById('activityFeed'); if (!feed) return;
  const empty = feed.querySelector('.empty-msg-sm'); if (empty) empty.remove();
  const wasAtBottom = feed.scrollHeight - feed.scrollTop < feed.clientHeight + 80;
  feed.insertAdjacentHTML('beforeend', activityRowHtml(entry));
  const rows = feed.querySelectorAll('.activity-row');
  if (rows.length > 300) rows[0].remove();
  if (wasAtBottom || currentServerTab === 'activity') feed.scrollTop = feed.scrollHeight;
}
async function loadActivity(id) {
  const feed = document.getElementById('activityFeed'); if (!feed) return;
  let items = [];
  try { items = await window.nexus.getActivity(id); } catch(e) {}
  if (id !== activeId) return;
  if (!items || !items.length) {
    const g = (servers.find(sv => sv.id === id) || {}).game;
    const detail = g === 'Minecraft' ? 'players join, die, earn advancements, and chat'
      : (g === 'Palworld' || g === 'Ark: Survival Ascended') ? 'players join and leave'
      : 'players join, leave, chat, and die';
    feed.innerHTML = `<div class="empty-msg-sm" style="padding:12px">No activity yet — it'll fill up as ${detail}.</div>`;
    return;
  }
  feed.innerHTML = items.map(activityRowHtml).join('');
  feed.scrollTop = feed.scrollHeight;
}

// Web Admin panel embed (Farming Simulator 25 — the dedicated-server web UI).
function updatePanelView() {
  const s = getActive(); if (!s) return;
  const frame = document.getElementById('panelFrame');
  const empty = document.getElementById('panelEmpty');
  const urlInput = document.getElementById('panelUrlInput');
  const url = s.panelUrl || 'http://localhost:8080';
  if (urlInput && document.activeElement !== urlInput) urlInput.value = url;
  if (empty) empty.style.display = 'none';
  if (frame && frame.getAttribute('src') !== url) frame.setAttribute('src', url);
}
function applyPanelUrl() {
  const s = getActive(); if (!s) return;
  const input = document.getElementById('panelUrlInput');
  let url = ((input && input.value) || '').trim() || 'http://localhost:8080';
  if (!/^https?:\/\//i.test(url)) url = 'http://' + url;
  s.panelUrl = url;
  try { window.nexus.setServerField(s.id, 'panelUrl', url); } catch(e) {}
  const frame = document.getElementById('panelFrame'); if (frame) frame.setAttribute('src', url); // force (re)load
  updatePanelView();
}
function openPanelExternal() {
  const s = getActive(); if (!s) return;
  const input = document.getElementById('panelUrlInput');
  const url = (s && s.panelUrl) || ((input && input.value) || '').trim() || 'http://localhost:8080';
  try { window.nexus.openExternal(url); } catch(e) {}
}

// Chat: detect "<Name> message" lines and mirror them into the Chat tab. Terraria
// player names can contain spaces/symbols, so it uses a broader capture there.
function parseChatLine(text, game) {
  // Trim trailing CR/whitespace first — CRLF-sourced lines otherwise break the `$` anchor.
  const t = String(text).replace(/[\r\n]+$/, '');
  const re = game === 'Terraria' ? /^<([^>]{1,32})>\s?(.+)$/ : /<([A-Za-z0-9_]{1,16})>\s(.+)$/;
  const m = t.match(re);
  return m ? { name: m[1], msg: m[2] } : null;
}
function appendChat(name, msg, time) {
  const out = document.getElementById('chatOutput'); if (!out) return;
  const empty = out.querySelector('.empty-msg-sm'); if (empty) empty.remove();
  const wasAtBottom = out.scrollHeight - out.scrollTop < out.clientHeight + 80;
  const row = document.createElement('div'); row.className = 'chat-line';
  row.innerHTML = `<span class="chat-ts">${time}</span><span class="chat-name">${escapeHtml(name)}</span><span class="chat-msg">${escapeHtml(msg)}</span>`;
  out.appendChild(row);
  const all = out.querySelectorAll('.chat-line');
  if (all.length > 300) all[0].remove();
  if (wasAtBottom || currentServerTab === 'chat') out.scrollTop = out.scrollHeight;
}
async function sendChat() {
  const input = document.getElementById('chatInput'); if (!input) return;
  const msg = input.value.trim(); if (!msg) return;
  const s = getActive(); if (!s) return;
  input.value = '';
  const time = new Date().toLocaleTimeString('en-US', { hour12: false });
  if (s.game === 'Palworld') {
    // Palworld can't read chat — this is a one-way broadcast to all players.
    try {
      const r = await window.nexus.palworldBroadcast(s.id, msg);
      if (r && r.ok) appendChat('You (broadcast)', msg, time);
      else showToast('❌', (r && r.error) || 'Broadcast failed');
    } catch(e) { showToast('❌', e.message); }
    return;
  }
  if (s.game === 'Ark: Survival Ascended') {
    // Two-way: ServerChat sends; GetChat polling reads player messages back.
    try {
      const r = await window.nexus.arkChatSend(s.id, msg);
      if (r && r.ok) appendChat('SERVER', msg, time);
      else showToast('❌', (r && r.error) || 'Chat send failed');
    } catch(e) { showToast('❌', e.message); }
    return;
  }
  try { await window.nexus.sendCommand(s.id, `say ${msg}`); } catch(e) {}
}
function handleChatKey(e) { if (e.key === 'Enter') { e.preventDefault(); sendChat(); } }

// Map: embed a server map plugin (BlueMap or Dynmap) per server. Each mode has
// its own URL, remembered per server. Defaults: BlueMap 8100, Dynmap 8123.
const MAP_DEFAULT_URLS = { bluemap: 'http://localhost:8100', dynmap: 'http://localhost:8123' };
// Normalize any stored mode (incl. the retired 'radar') to a valid plugin mode.
function currentMapMode() { const s = getActive(); return (s && s.mapMode === 'dynmap') ? 'dynmap' : 'bluemap'; }
function mapUrlFor(s, mode) { return (mode === 'dynmap' ? s.dynmapUrl : s.bluemapUrl) || MAP_DEFAULT_URLS[mode]; }
function updateMapView() {
  const s = getActive(); if (!s) return;
  const mode = (s.mapMode === 'dynmap') ? 'dynmap' : 'bluemap';
  const frame    = document.getElementById('mapFrame');
  const empty    = document.getElementById('mapEmpty');
  const urlInput = document.getElementById('mapUrlInput');
  document.getElementById('mapModeBlue')?.classList.toggle('active', mode === 'bluemap');
  document.getElementById('mapModeDyn')?.classList.toggle('active', mode === 'dynmap');
  const url = mapUrlFor(s, mode);
  if (urlInput && document.activeElement !== urlInput) urlInput.value = url;
  if (empty) empty.style.display = 'none';
  if (frame && frame.getAttribute('src') !== url) frame.setAttribute('src', url);
}
function setMapMode(mode) {
  const s = getActive(); if (!s) return;
  s.mapMode = mode;
  try { window.nexus.setServerField(s.id, 'mapMode', mode); } catch(e) {}
  updateMapView();
}
function applyMapUrl() {
  const s = getActive(); if (!s) return;
  const input = document.getElementById('mapUrlInput');
  const mode = (s.mapMode === 'dynmap') ? 'dynmap' : 'bluemap';
  let url = ((input && input.value) || '').trim() || MAP_DEFAULT_URLS[mode];
  if (!/^https?:\/\//i.test(url)) url = 'http://' + url;
  if (mode === 'dynmap') { s.dynmapUrl = url; try { window.nexus.setServerField(s.id, 'dynmapUrl', url); } catch(e) {} }
  else                   { s.bluemapUrl = url; try { window.nexus.setServerField(s.id, 'bluemapUrl', url); } catch(e) {} }
  const frame = document.getElementById('mapFrame'); if (frame) frame.setAttribute('src', url); // force (re)load
  updateMapView();
}
function openMapExternal() {
  const s = getActive(); if (!s) return;
  const input = document.getElementById('mapUrlInput');
  const url = ((input && input.value) || '').trim() || mapUrlFor(s, (s.mapMode === 'dynmap') ? 'dynmap' : 'bluemap');
  try { window.nexus.openExternal(url); } catch(e) {}
}

// ── Palworld map (embedded palworld.gg — general reference map) ─────────────────
function updatePalMap() { const f = document.getElementById('mapPalFrame'); if (f && !f.getAttribute('src')) f.setAttribute('src', 'https://palworld.gg/map'); }
function reloadPalMap() { const f = document.getElementById('mapPalFrame'); if (f) f.setAttribute('src', 'https://palworld.gg/map?t=' + Date.now()); }

// ── Ark: Survival Ascended map (embedded wikily.gg, auto-selected to the server's map) ──
// Maps the launch map name (…_WP) to wikily.gg's URL slug.
const ARK_WP_TO_SLUG = {
  'TheIsland_WP':'the-island', 'ScorchedEarth_WP':'scorched-earth', 'TheCenter_WP':'the-center',
  'Aberration_WP':'aberration', 'Extinction_WP':'extinction', 'Ragnarok_WP':'ragnarok',
  'Astraeos_WP':'astraeos', 'Svartalfheim_WP':'svartalfheim', 'Genesis_WP':'genesis',
  'Valguero_WP':'valguero', 'Genesis2_WP':'genesis', 'CrystalIsles_WP':'crystal-isles',
  'LostColony_WP':'lost-colony', 'Dragontopia_WP':'dragontopia',
};
function asaMapUrl() {
  const s = getActive();
  const mapName = (s && s.arkMap) || 'TheIsland_WP';
  const slug = ARK_WP_TO_SLUG[mapName] || 'the-island';
  return { url: 'https://wikily.gg/ark-survival-ascended/maps/' + slug + '/', slug };
}
function updateAsaMap() {
  const f = document.getElementById('mapAsaFrame'); if (!f) return;
  const s = getActive();
  const sel = document.getElementById('asaMapSelect');
  if (sel) sel.value = (s && s.arkMap) || 'TheIsland_WP';
  const { url, slug } = asaMapUrl();
  // Load (or switch to) the server's current map only when it changes.
  if (f.getAttribute('data-slug') !== slug) { f.setAttribute('data-slug', slug); f.setAttribute('src', url); }
}
function reloadAsaMap() { const f = document.getElementById('mapAsaFrame'); if (f) { f.removeAttribute('data-slug'); f.setAttribute('src', asaMapUrl().url + '?t=' + Date.now()); } }
function asaMapOpenExternal() { try { window.nexus.openExternal(asaMapUrl().url); } catch (e) {} }
async function setAsaMap(name) {
  const s = getActive(); if (!s) return;
  s.arkMap = name;
  try { await window.nexus.setServerField(s.id, 'arkMap', name); } catch (e) {}
  updateAsaMap();
  showToast('🗺️', 'Map set to ' + name.replace('_WP', '') + ' — restart the server to apply it in-game');
}

// ── ARK: Survival Ascended cluster wizard ───────────────────────────────────────
// Kept in step with ARK_MAP_DISPLAY in main.js, which is what the cluster
// installer actually launches each server with.
const ARK_CLUSTER_MAPS = [
  ['TheIsland_WP','The Island'], ['ScorchedEarth_WP','Scorched Earth'], ['TheCenter_WP','The Center'],
  ['Aberration_WP','Aberration'], ['Extinction_WP','Extinction'], ['Ragnarok_WP','Ragnarok'],
  ['Valguero_WP','Valguero'], ['Genesis_WP','Genesis: Part 1'], ['Astraeos_WP','Astraeos'],
  ['LostColony_WP','Lost Colony'], ['Dragontopia_WP','Dragontopia'],
];
function openClusterWizard() {
  const grid = document.getElementById('clusterMaps');
  if (grid) grid.innerHTML = ARK_CLUSTER_MAPS.map(([wp, disp], i) =>
    `<label class="cluster-map"><input type="checkbox" value="${wp}" ${i < 2 ? 'checked' : ''}> ${disp}</label>`).join('');
  const n = document.getElementById('clusterName'); if (n) n.value = '';
  const p = document.getElementById('clusterBasePort'); if (p) p.value = '7777';
  showModal('clusterModal');
}
function closeClusterWizard() { hideModal('clusterModal'); }

// ── FiveM RP framework helper ───────────────────────────────────────────────────
function openFivemFramework() {
  const s = getActive(); if (!s) return;
  const t = document.getElementById('fivemModalTitle'); if (t) t.textContent = s.name;
  showModal('fivemModal');
  refreshFivemDbStatus();
}
function closeFivemFramework() { hideModal('fivemModal'); }
async function refreshFivemDbStatus() {
  const s = getActive(); if (!s) return;
  const el = document.getElementById('fivemDbStatus'); if (!el) return;
  try {
    const r = await window.nexus.getFivemDbStatus(s.id);
    if (r && r.ok && r.managed) {
      el.style.display = 'block';
      el.innerHTML = `✔ Managed database: <code>${r.db}</code> on port ${r.port}. Starts automatically with the server.`;
    } else { el.style.display = 'none'; }
  } catch (e) { el.style.display = 'none'; }
}
async function installFivemFramework() {
  const s = getActive(); if (!s) return;
  const fw = (document.querySelector('#fivemFwGrid input[name="fivemFw"]:checked') || {}).value || 'qbox';
  const btn = document.getElementById('fivemFwBtn');
  if (!confirm(`Install ${fw === 'esx' ? 'ESX' : 'QBox (QBCore)'} into this server? Omnex downloads the core + oxmysql + ox_lib, sets up a local MariaDB database (first time downloads ~100 MB), imports the schema, and edits server.cfg.`)) return;
  if (btn) { btn.disabled = true; btn.textContent = 'Installing…'; }
  try {
    const r = await window.nexus.installFivemFramework(s.id, fw);
    if (r && r.ok) {
      showToast('🚗', `${fw === 'esx' ? 'ESX' : 'QBox'} installed with a managed database — just press Start`);
      refreshFivemDbStatus();
    } else showToast('❌', (r && r.error) || 'Framework install failed');
  } catch (e) { showToast('❌', e.message); }
  if (btn) { btn.disabled = false; btn.textContent = 'Install framework'; }
}
async function setupFivemDatabase() {
  const s = getActive(); if (!s) return;
  const btn = document.getElementById('fivemDbBtn');
  if (btn) { btn.disabled = true; btn.textContent = 'Setting up database…'; }
  try {
    const r = await window.nexus.setupFivemDatabase(s.id);
    if (r && r.ok) { showToast('🗄', `Database ready: ${r.db}`); refreshFivemDbStatus(); }
    else showToast('❌', (r && r.error) || 'Database setup failed');
  } catch (e) { showToast('❌', e.message); }
  if (btn) { btn.disabled = false; btn.textContent = '🗄 Set up / repair database'; }
}
async function migrateFivemDbFromMysql() {
  const s = getActive(); if (!s) return;
  if (!confirm("Migrate this server's existing database into Omnex's managed MariaDB?\n\nMake sure your current MySQL/XAMPP is RUNNING. Omnex will copy the database named in your server.cfg, then point the server at its own MariaDB. Your original database is left untouched.")) return;
  showToast('⤵', 'Migrating database… (watch the console)');
  try {
    const r = await window.nexus.migrateFivemDbFromMysql(s.id);
    if (r && r.ok) { showToast('✅', `Migrated ${r.from} → ${r.to}`); refreshFivemDbStatus(); }
    else showToast('❌', (r && r.error) || 'Migration failed');
  } catch (e) { showToast('❌', e.message); }
}
async function migrateFivemDbFromFile() {
  const s = getActive(); if (!s) return;
  showToast('📄', 'Choose your .sql dump…');
  try {
    const r = await window.nexus.migrateFivemDbFromFile(s.id);
    if (r && r.ok) { showToast('✅', `Imported into ${r.to}`); refreshFivemDbStatus(); }
    else if (r && r.error && r.error !== 'canceled') showToast('❌', r.error);
  } catch (e) { showToast('❌', e.message); }
}
async function createCluster() {
  const name = (document.getElementById('clusterName')?.value || '').trim();
  const basePort = parseInt(document.getElementById('clusterBasePort')?.value, 10) || 7777;
  const maps = [...document.querySelectorAll('#clusterMaps input:checked')].map(c => c.value);
  if (!name) { showToast('ℹ️', 'Enter a cluster name.'); return; }
  if (maps.length < 2) { showToast('ℹ️', 'Pick at least 2 maps for a cluster.'); return; }
  const btn = document.getElementById('clusterCreateBtn'); if (btn) { btn.disabled = true; btn.textContent = 'Creating…'; }
  try {
    const r = await window.nexus.createArkCluster({ name, maps, basePort });
    if (r && r.ok) {
      showToast('🦖', `Cluster "${name}" — installing ${r.count} maps in the background…`);
      closeClusterWizard();
      try { servers = await window.nexus.getServers(); serverGroups = await window.nexus.getServerGroups() || []; renderSidebar(); if (currentView === 'dashboard') renderDashboard(); } catch (e) {}
    } else showToast('❌', (r && r.error) || 'Could not create cluster');
  } catch (e) { showToast('❌', e.message); }
  if (btn) { btn.disabled = false; btn.textContent = 'Create cluster'; }
}

// ── Terraria world map (rendered from the .wld, pan/zoom image) ─────────────────
let tmap = { scale: 1, tx: 0, ty: 0, natW: 0, natH: 0 };
let _tmapAutoTimer = null;
let _tmapBound = false;

async function updateTerrariaMap() {
  const s = getActive(); if (!s) return;
  bindTerrariaMapPanZoom();
  try {
    const info = await window.nexus.terrariaMapInfo(s.id);
    if (s.id !== activeId) return;
    if (info && info.exists) tmapSetImage(info.path, info.mtime, info.width, info.height, info.name);
    else tmapShowEmpty('Click <b>Render map</b> to generate a map of your world.');
  } catch (e) { tmapShowEmpty('Click <b>Render map</b> to generate a map of your world.'); }
  syncTerrariaMapAuto();
}

function tmapShowEmpty(msg) {
  const img = document.getElementById('tMapImg'), empty = document.getElementById('tMapEmpty'), info = document.getElementById('tMapInfo');
  if (img) { img.style.display = 'none'; img.removeAttribute('src'); }
  if (empty) { empty.style.display = 'flex'; empty.innerHTML = msg; }
  if (info) info.textContent = '';
}

function tmapSetImage(pathStr, mtime, w, h, name) {
  const img = document.getElementById('tMapImg'), empty = document.getElementById('tMapEmpty'), info = document.getElementById('tMapInfo');
  if (!img) return;
  img.onload = () => { tmap.natW = img.naturalWidth; tmap.natH = img.naturalHeight; tMapFit(); };
  img.src = fileUrl(pathStr) + '?t=' + (mtime || Date.now());
  img.style.display = 'block';
  if (empty) empty.style.display = 'none';
  if (info) info.textContent = (w && h) ? `${name || 'world'} · ${w}×${h}` : (name || '');
}

async function renderTerrariaMap() {
  const s = getActive(); if (!s) return;
  const btn = document.getElementById('tMapRenderBtn');
  if (btn) { btn.disabled = true; btn.textContent = '⏳ Rendering…'; }
  try {
    const r = await window.nexus.terrariaRenderMap(s.id);
    if (r && r.ok) { tmapSetImage(r.path, r.mtime, r.width, r.height, r.name); showToast('🗺️', 'World map rendered'); }
    else { tmapShowEmpty(escapeHtml((r && r.error) || 'Could not render the map.')); showToast('❌', (r && r.error) || 'Render failed'); }
  } catch (e) { showToast('❌', e.message); }
  if (btn) { btn.disabled = false; btn.textContent = '🗺 Render map'; }
}

function tMapApply() { const img = document.getElementById('tMapImg'); if (img) img.style.transform = `translate(${tmap.tx}px,${tmap.ty}px) scale(${tmap.scale})`; }
function tMapFit() {
  const wrap = document.getElementById('tMapWrap'), img = document.getElementById('tMapImg');
  if (!wrap || !img || !tmap.natW) return;
  const sc = Math.min(wrap.clientWidth / tmap.natW, wrap.clientHeight / tmap.natH);
  tmap.scale = sc > 0 ? sc : 1;
  tmap.tx = (wrap.clientWidth - tmap.natW * tmap.scale) / 2;
  tmap.ty = (wrap.clientHeight - tmap.natH * tmap.scale) / 2;
  tMapApply();
}
function tMapZoom(f) {
  const wrap = document.getElementById('tMapWrap'); if (!wrap) return;
  const cx = wrap.clientWidth / 2, cy = wrap.clientHeight / 2;
  const ns = Math.max(0.03, Math.min(10, tmap.scale * f));
  tmap.tx = cx - (cx - tmap.tx) * (ns / tmap.scale);
  tmap.ty = cy - (cy - tmap.ty) * (ns / tmap.scale);
  tmap.scale = ns; tMapApply();
}
function tMapOpenExternal() { const img = document.getElementById('tMapImg'); if (img && img.src) { try { window.nexus.openExternal(img.src.split('?')[0]); } catch (e) {} } }

function bindTerrariaMapPanZoom() {
  if (_tmapBound) return;
  const wrap = document.getElementById('tMapWrap'); if (!wrap) return;
  _tmapBound = true;
  let dragging = false, sx = 0, sy = 0, ox = 0, oy = 0;
  wrap.addEventListener('mousedown', e => { dragging = true; sx = e.clientX; sy = e.clientY; ox = tmap.tx; oy = tmap.ty; wrap.style.cursor = 'grabbing'; });
  window.addEventListener('mousemove', e => { if (!dragging) return; tmap.tx = ox + (e.clientX - sx); tmap.ty = oy + (e.clientY - sy); tMapApply(); });
  window.addEventListener('mouseup', () => { dragging = false; wrap.style.cursor = 'grab'; });
  wrap.addEventListener('wheel', e => {
    e.preventDefault();
    const rect = wrap.getBoundingClientRect(); const mx = e.clientX - rect.left, my = e.clientY - rect.top;
    const f = e.deltaY < 0 ? 1.15 : 0.87;
    const ns = Math.max(0.03, Math.min(10, tmap.scale * f));
    tmap.tx = mx - (mx - tmap.tx) * (ns / tmap.scale);
    tmap.ty = my - (my - tmap.ty) * (ns / tmap.scale);
    tmap.scale = ns; tMapApply();
  }, { passive: false });
}

function toggleTerrariaMapAuto() { syncTerrariaMapAuto(); }
function syncTerrariaMapAuto() {
  clearInterval(_tmapAutoTimer); _tmapAutoTimer = null;
  const chk = document.getElementById('tMapAuto'); if (!chk || !chk.checked) return;
  _tmapAutoTimer = setInterval(() => {
    const s = getActive();
    if (s && s.status === 'online' && currentServerTab === 'map' && s.game === 'Terraria') renderTerrariaMap();
  }, 30000);
}

// ── Console search ────────────────────────────────────────────────────────────
let searchMatches = [], searchIdx = 0;
function toggleConsoleSearch() {
  const wrap = document.getElementById('consoleSearchWrap');
  const inp  = document.getElementById('consoleSearchInput');
  if (!wrap) return;
  const isOpen = wrap.style.display !== 'none';
  if (isOpen) closeConsoleSearch();
  else { wrap.style.display = 'flex'; inp && inp.focus(); }
}
function closeConsoleSearch() {
  const wrap = document.getElementById('consoleSearchWrap'); if (!wrap) return;
  wrap.style.display = 'none';
  const inp = document.getElementById('consoleSearchInput'); if (inp) inp.value = '';
  const cnt = document.getElementById('consoleSearchCount'); if (cnt) cnt.textContent = '';
  document.querySelectorAll('.log-line.search-match').forEach(el => el.classList.remove('search-match','search-current'));
  searchMatches = [];
}
function searchConsole(query) {
  document.querySelectorAll('.log-line.search-match').forEach(el => el.classList.remove('search-match','search-current'));
  searchMatches = []; searchIdx = 0;
  if (!query.trim()) { const cnt = document.getElementById('consoleSearchCount'); if(cnt) cnt.textContent=''; return; }
  const out = document.getElementById('consoleOutput'); if (!out) return;
  const lower = query.toLowerCase();
  out.querySelectorAll('.log-line').forEach(line => {
    if (line.textContent.toLowerCase().includes(lower)) { line.classList.add('search-match'); searchMatches.push(line); }
  });
  const cnt = document.getElementById('consoleSearchCount');
  if (!searchMatches.length) { if(cnt) { cnt.textContent='No results'; cnt.style.color='var(--red)'; } return; }
  if(cnt) { cnt.style.color='var(--text-dim)'; }
  scrollToMatch(0);
}
function scrollToMatch(idx) {
  if (!searchMatches.length) return;
  searchIdx = (idx + searchMatches.length) % searchMatches.length;
  searchMatches.forEach(el => el.classList.remove('search-current'));
  searchMatches[searchIdx].classList.add('search-current');
  searchMatches[searchIdx].scrollIntoView({ block:'center', behavior:'smooth' });
  const cnt = document.getElementById('consoleSearchCount');
  if(cnt) cnt.textContent = `${searchIdx+1} / ${searchMatches.length}`;
}
function searchConsoleKey(e) {
  if (e.key === 'Enter') e.shiftKey ? scrollToMatch(searchIdx-1) : scrollToMatch(searchIdx+1);
  if (e.key === 'Escape') closeConsoleSearch();
}
document.addEventListener('keydown', e => {
  if ((e.ctrlKey || e.metaKey) && e.key === 'f') {
    // If config modal is open, focus its search instead of console search
    const configModal = document.getElementById('configModal');
    if (configModal && configModal.classList.contains('open')) {
      e.preventDefault();
      const search = document.getElementById('configModalSearch');
      if (search) { search.focus(); search.select(); }
      return;
    }
    e.preventDefault();
    toggleConsoleSearch();
  }
});

// ── Theme ─────────────────────────────────────────────────────────────────────
function toggleTheme() {
  currentTheme = currentTheme === 'dark' ? 'light' : 'dark';
  applyTheme(currentTheme); localStorage.setItem('omnexTheme', currentTheme);
  const btn = document.getElementById('themeToggleBtn'); if(btn) btn.textContent = currentTheme==='dark'?'🌙':'☀️';
}
function applyTheme(theme) {
  const r = document.documentElement;
  if (theme === 'light') {
    r.style.setProperty('--bg','#f0f2f5'); r.style.setProperty('--surface','#ffffff');
    r.style.setProperty('--panel','#f8f9fb'); r.style.setProperty('--border','#e1e4e8');
    r.style.setProperty('--text','#24292e'); r.style.setProperty('--text-dim','#6a737d');
    r.style.setProperty('--text-bright','#1a1f24'); r.style.setProperty('--accent','#0066cc');
    r.style.setProperty('--green','#28a745'); r.style.setProperty('--red','#dc3545'); r.style.setProperty('--yellow','#e6a817');
  } else {
    r.style.setProperty('--bg','#0a0c10'); r.style.setProperty('--surface','#0f1218');
    r.style.setProperty('--panel','#141820'); r.style.setProperty('--border','#1e2535');
    r.style.setProperty('--text','#c8d4e8'); r.style.setProperty('--text-dim','#5a6a80');
    r.style.setProperty('--text-bright','#e8f0ff'); r.style.setProperty('--accent','#00e5ff');
    r.style.setProperty('--green','#39ff6e'); r.style.setProperty('--red','#ff3b5c'); r.style.setProperty('--yellow','#ffd700');
  }
  currentTheme = theme;
}

// ── More menu ─────────────────────────────────────────────────────────────────
function toggleMoreMenu() {
  const menu = document.getElementById('moreMenu'); if(!menu) return;
  menu.style.display = menu.style.display === 'none' ? 'block' : 'none';
}
function closeMoreMenu() {
  const menu = document.getElementById('moreMenu'); if(menu) menu.style.display = 'none';
}
document.addEventListener('click', e => {
  const wrap = document.getElementById('moreMenuWrap');
  if (wrap && !wrap.contains(e.target)) closeMoreMenu();
});

// ── Collapsible cards ─────────────────────────────────────────────────────────
function toggleCard(cardId) {
  const card = document.getElementById(cardId); if (!card) return;
  const body = card.querySelector('.card-body-collapsible') || card.querySelector('.card-body');
  const chevron = card.querySelector('.card-chevron'); if (!body) return;
  const isOpen = body.style.display !== 'none';
  body.style.display = isOpen ? 'none' : '';
  if (chevron) chevron.textContent = isOpen ? '▸' : '▾';
}

// ── View switching ────────────────────────────────────────────────────────────
function showView(view) {
  currentView = view;
  const dash = document.getElementById('dashboardView');
  const main = document.getElementById('mainView');
  const label = document.getElementById('serverListLabel');
  if (dash) dash.style.display = view === 'dashboard' ? 'flex' : 'none';
  if (main) main.style.display = view === 'servers' ? 'flex' : 'none';
  if (label) label.style.display = view === 'servers' ? '' : 'none';
  const navDash = document.getElementById('navDashboard');
  const navServ = document.getElementById('navServers');
  if (navDash) navDash.classList.toggle('active', view === 'dashboard');
  if (navServ) navServ.classList.toggle('active', view === 'servers');
  if (view === 'dashboard') renderDashboard();
}

// ── Dashboard ─────────────────────────────────────────────────────────────────
function renderDashboard() {
  const grid     = document.getElementById('dashboardGrid');
  const subtitle = document.getElementById('dashSubtitle');
  const onboarding = document.getElementById('onboardingPrompt');
  const online  = servers.filter(s => s.status === 'online').length;
  const total   = servers.length;
  const crashed = servers.filter(s => s.status === 'crashed').length;
  if (subtitle) subtitle.textContent = total === 0 ? 'No servers configured'
    : `${online} of ${total} server${total!==1?'s':''} online${crashed?` · ${crashed} crashed`:''}`;
  if (total === 0) {
    if (grid) grid.style.display = 'none';
    if (onboarding) onboarding.style.display = 'flex';
    return;
  }
  if (grid) grid.style.display = '';
  if (onboarding) onboarding.style.display = 'none';
  if (!grid) return;
  grid.innerHTML = servers.map(s => {
    const isOnline = s.status === 'online', isCrashed = s.status === 'crashed';
    const statusColor = isOnline ? 'var(--green)' : isCrashed ? 'var(--red)' : 'var(--text-dim)';
    const statusLabel = isOnline ? 'ONLINE' : isCrashed ? 'CRASHED' : (s.status||'OFFLINE').toUpperCase();
    const g = GAMES.find(g => g.name === s.game);
    const players = s.players?.length || 0;
    // Banner precedence: dedicated banner image → custom icon image → game art;
    // if there's no image at all, show the custom emoji (or game fallback) big.
    const bannerUrl = s.bannerImage ? fileUrl(s.bannerImage)
                    : s.iconImage   ? fileUrl(s.iconImage)
                    : (g && g.icon) ? g.icon : '';
    const bannerInner = bannerUrl
      ? `<img src="${bannerUrl}" alt="${escapeHtml(s.game)}" onerror="this.style.display='none'">`
      : `<span style="font-size:48px">${escapeHtml(s.customIcon)||(g&&g.fallback)||'🎮'}</span>`;
    return `<div class="dash-card" onclick="openServerDash('${s.id}')">
      <div class="dash-card-banner">${bannerInner}
        <div class="dash-card-banner-overlay"></div>
        <div class="dash-card-banner-status"><div class="dash-status-dot" style="background:${statusColor};box-shadow:0 0 8px ${statusColor}"></div>
        <span style="font-size:10px;color:${statusColor};font-family:'Share Tech Mono',monospace;letter-spacing:1px">${statusLabel}</span></div></div>
      <div class="dash-card-header">
        <div class="dash-card-info">
          <div class="dash-card-name">${escapeHtml(s.name)}</div>
          <div class="dash-card-game">${s.game}${s.mcVersion?` ${s.mcVersion}`:''}${s.mcType&&s.mcType!=='vanilla'?` · ${s.mcType}`:''}</div>
        </div>
      </div>
      <div class="dash-card-stats">
        <div class="dash-stat"><div class="dash-stat-label">Port</div><div class="dash-stat-value">${s.port}</div></div>
        <div class="dash-stat"><div class="dash-stat-label">Players</div><div class="dash-stat-value" style="color:${isOnline?'var(--green)':'var(--text-dim)'}">${isOnline?players:'—'}</div></div>
        <div class="dash-stat"><div class="dash-stat-label">Status</div><div class="dash-stat-value" style="color:${statusColor}">${statusLabel}</div></div>
      </div>
      <div class="dash-card-actions">
        ${isOnline
          ? `<button class="dash-btn dash-btn-stop"    onclick="dashAction(event,'stop','${s.id}')">⏹ Stop</button>
             <button class="dash-btn dash-btn-restart" onclick="dashAction(event,'restart','${s.id}')">🔄 Restart</button>`
          : `<button class="dash-btn dash-btn-start"   onclick="dashAction(event,'start','${s.id}')">▶ Start</button>`}
        <button class="dash-btn dash-btn-logs" onclick="openLogsForServer(event,'${s.id}')">📋 Logs</button>
      </div>
    </div>`;
  }).join('');
}
// Selecting a server and showing the server view are separate on purpose: startup
// pre-selects a server while deliberately staying on the dashboard. Anything the
// user clicks to OPEN a server must therefore go through this, not selectServer.
function openServerDash(id) { showView('servers'); selectServer(id); }
async function dashAction(e, action, id) {
  e.stopPropagation();
  const prev = activeId; activeId = id;
  await serverAction(action); activeId = prev;
  setTimeout(renderDashboard, 500);
}
setInterval(() => { if (currentView === 'dashboard') renderDashboard(); }, 5000);

// ── Welcome screen ────────────────────────────────────────────────────────────
async function checkFirstRun() {
  try {
    const ver = await window.nexus.getAppVersion();
    const el = document.getElementById('welcomeVersion'); if(el) el.textContent = `v${ver}`;
  } catch(e) {}
  // Show welcome on every launch unless the user has opted out permanently
  const permanentlyDismissed = localStorage.getItem('welcomeDontShow') === '1';
  if (!permanentlyDismissed) {
    const wv = document.getElementById('welcomeView'); if(wv) wv.style.display = 'flex';
  }
}
function dismissWelcome() {
  // If checkbox is checked, remember to skip the welcome from now on
  const cb = document.getElementById('welcomeDontShow');
  if (cb && cb.checked) {
    localStorage.setItem('welcomeDontShow', '1');
  }
  const wv = document.getElementById('welcomeView'); if(wv) wv.style.display = 'none';
  showView('dashboard');
}
function resetWelcomeScreen() {
  localStorage.removeItem('welcomeDontShow');
  // Also clear the old key from earlier versions
  localStorage.removeItem('welcomeDismissed');
  showToast('👋', 'Welcome screen will show on next launch');
}

async function openLicenseInfo() {
  try {
    const text = await window.nexus.readAppFile('LICENSE');
    showTextModal('Omnex License Agreement', text || 'License file not found.');
  } catch(e) { showToast('❌', 'Could not open LICENSE'); }
}
async function openThirdPartyInfo() {
  try {
    const text = await window.nexus.readAppFile('THIRD_PARTY_NOTICES.md');
    showTextModal('Third-Party Notices', text || 'Third-party notices not found.');
  } catch(e) { showToast('❌', 'Could not open notices'); }
}
async function checkForUpdates() {
  showToast('⬆️', 'Checking for updates...');
  __manualUpdateCheck = true;
  try {
    const r = await window.nexus.updaterCheck();
    // Auto mode: results arrive asynchronously via handleUpdateStatus events.
    if (r?.mode === 'manual') {
      __manualUpdateCheck = false;
      if (r.updateAvailable) {
        showUpdateBanner(r.latest, r.url);
        showToast('🎉', `Version ${r.latest} is available — use the banner to download.`);
      } else if (r.ok) {
        showToast('✅', `You are on the latest version (${r.current})`);
      } else {
        showToast('❌', r.error || 'Update check failed');
      }
    }
  } catch(e) { __manualUpdateCheck = false; showToast('❌', e.message); }
}
async function reportBug() {
  let ver = '';
  try { ver = await window.nexus.getAppVersion(); } catch(e) {}
  const body = [
    '**Describe the bug**',
    '',
    '',
    '**Steps to reproduce**',
    '1. ',
    '2. ',
    '',
    '**What you expected to happen**',
    '',
    '',
    '---',
    `Omnex version: ${ver ? 'v' + ver : '(unknown)'}`,
    'Windows version: ',
    'Game / server type (if relevant): ',
  ].join('\n');
  const url = 'https://github.com/KOBRA1325/Omnex/issues/new'
    + '?labels=bug'
    + '&title=' + encodeURIComponent('[Bug] ')
    + '&body='  + encodeURIComponent(body);
  window.nexus.openExternal(url);
  showToast('🐞', 'Opening bug report in your browser…');
}
function showTextModal(title, text) {
  const existing = document.getElementById('textInfoModal');
  if (existing) existing.remove();
  const overlay = document.createElement('div');
  overlay.id = 'textInfoModal';
  overlay.className = 'modal-overlay open';
  overlay.style.display = 'flex';
  overlay.innerHTML = `
    <div class="modal modal-wide modal-tall" style="width:min(680px, 92vw)">
      <div class="modal-title">
        <span>${escapeHtml(title)}</span>
        <button class="btn-modal-cancel" onclick="closeTextModal()">✕ Close</button>
      </div>
      <div style="padding:14px 20px; overflow-y:auto; flex:1; font-family:'Share Tech Mono',monospace; font-size:11px; line-height:1.7; color:var(--text); white-space:pre-wrap">${escapeHtml(text)}</div>
      <div class="modal-actions">
        <button class="btn-modal-cancel" onclick="closeTextModal()">Close</button>
      </div>
    </div>`;
  document.body.appendChild(overlay);
}
function closeTextModal() {
  const m = document.getElementById('textInfoModal');
  if (m) m.remove();
}

// ── Sidebar ───────────────────────────────────────────────────────────────────
function sidebarItemHtml(s) {
  const isOnline = s.status === 'online', isCrashed = s.status === 'crashed';
  const statusClass = isOnline ? 'online' : isCrashed ? 'crashed' : '';
  const g = GAMES.find(g => g.name === s.game);
  const iconHtml = s.iconImage
    ? `<img src="${fileUrl(s.iconImage)}" alt="" onerror="this.style.display='none'">`
    : s.customIcon
    ? `<span>${escapeHtml(s.customIcon)}</span>`
    : (g ? (g.icon ? `<img src="${g.icon}" alt="${s.game}" onerror="this.style.display='none';this.nextSibling.style.display='flex'"><span class="server-fallback" style="display:none">${g.fallback}</span>` : `<span>${g.fallback||s.game[0]}</span>`) : `<span>${s.game[0]}</span>`);
  const colorStyle = s.color ? ` style="box-shadow: inset 3px 0 0 ${escapeHtml(s.color)}"` : '';
  return `<div class="server-item ${s.id===activeId?'active':''}" draggable="true" data-id="${s.id}"${colorStyle}
      onclick="openServerDash('${s.id}')" oncontextmenu="showServerContextMenu(event, '${s.id}')"
      ondragstart="sbDragStart(event,'${s.id}')" ondragend="sbDragEnd(event)" ondragover="sbDragOver(event)" ondragleave="sbDragLeave(event)" ondrop="sbDrop(event,'${s.id}')">
    <div class="server-item-icon">${iconHtml}</div>
    <div class="server-item-info">
      <div class="server-item-name">${escapeHtml(s.name)}</div>
      <div class="server-item-meta">${s.game} · ${s.port}</div>
    </div>
    <div class="server-status-dot ${statusClass}"></div>
  </div>`;
}

function renderSidebar() {
  const list = document.getElementById('serverList'); if (!list) return;
  const tools = document.getElementById('serverTools'); if (tools) tools.style.display = servers.length ? 'flex' : 'none';
  if (!servers.length) { list.innerHTML = '<div class="empty-msg">No servers yet.<br/>Click + Add Server below.</div>'; return; }
  const q = (serverSearch || '').toLowerCase();
  const match = s => !q || (s.name||'').toLowerCase().includes(q) || (s.game||'').toLowerCase().includes(q);
  const inGroup = gid => servers.filter(s => (s.groupId||'') === gid && match(s)).sort((a,b) => (a.order||0) - (b.order||0));
  const hasGroups = serverGroups.length > 0;
  let html = '';
  for (const g of serverGroups) {
    const gs = inGroup(g.id);
    if (q && !gs.length) continue;              // hide empty groups while searching
    const collapsed = g.collapsed && !q;
    html += `<div class="server-group-hdr" ondragover="sbDragOver(event)" ondragleave="sbDragLeave(event)" ondrop="sbDropGroup(event,'${g.id}')">
      <span class="sg-caret ${collapsed?'':'open'}" onclick="toggleServerGroup('${g.id}')">▸</span>
      <span class="sg-name" onclick="toggleServerGroup('${g.id}')" title="${escapeHtml(g.name)}">${escapeHtml(g.name)}</span>
      <span class="sg-count">${gs.length}</span>
      <span class="sg-actions">
        <button title="Rename" onclick="event.stopPropagation();renameServerGroup('${g.id}')">✎</button>
        <button title="Delete group" onclick="event.stopPropagation();deleteServerGroup('${g.id}')">🗑</button>
      </span>
    </div>`;
    if (!collapsed) {
      html += `<div class="server-group-body" ondragover="sbDragOver(event)" ondragleave="sbDragLeave(event)" ondrop="sbDropGroup(event,'${g.id}')">`;
      html += gs.map(sidebarItemHtml).join('') || `<div class="sg-empty">Drop a server here</div>`;
      html += `</div>`;
    }
  }
  const ung = inGroup('');
  if (ung.length || (!q && hasGroups)) {
    if (hasGroups) html += `<div class="server-group-hdr ungrouped" ondragover="sbDragOver(event)" ondragleave="sbDragLeave(event)" ondrop="sbDropGroup(event,'')"><span class="sg-name" style="opacity:.65">Ungrouped</span><span class="sg-count">${ung.length}</span></div>`;
    html += `<div class="server-group-body" ondragover="sbDragOver(event)" ondragleave="sbDragLeave(event)" ondrop="sbDropGroup(event,'')">`;
    html += ung.map(sidebarItemHtml).join('') || (hasGroups ? `<div class="sg-empty">Drop here</div>` : '');
    html += `</div>`;
  }
  list.innerHTML = html || '<div class="empty-msg-sm" style="padding:10px">No servers match.</div>';
}

// ── Sidebar organization: search, groups, drag-and-drop reorder ─────────────────
function onServerSearch() { serverSearch = document.getElementById('serverSearch')?.value || ''; renderSidebar(); }

function persistServerLayout() {
  const order = servers.map(s => ({ id: s.id, groupId: s.groupId || '', order: s.order || 0 }));
  try { window.nexus.saveServerLayout({ groups: serverGroups, order }); } catch (e) {}
}
// ── In-app text prompt ────────────────────────────────────────────────────────
// Electron does not implement window.prompt() — it throws "prompt() is and will
// not be supported." — so anything calling it died on its first line and the
// button appeared to do nothing. This is the replacement: same shape (resolves
// to the string, or null when cancelled) so callers read the same way.
let _uiPromptResolve = null;
function uiPrompt(message, defaultValue) {
  return new Promise(resolve => {
    const modal = document.getElementById('promptModal');
    const label = document.getElementById('promptModalLabel');
    const input = document.getElementById('promptModalInput');
    if (!modal || !input) { resolve(null); return; }  // never hang if markup is missing
    if (label) label.textContent = message || '';
    input.value = defaultValue == null ? '' : String(defaultValue);
    _uiPromptResolve = resolve;
    showModal('promptModal');
    setTimeout(() => { input.focus(); input.select(); }, 60);
  });
}
function uiPromptSubmit() {
  const input = document.getElementById('promptModalInput');
  const value = input ? input.value : '';
  const done = _uiPromptResolve; _uiPromptResolve = null;
  hideModal('promptModal');
  if (done) done(value);
}
function uiPromptCancel() {
  const done = _uiPromptResolve; _uiPromptResolve = null;
  hideModal('promptModal');
  if (done) done(null);
}
function uiPromptKey(e) {
  if (e.key === 'Enter') { e.preventDefault(); uiPromptSubmit(); }
  else if (e.key === 'Escape') { e.preventDefault(); uiPromptCancel(); }
}

async function createServerGroup() {
  const name = await uiPrompt('New group name:'); if (name == null) return;
  const nm = name.trim(); if (!nm) return;
  serverGroups.push({ id: 'g' + Date.now().toString(36), name: nm, collapsed: false });
  persistServerLayout(); renderSidebar();
}
async function renameServerGroup(gid) {
  const g = serverGroups.find(x => x.id === gid); if (!g) return;
  const name = await uiPrompt('Rename group:', g.name); if (name == null) return;
  const nm = name.trim(); if (!nm) return;
  g.name = nm; persistServerLayout(); renderSidebar();
}
function deleteServerGroup(gid) {
  const g = serverGroups.find(x => x.id === gid); if (!g) return;
  if (!confirm(`Delete group "${g.name}"? Its servers move to Ungrouped (servers aren't deleted).`)) return;
  servers.forEach(s => { if ((s.groupId||'') === gid) s.groupId = ''; });
  serverGroups = serverGroups.filter(x => x.id !== gid);
  persistServerLayout(); renderSidebar();
}
function toggleServerGroup(gid) {
  const g = serverGroups.find(x => x.id === gid); if (!g) return;
  g.collapsed = !g.collapsed; persistServerLayout(); renderSidebar();
}
function sbClearIndicators() { document.querySelectorAll('.server-item.drag-over, .server-group-hdr.drag-over, .server-group-body.drag-over').forEach(el => el.classList.remove('drag-over')); }
function sbDragStart(e, id) { _dragServerId = id; try { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', id); } catch (x) {} e.currentTarget.classList.add('dragging'); }
function sbDragEnd(e) { _dragServerId = null; e.currentTarget.classList.remove('dragging'); sbClearIndicators(); }
function sbDragOver(e) { if (!_dragServerId) return; e.preventDefault(); try { e.dataTransfer.dropEffect = 'move'; } catch (x) {} e.currentTarget.classList.add('drag-over'); }
function sbDragLeave(e) { e.currentTarget.classList.remove('drag-over'); }
function sbMove(dragId, targetGroupId, beforeId) {
  const drag = servers.find(s => s.id === dragId); if (!drag) return;
  drag.groupId = targetGroupId || '';
  const groupList = servers.filter(s => (s.groupId||'') === (targetGroupId||'') && s.id !== dragId).sort((a,b) => (a.order||0) - (b.order||0));
  let idx = beforeId ? groupList.findIndex(s => s.id === beforeId) : groupList.length;
  if (idx < 0) idx = groupList.length;
  groupList.splice(idx, 0, drag);
  groupList.forEach((s, i) => s.order = i);
  persistServerLayout(); renderSidebar();
  if (currentView === 'dashboard') renderDashboard();
}
function sbDrop(e, targetId) {
  e.preventDefault(); e.stopPropagation(); sbClearIndicators();
  if (!_dragServerId || _dragServerId === targetId) return;
  const target = servers.find(s => s.id === targetId); if (!target) return;
  const rect = e.currentTarget.getBoundingClientRect();
  const after = (e.clientY - rect.top) > rect.height / 2;
  const groupList = servers.filter(s => (s.groupId||'') === (target.groupId||'') && s.id !== _dragServerId).sort((a,b) => (a.order||0) - (b.order||0));
  const ti = groupList.findIndex(s => s.id === targetId);
  const beforeId = after ? (groupList[ti+1] ? groupList[ti+1].id : null) : targetId;
  sbMove(_dragServerId, target.groupId || '', beforeId);
}
function sbDropGroup(e, groupId) {
  e.preventDefault(); e.stopPropagation(); sbClearIndicators();
  if (!_dragServerId) return;
  sbMove(_dragServerId, groupId || '', null);
}

// ── Server selection ──────────────────────────────────────────────────────────
// ── Server context menu (right-click in sidebar) ─────────────────────────────
function showServerContextMenu(event, serverId) {
  event.preventDefault();
  event.stopPropagation();
  hideServerContextMenu(); // remove any open menu first

  const s = servers.find(sv => sv.id === serverId);
  if (!s) return;

  const menu = document.createElement('div');
  menu.id = 'serverContextMenu';
  menu.className = 'server-context-menu';
  menu.innerHTML = `
    <div class="scm-item" onclick="ctxSelectServer('${serverId}')">
      <span class="scm-icon">👁</span>Select
    </div>
    <div class="scm-item" onclick="ctxBrowseLocalFiles('${serverId}')">
      <span class="scm-icon">📁</span>Browse local files
    </div>
    <div class="scm-item" onclick="ctxOpenLogFolder('${serverId}')">
      <span class="scm-icon">📄</span>Open logs folder
    </div>
    <div class="scm-divider"></div>
    <div class="scm-item" onclick="ctxCustomizeServer('${serverId}')">
      <span class="scm-icon">🎨</span>Customize look
    </div>
    <div class="scm-item" onclick="ctxRenameServer('${serverId}')">
      <span class="scm-icon">✏️</span>Rename server
    </div>
    <div class="scm-item scm-danger" onclick="ctxRemoveServer('${serverId}')">
      <span class="scm-icon">🗑</span>Remove server
    </div>
  `;
  document.body.appendChild(menu);

  // Position at cursor, clamp to viewport
  const rect = { w: 200, h: menu.offsetHeight || 160 };
  const x = Math.min(event.clientX, window.innerWidth - rect.w - 8);
  const y = Math.min(event.clientY, window.innerHeight - rect.h - 8);
  menu.style.left = x + 'px';
  menu.style.top = y + 'px';

  // Dismiss on click-away or Escape
  setTimeout(() => {
    document.addEventListener('click', hideServerContextMenu, { once: true });
    document.addEventListener('contextmenu', hideServerContextMenu, { once: true });
  }, 0);
}
function hideServerContextMenu() {
  const m = document.getElementById('serverContextMenu');
  if (m) m.remove();
}

// ── Per-server appearance (custom icon + color tag) ───────────────────────────
let _saServerId = null;
const SA_EMOJIS = ['⛏️','🌍','⚔️','🔫','🏰','🚀','🐲','🧟','🌲','🔥','🍖','⭐'];
const SA_COLORS = ['#00e5ff','#4c8dff','#a855f7','#ec4899','#39ff6e','#ffb02e','#ff3b5c','#ffd700'];
function ctxCustomizeServer(id){ hideServerContextMenu(); openServerAppearance(id); }
function openServerAppearance(id){
  const s = servers.find(sv => sv.id === id); if (!s) return;
  _saServerId = id;
  const nm=document.getElementById('saServerName'); if(nm) nm.textContent = s.name;
  const icon=document.getElementById('saIcon'); if(icon) icon.value = s.customIcon || '';
  const sug=document.getElementById('saEmojiSuggest');
  if(sug) sug.innerHTML = SA_EMOJIS.map(e=>`<button class="sa-emoji" onclick="saSetIcon('${e}')">${e}</button>`).join('');
  renderSaColors();
  saUpdateImgButtons();
  showModal('serverAppearanceModal');
}
function closeServerAppearance(){ hideModal('serverAppearanceModal'); }
function saUpdateImgButtons(){
  const s=servers.find(sv=>sv.id===_saServerId); if(!s) return;
  const ci=document.getElementById('saClearIcon'); if(ci) ci.style.display=s.iconImage?'':'none';
  const cb=document.getElementById('saClearBanner'); if(cb) cb.style.display=s.bannerImage?'':'none';
}
function _saRefreshViews(){
  const s=servers.find(sv=>sv.id===_saServerId); if(!s) return;
  renderSidebar(); if(s.id===activeId) renderHeader(); if(currentView==='dashboard') renderDashboard();
  saUpdateImgButtons();
}
async function saPickImage(kind){
  const s=servers.find(sv=>sv.id===_saServerId); if(!s) return;
  try {
    const r=await window.nexus.pickServerImage(s.id, kind);
    if(r && r.ok){ if(kind==='banner') s.bannerImage=r.path; else s.iconImage=r.path; _saRefreshViews(); showToast('🖼️', kind==='banner'?'Banner image set':'Icon image set'); }
    else if(r && r.error){ showToast('❌', r.error); }
  } catch(e){ showToast('❌', e.message); }
}
async function saClearImage(kind){
  const s=servers.find(sv=>sv.id===_saServerId); if(!s) return;
  try{ await window.nexus.clearServerImage(s.id, kind); }catch(e){}
  if(kind==='banner') s.bannerImage=null; else s.iconImage=null;
  _saRefreshViews();
}
function renderSaColors(){
  const s = servers.find(sv => sv.id === _saServerId);
  const cur = ((s && s.color) || '').toLowerCase();
  const box = document.getElementById('saColors'); if(!box) return;
  box.innerHTML =
    `<button class="accent-swatch sa-none ${!cur?'active':''}" title="No color" onclick="saSetColor('')">✕</button>` +
    SA_COLORS.map(c=>`<button class="accent-swatch ${c.toLowerCase()===cur?'active':''}" style="background:${c}" onclick="saSetColor('${c}')"></button>`).join('') +
    `<input type="color" class="accent-custom" value="${/^#[0-9a-f]{6}$/i.test(cur)?cur:'#00e5ff'}" title="Custom color" oninput="saSetColor(this.value)">`;
}
function saSetIcon(e){ const i=document.getElementById('saIcon'); if(i) i.value=e; saApply(); }
async function _saPersist(){
  const s=servers.find(sv=>sv.id===_saServerId); if(!s) return;
  try{ await window.nexus.setServerAppearance(s.id,{icon:s.customIcon||'',color:s.color||''}); }catch(e){}
  renderSidebar(); if(s.id===activeId) renderHeader();
}
async function saApply(){
  const s=servers.find(sv=>sv.id===_saServerId); if(!s) return;
  s.customIcon=(document.getElementById('saIcon')?.value||'').trim();
  await _saPersist();
}
async function saSetColor(c){
  const s=servers.find(sv=>sv.id===_saServerId); if(!s) return;
  s.color=c; renderSaColors(); await _saPersist();
}
async function saClear(){
  const s=servers.find(sv=>sv.id===_saServerId); if(!s) return;
  s.customIcon=''; s.color='';
  const i=document.getElementById('saIcon'); if(i) i.value='';
  if(s.iconImage){ try{ await window.nexus.clearServerImage(s.id,'icon'); }catch(e){} s.iconImage=null; }
  if(s.bannerImage){ try{ await window.nexus.clearServerImage(s.id,'banner'); }catch(e){} s.bannerImage=null; }
  renderSaColors(); await _saPersist();
  _saRefreshViews();
}
function ctxSelectServer(id) {
  hideServerContextMenu();
  selectServer(id);
}
async function ctxBrowseLocalFiles(id) {
  hideServerContextMenu();
  try {
    const r = await window.nexus.openServerFolder(id);
    if (!r?.ok) showToast('❌', r?.error || 'Could not open folder');
  } catch(e) {
    showToast('❌', e.message);
  }
}
async function ctxOpenLogFolder(id) {
  hideServerContextMenu();
  try { await window.nexus.openLogFolder(id); }
  catch(e) { showToast('❌', e.message); }
}
async function ctxRenameServer(id) {
  hideServerContextMenu();
  const s = servers.find(sv => sv.id === id);
  if (!s) return;
  // Simple inline prompt using our own modal since Electron blocks window.prompt
  showRenameModal(s);
}
function showRenameModal(server) {
  const existing = document.getElementById('renameModal');
  if (existing) existing.remove();

  const overlay = document.createElement('div');
  overlay.id = 'renameModal';
  overlay.className = 'modal-overlay open';
  overlay.style.display = 'flex';
  overlay.innerHTML = `
    <div class="modal" style="width:min(440px, 90vw)">
      <div class="modal-title">
        <span>✏️ &nbsp;Rename <span>Server</span></span>
      </div>
      <div style="padding:14px 16px 4px">
        <div style="color:var(--text-dim); font-size:11px; margin-bottom:8px">Current name</div>
        <div style="font-family:'Share Tech Mono',monospace; color:var(--text-bright); margin-bottom:14px; padding:8px 10px; background:var(--surface); border-radius:4px; font-size:12px">${escapeHtml(server.name)}</div>
        <div style="color:var(--text-dim); font-size:11px; margin-bottom:6px">New name</div>
        <input type="text" id="renameServerInput" class="form-input" placeholder="Enter new server name"
          value="${escapeHtml(server.name)}"
          style="width:100%; font-size:13px; pointer-events:auto"
          onkeydown="if(event.key==='Enter'){event.preventDefault();confirmRename('${server.id}');}else if(event.key==='Escape'){cancelRename();}">
        <div style="color:var(--text-dim); font-size:10px; margin-top:6px; line-height:1.5">
          The install folder will keep its current path. Only the display name and game-side ServerName update.
        </div>
      </div>
      <div class="modal-actions">
        <button class="btn-modal-cancel" onclick="cancelRename()">Cancel</button>
        <button class="btn-modal-save" onclick="confirmRename('${server.id}')">💾 Rename</button>
      </div>
    </div>
  `;
  document.body.appendChild(overlay);
  setTimeout(() => {
    const inp = document.getElementById('renameServerInput');
    if (inp) { inp.focus(); inp.select(); }
  }, 50);
}
function cancelRename() {
  const m = document.getElementById('renameModal');
  if (m) m.remove();
}
async function confirmRename(id) {
  const inp = document.getElementById('renameServerInput');
  if (!inp) return;
  const newName = inp.value.trim();
  if (!newName) { showToast('⚠️', 'Name cannot be empty'); return; }
  if (newName.length > 60) { showToast('⚠️', 'Name too long (max 60 chars)'); return; }
  const s = servers.find(sv => sv.id === id);
  if (!s) return;
  if (newName === s.name) { cancelRename(); return; }
  try {
    const r = await window.nexus.renameServer(id, newName);
    if (r?.ok) {
      s.name = newName;
      cancelRename();
      renderSidebar();
      if (activeId === id) renderHeader();
      showToast('✅', `Renamed to "${newName}". Restart the server for the in-game name to update.`);
    } else {
      showToast('❌', r?.error || 'Rename failed');
    }
  } catch(e) {
    showToast('❌', e.message);
  }
}

// Accurate Remove confirmation depending on how the server got here.
function removeServerMessage(s) {
  if (s.copiedIntoOmnex)
    return `Remove "${s.name}"?\n\nThis deletes Omnex's own copy of the server. Your original imported folder is left completely untouched.`;
  if (s.imported)
    return `Remove "${s.name}" from Omnex?\n\nYour original folder and files will NOT be deleted — this only removes it from the list.`;
  return `Remove "${s.name}"?\n\nThis permanently deletes its installed server files and cannot be undone.`;
}

async function ctxRemoveServer(id) {
  hideServerContextMenu();
  const s = servers.find(sv => sv.id === id);
  if (!s) return;
  if (!confirm(removeServerMessage(s))) return;
  try {
    await window.nexus.removeServer(id);
    servers = servers.filter(sv => sv.id !== id);
    if (activeId === id) activeId = null;
    renderSidebar();
    if (servers.length === 0) showView('dashboard');
    else if (!activeId) selectServer(servers[0].id);
    showToast('🗑', 'Server removed');
  } catch(e) {
    showToast('❌', e.message);
  }
}

async function selectServer(id) {
  if (!id) return;
  activeId = id; uptimeSec = 0;
  clearInterval(statsInterval); clearInterval(uptimeInterval);
  renderSidebar(); renderHeader();
  // Show only the selected server's console: clear the view, then replay THIS
  // server's own buffered output so switching between servers keeps each one's
  // history separate instead of wiping it.
  const out = document.getElementById('consoleOutput'); if (out) out.innerHTML = '';
  _consoleBuf = []; // drop any pending lines queued from the previous server
  const s = servers.find(sv => sv.id === id);
  // Tabs are per-game: Minecraft gets Chat + Map; Terraria gets Map; Palworld gets
  // Activity + Broadcast; FS25 gets Web Admin.
  const isMc = !!(s && s.game === 'Minecraft');
  const isFs = !!(s && s.game === 'Farming Simulator 25');
  const isTerraria = !!(s && s.game === 'Terraria');
  const isPal = !!(s && s.game === 'Palworld');
  const isAsa = !!(s && s.game === 'Ark: Survival Ascended');
  const tabs = document.getElementById('serverTabs');
  if (tabs) tabs.style.display = (isMc || isFs || isTerraria || isPal || isAsa) ? 'flex' : 'none';
  const bAct  = document.getElementById('tabBtnActivity'); if (bAct) bAct.style.display = (isMc || isTerraria || isPal || isAsa) ? '' : 'none';
  const bChat = document.getElementById('tabBtnChat');  if (bChat)  { bChat.style.display = (isMc || isTerraria || isPal || isAsa) ? '' : 'none'; bChat.textContent = isPal ? 'Broadcast' : 'Chat'; }
  const bMap  = document.getElementById('tabBtnMap');   if (bMap)   bMap.style.display   = (isMc || isTerraria || isPal || isAsa) ? '' : 'none';
  const bPanel= document.getElementById('tabBtnPanel'); if (bPanel) bPanel.style.display = isFs ? '' : 'none';
  switchServerTab('console');
  renderCrashBanner();   // whatever killed this server last time, if anything
  if (isMc || isTerraria || isPal || isAsa) loadActivity(id);
  const chatOut = document.getElementById('chatOutput');
  if (chatOut) chatOut.innerHTML = `<div class="empty-msg-sm" style="padding:12px">${isPal ? 'Send an announcement to all players. (Palworld can\'t relay players\' chat back.)' : 'No chat yet.'}</div>`;
  const chatIn = document.getElementById('chatInput');
  if (chatIn) chatIn.placeholder = isPal ? 'Broadcast a message to all players…' : 'Send a message to players…';
  try {
    const hist = await window.nexus.getConsole(id);
    if (id === activeId && Array.isArray(hist)) hist.forEach(l => appendLog(l.type, l.text, l.ts));
  } catch(e) {}
  if (id === activeId && s) {
    appendLog('dim', `— Viewing ${s.name} [${s.game}] · Port ${s.port} —`);
    if (s.game === 'Minecraft') {
      checkJavaStatus(s.id);
      // Backfill the mod loader from the install folder if it wasn't recorded
      // (older installs), so the header + Mods browser know it's Fabric/Forge/etc.
      if (!['paper','fabric','forge','neoforge','quilt'].includes(s.mcType)) {
        window.nexus.detectMcLoader(s.id).then(r => {
          if (r && r.detected && r.loader && r.loader !== s.mcType && id === activeId) {
            s.mcType = r.loader; renderHeader();
          }
        }).catch(()=>{});
      }
    }
  }
  try {
    const bundle = await window.nexus.getServerBundle(id);
    if (bundle?.ok) {
      if (bundle.schedules) schedules = bundle.schedules;
      renderSchedules();
      renderBackupCardWithData(s, bundle.backups||[], bundle.backupSettings||{});
      renderNotesFromBundle(bundle);
      renderPlayerList(bundle.players||[]);
    } else {
      renderSchedules(); renderBackupCard(); renderNotes(); renderPlayerList([]);
    }
  } catch(e) {
    renderSchedules(); renderBackupCard(); renderNotes(); renderPlayerList([]);
  }
  renderConfigCard(); renderNetworkCard();
  startStatsPolling();
  if (s?.status === 'online') startUptimeCounter();
}


// ── Console status badge ──────────────────────────────────────────────────────
function updateConsoleBadge() {
  const badge = document.getElementById('liveBadge');
  if (!badge) return;
  const s = getActive();
  // Clear all status classes
  badge.classList.remove('installing','updating','offline','crashed');
  if (!s) {
    badge.classList.add('offline');
    badge.innerHTML = '<div class="live-dot"></div> IDLE';
    return;
  }
  switch (s.status) {
    case 'installing':
      badge.classList.add('installing');
      badge.innerHTML = '<div class="live-dot"></div> INSTALLING';
      break;
    case 'updating':
      badge.classList.add('updating');
      badge.innerHTML = '<div class="live-dot"></div> UPDATING';
      break;
    case 'starting':
      badge.classList.add('updating');
      badge.innerHTML = '<div class="live-dot"></div> STARTING';
      break;
    case 'online':
      badge.innerHTML = '<div class="live-dot"></div> LIVE';
      break;
    case 'crashed':
      badge.classList.add('crashed');
      badge.innerHTML = '<div class="live-dot"></div> CRASHED';
      break;
    case 'error':
      badge.classList.add('crashed');
      badge.innerHTML = '<div class="live-dot"></div> ERROR';
      break;
    default:
      badge.classList.add('offline');
      badge.innerHTML = '<div class="live-dot"></div> OFFLINE';
  }
}

// ── Header ────────────────────────────────────────────────────────────────────
function renderHeader() {
  const s = getActive();
  const hdrName   = document.getElementById('hdrName');
  const hdrMeta   = document.getElementById('hdrMeta');
  const hdrStatus = document.getElementById('hdrStatus');
  if (!hdrName) return;
  if (!s) {
    hdrName.textContent = 'No server selected'; hdrMeta.textContent = ''; if(hdrStatus) hdrStatus.textContent='';
    ['btnStart','btnStop','btnRestart','btnUpdate','btnSchedule','btnBackup','btnMore','btnRemove'].forEach(id => {
      const el = document.getElementById(id); if(el) el.disabled = true;
    });
    const bm=document.getElementById('btnMods'); if(bm) bm.style.display='none';
    updateConsoleBadge();
    return;
  }
  const isOnline = s.status === 'online';
  const isBusy = ['installing','updating','starting'].includes(s.status);
  const isInstalled = !!s.execPath; // Has been installed (executable found)
  const canStart = isInstalled && !isOnline && !isBusy;
  hdrName.textContent = s.name;
  hdrMeta.textContent = `${s.port}  ${s.game}${s.mcVersion?' v'+s.mcVersion:''}${s.mcType&&s.mcType!=='vanilla'?' '+s.mcType:''}`;
  const hi = document.getElementById('hdrIcon');
  if (hi) {
    const g = GAMES.find(gg => gg.name === s.game);
    if (s.iconImage) hi.innerHTML = `<img src="${fileUrl(s.iconImage)}" alt="" style="width:100%;height:100%;object-fit:cover;border-radius:inherit">`;
    else hi.textContent = s.customIcon || (g && g.fallback) || '🎮';
    hi.style.boxShadow = s.color ? `inset 3px 0 0 ${s.color}` : 'none';
  }
  if (hdrStatus) {
    const statusLabel = (s.status||'offline').toUpperCase();
    const statusColor = isOnline ? 'var(--green)' : s.status==='crashed' ? 'var(--red)' : 'var(--text-dim)';
    hdrStatus.innerHTML = `<span style="color:${statusColor}">● ${statusLabel}</span>`;
  }
  const btnStart   = document.getElementById('btnStart');
  const btnStop    = document.getElementById('btnStop');
  const btnRestart = document.getElementById('btnRestart');
  const btnUpdate  = document.getElementById('btnUpdate');
  const btnConfig  = document.getElementById('btnConfig');
  const btnSched   = document.getElementById('btnSchedule');
  const btnBackup  = document.getElementById('btnBackup');
  const btnMore    = document.getElementById('btnMore');
  const btnLogs    = document.getElementById('btnLogs');
  const btnMods    = document.getElementById('btnMods');
  const btnWS      = document.getElementById('btnWorkshop');
  const btnRemove = document.getElementById('btnRemove');
  if(btnStart) {
    btnStart.disabled = !canStart;
    btnStart.title = !isInstalled ? 'Server not yet installed' : isBusy ? 'Server is busy' : isOnline ? 'Already running' : 'Start server';
  }
  if(btnStop)    btnStop.disabled    = !isOnline || isBusy;
  if(btnRestart) btnRestart.disabled = !isOnline || isBusy;
  if(btnUpdate)  btnUpdate.disabled  = isBusy;
  if(btnConfig)  btnConfig.disabled  = !s.installDir;
  if(btnSched)   btnSched.disabled   = false;
  if(btnBackup)  btnBackup.disabled  = isBusy;
  if(btnMore)    btnMore.disabled    = false;
  if(btnLogs)    btnLogs.disabled    = false;
  if(btnMods) {
    // Show for every Minecraft server so it's discoverable; the browser itself
    // explains when a server (Vanilla) can't load mods. Also show for tModLoader.
    const isTml = s.game==='Terraria' && s.terrariaType==='tmodloader';
    const isAsaMods = s.game==='Ark: Survival Ascended';
    const isFivem = s.game==='FiveM';
    btnMods.style.display = (s.game==='Minecraft' || isTml || isAsaMods || isFivem) ? '' : 'none';
    btnMods.disabled = false;
  }
  if(btnWS) btnWS.style.display = 'none';
  if(btnRemove) btnRemove.disabled = isBusy;
  updateConsoleBadge();
}

// ── Stats ─────────────────────────────────────────────────────────────────────
function startStatsPolling() {
  clearInterval(statsInterval);
  statsInterval = setInterval(async () => {
    const s = getActive(); if (!s || s.status !== 'online') return;
    try { const stats = await window.nexus.getStats(); renderStats(stats); } catch(e) {}
  }, 2000);
}
let uptimeStart = 0;
function startUptimeCounter() {
  clearInterval(uptimeInterval);
  // Anchor to the active server's real start time (from the main process) so
  // uptime reflects that specific server and survives switching views — it only
  // resets when the server itself is actually (re)started. Falls back to "now"
  // if we don't have a start time yet.
  const s = servers.find(sv => sv.id === activeId);
  uptimeStart = (s && s.startedAt) ? s.startedAt : Date.now();
  const tick = () => {
    uptimeSec = Math.floor((Date.now() - uptimeStart) / 1000);
    const el = document.getElementById('statUptime'); if(el) el.textContent = formatUptime(uptimeSec);
  };
  tick(); // paint immediately so switching servers shows the right value at once
  uptimeInterval = setInterval(tick, 1000);
}
function renderStats(stats) {
  const cpu = document.getElementById('statCpu');
  const ram = document.getElementById('statRam');
  const bar_cpu = document.getElementById('barCpu');
  const bar_ram = document.getElementById('barRam');
  if (!stats) {
    if(cpu) cpu.textContent='—'; if(ram) ram.textContent='—';
    if(bar_cpu) bar_cpu.style.width='0%'; if(bar_ram) bar_ram.style.width='0%';
    clearChartData(); return;
  }
  if(cpu) cpu.textContent = stats.systemCpu+'%';
  if(ram) ram.textContent = stats.systemRam+'%';
  if(bar_cpu) bar_cpu.style.width = stats.systemCpu+'%';
  if(bar_ram) bar_ram.style.width = stats.systemRam+'%';
  pushChartData(stats.systemCpu||0, stats.systemRam||0);
}
function pushChartData(cpu, ram) {
  chartData.cpu.push(cpu); chartData.ram.push(ram);
  if (chartData.cpu.length > 60) { chartData.cpu.shift(); chartData.ram.shift(); }
  drawChart();
}
function clearChartData() { chartData.cpu.fill(0); chartData.ram.fill(0); drawChart(); }
function drawChart() {
  const canvas = document.getElementById('statsChart'); if (!canvas || !canvas.offsetWidth) return;
  const ctx = canvas.getContext('2d'), W = canvas.offsetWidth, H = canvas.offsetHeight;
  canvas.width = W; canvas.height = H; ctx.clearRect(0,0,W,H);
  ctx.strokeStyle='rgba(255,255,255,0.04)'; ctx.lineWidth=1;
  [25,50,75].forEach(p => { const y=H-(p/100)*H; ctx.beginPath(); ctx.moveTo(0,y); ctx.lineTo(W,y); ctx.stroke(); });
  const drawLine = (data, color, glow) => {
    if (data.every(v=>v===0)) return;
    const step = W/(60-1); ctx.beginPath();
    data.forEach((v,i) => { const x=i*step, y=H-(v/100)*H; i===0?ctx.moveTo(x,y):ctx.lineTo(x,y); });
    ctx.shadowBlur=6; ctx.shadowColor=glow; ctx.strokeStyle=color; ctx.lineWidth=1.5; ctx.stroke(); ctx.shadowBlur=0;
    ctx.lineTo(W,H); ctx.lineTo(0,H); ctx.closePath();
    const grad=ctx.createLinearGradient(0,0,0,H);
    grad.addColorStop(0,color.replace(')',',.18)').replace('rgb','rgba'));
    grad.addColorStop(1,color.replace(')',',.00)').replace('rgb','rgba'));
    ctx.fillStyle=grad; ctx.fill();
  };
  const accentRgb=(getComputedStyle(document.documentElement).getPropertyValue('--accent-rgb')||'0,229,255').trim();
  const accentCol='rgb('+accentRgb+')';
  drawLine(chartData.cpu,accentCol,accentCol);
  drawLine(chartData.ram,'rgb(57,255,110)','#39ff6e');
  ctx.font='9px Share Tech Mono,monospace'; ctx.fillStyle='rgba('+accentRgb+',0.7)'; ctx.fillText('CPU',4,11);
  ctx.fillStyle='rgba(57,255,110,0.7)'; ctx.fillText('RAM',30,11);
}

// ── Server actions ────────────────────────────────────────────────────────────
async function serverAction(action) {
  const s = getActive(); if (!s) return;
  try {
    if (action === 'start') {
      await window.nexus.startServer(s.id);
      s.status = 'online'; renderHeader(); renderSidebar();
      startStatsPolling(); startUptimeCounter();
      if(currentView==='dashboard') renderDashboard();
      try { window.nexus.trayRebuild(); } catch(e) {}
    } else if (action === 'stop') {
      await window.nexus.stopServer(s.id);
    } else if (action === 'restart') {
      await window.nexus.stopServer(s.id);
      setTimeout(() => window.nexus.startServer(s.id), 2000);
    }
  } catch(err) { showToast('❌', err.message); }
}
async function updateCurrentServer() {
  const s = getActive(); if (!s) return;
  await window.nexus.updateServer(s.id);
  showToast('🔄', 'Update started...');
}
async function sendCommand() {
  const s = getActive(); if (!s) return;
  if (s.status !== 'online') { showToast('⚠️','Start the server first'); return; }
  const inp = document.getElementById('consoleInput'); if (!inp) return;
  const cmd = inp.value.trim(); if (!cmd) return;
  appendLog('cmd', `> ${cmd}`);
  inp.value = '';
  try {
    const r = await window.nexus.sendCommand(s.id, cmd);
    if (r && r.ok === false) showToast('❌', r.error || 'Command failed');
  } catch(e) { showToast('❌', e.message); }
}
function handleCmd(e) {
  if (e.key === 'Enter') { e.preventDefault(); sendCommand(); }
}
async function removeCurrentServer() {
  const s = getActive(); if (!s) return;
  if (!confirm(removeServerMessage(s))) return;
  const removedName = s.name;
  clearInterval(statsInterval); clearInterval(uptimeInterval);
  await window.nexus.removeServer(s.id);
  servers = await window.nexus.getServers();
  activeId = null;
  const out = document.getElementById('consoleOutput'); if(out) out.innerHTML='';
  const hdrName = document.getElementById('hdrName'); if(hdrName) hdrName.textContent='No server selected';
  const hdrMeta = document.getElementById('hdrMeta'); if(hdrMeta) hdrMeta.textContent='';
  ['btnStart','btnStop','btnRestart','btnUpdate','btnSchedule','btnBackup','btnMore'].forEach(id => {
    const el = document.getElementById(id); if(el) el.disabled=true;
  });
  renderStats(null); renderPlayerList([]); renderSidebar();
  showView('dashboard'); renderDashboard();
  showToast('🗑️', `${removedName} removed`);
}

// ── Add Server Modal ──────────────────────────────────────────────────────────
function openAddModal() {
  selectedGame = GAMES[0]; selectedMcType = 'vanilla'; selectedTerrariaType = 'vanilla'; addModalMode = 'install';
  // Drop any pack chosen last time, and put the version picker back.
  _mrpack = null;
  const vRow = document.getElementById('mcVersionRow'); if (vRow) vRow.style.display = '';
  const pRow = document.getElementById('mrpackRow');   if (pRow) pRow.style.display = 'none';
  const pHost = document.getElementById('mrpackPicked'); if (pHost) pHost.innerHTML = '';
  renderGameGrid();
  const nameInput = document.getElementById('newSrvName');
  const portInput = document.getElementById('newSrvPort');
  if (!nameInput || !portInput) { showModal('addModal'); return; }
  nameInput.disabled = false; nameInput.style.opacity='1'; nameInput.style.pointerEvents='auto';
  nameInput.value = ''; portInput.value = GAMES[0].port;
  // Reset the Import tab to a clean slate each time the modal opens.
  importDetectedGame = null;
  ['importPath','importName','importPort'].forEach(id => { const el=document.getElementById(id); if(el) el.value=''; });
  const dh=document.getElementById('importDetectHint'); if(dh) dh.style.display='none';
  updateInstallInfo(); updateInstallBtn(); updateMcVisibility();
  showModal('addModal');
  setTimeout(() => { nameInput.focus(); }, 150);
  setTimeout(() => { try { switchAddTab('install'); } catch(e){} }, 50);
  setTimeout(() => { try { loadTemplatesForModal(); } catch(e){} }, 50);
}
function closeAddModal() { hideModal('addModal'); }

function renderGameGrid() {
  const grid = document.getElementById('gameGrid'); if (!grid) return;
  grid.innerHTML = GAMES.map((g, i) => `
    <div class="game-option ${g.name===selectedGame.name?'selected':''}" onclick="pickGame(${i})">
      <div class="game-img-wrap">
        ${g.icon ? `<img src="${g.icon}" alt="${g.name}" onerror="this.style.display='none';this.nextElementSibling.style.display='flex'">` : `<span style="display:flex; align-items:center; justify-content:center; height:100%; font-size:32px">${g.fallback||'🎮'}</span>`}
        <span class="game-fallback" style="display:none">${g.fallback}</span>
      </div>
      <span class="name">${g.name}</span>
    </div>`).join('');
}
function pickGame(i) {
  selectedGame = GAMES[i]; renderGameGrid();
  const portInput = document.getElementById('newSrvPort');
  if(portInput) portInput.value = selectedGame.port;
  updateInstallInfo(); updateInstallBtn(); updateMcVisibility();
}
function updateInstallBtn() {
  const btn = document.getElementById('btnInstall'); if(!btn) return;
  btn.textContent = addModalMode === 'import' ? '📂 Import Server' : '⬇ Install Server';
  btn.style.borderColor=''; btn.style.color=''; btn.style.background='';
}
function updateMcVisibility() {
  const mc = document.getElementById('mcOptions'); if(mc){
    const isMc = selectedGame.name === 'Minecraft';
    mc.style.display = isMc ? '' : 'none';
    if (isMc) loadMcVersions(); // populate the version dropdown when Minecraft is selected
  }
  const tr = document.getElementById('terrariaOptions'); if(tr){
    tr.style.display = selectedGame.name === 'Terraria' ? '' : 'none';
  }
  const asa = document.getElementById('asaOptions'); if(asa){
    asa.style.display = selectedGame.name === 'Ark: Survival Ascended' ? '' : 'none';
  }
}
function pickMcType(type) {
  selectedMcType = type;
  document.querySelectorAll('#mcTypeGrid .mc-type-btn').forEach(b => b.classList.toggle('active', b.dataset.type===type));
  // A .mrpack carries its own loader and Minecraft version, so the version
  // picker gives way to the pack's own details.
  const isPack = type === 'mrpack';
  const verRow = document.getElementById('mcVersionRow');
  const packRow = document.getElementById('mrpackRow');
  if (verRow)  verRow.style.display  = isPack ? 'none' : '';
  if (packRow) packRow.style.display = isPack ? '' : 'none';
  if (isPack) { if (!_mrpack) chooseMrpack(); updateInstallInfo(); return; }
  _mrpack = null;
  loadMcVersions(); // version list differs per type (vanilla/paper/fabric)
  updateInstallInfo();
}

// ── Install from a Modrinth modpack ──────────────────────────────────────────
// The pack is read up front so the dialog can show what it actually contains
// before anything is downloaded.
let _mrpack = null;
async function chooseMrpack() {
  const host = document.getElementById('mrpackPicked');
  if (host) host.innerHTML = '<span style="font-size:11px;color:var(--text-dim)">Reading pack…</span>';
  let r;
  try { r = await window.nexus.readMrpack(); }
  catch (e) { r = { ok: false, error: e.message }; }

  if (!r || !r.ok) {
    _mrpack = null;
    if (host) {
      host.innerHTML = (r && r.canceled)
        ? `<button class="btn-modal-cancel" style="font-size:11px;padding:7px 12px" onclick="chooseMrpack()">📦 Choose a .mrpack file…</button>`
        : `<div style="font-size:11px;color:var(--red,#ff3b5c);margin-bottom:6px">${escapeHtml((r && r.error) || 'Could not read that pack')}</div>
           <button class="btn-modal-cancel" style="font-size:11px;padding:7px 12px" onclick="chooseMrpack()">📦 Choose another file…</button>`;
    }
    updateInstallInfo();
    return;
  }

  _mrpack = r;
  // Name the server after the pack unless the user already typed something.
  const nameEl = document.getElementById('newSrvName');
  if (nameEl && !nameEl.value.trim()) nameEl.value = r.name;
  if (host) {
    host.innerHTML = `
      <div style="font-size:12px;color:var(--text-bright);font-weight:600">${escapeHtml(r.name)}</div>
      <div style="font-size:11px;color:var(--text-dim);margin-top:3px">
        ${escapeHtml(r.mcType)} ${escapeHtml(r.mcVersion)} ·
        ${r.fileCount} mod${r.fileCount !== 1 ? 's' : ''}${r.overrideCount ? ` + ${r.overrideCount} bundled file${r.overrideCount !== 1 ? 's' : ''}` : ''}
      </div>
      ${r.note ? `<div style="font-size:10px;color:var(--yellow);margin-top:4px">${escapeHtml(r.note)}</div>` : ''}
      <button class="btn-modal-cancel" style="font-size:11px;padding:5px 10px;margin-top:7px" onclick="chooseMrpack()">Choose a different pack</button>`;
  }
  updateInstallInfo();
}
function pickTerrariaType(type) {
  selectedTerrariaType = type;
  document.querySelectorAll('#terrariaTypeGrid .mc-type-btn').forEach(b => b.classList.toggle('active', b.dataset.ttype===type));
  updateInstallInfo();
}
function updateInstallInfo() {
  const g = selectedGame;
  const steamGames = ['CS2','Valheim','Rust','Satisfactory','Project Zomboid','Ark: Survival Evolved','Ark: Survival Ascended','V Rising','Terraria','7 Days to Die','Palworld','Enshrouded'];
  const isSteam = steamGames.includes(g.name);
  const existing = servers.filter(s => s.game === g.name);
  const countNote = existing.length > 0 ? ` You already have ${existing.length} ${g.name} server${existing.length>1?'s':''} — this will create a new one.` : '';  const el = document.getElementById('installInfoText'); if(!el) return;
  const info = g.importOnly
    ? `${g.name} is import-only — install its dedicated server from your own account, then use the Import tab to add it. Omnex can't download it automatically.`
    : (g.name === 'Minecraft' && selectedMcType === 'mrpack')
    ? (_mrpack
        ? `Omnex will install ${_mrpack.mcType} ${_mrpack.mcVersion}, then fetch this pack's ${_mrpack.fileCount} mod${_mrpack.fileCount!==1?'s':''} from Modrinth${_mrpack.overrideCount?` and unpack ${_mrpack.overrideCount} file${_mrpack.overrideCount!==1?'s':''} it carries itself`:''}. Client-only mods are skipped.`
        : `Choose a .mrpack file — the pack decides the loader and Minecraft version, and Omnex installs both along with its mods.`)
    : g.name === 'FiveM'
    ? `Omnex will download the recommended FXServer build + default resources (no Steam/account needed). You'll need a FREE Cfx.re license key from keymaster.fivem.net — add it in Config, then Start. RP frameworks (QBCore/ESX) are add-ons you install after.`
    : g.name === 'Arma Reforger'
    ? `Omnex will download SteamCMD and install the Arma Reforger dedicated server. No Steam account required. ⚠ It is a large install — around 10 GB — so make sure you have the space free.`
    : g.name === 'Arma 3'
    ? `Omnex will install the Arma 3 dedicated server (Steam app 233780) via SteamCMD. This is the one game that needs a Steam login — Steam refuses anonymous downloads for it, so connect your account in Settings → Connections first.`
    : g.name === 'Terraria'
    ? (selectedTerrariaType === 'tmodloader'
        ? `Omnex will install the tModLoader dedicated server via SteamCMD (free, no Steam account) and configure it. Mods are added after install from the Mods panel.`
        : `Omnex will download the official Terraria Dedicated Server from terraria.org and configure it automatically. No Steam account required.`)
    : (isSteam
      ? `Omnex will download SteamCMD and install the ${g.name} dedicated server. No Steam account required.`
      : `Omnex will download the latest ${g.name} server JAR and configure it automatically.`);
  el.textContent = info + countNote;
  document.getElementById('installInfo').style.borderColor='';
  document.getElementById('installInfo').style.background='';
}
function addModalAction() { addModalMode === 'install' ? installServer() : doImportServer(); }
async function installServer() {
  if (selectedGame.importOnly) {
    showToast('📂', `${selectedGame.name} is import-only — switch to the Import tab after installing it from your account.`);
    switchAddTab('import');
    return;
  }
  const nameInput = document.getElementById('newSrvName');
  const portInput = document.getElementById('newSrvPort');
  if (!nameInput || !portInput) return;
  const name = nameInput.value.trim() || `${selectedGame.name} Server`;
  const port = portInput.value.trim() || selectedGame.port;
  const btn  = document.getElementById('btnInstall'); if(btn) { btn.disabled=true; btn.textContent='Installing...'; }  // Note: If Steam Guard times out, the user needs to approve in their Steam Mobile app
  // within 30 seconds of the install starting
  let mcVersion = 'latest';
  let mcType = selectedMcType;
  let mrpackPath;
  if (selectedGame.name === 'Minecraft') {
    if (selectedMcType === 'mrpack') {
      // The pack decides the loader and the version; "mrpack" is only a choice
      // in the dialog, never a value the rest of Omnex sees.
      if (!_mrpack) {
        if (btn) { btn.disabled = false; btn.textContent = '⬇ Install Server'; }
        showToast('⚠️', 'Choose a .mrpack file first');
        return;
      }
      mcType = _mrpack.mcType;
      mcVersion = _mrpack.mcVersion;
      mrpackPath = _mrpack.path;
    } else {
      try {
        const verEl = document.getElementById('mcVersionSelect');
        if (verEl) mcVersion = verEl.value || 'latest';
      } catch(e) {}
    }
  }
  // Close modal immediately - install runs in background
  closeAddModal();
  showToast('⬇️', `Installing ${name}... watch the console`);
  try {
    const result = await window.nexus.installServer({ name, port, game: selectedGame.name, icon: selectedGame.icon, fallback: selectedGame.fallback, mcType, mcVersion, mrpackPath, terrariaType: selectedTerrariaType });
    if (!result.ok) showToast('❌', result.error||'Install failed');
  } catch(err) { showToast('❌', err.message); }
  if(btn){btn.disabled=false; btn.textContent='⬇ Install Server';}
}

// ── Import Server ─────────────────────────────────────────────────────────────
function switchAddTab(mode) {
  addModalMode = mode;
  const ip = document.getElementById('installPanel'), ep = document.getElementById('importPanel');
  if(ip) ip.style.display = mode==='install'?'':'none';
  if(ep) ep.style.display = mode==='import'?'':'none';
  // The "Select Game" grid belongs to Install only — Import auto-detects the game.
  const sg = document.getElementById('selectGameRow');
  if(sg) sg.style.display = mode==='install'?'':'none';
  const ti = document.getElementById('tabInstall'), te = document.getElementById('tabImport');
  if(ti) ti.classList.toggle('active', mode==='install');
  if(te) te.classList.toggle('active', mode==='import');
  updateInstallBtn();
  if(mode==='import'){ const h=document.getElementById('importDetectHint'); if(h) h.style.display='none'; }
}
async function browseImportFolder() {
  const folder = await window.nexus.browseFolder(); if(!folder) return;
  const p = document.getElementById('importPath'); if(p) p.value = folder;
  const name = document.getElementById('importName');
  if(name && !name.value) name.value = folder.split(/[\\/]/).pop();
  // Auto-detect the game and port from the folder contents.
  const hint = document.getElementById('importDetectHint');
  const setHint = (text, ok) => { if(hint){ hint.textContent=text; hint.style.color=ok?'var(--green)':'var(--red)'; hint.style.display='block'; } };
  importDetectedGame = null;
  try {
    const d = await window.nexus.detectServer(folder);
    if (d && d.ok && d.game) {
      importDetectedGame = GAMES.find(x => x.name === d.game) || { name:d.game, port:d.port||'', icon:'', fallback:'🎮' };
      const portEl = document.getElementById('importPort');
      if (portEl) portEl.value = d.port || importDetectedGame.port || '';
      setHint(`✓ Detected ${d.game}${d.port ? ' · port ' + d.port : ''}`, true);
    } else {
      setHint("Couldn't recognize a game in that folder. Make sure it's a server folder containing the server's files.", false);
    }
  } catch(e) {
    setHint('Detection failed: ' + e.message, false);
  }
}
async function doImportServer() {
  const importPath = document.getElementById('importPath')?.value.trim();
  if (!importPath) { showToast('⚠️','Select a server folder first'); return; }
  if (!importDetectedGame) { showToast('⚠️',"Couldn't detect the game — pick a folder that contains the server files"); return; }
  const name = document.getElementById('importName')?.value.trim() || `${importDetectedGame.name} Server`;
  const port = document.getElementById('importPort')?.value.trim() || importDetectedGame.port;
  const btn = document.getElementById('btnInstall'); if(btn){btn.disabled=true;btn.textContent='Importing...';}
  closeAddModal();
  // The server is added via the 'server-added' event and finalized on
  // 'install-complete' (same as install), so we don't push it here.
  showToast('📂', `Importing ${name} — copying files, watch the console...`);
  try {
    const result = await window.nexus.importServer({ name, port, game:importDetectedGame.name, icon:importDetectedGame.icon, fallback:importDetectedGame.fallback, importDir:importPath });
    if (!result.ok) showToast('❌', result.error||'Import failed');
  } catch(e) { showToast('❌', e.message); }
  if(btn){btn.disabled=false;btn.textContent='📂 Import Server';}
}

// ── Templates ─────────────────────────────────────────────────────────────────
async function loadTemplatesForModal() {
  try {
    const templates = await window.nexus.getTemplates();
    const row  = document.getElementById('templatesRow');
    const list = document.getElementById('templateList');
    if (!row || !list) return;
    if (!templates.length) { row.style.display='none'; return; }
    row.style.display='block';
    list.innerHTML = templates.map(t => `
      <div class="template-item" onclick="applyTemplate('${t.id}')">
        <span class="template-name">${escapeHtml(t.name)}</span>
        <span class="template-meta">${t.game}${t.mcVersion?` ${t.mcVersion}`:''}</span>
        <button class="btn-storage-action btn-warn" style="margin-left:auto" onclick="deleteTemplate(event,'${t.id}')">✕</button>
      </div>`).join('');
  } catch(e) {}
}
async function applyTemplate(id) {
  try {
    const templates = await window.nexus.getTemplates();
    const t = templates.find(t => t.id === id); if(!t) return;
    const gi = GAMES.findIndex(g => g.name === t.game); if(gi>=0) pickGame(gi);
    const n = document.getElementById('newSrvName'); if(n) n.value = t.name;
    const p = document.getElementById('newSrvPort'); if(p) p.value = t.port||'';
    if(t.mcType) selectedMcType = t.mcType;
    showToast('📋', `Template applied: ${t.name}`);
  } catch(e) {}
}
async function deleteTemplate(e, id) {
  e.stopPropagation();
  try { await window.nexus.deleteTemplate(id); loadTemplatesForModal(); showToast('🗑️','Template deleted'); } catch(err){}
}
async function saveAsTemplate() {
  const s = getActive(); if(!s) return; closeMoreMenu();
  const name = await uiPrompt('Template name:', `${s.name} Template`); if(!name || !name.trim()) return;
  const result = await window.nexus.saveTemplate(s.id, name);
  if(result.ok) showToast('📋',`Template "${name}" saved`);
}

// ── Schedules ─────────────────────────────────────────────────────────────────
function openScheduleModal() {
  const el = document.getElementById('schedAction'); if(el) el.value='restart';
  const ef = document.getElementById('schedFreq'); if(ef) ef.value='Daily';
  const et = document.getElementById('schedTime'); if(et) et.value='03:00';
  const bbr = document.getElementById('schedBackupBeforeRestart'); if(bbr) bbr.checked=false;
  onSchedActionChange();
  showModal('schedModal');
}
function closeScheduleModal() { hideModal('schedModal'); }
function onSchedActionChange() {
  const action = document.getElementById('schedAction')?.value;
  const opts = document.getElementById('schedBackupOptions');
  if(opts) opts.style.display = action==='backup' ? 'block' : 'none';
  const warn = document.getElementById('schedWarnOptions');
  if(warn) warn.style.display = (action==='restart'||action==='stop') ? 'block' : 'none';
  const bbr = document.getElementById('schedBackupBeforeRestartRow');
  if(bbr) bbr.style.display = action==='restart' ? 'block' : 'none';
}
async function saveSchedule() {
  const action     = document.getElementById('schedAction')?.value||'restart';
  const freq       = document.getElementById('schedFreq')?.value||'Daily';
  const time       = document.getElementById('schedTime')?.value||'03:00';
  const backupKeep = parseInt(document.getElementById('schedBackupKeep')?.value||'5');
  const warnMinutes = (document.getElementById('schedWarnMinutes')?.value||'')
    .split(',').map(n=>parseInt(n.trim(),10)).filter(n=>Number.isFinite(n)&&n>0);
  const backupBeforeRestart = action==='restart' && !!document.getElementById('schedBackupBeforeRestart')?.checked;
  const labels     = {restart:'Restart',stop:'Stop',start:'Start',backup:'Backup'};
  const freqLabel  = {Daily:'Daily',Hourly:'Hourly',Weekly:'Weekly','6hours':'Every 6h'};
  schedules = await window.nexus.saveSchedule({
    action, freq, time, backupKeep: action==='backup'?backupKeep:undefined,
    warnMinutes: (action==='restart'||action==='stop') ? warnMinutes : undefined,
    backupBeforeRestart,
    label:`${freqLabel[freq]||freq} ${labels[action]}${backupBeforeRestart?' + backup':''}`, serverId:activeId, active:true,
  });
  renderSchedules(); closeScheduleModal(); showToast('⏰','Scheduled task saved');
}
function renderSchedules() {
  const container = document.getElementById('scheduleList'); if(!container) return;
  const filtered = schedules.filter(s => !s.serverId || s.serverId===activeId);
  if (!filtered.length) { container.innerHTML='<div class="empty-msg-sm">No tasks scheduled.</div>'; return; }
  const icons = {restart:'🔄',stop:'⏹',start:'▶',backup:'💾'};
  container.innerHTML = filtered.map(s => {
    const keepTxt = s.action==='backup'&&s.backupKeep>0 ? ` · keep ${s.backupKeep}` : '';
    const warnTxt = (s.warnMinutes&&s.warnMinutes.length) ? ` · warn ${s.warnMinutes.join('/')}m` : '';
    return `<div class="sched-item">
      <div class="sched-icon ${s.action}">${icons[s.action]||'⏰'}</div>
      <div class="sched-info"><div class="sched-name">${escapeHtml(s.label)}</div><div class="sched-time">${s.freq} · ${s.time}${keepTxt}${warnTxt}</div></div>
      <div style="display:flex;gap:5px;align-items:center">
        <button class="sched-toggle ${s.active?'on':''}" onclick="toggleSchedule('${s.id}')"></button>
        <button class="sched-delete" onclick="deleteSchedule('${s.id}')" title="Delete">✕</button>
      </div>
    </div>`;
  }).join('');
}
async function toggleSchedule(id) {
  schedules = await window.nexus.toggleSchedule(id); renderSchedules();
}
async function deleteSchedule(id) {
  schedules = await window.nexus.deleteSchedule(id); renderSchedules(); showToast('🗑️','Schedule removed');
}

// ── Backups ───────────────────────────────────────────────────────────────────
async function renderBackupCard() {
  const body  = document.getElementById('backupCardBody');
  const badge = document.getElementById('backupAutoBadge');
  if (!body) return;
  const s = getActive();
  if (!s) { body.innerHTML='<div class="empty-msg-sm">Select a server.</div>'; return; }
  try {
    const [backups, settings] = await Promise.all([window.nexus.getBackups(s.id), window.nexus.getBackupSettings(s.id)]);
    if(badge) badge.style.display = settings.enabled ? 'inline-flex' : 'none';
    renderBackupCardWithData(s, backups, settings);
  } catch(e) { body.innerHTML='<div class="empty-msg-sm">Could not load backups.</div>'; }
}
function renderBackupCardWithData(s, backups, settings) {
  const body = document.getElementById('backupCardBody'); if(!body||!s) return;
  const badge = document.getElementById('backupAutoBadge');
  if(badge) badge.style.display = settings?.enabled ? 'inline-flex' : 'none';
  let html = `<div class="backup-settings">
    <div class="backup-settings-row">
      <span class="backup-settings-label">Auto Backup</span>
      <button class="cfg-bool-btn ${settings?.enabled?'on':''}" onclick="toggleAutoBackup(this)" data-id="${s.id}">
        <span class="cfg-bool-track"><span class="cfg-bool-thumb"></span></span>
        <span class="cfg-bool-val">${settings?.enabled?'ON':'OFF'}</span>
      </button>
    </div>
    ${settings?.enabled?`<div class="backup-settings-row"><span class="backup-settings-label">Frequency</span>
      <select class="config-input" style="flex:1" onchange="saveBackupFreq(this.value)">
        <option value="hourly" ${settings.interval==='hourly'?'selected':''}>Every Hour</option>
        <option value="6hours" ${settings.interval==='6hours'?'selected':''}>Every 6 Hours</option>
        <option value="daily" ${settings.interval==='daily'?'selected':''}>Daily</option>
      </select></div>`:''}
  </div>`;
  if (!backups.length) { html+='<div class="empty-msg-sm" style="margin-top:8px">No backups yet.</div>'; }
  else {
    html+='<div class="backup-list">';
    for (const b of backups) {
      const date=new Date(b.created).toLocaleString('en-US',{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'});
      html+=`<div class="backup-item">
        <div class="backup-item-info">
          <div class="backup-item-label">${b.trigger!=='manual'?'<span class="backup-tag-auto">AUTO</span>':''} ${escapeHtml(b.label)}</div>
          <div class="backup-item-meta">${date} · ${formatBytes(b.size)}</div>
        </div>
        <div class="backup-item-actions">
          <button class="btn-storage-action" onclick="restoreBackup('${s.id}','${b.id}',this)">↩</button>
          <button class="btn-storage-action btn-warn" onclick="deleteBackup('${s.id}','${b.id}',this)">🗑</button>
        </div>
      </div>`;
    }
    html+='</div>';
  }
  html+=`<button class="add-sched-btn" style="margin-top:8px" onclick="createManualBackup()">+ Manual Backup</button>`;
  body.innerHTML = html;
}
async function createManualBackup() {
  const s = getActive(); if(!s) return;
  showToast('💾','Creating backup...');
  // Refresh + success toast come from the 'backup-created' event (fires for every backup path).
  try { await window.nexus.createBackup(s.id,'Manual Backup'); }
  catch(e) { showToast('❌',e.message); }
}
async function toggleAutoBackup(btn) {
  const id = btn.dataset.id; if(!id) return;
  const settings = await window.nexus.getBackupSettings(id);
  settings.enabled = !settings.enabled;
  await window.nexus.saveBackupSettings(id, settings);
  btn.classList.toggle('on', settings.enabled);
  btn.querySelector('.cfg-bool-val').textContent = settings.enabled?'ON':'OFF';
  const badge = document.getElementById('backupAutoBadge');
  if(badge) badge.style.display = settings.enabled ? 'inline-flex' : 'none';
}
async function saveBackupFreq(val) {
  const s = getActive(); if(!s) return;
  const settings = await window.nexus.getBackupSettings(s.id);
  settings.interval = val; await window.nexus.saveBackupSettings(s.id, settings);
  showToast('💾','Auto backup frequency saved');
}
async function restoreBackup(serverId, backupId, btn) {
  if (!confirm('Restore this backup? Current server files will be replaced.')) return;
  btn.disabled=true; showToast('↩','Restoring backup...');
  try { await window.nexus.restoreBackup(serverId, backupId); showToast('✅','Backup restored'); renderBackupCard(); }
  catch(e) { showToast('❌',e.message); btn.disabled=false; }
}
async function deleteBackup(serverId, backupId, btn) {
  if (!confirm('Delete this backup?')) return;
  btn.disabled=true;
  try { await window.nexus.deleteBackup(serverId, backupId); renderBackupCard(); showToast('🗑️','Backup deleted'); }
  catch(e) { showToast('❌',e.message); btn.disabled=false; }
}
function renderNotesFromBundle(bundle) {
  const ta = document.getElementById('serverNotes'); if(ta) ta.value = bundle.notes||'';
}

// ── Server Notes ──────────────────────────────────────────────────────────────
function renderNotes() {
  const s = getActive(); const ta = document.getElementById('serverNotes'); if(!ta) return;
  ta.value = s?.notes||''; ta.disabled = !s;
}
async function saveNotes() {
  const s = getActive(); if(!s) return;
  try { await window.nexus.saveNotes(s.id, document.getElementById('serverNotes').value); } catch(e){}
}

// ── Players ───────────────────────────────────────────────────────────────────
let playerTimerInterval = null;
function formatSession(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  if (h)  return `${h}h ${String(m).padStart(2,'0')}m`;
  if (m)  return `${m}m ${String(sec).padStart(2,'0')}s`;
  return `${sec}s`;
}
// Live-tick the "time online" fields without re-rendering the whole list.
function updatePlayerSessions() {
  document.querySelectorAll('.player-session[data-joined]').forEach(el => {
    const j = parseInt(el.getAttribute('data-joined'), 10);
    if (j) el.textContent = `⏱ ${formatSession(Date.now() - j)}`;
  });
}
function renderPlayerList(players) {
  const list  = document.getElementById('playerList');
  const count = document.getElementById('playerCount');
  if (!list) return;
  if (!players) players = [];
  if(count) count.textContent = players.length>0 ? `${players.length} online` : '';
  clearInterval(playerTimerInterval); playerTimerInterval = null;
  if (!players.length) {
    list.innerHTML='<div class="empty-msg-sm" style="padding:12px">No players online</div>';
    const st=document.getElementById('statPlayers'); if(st) st.textContent='0';
    return;
  }
  const s = getActive();
  const isPalworld  = !!(s && s.game === 'Palworld');
  const isMinecraft = !!(s && s.game === 'Minecraft');
  const jsStr = v => String(v).replace(/\\/g,'\\\\').replace(/'/g,"\\'"); // safe for onclick string arg
  list.innerHTML = players.map(p => {
    // Players are plain names, { name, steamId } (Palworld), or { name, joinedAt, health } (Minecraft).
    const name = typeof p === 'string' ? p : (p.name || '');
    const id   = typeof p === 'string' ? p : (p.steamId || '');
    const nm = jsStr(name), pid = jsStr(id);
    let actions;
    if (isPalworld) {
      const dis = id ? '' : 'disabled title="No Steam ID yet"';
      actions = `
        <button class="btn-player-action btn-kick" onclick="playerAction('kick','${pid}','${nm}')" title="Kick" ${dis}>⚡</button>
        <button class="btn-player-action btn-ban"  onclick="playerAction('ban','${pid}','${nm}')"  title="Ban"  ${dis}>🚫</button>`;
    } else {
      actions = `
        <button class="btn-player-action" onclick="playerAction('op','${nm}','${nm}')" title="Op">⭐</button>
        <button class="btn-player-action" onclick="playerAction('deop','${nm}','${nm}')" title="Deop">☆</button>
        <button class="btn-player-action btn-kick" onclick="playerAction('kick','${nm}','${nm}')" title="Kick">⚡</button>
        <button class="btn-player-action btn-ban"  onclick="playerAction('ban','${nm}','${nm}')"  title="Ban">🚫</button>`;
    }
    // Minecraft-only meta: live health bar + time online
    let meta = '';
    if (isMinecraft && typeof p === 'object') {
      const parts = [];
      if (p.health != null) {
        const hp  = p.health;
        const pct = Math.max(0, Math.min(100, (hp / 20) * 100));
        const col = hp > 12 ? '#3ecf5b' : hp > 6 ? '#e8b84b' : '#e05a5a';
        parts.push(`<span class="player-health" title="${hp} / 20 HP"><span class="hp-bar"><span class="hp-fill" style="width:${pct}%;background:${col}"></span></span>${hp}</span>`);
      } else {
        parts.push(`<span class="player-health player-health-dim" title="Waiting for health…">❤ —</span>`);
      }
      if (p.joinedAt) parts.push(`<span class="player-session" data-joined="${p.joinedAt}">⏱ ${formatSession(Date.now() - p.joinedAt)}</span>`);
      meta = `<div class="player-meta">${parts.join('')}</div>`;
    }
    return `
    <div class="player-item">
      <div class="player-avatar">👤</div>
      <div class="player-info">
        <div class="player-name">${escapeHtml(name)}</div>
        ${meta}
      </div>
      <div class="player-actions">${actions}</div>
    </div>`;
  }).join('');
  const statEl = document.getElementById('statPlayers'); if(statEl) statEl.textContent = String(players.length);
  if (isMinecraft) playerTimerInterval = setInterval(updatePlayerSessions, 1000);
}
async function playerAction(action, id, name) {
  const s = getActive(); if(!s) return;
  name = name || id;
  if ((action==='ban'||action==='kick') && !confirm(`${action==='ban'?'Ban':'Kick'} ${name}?`)) return;
  const result = await window.nexus.playerAction(s.id, action, id);
  if(result.ok) showToast(action==='ban'?'🚫':action==='kick'?'⚡':'⭐', result.response ? `${action} ${name}: ${result.response}` : `${action}: ${name}`);
  else showToast('❌', result.error||'Action failed');
}

// ── Config Card ───────────────────────────────────────────────────────────────
// ── Config Modal (dedicated popup for editing all server settings) ────────────
async function openConfigModal() {
  const s = getActive();
  if (!s) { showToast('⚠️', 'Select a server first'); return; }

  // Set title + subtitle with server context
  const title = document.getElementById('configModalTitle');
  const subtitle = document.getElementById('configModalSubtitle');
  const body = document.getElementById('configModalBody');
  const saveBtn = document.getElementById('configModalSaveBtn');
  if (title) title.textContent = `${s.name} · Settings`;
  if (subtitle) subtitle.textContent = `${s.game} · Port ${s.port} · ${s.installDir || 'Not installed'}`;
  if (body) body.innerHTML = '<div class="empty-msg-sm" style="padding:24px">Loading config...</div>';
  if (saveBtn) saveBtn.style.display = 'none'; // shown once we know the config type

  // Reset any prior search state
  const search = document.getElementById('configModalSearch');
  if (search) search.value = '';
  const clr = document.getElementById('configModalSearchClear');
  if (clr) clr.style.display = 'none';

  showModal('configModal');

  // Render the actual config into the modal body (reusing existing renderers)
  try {
    const result = await window.nexus.readServerConfig(s.id);
    const arHtml = ''; // Skip auto-restart section in modal - lives in main dashboard already
    if (result.ok && result.type === 'minecraft') {
      renderMinecraftConfig(body, result.props, arHtml, 'full'); // 'full' so the modal shows every setting
      if (saveBtn) { saveBtn.style.display = ''; saveBtn.onclick = () => saveServerConfig(); }
    } else if (result.ok && result.type === 'steam' && result.defs) {
      // 'full' so the modal shows every setting (including basic ones like the
      // server Password) — the modal's Save button persists them all.
      renderSteamConfig(body, result, arHtml, s, 'full');
      if (saveBtn) { saveBtn.style.display = ''; saveBtn.onclick = () => saveSteamConfig(result.configPath); }
    } else {
      body.innerHTML = `<div class="empty-msg-sm" style="text-align:left;color:var(--text-dim);font-size:12px;line-height:1.7;padding:24px">
        <div style="color:var(--yellow); margin-bottom:12px; font-size:13px">⚠ Config editing not yet supported for ${s.game}</div>
        <div>Edit configuration files directly at:</div>
        <div style="color:var(--accent); font-family:monospace; font-size:11px; word-break:break-all; margin-top:8px; padding:8px; background:rgba(0,229,255,0.05); border-radius:4px">${s.installDir||'Not installed'}</div>
        <button class="btn-modal-save" style="margin-top:14px" onclick="window.nexus.openServerFolder('${s.id}'); closeConfigModal();">📁 Browse local files</button>
      </div>`;
    }
  } catch(e) {
    body.innerHTML = `<div class="empty-msg-sm" style="color:var(--red);padding:24px">Error loading config: ${escapeHtml(e.message)}</div>`;
  }
}
function closeConfigModal() {
  hideModal('configModal');
  // Reset search state so next open is fresh
  const search = document.getElementById('configModalSearch');
  if (search) search.value = '';
  const clr = document.getElementById('configModalSearchClear');
  if (clr) clr.style.display = 'none';
}
function saveConfigModal() {
  // Delegated by openConfigModal (assigned onclick above)
  const btn = document.getElementById('configModalSaveBtn');
  if (btn && btn.onclick && btn.onclick !== saveConfigModal) btn.onclick();
}

// Live-filter the config rows in the modal by user's query
function filterConfigModal(query) {
  const body = document.getElementById('configModalBody');
  const clr = document.getElementById('configModalSearchClear');
  if (!body) return;
  const q = (query || '').trim().toLowerCase();
  if (clr) clr.style.display = q ? '' : 'none';

  const rows = body.querySelectorAll('.config-row');
  const groups = body.querySelectorAll('.config-group');

  if (!q) {
    // Show everything
    rows.forEach(r => { r.style.display = ''; });
    groups.forEach(g => { g.style.display = ''; });
    // Remove any "no results" message
    const noRes = body.querySelector('.config-no-results');
    if (noRes) noRes.remove();
    return;
  }

  let visibleCount = 0;
  // Filter individual rows by their label text and description
  rows.forEach(row => {
    const label = row.querySelector('.config-label');
    const text = (label?.textContent || '').toLowerCase();
    const matches = text.includes(q);
    row.style.display = matches ? '' : 'none';
    if (matches) visibleCount++;
  });

  // Hide entire groups where nothing matches
  groups.forEach(group => {
    const visibleRows = group.querySelectorAll('.config-row:not([style*="display: none"])');
    group.style.display = visibleRows.length > 0 ? '' : 'none';
  });

  // Show / remove "no results" message
  let noRes = body.querySelector('.config-no-results');
  if (visibleCount === 0) {
    if (!noRes) {
      noRes = document.createElement('div');
      noRes.className = 'config-no-results empty-msg-sm';
      noRes.style.cssText = 'padding:24px; text-align:center; color:var(--text-dim); font-size:13px';
      noRes.innerHTML = `No settings match "<span style="color:var(--text)">${escapeHtml(q)}</span>"`;
      body.appendChild(noRes);
    } else {
      noRes.innerHTML = `No settings match "<span style="color:var(--text)">${escapeHtml(q)}</span>"`;
    }
  } else if (noRes) {
    noRes.remove();
  }
}

function clearConfigModalSearch() {
  const search = document.getElementById('configModalSearch');
  if (search) { search.value = ''; search.focus(); }
  filterConfigModal('');
}

async function renderConfigCard() {
  const card = document.getElementById('configCard'); if(!card) return;
  const s = getActive();
  if (!s) { card.innerHTML='<div class="empty-msg-sm">Select a server to configure.</div>'; return; }
  // Arma 3 gets a mission picker + Workshop mod manager. These ride along with
  // the auto-restart block because that is the one chunk every branch below
  // renders — the fallback branch alone is never reached now that Arma 3 has a
  // config schema of its own.
  const arHtml = ((s.game === 'Arma 3')
    ? (await renderArma3MissionSection(s)) + (await renderArma3KeySection(s)) + (await renderArma3ModSection(s))
    : (s.game === 'Arma Reforger')
      ? (await renderReforgerScenarioSection(s))
      : '') + (await renderAutoRestartSection());
  try {
    const result = await window.nexus.readServerConfig(s.id);
    if (result.ok && result.type === 'minecraft') {
      renderMinecraftConfig(card, result.props, arHtml, 'basic'); return;
    }
    if (result.ok && result.type === 'steam' && result.defs) {
      renderSteamConfig(card, result, arHtml, s, 'basic'); return;
    }
  } catch(e) {}
  let fallback = `<div class="empty-msg-sm" style="text-align:left;color:var(--text-dim);font-size:11px;line-height:1.6;margin-bottom:10px">
    Config editing not yet supported for ${s.game}.<br>Edit files directly in:<br>
    <span style="color:var(--accent);font-family:monospace;font-size:10px;word-break:break-all">${s.installDir||'Not installed'}</span>
  </div>`;
  card.innerHTML = fallback + arHtml;
}

function renderMinecraftConfig(card, props, arHtml, scope) {
  scope = scope || 'full'; // 'basic' for sidebar, 'full' for modal, 'advanced' for modal (non-basic)
  // Basic panel has no Save button, so its fields must persist on edit.
  const chgFn  = scope === 'basic' ? 'updateMcPropAndSave' : 'updateMcProp';
  const boolFn = scope === 'basic' ? 'toggleMinecraftPropAndSave' : 'toggleMinecraftProp';
  const basicKeys = new Set(['motd','server-port','max-players']);
  // server.properties keys whose values are a fixed set — render as dropdowns so
  // users pick a valid option instead of typing (and mistyping) it. Values are the
  // modern (1.13+) word forms Minecraft writes by default.
  const MC_ENUMS = {
    'gamemode':   ['survival','creative','adventure','spectator'],
    'difficulty': ['peaceful','easy','normal','hard'],
  };
  const allGroups = [
    { label:'🌍 World', keys:['level-name','level-seed','gamemode','difficulty','hardcore','max-players','spawn-protection'] },
    { label:'⚙️ Server', keys:['server-port','server-ip','white-list','enable-whitelist','online-mode','motd'] },
    { label:'🔧 Performance', keys:['view-distance','simulation-distance','max-tick-time'] },
  ];
  // Filter groups + keys by scope
  const groups = allGroups.map(g => ({
    label: g.label,
    keys: g.keys.filter(k => scope === 'full' ? true : scope === 'basic' ? basicKeys.has(k) : !basicKeys.has(k))
  })).filter(g => g.keys.length > 0);

  let html = '<div class="config-groups">';
  for (const g of groups) {
    html += `<div class="config-group"><div class="config-group-label">${g.label}</div>`;
    for (const key of g.keys) {
      const val = props[key]??''; const isBool = val==='true'||val==='false';
      const enumOpts = MC_ENUMS[key];
      html += `<div class="config-row"><div class="config-label">${key}</div>`;
      if (isBool) html += `<button class="cfg-bool-btn ${val==='true'?'on':''}" onclick="${boolFn}('${key}',this)"><span class="cfg-bool-track"><span class="cfg-bool-thumb"></span></span><span class="cfg-bool-val">${val}</span></button>`;
      else if (enumOpts) {
        // Keep an unexpected current value (e.g. an old numeric difficulty) as a selectable option so it isn't lost.
        const opts = (val && !enumOpts.includes(val)) ? [val, ...enumOpts] : enumOpts;
        html += `<select class="config-input" onchange="${chgFn}('${key}',this.value)">` +
          opts.map(o => `<option value="${escapeHtml(o)}" ${o===val?'selected':''}>${escapeHtml(o)}</option>`).join('') +
          `</select>`;
      }
      else html += `<input class="config-input" value="${escapeHtml(val)}" onchange="${chgFn}('${key}',this.value)">`;
      html += '</div>';
    }
    html += '</div>';
  }
  html += '</div>';
  // Memory is not a server.properties key, so it gets a section of its own.
  // The basic sidebar panel keeps to its three fields; this lives in Settings.
  if (scope !== 'basic') html += '<div id="mcRamSection"></div>';
  html += arHtml;
  if (scope === 'basic') {
    html += `<button class="btn-save-config" style="margin-top:10px; background:transparent; border:1px solid var(--border); color:var(--text-dim); font-size:11px" onclick="openConfigModal()">⚙️ More Settings...</button>`;
  } else {
    html += `<button class="btn-save-config" style="margin-top:10px" onclick="saveServerConfig()">💾 Save server.properties</button>`;
  }
  card.innerHTML = html;
  if (scope !== 'basic') loadMcRamSection();
  window._mcProps = { ...props };
}
let _mcPropsCache = {};
function updateMcProp(key, val) { window._mcProps = window._mcProps||{}; window._mcProps[key]=val; }
function toggleMinecraftProp(key, btn) {
  window._mcProps = window._mcProps||{};
  const cur = window._mcProps[key]==='true'; window._mcProps[key]=String(!cur);
  btn.classList.toggle('on',!cur); btn.querySelector('.cfg-bool-val').textContent=String(!cur);
}
// Basic panel (sidebar) has no Save button — persist to server.properties on edit.
async function saveMcNow() {
  const s = getActive(); if(!s) return;
  try {
    const r = await window.nexus.writeServerConfig(s.id, window._mcProps||{});
    showToast(r && r.ok ? '💾' : '❌', r && r.ok ? 'Saved — restart the server to apply.' : (r && r.error) || 'Save failed');
  } catch(e) { showToast('❌', e.message); }
}
async function updateMcPropAndSave(key, val) { updateMcProp(key, val); await saveMcNow(); }
function toggleMinecraftPropAndSave(key, btn) { toggleMinecraftProp(key, btn); saveMcNow(); }
async function saveServerConfig() {
  const s = getActive(); if(!s) return;
  try { const r = await window.nexus.writeServerConfig(s.id, window._mcProps||{}); showToast(r.ok?'💾':'❌',r.ok?'Config saved!':r.error||'Save failed'); }
  catch(e) { showToast('❌',e.message); }
}
function renderSteamConfig(card, result, arHtml, s, scope) {
  scope = scope || 'full'; // 'basic' | 'advanced' | 'full'
  // The basic panel has no Save button, so its fields must persist on edit.
  const chgFn = scope === 'basic' ? 'updateSteamPropAndSave' : 'updateSteamProp';
  const props = result.props||{}, defs = result.defs;
  let html = '<div class="config-groups">';
  if (result.empty) html += `<div class="empty-msg-sm" style="color:var(--yellow);margin-bottom:8px">⚠ ${result.error}</div>`;
  for (const group of defs.props) {
    // Filter this group's props by scope
    const visibleProps = group.props.filter(def =>
      scope === 'full' ? true : scope === 'basic' ? !!def.basic : !def.basic
    );
    if (visibleProps.length === 0) continue;

    html += `<div class="config-group"><div class="config-group-label">${group.group}</div>`;
    for (const def of visibleProps) {
      const val = props[def.key]??'';
      html += `<div class="config-row"><div class="config-label">${def.label}${def.desc?`<div class="config-desc" style="font-size:10px;color:var(--text-dim);margin-top:2px;font-weight:normal">${def.desc}</div>`:''}</div>`;
      if (def.type==='serverBool') {
        // Read from server object, save directly via setServerField (not baked into game config file)
        const svVal = !!(s && s[def.key]);
        html += `<button class="cfg-bool-btn ${svVal?'on':''}" onclick="toggleServerField('${s.id}','${def.key}',this)">
          <span class="cfg-bool-track"><span class="cfg-bool-thumb"></span></span><span class="cfg-bool-val">${svVal?'ON':'OFF'}</span></button>`;
      } else if (def.type==='serverText' || def.type==='serverNumber') {
        // Stored on the server object (written into the game config on start).
        const sv = (s && s[def.key] != null) ? s[def.key] : '';
        html += `<input class="config-input" type="${def.type==='serverNumber'?'number':(def.secret?'password':'text')}" value="${escapeHtml(String(sv))}" placeholder="${def.placeholder||''}" onchange="setServerFieldFromInput('${s.id}','${def.key}','${def.type}',this.value)">`;
      } else if (def.type==='bool'||def.type==='bool01') {
        const checked=String(val).toLowerCase()==='true'||val==='1', tv=def.type==='bool01'?'1':'true', fv=def.type==='bool01'?'0':'false';
        html += `<button class="cfg-bool-btn ${checked?'on':''}" onclick="toggleSteamBool('${def.key}','${tv}','${fv}',this)">
          <span class="cfg-bool-track"><span class="cfg-bool-thumb"></span></span><span class="cfg-bool-val">${checked?tv:fv}</span></button>`;
      } else if (def.type==='select') {
        html += `<select class="config-input" onchange="${chgFn}('${def.key}',this.value)">`;
        for (const opt of def.options) html += `<option value="${opt}" ${val===opt?'selected':''}>${opt}</option>`;
        html += '</select>';
      } else {
        html += `<input class="config-input" type="${def.type==='number'?'number':'text'}" value="${escapeHtml(String(val))}" placeholder="${def.placeholder||''}" onchange="${chgFn}('${def.key}',this.value)">`;
      }
      html += '</div>';
    }
    html += '</div>';
  }
  html += '</div>';
  html += arHtml;
  if (scope === 'basic') {
    html += `<button class="btn-save-config" style="margin-top:10px; background:transparent; border:1px solid var(--border); color:var(--text-dim); font-size:11px" onclick="openConfigModal()">⚙️ More Settings...</button>`;
  } else if (!result.empty) {
    html += `<button class="btn-save-config" style="margin-top:10px" onclick="saveSteamConfig('${result.configPath}')">💾 Save Config</button>`;
  }
  card.innerHTML = html;
  window._steamConfigPath  = result.configPath;
  window._steamConfigProps = { ...props };
}
function updateSteamProp(key, val) { window._steamConfigProps=window._steamConfigProps||{}; window._steamConfigProps[key]=val; }
// Basic config panel has no Save button — persist to the config file on edit.
async function updateSteamPropAndSave(key, val) {
  updateSteamProp(key, val);
  const s = getActive();
  if (!s || !window._steamConfigPath) { showToast('⚠️','Open "More Settings" to save — no config file yet'); return; }
  try {
    const r = await window.nexus.writeSteamConfig(s.id, window._steamConfigProps, window._steamConfigPath);
    showToast(r && r.ok ? '💾' : '❌', r && r.ok ? 'Saved — restart the server to apply.' : (r && r.error) || 'Save failed');
  } catch(e) { showToast('❌', e.message); }
}
function toggleSteamBool(key, tv, fv, btn) {
  window._steamConfigProps=window._steamConfigProps||{};
  const cur=window._steamConfigProps[key]; const next=cur===tv?fv:tv;
  window._steamConfigProps[key]=next; btn.classList.toggle('on',next===tv);
  btn.querySelector('.cfg-bool-val').textContent=next;
}
async function setServerFieldFromInput(serverId, key, type, value) {
  const s = servers.find(sv => sv.id === serverId); if (!s) return;
  const v = type === 'serverNumber' ? (parseInt(value, 10) || 0) : String(value);
  s[key] = v;
  try { await window.nexus.setServerField(serverId, key, v); showToast('⚙️', 'Saved — restart to apply'); }
  catch (e) { showToast('❌', e.message); }
}
async function toggleServerField(serverId, key, btn) {
  const s = servers.find(sv => sv.id === serverId);
  if (!s) return;
  const newVal = !s[key];
  s[key] = newVal;
  btn.classList.toggle('on', newVal);
  const label = btn.querySelector('.cfg-bool-val');
  if (label) label.textContent = newVal ? 'ON' : 'OFF';
  try {
    await window.nexus.setServerField(serverId, key, newVal);
    showToast(newVal ? '✅' : '⚙️', `${key} ${newVal ? 'enabled' : 'disabled'}. Restart server to apply.`);
  } catch(e) {
    showToast('❌', e.message);
    // Revert on error
    s[key] = !newVal;
    btn.classList.toggle('on', !newVal);
    if (label) label.textContent = !newVal ? 'ON' : 'OFF';
  }
}
async function saveSteamConfig(configPath) {
  const s=getActive(); if(!s||!configPath) return;
  try { const r=await window.nexus.writeSteamConfig(s.id,window._steamConfigProps,configPath); showToast(r.ok?'💾':'❌',r.ok?'Config saved!':r.error||'Save failed'); }
  catch(e){showToast('❌',e.message);}
}
// ── Arma Reforger scenario picker ─────────────────────────────────────────────
// Scenario ids are GUIDs, so they are discovered by asking the server binary
// rather than hardcoded. Discovery boots the engine and takes a while, so it runs
// on demand rather than every time the panel renders.
let _reforgerScenarios = [];
async function renderReforgerScenarioSection(s) {
  const current = s.reforgerScenario || '';
  let html = `<div class="config-group" style="margin-top:12px"><div class="config-group-label">🗺 Scenario</div>`;
  if (_reforgerScenarios.length) {
    const opts = _reforgerScenarios.map(x =>
      `<option value="${escapeHtml(x.id)}" ${x.id === current ? 'selected' : ''}>${escapeHtml(x.label)}</option>`).join('');
    html += `<div class="config-row"><div class="config-label">Scenario</div>
      <select class="config-input" id="reforgerScenarioSelect">${opts}</select></div>`;
    html += `<div class="config-row" style="justify-content:flex-start;gap:8px">
      <button class="btn-save-config" style="margin:0" onclick="applyReforgerScenario('${s.id}')">💾 Apply Scenario</button></div>`;
  } else {
    html += `<div class="empty-msg-sm" style="margin-bottom:8px">Scenario ids are GUIDs supplied by the game and its mods. Load the list from the installed server, or paste an id below.</div>`;
    html += `<div class="config-row" style="justify-content:flex-start;gap:8px">
      <button class="btn-save-config" style="margin:0" onclick="loadReforgerScenarios('${s.id}')">🔍 Load Scenario List</button></div>`;
    html += `<div class="form-hint" style="margin-top:6px">This starts the server briefly to ask what it can load, so it can take a minute.</div>`;
  }
  html += `<div class="config-row" style="flex-direction:column;align-items:stretch;gap:6px;margin-top:8px;border-top:1px solid var(--border);padding-top:8px">
      <div class="config-label">Or paste a scenario id</div>
      <input class="config-input" id="reforgerScenarioManual" placeholder="{ECC61978EDCC2B5A}Missions/23_Campaign.conf"
        value="${escapeHtml(current)}" style="pointer-events:all">
      <button class="btn-save-config" style="margin:0" onclick="applyReforgerScenario('${s.id}', true)">💾 Apply Id</button>
    </div>`;
  html += current
    ? `<div class="form-hint" style="margin-top:6px">Running <b>${escapeHtml(current)}</b>. Restart the server after changing this.</div>`
    : `<div class="form-hint" style="margin-top:6px">Using whatever is in <span style="font-family:monospace">configs/server.json</span>.</div>`;
  return html + '</div>';
}

async function loadReforgerScenarios(serverId) {
  showToast('🔍', 'Starting the server to list scenarios — this can take a minute...');
  try {
    const r = await window.nexus.listReforgerScenarios(serverId);
    if (r && r.ok) {
      _reforgerScenarios = r.scenarios || [];
      showToast('✅', `Found ${_reforgerScenarios.length} scenario${_reforgerScenarios.length !== 1 ? 's' : ''}${r.partial ? ' (list may be incomplete)' : ''}`);
      renderConfigCard();
    } else {
      showToast('⚠️', (r && r.error) || 'Could not list scenarios');
    }
  } catch (e) { showToast('❌', e.message); }
}

async function applyReforgerScenario(serverId, manual) {
  const id = manual
    ? document.getElementById('reforgerScenarioManual')?.value.trim()
    : document.getElementById('reforgerScenarioSelect')?.value;
  if (!id) { showToast('⚠️', 'Pick or paste a scenario id first'); return; }
  try {
    const r = await window.nexus.setReforgerScenario(serverId, id);
    if (r && r.ok) { showToast('✅', 'Scenario set. Restart the server to load it.'); renderConfigCard(); }
    else showToast('❌', (r && r.error) || 'Could not set the scenario');
  } catch (e) { showToast('❌', e.message); }
}

// ── Arma 3 signature keys ─────────────────────────────────────────────────────
// A missing key only shows up as a player being refused at the join screen, so
// surface the mismatch here instead.
async function renderArma3KeySection(s) {
  try {
    const r = await window.nexus.auditArma3Keys(s.id);
    if (!r || !r.ok) return '';
    const rows = r.rows || [];
    if (!rows.length) return '';
    const bad = rows.filter(x => x.status !== 'ok');
    const verify = r.verifySignatures;
    const enforcing = verify === null || verify === '2' || verify === '1';

    let html = `<div class="config-group" style="margin-top:12px"><div class="config-group-label">🔑 Signature Keys</div>`;
    if (!bad.length) {
      html += `<div class="form-hint" style="color:var(--green)">All ${rows.length} installed mod${rows.length !== 1 ? 's' : ''} have their keys in <span style="font-family:monospace">keys/</span> (${r.keysPresent} key files). Players running this pack can connect.</div>`;
    } else {
      const label = { unsigned: 'ships no key', missing: 'key not in keys/', notinstalled: 'not installed' };
      const colour = { unsigned: 'var(--yellow)', missing: 'var(--red, #ff6b6b)', notinstalled: 'var(--text-dim)' };
      html += `<div style="display:flex;flex-direction:column;gap:4px;margin-bottom:8px">`;
      for (const x of bad) {
        html += `<div style="display:flex;align-items:center;gap:8px;padding:4px 0;border-bottom:1px solid var(--border)">
          <span style="color:${colour[x.status] || 'var(--text-dim)'};font-size:12px">●</span>
          <div style="flex:1">
            <div style="font-family:'Rajdhani',sans-serif;font-weight:600;font-size:11px;color:var(--text-bright)">${escapeHtml(x.name)}</div>
            <div style="font-family:'Share Tech Mono',monospace;font-size:9px;color:var(--text-dim)">${label[x.status] || x.status}</div>
          </div></div>`;
      }
      html += '</div>';
      if (bad.some(x => x.status === 'notinstalled')) {
        html += `<div class="form-hint" style="margin-bottom:6px">A mod that never downloaded has no key to install. Re-run <b>Manage Workshop Mods</b> and select it — large mods like RHS sometimes fail partway and need another pass.</div>`;
      }
      if (bad.some(x => x.status === 'missing')) {
        html += `<div class="form-hint" style="margin-bottom:6px">Keys that exist in the mod but never reached <span style="font-family:monospace">keys/</span> can be copied across — no re-download needed.</div>`;
      }
      if (bad.some(x => x.status === 'unsigned')) {
        html += `<div class="form-hint" style="margin-bottom:6px;color:var(--yellow)">A mod that ships no key cannot be fixed by copying. Either drop it from the client load order, or lower <b>Verify Signatures</b> under 🛡 Security${enforcing ? '' : ' (currently off, so this is not blocking anyone)'}.</div>`;
      }
    }
    html += `<div class="config-row" style="justify-content:flex-start;gap:8px;margin-top:4px">
      <button class="btn-save-config" style="margin:0" onclick="resyncArma3Keys('${s.id}')">🔑 Re-sync Keys</button></div>`;
    if (verify !== null) {
      html += `<div class="form-hint" style="margin-top:6px">Verify Signatures is <b>${escapeHtml(verify)}</b>${verify === '0' ? ' — signature checks are off, so nobody is blocked by missing keys.' : ' — clients must be signed by a key above.'}</div>`;
    }
    return html + '</div>';
  } catch (e) { return ''; }
}

async function resyncArma3Keys(serverId) {
  showToast('🔑', 'Re-syncing signature keys...');
  try {
    const r = await window.nexus.resyncArma3Keys(serverId);
    if (r && r.ok) {
      showToast(r.problems ? '⚠️' : '✅',
        r.problems ? `${r.copied} keys copied — ${r.problems} mod${r.problems !== 1 ? 's' : ''} still unresolved`
                   : `${r.copied} keys in place. Restart the server to load them.`);
      renderConfigCard();
    } else {
      showToast('❌', (r && r.error) || 'Could not re-sync keys');
    }
  } catch (e) { showToast('❌', e.message); }
}

// ── Arma 3 mission picker ─────────────────────────────────────────────────────
// A modded Arma server still idles until a mission is selected, so this sits
// directly above the mod list in the Config panel.
let _armaMissions = [];
async function renderArma3MissionSection(s) {
  try {
    const r = await window.nexus.listArma3Missions(s.id);
    if (!r || !r.ok) return '';
    _armaMissions = r.missions || [];
    let html = `<div class="config-group" style="margin-top:12px"><div class="config-group-label">🗺 Mission</div>`;
    if (!_armaMissions.length) {
      // Antistasi and mods like it register missions inside the mod rather than
      // shipping .pbo files, so "none found" does not mean "none available".
      html += `<div class="empty-msg-sm" style="margin-bottom:8px">No mission files in <span style="font-family:monospace">mpmissions/</span>. Mods like Antistasi register their missions inside the mod, so they will not appear here — type the template below.</div>`;
      html += renderArma3ManualMission(s, r.current, r.difficulty);
      return html + '</div>';
    }
    const opts = _armaMissions.map(m =>
      `<option value="${escapeHtml(m.template)}" ${m.template === r.current ? 'selected' : ''}>${escapeHtml(m.template)}${m.source !== 'server' ? ' — from ' + escapeHtml(m.source) : ''}</option>`
    ).join('');
    const diffs = ['Recruit', 'Regular', 'Veteran', 'Custom'].map(d =>
      `<option value="${d}" ${d === (r.difficulty || 'Regular') ? 'selected' : ''}>${d}</option>`
    ).join('');
    html += `<div class="config-row"><div class="config-label">Mission</div>
      <select class="config-input" id="armaMissionSelect">${opts}</select></div>`;
    html += `<div class="config-row"><div class="config-label">Difficulty</div>
      <select class="config-input" id="armaDifficultySelect">${diffs}</select></div>`;
    html += `<div class="config-row" style="justify-content:flex-start;gap:8px">
      <button class="btn-save-config" style="margin:0" onclick="saveArma3Mission('${s.id}')">💾 Apply Mission</button></div>`;
    html += r.current
      ? `<div class="form-hint" style="margin-top:6px">Running <b>${escapeHtml(r.current)}</b>. Restart the server after changing this.</div>`
      : `<div class="form-hint" style="margin-top:6px;color:var(--yellow)">No mission set yet — the server will start and then sit idle until you apply one.</div>`;
    html += renderArma3ManualMission(s, r.current, r.difficulty);
    return html + '</div>';
  } catch (e) { return ''; }
}

// Mods that register missions via CfgMissions expose no file to discover, so
// the template has to be typeable. Arma's own mission vote screen lists the
// exact names.
function renderArma3ManualMission(s, current, difficulty) {
  const diffs = ['Recruit','Regular','Veteran','Custom'].map(d =>
    `<option value="${d}" ${d === (difficulty || 'Regular') ? 'selected' : ''}>${d}</option>`).join('');
  return `<div class="config-row" style="flex-direction:column;align-items:stretch;gap:6px;margin-top:8px;border-top:1px solid var(--border);padding-top:8px">
      <div class="config-label">Or enter a mission template</div>
      <input class="config-input" id="armaManualMission" placeholder="e.g. Antistasi_Malden.Malden"
        value="${escapeHtml(current || '')}" style="pointer-events:all">
      <select class="config-input" id="armaManualDifficulty">${diffs}</select>
      <button class="btn-save-config" style="margin:0" onclick="saveArma3Mission('${s.id}', true)">💾 Apply Template</button>
      <div class="form-hint">Use the exact name from the mission vote screen in-game.</div>
    </div>`;
}

async function saveArma3Mission(serverId, manual) {
  const template = manual
    ? document.getElementById('armaManualMission')?.value.trim()
    : document.getElementById('armaMissionSelect')?.value;
  const difficulty = (manual
    ? document.getElementById('armaManualDifficulty')?.value
    : document.getElementById('armaDifficultySelect')?.value) || 'Regular';
  if (!template) { showToast('⚠️', 'Pick a mission first'); return; }
  showToast('🗺', 'Applying mission...');
  try {
    const r = await window.nexus.setArma3Mission(serverId, template, difficulty);
    if (r && r.ok) {
      showToast('✅', `Mission set: ${template}. Restart the server to load it.`);
      renderConfigCard();
    } else {
      showToast('❌', (r && r.error) || 'Could not set the mission');
    }
  } catch (e) { showToast('❌', e.message); }
}

async function renderArma3ModSection(s) {
  try {
    const r = await window.nexus.getArma3Mods(s.id);
    const mods = (r && r.mods) || [];
    let html = `<div class="config-group" style="margin-top:12px"><div class="config-group-label">🪖 Workshop Mods</div>`;
    if (!mods.length) html += '<div class="empty-msg-sm" style="margin-bottom:8px">No Workshop mods installed yet.</div>';
    else {
      html += '<div style="display:flex;flex-direction:column;gap:4px;margin-bottom:8px">';
      for (const mod of mods) {
        html += `<div style="display:flex;align-items:center;gap:8px;padding:5px 0;border-bottom:1px solid var(--border)">
          <span style="color:var(--green);font-size:12px">✓</span>
          <div style="flex:1"><div style="font-family:'Rajdhani',sans-serif;font-weight:600;font-size:11px;color:var(--text-bright)">${escapeHtml(mod.name)}</div>
          <div style="font-family:'Share Tech Mono',monospace;font-size:9px;color:var(--text-dim)">ID: ${mod.id}</div></div>
        </div>`;
      }
      html += '</div>';
    }
    html += `<button class="btn-save-config" onclick="openWorkshopModal()" style="background:rgba(148,103,189,0.08);border-color:rgba(148,103,189,0.5);color:#9467bd">🪖 Manage Workshop Mods</button></div>`;
    return html;
  } catch(e) { return ''; }
}

// ── Auto-restart ──────────────────────────────────────────────────────────────
let autoRestartSettings = {};
async function renderAutoRestartSection() {
  const s = getActive(); if(!s) return '';
  try {
    const ar = await window.nexus.getAutoRestart(s.id);
    autoRestartSettings = ar;
    return `<div class="config-group"><div class="config-group-label">🔁 Auto Restart</div>
      <div class="config-row"><div class="config-label">On Crash</div>
        <button class="cfg-bool-btn ${ar.enabled?'on':''}" onclick="toggleAutoRestart(this)">
          <span class="cfg-bool-track"><span class="cfg-bool-thumb"></span></span>
          <span class="cfg-bool-val">${ar.enabled?'ON':'OFF'}</span>
        </button>
      </div>
      ${ar.enabled?`
      <div class="config-row"><div class="config-label">Max Retries</div>
        <select class="config-input" onchange="saveAutoRestartField('maxRetries',parseInt(this.value))">
          <option value="1" ${ar.maxRetries===1?'selected':''}>1 time</option>
          <option value="3" ${ar.maxRetries===3?'selected':''}>3 times</option>
          <option value="5" ${ar.maxRetries===5?'selected':''}>5 times</option>
          <option value="10" ${ar.maxRetries===10?'selected':''}>10 times</option>
        </select>
      </div>
      <div class="config-row"><div class="config-label">Cooldown</div>
        <select class="config-input" onchange="saveAutoRestartField('cooldown',parseInt(this.value))">
          <option value="5"  ${ar.cooldown===5 ?'selected':''}>5 seconds</option>
          <option value="10" ${ar.cooldown===10?'selected':''}>10 seconds</option>
          <option value="30" ${ar.cooldown===30?'selected':''}>30 seconds</option>
          <option value="60" ${ar.cooldown===60?'selected':''}>1 minute</option>
        </select>
      </div>`:''}
    </div>`;
  } catch(e) { return ''; }
}
async function toggleAutoRestart(btn) {
  const s=getActive(); if(!s) return;
  autoRestartSettings.enabled = !autoRestartSettings.enabled;
  await window.nexus.saveAutoRestart(s.id, autoRestartSettings);
  btn.classList.toggle('on', autoRestartSettings.enabled);
  btn.querySelector('.cfg-bool-val').textContent = autoRestartSettings.enabled?'ON':'OFF';
  showToast(autoRestartSettings.enabled?'🔁':'🔕',`Auto-restart ${autoRestartSettings.enabled?'enabled':'disabled'}`);
  renderConfigCard();
}
async function saveAutoRestartField(field, value) {
  const s=getActive(); if(!s) return;
  autoRestartSettings[field]=value; await window.nexus.saveAutoRestart(s.id, autoRestartSettings);
  showToast('💾','Auto-restart settings saved');
}


// ── Minecraft memory allocation ──────────────────────────────────────────────
// How much RAM a server gets is the knob modded packs actually need. It is not
// a server.properties key, so it renders as its own section, and it is filled
// in after the card paints: the limits come from the main process (this PC's
// RAM), and for Forge/NeoForge the current value is read out of
// user_jvm_args.txt rather than assumed.
let _mcRam = null;

const fmtRamMb = mb => (mb % 1024 === 0 ? (mb / 1024) + ' GB' : mb + ' MB');

function mcRamNote(r) {
  if (r.source === 'set')        return 'Allocated to this server.';
  if (r.source === 'jvmargs')    return 'Read from user_jvm_args.txt.';
  // Nobody chose this one — Forge/NeoForge with no -Xmx lets the JVM take about
  // a quarter of the machine, which is how a server quietly balloons.
  if (r.source === 'jvmdefault') return 'Java’s own default. Move the slider to pin it.';
  return 'Omnex’s default — raise it for a modded pack.';
}

async function loadMcRamSection() {
  const host = document.getElementById('mcRamSection');
  const s = getActive();
  if (!host || !s) return;
  let r;
  try { r = await window.nexus.getServerRam(s.id); } catch (e) { host.remove(); return; }
  if (!r || !r.ok) { host.remove(); return; }
  _mcRam = r;
  const cur = Math.max(r.minMb, Math.min(r.mb, r.maxMb));
  host.innerHTML = `<div class="config-group"><div class="config-group-label">☕ Memory</div>
    <div class="config-row" style="align-items:flex-start">
      <div class="config-label">Allocated RAM
        <div class="config-desc" id="mcRamNote" style="font-size:10px;color:var(--text-dim);margin-top:2px;font-weight:normal">${mcRamNote(r)}</div>
      </div>
      <div style="flex:1;min-width:160px">
        <div style="display:flex;align-items:center;gap:10px">
          <input type="range" class="ram-slider" id="mcRamSlider"
                 min="${r.minMb}" max="${r.maxMb}" step="${r.stepMb}" value="${cur}"
                 oninput="onMcRamInput(this.value)" onchange="saveMcRam(this.value)">
          <span id="mcRamValue">${fmtRamMb(cur)}</span>
        </div>
        <div style="font-size:10px;color:var(--text-dim);margin-top:5px">
          ${fmtRamMb(r.minMb)} – ${fmtRamMb(r.maxMb)} · ${Math.round(r.totalMb / 1024)} GB installed
        </div>
      </div>
    </div>
  </div>`;
}

function onMcRamInput(v) {
  const el = document.getElementById('mcRamValue');
  if (el) el.textContent = fmtRamMb(Number(v));
}

// Fires when the handle is released, not on every pixel of the drag.
async function saveMcRam(v) {
  const s = getActive(); if (!s) return;
  try {
    const r = await window.nexus.setServerRam(s.id, Number(v));
    if (!r || !r.ok) { showToast('❌', (r && r.error) || 'Could not set the memory limit'); return; }
    if (_mcRam) { _mcRam.mb = r.mb; _mcRam.source = 'set'; }
    const note = document.getElementById('mcRamNote');
    if (note) note.textContent = mcRamNote({ source: 'set' });
    showToast('💾', `Memory set to ${fmtRamMb(r.mb)}${r.restartNeeded ? ' — restart to apply' : ''}`);
  } catch (e) { showToast('❌', e.message); }
}

// ── Network Card ──────────────────────────────────────────────────────────────
async function addFirewallRule(id) {
  const s = servers.find(sv => sv.id === id);
  if (!s) return;
  // Arma 3 answers Steam queries on port+1 and reports to the master on port+2,
  // so a server that's up but invisible in the browser is usually just these.
  const extraPorts = s.game === 'Palworld' ? [27015]
    : s.game === 'Arma 3' ? [Number(s.port || 2302) + 1, Number(s.port || 2302) + 2]
    // Reforger answers Steam queries on a fixed 17777 rather than port+1.
    : s.game === 'Arma Reforger' ? [17777]
    : [];
  const portList = [s.port, ...extraPorts];
  if (!confirm(`Open port${portList.length>1?'s':''} ${portList.join(', ')} in Windows Firewall for "${s.name}"?\n\nThis creates inbound rules (TCP + UDP). Windows may prompt for admin access.`)) return;
  showToast('🛡️', 'Adding firewall rules...');
  try {
    const r = await window.nexus.addFirewallRule(id, portList);
    if (r?.ok) {
      showToast('✅', `Firewall opened for port${portList.length>1?'s':''} ${portList.join(', ')}`);
    } else {
      showToast('❌', r?.error || 'Firewall rule failed. Try running Omnex as admin.');
    }
  } catch(e) {
    showToast('❌', e.message);
  }
}

async function renderNetworkCard() {
  const body=document.getElementById('networkCardBody'); if(!body) return;
  const s=getActive();
  if(!s){body.innerHTML='<div class="empty-msg-sm">Select a server.</div>';return;}
  body.innerHTML='<div class="empty-msg-sm">Fetching network info...</div>';
  try {
    const info = await window.nexus.getNetworkInfo(s.port);
    const discordSummary = netDiscordSummary(s);
    body.innerHTML=`
      <div class="network-row"><div class="network-label">Local IP</div>
        <div class="network-value"><span>${info.localIp}</span>
        <button class="btn-copy" onclick="copyToClipboard('${info.localIp}:${s.port}')" title="Copy">⧉</button></div>
      </div>
      <div class="network-row"><div class="network-label">Public IP</div>
        <div class="network-value"><span>${info.publicIp}</span>
        <button class="btn-copy" onclick="copyToClipboard('${info.publicIp}:${s.port}')" title="Copy">⧉</button></div>
      </div>
      <div class="network-row"><div class="network-label">Port</div><div class="network-value"><span>${s.port}</span></div></div>
      <button class="btn-firewall" onclick="addFirewallRule('${s.id}')" style="width:100%; margin-top:10px; padding:9px 12px; background:rgba(0,229,255,0.06); border:1px solid rgba(0,229,255,0.35); color:var(--accent); border-radius:6px; cursor:pointer; font-family:'Exo 2',sans-serif; font-size:12px; display:flex; align-items:center; justify-content:center; gap:8px; transition:all 0.15s">
        <span>🛡️</span> Open Port ${s.port} in Windows Firewall
      </button>
      <div class="network-hint">Give friends your <b>Public IP</b> for outside connections.<br>Use <b>Local IP</b> for same-network players.<br>The firewall button opens Port ${s.port} (TCP + UDP)${s.game==='Palworld'?' + 27015 for community listing':''}${s.game==='Arma 3'?` + ${Number(s.port||2302)+1}–${Number(s.port||2302)+2} for the Steam server browser`:''}${s.game==='Arma Reforger'?' + 17777 for the server browser':''}.</div>
      <div class="network-row" style="flex-direction:column; align-items:stretch; gap:6px; margin-top:12px; border-top:1px solid var(--border); padding-top:12px">
        <div class="network-label" style="display:flex; align-items:center; gap:6px; cursor:pointer" onclick="toggleNetDiscord()"
             title="Per-server Discord webhook and command access">
          <span class="sg-caret${_netDiscordOpen ? ' open' : ''}" id="netDiscordCaret">▸</span>
          <span>💬 Discord</span>
          <span id="netDiscordSummary" style="margin-left:auto; color:var(--text-dim); font-weight:400; font-size:10px">${discordSummary}</span>
        </div>
        <div id="netDiscordBody" style="display:${_netDiscordOpen ? 'flex' : 'none'}; flex-direction:column; gap:6px">
          <div style="display:flex; gap:6px; align-items:center">
            <input type="text" id="svWebhookInput" class="form-input" placeholder="Webhook URL — blank uses the global one"
              value="${escapeHtml(s.discordWebhookUrl||'')}" style="flex:1; pointer-events:all; font-size:11px"
              title="Route this server's feed to its own channel. Blank uses the global webhook from Settings → Discord."
              onchange="saveServerWebhook(this.value)">
            <button class="btn-copy" style="pointer-events:all; padding:4px 8px" title="Send a test message to this channel" onclick="testServerWebhook(this)">🔔</button>
          </div>
          <div style="display:flex; gap:6px; align-items:center">
            <input type="text" id="svAllowAddInput" class="form-input" placeholder="Discord user ID — Enter to allow commands" style="flex:1; pointer-events:all; font-size:11px"
              title="These users may run /start /stop /restart /backup for this server. Admins in Settings → Discord already control every server, and /status is open to anyone."
              onkeydown="if(event.key==='Enter'){event.preventDefault();addServerAllowUser();}">
            <button class="btn-copy" style="pointer-events:all; padding:4px 9px" title="Add user" onclick="addServerAllowUser()">+</button>
          </div>
          <div class="allow-chips" id="svAllowChips"></div>
          <div class="network-hint" style="margin-top:2px">Blank webhook uses <b>Settings → Discord</b>. Listed users may run /start /stop /restart /backup.</div>
        </div>
      </div>`;
      renderAllowChips('svAllowChips', parseIds(s.discordAllowedUsers), removeServerAllowUser);
  } catch(e) { body.innerHTML='<div class="empty-msg-sm">Could not fetch network info.</div>'; }
}
// The per-server Discord settings are optional and rarely changed, so they sit
// behind a disclosure rather than taking a dozen lines of the Network card.
let _netDiscordOpen = false;
function toggleNetDiscord() {
  const body = document.getElementById('netDiscordBody');
  const caret = document.getElementById('netDiscordCaret');
  if (!body) return;
  _netDiscordOpen = body.style.display === 'none';
  body.style.display = _netDiscordOpen ? 'flex' : 'none';
  if (caret) caret.classList.toggle('open', _netDiscordOpen);
}
// Collapsed summary: what is set, without opening it.
function netDiscordSummary(s) {
  const own = !!String(s.discordWebhookUrl || '').trim();
  const n = parseIds(s.discordAllowedUsers).length;
  return `${own ? 'Own channel' : 'Global webhook'} \u00b7 ${n ? n + ' user' + (n !== 1 ? 's' : '') : 'admins only'}`;
}

async function saveServerWebhook(value) {
  const s = getActive(); if (!s) return;
  const url = (value || '').trim();
  s.discordWebhookUrl = url; // keep the in-memory copy in sync so routing is immediate
  try { await window.nexus.setServerWebhook(s.id, url); } catch(e) {}
  showToast('💬', url ? 'This server will post to its own channel' : 'Cleared — this server uses the global webhook');
}
// ── Discord allowlist chips (avatar + name, instead of raw ID strings) ────────
function parseIds(str) { return String(str || '').split(/[\s,]+/).map(x => x.trim()).filter(Boolean); }
const _discordUserCache = {}; // id -> { username, avatarUrl } | { error }
async function resolveDiscordUser(id) {
  if (_discordUserCache[id]) return _discordUserCache[id];
  try {
    const r = await window.nexus.resolveDiscordUser(id);
    _discordUserCache[id] = r.ok ? { username: r.username, avatarUrl: r.avatarUrl } : { error: r.error };
  } catch(e) { _discordUserCache[id] = { error: 'x' }; }
  return _discordUserCache[id];
}
// Render a list of user IDs as removable avatar chips into `containerId`.
function renderAllowChips(containerId, ids, onRemove) {
  const box = document.getElementById(containerId); if (!box) return;
  if (!ids.length) { box.innerHTML = '<div class="allow-empty">No one added yet.</div>'; return; }
  box.innerHTML = ids.map(id => `<span class="allow-chip" data-id="${escapeHtml(id)}">
      <img class="allow-chip-av" alt="" style="display:none">
      <span class="allow-chip-name">${escapeHtml(id)}</span>
      <button class="allow-chip-x" title="Remove">×</button>
    </span>`).join('');
  box.querySelectorAll('.allow-chip').forEach(chip => {
    const id = chip.getAttribute('data-id');
    chip.querySelector('.allow-chip-x').onclick = () => onRemove(id);
    resolveDiscordUser(id).then(u => {
      const av = chip.querySelector('.allow-chip-av'), nm = chip.querySelector('.allow-chip-name');
      if (u && u.avatarUrl) { av.src = u.avatarUrl; av.style.display = ''; }
      if (u && u.username) nm.textContent = u.username;
      if (u && u.error === 'no-token') chip.title = 'Save the bot token to load names';
    });
  });
}
// Global admin list
function getAdminIds() { return parseIds(appSettings.discordBotAllowedUsers); }
async function addAdminUser() {
  const inp = document.getElementById('botAdminAddInput'); if (!inp) return;
  const id = inp.value.trim();
  if (!/^\d{5,20}$/.test(id)) { showToast('⚠️', 'Enter a numeric Discord user ID.'); return; }
  const ids = getAdminIds(); if (!ids.includes(id)) ids.push(id);
  appSettings.discordBotAllowedUsers = ids.join(', ');
  inp.value = '';
  await saveDiscordBot();
  renderAllowChips('botAdminChips', getAdminIds(), removeAdminUser);
}
async function removeAdminUser(id) {
  appSettings.discordBotAllowedUsers = getAdminIds().filter(x => x !== id).join(', ');
  await saveDiscordBot();
  renderAllowChips('botAdminChips', getAdminIds(), removeAdminUser);
}
// Per-server list
function getServerAllowIds() { const s = getActive(); return s ? parseIds(s.discordAllowedUsers) : []; }
async function addServerAllowUser() {
  const s = getActive(); if (!s) return;
  const inp = document.getElementById('svAllowAddInput'); if (!inp) return;
  const id = inp.value.trim();
  if (!/^\d{5,20}$/.test(id)) { showToast('⚠️', 'Enter a numeric Discord user ID.'); return; }
  const ids = getServerAllowIds(); if (!ids.includes(id)) ids.push(id);
  s.discordAllowedUsers = ids.join(', '); inp.value = '';
  try { await window.nexus.setServerAllowlist(s.id, s.discordAllowedUsers); } catch(e) {}
  renderAllowChips('svAllowChips', getServerAllowIds(), removeServerAllowUser);
}
async function removeServerAllowUser(id) {
  const s = getActive(); if (!s) return;
  s.discordAllowedUsers = getServerAllowIds().filter(x => x !== id).join(', ');
  try { await window.nexus.setServerAllowlist(s.id, s.discordAllowedUsers); } catch(e) {}
  renderAllowChips('svAllowChips', getServerAllowIds(), removeServerAllowUser);
}
async function testServerWebhook(btn) {
  const url = (document.getElementById('svWebhookInput')?.value || '').trim();
  if (!url) { showToast('⚠️', 'Enter a webhook URL first, or leave blank to use the global one.'); return; }
  const old = btn.textContent; btn.disabled = true; btn.textContent = '…';
  try {
    const r = await window.nexus.testDiscordWebhook(url, getActive()?.id);
    showToast(r.ok ? '✅' : '❌', r.ok ? 'Test sent — check that channel.' : (r.error || 'Failed to send.'));
  } catch(e) { showToast('❌', e.message); }
  finally { btn.disabled = false; btn.textContent = old; }
}

// ── Java check ────────────────────────────────────────────────────────────────
// Minecraft pins the Java major it needs, and modded servers refuse to start on
// the wrong one, so say which Java this server will use — not just whether one
// exists. (Pass an object: the handler reads { serverId }.)
async function checkJavaStatus(id) {
  try {
    const r = await window.nexus.checkJava({ serverId: id });
    if (!r) return;
    if (r.ok) appendLog('dim', `Java ${r.version} ready${r.local ? ' (bundled with this server)' : ' (from your system)'}.`);
    else if (r.found) appendLog('warn', `This server has Java ${r.version || '?'} but Minecraft needs Java ${r.required} — Omnex will swap it on the next start.`);
    else appendLog('dim', `Java ${r.required} will be downloaded automatically the first time you start this server.`);
  } catch(e) {}
}

// ── Minecraft version picker ──────────────────────────────────────────────────
async function loadMcVersions() {
  const sel = document.getElementById('mcVersionSelect'); if(!sel) return;
  sel.innerHTML='<option value="latest">Loading versions…</option>';
  // Handlers return { ok, versions } — unwrap to the array (tolerate a bare array too).
  const unwrap = r => Array.isArray(r) ? r : ((r && r.versions) || []);
  try {
    let versions = [];
    if (selectedMcType==='vanilla')      versions = unwrap(await window.nexus.getMinecraftVersions());
    else if (selectedMcType==='paper')   versions = unwrap(await window.nexus.getPaperVersions());
    else if (selectedMcType==='fabric')  versions = unwrap(await window.nexus.getFabricVersions());
    else if (selectedMcType==='forge')   versions = unwrap(await window.nexus.getForgeVersions());
    // NeoForge only exists from MC 1.20.2 onward, so it has its own list.
    else if (selectedMcType==='neoforge') versions = unwrap(await window.nexus.getNeoForgeVersions());
    else { sel.innerHTML='<option value="latest">Latest</option>'; return; }
    const opts = ['<option value="latest">Latest</option>']
      .concat(versions.slice(0,30).map(v=>`<option value="${v}">${v}</option>`));
    sel.innerHTML = opts.join('');
  } catch(e) { sel.innerHTML='<option value="latest">Latest</option>'; }
}

// ── Log Browser ───────────────────────────────────────────────────────────────
let currentLogServerId = null;
async function openLogsForServer(e, id) {
  if(e) e.stopPropagation();
  currentLogServerId=id;
  const s=servers.find(sv=>sv.id===id);
  const title=document.getElementById('logModalTitle'); if(title) title.textContent=s?escapeHtml(s.name):'Files';
  document.getElementById('logFileContent').innerHTML='<div class="empty-msg-sm">Select a log file to view.</div>';
  const inp=document.getElementById('logSearchInput'); if(inp) inp.value='';
  const files=await window.nexus.getLogFiles(id);
  const list=document.getElementById('logFileList');
  if(!files.length) {
    list.innerHTML=`<div class="empty-msg-sm">No log files found.</div><button class="add-sched-btn" style="margin-top:8px" onclick="window.nexus.openLogFolder('${id}')">📂 Open Folder</button>`;
  } else {
    list.innerHTML=files.map(f=>`
      <div class="log-file-item" onclick="loadLogFile('${f.path.replace(/\\/g,'\\\\').replace(/'/g,"\\'")}',this)">
        <div class="log-file-name">${escapeHtml(f.name)}</div>
        <div class="log-file-meta">${formatBytes(f.size)} · ${new Date(f.modified).toLocaleDateString()}</div>
      </div>`).join('')+`<button class="add-sched-btn" style="margin-top:8px" onclick="window.nexus.openLogFolder('${id}')">📂 Open Folder</button>`;
  }
  showModal('logModal');
}
async function loadLogFile(filePath, el) {
  document.querySelectorAll('.log-file-item').forEach(i=>i.classList.remove('active')); el.classList.add('active');
  const content=document.getElementById('logFileContent');
  content.innerHTML='<div class="empty-msg-sm">Loading...</div>';
  const result=await window.nexus.readLogFile(filePath);
  if(!result.ok){content.innerHTML=`<div class="empty-msg-sm" style="color:var(--red)">${result.error}</div>`;return;}
  const lines=result.content.split('\n');
  content.innerHTML=`<div class="log-viewer-output" id="logViewerOutput">${
    lines.map(l=>`<div class="log-viewer-line ${classifyLogLine(l)}">${escapeHtml(l)}</div>`).join('')
  }</div>`;
  const out=document.getElementById('logViewerOutput'); if(out) out.scrollTop=out.scrollHeight;
}
function classifyLogLine(l){const ll=l.toLowerCase();if(ll.includes('error')||ll.includes('fatal'))return 'lv-error';if(ll.includes('warn'))return 'lv-warn';if(ll.includes('info'))return 'lv-info';return 'lv-normal';}
function filterLogContent(q){document.querySelectorAll('.log-viewer-line').forEach(l=>{l.style.display=q.trim()&&!l.textContent.toLowerCase().includes(q.toLowerCase())?'none':''});}
function closeLogModal(){hideModal('logModal');}

// ── Event Log ─────────────────────────────────────────────────────────────────
async function openEventLogModal() {
  const s = getActive();
  if (!s) { showToast('ℹ️', 'Select a server first'); return; }
  const t = document.getElementById('eventLogTitle'); if (t) t.textContent = `Log · ${s.name}`;
  showModal('eventLogModal');
  await renderEventLog();
}
function closeEventLogModal(){ hideModal('eventLogModal'); }
async function renderEventLog() {
  const s = getActive(); if (!s) return;
  const box = document.getElementById('eventLogContent'); if (!box) return;
  let text = '';
  try { text = await window.nexus.getEventLog(s.id); } catch(e) {}
  const lines = (text || '').split('\n').filter(Boolean);
  if (!lines.length) { box.innerHTML = '<div class="empty-msg-sm">No events recorded yet.</div>'; return; }
  // Newest first, color-coded by event type.
  const color = t =>
    /CRASH|MASS_DISCONNECT/.test(t) ? 'error' :
    /CPU_SPIKE/.test(t)             ? 'warn'  :
    /START|SCHEDULE/.test(t)        ? 'info'  : 'dim';
  box.innerHTML = lines.slice().reverse().map(l => {
    const typeMatch = l.match(/\]\s*\[([A-Z_]+)\]/);
    const cls = color(typeMatch ? typeMatch[1] : '');
    return `<div class="log-viewer-line"><span class="log-${cls}">${escapeHtml(l)}</span></div>`;
  }).join('');
}
async function openEventLogFile() {
  const s = getActive(); if (!s) return;
  try { await window.nexus.openEventLog(s.id); } catch(e) {}
}
async function clearEventLog() {
  const s = getActive(); if (!s) return;
  if (!confirm(`Clear the event log for "${s.name}"? This cannot be undone.`)) return;
  try { await window.nexus.clearEventLog(s.id); } catch(e) {}
  await renderEventLog();
}

// ── Mod Manager (Minecraft) — Modrinth-style browser ──────────────────────────
const MOD_CATEGORIES = [
  ['Performance','optimization'], ['Adventure','adventure'], ['Tech','technology'],
  ['Magic','magic'], ['Utility','utility'], ['Decoration','decoration'],
  ['Library','library'], ['Worldgen','worldgen'], ['Mobs','mobs'],
  ['Storage','storage'], ['Food','food'], ['Equipment','equipment'],
];
let modActiveCat = '';
let modBrowseType = 'mod'; // 'mod' | 'modpack'
let modInstalledProjects = new Set();

function setModBrowseType(t){
  modBrowseType = t;
  const mb=document.getElementById('modTypeMod'), mp=document.getElementById('modTypePack');
  if(mb) mb.classList.toggle('active', t==='mod');
  if(mp) mp.classList.toggle('active', t==='modpack');
  const q=document.getElementById('modSearchQuery'); if(q) q.placeholder = t==='modpack' ? 'Search modpacks…' : 'Search Modrinth…';
  closeModDetail();
  searchMods();
}
// Install either a single mod (+deps) or a whole modpack, depending on browse mode.
function installSelected(projectId, title, btn){
  return modBrowseType==='modpack' ? installModpack(projectId,title,btn) : installModFromSearch(projectId,title,btn);
}
async function installModpack(projectId,title,btn){
  const s=getActive(); if(!s) return;
  if(!['paper','fabric','forge','neoforge','quilt'].includes(s.mcType)){ showToast('ℹ️','Install modpacks onto a modded server (Fabric/Forge/NeoForge/Quilt/Paper).'); return; }
  if(btn){ btn.disabled=true; btn.textContent='…'; }
  showToast('📦', `Installing ${title}… this can take a minute.`);
  try {
    const r=await window.nexus.installModpack({serverId:s.id, projectId});
    if(r.ok){
      showToast('✅', `${r.name} installed — ${r.count} mods`);
      if(btn){ btn.classList.add('installed'); btn.textContent='✓ Installed'; btn.disabled=true; }
      await refreshInstalledProjects(); renderInstalledMods();
    } else { showToast('❌', r.error||'Install failed'); if(btn){ btn.disabled=false; btn.textContent='Install'; } }
  } catch(e){ showToast('❌', e.message); if(btn){ btn.disabled=false; btn.textContent='Install'; } }
}

async function openModManager(){
  const s=getActive(); if(!s) return;
  // tModLoader has its own (Steam Workshop) mod manager.
  if(s.game==='Terraria' && s.terrariaType==='tmodloader'){ openTmlMods(); return; }
  // Ark: Survival Ascended has its own (CurseForge) mod manager.
  if(s.game==='Ark: Survival Ascended'){ openAsaMods(); return; }
  // FiveM: the "Mods" button opens the RP framework helper.
  if(s.game==='FiveM'){ openFivemFramework(); return; }
  // If the loader wasn't recorded, detect it from the install folder first.
  if(!['paper','fabric','forge','neoforge','quilt'].includes(s.mcType)){
    try { const r=await window.nexus.detectMcLoader(s.id); if(r&&r.detected&&r.loader){ s.mcType=r.loader; renderHeader(); } } catch(e){}
  }
  if(!['paper','fabric','forge','neoforge','quilt'].includes(s.mcType)){
    showToast('ℹ️','This is a Vanilla server — mods need a loader. Create a new server with Fabric, Paper, Forge, NeoForge, or Quilt to add mods.');
    return;
  }
  const title=document.getElementById('modModalTitle'); if(title) title.textContent=`${s.name} · ${s.mcType} ${s.mcVersion||''}`;
  modActiveCat=''; modBrowseType='mod';
  const q=document.getElementById('modSearchQuery'); if(q) q.value='';
  const mb=document.getElementById('modTypeMod'), mp=document.getElementById('modTypePack');
  if(mb) mb.classList.add('active'); if(mp) mp.classList.remove('active');
  closeModDetail(); // always open on the browse view
  renderModCats();
  showModal('modModal');
  await refreshInstalledProjects();
  renderInstalledMods();
  searchMods(); // populate immediately (popular for this loader/version)
}
function closeModModal(){hideModal('modModal');}

function renderModCats(){
  const box=document.getElementById('modCats'); if(!box) return;
  box.innerHTML = MOD_CATEGORIES.map(([label,val])=>
    `<button class="mod-cat ${modActiveCat===val?'active':''}" onclick="toggleModCat('${val}')">${label}</button>`).join('');
}
function toggleModCat(val){ modActiveCat = (modActiveCat===val)?'':val; renderModCats(); searchMods(); }

// Live search — debounce typing so results update without pressing Enter.
let _modSearchTimer=null;
function onModSearchInput(){ clearTimeout(_modSearchTimer); _modSearchTimer=setTimeout(searchMods, 350); }

async function refreshInstalledProjects(){
  const s=getActive(); if(!s) return;
  try { modInstalledProjects = new Set(await window.nexus.getModProjects(s.id)); } catch(e){ modInstalledProjects=new Set(); }
}

// Export the installed mods as a Modrinth .mrpack. Mods Omnex installed from
// Modrinth become download links; anything else is bundled into the pack so the
// export is never quietly incomplete.
async function exportModpack() {
  const s = getActive(); if (!s) return;
  const btn = document.getElementById('btnExportPack');
  const old = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; btn.textContent = 'Exporting…'; }
  try {
    const r = await window.nexus.exportModpack(s.id);
    if (r && r.ok) {
      const total = r.linked + r.bundled;
      const extra = r.bundled ? ` (${r.bundled} bundled in)` : '';
      showToast('✅', `Exported ${total} mod${total !== 1 ? 's' : ''}${extra}`);
    } else if (!r || !r.canceled) {
      showToast('❌', (r && r.error) || 'Export failed');
    }
  } catch (e) { showToast('❌', e.message); }
  finally { if (btn) { btn.disabled = false; btn.textContent = old; } }
}

async function renderInstalledMods(){
  const s=getActive(); if(!s) return;
  const list=document.getElementById('installedModList'); if(!list) return;
  try {
    const mods=await window.nexus.getInstalledMods(s.id);
    const cnt=document.getElementById('installedModCount'); if(cnt) cnt.textContent = mods.length?`(${mods.length})`:'';
    if(!mods.length){list.innerHTML='<div class="empty-msg-sm" style="padding:10px">No mods installed yet.</div>';return;}
    list.innerHTML=mods.map(m=>`<div class="mod-installed-item">
      <div class="mod-installed-name" title="${escapeHtml(m.name)}">${escapeHtml(m.name)}</div>
      <div class="mod-installed-meta">${formatBytes(m.size)}</div>
      <button class="mod-remove-btn" title="Remove" onclick="deleteMod('${m.path.replace(/\\/g,'\\\\').replace(/'/g,"\\'")}')">🗑</button>
    </div>`).join('');
  } catch(e){list.innerHTML='<div class="empty-msg-sm">Could not load mods.</div>';}
}

// ── Crash doctor ─────────────────────────────────────────────────────────────
// When a server dies, main.js reads its output and works out why. This shows
// that answer where the user is already looking — above the console — with a
// button wired to the fix Omnex can genuinely carry out.
let _crashFix = null;

function renderCrashBanner() {
  const el = document.getElementById('crashBanner');
  if (!el) return;
  const s = getActive();
  const c = s && s.lastCrash;
  _crashFix = (c && c.fix) ? c.fix : null;
  if (!c) { el.style.display = 'none'; el.innerHTML = ''; return; }
  const when = c.at ? new Date(c.at).toLocaleString('en-US', { hour12: false }) : '';
  el.style.display = 'block';
  el.innerHTML = `
    <div class="crash-head">
      <span class="crash-icon">✖</span>
      <span class="crash-title">${escapeHtml(c.title)}</span>
      <button class="crash-dismiss" onclick="dismissCrash()" title="Dismiss">✕</button>
    </div>
    <div class="crash-detail">${escapeHtml(c.detail || '')}</div>
    <div class="crash-actions">
      ${_crashFix ? `<button class="crash-fix-btn" id="crashFixBtn" onclick="runCrashFix()">${escapeHtml(_crashFix.label)}</button>` : ''}
      ${when ? `<span class="crash-when">${escapeHtml(when)}</span>` : ''}
    </div>`;
}

async function dismissCrash() {
  const s = getActive(); if (!s) return;
  s.lastCrash = null;
  renderCrashBanner();
  try { await window.nexus.clearCrashDiagnosis(s.id); } catch (e) {}
}

// Each action maps to something Omnex already does. Nothing here offers a fix
// the app cannot actually perform.
async function runCrashFix() {
  const fix = _crashFix, s = getActive();
  if (!fix || !s) return;
  const btn = document.getElementById('crashFixBtn');
  if (btn) { btn.disabled = true; btn.textContent = 'Working…'; }
  try {
    switch (fix.action) {
      case 'java': {
        showToast('☕', 'Getting the right Java for this server…');
        const r = await window.nexus.checkJava({ serverId: s.id });
        if (r && r.ok) { showToast('✅', `Java ${r.version || ''} ready — try starting the server again.`); await dismissCrash(); }
        else showToast('⚠️', (r && r.error) || 'Could not set Java up automatically.');
        break;
      }
      case 'ram':
        // The slider lives in the server's settings, so open it there rather
        // than changing the allocation behind the user's back.
        await openConfigModal();
        setTimeout(() => {
          const sec = document.getElementById('mcRamSection');
          if (sec) sec.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }, 400);
        break;
      case 'port':
        await openConfigModal();
        break;
      case 'eula': {
        const r = await window.nexus.acceptEula(s.id);
        if (r && r.ok) { showToast('✅', 'EULA accepted — the server can start now.'); await dismissCrash(); }
        else showToast('⚠️', (r && r.error) || 'Could not write eula.txt');
        break;
      }
      case 'install': {
        showToast('⬇️', `Installing ${fix.projectId}…`);
        const r = await window.nexus.installModWithDeps({ serverId: s.id, projectId: fix.projectId });
        if (r && r.ok) { showToast('✅', 'Installed — try starting the server again.'); await dismissCrash(); }
        else showToast('⚠️', (r && r.error) || 'Could not install it automatically.');
        break;
      }
      case 'mods':
        await openModManager();
        break;
      case 'modupdates':
        await openModManager();
        await checkModUpdates();
        break;
      case 'backups': {
        const card = document.getElementById('backupCard');
        if (card) {
          const body = document.getElementById('backupCardBody');
          if (body && getComputedStyle(body).display === 'none') toggleCard('backupCard');
          card.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
        await renderBackupCard();
        break;
      }
      default:
        showToast('ℹ️', 'Nothing automatic for this one — see the console above.');
    }
  } catch (e) {
    showToast('⚠️', e.message || 'That did not work');
  } finally {
    if (btn && document.body.contains(btn)) { btn.disabled = false; btn.textContent = fix.label; }
  }
}

// ── Mod updates ──────────────────────────────────────────────────────────────
// Omnex records the Modrinth version id of every mod it installs, so this asks
// a question with an exact answer rather than comparing filenames and hoping.
let _modUpdates = [];

async function checkModUpdates() {
  const s = getActive(); if (!s) return;
  const panel = document.getElementById('modUpdatePanel');
  const btn = document.getElementById('btnCheckModUpdates');
  if (btn) { btn.disabled = true; btn.textContent = '⏳ Checking…'; }
  if (panel) {
    panel.style.display = 'block';
    panel.innerHTML = '<div class="mod-update-note">Asking Modrinth about your installed mods…</div>';
  }
  try {
    const r = await window.nexus.checkModUpdates(s.id);
    if (!r || !r.ok) throw new Error((r && r.error) || 'Update check failed');
    _modUpdates = r.updates || [];
    renderModUpdates(r);
  } catch (e) {
    if (panel) panel.innerHTML = `<div class="mod-update-note">Could not check for updates: ${escapeHtml(e.message)}</div>`;
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '🔄 Updates'; }
  }
}

// Modrinth version labels carry whatever the author felt like typing, often
// with the Minecraft version and loader baked in ("mc1.21.1-0.15.4-fabric").
// The server already knows both, so strip them and show the part that changed.
function prettyModVersion(v, s) {
  let out = String(v || '').trim();
  if (s && s.mcVersion) {
    out = out.replace(new RegExp('[-_+]?mc' + s.mcVersion.replace(/\./g, '\\.') + '[-_+]?', 'ig'), '')
             .replace(new RegExp('[-_+]?' + s.mcVersion.replace(/\./g, '\\.') + '[-_+]?', 'g'), '');
  }
  out = out.replace(/[-_+]?(fabric|forge|neoforge|quilt)[-_+]?/ig, '').replace(/^[-_+.]+|[-_+.]+$/g, '');
  return out || String(v || '');
}

function renderModUpdates(r) {
  const panel = document.getElementById('modUpdatePanel');
  if (!panel) return;
  const s = getActive();
  const errs = (r.errors || []).length
    ? `<div class="mod-update-note">${r.errors.length} mod${r.errors.length !== 1 ? 's' : ''} could not be checked.</div>`
    : '';
  if (!_modUpdates.length) {
    panel.style.display = 'block';
    panel.innerHTML =
      `<div class="mod-update-note">✔ All ${r.checked} mod${r.checked !== 1 ? 's' : ''} are up to date.</div>${errs}`;
    return;
  }
  // Mods cannot be swapped while Java holds the jars open.
  const running = s && s.status === 'online';
  panel.style.display = 'block';
  panel.innerHTML = `
    <div class="mod-update-head">
      <span>${_modUpdates.length} update${_modUpdates.length !== 1 ? 's' : ''} available</span>
      <button class="mod-update-all" onclick="updateAllMods()" ${running ? 'disabled' : ''}>Update all</button>
    </div>
    ${running ? '<div class="mod-update-note">Stop the server first — its mod files are in use while it runs.</div>' : ''}
    ${_modUpdates.map(u => `
      <div class="mod-update-row" id="modupd-${escapeHtml(u.projectId)}">
        <div class="mod-update-name" title="${escapeHtml(u.current)} → ${escapeHtml(u.latest || '')}">${escapeHtml(u.name)}</div>
        <div class="mod-update-ver">→ ${escapeHtml(prettyModVersion(u.versionNumber, s))}</div>
        <button class="mod-update-btn" onclick="applyModUpdate('${escapeHtml(u.projectId)}')" ${running ? 'disabled' : ''}>Update</button>
      </div>`).join('')}
    ${errs}`;
}

async function applyModUpdate(projectId) {
  const s = getActive(); if (!s) return;
  const row = document.getElementById('modupd-' + projectId);
  const btn = row && row.querySelector('.mod-update-btn');
  if (btn) { btn.disabled = true; btn.textContent = '…'; }
  try {
    const r = await window.nexus.updateMod(s.id, projectId);
    if (r && r.ok) {
      if (row) row.remove();
      _modUpdates = _modUpdates.filter(u => u.projectId !== projectId);
      showToast('✅', `Updated to ${r.to}`);
      await renderInstalledMods();
      if (!_modUpdates.length) {
        const panel = document.getElementById('modUpdatePanel');
        if (panel) panel.innerHTML = '<div class="mod-update-note">✔ Everything is up to date.</div>';
      }
    } else {
      showToast('⚠️', (r && r.error) || 'Update failed');
      if (btn) { btn.disabled = false; btn.textContent = 'Update'; }
    }
  } catch (e) {
    showToast('⚠️', e.message || 'Update failed');
    if (btn) { btn.disabled = false; btn.textContent = 'Update'; }
  }
}

async function updateAllMods() {
  const s = getActive(); if (!s || !_modUpdates.length) return;
  const panel = document.getElementById('modUpdatePanel');
  const ids = _modUpdates.map(u => u.projectId);
  if (panel) panel.innerHTML = `<div class="mod-update-note">Updating ${ids.length} mod${ids.length !== 1 ? 's' : ''}…</div>`;
  try {
    const r = await window.nexus.updateAllMods(s.id, ids);
    if (!r || !r.ok) throw new Error((r && r.error) || 'Update failed');
    _modUpdates = [];
    const failed = (r.failed || []).length;
    if (panel) {
      panel.innerHTML = `<div class="mod-update-note">✔ Updated ${(r.updated || []).length} mod${(r.updated || []).length !== 1 ? 's' : ''}.` +
        (failed ? ` ${failed} could not be updated.` : '') + '</div>';
    }
    showToast('✅', `Updated ${(r.updated || []).length} mod${(r.updated || []).length !== 1 ? 's' : ''}`);
    await renderInstalledMods();
  } catch (e) {
    if (panel) panel.innerHTML = `<div class="mod-update-note">${escapeHtml(e.message)}</div>`;
  }
}

async function searchMods(){
  const s=getActive(); if(!s) return;
  const grid=document.getElementById('modSearchResults'); if(!grid) return;
  const q=document.getElementById('modSearchQuery')?.value.trim()||'';
  const sort=document.getElementById('modSort')?.value||'relevance';
  grid.innerHTML='<div class="empty-msg-sm" style="padding:20px">Searching Modrinth…</div>';
  try {
    const loader = s.mcType==='quilt' ? 'quilt' : s.mcType;
    const result=await window.nexus.searchModrinth({query:q, loader, gameVersion:s.mcVersion, sort, category:modActiveCat, limit:30, projectType:modBrowseType});
    if(!result.hits?.length){ await renderModSearchEmpty(grid, q, loader, s); return; }
    grid.innerHTML=result.hits.map(modCardHtml).join('');
  } catch(e){grid.innerHTML='<div class="empty-msg-sm" style="padding:20px">Search failed.</div>';}
}

// Work out WHY a search came back empty by relaxing one facet at a time, so we
// can name the filter that actually excluded things instead of blaming the query.
async function renderModSearchEmpty(grid, q, loader, s) {
  const what = modBrowseType === 'modpack' ? 'modpacks' : 'mods';
  const say = (msg) => { grid.innerHTML = `<div class="empty-msg-sm" style="padding:20px;line-height:1.7">${msg}</div>`; };
  say('No ' + escapeHtml(what) + ' found. Checking why…');
  try {
    const base = { query:q, sort:"relevance", category:modActiveCat, limit:5, projectType:modBrowseType };
    // Drop the loader, keep the version.
    const noLoader  = await window.nexus.searchModrinth({ ...base, gameVersion:s.mcVersion });
    // Drop the version, keep the loader.
    const noVersion = await window.nexus.searchModrinth({ ...base, loader });
    const hitsNoLoader  = noLoader?.hits?.length  || 0;
    const hitsNoVersion = noVersion?.hits?.length || 0;
    const names = (r) => (r?.hits || []).slice(0,3).map(h => escapeHtml(h.title)).join(", ");

    if (hitsNoLoader && !hitsNoVersion) {
      say(`No <b>${escapeHtml(loader)}</b> ${escapeHtml(what)} for Minecraft <b>${escapeHtml(s.mcVersion||"?")}</b>.<br>` +
          `There are results for ${escapeHtml(s.mcVersion||"this version")} on another loader: ${names(noLoader)}.<br>` +
          `<span style="color:var(--text-dim)">Many modern mods publish for NeoForge rather than Forge. A server of the matching type would find them.</span>`);
    } else if (hitsNoVersion && !hitsNoLoader) {
      say(`No ${escapeHtml(what)} for Minecraft <b>${escapeHtml(s.mcVersion||"?")}</b>.<br>` +
          `${escapeHtml(loader)} results do exist on other versions: ${names(noVersion)}.<br>` +
          `<span style="color:var(--text-dim)">This server is pinned to ${escapeHtml(s.mcVersion||'its version')}; a server on a supported version would find them.</span>`);
    } else if (hitsNoLoader && hitsNoVersion) {
      // Both relaxations have hits, so the project exists but not for this pair.
      // The usual reason on modern versions is that it moved to NeoForge, so
      // check that specifically rather than leaving the user to guess.
      let sibling = "";
      const other = loader === "forge" ? "neoforge" : (loader === "neoforge" ? "forge" : "");
      if (other) {
        try {
          const alt = await window.nexus.searchModrinth({ ...base, loader: other, gameVersion: s.mcVersion });
          if (alt?.hits?.length) sibling = `<br><b>${escapeHtml(other)}</b> has it for ${escapeHtml(s.mcVersion||"this version")}: ${names(alt)}.`;
        } catch (err) {}
      }
      say(`Nothing matches <b>${escapeHtml(loader)}</b> <i>and</i> Minecraft <b>${escapeHtml(s.mcVersion||"?")}</b> together.` + sibling +
          `<br><span style="color:var(--text-dim)">Each filter on its own has results, so it exists — just not built for this combination.</span>`);
    } else {
      say(`No ${escapeHtml(what)} found` + (q ? ` for “${escapeHtml(q)}”` : '') + `.<br><span style="color:var(--text-dim)">Try another search or category.</span>`);
    }
  } catch(e) {
    say('No ' + escapeHtml(what) + ' found. Try another search or category.');
  }
}

function modCardHtml(mod){
  const installed = modInstalledProjects.has(mod.project_id);
  const d=mod.downloads||0; const dls = d>=1000 ? (d/1000).toFixed(d>=100000?0:1)+'k' : String(d);
  const cats=(mod.display_categories||mod.categories||[]).slice(0,3).map(c=>`<span class="mod-card-cat">${escapeHtml(c)}</span>`).join('');
  const jt=escapeHtml(mod.title||'').replace(/'/g,"\\'");
  return `<div class="mod-card" onclick="openModDetail('${mod.project_id}')" title="Click to read more">
    <div class="mod-card-top">
      <div class="mod-card-icon">${mod.icon_url?`<img src="${escapeHtml(mod.icon_url)}" alt="" onerror="this.parentNode.textContent='📦'">`:'📦'}</div>
      <div class="mod-card-head">
        <div class="mod-card-title" title="${escapeHtml(mod.title||'')}">${escapeHtml(mod.title||'')}</div>
        <div class="mod-card-author">by ${escapeHtml(mod.author||'?')}</div>
      </div>
    </div>
    <div class="mod-card-desc">${escapeHtml((mod.description||'').slice(0,110))}</div>
    <div class="mod-card-cats">${cats}</div>
    <div class="mod-card-foot">
      <span class="mod-card-dls">⬇ ${dls}</span>
      <button class="mod-install-btn ${installed?'installed':''}" ${installed?'disabled':''} onclick="event.stopPropagation(); installSelected('${mod.project_id}','${jt}', this)">${installed?'✓ Installed':'Install'}</button>
    </div>
  </div>`;
}

async function installModFromSearch(projectId,title,btn){
  const s=getActive(); if(!s) return;
  if(btn){ btn.disabled=true; btn.textContent='…'; }
  const reset=()=>{ if(btn){ btn.disabled=false; btn.textContent='Install'; } };
  try {
    const r=await window.nexus.installModWithDeps({serverId:s.id, projectId});
    if(r.ok){
      const depN=(r.deps||[]).filter(x=>/\.jar$/i.test(x)).length;
      showToast('✅', depN ? `${title} + ${depN} dependenc${depN===1?'y':'ies'} installed` : `${title} installed`);
      modInstalledProjects.add(projectId);
      if(btn){ btn.classList.add('installed'); btn.textContent='✓ Installed'; btn.disabled=true; }
      await refreshInstalledProjects(); // dependency mods now show "Installed" too
      renderInstalledMods();
    } else { showToast('❌', r.error||'Install failed'); reset(); }
  } catch(e){ showToast('❌', e.message); reset(); }
}

async function deleteMod(modPath){
  const s=getActive(); if(!s||!confirm('Remove this mod?')) return;
  await window.nexus.deleteMod(s.id,modPath);
  showToast('🗑️','Mod removed');
  await refreshInstalledProjects();
  renderInstalledMods();
  const grid=document.getElementById('modSearchResults');
  if(grid && grid.querySelector('.mod-card')) searchMods(); // refresh install badges
}

// ── tModLoader mods (Steam Workshop) ────────────────────────────────────────────
let tmlInstalledNames = new Set(); // internal names installed on the active server (for Browse badges)

function openTmlMods(){
  const s=getActive(); if(!s) return;
  const title=document.getElementById('tmlModTitle'); if(title) title.textContent=s.name;
  const inp=document.getElementById('tmlWorkshopInput'); if(inp) inp.value='';
  const q=document.getElementById('tmlSearchQuery'); if(q) q.value='';
  showModal('tmlModModal');
  tmlSwitchTab('browse');
  renderTmlMods();  // loads installed list + refreshes tmlInstalledNames for badges
  tmlBrowse();      // populate the catalog
}
function closeTmlMods(){ hideModal('tmlModModal'); }

function tmlSwitchTab(tab){
  const b=document.getElementById('tmlBrowsePane'), i=document.getElementById('tmlInstalledPane');
  const tb=document.getElementById('tmlTabBrowse'), ti=document.getElementById('tmlTabInstalled');
  const browse = tab==='browse';
  if(b) b.style.display = browse?'':'none';
  if(i) i.style.display = browse?'none':'';
  if(tb) tb.classList.toggle('active', browse);
  if(ti) ti.classList.toggle('active', !browse);
  if(!browse) renderTmlMods();
}

let _tmlSearchTimer=null;
function onTmlSearchInput(){ clearTimeout(_tmlSearchTimer); _tmlSearchTimer=setTimeout(tmlBrowse, 300); }

async function tmlBrowse(){
  const s=getActive(); if(!s) return;
  const grid=document.getElementById('tmlBrowseResults'); if(!grid) return;
  const query=document.getElementById('tmlSearchQuery')?.value.trim()||'';
  const sort=document.getElementById('tmlSort')?.value||'downloads';
  grid.innerHTML='<div class="empty-msg-sm" style="padding:20px">Loading catalog…</div>';
  try {
    const r=await window.nexus.tmlBrowseMods({ query, sort, limit:45 });
    if(!r||!r.ok){ grid.innerHTML=`<div class="empty-msg-sm" style="padding:20px">Could not load the mod catalog.${r&&r.error?'<br><span style="opacity:.7">'+escapeHtml(r.error)+'</span>':''}</div>`; return; }
    if(!r.mods.length){ grid.innerHTML='<div class="empty-msg-sm" style="padding:20px">No mods found. Try another search.</div>'; return; }
    grid.innerHTML=r.mods.map(tmlModCardHtml).join('');
  } catch(e){ grid.innerHTML='<div class="empty-msg-sm" style="padding:20px">Search failed.</div>'; }
}

function tmlModCardHtml(m){
  const installed = tmlInstalledNames.has(m.name);
  const d=m.downloads||0; const dls = d>=1e6 ? (d/1e6).toFixed(1)+'M' : d>=1000 ? (d/1000).toFixed(d>=1e5?0:1)+'k' : String(d);
  const jt=escapeHtml(m.title||'').replace(/'/g,"\\'");
  const sideTag = (m.side && m.side!=='Both' && m.side!=='Server') ? `<span class="mod-card-cat" title="This mod is client-side">${escapeHtml(m.side)}</span>` : '';
  return `<div class="mod-card">
    <div class="mod-card-top">
      <div class="mod-card-icon">${m.icon?`<img src="${escapeHtml(m.icon)}" alt="" onerror="this.parentNode.textContent='📦'">`:'📦'}</div>
      <div class="mod-card-head">
        <div class="mod-card-title" title="${escapeHtml(m.title||'')}">${escapeHtml(m.title||'')}</div>
        <div class="mod-card-author">by ${escapeHtml(m.author||'?')}</div>
      </div>
    </div>
    <div class="mod-card-desc">${escapeHtml((m.desc||'').slice(0,110))}</div>
    <div class="mod-card-cats">${sideTag}</div>
    <div class="mod-card-foot">
      <span class="mod-card-dls">⬇ ${dls}</span>
      <button class="mod-install-btn ${installed?'installed':''}" ${installed?'disabled':''} onclick="tmlInstallFromBrowse('${m.id}','${jt}', this)">${installed?'✓ Installed':'Install'}</button>
    </div>
  </div>`;
}

async function tmlInstallFromBrowse(id, title, btn){
  const s=getActive(); if(!s) return;
  if(btn){ btn.disabled=true; btn.textContent='…'; }
  try {
    const r=await window.nexus.tmlInstallMod(s.id, id);
    if(r&&r.ok){
      showToast('✅', `${title} installed & enabled`);
      if(r.name) tmlInstalledNames.add(r.name);
      if(btn){ btn.classList.add('installed'); btn.textContent='✓ Installed'; btn.disabled=true; }
    } else { showToast('❌', (r&&r.error)||'Install failed'); if(btn){ btn.disabled=false; btn.textContent='Install'; } }
  } catch(e){ showToast('❌', e.message); if(btn){ btn.disabled=false; btn.textContent='Install'; } }
}

async function renderTmlMods(){
  const s=getActive(); if(!s) return;
  const list=document.getElementById('tmlModList'); if(!list) return;
  try {
    const { mods=[] } = await window.nexus.tmlListMods(s.id) || {};
    tmlInstalledNames = new Set(mods.map(m=>m.name)); // keep Browse "Installed" badges in sync
    const cnt=document.getElementById('tmlModCount'); if(cnt) cnt.textContent = mods.length?`(${mods.length})`:'';
    if(!mods.length){ list.innerHTML='<div class="empty-msg-sm" style="padding:12px">No mods yet. Paste a Steam Workshop link above to add one.</div>'; return; }
    list.innerHTML = mods.map(m=>{
      const jn = m.name.replace(/\\/g,'\\\\').replace(/'/g,"\\'");
      const wsLink = m.workshopId ? `<a href="#" onclick="window.nexus.openExternal('https://steamcommunity.com/sharedfiles/filedetails/?id=${m.workshopId}');return false" title="View on Steam Workshop" style="color:var(--text-dim);text-decoration:none">↗</a>` : '';
      return `<div class="mod-installed-item">
        <label class="tml-mod-toggle" title="${m.enabled?'Enabled':'Disabled'}">
          <input type="checkbox" ${m.enabled?'checked':''} onchange="tmlToggleMod('${jn}', this.checked)">
        </label>
        <div class="mod-installed-name" title="${escapeHtml(m.name)}" style="${m.enabled?'':'opacity:.5'}">${escapeHtml(m.name)} ${wsLink}</div>
        <div class="mod-installed-meta">${formatBytes(m.size)}</div>
        <button class="mod-remove-btn" title="Remove" onclick="tmlDeleteMod('${jn}')">🗑</button>
      </div>`;
    }).join('');
  } catch(e){ list.innerHTML='<div class="empty-msg-sm">Could not load mods.</div>'; }
}

async function tmlInstallMod(){
  const s=getActive(); if(!s) return;
  const inp=document.getElementById('tmlWorkshopInput'); const btn=document.getElementById('tmlInstallBtn');
  const val=(inp?.value||'').trim();
  if(!val){ showToast('ℹ️','Paste a Steam Workshop link or mod ID first.'); return; }
  if(btn){ btn.disabled=true; btn.textContent='⏳ Installing…'; }
  try {
    const r=await window.nexus.tmlInstallMod(s.id, val);
    if(r&&r.ok){ showToast('✅', `${r.name} installed & enabled`); if(inp) inp.value=''; renderTmlMods(); }
    else showToast('❌', (r&&r.error)||'Install failed');
  } catch(e){ showToast('❌', e.message); }
  if(btn){ btn.disabled=false; btn.textContent='⬇ Install'; }
}

async function tmlToggleMod(name, enabled){
  const s=getActive(); if(!s) return;
  try { const r=await window.nexus.tmlToggleMod(s.id, name, enabled); if(!(r&&r.ok)) showToast('❌',(r&&r.error)||'Could not update'); }
  catch(e){ showToast('❌', e.message); }
  renderTmlMods();
}

async function tmlDeleteMod(name){
  const s=getActive(); if(!s||!confirm(`Remove ${name}?`)) return;
  try { await window.nexus.tmlDeleteMod(s.id, name); showToast('🗑️','Mod removed'); }
  catch(e){ showToast('❌', e.message); }
  renderTmlMods();
}

// ── Ark: Survival Ascended mods (CurseForge) ────────────────────────────────────
let asaInstalledIds = new Set(); // CurseForge IDs installed on the active server (for Browse badges)
let _asaHasKey = false;
let _asaQuery = '', _asaIndex = 0, _asaHasMore = false, _asaLoading = false, _asaScrollBound = false;

function openAsaMods(){
  const s=getActive(); if(!s) return;
  const t=document.getElementById('asaModTitle'); if(t) t.textContent=s.name;
  const q=document.getElementById('asaSearchQuery'); if(q) q.value='';
  const a=document.getElementById('asaAddInput'); if(a) a.value='';
  showModal('asaModModal');
  asaSwitchTab('browse');
  renderAsaMods(); // loads installed + hasKey
  asaBrowse();
}
function closeAsaMods(){ hideModal('asaModModal'); }
function asaSwitchTab(tab){
  const b=document.getElementById('asaBrowsePane'), i=document.getElementById('asaInstalledPane');
  const tb=document.getElementById('asaTabBrowse'), ti=document.getElementById('asaTabInstalled');
  const browse = tab==='browse';
  if(b) b.style.display = browse?'':'none';
  if(i) i.style.display = browse?'none':'';
  if(tb) tb.classList.toggle('active', browse);
  if(ti) ti.classList.toggle('active', !browse);
  if(browse) closeAsaModDetail(); else renderAsaMods();
}

let _asaSearchTimer=null;
function onAsaSearchInput(){ clearTimeout(_asaSearchTimer); _asaSearchTimer=setTimeout(asaBrowse, 350); }

async function asaBrowse(){
  const s=getActive(); if(!s) return;
  const grid=document.getElementById('asaBrowseResults'); if(!grid) return;
  closeAsaModDetail();
  _asaQuery=document.getElementById('asaSearchQuery')?.value.trim()||'';
  _asaIndex=0; _asaHasMore=false; _asaLoading=false;
  grid.innerHTML='<div class="empty-msg-sm" style="padding:20px">Searching CurseForge…</div>';
  bindAsaScroll();
  try {
    const r=await window.nexus.curseforgeSearch({ query:_asaQuery, index:0 });
    const setup=document.getElementById('asaKeySetup'), toolbar=document.getElementById('asaBrowseToolbar');
    if(r && (r.error==='no-key' || r.error==='bad-key')){
      if(setup) setup.style.display='';
      if(toolbar) toolbar.style.display='none';
      const note=document.getElementById('asaKeyNote');
      if(note) note.innerHTML = r.error==='bad-key' ? '<span style="color:var(--red)">That key didn\'t work — double-check it and paste again.</span>' : '';
      grid.innerHTML='<div class="empty-msg-sm" style="padding:20px">Add a CurseForge API key above to browse mods — or use the <b>Installed</b> tab to add by Project ID.</div>';
      return;
    }
    if(setup) setup.style.display='none';
    if(toolbar) toolbar.style.display='';
    if(!r || !r.ok){ grid.innerHTML=`<div class="empty-msg-sm" style="padding:20px">Search failed.${r&&r.error?'<br><span style="opacity:.7">'+escapeHtml(r.error)+'</span>':''}</div>`; return; }
    if(!r.mods.length){ grid.innerHTML='<div class="empty-msg-sm" style="padding:20px">No mods found. Try another search.</div>'; return; }
    _asaHasMore=!!r.hasMore; _asaIndex=r.mods.length;
    grid.innerHTML=r.mods.map(asaModCardHtml).join('');
  } catch(e){ grid.innerHTML='<div class="empty-msg-sm" style="padding:20px">Search failed.</div>'; }
}
async function asaLoadMore(){
  if(_asaLoading || !_asaHasMore) return;
  const grid=document.getElementById('asaBrowseResults'); if(!grid) return;
  _asaLoading=true;
  try {
    const r=await window.nexus.curseforgeSearch({ query:_asaQuery, index:_asaIndex });
    if(r && r.ok && r.mods && r.mods.length){
      _asaIndex += r.mods.length; _asaHasMore=!!r.hasMore;
      grid.insertAdjacentHTML('beforeend', r.mods.map(asaModCardHtml).join(''));
    } else { _asaHasMore=false; }
  } catch(e){ _asaHasMore=false; }
  _asaLoading=false;
}
function bindAsaScroll(){
  if(_asaScrollBound) return;
  const grid=document.getElementById('asaBrowseResults'); if(!grid) return;
  grid.addEventListener('scroll', ()=>{ if(grid.scrollTop + grid.clientHeight >= grid.scrollHeight - 140) asaLoadMore(); });
  _asaScrollBound=true;
}
function asaModCardHtml(m){
  const installed = asaInstalledIds.has(String(m.id));
  const d=m.downloads||0; const dls = d>=1e6 ? (d/1e6).toFixed(1)+'M' : d>=1000 ? (d/1000).toFixed(d>=1e5?0:1)+'k' : String(d);
  const jt=escapeHtml(m.name||'').replace(/'/g,"\\'");
  return `<div class="mod-card" onclick="openAsaModDetail('${m.id}')" title="Click for details">
    <div class="mod-card-top">
      <div class="mod-card-icon">${m.logo?`<img src="${escapeHtml(m.logo)}" alt="" onerror="this.parentNode.textContent='🦖'">`:'🦖'}</div>
      <div class="mod-card-head">
        <div class="mod-card-title" title="${escapeHtml(m.name||'')}">${escapeHtml(m.name||'')}</div>
        <div class="mod-card-author">by ${escapeHtml(m.author||'?')}</div>
      </div>
    </div>
    <div class="mod-card-desc">${escapeHtml((m.summary||'').slice(0,110))}</div>
    <div class="mod-card-cats"></div>
    <div class="mod-card-foot">
      <span class="mod-card-dls">⬇ ${dls}</span>
      <button class="mod-install-btn ${installed?'installed':''}" ${installed?'disabled':''} onclick="event.stopPropagation();asaInstallFromBrowse('${m.id}','${jt}', this)">${installed?'✓ Added':'Add'}</button>
    </div>
  </div>`;
}

// Strip active content from CurseForge-supplied HTML before injecting it.
function sanitizeCfHtml(html){
  return String(html||'')
    .replace(/<script[\s\S]*?<\/script>/gi,'')
    .replace(/<style[\s\S]*?<\/style>/gi,'')
    .replace(/<iframe[\s\S]*?<\/iframe>/gi,'')
    .replace(/ on\w+="[^"]*"/gi,'')
    .replace(/ on\w+='[^']*'/gi,'')
    .replace(/javascript:/gi,'');
}
async function openAsaModDetail(id){
  const grid=document.getElementById('asaBrowseResults'), toolbar=document.getElementById('asaBrowseToolbar'), detail=document.getElementById('asaModDetail');
  if(!detail) return;
  if(grid) grid.style.display='none';
  if(toolbar) toolbar.style.display='none';
  detail.style.display='block';
  detail.innerHTML='<div class="empty-msg-sm" style="padding:24px">Loading details…</div>';
  let r;
  try { r=await window.nexus.curseforgeMod(id); } catch(e){ r={ok:false,error:e.message}; }
  if(!r || !r.ok){ detail.innerHTML=`<button class="mod-back-btn" onclick="closeAsaModDetail()">← Back</button><div class="empty-msg-sm" style="padding:24px">Couldn't load details.${r&&r.error?'<br><span style="opacity:.7">'+escapeHtml(r.error)+'</span>':''}</div>`; return; }
  const m=r.mod||{};
  const installed=asaInstalledIds.has(String(m.id));
  const d=m.downloads||0; const dls = d>=1e6 ? (d/1e6).toFixed(1)+'M' : d>=1000 ? (d/1000).toFixed(d>=1e5?0:1)+'k' : String(d);
  const jt=escapeHtml(m.name||'').replace(/'/g,"\\'");
  const cats=(m.categories||[]).slice(0,8).map(c=>`<span class="mod-card-cat">${escapeHtml(c)}</span>`).join('');
  const shots=(m.screenshots||[]).slice(0,6).map(u=>`<img class="mod-shot" src="${escapeHtml(u)}" alt="" loading="lazy" onerror="this.style.display='none'">`).join('');
  detail.innerHTML = `
    <div class="mod-detail-bar">
      <button class="mod-back-btn" onclick="closeAsaModDetail()">← Back</button>
      ${m.url?`<button class="mod-link" onclick="window.nexus.openExternal('${String(m.url).replace(/'/g,'%27')}')">↗ CurseForge</button>`:''}
    </div>
    <div class="mod-detail-head">
      <div class="mod-detail-icon">${m.logo?`<img src="${escapeHtml(m.logo)}" alt="" onerror="this.parentNode.textContent='🦖'">`:'🦖'}</div>
      <div class="mod-detail-meta">
        <div class="mod-detail-title">${escapeHtml(m.name||'')}</div>
        <div class="mod-card-author">by ${escapeHtml((m.authors&&m.authors.join(', '))||m.author||'?')}</div>
        <div class="mod-detail-stats">⬇ ${dls} downloads</div>
        <div class="mod-card-cats" style="margin-top:6px">${cats}</div>
      </div>
      <button class="mod-install-btn ${installed?'installed':''}" ${installed?'disabled':''} onclick="asaInstallFromBrowse('${m.id}','${jt}', this)">${installed?'✓ Added':'Add'}</button>
    </div>
    ${shots?`<div class="mod-shots">${shots}</div>`:''}
    <div class="mod-detail-desc">${sanitizeCfHtml(m.description) || '<span style="opacity:.6">No description provided.</span>'}</div>`;
  detail.scrollTop=0;
}
function closeAsaModDetail(){
  const grid=document.getElementById('asaBrowseResults'), toolbar=document.getElementById('asaBrowseToolbar'), detail=document.getElementById('asaModDetail');
  if(detail){ detail.style.display='none'; detail.innerHTML=''; }
  if(grid) grid.style.display='';
  if(toolbar) toolbar.style.display='';
}
async function asaInstallFromBrowse(id, name, btn){
  const s=getActive(); if(!s) return;
  if(btn){ btn.disabled=true; btn.textContent='…'; }
  try {
    const r=await window.nexus.arkAddMod(s.id, String(id));
    if(r&&r.ok){ showToast('✅', `${name} added — restart to download`); asaInstalledIds.add(String(id)); if(btn){ btn.classList.add('installed'); btn.textContent='✓ Added'; btn.disabled=true; } }
    else { showToast('❌', (r&&r.error)||'Add failed'); if(btn){ btn.disabled=false; btn.textContent='Add'; } }
  } catch(e){ showToast('❌', e.message); if(btn){ btn.disabled=false; btn.textContent='Add'; } }
}

async function renderAsaMods(){
  const s=getActive(); if(!s) return;
  const list=document.getElementById('asaModList'); if(!list) return;
  try {
    const r=await window.nexus.arkListMods(s.id) || {};
    const mods=r.mods||[]; _asaHasKey=!!r.hasKey;
    asaInstalledIds=new Set(mods.map(m=>String(m.id)));
    const cnt=document.getElementById('asaModCount'); if(cnt) cnt.textContent = mods.length?`(${mods.length})`:'';
    if(!mods.length){ list.innerHTML='<div class="empty-msg-sm" style="padding:12px">No mods yet. Add one from Browse, or paste a Project ID above.</div>'; return; }
    list.innerHTML = mods.map((m,idx)=>{
      const jid=String(m.id).replace(/'/g,"\\'");
      return `<div class="mod-installed-item">
        <label class="tml-mod-toggle" title="${m.enabled!==false?'Enabled':'Disabled'}"><input type="checkbox" ${m.enabled!==false?'checked':''} onchange="asaToggleMod('${jid}', this.checked)"></label>
        <div class="mod-installed-name" title="${escapeHtml(m.name||m.id)}" style="${m.enabled!==false?'':'opacity:.5'}">${escapeHtml(m.name||('Mod '+m.id))}${m.url?` <a href="#" onclick="window.nexus.openExternal('${String(m.url).replace(/'/g,'%27')}');return false" title="View on CurseForge" style="color:var(--text-dim);text-decoration:none">↗</a>`:''}</div>
        <div class="mod-installed-meta" style="font-family:'Share Tech Mono',monospace">#${m.id}</div>
        <button class="mod-remove-btn" title="Move up" ${idx===0?'disabled style=opacity:.3':''} onclick="asaMoveMod('${jid}','up')">▲</button>
        <button class="mod-remove-btn" title="Move down" ${idx===mods.length-1?'disabled style=opacity:.3':''} onclick="asaMoveMod('${jid}','down')">▼</button>
        <button class="mod-remove-btn" title="Remove" onclick="asaRemoveMod('${jid}')">🗑</button>
      </div>`;
    }).join('');
  } catch(e){ list.innerHTML='<div class="empty-msg-sm">Could not load mods.</div>'; }
}
async function asaAddMod(){
  const s=getActive(); if(!s) return;
  const inp=document.getElementById('asaAddInput'), btn=document.getElementById('asaAddBtn');
  const val=(inp?.value||'').trim(); if(!val){ showToast('ℹ️','Paste a CurseForge Project ID or mod link.'); return; }
  if(btn){ btn.disabled=true; btn.textContent='…'; }
  try {
    const r=await window.nexus.arkAddMod(s.id, val);
    if(r&&r.ok){ showToast('✅', `${r.name||'Mod'} added — restart to download`); if(inp) inp.value=''; renderAsaMods(); }
    else showToast('❌', (r&&r.error)||'Add failed');
  } catch(e){ showToast('❌', e.message); }
  if(btn){ btn.disabled=false; btn.textContent='➕ Add'; }
}
async function asaToggleMod(id, enabled){
  const s=getActive(); if(!s) return;
  try { await window.nexus.arkToggleMod(s.id, id, enabled); } catch(e){ showToast('❌', e.message); }
  renderAsaMods();
}
async function asaRemoveMod(id){
  const s=getActive(); if(!s||!confirm('Remove this mod?')) return;
  try { await window.nexus.arkRemoveMod(s.id, id); showToast('🗑️','Mod removed'); } catch(e){ showToast('❌', e.message); }
  renderAsaMods();
}
async function asaMoveMod(id, dir){
  const s=getActive(); if(!s) return;
  try { await window.nexus.arkMoveMod(s.id, id, dir); } catch(e){ showToast('❌', e.message); }
  renderAsaMods();
}
async function saveCfKey(){
  const inp=document.getElementById('asaKeyInput'); const btn=document.getElementById('asaKeySaveBtn'); const note=document.getElementById('asaKeyNote');
  const setNote=(html)=>{ if(note) note.innerHTML=html; };
  const key=(inp?.value||'').trim();
  if(!key){ setNote('<span style="color:var(--red)">Paste your key first.</span>'); return; }
  if(btn){ btn.disabled=true; btn.textContent='Verifying…'; }
  setNote('<span style="color:var(--text-dim)">Checking key…</span>');
  const prev=appSettings.curseforgeApiKey;
  appSettings.curseforgeApiKey = key;
  try { await window.nexus.saveSettings(appSettings); } catch(e){}
  // Verify with a real search — hard-capped so the UI can never hang.
  let r;
  try {
    r = await Promise.race([
      window.nexus.curseforgeSearch({ query:'' }),
      new Promise(res => setTimeout(() => res({ ok:false, error:'timeout' }), 15000)),
    ]);
  } catch(e){ r = { ok:false, error:(e&&e.message)||'failed' }; }
  if(btn){ btn.disabled=false; btn.textContent='Save & verify'; }
  if(r && r.ok){ setNote(''); showToast('✅','CurseForge key verified — browsing mods'); asaBrowse(); return; }
  // Failure — always show a clear reason, and roll back only a genuinely bad key.
  const err=(r&&r.error)||'failed';
  if(err==='bad-key'){
    appSettings.curseforgeApiKey = prev || '';
    try { await window.nexus.saveSettings(appSettings); } catch(e){}
    setNote('<span style="color:var(--red)">That key didn\'t work — double-check it and paste again.</span>');
  } else if(err==='timeout'){
    setNote('<span style="color:var(--red)">Couldn\'t reach CurseForge (timed out). Check your internet/firewall and try again.</span>');
  } else if(err==='no-key'){
    setNote('<span style="color:var(--red)">Key didn\'t save — try again.</span>');
  } else {
    setNote('<span style="color:var(--red)">Verify failed: '+escapeHtml(String(err))+'</span>');
  }
}

// ── Mod detail ("read more") ──────────────────────────────────────────────────
function toggleModBrowse(show){
  ['modToolbar','modCats','modBrowse'].forEach(id=>{ const el=document.getElementById(id); if(el) el.style.display = show?'':'none'; });
}
function closeModDetail(){
  const box=document.getElementById('modDetail'); if(box){ box.style.display='none'; box.innerHTML=''; }
  toggleModBrowse(true);
}
async function openModDetail(projectId){
  const box=document.getElementById('modDetail'); if(!box) return;
  toggleModBrowse(false);
  box.style.display='block';
  box.innerHTML='<button class="mod-back" onclick="closeModDetail()">← Back</button><div class="empty-msg-sm" style="padding:24px">Loading…</div>';
  try {
    const r=await window.nexus.getModrinthProject(projectId);
    if(!r.ok||!r.project){ box.innerHTML='<button class="mod-back" onclick="closeModDetail()">← Back</button><div class="empty-msg-sm" style="padding:24px">Could not load this mod.</div>'; return; }
    box.innerHTML=modDetailHtml(r.project);
    box.scrollTop=0;
  } catch(e){ box.innerHTML='<button class="mod-back" onclick="closeModDetail()">← Back</button><div class="empty-msg-sm" style="padding:24px">Failed to load.</div>'; }
}
function modDetailHtml(p){
  const installed = modInstalledProjects.has(p.id);
  const d=p.downloads||0; const dls=d>=1000?(d/1000).toFixed(d>=100000?0:1)+'k':String(d);
  const cats=(p.categories||[]).map(c=>`<span class="mod-card-cat">${escapeHtml(c)}</span>`).join('');
  const jt=escapeHtml(p.title||'').replace(/'/g,"\\'");
  const slug=escapeHtml(p.slug||p.id);
  const gallery=(p.gallery||[]).slice(0,8).map(g=>`<img class="mod-gal" src="${escapeHtml(g.url)}" alt="" onerror="this.style.display='none'">`).join('');
  const link=(url,label)=>`<button class="mod-link" onclick="window.nexus.openExternal('${String(url).replace(/'/g,'%27')}')">${label}</button>`;
  const links=[ link(`https://modrinth.com/mod/${slug}`,'🔗 Modrinth') ];
  if(p.source_url)  links.push(link(p.source_url,'💻 Source'));
  if(p.wiki_url)    links.push(link(p.wiki_url,'📖 Wiki'));
  if(p.issues_url)  links.push(link(p.issues_url,'🐞 Issues'));
  if(p.discord_url) links.push(link(p.discord_url,'💬 Discord'));
  return `<button class="mod-back" onclick="closeModDetail()">← Back to browse</button>
    <div class="mod-detail-head">
      <div class="mod-detail-icon">${p.icon_url?`<img src="${escapeHtml(p.icon_url)}" onerror="this.parentNode.textContent='📦'">`:'📦'}</div>
      <div style="flex:1; min-width:0">
        <div class="mod-detail-title">${escapeHtml(p.title||'')}</div>
        <div class="mod-detail-sub">${escapeHtml(p.description||'')}</div>
        <div class="mod-card-cats" style="margin-top:7px">${cats}</div>
      </div>
      <button class="mod-install-btn ${installed?'installed':''}" ${installed?'disabled':''} onclick="installSelected('${p.id}','${jt}', this)">${installed?'✓ Installed':'Install'}</button>
    </div>
    <div class="mod-detail-stats">
      <span>⬇ ${dls} downloads</span>${p.followers!=null?`<span>❤ ${p.followers.toLocaleString()} followers</span>`:''}${p.updated?`<span>🕓 Updated ${new Date(p.updated).toLocaleDateString()}</span>`:''}${p.license&&p.license.id?`<span>⚖ ${escapeHtml(p.license.id)}</span>`:''}
    </div>
    <div class="mod-links">${links.join('')}</div>
    ${gallery?`<div class="mod-gallery">${gallery}</div>`:''}
    <div class="mod-body-md">${mdToHtml(p.body||'No description provided.')}</div>`;
}
// Tiny, safe markdown → HTML for the mod description (escapes first; strips images/raw HTML).
function mdToHtml(md){
  let s=String(md||'');
  s=s.replace(/<!--[\s\S]*?-->/g,'');
  s=s.replace(/!\[[^\]]*\]\([^)]*\)/g,'');   // drop images
  s=s.replace(/<[^>]+>/g,'');                 // strip raw HTML
  s=escapeHtml(s);
  s=s.replace(/```([\s\S]*?)```/g,(m,c)=>`<pre class="md-pre">${c.replace(/^\n/,'')}</pre>`);
  s=s.replace(/^######\s?(.*)$/gm,'<h4>$1</h4>').replace(/^#####\s?(.*)$/gm,'<h4>$1</h4>')
     .replace(/^####\s?(.*)$/gm,'<h4>$1</h4>').replace(/^###\s?(.*)$/gm,'<h4>$1</h4>')
     .replace(/^##\s?(.*)$/gm,'<h3>$1</h3>').replace(/^#\s?(.*)$/gm,'<h3>$1</h3>');
  s=s.replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g,(m,t,u)=>`<button class="md-link" onclick="window.nexus.openExternal('${u.replace(/'/g,'%27')}')">${t}</button>`);
  s=s.replace(/\*\*([^*]+)\*\*/g,'<strong>$1</strong>').replace(/(^|[^*])\*([^*\n]+)\*/g,'$1<em>$2</em>');
  s=s.replace(/`([^`]+)`/g,'<code>$1</code>');
  s=s.replace(/^[\s]*[-*]\s+(.*)$/gm,'<li>$1</li>');
  s=s.replace(/((?:<li>[\s\S]*?<\/li>\s*)+)/g, m=>`<ul>${m.trim()}</ul>`);
  s=s.split(/\n{2,}/).map(b=>{ const t=b.trim(); if(!t) return ''; return /^<(h\d|ul|pre|li)/.test(t)?t:`<p>${t.replace(/\n/g,'<br>')}</p>`; }).join('');
  return s;
}

// ── Player history / regulars ─────────────────────────────────────────────────
function fmtPlaytime(ms){
  const m=Math.floor((ms||0)/60000); if(m<60) return m+'m';
  const h=Math.floor(m/60); if(h<24) return `${h}h ${m%60}m`;
  const d=Math.floor(h/24); return `${d}d ${h%24}h`;
}
function fmtAgo(ts){
  if(!ts) return '—'; const s=Math.floor((Date.now()-ts)/1000);
  if(s<60) return 'just now'; const m=Math.floor(s/60); if(m<60) return m+'m ago';
  const h=Math.floor(m/60); if(h<24) return h+'h ago'; const d=Math.floor(h/24);
  if(d<30) return d+'d ago'; return new Date(ts).toLocaleDateString();
}
async function openPlayerHistory(){
  const s=getActive(); if(!s){ showToast('⚠️','Select a server first'); return; }
  const nm=document.getElementById('phServerName'); if(nm) nm.textContent=s.name;
  showModal('playerHistoryModal');
  renderPlayerHistory();
}
function closePlayerHistory(){ hideModal('playerHistoryModal'); }
async function clearPlayerHistory(){
  const s=getActive(); if(!s||!confirm('Clear all player history for this server? This can\'t be undone.')) return;
  try{ await window.nexus.clearPlayerStats(s.id); }catch(e){}
  renderPlayerHistory();
}
async function renderPlayerHistory(){
  const s=getActive(); if(!s) return;
  const list=document.getElementById('phList'); if(!list) return;
  let rows=[]; try{ rows=await window.nexus.getPlayerStats(s.id); }catch(e){}
  if(!rows||!rows.length){ list.innerHTML='<div class="empty-msg-sm" style="padding:20px">No player history yet — it builds up as people join and play.</div>'; return; }
  const isMc=s.game==='Minecraft';
  list.innerHTML=rows.map((p,i)=>`<div class="ph-row">
    <span class="ph-col-rank">${i+1}</span>
    <span class="ph-col-name">
      ${isMc?`<img class="ph-avatar" src="https://mc-heads.net/avatar/${encodeURIComponent(p.name)}/22" onerror="this.style.display='none'">`:''}
      <span class="ph-name">${escapeHtml(p.name)}</span>
      ${p.online?'<span class="ph-online">● online</span>':''}
    </span>
    <span class="ph-col-time">${fmtPlaytime(p.totalMs)}</span>
    <span class="ph-col-sess">${p.sessions}</span>
    <span class="ph-col-seen">${p.online?'now':fmtAgo(p.last)}</span>
  </div>`).join('');
}

// ── Workshop Modal (Arma 3) ───────────────────────────────────────────────────
async function openWorkshopModal(){
  const s=getActive();
  const armaServer=s?.game==='Arma 3'?s:servers.find(sv=>sv.game==='Arma 3');
  if(!armaServer){showToast('⚠️','Select an Arma 3 server first');return;}
  workshopServerId=armaServer.id;
  if(activeId!==armaServer.id) selectServer(armaServer.id);
  try {
    const creds=await window.nexus.getSteamCreds();
    const u=document.getElementById('steamUsername'); if(u&&creds.username) u.value=creds.username;
  } catch(e){}
  try {
    const mods=await window.nexus.getAntistasiMods();
    workshopSelectedMods=mods.filter(m=>m.required).map(m=>({...m}));
    _workshopPack = mods;
    renderAntistasiModList(mods);
  } catch(e){}
  renderInstalledWorkshopMods(armaServer);
  showModal('workshopModal');
}
function closeWorkshopModal(){hideModal('workshopModal');}
function renderAntistasiModList(mods){
  const list=document.getElementById('antistasiModList'); if(!list) return;
  list.innerHTML=mods.map(mod=>{
    const isSel=workshopSelectedMods.some(m=>m.id===mod.id);
    return `<div class="workshop-mod-item">
      <button class="workshop-mod-check ${isSel?'on':''}" onclick="toggleWorkshopMod('${mod.id}','${mod.name}',${mod.required},this)">${isSel?'✓':''}</button>
      <div class="workshop-mod-info">
        <div class="workshop-mod-name">${mod.name} ${mod.required?'<span class="workshop-mod-tag">Required</span>':''}</div>
        <div class="workshop-mod-id">ID: ${mod.id}</div>
      </div>
    </div>`;
  }).join('');
}
function toggleWorkshopMod(id,name,required,btn){
  const idx=workshopSelectedMods.findIndex(m=>m.id===id);
  if(idx>=0){if(required){showToast('⚠️',`${name} is required`);return;}workshopSelectedMods.splice(idx,1);btn.classList.remove('on');btn.textContent='';}
  else{workshopSelectedMods.push({id,name,required,side:workshopSideOf(id)});btn.classList.add('on');btn.textContent='✓';}
  updateLaunchLine();
}
function selectAllRequiredMods(){
  const list=document.getElementById('antistasiModList'); if(!list) return;
  list.querySelectorAll('.workshop-mod-item').forEach(item=>{
    const btn=item.querySelector('.workshop-mod-check');
    const id=item.querySelector('.workshop-mod-id')?.textContent.replace('ID: ','').trim();
    const name=item.querySelector('.workshop-mod-name')?.textContent.replace('Required','').trim();
    if(id&&!workshopSelectedMods.some(m=>m.id===id)){workshopSelectedMods.push({id,name,required:false});if(btn){btn.classList.add('on');btn.textContent='✓';}}
  });
  updateLaunchLine();
}
// Keys-only mods are installed purely so the server trusts their signature;
// they are never passed to -mod=. That is how a player runs extra visual mods
// without the server loading them, and without lowering verifySignatures.
let _customModKeysOnly = false;
function toggleCustomModKeysOnly(btn) {
  _customModKeysOnly = !_customModKeysOnly;
  btn.classList.toggle('on', _customModKeysOnly);
  const val = btn.querySelector('.cfg-bool-val');
  if (val) val.textContent = _customModKeysOnly ? 'ON' : 'OFF';
}

function addCustomMod(){
  const id=document.getElementById('customModId')?.value.trim();
  const name=document.getElementById('customModName')?.value.trim()||`Mod_${id}`;
  if(!id){showToast('⚠️','Enter a Workshop mod ID');return;}
  if(workshopSelectedMods.some(m=>m.id===id)){showToast('⚠️','Mod already in list');return;}
  const side = _customModKeysOnly ? 'client' : 'server';
  workshopSelectedMods.push({id,name,required:false,side});
  const list=document.getElementById('antistasiModList');
  if(list) list.innerHTML+=`<div class="workshop-mod-item"><button class="workshop-mod-check on" onclick="toggleWorkshopMod('${id}','${name}',false,this)">✓</button>
    <div class="workshop-mod-info"><div class="workshop-mod-name">${escapeHtml(name)} <span class="workshop-mod-tag" style="background:rgba(0,229,255,0.1);color:var(--accent)">Custom</span>${side === 'client' ? ' <span class="workshop-mod-tag">keys only</span>' : ''}</div>
    <div class="workshop-mod-id">ID: ${id}</div></div></div>`;
  document.getElementById('customModId').value=''; document.getElementById('customModName').value='';
  updateLaunchLine();
  showToast('✅', side === 'client' ? `Added: ${name} (keys only)` : `Added: ${name}`);
}
// Side lookup for the pack currently shown, so the preview can tell which
// mods the server will actually load.
let _workshopPack = [];
function workshopSideOf(id){
  // A mod selected with an explicit side (custom or imported) wins over the
  // pack table; anything unknown loads server-side, matching main.js.
  const sel=workshopSelectedMods.find(m=>String(m.id)===String(id));
  if(sel&&sel.side) return sel.side;
  const hit=_workshopPack.find(m=>String(m.id)===String(id));
  return (hit&&hit.side)||'server';
}
function updateLaunchLine(){
  const line=document.getElementById('workshopLaunchLine'); if(!line) return;
  if(!workshopSelectedMods.length){line.textContent='No mods selected';return;}
  // Only server-side mods go in -mod=; client-side ones are installed purely
  // so the server holds their signature keys. Mirrors GAME_DEFS startArgs.
  const srv=workshopSelectedMods.filter(m=>workshopSideOf(m.id)==='server');
  const clientCount=workshopSelectedMods.length-srv.length;
  const note=clientCount?`\n\n+ ${clientCount} client-side mod${clientCount!==1?'s':''} (keys only, not loaded by the server)`:'';
  line.textContent=(srv.length?`-mod=${srv.map(m=>`mods\\@${m.name.replace(/[^a-zA-Z0-9_]/g,'_')}`).join(';')}`:'No server-side mods selected')+note;
}
async function renderInstalledWorkshopMods(s){
  const list=document.getElementById('installedWorkshopMods'); if(!list) return;
  try {
    // get-arma3-mods answers {ok, mods} — reading .length off the envelope
    // always gave undefined, so this panel claimed nothing was installed.
    const r=await window.nexus.getArma3Mods(s.id);
    const mods=(r&&r.mods)||[];
    const cnt=document.getElementById('installedModCount'); if(cnt) cnt.textContent=mods.length?`${mods.length} installed`:'';
    if(!mods.length){list.innerHTML='<div class="empty-msg-sm">No Workshop mods installed yet.</div>';return;}
    list.innerHTML=mods.map(m=>`<div class="workshop-mod-item"><span style="color:var(--green);font-size:14px">✓</span>
      <div class="workshop-mod-info"><div class="workshop-mod-name">${escapeHtml(m.name)}${m.side==='client'?' <span class="workshop-mod-tag">client-side</span>':''}</div><div class="workshop-mod-id">ID: ${m.id}${m.keys===0?' · no signature key':''}</div></div>
    </div>`).join('');
  } catch(e){list.innerHTML='<div class="empty-msg-sm">Could not load mods.</div>';}
}

// ── Import Arma 3 Launcher HTML preset (FASTER-style feature) ────────────────
function importArma3Preset() {
  const input = document.getElementById('presetFileInput');
  if (!input) return;
  input.onchange = async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = async (ev) => {
      const html = ev.target.result;
      try {
        const result = await window.nexus.parseArma3Preset(html);
        if (result.ok && result.mods.length > 0) {
          // Add all mods to the custom mod list
          for (const mod of result.mods) {
            if (!workshopCustomMods.find(m => m.id === mod.id)) {
              const entry = { ...mod, side: _customModKeysOnly ? 'client' : 'server' };
              workshopCustomMods.push(entry);
              workshopSelectedMods.push(entry);
            }
          }
          renderWorkshopMods();
          showToast('✅', `Imported ${result.mods.length} mods from preset!`);
        } else {
          showToast('❌', 'No mods found in preset file');
        }
      } catch(err) {
        showToast('❌', 'Failed to parse preset: ' + err.message);
      }
    };
    reader.readAsText(file);
  };
  input.click();
}

async function downloadSelectedMods(){
  if(!workshopSelectedMods.length){showToast('⚠️','No mods selected');return;}
  const username=document.getElementById('steamUsername')?.value.trim();
  const password=document.getElementById('steamPassword')?.value.trim();
  if(!username){showToast('⚠️','Enter your Steam username');return;}
  // A blank password is fine: main.js falls back to the account saved under
  // Settings → Connections rather than making the user type it twice.
  await window.nexus.saveSteamUsername(username);
  const btn=document.getElementById('btnDownloadMods'); if(btn){btn.disabled=true;btn.textContent='⏳ Downloading...';}
  closeWorkshopModal();
  showToast('⬇️',`Downloading ${workshopSelectedMods.length} mods...`);
  try {
    const result=await window.nexus.installArma3Mods({serverId:workshopServerId,mods:workshopSelectedMods,username,password});
    if(result.ok) showToast('✅',`${result.results.filter(r=>r.ok).length} mods installed`);
    else showToast('❌',result.error||'Download failed');
  } catch(e){showToast('❌',e.message);}
  if(btn){btn.disabled=false;btn.textContent='⬇ Download Selected Mods';}
}

// ── Settings Modal ────────────────────────────────────────────────────────────
// Map a settings section (by its header text) to a tab category.
function settingsCatFor(label){
  const l=(label||'').toLowerCase();
  if(l.includes('notification')) return 'notifications';
  if(l.includes('discord'))      return 'discord';
  if(l.includes('backup'))       return 'backups';
  if(l.includes('remote')||l.includes('connection')) return 'connections';
  if(l.includes('about'))        return 'about';
  return 'general'; // Appearance, Console, Startup
}
function tagSettingsSections(){
  document.querySelectorAll('#settingsModal .settings-section').forEach(s=>{
    const label=(s.querySelector('.config-group-label')?.textContent||'').trim();
    s.dataset.cat = settingsCatFor(label);
  });
}
let _settingsTab = 'general';
function switchSettingsTab(cat){
  _settingsTab = cat;
  document.querySelectorAll('#settingsModal .settings-tab-btn').forEach(b=>b.classList.toggle('active', b.dataset.cat===cat));
  document.querySelectorAll('#settingsModal .settings-section').forEach(s=>{ s.style.display = (s.dataset.cat===cat) ? '' : 'none'; });
  const body=document.querySelector('#settingsModal .settings-sections'); if(body) body.scrollTop=0;
}
function openSettingsModal() {
  showModal('settingsModal');
  try { applySettingsToUI(); } catch(e) {}
  try { tagSettingsSections(); switchSettingsTab(_settingsTab || 'general'); } catch(e) {}
  setTimeout(async () => {
    try {
      const v = await window.nexus.getAppVersion();
      const el = document.getElementById('settingsVersion');
      if (el) el.textContent = 'Omnex v' + v;
      const av = document.getElementById('aboutVersion');
      if (av) av.textContent = 'v' + v;
    } catch(e){}
    try { loadSteamConnectionStatus(); } catch(e){}
  }, 50);
}
function closeSettingsModal() {
  document.getElementById('settingsModal').style.display = 'none';
  document.getElementById('settingsModal').classList.remove('open');
}
function applySettingsToUI() {
  if (!appSettings) return;
  ['notifications','notifyOnCrash','notifyOnStart','notifyOnStop','notifyOnBackup','notifyOnPlayerJoin','discordEnabled','discordChat','discordDeaths','discordBotEnabled','startMinimized','minimizeToTray','remoteHttps'].forEach(key => {
    const el=document.getElementById(`set${key[0].toUpperCase()+key.slice(1)}`); if(!el) return;
    const val=appSettings[key]||false; el.classList.toggle('on',val);
    const v=el.querySelector('.cfg-bool-val'); if(v) v.textContent=val?'ON':'OFF';
  });
  const webhookEl=document.getElementById('setDiscordWebhookUrl');
  if(webhookEl) webhookEl.value=appSettings.discordWebhookUrl||'';
  const botTok=document.getElementById('setDiscordBotToken'); if(botTok) botTok.value=appSettings.discordBotToken||'';
  const botCreate=document.getElementById('setDiscordCreatePassword'); if(botCreate) botCreate.value=appSettings.discordCreatePassword||'';
  try { renderAllowChips('botAdminChips', getAdminIds(), removeAdminUser); } catch(e) {}
  try { window.nexus.getDiscordBotStatus().then(renderBotStatus).catch(()=>{}); } catch(e) {}
  const sels={setMaxConsoleLines:'maxConsoleLines',setConsoleFontSize:'consoleFontSize',setDefaultBackupKeep:'defaultBackupKeep',setAppTextScale:'appTextScale'};
  Object.entries(sels).forEach(([id,key])=>{const el=document.getElementById(id);if(el&&appSettings[key]!==undefined)el.value=String(appSettings[key]);});
  // Apply the app text scale on load
  if (appSettings.appTextScale !== undefined) applyTextScale(appSettings.appTextScale);
  // Accent color: apply + reflect in the picker
  if (appSettings.accentColor) applyAccent(appSettings.accentColor);
  renderAccentSwatches();
}
function applyTextScale(scale) {
  const v = (scale && !isNaN(scale)) ? scale : 1;
  document.documentElement.style.setProperty('--app-text-scale', String(v));
}
// ── Accent color theming ──────────────────────────────────────────────────────
const ACCENT_PRESETS = ['#00e5ff','#4c8dff','#a855f7','#ec4899','#39ff6e','#ffb02e','#ff3b5c','#ffd700'];
function hexToRgbStr(hex){
  const m=/^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(String(hex||'').trim());
  return m ? `${parseInt(m[1],16)}, ${parseInt(m[2],16)}, ${parseInt(m[3],16)}` : null;
}
function applyAccent(hex){
  const rgb=hexToRgbStr(hex); if(!rgb) return;
  document.documentElement.style.setProperty('--accent', hex);
  document.documentElement.style.setProperty('--accent-rgb', rgb);
  try { drawChart(); } catch(e) {} // recolor the live CPU/RAM chart
}
function renderAccentSwatches(){
  const box=document.getElementById('accentSwatches'); if(!box) return;
  const cur=(appSettings.accentColor||'#00e5ff').toLowerCase();
  box.innerHTML = ACCENT_PRESETS.map(c=>
    `<button class="accent-swatch ${c.toLowerCase()===cur?'active':''}" style="background:${c}" data-color="${c}" title="${c}" onclick="pickAccent('${c}')"></button>`
  ).join('') + `<input type="color" id="accentCustom" class="accent-custom" value="${/^#[0-9a-f]{6}$/i.test(cur)?cur:'#00e5ff'}" title="Custom color" oninput="pickAccent(this.value)">`;
}
async function pickAccent(hex){
  appSettings.accentColor=hex;
  applyAccent(hex);
  renderAccentSwatches();
  try { await window.nexus.saveSettings(appSettings); } catch(e){}
}
async function toggleSetting(key, btn) {
  appSettings[key]=!appSettings[key]; btn.classList.toggle('on',appSettings[key]);
  const v=btn.querySelector('.cfg-bool-val'); if(v) v.textContent=appSettings[key]?'ON':'OFF';
  try { await window.nexus.saveSettings(appSettings); } catch(e){}
}
async function saveSetting(key, value) {
  appSettings[key]=value; try{await window.nexus.saveSettings(appSettings);}catch(e){}
  if(key==='consoleFontSize'){const o=document.getElementById('consoleOutput');if(o)o.style.fontSize=value+'px';}
  if(key==='maxConsoleLines') MAX_CONSOLE_LINES=value;
  showToast('⚙️','Settings saved');
}
async function saveWebhookUrl(value) {
  appSettings.discordWebhookUrl=(value||'').trim();
  try{await window.nexus.saveSettings(appSettings);}catch(e){}
  showToast('💬','Webhook saved');
}
async function testDiscordWebhook(btn) {
  const url=(document.getElementById('setDiscordWebhookUrl')?.value||'').trim();
  const result=document.getElementById('discordTestResult');
  if(!url){ if(result){result.style.display='block';result.style.color='var(--danger, #ED4245)';result.textContent='Enter a webhook URL first.';} return; }
  // Persist before testing so the URL is saved even if the user forgot to blur the field
  await saveWebhookUrl(url);
  const oldText=btn?btn.textContent:''; if(btn){btn.disabled=true;btn.textContent='Sending…';}
  try {
    const r=await window.nexus.testDiscordWebhook(url);
    if(result){
      result.style.display='block';
      result.style.color=r.ok?'var(--success, #57F287)':'var(--danger, #ED4245)';
      result.textContent=r.ok?'✅ Test message sent — check your Discord channel.':`❌ ${r.error||'Failed to send.'}`;
    }
  } catch(e) {
    if(result){result.style.display='block';result.style.color='var(--danger, #ED4245)';result.textContent='❌ '+e.message;}
  } finally { if(btn){btn.disabled=false;btn.textContent=oldText;} }
}

// ── Discord bot (two-way control) ─────────────────────────────────────────────
async function saveDiscordBot() {
  const cfg = {
    enabled: !!appSettings.discordBotEnabled,
    token:   (document.getElementById('setDiscordBotToken')?.value || '').trim(),
    allowed: appSettings.discordBotAllowedUsers || '', // managed by the admin chips
    createPassword: (document.getElementById('setDiscordCreatePassword')?.value || ''),
  };
  appSettings.discordBotToken = cfg.token;
  appSettings.discordCreatePassword = cfg.createPassword;
  try { await window.nexus.saveDiscordBot(cfg); showToast('🤖', cfg.enabled ? 'Bot settings saved — connecting…' : 'Bot settings saved'); }
  catch(e) { showToast('❌', e.message || 'Failed to save'); }
}
async function toggleBotEnabled(btn) {
  appSettings.discordBotEnabled = !appSettings.discordBotEnabled;
  btn.classList.toggle('on', appSettings.discordBotEnabled);
  const v = btn.querySelector('.cfg-bool-val'); if (v) v.textContent = appSettings.discordBotEnabled ? 'ON' : 'OFF';
  await saveDiscordBot();
}
async function copyBotInvite() {
  await saveDiscordBot(); // ensure the token is current before deriving the app id
  const box = document.getElementById('botInviteResult');
  try {
    const r = await window.nexus.getDiscordBotInvite();
    if (box) box.style.display = 'block';
    if (r.ok) { if (box) { box.style.color = 'var(--text-dim)'; box.innerHTML = `<a href="${r.url}" target="_blank" style="color:var(--accent); word-break:break-all">${r.url}</a><br>Open this link, pick your server, and authorize. (Copied to clipboard.)`; } copyToClipboard(r.url); }
    else if (box) { box.style.color = 'var(--red, #e05a5a)'; box.textContent = r.error || 'Could not build an invite link.'; }
  } catch(e) { if (box) { box.style.display='block'; box.textContent = '❌ ' + e.message; } }
}
function renderBotStatus(d) {
  const el = document.getElementById('botStatusText'); if (!el) return;
  const map = {
    offline:      ['#5a6a80', 'Offline'],
    connecting:   ['#e8b84b', 'Connecting…'],
    reconnecting: ['#e8b84b', 'Reconnecting…'],
    online:       ['#3ecf5b', 'Online' + (d && d.info && d.info.user ? ` as ${d.info.user}` : '')],
    error:        ['#e05a5a', 'Error — check the token'],
  };
  const [color, label] = map[d && d.status] || map.offline;
  el.innerHTML = `<span style="color:${color}">● ${label}</span>`;
}

// ── Remote Access ─────────────────────────────────────────────────────────────
let remoteAccessActive = false;
async function toggleRemoteAccess(btn) {
  if (remoteAccessActive) {
    try{await window.nexus.stopRemoteAccess();}catch(e){}
    remoteAccessActive=false; btn.classList.remove('on'); btn.querySelector('.cfg-bool-val').textContent='OFF';
    const info=document.getElementById('remoteAccessInfo'); if(info) info.style.display='none';
    showToast('🌐','Remote access stopped');
  } else {
    try {
      const r=await window.nexus.startRemoteAccess(54321);
      if(r.ok){
        remoteAccessActive=true; btn.classList.add('on'); btn.querySelector('.cfg-bool-val').textContent='ON';
        const info=document.getElementById('remoteAccessInfo'); const url=document.getElementById('remoteAccessUrl');
        if(info) info.style.display='block'; if(url) url.textContent=r.url;
        showToast('🌐',`Remote access on ${r.url}`);
      } else showToast('❌',r.error);
    } catch(e){showToast('❌',e.message);}
  }
}

async function toggleRemoteHttps(btn) {
  const next = !appSettings.remoteHttps;
  appSettings.remoteHttps = next;
  try { await window.nexus.saveSettings(appSettings); } catch(e) {}
  btn.classList.toggle('on', next);
  const v = btn.querySelector('.cfg-bool-val'); if (v) v.textContent = next ? 'ON' : 'OFF';
  // Apply immediately if the panel is already running (scheme changes).
  if (remoteAccessActive) {
    try {
      await window.nexus.stopRemoteAccess();
      const r = await window.nexus.startRemoteAccess(54321);
      if (r && r.ok) { const url=document.getElementById('remoteAccessUrl'); if(url) url.textContent=r.url; }
    } catch(e) {}
  }
  showToast(next ? '🔒' : '🌐', next ? 'HTTPS enabled — restart devices may need to re-accept the cert' : 'HTTPS disabled');
}

async function resetRemoteLockouts() {
  try {
    const r = await window.nexus.clearRemoteLockouts(false);
    showToast('🔓', (r && r.cleared) ? `Cleared ${r.cleared} lockout${r.cleared===1?'':'s'}` : 'No active lockouts');
  } catch(e) { showToast('❌', e.message); }
}



// ── Steam Guard alert banner ─────────────────────────────────────────────────
let steamGuardAlertTimer = null;
function showSteamGuardAlert() {
  const el = document.getElementById('steamGuardAlert');
  if (!el) return;
  el.style.display = 'block';
  // Auto-hide after 45 seconds
  clearTimeout(steamGuardAlertTimer);
  steamGuardAlertTimer = setTimeout(() => hideSteamGuardAlert(), 45000);
}
function hideSteamGuardAlert() {
  const el = document.getElementById('steamGuardAlert');
  if (el) el.style.display = 'none';
  clearTimeout(steamGuardAlertTimer);
}

// ── Steam QR Code ─────────────────────────────────────────────────────────────
function showSteamQrCode(url) {
  const container = document.getElementById('steamQrContainer');
  if (!container) return;

  // Use a public QR code image API - no library needed
  const encodedUrl = encodeURIComponent(url);
  const qrImageUrl = `https://api.qrserver.com/v1/create-qr-code/?size=240x240&data=${encodedUrl}&margin=8`;

  container.innerHTML = `<img src="${qrImageUrl}" alt="Steam QR Code" style="width:240px; height:240px; display:block" onerror="this.parentElement.innerHTML='<div style=\'padding:16px; background:#fff; color:#000; font-family:monospace; font-size:10px; word-break:break-all\'>${url}</div>'">`;

  showModal('steamQrModal');
  showToast('📱', 'Scan the QR code with Steam Mobile app!');
}

// ── Steam Connection ──────────────────────────────────────────────────────────
async function loadSteamConnectionStatus(){
  try {
    const creds=await window.nexus.getSteamCreds();
    const status=document.getElementById('steamConnectionStatus');
    const actions=document.getElementById('steamConnectionActions');
    const card=document.getElementById('steamConnectionCard');
    if(!status) return;
    if(creds.saved&&creds.username&&creds.password){
      status.textContent=`Connected as ${creds.username}`; status.style.color='var(--green)';
      if(card) card.style.borderColor='rgba(57,255,110,0.25)';
      if(actions) actions.innerHTML=`<span style="font-size:10px;color:var(--green);font-family:'Share Tech Mono',monospace">✔ CONNECTED</span>
        <button class="btn-connection-disconnect" onclick="disconnectSteam()">Disconnect</button>`;
    } else {
      status.textContent='Not connected'; status.style.color='var(--text-dim)';
      if(card) card.style.borderColor='';
      if(actions) actions.innerHTML=`<button class="btn-connection-connect" onclick="openSteamConnect()">Connect</button>`;
    }
  } catch(e){}
}
function openSteamConnect(){
  const f=document.getElementById('steamConnectForm'); if(f) f.style.display='block';
  window.nexus.getSteamCreds().then(c=>{const u=document.getElementById('settingsSteamUser');if(u&&c.username)u.value=c.username;}).catch(()=>{});
  setTimeout(()=>{document.getElementById('settingsSteamUser')?.focus();},100);
}
let pendingSteamLogin = null; // username with active login session waiting for code

function closeSteamConnect(){
  // Cancel any pending login session
  if (pendingSteamLogin) {
    try { window.nexus.steamCancelLogin(pendingSteamLogin); } catch(e){}
    pendingSteamLogin = null;
  }
  const f=document.getElementById('steamConnectForm'); if(f) f.style.display='none';
  const p=document.getElementById('settingsSteamPass'); if(p) p.value='';
}

async function saveSteamConnection(){
  const u = document.getElementById('settingsSteamUser')?.value.trim();
  const p = document.getElementById('settingsSteamPass')?.value.trim();
  const g = (document.getElementById('settingsSteamGuard')?.value.trim()||'').toUpperCase();
  if(!u||!p){showToast('⚠️','Enter both username and password');return;}

  const buttons = document.querySelectorAll('#steamConnectForm button');
  buttons.forEach(b => b.disabled = true);
  const status = document.getElementById('steamConnectionStatus');
  if (status) { status.textContent = 'Authenticating SteamCMD...'; status.style.color = 'var(--accent)'; }

  // Use SteamCMD directly - one auth, one cache, no double-prompting
  showToast('🔐', g ? 'Authenticating SteamCMD...' : 'Connecting to SteamCMD (email code will be sent if needed)');

  try {
    const result = await window.nexus.steamcmdAuth(u, p, g);

    if (result.ok) {
      await window.nexus.saveSteamCredsAll(u, p, '');
      closeSteamConnect();
      loadSteamConnectionStatus();
      showToast('✅', `Steam connected! Future installs won\'t need codes.`);
    } else if (result.needsCode) {
      // Keep the form open for the code. Where that code comes from depends on
      // the account: the authenticator app for mobile Steam Guard, an emailed
      // message otherwise — main.js works out which and says so.
      buttons.forEach(b => b.disabled = false);
      const where = result.mobile ? 'Steam Guard app' : 'email';
      const msg = result.expired
        ? 'Code rejected — enter a fresh one'
        : 'Enter the code from your ' + where;
      if (status) { status.textContent = msg; status.style.color = 'var(--yellow)'; }
      showToast(result.mobile ? '📱' : '📧', result.error || msg);
      const guardField = document.getElementById('settingsSteamGuard');
      if (guardField) { guardField.focus(); }
    } else {
      buttons.forEach(b => b.disabled = false);
      loadSteamConnectionStatus();
      showToast('❌', result.error || 'Login failed');
    }
  } catch(e) {
    buttons.forEach(b => b.disabled = false);
    showToast('❌', 'Connection failed: ' + e.message);
  }
}

async function steamPreAuth() {
  const u = document.getElementById('settingsSteamUser')?.value.trim();
  const p = document.getElementById('settingsSteamPass')?.value.trim();
  if (!u) { showToast('⚠️', 'Enter your Steam username first'); return; }
  showToast('🔑', 'Opening SteamCMD — approve Steam Guard in your mobile app!');
  try {
    await window.nexus.steamPreauth(u, p || '');
  } catch(e) { showToast('❌', e.message); }
}

async function disconnectSteam(){
  if(!confirm('Disconnect Steam account?')) return;
  try{await window.nexus.saveSteamPassword('');await window.nexus.saveSteamUsername('');}catch(e){}
  loadSteamConnectionStatus(); showToast('🔌','Steam disconnected');
}

// ── Storage Manager ───────────────────────────────────────────────────────────
async function openStorageModal(){
  showModal('storageModal'); await refreshStorage();
}
function closeStorageModal(){hideModal('storageModal');}
async function refreshStorage(){
  try {
    const info=await window.nexus.getStorageInfo();
    const el=document.getElementById('storageInfo'); if(!el) return;
    el.innerHTML=`<div class="storage-row"><span>SteamCMD</span><span>${formatBytes(info.steamCmd||0)}</span></div>
      <div class="storage-row"><span>Java downloads</span><span>${formatBytes(info.java||0)}</span></div>
      <div class="storage-row"><span>Servers</span><span>${formatBytes(info.servers||0)}</span></div>
      <div class="storage-row"><span>Backups</span><span>${formatBytes(info.backups||0)}</span></div>`;
  } catch(e){}
}

// ── Update banner ─────────────────────────────────────────────────────────────
// mode: 'manual' → button opens the GitHub releases page.
// mode: 'auto'   → electron-updater downloads + installs in-app.
// state: 'available' | 'downloading' | 'downloaded'
let updateFlow = { mode:'manual', state:'available', url:null, version:'', percent:0 };

// Called by the main process's GitHub-API fallback (manual download path).
function showUpdateBanner(version, url){
  updateFlow = { mode:'manual', state:'available', url:url||null, version:version||'', percent:0 };
  renderUpdateBanner();
}
function renderUpdateBanner(){
  const b   = document.getElementById('updateBanner');
  const txt = document.getElementById('updateBannerText');
  const btn = document.getElementById('updateActionBtn');
  if (!b) return;
  const vLabel = updateFlow.version ? `v${updateFlow.version}` : 'A new version';
  if (updateFlow.state === 'downloading'){
    if (txt) txt.innerHTML = `⬇️ Downloading ${escapeHtml(vLabel)}… <b>${updateFlow.percent||0}%</b>`;
    if (btn) btn.style.display = 'none';
  } else if (updateFlow.state === 'downloaded'){
    if (txt) txt.innerHTML = `✅ ${escapeHtml(vLabel)} downloaded — restart to finish installing.`;
    if (btn){ btn.style.display=''; btn.disabled=false; btn.textContent='Restart & Install'; }
  } else { // available
    if (txt) txt.innerHTML = `🎉 Omnex <b>${escapeHtml(updateFlow.version||'')}</b> is available!`;
    if (btn){ btn.style.display=''; btn.disabled=false; btn.textContent = updateFlow.mode==='auto' ? 'Download & Install' : 'Download Update'; }
  }
  b.style.display = 'flex';
}
function dismissUpdateBanner(){
  const b = document.getElementById('updateBanner'); if (b) b.style.display='none';
}
function runningServerCount(){
  try { return servers.filter(s => s.status === 'online').length; } catch(e){ return 0; }
}
async function onUpdateAction(){
  // Manual mode: hand off to the browser.
  if (updateFlow.mode === 'manual'){
    window.nexus.openExternal(updateFlow.url || 'https://github.com/KOBRA1325/Omnex/releases/latest');
    dismissUpdateBanner();
    return;
  }
  // Auto mode, ready to install.
  if (updateFlow.state === 'downloaded'){
    const n = runningServerCount();
    if (n > 0 && !confirm(`Installing will stop ${n} running server${n>1?'s':''} and restart Omnex. Continue?`)) return;
    await window.nexus.updaterInstall();
    return;
  }
  // Auto mode, start the download.
  const btn = document.getElementById('updateActionBtn');
  if (btn){ btn.disabled = true; btn.textContent = 'Starting…'; }
  const r = await window.nexus.updaterDownload();
  if (!r || r.ok === false){
    showToast('❌', (r && r.error) || 'Download failed — opening GitHub instead.');
    updateFlow.mode = 'manual';
    renderUpdateBanner();
  }
}
// Event-driven updates from electron-updater in the main process.
function handleUpdateStatus(d){
  if (!d) return;
  switch(d.status){
    case 'available':
      updateFlow = { mode:'auto', state:'available', url:null, version:d.version||'', percent:0 };
      renderUpdateBanner();
      break;
    case 'downloading':
      updateFlow.mode = 'auto'; updateFlow.state = 'downloading'; updateFlow.percent = d.percent||0;
      renderUpdateBanner();
      break;
    case 'downloaded':
      updateFlow.mode = 'auto'; updateFlow.state = 'downloaded'; if (d.version) updateFlow.version = d.version;
      renderUpdateBanner();
      showToast('✅', `Update ${updateFlow.version?('v'+updateFlow.version):''} ready to install`);
      break;
    case 'none':
      if (__manualUpdateCheck){ showToast('✅', `You are on the latest version (v${appVersionStr||d.version||''})`); }
      break;
    case 'error':
      // Auto path failed (e.g. no latest.yml / private release) — fall back to GitHub.
      if (__manualUpdateCheck){ showToast('⚠️', 'Auto-update unavailable — checking GitHub…'); }
      window.nexus.checkForUpdates().then(r => {
        if (r?.updateAvailable) showUpdateBanner(r.latest, r.url);
        else if (__manualUpdateCheck && r?.ok) showToast('✅', `You are on the latest version (v${r.current})`);
      }).catch(()=>{});
      break;
  }
  __manualUpdateCheck = false;
}

// ── Init ──────────────────────────────────────────────────────────────────────
function startClock(){
  function tick(){const el=document.getElementById('clock');if(el)el.textContent=new Date().toLocaleTimeString('en-US',{hour12:false});}
  tick(); setInterval(tick,1000);
}
async function init(){
  const saved=localStorage.getItem('omnexTheme')||'dark';
  applyTheme(saved);
  const tb=document.getElementById('themeToggleBtn'); if(tb) tb.textContent=saved==='dark'?'🌙':'☀️';
  document.querySelectorAll('.modal-overlay').forEach(m=>{m.style.display='none';m.classList.remove('open');});
  try{appSettings=await window.nexus.getSettings();}catch(e){appSettings={};}
  applySettingsToUI();
  if(appSettings.consoleFontSize){const o=document.getElementById('consoleOutput');if(o)o.style.fontSize=appSettings.consoleFontSize+'px';}
  if(appSettings.maxConsoleLines) MAX_CONSOLE_LINES=appSettings.maxConsoleLines;
  try{appVersionStr=await window.nexus.getAppVersion();}catch(e){}
  servers=await window.nexus.getServers();
  schedules=await window.nexus.getSchedules();
  try{ serverGroups=await window.nexus.getServerGroups()||[]; }catch(e){ serverGroups=[]; }
  servers=servers.map(s=>({...s,status:['installing','updating','starting'].includes(s.status)?'offline':s.status}));
  wireEvents();
  startClock();
  showView('dashboard');
  if(servers.length>0) selectServer(servers[0].id);
  await checkFirstRun();
  moveModalsToBody();
  wireTitlebarButtons();
  appendLog('dim','Omnex ready. Select or add a server to begin.');
}
function wireEvents(){
  ['console-line','server-stopped','server-added','server-removed','server-status','install-complete','install-error','backup-created','console-progress','server-crashed','crash-diagnosis','players-updated','settings-changed','app-update','update-status'].forEach(ch=>{try{window.nexus.removeAllListeners(ch);}catch(e){}});
  window.nexus.onConsoleLine(({serverId,type,text,ts})=>{if(serverId===activeId) appendLog(type,text,ts);});
  window.nexus.onActivity(({serverId,entry})=>{ if(serverId===activeId) appendActivity(entry); });
  window.nexus.onChatMessage(({serverId,name,msg,ts})=>{ if(serverId===activeId) appendChat(name||'', msg, ts?new Date(ts).toLocaleTimeString('en-US',{hour12:false}):undefined); });
  try { window.nexus.onDiscordBotStatus(renderBotStatus); } catch(e) {}
  try { window.nexus.onDiscordBotLog(({msg, level}) => {
    const el = document.getElementById('botLogLine'); if (!el) return;
    el.style.display = 'block';
    el.style.color = level === 'error' ? 'var(--red, #e05a5a)' : level === 'success' ? 'var(--green, #3ecf5b)' : 'var(--text-dim)';
    el.textContent = '› ' + msg;
  }); } catch(e) {}
  window.nexus.onEventLogged(({serverId})=>{const m=document.getElementById('eventLogModal');if(serverId===activeId && m && m.classList.contains('open')) renderEventLog();});
  window.nexus.onServerStatus(({serverId,status,startedAt})=>{const s=servers.find(sv=>sv.id===serverId);if(s){s.status=status;s.startedAt=(status==='online')?(startedAt||s.startedAt||Date.now()):null;}if(serverId===activeId){renderHeader();if(status==='online'){startStatsPolling();startUptimeCounter();}}renderSidebar();if(currentView==='dashboard')renderDashboard();try{window.nexus.trayRebuild();}catch(e){}});
  window.nexus.onServerStopped(({serverId})=>{const s=servers.find(sv=>sv.id===serverId);if(s){s.status='offline';s.startedAt=null;}if(serverId===activeId){renderHeader();clearInterval(statsInterval);clearInterval(uptimeInterval);uptimeSec=0;renderStats(null);appendLog('warn','Server stopped.');}renderSidebar();if(currentView==='dashboard')renderDashboard();try{window.nexus.trayRebuild();}catch(e){};});
  window.nexus.onServerAdded(server=>{
    servers.push({...server,status:server.status||'installing'});
    renderSidebar();
    selectServer(server.id);
    if(currentView==='dashboard') renderDashboard();
  });
  window.nexus.onServerRemoved(({serverId})=>{
    servers = servers.filter(s=>s.id!==serverId);
    if (activeId===serverId) { activeId = null; const out=document.getElementById('consoleOutput'); if(out) out.innerHTML=''; renderHeader(); }
    renderSidebar();
    if (activeId) selectServer(activeId); else if (servers[0]) selectServer(servers[0].id);
    if(currentView==='dashboard') renderDashboard();
    showToast('🗑️','A server was removed');
  });
  window.nexus.onInstallComplete(async ({serverId})=>{
    // Re-fetch full server data so execPath is updated
    const fresh = await window.nexus.getServers();
    const idx = servers.findIndex(sv=>sv.id===serverId);
    const newSrv = fresh.find(sv=>sv.id===serverId);
    if (newSrv && idx >= 0) servers[idx] = { ...newSrv, status: 'offline' };
    if (serverId===activeId) renderHeader();
    renderSidebar();
    if (currentView==='dashboard') renderDashboard();
    showToast('✅','Install complete! Click Start to launch.');
  });
  window.nexus.onInstallError(({serverId,error})=>{const s=servers.find(sv=>sv.id===serverId);if(s)s.status='error';if(serverId===activeId)renderHeader();showToast('❌',error||'Install failed');});
  window.nexus.onConsoleProgress(({serverId,text})=>{if(serverId!==activeId)return;const out=document.getElementById('consoleOutput');if(!out)return;let p=out.querySelector('.progress-line');if(!p){p=document.createElement('div');p.className='log-line progress-line';out.appendChild(p);}p.innerHTML=`<span class="log-ts">${new Date().toLocaleTimeString('en-US',{hour12:false})}</span><span class="log-info">${escapeHtml(text)}</span>`;out.scrollTop=out.scrollHeight;});
  window.nexus.onPlayersUpdated(({serverId,players})=>{const s=servers.find(sv=>sv.id===serverId);if(s)s.players=players;if(serverId===activeId){renderPlayerList(players);const el=document.getElementById('statPlayers');if(el)el.textContent=players.length>0?String(players.length):'0';}});
  window.nexus.onSettingsChanged(settings=>{appSettings=settings;applySettingsToUI();if(settings.consoleFontSize){const o=document.getElementById('consoleOutput');if(o)o.style.fontSize=settings.consoleFontSize+'px';}});
  window.nexus.onServerCrashed(({serverId,code})=>{const s=servers.find(sv=>sv.id===serverId);if(s)s.status='crashed';if(serverId===activeId)renderHeader();showToast('💥',`${s?.name||'Server'} crashed (code ${code})`);if(currentView==='dashboard')renderDashboard();});
  // The crash doctor's verdict arrives separately — main.js has to read the
  // server's output (and its crash report) before it can say anything useful.
  window.nexus.onCrashDiagnosis(d => {
    const s = servers.find(sv => sv.id === d.serverId);
    if (s) s.lastCrash = { ...d, at: Date.now() };
    if (d.serverId === activeId) renderCrashBanner();
  });
  window.nexus.onAppUpdate(({latest, url})=>{ showUpdateBanner(latest, url); });
  window.nexus.onUpdateStatus(d=>handleUpdateStatus(d));
  window.nexus.onBackupCreated(({serverId})=>{ if(serverId===activeId){ renderBackupCard(); showToast('💾','Backup created'); } });
  try {
    window.nexus.onSteamQrCode(({ url }) => {
      showSteamQrCode(url);
    });
  } catch(e) {}

  // Arma 3 (app 233780) has no anonymous license — SteamCMD answers "No subscription",
  // so it installs through the steam_auth path using Settings → Connections. When an
  // install stops for want of an account, open that form rather than just erroring.
  try {
    window.nexus.onInstallNeedsAuth(() => {
      showToast('🔐', 'This game needs a Steam login — connect your account to continue.');
      openSettingsModal();
      try { switchSettingsTab('connections'); } catch(e) {}
      setTimeout(() => { try { openSteamConnect(); } catch(e) {} }, 150);
    });
  } catch(e) {}
}

// ── Wire titlebar buttons via JS (avoids webkit-app-region drag interference) ──
function wireTitlebarButtons() {
  const buttons = [
    { id: 'themeToggleBtn', fn: toggleTheme },
    { id: 'btnSettings',    fn: openSettingsModal },
    { id: 'btnStorage',     fn: openStorageModal },
  ];
  buttons.forEach(({ id, fn }) => {
    const el = document.getElementById(id);
    if (!el) {
 return; }
    // Remove any existing listeners by cloning
    const clone = el.cloneNode(true);
    el.parentNode.replaceChild(clone, el);
    // Wire mousedown (fires before Electron drag detection)
    clone.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
    }, true);
    // Wire click with capture
    clone.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      fn();
    }, true);
  });
}

// ── Move modals to body root (prevents overflow:hidden clipping) ──────────────
function moveModalsToBody() {
  const modalIds = ['schedModal','addModal','storageModal','logModal','modModal','settingsModal','workshopModal','configModal','playerHistoryModal','serverAppearanceModal'];
  modalIds.forEach(id => {
    const el = document.getElementById(id);
    if (!el) return;
    if (el.parentNode !== document.body) document.body.appendChild(el);
    // Ensure all inputs/buttons inside are interactive
    el.querySelectorAll('input, select, textarea, button, label').forEach(field => {
      field.style.webkitAppRegion = 'no-drag';
      field.style.pointerEvents   = 'all';
      if (field.tagName === 'INPUT' || field.tagName === 'SELECT' || field.tagName === 'TEXTAREA') {
        field.style.userSelect = 'text';
      }
    });
  });
}

document.addEventListener('DOMContentLoaded', init);
