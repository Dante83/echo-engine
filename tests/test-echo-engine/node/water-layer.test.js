//water-layer.test — the water model's laws, the splash synth, and THE PLUMBING.
//
//As with wind, the failure that actually happens is a feature silently switched off: a
//descriptor that never reaches a speaker, a medium that is set and never applied. So the
//plumbing tier renders REAL AUDIO through the REAL adapter.update() — the path echo-soundscape
//runs — and asserts samples come out, and that the underwater medium really changes the slots.

const { OfflineAudioContext } = require('node-web-audio-api');
const Echo = require('./load-core');
const { test, eq, ok, approx, done } = require('./_runner');

console.log('water layer / model + plumbing');

const SR = 44100;
const S = Echo.core.spatializer;
const RA = Echo.runtime.adapters;
const T = Echo.core.thread;
const WT = Echo.core.texture.WaterRecipe;
const SP = Echo.core.texture.WaterSplash;
const WaterLayer = Echo.runtime.WaterLayer;

//A source of exactly the shape a-faraway-land's getWaterSourcesAt returns.
function src(over){
  return Object.assign({ key: 'c:river:s2r1', cls: 'river', tier: 'cluster',
    x: 12, y: 0, z: 0, gain: 1, Q: 4, v: 1.2, e: 0.2, H: 0, A: 300 }, over || {});
}

function rig(ctx){
  const engine = S.Engine.create(ctx, { maxVoices: 12, masterGain: 1 });
  const adapter = new RA.SceneAdapter({ engine, streamer: null, ecotope: null, maxSources: 12 });
  adapter.listenerPos = { x: 0, y: 0, z: 0 };
  adapter.listenerFwd = { x: 0, y: 0, z: -1 };
  //Splashes and the waterline are OFF by default since round 4; the plumbing tests below
  //exercise them, so the rig opts in (the defaults have their own test).
  const water = new WaterLayer({ adapter, gain: 1, splashes: true, line: true });
  return { engine, adapter, water };
}

const WINDOW_S = 0.3;
function rms(buf){
  let s = 0, n = 0;
  for(let ch = 0; ch < buf.numberOfChannels; ch++){
    const d = buf.getChannelData(ch), m = Math.min(d.length, Math.floor(WINDOW_S * SR));
    for(let i = 0; i < m; i++){ s += d[i] * d[i]; n++; }
  }
  return Math.sqrt(s / Math.max(n, 1));
}

//Drive frames through the real adapter.update(), as echo-soundscape's tick does.
async function render(perFrame, frames){
  const ctx = new OfflineAudioContext(2, Math.floor(SR * WINDOW_S), SR);
  const r = rig(ctx);
  for(let f = 0; f < (frames || 10); f++){
    perFrame(r, f, ctx);
    r.adapter.update(0.016, null, {});
  }
  r.buf = await ctx.startRendering();
  return r;
}

//── the model ──────────────────────────────────────────────────────────────────────────────

test('WaterRecipe: at the reference drivers a layer plays exactly its level', () => {
  const L = { level: -12, amp: { A: 0.5, v: 1.5 } };
  approx(WT.ampOf(L, { gain: 0 }, Object.assign({ gain: 1 }, WT.REF), WT.bundle), Math.pow(10, -12 / 20), 1e-9);
});

test('WaterRecipe: four times the area is twice the amplitude (incoherent sum)', () => {
  const L = { level: 0, amp: { A: 0.5 } };
  const a1 = WT.ampOf(L, {}, { A: 100 }, WT.bundle), a4 = WT.ampOf(L, {}, { A: 400 }, WT.bundle);
  approx(a4 / a1, 2, 1e-9);
});

test('WaterRecipe: a missing driver reads as the reference, not as silence', () => {
  const L = { level: 0, amp: { Q: 0.5, H: 0.5 } };
  approx(WT.ampOf(L, {}, {}, WT.bundle), 1, 1e-9);
});

test('WaterRecipe: a bigger fall is louder AND lower', () => {
  const R = WT.recipeFor('fall'), roar = R.layers.find(l => l.id === 'roar');
  const small = { Q: 1, H: 2 }, big = { Q: 20, H: 20 };
  ok(WT.ampOf(roar, R, big, WT.bundle) > 3 * WT.ampOf(roar, R, small, WT.bundle), 'louder');
  ok(WT.fcOf(roar, big, WT.bundle) < WT.fcOf(roar, small, WT.bundle), 'lower');
});

test('WaterRecipe: rapids only roar once the water is broken (onset on energy)', () => {
  const R = WT.recipeFor('rapids'), rush = R.layers.find(l => l.id === 'rush');
  eq(WT.ampOf(rush, R, { e: 0.05 }, WT.bundle), 0, 'glassy water: no rush');
  //Relative, not an absolute level: the calibration (recipe gain) moves, the onset must not.
  ok(WT.ampOf(rush, R, { e: 0.8 }, WT.bundle) > 0.5 * WT.ampOf(rush, R, { e: 1 }, WT.bundle) * Math.pow(0.8, 1), 'broken water: rush');
});

