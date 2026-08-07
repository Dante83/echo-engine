//runtime.test — the client-pull streaming + scene-adapter glue, headless.
//
//No Web Audio, no fetch, no A-Frame: we inject a fetcher/decoder into the streamer and a
//fake Engine into the adapter, so the delivery POLICY (manifest validation, distance
//selection, LRU, biome derivation) and the per-frame spawn/free DIFF are unit-testable.
//(a-sound.js is inert under Node — it registers nothing without AFRAME — so requiring it
//just must not throw.)

const Echo = require('./load-core');
const { test, eq, ok, approx, done } = require('./_runner');
const RS = Echo.runtime.streaming;
const RA = Echo.runtime.adapters;

console.log('runtime / streaming · adapter');

//--- pure policy ------------------------------------------------------------
test('manifest: validate accepts good, rejects missing arrays/version', () => {
  ok(RS.validateManifest({ version: '0.1.0', assets: [], emitters: [] }).ok);
  ok(!RS.validateManifest({ assets: [], emitters: [] }).ok);
  ok(!RS.validateManifest({ version: '1', emitters: [] }).ok);
});

test('selectActive: distance filter; line/area always candidate', () => {
  const emitters = [
    { id: 'near', position: [3, 0, 4] },     //5 m away
    { id: 'far', position: [100, 0, 0] },
    { id: 'river', kind: 'line' }            //no position ⇒ always in
  ];
  const active = RS.selectActive(emitters, { x: 0, y: 0, z: 0 }, 50).map(e => e.id);
  ok(active.indexOf('near') >= 0 && active.indexOf('river') >= 0);
  eq(active.indexOf('far'), -1, 'far source excluded beyond radius');
});

test('biomeFromMaterial: dominant material maps to biome', () => {
  eq(RS.biomeFromMaterial({ grass: 0.7, rock: 0.3 }), 'meadow');
  eq(RS.biomeFromMaterial({ grass: 0.2, rock: 0.8 }), 'mountain');
  eq(RS.biomeFromMaterial({ dirt: 1 }, { dirt: 'forest' }), 'forest');
});

test('AssetCache: LRU evicts the least-recently-used', () => {
  const c = new RS.AssetCache(2);
  c.set('a', 1); c.set('b', 2);
  c.get('a');            //touch a ⇒ b is now LRU
  c.set('c', 3);         //over capacity ⇒ evict b
  ok(c.has('a') && c.has('c'));
  ok(!c.has('b'), 'b evicted');
});

//--- streamer with injected I/O --------------------------------------------
test('streamer: load() validates + indexes assets; ensureAsset caches via injected I/O', async () => {
  const manifest = {
    version: '0.1.0', baseUrl: 'snd/',
    assets: [{ id: 'fire', url: 'fire.ogg' }],
    emitters: [{ id: 'f', kind: 'point', assetId: 'fire', position: [0, 0, 0] }]
  };
  const fetched = [];
  const fetcher = (url) => {
    fetched.push(url);
    if(/json|manifest/.test(url) || url === 'm.json')
      return Promise.resolve({ ok: true, json: () => Promise.resolve(manifest) });
    return Promise.resolve({ ok: true, arrayBuffer: () => Promise.resolve(new ArrayBuffer(8)) });
  };
  const decode = (ab) => Promise.resolve({ fake: true, bytes: ab.byteLength });

  const st = new RS.SoundscapeStreamer({ fetcher, decode });
  const m = await st.load('m.json');
  eq(m.assets.length, 1);
  eq(st.assetUrl('fire'), 'snd/fire.ogg', 'baseUrl prefixed');

  const buf = await st.ensureAsset('fire');
  ok(buf && buf.fake, 'decoded + returned');
  ok(st.cache.has('fire'), 'cached');
  const buf2 = await st.ensureAsset('fire');
  eq(buf2, buf, 'second call served from cache (no re-fetch)');
});

