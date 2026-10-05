//core/texture/WindRecipe — wind as a small stack of filtered noises, tuned by ear.
//
//WHY THIS REPLACED WindVoice. The previous model drove McDermott–Simoncelli statistics (30
//ERB bands × mean/std/skew/kurt/mod/corr) from parameters derived from aeroacoustics, and
//none of them had ever been measured against a recording. Twelve coupled numbers, no ground
//truth: it stalled on taste, not on a bug. This is the opposite trade. A RECIPE is a handful of
//LAYERS, each one noise colour through one biquad with a level that follows the wind, and every
//number on it is something you can turn on the bench (wind-breaker) and HEAR change.
//
//THE PHYSICS IS ONLY A STARTING POINT, and it is one law: Strouhal shedding. Anything of size
//d in a flow U sheds vortices at
//
//      f ≈ St · U / d,  St ≈ 0.2      →   f = 200 · U / dMm  Hz
//
//so SMALL, SHARP things set the pitch, and it RISES with the wind:
//      a 1 mm needle or wire edge   1 kHz at 5 m/s, 3 kHz at 15
//      a 5 mm twig or glass edge    200 Hz → 600 Hz
//      a 5 cm branch                20 Hz → 60 Hz, the bottom edge of hearing
//      a wall, a boulder, a ridge   below hearing. Big things do not make a TONE; they make
//                                   the slow swell (the gust timing, which comes from the wind
//                                   field, not from here) and the broadband rumble (`body`).
//A layer with `dMm` follows that law. A layer without one has a fixed `fc`, optionally bent by
//`fcExp`. Everything else — level, Q, onset, flutter — is the bench's to decide.
//
//THREE TIMESCALES, THREE MECHANISMS. Each one lives where it is cheapest and cannot alias:
//  slow  (< 1 Hz)   gusts, walking into a hollow. The caller re-evaluates `targets()` at
//                   control rate (~20 Hz) from the LOCAL wind at the emitter and RecipeVoice
//                   glides the AudioParams there with setTargetAtTime.
//  fast  (1–60 Hz)  flutter, leaf slap, clatter. An audio-rate MODULATOR: a looping buffer of
//                   band-limited noise wired into the layer's gain. Its playbackRate IS the
//                   flutter rate, so "the leaves get busier in a gale" costs nothing per frame.
//  audio            the carrier: shared looping noise of the chosen colour.
//
//THE RECIPE SHAPE (all fields optional except `layers`; see wind-recipes.js for real ones):
//  { id, name, gain: dB,
//    gust: 0..1.5,              how much of the LOCAL gust is heard (default 1; see ampOf)
//    layers: [{
//      id,                       a name for the bench
//      noise:  'white'|'pink'|'brown'|'blue',
//      filter: any BiquadFilterNode type ('lowpass','bandpass','highpass','peaking', …),
//      dMm,                      Strouhal size, millimetres. Wins over fc when > 0.
//      fcMul,                    × the Strouhal frequency (St is ~0.2, not exactly)
//      fc, fcExp,                fixed centre, × (U/refU)^fcExp
//      q,
//      level: dB at refU,        the loudness the bench tunes
//      uExp,                     amplitude ∝ U^uExp. Dipole (aeolian) radiation is power ∝ U⁶,
//                                pressure ∝ U³; contact noise is shallower, ~2.
//      onset, onsetWidth,        m/s. Below `onset` the layer fades out over `onsetWidth`.
//                                A wire does not sing in a breeze, sand does not lift below ~6.
//      flutter: { rate: Hz at refU, rateExp, depth: 0..1, sharp: 0..1 },
//                                sharp 0 = a smooth swell, 1 = sparse hard knocks (palm, oak)
//      wobble:  { cents, rate }, slow pitch drift on the filter (a whistle that never sits still)
//      mute, solo                bench conveniences, honoured in the game too
//    }] }
//
//DRIVERS, per evaluation: { U: local m/s at the emitter (gusting), Umean: local MEAN m/s (free
//stream × terrain shelter, optional), Ufree: free-stream m/s, gain: linear }.
//
//⚠ THE COMPRESSION. Physical wind noise has ~50 dB of range over 3–18 m/s and a listener does
//not. Loudness is split into what the LOCAL wind does relative to the free stream (kept at the
//full physical exponent, so a hollow is quieter than a ridge by the real amount) and what the
//WEATHER does overall (raised to `compress` × the exponent). compress 1 = raw physics. Pitch and
//onset always use the true local U: only "how loud is weather in total" is tamed, never its
//character.
//
//Pure: no Web Audio. RecipeVoice turns targets into a graph.