//DEPTH IS THE LOW END, SPEED IS THE TOP (Dante, 2026-10-05). The low layers lean on d, the
//high ones on v; deeper water is lower; slow deep water is the low hush alone.
function bands(cls, drv){
  const R = WT.recipeFor(cls); let lo = 0, hi = 0;
  for(const L of R.layers){
    const a = WT.ampOf(L, R, drv, WT.bundle), fc = WT.fcOf(L, drv, WT.bundle);
    if(fc < 500) lo += a * a; else if(fc > 1200) hi += a * a;
  }
  return { lo: Math.sqrt(lo), hi: Math.sqrt(hi) };
}

test('WaterRecipe: more water, more low end (creek, rapids)', () => {
  for(const cls of ['creek', 'rapids']){
    const shallow = bands(cls, { d: 0.12, v: 1.5, e: 1, A: 100 }), deep = bands(cls, { d: 0.6, v: 1.5, e: 1, A: 100 });
    ok(deep.lo / deep.hi > 2 * (shallow.lo / Math.max(shallow.hi, 1e-9)), cls + ': low/high balance tips low as it deepens');
  }
});

test('WaterRecipe: slow deep water is the low hush with no top', () => {
  const slow = bands('river', { d: 1.5, v: 0.2, A: 400 }), fast = bands('river', { d: 1.5, v: 1.5, A: 400 });
  ok(slow.lo > 0.01, 'the body is there (' + slow.lo.toFixed(3) + ')');
  ok(slow.hi < 0.05 * slow.lo, 'and the top is gone (' + slow.hi.toFixed(4) + ')');
  ok(fast.hi > 10 * slow.hi, 'speed brings the top back');
});

test('WaterRecipe: deeper water sings lower', () => {
  //(babble was removed in round 6; the gurgle carries the same depth law.)
  const R = WT.recipeFor('creek'), gurgle = R.layers.find(l => l.id === 'gurgle');
  ok(WT.fcOf(gurgle, { d: 0.4, v: 1 }, WT.bundle) < WT.fcOf(gurgle, { d: 0.08, v: 1 }, WT.bundle), 'gurgle pitch drops with depth');
});

test('WaterRecipe: a trickle is quiet, high, and has no low end', () => {
  const t = bands('trickle', { d: 0.02, v: 0.5, A: 200 }), c = bands('creek', { d: 0.25, v: 1.2, A: 200 });
  //Round 7: the trickle recording does carry a little low-mid (250 Hz −24 dB, 500 Hz −13 dB), so the
  //fitted trickle has a quiet 'under' layer — "no low end AT ALL" was a seed's rule, not the water's.
  ok(t.lo < 0.1 * t.hi, 'low end far under the top (' + t.lo.toExponential(1) + ' vs ' + t.hi.toExponential(1) + ')');
  ok(t.hi > 0, 'some top');
  const R = WT.recipeFor('trickle'), C = WT.recipeFor('creek');
  ok(WT.totalAmp(R, { d: 0.02, v: 0.5, A: 200 }) < 0.25 * WT.totalAmp(C, { d: 0.25, v: 1.2, A: 200 }), 'well under a creek of the same area');
});

test('WaterRecipe: NaN in, finite out (an AudioParam throw silences everything)', () => {
  const R = WT.recipeFor('creek'), o = {};
  for(const L of R.layers){
    WT.targets(L, R, { Q: NaN, v: 'x', e: Infinity, A: -5 }, WT.bundle, false, o);
    ok(isFinite(o.amp) && isFinite(o.fc) && isFinite(o.q) && isFinite(o.rate) && isFinite(o.cents), L.id);
  }
});

test('every class a-land sends resolves to a real recipe', () => {
  for(const c of ['trickle', 'creek', 'river', 'rapids', 'fall', 'underwater', 'nonsense']){
    ok(WT.recipeFor(c).layers.length > 0, c);
  }
});

//── the splash synth ───────────────────────────────────────────────────────────────────────

test('WaterSplash: every kind renders finite, normalised, click-free audio', () => {
  let seed = 7; const rng = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for(const kind of SP.KINDS){
    const d = SP.render(SR, { kind, radius: 0.08, speed: 3 }, rng);
    let pk = 0; for(const x of d){ ok(isFinite(x), kind + ' finite'); pk = Math.max(pk, Math.abs(x)); }
    approx(pk, 0.9, 1e-3, kind + ' peak');
    ok(Math.abs(d[0]) < 1e-3 && Math.abs(d[d.length - 1]) < 1e-3, kind + ' starts and ends at rest');
  }
});

test('WaterSplash: Minnaert — a 3 mm bubble sings near 1 kHz', () => {
  approx(SP.bubbleHz(0.003), 1000, 1);
});

test('WaterSplash: a bigger body splashes longer', () => {
  const small = SP.render(SR, { kind: 'entry', radius: 0.05, speed: 3 }).length;
  const big = SP.render(SR, { kind: 'entry', radius: 0.6, speed: 3 }).length;
  ok(big > small, big + ' > ' + small);
});

test('splash level grows with size and speed, and is capped', () => {
  ok(WaterLayer.splashLevel('entry', 0.3, 4) > WaterLayer.splashLevel('entry', 0.06, 1));
  ok(WaterLayer.splashLevel('entry', 5, 50) <= 1.5);
  ok(WaterLayer.splashLevel('wade', 0.07, 1) < WaterLayer.splashLevel('entry', 0.07, 1));
});

//── the plumbing ───────────────────────────────────────────────────────────────────────────

