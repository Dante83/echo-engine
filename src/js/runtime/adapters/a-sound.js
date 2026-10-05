//runtime/adapters/a-sound — A-Frame components: the deployed runtime surface.
//
//This is echo-engine "living above a-faraway-land": drop <a-scene echo-soundscape="src:…">
//into a world and it boots the AudioContext + Engine + SoundscapeStreamer + SceneAdapter,
//ties the listener to the active camera, and client-pulls + spatialises sound as the user
//moves. Entity-level <a-entity echo-emitter="…"> hand-places a source that tracks its
//object3D. No server, no SharedArrayBuffer required.
//
//a-faraway-land coupling is DUCK-TYPED and null-safe (the engine works standalone). Three
//reads, all optional, all off the same `comp.api`:
//
//  getMaterialMaskAt(x,z)  the painted splat under the listener -> material absorption + biome
//  getWind()               the mean wind state -> env.wind, which every wind GATE is judged on
//
//⚠ This header used to say getMaterialMaskAt was "currently a stub returning null". It has
//not been a stub for some time — it is a real splat-tile read with a resident-LOD cascade —
//and the stale sentence is why the wind read below took until now to be written at all.
//
//Guarded by `if(AFRAME)`, so the file is inert (registers nothing) under Node/headless.

Echo.runtime = Echo.runtime || {};
Echo.runtime.adapters = Echo.runtime.adapters || {};

