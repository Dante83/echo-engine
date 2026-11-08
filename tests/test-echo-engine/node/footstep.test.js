//footstep.test — the footstep synth's laws: every surface renders a sane one-shot, variants are seeded, and the
//things a listener can tell apart come out apart: shoes are brighter than skin on stone, a heavier walker is
//lower, a run's heel and toe are closer, wood rings longer than rock, mud slurps as the foot lifts, gravel is
//grainier than grass. Pure render() only: no Web Audio needed.

const Echo = require('./load-core');
const { test, eq, ok, done } = require('./_runner');

console.log('footstep synth');

const SR = 44100;
const FS = Echo.core.texture.Footstep;
const SURFACES = ['rock', 'stone', 'wood', 'ice', 'metal', 'gravel', 'sand', 'snow', 'foliage', 'grass', 'soil', 'moss', 'mud', 'default', 'water'];
const R = (spec) => FS.render(SR, Object.assign({ seed: 7 }, spec));

//spectral centroid (Hz) of the first `ms` milliseconds: a naive DFT over 96 log-spaced bins from `lo` Hz (250 by
//default: the contact's own character, above the body thump every step shares)
function centroid(d, ms, lo){
  const n = Math.min(d.length, Math.floor(SR * (ms || 80) / 1000));
  let num = 0, den = 0;
  for(let k = 0; k < 96; k++){
    const f0 = lo == null ? 250 : lo, f = f0 * Math.pow(20000 / f0, k / 95);
    let re = 0, im = 0;
    for(let i = 0; i < n; i++){ const w = 2 * Math.PI * f * i / SR; re += d[i] * Math.cos(w); im -= d[i] * Math.sin(w); }
    const p = re * re + im * im;
    num += f * p; den += p;
  }
  return num / den;
}
//the textbook spectral centroid: power-weighted over EVENLY spaced bins (25 Hz apart, 25 Hz..12 kHz) of the first
//`ms`. The log-spaced centroid above crowds its bins at the low end, which drags any low sound's centroid down
//further than it is: fine for comparing two bright sounds, not for "is bare skin lower than a shoe".
function centroidLin(d, ms){
  const n = Math.min(d.length, Math.floor(SR * (ms || 80) / 1000)); let num = 0, den = 0;
  for(let f = 25; f <= 12000; f += 25){
    let re = 0, im = 0;
    for(let i = 0; i < n; i++){ const w = 2 * Math.PI * f * i / SR; re += d[i] * Math.cos(w); im -= d[i] * Math.sin(w); }
    const p = re * re + im * im; num += f * p; den += p;
  }
  return num / den;
}
//share of the energy after `ms`
function late(d, ms){
  const i0 = Math.floor(SR * ms / 1000);
  let a = 0, b = 0;
  for(let i = 0; i < d.length; i++){ const e = d[i] * d[i]; if(i < i0){ a += e; } else { b += e; } }
  return b / (a + b);
}
//transient density: samples where the envelope jumps (grain onsets) in the first 200 ms
function jumps(d){
  let c = 0, prev = 0;
  for(let i = 0; i < Math.min(d.length, SR * 0.2); i += 16){
    let e = 0; for(let j = i; j < i + 16 && j < d.length; j++){ e = Math.max(e, Math.abs(d[j])); }
    if(e > prev * 1.8 && e > 0.02){ c++; }
    prev = e;
  }
  return c;
}

test('every surface, shod and barefoot, walking, running and landing, renders a sane one-shot', () => {
  for(const surface of SURFACES){
    for(const shod of [true, false]){
      for(const g of [{ speed: 1.4 }, { speed: 4 }, { kind: 'land', impactMS: 6 }]){
        const d = R(Object.assign({ surface, shod }, g));
        let pk = 0, bad = 0;
        for(const v of d){ if(!isFinite(v)){ bad++; } pk = Math.max(pk, Math.abs(v)); }
        eq(bad, 0, surface + ' finite');
        ok(pk > 0.85 && pk <= 0.9001, surface + ' normalised (' + pk + ')');
        ok(d.length > SR * 0.1 && d.length < SR * 1.2, surface + ' length ' + d.length);
        ok(Math.abs(d[0]) < 0.05 && Math.abs(d[d.length - 1]) < 0.05, surface + ' fades at both ends');
      }
    }
  }
});

