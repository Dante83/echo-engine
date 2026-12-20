//runtime/PlaylistHost — the one implementation of "turn playlist descriptors into playing
//voices".
//
//Playlist is pure: it decides WHAT plays next, on WHICH of its two crossfade slots, and when.
//Something still has to sample the mask to know whether the listener is in the region,
//allocate voice ids, resolve assets, start and release them, and ask the streamer to prefetch
//the lookahead. That glue lives here, behind injected PORTS.
//
//IT LIVES HERE FOR THE SAME REASON EcotopeHost DOES, and that lesson cost real time: glue
//written inside SceneAdapter exists on exactly ONE deployment path, and the editor is not on
//it — a-faraway-land's audition drives ThreadedEngine directly. Ecotope scatter was inaudible
//while authoring for exactly that reason. So both hosts must bind this, or a music bed will
//be silent in the editor and fine in the shipped build, which is the worst way to find out.
//
//  ports = {
//    allocId()                 → voice slot id, or null when the budget is spent
//    releaseId(id)             → hand a slot back
//    play(id, buf, opts)       → start playing (opts: volume, playbackRate, fadeInSec,
//                                maskId, bedRadius, dry, loop)
//    release(id, fadeSec)      → fade out and stop
//    resolve(assetId)          → decoded buffer | null (null = not ready; the play is
//                                DEFERRED, not dropped — see _apply)
//    prefetch(assetId)         → optional; ask the streamer to warm the next track
//    coverageAt(maskId)        → 0..1 at the listener; > 0 means "in the region"
//    durationOf(assetId)       → seconds, or 0 when unknown (undecoded, or a live stream)
//    gainOf(assetId)           → optional; the clip's own loudness (assets[].gain), linear.
//                                Multiplies the track volume, exactly as a placed emitter's
//                                volume is folded by streaming.assetVolume
//    publish(live)             → the live voice list, each tick (see `live` below)
//  }
//
//⚠ `publish` IS NOT OPTIONAL on a spatialized host, and the reason is worth stating plainly
//because it cost a shipped bug. A voice only stays alive while something writes its PARAMETER
//SLOT: PhysicsResolver zeroes every slot's flags each frame and re-writes only the slots its
//emitter list covers, and Engine.update frees any voice whose slot has been inactive past the
//spawn grace (0.25 s). A playlist voice that nothing publishes is therefore started, held for
//a quarter of a second, and silently freed — the music plays for an instant and stops. Worse,
//if the ids come from a private counter rather than the host's own pool, they collide with
//placed emitters and the playlist inherits a bird's position and gain.
//
//So the host must merge these descriptors into the emitter list it posts to the resolver,
//exactly as it does for ecotope transients (ThreadedEngine.playlistEmitters). Doing that also
//gets per-track volume, coverage-scaled gain, occlusion, line-of-sight and the AreaEmitter
//arrival aim for free — the same pipeline a `mix` bed already runs through.
//
//Pure of Web Audio itself (everything real is a port), so it tests against a fake engine.

Echo.runtime = Echo.runtime || {};

