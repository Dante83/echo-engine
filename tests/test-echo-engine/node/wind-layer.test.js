//wind-layer.test — THE PLUMBING, not the law.
//
//The model tests in a-faraway-land's tests/test-wind-sound prove that a wind descriptor says
//what the physics says. They cannot prove that the descriptor ever reaches a speaker, and in
//this pair of repos that is the failure that actually happens: a feature silently switched off,
//everything green, nothing in any console. So this tier renders REAL AUDIO through the REAL
//graph — node-web-audio-api's OfflineAudioContext, the real SceneAdapter, the real Engine, the
//real frozen param schema — and asserts that samples come out and change when the wind does.
//
//What it is built to catch, all of which are silent:
//  · an entry shape the adapter does not spawn (wrong kind, missing field) → no voice, no error
//  · `textureDesc` not reaching spawnTexture → a voice that plays nothing
//  · the position object being COPIED rather than shared → a source that never pans
//  · SceneAdapter.update's per-frame position refresh writing over a SHARED position
//    object → a NaN gain and an AudioParam throw on the first frame a voice is live
//  · a key that churns per frame → a voice that restarts, i.e. a click, every frame
//  · retune not reaching the running generator → wind that never responds to wind

const { OfflineAudioContext } = require('node-web-audio-api');
const Echo = require('./load-core');
const { test, eq, ok, approx, done } = require('./_runner');
const note = m => { if(process.env.WL_VERBOSE) console.log('      · ' + m); };

console.log('wind layer / plumbing');

const SR = 44100;
const S = Echo.core.spatializer;
const RA = Echo.runtime.adapters;
const T = Echo.core.thread;

//A source list of exactly the shape a-faraway-land's getWindSourcesAt returns.
function src(over){
  return Object.assign({
    key: 'n:1', cls: 'needleleaf', tier: 'near',
    x: 10, y: 0, z: 0, gain: 1, speedMs: 7, turbulence: 0.23, fluctHz: 0.4,
    nBands: 12, count: 1, heightM: 12
  }, over || {});
}

//Build a live engine + adapter on an offline context, exactly as echo-soundscape does.
function rig(ctx){
  const engine = S.Engine.create(ctx, { maxVoices: 8, masterGain: 1 });
  const adapter = new RA.SceneAdapter({ engine, streamer: null, ecotope: null, maxSources: 8 });
  adapter.listenerPos = { x: 0, y: 0, z: 0 };
  adapter.listenerFwd = { x: 0, y: 0, z: -1 };
  const wind = new Echo.runtime.WindLayer({ adapter, gain: 1 });
  return { engine, adapter, wind };
}

//Drive N frames of the real per-frame path, then render. `mutate(frame)` returns the source
//list for that frame.
async function render(seconds, mutate, opts){
  opts = opts || {};
  const ctx = new OfflineAudioContext(2, Math.floor(SR * seconds), SR);
  const { engine, adapter, wind } = rig(ctx);
  const frames = opts.frames == null ? 12 : opts.frames;
  //As echo-soundscape drives it: the free-stream state first (the layer compresses the global
  //level against it), then the sources.
  if(opts.state) wind.setState(opts.state);
  for(let f = 0; f < frames; f++){
    wind.setSources(mutate(f));
    if(opts.ear) wind.setEar(opts.ear, adapter.listenerFwd);
    wind.tick(16);
    adapter.sync(adapter.extraEmitters);
    //Resolve every live emitter into the frozen slot layout and hand it to the engine — the
    //same contract the physics Worker satisfies. Without this the voices exist but no gain is
    //ever written, and everything renders silent for a reason that has nothing to do with wind.
    const fps = T.FIELDS_PER_SOURCE, F = T.FIELD;
    const live = Object.keys(adapter.live);
    const arr = new Float32Array(fps * Math.max(live.length, 1));
    let n = 0;
    for(const k of live){
      const L = adapter.live[k];
      L.emitter.toSlot(arr, n * fps, { position: adapter.listenerPos }, {});
      n++;
    }
    engine.update(arr, n);
  }
  const buf = await ctx.startRendering();
  return { buf, engine, adapter, wind };
}

