//emitters/PointEmitter — an omnidirectional point source. The workhorse emitter.
//
//A single position radiating equally in all directions: footsteps, a campfire, a dripping
//cave, a placed one-shot. It is exactly the base Emitter behaviour, so this subclass mostly
//exists to name the `kind` (for serialization / editor UI) and to be the canonical example
//the other emitters specialise from.

Echo.core = Echo.core || {};
Echo.core.emitters = Echo.core.emitters || {};

(function(E){

  function PointEmitter(opts){
    E.Emitter.call(this, opts);
    this.kind = 'point';
  }
  PointEmitter.prototype = Object.create(E.Emitter.prototype);
  PointEmitter.prototype.constructor = PointEmitter;

  E.PointEmitter = PointEmitter;
})(Echo.core.emitters);

if(typeof module !== 'undefined' && module.exports){
  module.exports = Echo.core.emitters;
}
