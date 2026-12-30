//spatializer/Engine — the framework-agnostic mixer facade.
//
//This is the seam between "params" and "sound." It owns the master bus, the global
//reverb bus, and the voice pool, and it exposes a tiny surface the rest of the system
//drives:
//
//  spawn(sourceId, buffer, opts)   – bind a voice to a sourceId and start it
//  update(floats, numSources)      – apply a flat param snapshot for this frame
//  setListener(pos, orient)        – move/orient the listener
//  free(sourceId) / freeAll()      – release voices
//
//Crucially, update() takes a plain Float32Array in the FROZEN schema layout — exactly
//what the seqlock snapshot produces. That means the Worker thread is an OPTIMISATION,
//not a requirement: an OfflineAudioContext test (or the non-SAB path) can craft a param
//array and call update() directly, with no threading at all. DSP stays testable.
//
//No Three.js / A-Frame here — adapters translate scene poses into the schema and call
//these methods. The Engine never reaches up into a framework.

Echo.core = Echo.core || {};
Echo.core.spatializer = Echo.core.spatializer || {};

(function(S){

  function Engine(ctx, opts){
    opts = opts || {};
    this.ctx = ctx;
    this.master = ctx.createGain();
    this.master.gain.value = opts.masterGain == null ? 1 : opts.masterGain;

    this.reverb = new S.ReverbBus(ctx, opts.reverb || {});
    this.reverb.output.connect(this.master);

    this.buses = { master: this.master, reverb: this.reverb.input };
    this.pool = new S.VoicePool(ctx, this.buses, {
      capacity: opts.maxVoices || 24,
      smoothing: opts.smoothing,
      releaseSec: opts.releaseSec
    });

    //Spawn grace: on the threaded paths a voice is spawned main-thread but its slot only
    //goes active after a producer round-trip (~1-3 frames). Stale in-flight frames still
    //read the slot as inactive, so freeing on "inactive" alone would kill every fresh
    //voice. Until a voice's slot has been SEEN active once, give it this long to live.
    this.spawnGraceSec = opts.spawnGraceSec == null ? 0.25 : opts.spawnGraceSec;
    //THE RECIPE BANK (spatializer/RecipeBank): every wind/water 'recipe' texture renders in one
    //AudioWorklet at ~1/16 the cost of a node-graph voice, so `bankVoices` (256) of them fit where
    //the pool's `maxVoices` buys ~30. The pool keeps buffers, streams, grain and stat textures.
    //opts.bank === false (or no AudioWorklet) keeps the old node path for everything.
    this.bank = (opts.bank !== false && S.RecipeBank && S.RecipeBank.supported(ctx))
      ? new S.RecipeBank(ctx, this.buses, { voices: opts.bankVoices, direct: opts.bankDirect, moduleUrl: opts.bankModuleUrl })
      : null;

    //Default listener at origin facing -z, +y up (Web Audio convention).
    this.setListener({ x: 0, y: 0, z: 0 }, { fx: 0, fy: 0, fz: -1, ux: 0, uy: 1, uz: 0 });

    if(opts.connectDestination !== false && ctx.destination){
      this.master.connect(ctx.destination);
    }
  }

  Engine.create = function(ctx, opts){ return new Engine(ctx, opts); };

  //Bind sourceId → voice and start playback. opts: {loop, playbackRate, offset, when}.
  Engine.prototype.spawn = function(sourceId, buffer, opts){
    var v = this.pool.allocate(sourceId);
    if(!v) return null;
    v.play(buffer, opts || {});
    return v;
  };

  //Bind sourceId → voice and start a LIVE STREAM (an <audio> element) rather than a buffer.
  //Same voice, same chain, same everything downstream — see SourceVoice.playStream.
  Engine.prototype.spawnStream = function(sourceId, mediaEl, opts){
    var v = this.pool.allocate(sourceId);
    if(!v) return null;
    v.playStream(mediaEl, opts || {});
    return v;
  };

  //Bind sourceId → voice and start an ENDLESS TEXTURE (grain graph or statistical
  //resynthesis). One voice per cloud, however many grains it is internally — see
  //SourceVoice.playTexture.
  Engine.prototype.spawnTexture = function(sourceId, desc, opts){
    //Recipes go to the bank once it is up. While its module is still loading the spawn is
    //PENDING (null): the adapter retries next frame, so nothing starts as a node voice only to
    //be migrated a second later.
    if(desc && desc.kind === 'recipe' && this.bank && !this.bank.failed){
      if(this.pool.get(sourceId)) this.pool.free(sourceId);
      return this.bank.ready ? this.bank.add(sourceId, desc) : null;
    }
    var v = this.pool.allocate(sourceId);
    if(!v) return null;
    v.playTexture(desc, opts || {});
    return v;
  };

  //Should a source that has no voice be given one now? (Recipes: always, the bank ranks its own.)
  Engine.prototype.admits = function(gain, dry, desc){
    if(desc && desc.kind === 'recipe' && this.bank && !this.bank.failed) return true;
    return this.pool.admits(gain, dry);
  };

  //Apply one frame of params. Each slot i in [0,numSources) is sourceId i (slot index
  //IS the id, per the schema contract). Slots flagged inactive are skipped; a live voice
  //whose slot went inactive is freed so its PannerNode is reclaimed.
  Engine.prototype.update = function(floats, numSources){
    var T = Echo.core.thread;
    var fps = T.FIELDS_PER_SOURCE, FLAG_ACTIVE = T.FLAG_ACTIVE, flagIdx = T.FIELD.flags;
    //Texture voices schedule their next grains / envelope block from here. It has to happen
    //on some main-thread clock, and this is the one every other per-voice update already
    //rides — a separate timer would be a second thing to start, stop and keep in step.
    this.pumpTextures();
    for(var i = 0; i < numSources; i++){
      var base = i * fps;
      var active = (floats[base + flagIdx] | 0) & FLAG_ACTIVE;
      if(this.bank && this.bank.has(i)){
        if(active) this.bank.applySlot(i, floats, base);
        else if(this.bank.stale(i, this.spawnGraceSec)) this.bank.remove(i);
        continue;
      }
      var v = this.pool.get(i);
      if(active){
        if(v){ v._confirmed = true; v.applySlot(floats, base); }
      } else if(v){
        //Free only once the slot was confirmed active, or the spawn grace has lapsed —
        //otherwise a stale frame from before the producer learned of the spawn would
        //free (and permanently silence) a voice that just started.
        if(v._confirmed || (this.ctx.currentTime - v._spawnedAt) > this.spawnGraceSec){
          this.pool.free(i);
        }
      }
    }
  };

  //Advance every voice currently running an endless texture. Cheap when none are: the pool
  //is a couple of dozen entries and the check is a null test.
  Engine.prototype.pumpTextures = function(){
    if(this.bank) this.bank.pump();
    var voices = this.pool.voices;
    for(var i = 0; i < voices.length; i++){
      if(voices[i]._texture) voices[i].pumpTexture();
    }
  };

  Engine.prototype.setListener = function(pos, orient){
    var L = this.ctx.listener, t = this.ctx.currentTime;
    if(L.positionX){
      L.positionX.setValueAtTime(pos.x, t);
      L.positionY.setValueAtTime(pos.y, t);
      L.positionZ.setValueAtTime(pos.z, t);
    } else if(L.setPosition){
      L.setPosition(pos.x, pos.y, pos.z);
    }
    if(orient){
      if(this.bank) this.bank.setOrientation(orient);
      if(L.forwardX){
        L.forwardX.setValueAtTime(orient.fx, t);
        L.forwardY.setValueAtTime(orient.fy, t);
        L.forwardZ.setValueAtTime(orient.fz, t);
        L.upX.setValueAtTime(orient.ux, t);
        L.upY.setValueAtTime(orient.uy, t);
        L.upZ.setValueAtTime(orient.uz, t);
      } else if(L.setOrientation){
        L.setOrientation(orient.fx, orient.fy, orient.fz, orient.ux, orient.uy, orient.uz);
      }
    }
    return this;
  };

  Engine.prototype.setMasterGain = function(g){
    this.master.gain.setTargetAtTime(g, this.ctx.currentTime, 0.02);
    return this;
  };

  //Retune the shared reverb from baked probe params at the listener (bake/probe-field):
  //rt60 ({low,mid,high} per the v2 contract, or a legacy scalar) + preDelay reshape the
  //tail, `wet` (the probe's reverbGain, 0..1) scales how much of the room you hear at
  //all — an open field is ~0 (dry), a cave ~1 — and `echoDensity` sets the early
  //character (0 = sparse specular slapbacks, 1 = dense wash).
  Engine.prototype.setRoom = function(rt60, preDelay, wet, echoDensity){
    this.reverb.setRoom(rt60, preDelay, echoDensity);
    if(wet != null) this.reverb.setWet(Math.max(0, Math.min(1, wet)));
    return this;
  };

  Engine.prototype.free = function(sourceId, fadeSec){
    if(this.bank && this.bank.has(sourceId)) this.bank.remove(sourceId, fadeSec);
    this.pool.free(sourceId, fadeSec);
    return this;
  };
  //Is anything sounding for this source — a pool voice or a bank record? (A virtual bank record
  //counts: it is alive and will be rendered when it is loud enough.)
  Engine.prototype.hasVoice = function(sourceId){
    return !!(this.pool.get(sourceId) || (this.bank && this.bank.has(sourceId)));
  };
  Engine.prototype.freeAll = function(){
    if(this.bank) this.bank.clear();
    for(var i = 0; i < this.pool.voices.length; i++){
      var v = this.pool.voices[i];
      if(v.sourceId !== -1) this.pool.free(v.sourceId);
    }
    return this;
  };

  //Finished with this engine for good: everything off and unhooked. The AudioContext is the
  //caller's to close.
  Engine.prototype.dispose = function(){
    this.freeAll();
    if(this.bank) this.bank.dispose();
    try { this.master.disconnect(); } catch(e){}
    return this;
  };

  Engine.prototype.activeVoices = function(){ return this.pool.activeCount(); };

  S.Engine = Engine;
})(Echo.core.spatializer);

if(typeof module !== 'undefined' && module.exports){
  module.exports = Echo.core.spatializer;
}