//⚠ MEASURE ONLY WHAT WAS ACTUALLY SCHEDULED. A texture voice writes its envelopes ahead of
//ctx.currentTime with setValueCurveAtTime, out to TEXTURE_LOOKAHEAD (0.35 s). In an
//OfflineAudioContext currentTime does not advance while the frame loop runs, so every pump
//schedules the same one window — and past its end each band's gain AudioParam simply HOLDS the
//last value the curve reached, which is one unseeded random draw per band held for as long as
//you render. That tail is not the model; it is a coin flip, and it is big enough to invert a
//comparison. It inverted the head-turning assertion below, and the descriptors were correct
//the whole time.
//
//So: render inside the window, and measure inside it.
const WINDOW_S = 0.30;
function rms(buf, ch){
  const d = buf.getChannelData(ch);
  const n = Math.min(d.length, Math.floor(WINDOW_S * SR));
  let s = 0; for(let i = 0; i < n; i++) s += d[i] * d[i];
  return Math.sqrt(s / n);
}

test('a wind source becomes a voice that actually makes sound', async () => {
  const { buf, adapter, engine } = await render(WINDOW_S, () => [src()]);
  eq(Object.keys(adapter.live).length, 1, 'exactly one voice was spawned');
  const l = rms(buf, 0), r = rms(buf, 1);
  ok(l > 1e-5 || r > 1e-5, 'and it rendered audible samples (rms L ' + l.toExponential(2) +
     ' R ' + r.toExponential(2) + '), not silence');
});

test('the descriptor reaches the graph: no descriptor, no sound', async () => {
  //The negative control. Without it, "it made a noise" could be the reverb tail of nothing.
  const ctx = new OfflineAudioContext(2, Math.floor(SR * WINDOW_S), SR);
  const { engine, adapter } = rig(ctx);
  adapter.extraEmitters.push({
    id: 'wind:none', kind: 'point', assetId: null, loop: true, volume: 1,
    position: { x: 10, y: 0, z: 0 }          //no textureDesc at all
  });
  adapter.sync(adapter.extraEmitters);
  const buf = await ctx.startRendering();
  approx(rms(buf, 0), 0, 1e-9, 'an entry with no descriptor renders exactly silence');
});

test('a source that stays put keeps its voice — no per-frame restart', async () => {
  //A restarted texture is a click, and it would be a click EVERY FRAME. The key is what makes
  //this hold, which is why a-land guarantees keys are stable.
  const { adapter, wind } = await render(WINDOW_S, () => [src()], { frames: 40 });
  eq(Object.keys(adapter.live).length, 1, 'still one voice after 40 frames');
  eq(adapter.extraEmitters.length, 1, 'and one entry, not forty');
});

test('a source that leaves takes its voice with it', async () => {
  const { adapter } = await render(WINDOW_S, f => (f < 6 ? [src()] : []), { frames: 12 });
  eq(adapter.extraEmitters.length, 0, 'the entry is removed');
  eq(Object.keys(adapter.live).length, 0, 'and the voice is freed back to the pool');
});

test('position is shared by reference, so a moving source really pans', async () => {
  //Emitter.fromEntry keeps an {x,y,z} object rather than copying it — that is what lets the
  //layer move a voice by writing to the entry. If it ever starts copying, every wind source
  //silently freezes at wherever it first appeared, which looks like nothing being wrong.
  const ctx = new OfflineAudioContext(2, Math.floor(SR * WINDOW_S), SR);
  const { adapter, wind } = rig(ctx);
  wind.setSources([src({ x: 10 })]);
  adapter.sync(adapter.extraEmitters);
  const em = adapter.live['wind:n:1'].emitter;
  wind.setSources([src({ x: -40, z: 25 })]);
  eq(em.position.x, -40, 'the live emitter sees the new x');
  eq(em.position.z, 25, 'and the new z');
});

