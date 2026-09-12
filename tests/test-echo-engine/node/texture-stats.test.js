//texture-stats.test — THE GENERATOR'S CONTRACT WITH ITS OWN DESCRIPTOR.
//
//This tier exists because of a bug that every other tier was structurally unable to see. The
//wind model was correct, the descriptor was correct, the plumbing was correct, and the field
//still dripped like a leaking gutter — because `Generator.fillBlock` did not render the
//statistics it was handed. Two independent faults, both of them a parameter that was
//authorable but could not mean what it said:
//
//  ① THE SKEW WARP WAS NON-MONOTONIC. `f(z) = z + (s/4)(z^2 - 1)` has `f'(z) = 1 + (s/2)z`,
//     zero at `z = -2/s`. The wind rows ask for skew up to 1.8, putting the turning point at
//     z = -1.11 — inside 1.2 sigma. The lower 13% of the distribution FOLDED and came back as
//     positive excursions (f(-3) = +0.60, f(-4) = +2.75), so the quiet stretches, which are the
//     entire point of a positively skewed envelope, became the loudest peaks. Then `^(1/0.3)`
//     expanded them and a resonant low band rang. That is a water drop. The warp is only honest
//     for roughly skew < 0.6; the table asks for three times that.
//
//  ② EVERY MODULATION BAND WAS SCALED BY ONE HAND-FITTED `* 3.2`. A 0.5 Hz bandpass and a
//     64 Hz bandpass driven by the same white noise do not produce the same variance, so
//     `desc.mod[b][m]` was not the weight it claimed to be. Measured: a lone unit-weight band
//     rendered sd 0.18 at 0.5 Hz against 1.63 at 64 Hz, an 8.9x tilt. `* 3.2` was right near
//     16 Hz and wrong everywhere else, which silently redefined every rhythm in the table.
//
//Neither could have survived the tests below, and neither existed before them. Test ③ is the
//one to keep honest: it asserts the ROUND TRIP, not the formula, so it stays true if the map
//is ever replaced again.
//
//⚠ A NODE SUITE PROVES THE LAW, NEVER THE PLUMBING. wind-layer.test.js is the other half.

const Echo = require('./load-core');
const { test, ok, approx, done } = require('./_runner');
const note = m => { if(process.env.TS_VERBOSE) console.log('      · ' + m); };

console.log('texture stats / the generator renders what the descriptor says');

const T = Echo.core.texture;
const M = Echo.core.medium;
const ENV_RATE = 400;

//The skew map, evaluated exactly as fillBlock evaluates it.
function warp(sk, z){
  const p = T.skewLambda(sk);
  return p ? (Math.exp(p.lam * z - p.shift) - 1) * p.inv : z;
}

//Every skew the wind table can request: `1.8 * contact`, contact in 0..1, plus headroom for
//the recording-analysed ambience beds that share this generator and can measure anything.
const SKEWS = [0, 0.05, 0.14, 0.27, 0.5, 0.81, 1.0, 1.44, 1.53, 1.8, 2.4, 3.0];

// ─────────────────────────────────────────────────────────────────────────────
test('the skew map is monotonic across +-5 sigma, for every skew the table can ask for', () => {
  //THE CHECK THAT COULD NOT HAVE FAILED TO CATCH FAULT ①. It did not exist.
  for(const sk of SKEWS){
    let prev = warp(sk, -5), worst = Infinity, at = 0;
    for(let z = -5 + 0.002; z <= 5.0001; z += 0.002){
      const y = warp(sk, z), d = y - prev;
      if(d < worst){ worst = d; at = z; }
      prev = y;
    }
    ok(worst > 0, 'skew ' + sk + ': the map turns over at z = ' + at.toFixed(3) +
       ' (step ' + worst.toExponential(2) + '). The old quadratic warp turned at z = -2/s.');
  }
  note('worst step over all skews stayed positive across +-5 sigma');
});

