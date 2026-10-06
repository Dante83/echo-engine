//breakwater/fit/render-recipe.js — N seconds of one water recipe through the bank DSP at held drivers,
//as raw mono f32 (for comparing with a recording: bands.py, a modulation analysis).
//   node render-recipe.js <id> '<drivers json>' <seconds> out.f32
const path = require('path'), fs = require('fs');
const Echo = require(path.resolve(__dirname, '../../../tests/test-echo-engine/node/load-core'));
const WT = Echo.core.texture.WaterRecipe, Bank = Echo.core.worklet.recipeBankModule({}).Bank, SR = 48000;
const [id, drvJson, secArg, outFile] = process.argv.slice(2);
const R = WT.recipeFor(id), drv = Object.assign({ gain: 1 }, JSON.parse(drvJson || '{}')), SEC = +secArg || 30;
const spec = L => { const f = L.flutter, w = L.wobble, E = L.events;
  if(E){ const ev = Object.assign({}, E); delete ev.kind; delete ev.rate; delete ev.rateLaw; delete ev.trigger; return { kind: E.kind, ev, colour: 'white', sharp: -1, wob: false, filter: 'none' }; }
  return { colour: L.noise || 'white', sharp: f && f.depth > 0 ? Math.round((f.sharp || 0) * 10) : -1, wob: !!(w && w.cents > 0), filter: L.filter || 'bandpass', group: f && f.depth > 0 && f.group ? f.group : undefined }; };
const b = new Bank(SR, { buses: 16 }); b.message({ t: 'add', id: 1, layers: R.layers.map(spec) });
const L = R.layers, p = new Float32Array(11 + L.length * 7), tg = {};
p.set([1, 1, 1, 22050, 10, 0, 0, 1, 0, -1, L.length]);
L.forEach((l, i) => { WT.targets(l, R, drv, WT.bundle, false, tg); p.set([tg.amp, tg.fc, tg.q, tg.amp * tg.depth, tg.rate, tg.cents, tg.wobRate], 11 + i * 7); });
b.message({ t: 'p', buf: p });
const n = SR * SEC, out = new Float32Array(n), Q = 128, bus = [...Array(16)].map(() => new Float32Array(Q)), z = new Float32Array(Q);
for(let s = 0; s < n; s += Q){ for(const a of bus) a.fill(0); b.process({ bus, rev: z, head: [z, z], direct: null }, Q); out.set(bus[0].subarray(0, Math.min(Q, n - s)), s); }
fs.writeFileSync(outFile, Buffer.from(out.buffer));
