//bugfixes.test — one test for each bug fixed in 0.1.1 that the other files do not cover.
//(The A-Frame components' own are in a-sound.test.js, the bank's head pan in recipe-bank.test.js.)

const { OfflineAudioContext } = require('node-web-audio-api');
const Echo = require('./load-core');
const { test, eq, ok, approx, done } = require('./_runner');
const T = Echo.core.thread, F = T.FIELD, S = Echo.core.spatializer, EM = Echo.core.emitters, R = Echo.runtime.streaming;
const SR = 44100;

console.log('bug fixes, 0.1.1');

function sine(ctx, freq, secs){
  const b = ctx.createBuffer(1, Math.floor(SR * secs), SR), d = b.getChannelData(0);
  for(let i = 0; i < d.length; i++) d[i] = Math.sin(2 * Math.PI * freq * i / SR);
  return b;
}
function slots(gains){
  const a = new Float32Array(gains.length * T.FIELDS_PER_SOURCE);
  gains.forEach((g, i) => {
    const b = i * T.FIELDS_PER_SOURCE;
    if(g == null) return;
    a[b + F.flags] = T.FLAG_ACTIVE; a[b + F.gain] = g; a[b + F.lpfCutoff] = 22050; a[b + F.hpfCutoff] = 20;
    a[b + F.posZ] = -1; a[b + F.coneInnerDeg] = 360; a[b + F.playbackRate] = 1;
  });
  return a;
}
function maxStep(d, from, to){ let m = 0; for(let i = from + 1; i < to; i++) m = Math.max(m, Math.abs(d[i] - d[i - 1])); return m; }

test('head offset: turns with the head', () => {
  const em = new EM.ListenerAttachedEmitter({ offset: { x: 0.09, y: 0, z: 0 } }), s = new Float32Array(T.FIELDS_PER_SOURCE);
  const at = o => { em.toSlot(s, 0, { position: { x: 5, y: 5, z: 5 }, orient: o }); return [s[F.posX], s[F.posY], s[F.posZ]]; };
  const near = (p, q, m) => p.forEach((v, i) => approx(v, q[i], 1e-6, m + ' axis ' + i));
  near(at({ fx: 0, fy: 0, fz: -1, ux: 0, uy: 1, uz: 0 }), [0.09, 0, 0], 'facing −z');
  near(at({ fx: 0, fy: 0, fz: 1, ux: 0, uy: 1, uz: 0 }), [-0.09, 0, 0], 'facing +z');
  near(at({ fx: 1, fy: 0, fz: 0, ux: 0, uy: 1, uz: 0 }), [0, 0, 0.09], 'facing +x');
  near(at(undefined), [0.09, 0, 0], 'no orientation');
});

test('head offset: the resolver (threaded path) knows the orientation too', () => {
  const r = new Echo.core.worker.PhysicsResolver({ maxSources: 1 }), snap = new T.LocalSnapshot(1, null);
  r.setEmitters([{ kind: 'listener', id: 0, offset: { x: 0.09, y: 0, z: 0 } }]);
  r.setListener({ position: [1, 2, 3], orient: { fx: 0, fy: 0, fz: 1, ux: 0, uy: 1, uz: 0 } });
  r.resolve(snap);
  approx(snap.floats[F.posX], -0.09, 1e-6);
});

