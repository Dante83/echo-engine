//skeletons.test — pure-Node coverage for the Phase 2-5 modules (medium, emitters,
//ecotope, bake). These need no Web Audio: they produce numbers / param slots / spawn
//descriptors, which is exactly why they live in core. We assert the implemented depth
//(air curve monotonicity, emitter slot geometry, deterministic ecotope scatter, trilerp)
//and that the frozen stubs degrade to silence rather than crashing.

const Echo = require('./load-core');
const { test, eq, ok, approx, done } = require('./_runner');
const T = Echo.core.thread;
const MED = Echo.core.medium;
const EM = Echo.core.emitters;
const ECO = Echo.core.ecotope;
const BK = Echo.core.bake;

console.log('skeletons / medium · emitters · ecotope · bake');

const fps = T.FIELDS_PER_SOURCE, F = T.FIELD;
function slot(){ return new Float32Array(fps); }

//--- medium: air absorption -------------------------------------------------
test('air: absorption grows with frequency and distance', () => {
  const near = MED.absorptionDb(8000, 10);
  const far  = MED.absorptionDb(8000, 100);
  ok(far > near, 'more distance ⇒ more dB lost');
  ok(MED.absorptionDb(12000, 50) > MED.absorptionDb(2000, 50), 'highs absorbed more than lows');
});

test('air: cutoffForDistance falls as distance grows', () => {
  const c10 = MED.cutoffForDistance(10);
  const c200 = MED.cutoffForDistance(200);
  ok(c200 < c10, 'distant sources get a lower LPF cutoff');
  ok(c10 <= 20000 && c200 >= 200, 'cutoff stays in audio band');
});

//--- medium: material -------------------------------------------------------
test('material: soft surfaces darken + dry more than hard ones', () => {
  const rock = MED.toParams(MED.absorptionFor('rock'));
  const moss = MED.toParams(MED.absorptionFor('moss'));
  ok(moss.lpfHint < rock.lpfHint, 'moss is duller than rock');
  ok(moss.reverbScale < rock.reverbScale, 'moss kills more reverb than rock');
});

test('material: blend normalises across weights', () => {
  const b = MED.blend(['rock', 'moss'], [1, 1]);
  const rock = MED.absorptionFor('rock'), moss = MED.absorptionFor('moss');
  approx(b.mid, (rock.mid + moss.mid) / 2, 1e-9);
});

//--- medium: underwater -----------------------------------------------------
test('underwater: applySlot muffles and collapses space', () => {
  const s = slot();
  s[F.lpfCutoff] = 22050; s[F.posX] = 10; s[F.posZ] = -10; s[F.reverbSend] = 0;
  MED.applySlot(s, 0, MED.UNDERWATER, 1);
  ok(s[F.lpfCutoff] <= MED.UNDERWATER.lpfCutoff + 1, 'LPF pulled down to muffle');
  ok(Math.abs(s[F.posX]) < 10, 'position collapsed toward listener');
  ok(s[F.reverbSend] > 0, 'wetter underwater');
});

test('underwater: the waterline crossfade slides the LPF in log frequency', () => {
  const s = slot();
  s[F.lpfCutoff] = 22050; s[F.gain] = 1;
  MED.applySlot(s, 0, MED.UNDERWATER, 0.5);
  approx(s[F.lpfCutoff], Math.sqrt(22050 * MED.UNDERWATER.lpfCutoff), 1, 'half way under is half way in octaves (' + s[F.lpfCutoff].toFixed(0) + ' Hz)');
});

//--- emitters: point geometry ----------------------------------------------
test('point emitter: writes listener-local pos + inverse-distance gain', () => {
  const e = new EM.PointEmitter({ id: 0, position: { x: 13, y: 0, z: 0 }, volume: 1, refDistance: 1 });
  const s = slot();
  e.toSlot(s, 0, { position: { x: 3, y: 0, z: 0 } }); //listener at x=3 ⇒ local x=10
  approx(s[F.posX], 10, 1e-6);
  eq(s[F.flags] & T.FLAG_ACTIVE, T.FLAG_ACTIVE);
  approx(s[F.gain], 1 / (1 + (10 - 1)), 1e-3, 'inverse model at 10 m');
});

