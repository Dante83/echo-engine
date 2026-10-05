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
//v2 (ABRDF-lite) adds two more surface properties per entry:
//  scattering   scalar [0,1] — specular↔diffuse reflection character. 0 = mirror wall
//               (distinct slapback), 1 = fully diffusing (echo smears into reverb tail).
//               One scalar, not per-band: at 3-band coarseness macro-roughness is
//               band-agnostic.
//  transmission {low,mid,high} [0,1] — energy passing THROUGH ~1 m of the material
//               (bake raises to thickness). Acoustic impedance lives HERE, as the
//               transmission estimate — never as a separate authored knob, since
//               absorption already encodes reflectivity.
//
//Pure data + math, no Web Audio.

Echo.core = Echo.core || {};
Echo.core.medium = Echo.core.medium || {};

(function(M){

  //absorption[low, mid, high] in [0,1]. Sources: typical architectural-acoustics
  //coefficients, rounded — good enough for game ambience, refine per project.
  //MIRRORED by a-faraway-land src/js/core/acoustics.js — keep values byte-identical.
  //
  //grass.scattering was 0.50 until 2026-07-31, authored by ear. It does not hold up.
  //Scattering is the fraction of reflected energy leaving the specular direction, and
  //a surface only scatters off relief comparable to the wavelength (Rayleigh: RMS
  //height ≳ λ/8, i.e. 17 cm at 250 Hz, 4 cm at 1 kHz). Turf has millimetres. Driving
  //TextureBuilder's derivation over the real grass packs returns 0.05–0.06 at EVERY
  //displacement scale from 0.05 m to 0.5 m — it is not merely low, it is insensitive
  //to relief, so no plausible authoring makes grass a diffuser. What actually makes a
  //meadow sound like a meadow is ABSORPTION (the low/mid/high above, which the
  //CNOSSOS-derived work supports and would push higher still), not diffusion. 0.08
  //rather than the 0.05 floor because real grassland carries tussocks and hollows the
  //texture does not encode. See GROUND-ABSORPTION-SOURCES.md.
  //── THE WIND BLOCK ──────────────────────────────────────────────────────────────────────
  //What a surface SOUNDS like in wind is a RECIPE now (core/texture/wind-recipes.js, mapped
  //from the surface name by the bundle's `classes`), tuned by ear on the wind-breaker bench.
  //The one wind property left here is physical, and MIRRORED by a-faraway-land acoustics.js:
  //  creak     0..1, how much a trunk of this stick-slips when bent (a-faraway-land's
  //            core/wind-creak). Wood does; a monocot column like a palm does not.
  //
  //'needleleaf' and 'broadleaf' are APPENDED, not replacements: 'foliage' stays, and stays
  //deliberately between them, because every world authored before the split still says it.
  var TABLE = {
    //Bare rock in the open is very nearly silent — what makes rock sing is gaps and cavities,
    //which is geometry neither repo analyses. A whistling gorge is an authored emitter.
    rock:    { low: 0.02, mid: 0.03, high: 0.04, scattering: 0.60, transmission: { low: 0.00, mid: 0.00, high: 0.00 }, //rough outcrop: hard but diffusing
               wind: { creak: 0 } },
    stone:   { low: 0.02, mid: 0.03, high: 0.05, scattering: 0.15, transmission: { low: 0.00, mid: 0.00, high: 0.00 }, //dressed/flat: the slapback surface
               wind: { creak: 0 } },
    sand:    { low: 0.15, mid: 0.40, high: 0.60, scattering: 0.35, transmission: { low: 0.00, mid: 0.00, high: 0.00 }, //saltation is threshold-y; speedExp carries it
               wind: { creak: 0 } },
    soil:    { low: 0.15, mid: 0.45, high: 0.65, scattering: 0.40, transmission: { low: 0.00, mid: 0.00, high: 0.00 },
               wind: { creak: 0 } },
    //GRAVEL, added because greenfield's Path material already declares it and nothing in the
    //table did — so every ground voice over a path was resolving to `default`, which is the
    //one row nobody tuned. Loose mineral chips: between soil and stone on absorption.
    gravel:  { low: 0.10, mid: 0.30, high: 0.50, scattering: 0.55, transmission: { low: 0.00, mid: 0.00, high: 0.00 },
               wind: { creak: 0 } },
    grass:   { low: 0.20, mid: 0.55, high: 0.75, scattering: 0.08, transmission: { low: 0.00, mid: 0.00, high: 0.00 }, //absorbs, does not diffuse — see note
               wind: { creak: 0 } },
    moss:    { low: 0.35, mid: 0.70, high: 0.90, scattering: 0.55, transmission: { low: 0.00, mid: 0.00, high: 0.00 }, //soft, dark, dead
               wind: { creak: 0 } },
    snow:    { low: 0.45, mid: 0.75, high: 0.90, scattering: 0.45, transmission: { low: 0.05, mid: 0.02, high: 0.00 }, //spindrift: quiet, crisp
               wind: { creak: 0 } },
    //A trunk is 60 mm+ and sheds at ~18 Hz — below hearing, so all floor and no tone.
    wood:    { low: 0.10, mid: 0.10, high: 0.12, scattering: 0.25, transmission: { low: 0.30, mid: 0.20, high: 0.10 }, //the thin-wall bass leak
               wind: { creak: 1 } },
    //THE PINE WHISPER: stiff needles shed cleanly and hardly touch — narrow, rising, tonal.
    needleleaf: { low: 0.12, mid: 0.45, high: 0.75, scattering: 0.80, transmission: { low: 0.85, mid: 0.60, high: 0.35 },
               wind: { creak: 0.9 } },
    //THE RUSTLE: flat blades flutter and slap — broad, impulsive, strongly skewed.
    broadleaf: { low: 0.10, mid: 0.40, high: 0.70, scattering: 0.80, transmission: { low: 0.85, mid: 0.60, high: 0.35 },
               wind: { creak: 1 } },
    //THE CLATTER — a genuine THIRD process, not a blend. A frond is PINNATE (a stiff rachis
    //carrying long flat leaflets in a comb), so the shedding element is a ~10 mm leaflet edge.
    //But the spectrum is not where it differs: a palm and an oak descriptor sit 0.20 octaves
    //apart. `contactHz` is — sparse dry knocks at 9 Hz against an oak's dense rush at 25.
    //⚠ And it does not creak: a palm trunk is a fibrous monocot column that bends without the
    //stick-slip release that makes wood complain. Same for bamboo.
    palm:    { low: 0.1, mid: 0.38, high: 0.65, scattering: 0.75, transmission: { low: 0.88, mid: 0.65, high: 0.4 },
               wind: { creak: 0 } },
    foliage: { low: 0.10, mid: 0.40, high: 0.70, scattering: 0.80, transmission: { low: 0.85, mid: 0.60, high: 0.35 }, //hedges barely block, bass least
               wind: { creak: 0.85 } },
    //⚠ a-water owns wind-over-water. This row is only spray at the edge of a puddle.
    water:   { low: 0.01, mid: 0.02, high: 0.02, scattering: 0.10, transmission: { low: 0.02, mid: 0.01, high: 0.01 }, //flat + huge impedance mismatch
               wind: { creak: 0 } },
    default: { low: 0.10, mid: 0.20, high: 0.30, scattering: 0.40, transmission: { low: 0.10, mid: 0.05, high: 0.02 },
               wind: { creak: 0 } }
  };

  M.MATERIALS = TABLE;

  M.absorptionFor = function(material){
    return TABLE[material] || TABLE.default;
  };

  //The emission half: what this surface SOUNDS LIKE in wind. Never null — an unknown surface
  //gets the default row, because a wind voice with no parameters is a crash, not a silence.
  M.windFor = function(material){
    var e = TABLE[material];
    return (e && e.wind) || TABLE.default.wind;
  };

  //Register/override a material (e.g. the bake step injecting project-specific surfaces).
  //scattering/transmission are optional; unset falls back to the default entry's values
  //so pre-v2 callers keep working.
  //
  //Accepts BOTH absorption shapes, because two are already in the wild: this table's own
  //flat {low,mid,high,…} and a-faraway-land's nested {absorption:{low,mid,high}, scattering,
  //transmission} (what it writes as the manifest's materialAcoustics block). Normalising
  //here — at the single ingest point — means no caller has to reshape, and there is one
  //place to look when a third producer appears.
  M.registerMaterial = function(name, coeffs){
    coeffs = coeffs || {};
    var abs = coeffs.absorption || coeffs;
    //⚠ KEEP THE WIND BLOCK. This rebuilds the entry from scratch, so a manifest registering a
    //project material that happens to be named after a surface type ('grass', 'sand') would
    //otherwise strip the emission half off it and silence that surface's wind with nothing
    //logged. Prior entry first, then the type default — never nothing.
    var prev = TABLE[name];
    TABLE[name] = {
      low: abs.low, mid: abs.mid, high: abs.high,
      scattering: coeffs.scattering != null ? coeffs.scattering : TABLE.default.scattering,
      transmission: coeffs.transmission || TABLE.default.transmission,
      wind: coeffs.wind || (prev && prev.wind) || TABLE.default.wind
    };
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