//--- adapter spawn/free diff against a fake engine -------------------------
function FakeEngine(cap){
  this.pool = { capacity: cap };
  this.spawned = []; this.freed = []; this.lastNum = -1; this.listener = null;
}
FakeEngine.prototype.spawn = function(id){ this.spawned.push(id); };
FakeEngine.prototype.free = function(id){ this.freed.push(id); };
FakeEngine.prototype.update = function(floats, num){ this.lastNum = num; };
FakeEngine.prototype.setListener = function(p, o){ this.listener = { p: p, o: o }; };

function streamerWith(emitters){
  const st = new RS.SoundscapeStreamer({ streamRadius: 50 });
  st.manifest = { version: '0.1.0', assets: [{ id: 'a', url: 'a.ogg' }], emitters: emitters };
  st._assetById = { a: { id: 'a', url: 'a.ogg' } };
  st.cache.set('a', { duration: 1.0 }); //fake decoded buffer already present
  return st;
}

test('adapter: spawns in-range emitters, frees them when they leave radius', () => {
  const eng = new FakeEngine(8);
  const st = streamerWith([
    { id: 'A', kind: 'point', assetId: 'a', position: [5, 0, 0] },
    { id: 'B', kind: 'point', assetId: 'a', position: [1000, 0, 0] }
  ]);
  const ad = new RA.SceneAdapter({ engine: eng, streamer: st, maxSources: 8 });

  ad.update(0.016, { position: { x: 0, y: 0, z: 0 } }); //near A only
  eq(eng.spawned.length, 1, 'only A spawned');
  ok(ad.live['A'] && !ad.live['B']);
  ok(eng.listener && eng.listener.p.x === 0, 'listener kept at origin (orientation carries pose)');

  ad.update(0.016, { position: { x: 1000, y: 0, z: 0 } }); //now near B, A far
  ok(ad.live['B'] && !ad.live['A'], 'A freed, B spawned');
  ok(eng.freed.indexOf(ad_idOf(ad, 'B')) === -1, 'B not freed');
  ok(eng.spawned.length === 2 && eng.freed.length === 1);
});

function ad_idOf(ad, key){ return ad.live[key] ? ad.live[key].id : -1; }

test('adapter: defers spawn until the asset buffer is cached', () => {
  const eng = new FakeEngine(8);
  const st = streamerWith([{ id: 'A', kind: 'point', assetId: 'a', position: [1, 0, 0] }]);
  st.cache.map.clear(); //asset NOT yet decoded
  const ad = new RA.SceneAdapter({ engine: eng, streamer: st, maxSources: 8 });
  ad.update(0.016, { position: { x: 0, y: 0, z: 0 } });
  eq(eng.spawned.length, 0, 'no spawn while asset is still loading');
  ok(!ad.live['A'], 'stays pending');
  ok(ad.freeIds.indexOf(0) >= 0, 'reserved id was returned to the pool');
});

//A voice can be reclaimed while its entry stays in the active set — an AreaEmitter whose
//coverage falls to zero marks its slot inactive, and Engine.update frees any voice whose slot
//is inactive. Both halves are correct; what was missing was giving the voice BACK. Walking out
//of a painted bed and back in left it silent for the rest of the session, because sync() only
//ever asked whether the ENTRY was live, never whether it still had a voice.
test('adapter: re-spawns a live entry whose voice the engine reclaimed', () => {
  const eng = new FakeEngine(8);
  const bound = Object.create(null);                    //sourceId → voice, like VoicePool.byId
  eng.pool.get = (id) => bound[id] || null;
  eng.spawn = function(id){ this.spawned.push(id); bound[id] = { active: true }; };

  const st = streamerWith([{ id: 'A', kind: 'point', assetId: 'a', position: [5, 0, 0] }]);
  const ad = new RA.SceneAdapter({ engine: eng, streamer: st, maxSources: 8 });

  ad.update(0.016, { position: { x: 0, y: 0, z: 0 } });
  eq(eng.spawned.length, 1, 'spawned once');
  const id = ad_idOf(ad, 'A');

  ad.update(0.016, { position: { x: 0, y: 0, z: 0 } });
  eq(eng.spawned.length, 1, 'a healthy voice is left alone — no re-spawn churn');

  delete bound[id];                                     //Engine.update reclaimed it
  ad.update(0.016, { position: { x: 0, y: 0, z: 0 } });
  eq(eng.spawned.length, 2, 'the reclaimed voice is given back');
  eq(eng.spawned[1], id, 'and on the SAME slot, so the resolver keeps driving it');
  ok(ad.live['A'] && ad_idOf(ad, 'A') === id, 'the entry stays live throughout');
});