test('the REAL frame loop does not break that: SceneAdapter.update()', async () => {
  //⚠ EVERY OTHER TEST HERE HAND-ROLLS THE FRAME — render() calls sync() and then toSlot()
  //directly, which is why this shipped green. The real SceneAdapter.update() does one more
  //thing first: it refreshes each live emitter's position from its entry, and it read
  //`entry.position[0..2]` — `undefined` on the {x,y,z} entries the wind layer builds, and
  //(same object) it destroyed the entry's copy on the way past. That is a NaN distance, a NaN
  //gain, and AudioParam.setTargetAtTime throwing on the first frame a wind voice was live, on
  //the first world that ever mounted echo-soundscape and the wind layer at once.
  //
  //The test above proves the reference is shared. Only this one proves the FRAME honours it.
  const ctx = new OfflineAudioContext(2, Math.floor(SR * WINDOW_S), SR);
  const { adapter, wind } = rig(ctx);
  wind.setSources([src({ x: 10, y: 3, z: -4 })]);
  adapter.update(1 / 60, null, {});                 //the whole real path, throw and all
  const rec = adapter.live['wind:n:1'];
  ok(!!rec, 'the source is live after a real frame');
  eq(rec.emitter.position.x, 10, 'and the emitter still knows where it is');
  eq(rec.emitter.position.z, -4, 'in z too');
  const g = adapter.floats[rec.id * T.FIELDS_PER_SOURCE + T.FIELD.gain];
  ok(isFinite(g) && g > 0, 'and it resolved a finite, non-zero gain (got ' + g + ')');

  //...and it still pans. A refresh that simply did nothing would also pass the asserts above.
  wind.setSources([src({ x: -40, y: 3, z: 25 })]);
  adapter.update(1 / 60, null, {});
  eq(rec.emitter.position.x, -40, 'a moved source still moves through the real frame');
  eq(rec.emitter.position.z, 25, 'in z too');
});

test('a hard-left and a hard-right source really land on different ears', async () => {
  //The point of the whole ladder: a lone tree is OVER THERE. If this fails the sources exist
  //but are effectively an ambient bed, which is exactly what we were asked not to build.
  const left  = await render(WINDOW_S, () => [src({ key: 'n:L', x: -20, z: 0 })]);
  const right = await render(WINDOW_S, () => [src({ key: 'n:R', x:  20, z: 0 })]);
  const ildL = rms(left.buf, 0) - rms(left.buf, 1);
  const ildR = rms(right.buf, 0) - rms(right.buf, 1);
  note('ILD: west ' + ildL.toExponential(3) + '   east ' + ildR.toExponential(3));
  ok(ildL > 0, 'a source to the west is louder in the left ear (Δ ' + ildL.toExponential(2) + ')');
  ok(ildR < 0, 'a source to the east is louder in the right ear (Δ ' + ildR.toExponential(2) + ')');
});

test('a distant source is quieter than a near one', async () => {
  const near = await render(WINDOW_S, () => [src({ x: 8 })]);
  const far  = await render(WINDOW_S, () => [src({ x: 200 })]);
  const n = rms(near.buf, 0) + rms(near.buf, 1), f = rms(far.buf, 0) + rms(far.buf, 1);
  note('rms: 8 m ' + n.toExponential(3) + '  ->  200 m ' + f.toExponential(3) + '   (x' + (n/f).toFixed(1) + ')');
  ok(n > f * 2, 'distance attenuates (near ' + n.toExponential(2) + ' vs far ' + f.toExponential(2) + ')');
});

test('retune reaches the RUNNING generator: more wind, more sound', async () => {
  //The mechanism the whole design rests on. Same voice, same filter bank, descriptor rewritten
  //between blocks — the level must follow. If retune did not reach the generator this would
  //render identically at 3 m/s and 18 m/s, and nothing would say so.
  const calm  = await render(WINDOW_S, () => [src({ speedMs: 3 })]);
  const gale  = await render(WINDOW_S, () => [src({ speedMs: 18 })]);
  const c = rms(calm.buf, 0) + rms(calm.buf, 1), g = rms(gale.buf, 0) + rms(gale.buf, 1);
  note('rms: 3 m/s ' + c.toExponential(3) + '  ->  18 m/s ' + g.toExponential(3) + '   (x' + (g/c).toFixed(1) + ')');
  ok(g > c * 3, 'a gale is much louder than a breeze through the SAME voice (' +
     c.toExponential(2) + ' -> ' + g.toExponential(2) + ')');
});

