//runtime/adapters/a-sound — A-Frame components: the deployed runtime surface.
//
//This is echo-engine "living above a-faraway-land": drop <a-scene echo-soundscape="src:…">
//into a world and it boots the AudioContext + Engine + SoundscapeStreamer + SceneAdapter,
//ties the listener to the active camera, and client-pulls + spatialises sound as the user
//moves. Entity-level <a-entity echo-emitter="…"> hand-places a source that tracks its
//object3D. No server, no SharedArrayBuffer required.
//
//a-faraway-land coupling is DUCK-TYPED and null-safe (the engine works standalone). Four
//reads, all optional, all off the same `comp.api`:
//
//  getMaterialMaskAt(x,z)  the painted splat under the listener -> material absorption + biome
//  getWind()               the mean wind state -> env.wind, which every wind GATE is judged on
//  getTimeOfDay()          'dawn'|'day'|'dusk'|'night' from a-land's sun -> env.timeOfDay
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
      //Least distance a clip streams at; an emitter that carries further keeps playing further out.
      streamRadius: { type: 'number', default: 64 },
      //Decoded clips kept in memory. What is in range is always kept, even past this.
      maxAssets: { type: 'number', default: 32 },
      //THE BUDGET, three numbers (2026-10-05). It used to be ONE — `maxVoices` sized both the
      //adapter's source ids and the node-graph voice pool — and at 24–48 the adapter ran out of
      //ids and silently skipped whatever came last (island-sholes' waterfalls).
      //  maxSources   ids: every live emitter, virtual or sounding. Cheap (15 floats each).
      //  maxVoices    node-graph voices: buffers, streams, grain/stat textures. ~2.3 % of an
      //               audio core EACH for a recipe, so recipes no longer live here…
      //  bankVoices   …they render in the recipe bank (one AudioWorklet, ~0.14 % each): the
      //               loudest this many sound, the rest stay virtual until they are loud enough.
      //  bankDirect   of those, how many get their own HRTF panner (the rest share 16 buses):
      //               ~0.65 % of a core each, at most 32. 24 covers every close voice in a dense
      //               spot (sholes' riverbank had 12 within 35 m, the 13th at 85).
      maxSources: { type: 'number', default: 512 },
      maxVoices: { type: 'number', default: 32 },
      bankVoices: { type: 'number', default: 256 },
      bankDirect: { type: 'number', default: 24 },
      ecotope: { type: 'boolean', default: true },
      defaultBiome: { type: 'string', default: '' },
      terrainSelector: { type: 'string', default: '[land-terrain]' },
      masterGain: { type: 'number', default: 1 },
      //THE WIND LAYER. On by default: a world that mounts this component and stands in a
      //wind field should hear it without a second decision. `windGain` is the one knob —
      //the layer normalises its own internal balance, so this is "how loud is wind here".
      wind: { type: 'boolean', default: true },
      windGain: { type: 'number', default: 0.6 },
      //THE WATER LAYER (runtime/WaterLayer). Same contract as wind: on by default, silent when
      //the sibling has nothing to say. Moving water comes from a-land (getWaterSourcesAt);
      //splashes and the camera's waterline from a-water, when it is on the page.
      water: { type: 'boolean', default: true },
      waterGain: { type: 'number', default: 0.8 },
      splashGain: { type: 'number', default: 0.9 },
      //Wades (a limb moving through the waterline) as splash one-shots. Off: walking in water
      //is footsteps, and footsteps are the avatar's (a-land's contact bus carries evt.water).
      waterWade: { type: 'boolean', default: false },
      //Splash one-shots (hands, kicks, floats) and the camera's waterline plunge/surface. OFF
      //for now: they came out as "odd blurping noises" (Dante, 2026-10-05).
      waterSplashes: { type: 'boolean', default: false },
      waterLine: { type: 'boolean', default: false },
      //THE OPEN SEA: a ring of recorded ocean around the ear out over open water, wherever no beach
      //is in range (which was silence). From a-water's sea state; silent with no ocean on the page.
      waterSea: { type: 'boolean', default: true },
      //Body-in-water recordings (WaterContact) whose `above` stem has a CC BY sample in it have an
      //all-CC0 alternative; true picks those (no attribution needed, a little less splash).
      waterContactCC0: { type: 'boolean', default: false },
      //The body-in-water recordings themselves, independent of the world's water layer (a page may
      //turn its rivers off and still want the avatar to splash).
      waterContact: { type: 'boolean', default: true },
      //TERRAIN LINE OF SIGHT (core/los) from the land's own heights: a hill between you and a
      //source muffles it by Maekawa diffraction. The code was always here; nothing handed the
      //adapter a height sampler, so outdoors only the baked enclosure occluded — and on an open
      //island that is ~nothing (island-sholes' probes peak at 0.22).
      terrainOcclusion: { type: 'boolean', default: true }
    },

    init: function(){
      var self = this, sceneEl = this.el.sceneEl;
      this.ready = false;

      var Ctx = window.AudioContext || window.webkitAudioContext;
      this.ctx = new Ctx();
      this.engine = S.Engine.create(this.ctx, { maxVoices: this.data.maxVoices, masterGain: this.data.masterGain,
                                                bankVoices: this.data.bankVoices, bankDirect: this.data.bankDirect });
      this.ecotope = this.data.ecotope ? new ECO.EcotopeEngine() : null;
      var RS = streaming();
      this.streamer = RS ? new RS.SoundscapeStreamer({ audioContext: this.ctx, streamRadius: this.data.streamRadius, maxAssets: this.data.maxAssets }) : null;
      this.adapter = new RA.SceneAdapter({
        engine: this.engine, streamer: this.streamer, ecotope: this.ecotope,
        maxSources: Math.max(this.data.maxSources, this.data.maxVoices), envProvider: this._envProvider.bind(this)
      });
      Echo.runtime.adapters._active = this; //let echo-emitter find us
      //CONSOLE TOOLS for finding a sound by ear (any page with echo-soundscape):
      //  echo.who()            the 25 loudest voices at your ear right now, as a table
      //  echo.mute('creak')    silence every voice whose id contains it (several: mute('a','b'))
      //  echo.solo('wind:')    hear ONLY those
      //  echo.all()            everything back
      //Ids: 'wind:…' (wind layer; 'wind:ear:*' at your ears, 'wind:creak:*' tree creaks),
      //'water:w:<class>:…' (rivers: trickle/creek/river/rapids), 'water:fall:*', 'water:s:*'
      //(surf), 'water:l:*' (lake laps), 'water:underwater', 'water:sea:*' (the open sea ring).
      var self = this;
      this._console = window.echo = {
        who: function(n){ var w = self.adapter.who(n || 25); console.table(w); return w; },
        mute: function(){ var a = self.adapter.isolate({ mute: [].slice.call(arguments) }); console.log('echo: muted', a && a.mute); return a; },
        solo: function(){ var a = self.adapter.isolate({ solo: [].slice.call(arguments) }); console.log('echo: solo', a && a.solo); return a; },
        all: function(){ self.adapter.isolate(null); console.log('echo: everything back'); }
      };

      //Wind, if the sibling offers it and this build carries the layer. Both are optional and
      //both degrade to silence rather than to an error: echo runs standalone, and a-land
      //without a wind field answers an empty list.
      this.wind = (this.data.wind && Echo.runtime.WindLayer)
        ? new Echo.runtime.WindLayer({ adapter: this.adapter, gain: this.data.windGain })
        : null;
      this.water = (this.data.water && Echo.runtime.WaterLayer)
        ? new Echo.runtime.WaterLayer({ adapter: this.adapter, gain: this.data.waterGain,
                                        splashGain: this.data.splashGain, wade: this.data.waterWade,
                                        splashes: this.data.waterSplashes, line: this.data.waterLine,
                                        sea: this.data.waterSea })
        : null;
      //A BODY IN WATER (core/texture/WaterContact): the recorded strides, strokes, kicks, entries,
      //breath releases and mud steps a body's owner asks for (a-loveable-avatar's loveable-sounds).
      //Lazy: nothing is fetched until the first request. The camera's side of the surface is the
      //water layer's own (eye = ear). Reach it as Echo.runtime.adapters._active.contact (the
      //library: request/prefetch, for callers with their own voices) or .contactPlayer.play(req, pos).
      var WCm = Echo.core.texture && Echo.core.texture.WaterContact;
      this.contact = (this.data.waterContact && WCm) ? new WCm.Library(this.ctx, {
        cc0: this.data.waterContactCC0,
        cameraUnder: function(){ return !!(self.water && self.water.submerged >= 0.5); }
      }) : null;
      this.contactPlayer = this.contact ? new WCm.Player(this.adapter, this.contact) : null;

      //AudioContext needs a user gesture; resume on interaction (and on enter-vr). The listeners
      //STAY: iOS puts the context in 'interrupted' for a call or a locked screen, any number of
      //times, and each time it takes another resume. (iOS counts touchend as a gesture, not
      //touchstart.) Once running, this is one comparison per event.
      var resume = function(){
        var st = self.ctx.state;
        if(st === 'running' || st === 'closed' || document.hidden) return;
        var p = self.ctx.resume();
        if(p && p['catch']) p['catch'](function(){});       //not a gesture after all: the next one will do
      };
      this._offResume = [];
      var listen = function(target, ev){
        target.addEventListener(ev, resume, { passive: true });
        self._offResume.push(function(){ target.removeEventListener(ev, resume); });
      };
      ['click', 'touchstart', 'touchend', 'keydown'].forEach(function(ev){ listen(window, ev); });
      listen(document, 'visibilitychange');
      listen(sceneEl, 'enter-vr');

      if(this.data.src && !this.streamer){
        console.error('[echo] echo-soundscape: src given but runtime/streaming/SoundscapeStreamer.js ' +
                      'is not loaded — the manifest cannot be fetched. Add its script tag.');
        this.ready = true;   //still useful: echo-emitter, ecotope and the wind layer need no manifest
      } else if(this.data.src){
        this.streamer.load(this.data.src).then(function(m){
          if(self._removed) return;
          self._applyManifest(m);
          self.ready = true;
          console.info('[echo] soundscape ready: ' + m.assets.length + ' assets, ' + m.emitters.length + ' emitters');
        })['catch'](function(err){ console.error('[echo] soundscape load failed:', err); });
      } else {
        this.ready = true; //manifest-less: echo-emitter / ecotope only
      }
    },

    //Changes on a running scene. A-Frame also calls this once straight after init, with everything
    //already applied. What sizes the engine (maxSources, maxVoices, bankVoices, bankDirect), `src`
    //and the on/off switches of whole layers are read at init only: remove and re-add for those.
    update: function(old){
      if(!old || old.masterGain === undefined) return;
      var d = this.data;
      if(d.masterGain !== old.masterGain) this.engine.setMasterGain(d.masterGain);
      if(this.streamer){ this.streamer.streamRadius = d.streamRadius; this.streamer.cache.maxEntries = d.maxAssets; }
      if(this.wind) this.wind.gain = d.windGain;
      if(this.water){ this.water.gain = d.waterGain; this.water.splashGain = d.splashGain; }
      if(d.terrainSelector !== old.terrainSelector) this._api = null;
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
      //TIME OF DAY and WATER ZONE, read rather than waited for, for the same reason as wind:
      //nothing ever called setContext with them, so every Dawn/Day/Dusk/Night and Above/Below
      //water Situation authored in a-land played regardless.
      //  timeOfDay — a-land's api.getTimeOfDay() ('dawn'|'day'|'dusk'|'night'), from its sun.
      //              null = unknown, left undefined so the gate stays permissive.
      //  waterZone — the water layer's smoothed submersion (the same value that fades the
      //              underwater medium in and out), split at half way. Only once a-water has
      //              reported a camera state at all: with no water on the page there is no
      //              answer, and "above" would be a guess.
      if(api && typeof api.getTimeOfDay === 'function'){
        var tod = api.getTimeOfDay();
        if(tod) env.timeOfDay = tod;
      }
      if(this.water && this._camWater && this._camWater.valid !== false){
        env.waterZone = this.water.submerged >= 0.5 ? 'below' : 'above';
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
      if(this._api) this._adoptTerrain(this._api);
      return this._api;
    },

    //Once, when the land is found: its heights become the terrain line of sight's sampler, the
    //water layer's (surf reads depth off them) and the wind layer's (the lee at your ears).
    //⚠ NaN for unstreamed ground, NOT the default 0: 0 is sea level, and a wall of "sea-level
    //ground" at every unloaded tile edge would occlude half the island.
    _adoptTerrain: function(api){
      if(typeof api.getHeightAt !== 'function') return;
      var heightAt = function(x, z){ return api.getHeightAt(x, z, NaN); };
      if(this.data.terrainOcclusion && this.adapter && !this.adapter.heightAt) this.adapter.heightAt = heightAt;
      if(this.water) this.water.heightAt = heightAt;
      if(this.wind) this.wind.heightAt = heightAt;   //the near-ground lee at your ears
      if(this.ecotope) this.ecotope.heightAt = heightAt;   //one-shots stay out of the ground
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
        if(st) this.wind.setEar(st, this.adapter.listenerFwd, loc && loc.speed >= 0 ? loc.speed : null, loc);
      }
      this.wind.tick(dtMs);
      //The creak needs the audio clock (to know when a one-shot has finished) and the context
      //(to allocate its buffers), which is why it is a separate call rather than part of tick.
      this.wind.tickCreaks(this.ctx, (dtMs || 16) / 1000);
    },

    //Water: four inputs from two siblings, each optional.
    //  a-land   getWaterSourcesAt — the moving water near the listener (its baked water-env)
    //           and the sea's edge (its live shore scan)
    //  a-water  getCameraWaterState — the camera's own submersion (eye = ear),
    //           getSeaState — how big the waves are that reach those beaches, and
    //           WaterInteraction.onImpact — every splash it decides on (hands, feet, floats)
    //⚠ a-water may finish loading after us, so the impact subscription is retried each tick
    //until it exists, then made exactly once.
    _tickWater: function(dtMs){
      if(!this.water) return;
      var dt = (dtMs || 16) / 1000;
      var ARO = window.ARestlessOcean;
      if(!this._offImpact && ARO && ARO.WaterInteraction && ARO.WaterInteraction.onImpact){
        var layer = this.water;
        this._offImpact = ARO.WaterInteraction.onImpact(function(e){ layer.impact(e); });
      }
      if(ARO && typeof ARO.getCameraWaterState === 'function'){
        this._camWater = ARO.getCameraWaterState(this._camWater || {});
        this.water.setCamera(this._camWater, dt);
      }
      if(ARO && typeof ARO.getSeaState === 'function'){
        this._sea = ARO.getSeaState(this._sea || {});
        this.water.setSeaState(this._sea);
      }
      if(ARO && typeof ARO.getSurfAt === 'function' && !this.water.surfAt) this.water.surfAt = ARO.getSurfAt;
      if(this.wind && this.wind.setSubmerged) this.wind.setSubmerged(this.water.submerged);
      var api = this._terrainApi();
      if(api && typeof api.getWaterSourcesAt === 'function'){
        var WTc = Echo.core.texture && Echo.core.texture.WaterRecipe;
        if(WTc && typeof api.getWaterRecipes === 'function'){
          var wr = api.getWaterRecipes();
          if(wr && wr !== this._waterRecipesSeen){ this._waterRecipesSeen = wr; WTc.merge(wr); }
        }
        var p = this.adapter.listenerPos;
        if(typeof api.getWind === 'function') this.water.setWind(api.getWind());
        this.water.setSources(api.getWaterSourcesAt(p.x, p.z));
      }
      this.water.tick(dt);
      this.water.tickOneShots(this.ctx);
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
      this._tickWater(dtMs);
      if(this.contactPlayer) this.contactPlayer.tick();
    },

    remove: function(){
      if(this.wind) this.wind.clear();
      if(this._offImpact){ this._offImpact(); this._offImpact = null; }
      if(this.water) this.water.clear();
      if(this.contactPlayer) this.contactPlayer.clear();
      if(this.engine) this.engine.dispose();
      if(Echo.runtime.adapters._active === this) Echo.runtime.adapters._active = null;
      if(window.echo === this._console) delete window.echo;
      this._removed = true;
      this._offResume.forEach(function(off){ off(); });
      //Browsers allow only a handful of open contexts; a scene that comes and goes runs out.
      if(this.ctx.state !== 'closed'){ var p = this.ctx.close(); if(p && p['catch']) p['catch'](function(){}); }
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

    init: function(){ this._entry = null; this._scene = null; this._attach(); },

    //⚠ A-Frame initialises CHILDREN BEFORE THE SCENE'S OWN COMPONENTS, so in the ordinary page (the
    //README's) there is no echo-soundscape yet when this runs. tick keeps looking, and finds a new
    //one if the soundscape is removed and put back.
    _attach: function(){
      var scene = Echo.runtime.adapters._active || null;
      if(scene === this._scene) return;
      this._detach();
      this._scene = scene;
      if(!scene) return;
      this._entry = {
        id: 'emitter-' + this.el.id + '-' + Math.random().toString(36).slice(2),
        kind: this.data.kind, assetId: this.data.assetId || null,
        volume: this.data.volume, loop: this.data.loop,
        refDistance: this.data.refDistance, maxDistance: this.data.maxDistance,
        position: [0, 0, 0]
      };
      this._place();
      //The adapter hands extraEmitters to the streamer each frame, which fetches the clip (once the
      //manifest is in) and keeps it.
      scene.adapter.extraEmitters.push(this._entry);
    },

    _detach: function(){
      if(this._scene && this._entry){
        var arr = this._scene.adapter.extraEmitters, i = arr.indexOf(this._entry);
        if(i >= 0) arr.splice(i, 1);
      }
      this._entry = null; this._scene = null;
    },

    //Where the entity is in the WORLD, parents and all. Read off the matrix: getWorldPosition wants
    //a THREE.Vector3.
    _place: function(){
      var o = this.el.object3D, p = this._entry.position;
      o.updateWorldMatrix(true, false);
      var m = o.matrixWorld.elements;
      p[0] = m[12]; p[1] = m[13]; p[2] = m[14];
    },

    update: function(old){
      var e = this._entry, d = this.data;
      if(!e || !old || old.kind === undefined) return;      //first call: init has just built it
      if(d.assetId !== old.assetId || d.kind !== old.kind || d.loop !== old.loop){
        this._detach(); this._attach();                     //another sound: a new voice
        return;
      }
      e.volume = d.volume; e.refDistance = d.refDistance; e.maxDistance = d.maxDistance;
      this._scene.adapter.refresh(e);
    },

    tick: function(time){
      this._attach();
      if(this._entry){ this._place(); return; }
      //Still none after a few seconds: probably forgotten, so say so (once).
      if(this._since == null) this._since = time;
      if(!this._warned && time - this._since > 5000){
        this._warned = true;
        console.warn('[echo] echo-emitter needs an echo-soundscape on the scene');
      }
    },

    remove: function(){ this._detach(); }
  });
})();

if(typeof module !== 'undefined' && module.exports){
  module.exports = Echo.runtime.adapters;
}
