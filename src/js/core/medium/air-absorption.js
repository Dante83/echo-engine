//medium/air-absorption — ISO 9613-1 atmospheric absorption, reduced to a baked
//distance→LPF-cutoff curve.
//
//Why this lives in echo-engine's *core* and not a shader: air absorption is the cheap,
//high-impact "distance sounds duller" cue. The full ISO 9613-1 model gives a frequency-
//dependent absorption coefficient α(f) in dB/m as a function of temperature, humidity and
//pressure. We do NOT run a per-frequency filter bank at runtime — that violates the
//bake-offline thesis. Instead we collapse α(f)·distance into a SINGLE equivalent one-pole
//low-pass cutoff (the frequency at which the air has eaten `thresholdDb` of energy) and
//feed it to the per-source LPF param. One number per source per frame; the perceptual
//result is nearly identical for ambient material.
//
//Pure math — no Web Audio — so it is unit-testable and reusable on the Worker thread.

Echo.core = Echo.core || {};
Echo.core.medium = Echo.core.medium || {};

(function(M){

  //Reference conditions (ISO 9613-1).
  var T0  = 293.15;   //20 °C reference temperature (K)
  var T01 = 273.16;   //triple-point isotherm (K)
  var PR0 = 101.325;  //reference pressure (kPa)

  var DEFAULTS = { tempC: 20, humidity: 50, pressureKpa: 101.325 };

  //Atmospheric absorption coefficient α at frequency `f` (Hz), in dB/m.
  //env: { tempC, humidity (% RH), pressureKpa }.
  M.absorptionCoefficient = function(f, env){
    env = env || DEFAULTS;
    var tempC = env.tempC == null ? 20 : env.tempC;
    var hr    = env.humidity == null ? 50 : env.humidity;
    var pkpa  = env.pressureKpa == null ? PR0 : env.pressureKpa;

    var T  = tempC + 273.15;       //air temperature (K)
    var pr = pkpa / PR0;           //relative pressure
    var Tr = T / T0;               //relative temperature

    //Saturation vapour pressure ratio, then molar concentration of water vapour (%).
    var psatRatio = Math.pow(10, -6.8346 * Math.pow(T01 / T, 1.261) + 4.6151);
    var h = hr * psatRatio / pr;

    //Relaxation frequencies for oxygen and nitrogen.
    var frO = pr * (24 + 4.04e4 * h * (0.02 + h) / (0.391 + h));
    var frN = pr * Math.pow(Tr, -0.5) *
              (9 + 280 * h * Math.exp(-4.17 * (Math.pow(Tr, -1 / 3) - 1)));

    var f2 = f * f;
    var alpha = 8.686 * f2 * (
      1.84e-11 * (1 / pr) * Math.pow(Tr, 0.5) +
      Math.pow(Tr, -2.5) * (
        0.01275 * Math.exp(-2239.1 / T) / (frO + f2 / frO) +
        0.1068  * Math.exp(-3352.0 / T) / (frN + f2 / frN)
      )
    );
    return alpha; //dB/m
  };

  //Total air attenuation (dB) of frequency `f` over `distance` metres.
  M.absorptionDb = function(f, distance, env){
    return M.absorptionCoefficient(f, env) * distance;
  };

  //Collapse the curve to ONE equivalent LPF cutoff: the lowest frequency whose air
  //attenuation over `distance` reaches `thresholdDb` (default 3 dB). Above this the air
  //is "rolling off," so a one-pole LPF there is a faithful proxy. Monotonic in f (α∝f²),
  //so a bounded binary search converges fast. Returns Hz, clamped to [200, 20000].
  M.cutoffForDistance = function(distance, env, thresholdDb){
    var thr = thresholdDb == null ? 3 : thresholdDb;
    if(!(distance > 0)) return 20000;
    //If even 20 kHz hasn't lost `thr` dB, the air is effectively transparent here.
    if(M.absorptionDb(20000, distance, env) < thr) return 20000;
    var lo = 200, hi = 20000;
    for(var i = 0; i < 24; i++){
      var mid = 0.5 * (lo + hi);
      if(M.absorptionDb(mid, distance, env) >= thr) hi = mid; else lo = mid;
    }
    return hi < 200 ? 200 : hi;
  };

  M.DEFAULTS = DEFAULTS;
})(Echo.core.medium);

if(typeof module !== 'undefined' && module.exports){
  module.exports = Echo.core.medium;
}