(function(){
  if(typeof AFRAME === 'undefined') return; //headless / non-A-Frame: no-op

  var S = Echo.core.spatializer, MED = Echo.core.medium, ECO = Echo.core.ecotope,
      RA = Echo.runtime.adapters;

  //⚠ RESOLVED LAZILY, AND IT HAS TO BE. `runtime/streaming/SoundscapeStreamer.js` is the file
  //that creates `Echo.runtime.streaming`, and the concat order (make-combined.py) puts it
  //AFTER this one — so capturing it up here alongside the others binds `undefined`, and
  //`new RS.SoundscapeStreamer(...)` throws on the first world that mounts the component.
  //
  //Nothing caught it: the guard above returns before the capture under Node, so every
  //headless test loads this file and reaches none of it, and until now no world had ever
  //mounted `echo-soundscape` at all. `three-adapter.js:75` already does the lazy read for
  //exactly the same namespace; this is the same fix in the sibling file.
  function streaming(){ return (Echo.runtime && Echo.runtime.streaming) || null; }

  AFRAME.registerComponent('echo-soundscape', {
    schema: {
      src: { type: 'string', default: '' },           //soundscape.json manifest URL
      streamRadius: { type: 'number', default: 64 },
      maxVoices: { type: 'number', default: 24 },
      ecotope: { type: 'boolean', default: true },
      defaultBiome: { type: 'string', default: '' },
      terrainSelector: { type: 'string', default: '[land-terrain]' },
      masterGain: { type: 'number', default: 1 },
      //THE WIND LAYER. On by default: a world that mounts this component and stands in a
      //wind field should hear it without a second decision. `windGain` is the one knob —
      //the layer normalises its own internal balance, so this is "how loud is wind here".
      wind: { type: 'boolean', default: true },
      windGain: { type: 'number', default: 0.6 }
    },

    init: function(){
      var self = this, sceneEl = this.el.sceneEl;
      this.ready = false;

      var Ctx = window.AudioContext || window.webkitAudioContext;
      this.ctx = new Ctx();
      this.engine = S.Engine.create(this.ctx, { maxVoices: this.data.maxVoices, masterGain: this.data.masterGain });
      this.ecotope = this.data.ecotope ? new ECO.EcotopeEngine() : null;
      var RS = streaming();
      this.streamer = RS ? new RS.SoundscapeStreamer({ audioContext: this.ctx, streamRadius: this.data.streamRadius }) : null;
      this.adapter = new RA.SceneAdapter({
        engine: this.engine, streamer: this.streamer, ecotope: this.ecotope,
        maxSources: this.data.maxVoices, envProvider: this._envProvider.bind(this)
      });
      Echo.runtime.adapters._active = this; //let echo-emitter find us

      //Wind, if the sibling offers it and this build carries the layer. Both are optional and
      //both degrade to silence rather than to an error: echo runs standalone, and a-land
      //without a wind field answers an empty list.
      this.wind = (this.data.wind && Echo.runtime.WindLayer)
        ? new Echo.runtime.WindLayer({ adapter: this.adapter, gain: this.data.windGain })
        : null;

      //AudioContext needs a user gesture; resume on first interaction (and on enter-vr).
      var resume = function(){ if(self.ctx.state === 'suspended') self.ctx.resume(); };
      ['click', 'touchstart', 'keydown'].forEach(function(ev){
        window.addEventListener(ev, resume, { once: true, passive: true });
      });
      sceneEl.addEventListener('enter-vr', resume);

      if(this.data.src && !this.streamer){
        console.error('[echo] echo-soundscape: src given but runtime/streaming/SoundscapeStreamer.js ' +
                      'is not loaded — the manifest cannot be fetched. Add its script tag.');
        this.ready = true;   //still useful: echo-emitter, ecotope and the wind layer need no manifest
      } else if(this.data.src){
        this.streamer.load(this.data.src).then(function(m){
          self._applyManifest(m);
          self.ready = true;
          console.info('[echo] soundscape ready: ' + m.assets.length + ' assets, ' + m.emitters.length + ' emitters');
        })['catch'](function(err){ console.error('[echo] soundscape load failed:', err); });
      } else {
        this.ready = true; //manifest-less: echo-emitter / ecotope only
      }
    },

    //Register manifest-provided ecotope pools + material/biome overrides.
    _applyManifest: function(m){
      //materialAcoustics is the fuller per-material struct ({absorption, scattering,
      //transmission}) a-faraway-land has been exporting all along; materialAbsorption is the
      //absorption-only block older consumers read. Our own MATERIALS table already carries
      //scattering and transmission, so prefer the richer one and fall back per name.
      var rich = m.materialAcoustics || null;
      if(m.materialAbsorption || rich){
        var seen = {}, name;
        if(rich) for(name in rich){ MED.registerMaterial(name, rich[name]); seen[name] = 1; }
        if(m.materialAbsorption) for(name in m.materialAbsorption){
          if(!seen[name]) MED.registerMaterial(name, m.materialAbsorption[name]);
        }
      }
      var RS = streaming();
      this._biomeMap = m.biomeMap || (RS && RS.DEFAULT_BIOME_MAP) || null;
      if(this.ecotope && Array.isArray(m.ecotope)){
        this.ecotope.clear();
        for(var i = 0; i < m.ecotope.length; i++) this.ecotope.addPool(m.ecotope[i]);
      }
    },

    //The world situation the GAME owns and echo cannot derive: what time it is, the weather,
    //whether the player is underwater, wind speed. Conditions authored on emitters, ecotope
    //pools and music playlists are all evaluated against this. Call it whenever the value
    //changes (a day/night tick, a weather transition); until it is called, conditions on
    //those categories stay permissive — see core/conditions' null-context note.
    //
    //⚠ `wind` is METRES PER SECOND at the listener. From a-faraway-land that is
    //`ALand.core.WindField.state(t).speedMs`. See core/conditions/Conditions.js's header for
    //why an unlabelled speed here is worth this much comment.
    setContext: function(ctx){
      this._ctx = this._ctx || {};
      for(var k in ctx) if(ctx.hasOwnProperty(k)) this._ctx[k] = ctx[k];
      return this._ctx;
    },

    //env at the listener: medium air + (if terrain exposes it) material absorption + biome,
    //merged with whatever the host told us via setContext.
    _envProvider: function(listenerPos){
      var env = { air: MED.DEFAULTS, biome: this.data.defaultBiome || null };
      var api = this._terrainApi();
      if(api && typeof api.getMaterialMaskAt === 'function'){
        var weights = api.getMaterialMaskAt(listenerPos.x, listenerPos.z); //a-faraway-land Phase D
        if(weights){
          var names = Object.keys(weights), w = names.map(function(n){ return weights[n]; });
          env.material = MED.blend(names, w);
          var RS = streaming();
          if(RS && RS.biomeFromMaterial) env.biome = RS.biomeFromMaterial(weights, this._biomeMap) || env.biome;
        }
      }
      //THE WIND, read rather than waited for. Every wind gate in Conditions is judged on
      //env.wind, so a host that never calls setContext({wind}) has every one of them sitting
      //at a default forever — and nothing anywhere errors. Reading it here means a world only
      //has to MOUNT this component to have weather-aware sound.
      //
      //⚠ METRES PER SECOND, both ends. See ALand.core.WindField.state() and AmbienceLibrary's
      //WIND_UNIT — the unit was undefined on both sides once, and every gate fired wrong.
      //
      //⚠ null means UNKNOWN, not calm: a-land allocates its wind field lazily on the first
      //frame anything in the world sways, so before that there is no answer. Leaving env.wind
      //undefined keeps gates permissive, which is the documented contract; writing 0 would
      //silently mean "dead still" and mute every wind-gated sound at load.
      if(api && typeof api.getWind === 'function'){
        //Named `wind`, not `w`: `w` is already the weights array a few lines up, and `var` is
        //function-scoped in ES5, so reusing it would silently be the same binding.
        var wind = api.getWind();
        if(wind && typeof wind.speedMs === 'number'){
          env.wind = wind.speedMs;
          env.windDirDeg = wind.dirDeg;
          env.gustFactor = wind.gustFactor;
        }
      }
      //Host context merges LAST so an explicit setContext({biome:'cave'}) beats the biome
      //inferred from the painted ground — the game knows things the splat can't express.
      if(this._ctx) for(var k in this._ctx){
        if(this._ctx.hasOwnProperty(k) && this._ctx[k] != null) env[k] = this._ctx[k];
      }
      return env;
    },

    _terrainApi: function(){
      //Cache only a FOUND api. land-terrain may initialise after our first tick (A-Frame
      //components race init), so while it's missing we re-query — caching the null would
      //permanently disconnect material absorption + biome for the session.
      if(this._api) return this._api;
      var el = this.el.sceneEl.querySelector(this.data.terrainSelector);
      var comp = el && el.components && el.components['land-terrain'];
      this._api = (comp && comp.api) || null;
      return this._api;
    },

    //Asset resolver for ecotope one-shots (cached buffer, kick a fetch if missing).
    _ecotopeAsset: function(assetId){
      if(!this.streamer) return null;
      var buf = this.streamer.cache.get(assetId);
      if(!buf) this.streamer.ensureAsset(assetId);
      return buf;
    },

    //Wind is pulled, not pushed: a-land answers "what is audibly blowing around this point"
    //and the layer turns that into voices. Two different clocks on purpose — the SOURCE LIST
    //changes slowly (it is a world scan behind a movement gate) while the DESCRIPTORS are
    //rewritten every frame, because a gust arrives long before anything moves.
    _tickWind: function(dtMs){
      if(!this.wind) return;
      var api = this._terrainApi();
      if(!api || typeof api.getWindSourcesAt !== 'function') return;
      var p = this.adapter.listenerPos;
      //A world's own tuned recipes (its wind-recipes.json), merged over echo's defaults ONCE,
      //when a-land has them. The layer re-resolves recipes on every setSources/setEar, so the
      //very next call already plays the world's versions.
      var WRc = Echo.core.texture && Echo.core.texture.WindRecipe;
      if(WRc && typeof api.getWindRecipes === 'function'){
        var wr = api.getWindRecipes();
        if(wr && wr !== this._windRecipesSeen){ this._windRecipesSeen = wr; WRc.merge(wr); }
      }
      //How enclosed the head is, from the baked probes the adapter already sampled this frame.
      //No probe field → 0: open air, which is the right default for a world never baked.
      var pr = this.adapter.probeField ? this.adapter._probeSample : null;
      this.wind.setShelter(pr && pr.occMid > 0 ? pr.occMid : 0);
      this.wind.setSources(api.getWindSourcesAt(p.x, p.z));
      if(typeof api.getWind === 'function'){
        var st = api.getWind();
        //⚠ null is UNKNOWN, not calm — a-land builds its field lazily. Leaving the ear voice
        //unbuilt is right; building it at zero would be a silent voice holding a slot.
        //
        //⚠⚠ AND THE LOCAL WIND TOO, WHICH IS THE ONLY ONE THAT GUSTS. `getWind()` is the free
        //stream — the synoptic + diurnal mean, which moves by fractions of a percent over a
        //minute — while `getWindAt()` is the advected field at this point, sd ~22% with its
        //energy under half a Hz. The ear needs BOTH: the local one to breathe on, the free one
        //for the layer's level compression to divide by. Driving it from the mean alone is a
        //steady roar, which is exactly what it sounded like.
        var loc = typeof api.getWindAt === 'function' ? api.getWindAt(p.x, p.z) : null;
        if(st) this.wind.setEar(st, this.adapter.listenerFwd, loc && loc.speed >= 0 ? loc.speed : null);
      }
      this.wind.tick(dtMs);
      //The creak needs the audio clock (to know when a one-shot has finished) and the context
      //(to allocate its buffers), which is why it is a separate call rather than part of tick.
      this.wind.tickCreaks(this.ctx, (dtMs || 16) / 1000);
    },

    tick: function(time, dtMs){
      if(!this.ready) return;
      //Pass the THREE camera itself: its matrixWorld composes the entity AND camera
      //transforms, and the adapter's matrix pose reader handles the −Z-forward convention.
      //(The entity's object3D would also work, but misses any camera-local offset.)
      var cam = this.el.sceneEl.camera;
      this.adapter.update((dtMs || 16) / 1000, cam || null, { ecotopeAsset: this._ecotopeAsset.bind(this) });
      //AFTER the adapter's update, which is what sets listenerPos and listenerFwd. Before it
      //they are last frame's, and on the first frame they are the origin — which would spawn
      //every wind voice against a listener at 0,0,0 and then move it, audibly.
      this._tickWind(dtMs);
    },

    remove: function(){
      if(this.wind) this.wind.clear();
      if(this.engine) this.engine.freeAll();
      if(Echo.runtime.adapters._active === this) Echo.runtime.adapters._active = null;
    }
  });

  //Hand-placed emitter on an entity; its world position tracks the object3D each frame.
  AFRAME.registerComponent('echo-emitter', {
    schema: {
      assetId: { type: 'string', default: '' },
      kind: { type: 'string', default: 'point' },
      volume: { type: 'number', default: 1 },
      loop: { type: 'boolean', default: true },
      refDistance: { type: 'number', default: 1 },
      maxDistance: { type: 'number', default: 10000 }
    },

    init: function(){
      this._scene = Echo.runtime.adapters._active || null;
      if(!this._scene){ console.warn('[echo] echo-emitter needs an echo-soundscape on the scene'); return; }
      this._entry = {
        id: 'emitter-' + this.el.id + '-' + Math.random().toString(36).slice(2),
        kind: this.data.kind, assetId: this.data.assetId || null,
        volume: this.data.volume, loop: this.data.loop,
        refDistance: this.data.refDistance, maxDistance: this.data.maxDistance,
        position: [0, 0, 0]
      };
      this._scene.adapter.extraEmitters.push(this._entry);
      //Ensure the asset is fetched so sync() can spawn it once decoded.
      if(this._entry.assetId != null && this._scene.streamer) this._scene.streamer.ensureAsset(this._entry.assetId);
    },

    tick: function(){
      if(!this._entry) return;
      var p = this.el.object3D.position; //(local; world-tracking refinement is a forward note)
      this._entry.position[0] = p.x; this._entry.position[1] = p.y; this._entry.position[2] = p.z;
    },

    remove: function(){
      if(!this._scene || !this._entry) return;
      var arr = this._scene.adapter.extraEmitters, i = arr.indexOf(this._entry);
      if(i >= 0) arr.splice(i, 1);
    }
  });
})();

if(typeof module !== 'undefined' && module.exports){
  module.exports = Echo.runtime.adapters;
}
