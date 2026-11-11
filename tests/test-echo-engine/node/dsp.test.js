//dsp.test — the OfflineAudioContext tier of the pyramid. Renders deterministic buffers
//faster than real time and asserts NUMERICALLY against analytic truth (audio-math):
//
//  • distance attenuation model matches the inverse-square closed form
//  • the Engine's Gain node actually scales output by the param `gain`
//  • a hard-pan source produces the correct interaural level difference (ILD)
//  • the per-voice LPF actually rejects high frequencies when cutoff drops
//
//No threading: we craft a param Float32Array in the FROZEN schema layout and call
//Engine.update() directly — exactly the contract the Worker would satisfy. That is what
//makes the DSP unit-testable in CI under plain `node`.

const { OfflineAudioContext, AudioBuffer } = require('node-web-audio-api');
const Echo = require('./load-core');
const { test, eq, ok, approx, done } = require('./_runner');
const T = Echo.core.thread;
const M = Echo.core.spatializer;

console.log('dsp / spatializer');

const SR = 44100;

//--- helpers ----------------------------------------------------------------
function sineBuffer(ctx, freq, secs){
  const n = Math.floor(SR * secs);
  const buf = ctx.createBuffer(1, n, SR);
  const d = buf.getChannelData(0);
  for(let i = 0; i < n; i++) d[i] = Math.sin(2 * Math.PI * freq * i / SR);
  return buf;
}

//A fresh param snapshot with one source filled in. Defaults = omni, unity, wide-open.
function oneSourceParams(over){
  const fps = T.FIELDS_PER_SOURCE, F = T.FIELD;
  const a = new Float32Array(fps);
  a[F.flags] = T.FLAG_ACTIVE;
  a[F.gain] = 1;
  a[F.lpfCutoff] = 22050;
  a[F.hpfCutoff] = 20;
  a[F.reverbSend] = 0;
  a[F.posX] = 0; a[F.posY] = 0; a[F.posZ] = -1; //1 m in front
  a[F.coneInnerDeg] = 360;
  a[F.playbackRate] = 1;
  if(over) for(const k in over) a[F[k]] = over[k];
  return a;
}

//RMS of a channel over its second half (skips the setTargetAtTime ramp-in).
function rmsTail(channel){
  const start = Math.floor(channel.length / 2);
  let s = 0, n = 0;
  for(let i = start; i < channel.length; i++){ s += channel[i] * channel[i]; n++; }
  return Math.sqrt(s / n);
}

//Render a single 440 Hz source under `params`, return the stereo result buffer.
async function renderOne(params){
  const ctx = new OfflineAudioContext(2, SR, SR); //1 second
  const engine = M.Engine.create(ctx, { reverb: { parametric: true } });
  engine.spawn(0, sineBuffer(ctx, 440, 1.0), { loop: true });
  engine.update(params, 1);
  return ctx.startRendering();
}

//--- 1. analytic distance model ---------------------------------------------
test('distanceGain: a finite line is cylindrical near, spherical far, and a point when short', () => {
  const g = (d, L) => M.distanceGain('line', d, 8, 10000, 1, L);
  approx(g(8, 200), 1, 1e-9, 'full gain at the reference distance');
  const near = 20 * Math.log10(g(20, 2000) / g(10, 2000)), far = 20 * Math.log10(g(4000, 50) / g(2000, 50));
  approx(near, -3, 0.2, 'near a long line: 3 dB per doubling (' + near.toFixed(2) + ')');
  approx(far, -6, 0.05, 'far from a short one: 6 dB per doubling (' + far.toFixed(2) + ')');
  approx(g(80, 0.001), 8 / 80, 1e-4, 'a vanishing line is the inverse law');
  approx(g(80, 0), 8 / 80, 1e-12, 'and no length at all falls back to it');
});

