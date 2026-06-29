//emitters/LineEmitter — a sound along a polyline/spline (SKELETON, frozen interface).
//
//The other half of painted soundscapes, for 1-D features: shorelines, rivers, roads,
//fences. The emitter holds an ordered list of world-space points; at runtime it finds the
//CLOSEST POINT on the polyline to the listener and renders a virtual point source there.
//As the listener moves along a river the source slides with them — one voice covers an
//arbitrarily long feature. (Spline smoothing and multi-tap coverage are forward notes.)
//
//The closest-point geometry IS implemented (cheap, pure, testable); what is deferred is
//baking long features into tiled point lists in the editor. With no points it is silent.

Echo.core = Echo.core || {};
Echo.core.emitters = Echo.core.emitters || {};

(function(E){

  function LineEmitter(opts){
    opts = opts || {};
    E.Emitter.call(this, opts);
    this.kind = 'line';
    this.points = opts.points || []; //[{x,y,z}, …] world-space polyline
  }
  LineEmitter.prototype = Object.create(E.Emitter.prototype);
  LineEmitter.prototype.constructor = LineEmitter;

  //Closest point on the polyline to `p` (world). Returns {point, dist}.
  LineEmitter.prototype.closestPoint = function(p){
    var pts = this.points, best = null, bestD2 = Infinity;
    for(var i = 0; i < pts.length - 1; i++){
      var c = closestOnSegment(p, pts[i], pts[i + 1]);
      var d2 = dist2(p, c);
      if(d2 < bestD2){ bestD2 = d2; best = c; }
    }
    if(!best && pts.length === 1){ best = pts[0]; bestD2 = dist2(p, pts[0]); }
    return best ? { point: best, dist: Math.sqrt(bestD2) } : null;
  };

  LineEmitter.prototype.toSlot = function(out, base, listener, env){
    var T = Echo.core.thread, F = T.FIELD;
    var lp = (listener && listener.position) || { x: 0, y: 0, z: 0 };
    var cp = this.closestPoint(lp);
    if(!cp){ out[base + F.flags] = 0; return out; } //skeleton: silent until points baked
    var local = { x: cp.point.x - lp.x, y: cp.point.y - lp.y, z: cp.point.z - lp.z };
    return this._writeCommon(out, base, local, cp.dist, env);
  };

  function closestOnSegment(p, a, b){
    var abx = b.x - a.x, aby = b.y - a.y, abz = b.z - a.z;
    var apx = p.x - a.x, apy = p.y - a.y, apz = p.z - a.z;
    var denom = abx * abx + aby * aby + abz * abz;
    var t = denom > 0 ? (apx * abx + apy * aby + apz * abz) / denom : 0;
    t = t < 0 ? 0 : (t > 1 ? 1 : t);
    return { x: a.x + abx * t, y: a.y + aby * t, z: a.z + abz * t };
  }
  function dist2(a, b){ var dx = a.x - b.x, dy = a.y - b.y, dz = a.z - b.z; return dx * dx + dy * dy + dz * dz; }

  E.LineEmitter = LineEmitter;
})(Echo.core.emitters);

if(typeof module !== 'undefined' && module.exports){
  module.exports = Echo.core.emitters;
}
