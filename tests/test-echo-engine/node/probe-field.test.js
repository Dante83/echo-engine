//probe-field.test — consuming baked acoustics (the probe contract's runtime half).
//
//Pure-Node tier: the probe-field loader/sampler/slot-fold, the streamer's probeField
//fetch, the SceneAdapter + PhysicsResolver integration, and — the seam that matters —
//a CROSS-REPO round trip: a-faraway-land's SoundProbeBake bakes a real walled-room
//world and this engine's consumption path must hear the room (occlusion, reverb, mouth
//direction) in it. If a-land isn't checked out alongside, that tier skips gracefully.

const path = require('path');
const fs = require('fs');
const Echo = require('./load-core');
const { test, eq, ok, approx, done } = require('./_runner');

const B = Echo.core.bake, PF = B.probeField;
const T = Echo.core.thread, F = T.FIELD;
const RS = Echo.runtime.streaming, RA = Echo.runtime.adapters;

console.log('bake / probe-field consumption');

//--- tiny hand-built field ----------------------------------------------------
//2×2×2 over a 10 m cube: the x=0 face is "open" (occ 0, rt60 0.1), the x=10 face is
//"cave" (occ 1, rt60 3, reverbGain 0.8, lpf 4000). Linear in between.
function tinyField(){
  const fields = ['rt60', 'preDelay', 'reverbGain', 'lpfCutoff', 'occlusion', 'arrivalX', 'arrivalY', 'arrivalZ'];
  const probes = new Float32Array(8 * 8);
  for(let iz = 0; iz < 2; iz++) for(let iy = 0; iy < 2; iy++) for(let ix = 0; ix < 2; ix++){
    const o = (ix + 2 * (iy + 2 * iz)) * 8;
    probes[o + 0] = ix ? 3.0 : 0.1;     //rt60
    probes[o + 1] = 0.02;               //preDelay
    probes[o + 2] = ix ? 0.8 : 0.0;     //reverbGain
    probes[o + 3] = ix ? 4000 : 20000;  //lpfCutoff
    probes[o + 4] = ix ? 1.0 : 0.0;     //occlusion
    probes[o + 5] = ix ? -1 : 0;        //arrivalX (cave mouth faces −x)
  }
  const header = { url: 'p.bin', version: 1,
                   bounds: { min: { x: 0, y: 0, z: 0 }, max: { x: 10, y: 10, z: 10 } },
                   dims: { nx: 2, ny: 2, nz: 2 }, stride: 8, fields };
  return { header, probes };
}

test('fromPacked: accepts a valid header+payload, rejects bad shapes', () => {
  const { header, probes } = tinyField();
  ok(PF.fromPacked(header, probes), 'valid field parses');
  ok(!PF.fromPacked({ ...header, version: 99 }, probes), 'version mismatch → null');
  ok(!PF.fromPacked(header, probes.subarray(0, 8 * 8 - 4)), 'short payload → null');
  ok(!PF.fromPacked(null, probes) && !PF.fromPacked(header, null), 'missing pieces → null');
});

test('sampleAt: trilerp through probe-contract math', () => {
  const { header, probes } = tinyField();
  const field = PF.fromPacked(header, probes);
  const mid = PF.sampleAt(field, { x: 5, y: 5, z: 5 });
  approx(mid.rt60, 1.55, 1e-5, 'rt60 midpoint');
  approx(mid.occlusion, 0.5, 1e-5, 'occlusion midpoint');
  approx(PF.sampleAt(field, { x: 0, y: 5, z: 5 }).lpfCutoff, 20000, 1e-3, 'open face bright');
  approx(PF.sampleAt(field, { x: 10, y: 5, z: 5 }).lpfCutoff, 4000, 1e-3, 'cave face dark');
});

test('occlusionDelta: |Δ enclosure| — same room 0, in/out ~1', () => {
  const { header, probes } = tinyField();
  const field = PF.fromPacked(header, probes);
  const open = PF.sampleAt(field, { x: 0, y: 5, z: 5 });
  const cave = PF.sampleAt(field, { x: 10, y: 5, z: 5 });
  approx(PF.occlusionDelta(field, open, { x: 10, y: 5, z: 5 }), 1, 1e-5, 'listener open, source in cave');
  approx(PF.occlusionDelta(field, cave, { x: 10, y: 5, z: 5 }), 0, 1e-5, 'both in the cave — no muffle');
  approx(PF.occlusionDelta(field, open, { x: 0, y: 5, z: 5 }), 0, 1e-5, 'both in the open');
});