test('distanceGain: with a reference length the line law carries spreading only, not length again', () => {
  const g = (d, L) => M.distanceGain('line', d, 8, 10000, 1, L, 100);
  approx(g(8, 100), 1, 1e-12, 'the reference line at the reference distance is still exactly 1');
  //A recipe adds +6 dB for 4× the beach (amp ∝ √A). Near the line the extra beach is mostly
  //too far to matter, so the law must take nearly all of that back; far off, none of it.
  const nearDb = 20 * Math.log10(2 * g(8, 400) / g(8, 100));
  const farDb = 20 * Math.log10(2 * g(5000, 400) / g(5000, 100));
  ok(nearDb > 0 && nearDb < 1, '8 m from 400 m vs 100 m of beach: +' + nearDb.toFixed(2) + ' dB (physics: +0.35)');
  approx(farDb, 6.02, 0.05, 'far off, the 4× longer beach is 4× the power');
  approx(g(80, 0), Math.sqrt((1 / (2 * 80 * 80)) / (Math.atan(100 / 16) / 8 / 100)), 1e-9, 'zero length is a point of the same power');
});

test('distanceGain: inverse model is closed-form 1/d', () => {
  approx(M.distanceGain('inverse', 1, 1, 10000, 1), 1.0, 1e-9);
  approx(M.distanceGain('inverse', 2, 1, 10000, 1), 0.5, 1e-9);
  approx(M.distanceGain('inverse', 4, 1, 10000, 1), 0.25, 1e-9);
});

//--- 2. Gain node honours the param ----------------------------------------
test('engine: output level scales with param gain', async () => {
  const full = await renderOne(oneSourceParams({ gain: 1.0 }));
  const half = await renderOne(oneSourceParams({ gain: 0.5 }));
  const rFull = rmsTail(full.getChannelData(0)) + rmsTail(full.getChannelData(1));
  const rHalf = rmsTail(half.getChannelData(0)) + rmsTail(half.getChannelData(1));
  ok(rFull > 1e-4, 'audible at unity gain');
  approx(rHalf / rFull, 0.5, 0.05, 'half gain ⇒ ~half amplitude');
});

//--- 3. hard pan ⇒ interaural level difference ------------------------------
test('engine: hard-right source is louder in the right channel', async () => {
  //Place the source well to the right (+x) and close in front.
  const out = await renderOne(oneSourceParams({ posX: 8, posZ: -1 }));
  const l = rmsTail(out.getChannelData(0));
  const r = rmsTail(out.getChannelData(1));
  ok(r > l, 'right channel hotter for a right-side source (ILD sign)');
});

//--- 4. LPF actually rejects highs ------------------------------------------
test('engine: low LPF cutoff attenuates a high-frequency source', async () => {
  async function renderHigh(cutoff){
    const ctx = new OfflineAudioContext(2, SR, SR);
    const engine = M.Engine.create(ctx, { reverb: { parametric: true } });
    engine.spawn(0, sineBuffer(ctx, 8000, 1.0), { loop: true }); //8 kHz tone
    engine.update(oneSourceParams({ lpfCutoff: cutoff }), 1);
    const buf = await ctx.startRendering();
    return rmsTail(buf.getChannelData(0)) + rmsTail(buf.getChannelData(1));
  }
  const open = await renderHigh(22050);  //wide open
  const closed = await renderHigh(500);  //8 kHz is ~4 octaves above cutoff
  ok(open > 1e-4, 'tone passes when filter is open');
  ok(closed < open * 0.25, `low cutoff strongly attenuates 8 kHz (closed=${closed.toExponential(2)} open=${open.toExponential(2)})`);
});

//--- 5. integration: emitter → medium → engine → render --------------------
//Mirrors the standalone demo's loop: author a PointEmitter in world space, resolve it
//into the schema with toSlot(), optionally apply the underwater preset, then render.
const EM = Echo.core.emitters;
const MED = Echo.core.medium;

async function renderEmitter(emitter, listener, opts){
  const ctx = new OfflineAudioContext(2, SR, SR);
  const engine = M.Engine.create(ctx, { reverb: { parametric: true } });
  const floats = new Float32Array(T.FIELDS_PER_SOURCE);
  emitter.toSlot(floats, 0, listener, { air: MED.DEFAULTS });
  if(opts && opts.underwater) MED.applySlot(floats, 0, MED.UNDERWATER, 1);
  engine.spawn(emitter.id, sineBuffer(ctx, 440, 1.0), { loop: true });
  engine.update(floats, 1);
  return ctx.startRendering();
}

test('integration: emitter authored hard-right renders louder on the right', async () => {
  const e = new EM.PointEmitter({ id: 0, position: { x: 8, y: 0, z: -1 }, volume: 1, refDistance: 1 });
  const out = await renderEmitter(e, { position: { x: 0, y: 0, z: 0 } });
  const l = rmsTail(out.getChannelData(0)), r = rmsTail(out.getChannelData(1));
  ok(r > l, 'right-side emitter ⇒ right channel hotter through the full author path');
});