test('and the pitch rises with it — the effect a recording cannot fake', async () => {
  //Spectral centroid of the rendered audio, straight off an FFT-free zero-crossing proxy:
  //higher wind, higher Strouhal peak, more zero crossings per second.
  const zc = buf => {
    const d = buf.getChannelData(0); let n = 0;
    for(let i = 1; i < d.length; i++) if((d[i - 1] < 0) !== (d[i] < 0)) n++;
    return n / (d.length / SR);
  };
  const calm = await render(WINDOW_S, () => [src({ speedMs: 3 })]);
  const gale = await render(WINDOW_S, () => [src({ speedMs: 14 })]);
  const a = zc(calm.buf), b = zc(gale.buf);
  note('zero crossings/s: 3 m/s ' + a.toFixed(0) + '  ->  14 m/s ' + b.toFixed(0) + '   (x' + (b/a).toFixed(2) + ')');
  ok(b > a * 1.15, 'the pine sings higher in a gale (' + a.toFixed(0) + ' -> ' + b.toFixed(0) +
     ' zero crossings/s)');
});

test('the global level is compressed, but the local differences are not', async () => {
  //THE RANGE PROBLEM, and the shape of the fix. Raw, the physics gives 330× rms between a
  //3 m/s breeze and an 18 m/s gale — pressure ∝ U³ over a six-fold speed range, about 50 dB.
  //Correct, and unusable: it clips at the top and vanishes at the bottom. So the layer divides
  //out what the FREE STREAM would give and re-applies `dynamics` (U¹) instead.
  const at = async U => {
    const st = { speedMs: U, dirDeg: 270, turbulenceIntensity: 0.23 };
    const r = await render(WINDOW_S, () => [src({ speedMs: U })], { state: st });
    return rms(r.buf, 0) + rms(r.buf, 1);
  };
  const c = await at(3), g = await at(18);
  note('compressed rms: 3 m/s ' + c.toExponential(3) + '  ->  18 m/s ' + g.toExponential(3) +
       '   (x' + (g / c).toFixed(1) + ', ' + (20 * Math.log10(g / c)).toFixed(0) + ' dB)');
  ok(g > c, 'a gale is still louder than a breeze');
  ok(g / c < 40, 'but by ~20 dB rather than ~50 (' + (20 * Math.log10(g / c)).toFixed(0) + ' dB)');

  //And the part that must NOT be flattened: two stands in the SAME free stream but different
  //local winds keep their full physical ratio, because that is the shelter, the gust front and
  //the whole reason each voice samples the field at its own position.
  const st = { speedMs: 7, dirDeg: 270, turbulenceIntensity: 0.23 };
  //Shelter is a difference in the local MEAN (a-land sends it as speedMeanMs) — not a gust,
  //so no recipe's `gust` softening may touch it.
  const sheltered = await render(WINDOW_S, () => [src({ key: 'n:s', speedMs: 3, speedMeanMs: 3 })], { state: st });
  const exposed   = await render(WINDOW_S, () => [src({ key: 'n:e', speedMs: 12, speedMeanMs: 12 })], { state: st });
  const a = rms(sheltered.buf, 0) + rms(sheltered.buf, 1);
  const b = rms(exposed.buf, 0) + rms(exposed.buf, 1);
  note('same weather, different places: sheltered ' + a.toExponential(3) +
       '  exposed ' + b.toExponential(3) + '   (x' + (b / a).toFixed(1) + ')');
  //The claim is RELATIVE: the same two speeds treated as a GUST (no local mean sent, so the
  //recipe's gust softening applies) must differ much less than as SHELTER. (Comparing to
  //WindRecipe.totalAmp was a bad yardstick: it sums layer amplitudes, while the rendered audio
  //sums POWER across layers of different bandwidth — it ran a steady 1.4–1.7× off.)
  const gs = await render(WINDOW_S, () => [src({ key: 'n:s', speedMs: 3 })], { state: st });
  const ge = await render(WINDOW_S, () => [src({ key: 'n:e', speedMs: 12 })], { state: st });
  const gustRatio = (rms(ge.buf, 0) + rms(ge.buf, 1)) / (rms(gs.buf, 0) + rms(gs.buf, 1));
  note('as a gust instead: x' + gustRatio.toFixed(1));
  ok(b / a > gustRatio * 1.5, 'shelter keeps more of the difference than a gust does (x' +
     (b / a).toFixed(1) + ' vs x' + gustRatio.toFixed(1) + ')');
  ok(b / a > 4, 'a hollow and a ridge in the same weather still differ by the full physical ' +
     'amount (x' + (b / a).toFixed(1) + ') — the compression is global, not local');
});

