//emitters/ListenerAttachedEmitter — a source locked to the listener's head.
//
//For non-diegetic or first-person sound that should NOT move with the world: the player's
//own breathing/heartbeat, a UI sting, a wind layer that follows you, the underwater bubble
//bed. It always renders at (or very near) the listener, so it is effectively omnipresent.
//Trivial but worth a named type so the editor/serialization can distinguish "attached to
//me" from "placed in the world."

Echo.core = Echo.core || {};
Echo.core.emitters = Echo.core.emitters || {};

(function(E){

  function ListenerAttachedEmitter(opts){
    opts = opts || {};
    E.Emitter.call(this, opts);
    this.kind = 'listener';
    //Small offset from the head, listener-local: +x the right ear, +y up, −z ahead. toSlot
    //turns it into world axes with the listener's own orientation. Default: dead
    //centre so HRTF is neutral and it reads as "inside the head."
    this.offset = opts.offset || { x: 0, y: 0, z: 0 };
    //DRY BY DEFAULT. probe-field's header has always said head-locked sources must be
    //exempted from baked room acoustics — they have no world position, so their Δ-occlusion
    //is meaningless and raising their wetness drowns the player's own breathing in cave
    //reverb. The flag is how that exemption is actually expressed; opt back in with
    //dry:false if you genuinely want a head-locked source to sit in the room.
    this.dry = opts.dry !== false;
  }
  ListenerAttachedEmitter.prototype = Object.create(E.Emitter.prototype);
  ListenerAttachedEmitter.prototype.constructor = ListenerAttachedEmitter;

  ListenerAttachedEmitter.prototype.toSlot = function(out, base, listener, env){
    var local = toWorldAxes(this.offset, listener && listener.orient);
    var dist = Math.sqrt(local.x * local.x + local.y * local.y + local.z * local.z);
    //No distance attenuation for head-attached audio: force ref distance so gain = volume.
    var savedModel = this.distanceModel; this.distanceModel = 'inverse';
    this._writeCommon(out, base, local, this.refDistance, env);
    this.distanceModel = savedModel;
    //Re-apply true offset position (write_common used refDistance for gain, offset for pos).
    var F = Echo.core.thread.FIELD;
    out[base + F.posX] = local.x; out[base + F.posY] = local.y; out[base + F.posZ] = local.z;
    return out;
  };

  //Slots carry WORLD axes (the AudioListener holds the head's rotation — see Emitter), so an
  //offset given in the head's own axes has to be rotated by the head first, or the right ear
  //stays on the world's +x side when you turn round. `o` = {fx,fy,fz, ux,uy,uz}; without one the
  //head is at rest (facing −z), where the two frames agree.
  function toWorldAxes(v, o){
    if(!o) return { x: v.x, y: v.y, z: v.z };
    //right = forward × up, then up again from those two, so a sloppy up vector cannot skew it.
    var rx = o.fy * o.uz - o.fz * o.uy, ry = o.fz * o.ux - o.fx * o.uz, rz = o.fx * o.uy - o.fy * o.ux;
    var rl = Math.sqrt(rx * rx + ry * ry + rz * rz);
    if(!(rl > 1e-6)) return { x: v.x, y: v.y, z: v.z };
    rx /= rl; ry /= rl; rz /= rl;
    var ux = ry * o.fz - rz * o.fy, uy = rz * o.fx - rx * o.fz, uz = rx * o.fy - ry * o.fx;
    return { x: v.x * rx + v.y * ux - v.z * o.fx,
             y: v.x * ry + v.y * uy - v.z * o.fy,
             z: v.x * rz + v.y * uz - v.z * o.fz };
  }

  E.ListenerAttachedEmitter = ListenerAttachedEmitter;
})(Echo.core.emitters);

if(typeof module !== 'undefined' && module.exports){
  module.exports = Echo.core.emitters;
}