test('bank: ears pan to their own side, whichever way the head faces', () => {
  const B = Object.create(S.RecipeBank.prototype), sent = [];
  Object.assign(B, { ctx: { currentTime: 0 }, ready: true, records: Object.create(null), maxVoices: 8, nDirect: 0, nBuses: 16,
    _pending: [], _tgt: {}, _right: { x: 1, y: 0, z: 0 }, _lastPump: -1, node: { port: { postMessage: m => sent.push(m.batch) } } });
  const desc = { kind: 'recipe', recipe: Echo.core.texture.WindRecipe.recipeFor('ear'), drivers: { U: 8, Ufree: 8, Umean: 8, gain: 1 } };
  B.add(0, desc);
  const look = (x, fz) => {
    B.setOrientation({ fx: 0, fy: 0, fz: fz, ux: 0, uy: 1, uz: 0 });
    const s = slots([1]); s[F.posX] = x; s[F.posZ] = 0;
    B.applySlot(0, s, 0); B.pump(true);
    const batch = sent[sent.length - 1], p = batch[batch.length - 1].buf;
    return { out: p[9], L: p[7], R: p[8] };
  };
  let p = look(0.09, -1); eq(p.out, -2, 'on the head bus'); ok(p.R > 0.99 && p.L < 0.01, 'right ear, facing −z');
  p = look(-0.09, 1); ok(p.R > 0.99 && p.L < 0.01, 'the same ear, facing +z');
  p = look(0, -1); approx(p.L, p.R, 1e-6, 'dead centre');
  p = look(5, -1); eq(p.out, -1, 'walked away from: no longer a head voice');
});

test('more loops than voices: the loudest play and nothing restarts', () => {
  const ctx = new OfflineAudioContext(2, SR, SR), e = S.Engine.create(ctx, { maxVoices: 4, reverb: { parametric: true } });
  const A = new Echo.runtime.adapters.SceneAdapter({ engine: e, maxSources: 16 }), buf = sine(ctx, 100, 1);
  let n = 0; const spawn = e.spawn; e.spawn = function(){ n++; return spawn.apply(this, arguments); };
  //Far to near, so the first four taken are the wrong ones.
  for(let i = 0; i < 8; i++) A.extraEmitters.push({ id: 'e' + i, kind: 'point', loop: true, position: [Math.pow(3, 7 - i), 0, 0], buffer: buf });
  const run = k => { n = 0; for(let f = 0; f < k; f++) A.update(1 / 60, null); return n; };
  const playing = () => A.extraEmitters.filter(x => e.pool.get(A.live[x.id].id)).map(x => x.id).join();
  run(5); eq(playing(), 'e4,e5,e6,e7', 'the four nearest'); eq(run(60), 0, 'settled');
  A.extraEmitters[0].position[0] = 0.5; run(2);
  eq(playing(), 'e0,e5,e6,e7', 'one that comes close takes the quietest voice'); eq(run(60), 0, 'and it settles again');
  A.extraEmitters.pop(); run(2); eq(playing(), 'e0,e4,e5,e6', 'a voice given up goes to the next in line');
});

//(node-web-audio-api panics on an offline suspend(), so nothing here can act mid-render: these two
//move the clock by hand. browser/bugfixes.html renders the steal for real and measures the step.)
function clocked(ctx){
  let now = 0;
  return { ctx: new Proxy(ctx, { get: (o, k) => { if(k === 'currentTime') return now; if(k === 'state') return 'running'; const v = o[k]; return typeof v === 'function' ? v.bind(o) : v; } }),
           at: t => { now = t; } };
}

test('stealing a busy voice: the old sound fades on its own chain, the new one starts on another', () => {
  const real = new OfflineAudioContext(2, SR, SR), { ctx, at } = clocked(real);
  const e = S.Engine.create(ctx, { reverb: { parametric: true }, maxVoices: 1, connectDestination: false });
  e.spawn(0, sine(real, 100, 1), { loop: true }); e.update(slots([1]), 1);
  const old = e.pool.get(0); at(0.5);
  e.spawn(1, sine(real, 100, 1), { loop: true });
  const now = e.pool.get(1);
  ok(now && now !== old, 'another chain'); ok(!e.pool.get(0), 'the old source has lost its voice');
  approx(old._releaseUntil, 0.54, 1e-9, 'and is fading'); eq(e.pool.activeCount(), 1, 'capacity still counts sources');
  e.spawn(1, sine(real, 100, 1), { loop: true });
  ok(e.pool.get(1) !== now && now._releaseUntil > 0.5, 'restarting a sounding source does the same');
  for(let i = 2; i < 40; i++) ok(e.spawn(i, sine(real, 100, 1), {}), 'a burst of steals always finds a voice');
  eq(e.pool.activeCount(), 1);
});