test('cone emitter: sets cone fields + normalised axis', () => {
  const e = new EM.ConeEmitter({ id: 1, position: { x: 0, y: 0, z: -5 }, axis: { x: 0, y: 0, z: -3 }, coneInnerDeg: 45 });
  const s = slot();
  e.toSlot(s, 0, { position: { x: 0, y: 0, z: 0 } });
  eq(s[F.coneInnerDeg], 45);
  approx(Math.hypot(s[F.orientX], s[F.orientY], s[F.orientZ]), 1, 1e-6, 'axis normalised');
});

test('line emitter: renders the closest point on the polyline', () => {
  const e = new EM.LineEmitter({ id: 2, points: [{ x: -10, y: 0, z: 5 }, { x: 10, y: 0, z: 5 }] });
  const s = slot();
  e.toSlot(s, 0, { position: { x: 0, y: 0, z: 0 } }); //closest point is (0,0,5)
  approx(s[F.posX], 0, 1e-6);
  approx(s[F.posZ], 5, 1e-6);
});

test('area emitter (skeleton): silent until a mask sampler is bound', () => {
  const e = new EM.AreaEmitter({ id: 3, maskId: 0 });
  const s = slot();
  e.toSlot(s, 0, { position: { x: 0, y: 0, z: 0 } });
  eq(s[F.flags], 0, 'no sampler ⇒ inactive slot, no crash');
});

//--- ecotope ----------------------------------------------------------------
test('ecotope: deterministic spawn with injected rng, scattered around listener', () => {
  let calls = 0;
  const seq = [0.0, 0.0, 0.0, 0.5, 0.5, 0.5, 0.5]; //interval, prob, pick, ranges…
  const rng = () => seq[(calls++) % seq.length];
  const eco = new ECO.EcotopeEngine({ rng });
  eco.addPool({
    id: 'forest', biome: 'forest',
    entries: [{ assetId: 7, weight: 1, volume: [1, 1], pitch: [1, 1] }],
    spawn: { minInterval: 0, maxInterval: 0, probability: 1, scatter: [5, 5] }
  });
  const spawns = eco.tick(1.0, { biome: 'forest', listener: { position: { x: 100, y: 0, z: 0 } } });
  eq(spawns.length, 1);
  eq(spawns[0].assetId, 7);
  const dx = spawns[0].position.x - 100, dz = spawns[0].position.z - 0;
  approx(Math.hypot(dx, dz), 5, 1e-6, 'scattered on the 5 m ring around the listener');
});

test('ecotope: wrong biome produces nothing', () => {
  const eco = new ECO.EcotopeEngine({ rng: () => 0 });
  eco.addPool({ id: 'desert', biome: 'desert', entries: [{ assetId: 1 }], spawn: { minInterval: 0, maxInterval: 0, probability: 1 } });
  eq(eco.tick(1.0, { biome: 'forest' }).length, 0);
});

test('ecotope: respects global concurrent budget', () => {
  const eco = new ECO.EcotopeEngine({ rng: () => 0, maxConcurrent: 2 });
  eco.addPool({ id: 'p', biome: 'x', entries: [{ assetId: 1 }], spawn: { minInterval: 0, maxInterval: 0, probability: 1 } });
  eco.setLiveCount(2);
  eq(eco.tick(1.0, { biome: 'x' }).length, 0, 'at budget ⇒ no new spawns');
});

//--- bake -------------------------------------------------------------------
test('bake: validate rejects version/shape mismatch, accepts good field', () => {
  ok(!BK.validate({ version: 999 }).ok);
  const field = {
    version: BK.PROBE_FORMAT_VERSION,
    bounds: { min: { x: 0, y: 0, z: 0 }, max: { x: 1, y: 1, z: 1 } },
    dims: { nx: 2, ny: 2, nz: 2 },
    probes: new Float32Array(8)
  };
  ok(BK.validate(field).ok);
});

