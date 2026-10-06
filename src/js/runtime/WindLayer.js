//runtime/WindLayer — turns a list of wind sources into a set of living, retuned voices.
//
//The third of three halves. a-land decides WHAT is blowing where (its instancer and its splat
//know that, and nothing here does); core/texture/WindRecipe decides what a given surface in a
//given wind SOUNDS like; this file keeps a voice alive for each source, moves it, and rewrites
//its drivers as the wind changes.
//
//HOW IT RETUNES. Each voice holds a `{kind:'recipe', recipe, drivers}` descriptor BY REFERENCE.
//SourceVoice re-reads `drivers` at control rate and glides the graph there, so writing a new
//local wind speed into it is the whole of a gust. Recipes come from WindRecipe.bundle, which
//the bench (webland/wind-breaker) exports — tune by ear there, nothing here changes.
//
//THE SPLIT BETWEEN SLOW AND FAST, which is the one thing to get right here:
//
//  slower than ~1 Hz — gusts, the sun going down, walking into a hollow — is carried by the
//     drivers, here, once per tick, from the LOCAL wind at each emitter.
//  faster than ~1 Hz — flutter, leaves slapping — runs at audio rate inside the recipe graph
//     and is never touched per tick.
//
//⚠ RATES ARE REAL SECONDS, NEVER WORLD SECONDS. a-land's wind clock can run at 8× so the day
//passes quickly, and its own field makes exactly this split: `state(t)` follows the calendar
//(a breeze that builds through the afternoon), the advection follows real time (5 m/s is 5 m/s
//whatever the calendar is doing). Sound is advection's side of that line.

Echo.runtime = Echo.runtime || {};

