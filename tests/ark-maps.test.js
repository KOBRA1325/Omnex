// ARK: Survival Ascended map lists.
//
// The map list lives in four places — the launch-name table in main.js, the
// map-viewer slugs and the cluster wizard in app.js, and the dropdown in
// index.html. They drifted: Lost Colony shipped in December 2025 and none of
// them knew about it, and Valguero and Genesis had been missing for longer.
// This suite is here so the next official map cannot be added to three of the
// four and look finished.
//
// Launch names are from the ARK wiki's server configuration table. A wrong one
// is not a cosmetic bug: the server takes the map name as its first launch
// argument and will not boot without a valid one.
const { source, grab, makeCheck, report } = require('./helpers/source');
const { check, state } = makeCheck();

const MAIN = source('main.js');
const APP = source('renderer/app.js');
const HTML = source('renderer/index.html');

const evalObj = (src, sig) => new Function('return ' + src.slice(src.indexOf(sig) + sig.length - 1,
  src.indexOf('\n};', src.indexOf(sig)) + 2))();
const evalArr = (src, sig) => new Function('return ' + src.slice(src.indexOf(sig) + sig.length - 1,
  src.indexOf('\n];', src.indexOf(sig)) + 2))();

const display = evalObj(MAIN, 'const ARK_MAP_DISPLAY = {');
const slugs = evalObj(APP, 'const ARK_WP_TO_SLUG = {');
const cluster = evalArr(APP, 'const ARK_CLUSTER_MAPS = [');

// The dropdown the user actually opens.
const selBlock = HTML.slice(HTML.indexOf('id="asaMapSelect"'), HTML.indexOf('</select>', HTML.indexOf('id="asaMapSelect"')));
const options = [...selBlock.matchAll(/<option value="([^"]+)">([^<]+)<\/option>/g)].map(m => [m[1], m[2]]);

// ── the official maps, as the wiki's server configuration table gives them ──
// Club ARK (BobsMissions_WP) is deliberately absent: it is the minigame hub
// players travel to, not a map a survival server is hosted on.
const OFFICIAL = [
  ['TheIsland_WP', 'The Island'],
  ['ScorchedEarth_WP', 'Scorched Earth'],
  ['TheCenter_WP', 'The Center'],
  ['Aberration_WP', 'Aberration'],
  ['Extinction_WP', 'Extinction'],
  ['Ragnarok_WP', 'Ragnarok'],
  ['Valguero_WP', 'Valguero'],
  ['Genesis_WP', 'Genesis: Part 1'],
  ['Astraeos_WP', 'Astraeos'],
  ['LostColony_WP', 'Lost Colony'],
  ['Dragontopia_WP', 'Dragontopia'],
];
const WANT = OFFICIAL.map(([wp]) => wp).sort();

check('every official map is in the launch-name table', Object.keys(display).sort(), WANT);
check('every official map is in the dropdown', options.map(o => o[0]).sort(), WANT);
check('every official map is in the cluster wizard', cluster.map(c => c[0]).sort(), WANT);

// The one that prompted all this.
check('Lost Colony has a launch name', display['LostColony_WP'], 'Lost Colony');
check('Lost Colony is in the dropdown',
  options.some(o => o[0] === 'LostColony_WP' && o[1] === 'Lost Colony'), true);
check('Lost Colony can be put in a cluster',
  cluster.some(c => c[0] === 'LostColony_WP'), true);
check('Lost Colony has a map to show', slugs['LostColony_WP'], 'lost-colony');
// The exact spelling matters: "LostColonyWP" and "Lost_Colony_WP" are both
// seen in the wild and neither one boots.
check('it is spelled the way the server expects', 'LostColony_WP' in display, true);

// ── the four lists must agree, not merely overlap ───────────────────────────
for (const [wp, name] of OFFICIAL) {
  check(`${name}: the dropdown and the launch table agree`,
    (options.find(o => o[0] === wp) || [])[1], display[wp]);
  check(`${name}: the cluster wizard agrees too`,
    (cluster.find(c => c[0] === wp) || [])[1], display[wp]);
  // Without a slug the map tab silently falls back to The Island.
  check(`${name}: the map viewer knows where to look`, typeof slugs[wp], 'string');
}

// Slugs are a superset on purpose — maps that are not out yet are listed so the
// viewer works the day they are — but they must be well formed.
check('every slug is URL-shaped',
  Object.values(slugs).filter(s => !/^[a-z0-9-]+$/.test(s)), []);
check('no two maps share a display name',
  new Set(Object.values(display)).size, Object.keys(display).length);
check('no duplicate options in the dropdown',
  new Set(options.map(o => o[0])).size, options.length);

// ── the launch line ─────────────────────────────────────────────────────────
// The map goes first, before every other argument, or the server ignores it.
const asa = MAIN.slice(MAIN.indexOf("'Ark: Survival Ascended': {"), MAIN.indexOf("'Ark: Survival Ascended': {") + 1400);
check('the map is the first launch argument', /args = \[\s*\n\s*`\$\{map\}\?listen/.test(asa), true);
check('it falls back to The Island when unset', asa.includes("s.arkMap || 'TheIsland_WP'"), true);
check('the viewer falls back the same way', APP.includes("(s && s.arkMap) || 'TheIsland_WP'"), true);

report(state);
