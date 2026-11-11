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
  //`length` is used by 'line' only (see lineIntensity).
  //`refLength` (line only, optional): see below.
  S.distanceGain = function(model, distance, ref, max, rolloff, length, refLength){
    ref = ref || 1; max = max || 10000; rolloff = (rolloff == null) ? 1 : rolloff;
    var d = S.clamp(distance, ref, max);
    switch(model){
      case 'linear':
        return 1 - rolloff * (d - ref) / (max - ref);
      case 'exponential':
        return Math.pow(d / ref, -rolloff);
      case 'line':
        //A FINITE LINE SOURCE of `length` metres, heard broadside from its middle: a stretch of
        //beach, a lake bank. No PannerNode equivalent. Within ~length/π of it the level falls
        //3 dB per doubling (cylindrical spreading); well beyond, 6 dB (it has become a point).
        //⚠ The inverse law on a voice that stands for 100 m of breakers put surf 6 dB too quiet
        //at 100 m and ~9 dB at 250 m, which is the whole of "the wind drowns the sea".
        if(!(length > 0) && !(refLength > 0)) return ref / d;
        //POWER-NORMALISED when the caller says what length its level was quoted for. A water
        //recipe already scales its amplitude by √A (total power ∝ metres of beach), so the
        //law must carry only how that power SPREADS: I ∝ (P/L)·∫dx/(d²+x²). Normalising at the
        //reference distance for EVERY length (below) counted the length twice: a 400 m beach
        //was +6 dB over a 100 m one standing 8 m from it (physics: +0.35 dB) and +12 dB far
        //off (physics: +6). Anchored so a `refLength` line at `ref` is still exactly 1.
        if(refLength > 0) return Math.sqrt(linePerMetre(d, length > 0 ? length : 0) / linePerMetre(ref, refLength));
        return Math.sqrt(lineIntensity(d, length) / lineIntensity(ref, length));
      case 'inverse':
      default:
        return ref / (ref + rolloff * (d - ref));
    }
  };

  //Intensity at perpendicular distance d from the midpoint of a uniform line of length L, up to
  //a constant: ∫ dx / (d² + x²) over ±L/2 = (2/d)·atan(L/2d). Tends to L/d² (a point) as L → 0
  //and to π/d (an infinite line) as L → ∞.
  function lineIntensity(d, L){ return Math.atan(L / (2 * d)) / d; }
  //The same per unit length (total power held fixed), → 1/(2d²) as L → 0.
  function linePerMetre(d, L){ return L > 1e-9 ? lineIntensity(d, L) / L : 1 / (2 * d * d); }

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