test('applySlot: occlusion ducks gain + darkens, room raises the send', () => {
  const floats = new Float32Array(T.FIELDS_PER_SOURCE);
  floats[F.flags] = 1; floats[F.gain] = 1; floats[F.lpfCutoff] = 20000; floats[F.reverbSend] = 0.1;
  PF.applySlot(floats, 0, 0.5, { reverbGain: 0.8 });
  approx(floats[F.gain], 1 - 0.85 * 0.5, 1e-6, 'gain ducked');
  approx(floats[F.lpfCutoff], 20000 + (1200 - 20000) * 0.5, 1e-3, 'LPF slid toward the floor');
  approx(floats[F.reverbSend], 0.8 * (1 - 0.7 * 0.5), 1e-6, 'send raised to the room, cut by occlusion');
  //Un-occluded source in a wet room: gain untouched, send lifted all the way.
  const f2 = new Float32Array(T.FIELDS_PER_SOURCE);
  f2[F.flags] = 1; f2[F.gain] = 0.7; f2[F.lpfCutoff] = 18000; f2[F.reverbSend] = 0;
  PF.applySlot(f2, 0, 0, { reverbGain: 0.6 });
  approx(f2[F.gain], 0.7, 1e-6, 'no occlusion → gain untouched');
  approx(f2[F.reverbSend], 0.6, 1e-6, 'send = room reverbGain');
});

//--- streamer: probeField rides the manifest -----------------------------------
function fetcherFor(manifest, binFloats){
  return (url) => {
    if(/\.json$/.test(url) || url === 'm') return Promise.resolve({ ok: true, json: () => Promise.resolve(manifest) });
    if(binFloats) return Promise.resolve({ ok: true, arrayBuffer: () => Promise.resolve(binFloats.buffer.slice(0)) });
    return Promise.resolve({ ok: false, status: 404 });
  };
}

test('streamer: loads the probe field the manifest names', async () => {
  const { header, probes } = tinyField();
  const manifest = { version: '0.1.0', assets: [], emitters: [], probeField: header };
  const st = new RS.SoundscapeStreamer({ fetcher: fetcherFor(manifest, probes) });
  await st.load('m');
  ok(st.probeField, 'probe field parsed + stashed');
  approx(PF.sampleAt(st.probeField, { x: 10, y: 5, z: 5 }).rt60, 3, 1e-5, 'sampled through');
});

test('streamer: missing .bin degrades silently (manifest still loads)', async () => {
  const { header } = tinyField();
  const manifest = { version: '0.1.0', assets: [], emitters: [], probeField: header };
  const st = new RS.SoundscapeStreamer({ fetcher: fetcherFor(manifest, null) });
  const m = await st.load('m');
  ok(m && !st.probeField, 'load resolved, probeField null');
});

test('streamer: no probeField key → no fetch, no field', async () => {
  const manifest = { version: '0.1.0', assets: [], emitters: [] };
  const st = new RS.SoundscapeStreamer({ fetcher: fetcherFor(manifest, null) });
  await st.load('m');
  ok(!st.probeField);
});

//--- SceneAdapter: occlusion + room drive --------------------------------------
function FakeEngine(cap){
  this.pool = { capacity: cap };
  this.spawned = []; this.freed = []; this.lastFloats = null; this.lastNum = -1;
  this.rooms = [];
}
FakeEngine.prototype.spawn = function(id){ this.spawned.push(id); };
FakeEngine.prototype.free = function(id){ this.freed.push(id); };
FakeEngine.prototype.update = function(floats, num){ this.lastFloats = floats; this.lastNum = num; };
FakeEngine.prototype.setListener = function(){};
FakeEngine.prototype.setRoom = function(rt60, preDelay, wet){ this.rooms.push({ rt60, preDelay, wet }); };

function streamerWith(emitters, field){
  const st = new RS.SoundscapeStreamer({ streamRadius: 50 });
  st.manifest = { version: '0.1.0', assets: [{ id: 'a', url: 'a.ogg' }], emitters };
  st._assetById = { a: { id: 'a', url: 'a.ogg' } };
  st.cache.set('a', { duration: 1.0 });
  if(field) st.probeField = field;
  return st;
}

test('adapter: baked field ducks the caved source, retunes the room', () => {
  const { header, probes } = tinyField();
  const field = PF.fromPacked(header, probes);
  //Listener at the open face; one source beside it, one deep in the cave face.
  const emitters = [
    { id: 'open-src', kind: 'point', assetId: 'a', position: [1, 5, 5] },
    { id: 'cave-src', kind: 'point', assetId: 'a', position: [10, 5, 5] }
  ];
  const eng = new FakeEngine(8);
  const ad = new RA.SceneAdapter({ engine: eng, streamer: streamerWith(emitters, field), maxSources: 8 });
  ad.update(0.016, { position: { x: 0, y: 5, z: 5 } });

  const openSlot = ad.live['open-src'].id * T.FIELDS_PER_SOURCE;
  const caveSlot = ad.live['cave-src'].id * T.FIELDS_PER_SOURCE;
  const openGainPerDist = 1 / 1;   //refDistance default 1, dist 1 → distanceGain 1
  ok(ad.floats[caveSlot + F.gain] < ad.floats[openSlot + F.gain] * 0.4,
     'caved source heavily ducked vs open one');
  ok(ad.floats[caveSlot + F.lpfCutoff] < ad.floats[openSlot + F.lpfCutoff],
     'caved source darker');
  eq(eng.rooms.length, 1, 'room retuned once (throttled)');
  approx(eng.rooms[0].rt60, 0.1, 0.05, 'room = open-face rt60 at the listener');
  ok(openGainPerDist > 0, 'sanity');
});

