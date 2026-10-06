//breakwater/fit/fit-water.js — fit the FUSED water recipes' spectra to recordings.
//
//   node fit-water.js [targets.json]   → prints a report, writes fitted.json (recipes, ready to paste)
//
//WHICH RECIPES. Only the ones whose recordings are FUSED noise (octave-band kurtosis ≈ 3: creek,
//river, rapids, fall, the underwater drone). Filtered noise is the right model for those, so a
//spectral fit is the whole job. The event-y ones (trickle, surf crashes, lake slaps; kurtosis
//10–200) need the event engine, not a fit.
//
//HOW. Each recipe is a TEMPLATE: overlapping noise bands with Dante's driver law kept in the
//exponents (depth carries the low end, speed the top). Every layer is rendered ALONE through the
//recipe bank's own DSP (the code the world plays), at the drivers the recording plausibly had, and
//its octave-band powers measured. Then the layer levels are solved so the sum matches the
//recording's band SHAPE (63 Hz … 8 kHz; the recording's absolute level is the mic's distance,
//so only the shape is used). Last, the whole recipe is re-scaled so it renders exactly as loud as
//the recipe it replaces at the same drivers: the world calibration (WaterLayer distances, the
//−6/−8 dB recipe gains measured on island-sholes) is untouched.

const fs = require('fs'), path = require('path');
const Echo = require(path.resolve(__dirname, '../../../tests/test-echo-engine/node/load-core'));
const TX = Echo.core.texture, WT = TX.WaterRecipe;
const Bank = Echo.core.worklet.recipeBankModule({}).Bank;
const SR = 48000, SEC = 8;
const BANDS = [63, 125, 250, 500, 1000, 2000, 4000, 8000];