test('the ear voice is head-locked and DRY', async () => {
  const state = { speedMs: 12, dirDeg: 270, turbulenceIntensity: 0.25, gustFactor: 1.5 };
  const { adapter, buf } = await render(WINDOW_S, () => [], { ear: state });
  //TWO of them, left and right — see the note in setEar. One head-locked MONO voice at the top
  //of the mix makes the whole world sound mono, because everything that can pan is underneath
  //something that cannot.
  eq(adapter.extraEmitters.length, 2, 'both ear voices exist with no world sources at all');
  const fps = T.FIELDS_PER_SOURCE, F = T.FIELD;
  ['wind:ear:l', 'wind:ear:r'].forEach(id => {
    const em = adapter.live[id].emitter;
    eq(em.kind, 'listener', id + ' is listener-attached, so it cannot be left behind');
    //A head-locked source must bypass the room, or a cave puts its tail inside your skull.
    const arr = new Float32Array(fps);
    em.toSlot(arr, 0, { position: { x: 0, y: 0, z: 0 } }, {});
    ok((arr[F.flags] | 0) & T.FLAG_DRY, id + "'s slot is flagged DRY");
  });
  //…and they must sit on OPPOSITE sides, or the pair is pointless.
  const lx = adapter.live['wind:ear:l'].emitter.offset.x;
  const rx = adapter.live['wind:ear:r'].emitter.offset.x;
  ok(lx < 0 && rx > 0, 'the two ears are offset to opposite sides (' + lx + ', ' + rx + ')');
  ok(rms(buf, 0) > 1e-5, 'and it makes a sound');
});

test('turning your head changes the ear voice, and nothing else', async () => {
  //⚠ ASSERTED ON THE DESCRIPTOR, NOT ON RENDERED RMS, and that is a correction. The rendered
  //version of this failed about one run in three: the ear row fluctuates at 0.8 Hz, so a
  //0.30 s window contains barely a quarter of one envelope cycle and its rms is essentially
  //one or two random draws from an unseeded generator. The 2.2× effect is real and the noise
  //was bigger. Head-turning is a GAIN COMPUTATION — assert it where it is computed, exactly,
  //and let the tests with 30× margins carry the "gain reaches the output" claim.
  const state = { speedMs: 14, dirDeg: 270, turbulenceIntensity: 0.25 };
  const W = Echo.core.texture;
  //What the recipe would play at these drivers, summed over layers — the same function the
  //voice itself evaluates, so this is the level the graph is told, exactly.
  const total = d => Echo.core.texture.WindRecipe.totalAmp(d.recipe, d.drivers);
  //Summed over BOTH ears: the |dot| shape is what this test is about, and the left/right
  //split below it is a separate claim asserted separately.
  const mk = fwd => {
    const ctx = new OfflineAudioContext(2, Math.floor(SR * WINDOW_S), SR);
    const { adapter, wind } = rig(ctx);
    adapter.listenerFwd = fwd;
    wind.setEar(state, fwd);
    return wind._ears.reduce((a, e) => a + total(e.desc), 0) / wind._ears.length;
  };
  //THE PAIR IS NOT DECORATIVE: the balance between the ears must FLIP when the wind swings to
  //the other side, or turning your head moves a level and nothing else — which is precisely
  //what "it feels mono" was.
  const bal = dirDeg => {
    const ctx = new OfflineAudioContext(2, Math.floor(SR * WINDOW_S), SR);
    const { adapter, wind } = rig(ctx);
    const fwd = { x: 0, y: 0, z: -1 };
    adapter.listenerFwd = fwd;
    wind.setEar(Object.assign({}, state, { dirDeg: dirDeg }), fwd);
    return total(wind._ears[0].desc) / total(wind._ears[1].desc);
  };
  const fromWest = bal(270), fromEast = bal(90);
  note('L/R balance: wind from the west ' + fromWest.toFixed(2) + ', from the east ' + fromEast.toFixed(2));
  ok(Math.abs(Math.log(fromWest)) > 0.2, 'a broadside wind is audibly louder in one ear (ratio ' +
     fromWest.toFixed(2) + ')');
  approx(fromWest * fromEast, 1, 0.05, 'and the two sides are mirror images, not a fixed lean');
  //Wind comes FROM 270° (the west), so it travels east: +x. Facing +x is straight downwind
  //(|dot| = 1); facing -z is broadside (dot = 0), which is the loud case — a flow ACROSS the
  //pinna separates and roars where one along the head does so less.
  const downwind  = mk({ x: 1, y: 0, z: 0 });
  const broadside = mk({ x: 0, y: 0, z: -1 });
  const upwind    = mk({ x: -1, y: 0, z: 0 });
  note('ear level: downwind ' + downwind.toFixed(3) + '  upwind ' + upwind.toFixed(3) +
       '  broadside ' + broadside.toFixed(3));
  approx(broadside / downwind, 1 / 0.55, 0.01, 'broadside is the loud case, by the authored shape');
  approx(upwind, downwind, 1e-9, 'and it is symmetric: straight into it and straight away from ' +
         'it are the same, because what matters is flow ACROSS the ear');
});