(function(){

  //Distance model for a wind source. `refDistance` is generous because these are not point
  //sources at all — a cluster voice stands for forty trees spread over fifty metres — and a
  //tight inverse law on a big diffuse thing makes it lurch as you walk.
  var REF_DIST_M = 8;
  var MAX_DIST_M = 400;

  function WindLayer(opts){
    opts = opts || {};
    this.adapter = opts.adapter || null;
    //ONE master gain for "how loud is wind in this world". The recipes carry their own
    //balance, so this is the only number a world should ever need to touch.
    this.gain = opts.gain == null ? 0.6 : opts.gain;
    //⚠ THE PHYSICS HAS FIFTY DECIBELS OF RANGE AND A LISTENER DOES NOT. That compression now
    //lives in WindRecipe (`bundle.compress`), because the bench must hear exactly what the game
    //plays and the bench has no WindLayer. This layer only has to keep `Ufree` — the free
    //stream — separate from each source's LOCAL speed, so a hollow stays quieter than a ridge
    //by the full physical amount while "how loud is weather" is tamed.
    this._freeU = 0;
    this.entries = {};                 //key -> { entry, desc, src }
    this.enabled = true;
    //TWO of them, left and right. See setEar.
    this._ears = null;                 //[{ entry, desc }] or null
    this._n = 0;
  }

  function WR(){ return Echo.core.texture && Echo.core.texture.WindRecipe; }

  //The free-stream wind. Told rather than derived: a source's own `speedMs` is its LOCAL wind,
  //and compressing against that would flatten exactly the differences the layer exists to carry.
  WindLayer.prototype.setState = function(state){
    this._freeU = (state && state.speedMs > 0) ? state.speedMs : 0;
    return this;
  };

  //HOW ENCLOSED THE LISTENER IS, 0..1 — from the baked acoustic probes (occMid at the head).
  //The ear voices are DRY on purpose (the sound is made at the microphone, so it must not
  //take a room's reverb), which also meant they never heard the room at all: standing in a
  //cave or a stone hut, the wind on your head roared exactly as in an open field. Air in an
  //enclosure is calm, so the ear's wind SPEED drops — which darkens it as well as quietening
  //it, because every recipe's pitch follows the speed — and its level eases off on top.
  WindLayer.prototype.setShelter = function(enclosure){
    var e = +enclosure;
    this._shelter = (e === e && e > 0) ? (e > 1 ? 1 : e) : 0;
    return this;
  };

  //HOW FAR UNDER THE SURFACE THE EAR IS, 0..1 (WaterLayer's smoothed medium amount). Air does
  //not blow across an ear in water: the ear voices fade out with it. Sources in the world are
  //left alone — the UNDERWATER medium already muffles every voice, so trees on the bank are
  //heard faintly from below, as they should be.
  WindLayer.prototype.setSubmerged = function(amount){
    var a = +amount;
    this._submerged = (a === a && a > 0) ? (a > 1 ? 1 : a) : 0;
    return this;
  };

  //Write a source's current wind into its descriptor's drivers. In place: the running voice
  //holds this very object.
  //`Umean` is the source's local MEAN (shelter, no gust) when a-land sends one; without it the
  //whole local deviation counts as gust (see WindRecipe.ampOf).
  WindLayer.prototype._drive = function(drv, U, gain, Umean){
    var R = WR(), num = R ? R.num : function(v, d){ v = +v; return v === v ? v : d; };
    drv.U = Math.max(0, num(U, 0));
    drv.Ufree = this._freeU > 0 ? this._freeU : drv.U;
    drv.Umean = num(Umean, 0) > 0 ? num(Umean, 0) : drv.Ufree;
    drv.gain = Math.max(0, num(gain, 0)) * this.gain;
    return drv;
  };

  //Replace the source set. Diffed by KEY: a source that is still there keeps its voice, one
  //that has gone is removed, a new one is spawned. Re-keying is what makes a voice click, so
  //a-land guarantees these keys are stable and this file relies on it.
  WindLayer.prototype.setSources = function(sources){
    if(!this.adapter) return this;
    var R = WR();
    if(!R) return this;
    var seen = Object.create(null), i, s, k, rec;

    for(i = 0; i < sources.length; i++){
      s = sources[i];
      k = s.key;
      seen[k] = true;
      rec = this.entries[k];
      var recipe = R.recipeFor(s.cls);
      if(rec){
        //Still here — move it and let tick() re-drive it. Position is shared BY REFERENCE with
        //the live emitter (Emitter.fromEntry keeps an {x,y,z} object rather than copying it),
        //so writing here is what pans the voice.
        rec.entry.position.x = s.x; rec.entry.position.y = s.y; rec.entry.position.z = s.z;
        rec.src = s;
        //A re-installed bundle (the bench, a world override) lands on the next control tick.
        rec.desc.recipe = recipe;
        continue;
      }
      var desc = { kind: 'recipe', cls: s.cls, recipe: recipe,
                   drivers: this._drive({}, s.speedMs, s.gain, s.speedMeanMs) };
      var entry = {
        id: 'wind:' + k,
        kind: 'point',
        assetId: null,                 //nothing to fetch: there is no recording
        loop: true,
        volume: 1,                     //level lives in the drivers — see tick()
        refDistance: REF_DIST_M,
        maxDistance: MAX_DIST_M,
        position: { x: s.x, y: s.y, z: s.z },
        textureDesc: desc
      };
      this.entries[k] = { entry: entry, desc: desc, src: s };
      this.adapter.extraEmitters.push(entry);
    }

    //Drop what has gone.
    for(k in this.entries){
      if(!this.entries.hasOwnProperty(k) || seen[k]) continue;
      var dead = this.entries[k].entry;
      var arr = this.adapter.extraEmitters, at = arr.indexOf(dead);
      if(at >= 0) arr.splice(at, 1);
      delete this.entries[k];
    }
    this._n = sources.length;
    return this;
  };

  //THE WIND ON YOUR OWN HEAD. Head-locked, dry, no distance attenuation — it is the one voice
  //that plays wherever you are, so in open ground it IS the mix.
  //
  //`localSpeed` is the LOCAL, GUSTING wind at the listener (`windAt`); `state` is the free
  //stream. ⚠ Passing only `state` makes a steady roar: the synoptic mean moves 0.26% over a
  //minute while windAt at the same point has sd ~22% with its energy at 0.05–0.5 Hz. The
  //gust is the local speed; the compression is against the free stream. Never feed the local
  //speed to both, or it divides straight back out.
  //
  //`facing` is the listener's forward vector; `dirDeg` the bearing the wind comes FROM.
  WindLayer.prototype.setEar = function(state, facing, localSpeed){
    if(!this.adapter || !state) return this;
    var R = WR();
    if(!R) return this;
    this.setState(state);
    var U = localSpeed > 0 ? localSpeed : (state.speedMs > 0 ? state.speedMs : 0);

    //Angle between where the head points and where the wind is going. `dirDeg` is the bearing
    //it comes FROM, so the direction it travels is +180°, and north is -z in this repo.
    var toRad = (state.dirDeg + 180) * Math.PI / 180;
    var wx = Math.sin(toRad), wz = -Math.cos(toRad);
    var fx = facing ? facing.x : 0, fz = facing ? facing.z : -1;
    var fl = Math.sqrt(fx * fx + fz * fz) || 1;
    fx /= fl; fz /= fl;
    var dot = wx * fx + wz * fz;                //+1 = wind at your back, -1 = in your face
    //Broadside is the loud case: a flow ACROSS the pinna separates and roars, where a flow
    //straight at you or straight past the back of your head does so less. |dot| = 1 at both
    //ends, 0 broadside — so the loud case is the small |dot|.
    var across = 1 - Math.abs(dot);
    var shape = 0.55 + 0.45 * across;
    //Indoors / in a cave: calmer air at the head, and a little quieter on top (setShelter).
    var sh = this._shelter || 0;
    U *= 1 - 0.85 * sh;
    shape *= 1 - 0.5 * sh;
    //Under water, no wind on the ears at all (setSubmerged).
    shape *= 1 - (this._submerged || 0);

    //⚠⚠ TWO VOICES, because one head-locked mono voice at the top of the mix makes the whole
    //world sound mono. The windward ear roars and the lee ear is shadowed. With -Z forward,
    //right is (-fz, fx); wind travelling toward your right arrives on your LEFT, so +side =
    //left ear windward. ±0.35 is about 6 dB between ears at full broadside.
    var rx = -fz, rz = fx;
    var side = wx * rx + wz * rz;
    var K = 0.35;
    var EARS = [{ id: 'wind:ear:l', off: -0.09, w: 1 + K * side },
                { id: 'wind:ear:r', off:  0.09, w: 1 - K * side }];
    var recipe = R.recipeFor('ear');

    if(!this._ears){
      this._ears = [];
      for(var i = 0; i < EARS.length; i++){
        //A SEPARATE VOICE PER EAR, each with its own random carrier offsets — decorrelation is
        //what makes it wide rather than merely unequal.
        var d = { kind: 'recipe', cls: 'ear', recipe: recipe,
                  drivers: this._drive({}, U, shape * EARS[i].w) };
        var entry = {
          id: EARS[i].id, kind: 'listener', assetId: null, loop: true, volume: 1,
          //⚠ DRY. The sound is being made at the microphone, so a cave's tail on it would be a
          //cave with the wind inside your skull. ListenerAttachedEmitter sets FLAG_DRY.
          dry: true,
          position: { x: 0, y: 0, z: 0 },
          offset: { x: EARS[i].off, y: 0, z: 0 },
          textureDesc: d
        };
        this._ears.push({ entry: entry, desc: d });
        this.adapter.extraEmitters.push(entry);
      }
    } else {
      for(var j = 0; j < this._ears.length && j < EARS.length; j++){
        this._ears[j].desc.recipe = recipe;
        this._drive(this._ears[j].desc.drivers, U, shape * EARS[j].w);
      }
    }
    return this;
  };

  //--- creaks ------------------------------------------------------------------------------
  //
  //a-land stamps `creak` (0..1) on a near, tall source in the frame its trunk turns over. Here
  //that becomes a one-shot at the tree.
  //
  //⚠ BUDGETED AND REFRACTORY-CHECKED ON BOTH SIDES. a-land already refuses to fire the same
  //tree twice inside a second; this refuses to have more than a couple in the air at once,
  //because a wood full of trees that all creak is a haunted house, not a wood. The rule that
  //makes it read as scale rather than as a bug: a creak should be RARE.
  var CREAK_MAX_LIVE = 2;
  var CREAK_VARIANTS = 5;

  WindLayer.prototype._creakBuffers = function(ctx, heightM){
    var W = Echo.core.texture;
    if(!W || !W.creakBuffer || !ctx) return null;
    //Baked once per rounded height, because every 12 m tree groans alike and a buffer built
    //per event would allocate a second of audio in the middle of a frame.
    var key = Math.round(heightM / 3) * 3;
    this._creakCache = this._creakCache || {};
    var set = this._creakCache[key];
    if(!set){
      set = this._creakCache[key] = [];
      for(var i = 0; i < CREAK_VARIANTS; i++) set.push(W.creakBuffer(ctx, { heightM: key || 12 }));
    }
    return set;
  };

  //`ctx` is needed only to allocate buffers; the layer does not otherwise touch Web Audio.
  WindLayer.prototype.tickCreaks = function(ctx, dt){
    if(!this.adapter || !ctx) return this;
    var live = this._creaks || (this._creaks = []);
    var now = ctx.currentTime, i;
    //Age out finished ones and hand their entries back.
    for(i = live.length - 1; i >= 0; i--){
      if(live[i].until > now) continue;
      var at = this.adapter.extraEmitters.indexOf(live[i].entry);
      if(at >= 0) this.adapter.extraEmitters.splice(at, 1);
      live.splice(i, 1);
    }
    if(live.length >= CREAK_MAX_LIVE) return this;

    for(var k in this.entries){
      if(!this.entries.hasOwnProperty(k)) continue;
      var s = this.entries[k].src;
      if(!(s.creak > 0)) continue;
      //⚠ CAPTURE BEFORE CONSUMING. `s.creak` is the event's STRENGTH and it is read again below
      //to set the volume; zeroing it first made that read a constant 0, so `0.5 + 0.5 * creak`
      //was permanently 0.5 and a gale creaked exactly as loud as a breeze. The one line that
      //makes the strength authorable at all was the line that threw it away.
      var strength = s.creak > 1 ? 1 : s.creak;
      s.creak = 0;                                //consume it: one event, one sound
      var set = this._creakBuffers(ctx, s.heightM);
      if(!set || !set.length) continue;
      var buf = set[(Math.random() * set.length) | 0];
      var entry = {
        id: 'wind:creak:' + k + ':' + (this._creakN = (this._creakN || 0) + 1),
        kind: 'point', assetId: null, loop: false,
        //Loud relative to the beds, because a creak is a near, structural sound and the whole
        //reason to have one is that it cuts through the wind rather than sitting inside it.
        volume: 0.9 * this.gain * (0.5 + 0.5 * strength),
        refDistance: REF_DIST_M, maxDistance: MAX_DIST_M,
        position: { x: s.x, y: s.y + s.heightM * 0.5, z: s.z },
        buffer: buf
      };
      this.adapter.extraEmitters.push(entry);
      live.push({ entry: entry, until: now + buf.duration + 0.1 });
      if(live.length >= CREAK_MAX_LIVE) break;
    }
    return this;
  };

  //Per frame: re-drive every live voice from its source's current wind. Allocation-free —
  //writes into the drivers object the running voice is already reading.
  WindLayer.prototype.tick = function(){
    if(!this.enabled) return this;
    for(var k in this.entries){
      if(!this.entries.hasOwnProperty(k)) continue;
      var rec = this.entries[k], s = rec.src;
      this._drive(rec.desc.drivers, s.speedMs, s.gain, s.speedMeanMs);
    }
    return this;
  };

  //Everything off, and the voices handed back. Used when the layer is disabled at runtime, and
  //by `remove`.
  WindLayer.prototype.clear = function(){
    if(!this.adapter) return this;
    var arr = this.adapter.extraEmitters, k, at;
    for(k in this.entries){
      if(!this.entries.hasOwnProperty(k)) continue;
      at = arr.indexOf(this.entries[k].entry);
      if(at >= 0) arr.splice(at, 1);
    }
    for(var ci = 0; this._creaks && ci < this._creaks.length; ci++){
      at = arr.indexOf(this._creaks[ci].entry);
      if(at >= 0) arr.splice(at, 1);
    }
    this._creaks = [];
    this.entries = {};
    if(this._ears){
      for(var ei = 0; ei < this._ears.length; ei++){
        at = arr.indexOf(this._ears[ei].entry);
        if(at >= 0) arr.splice(at, 1);
      }
      this._ears = null;
    }
    return this;
  };

  //For a read-out: what is the layer actually doing? A wind system that is silently off looks
  //exactly like one that is on in a calm — this is how you tell them apart from a console.
  WindLayer.prototype.describe = function(){
    var out = [], k;
    for(k in this.entries){
      if(!this.entries.hasOwnProperty(k)) continue;
      var s = this.entries[k].src;
      var dv = this.entries[k].desc;
      out.push({ key: k, cls: s.cls, recipe: dv.recipe && dv.recipe.id, tier: s.tier,
                 gain: +(+s.gain || 0).toFixed(3), speedMs: +(+s.speedMs || 0).toFixed(2),
                 stands_for: s.count });
    }
    out.sort(function(a, b){ return b.gain - a.gain; });
    var nEar = this._ears ? this._ears.length : 0;
    return { voices: out.length + nEar, ear: nEar, sources: out };
  };

  Echo.runtime.WindLayer = WindLayer;

})();

if(typeof module !== 'undefined' && module.exports){ module.exports = Echo.runtime.WindLayer; }