test('bake: trilerp interpolates a linear ramp exactly', () => {
  const field = {
    version: BK.PROBE_FORMAT_VERSION,
    bounds: { min: { x: 0, y: 0, z: 0 }, max: { x: 1, y: 1, z: 1 } },
    dims: { nx: 2, ny: 2, nz: 2 }, probes: new Float32Array(8)
  };
  //value = x-coordinate of the cell (0 at ix=0, 1 at ix=1)
  const get = (ix) => ix;
  approx(BK.trilerp(field, { x: 0.25, y: 0.5, z: 0.5 }, get), 0.25, 1e-6);
  approx(BK.trilerp(field, { x: 0.75, y: 0.0, z: 1.0 }, get), 0.75, 1e-6);
});

//--- conditions: the one "is this audible right now" rule -------------------
const C = Echo.core.conditions;

test('conditions: categories OR within, AND across; absent = unconstrained', () => {
  const dawnOrDusk = { timeOfDay: ['dawn', 'dusk'] };
  ok(C.matches(dawnOrDusk, { timeOfDay: 'dusk' }), 'any listed value matches');
  ok(!C.matches(dawnOrDusk, { timeOfDay: 'day' }), 'an unlisted value does not');
  ok(C.matches(null, { timeOfDay: 'day' }), 'no condition at all → always');
  ok(C.matches({ timeOfDay: [] }, { timeOfDay: 'day' }), 'an EMPTY list is unconstrained, not "never"');
  const both = { timeOfDay: ['night'], weather: ['rain'] };
  ok(C.matches(both, { timeOfDay: 'night', weather: 'rain' }), 'both categories satisfied');
  ok(!C.matches(both, { timeOfDay: 'night', weather: 'clear' }), 'categories AND together');
  ok(C.matches({ waterZone: 'below' }, { waterZone: 'below' }), 'a bare string is accepted as a 1-item list');
});

test('conditions: the null-context fork is permissive by default, strict on request', () => {
  const night = { timeOfDay: ['night'] };
  ok(C.matches(night, {}), 'host never reported the time → permissive (historical behaviour)');
  ok(!C.matches(night, {}, { requireContext: true }), 'strict callers get silence-until-told instead');
  ok(C.matches(night, { timeOfDay: 'night' }, { requireContext: true }), 'strict still matches when told');
});

test('conditions: wind is a RANGE gate, only when enabled', () => {
  const breezy = { windEnabled: true, windMin: 10, windMax: 40 };
  ok(C.matches(breezy, { wind: 25 }), 'inside the range');
  ok(!C.matches(breezy, { wind: 5 }), 'below it');
  ok(!C.matches(breezy, { wind: 80 }), 'above it');
  ok(C.matches({ windEnabled: false, windMin: 10, windMax: 40 }, { wind: 80 }), 'disabled ⇒ ignored');
  ok(C.matches(breezy, {}), 'no wind reported ⇒ permissive');
});

test('conditions: isEmpty recognises an untouched editor block', () => {
  ok(C.isEmpty({ timeOfDay: [], weather: [], waterZone: [], windEnabled: false }), 'nothing constrained');
  ok(C.isEmpty(null), 'absent');
  ok(!C.isEmpty({ timeOfDay: ['day'] }), 'one checked value is a constraint');
  ok(!C.isEmpty({ windEnabled: true }), 'an enabled range is a constraint');
});

test('ecotope: delegates to conditions — one rule, not two copies', () => {
  //The pool's biome/timeOfDay/weather IS a condition block. Proven by behaviour: a pool
  //tagged for night must not fire when the host says it is day.
  const eco = new ECO.EcotopeEngine({ rng: () => 0 });
  eco.addPool({ id: 'owls', timeOfDay: ['night'],
    entries: [{ assetId: 'owl', weight: 1 }],
    spawn: { minInterval: 0, maxInterval: 0, probability: 1 } });
  eq(eco.tick(1, { timeOfDay: 'day' }).length, 0, 'day: silent');
  ok(eco.tick(1, { timeOfDay: 'night' }).length === 1, 'night: fires');
});