test('a water source becomes a voice that actually makes sound', async () => {
  const { buf, adapter } = await render(r => { r.water.setSources([src()]); r.water.tick(0.016); });
  eq(Object.keys(adapter.live).length, 1, 'one voice');
  ok(rms(buf) > 1e-5, 'audible (rms ' + rms(buf).toExponential(2) + ')');
});

test('the descriptor names its model: without WaterRecipe the voice stays silent, not crashed', async () => {
  const keep = Echo.core.texture.WaterRecipe;
  const ctx = new OfflineAudioContext(2, Math.floor(SR * WINDOW_S), SR);
  const r = rig(ctx);
  r.water.setSources([src()]);              //resolves recipes while the model exists
  delete Echo.core.texture.WaterRecipe;     //…then the voice spawns without it
  try {
    for(let f = 0; f < 6; f++) r.adapter.update(0.016, null, {});
  } finally { Echo.core.texture.WaterRecipe = keep; }
  const buf = await ctx.startRendering();
  approx(rms(buf), 0, 1e-9, 'silence');
});

test('stable keys: a river that stays put keeps its voice across 40 frames', async () => {
  const { adapter } = await render(r => { r.water.setSources([src()]); r.water.tick(); }, 40);
  eq(adapter.extraEmitters.length, 1);
  eq(Object.keys(adapter.live).length, 1);
});

test('a source that leaves takes its voice with it (once it has faded)', async () => {
  const { adapter } = await render((r, f) => { r.water.setSources(f < 5 ? [src()] : []); r.water.tick(0.1); }, 40);
  eq(adapter.extraEmitters.length, 0);
  eq(Object.keys(adapter.live).length, 0, 'and the voice is freed');
});

//CONTINUITY (2026-10-17): running to the sea on island-sholes, a surf voice was cut and another
//started about once a second — the shore scan's bins turn over around a moving listener.
test('continuity: a source fades in, and fades out instead of cutting', () => {
  const r = rig(new OfflineAudioContext(2, SR, SR));
  r.water.setSources([src()]);
  const rec = r.water.entries[src().key];
  eq(rec.desc.drivers.gain, 0, 'spawns silent');
  const g = [];
  for(let f = 0; f < 12; f++){ r.water.tick(0.1); g.push(rec.desc.drivers.gain); }
  ok(g[2] > 0 && g[2] < g[11], 'rises over the fade-in (' + g.map(v => v.toFixed(2)).join(' ') + ')');
  approx(g[11], g[10], 1e-9, 'and holds once in');
  r.water.setSources([]);
  r.water.tick(0.1);
  ok(r.water.entries[src().key], 'still there one tick after leaving the list');
  ok(rec.desc.drivers.gain < g[11] && rec.desc.drivers.gain > 0, 'quieter, not cut');
  for(let f = 0; f < 12; f++) r.water.tick(0.1);
  ok(!r.water.entries[src().key], 'gone once silent');
  eq(r.adapter.extraEmitters.length, 0, 'and its entry handed back');
});
test('continuity: a source that comes back while fading keeps its voice', async () => {
  const keyed = [];
  const { adapter } = await render((r, f) => {
    r.water.setSources(f >= 20 && f < 24 ? [] : [src()]);   //drops out of the list for 4 frames
    r.water.tick(0.05);
    const L = r.adapter.live['water:' + src().key];
    if(L) keyed.push(L.id);
  }, 40);
  eq(keyed.length, 39, 'live on every frame after the first resolve');
  ok(keyed.every(id => id === keyed[0]), 'on one slot throughout: never freed and respawned');
  ok(Object.keys(adapter.live).length === 1);
});
test('continuity: a voice glides to its new position instead of jumping', () => {
  const r = rig(new OfflineAudioContext(2, SR, SR));
  r.water.setSources([surf({ x: 20 })]); r.water.tick(0.016);
  const P = r.water.entries['s:2:0'].entry.position;
  r.water.setSources([surf({ x: 60 })]); r.water.tick(0.016);
  ok(P.x > 20 && P.x < 25, 'one frame later it has moved a little (x ' + P.x.toFixed(2) + ')');
  for(let f = 0; f < 400; f++) r.water.tick(0.016);
  approx(P.x, 60, 0.05, 'and arrives');
});
test('surf and lap are LINE sources: a long beach carries further than a point would', () => {
  const r = rig(new OfflineAudioContext(2, SR, SR));
  r.water.setSources([surf({ A: 120 })]); r.water.tick(0.016);
  const e = r.water.entries['s:2:0'].entry;
  eq(e.distanceModel, 'line');
  approx(e.sourceLength, 120, 1e-6);
  const M = Echo.core.spatializer;
  const line = M.distanceGain('line', 100, 8, 600, 1, 120), point = M.distanceGain('inverse', 100, 8, 600, 1);
  ok(20 * Math.log10(line / point) > 5, 'at 100 m from 120 m of beach: ' + (20 * Math.log10(line / point)).toFixed(1) + ' dB over the point law');
});

test('an impact becomes an audible one-shot at the contact point', async () => {
  const { buf, adapter } = await render((r, f, ctx) => {
    if(f === 0) r.water.impact({ kind: 'entry', x: 1, y: 0, z: -1, speed: 3, radius: 0.06 });
    r.water.tickOneShots(ctx);
  });
  ok(rms(buf) > 1e-5, 'audible');
  const e = adapter.extraEmitters.find(x => /^water:splash:/.test(x.id));
  ok(e && e.position.x === 1 && e.position.z === -1 && e.buffer, 'a buffer entry at the contact');
});