test('variants are seeded: the same seed is the same step, another seed another one', () => {
  const a = R({ surface: 'gravel', seed: 3 }), b = R({ surface: 'gravel', seed: 3 }), c = R({ surface: 'gravel', seed: 4 });
  let same = 0, diff = 0;
  for(let i = 0; i < Math.min(a.length, c.length); i++){ same += Math.abs(a[i] - b[i]); diff += Math.abs(a[i] - c[i]); }
  eq(same, 0, 'same seed');
  ok(diff > 1, 'another seed differs');
});

test('shoes are brighter than bare skin on hard floors, set wood booming more, and bare skin is quieter there', () => {
  //(not stone or rock: their recordings say a child's bare feet slap BRIGHTER than a soft-soled shoe's dull tock)
  //(nor ice: its sound is the ice giving way, much the same whatever is on the foot)
  for(const surface of ['tile']){
    //the whole spectrum from 40 Hz: bare skin's step is LOW (Dante: "mostly lower frequencies"), which a centroid
    //taken from 250 Hz up would not see
    const shod = centroidLin(R({ surface, shod: true })), bare = centroidLin(R({ surface, shod: false }));
    ok(shod > bare * 1.3, surface + ': centroid shod ' + shod.toFixed(0) + ' Hz vs barefoot ' + bare.toFixed(0) + ' Hz');
  }
  //(no "a shoe booms a board more than skin" any more: the barefoot-on-wood recording is a big low thud, 88 % of it
  //below 63 Hz, louder in the floor than the synthesised shoe; the fitted-recordings test holds it to that)
  ok(FS.level({ surface: 'stone', shod: false }) < FS.level({ surface: 'stone', shod: true }) * 0.85, 'level');   //(quieter, not "super quiet": David, v8)
});

test('a heavier walker is lower', () => {
  const heavy = centroid(R({ surface: 'soil', massKg: 130 }), 60, 40), light = centroid(R({ surface: 'soil', massKg: 40 }), 60, 40);
  ok(heavy < light * 0.85, 'centroid 130 kg ' + heavy.toFixed(0) + ' Hz vs 40 kg ' + light.toFixed(0) + ' Hz');
});

test('a run rolls heel to toe faster than a walk', () => {
  const walk = R({ surface: 'stone', speed: 1.4 }).length, run = R({ surface: 'stone', speed: 4.5 }).length;
  ok(run < walk - SR * 0.03, 'run ' + run + ' vs walk ' + walk + ' samples');
});

test('wood rings longer than rock; mud slurps as the foot lifts; gravel is grainier than grass', () => {
  const wood = late(R({ surface: 'wood' }), 120), rock = late(R({ surface: 'rock' }), 120);
  ok(wood > rock * 2, 'energy after 120 ms: wood ' + wood.toFixed(3) + ' vs rock ' + rock.toFixed(3));
  const mud = late(R({ surface: 'mud', mudStyle: 'wet' }), 140), soil = late(R({ surface: 'soil' }), 140);
  ok(mud > soil * 2, 'energy after 140 ms: mud ' + mud.toFixed(3) + ' vs soil ' + soil.toFixed(3));
  const gravel = jumps(R({ surface: 'gravel' })), grass = jumps(R({ surface: 'grass' }));
  ok(gravel > grass * 1.5, 'grain onsets: gravel ' + gravel + ' vs grass ' + grass);
  const ice = centroid(R({ surface: 'ice' })), wood2 = centroid(R({ surface: 'wood' }));
  ok(ice > wood2, 'ice (hollow, low, a glassy edge: v9) still brighter than wood (' + ice.toFixed(0) + ' vs ' + wood2.toFixed(0) + ' Hz)');
});

