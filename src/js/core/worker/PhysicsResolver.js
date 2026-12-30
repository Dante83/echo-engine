//worker/PhysicsResolver — the per-frame "physics" pass, factored out of any thread.
//
//This is the producer half of the thread spine: given the current emitter set, the
//listener position, and the medium, it RESOLVES every emitter into the frozen param
//schema (gain/filter/position/cone …) and publishes one consistent snapshot. It is
//exactly the work the SceneAdapter does inline today on the main thread — lifted into a
//pure, framework-free class so it can run on a Worker (physics-worker.js) OR on the main
//thread as a fallback when threading is unavailable. The Worker is therefore an
//OPTIMISATION, not a requirement; the resolution logic is identical either way and is
//unit-testable with plain `node` (no Web Audio, no real Worker).
//
//Coordinate convention (see Emitter.js): the AudioListener sits at the origin carrying
//world ORIENTATION; emitters emit positions TRANSLATED by the listener position but kept
//in world axes, so for a placed source only the listener's POSITION matters: orientation is the
//main-thread AudioListener's job. The one exception is a head-locked source, whose offset is in
//the head's own axes and needs the orientation to become a world one (ListenerAttachedEmitter).

Echo.core = Echo.core || {};
Echo.core.worker = Echo.core.worker || {};

