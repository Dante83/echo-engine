//core/texture/WaterRecipe — moving water as a small stack of filtered noises, like WindRecipe.
//
//SAME VOICE, DIFFERENT LAW. A water recipe has exactly WindRecipe's layer vocabulary (noise
//colour → biquad → gain, audio-rate flutter, filter wobble), so RecipeVoice plays it unchanged:
//it is handed this module as its `model` and asks it for targets instead of WindRecipe. What
//differs is what the numbers FOLLOW. Wind has one driver, the local speed. Water has the
//quantities a-land's water solve already knows per cell:
//
//    Q   discharge, m³/s       how much water: a trickle is 0.05, a big river hundreds
//    v   surface speed, m/s
//    e   energy, 0..1          the solve's Froude-derived turbulence (1 = critical flow,
//                              whitewater); calm glides sit near 0
//    H   drop, m               waterfalls only: how far it falls
//    A   area, m²              how much noisy water this voice stands for (a cluster of
//                              river cells, a fall's plunge footprint)
//    d   depth, m              how MUCH water is moving: the low end lives on this
//    W   breaker height, m     surf only: a-water's Hs × how squarely the beach faces the waves
//    T   wave period, s        surf/lap: how often a wave comes in (a-water's peak period, or the
//                              lake's fetch-limited one)
//    S   surge, 0..1           surf/lap: WHERE IN ITS CYCLE the wave is — 1 as the front breaks
//                              on the beach, decaying as it drains. WaterLayer writes it every
//                              frame from a-water's own breaker phase (getSurfAt), so the crash
//                              lands when the drawn wave does; a synthetic clock otherwise
//
//SURF's A is metres of SHORELINE, not m². Its power per metre of beach is the wave energy flux,
//∝ W²·√(g·h_b) with the breaking depth h_b ∝ W, so amplitude ∝ A^½·W^1.25.
//
//THE PHYSICS IS ONLY A STARTING POINT, as with wind. Two things are worth building in:
//  · Most water noise is BUBBLES ringing as they are made (Minnaert: f·r ≈ 3.3 m·Hz, so a
//    3 mm bubble sings near 1 kHz and a 3 cm one near 100 Hz). Rough, fast water traps more
//    and smaller bubbles; big falls entrain big ones. Hence "bigger and faster is louder AND
//    lower": pitch exponents on Q and H are usually negative.
//  · A voice standing for A m² of independent bubbling sums INCOHERENTLY: power ∝ A, so
//    amplitude ∝ √A. A fall's acoustic power is a fraction of ρ·g·Q·H, so amplitude ∝ √(QH).
//  · DEPTH IS THE LOW END, SPEED IS THE TOP (Dante, 2026-10-05). The more water, the more low
//    frequency: big bubbles and big eddies need room. Fast thin water is all high end; the
//    lows kick in as it deepens; slow deep water can be the low hush ALONE, no highs at all.
//    So low layers carry a strong `d` exponent (and onset on d), high layers a strong `v`
//    exponent (and onset on v), and pitch falls as d rises. The overall law is the kinetic
//    flux: power ∝ A·(v·d)·v², amplitude ∝ A^½·d^½·v^1.5, split between the bands that way.
//Everything else — levels, Q, flutter, wobble — is for the ear (and the breakwater bench).
//
//THE RECIPE SHAPE (fields as WindRecipe unless noted; see water-recipes.js for real ones):
//  { id, name, gain: dB,
//    layers: [{
//      id, noise, filter, fc, q, flutter, wobble, mute, solo,   as WindRecipe
//      level:  dB at the bundle's reference drivers (bundle.ref)
//      amp:    { Q, v, e, H, A, d, W, T, S }   amplitude ∝ Π (driver / ref)^exponent
//      pitch:  { Q, v, e, H, d, W, T }   fc ∝ Π (driver / ref)^exponent
//      onset:  { on: 'e'|'v'|'Q'|'H'|'d'|'W'|'T'|'S', at, width }   smooth fade-in along one driver: rapids
//                                  only roar once the water is actually broken
//      flutter.rateOn: driver the flutter rate follows (default 'v'), with rateExp
//    }] }
//
//EVENT LAYERS (2026-10-05; rendered by the recipe bank's worklet only — the node-graph path is
//silent for them). Instead of noise/filter, a layer may carry
//    events: { kind: 'bubbles'|'plunge', rate (events/s at the ref drivers), rateLaw {driver: exp},
//              trigger: driver name (a COUNTER: one event per step, e.g. 'Sn' = surge crests),
//              …kind params (bubbles: rMin, rMax m, sizeExp, chirp, decay, maxLive, gain;
//              plunge: fPlunge Hz, thumpSec, drop, thump, splash, splashFc, splashQ, splashSec,
//              swarm, swarmRMin, swarmRMax, swarmGain) }
//`level`/`amp`/`onset` work as for noise (per-event loudness); `pitch` scales the bubble pitch
//(radii) or the plunge's cavity and splash. See core/worklet/recipe-bank-module, EVENTS.
//
//CLIP LAYERS (round 9, recorded water): `clip: '<name>'` plays a real recording (assets/water,
//water-clips.json) as a grain walk in the recipe bank. `filter` may be 'none'. `speed: {driver: exp}`
//scales its playback rate (a faster stream reads a touch higher). `fallbackOnly: true` marks a layer
//(the old synthetic bed) that plays only while the recipe's clips are loading or if one failed —
//and always on the node-graph path, which cannot play clips.
//
//DRIVERS, per evaluation: { Q, v, e, H, A, d, W, T, S, gain }. Missing drivers read as the reference value
//(so an exponent on a driver the caller never sends is a no-op, not a silence), except `gain`
//which defaults to 1.
//
//Pure: no Web Audio. RecipeVoice turns targets into a graph.

