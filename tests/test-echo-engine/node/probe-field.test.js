//probe-field.test — consuming baked acoustics (the probe contract's runtime half, v2).
//
//Pure-Node tier: the probe-field loader/sampler/slot-fold, the streamer's probeField
//fetch, the SceneAdapter + PhysicsResolver integration, and — the seam that matters —
//a CROSS-REPO round trip: a-faraway-land's SoundProbeBake bakes a real walled-room
//world and this engine's consumption path must hear the room (per-band occlusion,
//per-band reverb, echo character, mouth direction) in it. If a-land isn't checked out
//alongside, that tier skips gracefully.

const path = require('path');
const fs = require('fs');
const Echo = require('./load-core');
const { test, eq, ok, approx, done } = require('./_runner');

const B = Echo.core.bake, PF = B.probeField;
const T = Echo.core.thread, F = T.FIELD;
const RS = Echo.runtime.streaming, RA = Echo.runtime.adapters;
const STRIDE = B.PROBE_FIELDS.length;

console.log('bake / probe-field consumption');

//--- tiny hand-built field (v2) ------------------------------------------------
//2×2×2 over a 10 m cube: the x=0 face is "open" (occ 0, rt60 0.1, diffuse), the x=10
//face is "cave" (occ {0.8,1,1} — bass leaks a bit, rt60 {3.5,3,2} — dies up top,
//echoDensity 0.3 — slappy stone walls). Linear in between.
function tinyField(){
  const fields = B.PROBE_FIELDS.slice();
  const probes = new Float32Array(8 * STRIDE);
  for(let iz = 0; iz < 2; iz++) for(let iy = 0; iy < 2; iy++) for(let ix = 0; ix < 2; ix++){
    const o = (ix + 2 * (iy + 2 * iz)) * STRIDE;
    probes[o + 0] = ix ? 3.5 : 0.1;     //rt60Low
    probes[o + 1] = ix ? 3.0 : 0.1;     //rt60Mid
    probes[o + 2] = ix ? 2.0 : 0.1;     //rt60High
    probes[o + 3] = 0.02;               //preDelay
    probes[o + 4] = ix ? 0.8 : 0.0;     //reverbGain
    probes[o + 5] = ix ? 0.3 : 1.0;     //echoDensity (cave walls slap)
    probes[o + 6] = ix ? 0.8 : 0.0;     //occLow (bass leaks)
    probes[o + 7] = ix ? 1.0 : 0.0;     //occMid
    probes[o + 8] = ix ? 1.0 : 0.0;     //occHigh
    probes[o + 9] = ix ? -1 : 0;        //arrivalX (cave mouth faces −x)
  }
  const header = { url: 'p.bin', version: B.PROBE_FORMAT_VERSION,
                   bounds: { min: { x: 0, y: 0, z: 0 }, max: { x: 10, y: 10, z: 10 } },
                   dims: { nx: 2, ny: 2, nz: 2 }, stride: STRIDE, fields };
  return { header, probes };
}

test('fromPacked: accepts a valid header+payload, rejects bad shapes', () => {
  const { header, probes } = tinyField();
  ok(PF.fromPacked(header, probes), 'valid field parses');
  ok(!PF.fromPacked({ ...header, version: 99 }, probes), 'version mismatch → null');
  ok(!PF.fromPacked(header, probes.subarray(0, 8 * STRIDE - 4)), 'short payload → null');
  ok(!PF.fromPacked(null, probes) && !PF.fromPacked(header, null), 'missing pieces → null');
});

test('sampleAt: trilerp through probe-contract math (v2 fields)', () => {
  const { header, probes } = tinyField();
  const field = PF.fromPacked(header, probes);
  const mid = PF.sampleAt(field, { x: 5, y: 5, z: 5 });
  approx(mid.rt60Mid, 1.55, 1e-5, 'rt60Mid midpoint');
  approx(mid.occMid, 0.5, 1e-5, 'occMid midpoint');
  approx(mid.echoDensity, 0.65, 1e-5, 'echoDensity midpoint');
  const cave = PF.sampleAt(field, { x: 10, y: 5, z: 5 });
  ok(cave.rt60High < cave.rt60Low, 'cave tail dies up top (rt60High < rt60Low)');
  approx(PF.sampleAt(field, { x: 0, y: 5, z: 5 }).echoDensity, 1.0, 1e-3, 'open face: dense/no slapback');
  approx(cave.echoDensity, 0.3, 1e-3, 'cave face: sparse slapback');
});

test('occlusionDelta: per-band |Δ enclosure| — same room 0, in/out ~1, bass leaks', () => {
  const { header, probes } = tinyField();
  const field = PF.fromPacked(header, probes);
  const open = PF.sampleAt(field, { x: 0, y: 5, z: 5 });
  const cave = PF.sampleAt(field, { x: 10, y: 5, z: 5 });
  const d1 = PF.occlusionDelta(field, open, { x: 10, y: 5, z: 5 });
  approx(d1.mid, 1, 1e-5, 'listener open, source in cave: mid sealed');
  approx(d1.low, 0.8, 1e-5, '…but bass leaks (occLow delta 0.8)');
  ok(d1.low < d1.high, 'bass passes more than hiss');
  const d2 = PF.occlusionDelta(field, cave, { x: 10, y: 5, z: 5 });
  approx(d2.mid, 0, 1e-5, 'both in the cave — no muffle');
  const d3 = PF.occlusionDelta(field, open, { x: 0, y: 5, z: 5 });
  approx(d3.mid, 0, 1e-5, 'both in the open');
});