test('adapter: extra (hand-placed) emitters resolve and track live position', () => {
  const eng = new FakeEngine(8);
  const st = streamerWith([]);
  const ad = new RA.SceneAdapter({ engine: eng, streamer: st, maxSources: 8 });
  const entry = { id: 'hand', kind: 'point', assetId: 'a', position: [2, 0, 0] };
  ad.extraEmitters.push(entry);
  ad.update(0.016, { position: { x: 0, y: 0, z: 0 } });
  ok(ad.live['hand'], 'hand-placed emitter went live');
  entry.position[0] = 9; //move it
  ad.update(0.016, { position: { x: 0, y: 0, z: 0 } });
  approx(ad.live['hand'].emitter.position.x, 9, 1e-9, 'live position tracked the entry');
});

//--- listener pose from a real (mocked) THREE matrixWorld -------------------
//THREE column-major basis: X=[0,1,2], Y(up)=[4,5,6], Z=[8,9,10], pos=[12,13,14].
//Cameras/A-Frame entities FACE −Z, so forward must be the negated Z basis, and up must
//come from the rotated Y basis — NOT Object3D.up, which is a static lookAt hint.
test('adapter: matrixWorld pose — forward is −Z basis, up is rotation-aware', () => {
  const eng = new FakeEngine(8);
  const ad = new RA.SceneAdapter({ engine: eng, maxSources: 8 });

  //Identity rotation at (3, 1.6, −2): faces −z, up +y, position read from the matrix.
  ad.setListenerFromObject({ matrixWorld: { elements: [1,0,0,0, 0,1,0,0, 0,0,1,0, 3,1.6,-2,1] } });
  approx(ad.listenerPos.x, 3, 1e-9, 'world position x from matrix');
  approx(ad.listenerPos.y, 1.6, 1e-9, 'world position y from matrix');
  approx(eng.listener.o.fz, -1, 1e-9, 'identity pose faces −z');
  approx(eng.listener.o.uy, 1, 1e-9, 'identity up is +y');

  //180° yaw about Y: the old getWorldDirection(+Z) reading would report −z here (i.e.
  //"still facing forward") — the matrix −Z basis correctly flips to +z.
  ad.setListenerFromObject({ matrixWorld: { elements: [-1,0,0,0, 0,1,0,0, 0,0,-1,0, 0,0,0,1] } });
  approx(eng.listener.o.fz, 1, 1e-9, 'yawed 180° ⇒ faces +z');

  //90° pitch up (looking at the sky): forward → +y AND up rotates to +z. The static
  //`up` hint on the object stays (0,1,0); the matrix must win or the basis degenerates.
  ad.setListenerFromObject({
    matrixWorld: { elements: [1,0,0,0, 0,0,1,0, 0,-1,0,0, 0,0,0,1] },
    up: { x: 0, y: 1, z: 0 }
  });
  approx(eng.listener.o.fy, 1, 1e-9, 'pitched 90° ⇒ faces +y');
  approx(eng.listener.o.uz, 1, 1e-9, 'up rotated to +z (matrix beats the static hint)');
});

done();