Echo.core = Echo.core || {};
Echo.core.texture = Echo.core.texture || {};

(function(T){

  var WR = {};
  WR.ST_HZ_MM = 200;              //0.2 · U / (dMm / 1000)
  WR.FC_MIN = 20;
  WR.FC_MAX = 18000;
  WR.RATE_MIN = 0.05;
  WR.RATE_MAX = 60;

  //The bundle every lookup reads. Replaced wholesale by `install` — the bench exports one, a
  //world may fetch one. `refU` is the speed every recipe's `level` is quoted at.
  WR.bundle = { version: 1, refU: 8, compress: 0.75, recipes: {}, classes: {} };

  //⚠ Never trust a number from JSON or a slider: NaN reaching an AudioParam THROWS, and a
  //throw inside the per-frame tick silences the whole soundscape, not just the wind (that is
  //what happened the first time wind was wired up). `clamp(NaN)` returns NaN, so this comes
  //first, always.
  function num(v, d){ v = +v; return (v === v && v !== Infinity && v !== -Infinity) ? v : d; }
  function clamp(v, a, b){ return v < a ? a : (v > b ? b : v); }
  function dbToLin(db){ return Math.pow(10, num(db, 0) / 20); }
  WR.num = num;
  WR.dbToLin = dbToLin;

  WR.install = function(bundle){
    if(!bundle || !bundle.recipes) return WR.bundle;
    WR.bundle = {
      version: num(bundle.version, 1),
      refU: num(bundle.refU, 8) > 0 ? num(bundle.refU, 8) : 8,
      compress: clamp(num(bundle.compress, 0.75), 0, 1.5),
      recipes: bundle.recipes,
      classes: bundle.classes || {}
    };
    return WR.bundle;
  };

  //A WORLD'S OWN recipes (its wind-recipes.json, exported from the bench) laid OVER the
  //current bundle: recipes replaced by id, classes remapped key by key, refU/compress taken
  //when given. Anything the world does not name keeps echo's shipped version — so a world can
  //retune its palms without owning a copy of every other surface.
  WR.merge = function(over){
    if(!over || typeof over !== 'object') return WR.bundle;
    var b = WR.bundle, k;
    if(over.recipes) for(k in over.recipes) if(over.recipes.hasOwnProperty(k) && over.recipes[k] && over.recipes[k].layers) b.recipes[k] = over.recipes[k];
    if(over.classes) for(k in over.classes) if(over.classes.hasOwnProperty(k)) b.classes[k] = over.classes[k];
    if(num(over.refU, 0) > 0) b.refU = num(over.refU, b.refU);
    if(over.compress != null) b.compress = clamp(num(over.compress, b.compress), 0, 1.5);
    return b;
  };

  //Surface class (a-land's `surfaceType`, or 'ear', or 'canyon') → recipe. Never null: an
  //unknown class gets `default`, because a voice with no recipe is a crash, not a silence.
  WR.recipeFor = function(cls, bundle){
    bundle = bundle || WR.bundle;
    var R = bundle.recipes;
    var id = (bundle.classes && bundle.classes[cls]) || cls;
    return R[id] || R['default'] || { id: 'default', layers: [] };
  };

  //Smoothstep onset: 0 below onset - w/2, 1 above onset + w/2.
  WR.onset = function(U, onset, width){
    onset = num(onset, 0);
    if(!(onset > 0)) return 1;
    var w = num(width, onset * 0.5);
    if(!(w > 0)) return U >= onset ? 1 : 0;
    var x = (U - (onset - w / 2)) / w;
    x = clamp(x, 0, 1);
    return x * x * (3 - 2 * x);
  };

  //Centre frequency of one layer at local wind U.
  WR.fcOf = function(layer, U, refU){
    var d = num(layer.dMm, 0);
    var f;
    if(d > 0) f = WR.ST_HZ_MM * U / d * num(layer.fcMul, 1);
    else {
      var e = num(layer.fcExp, 0);
      f = num(layer.fc, 1000) * (e ? Math.pow(Math.max(U, 0.1) / refU, e) : 1);
    }
    return clamp(num(f, WR.FC_MIN), WR.FC_MIN, WR.FC_MAX);
  };

  //Linear amplitude of one layer. See the compression note in the header.
  WR.ampOf = function(layer, recipe, drv, bundle){
    var U = num(drv.U, 0);
    if(!(U > 0)) return 0;
    var refU = bundle.refU;
    var free = num(drv.Ufree, 0) > 0 ? num(drv.Ufree, 0) : U;
    //The LOCAL MEAN: the free stream × terrain shelter, without the gusts. Unknown → the free
    //stream (no shelter information, so all of the local deviation is treated as gust).
    var mean = num(drv.Umean, 0) > 0 ? num(drv.Umean, 0) : free;
    var p = num(layer.uExp, 2);
    //THREE SPEEDS, THREE JOBS:
    //  U / mean     the GUST, second to second — scaled by `recipe.gust` (default 1). Measured on
    //               real recordings, a canopy swings only 2–4.5 dB: it is many trees catching
    //               the gust at different moments, which averages it out.
    //  mean / free  SHELTER — a hollow against a ridge in the same weather. Full physics, always.
    //  free / refU  the WEATHER — compressed (see the header).
    //⚠ Before `mean` existed, `gust` softened shelter too, and a hollow and a ridge converged.
    var g = num(recipe.gust, 1);
    var a = dbToLin(layer.level) *
            Math.pow(U / mean, p * g) *
            Math.pow(mean / free, p) *
            Math.pow(free / refU, p * bundle.compress) *
            WR.onset(U, layer.onset, layer.onsetWidth) *
            dbToLin(recipe.gain) *
            num(drv.gain, 1);
    return a > 0 && a < 64 ? a : (a >= 64 ? 64 : 0);
  };

  //Everything RecipeVoice needs for one layer, written into `out` (allocation-free when the
  //caller reuses it). `soloing` says whether any layer in the recipe is soloed.
  WR.targets = function(layer, recipe, drv, bundle, soloing, out){
    bundle = bundle || WR.bundle;
    out = out || {};
    var U = num(drv.U, 0), refU = bundle.refU;
    var silent = layer.mute || (soloing && !layer.solo);
    out.amp = silent ? 0 : WR.ampOf(layer, recipe, drv, bundle);
    out.fc = WR.fcOf(layer, U, refU);
    out.q = clamp(num(layer.q, 0.7), 0.0001, 60);
    var fl = layer.flutter;
    if(fl && num(fl.depth, 0) > 0){
      var re = num(fl.rateExp, 1);
      out.rate = clamp(num(fl.rate, 4) * Math.pow(Math.max(U, 0.1) / refU, re), WR.RATE_MIN, WR.RATE_MAX);
      out.depth = clamp(num(fl.depth, 0), 0, 1);
    } else { out.rate = 1; out.depth = 0; }
    var wb = layer.wobble;
    out.cents = wb ? clamp(num(wb.cents, 0), 0, 2400) : 0;
    out.wobRate = wb ? clamp(num(wb.rate, 0.3), WR.RATE_MIN, WR.RATE_MAX) : 0.3;
    return out;
  };

  WR.soloing = function(recipe){
    var L = recipe.layers || [];
    for(var i = 0; i < L.length; i++) if(L[i] && L[i].solo) return true;
    return false;
  };

  //What a voice of this recipe would weigh, summed over layers — for the layer's "is this
  //worth a voice at all" test and for a read-out. Not a loudness model, just Σ amp.
  WR.totalAmp = function(recipe, drv, bundle){
    bundle = bundle || WR.bundle;
    var L = recipe.layers || [], s = 0;
    for(var i = 0; i < L.length; i++) if(L[i] && !L[i].mute) s += WR.ampOf(L[i], recipe, drv, bundle);
    return s;
  };

  T.WindRecipe = WR;

})(Echo.core.texture);

if(typeof module !== 'undefined' && module.exports){ module.exports = Echo.core.texture.WindRecipe; }