test('the ear BREATHES, because it is driven by the local wind and not the mean', () => {
  //⚠⚠ THE FAULT THIS EXISTS FOR: `getWind()` is the free stream — the synoptic + diurnal MEAN.
  //Measured on a real field over 60 s at one point it moves from 3.2793 to 3.2877 m/s: a range
  //of 0.26%, flat by construction. `getWindAt(x, z)` at the same point has sd 21.6% and swings
  //1.36 → 4.02 m/s. The world voices were always driven from the second one; the ear was driven
  //from the first, so the loudest voice in an open field was the only one that never breathed,
  //and it sounded exactly like that — "a steady roar".
  const W = Echo.core.texture;
  const state = { speedMs: 3.28, dirDeg: 270, turbulenceIntensity: 0.22 };
  //What the recipe would play at these drivers, summed over layers — the same function the
  //voice itself evaluates, so this is the level the graph is told, exactly.
  const total = d => Echo.core.texture.WindRecipe.totalAmp(d.recipe, d.drivers);
  const at = local => {
    const ctx = new OfflineAudioContext(2, Math.floor(SR * WINDOW_S), SR);
    const { adapter, wind } = rig(ctx);
    const fwd = { x: 0, y: 0, z: -1 };
    adapter.listenerFwd = fwd;
    wind.setEar(state, fwd, local);
    return wind._ears.reduce((a, e) => a + total(e.desc), 0);
  };
  //The lull and the peak of one real gust at that mean.
  const lull = at(1.36), peak = at(4.02), mean = at(3.28);
  const dB = 20 * Math.log10(peak / lull);
  note('ear level lull->peak of one real gust: ' + dB.toFixed(1) + ' dB');
  ok(dB > 6, 'a 1.36 -> 4.02 m/s gust moves the ear by only ' + dB.toFixed(1) +
     ' dB — it is being driven by the mean again, and that is a steady roar');
  //…and passing no local speed must fall back to the free stream rather than going silent.
  approx(at(null) / mean, 1, 1e-6, 'with no local reading it falls back to the free stream');
});

test('in a cave, the wind on your head calms down (baked enclosure → setShelter)', () => {
  const st = { speedMs: 10, dirDeg: 270, turbulenceIntensity: 0.22 };
  const total = d => Echo.core.texture.WindRecipe.totalAmp(d.recipe, d.drivers);
  const at = enc => {
    const ctx = new OfflineAudioContext(2, 128, SR);
    const { adapter, wind } = rig(ctx);
    wind.setShelter(enc);
    wind.setEar(st, { x: 0, y: 0, z: -1 }, 10);
    return { amp: wind._ears.reduce((a, e) => a + total(e.desc), 0), U: wind._ears[0].desc.drivers.U };
  };
  const open = at(0), cave = at(0.9), junk = at(NaN);
  note('ear: open ' + open.amp.toFixed(3) + ' @' + open.U.toFixed(1) + ' m/s   cave ' + cave.amp.toFixed(3) + ' @' + cave.U.toFixed(1));
  ok(cave.U < open.U * 0.3, 'the air at the head is calm in an enclosure (' + cave.U.toFixed(1) + ' m/s)');
  ok(cave.amp < open.amp * 0.25, 'and the ear wind is far quieter');
  approx(junk.amp, open.amp, 1e-9, 'an unreadable enclosure is open air, never NaN');
});

