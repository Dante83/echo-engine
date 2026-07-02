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

  function VoicePool(ctx, buses, opts){
    opts = opts || {};
    this.ctx = ctx;
    this.capacity = opts.capacity || 24;
    this.voices = [];
    this.byId = Object.create(null); //sourceId → voice
    this._seq = 0;                   //monotonic allocation stamp for tie-breaking
    var voiceOpts = { smoothing: opts.smoothing };
    for(var i = 0; i < this.capacity; i++){
      var v = new S.SourceVoice(ctx, buses, voiceOpts);
      v._allocStamp = -1;
      this.voices.push(v);
    }
  }

  //Bind a free/stolen voice to sourceId and return it. Returns null only if capacity 0.
  VoicePool.prototype.allocate = function(sourceId){
    if(this.byId[sourceId]) return this.byId[sourceId]; //already live → reuse

    var free = null;
    for(var i = 0; i < this.voices.length; i++){
      if(!this.voices[i].active && this.voices[i].sourceId === -1){ free = this.voices[i]; break; }
    }
    var v = free || this._steal();
    if(!v) return null;

    if(v.sourceId !== -1) delete this.byId[v.sourceId]; //unbind a stolen voice
    v.release();
    v.sourceId = sourceId;
    v._allocStamp = ++this._seq;
    this.byId[sourceId] = v;
    return v;
  };

  //Finished (inactive) voices first — evicting one is free; then lowest _lastGain
  //(the least audible casualty); ties → oldest allocation.
  VoicePool.prototype._steal = function(){
    var victim = null;
    for(var i = 0; i < this.voices.length; i++){
      var v = this.voices[i];
      if(!victim) { victim = v; continue; }
      if(!v.active !== !victim.active){
        if(!v.active) victim = v;      //an ended one-shot beats anything still sounding
        continue;
      }
      if(v._lastGain < victim._lastGain ||
         (v._lastGain === victim._lastGain && v._allocStamp < victim._allocStamp)){
        victim = v;
      }
    }
    return victim;
  };

  VoicePool.prototype.get = function(sourceId){ return this.byId[sourceId] || null; };

  VoicePool.prototype.free = function(sourceId){
    var v = this.byId[sourceId];
    if(!v) return;
    v.release();
    v._allocStamp = -1;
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
