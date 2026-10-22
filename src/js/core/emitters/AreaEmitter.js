//emitters/AreaEmitter — ambience bound to a painted region (SKELETON, frozen interface).
//
//This is one half of the "paint soundscapes like a layer" vision: an area emitter owns a
//region of a painted soundscape MASK (e.g. "forest interior", "meadow") and produces a
//bed of ambience whose presence/level tracks how deep inside the region the listener is.
//Unlike a point source it has no single position — it samples the mask at/around the
//listener and renders as a near-field, weakly-spatialised bed.
//
//v0.1 freezes the interface (kind, mask binding, toSlot signature) but defers the mask
//sampler to the editor-integration phase, where the soundscape mask tiles + sampler land
//alongside terrain mask sampling. Calling toSlot before a sampler is bound is a no-op that
//marks the slot inactive, so an unfinished area emitter is silent, never a crash.

Echo.core = Echo.core || {};
Echo.core.emitters = Echo.core.emitters || {};

(function(E){

  function AreaEmitter(opts){
    opts = opts || {};
    E.Emitter.call(this, opts);
    this.kind = 'area';
    this.maskId = opts.maskId == null ? -1 : opts.maskId; //which soundscape mask channel
    this.sampler = opts.sampler || null;  //(maskId, worldPos) → coverage [0,1]; bound later
    this.bedRadius = opts.bedRadius == null ? 3 : opts.bedRadius; //near-field bed spread (m)
    //Dry by default, same reasoning as ListenerAttachedEmitter: a bed is rendered near-field
    //around the listener, so it has no world position to occlude against. Authors who want a
    //bed to pick up the room (a dripping-cave layer) pass dry:false.
    this.dry = opts.dry !== false;
    //A dry bed has no room to aim at, so it must not have a direction either: it bypasses the
    //panner (FLAG_NONSPATIAL) instead of sitting at a world-axis point that the listener's
    //head turns past. A wet bed keeps the arrival-vector aim below.
    this.nonSpatial = this.dry;
  }
  AreaEmitter.prototype = Object.create(E.Emitter.prototype);
  AreaEmitter.prototype.constructor = AreaEmitter;

  AreaEmitter.prototype.toSlot = function(out, base, listener, env){
    var T = Echo.core.thread, F = T.FIELD;
    //No sampler bound ⇒ silent. Still the right degradation (a bed whose mask failed to load
    //should be absent, not a mystery source at the origin) — the difference now is that the
    //host DOES bind one: SceneAdapter._bindMask / PhysicsResolver.setEmitters, from a mask
    //set built by core/masks.fromPacked. See that module's header for why the emitter can
    //only ever carry a maskId and never the function itself.
    if(!this.sampler){ out[base + F.flags] = 0; return out; }
    var lp = (listener && listener.position) || { x: 0, y: 0, z: 0 };
    var coverage = this.sampler(this.maskId, lp); //how "inside" the region we are
    if(!(coverage > 0)){ out[base + F.flags] = 0; return out; }   //outside the region

    //Render as a near-field bed. Direction: normally straight ahead of the listener (the bed
    //has no world position — it IS the surroundings), but when baked acoustics are available
    //we aim it along the room's dominant ARRIVAL vector, so a forest bed heard from inside a
    //cave comes from the direction of the open air rather than from nowhere in particular.
    //That vector has been baked and interpolated since the v2 probe contract and read by
    //nothing until now.
    var local = { x: 0, y: 0, z: -this.bedRadius };
    var a = env && env.arrival;
    if(a){
      var m = Math.sqrt(a.x * a.x + a.y * a.y + a.z * a.z);
      if(m > 0.05){   //below this the field is isotropic and the direction means nothing
        local.x = a.x / m * this.bedRadius;
        local.y = a.y / m * this.bedRadius;
        local.z = a.z / m * this.bedRadius;
      }
    }
    this._writeCommon(out, base, local, this.bedRadius, env);
    out[base + F.gain] *= coverage;   //coverage fades the bed in as you enter the region
    return out;
  };

  E.AreaEmitter = AreaEmitter;
})(Echo.core.emitters);

if(typeof module !== 'undefined' && module.exports){
  module.exports = Echo.core.emitters;
}
