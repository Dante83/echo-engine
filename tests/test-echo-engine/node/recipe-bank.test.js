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
  for(let i = 0, p = 11; i < L.length; i++, p += 7){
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
function still(recipe){
  return Object.assign({}, recipe, { layers: recipe.layers.map(l => Object.assign({}, l, { flutter: undefined })) });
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
    const a = await renderNode(rec(), model, Object.assign({ gain: 1 }, drv), 41);
    const b = renderBank(rec(), model, Object.assign({ gain: 1 }, drv), 41);
    const la = 20 * Math.log10(rms(a)), lb = 20 * Math.log10(rms(b));
    approx(lb, la, 1.5, name + ' level ' + lb.toFixed(1) + ' vs node ' + la.toFixed(1) + ' dB');
  }
});

//--- 2. routing ----------------------------------------------------------------------------
function quick(b, sec){
  const Q = 128, n = Math.floor(SR * sec / Q);
  const bus = [...Array(16)].map(() => new Float32Array(Q)), rev = new Float32Array(Q), head = [new Float32Array(Q), new Float32Array(Q)];
  const direct = [...Array(4)].map(() => new Float32Array(Q));
  const e = { bus: new Float64Array(16), rev: 0, head: 0, direct: new Float64Array(4) };
  for(let s = 0; s < n; s++){
    for(const a of bus) a.fill(0); for(const a of direct) a.fill(0); rev.fill(0); head[0].fill(0); head[1].fill(0);
    b.process({ bus, rev, head, direct }, Q);
    for(let k = 0; k < 16; k++) for(let j = 0; j < Q; j++) e.bus[k] += bus[k][j] * bus[k][j];
    for(let k = 0; k < 4; k++) for(let j = 0; j < Q; j++) e.direct[k] += direct[k][j] * direct[k][j];
    for(let j = 0; j < Q; j++){ e.rev += rev[j] * rev[j]; e.head += head[0][j] * head[0][j]; }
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
test('head-locked: centred on the head bus, never a direction', () => {
  const b = new Bank(SR, { buses: 16, direct: 4 });
  b.message({ t: 'add', id: 1, head: true, layers: ONE });
  b.message({ t: 'p', buf: packet([{ id: 1, gain: 1 }]) });
  const e = quick(b, 0.3);
  ok(e.head > 0 && e.bus.every(x => x === 0) && e.direct.every(x => x === 0));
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

done();
