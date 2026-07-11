//runtime/adapters/three-adapter — the per-frame bridge from a scene to the Engine.
//
//Despite the name it is framework-AGNOSTIC and duck-typed: it accepts any "listener
//object" exposing a world position + orientation (a THREE.Camera, an A-Frame entity's
//object3D, or a plain {position, forward, up}), and any emitter manifest entries. It owns
//the per-frame loop:
//   1. push the listener pose into the Engine,
//   2. diff the streamer's in-range emitter set against what's live (spawn new / free gone),
//   3. resolve every live emitter into the frozen param snapshot and call engine.update().
//
//Coordinate convention (see emitters/Emitter header): the AudioListener sits at the ORIGIN
//carrying the world orientation, and emitters emit positions TRANSLATED to the listener but
//in world axes — so HRTF rotation is handled by the AudioListener and the adapter only
//tracks the listener's world position to translate against. No THREE import; if the object
//offers getWorldPosition/getWorldDirection we use them, otherwise we read fields directly.

Echo.runtime = Echo.runtime || {};
Echo.runtime.adapters = Echo.runtime.adapters || {};

(function(A){

  function SceneAdapter(opts){
    opts = opts || {};
    this.engine = opts.engine;
    this.streamer = opts.streamer || null;
    this.ecotope = opts.ecotope || null;
    this.envProvider = opts.envProvider || null; //(listenerPos) → {air, material, biome}
    var T = Echo.core.thread;
    this.maxSources = opts.maxSources || (this.engine && this.engine.pool ? this.engine.pool.capacity : 24);
    this.floats = new Float32Array(this.maxSources * T.FIELDS_PER_SOURCE);

    this.listenerPos = { x: 0, y: 0, z: 0 };
    this.live = Object.create(null);  //manifestId → { id (slot), emitter, entry }
    this.extraEmitters = [];          //hand-placed (echo-emitter) entries, positions live
    this.oneShots = [];               //ecotope transients: { id, emitter, age, ttl }
    this.freeIds = [];
    for(var i = this.maxSources - 1; i >= 0; i--) this.freeIds.push(i);

    //Baked acoustics (bake/probe-field): set explicitly, or picked up automatically from
    //the streamer once its manifest names one. _probeSample is the per-frame listener
    //fingerprint (reused, no GC); _roomT throttles reverb retunes to ~4 Hz.
    this.probeField = opts.probeField || null;
    this._probeSample = {};
    this._roomT = 1e9;
  }

  //--- emitter factory from a manifest entry ---------------------------------
  SceneAdapter.prototype.buildEmitter = function(entry){
    //Delegates to the shared emitter factory so the adapter, the physics Worker, and
    //soundscape.json load all reconstruct emitters identically. id is assigned by the
    //caller after build (sync() sets it from the slot), so force -1 here.
    var em = Echo.core.emitters.fromEntry(entry);
    em.id = -1;
    return em;
  };

  //--- listener pose (duck-typed) --------------------------------------------
  SceneAdapter.prototype.setListenerFromObject = function(obj){
    var pose = readPoseMatrix(obj);
    var pos = pose ? pose.pos : readWorldPos(obj);
    var fwd = pose ? pose.fwd : readForward(obj);
    var up  = pose ? pose.up  : readUp(obj);
    this.listenerPos = pos;
    this.engine.setListener({ x: 0, y: 0, z: 0 },
      { fx: fwd.x, fy: fwd.y, fz: fwd.z, ux: up.x, uy: up.y, uz: up.z });
  };

  //--- spawn/free diff against the active set --------------------------------
  SceneAdapter.prototype.sync = function(activeEntries){
    var nowSet = Object.create(null), i;
    for(i = 0; i < activeEntries.length; i++){
      var entry = activeEntries[i], key = entry.id;
      nowSet[key] = true;
      if(this.live[key]) continue;             //already live
      var id = this.freeIds.pop();
      if(id == null) continue;                 //voice budget exhausted
      var em = this.buildEmitter(entry); em.id = id;
      var buf = entry.assetId != null && this.streamer ? this.streamer.cache.get(entry.assetId) : null;
      if(entry.assetId != null && !buf){ this.freeIds.push(id); continue; } //asset still loading
      if(buf) this.engine.spawn(id, buf, { loop: !!entry.loop, playbackRate: entry.playbackRate || 1 });
      this.live[key] = { id: id, emitter: em, entry: entry };
    }
    //Free emitters that left the active set.
    for(var k in this.live){
      if(nowSet[k]) continue;
      this.engine.free(this.live[k].id);
      this.freeIds.push(this.live[k].id);
      delete this.live[k];
    }
  };

  //--- ecotope transients (optional) -----------------------------------------
  SceneAdapter.prototype.tickEcotope = function(dt, biome, assetResolver){
    if(!this.ecotope) return;
    this.ecotope.setLiveCount(this.oneShots.length);
    var spawns = this.ecotope.tick(dt, { biome: biome, listener: { position: this.listenerPos } });
    for(var s = 0; s < spawns.length; s++){
      var id = this.freeIds.pop(); if(id == null) break;
      var sp = spawns[s];
      var buf = assetResolver ? assetResolver(sp.assetId) : null;
      if(!buf){ this.freeIds.push(id); continue; }
      var EM = Echo.core.emitters;
      var em = new EM.PointEmitter({ id: id, position: sp.position, volume: sp.volume, playbackRate: sp.playbackRate, refDistance: 1 });
      this.engine.spawn(id, buf, { playbackRate: sp.playbackRate });
      this.oneShots.push({ id: id, emitter: em, age: 0, ttl: (buf.duration || 0.6) + 0.05 });
    }
  };

  //--- the frame -------------------------------------------------------------
  SceneAdapter.prototype.update = function(dt, listenerObj, opts){
    opts = opts || {};
    if(listenerObj) this.setListenerFromObject(listenerObj);
    var env = this.envProvider ? this.envProvider(this.listenerPos) : { air: Echo.core.medium.DEFAULTS };

    var active = this.streamer ? this.streamer.update(this.listenerPos) : [];
    if(opts.emitters) active = active.concat(opts.emitters);
    if(this.extraEmitters.length) active = active.concat(this.extraEmitters);
    this.sync(active);

    if(this.ecotope) this.tickEcotope(dt, env.biome, opts.ecotopeAsset);

    //Baked acoustics: adopt the streamer's probe field when it lands, then sample the
    //listener's acoustic fingerprint once per frame. The reverb bus retunes at ~4 Hz
    //(setRoom self-guards small drifts); per-source occlusion applies every frame below.
    var PF = Echo.core.bake && Echo.core.bake.probeField;
    if(!this.probeField && this.streamer && this.streamer.probeField) this.probeField = this.streamer.probeField;
    var probe = null;
    if(PF && this.probeField){
      probe = PF.sampleAt(this.probeField, this.listenerPos, this._probeSample);
      this._roomT += dt;
      if(this.engine.setRoom && this._roomT > 0.25){
        this._roomT = 0;
        this._roomBands = this._roomBands || {};
        this._roomBands.low = probe.rt60Low; this._roomBands.mid = probe.rt60Mid; this._roomBands.high = probe.rt60High;
        this.engine.setRoom(this._roomBands, probe.preDelay, probe.reverbGain, probe.echoDensity);
      }
    }

    //Resolve every live emitter + one-shot into its slot; age out finished one-shots.
    var num = 0, T = Echo.core.thread, fps = T.FIELDS_PER_SOURCE, listener = { position: this.listenerPos };
    for(var k in this.live){
      var L = this.live[k];
      //Refresh position from the (possibly moving) entry each frame — static manifest
      //emitters are unchanged; hand-placed/attached entries track their entity.
      if(L.entry && L.entry.position && L.emitter.position){
        L.emitter.position.x = L.entry.position[0];
        L.emitter.position.y = L.entry.position[1];
        L.emitter.position.z = L.entry.position[2];
      }
      L.emitter.toSlot(this.floats, L.id * fps, listener, env);
      if(probe) this._applyProbe(L.id * fps, probe);
      if(L.id + 1 > num) num = L.id + 1;
    }
    var kept = [];
    for(var i = 0; i < this.oneShots.length; i++){
      var o = this.oneShots[i]; o.age += dt;
      if(o.age >= o.ttl){ this.engine.free(o.id); this.freeIds.push(o.id); continue; }
      o.emitter.toSlot(this.floats, o.id * fps, listener, env);
      if(probe) this._applyProbe(o.id * fps, probe);
      if(o.id + 1 > num) num = o.id + 1;
      kept.push(o);
    }
    this.oneShots = kept;

    this.engine.update(this.floats, num);
    return num;
  };

  //Fold baked occlusion + room wetness into one resolved slot. The source's EFFECTIVE
  //world position is read back off the slot (listener-local + listener) — kind-agnostic:
  //a line emitter's closest point comes out right, and a head-locked (listener-attached)
  //source sits AT the listener, so its Δ-occlusion is naturally 0 (no self-muffling).
  SceneAdapter.prototype._applyProbe = function(base, probe){
    var T = Echo.core.thread, F = T.FIELD, PF = Echo.core.bake.probeField;
    if(!this.floats[base + F.flags]) return;   //slot inactive (e.g. pointless line skeleton)
    var s = this._srcScratch || (this._srcScratch = { x: 0, y: 0, z: 0 });
    s.x = this.floats[base + F.posX] + this.listenerPos.x;
    s.y = this.floats[base + F.posY] + this.listenerPos.y;
    s.z = this.floats[base + F.posZ] + this.listenerPos.z;
    PF.applySlot(this.floats, base,
      PF.occlusionDelta(this.probeField, probe, s, this._occScratch || (this._occScratch = {})), probe);
  };

  //--- duck-typed pose readers ----------------------------------------------
  //Real THREE/A-Frame objects: read the pose straight off matrixWorld. This sidesteps two
  //getWorld*() traps — they require a THREE.Vector3 target (a plain {x,y,z} throws), and
  //Object3D.getWorldDirection returns +Z while cameras/A-Frame entities FACE −Z (only
  //THREE.Camera overrides it) — and it yields the true rotation-aware up vector, which
  //Object3D.up (the static lookAt hint) is not. Column-major basis: X=[0,1,2],
  //Y(up)=[4,5,6], Z=[8,9,10], position=[12,13,14]; forward = −Z basis.
  function readPoseMatrix(obj){
    if(!(obj && obj.matrixWorld && obj.matrixWorld.elements)) return null;
    if(typeof obj.updateWorldMatrix === 'function') obj.updateWorldMatrix(true, false);
    var m = obj.matrixWorld.elements;
    return {
      pos: { x: m[12], y: m[13], z: m[14] },
      fwd: norm({ x: -m[8], y: -m[9], z: -m[10] }),
      up:  norm({ x: m[4], y: m[5], z: m[6] })
    };
  }
  //Plain-object fallbacks ({position, forward, up} duck listeners, e.g. tests).
  function readWorldPos(obj){
    if(!obj) return { x: 0, y: 0, z: 0 };
    if(obj.position) return { x: obj.position.x, y: obj.position.y, z: obj.position.z };
    return { x: obj.x || 0, y: obj.y || 0, z: obj.z || 0 };
  }
  function readForward(obj){
    if(obj && obj.forward) return norm(obj.forward);
    return { x: 0, y: 0, z: -1 };
  }
  function readUp(obj){
    if(obj && obj.up) return norm({ x: obj.up.x, y: obj.up.y, z: obj.up.z });
    return { x: 0, y: 1, z: 0 };
  }
  function norm(v){ var m = Math.sqrt(v.x * v.x + v.y * v.y + v.z * v.z) || 1; return { x: v.x / m, y: v.y / m, z: v.z / m }; }

  A.SceneAdapter = SceneAdapter;
})(Echo.runtime.adapters);

if(typeof module !== 'undefined' && module.exports){
  module.exports = Echo.runtime.adapters;
}