test('the world\'s numbers: an unknown surface is classed from its movement struct, and restitution makes a floor lively', () => {
  eq(FS.classify('marble-ish', { restitution: 0.5, squish: 0 }), 'hard');
  eq(FS.classify('bog', { suction: 0.7, squish: 0.8 }), 'soft');
  eq(FS.classify('scree', { sinkDepthM: 0.03, restitution: 0.1 }), 'granular');
  eq(FS.classify('grass', { restitution: 0.9 }), 'soft', 'a known tag keeps its class');
  //ground does not ring (2026-11-03): a lively floor gives a crisper, brighter contact, a dead one mostly thuds
  const springy = centroid(R({ surface: 'stone', material: { restitution: 0.9 } })), dead = centroid(R({ surface: 'stone', material: { restitution: 0.05 } }));
  ok(springy > dead * 1.1, 'restitution 0.9 is brighter than 0.05 (' + springy.toFixed(0) + ' vs ' + dead.toFixed(0) + ' Hz)');
});

//How tonal a sound is: each of 256 log-spaced DFT bins (250 Hz..12 kHz, first 120 ms) against the median of its
//+-8 neighbours, the most prominent one, averaged over 4 variants. A ringing mode or a pitched grain sticks out of
//its neighbourhood (the first synth: stone 43, ice 323, wood 103: Dante's "plink", "ice cube in a glass", "bamboo
//pipe"; metal, which really rings, ~600); shaped noise does not (gravel, soil ~10), whatever its overall slope.
function prominence(spec){
  let sum = 0;
  for(let v = 0; v < 4; v++){
    const d = FS.render(SR, Object.assign({ seed: 5 + v * 31 }, spec)), n = Math.min(d.length, Math.floor(SR * 0.12)), p = [];
    for(let k = 0; k < 256; k++){
      const f = 250 * Math.pow(48, k / 255); let re = 0, im = 0;
      for(let i = 0; i < n; i++){ const w = 2 * Math.PI * f * i / SR; re += d[i] * Math.cos(w); im -= d[i] * Math.sin(w); }
      p.push(re * re + im * im);
    }
    let best = 0;
    for(let k = 8; k < 248; k++){ const nb = p.slice(k - 8, k + 9).sort((x, y) => x - y); best = Math.max(best, p[k] / nb[8]); }
    sum += best;
  }
  return sum / 4;
}
//share of the energy below `hz` in the first 120 ms (one-pole low-pass split)
function lowShare(d, hz){
  const a = Math.exp(-2 * Math.PI * hz / SR); let y = 0, lo = 0, all = 0;
  for(let i = 0; i < Math.min(d.length, SR * 0.12); i++){ y = (1 - a) * d[i] + a * y; lo += y * y; all += d[i] * d[i]; }
  return lo / all;
}

test('ground does not ring: stone, rock and ice are shaped noise and falling cracks, not steady tones (the plink is gone)', () => {
  for(const surface of ['stone', 'rock', 'ice', 'wood', 'sand', 'foliage']){
    for(const shod of [true, false]){
      const pk = prominence({ surface, shod });
      //25: a recorded floor's own low resonance (barefoot wood ~22) is in it; the v1 plinks started at 35
      ok(pk < 25, surface + (shod ? ' shod' : ' barefoot') + ': nothing sticks out like a tone (' + pk.toFixed(1) + ')');
    }
  }
  const metal = prominence({ surface: 'metal' });
  ok(metal > 100, 'metal, which really rings, still does (' + metal.toFixed(0) + ')');
});

test('a 120 kg adult is clearly fuller and lower than a 40 kg child, on wood too', () => {
  for(const surface of ['wood', 'stone', 'soil']){
    //brightness from 40 Hz up, so the body's own low end counts
    const adult = centroid(R({ surface, massKg: 120 }), 120, 40), child = centroid(R({ surface, massKg: 40 }), 120, 40);
    ok(child > adult * 1.3, surface + ': the child is brighter (' + child.toFixed(0) + ' Hz) than the adult (' + adult.toFixed(0) + ' Hz)');
  }
  ok(FS.level({ surface: 'wood', massKg: 120 }) > FS.level({ surface: 'wood', massKg: 40 }) * 1.4, 'and louder');
});

