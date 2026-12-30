//runtime/EcotopeHost — the one implementation of "turn ecotope spawns into playing voices".
//
//EcotopeEngine is pure: it decides WHAT to fire and WHERE. Something still has to allocate a
//voice slot, resolve the asset, spawn it, age it out and give the slot back. That glue used
//to live inside SceneAdapter.tickEcotope, which meant it existed on exactly one deployment
//path — and the editor is not on that path. a-faraway-land's audition drives ThreadedEngine
//directly, so scatter was invisible while authoring: you could set an interval and a jitter
//radius and hear absolutely nothing until you shipped.
//
//That matters more than it sounds. Randomness you cannot audition is worse than no randomness
//— you can't tune what you can't hear, so you guess, and the guess is wrong.
//
//So the glue moved here, behind injected PORTS, and SceneAdapter now delegates to it. Same
//code, two hosts, one behaviour:
//
//  ports = {
//    allocId()            → slot id, or null when the budget is spent
//    releaseId(id)        → hand a slot back
//    spawn(id, buf, opts) → start playing (host's engine)
//    free(id)             → stop
//    resolve(assetId)     → decoded buffer | null (null = not ready; the spawn is skipped)
//    publish(transients)  → hand the live one-shot list to the host each tick
//  }
//
//Pure of Web Audio itself (everything real is a port), so it tests against a fake engine.

Echo.runtime = Echo.runtime || {};

(function(R){

  //Fallback lifetime for a one-shot whose buffer doesn't declare a duration. Streams never
  //do (they are open-ended), so the host MUST be able to state a ttl rather than have one
  //inferred from a buffer that may not exist.
  var DEFAULT_TTL = 2.0;

  function EcotopeHost(opts){
    opts = opts || {};
    this.engine = opts.engine || null;      //EcotopeEngine (the decision half)
    this.ports = opts.ports || {};
    this.live = [];                          //[{ id, assetId, poolId, age, ttl, position }]
    this.defaultTtl = opts.defaultTtl == null ? DEFAULT_TTL : opts.defaultTtl;
  }

  EcotopeHost.prototype.setEngine = function(engine){ this.engine = engine; return this; };
  EcotopeHost.prototype.clear = function(){
    for(var i = 0; i < this.live.length; i++){
      if(this.ports.free) this.ports.free(this.live[i].id);
      if(this.ports.releaseId) this.ports.releaseId(this.live[i].id);
    }
    this.live.length = 0;
    return this;
  };

  //Advance one frame. `ctx` is the ecotope context ({biome, timeOfDay, weather, listener,
  //coverageAt, …}); the host injects `listener` so callers can't forget it.
  EcotopeHost.prototype.tick = function(dt, ctx, listenerPos){
    if(!this.engine) return this.live;
    var P = this.ports;

    //Age out finished one-shots FIRST, so their slots are available to this tick's spawns.
    var kept = [];
    for(var i = 0; i < this.live.length; i++){
      var o = this.live[i];
      o.age += dt;
      if(o.age >= o.ttl){
        if(P.free) P.free(o.id);
        if(P.releaseId) P.releaseId(o.id);
        continue;
      }
      kept.push(o);
    }
    this.live = kept;

    ctx = ctx || {};
    var prevListener = ctx.listener;
    if(listenerPos) ctx.listener = { position: listenerPos };
    this.engine.setLiveCount(this.live.length);
    var spawns = this.engine.tick(dt, ctx);
    ctx.listener = prevListener;             //don't mutate the caller's context object

    for(var s = 0; s < spawns.length; s++){
      var sp = spawns[s];
      var buf = P.resolve ? P.resolve(sp.assetId) : null;
      //No buffer yet (still decoding) — skip rather than burn a slot. The pool will fire
      //again shortly; a missed chirp is invisible, a stuck slot is not.
      if(!buf && buf !== true) continue;
      var id = P.allocId ? P.allocId() : null;
      if(id == null) break;                  //voice budget spent for this frame
      //The clip's own loudness (assets[].gain), folded here as it is for placed emitters.
      var cg = P.gainOf ? P.gainOf(sp.assetId) : null;
      var vol = cg == null ? sp.volume : (sp.volume != null ? sp.volume : 1) * cg;
      if(P.spawn) P.spawn(id, buf, { playbackRate: sp.playbackRate, volume: vol });
      var rate = sp.playbackRate > 0 ? sp.playbackRate : 1;   //pitched down = longer
      this.live.push({
        id: id, assetId: sp.assetId, poolId: sp.poolId,
        age: 0, ttl: (buf && buf.duration) ? buf.duration / rate + 0.05 : this.defaultTtl,
        position: sp.position, volume: vol, playbackRate: sp.playbackRate,
        refDistance: sp.refDistance, maxDistance: sp.maxDistance, distanceModel: sp.distanceModel
      });
    }

    if(P.publish) P.publish(this.live);
    return this.live;
  };

  R.EcotopeHost = EcotopeHost;
})(Echo.runtime);

if(typeof module !== 'undefined' && module.exports){
  module.exports = Echo.runtime;
}