(function(R){

  //A track is "in the region" above this coverage. Not 0, so the feathered rim of a painted
  //region doesn't start and stop the music as you walk along its edge.
  var ENTER_COVERAGE = 0.02;

  function PlaylistHost(opts){
    opts = opts || {};
    this.ports = opts.ports || {};
    this.lists = [];        //[{ playlist, voices:{slot:id}, pending:{slot:desc} }]
    //The currently-sounding voices, as AREA-EMITTER descriptors. Republished every tick and
    //merged into the host's emitter list — see the ⚠ in the header.
    this.live = [];         //[{ id, assetId, maskId, bedRadius, dry, volume, playbackRate }]
    this.enterCoverage = opts.enterCoverage == null ? ENTER_COVERAGE : opts.enterCoverage;
  }

  //Replace the whole set from a manifest's `playlists[]`. rng is injectable for tests.
  PlaylistHost.prototype.setPlaylists = function(entries, rng){
    this.clear();
    var P = Echo.core.playlist, self = this;
    var durationOf = this.ports.durationOf || function(){ return 0; };
    this.lists = (entries || []).map(function(e){
      return {
        playlist: P.fromEntry(e, { rng: rng, durationOf: durationOf }),
        //voices: slot → voice id.  desc: slot → the play descriptor that voice is running,
        //kept so _publish can re-state each frame what the voice IS (asset, volume, rate).
        //Without it the descriptor is only known at the instant of the play op.
        voices: {}, desc: {}, pending: {}
      };
    });
    return this;
  };

  PlaylistHost.prototype.clear = function(){
    for(var i = 0; i < this.lists.length; i++) this._stopAll(this.lists[i]);
    this.lists.length = 0;
    return this;
  };

  PlaylistHost.prototype._stopAll = function(L){
    for(var slot in L.voices){
      if(!L.voices.hasOwnProperty(slot)) continue;
      var id = L.voices[slot];
      if(this.ports.release) this.ports.release(id, 0);
      if(this.ports.releaseId) this.ports.releaseId(id);
    }
    L.voices = {}; L.desc = {}; L.pending = {};
  };

  //Advance one frame. `ctx` is the condition context ({timeOfDay, weather, waterZone, wind,
  //biome}) — the same object every other conditional consumer sees.
  PlaylistHost.prototype.tick = function(dt, ctx){
    var cov = this.ports.coverageAt;
    for(var i = 0; i < this.lists.length; i++){
      var L = this.lists[i], pl = L.playlist;
      var c = cov ? cov(pl.maskId) : 0;
      pl.setActive(c > this.enterCoverage, ctx);
      var ops = pl.tick(dt);
      for(var k = 0; k < ops.length; k++) this._apply(L, ops[k]);
      this._retryPending(L);
    }
    this._publish();
    return this;
  };

  //Track volume × the clip's own loudness. Undefined when neither is stated, so a plain
  //track's descriptor stays as small as it was.
  PlaylistHost.prototype._volume = function(op){
    var g = this.ports.gainOf ? this.ports.gainOf(op.assetId) : null;
    if(g == null) return op.volume;
    return (op.volume != null ? op.volume : 1) * g;
  };

  //Rebuild the live descriptor list. Rebuilt rather than diffed: at most two voices per
  //playlist are ever sounding (the two crossfade slots), so there is nothing to save.
  PlaylistHost.prototype._publish = function(){
    var out = this.live;
    out.length = 0;
    for(var i = 0; i < this.lists.length; i++){
      var L = this.lists[i], pl = L.playlist;
      for(var slot in L.voices){
        if(!L.voices.hasOwnProperty(slot)) continue;
        var d = L.desc[slot];
        if(!d) continue;
        var e = {
          kind: 'area', id: L.voices[slot], assetId: d.assetId,
          maskId: pl.maskId, bedRadius: pl.bedRadius, dry: pl.dry, loop: false
        };
        var vol = this._volume(d);
        if(vol != null) e.volume = vol;
        if(d.playbackRate != null) e.playbackRate = d.playbackRate;
        out.push(e);
      }
    }
    if(this.ports.publish) this.ports.publish(out);
    return out;
  };

  PlaylistHost.prototype._apply = function(L, op){
    var p = this.ports;
    if(op.op === 'prefetch'){ if(p.prefetch) p.prefetch(op.assetId); return; }

    if(op.op === 'release'){
      var rid = L.voices[op.slot];
      delete L.pending[op.slot];
      if(rid == null) return;
      if(p.release) p.release(rid, op.fadeSec);
      if(p.releaseId) p.releaseId(rid);
      delete L.voices[op.slot];
      delete L.desc[op.slot];
      return;
    }

    if(op.op !== 'play') return;
    //A track whose buffer hasn't decoded yet is DEFERRED, not dropped. Dropping it would
    //skip a track silently and — worse — leave the playlist's cursor past it, so a slow
    //fetch would permanently remove a song from the rotation. Retried each tick until the
    //scheduler moves on of its own accord.
    var buf = p.resolve ? p.resolve(op.assetId) : null;
    if(!buf){
      L.pending[op.slot] = op;
      //ASK FOR IT. Only the lookahead track is ever prefetched by the scheduler, so the track
      //that is due NOW — the first one after entering a region, or any whose lookahead was
      //skipped — was deferred and never requested: the bed stayed silent for good on any host
      //that streams on demand (the editor decodes every clip up front, which hid this).
      if(p.prefetch) p.prefetch(op.assetId);
      return;
    }
    delete L.pending[op.slot];
    this._start(L, op, buf);
  };

  PlaylistHost.prototype._start = function(L, op, buf){
    var p = this.ports;
    //Reuse the slot's id if one is somehow still held (a play onto a live slot), so the pool
    //can't leak an id per track for the lifetime of the world.
    var id = L.voices[op.slot];
    if(id == null) id = p.allocId ? p.allocId() : null;
    if(id == null) return;                    //budget spent: stay silent rather than steal
    L.voices[op.slot] = id;
    L.desc[op.slot] = op;
    if(p.play) p.play(id, buf, {
      volume: this._volume(op), playbackRate: op.playbackRate, fadeInSec: op.fadeInSec,
      maskId: op.maskId, bedRadius: op.bedRadius, dry: op.dry,
      //A sequenced track must NOT loop — looping is what `mix` beds do. A track that looped
      //here would never reach its own end and the playlist would never advance.
      loop: false
    });
  };

  PlaylistHost.prototype._retryPending = function(L){
    for(var slot in L.pending){
      if(!L.pending.hasOwnProperty(slot)) continue;
      var op = L.pending[slot];
      var buf = this.ports.resolve ? this.ports.resolve(op.assetId) : null;
      if(!buf){
        //Still not here (a fetch that failed, or was dropped, would otherwise never be retried).
        //ensureAsset is idempotent while a load is in flight and negative-caches real failures.
        if(this.ports.prefetch) this.ports.prefetch(op.assetId);
        continue;
      }
      delete L.pending[slot];
      this._start(L, op, buf);
    }
  };

  R.PlaylistHost = PlaylistHost;

})(Echo.runtime);

if(typeof module !== 'undefined' && module.exports){
  module.exports = Echo.runtime;
}