test('a creak is a real decaying transient, not a click', async () => {
  //Synthesised, because there is no recording to name — a-land decides WHEN off the analytic
  //oscillator (a stateless bend has no phase, which is the whole reason that oscillator exists)
  //and this decides what it sounds like. Baked once per height and played as an ordinary
  //one-shot, so it needs no new DSP anywhere.
  const ctx = new OfflineAudioContext(1, Math.floor(SR * 0.1), SR);
  const W = Echo.core.texture;
  const buf = W.creakBuffer(ctx, { heightM: 14 });
  ok(buf.duration > 0.3 && buf.duration < 1.2, 'lasts ' + buf.duration.toFixed(2) + ' s — a groan, not a tick');
  const d = buf.getChannelData(0);
  let peak = 0, bad = 0;
  for(let i = 0; i < d.length; i++){ if(!isFinite(d[i])) bad++; if(Math.abs(d[i]) > peak) peak = Math.abs(d[i]); }
  eq(bad, 0, 'no NaN anywhere in it');
  approx(peak, 0.9, 0.02, 'normalised, so it is neither inaudible nor the loudest thing in the world');
  eq(d[0], 0, 'and it starts at zero, so it cannot click on');

  //It has to DECAY, or it is a tone.
  const seg = n => { let s = 0; const a = Math.floor(d.length * n), b = Math.floor(d.length * (n + 0.2));
                     for(let i = a; i < b; i++) s += d[i] * d[i]; return Math.sqrt(s / (b - a)); };
  const head = seg(0.0), tail = seg(0.75);
  ok(head > tail * 5, 'and it decays (' + head.toExponential(2) + ' -> ' + tail.toExponential(2) + ')');

  //Bigger tree, lower groan. Compared by zero crossings, which needs no FFT.
  const zc = b => { const x = b.getChannelData(0); let n = 0;
                    for(let i = 1; i < x.length; i++) if((x[i-1] < 0) !== (x[i] < 0)) n++;
                    return n / b.duration; };
  const rng = (s => () => (s = (s * 1664525 + 1013904223) >>> 0) / 4294967296)(9);
  const big = W.creakBuffer(ctx, { heightM: 25, rng: (s => () => (s = (s * 1664525 + 1013904223) >>> 0) / 4294967296)(9) });
  const small = W.creakBuffer(ctx, { heightM: 6, rng: (s => () => (s = (s * 1664525 + 1013904223) >>> 0) / 4294967296)(9) });
  note('creak pitch: 25 m tree ' + zc(big).toFixed(0) + ' vs 6 m tree ' + zc(small).toFixed(0) + ' zero crossings/s');
  ok(zc(big) < zc(small), 'a bigger tree groans lower');
});

test('a creak fires as a one-shot and then hands its voice back', async () => {
  const ctx = new OfflineAudioContext(2, Math.floor(SR * WINDOW_S), SR);
  const { adapter, wind } = rig(ctx);
  wind.setSources([src({ heightM: 14, creak: 0.8 })]);
  wind.tickCreaks(ctx, 0.016);
  const creaks = adapter.extraEmitters.filter(e => e.id.indexOf('wind:creak') === 0);
  eq(creaks.length, 1, 'one creak entry appeared');
  ok(!creaks[0].loop, 'and it is a one-shot');
  ok(!!creaks[0].buffer, 'carrying its own synthesised buffer, with no asset to fetch');

  //It must be CONSUMED: one event, one sound. Otherwise the same flag re-fires every frame.
  wind.tickCreaks(ctx, 0.016);
  eq(adapter.extraEmitters.filter(e => e.id.indexOf('wind:creak') === 0).length, 1,
     'and the flag is consumed, so it does not re-fire every frame');
});