test('the skew map delivers the skew it was asked for', () => {
  //Analytic, on the map itself: for X ~ N(0,1) the tilt is a shifted lognormal, so its skew is
  //(e^u + 2)*sqrt(e^u - 1) with u = lambda^2. Assert against a NUMERIC moment of the actual
  //map rather than that closed form, so a change of map is caught rather than a change of algebra.
  const G = 200000; let s = 1;
  const gauss = () => { //Box-Muller off a fixed LCG: reproducible, and this is a moment test
    s = (s * 1664525 + 1013904223) >>> 0; const u1 = (s + 1) / 4294967297;
    s = (s * 1664525 + 1013904223) >>> 0; const u2 = s / 4294967296;
    return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  };
  const z = new Float64Array(G); for(let i = 0; i < G; i++) z[i] = gauss();
  for(const sk of SKEWS){
    let m1 = 0, m2 = 0, m3 = 0;
    for(let i = 0; i < G; i++){ const y = warp(sk, z[i]); m1 += y; m2 += y*y; m3 += y*y*y; }
    m1 /= G; m2 /= G; m3 /= G;
    const varr = m2 - m1*m1, got = (m3 - 3*m1*varr - m1*m1*m1) / Math.pow(varr, 1.5);
    note('skew asked ' + sk.toFixed(2) + ' -> mapped ' + got.toFixed(3) +
         ', mean ' + m1.toFixed(3) + ', sd ' + Math.sqrt(varr).toFixed(3));
    approx(got, sk, 0.06 + 0.06 * sk, 'skew ' + sk + ' round trip through the map');
    //and it must stay standardised, or `mean + std*z` stops meaning anything
    approx(m1, 0, 0.02, 'skew ' + sk + ': the map is not zero-mean');
    approx(Math.sqrt(varr), 1, 0.03, 'skew ' + sk + ': the map is not unit-variance');
  }
});

// ─────────────────────────────────────────────────────────────────────────────
//Render an envelope through the real Generator and hand back the compressed-domain sum over
//bands — which is what the ear's loudness follows, not the `^(1/COMPRESS)` pressure.
function render(desc, seconds){
  const N = ENV_RATE * seconds, nb = desc.bands.length, blk = 512;
  const gen = new T.Generator(desc, ENV_RATE), out = [];
  for(let b = 0; b < nb; b++) out.push(new Float32Array(blk));
  const env = new Float64Array(N);
  let filled = 0;
  while(filled < N){
    gen.fillBlock(out, blk);
    const n = Math.min(blk, N - filled);
    //COMPRESSED DOMAIN THROUGHOUT. `fillBlock` hands back `^(1/COMPRESS)` pressure, in which a
    //1.3x envelope swell reads as 2.3x and every threshold below would be measuring the exponent
    //rather than the texture — the ear's 0.0 bursts/s reads as 7.9 if you skip this line.
    for(let i = 0; i < n; i++){ let s = 0; for(let b = 0; b < nb; b++) s += out[b][i]; env[filled + i] = Math.pow(s, T.COMPRESS); }
    filled += blk;
  }
  return env;
}

//p99.9 / median and the rate of upward crossings of 2x median.
//⚠ NOT peak/mean. A max over one 20 s draw swings by 4x between seeds; it read 12.2 and 50.2
//for the same palm row on two runs of the same script. A high quantile and a COUNT are stable.
function peakiness(env, skip){
  const v = Array.prototype.slice.call(env, skip).sort((a, b) => a - b);
  const med = v[v.length >> 1], p999 = v[Math.floor(v.length * 0.999)];
  let bursts = 0, above = false;
  for(let i = skip; i < env.length; i++){ const a = env[i] > 2 * med; if(a && !above) bursts++; above = a; }
  return { ratio: p999 / med, bursts: bursts / ((env.length - skip) / ENV_RATE) };
}

