//spatializer/audio-math — pure DSP/geometry helpers shared by the voice chain, the
//physics worker, and the tests. No Web Audio, no Three.js — just numbers, so it is
//unit-testable under plain `node` and reusable on every thread.

Echo.core = Echo.core || {};
Echo.core.spatializer = Echo.core.spatializer || {};

(function(S){
  var TAU = Math.PI * 2;

  S.dbToLinear = function(db){ return Math.pow(10, db / 20); };
  S.linearToDb = function(lin){ return 20 * Math.log10(Math.max(lin, 1e-9)); };
  S.clamp = function(x, lo, hi){ return x < lo ? lo : (x > hi ? hi : x); };

  //--- distance attenuation models (mirror PannerNode's, so we can pre-compute
  //gains for non-Panner paths and assert them in tests against analytic truth) ---
  //ref = reference distance (full gain), max = clamp distance, rolloff = falloff rate.
  S.distanceGain = function(model, distance, ref, max, rolloff){
    ref = ref || 1; max = max || 10000; rolloff = (rolloff == null) ? 1 : rolloff;
    var d = S.clamp(distance, ref, max);
    switch(model){
      case 'linear':
        return 1 - rolloff * (d - ref) / (max - ref);
      case 'exponential':
        return Math.pow(d / ref, -rolloff);
      case 'inverse':
      default:
        return ref / (ref + rolloff * (d - ref));
    }
  };

  //--- geometry ---------------------------------------------------------------
  //Listener-local azimuth (rad, 0 = front, +right) / elevation (rad) / distance →
  //cartesian in Web Audio's right-handed convention (+x right, +y up, -z forward).
  S.sphericalToCartesian = function(azimuth, elevation, distance, out){
    out = out || {};
    var ce = Math.cos(elevation);
    out.x = distance * ce * Math.sin(azimuth);
    out.y = distance * Math.sin(elevation);
    out.z = -distance * ce * Math.cos(azimuth);
    return out;
  };
  S.cartesianToSpherical = function(x, y, z, out){
    out = out || {};
    var dist = Math.sqrt(x * x + y * y + z * z);
    out.distance = dist;
    out.azimuth = Math.atan2(x, -z);                 //0 = front, +right
    out.elevation = dist > 1e-9 ? Math.asin(S.clamp(y / dist, -1, 1)) : 0;
    return out;
  };

  //--- cone gain (matches PannerNode cone math) -------------------------------
  //axis: unit vector from source toward where it "faces" (listener-local). toListener:
  //unit vector from source to listener. Angles in DEGREES (Web Audio convention).
  S.coneGain = function(axisDotToListener, innerDeg, outerDeg, outerGain){
    if(innerDeg >= 360) return 1; //omni
    var angle = Math.acos(S.clamp(axisDotToListener, -1, 1)) * 180 / Math.PI;
    var inner = innerDeg / 2, outer = outerDeg / 2;
    if(angle <= inner) return 1;
    if(angle >= outer) return outerGain;
    var t = (angle - inner) / (outer - inner);
    return 1 + (outerGain - 1) * t;
  };

  //--- crude binaural cue model (for the non-HRTF fallback + ITD/ILD assertions) ---
  //Equal-power pan gain pair for an azimuth; +az = right. Returns {l, r} in [0,1].
  S.equalPowerPan = function(azimuth){
    //Map azimuth [-pi/2..pi/2] → pan [-1..1] (+right), then equal-power split so
    //l²+r²=1 at every position (no centre dip).
    var pan = S.clamp(Math.sin(azimuth), -1, 1);
    var theta = (pan + 1) * 0.25 * Math.PI; //0..pi/2
    return { l: Math.cos(theta), r: Math.sin(theta) };
  };

  //Interaural time difference (seconds) for a given azimuth — Woodworth spherical-
  //head approximation. Used to assert ITD sign/magnitude in tests (source at right →
  //positive ITD → right ear earlier).
  S.HEAD_RADIUS_M = 0.0875;
  S.SPEED_OF_SOUND = 343;
  S.itdSeconds = function(azimuth){
    var a = S.clamp(azimuth, -Math.PI / 2, Math.PI / 2);
    return (S.HEAD_RADIUS_M / S.SPEED_OF_SOUND) * (a + Math.sin(a));
  };
})(Echo.core.spatializer);

if(typeof module !== 'undefined' && module.exports){
  module.exports = Echo.core.spatializer;
}
