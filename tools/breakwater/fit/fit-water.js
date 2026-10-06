//breakwater/fit/fit-water.js — fit the FUSED water recipes' spectra to recordings.
//
//⚠ HISTORY (2026-10-05). The templates below carry round 8's EVENT layers (bubbles, plunges, sparkle,
//spray) and a TEXTURE term. Statistically they matched the recordings; BY EAR they failed ("boiling
//grease", "BAM BAM BAM") and were rolled back. The shipped creek/river/rapids/fall are round 6's fits
//(echo f20f0a0); only `underwater` from this version shipped. Matching statistics was not enough —
//listen in breakwater (with Reference) before writing anything: write-recipes.js only writes named ids.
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
//2.5 Hz × 0.45: octave envelopes co-vary at 0.27 / 0.26 / 0.23 (recording 0.36 / 0.34 / 0.24). At 0.5 Hz the swell was
//too slow and too deep (0.155 in the < 1 Hz range against the recording's 0.064).
const SWELL = { rate: 2.5, depth: 0.45, sharp: 0.2, group: 'swell' };
const TEMPLATES = {
  creek: { name: 'Stream', gain: -6, fitDrivers: { v: 1, d: 0.3, A: 100, e: 0.5 }, recording: 'creek', layers: [
    { id: 'body', noise: 'brown', filter: 'lowpass', fc: 200, q: 0.7, amp: { A: 0.5, d: 1.5, v: 0.5 }, pitch: { d: -0.2 }, onset: { on: 'd', at: 0.25, width: 0.3 } },
    P(300, 1, { id: 'gurgle', amp: { A: 0.5, d: 1, v: 0.8 }, pitch: { d: -0.2 }, flutter: { rate: 2.5, depth: 0.5, sharp: 0.3 } }),
    P(700, 0.8, { id: 'low', amp: { A: 0.5, d: 0.7, v: 1.1 }, pitch: { d: -0.1 }, flutter: { rate: 0.8, depth: 0.3, sharp: 0 } }),
    P(1500, 0.7, { id: 'rush', amp: { A: 0.5, d: 0.5, v: 1.5 }, pitch: { v: 0.15, d: -0.1 }, flutter: { rate: 0.6, depth: 0.2, sharp: 0 } }),
    P(3500, 0.8, { id: 'air', amp: { A: 0.5, d: 0.3, v: 1.7 }, pitch: { v: 0.1 }, flutter: { rate: 0.5, depth: 0.2, sharp: 0 } }),
    //(No 'top' noise band: a fit by SHAPE gave the 8 kHz octave to it and hid the bubbles —
    //kurtosis 3.0 there against the recording's 12.7. The sparkle carries the top alone.)
    //EVENTS: the smallest bubbles still pop out on top of a creek (recording: kurtosis 12.8 at 8 kHz).
    //Rate grows with the noisy area and the speed; each pop's loudness only with speed.
    //(Round 8: down from 0.25–0.9 mm — the recording's events sit at 3–6 kHz, 1/6-octave kurtosis 9.3
    //there against 3.7 with the higher sparkle.)
    { id: 'sparkle', events: { kind: 'bubbles', rate: 140, rateLaw: { A: 1, v: 1.5 }, rMin: 0.0004, rMax: 0.0012, sizeExp: 2.2, maxLive: 96 },
      amp: { v: 0.5 }, pitch: { d: -0.1 } }
  ]},
  trickle: { name: 'Trickle', gain: -6, fitDrivers: { v: 0.6, d: 0.04, A: 100, e: 0.8 }, recording: 'trickle', layers: [
    //A trickle is EVENTS (recording: kurtosis 24–216 in every band, ~10–15 a second): water
    //finding its way over stones, each drop and pocket of air ringing on its own. Mostly 1–2 kHz.
    { id: 'drops', events: { kind: 'bubbles', rate: 15, rateLaw: { A: 1, v: 1 }, rMin: 0.001, rMax: 0.012, sizeExp: 1.5, chirp: 0.12, maxLive: 48 },
      amp: { v: 0.5 }, pitch: { d: -0.1 } },
    { id: 'fine', events: { kind: 'bubbles', rate: 80, rateLaw: { A: 1, v: 1.2 }, rMin: 0.0004, rMax: 0.0015, sizeExp: 2, maxLive: 64 },
      amp: { v: 0.5 } },
    P(1200, 0.8, { id: 'flow', amp: { A: 0.5, d: 0.5, v: 1 }, pitch: { d: -0.15, v: 0.15 }, flutter: { rate: 0.8, depth: 0.3, sharp: 0 } }),
    P(400, 1, { id: 'under', amp: { A: 0.5, d: 0.8, v: 0.5 } })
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
    Wn(2500, 0.8, { id: 'air', amp: { A: 0.5, v: 1.8, e: 1.2 }, onset: { on: 'e', at: 0.4, width: 0.3 } }),
    //SPRAY: droplets and small bubbles over broken water — the rapids recording has events at 3–6 kHz
    //(1/6-octave kurtosis 7.8; the fused recipe had 3.2).
    { id: 'spray', events: { kind: 'bubbles', rate: 60, rateLaw: { A: 1, v: 1.5, e: 1 }, rMin: 0.0004, rMax: 0.0011, sizeExp: 2.2, maxLive: 96 },
      amp: { v: 0.5 }, onset: { on: 'e', at: 0.4, width: 0.3 } },
    //PLUNGES in BIG rapids only (Dante: "even in rapids if they're large enough"): holes and
    //hydraulics swallowing water. Off below ~0.8 m (the recording, and sholes, have none).
    { id: 'plunge', level: -14, events: { kind: 'plunge', rate: 0.8, rateLaw: { A: 0.5, v: 1, d: 1 }, fPlunge: 110, thumpSec: 0.3, drop: 0.35, splash: 0.6, splashFc: 1100, splashSec: 0.2, swarm: 6, maxLive: 48 },
      amp: { d: 0.5 }, pitch: { d: -0.2 }, onset: { on: 'd', at: 0.8, width: 0.4 } }
  ]},
  fall: { name: 'Waterfall', gain: -8, fitDrivers: { Q: 30, H: 15 }, recording: 'fall', layers: [
    //ONE SWELL across the fall's whole spectrum (flutter group 'swell': the same stream on every
    //layer). The recording's octaves co-vary at 0.36; independent layers gave 0.0 — a flat wash, "small".
    { id: 'thunder', noise: 'brown', filter: 'lowpass', fc: 90, q: 0.7, amp: { Q: 0.5, H: 0.5 }, pitch: { H: -0.15 }, flutter: SWELL },
    P(130, 0.7, { id: 'low', amp: { Q: 0.5, H: 0.5 }, pitch: { H: -0.15 }, flutter: SWELL }),
    P(300, 0.6, { id: 'roar', amp: { Q: 0.5, H: 0.5 }, pitch: { Q: -0.1, H: -0.2 }, flutter: SWELL }),
    P(800, 0.6, { id: 'body', amp: { Q: 0.45, H: 0.5 }, pitch: { H: -0.1 }, flutter: SWELL }),
    P(2200, 0.7, { id: 'upper', amp: { Q: 0.4, H: 0.6 }, flutter: SWELL }),
    { id: 'air', noise: 'pink', filter: 'highpass', fc: 6000, q: 0.5, amp: { Q: 0.4, H: 0.7 } },
    //THE PLUNGE (Dante): water slamming into the pool and dragging air down — buckets of it. A
    //small fall is a few a second you can count; Spokane's are fused (rate ∝ Q^0.7·H^0.3: ~3/s
    //at 1 m³/s over 5 m, ~40/s at its 30 m³/s over 15 m).
    { id: 'plunge', events: { kind: 'plunge', rate: 3, rateLaw: { Q: 0.7, H: 0.3 }, fPlunge: 80, thumpSec: 0.35, drop: 0.4, splash: 0.6, splashFc: 1000, splashQ: 0.7, splashSec: 0.25, swarm: 4, maxLive: 96 },
      amp: { H: 0.25 }, pitch: { H: -0.15 } }
  ]},
  //Underwater is flat 63–250 Hz and then a CLIFF (−19 dB/oct): a resonant WHITE lowpass (flat
  //below its corner, the Q-in-dB peak holding 250 up) carries it; a brown sub under it, and a
  //faint band where the bubbles will go (events, later).
  underwater: { name: 'Under the surface', gain: 0, fitDrivers: {}, recording: 'underwater', layers: [
    { id: 'drone', noise: 'white', filter: 'lowpass', fc: 270, q: 4 },
    { id: 'sub', noise: 'brown', filter: 'lowpass', fc: 60, q: 0.7 },
    { id: 'press', noise: 'pink', filter: 'lowpass', fc: 180, q: 1, flutter: { rate: 0.3, depth: 0.3, sharp: 0 } },
    //Bubbles, as EVENTS (a real bubble is a decaying tone; the noise version whistled, then read as
    //wind): sparse, 0.5–3 kHz, chirping up as they rise (recording: kurtosis 30 at 2–4 kHz).
    //Bigger and lower than the surface's (375 Hz–2 kHz): tiny high ones were isolated spikes.
    { id: 'bubbles', events: { kind: 'bubbles', rate: 12, rMin: 0.0015, rMax: 0.008, sizeExp: 1.5, chirp: 0.25, maxLive: 32 } },
    //A faint floor above 1 kHz: without it the bubbles were the ONLY sound up there, isolated
    //spikes (kurtosis in the thousands vs the recording's 10–30).
    P(1800, 0.8, { id: 'trace' })
  ]},
  //A LAKE'S EDGE (vs the lake-shore recording: slaps ~1 a second, nothing under 250 Hz). Each lap
  //is a small, HIGH plunge — a slap, a short splash, a few bubbles — on the wave clock's crests
  //(trigger Sn); a faint bed of chop under it.
  //fitFrom: the lake-shore recording is HIGH-PASSED (−50 dB at 63–125 Hz: a mic filter, not the
  //water), so its shape is fitted from 250 Hz up.
  lap: { name: 'Lapping on a lake shore', gain: 0, fitDrivers: { W: 0.02, T: 0.6, A: 20, S: 0.5 }, recording: 'lake_shore', fitTrigger: 1, fitFrom: 250, layers: [
    { id: 'slap', events: { kind: 'plunge', trigger: 'Sn', fPlunge: 450, thumpSec: 0.04, drop: 0.3, thump: 0.5, splash: 1, splashFc: 1300, splashQ: 1.2, splashSec: 0.07, swarm: 5, swarmRMin: 0.0006, swarmRMax: 0.003, maxLive: 48 },
      amp: { A: 0.5, W: 0.5 }, pitch: { W: -0.1 } },
    //(No continuous 'chop' bubbles: on a lake shore the chop IS the slaps; a steady layer under them
    //smoothed the recording's kurtosis of 16–28 down to ~4.)
    //WHITE, not pink: a pink bed's skirt put the 63–125 Hz octaves 18 dB over a lake shore,
    //which has almost nothing under 250 Hz.
    Wn(900, 1.2, { id: 'bed', amp: { A: 0.5, W: 0.4 }, flutter: { rate: 0.5, depth: 0.3, sharp: 0 } })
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
const spec = L => { const f = L.flutter, w = L.wobble, E = L.events;
  if(E){ const ev = Object.assign({}, E); delete ev.kind; delete ev.rate; delete ev.rateLaw; delete ev.trigger;
         return { kind: E.kind === 'plunge' ? 'plunge' : 'bubbles', ev, colour: 'white', sharp: -1, wob: false, filter: 'none' }; }
  return { colour: L.noise || 'white', sharp: f && +f.depth > 0 ? Math.round(Math.max(0, Math.min(1, +f.sharp || 0)) * 10) : -1, wob: !!(w && +w.cents > 0), filter: L.filter || 'bandpass', group: f && +f.depth > 0 && f.group ? f.group : undefined }; };
//Kurtosis per octave band, the texture check (FFT bandpass over the whole render).
function kurtosisBands(x){
  let N = 1; while(N < x.length) N <<= 1; N >>= 1;
  const re0 = new Float64Array(N), im0 = new Float64Array(N); for(let i = 0; i < N; i++) re0[i] = x[i];
  fft(re0, im0);
  return BANDS.map(c => {
    const re = Float64Array.from(re0), im = Float64Array.from(im0);
    for(let k = 0; k < N; k++){ const f = (k <= N / 2 ? k : N - k) * SR / N; if(f < c / Math.SQRT2 || f >= c * Math.SQRT2){ re[k] = 0; im[k] = 0; } }
    for(let k = 0; k < N; k++) im[k] = -im[k];
    fft(re, im);
    let m2 = 0, m4 = 0; for(let i = 0; i < N; i++){ const v = re[i] / N; m2 += v * v; m4 += v * v * v * v; }
    m2 /= N; m4 /= N; return m4 / (m2 * m2 + 1e-60);
  });
}

//Render `recipe` through the bank DSP: dead ahead, gain 1, neutral slot, held drivers.
//`trigPerSec`: step the trigger driver (Sn) this often, for layers that fire on crests.
function render(recipe, drv, trigPerSec){
  const b = new Bank(SR, { buses: 16 }), L = recipe.layers, t = {};
  b.message({ t: 'add', id: 1, layers: L.map(spec) });
  const buf = new Float32Array(1 + Bank.HEADER + L.length * Bank.PER_LAYER);
  buf.set([1, 1, 1, 22050, 10, 0, 0, 1, 0, -1, L.length]);
  const solo = WT.soloing(recipe);
  L.forEach((l, i) => { WT.targets(l, recipe, drv, WT.bundle, solo, t); buf.set([t.amp, t.fc, t.q, t.amp * t.depth, t.rate, t.cents, t.wobRate], 11 + i * 7); });
  b.message({ t: 'p', buf });
  const n = SR * SEC, out = new Float32Array(n), Q = 128;
  const bus = [...Array(16)].map(() => new Float32Array(Q)), rev = new Float32Array(Q), head = [new Float32Array(Q), new Float32Array(Q)];
  //Crests one at a time, each 0.6–1.4 periods after the last. (⚠ A jitter re-drawn every block
  //made the counter wobble up and down and fire dozens of slaps a second.)
  let tr = 0, nextAt = trigPerSec > 0 ? (0.6 + 0.8 * Math.random()) / trigPerSec : Infinity;
  for(let s = 0; s < n; s += Q){
    if(s / SR >= nextAt){
      tr++; nextAt += (0.6 + 0.8 * Math.random()) / trigPerSec;
      L.forEach((l, i) => { if(l.events && l.events.trigger) buf[11 + i * 7 + 6] = tr; });
      b.message({ t: 'p', buf: Float32Array.from(buf) });
    }
    for(const a of bus) a.fill(0); b.process({ bus, rev, head, direct: null }, Q); out.set(bus[0].subarray(0, Math.min(Q, n - s)), s);
  }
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
//TEXTURE WEIGHT: a factor of 2 in (kurtosis − 2) costs as much as 3 dB of shape error. Without a
//texture term the search is indifferent between noise and events filling a band — and always
//picked noise (the creek's sparkle and the underwater bubbles fitted to nothing).
const TEX_DB_PER_OCTAVE = 3;
//M: layer × band powers; K: layer × band kurtosis (each layer's own, level-independent); T:
//target band dB; KT: target band kurtosis (null = no texture term for that band). Free offset c.
//Mix kurtosis: fourth cumulants add, so K_b = 3 + Σ_l (K_lb − 3)·p_lb² / (Σ_l p_lb)².
function solve(M, T, K, KT){
  const nl = M.length, nb = T.length;
  const cost = L => {
    const d = new Float64Array(nb), P = new Float64Array(nb), C4 = new Float64Array(nb);
    for(let b = 0; b < nb; b++){
      let s = 0, c4 = 0;
      for(let l = 0; l < nl; l++){ const p = Math.pow(10, L[l] / 10) * M[l][b]; s += p; c4 += (K ? K[l][b] - 3 : 0) * p * p; }
      P[b] = s; C4[b] = c4; d[b] = db(s) - T[b];
    }
    let c = 0; for(let b = 0; b < nb; b++) c += d[b]; c /= nb;
    let e = 0; for(let b = 0; b < nb; b++){ d[b] -= c; e += d[b] * d[b]; }
    if(K && KT) for(let b = 0; b < nb; b++){
      if(KT[b] == null) continue;
      const kb = 3 + C4[b] / (P[b] * P[b] + 1e-60);
      const r = TEX_DB_PER_OCTAVE * Math.log2(Math.max(kb - 2, 0.05) / Math.max(KT[b] - 2, 0.05));
      e += r * r;
    }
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
  const solo = T0.layers.map(L => render({ id, gain: 0, layers: [Object.assign({}, L, { level: 0 })] }, drv, T0.fitTrigger));
  const M = solo.map(x => Array.from(octavePowers(x)));
  const KM = solo.map(x => kurtosisBands(x));
  //A layer silent at the fit drivers (rapids' deep-water plunge) cannot be fitted: it keeps its
  //template level and stays out of the search.
  const fitIdx = M.map((m, i) => m.reduce((a, x) => a + x, 0) > 1e-20 ? i : -1).filter(i => i >= 0);
  //Bands fitted: all, or from fitFrom up. Texture targets only where the band is within 25 dB of
  //the recording's loudest (kurtosis of a band at the noise floor means nothing).
  const bi = BANDS.map((c, b) => b).filter(b => !(T0.fitFrom > BANDS[b]));
  const T = bi.map(b => rec.bands[String(BANDS[b])]), top = Math.max(...T);
  const KT = bi.map((b, k) => T[k] > top - 25 ? rec.kurtosis[String(BANDS[b])] : null);
  const sol = solve(fitIdx.map(i => bi.map(b => M[i][b])), T, fitIdx.map(i => bi.map(b => KM[i][b])), KT), g = T0.layers.map(() => null);
  fitIdx.forEach((i, k) => { g[i] = sol.g[k]; });
  //Levels: 10·log10(g), then re-scaled to render as loud as the recipe it replaces.
  const recipe = { id, name: T0.name, gain: T0.gain, layers: T0.layers.map((L, i) => Object.assign({}, L, { level: g[i] === null ? (L.level || -20) : +(10 * Math.log10(g[i])).toFixed(1) })) };
  const old = WT.recipeFor(id), want = rmsOf(render(old, drv, T0.fitTrigger)), have = rmsOf(render(recipe, drv, T0.fitTrigger));
  const shift = 20 * Math.log10(want / have);
  recipe.layers.forEach((L, i) => { if(g[i] !== null) L.level = +(L.level + shift).toFixed(1); });
  //Before / after, as band errors against the recording's shape.
  const ra = render(recipe, drv, T0.fitTrigger);
  const before = octavePowers(render(old, drv, T0.fitTrigger)), after = octavePowers(ra);
  const Tall = BANDS.map(c => rec.bands[String(c)]);
  const errs = p => { const d = BANDS.map((c, b) => db(p[b]) - Tall[b]); const used = d.filter((x, b) => !(T0.fitFrom > BANDS[b]));
    const m = used.reduce((a, x) => a + x, 0) / used.length; return d.map(x => x - m); };
  const eb = errs(before), ea = errs(after);
  const rmsE = e => { const u = e.filter((x, b) => !(T0.fitFrom > BANDS[b])); return Math.sqrt(u.reduce((a, x) => a + x * x, 0) / u.length); };
  console.log('\n== ' + id + ' vs ' + T0.recording + '  (drivers ' + JSON.stringify(T0.fitDrivers) + ')');
  console.log('  band      ' + BANDS.map(b => String(b).padStart(6)).join(''));
  console.log('  before    ' + eb.map(x => x.toFixed(1).padStart(6)).join('') + '   rms ' + rmsE(eb).toFixed(1) + ' dB');
  console.log('  after     ' + ea.map(x => x.toFixed(1).padStart(6)).join('') + '   rms ' + rmsE(ea).toFixed(1) + ' dB');
  console.log('  levels    ' + recipe.layers.map(L => L.id + ' ' + L.level).join(', '));
  //Texture, not just shape: kurtosis by band (3 = fused noise; far above = separate events).
  const K = kurtosisBands(ra);
  console.log('  kurtosis  recording ' + BANDS.map(c => String(rec.kurtosis[String(c)]).padStart(6)).join(''));
  console.log('            fitted    ' + K.map(k => k.toFixed(1).padStart(6)).join(''));
  recipe._fit = { recording: T0.recording, drivers: T0.fitDrivers, from: T0.fitFrom || 63, before: +rmsE(eb).toFixed(1), after: +rmsE(ea).toFixed(1) };
  fitted[id] = recipe;
}
fs.writeFileSync(path.join(__dirname, 'fitted.json'), JSON.stringify(fitted, null, 1));
console.log('\nwrote fitted.json');