test('a lone modulation band renders the variance it asked for, at every rate', () => {
  //FAULT ②, DIRECTLY. One band, one rate, weight 1: sd(z) must be 1 whatever the rate is.
  //`mean` is set well clear of zero so the floor clip cannot truncate the lower tail and
  //bias the measurement — that alone reads 0.79 instead of 1.00.
  const RATES = T.MOD_RATES, N = ENV_RATE * 400, got = [];
  for(let m = 0; m < RATES.length; m++){
    const d = { kind: 'stat', version: 1, bands: [{ fc: 1000, q: 1 }], modRates: RATES,
                envRate: ENV_RATE, mean: [8], std: [1], skew: [0], kurt: [3], corr: [[1]],
                mod: [RATES.map((_, i) => i === m ? 1 : 0)] };
    const gen = new T.Generator(d, ENV_RATE), blk = 1024, buf = [new Float32Array(blk)];
    let s = 0, s2 = 0, n = 0, filled = 0;
    while(filled < N){
      gen.fillBlock(buf, blk);
      for(let i = 0; i < blk; i++){
        if(filled + i > 8000){ const z = Math.pow(buf[0][i], T.COMPRESS) - 8; s += z; s2 += z*z; n++; }
      }
      filled += blk;
    }
    const sd = Math.sqrt(s2 / n - (s / n) * (s / n));
    got.push(sd);
    note('mod rate ' + String(RATES[m]).padStart(5) + ' Hz -> sd ' + sd.toFixed(3));
    approx(sd, 1, 0.08, RATES[m] + ' Hz mod band renders sd ' + sd.toFixed(3) + ', not 1');
  }
  //and the TILT across rates is the thing that was wrong: 8.9x before, ~1 now.
  const tilt = Math.max.apply(null, got) / Math.min.apply(null, got);
  ok(tilt < 1.15, 'the modulation axis is tilted ' + tilt.toFixed(2) + 'x across rates (was 8.9x)');
});

// ─────────────────────────────────────────────────────────────────────────────
test('an empty field does not drip, and a tree still rustles', () => {
  //THE STATISTIC THE EAR ACTUALLY JUDGES, and the one the whole suite was missing. A row that
  //produces discrete audible events a second apart is a drip, whatever its spectrum says.
  //
  //Measured on this branch against the shipped commit a541347, same harness, 6 seeds:
  //   EAR   2.85 / 5.4 bursts/s -> 1.66 / 0.0      rock  2.63 / 5.1 -> 1.59 / 0.0
  //   soil  2.71 / 5.0          -> 1.65 / 0.0      water 3.11 / 9.2 -> 1.92 / 0.1
  //   snow  2.99 / 9.6          -> 2.13 / 0.6      oak   2.45 / 2.9 -> 2.25 / 0.9
  //   palm  1.88 / 0.1          -> 2.26 / 0.7      pine  1.30 / 0.0 -> 1.82 / 0.0
  //The mineral rows and the head-locked ear are what play when there is nothing around you.
  const SEEDS = 4, DRIVE = { speedMs: 7, turbulence: 0.23, fluctHz: 0.4, nBands: 24 };
  function measure(row){
    let r = 0, b = 0;
    for(let i = 0; i < SEEDS; i++){
      const p = peakiness(render(T.descriptor(row, DRIVE), 20), 4000);
      r += p.ratio; b += p.bursts;
    }
    return { ratio: r / SEEDS, bursts: b / SEEDS };
  }
  //QUIET: nothing here slaps anything. `contact` is near zero, so the envelope must be a roar.
  ['__ear__', 'rock', 'stone', 'soil', 'moss', 'wood', 'gravel', 'default', 'needleleaf'].forEach(name => {
    const row = name === '__ear__' ? T.EAR : M.MATERIALS[name].wind;
    const p = measure(row);
    note(name.padEnd(11) + 'p999/med ' + p.ratio.toFixed(2) + '  bursts/s ' + p.bursts.toFixed(1));
    ok(p.bursts < 1.0, name + ' produces ' + p.bursts.toFixed(1) + ' discrete events/s — that is a drip, not wind');
    ok(p.ratio < 2.0, name + ' peaks at ' + p.ratio.toFixed(2) + 'x its median level');
  });
  //EVENTFUL: these rows are contact noise and are SUPPOSED to have texture. A generator change
  //that flattens them has gone too far, and that is as much a regression as the drip was.
  //
  //⚠ ASSERTED AS A SEPARATION, NOT AN ABSOLUTE. An absolute bar here is a number fitted to
  //whatever the last run produced, and it has already had to move once for a change that was
  //correct (the in-band depth factor, which legitimately takes ~20% off a mixed row like
  //`foliage`). What the assertion is actually FOR is that a canopy is audibly a different kind
  //of thing from bare ground — so measure the loudest quiet row and require every canopy row
  //to clear it by a margin. That survives an honest global change and still fails a collapse.
  let quietest = 0;
  ['rock', 'soil', 'gravel'].forEach(n => { quietest = Math.max(quietest, measure(M.MATERIALS[n].wind).ratio); });
  ['broadleaf', 'palm', 'foliage'].forEach(name => {
    const p = measure(M.MATERIALS[name].wind);
    note(name.padEnd(11) + 'p999/med ' + p.ratio.toFixed(2) + '  bursts/s ' + p.bursts.toFixed(1) +
         '   (loudest quiet row ' + quietest.toFixed(2) + ')');
    ok(p.ratio > quietest + 0.35, name + ' at ' + p.ratio.toFixed(2) + 'x median is not clear of bare ground at ' +
       quietest.toFixed(2) + 'x — a canopy should have texture that ground does not');
  });
});