//--- 6. spawn grace: threaded-path race protection ---------------------------
//On the Worker paths a voice is spawned main-thread but its slot only goes active after a
//producer round-trip; stale in-flight frames still read it inactive. The Engine must not
//free a fresh voice on those frames — only once the slot was CONFIRMED active, or the
//spawn grace lapsed.
test('engine: spawn grace shields a fresh voice from stale inactive frames', () => {
  const ctx = new OfflineAudioContext(2, SR, SR);
  const engine = M.Engine.create(ctx, { reverb: { parametric: true } });
  engine.spawn(0, sineBuffer(ctx, 440, 0.1), { loop: true });
  const inactive = new Float32Array(T.FIELDS_PER_SOURCE);   //flags=0: pre-spawn frame
  engine.update(inactive, 1);
  ok(engine.pool.get(0), 'voice survives a stale inactive frame during grace');
  engine.update(oneSourceParams(), 1);                      //slot confirmed active
  engine.update(inactive, 1);                               //emitter genuinely removed
  ok(!engine.pool.get(0), 'confirmed voice frees when its slot goes inactive');
});

test('engine: lapsed grace frees an unconfirmed voice', () => {
  const ctx = new OfflineAudioContext(2, SR, SR);
  //spawnGraceSec:-1 = grace already expired (offline currentTime sits at 0).
  const engine = M.Engine.create(ctx, { reverb: { parametric: true }, spawnGraceSec: -1 });
  engine.spawn(0, sineBuffer(ctx, 440, 0.1), { loop: true });
  engine.update(new Float32Array(T.FIELDS_PER_SOURCE), 1);
  ok(!engine.pool.get(0), 'expired grace ⇒ inactive slot frees the voice');
});

//--- 7. ThreadedEngine lifecycle: stop() → start() resumes -------------------
//Node has no Worker/rAF, so this exercises the main-thread resolver path on the
//setTimeout loop — the same _loop/_loopActive machinery every fallback tier uses.
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
test('threaded engine: stop() then start() resumes the frame loop', async () => {
  const ctx = new OfflineAudioContext(2, SR, SR);
  const te = Echo.runtime.ThreadedEngine.create(ctx, { sab: false, worker: false, maxSources: 4 });
  await te.start();
  await wait(60);
  ok(te.frames > 0, 'frames tick after start');
  te.stop();
  await wait(30);                       //let any in-flight timeout drain
  const atStop = te.frames;
  await wait(60);
  eq(te.frames, atStop, 'no frames while stopped');
  await te.start();
  await wait(60);
  ok(te.frames > atStop, 'frames resume after restart');
  te.stop();
});

test('reverb: 3-band IR decays each band at its own rt60; echoDensity shapes the early section', () => {
  const ctx = new OfflineAudioContext(2, SR, SR);
  const bus = new M.ReverbBus(ctx, { parametric: true });   //fallback graph; we only use generateImpulse
  //Bright-bass room: lows ring 1.5 s, highs die in 0.3 s.
  const ir = bus.generateImpulse({ low: 1.5, mid: 0.8, high: 0.3 }, 0.01, 1);
  eq(ir.length, Math.floor(0.01 * SR) + Math.floor(1.5 * SR), 'IR spans preDelay + the longest band');
  const d = ir.getChannelData(0), pre = Math.floor(0.01 * SR);
  //Split the tail with the same one-pole scheme the generator used; compare early vs
  //late energy per band — the high band must decay much faster than the low band.
  const kLow = 1 - Math.exp(-2 * Math.PI * 250 / SR);
  const kMid = 1 - Math.exp(-2 * Math.PI * 2500 / SR);
  const tail = ir.length - pre;
  const early = [0, 0, 0], late = [0, 0, 0];   //[low, mid, high] energy
  let lp1 = 0, lp2 = 0;
  for(let n = 0; n < tail; n++){
    const s = d[pre + n];
    lp1 += kLow * (s - lp1); lp2 += kMid * (s - lp2);
    const bLow = lp1, bHigh = s - lp2;
    const bin = (n < tail * 0.1) ? early : (n > tail * 0.5 ? late : null);
    if(bin){ bin[0] += bLow * bLow; bin[2] += bHigh * bHigh; }
  }
  const decayLow = late[0] / (early[0] || 1e-12), decayHigh = late[2] / (early[2] || 1e-12);
  ok(decayHigh < decayLow * 0.5,
     'high band decays much faster than low (late/early ' + decayHigh.toExponential(2) + ' vs ' + decayLow.toExponential(2) + ')');
  //echoDensity: a sparse room's early section is spiky (slapback taps), a dense one smooth.
  const crest = (buf) => {
    const c = buf.getChannelData(0), p2 = Math.floor(0.01 * SR);
    const n = Math.min(Math.floor(0.12 * SR), buf.length - p2);
    let peak = 0, sum = 0;
    for(let i = 0; i < n; i++){ const v = Math.abs(c[p2 + i]); if(v > peak) peak = v; sum += v * v; }
    return peak / Math.sqrt(sum / n || 1e-12);
  };
  const sparse = bus.generateImpulse({ low: 1.0, mid: 1.0, high: 1.0 }, 0.01, 0.1);
  const dense  = bus.generateImpulse({ low: 1.0, mid: 1.0, high: 1.0 }, 0.01, 1.0);
  ok(crest(sparse) > crest(dense) * 1.5,
     'sparse (echoDensity 0.1) early section is spikier than dense (crest ' +
     crest(sparse).toFixed(1) + ' vs ' + crest(dense).toFixed(1) + ')');
});