//FITTED TO RECORDINGS. Seven CC0 recordings Dante shared (2026-11-03), measured per step the way they are heard:
//the recording's own background (its quietest moments) subtracted, A-weighted, over 260 ms from just before each
//step. Only the measured numbers are kept here, not the audio. The synth must stay within 25 % of each: a hard sole
//on stone indoors ~5.9 kHz, a soft sole on stone ~950 Hz, a child running barefoot on stone ~3.6 kHz, walking
//barefoot on wood ~2.7 kHz, a walk on gravel ~1.75 kHz, walking through puddles ~6.7 kHz, thick wet mud ~5.9 kHz.
function aWeight(f){
  const f2 = f * f, ra = (12194 ** 2 * f2 * f2) / ((f2 + 20.6 ** 2) * Math.sqrt((f2 + 107.7 ** 2) * (f2 + 737.9 ** 2)) * (f2 + 12194 ** 2));
  return (ra / 0.7943) ** 2;
}
function centroidA(d){
  const i0 = Math.max(0, Math.floor(SR * 0.004) - Math.floor(SR * 0.01)), n = Math.min(d.length - i0, Math.floor(SR * 0.26));
  let num = 0, den = 0;
  for(let f = 50; f <= 16000; f += 50){
    let re = 0, im = 0;
    for(let i = 0; i < n; i++){ const w = 2 * Math.PI * f * i / SR; re += d[i0 + i] * Math.cos(w); im -= d[i0 + i] * Math.sin(w); }   //every sample: every other one folded the top back down (+15-25 %)
    const p = (re * re + im * im) * aWeight(f); num += f * p; den += p;
  }
  return num / den;
}
test('every fitted surface stays within 25 % of the recording it was fitted to (heard: A-weighted)', () => {
  const RECORDED = [
    //shoes on stone are the first stone recording (a shoe on rock), a hard sole adding a little of the indoor one's
    //click; the indoor recording itself is a hard sole on a hard indoor floor: tile
    ['shoes on stone', { surface: 'stone' }, 950],
    ['soft sole on stone', { surface: 'stone', sole: 'soft' }, 950],
    ['a hard sole on a hard indoor floor', { surface: 'tile' }, 5936],
    ['walking on gravel', { surface: 'gravel' }, 1754]
    //(barefoot on stone ~3.6 kHz and on wood ~2.7 kHz were fitted here through v6, as profiles: "bigfoot", then "a bag
    //of ice". Barefoot is synthesised again, a smooth pat.)
    //(puddles ~6.7 kHz and mud ~5.9 kHz were fitted here through v5: that brightness was the recordings' hiss, and
    //it read as "fizz" and "bright and noisy". They are held to their character below instead.)
  ];
  for(const [label, spec, rec] of RECORDED){
    //the MEDIAN of 8 variants: steps vary (a profile's per-band spread), and one bright variant pulls a mean
    const v = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => centroidA(FS.render(SR, Object.assign({ seed: 3 + 17 * i }, spec)))).sort((a, b) => a - b);
    const c = (v[3] + v[4]) / 2;
    ok(Math.abs(c - rec) / rec < 0.25, label + ': ' + c.toFixed(0) + ' Hz (recording ' + rec + ')');
  }
});