test('the ear buffets, because contact no longer multiplies its flow lobe by zero', () => {
  //W.EAR promises "a low, buffeting roar with no pitch" and passes fluctHz. Under the old code
  //the flow lobe was weighted by `tonal = 1 - rustle`, and the ear is rustle 1.0, so its
  //buffeting was multiplied by ZERO: its modulation spectrum was byte-identical for fluctHz
  //0.8 and 99. Having no contactHz of its own it then inherited the hardcoded 25 Hz — an oak's
  //leaf-slap rate — so 100% of the ear's rhythm was a default nobody chose.
  const slow = T.descriptor(T.EAR, { speedMs: 7, turbulence: 0.23, fluctHz: 0.4, nBands: 12 });
  const fast = T.descriptor(T.EAR, { speedMs: 7, turbulence: 0.23, fluctHz: 6.0, nBands: 12 });
  let moved = 0;
  for(let b = 0; b < slow.mod.length; b++)
    for(let m = 0; m < slow.mod[b].length; m++)
      moved = Math.max(moved, Math.abs(slow.mod[b][m] - fast.mod[b][m]));
  note('worst mod-weight move for fluctHz 0.4 -> 6.0: ' + moved.toFixed(4));
  ok(moved > 0.02, 'fluctHz does not move the ear\'s modulation spectrum at all (worst ' +
     moved.toFixed(4) + ') — the flow lobe is being multiplied out again');
  ok(T.EAR.contactHz != null, 'W.EAR has no contactHz of its own and will silently inherit 25 Hz');
});