test('the splash budget holds: twenty impacts at once never exceed six voices', async () => {
  const { adapter } = await render((r, f, ctx) => {
    if(f === 0) for(let i = 0; i < 20; i++) r.water.impact({ kind: 'wade', x: i, y: 0, z: 0, speed: 1, radius: 0.07 });
    r.water.tickOneShots(ctx);
  }, 3);
  ok(adapter.extraEmitters.filter(x => /^water:splash:/.test(x.id)).length <= 6);
});

//── the medium and the line ────────────────────────────────────────────────────────────────

const cam = (sub, flips, under) => ({ valid: true, overDry: false, submersion: sub, flips, underwater: under });

test('camera above the water: air, no medium, no bed', () => {
  const r = rig(new OfflineAudioContext(2, SR, SR));
  for(let i = 0; i < 30; i++) r.water.setCamera(cam(1.0, 0, false), 0.016);
  eq(r.water.submerged, 0); eq(r.adapter._medium || null, null); eq(r.water._bed, null);
});

test('camera under: the medium ramps in fast, the bed appears, and the slot is muffled', async () => {
  const { adapter, water } = await render(r => {
    r.water.setSources([src()]);
    r.water.setCamera(cam(-0.5, 0, true), 0.016);
    r.water.tick();
  }, 20);
  ok(water.submerged > 0.95, 'under within 20 frames (' + water.submerged.toFixed(3) + ')');
  ok(adapter._medium === Echo.core.medium.UNDERWATER, 'UNDERWATER medium set on the adapter');
  ok(water._bed, 'the underwater bed is live');
  //The river's slot: its low-pass must sit at the underwater cutoff.
  const F = T.FIELD, fps = T.FIELDS_PER_SOURCE;
  const rec = Object.values(adapter.live).find(L => L.entry && /^water:c:/.test(L.entry.id));
  ok(rec, 'river voice live');
  const lpf = adapter.floats[rec.id * fps + F.lpfCutoff];
  ok(lpf < 1000, 'river low-passed underwater (lpf ' + Math.round(lpf) + ' Hz)');
});

//Round 3 (Dante, 2026-10-05): "even far away and underwater, I totally lose the underwater sound".
//The LPF alone let a river's low end through; air → water is a transmission LOSS, and the bed
//(already the sound of the medium) must not take it.
test('under: an airborne voice loses ~30 dB, the bed does not', async () => {
  const { adapter } = await render(r => {
    r.water.setSources([src({ x: 3 })]);
    r.water.setCamera(cam(-0.5, 0, true), 0.016);
    r.water.tick();
  }, 40);
  const F = T.FIELD, fps = T.FIELDS_PER_SOURCE;
  const live = Object.values(adapter.live);
  const river = live.find(L => L.entry && /^water:c:/.test(L.entry.id));
  const bed = live.find(L => L.entry && L.entry.id === 'water:underwater');
  ok(river && bed, 'both live');
  const air = Echo.core.spatializer.distanceGain('inverse', 3, 4, 600, 1);
  const g = adapter.floats[river.id * fps + F.gain];
  ok(g < air * 0.05 && g > 0, 'river gain ' + g.toExponential(2) + ' ≪ its air gain ' + air.toFixed(2));
  ok(adapter.floats[bed.id * fps + F.flags] & T.FLAG_IN_MEDIUM, 'bed flagged in-medium');
  ok(adapter.floats[bed.id * fps + F.gain] > 0.5, 'bed at full gain');
  ok(adapter.floats[bed.id * fps + F.lpfCutoff] > 5000, 'bed not muffled a second time');
});

test('medium.applySlot: transmission is in dB, crossfaded by amount; in-medium slots untouched', () => {
  const MED = Echo.core.medium, F = T.FIELD, fps = T.FIELDS_PER_SOURCE;
  const f = new Float32Array(fps * 2);
  f[F.flags] = T.FLAG_ACTIVE; f[F.gain] = 1; f[F.lpfCutoff] = 22050;
  f[fps + F.flags] = T.FLAG_ACTIVE | T.FLAG_IN_MEDIUM; f[fps + F.gain] = 1; f[fps + F.lpfCutoff] = 22050;
  MED.applySlot(f, 0, MED.UNDERWATER, 0.5); MED.applySlot(f, fps, MED.UNDERWATER, 1);
  approx(20 * Math.log10(f[F.gain]), MED.UNDERWATER.transmissionDb * 0.5, 0.01, 'half under = half the dB');
  eq(f[fps + F.gain], 1); eq(f[fps + F.lpfCutoff], 22050);
});

//Wades as one-shots were the rat-tat-tat: footsteps in water are the avatar's now.
test('a wade is ignored by default, an entry is not; wade:true brings wades back', () => {
  const r = rig(new OfflineAudioContext(2, SR, SR));
  r.water.impact({ kind: 'wade', x: 1, y: 0, z: 0, speed: 1.5, radius: 0.05 });
  eq(r.water._pending.length, 0, 'wade dropped');
  r.water.impact({ kind: 'entry', x: 1, y: 0, z: 0, speed: 2, radius: 0.04 });
  eq(r.water._pending.length, 1, 'entry kept');
  const w = new WaterLayer({ adapter: r.adapter, wade: true, splashes: true });
  w.impact({ kind: 'wade', x: 1, y: 0, z: 0, speed: 1.5, radius: 0.05 });
  eq(w._pending.length, 1, 'wade kept when asked for');
});

