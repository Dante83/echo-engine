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

done();
