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

    //Per-band decay (v2 probe contract). A scalar opts.rt60 seeds all three; this.rt60
    //stays the MID band for anything old still reading it.
    var seed = opts.rt60 == null ? 1.8 : opts.rt60;
    this.rt60Low = opts.rt60Low == null ? seed : opts.rt60Low;
    this.rt60Mid = opts.rt60Mid == null ? seed : opts.rt60Mid;
    this.rt60High = opts.rt60High == null ? seed : opts.rt60High;
    this.rt60 = this.rt60Mid;
    this.preDelay = opts.preDelay == null ? 0.012 : opts.preDelay; //seconds
    this.echoDensity = opts.echoDensity == null ? 1 : opts.echoDensity; //1 = dense wash

    this.convolver = null;                   //the current one (see setImpulse)
    this.fallback = null;
    this._out = null;                        //the current convolver's fade gain
    this._fadeUntil = 0;                     //ctx time the running crossfade ends
    this._old = null;                        //what it is fading out
    this._later = null;                      //a change asked for while it runs

    if(typeof ctx.createConvolver === 'function' && opts.parametric !== true){
      this.setImpulse(this.generateImpulse(
        { low: this.rt60Low, mid: this.rt60Mid, high: this.rt60High }, this.preDelay, this.echoDensity));
    } else {
      this._buildParametricFallback();
    }
    this.wet.connect(this.output);
  }

  //Changing rooms: how long the old room's reverb takes to hand over to the new one's.
  var XFADE_SEC = 0.5;
  var _curves = null;
  function curves(){
    if(_curves) return _curves;
    var n = 65, up = new Float32Array(n), down = new Float32Array(n);
    for(var i = 0; i < n; i++){ up[i] = Math.sin(i / (n - 1) * Math.PI / 2); down[i] = Math.cos(i / (n - 1) * Math.PI / 2); }
    return (_curves = { up: up, down: down });
  }

  //Frozen contract: drop in any IR (e.g. a baked probe IR) at runtime.
  //
  //A NEW convolver each time, crossfaded with the old (equal power: two noise IRs are
  //uncorrelated). Swapping the buffer of a sounding convolver cuts its tail dead. One fade at a
  //time; a change asked for meanwhile waits for it, and only the latest is kept.
  ReverbBus.prototype.setImpulse = function(buffer){
    if(this.fallback) return this;
    var self = this, ctx = this.ctx, t = ctx.currentTime;
    if(this._fading()){ this._later = function(){ self.setImpulse(buffer); }; return this; }
    this._dropOld();
    var conv = ctx.createConvolver(), out = ctx.createGain();
    conv.normalize = true;
    conv.buffer = buffer;
    this.input.connect(conv); conv.connect(out); out.connect(this.wet);
    if(this.convolver){
      this._old = { conv: this.convolver, out: this._out };
      if(t > 0){                                 //at time 0 nothing has sounded: just switch
        out.gain.setValueCurveAtTime(curves().up, t, XFADE_SEC);
        this._out.gain.setValueCurveAtTime(curves().down, t, XFADE_SEC);
        this._fadeUntil = t + XFADE_SEC;
        this._watch();
      } else this._dropOld();
    }
    this.convolver = conv; this._out = out;
    return this;
  };
  ReverbBus.prototype._fading = function(){ return this.ctx.currentTime < this._fadeUntil; };
  ReverbBus.prototype._dropOld = function(){
    var o = this._old;
    if(!o) return;
    this._old = null;
    try { this.input.disconnect(o.conv); } catch(e){}
    try { o.conv.disconnect(); o.out.disconnect(); } catch(e){}
  };
  //Fade over (by the AUDIO clock, which a suspended context stops): unhook the old convolver, which
  //otherwise keeps costing CPU, and make the change that was waiting.
  ReverbBus.prototype._watch = function(){
    var self = this;
    setTimeout(function(){
      if(self.ctx.state === 'closed') return;
      if(self._fading()){ self._watch(); return; }
      self._dropOld();
      var f = self._later; self._later = null;
      if(f) f();
    }, Math.max(20, (this._fadeUntil - this.ctx.currentTime) * 1000 + 20));
  };

  //Retune the room from baked probe params at the listener (see bake/probe-field).
  //rt60 = {low,mid,high} (v2) or a scalar (legacy — seeds all bands). echoDensity 0..1
  //shapes the IR's early section (0 = sparse specular slapback taps, 1 = dense wash).
  //Regenerating a convolver IR is not free, so small drifts are ignored: only a >8%
  //move in any band, a >5 ms pre-delay move, or a >0.1 echoDensity move rebuilds
  //(trilerped probe fields change smoothly as you walk, so this fires on room CHANGES,
  //not every frame). The parametric fallback retunes its delay/feedback — cheap, no
  //guard needed; it decays at the MID band and damps harder as rt60High falls off.
  ReverbBus.prototype.setRoom = function(rt60, preDelay, echoDensity){
    var bands = (rt60 != null && typeof rt60 === 'object') ? rt60 : { low: rt60, mid: rt60, high: rt60 };
    var L = Math.max(0.05, bands.low || 0.05);
    var M = Math.max(0.05, bands.mid || 0.05);
    var H = Math.max(0.05, bands.high || 0.05);
    preDelay = Math.max(0, preDelay || 0);
    var d = (echoDensity == null) ? this.echoDensity : Math.max(0, Math.min(1, echoDensity));
    if(this.convolver){
      var rel = Math.max(Math.abs(L - this.rt60Low) / this.rt60Low,
                         Math.abs(M - this.rt60Mid) / this.rt60Mid,
                         Math.abs(H - this.rt60High) / this.rt60High);
      var dPre = Math.abs(preDelay - this.preDelay), dDen = Math.abs(d - this.echoDensity);
      if(rel < 0.08 && dPre < 0.005 && dDen < 0.1){ this._later = null; return this; }
      //Mid-crossfade: hold the request, not a generated IR (a walk asks four times a second).
      if(this._fading()){
        var self = this, want = { low: L, mid: M, high: H };
        this._later = function(){ self.setRoom(want, preDelay, d); };
        return this;
      }
      this.rt60Low = L; this.rt60Mid = M; this.rt60High = H; this.rt60 = M;
      this.preDelay = preDelay; this.echoDensity = d;
      this.setImpulse(this.generateImpulse({ low: L, mid: M, high: H }, preDelay, d));
    } else if(this.fallback){
      this.rt60Low = L; this.rt60Mid = M; this.rt60High = H; this.rt60 = M;
      this.preDelay = preDelay; this.echoDensity = d;
      var delay = this.fallback.delay, fb = this.fallback.feedback;
      delay.delayTime.value = Math.max(0.02, preDelay);
      var loops = Math.max(1, M / delay.delayTime.value);
      fb.gain.value = Math.min(0.95, Math.pow(0.001, 1 / loops));
      //Darker rooms (rt60High ≪ rt60Mid) damp the loop harder.
      this.fallback.damp.frequency.value = 1000 + 5000 * Math.max(0.1, Math.min(1, H / M));
    }
    return this;
  };

  ReverbBus.prototype.setWet = function(level){
    this.wet.gain.setTargetAtTime(level, this.ctx.currentTime, 0.05);
    return this;
  };

  //Decaying-noise impulse response, per-band (v2). Stereo. The noise is split into three
  //bands with one-pole filters (low < ~250 Hz < mid < ~2.5 kHz < high) and each band gets
  //its OWN exponential envelope tuned to reach ~-60 dB at its rt60 (amp factor ln(1000)
  //≈ 6.908) — a mossy hollow's tail goes dark as it dies (rt60High ≪ rt60Low), a stone
  //room stays bright to the end. echoDensity shapes the EARLY section (~first 120 ms):
  //at 1 the wash starts dense (diffusing surfaces); toward 0 the early wash thins out
  //and discrete slapback TAPS appear instead — the flat-cliff-wall echo. A short
  //pre-delay of silence leads the tail. rt60 accepts {low,mid,high} or a scalar
  //(legacy — all bands). Deterministic enough for goldens; tests assert per-band decay
  //envelopes, not exact samples.
  ReverbBus.prototype.generateImpulse = function(rt60, preDelay, echoDensity){
    var bands = (rt60 != null && typeof rt60 === 'object') ? rt60 : { low: rt60, mid: rt60, high: rt60 };
    var rtL = Math.max(0.05, bands.low || 1.8);
    var rtM = Math.max(0.05, bands.mid || 1.8);
    var rtH = Math.max(0.05, bands.high || 1.8);
    var density = (echoDensity == null) ? 1 : Math.max(0, Math.min(1, echoDensity));
    var sr = this.ctx.sampleRate;
    var pre = Math.max(0, Math.floor((preDelay || 0) * sr));
    var tail = Math.max(1, Math.floor(Math.max(rtL, rtM, rtH) * sr));
    var len = pre + tail;
    var buf = this.ctx.createBuffer(2, len, sr);
    var dL = 6.908 / (rtL * sr), dM = 6.908 / (rtM * sr), dH = 6.908 / (rtH * sr);
    //One-pole smoothing coefficients for the band split (low | mid | high shelves).
    var kLow = 1 - Math.exp(-2 * Math.PI * 250 / sr);
    var kMid = 1 - Math.exp(-2 * Math.PI * 2500 / sr);
    var earlyN = Math.min(tail, Math.floor(0.12 * sr));   //the "echo character" window
    for(var ch = 0; ch < 2; ch++){
      var data = buf.getChannelData(ch);
      for(var i = 0; i < pre; i++) data[i] = 0;
      var lp1 = 0, lp2 = 0;
      for(var n = 0; n < tail; n++){
        var wht = Math.random() * 2 - 1;
        lp1 += kLow * (wht - lp1);          //≤250 Hz
        lp2 += kMid * (wht - lp2);          //≤2.5 kHz
        var s = lp1 * Math.exp(-dL * n) + (lp2 - lp1) * Math.exp(-dM * n) + (wht - lp2) * Math.exp(-dH * n);
        //Sparse rooms thin the early wash — the taps below carry the echo instead.
        if(n < earlyN) s *= density + (1 - density) * 0.15;
        data[pre + n] = s;
      }
      //Discrete specular taps for low-density rooms: up to 8 slapbacks spread over the
      //early window, decaying with the mid band, alternating sign across channels for a
      //little width. density 1 → none (pure wash).
      var taps = Math.round((1 - density) * 8);
      for(var k2 = 1; k2 <= taps; k2++){
        var at = Math.floor(earlyN * k2 / (taps + 1));
        data[pre + at] += Math.exp(-dM * at) * 0.8 * ((k2 + ch) & 1 ? -1 : 1);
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
