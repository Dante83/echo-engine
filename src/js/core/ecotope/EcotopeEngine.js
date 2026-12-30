//ecotope/EcotopeEngine — procedural ambience: biome × time × weather → scattered one-shots.
//
//This is the metaverse-suite signature feature and the natural consumer of a-faraway-land's
//biome bake. An "ecotope" is a habitat's sound budget: a weighted pool of one-shots (a bird
//call, a branch creak, a distant gull) that fire at randomised intervals, volumes, pitches,
//and positions SCATTERED around the listener — the trick that makes a forest feel alive
//without hand-placing a thousand sources. (Think id Tech / Wwise "play random" containers.)
//
//It is a pure RULES ENGINE: tick(dt, context) advances per-pool timers and returns a list of
//spawn descriptors; it never touches Web Audio. The host turns each descriptor into a
//TRIGGER_ONESHOT ring event / Engine.spawn. Randomness is an INJECTED rng so tests are
//deterministic. Pools are filtered by the current biome/time/weather, so as the listener
//walks from forest into meadow the active sound budget changes automatically.

Echo.core = Echo.core || {};
Echo.core.ecotope = Echo.core.ecotope || {};

(function(EC){

  function EcotopeEngine(opts){
    opts = opts || {};
    this.pools = [];
    this.rng = opts.rng || Math.random;       //injectable for deterministic tests
    this.maxConcurrent = opts.maxConcurrent || 16; //global one-shot voice budget
    this._live = 0;                            //currently-sounding one-shots (host reports back)
    //(x, z) → ground height, NaN where unknown. Optional; with it no one-shot is placed in the
    //ground (see _aboveGround). The host sets it.
    this.heightAt = opts.heightAt || null;
    //Strict mode: a pool tagged with a time/weather the host never reports goes SILENT
    //instead of firing unconditionally. Off by default — see core/conditions' header.
    this._condOpts = { requireContext: !!opts.requireContext };
  }

  //pool = {
  //  id, biome, timeOfDay:[…]|null, weather:[…]|null,
  //  entries: [{ assetId, weight, volume:[lo,hi], pitch:[lo,hi] }],
  //  spawn: { minInterval, maxInterval, probability, scatter:[minR,maxR], elevation:[lo,hi] }
  //}
  EcotopeEngine.prototype.addPool = function(pool){
    pool._timer = 0;
    pool._next = this._interval(pool);
    //A pool's biome/timeOfDay/weather IS a condition block; shape it once at add time so
    //_matches allocates nothing per frame.
    pool._cond = { biome: pool.biome, timeOfDay: pool.timeOfDay, weather: pool.weather, waterZone: pool.waterZone };
    this.pools.push(pool);
    return this;
  };

  EcotopeEngine.prototype.clear = function(){ this.pools.length = 0; return this; };

  //Host tells us how many ecotope one-shots are currently audible (for the budget cap).
  EcotopeEngine.prototype.setLiveCount = function(n){ this._live = n; };

  //Advance all pools by dt seconds. Returns [] or an array of spawn descriptors:
  //  { poolId, assetId, volume, playbackRate, position:{x,y,z} (world) }
  EcotopeEngine.prototype.tick = function(dt, ctx){
    ctx = ctx || {};
    var out = [];
    for(var i = 0; i < this.pools.length; i++){
      var p = this.pools[i];
      if(!this._matches(p, ctx)) { p._timer = 0; continue; }
      p._timer += dt;
      if(p._timer < p._next) continue;
      p._timer = 0;
      p._next = this._interval(p);
      if(this._live + out.length >= this.maxConcurrent) continue; //over budget this tick
      var sp = p.spawn || {};
      if(sp.probability != null && this.rng() > sp.probability) continue; //rolled a rest
      var entry = this._pick(p.entries);
      if(!entry) continue;
      //null = a mask-anchored pool that couldn't find a spot inside its region this tick.
      var desc = this._descriptor(p, entry, sp, ctx);
      if(desc) out.push(desc);
    }
    return out;
  };

  //--- internals -------------------------------------------------------------
  EcotopeEngine.prototype._interval = function(p){
    var s = p.spawn || {};
    var lo = s.minInterval == null ? 2 : s.minInterval;
    var hi = s.maxInterval == null ? 6 : s.maxInterval;
    return lo + this.rng() * (hi - lo);
  };

  //Delegates to core/conditions — the same AND/OR rule placed emitters and music use, so
  //there is exactly one definition of "audible right now". A pool's biome/timeOfDay/weather
  //IS a condition block; it just lives at the pool's top level for historical reasons.
  //requireContext defaults false, preserving the original permissive behaviour byte for byte.
  EcotopeEngine.prototype._matches = function(p, ctx){
    var C = Echo.core.conditions;
    var cond = p._cond || { biome: p.biome, timeOfDay: p.timeOfDay, weather: p.weather, waterZone: p.waterZone };
    return C.matches(cond, ctx, this._condOpts);
  };

  EcotopeEngine.prototype._pick = function(entries){
    if(!entries || !entries.length) return null;
    var total = 0, i;
    for(i = 0; i < entries.length; i++) total += (entries[i].weight == null ? 1 : entries[i].weight);
    var r = this.rng() * total;
    for(i = 0; i < entries.length; i++){
      r -= (entries[i].weight == null ? 1 : entries[i].weight);
      if(r <= 0) return entries[i];
    }
    return entries[entries.length - 1];
  };

  EcotopeEngine.prototype._range = function(rng2, def){
    if(!rng2) return def;
    return rng2[0] + this.rng() * (rng2[1] - rng2[0]);
  };

  //Scatter a one-shot on a ring at a random azimuth/elevation/radius — around WHAT is
  //`spawn.anchor`:
  //
  //  'listener' (default) — a ring around the player. Ambience that should follow you: the
  //                         forest is always chirping somewhere nearby. Unchanged behaviour.
  //  'point'              — a ring around the pool's own `position`. This is what an AUTHORED
  //                         emitter with an interval trigger becomes: a specific bird in a
  //                         specific tree, firing every few seconds, jittered so it never
  //                         repeats from exactly the same spot.
  //  'mask'               — somewhere inside a painted region near the listener. Rejection
  //                         sampling against `coverageAt`, bounded so a sparse mask can't
  //                         spin; falls back to the listener anchor if it can't find a spot.
  //
  //The 'listener' path is byte-identical to before — same rng draws in the same order — so
  //existing worlds and the deterministic-scatter test are untouched.
  var MASK_TRIES = 8;
  function _vec(v, fallback){
    if(!v) return fallback;
    if(Array.isArray(v)) return { x: v[0], y: v[1], z: v[2] };
    return v;
  }
  //Lift a spawn that landed in the hillside to just above it: buried, terrain line of sight
  //muffles it. Only ever raised (a bird above the valley floor stays up there), and not at all
  //when the anchor itself is under the terrain — in a cave the heightfield is the roof, and the
  //sound belongs in the cave with you.
  var GROUND_CLEAR_M = 0.5;
  EcotopeEngine.prototype._aboveGround = function(pos, anchor){
    if(typeof this.heightAt !== 'function') return;
    if(anchor.y < this.heightAt(anchor.x, anchor.z) - GROUND_CLEAR_M) return;
    var min = this.heightAt(pos.x, pos.z) + GROUND_CLEAR_M;
    if(pos.y < min) pos.y = min;             //NaN (unstreamed ground) compares false: left alone
  };
  EcotopeEngine.prototype._descriptor = function(p, entry, sp, ctx){
    var listener = ctx.listener || { position: { x: 0, y: 0, z: 0 } };
    var lp = listener.position || { x: 0, y: 0, z: 0 };
    //Manifest positions are arrays ([x,y,z], the soundscape.json convention) while runtime
    //ones are {x,y,z} — accept both, exactly as emitters/Emitter's vec() does, or a pool read
    //straight from a manifest silently scatters around NaN.
    var anchor = sp.anchor === 'point' ? _vec(p.position, lp) : lp;
    var radius = this._range(sp.scatter, 5);
    var az = this.rng() * Math.PI * 2;
    var elev = this._range(sp.elevation, 0) * Math.PI / 180;
    var ce = Math.cos(elev);
    var pos = {
      x: anchor.x + radius * ce * Math.sin(az),
      y: anchor.y + radius * Math.sin(elev),
      z: anchor.z - radius * ce * Math.cos(az)
    };
    //Mask anchor: keep re-rolling until the point lands inside the painted region. Draws
    //happen AFTER the common ones above so the other two anchors keep their rng sequence.
    if(sp.anchor === 'mask' && typeof ctx.coverageAt === 'function'){
      var thresh = sp.maskThreshold == null ? 0.15 : sp.maskThreshold;
      var ok = ctx.coverageAt(p.maskId, pos) > thresh;
      for(var t = 0; !ok && t < MASK_TRIES; t++){
        var r2 = this._range(sp.scatter, 5), a2 = this.rng() * Math.PI * 2;
        pos.x = lp.x + r2 * Math.sin(a2);
        pos.z = lp.z - r2 * Math.cos(a2);
        pos.y = lp.y;
        ok = ctx.coverageAt(p.maskId, pos) > thresh;
      }
      if(!ok) return null;   //nowhere in range is inside the region — stay quiet this tick
    }
    this._aboveGround(pos, anchor);
    var d = {
      poolId: p.id,
      assetId: entry.assetId,
      volume: this._range(entry.volume, 1),
      playbackRate: this._range(entry.pitch, 1),
      position: pos
    };
    //The clip's own falloff, when the entry names it (a-land writes it from the clip's config,
    //exactly as it does for a looping emitter). Without it every one-shot fell back to a 1 m
    //reference whatever the clip said, so a far-carrying howl was as near-field as a click.
    if(entry.refDistance != null) d.refDistance = entry.refDistance;
    if(entry.maxDistance != null) d.maxDistance = entry.maxDistance;
    if(entry.distanceModel) d.distanceModel = entry.distanceModel;
    return d;
  };

  EC.EcotopeEngine = EcotopeEngine;
})(Echo.core.ecotope);

if(typeof module !== 'undefined' && module.exports){
  module.exports = Echo.core.ecotope;
}
