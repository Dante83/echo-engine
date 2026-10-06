//breakwater/fit/write-recipes.js — write fitted.json's recipes INTO src/js/core/texture/water-recipes.js.
//
//   node write-recipes.js <id> [<id> …]          (writes ONLY the recipes you name, from fitted.json)
//   node write-recipes.js --all                    (every recipe in fitted.json)
//
//⚠ ROUND 8 HISTORY: fitted.json and fit-water.js's templates include EVENT layers (bubbles, plunges) for
//creek, trickle, rapids, fall, surf and lap. Those FAILED BY EAR ("boiling grease", "BAM BAM BAM") and were
//rolled back; only `underwater` from that fit is in the shipped bundle. So nothing is written unless named.
//
//Each fitted recipe replaces the block of the same id, together with the comment lines directly
//above it (they described what is being replaced). Everything else in the file is untouched.
//⚠ The LAST recipe in the bundle has no trailing comma; a block's end is found by pattern, never by
//assuming "]},". (That assumption once appended the whole file to itself.) The result is syntax-
//checked before it is written.

const fs = require('fs'), path = require('path'), vm = require('vm');
const FILE = path.resolve(__dirname, '../../../src/js/core/texture/water-recipes.js');
const args = process.argv.slice(2);
const all = JSON.parse(fs.readFileSync(path.join(__dirname, 'fitted.json'), 'utf8'));
if(!args.length){ console.error('name the recipes to write (or --all); see the header'); process.exit(1); }
const fitted = {};
for(const id of (args[0] === '--all' ? Object.keys(all) : args)){ if(!all[id]) throw new Error('no ' + id + ' in fitted.json'); fitted[id] = all[id]; }
//Where each recording came from (freesound ids), for the record in the recipe's comment.
const CREDITS = {
  creek: 'Wissahickon Creek (freesound 17473, sfindigo)',
  river: 'Bow River in winter (freesound 261225, lwdickens)',
  rapids: 'rushing rapids (freesound 607824, postproddog)',
  fall: 'Spokane Falls (freesound 636069, coalcon)',
  underwater: 'underwater (freesound 179927, yosarrian)',
  trickle: 'a water trickle (freesound 363120, thewoodlandnomad)',
  lake_shore: 'water lapping (freesound 318064, ceich93)',
  lapping_middle: 'waves lapping (freesound 523399, cyoung510)',
  surf: 'sea waves, Gordon\'s Bay (freesound 755303, ianfsa)'
};

const fmt = v => JSON.stringify(v).replace(/"(\w+)":/g, '$1: ').replace(/,(?=\S)/g, ', ').replace(/"/g, "'")
  .replace(/\{/g, '{ ').replace(/\}/g, ' }').replace(/\{  \}/g, '{}');
function layerJs(L){
  const o = Object.assign({}, L), head = {};
  for(const k of ['id', 'noise', 'filter', 'fc', 'q', 'level']) if(o[k] !== undefined){ head[k] = o[k]; delete o[k]; }
  const rest = Object.keys(o).map(k => k + ': ' + fmt(o[k]));
  return '      ' + fmt(head).replace(/ \}$/, '') + (rest.length ? ',\n        ' + rest.join(', ') : '') + ' }';
}

let s = fs.readFileSync(FILE, 'utf8');
for(const id of Object.keys(fitted)){
  const R = fitted[id], F = R._fit || {};
  const startTag = '    ' + id + ": { id: '" + id + "'";
  const a = s.indexOf(startTag);
  if(a < 0){ console.warn('skip ' + id + ': no such recipe in the bundle'); continue; }
  const endRe = /\n    \]\}(,?)\n/g; endRe.lastIndex = a;
  const m = endRe.exec(s);
  if(!m) throw new Error('no end for ' + id);
  const b = m.index + m[0].length, comma = m[1];
  //Comment lines directly above go with it.
  let c = a;
  for(;;){ const prev = s.lastIndexOf('\n', c - 2); const line = s.slice(prev + 1, c - 1); if(/^ {4}\/\//.test(line)) c = prev + 1; else break; }
  const events = R.layers.some(L => L.events);
  const lines = [
    `    //FITTED to ${CREDITS[F.recording] || F.recording} by echo-engine/tools/breakwater/fit:`,
    `    //octave-band shape from ${F.from || 63} Hz to 8 kHz, rms error ${F.before} → ${F.after} dB${events ? ', and TEXTURE (band kurtosis: events vs fused)' : ''},`,
    `    //rendered through the recipe bank at drivers ${JSON.stringify(F.drivers || {})} and re-scaled to the`,
    `    //loudness of the recipe it replaced, so the world calibration holds. Every layer was kept within 18 dB`,
    `    //of the recording in its own band, so each driver law stays alive. Re-fit after new recordings:`,
    `    //bands.py → fit-water.js → write-recipes.js.`
  ];
  const block = lines.join('\n') + '\n' +
    `    ${id}: { id: '${id}', name: '${R.name}', gain: ${R.gain}, layers: [\n` +
    R.layers.map(layerJs).join(',\n') + `\n    ]}${comma}\n`;
  s = s.slice(0, c) + block + s.slice(b);
}
new vm.Script(s, { filename: 'water-recipes.js' });          //throws on a syntax error, before writing
fs.writeFileSync(FILE, s);
console.log('wrote ' + Object.keys(fitted).length + ' recipes into ' + path.relative(process.cwd(), FILE));
