//runtime/adapters/a-sound — A-Frame components: the deployed runtime surface.
//
//This is echo-engine "living above a-faraway-land": drop <a-scene echo-soundscape="src:…">
//into a world and it boots the AudioContext + Engine + SoundscapeStreamer + SceneAdapter,
//ties the listener to the active camera, and client-pulls + spatialises sound as the user
//moves. Entity-level <a-entity echo-emitter="…"> hand-places a source that tracks its
//object3D. No server, no SharedArrayBuffer required.
//
//a-faraway-land coupling is DUCK-TYPED and null-safe (the engine works standalone): if a
//`[land-terrain]` sibling exposes getMaterialMaskAt (its Phase D hook — currently a stub
//returning null), we read the splat material at the listener to drive material absorption
//and derive the ecotope biome. Until that hook lands we fall back to a configured default
//biome, so this file is ready to wire in with zero changes on our side.
//
//Guarded by `if(AFRAME)`, so the file is inert (registers nothing) under Node/headless.

Echo.runtime = Echo.runtime || {};
Echo.runtime.adapters = Echo.runtime.adapters || {};

(function(){
  if(typeof AFRAME === 'undefined') return; //headless / non-A-Frame: no-op

  var S = Echo.core.spatializer, MED = Echo.core.medium, ECO = Echo.core.ecotope,
      RS = Echo.runtime.streaming, RA = Echo.runtime.adapters;

  AFRAME.registerComponent('echo-soundscape', {
    schema: {
      src: { type: 'string', default: '' },           //soundscape.json manifest URL
      streamRadius: { type: 'number', default: 64 },
      maxVoices: { type: 'number', default: 24 },
      ecotope: { type: 'boolean', default: true },
      defaultBiome: { type: 'string', default: '' },
      terrainSelector: { type: 'string', default: '[land-terrain]' },
      masterGain: { type: 'number', default: 1 }
    },

    init: function(){
      var self = this, sceneEl = this.el.sceneEl;
      this.ready = false;

      var Ctx = window.AudioContext || window.webkitAudioContext;
      this.ctx = new Ctx();
      this.engine = S.Engine.create(this.ctx, { maxVoices: this.data.maxVoices, masterGain: this.data.masterGain });
      this.ecotope = this.data.ecotope ? new ECO.EcotopeEngine() : null;
      this.streamer = new RS.SoundscapeStreamer({ audioContext: this.ctx, streamRadius: this.data.streamRadius });
      this.adapter = new RA.SceneAdapter({
        engine: this.engine, streamer: this.streamer, ecotope: this.ecotope,
        maxSources: this.data.maxVoices, envProvider: this._envProvider.bind(this)
      });
      Echo.runtime.adapters._active = this; //let echo-emitter find us

      //AudioContext needs a user gesture; resume on first interaction (and on enter-vr).
      var resume = function(){ if(self.ctx.state === 'suspended') self.ctx.resume(); };
      ['click', 'touchstart', 'keydown'].forEach(function(ev){
        window.addEventListener(ev, resume, { once: true, passive: true });
      });
      sceneEl.addEventListener('enter-vr', resume);

      if(this.data.src){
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
      this._biomeMap = m.biomeMap || RS.biomeFromMaterial && Echo.runtime.streaming.DEFAULT_BIOME_MAP;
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
          env.biome = RS.biomeFromMaterial(weights, this._biomeMap) || env.biome;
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
      var buf = this.streamer.cache.get(assetId);
      if(!buf) this.streamer.ensureAsset(assetId);
      return buf;
    },

    tick: function(time, dtMs){
      if(!this.ready) return;
      //Pass the THREE camera itself: its matrixWorld composes the entity AND camera
      //transforms, and the adapter's matrix pose reader handles the −Z-forward convention.
      //(The entity's object3D would also work, but misses any camera-local offset.)
      var cam = this.el.sceneEl.camera;
      this.adapter.update((dtMs || 16) / 1000, cam || null, { ecotopeAsset: this._ecotopeAsset.bind(this) });
    },

    remove: function(){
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