test('threaded engine: setProbeField reaches the resolver (set before start) and samples the room', async () => {
  const ctx = new OfflineAudioContext(2, SR, SR);
  const te = Echo.runtime.ThreadedEngine.create(ctx, { sab: false, worker: false, maxSources: 4 });
  //Tiny uniform probe field: 2×2×2 grid, every probe the same fingerprint (v2 fields).
  const B = Echo.core.bake;
  const stride = B.PROBE_FIELDS.length;
  const floats = new Float32Array(8 * stride);
  for (let p = 0; p < 8; p++) {
    floats[p * stride + 0] = 1.4;    //rt60Low
    floats[p * stride + 1] = 1.2;    //rt60Mid
    floats[p * stride + 2] = 0.9;    //rt60High
    floats[p * stride + 3] = 0.03;   //preDelay
    floats[p * stride + 4] = 0.5;    //reverbGain
    floats[p * stride + 5] = 0.7;    //echoDensity
  }
  const field = B.probeField.fromPacked({
    version: B.PROBE_FORMAT_VERSION,
    bounds: { min: { x: 0, y: 0, z: 0 }, max: { x: 10, y: 10, z: 10 } },
    dims: { nx: 2, ny: 2, nz: 2 }, stride, fields: B.PROBE_FIELDS.slice()
  }, floats);
  ok(field, 'fromPacked builds the tiny field');
  te.setProbeField(field);                 //BEFORE start: must survive into the resolver
  await te.start();
  ok(te.resolver && te.resolver.probeField === field, 'pre-start field replays onto the resolver');
  await wait(60);
  ok(te.resolver.probeSample && Math.abs(te.resolver.probeSample.rt60Mid - 1.2) < 1e-3,
     'resolve() samples the listener room fingerprint from the field');
  //stop() → start() must not lose the field (the resolver is rebuilt).
  te.stop();
  await te.start();
  ok(te.resolver && te.resolver.probeField === field, 'field survives a stop()/start() cycle');
  te.setProbeField(null);
  ok(te.resolver.probeField === null, 'null clears the field (back to distance-only)');
  te.stop();
});

test('integration: underwater preset shrinks the interaural level difference', async () => {
  const e = new EM.PointEmitter({ id: 0, position: { x: 8, y: 0, z: -1 }, volume: 1, refDistance: 1 });
  const dry = await renderEmitter(e, { position: { x: 0, y: 0, z: 0 } });
  const wet = await renderEmitter(e, { position: { x: 0, y: 0, z: 0 } }, { underwater: true });
  const ildDry = rmsTail(dry.getChannelData(1)) - rmsTail(dry.getChannelData(0));
  const ildWet = rmsTail(wet.getChannelData(1)) - rmsTail(wet.getChannelData(0));
  ok(ildDry > 0, 'dry source is lateralised right');
  ok(ildWet < ildDry, 'underwater collapses spatialisation (smaller L/R gap)');
});

