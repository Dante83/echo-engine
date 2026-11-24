//breakwater/clips/calibrate.js — the level each recipe's CLIP layer needs to play exactly as loud as the
//recipe's synthetic fallback at its characteristic drivers (so swapping recording for synthesis does
//not move the world's balance).
//   node calibrate.js     → prints { recipe: level dB } as JSON
//Renders through the recipe bank's own DSP, with the real clips (assets/water, decoded by ffmpeg,
//normalised exactly as RecipeBank does: RMS 0.25).
const fs = require('fs'), path = require('path'), cp = require('child_process');
const ROOT = path.resolve(__dirname, '../../..');
const Echo = require(path.join(ROOT, 'tests/test-echo-engine/node/load-core'));
const WT = Echo.core.texture.WaterRecipe, Bank = Echo.core.worklet.recipeBankModule({}).Bank, SR = 48000;
const ASSETS = path.join(ROOT, 'assets/water'), M = JSON.parse(fs.readFileSync(path.join(ASSETS, 'water-clips.json'), 'utf8'));
const DRIVERS = { trickle: { v: 0.6, d: 0.04, A: 100, e: 0.8 }, creek: { v: 1, d: 0.3, A: 100, e: 0.5 }, river: { v: 0.8, d: 1.2, A: 400, e: 0.2 },
  rapids: { v: 2.2, d: 0.6, A: 300, e: 1 }, fall: { Q: 30, H: 15 }, surf: { W: 0.6, T: 6, A: 100, S: 0.5 }, lap: { W: 0.02, T: 0.6, A: 20, S: 0.5 },
  underwater: { K: 1, L: 0.03 } };
const RB = Echo.core.spatializer.RecipeBank;
//VARIANT layers (WaterSounds): the clip the bank would pick at these drivers.
const pick = (L, drv) => { if(!L.clips) return L.clip; let b = null, bd = Infinity;
  for(const c of L.clips){ const d = RB.variantDist(c.at || {}, drv, L.select || {}); if(d < bd){ bd = d; b = c.name; } } return b; };
function clipMsg(name){
  const e = M.clips[name];
  const raw = cp.execFileSync('ffmpeg', ['-v', 'error', '-i', path.join(ASSETS, e.url), '-ac', '1', '-ar', String(SR), '-f', 'f32le', '-'], { maxBuffer: 1 << 28 });
  let pcm = Float32Array.from(new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4));
  if(e.loop) pcm = RB.loopSeam(pcm, SR);
  let ss = 0; for(const v of pcm) ss += v * v; const k = 0.25 / Math.sqrt(ss / pcm.length); for(let i = 0; i < pcm.length; i++) pcm[i] *= k;
  if(e.loop) return { t: 'clip', name, pcm, loop: true };
  const g = JSON.parse(fs.readFileSync(path.join(ASSETS, e.grain), 'utf8'));
  const nbB = Buffer.from(g.neighbours, 'base64'), nb = new Int16Array(nbB.buffer.slice(nbB.byteOffset, nbB.byteOffset + nbB.byteLength));
  let grainN = Math.round(SR * g.grainMs / 1000); grainN += grainN & 1;
  return { t: 'clip', name, pcm, grainN, hopN: Math.round(SR * g.hopMs / 1000), count: g.count, k: g.k, nb, wt: new Uint8Array(Buffer.from(g.weights, 'base64')) };
}
const spec = L => { const f = L.flutter;
  if(L.clip || L.clips) return { kind: 'noise', clip: L._pick || L.clip, play: L.play, colour: 'white', filter: L.filter || 'none', sharp: f && f.depth > 0 ? Math.round((f.sharp || 0) * 10) : -1, wob: false };
  const w = L.wobble; return { colour: L.noise || 'white', sharp: f && f.depth > 0 ? Math.round((f.sharp || 0) * 10) : -1, wob: !!(w && w.cents > 0), filter: L.filter || 'bandpass', group: f && f.depth > 0 && f.group ? f.group : undefined }; };
//RMS of `layers` (a filtered copy of the recipe) at drivers, 12 s.
function rms(recipe, layers, drv, clips){
  const b = new Bank(SR, { buses: 16 }); for(const c of clips) b.message(c);
  const R = Object.assign({}, recipe, { layers }); b.message({ t: 'add', id: 1, layers: layers.map(spec) });
  const p = new Float32Array(11 + layers.length * 7), t = {}; p.set([1, 1, 1, 22050, 10, 0, 0, 1, 0, -1, layers.length]);
  layers.forEach((l, i) => { WT.targets(l, R, Object.assign({ gain: 1 }, drv), WT.bundle, false, t); p.set([t.amp, t.fc, t.q, t.amp * t.depth, t.rate, t.cents, t.wobRate], 11 + i * 7); });
  b.message({ t: 'p', buf: p });
  const Q = 128, bus = [...Array(16)].map(() => new Float32Array(Q)), z = new Float32Array(Q); let s = 0, n = 0;
  for(let k = 0; k < SR * 12 / Q; k++){ for(const a of bus) a.fill(0); b.process({ bus, rev: z, head: [z, z], direct: null }, Q); if(k > SR / Q) for(let j = 0; j < Q; j++){ s += bus[0][j] ** 2; n++; } }
  return Math.sqrt(s / n);
}
const out = {};
for(const id of Object.keys(DRIVERS)){
  const R = WT.recipeFor(id), fb = R.layers.filter(l => l.fallbackOnly);
  const clipL = R.layers.filter(l => l.clip || l.clips).map(l => Object.assign({}, l, { _pick: pick(l, DRIVERS[id]) }));
  if(!clipL.length || !fb.length){ console.error('skip ' + id + ' (no clip or no fallback layers)'); continue; }
  const clips = [...new Set(clipL.map(l => l._pick))].map(clipMsg);
  const want = rms(R, fb, DRIVERS[id], clips);
  const have = rms(R, clipL.map(l => Object.assign({}, l, { level: 0 })), DRIVERS[id], clips);
  out[id] = +(20 * Math.log10(want / have)).toFixed(1);
  console.error(id.padEnd(10) + ' [' + clipL.map(l => l._pick).join(',') + '] fallback ' + (20 * Math.log10(want)).toFixed(1) + ' dB → clip level ' + out[id] + ' dB');
}
console.log(JSON.stringify(out));
