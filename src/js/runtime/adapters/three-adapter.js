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
    //Pairwise line-of-sight (core/los). The baked field only knows per-probe ENCLOSURE, so a
    //hill or a lone wall between listener and source registers as nothing; these give the
    //"what's between us" answer the bake structurally cannot. Both optional — absent, the
    //behaviour is exactly the pre-LoS behaviour.
    this.heightAt = opts.heightAt || null;       //(x,z) → y terrain sampler
    this.losBoxes = opts.losBoxes || null;       //[{x,y,z,sx,sy,sz,yaw}] acoustic boxes
    this.losSamples = opts.losSamples || 24;
    //Painted soundscape masks (core/masks). AreaEmitter carries only a maskId; the HOST owns
    //the mask set and injects the sampler, because functions can't cross a thread boundary.
    this.maskSet = opts.maskSet || null;
    var T = Echo.core.thread;
    this.maxSources = opts.maxSources || (this.engine && this.engine.pool ? this.engine.pool.capacity : 24);
    this.floats = new Float32Array(this.maxSources * T.FIELDS_PER_SOURCE);

    this.listenerPos = { x: 0, y: 0, z: 0 };
    this.live = Object.create(null);  //manifestId → { id (slot), emitter, entry }
    this.extraEmitters = [];          //hand-placed (echo-emitter) entries, positions live
    this.oneShots = [];               //ecotope transients: { id, emitter, age, ttl }
    this.playlistVoices = [];         //sequenced-bed voices: { id, assetId, emitter }
    this.freeIds = [];
    for(var i = this.maxSources - 1; i >= 0; i--) this.freeIds.push(i);

    //Baked acoustics (bake/probe-field): set explicitly, or picked up automatically from
    //the streamer once its manifest names one. _probeSample is the per-frame listener
    //fingerprint (reused, no GC); _roomT throttles reverb retunes to ~4 Hz.
    this.probeField = opts.probeField || null;
    this._probeSample = {};
    this._roomT = 1e9;
  }

  //Is pairwise line-of-sight available? It needs NO BAKE — that is the whole point, since a
  //hill occludes whether or not anyone has pressed Bake — so it gates the per-source fold
  //independently of the probe field.
  SceneAdapter.prototype._losActive = function(){
    return !!(Echo.core.los && (this.heightAt || (this.losBoxes && this.losBoxes.length)));
  };

  //--- emitter factory from a manifest entry ---------------------------------
  //A clip's authored loudness (assets[].gain, linear; 1 when unstated). Songs and scattered
  //one-shots never pass through buildEmitter, so their hosts ask for it through a port.
  SceneAdapter.prototype._assetGain = function(assetId){
    var R = Echo.runtime && Echo.runtime.streaming;
    if(!R || !R.assetVolume || !this.streamer || !this.streamer.assetIndex) return 1;
    return R.assetVolume({ assetId: assetId }, this.streamer.assetIndex());
  };

  SceneAdapter.prototype.buildEmitter = function(entry){
    //Delegates to the shared emitter factory so the adapter, the physics Worker, and
    //soundscape.json load all reconstruct emitters identically. id is assigned by the
    //caller after build (sync() sets it from the slot), so force -1 here.
    var em = Echo.core.emitters.fromEntry(entry);
    em.id = -1;
    //Fold the clip's authored loudness (assets[].gain) into the emitter volume. Done here
    //rather than in sync() so it survives every later re-resolve, and via the shared helper
    //so the editor's audition folds it identically.
    var R = Echo.runtime && Echo.runtime.streaming;
    if(R && R.assetVolume && this.streamer && this.streamer.assetIndex){
      em.volume = R.assetVolume(entry, this.streamer.assetIndex());
    }
    //Bind the mask sampler onto area emitters — without it AreaEmitter.toSlot marks the slot
    //inactive and the bed is silent (which is what every area emitter did before this).
    this._bindMask(em);
    return em;
  };

  //Mask set for painted regions; picked up from the streamer once its manifest names one.
  SceneAdapter.prototype.setMasks = function(set){ this.maskSet = set || null; return this; };
  SceneAdapter.prototype._bindMask = function(em){
    if(!em || em.kind !== 'area') return em;
    var MK = Echo.core.masks;
    var set = this.maskSet || (this.streamer && this.streamer.masks) || null;
    if(MK && set) em.sampler = MK.makeSampler(set);
    return em;
  };

  //--- listener pose (duck-typed) --------------------------------------------
  SceneAdapter.prototype.setListenerFromObject = function(obj){
    var pose = readPoseMatrix(obj);
    var pos = pose ? pose.pos : readWorldPos(obj);
    var fwd = pose ? pose.fwd : readForward(obj);
    var up  = pose ? pose.up  : readUp(obj);
    this.listenerPos = pos;
    //Kept, not just forwarded. Anything head-relative needs to know which way the head is
    //pointing — wind on the ears is the obvious one, and it is not derivable from the pose
    //the Engine was handed because that is expressed in the listener's own frame.
    this.listenerFwd = fwd;
    this.listenerUp = up;
    this.listenerOrient = { fx: fwd.x, fy: fwd.y, fz: fwd.z, ux: up.x, uy: up.y, uz: up.z };
    this.engine.setListener({ x: 0, y: 0, z: 0 }, this.listenerOrient);
  };

  //Start (or restart) the audio for one entry on slot `id`. Returns false only when the clip
  //has not finished loading, which is the caller's signal to hand the slot back and try again
  //on a later sync. Factored out because it is needed in TWO places now — a first spawn and a
  //re-spawn after the engine reclaimed the voice — and those must not drift apart.
  SceneAdapter.prototype._startVoice = function(id, entry){
    //`entry.buffer` is an AudioBuffer the caller made itself, with no asset and no manifest —
    //the one-shot twin of `textureDesc` below. A creak has no recording to name because it is
    //synthesised at load from the tree's own height.
    var buf = entry.buffer ||
      ((entry.assetId != null && this.streamer) ? this.streamer.cache.get(entry.assetId) : null);
    if(entry.assetId != null && !buf) return false;
    //Endless audio: `synth` asks for the clip to be re-synthesised rather than looped. The
    //descriptor is fetched lazily, so the first pass through here usually has none — the
    //bed loops until it lands, and the next sync() that re-spawns it picks up the texture.
    //Looping meanwhile is the right failure; silence would not be.
    //An entry may carry its descriptor INLINE rather than naming one in the manifest. That is
    //how a DERIVED source works — the wind layer builds a descriptor from the wind field and
    //the surface under it, and there is no asset to name because there is no recording. The
    //object is shared by reference on purpose: TextureStats' generator re-reads it every
    //block, so the owner retunes a running voice by writing into the same descriptor.
    var tex = entry.textureDesc ||
      ((entry.synth && this.streamer && this.streamer.texture)
        ? this.streamer.texture(entry.assetId, entry.synth) : null);
    if(tex && this.engine.spawnTexture){
      this.engine.spawnTexture(id, tex, { buffer: buf, playbackRate: entry.playbackRate || 1 });
    }
    else if(buf) this.engine.spawn(id, buf, { loop: !!entry.loop, playbackRate: entry.playbackRate || 1 });
    return true;
  };

  //The author changed a live entry (volume, distances …): rebuild its emitter from it and leave the
  //voice playing. Position needs no call, update() re-reads it every frame.
  SceneAdapter.prototype.refresh = function(entry){
    var L = this.live[entry.id];
    if(!L) return;                       //not live yet: it will be built from the entry as it is
    var em = this.buildEmitter(entry);
    em.id = L.id;
    L.emitter = em; L.entry = entry;
  };

  //_startVoice, if the source is loud enough to have a voice (Engine.admits). Refused, it stays live
  //and silent, its slot still resolved, and is asked about again each frame. Its gain is the slot's:
  //last frame's, or for a new entry the one sync() has just resolved. False only while loading.
  SceneAdapter.prototype._startIfHeard = function(id, entry){
    var E = this.engine, T = Echo.core.thread, b = id * T.FIELDS_PER_SOURCE;
    var gain = this.floats[b + T.FIELD.gain], dry = !!(this.floats[b + T.FIELD.flags] & T.FLAG_DRY);
    if(E.admits && !E.admits(gain, dry, entry.textureDesc)) return true;
    if(!this._startVoice(id, entry)) return false;
    //Ranked at its real level at once; at 0 the next newcomer in this same pass would evict it.
    var v = E.pool && E.pool.get && E.pool.get(id);
    if(v){ v._lastGain = gain; v._dry = dry; }
    return true;
  };

  //--- spawn/free diff against the active set --------------------------------
  SceneAdapter.prototype.sync = function(activeEntries, env){
    var nowSet = Object.create(null), i;
    for(i = 0; i < activeEntries.length; i++){
      var entry = activeEntries[i], key = entry.id;
      nowSet[key] = true;
      var L = this.live[key];
      if(L){
        //Already live — but the ENGINE may have taken its voice away underneath us. An
        //AreaEmitter whose coverage falls to zero marks its slot INACTIVE, and Engine.update
        //frees any voice whose slot is inactive. Both halves are right on their own (a bed
        //you are not standing in must not hold one of 24 voices), but nothing gave the voice
        //back: walking out of a painted region and back in left it silent for the rest of the
        //session, because this branch only ever asked whether the ENTRY was live, never
        //whether it still had a voice. Same for a source that simply ended, or was stolen.
        var hasV = this.engine.hasVoice ? this.engine.hasVoice(L.id) : (this.engine.pool && this.engine.pool.get && this.engine.pool.get(L.id));
        if(this.engine.pool && !hasV){
          this._startIfHeard(L.id, L.entry || entry);
        }
        continue;
      }
      var id = this.freeIds.pop();
      if(id == null) continue;                 //voice budget exhausted
      var em = this.buildEmitter(entry); em.id = id;
      if(this._los) Echo.core.los.forget(this._los, id);   //a new voice on this slot: no inherited occlusion
      em.toSlot(this.floats, id * Echo.core.thread.FIELDS_PER_SOURCE,
                { position: this.listenerPos, orient: this.listenerOrient }, env);
      if(!this._startIfHeard(id, entry)){
        this.floats[id * Echo.core.thread.FIELDS_PER_SOURCE + Echo.core.thread.FIELD.flags] = 0;
        this.freeIds.push(id); continue; } //asset still loading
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
  //`env` is the frame's environment/condition context. It used to be just the biome string,
  //which is why pools tagged timeOfDay/weather fired unconditionally — nothing ever supplied
  //those values. A bare string is still accepted so existing callers keep working.
  //DELEGATES to runtime/EcotopeHost — the same glue the editor's audition runs, so scatter
  //behaves identically whether you're authoring it or shipping it. This used to be a second,
  //adapter-only implementation, which is why interval/jitter settings were inaudible in the
  //editor (it drives ThreadedEngine, never this adapter).
  SceneAdapter.prototype.tickEcotope = function(dt, env, assetResolver){
    if(!this.ecotope) return;
    //Same ground the line of sight reads, so a spawn is never buried in it.
    if(!this.ecotope.heightAt && this.heightAt) this.ecotope.heightAt = this.heightAt;
    var self = this, EM = Echo.core.emitters;
    if(!this._ecoHost){
      this._ecoHost = new Echo.runtime.EcotopeHost({
        engine: this.ecotope,
        ports: {
          allocId:   function(){ var id = self.freeIds.pop(); return id == null ? null : id; },
          releaseId: function(id){ self.freeIds.push(id); },
          spawn:     function(id, buf, o){ self.engine.spawn(id, buf, { playbackRate: o.playbackRate }); },
          free:      function(id){ self.engine.free(id); },
          resolve:   function(assetId){ return self._ecoResolve ? self._ecoResolve(assetId) : null; },
          gainOf:    function(assetId){ return self._assetGain(assetId); },
          //oneShots stays the adapter's own list (update() resolves each into a slot), so
          //the emitter objects are rebuilt here from the host's live records.
          publish:   function(liveList){
            var out = [];
            for(var i = 0; i < liveList.length; i++){
              var o = liveList[i];
              if(!o.emitter){
                o.emitter = new EM.PointEmitter({ id: o.id, position: o.position,
                  volume: o.volume, playbackRate: o.playbackRate,
                  refDistance: o.refDistance != null ? o.refDistance : 1,
                  maxDistance: o.maxDistance, distanceModel: o.distanceModel });
              }
              out.push(o);
            }
            self.oneShots = out;
          }
        }
      });
    }
    this._ecoResolve = assetResolver;
    var ctx = (typeof env === 'string' || env == null) ? { biome: env || null } : env;
    this._ecoHost.tick(dt, ctx, this.listenerPos);
  };

  //Sequenced beds (music / radio). Lazily built from the streamer's manifest, and DELEGATES
  //to runtime/PlaylistHost — the same glue ThreadedEngine runs, so a playlist behaves
  //identically whether you are authoring it or shipping it. Writing this glue adapter-side
  //only is exactly how ecotope scatter ended up inaudible in the editor.
  SceneAdapter.prototype.tickPlaylists = function(dt, env){
    var self = this, MK = Echo.core.masks, EM = Echo.core.emitters;
    if(!this._playlistHost){
      var entries = this.streamer ? this.streamer.playlists() : [];
      if(!entries.length) return;
      this._playlistHost = new Echo.runtime.PlaylistHost({
        ports: {
          allocId:   function(){ var id = self.freeIds.pop(); return id == null ? null : id; },
          releaseId: function(id){ self.freeIds.push(id); },
          play:      function(id, buf, o){ self.engine.spawn(id, buf, { playbackRate: o.playbackRate, fadeInSec: o.fadeInSec, loop: false }); },
          release:   function(id, fade){ self.engine.free(id, fade); },
          //playlistVoices is the adapter's own list, resolved into slots by update() —
          //the same shape oneShots takes for ecotope. WITHOUT THIS the voices have no
          //parameter slot, Engine.update frees them after the 0.25 s spawn grace, and the
          //music plays for an instant and stops. See PlaylistHost's header.
          publish: function(liveList){
            var out = [];
            for(var i = 0; i < liveList.length; i++){
              var v = liveList[i];
              var rec = self._plRecs && self._plRecs[v.id];
              //Rebuild only when the voice is new or now playing a different track — an
              //AreaEmitter holds the mask sampler binding, and rebuilding one per frame
              //would rebind it 60 times a second for nothing.
              if(!rec || rec.assetId !== v.assetId){
                var em = new EM.AreaEmitter({ id: v.id, maskId: v.maskId, bedRadius: v.bedRadius,
                                              dry: v.dry, volume: v.volume });
                self._bindMask(em);
                rec = { id: v.id, assetId: v.assetId, emitter: em };
              }
              rec.emitter.id = v.id;
              out.push(rec);
            }
            var byId = Object.create(null);
            for(var j = 0; j < out.length; j++) byId[out[j].id] = out[j];
            self._plRecs = byId;
            self.playlistVoices = out;
          },
          resolve:   function(assetId){ return self.streamer ? self.streamer.cache.get(assetId) : null; },
          gainOf:    function(assetId){ return self._assetGain(assetId); },
          prefetch:  function(assetId){ if(self.streamer) self.streamer.ensureAsset(assetId); },
          coverageAt: function(maskId){
            var set = self.maskSet || (self.streamer && self.streamer.masks);
            return (set && MK) ? MK.sampleAt(set, maskId, self.listenerPos.x, self.listenerPos.z) : 0;
          },
          durationOf: function(assetId){
            var b = self.streamer ? self.streamer.cache.get(assetId) : null;
            return b && b.duration ? b.duration : 0;
          }
        }
      });
      this._playlistHost.setPlaylists(entries);
    }
    this._playlistHost.tick(dt, env);
  };

  //--- the medium ------------------------------------------------------------
  //A global PERCEPT laid over every resolved slot after occlusion — the underwater preset
  //(medium/underwater.js) is the case it exists for. ThreadedEngine/PhysicsResolver have had
  //this all along; the main-thread adapter (what echo-soundscape runs) never applied it, so a
  //host calling setMedium on it got nothing. `preset` is a preset object or its name on
  //Echo.core.medium ('UNDERWATER'); null clears to air. `amount` 0..1 crossfades.
  SceneAdapter.prototype.setMedium = function(preset, amount){
    var MED = Echo.core.medium;
    if(typeof preset === 'string') preset = MED ? MED[preset] : null;
    var a = +amount;
    a = (a === a) ? (a < 0 ? 0 : (a > 1 ? 1 : a)) : 1;
    this._medium = (preset && a > 0.001) ? preset : null;
    this._mediumAmount = a;
    return this;
  };

  SceneAdapter.prototype._applyMedium = function(base){
    var MED = Echo.core.medium, F = Echo.core.thread.FIELD;
    if(!this._medium || !MED || !MED.applySlot || !this.floats[base + F.flags]) return;
    MED.applySlot(this.floats, base, this._medium, this._mediumAmount);
  };

  //--- isolating a sound (debugging by ear) ------------------------------------
  //"Something is clicking — what is it?" Mute or solo live voices by any piece of their id
  //('wind:', 'water:w:trickle', 'creak', 'surf'…), case-insensitive. Applied after every other
  //gain, so a muted voice keeps its place and comes straight back. isolate(null) clears it.
  //  spec: { mute: [strings], solo: [strings] } — solo wins: with any solo, only matches play.
  SceneAdapter.prototype.isolate = function(spec){
    function list(v){ return (v == null ? [] : [].concat(v)).map(function(x){ return String(x).toLowerCase(); }).filter(Boolean); }
    var mute = list(spec && spec.mute), solo = list(spec && spec.solo);
    this._isolate = (mute.length || solo.length) ? { mute: mute, solo: solo } : null;
    return this._isolate;
  };
  SceneAdapter.prototype._isolated = function(id){
    var I = this._isolate, s = String(id).toLowerCase(), i;
    if(I.solo.length){
      for(i = 0; i < I.solo.length; i++) if(s.indexOf(I.solo[i]) >= 0) return false;
      return true;
    }
    for(i = 0; i < I.mute.length; i++) if(s.indexOf(I.mute[i]) >= 0) return true;
    return false;
  };

  //Every live voice as the ear hears it THIS frame, loudest first: id, what plays it (recipe or
  //asset), the resolved gain in dB (distance × occlusion × medium × volume — what actually
  //reaches the panner), distance, and whether it is muted by isolate().
  SceneAdapter.prototype.who = function(limit){
    var T = Echo.core.thread, F = T.FIELD, fps = T.FIELDS_PER_SOURCE, out = [], k;
    var bank = this.engine && this.engine.bank;
    for(k in this.live){
      var L = this.live[k], b = L.id * fps, e = L.entry || {}, td = e.textureDesc;
      var g = this.floats[b + F.gain], x = this.floats[b + F.posX], y = this.floats[b + F.posY], z = this.floats[b + F.posZ];
      var what = td ? ((td.model || 'WindRecipe') + ':' + ((td.recipe && td.recipe.id) || td.kind) + (td.cls ? ' (' + td.cls + ')' : ''))
                    : (e.buffer ? 'one-shot' : (e.assetId != null ? 'asset ' + e.assetId : '?'));
      var rec = bank && bank.records ? bank.records[L.id] : null;
      out.push({ id: k, what: what, dB: g > 0 ? +(20 * Math.log10(g)).toFixed(1) : -Infinity,
                 dist: +Math.sqrt(x * x + y * y + z * z).toFixed(1),
                 voice: rec ? (rec.rendered ? (rec.direct >= 0 ? 'bank·direct' : 'bank') : 'virtual') : (this.engine.pool && this.engine.pool.get(L.id) ? 'node' : '—'),
                 muted: !!(this._isolate && this._isolated(k)) });
    }
    out.sort(function(a, b){ return b.dB - a.dB; });
    return limit > 0 ? out.slice(0, limit) : out;
  };

  //--- the frame -------------------------------------------------------------
  SceneAdapter.prototype.update = function(dt, listenerObj, opts){
    opts = opts || {};
    //The frame's clock, for what eases over time (line of sight).
    this._dt = dt > 0 ? (dt > 0.25 ? 0.25 : dt) : 0.016;
    this._clock = (this._clock || 0) + this._dt;
    if(listenerObj) this.setListenerFromObject(listenerObj);
    var env = this.envProvider ? this.envProvider(this.listenerPos) : { air: Echo.core.medium.DEFAULTS };

    //env doubles as the condition context: emitters whose authored condition doesn't match
    //the current time/weather/biome never enter the active set (and so fade out, not click).
    var active = this.streamer ? this.streamer.update(this.listenerPos, env, this.extraEmitters) : [];
    if(opts.emitters) active = active.concat(opts.emitters);
    if(this.extraEmitters.length) active = active.concat(this.extraEmitters);
    this.sync(active, env);

    if(this.ecotope) this.tickEcotope(dt, env, opts.ecotopeAsset);
    this.tickPlaylists(dt, env);

    //Baked acoustics: adopt the streamer's probe field when it lands, then sample the
    //listener's acoustic fingerprint once per frame. The reverb bus retunes at ~4 Hz
    //(setRoom self-guards small drifts); per-source occlusion applies every frame below.
    var PF = Echo.core.bake && Echo.core.bake.probeField;
    if(!this.probeField && this.streamer && this.streamer.probeField) this.probeField = this.streamer.probeField;
    var probe = null;
    if(PF && this.probeField){
      probe = PF.sampleAt(this.probeField, this.listenerPos, this._probeSample);
      //Hand the room's dominant open direction to the emitters — AreaEmitter aims its bed
      //along it so a forest heard from a cave comes from the cave mouth.
      var av = this._arrival || (this._arrival = { x: 0, y: 0, z: 0 });
      av.x = probe.arrivalX; av.y = probe.arrivalY; av.z = probe.arrivalZ;
      env.arrival = av;
      this._roomT += dt;
      if(this.engine.setRoom && this._roomT > 0.25){
        this._roomT = 0;
        this._roomBands = this._roomBands || {};
        this._roomBands.low = probe.rt60Low; this._roomBands.mid = probe.rt60Mid; this._roomBands.high = probe.rt60High;
        this.engine.setRoom(this._roomBands, probe.preDelay, probe.reverbGain, probe.echoDensity);
      }
    }

    //Resolve every live emitter + one-shot into its slot; age out finished one-shots.
    var num = 0, T = Echo.core.thread, fps = T.FIELDS_PER_SOURCE, listener = { position: this.listenerPos, orient: this.listenerOrient };
    for(var k in this.live){
      var L = this.live[k];
      //Refresh position from the (possibly moving) entry each frame — static manifest
      //emitters are unchanged; hand-placed/attached entries track their entity.
      //
      //⚠ TWO ENTRY SHAPES ARE IN THE WILD and Emitter.fromEntry's vec() treats them
      //OPPOSITELY, so this has to as well:
      //  array [x,y,z] (soundscape.json, echo-emitter) — vec() COPIED it into a new {x,y,z},
      //    so the copy has to be re-read from the entry every frame or the source never moves.
      //  object {x,y,z} (WindLayer and its creaks) — vec() kept the SAME object, so the
      //    emitter's position IS the entry's, and WindLayer pans a voice by writing into it.
      //Indexing [0]/[1]/[2] into the object form wrote `undefined` straight into the live
      //emitter (and, being the same object, destroyed the entry's copy too), which is a NaN
      //distance, a NaN gain, and an AudioParam throw on the first frame a wind voice was live
      //— on the first world that ever mounted echo-soundscape and the wind layer together.
      //
      //IDENTITY IS THE TEST, not the shape: if they are already the same object there is
      //nothing to copy, and copying is exactly what breaks it.
      var ep = L.entry && L.entry.position, P = L.emitter.position;
      if(ep && P && ep !== P){
        if(Array.isArray(ep)){ P.x = ep[0]; P.y = ep[1]; P.z = ep[2]; }
        else { P.x = ep.x; P.y = ep.y; P.z = ep.z; }
      }
      //A line source's length is live too (WaterLayer glides a beach's as its bin regroups).
      if(L.entry && L.entry.sourceLength != null) L.emitter.sourceLength = L.entry.sourceLength;
      L.emitter.toSlot(this.floats, L.id * fps, listener, env);
      if(probe || this._losActive()) this._applyProbe(L.id * fps, probe);
      if(this._medium) this._applyMedium(L.id * fps);
      if(this._isolate && this._isolated(k)) this.floats[L.id * fps + T.FIELD.gain] = 0;
      if(L.id + 1 > num) num = L.id + 1;
    }
    //Ageing/freeing belongs to EcotopeHost (tickEcotope above already ran it this frame);
    //here we only resolve whatever is still live into its slot.
    for(var i = 0; i < this.oneShots.length; i++){
      var o = this.oneShots[i];
      if(!o.emitter) continue;
      o.emitter.toSlot(this.floats, o.id * fps, listener, env);
      if(probe || this._losActive()) this._applyProbe(o.id * fps, probe);
      if(this._medium) this._applyMedium(o.id * fps);
      if(o.id + 1 > num) num = o.id + 1;
    }
    //Sequenced beds. Same treatment: PlaylistHost owns starting and releasing them, this
    //only states each frame that the voice is still there and where in the world it sits —
    //which for an area bed means "scaled by the painted coverage under the listener".
    for(var pi = 0; pi < this.playlistVoices.length; pi++){
      var pv = this.playlistVoices[pi];
      if(!pv.emitter) continue;
      pv.emitter.toSlot(this.floats, pv.id * fps, listener, env);
      if(probe || this._losActive()) this._applyProbe(pv.id * fps, probe);
      if(this._medium) this._applyMedium(pv.id * fps);
      if(pv.id + 1 > num) num = pv.id + 1;
    }

    this.engine.update(this.floats, num);
    return num;
  };

  //Fold baked occlusion + room wetness into one resolved slot. The source's EFFECTIVE
  //world position is read back off the slot (listener-local + listener) — kind-agnostic:
  //a line emitter's closest point comes out right, and a head-locked (listener-attached)
  //source sits AT the listener, so its Δ-occlusion is naturally 0 (no self-muffling).
  SceneAdapter.prototype._applyProbe = function(base, probe){
    var T = Echo.core.thread, F = T.FIELD, PF = Echo.core.bake.probeField, LOS = Echo.core.los;
    if(!this.floats[base + F.flags]) return;   //slot inactive (e.g. pointless line skeleton)
    if(this.floats[base + F.flags] & T.FLAG_DRY) return; //dry: no room, no occlusion (cheap out)
    var s = this._srcScratch || (this._srcScratch = { x: 0, y: 0, z: 0 });
    s.x = this.floats[base + F.posX] + this.listenerPos.x;
    s.y = this.floats[base + F.posY] + this.listenerPos.y;
    s.z = this.floats[base + F.posZ] + this.listenerPos.z;
    var occ = PF.occlusionDelta(this.probeField, probe, s, this._occScratch || (this._occScratch = {}));
    //Terrain/object line of sight, folded per band on top of the Δ-enclosure answer.
    if(LOS && (this.heightAt || this.losBoxes)) LOS.applyBands(occ, this._losFor((base / T.FIELDS_PER_SOURCE) | 0, s));
    PF.applySlot(this.floats, base, occ, probe);
  };

  //Line of sight per source, cached at ~10 Hz and smoothed — see LineOfSight.track.
  SceneAdapter.prototype._losFor = function(id, s){
    return Echo.core.los.track(this._los || (this._los = Object.create(null)), id, this.listenerPos, s,
      { heightAt: this.heightAt, boxes: this.losBoxes, samples: this.losSamples }, this._clock || 0, this._dt);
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