test('ecotope: a pool gates on waterZone too', () => {
  //a-land exports an interval emitter's "Below water" Situation as pool.waterZone; the pool
  //condition used to carry only biome/timeOfDay/weather, so it fired above water as well.
  const eco = new ECO.EcotopeEngine({ rng: () => 0 });
  eco.addPool({ id: 'bubbles', waterZone: ['below'],
    entries: [{ assetId: 'b', weight: 1 }],
    spawn: { minInterval: 0, maxInterval: 0, probability: 1 } });
  eq(eco.tick(1, { waterZone: 'above' }).length, 0, 'above water: silent');
  ok(eco.tick(1, { waterZone: 'below' }).length === 1, 'below water: fires');
});

test('ecotope: a one-shot carries its clip range, not a 1 m default', () => {
  //An authored interval emitter is a clip with a Ref/Max distance; the one-shot it fires
  //must fall off like that clip does when it loops, in both hosts.
  const eco = new ECO.EcotopeEngine({ rng: () => 0 });
  eco.addPool({ id: 'howl', position: [10, 0, 10],
    entries: [{ assetId: 'h', weight: 1, refDistance: 25, maxDistance: 400, distanceModel: 'inverse' }],
    spawn: { anchor: 'point', minInterval: 0, maxInterval: 0, probability: 1 } });
  const d = eco.tick(1, {})[0];
  eq(d.refDistance, 25, 'refDistance rides the descriptor');
  eq(d.maxDistance, 400, 'maxDistance rides the descriptor');
  eq(d.distanceModel, 'inverse', 'distanceModel rides the descriptor');
  const plain = new ECO.EcotopeEngine({ rng: () => 0 });
  plain.addPool({ id: 'p', entries: [{ assetId: 'x', weight: 1 }], spawn: { minInterval: 0, maxInterval: 0, probability: 1 } });
  ok(plain.tick(1, {})[0].refDistance === undefined, 'an entry with no range adds no keys (host default applies)');
});

//--- FLAG_DRY: the exemption probe-field always documented but never performed ----
test('dry: the flag rides fromEntry, and applySlot leaves a dry slot alone', () => {
  const wet = EM.fromEntry({ kind: 'point', id: 0, assetId: 'a', position: [1, 0, 0] });
  const dry = EM.fromEntry({ kind: 'point', id: 1, assetId: 'a', position: [1, 0, 0], dry: true });
  ok((wet.flags() & T.FLAG_DRY) === 0, 'a placed source is wet by default');
  ok((dry.flags() & T.FLAG_DRY) !== 0, 'dry:true sets the bit');
  //Head-locked sources are dry WITHOUT being asked — that is the exemption.
  const head = EM.fromEntry({ kind: 'listener', id: 2, assetId: 'a' });
  ok((head.flags() & T.FLAG_DRY) !== 0, 'listener-attached is dry by default (no world position)');
  ok((EM.fromEntry({ kind: 'listener', id: 3, assetId: 'a', dry: false }).flags() & T.FLAG_DRY) === 0,
     '…and can still be opted back into the room');

  //applySlot: same occlusion + room, one wet slot and one dry slot.
  const occ = { low: 1, mid: 1, high: 1 }, room = { reverbGain: 0.9 };
  const a = slot(), b = slot();
  for(const s of [a, b]){ s[F.gain] = 1; s[F.lpfCutoff] = 20000; s[F.reverbSend] = 0; }
  a[F.flags] = T.FLAG_ACTIVE;
  b[F.flags] = T.FLAG_ACTIVE | T.FLAG_DRY;
  BK.probeField.applySlot(a, 0, occ, room);
  BK.probeField.applySlot(b, 0, occ, room);
  ok(a[F.gain] < 0.2, 'wet slot: fully occluded ⇒ ducked');
  ok(a[F.lpfCutoff] < 2000, 'wet slot: highs slide toward the occlusion floor');
  //Room pickup is itself cut by occlusion (OCC_WET_CUT): 0.9 × (1 − 0.7×1) = 0.27. The
  //point is that it is RAISED off zero at all — an occluded source is still in a room.
  approx(a[F.reverbSend], 0.27, 1e-6);
  eq(b[F.gain], 1, 'dry slot: gain untouched');
  eq(b[F.lpfCutoff], 20000, 'dry slot: not darkened');
  eq(b[F.reverbSend], 0, 'dry slot: stays out of the room — the exemption, finally real');
});