test('playlist: a track shorter than the crossfade plays through, once', () => {
  const P = new Echo.core.playlist.Playlist({ id: 'p', maskId: 0, tracks: [{ assetId: 'a' }, { assetId: 'b' }] }, { durationOf: () => 2.5 });
  P.setActive(true, null);
  let plays = 0, fade = 0;
  for(let i = 0; i < 300; i++) for(const op of P.tick(1 / 60)) if(op.op === 'play'){ plays++; fade = op.fadeInSec; }
  ok(plays >= 4 && plays <= 5, plays + ' starts in 5 s');
  approx(fade, 1.25, 1e-9, 'half its length');
});

test('length counts the playback rate: playlist, one-shots, water contacts', () => {
  const P = new Echo.core.playlist.Playlist({ id: 'p', maskId: 0, crossfadeSec: 0, tracks: [{ assetId: 'a', playbackRate: 0.5 }, { assetId: 'b' }] }, { durationOf: () => 10 });
  P.setActive(true, null);
  let t = 0, at = null; P.tick(0);
  while(at == null && t < 60){ t += 0.1; if(P.tick(0.1).some(o => o.op === 'play')) at = t; }
  approx(at, 20, 0.2, 'half speed: 20 s');

  let freed = null, clock = 0, fired = false;
  const H = new Echo.runtime.EcotopeHost({
    engine: { setLiveCount(){}, tick(){ if(fired) return []; fired = true; return [{ assetId: 'x', playbackRate: 0.7, position: { x: 0, y: 0, z: 0 } }]; } },
    ports: { allocId: () => 1, resolve: () => ({ duration: 2 }), free: () => { freed = clock; } } });
  while(freed == null && clock < 10){ clock += 0.01; H.tick(0.01, {}, null); }
  ok(freed > 2 / 0.7 && freed < 2 / 0.7 + 0.2, 'freed at ' + freed.toFixed(2) + ' s');

  const WC = Echo.core.texture.WaterContact;
  const pl = new WC.Player({ extraEmitters: [] }, { _now: () => 0, request: () => ({ layers: [{ gain: 1, delay: 0, buffer: { duration: 1 } }] }) });
  pl.play({ set: 's', rate: 0.5 }, { x: 0, y: 0, z: 0 });
  approx(pl.live[0].until, 2.1, 1e-9);
});

const later = () => new Promise(r => setTimeout(r, 0));
function streamer(n, fetcher, opts){
  const st = new R.SoundscapeStreamer(Object.assign({ fetcher: fetcher, decode: async a => ({ a }) }, opts));
  st.manifest = { emitters: [], assets: [] };
  for(let i = 0; i < n; i++){ st.manifest.assets.push({ id: 'a' + i, url: i + '.ogg' }); st.manifest.emitters.push({ id: 'e' + i, assetId: 'a' + i, position: [0, 0, 0] }); }
  st._assetById = R.indexAssets(st.manifest);
  return st;
}
const O = { x: 0, y: 0, z: 0 };

test('streaming: more clips in range than the cache holds still settles', async () => {
  let n = 0;
  const st = streamer(40, async () => { n++; return { ok: true, arrayBuffer: async () => 1 }; });
  for(let i = 0; i < 20; i++){ st.update(O); await later(); await later(); }
  eq(n, 40, 'one fetch each');
  st.manifest.emitters.length = 0; st.update(O);
  st.cache.set('other', {});
  eq(st.cache.map.size, 32, 'and back to the budget once they are out of range');
});

test('streaming: a hand-placed emitter\'s clip is asked for until it arrives, and kept', async () => {
  const st = streamer(1, async () => ({ ok: true, arrayBuffer: async () => 1 }));
  st.manifest.emitters = [];
  const m = st.manifest; st.manifest = null;
  st.update(O, null, [{ assetId: 'a0' }]);                 //before the manifest: nothing to ask yet
  st.manifest = m;
  st.update(O, null, [{ assetId: 'a0' }]); await later(); await later();
  ok(st.cache.has('a0') && st.cache.pinned.has('a0'));
});

