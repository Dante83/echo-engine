//core/texture/WindCreak — a tree trunk's stick-slip groan, baked into a one-shot buffer.
//
//Moved here out of the retired WindVoice (the statistical wind model) unchanged: the creak was
//never part of that model's problem, and WindLayer still plays it.

Echo.core = Echo.core || {};
Echo.core.texture = Echo.core.texture || {};

(function(W){

  //--- the creak -------------------------------------------------------------------------
  //
  //A tree groaning is not a wind sound and does not belong in the texture model: it is a
  //STICK-SLIP event in the trunk, fired at the extremes of the sway, and it is a transient
  //where everything above is stationary. a-faraway-land decides WHEN (core/wind-creak, off the
  //analytic oscillator, because a stateless bend has no phase); this decides what it sounds
  //like.
  //
  //Synthesised into an AudioBuffer ONCE and then played as an ordinary one-shot, which is why
  //this needs no new DSP anywhere: a creak is a couple of high-Q modes rung by a noise burst
  //and decaying, and the existing spawn path plays buffers already. Several variants are baked
  //so a wood does not sound like one tree with a hiccup.
  //
  //THE MODES are low and closely spaced — a trunk is a big, heavy, lossy resonator — and they
  //are DETUNED against each other so the result beats and wanders rather than ringing like a
  //bell. `heightM` sets the pitch: a bigger tree groans lower, on the same reasoning (and
  //roughly the same power law) as its sway frequency.
  W.CREAK_MODES = [1.0, 1.51, 2.34, 3.77];

  //`ctx` is any AudioContext (or OfflineAudioContext) — used only to allocate the buffer.
  W.creakBuffer = function(ctx, opts){
    opts = opts || {};
    var h = opts.heightM > 0 ? opts.heightM : 12;
    var rnd = opts.rng || Math.random;
    var sr = ctx.sampleRate;
    //Fundamental: ~150 Hz for a 12 m tree, falling with size. The exponent is the same shape
    //as the sway law for the same reason — a longer, thicker beam is a lower resonator — but
    //this one is chosen by ear against recordings, not fitted, and is not claimed otherwise.
    var f0 = 150 * Math.pow(12 / h, 0.45) * (0.85 + 0.3 * rnd());
    var dur = 0.45 + 0.5 * rnd();
    var n = Math.max(16, Math.floor(sr * dur));
    var buf = ctx.createBuffer(1, n, sr);
    var d = buf.getChannelData(0);

    //Two-pole resonators, one per mode, rung by a short noise burst. Written out rather than
    //built as a filter graph because it has to run identically in a node test with no audio
    //thread at all.
    var m, i, nm = W.CREAK_MODES.length;
    var y1 = new Float64Array(nm), y2 = new Float64Array(nm);
    var a1 = new Float64Array(nm), a2 = new Float64Array(nm), gn = new Float64Array(nm);
    for(m = 0; m < nm; m++){
      var f = f0 * W.CREAK_MODES[m] * (0.97 + 0.06 * rnd());
      //Higher modes die faster, which is what makes the tail darken as it decays — the single
      //cue that separates something big and wooden from a click.
      var t60 = dur * (0.9 / (1 + m * 0.55));
      var r = Math.exp(-6.9078 / (t60 * sr));           //ln(1000)/…, i.e. −60 dB over t60
      var w = 2 * Math.PI * f / sr;
      a1[m] = 2 * r * Math.cos(w); a2[m] = -r * r;
      gn[m] = (1 - r) / (1 + m * 0.8);
    }
    //The excitation: a fast burst, then a long ragged tail of much weaker grit. The tail is
    //what makes it a CREAK rather than a knock — the fibres keep slipping in small increments
    //after the first release.
    var burst = Math.max(4, Math.floor(sr * 0.012));
    for(i = 0; i < n; i++){
      var t = i / n;
      var exc;
      if(i < burst) exc = (rnd() * 2 - 1) * (1 - i / burst);
      else exc = (rnd() * 2 - 1) * 0.06 * Math.pow(1 - t, 2.5) * (rnd() < 0.12 ? 3.5 : 0.35);
      var acc = 0;
      for(m = 0; m < nm; m++){
        var y = gn[m] * exc + a1[m] * y1[m] + a2[m] * y2[m];
        y2[m] = y1[m]; y1[m] = y;
        acc += y;
      }
      //A gentle overall envelope on top, so nothing clicks at either end.
      d[i] = acc * Math.min(1, i / (sr * 0.004)) * Math.pow(1 - t, 0.6);
    }
    //Normalise: the resonator gains are not a level, and an un-normalised creak is either
    //inaudible or the loudest thing in the world depending on which modes happened to line up.
    var pk = 0;
    for(i = 0; i < n; i++) if(Math.abs(d[i]) > pk) pk = Math.abs(d[i]);
    if(pk > 0) for(i = 0; i < n; i++) d[i] = d[i] / pk * 0.9;
    return buf;
  };

})(Echo.core.texture);

if(typeof module !== 'undefined' && module.exports){ module.exports = Echo.core.texture; }
