//recipe-bank.test — the worklet recipe bank (core/worklet/recipe-bank-module + spatializer/RecipeBank).
//
//What it pins:
//  · SAME SOUND: a recipe rendered by the bank's DSP matches the node-graph RecipeVoice it
//    replaces — level and spectral shape, band by band — for water, surf and wind recipes.
//  · it really runs as an AudioWorklet (node-web-audio-api), through the real Engine and adapter.
//  · VIRTUAL: more sources than voices → the loudest render, the rest wait; hysteresis holds.
//  · DIRECT / BUS / HEAD routing, and the direct crossfade releases its output.
//  · THE POINT OF IT: per-voice cost well under the node graph's.

const W = require('node-web-audio-api');
const fs = require('fs'), os = require('os'), path = require('path');
const Echo = require('./load-core');
const { test, eq, ok, approx, done } = require('./_runner');

console.log('recipe bank / worklet');

const S = Echo.core.spatializer, T = Echo.core.thread, TX = Echo.core.texture;
const WT = TX.WaterRecipe, WR = TX.WindRecipe;
const Bank = Echo.core.worklet.recipeBankModule({}).Bank;
const SR = 48000;

//--- helpers -------------------------------------------------------------------------------
function fft(re, im){
  const n = re.length;
  for(let i = 1, j = 0; i < n; i++){
    let bit = n >> 1; for(; j & bit; bit >>= 1) j ^= bit; j ^= bit;
    if(i < j){ [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
  }
  for(let len = 2; len <= n; len <<= 1){
    const a = -2 * Math.PI / len, wr = Math.cos(a), wi = Math.sin(a);
    for(let i = 0; i < n; i += len){
      let cr = 1, ci = 0;
      for(let k = 0; k < len / 2; k++){
        const ur = re[i + k], ui = im[i + k];
        const vr = re[i + k + len / 2] * cr - im[i + k + len / 2] * ci, vi = re[i + k + len / 2] * ci + im[i + k + len / 2] * cr;
        re[i + k] = ur + vr; im[i + k] = ui + vi; re[i + k + len / 2] = ur - vr; im[i + k + len / 2] = ui - vi;
        const t = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = t;
      }
    }
  }
}
//Power in octave bands 63 Hz … 8 kHz, averaged over frames.
const BANDS = [63, 125, 250, 500, 1000, 2000, 4000, 8000];
function bands(x){
  const N = 4096, out = new Float64Array(BANDS.length); let frames = 0;
  for(let s = 0; s + N <= x.length; s += N){
    const re = new Float64Array(N), im = new Float64Array(N);
    for(let i = 0; i < N; i++) re[i] = x[s + i] * (0.5 - 0.5 * Math.cos(2 * Math.PI * i / (N - 1)));
    fft(re, im);
    for(let k = 1; k < N / 2; k++){
      const f = k * SR / N, p = re[k] * re[k] + im[k] * im[k];
      for(let b = 0; b < BANDS.length; b++) if(f >= BANDS[b] / Math.SQRT2 && f < BANDS[b] * Math.SQRT2) out[b] += p;
    }
    frames++;
  }
  for(let b = 0; b < out.length; b++) out[b] /= frames;
  return out;
}
const db = p => 10 * Math.log10(Math.max(p, 1e-30));
function rms(x){ let s = 0; for(let i = 0; i < x.length; i++) s += x[i] * x[i]; return Math.sqrt(s / x.length); }

//The node graph: a RecipeVoice straight into the destination, drivers held.
async function renderNode(recipe, model, drv, sec){
  const ctx = new W.OfflineAudioContext(1, SR * sec, SR);
  const v = new TX.RecipeVoice(ctx, recipe, { destination: ctx.destination, model: model });
  v.update(drv);
  const buf = await ctx.startRendering();
  return buf.getChannelData(0).slice(SR);          //skip the first second (glides settling)
}
//The bank's DSP, same recipe, a voice dead ahead at gain 1 (all of it into bus 0), neutral slot.
function renderBank(recipe, model, drv, sec){
  const b = new Bank(SR, { buses: 16, direct: 0 });
  const L = recipe.layers, specs = [];
  for(const l of L){
    const f = l.flutter, w = l.wobble;
    specs.push({ colour: l.noise || 'white', sharp: f && +f.depth > 0 ? Math.round(Math.max(0, Math.min(1, +f.sharp || 0)) * 10) : -1,
                 wob: !!(w && +w.cents > 0), filter: l.filter || 'bandpass' });
  }
  b.message({ t: 'add', id: 1, head: false, layers: specs });
  const buf = new Float32Array(Bank.HEADER + L.length * Bank.PER_LAYER + 1), t = {};
  buf[0] = 1; buf[1] = 1; buf[2] = 1; buf[3] = 22050; buf[4] = 10; buf[5] = 0; buf[6] = 0; buf[7] = 1; buf[8] = 0; buf[9] = -1; buf[10] = L.length;
  const solo = model.soloing(recipe);
  for(let i = 0, p = 11; i < L.length; i++, p += Bank.PER_LAYER){
    model.targets(L[i], recipe, drv, model.bundle, solo, t);
    buf[p] = t.amp; buf[p + 1] = t.fc; buf[p + 2] = t.q; buf[p + 3] = t.amp * t.depth; buf[p + 4] = t.rate; buf[p + 5] = t.cents; buf[p + 6] = t.wobRate;
  }
  b.message({ t: 'p', buf: buf });
  const n = SR * sec, out = new Float32Array(n), Q = 128;
  const bus = [...Array(16)].map(() => new Float32Array(Q)), rev = new Float32Array(Q), head = [new Float32Array(Q), new Float32Array(Q)];
  for(let s = 0; s < n; s += Q){
    for(const a of bus) a.fill(0); rev.fill(0); head[0].fill(0); head[1].fill(0);
    b.process({ bus, rev, head, direct: null }, Q);
    out.set(bus[0].subarray(0, Math.min(Q, n - s)), s);
  }
  return out.slice(SR);
}

//--- 1. the same sound ---------------------------------------------------------------------
const CASES = [
  ['creek', () => WT.recipeFor('creek'), WT, { v: 1.2, d: 0.3, A: 100, e: 0.6 }],
  ['river', () => WT.recipeFor('river'), WT, { v: 0.8, d: 1.2, A: 400 }],
  ['surf',  () => WT.recipeFor('surf'),  WT, { W: 1, T: 6, S: 0.7, A: 100 }],
  ['wind (grass)', () => WR.recipeFor('grass'), WR, { U: 8, Umean: 8, Ufree: 8 }]
];
//The SHAPE (filters, colours, wobble, levels, the targets) with the random flutter held still:
//deterministic enough for tight bands. The FLUTTER on its own, below, needs a long window —
//surf swells at ~1/6 Hz, so a few seconds hold one swell and two renders of the SAME engine
//differ by ±3 dB (that is what this test measured before it was split).
//EVENT layers (bubbles, plunges) exist only in the bank — the node graph is silent for them by
//design — so the renderer comparisons are over the noise layers only.
//(Round 9: and no CLIP layers — the comparison is of the SYNTHETIC path, which is the fallback.)
function noEvents(recipe){ return Object.assign({}, recipe, { layers: recipe.layers.filter(l => !l.events && !l.clip && !l.clips) }); }
function still(recipe){
  return Object.assign({}, recipe, { layers: noEvents(recipe).layers.map(l => Object.assign({}, l, { flutter: undefined })) });
}
for(const [name, rec, model, drv] of CASES){
  test('same sound as the node graph: ' + name + ' (flutter still; level ±1.5 dB, every octave band with energy ±3 dB)', async () => {
    const recipe = still(rec());
    const a = await renderNode(recipe, model, Object.assign({ gain: 1 }, drv), 7);
    const b = renderBank(recipe, model, Object.assign({ gain: 1 }, drv), 7);
    const la = 20 * Math.log10(rms(a)), lb = 20 * Math.log10(rms(b));
    approx(lb, la, 1.5, 'level ' + lb.toFixed(1) + ' vs node ' + la.toFixed(1) + ' dB');
    const A = bands(a), B = bands(b), peak = Math.max(...A);
    for(let i = 0; i < BANDS.length; i++){
      if(db(A[i]) < db(peak) - 30) continue;             //bands 30 dB under the loudest: noise floor
      approx(db(B[i]), db(A[i]), 3, BANDS[i] + ' Hz band');
    }
  });
}
//The MECHANISM (modulator tables, rate, depth, amp·(1 + depth·m)) is what must match, not surf's
//particular 1/6 Hz swell: at that rate even a minute holds ~10 heavy-tailed swells and two renders
//of the same engine wander ±2 dB. So surf is driven at T = 0.8 s (~1.25 Hz, ~50 swells here).
test('same flutter as the node graph: surf (fast swell) and creek over 40 s (long-run level ±1.5 dB)', async () => {
  const cases = [['creek', CASES[0][1], WT, CASES[0][3]], ['surf', CASES[2][1], WT, Object.assign({}, CASES[2][3], { T: 0.8 })]];
  for(const [name, rec, model, drv] of cases){
    const a = await renderNode(noEvents(rec()), model, Object.assign({ gain: 1 }, drv), 41);
    const b = renderBank(noEvents(rec()), model, Object.assign({ gain: 1 }, drv), 41);
    const la = 20 * Math.log10(rms(a)), lb = 20 * Math.log10(rms(b));
    approx(lb, la, 1.5, name + ' level ' + lb.toFixed(1) + ' vs node ' + la.toFixed(1) + ' dB');
  }
});

//--- 2. routing ----------------------------------------------------------------------------
function quick(b, sec){
  const Q = 128, n = Math.floor(SR * sec / Q);
  const bus = [...Array(16)].map(() => new Float32Array(Q)), rev = new Float32Array(Q), head = [new Float32Array(Q), new Float32Array(Q)];
  const direct = [...Array(4)].map(() => new Float32Array(Q));
  const e = { bus: new Float64Array(16), rev: 0, head: 0, headR: 0, direct: new Float64Array(4) };
  for(let s = 0; s < n; s++){
    for(const a of bus) a.fill(0); for(const a of direct) a.fill(0); rev.fill(0); head[0].fill(0); head[1].fill(0);
    b.process({ bus, rev, head, direct }, Q);
    for(let k = 0; k < 16; k++) for(let j = 0; j < Q; j++) e.bus[k] += bus[k][j] * bus[k][j];
    for(let k = 0; k < 4; k++) for(let j = 0; j < Q; j++) e.direct[k] += direct[k][j] * direct[k][j];
    for(let j = 0; j < Q; j++){ e.rev += rev[j] * rev[j]; e.head += head[0][j] * head[0][j]; e.headR += head[1][j] * head[1][j]; }
  }
  return e;
}
function packet(voices){
  const per = Bank.HEADER + Bank.PER_LAYER, buf = new Float32Array(voices.length * per + 1);
  buf[0] = voices.length;
  voices.forEach((v, i) => {
    const o = 1 + i * per;
    buf.set([v.id, v.gain, 22050, 10, v.send || 0, v.panA || 0, v.wA == null ? 1 : v.wA, v.wB || 0, v.direct == null ? -1 : v.direct, 1,
             0.1, 1000, 1, 0, 1, 0, 0.3], o);
  });
  return buf;
}
const ONE = [{ colour: 'white', sharp: -1, wob: false, filter: 'bandpass' }];

test('bus pan: equal power between the two nearest buses; a send reaches the reverb', () => {
  const b = new Bank(SR, { buses: 16, direct: 4 });
  b.message({ t: 'add', id: 3, layers: ONE });
  b.message({ t: 'p', buf: packet([{ id: 3, gain: 1, panA: 5, wA: Math.cos(Math.PI / 8), wB: Math.sin(Math.PI / 8), send: 0.5 }]) });
  const e = quick(b, 0.5);
  ok(e.bus[5] > 0 && e.bus[6] > 0, 'buses 5 and 6');
  approx(e.bus[6] / e.bus[5], Math.tan(Math.PI / 8) ** 2, 0.02, 'power split');
  ok(e.bus.every((x, k) => k === 5 || k === 6 || x === 0), 'nowhere else');
  ok(e.rev > 0, 'reverb send');
});
test('head-locked: only on the head bus, left and right at the gains sent', () => {
  const b = new Bank(SR, { buses: 16, direct: 4 });
  b.message({ t: 'add', id: 1, layers: ONE });
  b.message({ t: 'p', buf: packet([{ id: 1, gain: 1, direct: Bank.HEAD, wA: 0.8, wB: 0.4 }]) });
  const e = quick(b, 0.3);
  ok(e.head > 0 && e.bus.every(x => x === 0) && e.direct.every(x => x === 0));
  approx(e.headR / e.head, 0.25, 1e-3, 'right / left power');
});
test('a voice that leaves the head moves onto the buses, without a click', () => {
  const b = new Bank(SR, { buses: 16, direct: 4 });
  b.message({ t: 'add', id: 1, layers: ONE });
  b.message({ t: 'p', buf: packet([{ id: 1, gain: 1, direct: Bank.HEAD, wA: 0.7, wB: 0.7 }]) });
  quick(b, 0.3);
  b.message({ t: 'p', buf: packet([{ id: 1, gain: 1, panA: 3 }]) });
  const mid = quick(b, 0.02);
  ok(mid.head > 0 && mid.bus[3] > 0, 'both during the crossfade');
  quick(b, 0.3);
  const e = quick(b, 0.3);
  ok(e.head === 0 && e.bus[3] > 0, 'then the bus alone');
});
test('direct: the voice moves onto its own output, and lets it go after fading off', () => {
  const b = new Bank(SR, { buses: 16, direct: 4 });
  b.message({ t: 'add', id: 1, layers: ONE });
  b.message({ t: 'p', buf: packet([{ id: 1, gain: 1, direct: 2 }]) });
  let e = quick(b, 0.3);
  ok(e.direct[2] > 100 * (e.bus[0] + 1e-12), 'all on direct 2');
  b.message({ t: 'p', buf: packet([{ id: 1, gain: 1, direct: -1 }]) });
  quick(b, 0.3);
  e = quick(b, 0.3);
  eq(e.direct[2], 0, 'released'); ok(e.bus[0] > 0, 'back on the buses');
  eq(b.voices.get(1).direct, -1);
});
test('del fades the voice out and frees it', () => {
  const b = new Bank(SR, { buses: 16 });
  b.message({ t: 'add', id: 9, layers: ONE });
  b.message({ t: 'p', buf: packet([{ id: 9, gain: 1 }]) });
  quick(b, 0.2);
  b.message({ t: 'del', id: 9 });
  quick(b, 0.5);
  eq(b.voices.size, 0);
});

//A swap across the render line must be a crossfade, not a jump (Dante: "do they fade when
//they do swap so it isn't a hard jump?"). Measured on the voice's gain envelope.
function gainAfter(b, id, sec){ quick(b, sec); const V = b.voices.get(id); return V ? V.gain : 0; }
test('swap: demotion fades out over ~0.4 s, promotion fades in over ~0.4 s; a plain spawn is fast', () => {
  const b = new Bank(SR, { buses: 16 });
  b.message({ t: 'add', id: 1, layers: ONE });                       //fresh: the slot's 20 ms
  b.message({ t: 'p', buf: packet([{ id: 1, gain: 1 }]) });
  ok(gainAfter(b, 1, 0.1) > 0.95, 'fresh spawn is up within 0.1 s');
  b.message({ t: 'del', id: 1, fade: 0.4 });                         //demoted to virtual
  const mid = gainAfter(b, 1, 0.1);
  ok(mid > 0.3 && mid < 0.9, 'still fading 0.1 s in (' + mid.toFixed(2) + ')');
  ok(gainAfter(b, 1, 0.5) < 0.05, 'gone by 0.6 s');
  b.message({ t: 'add', id: 2, layers: ONE, fade: 0.4 });            //promoted from virtual
  b.message({ t: 'p', buf: packet([{ id: 2, gain: 1 }]) });
  const up = gainAfter(b, 2, 0.1);
  ok(up > 0.1 && up < 0.7, 'promotion ramps, not pops (' + up.toFixed(2) + ' at 0.1 s)');
  ok(gainAfter(b, 2, 0.4) > 0.9, 'and arrives');
});
test('bank: a record first heard as virtual is PROMOTED with a fade; one rendered at its first pump is not', async () => {
  const r = await rig(0.3, { bankVoices: 1, bankDirect: 0 });
  const B = r.engine.bank, sent = [];
  const post = B.node.port.postMessage.bind(B.node.port);
  B.node.port.postMessage = (m, x) => { sent.push(...m.batch.filter(e => e.t === 'add')); return post(m, x); };
  const d = { kind: 'recipe', model: 'WaterRecipe', recipe: WT.recipeFor('creek'), drivers: { v: 1, d: 0.3, A: 100 } };
  B.add(1, d); B.add(2, d);
  B.records[1].gain = 0.5; B.records[2].gain = 0.1; B.pump(true);
  eq(sent.length, 1); eq(sent[0].id, 1); eq(sent[0].fade, 0, 'fresh: no fade');
  B.records[2].gain = 5; B.pump(true);                              //2 overtakes 1
  const add2 = sent.find(e => e.id === 2);
  ok(add2 && add2.fade >= 0.3, 'promotion fades in (' + (add2 && add2.fade) + ' s)');
});

//NO CLICKS (round 5, Dante: "static that chatters in and out" beside the river). A smooth, low
//voice must never step harder than it does standing still — not when its direct output
//flip-flops between near-ties onto DIFFERENT channels (was 124× the steady step), and not when
//it circles the listener fast enough to cross a bus boundary within one pump (was 60×).
function clickRun(onPump){
  const b = new Bank(SR, { buses: 16, direct: 4 }), Q = 128;
  b.message({ t: 'add', id: 1, layers: [{ colour: 'brown', sharp: -1, wob: false, filter: 'lowpass' }] });
  const bus = [...Array(16)].map(() => new Float32Array(Q)), dir = [...Array(4)].map(() => new Float32Array(Q));
  const rev = new Float32Array(Q), head = [new Float32Array(Q), new Float32Array(Q)];
  const prev = new Float64Array(20); let maxJump = 0;
  for(let blk = 0; blk < SR * 4 / Q; blk++){
    if(blk % 12 === 0){                                                    //a pump: 31 Hz
      const p = new Float32Array(1 + Bank.HEADER + Bank.PER_LAYER);
      p.set([1, 1, 1, 22050, 10, 0, 0, 1, 0, -1, 1, 0.5, 150, 0.7, 0, 1, 0, 0.3]);
      onPump(blk / 12, blk * Q / SR, p);
      b.message({ t: 'p', buf: p });
    }
    for(const a of bus) a.fill(0); for(const a of dir) a.fill(0);
    b.process({ bus, rev, head, direct: dir }, Q);
    const ch = bus.concat(dir);
    for(let c = 0; c < ch.length; c++) for(let j = 0; j < Q; j++){ if(blk > 100) maxJump = Math.max(maxJump, Math.abs(ch[c][j] - prev[c])); prev[c] = ch[c][j]; }
  }
  return maxJump;
}
test('no clicks: direct outputs flip-flopping, and a source circling the listener in 2 s', () => {
  const steady = clickRun(() => {});
  const flip = clickRun((k, t, p) => { p[9] = [0, -1, 1, -1, 2, 0, -1, 3][k % 8]; });
  const circle = clickRun((k, t, p) => {
    const az = (t * Math.PI) % (2 * Math.PI), u = az / (2 * Math.PI / 16), fr = u - Math.floor(u);
    p[6] = Math.floor(u) % 16; p[7] = Math.cos(fr * Math.PI / 2); p[8] = Math.sin(fr * Math.PI / 2);
  });
  ok(flip < 3 * steady, 'flip-flop step ' + flip.toExponential(2) + ' vs steady ' + steady.toExponential(2));
  ok(circle < 3 * steady, 'circling step ' + circle.toExponential(2) + ' vs steady ' + steady.toExponential(2));
});
test('direct hysteresis: a near-tie does not take a held direct panner', async () => {
  const r = await rig(0.2, { bankVoices: 8, bankDirect: 1 });
  const B = r.engine.bank, d = { kind: 'recipe', model: 'WaterRecipe', recipe: WT.recipeFor('creek'), drivers: { v: 1, d: 0.3, A: 100 } };
  B.add(1, d); B.add(2, d);
  B.records[1].gain = 0.5; B.records[2].gain = 0.4; B.pump(true);
  eq(B.records[1].direct, 0, 'the louder holds it');
  B.records[2].gain = 0.6; B.pump(true);
  eq(B.records[1].direct, 0, '+1.6 dB does not take it');
  eq(B.records[2].direct, -1);
});

//--- EVENTS: bubbles and plunges ----------------------------------------------------------
function renderEvents(spec, amp, rate, trigAt, sec){
  const b = new Bank(SR, { buses: 16 }); b.message({ t: 'add', id: 1, layers: [spec] });
  const n = SR * sec, out = new Float32Array(n), Q = 128, bus = [...Array(16)].map(() => new Float32Array(Q)), z = new Float32Array(Q);
  for(let s = 0, k = 0; s < n; s += Q, k++){
    if(k % 12 === 0){ const p = new Float32Array(18); p.set([1, 1, 1, 22050, 10, 0, 0, 1, 0, -1, 1, amp, 1, 1, 0, rate, 0, trigAt ? trigAt(s / SR) : 0]); b.message({ t: 'p', buf: p }); }
    for(const a of bus) a.fill(0); b.process({ bus, rev: z, head: [z, z], direct: null }, Q); out.set(bus[0].subarray(0, Math.min(Q, n - s)), s);
  }
  return out;
}
const kurt = x => { let m2 = 0, m4 = 0; for(const v of x){ m2 += v * v; m4 += v * v * v * v; } m2 /= x.length; m4 /= x.length; return m4 / (m2 * m2); };
function peakHz(x){ let best = 0, bf = 0; const N = 4096; for(let f = 200; f < 6000; f *= 1.01){ let re = 0, im = 0; for(let i = 0; i < N; i++){ const a = 2 * Math.PI * f * i / SR; re += x[i] * Math.cos(a); im += x[i] * Math.sin(a); } const p = re * re + im * im; if(p > best){ best = p; bf = f; } } return bf; }

test('a bubble rings at its Minnaert frequency (3 mm → ~1 kHz)', () => {
  const x = renderEvents({ kind: 'bubbles', ev: { rMin: 0.003, rMax: 0.0030001, chirp: 0 } }, 1, 0, t => t > 0.1 ? 1 : 0, 0.3);
  approx(peakHz(x.subarray(Math.floor(0.1 * SR))), 1000, 60, 'peak');
});
//Dante's question, pinned: "does the creek get that noise texture because the water moves so fast we
//can no longer distinguish the events?" Yes — the SAME bubbles fuse into noise as their rate rises.
test('density fuses events into noise: kurtosis falls toward 3 as the rate rises; power ∝ rate', () => {
  const r = (rate, sec) => renderEvents({ kind: 'bubbles', ev: { rMin: 0.0005, rMax: 0.004, sizeExp: 2, maxLive: 400 } }, 1, rate, null, sec).subarray(SR);
  const sparse = r(10, 8), mid = r(300, 4), dense = r(3000, 4);
  const K = [kurt(sparse), kurt(mid), kurt(dense)];
  ok(K[0] > 50 && K[1] > 6 && K[1] < K[0] && K[2] < 6, 'kurtosis ' + K.map(k => k.toFixed(1)).join(' → '));
  //The power law where the counts are large (~900 vs ~9000 events): at 10/s a few seconds hold only
  //~30 Poisson events, ±18 % in power, and the check flaked about one run in ten.
  const lv = x => 10 * Math.log10(x.reduce((a, v) => a + v * v, 0) / x.length);
  approx(lv(dense) - lv(mid), 10, 1, 'power ∝ rate');
});
test('a plunge per trigger step, no more', () => {
  const x = renderEvents({ kind: 'plunge', ev: { fPlunge: 100, thumpSec: 0.1, splash: 0 } }, 0.5, 0, t => Math.floor(t / 0.5), 2.6);
  let ev = 0, armed = true;
  for(let i = 0; i < x.length; i += 480){ let m = 0; for(let j = i; j < i + 480 && j < x.length; j++) m = Math.max(m, Math.abs(x[j])); if(armed && m > 0.2){ ev++; armed = false; } if(m < 0.1) armed = true; }
  //(Re-arm at 0.1, not 0.02: a plunge's size is random ×0.6–1.4, and the biggest still ring above
  //0.02 half a second later — the detector, not the engine, then missed the next one.)
  eq(ev, 5);
});
test('the node graph is SILENT for event layers (never a noise stand-in)', async () => {
  const recipe = { id: 'e', gain: 0, layers: [{ id: 'b', level: 0, events: { kind: 'bubbles', rate: 200, rMin: 0.001, rMax: 0.003 } }] };
  const a = await renderNode(recipe, WT, { gain: 1 }, 2);
  eq(rms(a), 0);
});
test('WaterRecipe event targets: rate through its own law, the trigger counter passed through', () => {
  const L = { id: 'x', level: 0, events: { kind: 'plunge', rate: 3, rateLaw: { Q: 0.7 }, trigger: 'Sn' } }, R = { id: 'r', gain: 0, layers: [L] }, t = {};
  WT.targets(L, R, { Q: 10, Sn: 7 }, WT.bundle, false, t);
  approx(t.rate, 3 * Math.pow(10, 0.7), 1e-9, 'rate'); eq(t.wobRate, 7, 'trigger');
});

//--- CLIPS: recorded water as a grain walk (round 9) ------------------------------------------
//A clip message as RecipeBank posts it: RMS-normalised PCM, grain/hop in samples, a neighbour table.
function clipMsg(name, pcm, count, k){
  let ss = 0; for(const v of pcm) ss += v * v; const g = 0.25 / Math.sqrt(ss / pcm.length);
  const P = Float32Array.from(pcm, v => v * g), hopN = Math.floor((P.length - 5760) / (count - 1));
  const nb = new Int16Array(count * k), wt = new Uint8Array(count * k).fill(1);
  for(let i = 0; i < count; i++) for(let j = 0; j < k; j++) nb[i * k + j] = (i + 1 + j * 7) % count;
  return { t: 'clip', name, pcm: P, grainN: 5760, hopN: hopN, count, k, nb, wt };
}
function renderClip(msg, amp, sec, rate){
  const b = new Bank(SR, { buses: 16 }); b.message(msg);
  b.message({ t: 'add', id: 1, layers: [{ kind: 'noise', clip: msg.name, colour: 'white', sharp: -1, wob: false, filter: 'none' }] });
  const p = new Float32Array(18); p.set([1, 1, 1, 22050, 10, 0, 0, 1, 0, -1, 1, amp, 1000, 0.7, 0, 1, 0, rate || 1]); b.message({ t: 'p', buf: p });
  const n = SR * sec, out = new Float32Array(n), Q = 128, bus = [...Array(16)].map(() => new Float32Array(Q)), z = new Float32Array(Q);
  for(let s = 0; s < n; s += Q){ for(const a of bus) a.fill(0); b.process({ bus, rev: z, head: [z, z], direct: null }, Q); out.set(bus[0].subarray(0, Math.min(Q, n - s)), s); }
  return out.subarray(SR / 2);
}
test('clip: a grain walk plays the recording at amp × 0.25 RMS, without clicks', () => {
  //A smooth source (brown-ish) so any seam would show as a step.
  const src = new Float32Array(SR * 6); let y = 0; for(let i = 0; i < src.length; i++){ y = 0.995 * y + (Math.random() * 2 - 1) * 0.05; src[i] = y; }
  const x = renderClip(clipMsg('t', src, 80, 4), 0.5, 4);
  approx(20 * Math.log10(rms(x)), 20 * Math.log10(0.5 * 0.25), 1.5, 'level');
  let steady = 0; for(let i = 1; i < src.length; i++) steady = Math.max(steady, Math.abs(src[i] - src[i - 1]));
  steady *= 0.5 * 0.25 / Math.sqrt(src.reduce((a, v) => a + v * v, 0) / src.length);
  let step = 0; for(let i = 1; i < x.length; i++) step = Math.max(step, Math.abs(x[i] - x[i - 1]));
  ok(step < 3 * steady, 'largest step ' + step.toExponential(2) + ' vs the source\'s own ' + steady.toExponential(2));
});
test('clip: before its clip arrives the layer is silent (never noise, never a crash)', () => {
  const b = new Bank(SR, { buses: 16 });
  b.message({ t: 'add', id: 1, layers: [{ kind: 'noise', clip: 'nope', colour: 'white', sharp: -1, wob: false, filter: 'none' }] });
  const p = new Float32Array(18); p.set([1, 1, 1, 22050, 10, 0, 0, 1, 0, -1, 1, 1, 1000, 0.7, 0, 1, 0, 1]); b.message({ t: 'p', buf: p });
  const e = quick(b, 0.3); eq(e.bus.reduce((a, v) => a + v, 0), 0);
});
test('node graph: plays the fallback, never a clip', async () => {
  const R = { id: 'c', gain: 0, layers: [{ id: 'bed', clip: 'creek', filter: 'none', level: 0 },
    { id: 'fb', fallbackOnly: true, noise: 'pink', filter: 'bandpass', fc: 800, q: 0.7, level: -10 }] };
  const a = await renderNode(R, WT, { gain: 1 }, 2);
  ok(rms(a) > 1e-3, 'fallback audible');
  const b = await renderNode({ id: 'c', gain: 0, layers: [R.layers[0]] }, WT, { gain: 1 }, 2);
  eq(rms(b), 0, 'clip alone: silent');
});

//--- 3. the real worklet, the real Engine and adapter ---------------------------------------
globalThis.AudioWorkletNode = W.AudioWorkletNode;
const MOD = path.join(os.tmpdir(), 'echo-bank-test-' + process.pid + '.js');
fs.writeFileSync(MOD, '(' + Echo.core.worklet.recipeBankModule.toString() + ')(globalThis);');
process.on('exit', () => { try { fs.unlinkSync(MOD); } catch(e){} });

async function rig(sec, opts){
  const ctx = new W.OfflineAudioContext(2, SR * sec, SR);
  const engine = S.Engine.create(ctx, Object.assign({ maxVoices: 4, bankModuleUrl: MOD }, opts || {}));
  await engine.bank.whenReady;
  const adapter = new Echo.runtime.adapters.SceneAdapter({ engine, streamer: null, ecotope: null, maxSources: 512 });
  adapter.listenerPos = { x: 0, y: 0, z: 0 }; adapter.listenerFwd = { x: 0, y: 0, z: -1 };
  return { ctx, engine, adapter };
}
function river(key, x, z, A){
  return { key, cls: 'creek', tier: 'near', x, y: 0, z, gain: 1, Q: 1, v: 1.2, e: 0.5, d: 0.3, H: 0, A };
}

test('worklet: a WaterLayer creek renders through the bank — sound out, no pool voice used', async () => {
  const r = await rig(2);
  const w = new Echo.runtime.WaterLayer({ adapter: r.adapter, gain: 1 });
  w.setSources([river('a', 3, -4, 100)]);
  for(let f = 0; f < 3; f++){ w.tick(0.016); r.adapter.update(0.016, null, {}); }
  r.engine.bank.pump(true);
  eq(r.engine.pool.activeCount(), 0, 'pool untouched');
  eq(r.engine.bank.describe().rendered, 1);
  const buf = await r.ctx.startRendering();
  ok(rms(buf.getChannelData(0).slice(SR)) > 1e-4, 'audible');
});

test('virtual: 300 sources, 24 voices — the loudest 24 render; a near-tie does not swap', async () => {
  const r = await rig(0.5, { bankVoices: 24, bankDirect: 4 });
  const w = new Echo.runtime.WaterLayer({ adapter: r.adapter, gain: 1 });
  const src = [];
  for(let i = 0; i < 300; i++){ const a = i * 2 * Math.PI / 300, d = 5 + i * 2; src.push(river('s' + i, Math.sin(a) * d, -Math.cos(a) * d, 100)); }
  w.setSources(src);
  for(let f = 0; f < 3; f++){ w.tick(0.016); r.adapter.update(0.016, null, {}); }
  r.engine.bank.pump(true);
  const B = r.engine.bank, rendered = Object.values(B.records).filter(x => x.rendered);
  eq(rendered.length, 24, 'rendered');
  eq(Object.keys(B.records).length, 300, 'all 300 alive');
  const nearest = new Set(src.slice(0, 24).map(s => r.adapter.live['water:' + s.key].id));
  ok(rendered.every(x => nearest.has(x.id)), 'and they are the 24 nearest');
  eq(B.describe().direct, 4, 'four direct');
  //Source 24 creeps just past source 23: hysteresis keeps the incumbent.
  const id23 = r.adapter.live['water:s23'].id, id24 = r.adapter.live['water:s24'].id;
  B.records[id24].gain = B.records[id23].gain * 1.2;
  B.pump(true);
  ok(B.records[id23].rendered && !B.records[id24].rendered, '+1.6 dB is not enough to swap');
  B.records[id24].gain = B.records[id23].gain * 3;
  B.pump(true);
  ok(B.records[id24].rendered && !B.records[id23].rendered, '+9.5 dB is');
});

test('asking for more than 32 direct panners clamps to 32 instead of breaking the bank', async () => {
  const r = await rig(0.1, { bankDirect: 48 });
  ok(r.engine.bank.ready && !r.engine.bank.failed, 'bank up');
  eq(r.engine.bank.nDirect, 32);
  eq(r.engine.bank.directPanners.length, 32);
});

test('RecipeBank: synthetic fallback while a clip loads, the recording once ready, fallback for good if it fails', async () => {
  const r = await rig(0.2, { bankVoices: 8, bankDirect: 0 });
  const B = r.engine.bank, sent = [];
  const post = B.node.port.postMessage.bind(B.node.port);
  //Copy BEFORE posting: the parameter buffer is transferred to the worklet, which empties it here.
  B.node.port.postMessage = (m, x) => { const pm = m.batch && m.batch.find(e => e.t === 'p'); if(pm) sent.push({ buf: Float32Array.from(pm.buf) }); return post(m, x); };
  B._clips = { creekX: 'loading' };
  const recipe = { id: 'c', gain: 0, layers: [{ id: 'bed', clip: 'creekX', filter: 'none', level: 0 },
    { id: 'fb', fallbackOnly: true, noise: 'pink', filter: 'bandpass', fc: 800, q: 0.7, level: 0 }] };
  B.add(1, { kind: 'recipe', model: 'WaterRecipe', recipe, drivers: {} }); B.records[1].gain = 1;
  const amps = () => { const p = sent[sent.length - 1].buf; return [p[11], p[11 + Bank.PER_LAYER]]; };   //clip layer, fallback layer
  B.pump(true); let [c, f] = amps(); ok(c === 0 && f > 0, 'loading: fallback only (' + c + ', ' + f + ')');
  B._clips.creekX = 'ready'; B.pump(true); [c, f] = amps(); ok(c > 0 && f === 0, 'ready: the recording only');
  B._clips.creekX = 'failed'; B.pump(true); [c, f] = amps(); ok(c === 0 && f > 0, 'failed: fallback for good');
});

test('cost: 128 bank voices render faster than real time, and per voice ≥ 5× cheaper than node voices', async () => {
  async function time(n, bank){
    const ctx = new W.OfflineAudioContext(2, SR * 2, SR);
    const eng = S.Engine.create(ctx, { maxVoices: bank ? 4 : n, bank: bank, bankVoices: 256, bankModuleUrl: MOD });
    if(bank) await eng.bank.whenReady;
    const fps = T.FIELDS_PER_SOURCE, f = new Float32Array(n * fps);
    for(let i = 0; i < n; i++){
      eng.spawnTexture(i, { kind: 'recipe', model: 'WaterRecipe', recipe: WT.recipeFor('creek'), drivers: { v: 1, d: 0.3, A: 100, gain: 1 } });
      const b = i * fps; f[b + T.FIELD.flags] = T.FLAG_ACTIVE | T.FLAG_LOOPING; f[b + T.FIELD.gain] = 0.02;
      f[b + T.FIELD.lpfCutoff] = 12000; f[b + T.FIELD.hpfCutoff] = 10; f[b + T.FIELD.posX] = Math.sin(i) * 5; f[b + T.FIELD.posZ] = Math.cos(i) * 5;
    }
    eng.update(f, n); if(bank) eng.bank.pump(true);
    const t = process.hrtime.bigint(); await ctx.startRendering();
    return Number(process.hrtime.bigint() - t) / 1e6 / 2000;           //fraction of real time
  }
  const b1 = await time(1, true), b128 = await time(128, true);
  const n1 = await time(1, false), n16 = await time(16, false);
  const perBank = (b128 - b1) / 127, perNode = (n16 - n1) / 15;
  console.log('    bank ' + (perBank * 100).toFixed(2) + ' %/voice (+' + (b1 * 100).toFixed(0) + ' % fixed), node ' + (perNode * 100).toFixed(2) + ' %/voice; 128 bank voices ' + (b128 * 100).toFixed(0) + ' %');
  ok(b128 < 1, '128 voices in real time');
  ok(perNode > 5 * perBank, 'per voice ≥ 5× cheaper');
});

//--- LOOP CLIPS and VARIANTS (WaterSounds, 2026-11-21) ---------------------------------------
//A seamless source: a sine with a whole number of periods over the clip, so the wrap is smooth by
//construction and any seam the engine adds shows as a step.
function seamless(sec, hz){ const n = SR * sec, cyc = Math.round(hz * sec), x = new Float32Array(n);
  for(let i = 0; i < n; i++) x[i] = Math.sin(2 * Math.PI * cyc * i / n); return x; }
function norm(x){ let ss = 0; for(const v of x) ss += v * v; const g = 0.25 / Math.sqrt(ss / x.length); return Float32Array.from(x, v => v * g); }
function maxStep(x){ let m = 0; for(let i = 1; i < x.length; i++) m = Math.max(m, Math.abs(x[i] - x[i - 1])); return m; }
function loopBank(names){
  const b = new Bank(SR, { buses: 16 });
  for(const [name, pcm] of names) b.message({ t: 'clip', name, pcm: norm(pcm), loop: true });
  return b;
}
function loopSpec(clip){ return { kind: 'noise', clip, play: 'loop', colour: 'white', sharp: -1, wob: false, filter: 'none' }; }
function loopPacket(amp, mix){
  const p = new Float32Array(1 + Bank.HEADER + Bank.PER_LAYER); p.set([1, 1, 1, 22050, 10, 0, 0, 1, 0, -1, 1, amp, 1000, 0.7, 0, 1, 0, 1, mix || 0]); return p;
}
function renderLoop(b, sec, amp, onBlock){
  b.message({ t: 'p', buf: loopPacket(amp, 0) });
  const n = Math.round(SR * sec), out = new Float32Array(n), Q = 128, bus = [...Array(16)].map(() => new Float32Array(Q)), z = new Float32Array(Q);
  for(let s = 0; s < n; s += Q){ if(onBlock) onBlock(s / SR); for(const a of bus) a.fill(0); b.process({ bus, rev: z, head: [z, z], direct: null }, Q); out.set(bus[0].subarray(0, Math.min(Q, n - s)), s); }
  return out;
}
test('loop clip: played straight through at amp × 0.25 RMS, wrapping without a seam (not a grain walk)', () => {
  const src = seamless(1.5, 220), b = loopBank([['L', src]]);
  b.message({ t: 'add', id: 1, layers: [loopSpec('L')] });
  const x = renderLoop(b, 5, 0.5).subarray(SR);                    //3+ wraps, past the fade-in
  approx(20 * Math.log10(rms(x)), 20 * Math.log10(0.5 * 0.25), 0.5, 'level');
  const own = maxStep(norm(src)) * 0.5;
  ok(maxStep(x) < 1.2 * own, 'largest step ' + maxStep(x).toExponential(2) + ' vs the source\'s own ' + own.toExponential(2));
});
test('loop clip: a VARIANT switch crosses over 2 s at constant level, no gap, no click', () => {
  //Two uncorrelated smooth sources (sines a fifth apart) at the same RMS.
  const b = loopBank([['A', seamless(3, 200)], ['B', seamless(3, 300)]]);
  b.message({ t: 'add', id: 1, layers: [loopSpec('A')] });
  const x = renderLoop(b, 5, 1, t => { if(Math.abs(t - 1.5) < 1e-3) b.message({ t: 'layers', id: 1, layers: [loopSpec('B')] }); });
  const win = SR / 10, lv = [];
  for(let s = SR; s + win <= 4.5 * SR; s += win) lv.push(20 * Math.log10(rms(x.subarray(s, s + win))));
  const ref = 20 * Math.log10(0.25);
  for(const v of lv) approx(v, ref, 1.0, 'window level ' + v.toFixed(2) + ' dB');
  ok(maxStep(x.subarray(SR)) < 1.3 * maxStep(norm(seamless(3, 300))), 'no click');
});
test('BLEND in the worklet: sweeping slot 1 in keeps the level (equal power), no click, and a slot-1 swap crossfades', () => {
  const b = loopBank([['A', seamless(3, 200)], ['B', seamless(3, 300)], ['C', seamless(3, 450)]]);
  b.message({ t: 'add', id: 1, layers: [Object.assign(loopSpec('A'), { clip2: 'B' })] });
  //0 → 1 over 3 s, then (at the far end, slot 0 silent) slot 1 swaps B → C and comes back down
  const mixAt = (t) => t < 1 ? 0 : (t < 4 ? (t - 1) / 3 : 1);
  const x = renderLoop(b, 7, 1, (t) => {
    b.message({ t: 'p', buf: loopPacket(1, mixAt(t)) });
    if(Math.abs(t - 4.5) < 1.5e-3) b.message({ t: 'layers', id: 1, layers: [Object.assign(loopSpec('A'), { clip2: 'C' })] });
  });
  const win = SR / 10, ref = 20 * Math.log10(0.25);
  for(let s0 = SR; s0 + win <= 6.8 * SR; s0 += win){
    const v = 20 * Math.log10(rms(x.subarray(s0, s0 + win)));
    approx(v, ref, 1.0, 'window at ' + (s0 / SR).toFixed(1) + ' s: ' + v.toFixed(2) + ' dB');
  }
  ok(maxStep(x.subarray(SR)) < 1.3 * maxStep(norm(seamless(3, 450))), 'no click');
  //and it really is the mix: at 2.5 s (m = ½) both tones are there
  const seg = x.subarray(Math.round(2.4 * SR), Math.round(2.6 * SR));
  const tone = (hz) => { let re = 0, im = 0; for(let i = 0; i < seg.length; i++){ re += seg[i] * Math.cos(2 * Math.PI * hz * i / SR); im += seg[i] * Math.sin(2 * Math.PI * hz * i / SR); } return Math.hypot(re, im) / seg.length; };
  ok(tone(200) > 0.05 && tone(300) > 0.05, 'halfway: both recordings sound (' + tone(200).toFixed(3) + ', ' + tone(300).toFixed(3) + ')');
});
test('RecipeBank.loopSeam: trims encoder priming/padding and the wrap stays smooth', () => {
  const RB = S.RecipeBank, body = norm(seamless(2, 150)), pad = new Float32Array(SR * 2 + 2048);
  pad.set(body, 1024);                                              //AAC-like: silence at both ends
  const out = RB.loopSeam(pad, SR);
  approx(out.length, body.length - Math.round(0.05 * SR), 4, 'length: body minus the 50 ms fold');
  const wrap = Math.abs(out[0] - out[out.length - 1]);
  ok(wrap < 1.5 * maxStep(body), 'wrap step ' + wrap.toExponential(2));
});
test('RecipeBank variants: nearest by drivers (log distance), hysteresis, and it waits for the load', async () => {
  const r = await rig(0.1, { bankVoices: 8, bankDirect: 0 });
  const B = r.engine.bank;
  B._clips = { a: 'ready', b: 'loading' };
  const L = { id: 'bed', blend: false, clips: [{ name: 'a', at: { W: 0.01 } }, { name: 'b', at: { W: 0.1 } }], select: { W: 1 }, play: 'loop', filter: 'none', level: 0 };
  B.add(1, { kind: 'recipe', model: 'WaterRecipe', recipe: { id: 'x', gain: 0, layers: [L] }, drivers: { W: 0.012 } });
  const rec = B.records[1];
  eq(B._variant(rec, L, 0).a, 'a', 'near a');
  rec.desc.drivers.W = 0.035;                                       //a hair nearer b (√(0.01·0.1) = 0.0316)
  eq(B._variant(rec, L, 0).a, 'a', 'hysteresis: stays on a');
  rec.desc.drivers.W = 0.08;
  eq(B._variant(rec, L, 0).a, 'a', 'b wanted but still loading: stays on a');
  B._clips.b = 'ready';
  eq(B._variant(rec, L, 0).a, 'b', 'b loaded: switches');
  eq(B._layerSpecs(rec).specs[0].play, 'loop', 'spec carries play: loop');
});
test('RecipeBank BLEND: the two nearest, equal power by distance, slots kept by identity', async () => {
  const r = await rig(0.1, { bankVoices: 8, bankDirect: 0 });
  const B = r.engine.bank;
  B._clips = { a: 'ready', b: 'ready', c: 'ready' };
  const L = { id: 'bed', clips: [{ name: 'a', at: { v: 0.5 } }, { name: 'b', at: { v: 1 } }, { name: 'c', at: { v: 2 } }], select: { v: 1 }, play: 'loop', filter: 'none', level: 0 };
  B.add(1, { kind: 'recipe', model: 'WaterRecipe', recipe: { id: 'x', gain: 0, layers: [L] }, drivers: { v: 0.5 } });
  const rec = B.records[1], at = (v) => { rec.desc.drivers.v = v; return B._variant(rec, L, 0); };
  let o = at(0.5);
  eq(o.a, 'a'); approx(o.m, 0, 1e-3, 'at a recording: only it');
  o = at(Math.SQRT1_2);                                             //halfway (log) from a to b
  eq(o.a + o.b, 'ab'); approx(o.m, 0.5, 1e-3, 'halfway: an even share');
  let last = o.m, mono = true;
  for(let v = 0.72; v <= 0.999; v += 0.02){ o = at(v); if(o.a !== 'a' || o.b !== 'b' || o.m < last - 1e-9) mono = false; last = o.m; }
  ok(mono && last > 0.9, 'toward b: b\'s share grows smoothly, slots unchanged (' + last.toFixed(3) + ')');
  o = at(1.3);
  eq(o.b, 'b', 'past b: b keeps the slot it had…');
  eq(o.a, 'c', '…and the slot a left (at ~zero weight) takes c');
  ok(o.m > 0.5, 'b still the larger share near b (' + o.m.toFixed(3) + ')');
  B._clips.c = 'loading';
  o = at(1.6);
  approx(o.m, 1, 1e-9, 'c still loading: b alone');
  const sp = B._layerSpecs(rec).specs[0];
  ok(sp.clip && sp.clip2, 'the spec carries both slots');
});
test('RecipeBank: decoded loop clips nobody plays are evicted beyond the cap', async () => {
  const r = await rig(0.1, { bankVoices: 8, bankDirect: 0 });
  const B = r.engine.bank, sent = [], post = B.node.port.postMessage.bind(B.node.port), now = B.ctx.currentTime;
  B.node.port.postMessage = (m, x) => { if(m.t === 'unclip') sent.push(m.name); return post(m, x); };
  B._clips = {}; B._clipUse = {};
  for(let i = 0; i < 11; i++){ B._clips['c' + i] = 'ready'; B._clipUse['c' + i] = i < 9 ? now - 100 + i : now; }
  B._evictClips();
  eq(Object.keys(B._clips).length, 8, '8 kept');
  eq(sent.sort().join(','), 'c0,c1,c2', 'the three idlest go');
});
test('shipped clip variants: every name is in assets/water/water-clips.json (when the assets are built)', () => {
  const man = path.resolve(__dirname, '../../../assets/water/water-clips.json');
  if(!fs.existsSync(man)){ ok(true, 'assets not built'); return; }
  const M = JSON.parse(fs.readFileSync(man, 'utf8')), C = Echo.core.texture.WS_CLIPS;
  let n = 0;
  for(const set of Object.values(C)) for(const v of set){ ok(M.clips[v.name] && M.clips[v.name].loop, v.name + ' in the manifest, as a loop'); n++; }
  ok(n >= 8, n + ' variants');
});

done();
