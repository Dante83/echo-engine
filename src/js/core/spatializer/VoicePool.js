//spatializer/VoicePool — a fixed pool of SourceVoice chains with allocation + stealing.
//
//The PDF caps active PannerNodes at ~16–32; building/tearing-down chains per play is
//expensive and GC-churny, so we build N chains once and recycle them. allocate() hands
//out a free (or stolen) voice and binds it to a sourceId; the sourceId→voice map lets
//the param updater find the right chain each frame.
//
//Stealing policy: "steal the quietest." When the pool is exhausted we evict the voice
//with the lowest _lastGain (the least audible one), which is the cheapest perceptual
//casualty. Ties broken by oldest allocation. This is the standard game-audio approach.

Echo.core = Echo.core || {};
Echo.core.spatializer = Echo.core.spatializer || {};

(function(S){

  //Chains beyond `capacity`, so a stolen voice can finish its fade while the source that replaced
  //it plays. `capacity` is still how many sources sound at once.
  var SPARES = 8;

  function VoicePool(ctx, buses, opts){
    opts = opts || {};
    this.ctx = ctx;
    this.capacity = opts.capacity || 24;
    //Fade applied when a voice is handed back (see SourceVoice.release). 0 restores the
    //old instant-cut behaviour.
    this.releaseSec = opts.releaseSec == null ? 0.04 : opts.releaseSec;
    this.voices = [];
    this.byId = Object.create(null); //sourceId → voice
    this._seq = 0;                   //monotonic allocation stamp for tie-breaking
    var voiceOpts = { smoothing: opts.smoothing };
    for(var i = 0; i < this.capacity + SPARES; i++){
      var v = new S.SourceVoice(ctx, buses, voiceOpts);
      v._allocStamp = -1;
      this.voices.push(v);
    }
  }

  //Bind a voice to sourceId and return it, evicting the quietest if `capacity` are in use.
  //
  //A voice taken from something still SOUNDING is never the one handed out: it is freed like any
  //other, and fades on its own chain while the new source starts on a spare. Re-pointing the same
  //chain pinned its gain to 0 mid-waveform, which is a click.
  VoicePool.prototype.allocate = function(sourceId){
    var have = this.byId[sourceId];
    if(have && !have.active) return have;               //finished: reuse as it is
    if(have) this.free(sourceId);                       //restarted while still sounding
    else if(this.activeCount() >= this.capacity){
      var victim = this._steal();
      if(victim) this.free(victim.sourceId);
    }
    //Prefer a voice whose release fade is over; failing that the one nearest its end (only when
    //more than SPARES voices are fading at once — play() then cancels its ramp).
    var v = null, now = this.ctx.currentTime;
    for(var i = 0; i < this.voices.length; i++){
      var c = this.voices[i];
      if(c.sourceId !== -1) continue;
      if(c._releaseUntil <= now){ v = c; break; }
      if(!v || c._releaseUntil < v._releaseUntil) v = c;
    }
    if(!v) return null;
    v.sourceId = sourceId;
    v._allocStamp = ++this._seq;
    this.byId[sourceId] = v;
    return v;
  };

  //Finished (inactive) voices first — evicting one is free; then non-dry before dry; then
  //lowest _lastGain (the least audible casualty); ties → oldest allocation.
  //
  //The dry tier matters: beds and music are deliberately quiet and continuous, so pure
  //"steal the quietest" would evict the ambient bed to make room for the tenth bird — the
  //mix floor is exactly what you must not drop. Dry voices are still stealable when every
  //voice is dry, so the pool can never deadlock.
  VoicePool.prototype._steal = function(){
    var victim = null;
    for(var i = 0; i < this.voices.length; i++){
      var v = this.voices[i];
      if(v.sourceId === -1) continue;  //a spare, or one already fading out
      if(!victim) { victim = v; continue; }
      if(!v.active !== !victim.active){
        if(!v.active) victim = v;      //an ended one-shot beats anything still sounding
        continue;
      }
      if(!v._dry !== !victim._dry){
        if(!v._dry) victim = v;        //prefer sacrificing a world source over the bed
        continue;
      }
      if(v._lastGain < victim._lastGain ||
         (v._lastGain === victim._lastGain && v._allocStamp < victim._allocStamp)){
        victim = v;
      }
    }
    return victim;
  };

  //Is a source at this gain worth a voice now? Yes while there is room; once full, only if it is
  //clearly louder (+6 dB, the recipe bank's margin) than the one it would evict. Whoever retries
  //every frame must ask this first: allocate() always evicts, so two sources over the budget
  //otherwise take one voice from each other for ever, restarting each time.
  var STEAL_MARGIN = 2;
  VoicePool.prototype.admits = function(gain, dry){
    if(this.activeCount() < this.capacity) return true;
    var v = this._steal();
    if(!v || !v.active) return !!v;
    if(!v._dry !== !dry) return !!dry;     //a bed outranks a world source, never the reverse
    return gain > v._lastGain * STEAL_MARGIN;
  };

  VoicePool.prototype.get = function(sourceId){ return this.byId[sourceId] || null; };

  //`fadeSec` overrides the pool's default release for this one voice. A music crossfade needs
  //seconds, not the 40 ms click-guard every other free wants, and without the override a
  //sequenced track would cut off instead of fading under the next one.
  VoicePool.prototype.free = function(sourceId, fadeSec){
    var v = this.byId[sourceId];
    if(!v) return;
    //Only what is sounding earns a fade; a finished voice is just reset, and free at once.
    v.release(v.active ? (fadeSec != null ? fadeSec : this.releaseSec) : 0);
    v._allocStamp = -1;
    //⚠ sourceId MUST go back to -1. allocate()'s free-scan skips anything with
    //`sourceId !== -1`, so leaving it set marked a freed voice busy forever: after the first
    //free the pool never found a free voice again and every subsequent allocate fell through
    //to _steal(). That still returns a voice, so it looks fine — but stealing unbinds
    //whatever it takes, so spawning one source could silently silence another, and the
    //two-pass "prefer a voice whose release fade has finished" logic above never ran at all.
    //activeCount() counts on the same field and drifted up to capacity for the same reason.
    v.sourceId = -1;
    delete this.byId[sourceId];
  };

  VoicePool.prototype.activeCount = function(){
    var n = 0;
    for(var i = 0; i < this.voices.length; i++) if(this.voices[i].sourceId !== -1) n++;
    return n;
  };

  S.VoicePool = VoicePool;
})(Echo.core.spatializer);

if(typeof module !== 'undefined' && module.exports){
  module.exports = Echo.core.spatializer;
}