//--- ecotope anchors: scatter around WHAT ----------------------------------
test('ecotope: the listener anchor is unchanged (default path stays byte-identical)', () => {
  //Pinning this matters: 'point'/'mask' were added by inserting branches into _descriptor,
  //and the easy mistake is consuming an extra rng draw on the default path — which would
  //silently reshuffle every existing world's scatter.
  const mk = () => {
    const e = new ECO.EcotopeEngine({ rng: () => 0 });
    e.addPool({ id: 'p', entries: [{ assetId: 'a' }],
      spawn: { minInterval: 0, maxInterval: 0, probability: 1, scatter: [10, 10] } });
    return e;
  };
  const out = mk().tick(1, { listener: { position: { x: 100, y: 5, z: 100 } } });
  eq(out.length, 1, 'fires');
  const d = Math.hypot(out[0].position.x - 100, out[0].position.z - 100);
  approx(d, 10, 1e-6, 'lands on the ring around the LISTENER');
});

test('ecotope: the point anchor scatters around the POOL, not the listener', () => {
  //This is what an authored emitter with an interval trigger becomes — a bird in a specific
  //tree, not a bird that follows you.
  const e = new ECO.EcotopeEngine({ rng: () => 0 });
  e.addPool({ id: 'p', position: [500, 20, 500], entries: [{ assetId: 'a' }],
    spawn: { anchor: 'point', minInterval: 0, maxInterval: 0, probability: 1, scatter: [3, 3] } });
  const out = e.tick(1, { listener: { position: { x: 0, y: 0, z: 0 } } });
  eq(out.length, 1, 'fires');
  const d = Math.hypot(out[0].position.x - 500, out[0].position.z - 500);
  approx(d, 3, 1e-6, 'scatters around the authored position…');
  ok(Math.hypot(out[0].position.x, out[0].position.z) > 400, '…far from the listener at the origin');
});

test('ecotope: the mask anchor only fires inside its painted region', () => {
  const e = new ECO.EcotopeEngine({ rng: () => 0 });
  e.addPool({ id: 'p', maskId: 3, entries: [{ assetId: 'a' }],
    spawn: { anchor: 'mask', minInterval: 0, maxInterval: 0, probability: 1, scatter: [5, 5] } });
  //Coverage everywhere → it fires.
  const inside = e.tick(1, { listener: { position: { x: 0, y: 0, z: 0 } }, coverageAt: () => 1 });
  eq(inside.length, 1, 'inside the region: fires');
  //Coverage nowhere → it gives up rather than firing in the wrong place or spinning.
  const outside = e.tick(1, { listener: { position: { x: 0, y: 0, z: 0 } }, coverageAt: () => 0 });
  eq(outside.length, 0, 'outside the region: stays quiet (no misplaced spawn, no hang)');
});

//--- EcotopeHost: the glue, against a fake engine ---------------------------
function fakeHostPorts(log){
  let seq = 0;
  const free = [];
  return {
    allocId(){ return free.length ? free.pop() : seq++; },
    releaseId(id){ free.push(id); log.push('release:' + id); },
    spawn(id){ log.push('spawn:' + id); },
    free(id){ log.push('free:' + id); },
    resolve(){ return { duration: 0.5 }; },
    publish(live){ log.push('publish:' + live.length); }
  };
}

