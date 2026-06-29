//medium/material-absorption — surface acoustic properties as a small, extensible table.
//
//This is the runtime consumer of a-faraway-land's material/splat layers: the same
//surfaces the user paints for PBR (grass, rock, sand, water, snow, wood, …) carry an
//ACOUSTIC absorption coefficient too. Absorption (0 = perfectly reflective, 1 = fully
//absorbed) drives two things:
//   • how much a surface DAMPS the reverb send / occluded path (broadband gain), and
//   • how it DULLS reflected/occluded sound (high frequencies are absorbed first).
//
//We store a coarse three-band coefficient (low/mid/high) per material — enough to
//distinguish "hard bright stone" from "soft dark moss" without a full octave table.
//Like the param schema, the table is ADDITIVE: append materials, never renumber. The
//bake step resolves a painted material id → these coefficients; the runtime just reads.
//
//Pure data + math, no Web Audio.

Echo.core = Echo.core || {};
Echo.core.medium = Echo.core.medium || {};

(function(M){

  //absorption[low, mid, high] in [0,1]. Sources: typical architectural-acoustics
  //coefficients, rounded — good enough for game ambience, refine per project.
  var TABLE = {
    rock:    { low: 0.02, mid: 0.03, high: 0.04 }, //hard, bright, reflective
    stone:   { low: 0.02, mid: 0.03, high: 0.05 },
    sand:    { low: 0.15, mid: 0.40, high: 0.60 },
    soil:    { low: 0.15, mid: 0.45, high: 0.65 },
    grass:   { low: 0.20, mid: 0.55, high: 0.75 },
    moss:    { low: 0.35, mid: 0.70, high: 0.90 }, //soft, dark, dead
    snow:    { low: 0.45, mid: 0.75, high: 0.90 },
    wood:    { low: 0.10, mid: 0.10, high: 0.12 },
    foliage: { low: 0.10, mid: 0.40, high: 0.70 },
    water:   { low: 0.01, mid: 0.02, high: 0.02 }, //very reflective surface
    default: { low: 0.10, mid: 0.20, high: 0.30 }
  };

  M.MATERIALS = TABLE;

  M.absorptionFor = function(material){
    return TABLE[material] || TABLE.default;
  };

  //Register/override a material (e.g. the bake step injecting project-specific surfaces).
  M.registerMaterial = function(name, coeffs){
    TABLE[name] = { low: coeffs.low, mid: coeffs.mid, high: coeffs.high };
    return TABLE[name];
  };

  //Reduce a set of surfaces to one effective coefficient, weighted by coverage (e.g. the
  //splat weights at the listener/source point). weights parallel to materials; normalised.
  M.blend = function(materials, weights){
    var acc = { low: 0, mid: 0, high: 0 }, wsum = 0;
    for(var i = 0; i < materials.length; i++){
      var w = weights ? weights[i] : 1;
      var c = M.absorptionFor(materials[i]);
      acc.low += c.low * w; acc.mid += c.mid * w; acc.high += c.high * w; wsum += w;
    }
    if(wsum > 0){ acc.low /= wsum; acc.mid /= wsum; acc.high /= wsum; }
    return acc;
  };

  //Translate a blended coefficient into the two params the engine actually applies:
  //  reverbScale  – multiplier on the reverb send (more absorption ⇒ less wet)
  //  lpfHint      – an LPF cutoff (Hz) reflecting high-band absorption (more high-band
  //                 absorption ⇒ lower cutoff ⇒ duller). Mapped log-ish across audio band.
  M.toParams = function(coeffs){
    var midAbs = coeffs.mid, hiAbs = coeffs.high;
    var reverbScale = 1 - 0.85 * midAbs;            //fully-absorbent room ⇒ near-dry
    //high=0 → ~20 kHz (open), high=1 → ~1.5 kHz (heavily damped). Exponential map.
    var lpfHint = 1500 + (20000 - 1500) * Math.pow(1 - hiAbs, 2.2);
    return { reverbScale: reverbScale, lpfHint: lpfHint };
  };
})(Echo.core.medium);

if(typeof module !== 'undefined' && module.exports){
  module.exports = Echo.core.medium;
}
