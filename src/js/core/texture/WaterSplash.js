//core/texture/WaterSplash — splashes, wading and the waterline, baked into one-shot buffers.
//
//WHY BUFFERS. Like WindCreak: a splash is a transient, synthesised ONCE per size class into an
//AudioBuffer and then played as an ordinary one-shot, so it needs no new DSP anywhere and runs
//identically in a node test. WaterLayer keeps a few variants per class so a run of footsteps
//does not repeat.
//
//THE PHYSICS. Almost everything a splash sounds like is BUBBLES, each one a damped, slightly
//rising sinusoid (van den Doel, "Physically based models for liquid sounds", 2005):
//
//    f0 = 3 / r  Hz (r in metres; Minnaert's 3.26, rounded)    a 3 mm bubble ≈ 1 kHz
//    d  = 0.13·f0 + 0.0072·f0^1.5   /s                         small bubbles die fast
//    f(t) = f0 · (1 + ξ·d·t)                                   the pitch rises as it rises
//
//A splash is an IMPACT (a short burst of noise: the slap itself, brighter the faster it hits)
//followed by a POPULATION of bubbles (many small, few large, p(r) ∝ r^-1.8), and for anything
//that goes in fast enough to open a cavity, ONE big late bubble when the cavity pinches off: the
//"plop". Bigger bodies entrain bigger bubbles (lower) and more of them; faster ones more.
//
//KINDS (the `kind` of a-water's WaterInteraction impact, plus the camera's waterline):
//  entry    a hand slap, a jump, a dropped rock: impact + bubbles + plop
//  float    a floating thing slapping or being slapped: as entry, softer impact
//  wade     moving sideways through the waterline: a swish of displaced water, few bubbles
//  plunge   the CAMERA going under: a low whoomp and a dense bubble cloud
//  surface  the camera coming up: water draining off, a few drips
//
//Pure: render() needs no Web Audio. splashBuffer() wraps it in an AudioBuffer.

Echo.core = Echo.core || {};
Echo.core.texture = Echo.core.texture || {};