test('EcotopeHost: spawns, ages out, and hands the slot back', () => {
  const log = [];
  const eng = new ECO.EcotopeEngine({ rng: () => 0 });
  eng.addPool({ id: 'p', entries: [{ assetId: 'a' }],
    spawn: { minInterval: 0, maxInterval: 0, probability: 1 } });
  const host = new Echo.runtime.EcotopeHost({ engine: eng, ports: fakeHostPorts(log) });

  host.tick(0.1, {}, { x: 0, y: 0, z: 0 });
  eq(host.live.length, 1, 'one one-shot live after the first tick');
  ok(log.indexOf('spawn:0') >= 0, 'the host actually spawned it');

  //ttl = buffer duration (0.5) + 0.05. Advance past it.
  host.tick(0.6, {}, { x: 0, y: 0, z: 0 });
  ok(log.indexOf('free:0') >= 0, 'aged out and freed');
  ok(log.indexOf('release:0') >= 0, 'and the slot went back to the pool');
});

test('EcotopeHost: the clip\'s own loudness multiplies the one-shot volume', () => {
  const ports = fakeHostPorts([]);
  ports.gainOf = () => 3;
  const eng = new ECO.EcotopeEngine({ rng: () => 0 });
  eng.addPool({ id: 'p', entries: [{ assetId: 'a', volume: [0.5, 0.5] }],
    spawn: { minInterval: 0, maxInterval: 0, probability: 1 } });
  const host = new Echo.runtime.EcotopeHost({ engine: eng, ports: ports });
  host.tick(0.1, {}, { x: 0, y: 0, z: 0 });
  eq(host.live[0].volume, 1.5, 'trim × clip gain');
});

test('EcotopeHost: an unresolved asset costs no slot', () => {
  //Skipping (rather than burning a slot on a still-decoding clip) is the difference between
  //a missed chirp — invisible — and a permanently stuck voice.
  const log = [];
  const ports = fakeHostPorts(log);
  ports.resolve = () => null;
  const eng = new ECO.EcotopeEngine({ rng: () => 0 });
  eng.addPool({ id: 'p', entries: [{ assetId: 'a' }],
    spawn: { minInterval: 0, maxInterval: 0, probability: 1 } });
  const host = new Echo.runtime.EcotopeHost({ engine: eng, ports: ports });
  host.tick(0.1, {}, { x: 0, y: 0, z: 0 });
  eq(host.live.length, 0, 'nothing live');
  ok(log.every(l => !l.startsWith('spawn')), 'and nothing spawned');
});

test('EcotopeHost: an exhausted voice budget stops cleanly', () => {
  const log = [];
  const ports = fakeHostPorts(log);
  ports.allocId = () => null;                    //budget spent
  const eng = new ECO.EcotopeEngine({ rng: () => 0 });
  eng.addPool({ id: 'p', entries: [{ assetId: 'a' }],
    spawn: { minInterval: 0, maxInterval: 0, probability: 1 } });
  const host = new Echo.runtime.EcotopeHost({ engine: eng, ports: ports });
  host.tick(0.1, {}, { x: 0, y: 0, z: 0 });
  eq(host.live.length, 0, 'no voice, no crash');
});

test('EcotopeHost: a stream-like buffer with no duration uses the explicit ttl', () => {
  //three-adapter used to derive ttl from buf.duration; streams have none, so an inferred
  //ttl would be NaN and the one-shot would never age out.
  const log = [];
  const ports = fakeHostPorts(log);
  ports.resolve = () => true;                    //"ready", but not a buffer object
  const eng = new ECO.EcotopeEngine({ rng: () => 0 });
  eng.addPool({ id: 'p', entries: [{ assetId: 'a' }],
    spawn: { minInterval: 0, maxInterval: 0, probability: 1 } });
  const host = new Echo.runtime.EcotopeHost({ engine: eng, ports: ports, defaultTtl: 1 });
  host.tick(0.1, {}, { x: 0, y: 0, z: 0 });
  eq(host.live.length, 1, 'spawned');
  const firstId = host.live[0].id;
  ok(Number.isFinite(host.live[0].ttl), 'ttl is a real number, not NaN');
  //This pool fires EVERY tick, so live.length stays 1 — what matters is that the original
  //one-shot was retired rather than living forever on a NaN ttl.
  host.tick(1.2, {}, { x: 0, y: 0, z: 0 });
  ok(log.indexOf('free:' + firstId) >= 0, 'the first one-shot aged out on the explicit ttl');
});

