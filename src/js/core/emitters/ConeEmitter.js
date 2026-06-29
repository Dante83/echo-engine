//emitters/ConeEmitter — a directional point source (PannerNode cone model).
//
//Same as a point source but it radiates within a cone: a loudspeaker, a person speaking,
//a waterfall facing downstream. Inside the inner cone it is full volume; between inner and
//outer it fades to coneOuterGain; beyond the outer cone it is at coneOuterGain. The axis is
//the world-space direction the source "faces"; like position it is kept in world axes and
//rotation is handled by the AudioListener (see Emitter header).

Echo.core = Echo.core || {};
Echo.core.emitters = Echo.core.emitters || {};

(function(E){

  function ConeEmitter(opts){
    opts = opts || {};
    E.Emitter.call(this, opts);
    this.kind = 'cone';
    this.axis = opts.axis || { x: 0, y: 0, z: -1 }; //world-space facing
    this.coneInnerDeg = opts.coneInnerDeg == null ? 60 : opts.coneInnerDeg;
    this.coneOuterDeg = opts.coneOuterDeg == null ? 120 : opts.coneOuterDeg;
    this.coneOuterGain = opts.coneOuterGain == null ? 0.1 : opts.coneOuterGain;
  }
  ConeEmitter.prototype = Object.create(E.Emitter.prototype);
  ConeEmitter.prototype.constructor = ConeEmitter;

  ConeEmitter.prototype.toSlot = function(out, base, listener, env){
    var F = Echo.core.thread.FIELD;
    E.Emitter.prototype.toSlot.call(this, out, base, listener, env); //common + omni cone
    //Overwrite cone fields with this emitter's directionality.
    var n = norm(this.axis);
    out[base + F.orientX] = n.x; out[base + F.orientY] = n.y; out[base + F.orientZ] = n.z;
    out[base + F.coneInnerDeg] = this.coneInnerDeg;
    out[base + F.coneOuterDeg] = this.coneOuterDeg;
    out[base + F.coneOuterGain] = this.coneOuterGain;
    return out;
  };

  function norm(v){
    var m = Math.sqrt(v.x * v.x + v.y * v.y + v.z * v.z) || 1;
    return { x: v.x / m, y: v.y / m, z: v.z / m };
  }

  E.ConeEmitter = ConeEmitter;
})(Echo.core.emitters);

if(typeof module !== 'undefined' && module.exports){
  module.exports = Echo.core.emitters;
}