test('applySlot: band deltas collapse to gain duck + LPF darken, room raises the send', () => {
  const floats = new Float32Array(T.FIELDS_PER_SOURCE);
  floats[F.flags] = 1; floats[F.gain] = 1; floats[F.lpfCutoff] = 20000; floats[F.reverbSend] = 0.1;
  PF.applySlot(floats, 0, { low: 0.4, mid: 0.6, high: 0.8 }, { reverbGain: 0.8 });
  approx(floats[F.gain], Math.pow(0.15, 0.5), 1e-6, 'gain ducked by mean(low,mid), in dB — leaking bass keeps level');
  approx(floats[F.lpfCutoff], 20000 * Math.pow(1200 / 20000, 0.8), 1e-3, 'LPF slid by the HIGH delta, in log frequency');
  approx(floats[F.reverbSend], 0.8 * (1 - 0.7 * 0.6), 1e-6, 'send raised to the room, cut by mid occlusion');
  //Un-occluded source in a wet room: gain untouched, send lifted all the way.
  const f2 = new Float32Array(T.FIELDS_PER_SOURCE);
  f2[F.flags] = 1; f2[F.gain] = 0.7; f2[F.lpfCutoff] = 18000; f2[F.reverbSend] = 0;
  PF.applySlot(f2, 0, { low: 0, mid: 0, high: 0 }, { reverbGain: 0.6 });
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
  approx(PF.sampleAt(st.probeField, { x: 10, y: 5, z: 5 }).rt60Mid, 3, 1e-5, 'sampled through');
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
FakeEngine.prototype.setRoom = function(rt60, preDelay, wet, echoDensity){
  //rt60 arrives as a REUSED bands scratch — copy it, or every recorded room aliases the last.
  const bands = (rt60 && typeof rt60 === 'object') ? { ...rt60 } : rt60;
  this.rooms.push({ rt60: bands, preDelay, wet, echoDensity });
};

function streamerWith(emitters, field){
  const st = new RS.SoundscapeStreamer({ streamRadius: 50 });
  st.manifest = { version: '0.1.0', assets: [{ id: 'a', url: 'a.ogg' }], emitters };
  st._assetById = { a: { id: 'a', url: 'a.ogg' } };
  st.cache.set('a', { duration: 1.0 });
  if(field) st.probeField = field;
  return st;
}

test('adapter: baked field ducks the caved source, retunes the room per band', () => {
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
  ok(ad.floats[caveSlot + F.gain] < ad.floats[openSlot + F.gain] * 0.4,
     'caved source heavily ducked vs open one');
  ok(ad.floats[caveSlot + F.lpfCutoff] < ad.floats[openSlot + F.lpfCutoff],
     'caved source darker');
  eq(eng.rooms.length, 1, 'room retuned once (throttled)');
  approx(eng.rooms[0].rt60.mid, 0.1, 0.05, 'room = open-face rt60Mid at the listener');
  approx(eng.rooms[0].echoDensity, 1.0, 0.05, 'open face passes its echo character along');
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
  ok(r.probeSample && Math.abs(r.probeSample.rt60Mid - 0.1) < 0.05, 'listener fingerprint exposed for the host reverb');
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
    const stone = { absorption: { low: 0.02, mid: 0.03, high: 0.05 }, scattering: 0.15,
                    transmission: { low: 0, mid: 0, high: 0 } };
    const res = Bake.run({
      grid, w: W, h: W, worldX: 128, worldZ: 128, verticalRange: [0, 100],
      objects: [
        { x: 53, z: 64, sx: 2, sy: 10, sz: 24, acoustics: stone },
        { x: 64, z: 53, sx: 24, sy: 10, sz: 2, acoustics: stone },
        { x: 64, z: 75, sx: 24, sy: 10, sz: 2, acoustics: stone },
        { x: 64, z: 64, y: 20, sx: 24, sy: 2, sz: 24, acoustics: stone }
      ],
      params: { probeSpacing: 8, probeSpacingY: 4, voxelSize: 2, rayCount: 64, maxRayDist: 64, headroom: 16 }
    });
    ok(res, 'bake ran');
    eq(res.version, B.PROBE_FORMAT_VERSION, 'bake speaks the same contract version');

    //Exactly what save.js ships: header in the manifest, raw floats in the .bin.
    const header = { url: 'soundscape-probes.bin', version: res.version, bounds: res.bounds,
                     dims: res.dims, stride: res.stride, fields: res.fields };
    const field = PF.fromPacked(header, new Float32Array(res.probes.buffer.slice(0)));
    ok(field, 'echo accepts the packed bake');

    const inRoom = PF.sampleAt(field, { x: 60, y: 15, z: 64 });
    const outside = PF.sampleAt(field, { x: 110, y: 15, z: 110 });
    ok(inRoom.rt60Mid > outside.rt60Mid + 0.5, 'room rings, field does not');
    ok(inRoom.occMid > 0.5 && outside.occMid < 0.1, 'enclosure read correctly');
    ok(inRoom.arrivalX > 0.4, 'arrival points out the mouth (+x)');
    ok(inRoom.echoDensity < outside.echoDensity, 'stone room slaps more than the open field washes');
    ok(PF.occlusionDelta(field, outside, { x: 60, y: 15, z: 64 }).mid > 0.5,
       'outside listener hears an in-room source occluded');
    ok(PF.occlusionDelta(field, inRoom, { x: 60, y: 15, z: 64 }).mid < 0.2,
       'in-room listener hears it clear (same room)');
  });
} else {
  console.log('  (cross-repo tier skipped: a-faraway-land not found beside this repo)');
}

done();
