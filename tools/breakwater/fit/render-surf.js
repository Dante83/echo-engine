//breakwater/fit/render-surf.js — 60 s of the surf recipe through the bank DSP, driven the way WaterLayer's
//wave clock drives it (surge S + crest counter Sn), written as raw f32 for analysis.
//   node render-surf.js out.f32 [an older water-recipes.js to render its surf instead]
const Echo = require(require('path').resolve(__dirname, '../../../tests/test-echo-engine/node/load-core')); const WT = Echo.core.texture.WaterRecipe; const Bank = Echo.core.worklet.recipeBankModule({}).Bank; const SR = 48000;
let R = WT.recipeFor('surf');
if(process.argv[3]){ const E2 = { core: { texture: {} } }; new Function('Echo', require('fs').readFileSync(process.argv[3], 'utf8').replace(/if\(Echo\.core\.texture\.WaterRecipe\)[^\n]*\n/, ''))(E2); R = E2.core.texture.WATER_RECIPES.recipes.surf; }
const spec = L => { const f = L.flutter, w = L.wobble, E = L.events;
  if(E){ const ev = Object.assign({}, E); delete ev.kind; delete ev.rate; delete ev.rateLaw; delete ev.trigger; return { kind: E.kind, ev, colour: 'white', sharp: -1, wob: false, filter: 'none' }; }
  return { colour: L.noise, sharp: f && f.depth > 0 ? Math.round((f.sharp || 0) * 10) : -1, wob: !!(w && w.cents > 0), filter: L.filter, group: f && f.depth > 0 && f.group ? f.group : undefined }; };
const b = new Bank(SR, { buses: 16 }); b.message({ t: 'add', id: 1, layers: R.layers.map(spec) });
const SEC = 60, n = SR * SEC, out = new Float32Array(n), Q = 128, bus = [...Array(16)].map(() => new Float32Array(Q)), z = new Float32Array(Q);
let t = 0, period = 6, peak = 1, Sn = 0; const T = 6; const tg = {};
for(let s = 0, k = 0; s < n; s += Q, k++){
  if(k % 12 === 0){
    const dt = 12 * Q / SR; t += dt;
    if(t >= period){ t = 0; period = T * (0.75 + 0.5 * Math.random()); peak = 0.55 + 0.45 * Math.random(); Sn++; }
    const rise = Math.min(0.12, 0.1 * period), S = peak * (t < rise ? t / rise : Math.exp(-(t - rise) / (0.22 * period)));
    const drv = { W: 0.6, T, A: 100, S, Sn, gain: 1 }, L = R.layers, p = new Float32Array(11 + L.length * 7);
    p.set([1, 1, 1, 22050, 10, 0, 0, 1, 0, -1, L.length]);
    L.forEach((l, i) => { WT.targets(l, R, drv, WT.bundle, false, tg); p.set([tg.amp, tg.fc, tg.q, tg.amp * tg.depth, tg.rate, tg.cents, tg.wobRate], 11 + i * 7); });
    b.message({ t: 'p', buf: p });
  }
  for(const a of bus) a.fill(0); b.process({ bus, rev: z, head: [z, z], direct: null }, Q); out.set(bus[0].subarray(0, Math.min(Q, n - s)), s);
}
require('fs').writeFileSync(process.argv[2], Buffer.from(out.buffer));
