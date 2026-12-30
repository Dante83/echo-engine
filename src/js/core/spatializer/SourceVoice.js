//spatializer/SourceVoice — one reusable per-source signal chain.
//
//Chain (the research doc's MVP topology):
//  BufferSource → LPF(biquad) → HPF(biquad) → Gain → Panner(HRTF) → master
//                                              └─→ reverbSend(gain) → reverb bus
//
//The persistent nodes (filters/gain/panner/send) are built ONCE and reused — only
//the AudioBufferSourceNode is recreated per play(), because buffer sources are
//single-use. That is what makes a voice poolable: stealing a voice just re-points
//its source, it doesn't rebuild the graph.
//
//Distance attenuation is owned by our Gain node (panner.rolloffFactor = 0), so it is
//deterministic and analytically testable — the Panner only does HRTF panning, never
//a second, hidden distance roll-off. Positions are LISTENER-LOCAL (listener sits at
//the origin facing -z), matching the param snapshot the Worker writes.

Echo.core = Echo.core || {};
Echo.core.spatializer = Echo.core.spatializer || {};

(function(S){
  var F; //thread schema field map, resolved lazily (load order independent)
  function fields(){ return F || (F = Echo.core.thread.FIELD); }

  function SourceVoice(ctx, buses, opts){
    opts = opts || {};
    this.ctx = ctx;
    this.smoothing = opts.smoothing == null ? 0.01 : opts.smoothing; //setTargetAtTime tau (s)

    this.lpf = ctx.createBiquadFilter(); this.lpf.type = 'lowpass';  this.lpf.frequency.value = 22050;
    this.hpf = ctx.createBiquadFilter(); this.hpf.type = 'highpass'; this.hpf.frequency.value = 20;
    this.gain = ctx.createGain();        this.gain.gain.value = 0;
    this.panner = ctx.createPanner();
    this.panner.panningModel = 'HRTF';
    this.panner.distanceModel = 'inverse';
    this.panner.rolloffFactor = 0;       //we own distance gain (see header)
    this.send = ctx.createGain();        this.send.gain.value = 0;

    this.lpf.connect(this.hpf);
    this.hpf.connect(this.gain);
    //Two routes to master: through the HRTF panner (placed sources) or straight (FLAG_NONSPATIAL).
    //Both stay connected; applySlot crossfades them so a recycled voice can switch cleanly.
    this.spatialOut = ctx.createGain();  this.spatialOut.gain.value = 1;
    this.directOut = ctx.createGain();   this.directOut.gain.value = 0;
    this.gain.connect(this.panner);
    this.panner.connect(this.spatialOut);
    this.spatialOut.connect(buses.master);
    this.gain.connect(this.directOut);
    this.directOut.connect(buses.master);
    this.gain.connect(this.send);
    this.send.connect(buses.reverb);

    this.source = null;
    this.stream = null;         //live MediaElement, when this voice is playing a stream
    this.active = false;
    this.sourceId = -1;
    this._lastGain = 0;                   //for voice-stealing "steal the quietest"
    this._spawnedAt = -Infinity;          //play() timestamp (spawn-grace, see Engine.update)
    this._confirmed = false;              //slot has been seen ACTIVE at least once
    this._releaseUntil = 0;               //ctx time this voice finishes fading out (see release)
    this._fadeInUntil = 0;                //ctx time this voice finishes fading IN (see play)
    this._dry = false;                    //last seen FLAG_DRY — voice-stealing protects beds/music
  }

  //Start playback of `buffer`. Re-creates the one-shot BufferSource.
  //
  //`playOpts.fadeInSec` is the OTHER half of a crossfade. Gain is always pinned to 0 here and
  //raised by the next applySlot, which normally smooths over `this.smoothing` (~10 ms) — right
  //for a bird coming into range, badly wrong for a 5 s music crossfade, where the outgoing
  //track spends five seconds fading against an incoming one that arrived instantly. Recording
  //the deadline lets applySlot stretch its ramp to match. The scheduler has always emitted
  //this field; nothing read it.
  SourceVoice.prototype.play = function(buffer, playOpts){
    playOpts = playOpts || {};
    if(this.source){ try { this.source.stop(); } catch(e){} this.source.disconnect(); }
    //CRITICAL, and the trap release()'s fade introduces: a recycled voice may still be
    //running the ramp-to-zero scheduled by its previous release. Left in place that ramp
    //keeps dragging the NEW source toward silence. Cancel it and pin the gain at 0 — the
    //next applySlot ramps up from there, which also removes the click on spawn.
    var t0 = this.ctx.currentTime, g0 = this.gain.gain;
    try { g0.cancelScheduledValues(t0); g0.setValueAtTime(0, t0); } catch(e){ g0.value = 0; }
    this._releaseUntil = 0;
    this._fadeInUntil = playOpts.fadeInSec > 0 ? (t0 + playOpts.fadeInSec) : 0;
    var src = this.ctx.createBufferSource();
    src.buffer = buffer;
    src.loop = !!playOpts.loop;
    if(playOpts.playbackRate) src.playbackRate.value = playOpts.playbackRate;
    src.connect(this.lpf);
    src.start(playOpts.when || 0, playOpts.offset || 0);
    var self = this;
    src.onended = function(){ if(self.source === src){ self.active = false; } };
    this.source = src;
    this.active = true;
    this._spawnedAt = this.ctx.currentTime;
    this._confirmed = false;
    return this;
  };

  //Start playback of a LIVE STREAM (an <audio>/<video> element) instead of a decoded buffer.
  //
  //Everything downstream is untouched — the MediaElementSource lands on the same lpf → hpf →
  //gain → panner chain — so a radio inherits distance attenuation, occlusion, line of sight,
  //baked room acoustics, release fades and FLAG_DRY for free. That is the whole reason this
  //is a second SOURCE rather than a second pipeline.
  //
  //THREE TRAPS, all of them things that fail at runtime rather than at review:
  //  1. createMediaElementSource may be called ONCE per element, ever — a second call throws.
  //     The node is cached on the element itself, so re-spawning the same station reuses it.
  //  2. A cross-origin stream WITHOUT CORS headers is "tainted": it plays through the element
  //     but renders SILENCE through Web Audio. crossOrigin is set here, but the endpoint must
  //     still send Access-Control-Allow-Origin — that part is not fixable in code.
  //  3. Streams have no duration, no meaningful loop, and no reliable seek. Ecotope TTLs and
  //     one-shot logic must never be handed one.
  SourceVoice.prototype.playStream = function(mediaEl, playOpts){
    playOpts = playOpts || {};
    if(!mediaEl || !this.ctx.createMediaElementSource) return this;
    if(this.source){ try { this.source.stop(); } catch(e){} try { this.source.disconnect(); } catch(e){} }

    var t0 = this.ctx.currentTime, g0 = this.gain.gain;
    try { g0.cancelScheduledValues(t0); g0.setValueAtTime(0, t0); } catch(e){ g0.value = 0; }
    this._releaseUntil = 0;
    this._fadeInUntil = playOpts.fadeInSec > 0 ? (t0 + playOpts.fadeInSec) : 0;

    //One node per element, forever (trap 1).
    var node = mediaEl._echoNode;
    if(!node){
      try { node = mediaEl._echoNode = this.ctx.createMediaElementSource(mediaEl); }
      catch(e){
        if(typeof console !== 'undefined') console.warn('[echo] createMediaElementSource failed:', e);
        return this;
      }
    }
    try { node.disconnect(); } catch(e){}
    node.connect(this.lpf);
    if(playOpts.playbackRate) mediaEl.playbackRate = playOpts.playbackRate;
    var p = mediaEl.play();
    if(p && p['catch']) p['catch'](function(err){
      if(typeof console !== 'undefined') console.warn('[echo] stream play() rejected:', err);
    });

    this.source = null;          //no BufferSource to stop — release() pauses the element
    this.stream = mediaEl;
    mediaEl._echoVoice = this;   //the element's current owner, see stop()
    this.active = true;
    this._spawnedAt = this.ctx.currentTime;
    this._confirmed = false;
    return this;
  };

  //Start an ENDLESS TEXTURE — grain-graph or statistical resynthesis — instead of a buffer or
  //a stream. The third source mode, and it exists for the same reason playStream does: what
  //changes is where the samples come from, and NOTHING downstream should have to know.
  //
  //Landing on the same lpf → hpf → gain → panner → send chain means a texture cloud inherits
  //distance attenuation, occlusion, line of sight, baked room acoustics, FLAG_DRY, release
  //fades and voice-stealing protection unchanged, for free.
  //
  //ONE VOICE PER CLOUD, not one per grain. The pool is 24 voices by default; a grain cloud
  //firing 16 grains a second as 16 voices would empty it in a second and silence everything
  //else in the world. All the internal sources hang off this voice's own filter input and are
  //invisible to the pool.
  //
  //  desc  — the analysis descriptor (see core/texture/{GrainGraph,TextureStats})
  //  opts  — { buffer, playbackRate, fadeInSec, rng }; `buffer` is the source recording,
  //          required for 'grain' and unused for 'stat'.
  SourceVoice.prototype.playTexture = function(desc, opts){
    opts = opts || {};
    var TX = Echo.core.texture;
    if(!TX || !desc) return this;
    this.stop();

    var t0 = this.ctx.currentTime, g0 = this.gain.gain;
    try { g0.cancelScheduledValues(t0); g0.setValueAtTime(0, t0); } catch(e){ g0.value = 0; }
    this._releaseUntil = 0;
    this._fadeInUntil = opts.fadeInSec > 0 ? (t0 + opts.fadeInSec) : 0;

    if(desc.kind === 'grain'){
      if(!opts.buffer || !TX.GrainGraph.isValid(desc)) return this;
      this._texture = {
        kind: 'grain',
        graph: new TX.GrainGraph(desc, { rng: opts.rng }),
        buffer: opts.buffer,
        rate: opts.playbackRate || 1,
        nextAt: t0,                    //audio-clock time the next grain should start
        nodes: [],
        window: _hannCurve()
      };
    } else if(desc.kind === 'stat'){
      if(!TX.statsValid(desc)) return this;
      this._texture = _buildStatGraph(this, desc, opts);
      if(!this._texture) return this;
    } else if(desc.kind === 'recipe'){
      //A WIND RECIPE (core/texture/WindRecipe): a few filtered noises whose params the OWNER
      //drives by writing `desc.drivers` — the same "mutate the descriptor, the voice follows"
      //contract as 'stat', at a fraction of the cost (no per-block envelope curves).
      //`desc.model` names another driver model on Echo.core.texture ('WaterRecipe'); absent =
      //WindRecipe, so every wind descriptor ever written still means what it meant.
      if(!TX.RecipeVoice || !desc.recipe) return this;
      var model = desc.model ? TX[desc.model] : null;
      if(desc.model && !model) return this;     //its script is not loaded: silence, not a crash
      this._texture = {
        kind: 'recipe', desc: desc, nodes: [],
        voice: new TX.RecipeVoice(this.ctx, desc.recipe, { destination: this.lpf, model: model }),
        lastAt: -Infinity
      };
    } else {
      return this;
    }

    this.source = null;
    this.active = true;
    this._spawnedAt = t0;
    this._confirmed = false;
    this.pumpTexture();               //fill the first scheduling window immediately
    return this;
  };

  //How far ahead grains/envelopes are scheduled. Long enough that a dropped frame cannot
  //open a gap, short enough that a release() does not have half a second of already-scheduled
  //audio queued behind it.
  var TEXTURE_LOOKAHEAD = 0.35;
  //How often a recipe voice re-reads its drivers. 25 Hz: well above the gust band it carries.
  var RECIPE_CONTROL_SEC = 0.04;

  //A Hann window as a curve for setValueCurveAtTime. Every grain gets one, and it is what
  //makes the stitching inaudible: grains overlap by half their length, and two Hann windows
  //offset by half a period sum to a constant, so the crossfade is seamless by construction
  //rather than by luck.
  var _hann = null;
  function _hannCurve(){
    if(_hann) return _hann;
    var n = 64, c = new Float32Array(n);
    for(var i = 0; i < n; i++) c[i] = 0.5 * (1 - Math.cos(2 * Math.PI * i / (n - 1)));
    return (_hann = c);
  }

  //The statistical-resynthesis graph: one looping noise buffer feeding a bank of bandpass
  //filters, each scaled by an envelope generated to match the analysed statistics.
  //
  //The noise buffer LOOPS and that is fine — it carries no structure to notice. All the
  //perceptible structure is in the envelopes, and those are generated continuously and never
  //repeat.
  function _buildStatGraph(voice, desc, opts){
    var TX = Echo.core.texture, ctx = voice.ctx;
    var gen = new TX.Generator(desc, { rng: opts.rng });
    var noise = ctx.createBuffer(1, Math.max(1, Math.floor(ctx.sampleRate * 2)), ctx.sampleRate);
    var nd = noise.getChannelData(0);
    for(var i = 0; i < nd.length; i++) nd[i] = Math.random() * 2 - 1;
    var src = ctx.createBufferSource();
    src.buffer = noise; src.loop = true;

    var bands = [], nb = desc.bands.length;
    for(var b = 0; b < nb; b++){
      var f = ctx.createBiquadFilter();
      f.type = 'bandpass';
      f.frequency.value = desc.bands[b].fc;
      f.Q.value = desc.bands[b].q;
      var g = ctx.createGain();
      g.gain.value = 0;
      src.connect(f); f.connect(g); g.connect(voice.lpf);
      bands.push({ filter: f, gain: g });
    }
    try { src.start(0); } catch(e){ return null; }

    var envRate = desc.envRate || 400;
    return {
      kind: 'stat', gen: gen, noise: src, bands: bands,
      envRate: envRate,
      //One block per lookahead window, rounded up so a block always covers it.
      block: Math.max(8, Math.ceil(envRate * TEXTURE_LOOKAHEAD)),
      scratch: null,
      nextAt: voice.ctx.currentTime,
      nodes: []
    };
  }

  function _grainCleanup(src, win){
    return function(){
      try { src.disconnect(); } catch(e){}
      try { win.disconnect(); } catch(e2){}
    };
  }

  //Advance a texture voice. Called once per frame from Engine.update for any voice running
  //one — the scheduling has to happen somewhere on the main thread, and the frame loop is
  //where every other per-voice update already happens.
  SourceVoice.prototype.pumpTexture = function(){
    var X = this._texture;
    if(!X) return;
    var ctx = this.ctx, now = ctx.currentTime, horizon = now + TEXTURE_LOOKAHEAD;

    if(X.kind === 'grain'){
      //Drop finished nodes so the list cannot grow without bound over a long session.
      for(var i = X.nodes.length - 1; i >= 0; i--){
        if(X.nodes[i]._endsAt < now - 0.1) X.nodes.splice(i, 1);
      }
      if(X.nextAt < now) X.nextAt = now + 0.01;   //a stalled tab must not fire a burst
      var g = X.graph, dur = g.grainSec / X.rate, stride = g.strideSec() / X.rate;
      var guard = 0;
      while(X.nextAt < horizon && guard++ < 64){
        var idx = g.next();
        var src = ctx.createBufferSource();
        src.buffer = X.buffer;
        if(X.rate !== 1) src.playbackRate.value = X.rate;
        var win = ctx.createGain();
        win.gain.value = 0;
        try { win.gain.setValueCurveAtTime(X.window, X.nextAt, dur); }
        catch(e){ win.gain.setValueAtTime(1, X.nextAt); }
        src.connect(win); win.connect(this.lpf);
        //Tear the pair down the moment the grain finishes. A grain cloud creates ~16 node
        //pairs a second and runs for as long as the bed is audible; leaving them wired to
        //this.lpf would be tens of thousands of dead nodes in a long session.
        //
        //Via a helper, NOT an inline closure: `src` and `win` are `var`s in this while loop,
        //so an inline handler would capture the variable rather than the value and every
        //grain would end up disconnecting the LAST pair created.
        src.onended = _grainCleanup(src, win);
        var off = g.offsetOf(idx);
        //Clamp: the last grain's window can reach past the end of the recording, and a
        //BufferSource asked to start past its buffer simply plays nothing — a silent gap
        //every time the walk visits the tail.
        if(off + g.grainSec > X.buffer.duration) off = Math.max(0, X.buffer.duration - g.grainSec);
        try { src.start(X.nextAt, off, g.grainSec); } catch(e2){ break; }
        src._endsAt = X.nextAt + dur;
        X.nodes.push(src);
        X.nextAt += stride;
      }
      return;
    }

    if(X.kind === 'recipe'){
      //Control rate only. Everything faster than a gust is already running at audio rate
      //inside the graph, so there is nothing to schedule ahead and nothing to lose to a
      //dropped frame.
      if(now - X.lastAt < RECIPE_CONTROL_SEC) return;
      X.lastAt = now;
      if(X.desc.recipe !== X.voice.recipe) X.voice.setRecipe(X.desc.recipe);
      X.voice.update(X.desc.drivers || {});
      return;
    }

    if(X.kind === 'stat'){
      if(X.nextAt < now) X.nextAt = now + 0.01;
      var guard2 = 0;
      while(X.nextAt < horizon && guard2++ < 8){
        var n = X.block, dt = n / X.envRate;
        if(!X.scratch){
          X.scratch = [];
          for(var b = 0; b < X.bands.length; b++) X.scratch.push(new Float32Array(n));
        }
        X.gen.fillBlock(X.scratch);
        for(var b2 = 0; b2 < X.bands.length; b2++){
          try { X.bands[b2].gain.gain.setValueCurveAtTime(X.scratch[b2], X.nextAt, dt); }
          catch(e3){ /* overlapping curve (a tab that was backgrounded): skip this block */ }
        }
        X.nextAt += dt;
      }
    }
  };

  //Tear down a texture's internal nodes. `at` is the audio-clock time to stop them, so a
  //release can let the tail ring out.
  SourceVoice.prototype._stopTexture = function(at){
    var X = this._texture;
    if(!X) return;
    var i;
    if(X.kind === 'recipe'){
      X.voice.stop(at);
      this._texture = null;
      return;
    }
    for(i = 0; i < X.nodes.length; i++){ try { X.nodes[i].stop(at); } catch(e){} }
    if(X.noise){ try { X.noise.stop(at); } catch(e){} }
    if(X.bands) for(i = 0; i < X.bands.length; i++){
      try { X.bands[i].gain.gain.cancelScheduledValues(at); } catch(e){}
    }
    //DISCONNECT, and not before `at`. A voice is reused for the lifetime of the world, so a
    //stat texture that leaves its 24 filter+gain pairs wired into this.lpf leaks a bank per
    //spawn — after a few dozen the voice is summing hundreds of dead nodes. There is no way
    //to schedule a disconnect on the audio clock, so it goes on a wall-clock timer set to the
    //stop time; disconnecting immediately would cut the release tail dead.
    var delay = Math.max(0, at - this.ctx.currentTime) * 1000 + 50;
    setTimeout(function(){
      for(var j = 0; j < X.nodes.length; j++){ try { X.nodes[j].disconnect(); } catch(e){} }
      if(X.noise){ try { X.noise.disconnect(); } catch(e){} }
      if(X.bands) for(var b = 0; b < X.bands.length; b++){
        try { X.bands[b].filter.disconnect(); } catch(e){}
        try { X.bands[b].gain.disconnect(); } catch(e){}
      }
      X.nodes.length = 0; X.bands = null; X.noise = null;
    }, delay);
    this._texture = null;
  };

  //Apply one source's parameter slot from a flat Float32Array (snapshot layout).
  SourceVoice.prototype.applySlot = function(floats, base){
    var f = fields(), t = this.ctx.currentTime, tau = this.smoothing;
    var g = floats[base + f.gain];
    //Fade-in, while one is running: tau = remaining/3 puts setTargetAtTime's exponential
    //~95% of the way up at the deadline, mirroring exactly what release() does on the way
    //down. Once past it, back to the normal smoothing so the voice tracks the listener
    //moving at full responsiveness.
    var gainTau = tau;
    if(this._fadeInUntil > t){ gainTau = Math.max(tau, (this._fadeInUntil - t) / 3); }
    else if(this._fadeInUntil) this._fadeInUntil = 0;
    this.gain.gain.setTargetAtTime(g, t, gainTau);
    this._lastGain = g;
    //Remembered for voice stealing: dry sources (beds, music) are the mix floor, so
    //"steal the quietest" must not pick them off — see VoicePool._steal.
    this._dry = !!((floats[base + f.flags] | 0) & Echo.core.thread.FLAG_DRY);
    //Unset (≤0) cutoffs fall to the NEUTRAL end of each filter: LPF fully open (hi),
    //HPF fully open (lo) — a zeroed hpfCutoff must never slam the highpass to 22 kHz.
    this.lpf.frequency.setTargetAtTime(clampHz(floats[base + f.lpfCutoff], 40, 22050, 22050), t, tau);
    this.hpf.frequency.setTargetAtTime(clampHz(floats[base + f.hpfCutoff], 10, 22050, 10), t, tau);
    this.send.gain.setTargetAtTime(floats[base + f.reverbSend], t, tau);

    var direct = ((floats[base + f.flags] | 0) & Echo.core.thread.FLAG_NONSPATIAL) ? 1 : 0;
    this.spatialOut.gain.setTargetAtTime(1 - direct, t, tau);
    this.directOut.gain.setTargetAtTime(direct, t, tau);

    //Position (listener-local). positionX/Y/Z are AudioParams in modern browsers;
    //fall back to setPosition() on older implementations.
    var x = floats[base + f.posX], y = floats[base + f.posY], z = floats[base + f.posZ];
    if(this.panner.positionX){
      this.panner.positionX.setTargetAtTime(x, t, tau);
      this.panner.positionY.setTargetAtTime(y, t, tau);
      this.panner.positionZ.setTargetAtTime(z, t, tau);
    } else if(this.panner.setPosition){
      this.panner.setPosition(x, y, z);
    }

    //Cone (directional sources). 360 inner ⇒ omni, the default.
    var inner = floats[base + f.coneInnerDeg];
    if(inner && inner < 360){
      this.panner.coneInnerAngle = inner;
      this.panner.coneOuterAngle = floats[base + f.coneOuterDeg];
      this.panner.coneOuterGain = floats[base + f.coneOuterGain];
      var ox = floats[base + f.orientX], oy = floats[base + f.orientY], oz = floats[base + f.orientZ];
      if(this.panner.orientationX){
        this.panner.orientationX.setTargetAtTime(ox, t, tau);
        this.panner.orientationY.setTargetAtTime(oy, t, tau);
        this.panner.orientationZ.setTargetAtTime(oz, t, tau);
      } else if(this.panner.setOrientation){
        this.panner.setOrientation(ox, oy, oz);
      }
    } else {
      this.panner.coneInnerAngle = 360; this.panner.coneOuterAngle = 360; this.panner.coneOuterGain = 0;
    }
  };

  SourceVoice.prototype.stop = function(){
    if(this.source){ try { this.source.stop(); } catch(e){} }
    //A texture has no single source — it is a cloud of short grains, or a noise bank. Fan out.
    if(this._texture) this._stopTexture(this.ctx.currentTime);
    //A stream has no BufferSource to stop — pause the element and let go of it, or the radio
    //keeps playing (and keeps downloading) after its voice was reclaimed.
    //Unless another voice has since taken the element over (the station re-spawned while this
    //voice was still fading): then it is that voice's to pause.
    if(this.stream){
      if(this.stream._echoVoice === this || !this.stream._echoVoice){
        try { this.stream.pause(); } catch(e){}
        try { if(this.stream._echoNode) this.stream._echoNode.disconnect(); } catch(e){}
        this.stream._echoVoice = null;
      }
      this.stream = null;
    }
    this.active = false;
  };
  //Hand the voice back to the pool. `fadeSec > 0` ramps to silence and stops the source
  //AFTER the ramp instead of slamming gain to 0 — a running source cut to zero is a click,
  //and every voice free is one: an emitter leaving stream radius, a stolen voice, an
  //ecotope one-shot ageing out. `_releaseUntil` marks when the tail is actually done so
  //VoicePool.allocate can prefer voices that have finished fading.
  SourceVoice.prototype.release = function(fadeSec){
    var fade = fadeSec > 0 ? fadeSec : 0;
    this.sourceId = -1;
    this._lastGain = 0;
    this._dry = false;
    this._fadeInUntil = 0;   //a recycled voice must not inherit a half-finished ramp-up
    var t = this.ctx.currentTime, g = this.gain.gain;
    if(fade > 0 && this._texture){
      //A texture fades on the shared gain like everything else; what differs is that its
      //internal nodes have to be stopped at the END of the ramp, not at the start, or the
      //cloud goes silent instantly and the fade has nothing left to fade.
      try {
        g.cancelScheduledValues(t);
        g.setValueAtTime(g.value, t);
        g.setTargetAtTime(0, t, fade / 3);
      } catch(e){ g.value = 0; }
      this._stopTexture(t + fade);
      this._releaseUntil = t + fade;
      this.active = false;
      return;
    }
    if(fade > 0 && (this.source || this.stream)){
      //tau = fade/3 puts setTargetAtTime's exponential ~95% of the way down at `fade`.
      try {
        g.cancelScheduledValues(t);
        g.setValueAtTime(g.value, t);
        g.setTargetAtTime(0, t, fade / 3);
      } catch(e){ g.value = 0; }
      if(this.source){ try { this.source.stop(t + fade); } catch(e){ this.stop(); } }
      else {
        //Streams can't be stopped on the audio clock, so pause after the ramp in wall time.
        var el = this.stream, self = this;
        setTimeout(function(){ if(self.stream === el) self.stop(); }, fade * 1000);
      }
      this._releaseUntil = t + fade;
      this.active = false;
    } else {
      this.stop();
      try { g.cancelScheduledValues(t); } catch(e){}
      g.value = 0;
      this._releaseUntil = 0;
    }
  };

  function clampHz(v, lo, hi, unset){ if(!(v > 0)) return unset; return v < lo ? lo : (v > hi ? hi : v); }

  S.SourceVoice = SourceVoice;
})(Echo.core.spatializer);

if(typeof module !== 'undefined' && module.exports){
  module.exports = Echo.core.spatializer;
}