Echo.core = Echo.core || {};
Echo.core.texture = Echo.core.texture || {};

(function(T){

  var WT = {};
  WT.FC_MIN = 20;
  WT.FC_MAX = 18000;
  WT.RATE_MIN = 0.05;
  WT.RATE_MAX = 60;
  WT.DRIVERS = ['Q', 'v', 'e', 'H', 'A', 'd', 'W', 'T', 'S'];
  //The reference drivers every recipe's `level` is quoted at: a 1 m³/s stream at 1 m/s, half
  //broken, 30 cm deep, over 100 m² of water; a 5 m fall; 1 m breakers on an 8 s swell, at the
  //crest of the surge.
  WT.REF = { Q: 1, v: 1, e: 0.5, H: 5, A: 100, d: 0.3, W: 1, T: 8, S: 1 };

  WT.bundle = { version: 1, ref: copyRef(null), recipes: {}, classes: {} };

  //⚠ As in WindRecipe: NaN reaching an AudioParam throws, and a throw in the per-frame tick
  //silences the whole soundscape. Every number from JSON or a slider goes through num() first.
  function num(v, d){ v = +v; return (v === v && v !== Infinity && v !== -Infinity) ? v : d; }
  function clamp(v, a, b){ return v < a ? a : (v > b ? b : v); }
  function dbToLin(db){ return Math.pow(10, num(db, 0) / 20); }
  WT.num = num;
  WT.dbToLin = dbToLin;

  function copyRef(r){
    var out = {}, k;
    for(var i = 0; i < WT.DRIVERS.length; i++){
      k = WT.DRIVERS[i];
      var v = r ? num(r[k], WT.REF[k]) : WT.REF[k];
      out[k] = v > 0 ? v : WT.REF[k];
    }
    return out;
  }

  WT.install = function(bundle){
    if(!bundle || !bundle.recipes) return WT.bundle;
    WT.bundle = {
      version: num(bundle.version, 1),
      ref: copyRef(bundle.ref),
      recipes: bundle.recipes,
      classes: bundle.classes || {}
    };
    return WT.bundle;
  };

  //A world's own recipes laid over the current bundle (recipes by id, classes key by key).
  WT.merge = function(over){
    if(!over || typeof over !== 'object') return WT.bundle;
    var b = WT.bundle, k;
    //⚠ KEEP THE RECORDED BEDS (2026-11-24). A world's own recipe (a-land map.json sound.waterRecipes,
    //tuned before the WaterSounds loop clips) has only synthetic layers; replacing the recipe whole
    //dropped the bed and played the synthesis in its place, silently. So an override with no clip
    //layer of its own inherits the default's clip layers, and its own layers become the fallback
    //(exactly what the defaults' synthesis is now). `beds: false` on the override opts out.
    if(over.recipes) for(k in over.recipes) if(over.recipes.hasOwnProperty(k) && over.recipes[k] && over.recipes[k].layers){
      b.recipes[k] = WT.keepBeds(b.recipes[k], over.recipes[k]);
    }
    if(over.classes) for(k in over.classes) if(over.classes.hasOwnProperty(k)) b.classes[k] = over.classes[k];
    if(over.ref) b.ref = copyRef(over.ref);
    return b;
  };

  function isClipLayer(L){ return !!(L && (L.clip || L.clips)); }
  WT.keepBeds = function(base, over){
    if(!base || !over || over.beds === false) return over;
    var ol = over.layers || [], bl = base.layers || [], i;
    for(i = 0; i < ol.length; i++) if(isClipLayer(ol[i])) return over;
    var beds = [];
    for(i = 0; i < bl.length; i++) if(isClipLayer(bl[i])) beds.push(bl[i]);
    if(!beds.length) return over;
    var out = {}, k;
    for(k in over) if(over.hasOwnProperty(k)) out[k] = over[k];
    out.layers = beds.concat(ol.map(function(L){
      if(L.fallbackOnly) return L;
      var c = {}; for(var j in L) if(L.hasOwnProperty(j)) c[j] = L[j];
      c.fallbackOnly = true; return c;
    }));
    return out;
  };

  //Class ('creek', 'river', 'rapids', 'fall', 'underwater', …) → recipe. Never null.
  WT.recipeFor = function(cls, bundle){
    bundle = bundle || WT.bundle;
    var R = bundle.recipes;
    var C = bundle.classes || {};
    var id = C[cls] || cls;
    //An unknown class takes the bundle's own `classes.default` before any literal 'default'
    //recipe: a class a newer a-land invents must still sound like water.
    return R[id] || (C['default'] && R[C['default']]) || R['default'] || { id: 'default', layers: [] };
  };

  //One driver's ratio to its reference, floored so a zero (dead calm, no fall) raised to a
  //positive exponent fades the layer rather than producing exactly 0 · Infinity somewhere.
  function ratio(drv, k, ref){
    var r = ref[k] > 0 ? ref[k] : 1;
    var v = drv ? num(drv[k], r) : r;
    if(!(v > 0)) v = 0;
    return Math.max(v / r, 1e-3);
  }

  //Π (driver/ref)^exp over a {driver: exponent} map.
  function law(map, drv, ref){
    if(!map) return 1;
    var p = 1;
    for(var i = 0; i < WT.DRIVERS.length; i++){
      var k = WT.DRIVERS[i], e = num(map[k], 0);
      if(e) p *= Math.pow(ratio(drv, k, ref), e);
    }
    return p;
  }
  WT.law = law;

  //Smoothstep onset along one driver: 0 below at − w/2, 1 above at + w/2.
  WT.onset = function(layer, drv, ref){
    var o = layer.onset;
    if(!o || !o.on) return 1;
    var at = num(o.at, 0);
    if(!(at > 0)) return 1;
    var x = drv ? num(drv[o.on], ref[o.on]) : ref[o.on];
    var w = num(o.width, at * 0.5);
    if(!(w > 0)) return x >= at ? 1 : 0;
    var t = clamp((x - (at - w / 2)) / w, 0, 1);
    return t * t * (3 - 2 * t);
  };

  WT.fcOf = function(layer, drv, bundle){
    var f = num(layer.fc, 1000) * law(layer.pitch, drv, bundle.ref);
    return clamp(num(f, WT.FC_MIN), WT.FC_MIN, WT.FC_MAX);
  };

  //A layer's own references over the bundle's (`speedRef`, `ampRef`): a law measured against ITS
  //water's typical scale (a lake's waves are centimetres, the bundle's W reference is a 1 m breaker).
  function refOf(over, ref){
    if(!over) return ref;
    var o = {}, k;
    for(k in ref) o[k] = ref[k];
    for(k in over) o[k] = over[k];
    return o;
  }
  WT.ampOf = function(layer, recipe, drv, bundle){
    var a = dbToLin(layer.level) *
            law(layer.amp, drv, refOf(layer.ampRef, bundle.ref)) *
            WT.onset(layer, drv, bundle.ref) *
            dbToLin(recipe.gain) *
            num(drv && drv.gain, 1);
    return a > 0 && a < 64 ? a : (a >= 64 ? 64 : 0);
  };

  //RecipeVoice's contract — the same `out` fields WindRecipe.targets writes.
  WT.targets = function(layer, recipe, drv, bundle, soloing, out){
    bundle = bundle || WT.bundle;
    out = out || {};
    var silent = layer.mute || (soloing && !layer.solo);
    out.amp = silent ? 0 : WT.ampOf(layer, recipe, drv, bundle);
    if(layer.clip || layer.clips){
      //Clip: fc/q only matter if it has a filter; wobRate carries the PLAYBACK RATE.
      out.fc = WT.fcOf(layer, drv, bundle);
      out.q = clamp(num(layer.q, 0.7), 0.0001, 60);
      var fl = layer.flutter;
      if(fl && num(fl.depth, 0) > 0){ out.rate = clamp(num(fl.rate, 4), WT.RATE_MIN, WT.RATE_MAX); out.depth = clamp(num(fl.depth, 0), 0, 1); }
      else { out.rate = 1; out.depth = 0; }
      out.cents = 0;
      //`speedRef` (2026-11-24): the layer's own reference for its speed law, over the bundle's. A
      //recorded bed's depth law is measured against ITS class's typical depth, so a trickle is not
      //always "shallower than 30 cm" and sped up, nor a river always slowed.
      out.wobRate = clamp(law(layer.speed, drv, refOf(layer.speedRef, bundle.ref)), 0.5, 2);
      return out;
    }
    var ev = layer.events;
    if(ev){
      //Event layer: fc is a PITCH SCALE, rate is events/s, wobRate carries the trigger counter.
      out.fc = clamp(law(layer.pitch, drv, bundle.ref), 0.05, 20);
      out.q = 1; out.depth = 0; out.cents = 0;
      out.rate = Math.max(0, num(ev.rate, 0) * law(ev.rateLaw, drv, bundle.ref));
      out.wobRate = ev.trigger ? num(drv && drv[ev.trigger], 0) : 0;
      return out;
    }
    out.fc = WT.fcOf(layer, drv, bundle);
    out.q = clamp(num(layer.q, 0.7), 0.0001, 60);
    var fl = layer.flutter;
    if(fl && num(fl.depth, 0) > 0){
      var on = fl.rateOn || 'v', re = num(fl.rateExp, 0);
      var m = re ? Math.pow(ratio(drv, on, bundle.ref), re) : 1;
      out.rate = clamp(num(fl.rate, 4) * m, WT.RATE_MIN, WT.RATE_MAX);
      out.depth = clamp(num(fl.depth, 0), 0, 1);
    } else { out.rate = 1; out.depth = 0; }
    var wb = layer.wobble;
    out.cents = wb ? clamp(num(wb.cents, 0), 0, 2400) : 0;
    out.wobRate = wb ? clamp(num(wb.rate, 0.3), WT.RATE_MIN, WT.RATE_MAX) : 0.3;
    return out;
  };

  WT.soloing = function(recipe){
    var L = recipe.layers || [];
    for(var i = 0; i < L.length; i++) if(L[i] && L[i].solo) return true;
    return false;
  };

  WT.totalAmp = function(recipe, drv, bundle){
    bundle = bundle || WT.bundle;
    var L = recipe.layers || [], s = 0;
    for(var i = 0; i < L.length; i++) if(L[i] && !L[i].mute) s += WT.ampOf(L[i], recipe, drv, bundle);
    return s;
  };

  T.WaterRecipe = WT;

})(Echo.core.texture);

if(typeof module !== 'undefined' && module.exports){ module.exports = Echo.core.texture.WaterRecipe; }