test('adapter: without a field the same scene is untouched (no regression)', () => {
  const emitters = [{ id: 'open-src', kind: 'point', assetId: 'a', position: [1, 5, 5] }];
  const eng = new FakeEngine(8);
  const ad = new RA.SceneAdapter({ engine: eng, streamer: streamerWith(emitters, null), maxSources: 8 });
  ad.update(0.016, { position: { x: 0, y: 5, z: 5 } });
  eq(eng.rooms.length, 0, 'no room retune');
  ok(ad.live['open-src'], 'source resolved normally');
});

//--- PhysicsResolver: the worker fast-path does the same fold -------------------
test('resolver: probe field folds into the snapshot on the worker path', () => {
  const { header, probes } = tinyField();
  const field = PF.fromPacked(header, probes);
  const W = Echo.core.worker;
  const r = new W.PhysicsResolver({ maxSources: 4 });
  r.setEmitters([
    { id: 0, kind: 'point', assetId: 1, position: [1, 5, 5] },
    { id: 1, kind: 'point', assetId: 1, position: [10, 5, 5] }
  ]);
  r.setListener({ x: 0, y: 5, z: 5 });
  r.setProbeField(field);
  const snap = new T.LocalSnapshot(4);
  r.resolve(snap);
  const fps = T.FIELDS_PER_SOURCE;
  ok(snap.floats[1 * fps + F.gain] < snap.floats[0 * fps + F.gain] * 0.4, 'caved slot ducked');
  ok(r.probeSample && Math.abs(r.probeSample.rt60 - 0.1) < 0.05, 'listener fingerprint exposed for the host reverb');
});

//--- CROSS-REPO: consume a REAL a-faraway-land bake -----------------------------
const ALAND = path.resolve(__dirname, '../../../../a-faraway-land');
const BAKE_JS = path.join(ALAND, 'src/js/runtime/terrain/SoundProbeBake.js');

if(fs.existsSync(BAKE_JS)){
  const ALand = {};
  new Function('ALand', fs.readFileSync(BAKE_JS, 'utf8'))(ALand);
  const Bake = ALand.runtime.terrain.SoundProbeBake;

  test('cross-repo: a-land SoundProbeBake → echo consumption hears the room', () => {
    //Flat 128 m world at 10 m; a stone room (walls + roof, mouth toward +x) mid-map.
    const W = 33, grid = new Float32Array(W * W).fill(0.10);
    const stone = { low: 0.02, mid: 0.03, high: 0.05 };
    const res = Bake.run({
      grid, w: W, h: W, worldX: 128, worldZ: 128, verticalRange: [0, 100],
      objects: [
        { x: 53, z: 64, sx: 2, sy: 10, sz: 24, absorption: stone },
        { x: 64, z: 53, sx: 24, sy: 10, sz: 2, absorption: stone },
        { x: 64, z: 75, sx: 24, sy: 10, sz: 2, absorption: stone },
        { x: 64, z: 64, y: 20, sx: 24, sy: 2, sz: 24, absorption: stone }
      ],
      params: { probeSpacing: 8, probeSpacingY: 4, voxelSize: 2, rayCount: 64, maxRayDist: 64, headroom: 16 }
    });
    ok(res, 'bake ran');

    //Exactly what save.js ships: header in the manifest, raw floats in the .bin.
    const header = { url: 'soundscape-probes.bin', version: res.version, bounds: res.bounds,
                     dims: res.dims, stride: res.stride, fields: res.fields };
    const field = PF.fromPacked(header, new Float32Array(res.probes.buffer.slice(0)));
    ok(field, 'echo accepts the packed bake');

    const inRoom = PF.sampleAt(field, { x: 60, y: 15, z: 64 });
    const outside = PF.sampleAt(field, { x: 110, y: 15, z: 110 });
    ok(inRoom.rt60 > outside.rt60 + 0.5, 'room rings, field does not');
    ok(inRoom.occlusion > 0.5 && outside.occlusion < 0.1, 'enclosure read correctly');
    ok(inRoom.arrivalX > 0.4, 'arrival points out the mouth (+x)');
    ok(PF.occlusionDelta(field, outside, { x: 60, y: 15, z: 64 }) > 0.5,
       'outside listener hears an in-room source occluded');
    ok(PF.occlusionDelta(field, inRoom, { x: 60, y: 15, z: 64 }) < 0.2,
       'in-room listener hears it clear (same room)');
  });
} else {
  console.log('  (cross-repo tier skipped: a-faraway-land not found beside this repo)');
}

done();