//--- templates (levels are the fit's starting point; it overwrites them) -------------------
const P = (fc, q, extra) => Object.assign({ noise: 'pink', filter: 'bandpass', fc, q }, extra);
//⚠ A single biquad bandpass on PINK noise has 6 dB/oct skirts over a carrier rising 3 dB/oct to the
//bass: a 600 Hz band left the river and rapids 6–9 dB too loud at 63 Hz however low the bottom
//layers went. Mid and upper bands of a river take WHITE noise (3 dB/oct less low end in the skirt).
const Wn = (fc, q, extra) => Object.assign({ noise: 'white', filter: 'bandpass', fc, q }, extra);
const TEMPLATES = {
  creek: { name: 'Stream', gain: -6, fitDrivers: { v: 1, d: 0.3, A: 100, e: 0.5 }, recording: 'creek', layers: [
    { id: 'body', noise: 'brown', filter: 'lowpass', fc: 200, q: 0.7, amp: { A: 0.5, d: 1.5, v: 0.5 }, pitch: { d: -0.2 }, onset: { on: 'd', at: 0.25, width: 0.3 } },
    P(300, 1, { id: 'gurgle', amp: { A: 0.5, d: 1, v: 0.8 }, pitch: { d: -0.2 }, flutter: { rate: 2.5, depth: 0.5, sharp: 0.3 } }),
    P(700, 0.8, { id: 'low', amp: { A: 0.5, d: 0.7, v: 1.1 }, pitch: { d: -0.1 }, flutter: { rate: 0.8, depth: 0.3, sharp: 0 } }),
    P(1500, 0.7, { id: 'rush', amp: { A: 0.5, d: 0.5, v: 1.5 }, pitch: { v: 0.15, d: -0.1 }, flutter: { rate: 0.6, depth: 0.2, sharp: 0 } }),
    P(3500, 0.8, { id: 'air', amp: { A: 0.5, d: 0.3, v: 1.7 }, pitch: { v: 0.1 }, flutter: { rate: 0.5, depth: 0.2, sharp: 0 } }),
    { id: 'top', noise: 'pink', filter: 'highpass', fc: 7000, q: 0.5, amp: { A: 0.5, d: 0.2, v: 2 } }
  ]},
  river: { name: 'River glide', gain: -6, fitDrivers: { v: 0.8, d: 1.2, A: 400, e: 0.2 }, recording: 'river', layers: [
    { id: 'body', noise: 'brown', filter: 'lowpass', fc: 160, q: 0.7, amp: { A: 0.5, d: 1, v: 0.5 }, pitch: { d: -0.2 } },
    P(220, 1.4, { id: 'low', amp: { A: 0.5, d: 0.8, v: 0.8 }, pitch: { d: -0.15 }, flutter: { rate: 0.7, depth: 0.3, sharp: 0 } }),
    Wn(500, 1, { id: 'wash', amp: { A: 0.5, d: 0.5, v: 1.2 }, pitch: { d: -0.1 }, onset: { on: 'v', at: 0.15, width: 0.2 }, flutter: { rate: 1.5, depth: 0.3, sharp: 0.2 } }),
    Wn(1100, 0.9, { id: 'mid', amp: { A: 0.5, d: 0.3, v: 1.4 }, onset: { on: 'v', at: 0.3, width: 0.3 }, flutter: { rate: 1, depth: 0.25, sharp: 0 } }),
    Wn(3000, 0.8, { id: 'air', amp: { A: 0.5, v: 1.7 }, onset: { on: 'v', at: 0.4, width: 0.4 } })
  ]},
  rapids: { name: 'Rapids', gain: -6, fitDrivers: { v: 2.2, d: 0.6, A: 300, e: 1 }, recording: 'rapids', layers: [
    { id: 'churn', noise: 'brown', filter: 'lowpass', fc: 110, q: 0.7, amp: { A: 0.5, d: 1.25, v: 0.75 }, pitch: { d: -0.2 }, onset: { on: 'd', at: 0.4, width: 0.4 }, flutter: { rate: 1.5, depth: 0.4, sharp: 0.2 } },
    P(220, 1.4, { id: 'low', amp: { A: 0.5, d: 0.9, v: 1 }, pitch: { d: -0.15 }, flutter: { rate: 1, depth: 0.3, sharp: 0 } }),
    Wn(450, 1, { id: 'rush', amp: { A: 0.5, d: 0.5, v: 1.5, e: 1 }, pitch: { d: -0.15 }, onset: { on: 'e', at: 0.3, width: 0.3 }, flutter: { rate: 0.8, depth: 0.25, sharp: 0 } }),
    Wn(1000, 0.9, { id: 'mid', amp: { A: 0.5, d: 0.3, v: 1.6, e: 1 }, onset: { on: 'e', at: 0.3, width: 0.3 }, flutter: { rate: 0.6, depth: 0.2, sharp: 0 } }),
    Wn(2500, 0.8, { id: 'air', amp: { A: 0.5, v: 1.8, e: 1.2 }, onset: { on: 'e', at: 0.4, width: 0.3 } })
  ]},
  fall: { name: 'Waterfall', gain: -8, fitDrivers: { Q: 30, H: 15 }, recording: 'fall', layers: [
    { id: 'thunder', noise: 'brown', filter: 'lowpass', fc: 90, q: 0.7, amp: { Q: 0.5, H: 0.5 }, pitch: { H: -0.15 } },
    P(130, 0.7, { id: 'low', amp: { Q: 0.5, H: 0.5 }, pitch: { H: -0.15 }, flutter: { rate: 0.5, depth: 0.25, sharp: 0 } }),
    P(300, 0.6, { id: 'roar', amp: { Q: 0.5, H: 0.5 }, pitch: { Q: -0.1, H: -0.2 } }),
    P(800, 0.6, { id: 'body', amp: { Q: 0.45, H: 0.5 }, pitch: { H: -0.1 } }),
    P(2200, 0.7, { id: 'upper', amp: { Q: 0.4, H: 0.6 } }),
    { id: 'air', noise: 'pink', filter: 'highpass', fc: 6000, q: 0.5, amp: { Q: 0.4, H: 0.7 } }
  ]},
  //Underwater is flat 63–250 Hz and then a CLIFF (−19 dB/oct): a resonant WHITE lowpass (flat
  //below its corner, the Q-in-dB peak holding 250 up) carries it; a brown sub under it, and a
  //faint band where the bubbles will go (events, later).
  underwater: { name: 'Under the surface', gain: 0, fitDrivers: {}, recording: 'underwater', layers: [
    { id: 'drone', noise: 'white', filter: 'lowpass', fc: 270, q: 4 },
    { id: 'sub', noise: 'brown', filter: 'lowpass', fc: 60, q: 0.7 },
    { id: 'press', noise: 'pink', filter: 'lowpass', fc: 180, q: 1, flutter: { rate: 0.3, depth: 0.3, sharp: 0 } },
    P(1800, 1, { id: 'trace' })
  ]}
};

