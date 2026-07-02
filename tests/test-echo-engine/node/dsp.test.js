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

test('integration: underwater preset shrinks the interaural level difference', async () => {
  const e = new EM.PointEmitter({ id: 0, position: { x: 8, y: 0, z: -1 }, volume: 1, refDistance: 1 });
  const dry = await renderEmitter(e, { position: { x: 0, y: 0, z: 0 } });
  const wet = await renderEmitter(e, { position: { x: 0, y: 0, z: 0 } }, { underwater: true });
  const ildDry = rmsTail(dry.getChannelData(1)) - rmsTail(dry.getChannelData(0));
  const ildWet = rmsTail(wet.getChannelData(1)) - rmsTail(wet.getChannelData(0));
  ok(ildDry > 0, 'dry source is lateralised right');
  ok(ildWet < ildDry, 'underwater collapses spatialisation (smaller L/R gap)');
});

done();