//THE SEA. a-land says where the beach is and which way it faces; a-water how big the waves are.
function surf(over){
  return Object.assign({ key: 's:2:0', cls: 'surf', tier: 'near', x: 20, y: 0, z: 0, gain: 1, A: 60, nx: 1, nz: 0 }, over || {});
}
test('surf: the beach the waves run at is louder than the lee beach', () => {
  const r = rig(new OfflineAudioContext(2, SR, SR));
  r.water.setSeaState({ valid: true, Hs: 1.5, Tp: 7, dirX: -1, dirZ: 0 });   //waves travel −x
  r.water.setSources([surf({ key: 'east', nx: 1 }), surf({ key: 'west', x: -20, nx: -1 })]);
  r.water.tick();
  const R = WT.recipeFor('surf');
  const E = r.water.entries.east.desc.drivers, W = r.water.entries.west.desc.drivers;
  approx(E.W, 1.5, 1e-6, 'facing the waves: full Hs');
  ok(W.W < 0.6 * E.W && W.W > 0.3 * E.W, 'lee beach: some, not none (' + W.W.toFixed(2) + ')');
  ok(WT.totalAmp(R, W) < 0.7 * WT.totalAmp(R, E), 'and clearly quieter (> 3 dB)');
  eq(E.T, 7, 'the period rides along');
});
test('surf: a calm sea only laps; big waves boom, and boom lower', () => {
  const R = WT.recipeFor('surf'), boom = R.layers.find(l => l.id === 'boom'), lap = R.layers.find(l => l.id === 'lap');
  eq(WT.ampOf(boom, R, { W: 0.1, A: 100 }, WT.bundle), 0, 'no boom on a 10 cm sea');
  ok(WT.ampOf(lap, R, { W: 0.1, A: 100 }, WT.bundle) > 0, 'but a lap');
  ok(WT.ampOf(boom, R, { W: 2 }, WT.bundle) > 2 * WT.ampOf(boom, R, { W: 1 }, WT.bundle), 'bigger waves, louder boom');
  ok(WT.fcOf(boom, { W: 2 }, WT.bundle) < WT.fcOf(boom, { W: 1 }, WT.bundle), 'and lower');
});
test('surf: before a-water speaks, a calm default — never silent at the sea', () => {
  const r = rig(new OfflineAudioContext(2, SR, SR));
  r.water.setSources([surf()]); r.water.tick();
  const d = r.water.entries['s:2:0'].desc.drivers;
  ok(d.W > 0.1 && d.T > 1, 'W ' + d.W + ', T ' + d.T);
  ok(WT.totalAmp(WT.recipeFor('surf'), d) > 0, 'audible');
});
test('surf: a voice that actually makes sound', async () => {
  const { adapter } = await render(r => { r.water.setSources([surf({ x: 6 })]); r.water.tick(); }, 20);
  ok(Object.values(adapter.live).some(L => L.entry && L.entry.id === 'water:s:2:0'), 'surf voice live');
});

//Round 4: "the camera and Liam make odd blurping noises" — both off until they sound right.
test('defaults: no splash one-shots, no waterline plunge/surface', () => {
  const r = rig(new OfflineAudioContext(2, SR, SR));
  const w = new WaterLayer({ adapter: r.adapter });
  w.impact({ kind: 'entry', x: 1, y: 0, z: 0, speed: 3, radius: 0.06 });
  w.setCamera(cam(-0.5, 1, true), 0.016); w.setCamera(cam(-0.5, 2, true), 0.016);
  eq(w._pending.length, 0);
  ok(w.submerged > 0, 'but the medium still follows the camera');
});