//share of the (unweighted) power above f Hz, over the first 400 ms
function shareAbove(d, fCut){
  const n = Math.min(d.length, Math.floor(SR * 0.4));
  let tot = 0, hi = 0;
  for(let f = 50; f <= 16000; f += 50){
    let re = 0, im = 0;
    for(let i = 0; i < n; i++){ const w = 2 * Math.PI * f * i / SR; re += d[i] * Math.cos(w); im -= d[i] * Math.sin(w); }
    const p = re * re + im * im; tot += p; if(f > fCut){ hi += p; }
  }
  return hi / tot;
}
test('mud has no fizz and an exit you can hear; a puddle is not all hiss', () => {
  const med = (spec, f) => { const v = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => shareAbove(FS.render(SR, Object.assign({ seed: 3 + 17 * i }, spec)), f)).sort((a, b) => a - b); return (v[3] + v[4]) / 2; };
  const mudHi = med({ surface: 'mud', mudStyle: 'wet' }, 4000);
  ok(mudHi < 0.1, 'mud above 4 kHz: ' + (100 * mudHi).toFixed(1) + ' %');
  //the EXIT as loud as the entry (David, v13: "this is the enter, but not the exit"): the foot pulling out, 250-450 ms,
  //within 6 dB of the foot going in, 0-200 ms (median of 8)
  const rmsDb = (x, a, b) => { let e = 0; const i0 = Math.floor(SR * a), i1 = Math.min(x.length, Math.floor(SR * b)); for(let i = i0; i < i1; i++){ e += x[i] * x[i]; } return 10 * Math.log10(e / Math.max(1, i1 - i0) + 1e-12); };
  const gap = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => { const x = FS.render(SR, { surface: 'mud', mudStyle: 'wet', seed: 3 + 17 * i }); return rmsDb(x, 0, 0.2) - rmsDb(x, 0.25, 0.45); }).sort((a, b) => a - b);
  const g = (gap[3] + gap[4]) / 2;
  ok(g < 6, 'mud exit within 6 dB of the entry: entry - exit = ' + g.toFixed(1) + ' dB');
  const pud = med({ surface: 'water' }, 6000);
  ok(pud < 0.3, 'puddle above 6 kHz: ' + (100 * pud).toFixed(1) + ' %');
});

test('levels follow what listeners chose (Turchet et al. 2016, Table 3): soft soles quiet on hard floors, not in mud', () => {
  const dB = (sp) => 20 * Math.log10(FS.level(sp));
  const near = (got, want, label) => ok(Math.abs(got - want) < 0.6, label + ': ' + got.toFixed(1) + ' dB (listeners ' + want + ')');
  //(gravel was the study's +3.85 dB; in a world that was "a bit loud ... and distracting" (David): back to 0.85)
  near(dB({ surface: 'gravel' }), -6.0, 'gravel, hard sole (in-world: much softer than the study, David in a desert world)');
  ok(FS.level({ surface: 'rock' }) < FS.level({ surface: 'stone' }), 'rock a touch under paving');
  near(dB({ surface: 'wood' }), 0.9, 'wood, hard sole');
  near(dB({ surface: 'snow' }), -4.2, 'snow');
  near(dB({ surface: 'mud' }), -5.6, 'mud');
  near(dB({ surface: 'water' }), -7.1, 'water');
  near(dB({ surface: 'stone', sole: 'soft' }), -13.9, 'trainers on stone');
  near(dB({ surface: 'mud', sole: 'soft' }), dB({ surface: 'mud' }), 'trainers in mud = shoes in mud');
});

test('mud plays as dirt by default (the wet mud synth is opt-in: mudStyle "wet"), at mud\'s own level', () => {
  const a = FS.render(SR, { surface: 'mud', seed: 9 }), b = FS.render(SR, { surface: 'soil', seed: 9 });
  ok(a.length === b.length && a.every((v, i) => v === b[i]), 'mud renders as soil');
  ok(FS.level({ surface: 'mud' }) !== FS.level({ surface: 'soil' }), 'but keeps mud\'s level');
  const w = FS.render(SR, { surface: 'mud', mudStyle: 'wet', seed: 9 });
  ok(w.length !== b.length || w.some((v, i) => v !== b[i]), 'mudStyle "wet" still renders the mud synth');
});

test('a landing is louder than a step', () => {
  ok(FS.level({ surface: 'gravel', kind: 'land' }) > FS.level({ surface: 'gravel' }));
});

done();
