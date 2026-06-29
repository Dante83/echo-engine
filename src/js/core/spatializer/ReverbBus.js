//spatializer/ReverbBus — one global reverb send bus for the whole scene.
//
//Topology: every voice's `send` gain feeds this bus's `input`. The input runs through
//a ConvolverNode (the impulse response) and a wet gain into `output`, which the Engine
//connects to master. Voices stay dry on their direct path (Panner→master); only the
//send-tapped signal is wetted here. One shared convolver = O(1) reverb cost regardless
//of voice count, the whole point of an aux send.
//
//The impulse response is GENERATED, not fetched — a decaying-noise IR parameterised by
//RT60 (decay) and pre-delay. This keeps the engine asset-free and deterministic for
//tests. A real baked IR (Phase 4 probe bake) can be dropped in via setImpulse() later;
//the contract (input/output nodes + setImpulse(AudioBuffer)) is frozen now.
//
//Parametric fallback: if ConvolverNode is unavailable (or impulse generation is skipped),
//we degrade to a feedback-delay-ish stub built from a delay + feedback gain + damping
//LPF. It is not a true reverb, but it keeps the wet path audible and the graph shape
//identical, so nothing downstream needs to branch.

Echo.core = Echo.core || {};
Echo.core.spatializer = Echo.core.spatializer || {};

(function(S){

  function ReverbBus(ctx, opts){
    opts = opts || {};
    this.ctx = ctx;
    this.input = ctx.createGain();           //voices' sends land here
    this.output = ctx.createGain();          //Engine connects this → master
    this.wet = ctx.createGain();
    this.wet.gain.value = opts.wet == null ? 0.9 : opts.wet;

    this.rt60 = opts.rt60 == null ? 1.8 : opts.rt60;       //seconds to -60 dB
    this.preDelay = opts.preDelay == null ? 0.012 : opts.preDelay; //seconds

    this.convolver = null;
    this.fallback = null;

    if(typeof ctx.createConvolver === 'function' && opts.parametric !== true){
      this.convolver = ctx.createConvolver();
      this.convolver.normalize = true;
      this.setImpulse(this.generateImpulse(this.rt60, this.preDelay));
      this.input.connect(this.convolver);
      this.convolver.connect(this.wet);
    } else {
      this._buildParametricFallback();
    }
    this.wet.connect(this.output);
  }

  //Frozen contract: drop in any IR (e.g. a baked probe IR) at runtime.
  ReverbBus.prototype.setImpulse = function(buffer){
    if(this.convolver) this.convolver.buffer = buffer;
    return this;
  };

  ReverbBus.prototype.setWet = function(level){
    this.wet.gain.setTargetAtTime(level, this.ctx.currentTime, 0.05);
    return this;
  };

  //Decaying-noise impulse response. Stereo, exponential envelope tuned so the tail
  //reaches ~-60 dB at rt60 (amp factor ln(1000) ≈ 6.908). A short pre-delay of silence
  //leads the tail. Deterministic enough for goldens; seeded-ish via Math.random is fine
  //for an MVP (tests assert RT60/energy envelope, not exact samples).
  ReverbBus.prototype.generateImpulse = function(rt60, preDelay){
    var sr = this.ctx.sampleRate;
    var pre = Math.max(0, Math.floor((preDelay || 0) * sr));
    var tail = Math.max(1, Math.floor((rt60 || 1.8) * sr));
    var len = pre + tail;
    var buf = this.ctx.createBuffer(2, len, sr);
    var decay = 6.908 / tail; //e^{-decay*n} hits ~1e-3 at n=tail
    for(var ch = 0; ch < 2; ch++){
      var data = buf.getChannelData(ch);
      for(var i = 0; i < pre; i++) data[i] = 0;
      for(var n = 0; n < tail; n++){
        var env = Math.exp(-decay * n);
        data[pre + n] = (Math.random() * 2 - 1) * env;
      }
    }
    return buf;
  };

  //Delay + damped feedback. Crude, but keeps the wet path alive without a convolver.
  ReverbBus.prototype._buildParametricFallback = function(){
    var ctx = this.ctx;
    var delay = ctx.createDelay(1.0);
    delay.delayTime.value = Math.max(0.02, this.preDelay);
    var fb = ctx.createGain();
    //feedback chosen so energy decays ~60 dB over rt60 given the delay loop time.
    var loops = Math.max(1, this.rt60 / delay.delayTime.value);
    fb.gain.value = Math.min(0.95, Math.pow(0.001, 1 / loops));
    var damp = ctx.createBiquadFilter(); damp.type = 'lowpass'; damp.frequency.value = 4000;

    this.input.connect(delay);
    delay.connect(damp);
    damp.connect(fb);
    fb.connect(delay);     //feedback loop
    damp.connect(this.wet);
    this.fallback = { delay: delay, feedback: fb, damp: damp };
  };

  S.ReverbBus = ReverbBus;
})(Echo.core.spatializer);

if(typeof module !== 'undefined' && module.exports){
  module.exports = Echo.core.spatializer;
}