//THE SURGE: a-water's breaker phase, when the page has it; a clock otherwise.
test('surf surge follows a-water\'s foam at the beach (getSurfAt), seaward of the waterline', () => {
  const r = rig(new OfflineAudioContext(2, SR, SR));
  const asked = [];
  let foam = 0.9;
  r.water.heightAt = (x, z) => -0.05 * (x - 20);                    //beach sloping down to +x
  r.water.surfAt = (x, z, depth, dist, nx, nz, o) => { asked.push({ x, depth, dist }); o.valid = true; o.foam = foam; return o; };
  r.water.setSources([surf({ y: 0 })]);
  r.water.tick(0.016);
  approx(r.water.entries['s:2:0'].desc.drivers.S, 0.9, 1e-9, 'S is the foam');
  ok(asked.length >= 2 && asked.every(a => a.x > 20 && a.depth > 0 && Math.abs(a.x - 20 - a.dist) < 1e-9), 'probed seaward, with depth and shore distance');
  foam = 0.05; r.water.tick(0.016);
  approx(r.water.entries['s:2:0'].desc.drivers.S, 0.05, 1e-9, 'and drains with it');
  //(Round 9 rollback: the saved surf's crash is a noise layer on the surge again, not a plunge event.)
  const R = WT.recipeFor('surf'), crash = R.layers.find(l => l.id === 'crash');
  const d = r.water.entries['s:2:0'].desc.drivers;
  const lo = WT.ampOf(crash, R, d, WT.bundle); d.S = 1;
  ok(WT.ampOf(crash, R, d, WT.bundle) > 10 * lo, 'the crash lands on the surge');
});
test('without a-water the surge is a clock: waves come and go at about the period', () => {
  const r = rig(new OfflineAudioContext(2, SR, SR));
  r.water.setSeaState({ valid: true, Hs: 1, Tp: 6, dirX: -1, dirZ: 0 });
  r.water.setSources([surf()]);
  let peaks = 0, prev = 0, rising = false, min = 1, max = 0;
  for(let i = 0; i < 60 * 60; i++){                                 //a minute at 60 fps
    r.water.tick(1 / 60);
    const S = r.water.entries['s:2:0'].desc.drivers.S;
    if(S > prev) rising = true; else if(rising && S < prev){ peaks++; rising = false; }
    prev = S; if(S < min) min = S; if(S > max) max = S;
  }
  ok(peaks >= 7 && peaks <= 14, peaks + ' waves in a minute at Tp 6 s');
  ok(max > 0.5 && min < 0.1, 'crests and troughs (' + min.toFixed(2) + '…' + max.toFixed(2) + ')');
});
//CRESTS — what surf's crash and a lake's slap fire on (event trigger 'Sn').
test('crests: the wave clock counts one per wave', () => {
  const r = rig(new OfflineAudioContext(2, SR, SR));
  r.water.setSeaState({ valid: true, Hs: 1, Tp: 4, dirX: -1, dirZ: 0 });
  r.water.setSources([surf()]);
  for(let i = 0; i < 60 * 40; i++) r.water.tick(1 / 60);              //40 s
  const rec = r.water.entries['s:2:0'];
  eq(rec.desc.drivers.Sn, rec.surge.waveN, 'one crest per wave');
  ok(rec.desc.drivers.Sn >= 7 && rec.desc.drivers.Sn <= 14, rec.desc.drivers.Sn + ' crests in 40 s at Tp 4');
});
test('crests: a-water\'s ragged foam counts once per bump (hysteresis), not once per wiggle', () => {
  const r = rig(new OfflineAudioContext(2, SR, SR));
  let t = 0;
  r.water.heightAt = (x, z) => -0.05 * (x - 20);
  //Five bumps, each with a fast 20 Hz wiggle riding on it.
  r.water.surfAt = (x, z, depth, dist, nx, nz, o) => { o.valid = true; const ph = t % 2; o.foam = (ph < 0.5 ? Math.sin(Math.PI * ph / 0.5) : 0) * (0.8 + 0.2 * Math.sin(2 * Math.PI * 20 * t)); return o; };
  r.water.setSources([surf({ y: 0 })]);
  for(let i = 0; i < 60 * 10; i++){ t = i / 60; r.water.tick(1 / 60); }
  eq(r.water.entries['s:2:0'].desc.drivers.Sn, 5);
});

test('lake lap: chop from wind × fetch; a bigger lake and a stronger wind lap harder', () => {
  const r = rig(new OfflineAudioContext(2, SR, SR));
  const lap = (k, fetch) => ({ key: k, cls: 'lap', tier: 'near', x: 3, y: 10, z: 0, gain: 1, A: 20, nx: 1, nz: 0, fetch });
  r.water.setWind({ speedMs: 4, dirDeg: 90 });                        //FROM the east: blowing −x, onto a +x-facing bank
  r.water.setSources([lap('a', 40), lap('b', 400)]);
  r.water.tick(0.016);
  const a = r.water.entries.a.desc.drivers, b = r.water.entries.b.desc.drivers;
  approx(a.W, 1.6e-3 * 4 * Math.sqrt(40 / 9.81), 1e-4, 'JONSWAP fetch-limited Hs (' + a.W.toFixed(4) + ' m)');
  ok(b.W > a.W && b.T > a.T, 'longer fetch: bigger, slower chop');
  r.water.setWind({ speedMs: 8, dirDeg: 90 }); r.water.tick(0.016);
  const aW = 1.6e-3 * 4 * Math.sqrt(40 / 9.81);
  ok(r.water.entries.a.desc.drivers.W > aW * 1.5, 'stronger wind, bigger chop');
  ok(WT.totalAmp(WT.recipeFor('lap'), Object.assign({}, a, { S: 1 })) > 0, 'audible on a crest');
  eq(r.water.entries.a.entry.refDistance, 3);
});
test('voices sit where they radiate: +1 m over a river, 0.6 of the drop up a fall', () => {
  const r = rig(new OfflineAudioContext(2, SR, SR));
  r.water.setSources([src({ y: 5 }), { key: 'f', cls: 'fall', x: 0, y: 2, z: 30, Q: 5, H: 20, Hmax: 10, A: 40 }]);
  eq(r.water.entries['c:river:s2r1'].entry.position.y, 6);
  eq(r.water.entries.f.entry.position.y, 8);
});
test('describe() names voices the adapter starved of an id', async () => {
  const ctx = new OfflineAudioContext(2, SR, SR);
  const engine = S.Engine.create(ctx, { maxVoices: 2, masterGain: 1 });
  const adapter = new RA.SceneAdapter({ engine, streamer: null, ecotope: null, maxSources: 2 });
  adapter.listenerPos = { x: 0, y: 0, z: 0 }; adapter.listenerFwd = { x: 0, y: 0, z: -1 };
  const w = new WaterLayer({ adapter });
  w.setSources([src({ key: 'a' }), src({ key: 'b' }), src({ key: 'c' })]);
  adapter.update(0.016, null, {});
  eq(w.describe().starved.join(), 'c');
});

