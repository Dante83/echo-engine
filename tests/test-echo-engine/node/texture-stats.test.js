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

//The wind-row tests that lived here (drip, ear buffeting, heave vs flicker) went with
//WindVoice: wind is a recipe now (core/texture/WindRecipe), tested in wind-recipe.test.js.
//The generator itself still serves recording-analysed ambience beds, so its contract stays.

done();
