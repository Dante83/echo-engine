//emitters/Emitter — the authoring abstraction that turns a placed sound into params.
//
//An Emitter is what the editor/world author manipulates ("a looping bird here, a river
//along this spline"). At runtime each emitter RESOLVES, against the current listener pose
//and medium, into one per-source slot of the frozen param schema — i.e. it is the bridge
//from world-space authoring to the listener-local Float32 block the Engine consumes.
//
//Coordinate convention (matches Engine.setListener): the listener's AudioListener carries
//the world ORIENTATION while sitting at the origin, so emitters emit positions TRANSLATED
//to the listener but kept in world axes; HRTF rotation is handled by the AudioListener.
//Thus toSlot() only subtracts the listener position — no rotation math here.
//
//This base is the FROZEN interface (kind, toSlot signature, common distance/volume
//fields). PointEmitter/ConeEmitter implement it fully; the area/line/listener variants
//extend it. Pure — no Web Audio — so resolution can run on the Worker.

Echo.core = Echo.core || {};
Echo.core.emitters = Echo.core.emitters || {};

(function(E){

  function Emitter(opts){
    opts = opts || {};
    this.kind = 'emitter';
    this.id = opts.id == null ? -1 : opts.id;     //slot index / sourceId
    this.assetId = opts.assetId == null ? -1 : opts.assetId;
    this.position = opts.position || { x: 0, y: 0, z: 0 }; //world
    this.volume = opts.volume == null ? 1 : opts.volume;   //author linear gain
    this.loop = !!opts.loop;
    this.muted = !!opts.muted;
    //Opt out of baked room acoustics (see thread/schema FLAG_DRY). Placed sources are wet
    //by default; the head-locked/near-field kinds flip this default in their constructors.
    this.dry = !!opts.dry;
    //Already IN the listener's medium (see thread/schema FLAG_IN_MEDIUM): the medium percept
    //skips it.
    this.inMedium = !!opts.inMedium;

    this.distanceModel = opts.distanceModel || 'inverse';
    this.refDistance = opts.refDistance == null ? 1 : opts.refDistance;
    this.maxDistance = opts.maxDistance == null ? 10000 : opts.maxDistance;
    this.rolloff = opts.rolloff == null ? 1 : opts.rolloff;
    //Metres of source, for distanceModel 'line' (audio-math.distanceGain).
    this.sourceLength = opts.sourceLength == null ? 0 : opts.sourceLength;
    //The length the source's level is quoted at (0: none, the reference-distance law).
    this.sourceRefLength = opts.sourceRefLength == null ? 0 : opts.sourceRefLength;
    this.playbackRate = opts.playbackRate == null ? 1 : opts.playbackRate;
  }

  Emitter.prototype.flags = function(){
    var T = Echo.core.thread;
    var f = T.FLAG_ACTIVE;
    if(this.loop) f |= T.FLAG_LOOPING;
    if(this.muted) f |= T.FLAG_MUTED;
    if(this.dry) f |= T.FLAG_DRY;
    if(this.inMedium) f |= T.FLAG_IN_MEDIUM;
    if(this.nonSpatial) f |= T.FLAG_NONSPATIAL;
    return f;
  };

  //Shared helper: write the omni/common fields for a source at listener-local `local`
  //(already translated) and `dist` metres away. Subclasses add cone/orientation on top.
  //env: { air, material } — optional medium hints (see medium/*).
  Emitter.prototype._writeCommon = function(out, base, local, dist, env){
    var T = Echo.core.thread, F = T.FIELD, S = Echo.core.spatializer, MED = Echo.core.medium;
    var distGain = S.distanceGain(this.distanceModel, dist, this.refDistance, this.maxDistance, this.rolloff, this.sourceLength, this.sourceRefLength);

    //LPF: take the darker of air absorption over distance and the material high-band hint.
    var lpf = 22050, reverbSend = (env && env.reverbSend) || 0;
    if(env && env.air !== false && MED && MED.cutoffForDistance){
      lpf = Math.min(lpf, MED.cutoffForDistance(dist, env && env.air));
    }
    if(env && env.material && MED && MED.toParams){
      var mp = MED.toParams(env.material);
      lpf = Math.min(lpf, mp.lpfHint);
      reverbSend *= mp.reverbScale;
    }

    out[base + F.flags] = this.flags();
    out[base + F.gain] = this.muted ? 0 : this.volume * distGain;
    out[base + F.lpfCutoff] = lpf;
    out[base + F.hpfCutoff] = 20;
    out[base + F.reverbSend] = reverbSend;
    out[base + F.posX] = local.x; out[base + F.posY] = local.y; out[base + F.posZ] = local.z;
    out[base + F.orientX] = 0; out[base + F.orientY] = 0; out[base + F.orientZ] = -1;
    out[base + F.coneInnerDeg] = 360; out[base + F.coneOuterDeg] = 360; out[base + F.coneOuterGain] = 0;
    out[base + F.playbackRate] = this.playbackRate;
    return out;
  };

  //Listener-local translation (world axes, listener at origin — see header).
  Emitter.prototype._toLocal = function(listener){
    var lp = (listener && listener.position) || { x: 0, y: 0, z: 0 };
    return { x: this.position.x - lp.x, y: this.position.y - lp.y, z: this.position.z - lp.z };
  };

  //Contract every emitter satisfies. Resolve into out[base..] for this frame.
  Emitter.prototype.toSlot = function(out, base, listener, env){
    var local = this._toLocal(listener);
    var dist = Math.sqrt(local.x * local.x + local.y * local.y + local.z * local.z);
    return this._writeCommon(out, base, local, dist, env);
  };

  E.Emitter = Emitter;

  //Factory: turn a plain authoring/serialization descriptor into an Emitter instance.
  //One shared place so every consumer agrees (the runtime SceneAdapter, the physics
  //Worker rebuilding emitters posted across the thread boundary, soundscape.json load).
  //Accepts either array-form positions ([x,y,z], as in soundscape.json) or {x,y,z}.
  function vec(v){ return Array.isArray(v) ? { x: v[0], y: v[1], z: v[2] } : v; }
  E.fromEntry = function(entry){
    var common = {
      id: entry.id == null ? -1 : entry.id,
      assetId: entry.assetId, volume: entry.volume, loop: entry.loop, muted: entry.muted,
      dry: entry.dry, inMedium: entry.inMedium,
      refDistance: entry.refDistance, maxDistance: entry.maxDistance,
      rolloff: entry.rolloff, distanceModel: entry.distanceModel, sourceLength: entry.sourceLength,
      sourceRefLength: entry.sourceRefLength,
      playbackRate: entry.playbackRate,
      position: entry.position ? vec(entry.position) : undefined
    };
    switch(entry.kind){
      case 'cone':
        common.axis = entry.axis ? vec(entry.axis) : undefined;
        common.coneInnerDeg = entry.coneInnerDeg; common.coneOuterDeg = entry.coneOuterDeg;
        common.coneOuterGain = entry.coneOuterGain;
        return new E.ConeEmitter(common);
      case 'line':
        common.points = (entry.points || []).map(vec);
        return new E.LineEmitter(common);
      case 'area':
        common.maskId = entry.maskId; common.bedRadius = entry.bedRadius;
        return new E.AreaEmitter(common);
      case 'listener':
        common.offset = entry.offset ? vec(entry.offset) : undefined;
        return new E.ListenerAttachedEmitter(common);
      default:
        return new E.PointEmitter(common);
    }
  };
})(Echo.core.emitters);

if(typeof module !== 'undefined' && module.exports){
  module.exports = Echo.core.emitters;
}