test('going under is fast, coming up is slower', () => {
  const r = rig(new OfflineAudioContext(2, SR, SR));
  r.water.setCamera(cam(-1, 0, true), 0.1);
  const inStep = r.water.submerged;
  for(let i = 0; i < 40; i++) r.water.setCamera(cam(-1, 0, true), 0.016);
  r.water.setCamera(cam(1, 0, false), 0.1);
  const outStep = 1 - r.water.submerged;
  ok(inStep > outStep, 'in ' + inStep.toFixed(3) + ' > out ' + outStep.toFixed(3));
});

test('over known-dry ground there is no underwater, whatever the submersion says', () => {
  const r = rig(new OfflineAudioContext(2, SR, SR));
  for(let i = 0; i < 30; i++) r.water.setCamera({ valid: true, overDry: true, submersion: -3, flips: 0 }, 0.016);
  eq(r.water.submerged, 0);
});

test('the line: a flip queues a plunge, the next a surfacing; the first reading only primes', () => {
  const r = rig(new OfflineAudioContext(2, SR, SR));
  r.water.setCamera(cam(-0.5, 3, true), 0.016);
  eq(r.water._pending.length, 0, 'primed, nothing played');
  r.water.setCamera(cam(-0.5, 4, true), 0.016);
  eq(r.water._pending.length, 1); eq(r.water._pending[0].kind, 'plunge');
  r.water._pending.length = 0;
  for(let i = 0; i < 40; i++) r.water.setCamera(cam(-0.5, 4, true), 0.016);
  r.water.setCamera(cam(0.5, 5, false), 0.016);
  eq(r.water._pending.length, 1); eq(r.water._pending[0].kind, 'surface');
});

test('the line: bobbing at the surface is one event, not a stutter', () => {
  const r = rig(new OfflineAudioContext(2, SR, SR));
  r.water.setCamera(cam(0, 0, false), 0.016);
  for(let f = 1; f <= 10; f++) r.water.setCamera(cam(0, f, f % 2 === 1), 0.016);   //10 flips in 0.16 s
  eq(r.water._pending.length, 1);
});

test('clear() hands everything back and clears the medium', async () => {
  const { adapter, water } = await render(r => {
    r.water.setSources([src()]); r.water.setCamera(cam(-0.5, 0, true), 0.016);
  }, 10);
  water.clear();
  eq(adapter.extraEmitters.length, 0); eq(adapter._medium, null);
});

test('surf lines are power-normalised at the bundle\'s reference length', () => {
  const r = rig(new OfflineAudioContext(2, SR, SR));
  r.water.setSources([surf({ A: 120 })]); r.water.tick(0.016);
  eq(r.water.entries['s:2:0'].entry.sourceRefLength, WT.bundle.ref.A);
});

test('underwater bed: which water the camera is under picks the clip set (K) and its level (L)', () => {
  const r = rig(new OfflineAudioContext(2, SR, SR)), drv = {};
  r.water._bedKind(drv); eq(drv.K, 1, 'nothing around: a calm lake'); approx(drv.L, 0.03, 1e-9);
  r.water.entries = {
    a: { src: { cls: 'lap', dist: 40 }, desc: { drivers: { gain: 1, W: 0.02 } } },
    b: { src: { cls: 'surf', dist: 10 }, desc: { drivers: { gain: 1, W: 1.4 } } },
    c: { src: { cls: 'creek', dist: 200 }, desc: { drivers: { gain: 1, v: 1.1 } } }
  };
  r.water._bedKind(drv); eq(drv.K, 2, 'the sea, nearest and loud'); approx(drv.L, 1.4, 1e-9, 'its breaker height');
  r.water.entries.c.src.dist = 2;
  r.water._bedKind(drv); eq(drv.K, 3, 'a river right here'); approx(drv.L, 1.1, 1e-9, 'its speed');
});