test('streaming: a failed download is retried after a rest, not every frame and not never', async () => {
  let n = 0, t = 0, up = false;
  const st = streamer(1, async () => { n++; return up ? { ok: true, arrayBuffer: async () => 1 } : { ok: false, status: 503 }; }, { now: () => t });
  const run = async s => { t = s; st.update(O); await later(); await later(); };
  await run(0); await run(1); await run(4); eq(n, 1, 'rests 5 s');
  await run(5.1); eq(n, 2); await run(12); eq(n, 2, 'then 10');
  up = true; await run(16); eq(n, 3); ok(st.cache.has('a0'), 'back');
});

test('water clips: a failed download is retried after a rest', async () => {
  const save = globalThis.fetch, warn = console.warn, WC = Echo.core.texture.WaterContact; let n = 0, t = 0;
  const bad = async () => { n++; throw new Error('offline'); };
  globalThis.fetch = bad; console.warn = () => {};
  try {
    const B = Object.create(S.RecipeBank.prototype); B.ctx = { get currentTime(){ return t; } };
    const go = async s => { t = s; B._ensureClip('c'); for(let i = 0; i < 6; i++) await later(); };
    await go(0); eq(B.clipState('c'), 'failed'); await go(3); eq(n, 1); await go(6); eq(n, 2, 'bank');
    n = 0; t = 0;
    const L = new WC.Library({ get currentTime(){ return t; } }, { fetch: bad, base: '/' });
    const ask = async s => { t = s; L.request({ set: 'x' }); for(let i = 0; i < 6; i++) await later(); };
    await ask(0); await ask(3); eq(n, 1); await ask(6); eq(n, 2, 'contacts');
  } finally { globalThis.fetch = save; console.warn = warn; }
});

test('streaming: an emitter streams as far as it carries, not just to streamRadius', () => {
  const at = (d, o) => R.selectActive([Object.assign({ id: 'e', position: [d, 0, 0] }, o)], O, 64).length === 1;
  ok(at(150, { refDistance: 8, maxDistance: 200 }), 'a far-carrying source at 150 m');
  ok(!at(210, { refDistance: 8, maxDistance: 200 }), 'not past its maxDistance');
  ok(!at(70, {}), 'none stated: streamRadius, as before');
  ok(at(60, { maxDistance: 20 }), 'streamRadius is still the least');
  ok(!at(500, { refDistance: 1, maxDistance: 10000 }), '10000 means "no limit", not "stream the world"');
});

const mod = Echo.core.worklet.recipeBankModule({}), TX = Echo.core.texture;
test('noise tables loop without a seam', () => {
  const b = new mod.Bank(48000, {}), ctx = new OfflineAudioContext(1, 128, 48000);
  //The step over the wrap against the RMS step inside; averaged over tables, since one is a lottery.
  const seam = make => {
    let w = 0, k = 24;
    for(let r = 0; r < k; r++){
      const d = make(); let s = 0; for(let i = 1; i < 20000; i++) s += (d[i] - d[i - 1]) ** 2;
      w += (d[0] - d[d.length - 1]) ** 2 / (s / 19999);
    }
    return Math.sqrt(w / k);
  };
  ['white', 'pink', 'brown', 'blue'].forEach((c, i) => {
    let r = seam(() => { b.carriers = []; return b.carrier(i); }); ok(r < 2, 'bank ' + c + ' ×' + r.toFixed(1));
    if(c === 'brown'){ r = seam(() => { ctx.__echoWindBufs = null; return TX.RecipeVoice.carrier(ctx, c).getChannelData(0); }); ok(r < 2, 'node ' + c + ' ×' + r.toFixed(1)); }
  });
  for(const q of [0, 6]){
    const lowest = d => { let m = 0; for(const v of d) if(v < m) m = v; return m; };
    let d = b.modulator(q), n = TX.RecipeVoice.modulator(ctx, q / 10).getChannelData(0);
    ok(lowest(d) >= -1.000001 && lowest(n) >= -1.000001, 'the envelope never folds through zero');
    for(const x of [d, n]){
      let s = 0; for(let i = 1; i < x.length; i++) s += (x[i] - x[i - 1]) ** 2;
      const r = Math.abs(x[0] - x[x.length - 1]) / Math.sqrt(s / x.length);
      ok(r < 8, 'modulator ' + q + ' wrap ×' + r.toFixed(1));
    }
  }
});