//⚠⚠ ROUGHNESS: THE STATISTIC THAT SEPARATES A WIND FROM A STREAM, and the one the first pass
//at this file did not have. Peakiness catches discrete DRIPS. It does not catch the other
//complaint — "more like a river than wind" — because a brook is not peaky at all: it is a
//smooth wash whose loudness FLICKERS in the 2–20 Hz roughness band. A wind HEAVES, mostly
//below 1.5 Hz. So the discriminator is the RATIO of the two, and every mineral row and the ear
//had it inverted: they flickered more than they breathed.
test('a wind heaves more than it flickers — it is not a stream', () => {
  //Measured on the broadband envelope of the compressed sum, driven by a realistic gust (the
  //slow half is carried by the caller re-tuning `mean` per block, so a constant wind would
  //hide exactly the term this compares against).
  const ENV = 400, SEC = 25, N = ENV * SEC;
  function gust(seed){
    let s = seed >>> 0;
    const r = () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296 - 0.5; };
    const ph = []; for(let i = 0; i < 6; i++) ph.push([0.03 * Math.pow(1.8, i), r() * 2 * Math.PI]);
    return t => { let v = 0; for(const [f, p] of ph) v += Math.pow(f, -1/3) * Math.sin(2*Math.PI*f*t + p);
      return 7 * (1 + 0.23 * v / 4.4); };
  }
  function roughness(row, drive, seed){
    const g = gust(seed);
    const d = T.descriptor(row, Object.assign({ speedMs: 7, turbulence: 0.23, nBands: 24 }, drive));
    const gen = new T.Generator(d, ENV), nb = d.bands.length, blk = 140, out = [];
    for(let b = 0; b < nb; b++) out.push(new Float32Array(blk));
    const env = new Float64Array(N);
    let filled = 0;
    while(filled < N){
      //the per-block retune, exactly as the running voice gets it
      T.retune(d, row, Object.assign({ speedMs: g(filled / ENV), turbulence: 0.23, nBands: 24 }, drive,
                                      { speedMs: g(filled / ENV) }));
      gen.fillBlock(out, blk);
      const n = Math.min(blk, N - filled);
      for(let i = 0; i < n; i++){ let v = 0; for(let b = 0; b < nb; b++) v += out[b][i]; env[filled + i] = v; }
      filled += blk;
    }
    let mu = 0; for(let i = 2000; i < N; i++) mu += env[i]; mu /= (N - 2000);
    function band(lo, hi){
      const fc = Math.sqrt(lo * hi), f = new T.Biquad(fc, fc / (hi - lo), ENV);
      let acc = 0; for(let i = 0; i < N; i++){ const y = f.step(env[i] - mu); if(i > 2000) acc += y * y; }
      return Math.sqrt(acc / (N - 2000)) / mu;
    }
    return band(2, 20) / band(0.2, 1.5);
  }
  //Measured on this branch against the shipped commit a541347, 3 seeds each:
  //   ear 2.89 -> 0.96    rock 2.41 -> 1.36    soil 2.29 -> 1.46
  //   grass 2.29 -> 1.82  sand 2.07 -> 1.82    oak  2.26 -> 2.04
  //⚠ GRASS AND SAND IMPROVE LEAST, AND THAT IS THE FIX WORKING, NOT FAILING. The in-band
  //correction applies to the FLOW half only, and those rows are 0.45/0.55 contact — blades and
  //grains genuinely do hit things, and a meadow really does shimmer. They are not asserted on.
  const avg = (row, drive, seed) => (roughness(row, drive, seed) + roughness(row, drive, seed + 29)) / 2;

  //① THE EAR IS THE WHOLE OPEN FIELD, and it is pure flow (contact 0.08). "Heaves more than it
  //flickers" is not a tuning target for this row, it is the physical claim: there is nothing
  //there to make an event. Shipped, it was 2.89 — three times more stream than wind.
  const rEar = avg(T.EAR, { fluctHz: 0.8 }, 7);
  note('__ear__'.padEnd(11) + 'flicker/heave ' + rEar.toFixed(2));
  ok(rEar < 1.2, 'the ear flickers ' + rEar.toFixed(2) + 'x as hard as it heaves — that is a stream, not a wind');

  //② AND NEITHER MAY ANY OTHER FLOW-ONLY ROW. These are the surfaces under you in open ground.
  [['rock', 6], ['soil', 6], ['stone', 6], ['wood', 6], ['gravel', 6], ['moss', 6]].forEach(([name, fz], i) => {
    const w = M.MATERIALS[name].wind;
    ok(w.contact < 0.15, name + ' is no longer a flow-only row; this assertion is about the wrong thing now');
    const r = avg(w, { fluctHz: fz, nBands: 12 }, 11 + i * 7);
    note(name.padEnd(11) + 'flicker/heave ' + r.toFixed(2));
    ok(r < 1.8, name + ' flickers ' + r.toFixed(2) + 'x as hard as it heaves (shipped: ~2.3)');
  });
});

done();