//--- the open sea (recorded), and depth on the river beds (2026-11-24) ---------------------------
test('the open sea: a ring out over open water from a-water\'s sea state, plane law, nothing with no sea', () => {
  const adapter = { extraEmitters: [], listenerPos: { x: 0, y: 2, z: 0 }, setMedium(){} };
  const wl = new WaterLayer({ adapter });
  wl.heightAt = () => -20;                                          //all sea
  wl.tick(0.1);
  eq(adapter.extraEmitters.length, 0, 'no a-water sea: nothing');
  wl.setSeaState({ valid: true, Hs: 1.6, Tp: 7, dirX: 1, dirZ: 0, windX: 10, windZ: 0, seaLevel: 0 });
  for(let i = 0; i < 60; i++) wl.tick(0.1);
  const ring = adapter.extraEmitters.filter((e) => /^water:sea:/.test(e.id));
  eq(ring.length, 4, 'four voices');
  ok(ring.every((e) => e.textureDesc.recipe.layers[0].clips), 'leading with the ocean recordings');
  approx(ring[0].textureDesc.drivers.W, 0.8, 1e-9, 'picked at half the Hs');
  ok(ring[0].textureDesc.drivers.gain > 0.1, 'audible over open sea (' + ring[0].textureDesc.drivers.gain.toFixed(3) + ')');
  const g2 = ring[0].textureDesc.drivers.gain;
  adapter.listenerPos.y = 100; wl.tick(0.1);
  const hgain = WaterLayer.seaHeightGain(100);
  ok(hgain > 0.3 && hgain < 0.7, 'the plane law: gentle with height (' + hgain.toFixed(2) + ')');
  //on land, facing inland: the ring fades
  adapter.listenerPos.y = 2; wl.heightAt = () => 5;
  for(let i = 0; i < 150; i++) wl.tick(0.1);
  ok(ring[0].textureDesc.drivers.gain < 0.05 * g2, 'inland: closed');
  wl.setSeaState(null); wl.tick(0.1);
  eq(adapter.extraEmitters.filter((e) => /^water:sea:/.test(e.id)).length, 0, 'sea gone: ring dropped');
});

test('under the open sea the bed is the SEA, not a calm lake', () => {
  const adapter = { extraEmitters: [], listenerPos: { x: 0, y: -2, z: 0 }, setMedium(){} };
  const wl = new WaterLayer({ adapter });
  wl.heightAt = () => -40;
  wl.setSeaState({ valid: true, Hs: 2, Tp: 8, dirX: 1, dirZ: 0, seaLevel: 0 });
  for(let i = 0; i < 60; i++){ wl.setCamera({ valid: true, overDry: false, submersion: -2, flips: 0, underwater: true }, 0.1); wl.tick(0.1); }
  const bed = adapter.extraEmitters.find((e) => e.id === 'water:underwater');
  ok(bed, 'the bed is on');
  eq(bed.textureDesc.drivers.K, 2, 'K = sea');
  approx(bed.textureDesc.drivers.L, 1, 1e-9, 'its level from the sea state');
  //no ocean around (a lake): still a lake
  const a2 = { extraEmitters: [], listenerPos: { x: 0, y: -1, z: 0 }, setMedium(){} }, w2 = new WaterLayer({ adapter: a2 });
  for(let i = 0; i < 10; i++){ w2.setCamera({ valid: true, overDry: false, submersion: -1, flips: 0, underwater: true }, 0.1); w2.tick(0.1); }
  eq(a2.extraEmitters.find((e) => e.id === 'water:underwater').textureDesc.drivers.K, 1);
});

test('depth bends a river bed around its class\'s own depth: deeper is slower and lower', () => {
  const rate = (cls, d) => { const R = WT.recipeFor(cls); return WT.targets(R.layers[0], R, { v: 1, d, A: 100 }, WT.bundle, false, {}).wobRate; };
  approx(rate('creek', 0.2), 1, 1e-9, 'a typical creek: as recorded');
  approx(rate('trickle', 0.03), 1, 1e-9, 'a typical trickle: as recorded');
  ok(rate('river', 3) < 0.92 && rate('river', 3) > 0.85, 'a 3 m river: ' + rate('river', 3).toFixed(3));
  ok(rate('creek', 0.06) > 1.08, 'a shallow creek: ' + rate('creek', 0.06).toFixed(3));
  approx(rate('surf', 0.3), 1, 1e-9, 'surf has no depth law');
});

test('lakes: picked by the wind their recordings were made at, and loud enough to hear (level with a creek)', () => {
  const wl = new WaterLayer({ adapter: { extraEmitters: [] } });
  const lap = (U, F, nx) => { wl.setWind({ speedMs: U, dirDeg: 270 }); return wl._drive({}, { cls: 'lap', A: 30, fetch: F, nx, nz: 0, gain: 1 }); };
  const C = Echo.core.texture.WS_CLIPS.lap, nearest = (Ws) => C.reduce((b, c) => Math.abs(Math.log(Ws / c.at.W)) < Math.abs(Math.log(Ws / b.at.W)) ? c : b).name;
  eq(nearest(lap(1, 200, -1).Ws), 'ws_lake_01', 'a breath of wind: the calmest');
  eq(nearest(lap(4.5, 200, -1).Ws), 'ws_lake_08', 'exposed bank at 4.5 m/s: the 4.5 m/s recording');
  ok(lap(7, 300, 1).Ws < 0.6 * lap(7, 300, -1).Ws, 'the lee bank is calmer');
  const R = WT.recipeFor('lap'), amp = (d) => WT.targets(R.layers[0], R, d, WT.bundle, false, {}).amp;
  const Rc = WT.recipeFor('creek'), creek = WT.targets(Rc.layers[0], Rc, { v: 0.6, d: 0.2, A: 30, gain: 1 }, WT.bundle, false, {}).amp;
  const lake = amp(lap(4, 100, -1)) * 3 / 6, cr = creek * 4 / 6;          //each from 6 m, at its own ref distance
  const dB = 20 * Math.log10(lake / cr);
  ok(dB > -4 && dB < 8, 'a lake in a 4 m/s breeze is about as loud as a creek (' + dB.toFixed(1) + ' dB)');
});

done();