test('ecotope: one-shots stay above the ground, except with you in a cave', () => {
  const slope = x => x * Math.tan(Math.PI / 6);
  const E = new Echo.core.ecotope.EcotopeEngine({ heightAt: x => slope(x) });
  E.addPool({ id: 'p', entries: [{ assetId: 'a' }], spawn: { minInterval: 0, maxInterval: 0, scatter: [5, 30], elevation: [-10, 30] } });
  const under = y => { let n = 0; for(let i = 0; i < 500; i++) for(const d of E.tick(1, { listener: { position: { x: 0, y: y, z: 0 } } })) if(d.position.y < slope(d.position.x)) n++; return n; };
  eq(under(1.6), 0, 'on a 30° slope');
  ok(under(-20) > 400, '20 m underground, they stay down there');
  E.heightAt = () => NaN; under(1.6);                     //unstreamed: nothing thrown, nothing moved
});

test('reverb: a new room crossfades in, and the latest asked for wins', async () => {
  const real = new OfflineAudioContext(2, 2 * SR, SR), { ctx, at } = clocked(real), rv = new S.ReverbBus(ctx, { wet: 1, rt60: 1 });
  //A constant into unit impulses: the output is exactly the two fades' sum.
  const imp = () => { const b = real.createBuffer(2, 1, SR); b.getChannelData(0)[0] = b.getChannelData(1)[0] = 1; return b; };
  rv.setImpulse(imp()); const first = rv.convolver;
  const src = real.createConstantSource(); src.connect(rv.input); src.start(); rv.output.connect(real.destination);
  at(0.5); rv.setImpulse(imp());
  ok(rv.convolver !== first && rv._old.conv === first, 'both alive');
  const during = rv.convolver;
  rv.setRoom({ low: 3, mid: 3, high: 3 }, 0, 1); rv.setRoom({ low: 2, mid: 2, high: 2 }, 0, 1);
  ok(rv.convolver === during && rv._later, 'held, not swapped in mid-fade');
  const d = (await real.startRendering()).getChannelData(0);
  const level = d[Math.floor(0.4 * SR)];                  //(the convolver normalises, so it is small)
  ok(level > 0 && maxStep(d, Math.floor(0.45 * SR), Math.floor(1.2 * SR)) < 0.01 * level, 'sounds, and never jumps');
  at(1.1); await new Promise(r => setTimeout(r, 700));
  approx(rv.rt60, 2, 1e-9, 'the last request');
  ok(rv.convolver !== during, 'made once the fade was over');
});

test('threaded engine: what was set before start() reaches the worker', async () => {
  const sent = [], save = globalThis.Worker;
  globalThis.Worker = function(){ this.postMessage = m => sent.push(m); this.terminate = () => {}; };
  try {
    const te = Echo.runtime.ThreadedEngine.create(new OfflineAudioContext(2, SR, SR), { sab: false, workerUrl: 'w.js', engine: { reverb: { parametric: true } } });
    te.setListener({ x: 1, y: 2, z: 3 }, { fx: 1, fy: 0, fz: 0, ux: 0, uy: 1, uz: 0 });
    te.setEmitters([{ kind: 'point', id: 0 }]); te.setEnv({ biome: 'b' }); te.setMedium('UNDERWATER', 0.5);
    te.setMasks({ m: 1 }); te.setProbeField({ p: 1 }); te.setLineOfSight({ boxes: [] });
    await te.start(); te.stop();
    const cmds = sent.map(m => m.cmd);
    eq(cmds[0], 'init', 'init first');
    ['listener', 'emitters', 'env', 'medium', 'masks', 'probeField', 'lineOfSight'].forEach(c => ok(cmds.includes(c), c));
    eq(sent.find(m => m.cmd === 'listener').orient.fx, 1, 'with the orientation');
  } finally { globalThis.Worker = save; }
});

done();