//--- release fades ----------------------------------------------------------
//free() used to set gain.value = 0 on a running source, which is a step discontinuity —
//i.e. an audible click on EVERY voice free: an emitter leaving stream radius, a stolen
//voice, an ecotope one-shot ageing out, a bed crossing a region edge. The upcoming phases
//multiply that churn, so the fade is a prerequisite, not a polish item.

//Largest absolute sample-to-sample jump in a channel — a click is a big one.
function maxStep(ch, from, to){
  let m = 0;
  for(let i = Math.max(1, from); i < to; i++){
    const d = Math.abs(ch[i] - ch[i - 1]);
    if(d > m) m = d;
  }
  return m;
}

test('release: a freed voice fades instead of stepping to zero', async () => {
  const ctx = new OfflineAudioContext(2, SR, SR);
  const engine = M.Engine.create(ctx, { reverb: { parametric: true }, releaseSec: 0.04 });
  engine.spawn(0, sineBuffer(ctx, 440, 1.0), { loop: true });
  engine.update(oneSourceParams({ gain: 1.0 }), 1);
  engine.free(0);                       //schedules the ramp at ctx.currentTime (= 0)
  const out = await ctx.startRendering();
  const ch = out.getChannelData(0);

  //Fade window is [0, 0.04 s]; by ~3 tau the source is stopped and silent.
  const fadeEnd = Math.floor(0.04 * SR);
  let tail = 0;
  for(let i = fadeEnd + 64; i < ch.length; i++) tail += ch[i] * ch[i];
  const tailRms = Math.sqrt(tail / Math.max(1, ch.length - fadeEnd - 64));
  ok(tailRms < 1e-3, 'silent after the fade window (source actually stopped)');

  //A 440 Hz sine at full scale steps by at most ~0.063 between samples at 44.1 kHz; a hard
  //cut from a non-zero sample would step by up to 1.0. Allow generous headroom.
  ok(maxStep(ch, 1, ch.length) < 0.2, 'no step discontinuity anywhere — the click is gone');
});

test('release: play() cancels a pending fade instead of fighting it', async () => {
  //THE TRAP the fade introduces: a recycled voice still running its ramp-to-zero would drag
  //the NEW source toward silence. play() must cancel and re-pin the gain.
  const ctx = new OfflineAudioContext(2, SR, SR);
  const engine = M.Engine.create(ctx, { reverb: { parametric: true }, releaseSec: 0.25 });
  engine.spawn(0, sineBuffer(ctx, 440, 1.0), { loop: true });
  engine.update(oneSourceParams({ gain: 1.0 }), 1);
  engine.free(0);                       //long fade pending…
  engine.spawn(0, sineBuffer(ctx, 440, 1.0), { loop: true }); //…immediately reused
  engine.update(oneSourceParams({ gain: 1.0 }), 1);
  const out = await ctx.startRendering();
  ok(rmsTail(out.getChannelData(0)) > 1e-3,
     'the reused voice is audible — the stale ramp did not drag it to zero');
});

//The pool's free-list has to actually work. free() used to leave `sourceId` set, so the
//free-scan in allocate() ("skip anything with sourceId !== -1") marked every freed voice busy
//forever: after the first free the pool never found a free voice again and fell through to
//_steal() on every allocation. That still returns a voice, so nothing looks wrong — but
//stealing UNBINDS whatever it takes, so spawning one source could silence another.
test('pool: freed voices go back on the free list, so allocate never has to steal', async () => {
  const ctx = new OfflineAudioContext(2, SR, SR);
  const engine = M.Engine.create(ctx, { reverb: { parametric: true }, maxVoices: 4 });
  const pool = engine.pool;

  engine.spawn(0, sineBuffer(ctx, 440, 1.0), { loop: true });
  eq(pool.activeCount(), 1, 'one voice bound');
  engine.free(0);
  eq(pool.activeCount(), 0, 'and released — activeCount reads the same field the scan does');

  //Two live sources at once. If allocate() were stealing, the second would evict the first.
  engine.spawn(1, sineBuffer(ctx, 440, 1.0), { loop: true });
  engine.spawn(2, sineBuffer(ctx, 660, 1.0), { loop: true });
  ok(pool.get(1) && pool.get(2), 'both live');
  ok(pool.get(1) !== pool.get(2), 'on different voices');
  eq(pool.activeCount(), 2, 'and the pool agrees');
});

done();
