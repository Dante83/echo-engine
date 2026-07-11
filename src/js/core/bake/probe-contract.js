//bake/probe-contract — the FROZEN data contract for baked acoustics (Phase 4).
//
//Following the bake-offline thesis: the expensive acoustics (reverb decay, occlusion,
//arrival direction, EQ per location) are computed OFFLINE at a grid of probe points and
//stored; the runtime just trilinearly interpolates the nearest probes and drives the
//existing params. This mirrors a-faraway-land's erosion bake exactly — heavy compute in a
//worker/native tool, cheap lookups at runtime.
//
//v0.1 ships ONLY the contract + the runtime trilerp (pure, testable). The baker itself
//(voxelize scene → place probes → simulate) is deferred to C++/WASM, but freezing the
//artifact shape now means the runtime and the editor's save format are stable and the
//native baker slots in later without breaking anyone. Versioned + additive, like map.json.

Echo.core = Echo.core || {};
Echo.core.bake = Echo.core.bake || {};

(function(B){

  B.PROBE_FORMAT_VERSION = 2;

  //A baked probe field. Shape (the contract):
  //  {
  //    version, bounds:{min:{x,y,z}, max:{x,y,z}}, dims:{nx,ny,nz},   //regular grid
  //    probes: Float32Array | [ ProbeData, … ]  // length nx*ny*nz, x-fastest then y then z
  //  }
  //Fields per cell (v2 — the ABRDF-lite fingerprint the runtime interpolates):
  //  rt60Low/Mid/High  per-band reverb decay (s) — a soft room dies fast up top
  //                    (rt60High < rt60Low), a stone room rings everywhere
  //  preDelay          first-reflection delay (s)
  //  reverbGain        room wetness 0..1 (open field ≈ 0, cave ≈ 1)
  //  echoDensity       reflection character 0..1: 0 = specular walls → sparse slapback
  //                    taps in the IR's early section, 1 = diffusing surfaces → dense wash
  //  occLow/Mid/High   per-band enclosure/occlusion 0..1 — transmission-aware, so a thin
  //                    wooden wall reads occLow < occHigh (bass leaks through)
  //  arrivalX/Y/Z      dominant open direction (out of the cave mouth); zero = isotropic
  //v1 (rt60/lpfCutoff/scalar occlusion) was replaced wholesale pre-release; loaders
  //version-check and degrade to "no baked acoustics" on mismatch.
  B.PROBE_FIELDS = ['rt60Low', 'rt60Mid', 'rt60High', 'preDelay', 'reverbGain', 'echoDensity',
                    'occLow', 'occMid', 'occHigh', 'arrivalX', 'arrivalY', 'arrivalZ'];

  //Validate a probe field's basic shape. Returns {ok, error}.
  B.validate = function(field){
    if(!field) return { ok: false, error: 'no field' };
    if(field.version !== B.PROBE_FORMAT_VERSION) return { ok: false, error: 'version mismatch' };
    if(!field.dims || !field.bounds) return { ok: false, error: 'missing dims/bounds' };
    var n = field.dims.nx * field.dims.ny * field.dims.nz;
    if(!field.probes || field.probes.length < n) return { ok: false, error: 'probe count < grid size' };
    return { ok: true };
  };

  //Map a world position to fractional grid coordinates. Returns {ix,iy,iz, fx,fy,fz}
  //(base cell + interpolation fractions), clamped to the grid.
  B.gridCoords = function(field, p){
    var b = field.bounds, d = field.dims;
    function ax(v, lo, hi, n){
      if(hi <= lo || n <= 1) return { i: 0, f: 0 };
      var t = (v - lo) / (hi - lo) * (n - 1);
      t = t < 0 ? 0 : (t > n - 1 ? n - 1 : t);
      var i = Math.min(Math.floor(t), n - 2 < 0 ? 0 : n - 2);
      return { i: i, f: t - i };
    }
    var X = ax(p.x, b.min.x, b.max.x, d.nx);
    var Y = ax(p.y, b.min.y, b.max.y, d.ny);
    var Z = ax(p.z, b.min.z, b.max.z, d.nz);
    return { ix: X.i, iy: Y.i, iz: Z.i, fx: X.f, fy: Y.f, fz: Z.f };
  };

  //Trilinear interpolation of one scalar field across the 8 surrounding probes.
  //`get(ix,iy,iz)` returns the scalar at a grid cell. Pure; the heavy bake is elsewhere.
  B.trilerp = function(field, p, get){
    var g = B.gridCoords(field, p);
    var d = field.dims;
    function c(dx, dy, dz){
      var ix = Math.min(g.ix + dx, d.nx - 1);
      var iy = Math.min(g.iy + dy, d.ny - 1);
      var iz = Math.min(g.iz + dz, d.nz - 1);
      return get(ix, iy, iz);
    }
    var x0 = lerp(c(0,0,0), c(1,0,0), g.fx), x1 = lerp(c(0,1,0), c(1,1,0), g.fx);
    var x2 = lerp(c(0,0,1), c(1,0,1), g.fx), x3 = lerp(c(0,1,1), c(1,1,1), g.fx);
    var y0 = lerp(x0, x1, g.fy), y1 = lerp(x2, x3, g.fy);
    return lerp(y0, y1, g.fz);
  };

  function lerp(a, b, t){ return a + (b - a) * t; }

  B.lerp = lerp;
})(Echo.core.bake);

if(typeof module !== 'undefined' && module.exports){
  module.exports = Echo.core.bake;
}