//--- painted masks: the area emitter finally makes a sound ------------------
const MK = Echo.core.masks;

//A 16×16 atlas over a 256m world; plane 0 is a filled disc around (64,64) r=48.
//A 256 m world as 4×4 tiles of 64 m at 1 texel/m with a 1-texel apron, carrying a soft-edged
//disc of radius 48 around (64, 64). Masks are TILED now — a whole-world plane pegged the
//resolution to world size, which is why a bed could never follow a riverbank.
const MASK_TILE_M = 64, MASK_TPM = 1, MASK_APRON = 1;
const MASK_N = MASK_TILE_M * MASK_TPM + MASK_APRON * 2;

function discCoverage(wx, wz){
  const d = Math.hypot(wx - 64, wz - 64);
  const t = Math.max(0, Math.min(1, (48 - d) / 8));   //soft rim from r=48 in to r=40
  return t * t * (3 - 2 * t);
}

function maskFixture(){
  const gw = 4, gh = 4, full = [], partial = [], tiles = [];
  for(let tz = 0; tz < gh; tz++) for(let tx = 0; tx < gw; tx++){
    const px = new Uint8Array(MASK_N * MASK_N);
    let lo = 1, hi = 0;
    for(let y = 0; y < MASK_N; y++) for(let x = 0; x < MASK_N; x++){
      //Texel (APRON, APRON) is the tile's first INTERIOR texel, centred at world +0.5.
      const wx = tx * MASK_TILE_M + (x - MASK_APRON) + 0.5;
      const wz = tz * MASK_TILE_M + (y - MASK_APRON) + 0.5;
      const c = discCoverage(wx, wz);
      px[y * MASK_N + x] = Math.round(c * 255);
      const interior = x >= MASK_APRON && x < MASK_N - MASK_APRON &&
                       y >= MASK_APRON && y < MASK_N - MASK_APRON;
      if(interior){ if(c < lo) lo = c; if(c > hi) hi = c; }
    }
    const idx = tz * gw + tx;
    if(hi <= 0.002) continue;                        //empty: absent from both lists
    if(lo >= 0.998){ full.push(idx); continue; }     //saturated: a flag, no bytes
    partial.push(idx);
    tiles.push({ maskId: 0, idx: idx, pixels: px });
  }
  return {
    header: {
      url: 'm/{maskId}/{x}_{y}.png', encoding: 'png-u8',
      tileMetres: MASK_TILE_M, texelsPerMetre: MASK_TPM, apron: MASK_APRON,
      dims: [MASK_N, MASK_N], grid: [gw, gh],
      bounds: { min: { x: 0, z: 0 }, max: { x: 256, z: 256 } },
      layers: [{ maskId: 0, full: full, partial: partial }]
    },
    tiles: tiles
  };
}
const maskSet = () => { const f = maskFixture(); return MK.fromTiles(f.header, f.tiles); };

test('masks: fromHeader builds a set, and degrades to null rather than throwing', () => {
  const f = maskFixture();
  ok(!!MK.fromHeader(f.header), 'a good header loads');
  eq(MK.fromHeader(null), null, 'no header');
  eq(MK.fromHeader({}), null, 'no layers');
  const bad = JSON.parse(JSON.stringify(f.header));
  bad.dims = [16, 16];
  eq(MK.fromHeader(bad), null, 'tile size contradicting the resolution → null, not garbage');
  const noBounds = JSON.parse(JSON.stringify(f.header));
  delete noBounds.bounds;
  eq(MK.fromHeader(noBounds), null, 'missing bounds');
  const noLayers = JSON.parse(JSON.stringify(f.header));
  noLayers.layers = [];
  eq(MK.fromHeader(noLayers), null, 'no layers');
});