//--- measuring -----------------------------------------------------------------------------
function fft(re, im){
  const n = re.length;
  for(let i = 1, j = 0; i < n; i++){ let bit = n >> 1; for(; j & bit; bit >>= 1) j ^= bit; j ^= bit; if(i < j){ [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; } }
  for(let len = 2; len <= n; len <<= 1){
    const a = -2 * Math.PI / len, wr = Math.cos(a), wi = Math.sin(a);
    for(let i = 0; i < n; i += len){ let cr = 1, ci = 0;
      for(let k = 0; k < len / 2; k++){
        const ur = re[i + k], ui = im[i + k], vr = re[i + k + len / 2] * cr - im[i + k + len / 2] * ci, vi = re[i + k + len / 2] * ci + im[i + k + len / 2] * cr;
        re[i + k] = ur + vr; im[i + k] = ui + vi; re[i + k + len / 2] = ur - vr; im[i + k + len / 2] = ui - vi;
        const t = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = t; } } }
}
function octavePowers(x){
  const N = 8192, out = new Float64Array(BANDS.length); let fr = 0;
  for(let s = 0; s + N <= x.length; s += N / 2){
    const re = new Float64Array(N), im = new Float64Array(N);
    for(let i = 0; i < N; i++) re[i] = x[s + i] * (0.5 - 0.5 * Math.cos(2 * Math.PI * i / (N - 1)));
    fft(re, im);
    for(let k = 1; k < N / 2; k++){ const f = k * SR / N, p = re[k] * re[k] + im[k] * im[k];
      for(let b = 0; b < BANDS.length; b++) if(f >= BANDS[b] / Math.SQRT2 && f < BANDS[b] * Math.SQRT2) out[b] += p; }
    fr++;
  }
  for(let b = 0; b < out.length; b++) out[b] /= fr;
  return out;
}
const spec = L => { const f = L.flutter, w = L.wobble;
  return { colour: L.noise || 'white', sharp: f && +f.depth > 0 ? Math.round(Math.max(0, Math.min(1, +f.sharp || 0)) * 10) : -1, wob: !!(w && +w.cents > 0), filter: L.filter || 'bandpass' }; };

//Render `recipe` through the bank DSP: dead ahead, gain 1, neutral slot, held drivers.
function render(recipe, drv){
  const b = new Bank(SR, { buses: 16 }), L = recipe.layers, t = {};
  b.message({ t: 'add', id: 1, layers: L.map(spec) });
  const buf = new Float32Array(1 + Bank.HEADER + L.length * Bank.PER_LAYER);
  buf.set([1, 1, 1, 22050, 10, 0, 0, 1, 0, -1, L.length]);
  const solo = WT.soloing(recipe);
  L.forEach((l, i) => { WT.targets(l, recipe, drv, WT.bundle, solo, t); buf.set([t.amp, t.fc, t.q, t.amp * t.depth, t.rate, t.cents, t.wobRate], 11 + i * 7); });
  b.message({ t: 'p', buf });
  const n = SR * SEC, out = new Float32Array(n), Q = 128;
  const bus = [...Array(16)].map(() => new Float32Array(Q)), rev = new Float32Array(Q), head = [new Float32Array(Q), new Float32Array(Q)];
  for(let s = 0; s < n; s += Q){ for(const a of bus) a.fill(0); b.process({ bus, rev, head, direct: null }, Q); out.set(bus[0].subarray(0, Math.min(Q, n - s)), s); }
  return out.subarray(SR);
}
const rmsOf = x => { let s = 0; for(let i = 0; i < x.length; i++) s += x[i] * x[i]; return Math.sqrt(s / x.length); };
const db = p => 10 * Math.log10(Math.max(p, 1e-30));

//--- fitting -------------------------------------------------------------------------------
//Minimise Σ_b (dB(Σ_l g_l·M[l][b]) − T_b − c)² over layer levels and a free offset c (shape
//only). COORDINATE SEARCH in dB (steps 6 → 3 → 1 → 0.3) from several starts: the problem is
//small (≤ 6 layers × 8 bands) and badly scaled, and plain gradient descent stalled on it
//(underwater: one layer at +32 dB, 1 kHz left 9 dB high).
const FLOOR_DB = 18;
function solve(M, T){
  const nl = M.length, nb = T.length;
  const cost = L => {
    const d = new Float64Array(nb);
    for(let b = 0; b < nb; b++){ let s = 0; for(let l = 0; l < nl; l++) s += Math.pow(10, L[l] / 10) * M[l][b]; d[b] = db(s) - T[b]; }
    let c = 0; for(let b = 0; b < nb; b++) c += d[b]; c /= nb;
    let e = 0; for(let b = 0; b < nb; b++){ d[b] -= c; e += d[b] * d[b]; }
    //KEEP EVERY LAW ALIVE. Fitted at ONE driver point, the search happily switches a layer off
    //(the river kept only 'low' and 'wash'), and with it the law that layer carries — a fast
    //river would have no top at all. So each layer must sit within FLOOR_DB of the recording in
    //its own strongest band: little now, and it grows as its drivers push it.
    for(let l = 0; l < nl; l++){
      let pk = -Infinity, at = 0;
      for(let b = 0; b < nb; b++){ const v = L[l] + db(M[l][b]); if(v > pk){ pk = v; at = b; } }
      const deficit = (T[at] + c - FLOOR_DB) - pk;
      if(deficit > 0) e += 0.5 * deficit * deficit;
    }
    return { e, r: Array.from(d) };
  };
  let best = null;
  for(const start of [0, -20, 20]){
    const L = new Float64Array(nl).fill(start);
    let cur = cost(L).e;
    for(const step of [6, 3, 1, 0.3]){
      for(let pass = 0, moved = true; moved && pass < 400; pass++){
        moved = false;
        for(let l = 0; l < nl; l++) for(const dir of [1, -1]){
          L[l] += dir * step;
          const e = L[l] < -80 || L[l] > 60 ? Infinity : cost(L).e;
          if(e < cur - 1e-9){ cur = e; moved = true; } else L[l] -= dir * step;
        }
      }
    }
    if(!best || cur < best.e) best = { e: cur, L: Array.from(L) };
  }
  return { g: best.L.map(x => Math.pow(10, x / 10)), r: cost(best.L).r };
}

const targets = JSON.parse(fs.readFileSync(process.argv[2] || path.join(__dirname, 'targets.json'), 'utf8'));
const fitted = {};
for(const id of Object.keys(TEMPLATES)){
  const T0 = TEMPLATES[id], rec = targets[T0.recording];
  if(!rec){ console.log('skip ' + id + ': no recording'); continue; }
  const drv = Object.assign({ gain: 1 }, T0.fitDrivers);
  //Each layer alone at level 0 dB.
  const M = T0.layers.map(L => {
    const one = { id, gain: 0, layers: [Object.assign({}, L, { level: 0 })] };
    return Array.from(octavePowers(render(one, drv)));
  });
  const T = BANDS.map(c => rec.bands[String(c)]);
  const { g, r } = solve(M, T);
  //Levels: 10·log10(g), then re-scaled to render as loud as the recipe it replaces.
  const recipe = { id, name: T0.name, gain: T0.gain, layers: T0.layers.map((L, i) => Object.assign({}, L, { level: +(10 * Math.log10(g[i])).toFixed(1) })) };
  const old = WT.recipeFor(id), want = rmsOf(render(old, drv)), have = rmsOf(render(recipe, drv));
  const shift = 20 * Math.log10(want / have);
  recipe.layers.forEach(L => { L.level = +(L.level + shift).toFixed(1); });
  //Before / after, as band errors against the recording's shape.
  const before = octavePowers(render(old, drv)), after = octavePowers(render(recipe, drv));
  const errs = p => { const d = BANDS.map((c, b) => db(p[b]) - T[b]); const m = d.reduce((a, x) => a + x, 0) / d.length; return d.map(x => x - m); };
  const eb = errs(before), ea = errs(after), rmsE = e => Math.sqrt(e.reduce((a, x) => a + x * x, 0) / e.length);
  console.log('\n== ' + id + ' vs ' + T0.recording + '  (drivers ' + JSON.stringify(T0.fitDrivers) + ')');
  console.log('  band      ' + BANDS.map(b => String(b).padStart(6)).join(''));
  console.log('  before    ' + eb.map(x => x.toFixed(1).padStart(6)).join('') + '   rms ' + rmsE(eb).toFixed(1) + ' dB');
  console.log('  after     ' + ea.map(x => x.toFixed(1).padStart(6)).join('') + '   rms ' + rmsE(ea).toFixed(1) + ' dB');
  console.log('  levels    ' + recipe.layers.map(L => L.id + ' ' + L.level).join(', '));
  fitted[id] = recipe;
}
fs.writeFileSync(path.join(__dirname, 'fitted.json'), JSON.stringify(fitted, null, 1));
console.log('\nwrote fitted.json');