test('the voice budget is respected under more sources than voices', async () => {
  const many = [];
  for(let i = 0; i < 40; i++) many.push(src({ key: 'n:' + i, x: 5 + i * 2 }));
  const { adapter } = await render(WINDOW_S, () => many, { frames: 6 });
  ok(Object.keys(adapter.live).length <= 8, 'never more live voices than the pool holds (' +
     Object.keys(adapter.live).length + ')');
  eq(adapter.extraEmitters.length, 40, 'though every source still has an entry waiting');
});

//THE LEE OF THE NEAR GROUND (2026-10-17): a road cut shelters the ear from a cross wind, not
//from one running along it. A straight cut along z, 6 m wide, 5 m deep, in otherwise flat ground.
const cut = (x, z) => (Math.abs(x) < 3 ? 0 : 5);
const sloped = (x, z) => 0.2 * x;                         //a plain 20 % hillside
function leeRig(heightAt){ return new Echo.runtime.WindLayer({ adapter: { extraEmitters: [], listenerPos: { x: 0, y: 1.7, z: 0 } }, heightAt }); }

test('lee: a cut shelters a cross wind, and not a wind blowing along it', () => {
  const w = leeRig(cut);
  const across = w.leeAt(0, 1.7, 0, 1, 0), along = w.leeAt(0, 1.7, 0, 0, 1);
  const a15 = w.leeAt(0, 1.7, 0, Math.sin(0.26), Math.cos(0.26));
  ok(across > 0.6, 'across the cut: sheltered (' + across.toFixed(2) + ')');
  eq(along, 0, 'along it: none');
  ok(a15 < 0.1, '15° off its axis: almost none — the along-cut wind passes (' + a15.toFixed(2) + ')');
});
test('lee: a plain hillside is not a barrier, and an ear above the banks is exposed', () => {
  const w = leeRig(sloped);
  eq(w.leeAt(0, 1.7, 0, 1, 0), 0, 'into the slope: nothing');
  eq(w.leeAt(0, 1.7, 0, -1, 0), 0, 'down it: nothing');
  ok(leeRig(cut).leeAt(0, 8, 0, 1, 0) === 0, 'an ear 8 m up looks over the bank');
});
test('lee: the ear wind slows in a cut across the wind and keeps its speed along it', () => {
  const st = { speedMs: 10, dirDeg: 270, turbulenceIntensity: 0.2 };   //from the west: travels +x
  const U = (heightAt, dir) => {
    const w = leeRig(heightAt);
    const s = Object.assign({}, st, { dirDeg: dir });
    for(let f = 0; f < 300; f++){ w.setEar(s, { x: 0, y: 0, z: -1 }, 10); w.tick(16); }
    w.setEar(s, { x: 0, y: 0, z: -1 }, 10);
    return w._ears[0].desc.drivers.U;
  };
  const open = U(null, 270), across = U(cut, 270), along = U(cut, 0);
  ok(across < 0.7 * open, 'across: ' + across.toFixed(2) + ' m/s of ' + open.toFixed(2));
  approx(along, open, 1e-6, 'along: full speed');
});
test('the ear agrees with a-land about which way the wind blows (z was mirrored)', () => {
  //a-land's field blows TOWARD (−sin θ, −cos θ): from 0° it travels −z. Facing +x, −z is your
  //LEFT, so the wind arrives on your RIGHT ear.
  const w = leeRig(null);
  w.setEar({ speedMs: 14, dirDeg: 0, turbulenceIntensity: 0.2 }, { x: 1, y: 0, z: 0 }, 14);
  const total = d => Echo.core.texture.WindRecipe.totalAmp(d.recipe, d.drivers);
  ok(total(w._ears[1].desc) > 1.3 * total(w._ears[0].desc), 'right ear windward');
  //…and the local vector, when given, is what decides it.
  w.setEar({ speedMs: 14, dirDeg: 0, turbulenceIntensity: 0.2 }, { x: 1, y: 0, z: 0 }, 14, { x: 0, z: 5 });
  ok(total(w._ears[0].desc) > 1.3 * total(w._ears[1].desc), 'a local wind toward +z: left ear');
});

done();