test('masks: sampleAt reads coverage, and is 0 outside the region', () => {
  const set = maskSet();
  ok(MK.sampleAt(set, 0, 64, 64) > 0.9, 'deep inside the painted disc');
  eq(MK.sampleAt(set, 0, 240, 240), 0, 'well outside it');
  eq(MK.sampleAt(set, 0, -900, -900), 0, 'outside the world entirely');
  eq(MK.sampleAt(set, 99, 64, 64), 0, 'an unknown maskId is simply not painted');
  eq(MK.sampleAt(null, 0, 64, 64), 0, 'no mask set at all → 0');
});

test('masks: a partial tile that has not streamed in yet is SILENT, not approximated', () => {
  const f = maskFixture();
  const set = MK.fromHeader(f.header);          //header only: nothing resident
  eq(MK.sampleAt(set, 0, 64, 64), 0, 'reads 0 until its tile arrives');
  ok(MK.tilesNeeded(set, 0, 64, 64).length > 0, 'and it knows to ask for it');
});

test('area emitter: with a bound sampler it SOUNDS — the skeleton is over', () => {
  const set = maskSet();
  const em = EM.fromEntry({ kind: 'area', id: 0, assetId: 'wind', maskId: 0, bedRadius: 3 });
  em.sampler = MK.makeSampler(set);

  const inside = slot();
  em.toSlot(inside, 0, { position: { x: 64, y: 2, z: 64 } }, {});
  ok((inside[F.flags] & T.FLAG_ACTIVE) !== 0, 'inside the region the slot is ACTIVE');
  ok(inside[F.gain] > 0, '…and audible (this was unconditionally silent before)');

  const outside = slot();
  em.toSlot(outside, 0, { position: { x: 240, y: 2, z: 240 } }, {});
  eq(outside[F.flags], 0, 'outside the region it goes quiet again');
});

test('area emitter: coverage FADES the bed rather than switching it', () => {
  const set = maskSet();
  const em = EM.fromEntry({ kind: 'area', id: 0, assetId: 'wind', maskId: 0, bedRadius: 3 });
  em.sampler = MK.makeSampler(set);
  const gainAt = (x) => { const s = slot(); em.toSlot(s, 0, { position: { x: x, y: 2, z: 64 } }, {}); return s[F.gain]; };
  const deep = gainAt(64), edge = gainAt(108), out = gainAt(140);
  ok(deep > 0, 'audible deep inside');
  ok(edge < deep && edge > 0, 'partial at the painted edge (got ' + edge.toFixed(3) + ')');
  eq(out, 0, 'gone outside');
});

test('area emitter: still degrades silently with no sampler bound', () => {
  const em = EM.fromEntry({ kind: 'area', id: 0, assetId: 'wind', maskId: 0 });
  const s = slot();
  em.toSlot(s, 0, { position: { x: 0, y: 0, z: 0 } }, {});
  eq(s[F.flags], 0, 'a bed whose mask failed to load is absent, never a crash');
});

test('area emitter: is DRY by default, and aims along the baked arrival direction', () => {
  const set = maskSet();
  const em = EM.fromEntry({ kind: 'area', id: 0, assetId: 'wind', maskId: 0, bedRadius: 4 });
  em.sampler = MK.makeSampler(set);
  ok((em.flags() & T.FLAG_DRY) !== 0, 'a near-field bed has no world position to occlude against');

  //arrivalX/Y/Z has been baked and interpolated since the v2 contract and read by nothing.
  const s = slot();
  em.toSlot(s, 0, { position: { x: 64, y: 2, z: 64 } }, { arrival: { x: 1, y: 0, z: 0 } });
  approx(s[F.posX], 4, 1e-6, 'the bed comes from the direction of open air (+x)');
  approx(s[F.posZ], 0, 1e-6, '…not from straight ahead');

  const iso = slot();
  em.toSlot(iso, 0, { position: { x: 64, y: 2, z: 64 } }, { arrival: { x: 0, y: 0, z: 0 } });
  approx(iso[F.posZ], -4, 1e-6, 'an isotropic field falls back to straight ahead');
});

done();
