//runtime/WindLayer — turns a list of wind sources into a set of living, retuned voices.
//
//The third of three halves. a-land decides WHAT is blowing where (its instancer and its splat
//know that, and nothing here does); core/texture/WindVoice decides what a given surface in a
//given wind SOUNDS like; this file keeps a voice alive for each source, moves it, and rewrites
//its descriptor as the wind changes.
//
//WHY IT CAN RETUNE AT ALL. TextureStats' generator re-reads `desc.mean/std/skew/mod/corr` on
//every block and its filters keep their state across blocks, so writing into the descriptor
//an already-spawned voice is holding changes that voice, seamlessly, with no re-spawn. That
//is the whole mechanism: a gust is not a new sound, it is the same sound with different
//statistics, which is also what a gust physically is.
//
//THE SPLIT BETWEEN SLOW AND FAST, which is the one thing to get right here:
//
//  slower than ~1 Hz — gusts, the sun going down, walking into a hollow — is carried by
//     RETUNING, here, once per block (~5 Hz). Anything faster aliases at that rate.
//  faster than ~1 Hz — the plant's own ring, leaves slapping — is carried INSIDE the
//     descriptor, on WindVoice's modulation-rate axis, and never touched per block.
//
//⚠ RATES ARE REAL SECONDS, NEVER WORLD SECONDS. a-land's wind clock can run at 8× so the day
//passes quickly, and its own field makes exactly this split: `state(t)` follows the calendar
//(a breeze that builds through the afternoon), the advection follows real time (5 m/s is 5 m/s
//whatever the calendar is doing). Sound is advection's side of that line. An 8× calendar must
//not make an 8× flutter — the world would look like a gale while every consumer was still
//being told 5 m/s, which is exactly the bug WIND.md records for the visual side.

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
    //ONE master gain for "how loud is wind in this world". The layer normalises its own
    //balance (see core/wind-voices), so this is the only number a world should ever need to
    //touch — and it is deliberately the only one, or every world ends up re-tuning the model.
    this.gain = opts.gain == null ? 0.6 : opts.gain;

    //⚠ THE PHYSICS HAS FIFTY DECIBELS OF RANGE AND A LISTENER DOES NOT.
    //Measured through the real graph: the same pine voice renders at rms 6.3e-3 in a 3 m/s
    //breeze and 1.90 in an 18 m/s gale — 300×, or about 50 dB. That is not an error; it is
    //what pressure ∝ U³ means over a six-fold speed range, and it is why standing outside in
    //a gale is a different experience from standing outside. But it clips at the top and is
    //inaudible at the bottom, and no master gain fixes both ends at once.
    //
    //So the GLOBAL level is compressed and the LOCAL differences are not. Each source's gain
    //is divided by what the FREE-STREAM wind would give it and multiplied by `dynamics`
    //instead — so a hollow is still quieter than a ridge by the full physical amount, the
    //upwind treeline still leads the downwind one by the full amount, and the spectrum still
    //slides up with the wind exactly as it should. Only "how loud is weather in total" is
    //tamed, from U³ to U¹: about 15 dB across the same range, which is expressive and safe.
    //
    //Set `dynamics: 3` to hear the raw physics. It is worth doing once.
    this.dynamics = opts.dynamics == null ? 1.0 : opts.dynamics;
    this._freeU = 0;
    this.entries = {};                 //key -> { entry, desc, row, src }
    this.enabled = true;
    //TWO of them, left and right. See setEar.
    this._ears = null;                 //[{ entry, desc, side }] or null
    this._n = 0;
  }

  //The free-stream wind, for the compression above. Told rather than derived: a source's own
  //`speedMs` is its LOCAL wind, and dividing by that would flatten exactly the differences the
  //layer exists to carry.
  WindLayer.prototype.setState = function(state){
    this._freeU = (state && state.speedMs > 0) ? state.speedMs : 0;
    return this;
  };

  //What a source's gain becomes once the global level is compressed. Returns the caller's gain
  //unchanged when there is no free-stream reading yet — an unknown is not a reason to attenuate.
  WindLayer.prototype._level = function(s, row){
    var W = Echo.core.texture;
    var g = s.gain * this.gain;
    if(!(this._freeU > 0) || !W || !W.REF_SPEED_MS) return g;
    var u = this._freeU / W.REF_SPEED_MS;
    if(!(u > 0)) return g;
    //÷ what the free stream would give this row, × what `dynamics` says it should.
    return g * Math.pow(u, this.dynamics - row.speedExp);
  };

  //Replace the source set. Diffed by KEY: a source that is still there keeps its voice and its
  //filter state, one that has gone is removed, a new one is spawned. Re-keying is what makes a
  //texture click, so a-land guarantees these keys are stable and this file relies on it.
  WindLayer.prototype.setSources = function(sources){
    if(!this.adapter) return this;
    var W = Echo.core.texture, MED = Echo.core.medium;
    if(!W || !W.descriptor || !MED || !MED.windFor) return this;
    var seen = Object.create(null), i, s, k, rec;

    for(i = 0; i < sources.length; i++){
      s = sources[i];
      k = s.key;
      seen[k] = true;
      rec = this.entries[k];
      if(rec){
        //Still here — move it and let tick() retune it. Position is shared BY REFERENCE with
        //the live emitter (Emitter.fromEntry keeps an {x,y,z} object rather than copying it),
        //so writing here is what pans the voice.
        rec.entry.position.x = s.x; rec.entry.position.y = s.y; rec.entry.position.z = s.z;
        rec.src = s;
        continue;
      }
      var row = MED.windFor(s.cls);
      var desc = W.descriptor(row, {
        speedMs: s.speedMs, turbulence: s.turbulence, fluctHz: s.fluctHz,
        nBands: s.nBands, gain: this._level(s, row)
      });
      var entry = {
        id: 'wind:' + k,
        kind: 'point',
        assetId: null,                 //nothing to fetch: there is no recording
        loop: true,
        volume: 1,                     //level lives in the descriptor — see tick()
        refDistance: REF_DIST_M,
        maxDistance: MAX_DIST_M,
        position: { x: s.x, y: s.y, z: s.z },
        textureDesc: desc
      };
      this.entries[k] = { entry: entry, desc: desc, row: row, src: s };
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

  //THE EAR. Not a surface and not in the world: turbulence over your own head and collar,
  //which is broadband, very low, and has no direction because it is happening TO you. It is
  //also the single loudest cue that you are outside in wind at all, and it needs no world data
  //— only the free-stream speed and which way you are facing.
  //
  //`facing` is the listener's forward vector; `dirDeg` the bearing the wind comes FROM. Wind
  //across the ears is louder than wind at the back of the head, and turning your head changes
  //it — which is a thing a player will do on purpose once they notice it works.
  //THE WIND ON YOUR OWN HEAD. Head-locked, dry, no distance attenuation — it is the one voice
  //that plays wherever you are, so in open ground it IS the mix.
  //
  //`localSpeed` is the LOCAL, GUSTING wind at the listener; `state` is the free stream.
  //
  //⚠⚠ PASSING ONLY `state` MADE IT A STEADY ROAR, AND THAT WAS THE WHOLE COMPLAINT. `state()`
  //is the synoptic + diurnal MEAN: measured over 60 s at one point it moves from 3.2793 to
  //3.2877 m/s — a range of 0.26%. It is flat by construction. Meanwhile `windAt(x, z, t)` at
  //the same point has sd 21.6% and swings 1.36 → 4.02 m/s, with its energy at 0.05–0.5 Hz —
  //a real, slow, heaving gust. The world voices were already driven from it (`local()` in
  //wind-voices); the ear alone was not, so the loudest thing in an open field was the only
  //thing that never breathed. With the local speed in, `amp ∝ U^2.5` turns a 21.6% wind swing
  //into about ±4.7 dB of level, breathing under half a Hz. That is what "the wind blows in
  //bursts" asks for, and it comes out of the field that already existed.
  //
  //⚠ It is compounded by `_level`'s compression, which divides by the FREE stream — so keeping
  //`setState` on the free stream and driving `speedMs` from the local wind is what lets the
  //gust through. Feeding the local speed to both would divide it straight back out.
  WindLayer.prototype.setEar = function(state, facing, localSpeed){
    if(!this.adapter || !state) return this;
    var W = Echo.core.texture;
    if(!W || !W.descriptor) return this;
    this.setState(state);                       //free stream, for the compression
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

    //⚠⚠ AND IT IS TWO VOICES, BECAUSE ONE HEAD-LOCKED MONO VOICE AT THE TOP OF THE MIX MAKES
    //THE WHOLE WORLD SOUND MONO. This row is dry, unattenuated and the loudest in the table, so
    //everything that CAN pan is sitting underneath something that cannot: turning your head
    //changed a level by up to 5 dB and moved nothing. Wind on a real head is strongly binaural
    //— the windward ear roars and the lee ear is shadowed — so the fix is the physical one.
    //
    //`side` is the wind's LEFT/RIGHT component in head frame. With -Z forward, right is
    //(-fz, fx); wind travelling toward your right arrives on your LEFT, so +side = left ear
    //windward. ±0.35 is about 6 dB between ears at full broadside.
    var rx = -fz, rz = fx;
    var side = wx * rx + wz * rz;
    var K = 0.35;
    //Offsets are listener-LOCAL, and ListenerAttachedEmitter forces refDistance for gain — so
    //the offset only chooses where it pans, never how loud it is. Roughly ear spacing.
    var EARS = [{ id: 'wind:ear:l', off: -0.09, w: 1 + K * side },
                { id: 'wind:ear:r', off:  0.09, w: 1 - K * side }];

    if(!this._ears){
      this._ears = [];
      for(var i = 0; i < EARS.length; i++){
        //A SEPARATE DESCRIPTOR PER EAR, so each gets its own Generator and its own noise
        //realisation. Two copies of one descriptor would render identically and sum to dead
        //centre — decorrelation is what makes it wide rather than merely unequal.
        var d = W.descriptor(W.EAR, { speedMs: U, turbulence: state.turbulenceIntensity,
                                      fluctHz: 0.8, nBands: 16,
                                      gain: this._level({ gain: shape * EARS[i].w }, W.EAR) });
        var entry = {
          id: EARS[i].id, kind: 'listener', assetId: null, loop: true, volume: 1,
          //⚠ DRY. A head-locked source must not go through the room's reverb: the sound is
          //being made at the microphone, so a cave's tail on it would be a cave with the wind
          //inside your skull. ListenerAttachedEmitter sets FLAG_DRY for exactly this.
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
        W.retune(this._ears[j].desc, W.EAR, {
          speedMs: U, turbulence: state.turbulenceIntensity, fluctHz: 0.8,
          gain: this._level({ gain: shape * EARS[j].w }, W.EAR)
        });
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

  //Per frame: rewrite every live descriptor from its source's current wind. Allocation-free —
  //`retune` writes into the arrays the running generator is already reading.
  WindLayer.prototype.tick = function(){
    if(!this.enabled) return this;
    var W = Echo.core.texture;
    if(!W || !W.retune) return this;
    for(var k in this.entries){
      if(!this.entries.hasOwnProperty(k)) continue;
      var rec = this.entries[k], s = rec.src;
      W.retune(rec.desc, rec.row, {
        speedMs: s.speedMs, turbulence: s.turbulence, fluctHz: s.fluctHz,
        gain: this._level(s, rec.row)
      });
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
      out.push({ key: k, cls: s.cls, tier: s.tier, gain: +s.gain.toFixed(3),
                 speedMs: +s.speedMs.toFixed(2), bands: s.nBands, stands_for: s.count });
    }
    out.sort(function(a, b){ return b.gain - a.gain; });
    var nEar = this._ears ? this._ears.length : 0;
    return { voices: out.length + nEar, ear: nEar, sources: out };
  };

  Echo.runtime.WindLayer = WindLayer;

})();

if(typeof module !== 'undefined' && module.exports){ module.exports = Echo.runtime.WindLayer; }