(function(W){

  var S = {};
  S.KINDS = ['entry', 'float', 'wade', 'plunge', 'surface'];

  function num(v, d){ v = +v; return (v === v && v !== Infinity && v !== -Infinity) ? v : d; }
  function clamp(v, a, b){ return v < a ? a : (v > b ? b : v); }

  //Minnaert frequency and van den Doel's damping, for one bubble of radius r (m).
  S.bubbleHz = function(r){ return 3 / r; };
  S.bubbleDamping = function(f0){ return 0.13 * f0 + 0.0072 * Math.pow(f0, 1.5); };

  //Add one bubble into d[] starting at sample i0.
  function addBubble(d, sr, i0, r, amp, xi){
    var f0 = S.bubbleHz(r);
    if(f0 > sr * 0.45) return;
    var damp = S.bubbleDamping(f0);
    var n = Math.min(d.length - i0, Math.ceil(sr * 6.9 / damp));    //to −60 dB
    var ph = 0, rise = xi * damp;
    for(var i = 0; i < n; i++){
      var t = i / sr;
      ph += 2 * Math.PI * f0 * (1 + rise * t) / sr;
      d[i0 + i] += amp * Math.sin(ph) * Math.exp(-damp * t);
    }
  }

  //RBJ biquad, applied in place.
  function biquad(d, sr, type, fc, q){
    var w = 2 * Math.PI * clamp(fc, 20, sr * 0.45) / sr, cw = Math.cos(w), sw = Math.sin(w);
    var al = sw / (2 * q), b0, b1, b2, a0, a1, a2;
    if(type === 'lowpass'){ b0 = (1 - cw) / 2; b1 = 1 - cw; b2 = b0; }
    else if(type === 'highpass'){ b0 = (1 + cw) / 2; b1 = -(1 + cw); b2 = b0; }
    else { b0 = al; b1 = 0; b2 = -al; }                               //bandpass, 0 dB peak
    a0 = 1 + al; a1 = -2 * cw; a2 = 1 - al;
    b0 /= a0; b1 /= a0; b2 /= a0; a1 /= a0; a2 /= a0;
    var x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    for(var i = 0; i < d.length; i++){
      var x = d[i], y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
      x2 = x1; x1 = x; y2 = y1; y1 = y; d[i] = y;
    }
  }

  //A burst of filtered noise added into d[] at i0: `len` seconds, attack `att`, exponential
  //decay over the rest.
  function addBurst(d, sr, i0, len, att, amp, type, fc, q, rnd){
    var n = Math.min(d.length - i0, Math.max(8, Math.floor(sr * len)));
    var b = new Float32Array(n), na = Math.max(1, Math.floor(sr * att));
    for(var i = 0; i < n; i++) b[i] = rnd() * 2 - 1;
    biquad(b, sr, type, fc, q);
    for(i = 0; i < n; i++){
      var env = i < na ? i / na : Math.exp(-5 * (i - na) / Math.max(1, n - na));
      d[i0 + i] += amp * b[i] * env;
    }
  }

  //Radii from p(r) ∝ r^-β on [r0, r1] (inverse CDF).
  function radius(r0, r1, beta, u){
    var k = 1 - beta;
    return Math.pow(Math.pow(r0, k) + u * (Math.pow(r1, k) - Math.pow(r0, k)), 1 / k);
  }

  //A population of `n` bubbles starting at t0, onsets spread exponentially (mean `spread` s).
  function addBubbles(d, sr, t0, n, r0, r1, spread, gain, rnd){
    for(var j = 0; j < n; j++){
      var r = radius(r0, r1, 1.8, rnd());
      var t = t0 - Math.log(1 - rnd() * 0.98) * spread;
      var i0 = Math.floor(t * sr);
      if(i0 >= d.length - 16) continue;
      //Bigger bubbles are louder (∝ r^0.8, a first guess at van den Doel's r^α).
      var a = gain * Math.pow(r / 0.003, 0.8) * (0.5 + 0.5 * rnd());
      addBubble(d, sr, i0, r, a, 0.1);
    }
  }

  //spec: { kind, radius (m, the body at the contact), speed (m/s) }. Returns a Float32Array
  //normalised to a 0.9 peak: LEVEL is the caller's (WaterLayer scales by speed and size).
  S.render = function(sr, spec, rng){
    spec = spec || {};
    var rnd = rng || Math.random;
    var kind = S.KINDS.indexOf(spec.kind) >= 0 ? spec.kind : 'entry';
    var R = clamp(num(spec.radius, 0.08), 0.01, 1.5);
    var v = clamp(num(spec.speed, 2), 0.1, 20);
    var dur, d, n;

    if(kind === 'entry' || kind === 'float'){
      dur = clamp(0.35 + 0.6 * R + 0.04 * v, 0.3, 1.4);
      n = Math.floor(sr * dur); d = new Float32Array(n);
      //The slap: brighter and shorter the faster it hits. A float's is a duller wave-thump.
      var fc = kind === 'float' ? 250 + 120 * v : 500 + 450 * v;
      addBurst(d, sr, 0, 0.02 + 0.05 * R, 0.002, 1.0, 'lowpass', fc, 0.7, rnd);
      var nb = Math.round(clamp(4 + 10 * (v / 3) * Math.pow(R / 0.1, 0.7), 3, 48));
      var rMax = clamp(0.18 * R, 0.002, 0.035);
      addBubbles(d, sr, 0.006, nb, 0.0008, rMax, 0.05 + 0.25 * R, 0.25, rnd);
      //The plop: a cavity opened by a fast entry pinches off into one big bubble.
      if(kind === 'entry' && v > 1.2){
        var rc = clamp(0.3 * R * (0.8 + 0.4 * rnd()), 0.004, 0.06);
        addBubble(d, sr, Math.floor(sr * (0.04 + 0.25 * R + 0.02 * rnd())), rc, 0.45, 0.15);
      }
    } else if(kind === 'wade'){
      dur = clamp(0.3 + 0.3 * R, 0.25, 0.7);
      n = Math.floor(sr * dur); d = new Float32Array(n);
      addBurst(d, sr, 0, dur * 0.8, 0.03, 0.8, 'bandpass', 700 + 120 * v, 0.8, rnd);
      addBurst(d, sr, 0, dur * 0.5, 0.01, 0.25, 'highpass', 3000, 0.7, rnd);
      addBubbles(d, sr, 0.02, Math.round(2 + 3 * rnd()), 0.0008, 0.004, 0.08, 0.2, rnd);
    } else if(kind === 'plunge'){
      dur = 1.4;
      n = Math.floor(sr * dur); d = new Float32Array(n);
      //The whoomp: the head displacing a lot of water, a falling low sweep.
      var ph = 0;
      for(var i = 0; i < Math.floor(sr * 0.45); i++){
        var t = i / sr, f = 140 - 90 * Math.min(1, t / 0.3);
        ph += 2 * Math.PI * f / sr;
        d[i] += 0.8 * Math.sin(ph) * Math.min(1, t / 0.01) * Math.exp(-t * 7);
      }
      addBurst(d, sr, 0, 0.3, 0.01, 0.5, 'lowpass', 700, 0.7, rnd);
      addBubbles(d, sr, 0.01, 60, 0.0015, 0.02, 0.25, 0.18, rnd);
    } else {
      //surface: water sheeting off the head, then drips.
      dur = 1.2;
      n = Math.floor(sr * dur); d = new Float32Array(n);
      addBurst(d, sr, 0, 0.55, 0.12, 0.7, 'lowpass', 1600, 0.7, rnd);
      addBurst(d, sr, 0, 0.35, 0.05, 0.2, 'highpass', 3500, 0.7, rnd);
      for(var k = 0; k < 7; k++){
        var td = 0.2 + rnd() * 0.9;
        addBubble(d, sr, Math.floor(sr * td), 0.0015 + 0.003 * rnd(), 0.25 + 0.2 * rnd(), 0.12);
      }
    }

    //Fades at both ends so nothing clicks, then normalise.
    var fi = Math.floor(sr * 0.002), fo = Math.floor(sr * 0.05), pk = 0, m;
    for(m = 0; m < n; m++){
      if(m < fi) d[m] *= m / fi;
      if(m > n - fo) d[m] *= (n - m) / fo;
      var a = Math.abs(d[m]); if(a > pk) pk = a;
    }
    if(pk > 0 && pk === pk) for(m = 0; m < n; m++) d[m] = d[m] / pk * 0.9;
    return d;
  };

  //`ctx` is any AudioContext (or OfflineAudioContext), used only to allocate the buffer.
  S.splashBuffer = function(ctx, spec){
    var d = S.render(ctx.sampleRate, spec, spec && spec.rng);
    var buf = ctx.createBuffer(1, d.length, ctx.sampleRate);
    buf.getChannelData(0).set(d);
    return buf;
  };

  W.WaterSplash = S;

})(Echo.core.texture);

if(typeof module !== 'undefined' && module.exports){ module.exports = Echo.core.texture.WaterSplash; }