(function(W){

  function PhysicsResolver(opts){
    opts = opts || {};
    this.maxSources = opts.maxSources || 64;
    this.emitters = [];                                   //live Emitter instances
    this.listener = { position: { x: 0, y: 0, z: 0 } };
    this.env = opts.env || { air: (Echo.core.medium && Echo.core.medium.DEFAULTS) };
    this.medium = null;                                   //global percept preset (e.g. UNDERWATER)
    this.mediumAmount = 1;
  }

  //Accept either ready Emitter instances (anything exposing toSlot) or plain authoring
  //descriptors (the cross-thread form — functions don't survive structured clone), which
  //we rebuild via the shared factory so the Worker reconstructs them exactly as the
  //adapter would.
  PhysicsResolver.prototype.setEmitters = function(list){
    var EM = Echo.core.emitters, MK = Echo.core.masks, out = [];
    for(var i = 0; i < list.length; i++){
      var e = list[i];
      var em = (e && typeof e.toSlot === 'function') ? e : EM.fromEntry(e);
      //Painted-region beds: bind the sampler the descriptor could not carry (functions do
      //not structured-clone). Unbound area emitters stay silent by design.
      if(em && em.kind === 'area' && MK && this.maskSet) em.sampler = MK.makeSampler(this.maskSet);
      out.push(em);
    }
    this.emitters = out;
    return this;
  };

  //The painted mask set (core/masks.fromHeader output). Plain data — Uint8Array + POJOs — so
  //it structured-clones to the worker intact; only the SAMPLER has to be rebuilt this side.
  PhysicsResolver.prototype.setMasks = function(set){
    this.maskSet = set || null;
    //Rebind anything already live, or a mask arriving after the emitters would never attach.
    if(this.emitters && this.emitters.length) this.setEmitters(this.emitters);
    return this;
  };

  //One streamed mask tile. Masks are TILED and arrive over time, so the set posted at load is
  //only a header — without this the worker would keep sampling a set that never gains a
  //single tile and every painted bed would be silent on the threaded path specifically. (The
  //main-thread path shares the object and would have worked, which is exactly the kind of
  //"works in the editor, silent in the build" split worth spelling out.)
  PhysicsResolver.prototype.putMaskTile = function(maskId, tileIdx, pixels){
    var MK = Echo.core.masks;
    if(!this.maskSet || !MK) return this;
    MK.putTile(this.maskSet, maskId, tileIdx, pixels);
    return this;
  };

  PhysicsResolver.prototype.setListener = function(pose){
    //Accept {x,y,z}, [x,y,z], or {position:{...}} — be liberal about the producer side.
    var p = pose && pose.position ? pose.position : pose;
    if(Array.isArray(p)) p = { x: p[0], y: p[1], z: p[2] };
    if(p) this.listener.position = { x: p.x || 0, y: p.y || 0, z: p.z || 0 };
    if(pose && pose.orient) this.listener.orient = pose.orient;   //{fx,fy,fz,ux,uy,uz}; kept when absent
    return this;
  };

  PhysicsResolver.prototype.setEnv = function(env){ this.env = env || this.env; return this; };

  //A global medium PERCEPT applied to every slot AFTER per-emitter resolution — the
  //underwater preset (steep LPF, spatial collapse, wetter) is the canonical case. Pass
  //null to clear (back to air). `amount` 0..1 lets the host crossfade in/out.
  PhysicsResolver.prototype.setMedium = function(preset, amount){
    this.medium = preset || null;
    this.mediumAmount = amount == null ? 1 : amount;
    return this;
  };

  //Baked acoustic probe field (bake/probe-field.fromPacked output). The packed floats
  //structured-clone across the thread boundary intact, so the host posts the field once
  //and every subsequent resolve() folds per-source occlusion + room wetness in. After
  //each resolve() this.probeSample holds the LISTENER's fingerprint (rt60/preDelay/
  //reverbGain/…) for the host to drive the reverb bus with — the bus lives with the
  //AudioContext, never in this worker.
  PhysicsResolver.prototype.setProbeField = function(field){
    this.probeField = field || null;
    this.probeSample = null;
    return this;
  };

  //Pairwise line-of-sight inputs (core/los) — the "what's between us" answer the baked field
  //structurally cannot give: it stores per-probe ENCLOSURE, so a hill between two open-air
  //points reads as Δ0 and does nothing.
  //
  //NOTE `heightAt` is a FUNCTION and functions do not structured-clone. On the real worker
  //path the host must instead post a sampled height grid and hand in a closure over it (or
  //leave terrain LoS to the main thread); `boxes` are plain data and cross freely. This is
  //why the setter takes both separately.
  PhysicsResolver.prototype.setLineOfSight = function(opts){
    opts = opts || {};
    this.heightAt = typeof opts.heightAt === 'function' ? opts.heightAt : null;
    this.losBoxes = opts.boxes || null;
    this.losSamples = opts.samples || 24;
    return this;
  };

  //Resolve every emitter into `snapshot` (a SabSnapshot or LocalSnapshot — both expose a
  //flat `.floats` and the beginWrite/endWrite seqlock bracket). Slots with no emitter are
  //zeroed (flags=0 ⇒ inactive) so the consumer reclaims their voices. Returns the source
  //count the consumer should scan (== maxSources; slot index IS sourceId, per schema).
  PhysicsResolver.prototype.resolve = function(snapshot){
    var T = Echo.core.thread, fps = T.FIELDS_PER_SOURCE, flagIdx = T.FIELD.flags;
    var floats = snapshot.floats, max = this.maxSources, ems = this.emitters;

    var MED = Echo.core.medium, med = this.medium, amt = this.mediumAmount;
    //Baked acoustics: sample the listener's fingerprint once per resolve, then fold
    //per-source Δ-occlusion + room wetness into each slot (see bake/probe-field). The
    //source's effective world position is read back off the slot (listener-local +
    //listener), which handles line emitters' closest-point and keeps head-locked
    //sources naturally un-occluded (they sit at the listener → Δ = 0).
    var PF = Echo.core.bake && Echo.core.bake.probeField, pf = this.probeField, probe = null;
    var lp = this.listener.position, F = T.FIELD, src = this._srcScratch || (this._srcScratch = { x: 0, y: 0, z: 0 });
    if(PF && pf){
      probe = this.probeSample = PF.sampleAt(pf, lp, this.probeSample || {});
      //Room's dominant open direction, for AreaEmitter's bed aim (see its toSlot).
      var av = this._arrival || (this._arrival = { x: 0, y: 0, z: 0 });
      av.x = probe.arrivalX; av.y = probe.arrivalY; av.z = probe.arrivalZ;
      if(this.env) this.env.arrival = av;
    }

    //Wall clock for what eases over time (line of sight): resolve runs on the host's timer.
    var now = (typeof performance !== 'undefined' ? performance.now() : Date.now()) / 1000;
    var dt = this._lastResolve ? now - this._lastResolve : 0.016;
    this._lastResolve = now;
    if(dt > 0.25) dt = 0.25;

    snapshot.beginWrite();                                //→ odd seq (SAB); no-op (local)
    for(var s = 0; s < max; s++) floats[s * fps + flagIdx] = 0;   //mark all inactive
    for(var i = 0; i < ems.length; i++){
      var e = ems[i];
      if(e.id < 0 || e.id >= max) continue;              //out-of-range id ⇒ skip
      var base = e.id * fps;
      e.toSlot(floats, base, this.listener, this.env);
      //Line of sight needs NO bake, so this runs whenever either input is present.
      var LOS = Echo.core.los, losOn = LOS && (this.heightAt || (this.losBoxes && this.losBoxes.length));
      if((probe || losOn) && floats[base + flagIdx] && !(floats[base + flagIdx] & T.FLAG_DRY)){
        src.x = floats[base + F.posX] + lp.x; src.y = floats[base + F.posY] + lp.y; src.z = floats[base + F.posZ] + lp.z;
        var occ = PF.occlusionDelta(pf, probe, src, this._occScratch || (this._occScratch = {}));
        if(losOn){
          //Cached and smoothed per slot, exactly as SceneAdapter does (LineOfSight.track).
          LOS.applyBands(occ, LOS.track(this._los || (this._los = {}), e.id, lp, src,
            { heightAt: this.heightAt, boxes: this.losBoxes, samples: this.losSamples }, now, dt));
        }
        PF.applySlot(floats, base, occ, probe);
      }
      if(med && MED && MED.applySlot) MED.applySlot(floats, base, med, amt); //global percept
    }
    snapshot.endWrite(max);                               //→ even seq + publish count
    return max;
  };

  //Drain the discrete-event ring (spawn/free/trigger/listener/medium) into caller
  //handlers. Param STATE rides the seqlock above; this is for things that must not be
  //coalesced. handlers is keyed by opcode name: { spawnSource, freeSource, triggerOneshot,
  //setMedium, setListener }. Returns the number of events dispatched.
  PhysicsResolver.prototype.drainEvents = function(ring, handlers){
    var OP = Echo.core.thread.OP, n = 0;
    ring.drain(function(rec){
      n++;
      switch(rec[0]){
        case OP.SPAWN_SOURCE:    if(handlers.spawnSource)    handlers.spawnSource(rec[1], rec[2], rec[3]); break;
        case OP.FREE_SOURCE:     if(handlers.freeSource)     handlers.freeSource(rec[1]); break;
        case OP.TRIGGER_ONESHOT: if(handlers.triggerOneshot) handlers.triggerOneshot(rec[1], rec[2]); break;
        case OP.SET_MEDIUM:      if(handlers.setMedium)      handlers.setMedium(rec[1]); break;
        case OP.SET_LISTENER:    if(handlers.setListener)    handlers.setListener(rec); break;
        default: n--; break;                              //NOOP / unknown
      }
    });
    return n;
  };

  W.PhysicsResolver = PhysicsResolver;
})(Echo.core.worker);

if(typeof module !== 'undefined' && module.exports){
  module.exports = Echo.core.worker;
}
